// Runtime-scheduler denial telemetry (issue #2). A guard blocks the runtime's
// own scheduler (see server/runtime-schedulers.mjs); this records each blocked
// attempt the runner can see in a turn's tool events:
//   - one structured journal line per attempt, rate-limited per tool so a
//     retry loop can't flood the log (suppressed attempts are counted on the
//     next line);
//   - a per-day count in <agentDir>/scheduler-denials.json, which buzz-host
//     shows the owner in the agent's Settings;
//   - at most one owner notice per agent/tool/day, posted in the conversation
//     only when the owner started that turn (never to other people).
// Nothing is recorded when the owner allowed runtime schedulers, and only
// Buzz sessions run here.
import fs from "node:fs/promises";
import path from "node:path";
import { schedulerToolOf } from "../runtime-schedulers.mjs";

export const DENIALS_FILE = "scheduler-denials.json";
export const LOG_INTERVAL_MS = 60_000;
const ARG_KEYS = Object.freeze(["cron", "schedule", "interval", "every", "delay", "delaySeconds", "delay_seconds", "at", "time", "when", "runAt", "run_at", "recurring", "repeat", "action", "name", "prompt", "message", "task"]);
const ARG_CAP = 80;
const PROMPT_KEYS = new Set(["prompt", "message", "task"]);
// Token-like strings (API keys, nsec/hex keys, bearer tokens) never reach the log.
const SECRETISH = /\b(?:sk-[A-Za-z0-9_-]{8,}|nsec1[0-9a-z]{20,}|[0-9a-f]{40,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{10,})/g;

/** `YYYY-MM-DD` (UTC) of `ms`. */
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The arguments worth logging (timing, a short prompt summary), capped and redacted. */
export function summarizeArgs(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out = {};
  for (const key of ARG_KEYS) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === null || value === undefined || typeof value === "object") continue;
    let text = String(value).replace(SECRETISH, "[redacted]").replace(/\s+/g, " ").trim();
    const cap = PROMPT_KEYS.has(key) ? 40 : ARG_CAP;
    if (text.length > cap) text = `${text.slice(0, cap)}…`;
    out[key] = text;
  }
  return out;
}

/** Owner notice text for the first blocked attempt of `tool` today. */
export function noticeText(tool, runtime) {
  return `Blocked a runtime scheduler call (\`${tool}\` on ${runtime || "this runtime"}). Scheduled work on Buzz goes through Attention so you can see it; I'll use Attention instead. Further attempts today are only counted (agent Settings → Runtime schedulers).`;
}

async function readState(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {object} options
 * @param {string} options.agentPubkey
 * @param {string} [options.agentDir] where the day's counts persist ("" keeps them in memory)
 * @param {boolean} [options.allowed] the owner allowed runtime schedulers: record nothing
 * @param {(scope, text) => Promise} [options.notify] posts the owner notice in a conversation
 */
export function createSchedulerDenials({ agentPubkey = "", agentDir = "", allowed = false, notify = async () => {}, clock = Date.now, log = console } = {}) {
  const file = agentDir ? path.join(agentDir, DENIALS_FILE) : "";
  const seen = new Set(); // tool call ids already recorded (a start and its updates are one attempt)
  const lastLogged = new Map(); // tool -> { at, suppressed }
  let state = null;
  let chain = Promise.resolve();

  async function loaded(day) {
    state ??= file ? await readState(file) : {};
    if (state.day !== day) state = { day, tools: {} };
    state.tools ??= {};
    return state;
  }

  function logLine(entry) {
    const now = entry.ts;
    const last = lastLogged.get(entry.tool);
    if (last && now - last.at < LOG_INTERVAL_MS) {
      last.suppressed++;
      return;
    }
    const suppressed = last?.suppressed ?? 0;
    lastLogged.set(entry.tool, { at: now, suppressed: 0 });
    const line = { event: "runtime_scheduler_denied", agent: agentPubkey, runtime: entry.runtime, tool: entry.tool, ts: new Date(now).toISOString(), args: entry.args, ...(suppressed ? { suppressed } : {}) };
    log.warn?.(`scheduler-denied ${JSON.stringify(line)}`);
  }

  async function record(entry, { scope, ownerTurn }) {
    const today = await loaded(dayOf(entry.ts));
    const slot = today.tools[entry.tool] ?? { count: 0, runtime: entry.runtime, first: entry.ts, notified: false };
    slot.count++;
    slot.last = entry.ts;
    let notice = false;
    if (!slot.notified && ownerTurn && scope?.channelId) {
      slot.notified = true;
      notice = true;
    }
    today.tools[entry.tool] = slot;
    if (file) {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(today), { mode: 0o600 });
      await fs.rename(tmp, file);
    }
    if (notice) await notify(scope, noticeText(entry.tool, entry.runtime));
  }

  /**
   * One tool event of a turn. `ownerTurn`: the owner started this turn (only
   * then does the conversation get the notice). Never throws.
   */
  function observe(event, { scope = null, runtime = "", ownerTurn = false } = {}) {
    if (allowed || !event || !["tool_start", "tool_update"].includes(event.type)) return Promise.resolve(false);
    const tool = schedulerToolOf(event, runtime);
    if (!tool) return Promise.resolve(false);
    const id = String(event.id ?? "");
    if (id && seen.has(id)) return Promise.resolve(false);
    if (id) {
      seen.add(id);
      if (seen.size > 2_000) seen.delete(seen.values().next().value);
    }
    const entry = { tool, runtime, ts: clock(), args: summarizeArgs(event.input) };
    logLine(entry);
    const run = chain.then(() => record(entry, { scope, ownerTurn })).then(() => true, (error) => {
      log.warn?.(`scheduler-denied: ${error.message}`);
      return true;
    });
    chain = run;
    return run;
  }

  return { observe };
}

/** The owner-facing summary buzz-host shows in Settings: today's counts by tool. */
export async function readDenialSummary(agentDir, now = Date.now()) {
  if (!agentDir) return { day: dayOf(now), tools: {} };
  const state = await readState(path.join(agentDir, DENIALS_FILE));
  if (state.day !== dayOf(now)) return { day: dayOf(now), tools: {} };
  const tools = {};
  for (const [tool, slot] of Object.entries(state.tools ?? {})) {
    if (Number.isSafeInteger(slot?.count) && slot.count > 0) tools[tool] = { count: slot.count, runtime: String(slot.runtime ?? ""), last: Number(slot.last) || 0 };
  }
  return { day: state.day, tools };
}
