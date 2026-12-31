// Orchestrator v1.5 — Solo-chat workers for an opted-in Omarchy agent.
//
// Contract: docs/orchestrator-contract.md.
// Runs delegated workers as real Buzz Solo chats on any Omarchy agent on this
// host — defaulting to the orchestrator agent itself — using the native
// runner's parallel conversations (BUZZ_ACP_AGENTS, the agent's concurrency),
// wake files ($BUZZ_ACP_WAKE_DIR, read by runner/main.mjs's WakeScanner), and
// the runner's per-chat runtime (chat-settings.json).
//
// Preserves every v1 guardrail: opt-in (meta.orchestrate === true),
// owner-initiated chats (turn-authors.json), concurrency cap 6 + FIFO queue 16,
// per-prompt wall-clock timeout, MAX_DEPTH = 1 (enforced per worker Solo chat
// via noOrchestrate: true -> BUZZHOST_NO_ORCHESTRATE=1 + server-side gate),
// auth failure cache (runtimes.json), quota-banner refusal detection, and
// restart persistence.

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { replaceFile } from "./atomic-write.mjs";
import { signEvent } from "./attention-relay.mjs";
import { proxyControl } from "./control.mjs";
import { deliverWake } from "./wake-delivery.mjs";
import { buildDelegateAuthEvent } from "./delegate-executor.mjs";
import { isSandboxed } from "./sandbox/index.mjs";
import { assertNoSymlinkBelow, readJsonObjectSafe } from "./file-lock.mjs";
import { createWorkerWatch } from "./worker-watch.mjs";
import { CODEX_UNSUPPORTED, runtimeProblem } from "./runner/drivers/registry.mjs";
import { pruneExpiredChatSettingsInPlace, updateChatSettings } from "./runner/session/chat-settings.mjs";
import { choiceReaction } from "./runner/intake/admission.mjs";
import { compactLabel } from "./runner/activity/frames.mjs";
import { rateLimitRetryHintMs } from "./runner/relay/client.mjs";

export const RUNTIMES = {
  claude: { title: "Claude Code" },
  hermes: { title: "Hermes" },
  antigravity: { title: "Antigravity" },
};
/** RUNTIMES plus the owner's custom runtimes (`custom:<slug>`, `{id, title}` each), as `{id: {title, custom?}}`. */
export function runtimesWith(custom = []) {
  return { ...RUNTIMES, ...Object.fromEntries((custom ?? []).map((rt) => [rt.id, { title: rt.title, custom: true }])) };
}
const isCustomId = (id) => String(id ?? "").startsWith("custom:");
// Runtimes a Docker-sandboxed agent can run (sandbox/docker.mjs adapters).
export const SANDBOX_RUNTIMES = ["claude", "hermes", "antigravity"];
// A sandboxed worker's workspace is its own /workspace mount, whatever path the
// orchestrator names (host paths don't exist in the container).
const SANDBOX_WORKSPACE = "/workspace";
// A sandboxed agent writes its own turn-authors.json, so its "owner-initiated"
// claim must name a real owner message in that channel, this recent.
const SANDBOX_ORIGIN_MAX_AGE_SECS = 12 * 3600;
/** What a runner tells buzz-host about its turns, over the attention socket. */
export const TURN_SIGNALS = new Set(["_acp_turn_start", "_acp_turn_step", "_acp_turn_done"]);
export const MAX_LIVE = 6;
export const MAX_QUEUE = 16;
export const MAX_STEERS = 16;
export const MAX_DEPTH = 1;
/** Tasks a chat may start in turns that a task's end began, until its owner writes there again. */
export const MAX_CHAINED_JOBS = 20;

const MAX_TASKS_SAVED = 200;
const MAX_PROMPT_BYTES = 60 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_ENTRIES = 300;
const MAX_TRANSCRIPT_ENTRY_BYTES = 8 * 1024;
const MAX_TRANSCRIPT_TOTAL_BYTES = 128 * 1024;
const SUMMARY_RESULT_CHARS = 2_000;

const DEFAULT_TASK_TIMEOUT_MS = 20 * 60_000;
const MIN_TASK_TIMEOUT_MS = 10_000;
const MAX_TASK_TIMEOUT_MS = 2 * 3600_000;
const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 600_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
// Wakes go over the worker runner's control socket and are acked once queued,
// so they need no fallback. Only when no runner answered is a wake file written
// (wake-delivery.mjs), and a runner that isn't reading its wake dir (stopped,
// restarting, or a build that only reads it while its pool is up) never claims
// it. If another agent's wake file is still unclaimed after this long, orch
// takes it back and mentions the worker instead, so it runs exactly once.
const DEFAULT_WAKE_NUDGE_MS = 15_000;

const DM_WAKE_NOTE =
  "Not finished yet. This is your owner's DM, so don't wait for it here: end your turn. You will be woken in this chat when the task ends.";

/** The one mention that wakes a worker whose pool slept through its wake file. */
function wakeNudgeContent(workerName, isFollowUp = false) {
  const what = isFollowUp ? "the follow-up above" : "the task above";
  return (
    `@${workerName} please do ${what}. ` +
    `Post your answer in this chat. Don't delegate it, and don't @mention anyone: the orchestrator returns your reply.`
  );
}
const DEFAULT_AUTH_FAIL_TTL_MS = 15 * 60_000;
const DEFAULT_CATALOG_BUDGET_MS = 2_500;
const DEFAULT_SOLO_TTL_SECS = 24 * 3600;
const RELAY_OP_TIMEOUT_MS = 20_000;
const RELAY_AUTH_WAIT_MS = 5_000;
const RELAY_RECONNECT_MIN_MS = 1_000;
const RELAY_RECONNECT_MAX_MS = 30_000;
// A linked host out of reach this long has stopped our workers itself (its lease is 10 min).
const LINK_LOST_MS = 15 * 60_000;

// A post the relay refuses for its rate limit is sent again: this many tries, first after this long.
const POST_TRIES = 5;
const POST_RETRY_MS = 1_000;
// Opening a task's chat and posting its first prompt may wait this long in all: orch_delegate
// is waiting, and its caller gives up after a minute.
const START_POST_BUDGET_MS = 40_000;
const FOLLOW_UP_POST_BUDGET_MS = 5 * 60_000;

// Steps change often: tell the app at most this often per orchestrator.
const STEP_NOTICE_MS = 3_000;
/** A longer turn id is cut (the runner's are UUIDs). */
const TURN_ID_MAX = 128;

/** What a peer's delegate.sync says of a task it doesn't have (delegate-executor.mjs). */
const PEER_LOST_TASK = /has no record of task/;
const LIVE_STATUSES = new Set(["starting", "running"]);
const ACTIVE_STATUSES = new Set(["queued", "starting", "running"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out", "interrupted"]);
/** Ended by itself, not because someone stopped it: orch_steer may go on with it. */
const CONTINUABLE_STATUSES = new Set(["completed", "failed", "interrupted"]);
const HEX64 = /^[0-9a-f]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = { type: "string" };
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  },
});

/** MCP `tools/list` entries for `buzz-mcp.mjs --orchestrate`. */
export const ORCHESTRATOR_TOOLS = [
  tool(
    "orch_capabilities",
    "Runtimes, models, effort levels, local Omarchy agents (including yourself), paired remote hosts (`hosts`), and active tasks available for Solo-chat workers.",
    {
      retry: { type: "boolean" },
    },
  ),
  tool(
    "orch_delegate",
    "Delegate work to a real Solo-chat worker on another runtime (claude, hermes, antigravity, or a custom runtime listed in orch_capabilities). Runs on yourself by default, on any other local Omarchy agent named by `agent`, or on a paired remote machine named by `host` (name, machineId, or linkId from orch_capabilities.hosts). The worker sees no parent chat history: `prompt` must be a self-contained brief, and `context` (optional) carries background such as decisions, constraints, or findings so far. The worker chat links back to the owner's message here. Returns workerChannelId and a buzz://message link to the worker chat (the owner's app already links it from a delegation line in this chat, so don't paste the link into your messages); then call orch_wait for the answer (or pass wakeOnDone: true to be woken in this chat when the task ends, instead of waiting). In your owner's DM you are always woken: end your turn there instead of waiting. The worker is already started: don't post in or @mention it in its Solo chat yourself (that runs a duplicate turn); use orch_steer for follow-ups.",
    {
      runtime: str,
      prompt: str,
      context: str,
      host: str,
      agent: str,
      model: str,
      effort: str,
      workspace: str,
      sidebarWorkspace: {
        ...str,
        description:
          "The owner's sidebar Workspace to put the worker's chat in: an ID from workspace_list or workspace_create, or the exact name. Unrelated to `workspace`, the folder. The result's sidebarWorkspace.status says whether it is there yet: `filed`, `waiting` (until the owner's app opens) or `failed`.",
      },
      label: str,
      timeoutMs: { type: "number", description: "The most each of the worker's turns may take: 20 minutes, or 2 hours (the maximum) for a task started in your owner's DM, unless you give less." },
      wakeOnDone: { type: "boolean" },
    },
    ["runtime", "prompt"],
  ),
  tool(
    "orch_wait",
    "Wait for a worker task to finish (up to 10 minutes). For a task started in your owner's DM it returns at once: you are woken there when the task ends.",
    {
      taskId: str,
      timeoutMs: { type: "number" },
    },
    ["taskId"],
  ),
  tool("orch_status", "One task with its Solo chat link, latest step, and transcript.", { taskId: str }, ["taskId"]),
  tool("orch_list", "Your recent tasks, newest first.", {
    chat: str,
    status: str,
    limit: { type: "number" },
  }),
  tool(
    "orch_steer",
    "Send the worker a follow-up in its Solo chat. While it works, it is posted after its current turn. A task that is completed, failed or interrupted goes on in the same chat with the same worker and a new time limit (e.g. with your owner's answer to its question); that works only in a turn your owner's message started, and not for a cancelled task.",
    {
      taskId: str,
      prompt: str,
      timeoutMs: { type: "number", description: "Only for a finished task: its new time limit, as in orch_delegate." },
    },
    ["taskId", "prompt"],
  ),
  tool("orch_cancel", "Stop a running or queued worker task.", { taskId: str }, ["taskId"]),
];

// ---------- helpers ----------

function checkPubkey(pubkey) {
  if (typeof pubkey !== "string" || !HEX64.test(pubkey)) {
    throw new Error("Invalid agent pubkey");
  }
  return pubkey.toLowerCase();
}

function parseChat(chat) {
  const raw = typeof chat === "string" ? chat.trim() : "";
  if (!raw) return { chat: "", channelId: "", threadRootId: "" };
  const idx = raw.indexOf("_");
  if (idx > 0) return { chat: raw, channelId: raw.slice(0, idx), threadRootId: raw.slice(idx + 1) };
  return { chat: raw, channelId: raw, threadRootId: "" };
}

function defaultLabel(prompt) {
  const first = String(prompt ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "Worker task";
  return first.length > 72 ? `${first.slice(0, 71)}…` : first;
}

function soloChatName(label, runtime, titles = RUNTIMES) {
  const rtTitle = titles[runtime]?.title ?? RUNTIMES[runtime]?.title ?? runtime;
  const cleanLabel = String(label || "Worker task").replace(/\s+/g, " ").trim();
  const suffix = ` · ${rtTitle}`;
  const maxLabel = Math.max(12, 80 - suffix.length);
  const shortLabel = cleanLabel.length > maxLabel ? `${cleanLabel.slice(0, maxLabel - 1)}…` : cleanLabel;
  return `${shortLabel}${suffix}`;
}

function buzzMessageLink(channelId, eventId) {
  if (!channelId || !eventId) return "";
  return `buzz://message?channel=${channelId}&id=${eventId}`;
}

/**
 * First message posted in a worker Solo chat: the brief, an optional
 * context section, and a backlink to the owner's message in the parent chat.
 * Workers get no parent history (like t3code's delegate_task); the backlink
 * is navigation for the owner, not an instruction to read the parent chat.
 */
function composeWorkerBrief({ prompt, context, parentLink }) {
  const parts = [String(prompt ?? "").trim()];
  const ctx = String(context ?? "").trim();
  if (ctx) parts.push(`**Context**\n${ctx}`);
  if (parentLink) parts.push(`↩ Delegated from: ${parentLink}`);
  return parts.join("\n\n");
}

function clipBytes(text, maxBytes) {
  const s = String(text ?? "");
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= maxBytes - 3) lo = mid;
    else hi = mid - 1;
  }
  return `${s.slice(0, lo)}…`;
}

function appendTranscript(task, kind, text, { coalesce = false } = {}) {
  const piece = String(text ?? "");
  if (!piece) return;
  const now = Date.now();
  const list = task.transcript;
  if (coalesce && list.length > 0 && list[list.length - 1].kind === kind) {
    const last = list[list.length - 1];
    const combined = last.text + piece;
    if (Buffer.byteLength(combined, "utf8") <= MAX_TRANSCRIPT_ENTRY_BYTES) {
      last.text = combined;
      last.at = now;
      trimTranscript(task);
      return;
    }
  }
  list.push({ at: now, kind, text: clipBytes(piece, MAX_TRANSCRIPT_ENTRY_BYTES) });
  trimTranscript(task);
}

function trimTranscript(task) {
  const list = task.transcript;
  while (list.length > MAX_TRANSCRIPT_ENTRIES) list.shift();
  let total = list.reduce((sum, e) => sum + Buffer.byteLength(e.text ?? "", "utf8"), 0);
  while (total > MAX_TRANSCRIPT_TOTAL_BYTES && list.length > 1) {
    const removed = list.shift();
    total -= Buffer.byteLength(removed.text ?? "", "utf8");
  }
}

function snippet(text, max = 120) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * What live tasks' workers are doing, by task record: { turnId, ended, key, step }.
 * Never saved (the tasks file is large). `turnId` is the running turn, "" when
 * unknown (after a restart, or a linked host that doesn't say); `ended` the last
 * one that ended.
 */
const liveSteps = new WeakMap();
const turnIdOf = (raw) => (typeof raw === "string" ? raw.slice(0, TURN_ID_MAX) : "");

/** A turn's steps are its own: none stays once it ended or the next one started. */
function noteTurnStart(task, rawTurnId) {
  liveSteps.set(task, { turnId: turnIdOf(rawTurnId), ended: liveSteps.get(task)?.ended ?? "" });
}

function noteTurnEnd(task, rawTurnId) {
  const { turnId = "", ended = "" } = liveSteps.get(task) ?? {};
  const done = turnIdOf(rawTurnId);
  if (turnId && done && done !== turnId) return; // not the turn that runs now
  liveSteps.set(task, { turnId: "", ended: done || turnId || ended });
}

/** The newest of what the worker does and what it last said; "Working" when a running worker gave neither. */
function latestStepOf(task) {
  const said = task.latestStep ?? null;
  if (TERMINAL_STATUSES.has(task.status)) return said ? { ...said } : null;
  const doing = liveSteps.get(task)?.step;
  if (doing && doing.at >= (said?.at ?? 0)) return { ...doing };
  if (said) return { ...said };
  return task.status === "running" ? { kind: "status", title: "Working", at: task.startedAt || 0 } : null;
}

function elapsedOf(task) {
  if (!task.startedAt) return 0;
  const end = task.endedAt || Date.now();
  return Math.max(0, end - task.startedAt);
}

function fullView(task, { includeTranscript = false } = {}) {
  const { transcript, ...rest } = task;
  return {
    ...rest,
    elapsedMs: elapsedOf(task),
    latestStep: latestStepOf(task),
    result: task.result ? { ...task.result } : null,
    ...(includeTranscript ? { transcript: transcript.map((e) => ({ ...e })) } : {}),
  };
}

function summaryView(task) {
  // The list is read again at every change: no field that grows with the work.
  const { prompt: _prompt, context: _context, transcript: _transcript, turnOutputs: _turnOutputs, followUp: _followUp, ...rest } = task;
  let result = null;
  let resultTruncated;
  if (task.result) {
    const text = String(task.result.text ?? "");
    if (text.length > SUMMARY_RESULT_CHARS) {
      result = { text: text.slice(0, SUMMARY_RESULT_CHARS), bytes: task.result.bytes };
      resultTruncated = true;
    } else {
      result = { text, bytes: task.result.bytes };
    }
  }
  return {
    ...rest,
    elapsedMs: elapsedOf(task),
    latestStep: latestStepOf(task),
    result,
    ...(resultTruncated ? { resultTruncated: true } : {}),
  };
}

function isAuthError(error) {
  if (!error) return false;
  const msg = String(error.message ?? error);
  return /auth(?:entication|orization)?\s+required|not\s+authenticated|login\s+required|unauthorized/i.test(msg);
}

// Some adapters report a refused turn (quota, rate limit) as ordinary reply
// text with stopReason "end_turn" — e.g. Antigravity's
// "⚠ Individual quota reached. …". Treat a short reply that is only such a
// banner as a failure so the task isn't shown as Done. Long replies are left
// alone: a worker may legitimately write about quotas.
const LIMIT_RE =
  /\b(?:quota\s+(?:reached|exceeded)|rate[- ]limit(?:ed|\s+(?:reached|exceeded))|usage\s+limit\s+(?:reached|exceeded)|credit\s+balance\s+is\s+too\s+low|insufficient\s+(?:credits|quota))\b/i;
const MAX_BANNER_CHARS = 400;

export function runtimeRefusal(output) {
  const text = String(output ?? "").trim();
  if (!text || text.length > MAX_BANNER_CHARS) return "";
  if (/^[\u26a0\u203c]/.test(text) || LIMIT_RE.test(text)) {
    return text.replace(/^[\u26a0\u203c]\ufe0f?\s*/, "").replace(/\s+/g, " ");
  }
  return "";
}

function expandWorkspace(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writePrivateAtomic(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await replaceFile(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Run `send`, again while the relay refuses it for its rate limit: after as long as the relay
 * says, or longer each time. Only that refusal is tried again: the relay didn't keep the event,
 * so nothing is posted twice (after a timeout it may have). null once `isOver()`.
 */
async function sendWhenAllowed(send, { isOver, retryMs, giveUpAt = Date.now() + FOLLOW_UP_POST_BUDGET_MS }) {
  for (let tries = 1; ; tries++) {
    if (tries > 1 && isOver()) return null;
    try {
      return await send();
    } catch (error) {
      const reason = String(error?.message ?? error);
      if (!/^rate-limited\b/i.test(reason) || tries >= POST_TRIES) throw error;
      const wait = Math.max(rateLimitRetryHintMs(reason) ?? 0, retryMs * 2 ** (tries - 1)) * (1 + Math.random() / 4);
      const until = Date.now() + wait;
      if (until > giveUpAt) throw error;
      while (!isOver() && Date.now() < until) await sleep(Math.min(250, until - Date.now()));
    }
  }
}

/** For a task's error: the follow-ups its worker never got. */
function notDelivered(prompts) {
  return `Not delivered: ${prompts.map((p) => `"${snippet(p)}"`).join(", ")}`;
}

// ---------- relay transport (Nostr WebSocket, NIP-42 + NIP-OA) ----------

function createRelayTransport({ dataDir, log = console }) {
  // pubkey -> connection object
  const conns = new Map();

  async function loadCreds(pubkey) {
    const dir = path.join(dataDir, pubkey);
    const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
    const key = (await fs.readFile(path.join(dir, "key"), "utf8")).trim();
    let authTag;
    try {
      authTag = JSON.parse(await fs.readFile(path.join(dir, "auth.json"), "utf8"));
    } catch {
      authTag = undefined;
    }
    return { relay: meta.community, key, authTag };
  }

  function getOrCreateConn(pubkey) {
    let c = conns.get(pubkey);
    if (!c) {
      c = {
        pubkey,
        ws: null,
        ready: false,
        connecting: null,
        closed: false,
        creds: null,
        authId: "",
        backoff: RELAY_RECONNECT_MIN_MS,
        retry: null,
        pendingOk: new Map(),     // eventId -> { resolve, reject, timer }
        pendingQueries: new Map(), // subId -> { events, finish }
        watches: new Map(),       // subId -> { filter, onEvent, seen }
      };
      conns.set(pubkey, c);
    }
    return c;
  }

  function ensureConnected(pubkey) {
    const c = getOrCreateConn(pubkey);
    if (c.ready && c.ws?.readyState === WebSocket.OPEN) return Promise.resolve(c);
    if (c.connecting) return c.connecting;
    c.closed = false;
    c.connecting = new Promise((resolve, reject) => {
      void (async () => {
        try {
          c.creds = await loadCreds(pubkey);
        } catch (error) {
          c.connecting = null;
          reject(new Error(`Cannot load credentials for ${pubkey.slice(0, 8)}: ${error.message}`));
          return;
        }
        if (c.closed) {
          c.connecting = null;
          reject(new Error("Relay connection closed"));
          return;
        }
        let ws;
        try {
          ws = new WebSocket(c.creds.relay);
        } catch (error) {
          c.connecting = null;
          reject(new Error(`Invalid relay URL (${c.creds.relay}): ${error.message ?? error}`));
          return;
        }
        c.ws = ws;
        c.ready = false;
        let authTimer = null;
        let settled = false;
        const connectTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            c.connecting = null;
            if (c.ws === ws) {
              c.ws = null;
              c.ready = false;
            }
            try {
              ws.close();
            } catch {}
            reject(new Error("Timed out connecting to relay"));
          }
        }, RELAY_OP_TIMEOUT_MS);
        connectTimer.unref?.();

        const markReady = () => {
          clearTimeout(authTimer);
          clearTimeout(connectTimer);
          if (c.ws !== ws || c.ready) return;
          c.ready = true;
          c.backoff = RELAY_RECONNECT_MIN_MS;
          c.connecting = null;
          // Re-establish any live channel watches after reconnect.
          for (const [subId, w] of c.watches) {
            try {
              ws.send(JSON.stringify(["REQ", subId, w.filter]));
            } catch {}
          }
          if (!settled) {
            settled = true;
            resolve(c);
          }
        };

        ws.addEventListener("open", () => {
          authTimer = setTimeout(markReady, RELAY_AUTH_WAIT_MS);
          authTimer.unref?.();
        });

        ws.addEventListener("message", (message) => {
          let data;
          try {
            data = JSON.parse(String(message.data));
          } catch {
            return;
          }
          const [type] = data;
          if (type === "AUTH" && typeof data[1] === "string") {
            const tags = [
              ["relay", c.creds.relay],
              ["challenge", data[1]],
            ];
            if (Array.isArray(c.creds.authTag)) tags.push(c.creds.authTag);
            const ev = signEvent(c.creds.key, { kind: 22242, tags, content: "" });
            c.authId = ev.id;
            ws.send(JSON.stringify(["AUTH", ev]));
          } else if (type === "OK" && data[1] === c.authId) {
            if (data[2] === true) markReady();
            else {
              const reason = data[3] || "relay auth refused";
              clearTimeout(authTimer);
              clearTimeout(connectTimer);
              if (!settled) {
                settled = true;
                c.connecting = null;
                reject(new Error(`Relay login refused: ${reason}`));
              }
              ws.close();
            }
          } else if (type === "OK" && c.pendingOk.has(data[1])) {
            const p = c.pendingOk.get(data[1]);
            c.pendingOk.delete(data[1]);
            clearTimeout(p.timer);
            if (data[2] === true) p.resolve();
            else p.reject(new Error(data[3] || "Relay rejected event"));
          } else if ((type === "EVENT" || type === "EOSE" || type === "CLOSED") && c.pendingQueries.has(data[1])) {
            const q = c.pendingQueries.get(data[1]);
            if (type === "EVENT" && data[2]?.id) q.events.push(data[2]);
            else if (type === "EOSE") q.finish();
            else if (type === "CLOSED") q.finish(new Error(data[2] || "Relay closed query"));
          } else if (type === "EVENT" && c.watches.has(data[1]) && data[2]?.id) {
            const w = c.watches.get(data[1]);
            const ev = data[2];
            if (w.seen.has(ev.id)) return;
            w.seen.add(ev.id);
            if (w.seen.size > 500) w.seen.delete(w.seen.values().next().value);
            try {
              w.onEvent(ev);
            } catch (err) {
              log.warn?.(`orchestrator relay watch handler error: ${err.message}`);
            }
          }
        });

        ws.addEventListener("close", () => {
          clearTimeout(authTimer);
          clearTimeout(connectTimer);
          const isCurrent = c.ws === ws;
          if (isCurrent) {
            c.ws = null;
            c.ready = false;
          }
          if (!settled) {
            settled = true;
            if (isCurrent) c.connecting = null;
            reject(new Error("Relay connection closed"));
          }
          if (!isCurrent) return;
          for (const [id, p] of c.pendingOk) {
            clearTimeout(p.timer);
            p.reject(new Error("Relay connection closed"));
            c.pendingOk.delete(id);
          }
          for (const [, q] of [...c.pendingQueries]) q.finish(new Error("Relay connection closed"));
          if (!c.closed && c.watches.size > 0) {
            const wait = Math.min(c.backoff, RELAY_RECONNECT_MAX_MS);
            c.backoff = Math.min(c.backoff * 2, RELAY_RECONNECT_MAX_MS);
            c.retry = setTimeout(() => {
              c.retry = null;
              if (!c.closed && c.watches.size > 0) {
                ensureConnected(pubkey).catch(() => {});
              }
            }, wait);
            c.retry.unref?.();
          }
        });

        ws.addEventListener("error", () => {});
      })();
    });
    return c.connecting;
  }

  async function publish(pubkey, { kind, tags, content }) {
    const c = await ensureConnected(pubkey);
    const fullTags = [...tags];
    if (Array.isArray(c.creds?.authTag)) fullTags.push(c.creds.authTag);
    const event = signEvent(c.creds.key, { kind, tags: fullTags, content });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pendingOk.delete(event.id);
        reject(new Error("Timed out waiting for relay OK"));
      }, RELAY_OP_TIMEOUT_MS);
      timer.unref?.();
      c.pendingOk.set(event.id, { resolve, reject, timer });
      try {
        c.ws.send(JSON.stringify(["EVENT", event]));
      } catch (error) {
        clearTimeout(timer);
        c.pendingOk.delete(event.id);
        reject(error);
      }
    });
    return event;
  }

  async function query(pubkey, filter, timeoutMs = RELAY_OP_TIMEOUT_MS) {
    const c = await ensureConnected(pubkey);
    const subId = `oq-${randomBytes(4).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Relay query timed out")), timeoutMs);
      timer.unref?.();
      const entry = {
        events: [],
        finish(err) {
          clearTimeout(timer);
          c.pendingQueries.delete(subId);
          try {
            c.ws?.send(JSON.stringify(["CLOSE", subId]));
          } catch {}
          if (err) reject(err);
          else resolve(entry.events);
        },
      };
      c.pendingQueries.set(subId, entry);
      try {
        c.ws.send(JSON.stringify(["REQ", subId, filter]));
      } catch (error) {
        entry.finish(error);
      }
    });
  }

  return {
    async createSoloChat({ pubkey, ownerPubkey, workerPubkey, channelId, name, ttlSeconds }) {
      const tags = [
        ["h", channelId],
        ["name", name],
        ["visibility", "private"],
        ["channel_type", "stream"],
        ["t", "buzz.solo"],
        ["p", ownerPubkey],
      ];
      if (workerPubkey && workerPubkey !== pubkey && workerPubkey !== ownerPubkey) {
        tags.push(["p", workerPubkey]);
      }
      if (Number.isInteger(ttlSeconds) && ttlSeconds > 0) {
        tags.push(["ttl", String(ttlSeconds)]);
      }
      const ev = await publish(pubkey, { kind: 9007, tags, content: "" });
      return { channelId, eventId: ev.id };
    },

    async postMessage({ pubkey, channelId, mentionPubkey, content, extraTags = [] }) {
      const tags = [["h", channelId]];
      if (mentionPubkey) tags.push(["p", mentionPubkey]);
      for (const t of extraTags) {
        if (Array.isArray(t) && t.length > 0) tags.push(t);
      }
      const ev = await publish(pubkey, { kind: 9, tags, content });
      return { eventId: ev.id, createdAt: ev.created_at };
    },

    async getMessages({ pubkey, channelId, authorPubkey, since, kinds = [9] }) {
      const filter = {
        kinds,
        "#h": [channelId],
        authors: [authorPubkey],
        ...(Number.isFinite(since) ? { since: Math.max(0, Math.floor(since)) } : {}),
        limit: 100,
      };
      const events = await query(pubkey, filter);
      return events.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    },

    async watchChannel({ pubkey, channelId, authorPubkey, onMessage }) {
      const c = await ensureConnected(pubkey);
      const subId = `ow-${randomBytes(4).toString("hex")}`;
      const filter = {
        kinds: [9],
        "#h": [channelId],
        authors: [authorPubkey],
        since: Math.max(0, Math.floor(Date.now() / 1000) - 5),
      };
      c.watches.set(subId, { filter, onEvent: onMessage, seen: new Set() });
      try {
        c.ws?.send(JSON.stringify(["REQ", subId, filter]));
      } catch {}
      return () => {
        c.watches.delete(subId);
        try {
          c.ws?.send(JSON.stringify(["CLOSE", subId]));
        } catch {}
      };
    },

    async close() {
      for (const c of conns.values()) {
        c.closed = true;
        if (c.retry) clearTimeout(c.retry);
        c.watches.clear();
        try {
          c.ws?.close();
        } catch {}
      }
      conns.clear();
    },
  };
}

// ---------- factory ----------

/**
 * @param {object} options
 * @param {string} options.dataDir   agents dir (~/.local/share/buzz-host/agents)
 * @param {string} [options.stateDir] orchestrator state (~/.local/share/buzz-host/orchestrator)
 * @param {string} [options.runDir]  control-socket dir ($XDG_RUNTIME_DIR/buzz-host)
 * @param {(runtime: string) => Promise<object>} [options.catalog] cached models per runtime
 * @param {(profile: string) => Promise<void>} [options.ensureHermes] prepares Hermes plugin
 * @param {object} [options.sidebarWorkspaces] files worker chats in the owner's sidebar
 * @param {object} [options.relay]   relay transport override (tests)
 * @param {(req: { workerPubkey: string, wakeId: string, channelId: string, root?: string, prompt: string, model?: string, effort?: string }) => Promise<{ id?: string, via?: string, path?: string }>} [options.wakeWorker] override (tests); `path` only for a wake file
 * @param {(workerPubkey: string, channelId: string) => Promise<object>} [options.cancelWorker] override (tests)
 * @param {(meta: object) => Promise<string[]|null>} [options.sandboxRuntimes]
 *   runtimes a sandboxed agent may run beyond SANDBOX_RUNTIMES (its guest
 *   token's allowedRuntimes); null = no extra limit
 * @param {object} [options.log]     console-like
 * @param {object} [options.limits]  test overrides
 */
export function createOrchestrator({
  dataDir,
  stateDir = path.join(os.homedir(), ".local/share/buzz-host/orchestrator"),
  runDir = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "buzz-host"),
  machineId = "",
  links = null,
  sidebarWorkspaces = null,
  signDelegateAuth = null,
  catalog,
  ensureHermes,
  relay: customRelay,
  wakeWorker: customWakeWorker,
  cancelWorker: customCancelWorker,
  sandboxRuntimes = null,
  // The owner's enabled custom runtimes, `[{id, title}]` (registry runtimeList); none by default.
  customRuntimes = () => [],
  // Whether an agent (meta) may use custom runtimes; buzz-host also excludes agents bound to a guest token.
  customRuntimesFor = (meta) => !isSandboxed(meta) && !meta?.createdByTokenId,
  log = console,
  limits = {},
  // Called with the orchestrator's pubkey after its tasks are saved or a worker's step changed (server push, host-events.mjs).
  onChange = () => {},
} = {}) {
  if (!dataDir) throw new Error("createOrchestrator: dataDir is required");

  const maxLive = limits.maxLive ?? MAX_LIVE;
  const maxQueue = limits.maxQueue ?? MAX_QUEUE;
  const maxSteers = limits.maxSteers ?? MAX_STEERS;
  const defaultTimeoutMs = limits.defaultTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const minTimeoutMs = limits.minTimeoutMs ?? MIN_TASK_TIMEOUT_MS;
  const maxTimeoutMs = limits.maxTimeoutMs ?? MAX_TASK_TIMEOUT_MS;
  const cancelGraceMs = limits.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const wakeNudgeMs = limits.wakeNudgeMs ?? DEFAULT_WAKE_NUDGE_MS;
  const authFailTtlMs = limits.authFailTtlMs ?? DEFAULT_AUTH_FAIL_TTL_MS;
  const catalogBudgetMs = limits.catalogBudgetMs ?? DEFAULT_CATALOG_BUDGET_MS;
  const linkLostMs = limits.linkLostMs ?? LINK_LOST_MS;
  const postRetryMs = limits.postRetryMs ?? POST_RETRY_MS;
  const stepNoticeMs = limits.stepNoticeMs ?? STEP_NOTICE_MS;
  const soloTtlSecs = limits.soloTtlSecs ?? DEFAULT_SOLO_TTL_SECS;

  const relay = customRelay ?? createRelayTransport({ dataDir, log });
  // Over the worker's control socket, else as a wake file (wake-delivery.mjs).
  const wakeWorker =
    customWakeWorker ??
    ((wake) => deliverWake({ dataDir, runDir, log, ...wake, fallbackId: "orch-wake" }));
  const cancelWorker =
    customCancelWorker ??
    ((workerPubkey, channelId) =>
      proxyControl(runDir, workerPubkey, { op: "cancel", channel: channelId, all: true }, 10_000, { cancelled: false }));

  // Ends a task whose local worker was killed or restarted mid-turn (worker-watch.mjs).
  const workerWatch = createWorkerWatch({ dataDir, runDir, log, ...(limits.workerWatch ?? {}) });

  // Per-agent loaded state: pubkey -> Promise<{ tasks: Map<taskId, record>, order: string[], queue: string[] }>
  const loaded = new Map();
  const saveChains = new Map();
  const saveTimers = new Map();
  // Pending "a worker's step changed" notices: pubkey -> timer
  const stepNotices = new Map();
  const pumpChains = new Map();
  // Per-task wall-clock timeout budgets
  const taskTimeouts = new Map();
  // Live worker drivers: taskId -> driver handle
  const drivers = new Map();
  // Active solo-chat tasks keyed by workerChannelId -> driver handle
  const soloByChannel = new Map();
  // Active remote tasks keyed by remoteRef -> driver handle
  const remoteByRef = new Map();
  // Queued remote cancels/releases when a peer link was down: linkId -> Set<ref>
  const pendingRemoteCancels = new Map();
  const pendingRemoteReleases = new Map();
  // Tasks currently inside async startSoloWorker setup (before driver registers)
  const startingCancelled = new Set();
  // Waiters for task completion: taskId -> Set<(outcome: { closed?: boolean }) => void>
  const waiters = new Map();
  const forgetting = new Set();
  const runtimesFile = path.join(stateDir, "runtimes.json");
  let runtimeFailures = null;
  let closed = false;

  const agentFile = (pubkey) => path.join(stateDir, `${pubkey}.json`);
  const agentMetaFile = (pubkey) => path.join(dataDir, pubkey, "meta.json");
  // A sandboxed agent's runner writes these inside its container, under
  // /run/buzz-sandbox/agent (the host's <runDir>/sandbox/<pubkey16>/agent).
  const agentStateDir = (pubkey, meta) =>
    meta && isSandboxed(meta) ? path.join(runDir, "sandbox", pubkey.slice(0, 16), "agent") : path.join(dataDir, pubkey);
  // The container can write <runDir>/sandbox/<pubkey16>, so check that `agent`
  // is still a plain folder before the host reads or writes through it.
  const stateFile = async (pubkey, meta, name) => {
    const dir = agentStateDir(pubkey, meta);
    if (meta && isSandboxed(meta)) await assertNoSymlinkBelow(path.join(runDir, "sandbox", pubkey.slice(0, 16)), dir);
    return path.join(dir, name);
  };
  const turnAuthorsFile = (pubkey, meta) => stateFile(pubkey, meta, "turn-authors.json");
  const chatSettingsFile = (pubkey, meta) => stateFile(pubkey, meta, "chat-settings.json");

  // ---------- the owner's sidebar Workspaces (sidebar-workspaces.mjs) ----------

  // taskId -> the worker chat's filing, while orch_delegate may wait for it.
  const filings = new Map();

  /** Asks the owner's app to put a task's new chat in its Workspace. The worker starts either way. */
  function fileChat(pubkey, state, task) {
    const { workspace } = task.sidebarWorkspace ?? {};
    if (!workspace || !sidebarWorkspaces) return;
    const filing = sidebarWorkspaces
      .file(pubkey, { channel: task.workerChannelId, workspace })
      .catch((error) => ({ status: "failed", error: String(error?.message ?? error) }))
      .then((filed) => {
        task.sidebarWorkspace = { workspace, ...filed };
        persistSoon(pubkey, state);
        filings.delete(task.taskId);
      });
    filings.set(task.taskId, filing);
  }

  /** The app may file a chat long after orch_delegate returned. */
  function latestFiling(task) {
    const { status, requestId } = task.sidebarWorkspace ?? {};
    const now = status === "waiting" && sidebarWorkspaces?.status(requestId);
    if (now) Object.assign(task.sidebarWorkspace, now);
    return task;
  }
  const toFullView = (task, options) => fullView(latestFiling(task), options);
  const toSummaryView = (task) => summaryView(latestFiling(task));

  /** Every runtime orchestration may name here: the built-ins and the owner's custom runtimes. */
  function allRuntimes() {
    let custom = [];
    try { custom = customRuntimes() ?? []; } catch {}
    return runtimesWith(custom);
  }

  /** Whether an agent may use the owner's custom runtimes (never when the check fails). */
  async function ownerOnlyOk(meta) {
    if (!meta || isSandboxed(meta)) return false;
    try { return (await customRuntimesFor(meta)) === true; } catch { return false; }
  }

  /** Runtimes a sandboxed agent may run: SANDBOX_RUNTIMES within its guest token's limits. */
  async function allowedSandboxRuntimes(meta) {
    const extra = typeof sandboxRuntimes === "function" ? await sandboxRuntimes(meta) : null;
    return SANDBOX_RUNTIMES.filter((id) => !Array.isArray(extra) || extra.includes(id));
  }

  // ---------- persistence ----------

  async function loadRuntimeFailures() {
    if (runtimeFailures) return runtimeFailures;
    const raw = await readJson(runtimesFile, {});
    runtimeFailures = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return runtimeFailures;
  }

  async function recordRuntimeFailure(runtime, reason) {
    const map = await loadRuntimeFailures();
    map[runtime] = { reason: String(reason || "authentication required").slice(0, 300), at: Date.now() };
    await writePrivateAtomic(runtimesFile, map).catch((e) =>
      log.error?.(`orchestrator: save runtimes.json failed: ${e.message}`),
    );
  }

  async function clearRuntimeFailure(runtime) {
    const map = await loadRuntimeFailures();
    if (runtime) {
      if (!Object.hasOwn(map, runtime)) return;
      delete map[runtime];
    } else {
      for (const k of Object.keys(map)) delete map[k];
    }
    await writePrivateAtomic(runtimesFile, map).catch((e) =>
      log.error?.(`orchestrator: save runtimes.json failed: ${e.message}`),
    );
  }

  async function activeAuthFailure(runtime) {
    const map = await loadRuntimeFailures();
    const rec = map[runtime];
    if (!rec || typeof rec.at !== "number") return null;
    if (Date.now() - rec.at >= authFailTtlMs) {
      delete map[runtime];
      await writePrivateAtomic(runtimesFile, map).catch(() => {});
      return null;
    }
    return rec;
  }

  function runtimeFailKey(runtime, hostMachineId = "") {
    return hostMachineId ? `${hostMachineId}:${runtime}` : runtime;
  }

  function queuePendingRemoteOp(map, linkId, ref) {
    if (!linkId || !ref) return;
    let set = map.get(linkId);
    if (!set) {
      set = new Set();
      map.set(linkId, set);
    }
    set.add(ref);
  }

  async function releaseRemoteRef(linkId, ref) {
    if (!links || !linkId || !ref) return;
    links.untrackRef(linkId, ref);
    try {
      await links.call(linkId, "delegate.release", { ref });
      pumpAllLoaded();
    } catch {
      queuePendingRemoteOp(pendingRemoteReleases, linkId, ref);
    }
  }

  async function createSignedStartAuth({ pubkey, targetMachineId, ref, channelId, workerPubkey }) {
    if (typeof signDelegateAuth === "function") {
      return signDelegateAuth({ pubkey, targetMachineId, ref, channelId, workerPubkey });
    }
    const dir = path.join(dataDir, pubkey);
    const key = (await fs.readFile(path.join(dir, "key"), "utf8")).trim();
    const authTag = JSON.parse(await fs.readFile(path.join(dir, "auth.json"), "utf8"));
    return buildDelegateAuthEvent({
      secretKey: key,
      authTag,
      targetMachineId,
      ref,
      channelId,
      workerPubkey,
    });
  }

  async function loadAgent(pubkey) {
    if (loaded.has(pubkey)) return loaded.get(pubkey);
    const p = (async () => {
      const saved = await readJson(agentFile(pubkey), null);
      const tasks = new Map();
      const order = [];
      let dirty = false;
      const interruptedRemote = [];
      const resumeRemote = [];
      const resumeLocal = [];
      const interruptedTasks = [];
      const requeued = [];
      const now = Date.now();
      for (const raw of Array.isArray(saved?.tasks) ? saved.tasks : []) {
        if (!raw || typeof raw.taskId !== "string") continue;
        const rec = {
          ...raw,
          host: raw.host ?? null,
          remoteRef: raw.remoteRef ?? "",
          transcript: Array.isArray(raw.transcript) ? raw.transcript : [],
          steerQueued: Number(raw.steerQueued) || 0,
        };
        // A remote task outlives this host's restart: the peer keeps its worker running (for
        // its lease, 10 min) and replays what we missed (delegate.sync). Re-attach to it.
        // Only records saved with a remoteSeq (this version on): an older one would replay
        // its whole event history, earlier turns' turn_done included.
        const remote = Boolean(rec.host?.linkId && rec.remoteRef && links && typeof rec.remoteSeq === "number");
        // So does a local task once its worker was woken (wakeId): that runs on in the worker's
        // own process.
        const local = !rec.host?.linkId && LIVE_STATUSES.has(rec.status) && Boolean(rec.workerChannelId && rec.wakeId);
        if (local) {
          appendTranscript(rec, "status", "buzz-host restarted; the worker carries on.");
          rec.updatedAt = now;
          resumeLocal.push(rec);
          dirty = true;
        } else if (remote && rec.status === "queued") {
          requeued.push(rec);
          if (Number(rec.timeoutMs) > 0) taskTimeouts.set(rec.taskId, Number(rec.timeoutMs));
        } else if (remote && LIVE_STATUSES.has(rec.status) && rec.workerChannelId) {
          appendTranscript(rec, "status", `buzz-host restarted; resyncing with ${rec.host.name || "the remote host"}.`);
          rec.updatedAt = now;
          resumeRemote.push(rec);
          dirty = true;
        } else if (ACTIVE_STATUSES.has(rec.status)) {
          const mayRun = rec.workerChannelId && rec.status !== "queued";
          rec.status = "interrupted";
          rec.endedAt = rec.updatedAt || now;
          rec.updatedAt = now;
          rec.steerQueued = 0;
          rec.error ||= mayRun ? "host restarted; the worker may still be running, so look in its chat before delegating this again" : "host restarted";
          appendTranscript(rec, "status", "Interrupted: buzz-host restarted while task was active.");
          interruptedTasks.push(rec);
          if (rec.host?.linkId && rec.remoteRef) {
            interruptedRemote.push({ linkId: rec.host.linkId, ref: rec.remoteRef });
          }
          dirty = true;
        }
        tasks.set(rec.taskId, rec);
        order.push(rec.taskId);
      }
      // FIFO, as they were queued (the file lists tasks newest first).
      const queue = requeued.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)).map((t) => t.taskId);
      const state = { tasks, order, queue };
      if (dirty) await persistNow(pubkey, state);
      for (const item of interruptedRemote) {
        void releaseRemoteRef(item.linkId, item.ref);
      }
      // After loadAgent resolves: resuming uses the loaded state.
      if (resumeRemote.length || resumeLocal.length || interruptedTasks.length || requeued.length) {
        setImmediate(() => {
          for (const task of resumeLocal) void resumeSoloTask(pubkey, state, task);
          for (const task of interruptedTasks) void wakeParentOnDone(task);
          for (const task of resumeRemote) void resumeRemoteTask(pubkey, state, task);
          if (requeued.length) void pumpQueue(pubkey);
        });
      }
      return state;
    })().catch((err) => {
      loaded.delete(pubkey);
      throw err;
    });
    loaded.set(pubkey, p);
    return p;
  }

  function persistNow(pubkey, state) {
    if (closed || forgetting.has(pubkey)) return saveChains.get(pubkey) ?? Promise.resolve();
    const timer = saveTimers.get(pubkey);
    if (timer) {
      clearTimeout(timer);
      saveTimers.delete(pubkey);
    }
    const prev = saveChains.get(pubkey) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (forgetting.has(pubkey)) return;
      const all = [...state.tasks.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const kept = all.filter((t, i) => i < MAX_TASKS_SAVED || ACTIVE_STATUSES.has(t.status));
      if (all.length > MAX_TASKS_SAVED) {
        const keepIds = new Set(kept.map((t) => t.taskId));
        for (const t of all.slice(MAX_TASKS_SAVED)) {
          if (!ACTIVE_STATUSES.has(t.status)) state.tasks.delete(t.taskId);
        }
        state.order = state.order.filter((id) => keepIds.has(id) || state.tasks.has(id));
      }
      const payload = { version: 1, tasks: kept };
      await writePrivateAtomic(agentFile(pubkey), payload);
      try {
        onChange(pubkey);
      } catch {
        // A listener's failure does not fail the save.
      }
    });
    const safe = next.catch((e) => log.error?.(`orchestrator: persist ${pubkey.slice(0, 8)} failed: ${e.message}`));
    saveChains.set(pubkey, safe);
    return safe;
  }

  function persistSoon(pubkey, state) {
    if (closed || forgetting.has(pubkey) || saveTimers.has(pubkey)) return;
    const t = setTimeout(() => {
      saveTimers.delete(pubkey);
      void persistNow(pubkey, state);
    }, 250);
    t.unref?.();
    saveTimers.set(pubkey, t);
  }

  function notifyWaiters(taskId, outcome = {}) {
    const set = waiters.get(taskId);
    if (!set) return;
    waiters.delete(taskId);
    for (const wake of set) wake(outcome);
  }

  // ---------- guards ----------

  async function requireOptIn(pubkey) {
    const meta = await readJson(agentMetaFile(pubkey), null);
    if (!meta) throw new Error("Agent not found on this host");
    if (meta.orchestrate !== true) {
      throw new Error("Orchestration is off for this agent; the owner can turn it on in the agent's Settings.");
    }
    return meta;
  }

  async function listEligibleAgents(orchPubkey, orchMeta) {
    const orchOwner = String(orchMeta.owner ?? "").toLowerCase();
    // A sandboxed orchestrator (a guest's agent) may only reach its own
    // owner's other sandboxed agents: never a host agent, never an unowned one.
    const orchSandboxed = isSandboxed(orchMeta);
    const entries = await fs.readdir(dataDir, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !HEX64.test(ent.name)) continue;
      const pk = ent.name.toLowerCase();
      const m = await readJson(agentMetaFile(pk), null);
      if (!m || !m.activated) continue;
      const owner = String(m.owner ?? "").toLowerCase();
      if (orchOwner && owner && owner !== orchOwner) continue;
      if (orchSandboxed && pk !== orchPubkey && (!HEX64.test(orchOwner) || owner !== orchOwner || !isSandboxed(m))) continue;
      out.push({
        pubkey: pk,
        name: m.name || pk.slice(0, 8),
        runtime: m.runtime || "claude",
        profile: m.profile || "",
        concurrency: Number.isInteger(m.concurrency) ? m.concurrency : 2,
        self: pk === orchPubkey,
        sandboxed: isSandboxed(m),
        meta: m,
      });
    }
    out.sort((a, b) => (a.self === b.self ? a.name.localeCompare(b.name) : a.self ? -1 : 1));
    return out;
  }

  async function resolveTargetAgent(orchPubkey, orchMeta, targetSpec = "") {
    const spec = typeof targetSpec === "string" ? targetSpec.trim() : "";
    const agents = await listEligibleAgents(orchPubkey, orchMeta);
    if (!spec) {
      const self = agents.find((a) => a.self);
      if (!self) {
        return {
          worker: null,
          error: "Orchestrator agent is not activated yet; activate it before delegating workers.",
        };
      }
      return { worker: self, error: "" };
    }
    const lower = spec.toLowerCase();
    if (HEX64.test(lower)) {
      const hit = agents.find((a) => a.pubkey === lower);
      if (!hit) {
        return {
          worker: null,
          error: `Target agent ${lower.slice(0, 8)} was not found, is not activated, or belongs to a different owner.`,
        };
      }
      return { worker: hit, error: "" };
    }
    const cleanName = lower.replace(/^@/, "");
    const matches = agents.filter((a) => a.name.toLowerCase() === cleanName);
    if (matches.length === 1) return { worker: matches[0], error: "" };
    if (matches.length > 1) {
      return {
        worker: null,
        error: `Multiple Omarchy agents are named "${spec}". Pass the agent's 64-hex pubkey instead.`,
      };
    }
    const available = agents.map((a) => a.name).join(", ") || "none";
    return {
      worker: null,
      error: `Unknown target agent "${spec}". Available Omarchy agents: ${available}.`,
    };
  }

  /**
   * A sandboxed agent's turn-authors.json is its own, so its claim is checked on the relay: `proofId`
   * must be a recent owner event in this channel. That is the owner's message itself, or the owner's
   * pick of one of this agent's options (kind 7, the only reaction that starts a turn: a `choice`
   * tag and a `p` tag naming this agent, see choiceReaction), whose target (NIP-25, last `e` tag)
   * must then be `originEventId`, the message the pick is on. A wake keeps the last turn's proof
   * with no `originEventId`; a kind-7 proof must still be such a pick.
   */
  async function requireOwnerOrigin(pubkey, owner, channelId, proofId, originEventId) {
    const refuse = () => {
      throw new Error("Orchestration is only allowed in owner-initiated chats (no matching owner message on the relay).");
    };
    if (!proofId || !UUID_RE.test(channelId)) refuse();
    const since = Math.floor(Date.now() / 1000) - SANDBOX_ORIGIN_MAX_AGE_SECS;
    const events = await relay.getMessages({ pubkey, channelId, authorPubkey: owner, since, kinds: [9, 7] }).catch(() => []);
    const hit = (events ?? []).find(
      (ev) => ev?.id === proofId && String(ev.pubkey ?? "").toLowerCase() === owner && (ev.created_at || 0) >= since,
    );
    if (!hit) refuse();
    const kind = Number(hit.kind ?? 9);
    if (kind !== 9 && kind !== 7) refuse();
    if (kind === 7) {
      const choice = choiceReaction(hit, pubkey);
      if (!choice) refuse();
      if (originEventId && choice.messageId !== originEventId) refuse();
    }
    if (kind === 9 && originEventId && proofId !== originEventId) refuse();
  }

  /** Throws unless a sandboxed worker may run `runtime` (Docker adapters, within its guest token). */
  async function checkWorkerRuntime(worker, runtime) {
    // Custom runtimes are the owner's: host-runner agents the owner made, never a guest's or a sandboxed one.
    if (isCustomId(runtime) && (worker.sandboxed || !(await ownerOnlyOk(worker.meta)))) {
      throw new Error(`Runtime ${runtime} is a custom runtime: it runs only for the owner's own agents on the host runner, and ${worker.name} isn't one.`);
    }
    if (!worker.sandboxed) return;
    const allowed = await allowedSandboxRuntimes(worker.meta);
    if (!allowed.includes(runtime)) {
      throw new Error(
        `Runtime ${runtime} is not available to ${worker.name} (sandboxed). Use one of: ${allowed.join(", ") || "none"}.`,
      );
    }
  }

  async function requireOwnerChat(pubkey, chat) {
    const meta = await requireOptIn(pubkey);
    const owner = String(meta.owner ?? "").toLowerCase();
    if (!HEX64.test(owner)) throw new Error("Agent has no verified owner.");
    const key = typeof chat === "string" ? chat.trim() : "";
    if (!key) throw new Error("Orchestration is only allowed in owner-initiated chats (missing chat context).");
    // Defense-in-depth MAX_DEPTH = 1: never allow orchestration from inside a
    // delegated worker Solo chat, even if the owner later steered it directly.
    const { channelId } = parseChat(key);
    if (soloByChannel.has(channelId) || soloByChannel.has(key)) {
      throw new Error("Workers inside a delegated Solo chat cannot delegate further (MAX_DEPTH = 1).");
    }
    const chatSettings = await readJsonObjectSafe(await chatSettingsFile(pubkey, meta), {});
    if (chatSettings?.[channelId]?.noOrchestrate === true || chatSettings?.[key]?.noOrchestrate === true) {
      throw new Error("Workers inside a delegated Solo chat cannot delegate further (MAX_DEPTH = 1).");
    }
    const authors = await readJsonObjectSafe(await turnAuthorsFile(pubkey, meta), {});
    const entry = authors[key];
    if (!entry || typeof entry !== "object" || String(entry.author ?? "").toLowerCase() !== owner) {
      throw new Error("Orchestration is only allowed in owner-initiated chats.");
    }
    // `eventId` is where the turn started on the timeline (none for a timer or other wake); `proof`
    // is the event that shows it was the owner's, when that is another one (their reaction to it).
    const originEventId = HEX64.test(String(entry.eventId ?? "")) ? String(entry.eventId).toLowerCase() : "";
    const proofId = HEX64.test(String(entry.proof ?? "")) ? String(entry.proof).toLowerCase() : originEventId;
    if (isSandboxed(meta)) await requireOwnerOrigin(pubkey, owner, channelId, proofId, originEventId);
    return {
      meta,
      owner,
      originEventId,
      observed: entry.observed === true,
      ownerDm: entry.dm === true,
      jobEnded: entry.jobEnded === true,
      jobsSince: Number(entry.jobsSince) || 0,
    };
  }

  // ---------- Solo-chat worker driver ----------

  function liveCount(state) {
    let n = 0;
    for (const t of state.tasks.values()) {
      if (LIVE_STATUSES.has(t.status)) n++;
    }
    return n;
  }

  function pumpQueue(pubkey) {
    if (closed || forgetting.has(pubkey)) return Promise.resolve();
    const prev = pumpChains.get(pubkey) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (closed || forgetting.has(pubkey)) return;
      const state = await loadAgent(pubkey);
      const deferred = [];
      const busyRemoteLinks = new Set();
      while (state.queue.length > 0 && liveCount(state) < maxLive) {
        if (closed || forgetting.has(pubkey)) return;
        const nextId = state.queue.shift();
        const task = state.tasks.get(nextId);
        if (!task || task.status !== "queued") continue;
        if (task.host?.linkId && busyRemoteLinks.has(task.host.linkId)) {
          deferred.push(nextId);
          continue;
        }
        // Claim the live slot synchronously before any await so concurrent
        // delegate/pumpQueue calls never overshoot maxLive or race with cancel.
        task.status = "starting";
        task.updatedAt = Date.now();
        const orchMeta = await readJson(agentMetaFile(pubkey), null);
        if (closed || forgetting.has(pubkey) || startingCancelled.has(task.taskId) || task.status !== "starting") {
          startingCancelled.delete(task.taskId);
          if (!TERMINAL_STATUSES.has(task.status)) {
            await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
          }
          continue;
        }
        if (!orchMeta) {
          await finishTask(pubkey, state, task, { status: "failed", error: "Orchestrator agent metadata missing." });
          continue;
        }
        if (task.host?.linkId) {
          const link = links ? await links.resolveHost(task.host.linkId) : null;
          if (!link) {
            await finishTask(pubkey, state, task, {
              status: "failed",
              error: `Peer link "${task.host.name}" was removed.`,
            });
            continue;
          }
          if (link.status === "revoked" || link.status === "expired") {
            await finishTask(pubkey, state, task, {
              status: "failed",
              error: `Host ${link.name} delegate token ${link.status}.`,
            });
            continue;
          }
          try {
            const outcome = await startRemoteWorker(
              pubkey,
              orchMeta,
              link,
              { pubkey: task.workerPubkey, name: task.workerName },
              state,
              task,
            );
            if (outcome?.requeued) {
              busyRemoteLinks.add(link.id);
              deferred.push(nextId);
            }
          } catch (err) {
            await finishTask(pubkey, state, task, {
              status: "failed",
              error: String(err?.message ?? err),
            });
          }
          continue;
        }
        const { worker, error } = await resolveTargetAgent(pubkey, orchMeta, task.workerPubkey || "");
        if (closed || forgetting.has(pubkey) || startingCancelled.has(task.taskId) || task.status !== "starting") {
          startingCancelled.delete(task.taskId);
          if (!TERMINAL_STATUSES.has(task.status)) {
            await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
          }
          continue;
        }
        if (!worker) {
          await finishTask(pubkey, state, task, { status: "failed", error });
          continue;
        }
        try {
          // Re-checked at start: the token may have narrowed while the task was queued.
          await checkWorkerRuntime(worker, task.runtime);
          if (worker.sandboxed) task.workspace = SANDBOX_WORKSPACE;
          await startSoloWorker(pubkey, orchMeta, worker, state, task);
        } catch (err) {
          await finishTask(pubkey, state, task, {
            status: "failed",
            error: String(err?.message ?? err),
          });
        }
      }
      if (deferred.length > 0) {
        state.queue.unshift(...deferred);
      }
    });
    const safe = next.catch((e) => log.error?.(`orchestrator: pumpQueue ${pubkey.slice(0, 8)} failed: ${e.message}`));
    pumpChains.set(pubkey, safe);
    return safe;
  }

  /**
   * Run `task` in its own Solo chat with `worker`. `resume` re-attaches to a worker that was already
   * woken when this host restarted: its chat, prompt and turn are there. A finished task that goes on
   * (continueTask) has `task.followUp`: posted in the chat it has, instead of the brief in a new one.
   */
  async function startSoloWorker(pubkey, orchMeta, worker, state, task, { resume = false } = {}) {
    const owner = String(orchMeta.owner ?? "").toLowerCase();
    const followUp = resume ? "" : task.followUp || "";
    const channelId = resume || followUp ? task.workerChannelId : randomUUID();
    const chatTitle = soloChatName(task.label, task.runtime, allRuntimes());
    const isAbortedBeforeStart = () =>
      closed || forgetting.has(pubkey) || startingCancelled.has(task.taskId) || TERMINAL_STATUSES.has(task.status);
    const giveUpAt = Date.now() + START_POST_BUDGET_MS;

    if (!resume && task.runtime === "hermes" && !worker.sandboxed && typeof ensureHermes === "function") {
      await ensureHermes(worker.profile || "").catch((e) =>
        log.warn?.(`orchestrator: ensureHermes failed: ${e.message}`),
      );
      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
        return;
      }
    }

    if (!resume) {
      // 1. Pre-configure the worker agent's per-chat settings BEFORE creating the
      //    channel or posting the prompt so the runner routes session/new cleanly.
      //    Tag orchestrated entries with expiresAt and prune expired ones so
      //    chat-settings.json does not grow unbounded over time.
      const nowMs = Date.now();
      const expiresAt = soloTtlSecs > 0 ? nowMs + soloTtlSecs * 1000 : 0;
      await updateChatSettings(await chatSettingsFile(worker.pubkey, worker.meta), (data) => {
        pruneExpiredChatSettingsInPlace(data, nowMs);
        // Not what an earlier turn reported running on (task.model).
        const model = task.requestedModel ?? task.model;
        const effort = task.requestedEffort ?? task.effort;
        data[channelId] = {
          runtime: task.runtime,
          workspace: [task.workspace],
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(followUp ? data[channelId] : {}),
          runtime: task.runtime, // the one that was checked, whatever the file said
          noOrchestrate: true,
          ...(expiresAt ? { expiresAt } : {}),
        };
        return data;
      });

      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
        return;
      }

    }

    if (!resume && !followUp) {
      // 2. Create the private ephemeral Buzz Solo chat with owner + worker agent.
      const chat = {
        pubkey,
        ownerPubkey: owner,
        workerPubkey: worker.pubkey,
        channelId,
        name: chatTitle,
        ttlSeconds: soloTtlSecs,
      };
      await sendWhenAllowed(() => relay.createSoloChat(chat), { isOver: isAbortedBeforeStart, retryMs: postRetryMs, giveUpAt });

      if (closed) return; // ends as interrupted at the next start
      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
        return;
      }

      task.mode = "solo";
      task.workerPubkey = worker.pubkey;
      task.workerName = worker.name;
      task.workerChannelId = channelId;
      task.status = "starting";
      task.updatedAt = Date.now();
      appendTranscript(task, "status", `Opened Solo chat "${chatTitle}" with ${worker.name}.`);
      fileChat(pubkey, state, task);
    }

    // Kept on the task record, so a resumed task carries on.
    const promptQueue = resume && Array.isArray(task.steerPrompts) ? [...task.steerPrompts] : [];
    let posting = []; // the follow-up being posted: still queued until the relay has it
    const saveQueue = () => {
      task.steerPrompts = [...posting, ...promptQueue];
      task.steerQueued = task.steerPrompts.length;
    };
    const seenMessageIds = new Set([task.promptEventId, task.priorReplyId].filter(Boolean));
    let begun = !followUp; // until then, a turn that ends in this chat is one from before
    let turnTimer = null;
    let cancelTimer = null;
    let cancelling = false;
    let timedOut = false;
    let finished = false;
    let settlePromise = null;
    let turnStartedSec = resume && Number(task.turnStartedSec) > 0 ? Number(task.turnStartedSec) : Math.floor(Date.now() / 1000);
    let turnMessages = [];
    let allOutputs = resume && Array.isArray(task.turnOutputs) ? [...task.turnOutputs] : [];
    let unwatch = () => {};
    let pendingWakePath = "";
    let wakeSeq = Number(task.wakeSeq) || 0;
    let nudgeTimer = null;

    const clearPendingWake = () => {
      if (nudgeTimer) {
        clearTimeout(nudgeTimer);
        nudgeTimer = null;
      }
      if (!pendingWakePath) return;
      const p = pendingWakePath;
      pendingWakePath = "";
      void fs.unlink(p).catch(() => {});
    };

    const buildWakePrompt = (promptText, isFollowUp = false) => {
      const header = isFollowUp
        ? `<delegated-worker-followup channel="${channelId}" runtime="${task.runtime}">\n` +
          `Follow-up instruction for your active delegated worker task in Solo chat #${channelId}. If you no longer have the task or your work on it in mind, read this chat first (\`buzz messages get --channel ${channelId}\`).\n` +
          `Complete the follow-up and post your reply directly in channel ${channelId} (use \`buzz messages send --channel ${channelId} --content -\` or a plain final answer). Do not delegate further tasks. Do not @mention anyone (not even the agent that delegated this) — the orchestrator returns your reply to it, and a mention only wakes it for nothing. If you need a decision you can't make yourself, end with one clear question as your answer: it is passed on, and the reply comes to you here.\n` +
          `</delegated-worker-followup>`
        : `<delegated-worker-task channel="${channelId}" runtime="${task.runtime}">\n` +
          `You are running as a Solo-chat worker for "${task.label}" in channel #${channelId} (workspace: ${task.workspace}).\n` +
          `Complete the task below and post your final answer directly in channel ${channelId} (use \`buzz messages send --channel ${channelId} --content -\` or a plain final answer). Do not delegate further tasks. Do not @mention anyone (not even the agent that delegated this) — the orchestrator returns your reply to it, and a mention only wakes it for nothing. If you need a decision you can't make yourself, end with one clear question as your answer: it is passed on, and the reply comes to you here.\n` +
          `The brief below is self-contained. The "Delegated from" link is for the owner; do not read the parent chat unless the brief is missing something essential.\n` +
          `</delegated-worker-task>`;
      return `${header}\n\n${promptText}`;
    };

    const watchWorker = () =>
      workerWatch.watch(task.taskId, {
        workerPubkey: worker.pubkey,
        channelId,
        wakeId: task.wakeId,
        started: task.status === "running",
        onGone: (done) => driver.onTurnDone(done),
      });

    const dropWake = async (promptText, isFollowUp = false) => {
      task.wakeSeq = ++wakeSeq;
      task.wakeId = `orch-${task.taskId}-${wakeSeq}`;
      const wake = await wakeWorker({
        workerPubkey: worker.pubkey,
        wakeId: task.wakeId,
        channelId,
        prompt: buildWakePrompt(promptText, isFollowUp),
        // Asked for in orch_delegate: the worker runs it on these, whatever its chat
        // settings say by then. Not what it reported running on (task.model).
        model: task.requestedModel || "",
        effort: task.requestedEffort || "",
      });
      // Only a wake file can sit unread; a socket wake was acked as queued.
      pendingWakePath = wake?.path || "";
      if (finished || cancelling || timedOut) clearPendingWake();
      else {
        scheduleWakeNudge(pendingWakePath, isFollowUp);
        watchWorker();
        persistSoon(pubkey, state);
      }
      return wake;
    };

    // Fallback for a worker whose pool is asleep (see DEFAULT_WAKE_NUDGE_MS).
    // Unlinking is the claim: the runner claims a wake by deleting the file, so
    // whichever side deletes it first owns the turn and the worker runs once.
    const scheduleWakeNudge = (wakePath, isFollowUp) => {
      if (nudgeTimer) clearTimeout(nudgeTimer);
      nudgeTimer = null;
      if (!wakePath || !(wakeNudgeMs > 0) || worker.pubkey === pubkey) return;
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        void nudgeSleepingWorker(wakePath, isFollowUp);
      }, wakeNudgeMs);
      nudgeTimer.unref?.();
    };

    const nudgeSleepingWorker = async (wakePath, isFollowUp) => {
      if (finished || cancelling || timedOut || closed || pendingWakePath !== wakePath) return;
      try {
        await fs.unlink(wakePath);
      } catch {
        return; // already claimed (or cleared): the worker has it
      }
      if (pendingWakePath === wakePath) pendingWakePath = "";
      if (finished || cancelling || timedOut || closed) return;
      const content = wakeNudgeContent(worker.name, isFollowUp);
      try {
        const nudge = { pubkey, channelId, mentionPubkey: worker.pubkey, content, extraTags: [["t", "buzz.orch.nudge"]] };
        const isOver = () => finished || cancelling || timedOut || closed;
        const sent = await sendWhenAllowed(() => relay.postMessage(nudge), { isOver, retryMs: postRetryMs });
        if (!sent) return;
        if (sent.eventId) seenMessageIds.add(sent.eventId);
        appendTranscript(task, "status", `${worker.name} was asleep and hadn't picked up the wake; mentioned it.`);
        persistSoon(pubkey, state);
      } catch (error) {
        log.warn?.(`orchestrator: wake nudge for ${task.taskId} failed: ${error?.message || error}`);
      }
    };

    const clearTimers = () => {
      if (turnTimer) {
        clearTimeout(turnTimer);
        turnTimer = null;
      }
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
    };

    const resetTurnTimer = (spentMs = 0) => {
      if (turnTimer) clearTimeout(turnTimer);
      const budget = taskTimeouts.get(task.taskId) ?? defaultTimeoutMs;
      turnTimer = setTimeout(() => {
        if (finished || closed) return;
        timedOut = true;
        cancelling = true;
        promptQueue.length = 0;
        task.steerQueued = 0;
        clearPendingWake();
        appendTranscript(task, "status", `Timed out after ${Math.round(budget / 1000)}s; stopping worker.`);
        void cancelWorker(worker.pubkey, channelId).catch(() => {});
        cancelTimer = setTimeout(() => {
          cancelTimer = null;
          void settle({
            status: "timed_out",
            stopReason: task.stopReason || "cancelled",
            error: `Worker timed out after ${budget}ms`,
          });
        }, cancelGraceMs);
        cancelTimer.unref?.();
      }, Math.max(0, budget - spentMs));
      turnTimer.unref?.();
    };

    const combinedOutput = (extraFallback = "") => {
      const chunks = [...allOutputs];
      if (turnMessages.length > 0) {
        chunks.push(turnMessages.map((m) => m.content).filter(Boolean).join("\n\n"));
      } else if (extraFallback) {
        chunks.push(extraFallback);
      }
      const joined = chunks.filter(Boolean).join("\n\n");
      const bytes = Buffer.byteLength(joined, "utf8");
      const text = bytes > MAX_RESULT_BYTES ? clipBytes(joined, MAX_RESULT_BYTES) : joined;
      return { text, bytes };
    };

    const settle = ({ status, stopReason, error, output, outputBytes, parentGone = false }) => {
      if (settlePromise) return settlePromise;
      finished = true;
      task.turnOutputs = [...allOutputs];
      workerWatch.unwatch(task.taskId);
      clearTimers();
      clearPendingWake();
      soloByChannel.delete(channelId);
      try {
        unwatch();
      } catch {}
      const out = output !== undefined ? { text: output, bytes: outputBytes } : combinedOutput();
      settlePromise = finishTask(pubkey, state, task, {
        status,
        stopReason,
        error,
        output: out.text,
        outputBytes: out.bytes,
        parentGone,
      });
      return settlePromise;
    };

    const isPromptEvent = (ev) =>
      Array.isArray(ev?.tags) &&
      ev.tags.some((t) => Array.isArray(t) && t.length >= 2 && t[0] === "t" && t[1] === "buzz.orch.prompt");

    const recordWorkerMessage = (ev) => {
      if (finished || !ev || !ev.id) return;
      if (isPromptEvent(ev)) return;
      if (seenMessageIds.has(ev.id)) return;
      seenMessageIds.add(ev.id);
      const content = String(ev.content ?? "");
      turnMessages.push({ id: ev.id, content, createdAt: ev.created_at || 0 });
      task.replyEventId = ev.id;
      task.link = buzzMessageLink(channelId, ev.id);
      const now = Date.now();
      task.latestStep = { kind: "message", title: snippet(content), at: now };
      task.updatedAt = now;
      // A resumed task reads back messages it already has in its transcript.
      if (!resume || !task.transcript.some((e) => e.kind === "message" && e.text === clipBytes(content, MAX_TRANSCRIPT_ENTRY_BYTES))) appendTranscript(task, "message", content);
      persistSoon(pubkey, state);
    };

    const postVisiblePrompt = async (promptText, { giveUpAt } = {}) => {
      turnMessages = [];
      const send = () => {
        turnStartedSec = Math.floor(Date.now() / 1000);
        return relay.postMessage({
          pubkey,
          channelId,
          content: promptText,
          extraTags: [["t", "buzz.orch.prompt"]],
        });
      };
      const isOver = () => finished || cancelling || timedOut || isAbortedBeforeStart();
      const sent = await sendWhenAllowed(send, { isOver, retryMs: postRetryMs, giveUpAt });
      if (!sent) return null;
      // Saved only now: after a restart during the wait, the turn before is handled again.
      task.turnStartedSec = turnStartedSec;
      task.turnOutputs = [...allOutputs];
      posting = [];
      saveQueue();
      if (sent?.eventId) {
        seenMessageIds.add(sent.eventId);
        if (!task.promptEventId) {
          task.promptEventId = sent.eventId;
          task.link = buzzMessageLink(channelId, sent.eventId);
        }
      }
      appendTranscript(task, "user", promptText);
      task.updatedAt = Date.now();
      void persistNow(pubkey, state);
      return sent;
    };

    const postFollowUp = async (promptText) => {
      const sent = await postVisiblePrompt(promptText);
      if (finished || cancelling || timedOut) return sent;
      await dropWake(promptText, true);
      if (!finished && !cancelling && !timedOut) resetTurnTimer();
      return sent;
    };

    const driver = {
      channelId,
      orchestratorPubkey: pubkey,
      workerPubkey: worker.pubkey,
      task,

      onTurnStart({ model, effort, turnId } = {}) {
        if (finished) return;
        noteTurnStart(task, turnId);
        begun = true;
        pendingWakePath = "";
        workerWatch.seen(task.taskId, { started: true });
        const now = Date.now();
        if (task.status === "starting") {
          task.status = "running";
          task.startedAt = now;
        }
        if (model && !task.model) task.model = String(model);
        if (effort && !task.effort) task.effort = String(effort);
        task.updatedAt = now;
        persistSoon(pubkey, state);
      },

      async onTurnDone({ stopReason = "", error = "", model = "", effort = "", finalText = "", fallbackPosted = false, restarted = false, turnId } = {}) {
        if (finished || closed) return;
        if (!begun && turnId && turnId !== task.wakeId) return;
        noteTurnEnd(task, turnId);
        if (posting.length > 0) return; // another turn in the chat; the follow-up is still on its way
        pendingWakePath = "";
        workerWatch.unwatch(task.taskId); // a follow-up watches again
        if (turnTimer) {
          clearTimeout(turnTimer);
          turnTimer = null;
        }
        if (model && !task.model) task.model = String(model);
        if (effort && !task.effort) task.effort = String(effort);
        if (stopReason) task.stopReason = String(stopReason);

        if (error) {
          if (isAuthError(error)) await recordRuntimeFailure(task.runtime, error);
          // A restart that took this agent's own worker took the turn waiting for it too.
          await settle({ status: "failed", stopReason: task.stopReason || "", error, parentGone: restarted && worker.pubkey === pubkey });
          return;
        }
        if (timedOut) {
          await settle({
            status: "timed_out",
            stopReason: task.stopReason || "cancelled",
            error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms`,
          });
          return;
        }
        if (cancelling || stopReason === "cancelled") {
          await settle({ status: "cancelled", stopReason: "cancelled" });
          return;
        }

        // Pull any reply messages from the relay if WebSocket watch hasn't delivered them yet.
        if (turnMessages.length === 0) {
          const fetchReply = async () => {
            try {
              const msgs = await relay.getMessages({
                pubkey,
                channelId,
                authorPubkey: worker.pubkey,
                since: Math.max(0, turnStartedSec - 2),
              });
              for (const m of msgs) {
                if ((m.created_at || 0) >= turnStartedSec - 2) recordWorkerMessage(m);
              }
            } catch {}
          };
          await fetchReply();
          if (finished || closed) return;
          if (timedOut) {
            await settle({
              status: "timed_out",
              stopReason: task.stopReason || "cancelled",
              error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms`,
            });
            return;
          }
          if (cancelling) {
            await settle({ status: "cancelled", stopReason: "cancelled" });
            return;
          }
          if (turnMessages.length === 0 && fallbackPosted) {
            await sleep(150);
            if (finished || closed) return;
            if (timedOut || cancelling) {
              await settle({
                status: timedOut ? "timed_out" : "cancelled",
                stopReason: "cancelled",
                ...(timedOut ? { error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms` } : {}),
              });
              return;
            }
            await fetchReply();
          }
        }

        if (finished || closed) return;
        if (timedOut || cancelling) {
          await settle({
            status: timedOut ? "timed_out" : "cancelled",
            stopReason: "cancelled",
            ...(timedOut ? { error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms` } : {}),
          });
          return;
        }

        const turnText =
          turnMessages.length > 0
            ? turnMessages.map((m) => m.content).filter(Boolean).join("\n\n")
            : String(finalText || "").trim();

        const refusal = runtimeRefusal(turnText);
        if (refusal) {
          await settle({
            status: "failed",
            stopReason: task.stopReason || "end_turn",
            error: refusal,
            output: turnText,
            outputBytes: Buffer.byteLength(turnText, "utf8"),
          });
          return;
        }

        if (turnText) allOutputs.push(turnText);
        turnMessages = [];

        // If follow-up steer prompts are queued, post + wake the next one in the same Solo chat.
        if (promptQueue.length > 0) {
          const nextPrompt = promptQueue.shift();
          posting = [nextPrompt];
          saveQueue();
          try {
            await postFollowUp(nextPrompt);
            if (finished) return;
            if (timedOut || cancelling) {
              await settle({
                status: timedOut ? "timed_out" : "cancelled",
                stopReason: "cancelled",
                ...(timedOut ? { error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms` } : {}),
              });
            }
          } catch (err) {
            if (finished) return;
            await settle({ status: "failed", error: `Failed to post follow-up prompt: ${err.message ?? err}. ${notDelivered([nextPrompt, ...promptQueue])}` });
          }
          return;
        }

        await clearRuntimeFailure(task.runtime);
        const finalOut = combinedOutput();
        await settle({
          status: "completed",
          stopReason: task.stopReason || "end_turn",
          output: finalOut.text,
          outputBytes: finalOut.bytes,
        });
      },

      steer(nextPrompt) {
        if (finished || cancelling) throw new Error("Cannot steer a task that is ending or finished.");
        if (promptQueue.length >= maxSteers) {
          throw new Error(`Steer queue is full (max ${maxSteers} follow-ups per task).`);
        }
        promptQueue.push(nextPrompt);
        saveQueue();
        task.updatedAt = Date.now();
        void persistNow(pubkey, state);
      },

      async cancel() {
        if (settlePromise) return settlePromise;
        if (finished) return;
        cancelling = true;
        promptQueue.length = 0;
        task.steerQueued = 0;
        clearPendingWake();
        appendTranscript(task, "status", "Cancellation requested.");
        void cancelWorker(worker.pubkey, channelId).catch(() => {});
        await new Promise((resolve) => {
          if (settlePromise) return void settlePromise.then(resolve);
          if (finished) return resolve();
          const done = () => {
            clearTimeout(grace);
            resolve();
          };
          let set = waiters.get(task.taskId);
          if (!set) waiters.set(task.taskId, (set = new Set()));
          set.add(done);
          const grace = setTimeout(() => {
            set.delete(done);
            if (set.size === 0) waiters.delete(task.taskId);
            void settle({ status: "cancelled", stopReason: "cancelled" }).then(resolve);
          }, cancelGraceMs);
          grace.unref?.();
        });
      },

      async failWorkerRemoved() {
        await settle({ status: "failed", error: "Worker agent was removed." });
      },

      /** `keepWake`: buzz-host is stopping; the worker starts (or goes on) without it. */
      async forceClose({ keepWake = false } = {}) {
        finished = true;
        cancelling = true;
        workerWatch.unwatch(task.taskId);
        clearTimers();
        if (keepWake) clearTimeout(nudgeTimer);
        else clearPendingWake();
        soloByChannel.delete(channelId);
        try {
          unwatch();
        } catch {}
      },
    };

    drivers.set(task.taskId, driver);
    soloByChannel.set(channelId, driver);

    if (resume) {
      startingCancelled.delete(task.taskId);
      unwatch = await relay.watchChannel({ pubkey, channelId, authorPubkey: worker.pubkey, onMessage: recordWorkerMessage });
      // What the worker posted before this restart and during it; the watch only brings what comes next.
      const missed = await relay.getMessages({ pubkey, channelId, authorPubkey: worker.pubkey, since: Math.max(0, turnStartedSec - 2) }).catch(() => []);
      missed.forEach(recordWorkerMessage);
      if (finished) return;
      const wakeFile = path.join(dataDir, worker.pubkey, "wake", `${task.wakeId}.json`);
      if (await fs.access(wakeFile).then(() => true, () => false)) {
        pendingWakePath = wakeFile;
        scheduleWakeNudge(wakeFile, wakeSeq > 1);
      }
      watchWorker();
      resetTurnTimer(Date.now() - turnStartedSec * 1000);
      return;
    }

    try {
      // 3. Post the visible task prompt in the Solo chat (no p-tag, so the runner
      //    does not double-trigger) and record its eventId in seenMessageIds
      //    before watching — critical when worker === self.
      const brief = followUp || composeWorkerBrief({
        prompt: task.prompt,
        context: task.context,
        parentLink: buzzMessageLink(task.channelId, task.originEventId),
      });
      const sent = await postVisiblePrompt(brief, { giveUpAt });

      if (closed) return; // ends as interrupted at the next start
      if (!sent || isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await settle({ status: "cancelled", stopReason: "cancelled" });
        return;
      }

      // 4. Watch the Solo chat for worker replies BEFORE writing the wake file.
      unwatch = await relay.watchChannel({
        pubkey,
        channelId,
        authorPubkey: worker.pubkey,
        onMessage: recordWorkerMessage,
      });

      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await settle({ status: "cancelled", stopReason: "cancelled" });
        return;
      }

      // 5. Trigger the worker turn via its operator wake directory ($BUZZ_ACP_WAKE_DIR).
      delete task.followUp;
      await dropWake(brief, Boolean(followUp));
      if (!finished && !cancelling && !timedOut) resetTurnTimer();
    } catch (error) {
      soloByChannel.delete(channelId);
      drivers.delete(task.taskId);
      workerWatch.unwatch(task.taskId);
      clearTimers();
      clearPendingWake();
      try {
        unwatch();
      } catch {}
      throw error;
    }
  }

  async function startRemoteWorker(pubkey, orchMeta, link, worker, state, task, { resume = false } = {}) {
    const owner = String(orchMeta.owner ?? "").toLowerCase();
    const followUp = resume ? "" : task.followUp || ""; // as in startSoloWorker
    const channelId = task.workerChannelId || randomUUID();
    const chatTitle = soloChatName(task.label, task.runtime, allRuntimes());
    const ref = task.remoteRef;
    const failKey = runtimeFailKey(task.runtime, link.machineId);
    const isAbortedBeforeStart = () =>
      closed || forgetting.has(pubkey) || startingCancelled.has(task.taskId) || TERMINAL_STATUSES.has(task.status);
    const giveUpAt = Date.now() + START_POST_BUDGET_MS;

    // 1. Create the private ephemeral Buzz Solo chat (only once per task, so retries
    //    after MAX_CONCURRENCY never create duplicate Solo chats).
    const alreadyCreatedChat = Boolean(task.workerChannelId);
    if (!alreadyCreatedChat) {
      const chat = {
        pubkey,
        ownerPubkey: owner,
        workerPubkey: worker.pubkey,
        channelId,
        name: chatTitle,
        ttlSeconds: soloTtlSecs,
      };
      await sendWhenAllowed(() => relay.createSoloChat(chat), { isOver: isAbortedBeforeStart, retryMs: postRetryMs, giveUpAt });

      if (closed) return { requeued: false };
      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
        return { requeued: false };
      }

      task.mode = "solo";
      task.workerPubkey = worker.pubkey;
      task.workerName = worker.name;
      task.workerChannelId = channelId;
      task.status = "starting";
      task.updatedAt = Date.now();
      appendTranscript(task, "status", `Opened Solo chat "${chatTitle}" with ${worker.name} on ${link.name}.`);
      fileChat(pubkey, state, task);
    }

    // Follow-ups, finished turns' text and the current turn's start are kept on the task
    // record too, so a resumed task (resume: true, after this host restarted) carries on.
    const promptQueue = resume && Array.isArray(task.steerPrompts) ? [...task.steerPrompts] : [];
    const seenMessageIds = new Set([task.promptEventId, task.priorReplyId].filter(Boolean));
    const firstTurnId = `orch-del-${String(ref).replace(/[^A-Za-z0-9_-]/g, "-")}-1`; // the peer's wake id (delegate-executor.mjs)
    let begun = !followUp;
    let turnTimer = null;
    let cancelTimer = null;
    let cancelling = false;
    let timedOut = false;
    let finished = false;
    let settlePromise = null;
    let turnStartedSec = resume && Number(task.turnStartedSec) > 0 ? Number(task.turnStartedSec) : Math.floor(Date.now() / 1000);
    let turnMessages = [];
    let allOutputs = resume && Array.isArray(task.turnOutputs) ? [...task.turnOutputs] : [];
    let unwatch = () => {};
    let followSeq = resume ? Number(task.followSeq) || 0 : 0;
    const nudgedWakes = new Set();
    let linkLostTimer = null;
    let posting = []; // the follow-up being posted: still queued until the relay has it
    const saveQueue = () => {
      task.steerPrompts = [...posting, ...promptQueue];
      task.steerQueued = task.steerPrompts.length;
    };
    if (resume) task.steerQueued = promptQueue.length;

    const clearTimers = () => {
      if (turnTimer) {
        clearTimeout(turnTimer);
        turnTimer = null;
      }
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
    };

    const resetTurnTimer = () => {
      if (turnTimer) clearTimeout(turnTimer);
      const budget = taskTimeouts.get(task.taskId) ?? defaultTimeoutMs;
      turnTimer = setTimeout(() => {
        if (finished || closed) return;
        timedOut = true;
        cancelling = true;
        promptQueue.length = 0;
        task.steerQueued = 0;
        if (!links.isConnected(link.id)) {
          queuePendingRemoteOp(pendingRemoteCancels, link.id, ref);
          const msg = `${link.name} unreachable; ${link.name} stops the worker within 10 min`;
          appendTranscript(task, "status", `Timed out while ${link.name} was unreachable.`);
          void settle({ status: "timed_out", stopReason: task.stopReason || "cancelled", error: msg });
          return;
        }
        appendTranscript(task, "status", `Timed out after ${Math.round(budget / 1000)}s; stopping remote worker on ${link.name}.`);
        void links.call(link.id, "delegate.cancel", { ref }).catch(() => {
          queuePendingRemoteOp(pendingRemoteCancels, link.id, ref);
        });
        cancelTimer = setTimeout(() => {
          cancelTimer = null;
          void settle({
            status: "timed_out",
            stopReason: task.stopReason || "cancelled",
            error: `Worker timed out after ${budget}ms`,
          });
        }, cancelGraceMs);
        cancelTimer.unref?.();
      }, budget);
      turnTimer.unref?.();
    };

    const combinedOutput = (extraFallback = "") => {
      const chunks = [...allOutputs];
      if (turnMessages.length > 0) {
        chunks.push(turnMessages.map((m) => m.content).filter(Boolean).join("\n\n"));
      } else if (extraFallback) {
        chunks.push(extraFallback);
      }
      const joined = chunks.filter(Boolean).join("\n\n");
      const bytes = Buffer.byteLength(joined, "utf8");
      const text = bytes > MAX_RESULT_BYTES ? clipBytes(joined, MAX_RESULT_BYTES) : joined;
      return { text, bytes };
    };

    const settle = ({ status, stopReason, error, output, outputBytes, skipRelease = false }) => {
      if (settlePromise) return settlePromise;
      finished = true;
      task.turnOutputs = [...allOutputs];
      clearTimers();
      clearTimeout(linkLostTimer);
      remoteByRef.delete(ref);
      soloByChannel.delete(channelId);
      try {
        unwatch();
      } catch {}
      const out = output !== undefined ? { text: output, bytes: outputBytes } : combinedOutput();
      settlePromise = (async () => {
        if (!skipRelease) {
          await releaseRemoteRef(link.id, ref);
        } else {
          links.untrackRef(link.id, ref);
        }
        await finishTask(pubkey, state, task, {
          status,
          stopReason,
          error,
          output: out.text,
          outputBytes: out.bytes,
        });
      })();
      return settlePromise;
    };

    const isPromptEvent = (ev) =>
      Array.isArray(ev?.tags) &&
      ev.tags.some((t) => Array.isArray(t) && t.length >= 2 && t[0] === "t" && t[1] === "buzz.orch.prompt");

    const recordWorkerMessage = (ev) => {
      if (finished || !ev || !ev.id) return;
      if (isPromptEvent(ev)) return;
      if (seenMessageIds.has(ev.id)) return;
      seenMessageIds.add(ev.id);
      const content = String(ev.content ?? "");
      turnMessages.push({ id: ev.id, content, createdAt: ev.created_at || 0 });
      task.replyEventId = ev.id;
      task.link = buzzMessageLink(channelId, ev.id);
      const now = Date.now();
      task.latestStep = { kind: "message", title: snippet(content), at: now };
      task.updatedAt = now;
      appendTranscript(task, "message", content);
      persistSoon(pubkey, state);
    };

    const postVisiblePrompt = async (promptText, { giveUpAt } = {}) => {
      turnMessages = [];
      const send = () => {
        turnStartedSec = Math.floor(Date.now() / 1000);
        return relay.postMessage({
          pubkey,
          channelId,
          content: promptText,
          extraTags: [["t", "buzz.orch.prompt"]],
        });
      };
      const isOver = () => finished || cancelling || timedOut || isAbortedBeforeStart();
      const sent = await sendWhenAllowed(send, { isOver, retryMs: postRetryMs, giveUpAt });
      if (!sent) return null;
      // Saved only now: after a restart during the wait, the turn before is handled again.
      task.turnStartedSec = turnStartedSec;
      task.turnOutputs = [...allOutputs];
      posting = [];
      saveQueue();
      if (sent?.eventId) {
        seenMessageIds.add(sent.eventId);
        if (!task.promptEventId) {
          task.promptEventId = sent.eventId;
          task.link = buzzMessageLink(channelId, sent.eventId);
        }
      }
      appendTranscript(task, "user", promptText);
      task.updatedAt = Date.now();
      void persistNow(pubkey, state);
      return sent;
    };

    const driver = {
      channelId,
      orchestratorPubkey: pubkey,
      workerPubkey: worker.pubkey,
      linkId: link.id,
      remoteRef: ref,
      task,

      onTurnStart({ model, effort, turnId } = {}) {
        if (finished) return;
        noteTurnStart(task, turnId);
        begun = true;
        const now = Date.now();
        if (task.status === "starting") {
          task.status = "running";
          task.startedAt = now;
        }
        if (model && !task.model) task.model = String(model);
        if (effort && !task.effort) task.effort = String(effort);
        task.updatedAt = now;
        persistSoon(pubkey, state);
      },

      async onTurnDone({ stopReason = "", error = "", model = "", effort = "", finalText = "", fallbackPosted = false, turnId } = {}) {
        if (finished || closed) return;
        if (!begun && turnId && turnId !== firstTurnId) return;
        noteTurnEnd(task, turnId);
        if (posting.length > 0) return; // another turn in the chat; the follow-up is still on its way
        if (turnTimer) {
          clearTimeout(turnTimer);
          turnTimer = null;
        }
        if (model && !task.model) task.model = String(model);
        if (effort && !task.effort) task.effort = String(effort);
        if (stopReason) task.stopReason = String(stopReason);

        if (error) {
          if (isAuthError(error)) await recordRuntimeFailure(failKey, error);
          await settle({ status: "failed", stopReason: task.stopReason || "", error });
          return;
        }
        if (timedOut) {
          await settle({
            status: "timed_out",
            stopReason: task.stopReason || "cancelled",
            error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms`,
          });
          return;
        }
        if (cancelling || stopReason === "cancelled") {
          await settle({ status: "cancelled", stopReason: "cancelled" });
          return;
        }

        if (turnMessages.length === 0) {
          const fetchReply = async () => {
            try {
              const msgs = await relay.getMessages({
                pubkey,
                channelId,
                authorPubkey: worker.pubkey,
                since: Math.max(0, turnStartedSec - 2),
              });
              for (const m of msgs) {
                if ((m.created_at || 0) >= turnStartedSec - 2) recordWorkerMessage(m);
              }
            } catch {}
          };
          await fetchReply();
          if (finished || closed) return;
          if (turnMessages.length === 0 && fallbackPosted) {
            await sleep(150);
            if (finished || closed) return;
            await fetchReply();
          }
        }
        if (finished || closed) return;
        if (timedOut || cancelling) {
          await settle({
            status: timedOut ? "timed_out" : "cancelled",
            stopReason: "cancelled",
            ...(timedOut ? { error: `Worker timed out after ${taskTimeouts.get(task.taskId) ?? defaultTimeoutMs}ms` } : {}),
          });
          return;
        }

        const turnText =
          turnMessages.length > 0
            ? turnMessages.map((m) => m.content).filter(Boolean).join("\n\n")
            : String(finalText || "").trim();

        const refusal = runtimeRefusal(turnText);
        if (refusal) {
          await settle({
            status: "failed",
            stopReason: task.stopReason || "end_turn",
            error: refusal,
            output: turnText,
            outputBytes: Buffer.byteLength(turnText, "utf8"),
          });
          return;
        }

        if (turnText) allOutputs.push(turnText);
        turnMessages = [];

        if (promptQueue.length > 0) {
          const nextPrompt = promptQueue.shift();
          posting = [nextPrompt];
          saveQueue();
          try {
            await postVisiblePrompt(nextPrompt);
            if (finished || cancelling || timedOut) return;
            task.followSeq = ++followSeq;
            await links.call(link.id, "delegate.followup", { ref, prompt: nextPrompt, seq: followSeq });
            if (!finished && !cancelling && !timedOut) resetTurnTimer();
          } catch (err) {
            if (finished) return;
            // Once it is in the chat, the peer may have it too: only its answer is missing.
            const undelivered = [...posting, ...promptQueue];
            const maybe = posting.length ? "" : ` ${link.name} may have got "${snippet(nextPrompt)}" all the same; look in the worker's chat before sending it again.`;
            await settle({ status: "failed", error: `Failed to send remote follow-up: ${err.message ?? err}.${maybe}${undelivered.length ? ` ${notDelivered(undelivered)}` : ""}` });
          }
          return;
        }

        await clearRuntimeFailure(failKey);
        const finalOut = combinedOutput();
        await settle({
          status: "completed",
          stopReason: task.stopReason || "end_turn",
          output: finalOut.text,
          outputBytes: finalOut.bytes,
        });
      },

      async onRemoteEnded({ reason = "ended", error = "" } = {}) {
        if (finished || closed) return;
        if (reason === "interrupted") {
          await settle({
            status: "interrupted",
            stopReason: "",
            error: error || `${link.name} restarted`,
            skipRelease: true,
          });
          return;
        }
        if (reason === "max_task_timeout") {
          await settle({
            status: "timed_out",
            stopReason: "cancelled",
            error: error || `${link.name} hit maxTaskMs ceiling`,
            skipRelease: true,
          });
          return;
        }
        await settle({
          status: "failed",
          stopReason: "",
          error: error || `Remote host ${link.name} ended task (${reason})`,
          skipRelease: true,
        });
      },

      // B claimed back a wake file the worker's sleeping pool never picked up;
      // mention the worker once (per wake) so the relay event wakes it.
      async onWakeUnclaimed({ wakeSeq = 0, followUp = false } = {}) {
        if (finished || cancelling || timedOut || closed) return;
        const key = Number(wakeSeq) || 0;
        if (nudgedWakes.has(key)) return;
        nudgedWakes.add(key);
        try {
          const nudge = {
            pubkey,
            channelId,
            mentionPubkey: worker.pubkey,
            content: wakeNudgeContent(worker.name, followUp === true),
            extraTags: [["t", "buzz.orch.nudge"]],
          };
          const isOver = () => finished || cancelling || timedOut || closed;
          const sent = await sendWhenAllowed(() => relay.postMessage(nudge), { isOver, retryMs: postRetryMs });
          if (!sent) return;
          if (sent.eventId) seenMessageIds.add(sent.eventId);
          appendTranscript(task, "status", `${worker.name} on ${link.name} was asleep and hadn't picked up the wake; mentioned it.`);
          task.updatedAt = Date.now();
          persistSoon(pubkey, state);
        } catch (error) {
          log.warn?.(`orchestrator: remote wake nudge for ${task.taskId} failed: ${error?.message || error}`);
        }
      },

      onLinkDisconnect() {
        if (finished) return;
        appendTranscript(task, "status", `link to ${link.name} lost; reconnecting`);
        task.updatedAt = Date.now();
        persistSoon(pubkey, state);
        linkLostTimer ??= setTimeout(() => {
          linkLostTimer = null;
          if (finished || closed || links.isConnected(link.id)) return;
          queuePendingRemoteOp(pendingRemoteCancels, link.id, ref);
          void driver.onRemoteEnded({ reason: "unreachable", error: `${link.name} has been out of reach for ${Math.round(linkLostMs / 60_000)} minutes, so it has stopped the worker. Anything it posted is in its chat.` });
        }, linkLostMs);
        linkLostTimer.unref?.();
      },

      onLinkReconnect() {
        clearTimeout(linkLostTimer);
        linkLostTimer = null;
      },

      // The last peer event seq applied, so a resume after our restart replays only the rest.
      noteSeq(seq) {
        const n = Number(seq) || 0;
        if (n <= (Number(task.remoteSeq) || 0)) return;
        task.remoteSeq = n;
        persistSoon(pubkey, state);
      },

      steer(nextPrompt) {
        if (finished || cancelling) throw new Error("Cannot steer a task that is ending or finished.");
        if (promptQueue.length >= maxSteers) {
          throw new Error(`Steer queue is full (max ${maxSteers} follow-ups per task).`);
        }
        promptQueue.push(nextPrompt);
        saveQueue();
        task.updatedAt = Date.now();
        void persistNow(pubkey, state);
      },

      async cancel() {
        if (settlePromise) return settlePromise;
        if (finished) return;
        cancelling = true;
        promptQueue.length = 0;
        task.steerQueued = 0;
        appendTranscript(task, "status", "Cancellation requested.");
        if (links.isConnected(link.id)) {
          void links.call(link.id, "delegate.cancel", { ref }).catch(() => {
            queuePendingRemoteOp(pendingRemoteCancels, link.id, ref);
          });
        } else {
          queuePendingRemoteOp(pendingRemoteCancels, link.id, ref);
        }
        await new Promise((resolve) => {
          if (settlePromise) return void settlePromise.then(resolve);
          if (finished) return resolve();
          const done = () => {
            clearTimeout(grace);
            resolve();
          };
          let set = waiters.get(task.taskId);
          if (!set) waiters.set(task.taskId, (set = new Set()));
          set.add(done);
          const grace = setTimeout(() => {
            set.delete(done);
            if (set.size === 0) waiters.delete(task.taskId);
            void settle({ status: "cancelled", stopReason: "cancelled" }).then(resolve);
          }, cancelGraceMs);
          grace.unref?.();
        });
      },

      async forceClose() {
        finished = true;
        cancelling = true;
        clearTimers();
        clearTimeout(linkLostTimer);
        remoteByRef.delete(ref);
        soloByChannel.delete(channelId);
        links.untrackRef(link.id, ref);
        try {
          unwatch();
        } catch {}
      },
    };

    drivers.set(task.taskId, driver);
    remoteByRef.set(ref, driver);
    soloByChannel.set(channelId, driver);

    let startSent = false;
    try {
      const brief = followUp || composeWorkerBrief({
        prompt: task.prompt,
        context: task.context,
        parentLink: buzzMessageLink(task.channelId, task.originEventId),
      });
      if (!alreadyCreatedChat || (followUp && !task.followUpPosted)) {
        const sent = await postVisiblePrompt(brief, { giveUpAt });
        if (closed) return { requeued: false };
        if (!sent || isAbortedBeforeStart()) {
          startingCancelled.delete(task.taskId);
          await settle({ status: "cancelled", stopReason: "cancelled", skipRelease: true });
          return { requeued: false };
        }
        if (followUp) task.followUpPosted = true;
      }

      unwatch = await relay.watchChannel({
        pubkey,
        channelId,
        authorPubkey: worker.pubkey,
        onMessage: recordWorkerMessage,
      });

      if (isAbortedBeforeStart()) {
        startingCancelled.delete(task.taskId);
        await settle({ status: "cancelled", stopReason: "cancelled", skipRelease: true });
        return { requeued: false };
      }

      if (resume) {
        // Already started on the peer: replay what it sent while we were down. Its
        // turn_done/ended settle the task through this driver, as live events would.
        resetTurnTimer();
        await resyncRemote(link, task, driver, state);
        return { requeued: false };
      }

      const auth = await createSignedStartAuth({
        pubkey,
        targetMachineId: link.machineId,
        ref,
        channelId,
        workerPubkey: worker.pubkey,
      });

      const model = task.requestedModel ?? task.model;
      const effort = task.requestedEffort ?? task.effort;
      links.trackRef(link.id, ref, 0, { starting: true });
      startSent = true;
      const started = await links.call(link.id, "delegate.start", {
        ref,
        auth,
        workerPubkey: worker.pubkey,
        channelId,
        runtime: task.runtime,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(task.workspace ? { workspace: task.workspace } : {}),
        label: task.label,
        prompt: brief,
        ...(followUp ? { followUp: true } : {}),
      });
      delete task.followUp;
      delete task.followUpPosted;
      if (!finished) links.trackRef(link.id, ref);
      if (started?.workspace) {
        task.workspace = started.workspace;
        persistSoon(pubkey, state);
      }
      if (!finished && !cancelling && !timedOut) resetTurnTimer();
      return { requeued: false };
    } catch (error) {
      soloByChannel.delete(channelId);
      remoteByRef.delete(ref);
      drivers.delete(task.taskId);
      links.untrackRef(link.id, ref);
      clearTimers();
      try {
        unwatch();
      } catch {}
      if (/MAX_CONCURRENCY/i.test(String(error?.message ?? error))) {
        task.status = "queued";
        task.updatedAt = Date.now();
        appendTranscript(task, "status", `Queued waiting for a free slot on ${link.name}.`);
        await persistNow(pubkey, state);
        return { requeued: true };
      }
      // The peer may have started it before the link dropped: failed here, it is stopped there too.
      if (startSent) void releaseRemoteRef(link.id, ref);
      throw error;
    }
  }

  const RESYNC_RETRY_MS = 15_000;
  const RESYNC_GIVE_UP_MS = 15 * 60_000; // past the peer's 10-min lease, it has dropped the task

  /** Replay a resumed remote task's missed events; retry while the peer is unreachable. */
  async function resyncRemote(link, task, driver, state, startedAt = Date.now()) {
    if (TERMINAL_STATUSES.has(task.status) || remoteByRef.get(task.remoteRef) !== driver) return;
    try {
      const synced = await links.resync(link.id, { [task.remoteRef]: Number(task.remoteSeq) || 0 });
      const item = (synced?.tasks ?? []).find((t) => t?.ref === task.remoteRef);
      if (!TERMINAL_STATUSES.has(task.status)) {
        appendTranscript(task, "status", `Resynced with ${link.name} (${item?.phase || "unknown"}); waiting for the result.`);
        task.updatedAt = Date.now();
        persistSoon(task.agentPubkey, state);
      }
    } catch (error) {
      if (TERMINAL_STATUSES.has(task.status) || remoteByRef.get(task.remoteRef) !== driver) return;
      if (Date.now() - startedAt >= RESYNC_GIVE_UP_MS) {
        await driver.onRemoteEnded({ reason: "interrupted", error: `buzz-host restarted and couldn't reach ${link.name} again: ${error?.message || error}` });
        return;
      }
      log.warn?.(`orchestrator: resync of ${task.taskId} with ${link.name} failed (${error?.message || error}); retrying`);
      const timer = setTimeout(() => void resyncRemote(link, task, driver, state, startedAt), RESYNC_RETRY_MS);
      timer.unref?.();
    }
  }

  /** Re-attach a remote task that was live when this host restarted (see loadAgent). */
  async function resumeRemoteTask(pubkey, state, task) {
    if (closed || TERMINAL_STATUSES.has(task.status)) {
      startingCancelled.delete(task.taskId);
      return;
    }
    const link = await links.resolveHost(task.host.linkId).catch(() => null);
    if (!link || link.status === "revoked" || link.status === "expired") {
      await finishTask(pubkey, state, task, {
        status: "interrupted",
        error: link ? `Host ${link.name} delegate token ${link.status}.` : `Peer link "${task.host.name}" was removed.`,
      });
      return;
    }
    const orchMeta = await readJson(agentMetaFile(pubkey), null);
    taskTimeouts.set(task.taskId, Number(task.timeoutMs) > 0 ? Number(task.timeoutMs) : defaultTimeoutMs);
    try {
      await startRemoteWorker(pubkey, orchMeta ?? {}, link, { pubkey: task.workerPubkey, name: task.workerName }, state, task, { resume: true });
    } catch (error) {
      await finishTask(pubkey, state, task, { status: "interrupted", error: `Resume after restart failed: ${error?.message || error}` });
      void releaseRemoteRef(link.id, task.remoteRef);
    }
  }

  /**
   * The peer reports on a task that ended here because the peer had no record of it: it runs there
   * after all. Follow it again, with all the peer has on it.
   */
  async function reviveRemoteTask(linkId, ref) {
    for (const [pubkey, loading] of loaded) {
      const state = await loading.catch(() => null);
      const task = [...(state?.tasks.values() ?? [])].find((t) => t.remoteRef === ref);
      if (!task) continue;
      if (closed || task.status !== "interrupted" || task.host?.linkId !== linkId || !PEER_LOST_TASK.test(task.error)) return;
      task.status = "starting";
      task.revived = (Number(task.revived) || 0) + 1; // its end is told again: a wake id runs only once
      task.error = "";
      task.endedAt = 0;
      task.updatedAt = Date.now();
      appendTranscript(task, "status", `${task.host.name} is working on it after all; waiting for the result.`);
      await persistNow(pubkey, state);
      return resumeRemoteTask(pubkey, state, task);
    }
  }

  /** Re-attach a local task whose worker was already woken when this host restarted (see loadAgent). */
  async function resumeSoloTask(pubkey, state, task) {
    if (closed || TERMINAL_STATUSES.has(task.status)) return;
    taskTimeouts.set(task.taskId, Number(task.timeoutMs) > 0 ? Number(task.timeoutMs) : defaultTimeoutMs);
    try {
      const orchMeta = (await readJson(agentMetaFile(pubkey), null)) ?? {};
      const { worker, error } = await resolveTargetAgent(pubkey, orchMeta, task.workerPubkey);
      if (!worker) throw new Error(error);
      if (TERMINAL_STATUSES.has(task.status)) return;
      await startSoloWorker(pubkey, orchMeta, worker, state, task, { resume: true });
    } catch (error) {
      await finishTask(pubkey, state, task, { status: "interrupted", error: `Resume after restart failed: ${error?.message || error}` });
    }
  }

  /** At startup: load every agent with a live task, so it is followed without waiting for an orch_* call. */
  async function resumeTasks() {
    const files = await fs.readdir(stateDir).catch(() => []);
    let resumed = 0;
    for (const name of files) {
      const pubkey = name.endsWith(".json") ? name.slice(0, -5).toLowerCase() : "";
      if (!HEX64.test(pubkey)) continue;
      const saved = await readJson(agentFile(pubkey), null);
      const live = (Array.isArray(saved?.tasks) ? saved.tasks : []).some((t) => ACTIVE_STATUSES.has(t?.status));
      if (!live) continue;
      await loadAgent(pubkey).catch((error) => log.warn?.(`orchestrator: resume ${pubkey.slice(0, 8)}: ${error.message}`));
      resumed += 1;
    }
    return resumed;
  }

  /** The chat that hears of a task: where it was continued last, else where it was started. */
  const toldChat = (task) => task.continuedIn || task.chat;

  /** wakeOnDone: tell the parent chat its task ended, unless the parent is already in orch_wait for it. */
  async function wakeParentOnDone(task) {
    if (!task.wakeOnDone || task.cancelRequested || !task.channelId || !HEX64.test(String(task.agentPubkey ?? ""))) return;
    // The owner's DM is always woken: an orch_wait for one of its tasks is in another chat.
    if (waiters.get(task.taskId)?.size && !task.ownerDm) return;
    const { channelId, threadRootId } = parseChat(toldChat(task));
    const where = task.host?.name ? ` on ${task.host.name}` : "";
    const result = task.result?.text ? `\n\nResult:\n${clipBytes(task.result.text, 4_000)}` : "";
    const error = task.error ? `\nError: ${task.error}` : "";
    const prompt = `Delegated task "${task.label}" (${task.taskId}${where}) ended: ${task.status}.${error}${result}\n\nUse orch_status ${task.taskId} for the full transcript, then carry on with the work it was for. If the result is a question your owner has to answer, ask them here in your own words and end your turn; when they reply, pass it on with orch_steer ${task.taskId}, and the worker goes on in the same chat.`;
    try {
      await wakeWorker({ workerPubkey: task.agentPubkey, wakeId: `orch-done-${task.taskId}${task.revived ? `-${task.revived}` : ""}`, channelId, root: threadRootId, prompt });
    } catch (error) {
      log.warn?.(`orchestrator: completion wake for ${task.taskId} failed: ${error?.message || error}`);
    }
  }

  async function finishTask(pubkey, state, task, { status, stopReason, error, output, outputBytes, parentGone = false }) {
    if (TERMINAL_STATUSES.has(task.status)) return;
    drivers.delete(task.taskId);
    if (task.workerChannelId) soloByChannel.delete(task.workerChannelId);
    taskTimeouts.delete(task.taskId);
    const now = Date.now();
    if (!task.startedAt && task.status !== "queued") task.startedAt = task.createdAt || now;
    task.status = status;
    if (stopReason !== undefined) task.stopReason = stopReason;
    if (error) task.error = String(error);
    task.steerQueued = 0;
    task.endedAt = now;
    task.updatedAt = now;
    if (typeof output === "string" && (output.length > 0 || status === "completed")) {
      const bytes = Number.isFinite(outputBytes) ? outputBytes : Buffer.byteLength(output, "utf8");
      task.result = { text: output, bytes };
    }
    appendTranscript(
      task,
      "status",
      status === "completed"
        ? `Completed (${task.stopReason || "end_turn"}).`
        : error
          ? `${status}: ${error}`
          : `Ended (${status}).`,
    );
    const { revived } = task;
    await persistNow(pubkey, state);
    // Revived meanwhile (reviveRemoteTask): its new end is the one to tell, under the wake id this one would take.
    if (task.revived !== revived) return;
    // Checked before notifyWaiters clears them: an orch_wait in progress already gets the result.
    const waited = Boolean(waiters.get(task.taskId)?.size);
    notifyWaiters(task.taskId, { closed: false });
    if (!waited || parentGone || task.ownerDm) void wakeParentOnDone(task);
    void pumpQueue(pubkey);
  }

  // ---------- internal runner lifecycle hooks ----------

  /** A worker's current step (its short label only), kept in memory. The same step is sent again now and then. */
  function noteStep({ task }, { turnId: rawTurnId, title: raw, at } = {}) {
    const title = compactLabel(raw);
    if (closed || !title || TERMINAL_STATUSES.has(task.status)) return;
    const turnId = turnIdOf(rawTurnId);
    const live = liveSteps.get(task) ?? { turnId: "", ended: "" };
    // A late report of a turn that is over.
    if (turnId && (turnId === live.ended || (live.turnId && turnId !== live.turnId))) return;
    const key = JSON.stringify([turnId, at, title]);
    if (live.key === key) return;
    // This host's clock: the worker's may be another machine's.
    liveSteps.set(task, { turnId: live.turnId || turnId, ended: live.ended, key, step: { kind: "tool", title, at: Date.now() } });
    const pubkey = task.agentPubkey;
    if (stepNotices.has(pubkey)) return;
    const timer = setTimeout(() => {
      stepNotices.delete(pubkey);
      try {
        if (!closed) onChange(pubkey);
      } catch {
        // A listener's failure is its own.
      }
    }, stepNoticeMs);
    timer.unref?.();
    stepNotices.set(pubkey, timer);
  }

  function handleProxyTurnEvent(rawWorkerPubkey, name, args = {}) {
    const workerPubkey = checkPubkey(rawWorkerPubkey);
    const channelId = typeof args.channel === "string" ? args.channel.trim() : "";
    if (!UUID_RE.test(channelId)) return JSON.stringify({ ok: false });
    const driver = soloByChannel.get(channelId);
    if (!driver || driver.workerPubkey !== workerPubkey) {
      return JSON.stringify({ ok: false });
    }
    if (name === "_acp_turn_start") {
      driver.onTurnStart(args);
      return JSON.stringify({ ok: true });
    }
    if (name === "_acp_turn_step") {
      noteStep(driver, args);
      return JSON.stringify({ ok: true });
    }
    if (name === "_acp_turn_done") {
      void driver.onTurnDone(args);
      return JSON.stringify({ ok: true });
    }
    return JSON.stringify({ ok: false });
  }

  // ---------- tool implementations ----------

  async function capabilities(rawPubkey, { retry = false } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    const orchMeta = await requireOptIn(pubkey);
    if (retry === true) await clearRuntimeFailure();
    const agents = await listEligibleAgents(pubkey, orchMeta);
    const defaultAgent = agents.find((a) => a.self) || null;
    const state = await loadAgent(pubkey);
    const customOk = await ownerOnlyOk(orchMeta);
    const runtimes = await Promise.all(
      Object.entries(allRuntimes()).filter(([id]) => customOk || !isCustomId(id)).map(async ([id, info]) => {
        const fail = await activeAuthFailure(id);
        if (fail) {
          return { id, title: info.title, available: false, reason: fail.reason, models: null, current: "" };
        }
        let models = null;
        let current = "";
        if (typeof catalog === "function") {
          const probePromise = Promise.resolve()
            .then(() => catalog(id))
            .catch(async (error) => {
              if (isAuthError(error)) await recordRuntimeFailure(id, error.message);
              return { __error: error };
            });
          let timer;
          const res = await Promise.race([
            probePromise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), catalogBudgetMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
          if (res?.__error) {
            if (isAuthError(res.__error)) {
              return {
                id,
                title: info.title,
                available: false,
                reason: String(res.__error.message ?? res.__error),
                models: null,
                current: "",
              };
            }
          } else if (res && typeof res === "object") {
            models = Array.isArray(res.models) ? res.models : null;
            current = String(res.current ?? "");
          }
        }
        return { id, title: info.title, available: true, reason: "", models, current };
      }),
    );
    const all = [...state.tasks.values()];
    const activeTasks = all
      .filter((t) => ACTIVE_STATUSES.has(t.status))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const active = activeTasks.filter((t) => LIVE_STATUSES.has(t.status)).length;
    const queued = activeTasks.filter((t) => t.status === "queued").length;

    // A sandboxed orchestrator's workers run only Docker runtimes within its guest token.
    if (isSandboxed(orchMeta)) {
      const allowed = await allowedSandboxRuntimes(orchMeta);
      for (let i = 0; i < runtimes.length; i++) {
        if (!allowed.includes(runtimes[i].id)) {
          runtimes[i] = { ...runtimes[i], available: false, reason: "not available to sandboxed agents", models: null, current: "" };
        }
      }
    }

    let hosts = [];
    if (links && !isSandboxed(orchMeta)) {
      const { links: savedLinks } = await links.list();
      hosts = await Promise.all(
        savedLinks.map(async (link) => {
          const applyHostFailures = async (rawRuntimes) => {
            if (!Array.isArray(rawRuntimes)) return [];
            return Promise.all(
              rawRuntimes.map(async (rt) => {
                const fail = await activeAuthFailure(runtimeFailKey(rt.id, link.machineId));
                if (fail) {
                  return { ...rt, available: false, reason: fail.reason };
                }
                return rt;
              }),
            );
          };
          if (link.status === "revoked" || link.status === "expired" || link.status === "identity_mismatch") {
            const cached = link.lastCapabilities;
            return {
              host: link.name,
              machineId: link.machineId,
              linkId: link.id,
              online: false,
              lastSeenAt: link.lastSeenAt,
              limits: cached?.limits ?? null,
              agents: cached?.agents ?? [],
              runtimes: await applyHostFailures(cached?.runtimes),
              error: link.status,
            };
          }
          try {
            let timer;
            const res = await Promise.race([
              links.hello(link.id, { timeoutMs: catalogBudgetMs }),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" })), catalogBudgetMs);
                timer.unref?.();
              }),
            ]).finally(() => {
              if (timer) clearTimeout(timer);
            });
            return {
              host: link.name,
              machineId: link.machineId,
              linkId: link.id,
              online: true,
              lastSeenAt: new Date().toISOString(),
              limits: res.limits ?? null,
              agents: Array.isArray(res.agents) ? res.agents : [],
              runtimes: await applyHostFailures(res.runtimes),
            };
          } catch (err) {
            const freshLink = (await links.resolveHost(link.id)) ?? link;
            const cached = freshLink.lastCapabilities;
            const errCode =
              err?.code === "TOKEN_REVOKED" || freshLink.status === "revoked"
                ? "revoked"
                : err?.code === "TOKEN_EXPIRED" || freshLink.status === "expired"
                  ? "expired"
                  : "unreachable";
            return {
              host: freshLink.name,
              machineId: freshLink.machineId,
              linkId: freshLink.id,
              online: false,
              lastSeenAt: freshLink.lastSeenAt,
              limits: cached?.limits ?? null,
              agents: cached?.agents ?? [],
              runtimes: await applyHostFailures(cached?.runtimes),
              error: errCode,
            };
          }
        }),
      );
    }

    return {
      mode: "solo",
      defaultAgent: defaultAgent
        ? {
            pubkey: defaultAgent.pubkey,
            name: defaultAgent.name,
            concurrency: defaultAgent.concurrency,
            runtime: defaultAgent.runtime,
          }
        : null,
      agents: agents.map((a) => ({
        pubkey: a.pubkey,
        name: a.name,
        concurrency: a.concurrency,
        runtime: a.runtime,
        self: a.self,
      })),
      runtimes,
      hosts,
      limit: maxLive,
      maxDepth: MAX_DEPTH,
      active,
      queued,
      tasks: activeTasks.map(toSummaryView),
    };
  }

  function resolveRemoteAgent(linkName, agents, specRaw) {
    const list = Array.isArray(agents) ? agents : [];
    const spec = typeof specRaw === "string" ? specRaw.trim() : "";
    if (!spec) {
      if (list.length === 1) return list[0];
      if (list.length === 0) throw new Error(`Host ${linkName} has no eligible agents for this delegate token.`);
      throw new Error(
        `Host ${linkName} has multiple eligible agents (${list.map((a) => a.name).join(", ")}); specify \`agent\`.`,
      );
    }
    const lower = spec.toLowerCase();
    if (HEX64.test(lower)) {
      const hit = list.find((a) => a.pubkey.toLowerCase() === lower);
      if (!hit) throw new Error(`Agent ${lower.slice(0, 8)} is not eligible on host ${linkName}.`);
      return hit;
    }
    const cleanName = lower.replace(/^@/, "");
    const matches = list.filter((a) => String(a.name || "").toLowerCase() === cleanName);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`Multiple eligible agents on ${linkName} are named "${spec}". Pass the agent's 64-hex pubkey.`);
    }
    throw new Error(
      `Unknown agent "${spec}" on host ${linkName}. Eligible agents: ${list.map((a) => a.name).join(", ") || "none"}.`,
    );
  }

  /** A paired host that can take a task on `runtime` now, and the agent there. */
  async function remoteTarget(hostSpec, runtime, agentSpec) {
    if (!links) throw new Error("Cross-machine delegation is not configured on this host.");
    const link = await links.resolveHost(hostSpec);
    if (!link) {
      const { links: allLinks } = await links.list();
      const names = allLinks.map((l) => l.name).join(", ") || "none";
      throw new Error(`Unknown host "${hostSpec}". Paired hosts: ${names}.`);
    }
    if (link.status === "revoked" || link.status === "expired") {
      throw new Error(`Host ${link.name} delegate token is ${link.status}; pair again.`);
    }
    if (link.status === "identity_mismatch") {
      throw new Error(`${link.name}'s identity changed; pair again.`);
    }

    const fail = await activeAuthFailure(runtimeFailKey(runtime, link.machineId));
    if (fail) {
      throw new Error(
        `Runtime ${runtime} on ${link.name} is unavailable (${fail.reason}). Run orch_capabilities with retry:true to retry.`,
      );
    }

    // Fail fast when B is unreachable (do not queue remotely).
    const hello = await links.hello(link.id);
    const worker = resolveRemoteAgent(link.name, hello.agents, agentSpec);
    const rtEntry = Array.isArray(hello.runtimes) ? hello.runtimes.find((r) => r.id === runtime) : null;
    if (!rtEntry) {
      throw new Error(`Runtime "${runtime}" is not permitted on host ${link.name}.`);
    }
    if (rtEntry.available === false) {
      throw new Error(`Runtime "${runtime}" is unavailable on host ${link.name}: ${rtEntry.reason || "unavailable"}`);
    }
    const atCap = Boolean(hello.limits && Number.isInteger(hello.limits.maxConcurrency) && hello.limits.live >= hello.limits.maxConcurrency);
    return { link, worker, atCap };
  }

  async function checkRuntimeSignedIn(runtime) {
    const fail = await activeAuthFailure(runtime);
    if (fail) {
      throw new Error(
        `Runtime ${runtime} is unavailable (${fail.reason}). Run orch_capabilities with retry:true to retry.`,
      );
    }
  }

  function checkQueueRoom(state) {
    if (liveCount(state) >= maxLive && state.queue.length >= maxQueue) {
      throw new Error(`Worker queue is full (${maxLive} active, ${maxQueue} queued).`);
    }
  }

  /** Start `task` (status "queued") now, or once there is a place for it. No await before it has its place. */
  async function launch(pubkey, orchMeta, worker, state, task, { link = null, atCap = false } = {}) {
    if (liveCount(state) >= maxLive || atCap) {
      state.queue.push(task.taskId);
      appendTranscript(task, "status", atCap ? `Queued waiting for a free slot on ${link.name}.` : "Queued waiting for an available worker slot.");
      await persistNow(pubkey, state);
      return;
    }
    // Reserve the live slot synchronously before any await so concurrent
    // orch_delegate calls cannot overshoot maxLive or race with cancel.
    task.status = "starting";
    try {
      const outcome = link
        ? await startRemoteWorker(pubkey, orchMeta, link, worker, state, task)
        : await startSoloWorker(pubkey, orchMeta, worker, state, task);
      if (outcome?.requeued) state.queue.push(task.taskId);
    } catch (err) {
      startingCancelled.delete(task.taskId);
      await finishTask(pubkey, state, task, { status: "failed", error: String(err?.message ?? err) });
      throw err;
    }
  }

  /** A task's time limit. A job from the owner's DM gets the most there is, unless less was asked for. */
  function taskTimeout(asked, ownerDm) {
    const ms = Number(asked);
    if (!Number.isFinite(ms)) return ownerDm ? maxTimeoutMs : defaultTimeoutMs;
    return Math.min(Math.max(Math.round(ms), minTimeoutMs), maxTimeoutMs);
  }

  /** What orch_delegate answers: the owner's DM is woken when the task ends, so its turn needn't stay open. */
  const started = (task) => ({ ...toFullView(task, { includeTranscript: false }), ...(task.ownerDm ? { note: DM_WAKE_NOTE } : {}) });

  /**
   * A task's end wakes the chat, which may start the next task, and so on with nobody looking: only so
   * many until the owner writes there. Checked right before the task is added, with no await in between.
   */
  function checkChain(state, chat, { jobEnded, jobsSince }) {
    if (!jobEnded) return;
    const started = [...state.tasks.values()].filter((t) => t.afterJob && t.chat === chat && t.createdAt >= jobsSince).length;
    if (started >= MAX_CHAINED_JOBS) {
      throw new Error(`This chat has started ${started} tasks one after another since your owner last wrote here, which is the limit. Tell your owner where things stand and what would come next, and end your turn; you can go on once they reply.`);
    }
  }

  /** `byOwner`: the owner's own Retry in the app, which no chain of tasks counts or stops. */
  async function delegate(rawPubkey, args = {}, { byOwner = false } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    const from = await requireOwnerChat(pubkey, args.chat);
    const { meta: orchMeta, originEventId, ownerDm } = from;
    const chain = { jobEnded: from.jobEnded && !byOwner, jobsSince: from.jobsSince };

    const runtime = String(args.runtime ?? "").trim();
    const known = allRuntimes();
    if (!Object.hasOwn(known, runtime)) {
      if (isCustomId(runtime)) throw new Error(runtimeProblem(runtime) || `Unknown runtime "${runtime}".`);
      throw new Error(runtimeProblem(runtime) === CODEX_UNSUPPORTED ? CODEX_UNSUPPORTED : `Unknown runtime "${runtime}". Expected one of: ${Object.keys(known).join(", ")}.`);
    }
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    if (!prompt.trim()) throw new Error("prompt is required");
    const context = typeof args.context === "string" ? args.context.trim() : "";
    if (Buffer.byteLength(prompt, "utf8") + Buffer.byteLength(context, "utf8") > MAX_PROMPT_BYTES) {
      throw new Error("prompt + context exceed 60 KiB limit");
    }

    const sidebarWorkspace = typeof args.sidebarWorkspace === "string" ? args.sidebarWorkspace.trim().slice(0, 256) : "";
    if (sidebarWorkspace) {
      if (!sidebarWorkspaces) throw new Error("This host can't file chats in the owner's Workspaces.");
      await sidebarWorkspaces.check(pubkey);
    }

    const hostSpec = typeof args.host === "string" ? args.host.trim() : "";
    const isRemote = Boolean(hostSpec) && hostSpec.toLowerCase() !== "local";
    const orchSandboxed = isSandboxed(orchMeta);

    if (isRemote && orchSandboxed) {
      throw new Error("A sandboxed agent can only delegate to its owner's sandboxed agents on this machine.");
    }
    if (isCustomId(runtime)) {
      if (orchSandboxed || !(await ownerOnlyOk(orchMeta))) throw new Error(`Runtime ${runtime} is a custom runtime: only the owner's own host agents can use it.`);
      // v1: a custom runtime is this machine's own definition; it isn't delegated across machines.
      if (isRemote) throw new Error(`Runtime ${runtime} is a custom runtime on this machine; custom runtimes can't be delegated to another machine yet.`);
    }
    if (isRemote) {
      const { link, worker, atCap } = await remoteTarget(hostSpec, runtime, args.agent);

      const state = await loadAgent(pubkey);
      checkQueueRoom(state);
      checkChain(state, parseChat(args.chat).chat, chain);

      const now = Date.now();
      const taskId = `task-${now.toString(36)}-${randomBytes(3).toString("hex")}`;
      const remoteRef = `${machineId || "local"}:${taskId}`;
      const chatInfo = parseChat(args.chat);
      const timeoutMs = taskTimeout(args.timeoutMs, ownerDm);
      const labelRaw = typeof args.label === "string" ? args.label.trim().slice(0, 120) : "";
      const remoteWs = typeof args.workspace === "string" ? args.workspace.trim() : "";

      const task = {
        taskId,
        mode: "solo",
        host: { machineId: link.machineId, name: link.name, linkId: link.id },
        remoteRef,
        agentPubkey: pubkey,
        workerPubkey: worker.pubkey,
        workerName: worker.name,
        workerChannelId: "",
        promptEventId: "",
        replyEventId: "",
        link: "",
        chat: chatInfo.chat,
        channelId: chatInfo.channelId,
        threadRootId: chatInfo.threadRootId,
        originEventId,
        runtime,
        model: typeof args.model === "string" ? args.model.trim() : "",
        effort: typeof args.effort === "string" ? args.effort.trim() : "",
        requestedModel: typeof args.model === "string" ? args.model.trim() : "",
        requestedEffort: typeof args.effort === "string" ? args.effort.trim() : "",
        label: labelRaw || defaultLabel(prompt),
        prompt,
        context,
        workspace: remoteWs,
        status: "queued",
        createdAt: now,
        startedAt: 0,
        updatedAt: now,
        endedAt: 0,
        latestStep: null,
        stopReason: "",
        steerQueued: 0,
        error: "",
        result: null,
        transcript: [],
        timeoutMs,
        wakeOnDone: ownerDm || args.wakeOnDone === true,
        ownerDm,
        ...(chain.jobEnded ? { afterJob: true } : {}),
        ...(sidebarWorkspace ? { sidebarWorkspace: { workspace: sidebarWorkspace, status: "pending" } } : {}),
        remoteSeq: 0,
      };

      taskTimeouts.set(taskId, timeoutMs);
      state.tasks.set(taskId, task);
      state.order.push(taskId);
      await launch(pubkey, orchMeta, worker, state, task, { link, atCap });
      await filings.get(taskId);
      return started(task);
    }

    const { worker, error: workerError } = await resolveTargetAgent(pubkey, orchMeta, args.agent);
    if (!worker) throw new Error(workerError);
    await checkWorkerRuntime(worker, runtime);

    await checkRuntimeSignedIn(runtime);
    let ws = SANDBOX_WORKSPACE;
    if (!worker.sandboxed) {
      // A sandboxed orchestrator only reaches sandboxed workers (listEligibleAgents),
      // so a container path never names a host directory here.
      const explicitWorkspace = typeof args.workspace === "string" && args.workspace.trim().length > 0;
      ws = expandWorkspace(explicitWorkspace ? args.workspace : args.cwd || "");
      if (!ws || !path.isAbsolute(ws)) throw new Error("workspace must be an absolute path");
      const stat = await fs.stat(ws).catch(() => null);
      if (!stat?.isDirectory()) throw new Error(`workspace directory does not exist: ${ws}`);
    }

    const state = await loadAgent(pubkey);
    checkQueueRoom(state);
    checkChain(state, parseChat(args.chat).chat, chain);

    const now = Date.now();
    const taskId = `task-${now.toString(36)}-${randomBytes(3).toString("hex")}`;
    const chatInfo = parseChat(args.chat);
    const timeoutMs = taskTimeout(args.timeoutMs, ownerDm);
    const labelRaw = typeof args.label === "string" ? args.label.trim().slice(0, 120) : "";

    const task = {
      taskId,
      mode: "solo",
      host: null,
      remoteRef: "",
      agentPubkey: pubkey,
      workerPubkey: worker.pubkey,
      workerName: worker.name,
      workerChannelId: "",
      promptEventId: "",
      replyEventId: "",
      link: "",
      chat: chatInfo.chat,
      channelId: chatInfo.channelId,
      threadRootId: chatInfo.threadRootId,
      originEventId,
      runtime,
      model: typeof args.model === "string" ? args.model.trim() : "",
      effort: typeof args.effort === "string" ? args.effort.trim() : "",
      // What orch_delegate was asked for. `model`/`effort` above also take what the
      // worker reports running on; only these go out with its wakes.
      requestedModel: typeof args.model === "string" ? args.model.trim() : "",
      requestedEffort: typeof args.effort === "string" ? args.effort.trim() : "",
      label: labelRaw || defaultLabel(prompt),
      prompt,
      context,
      workspace: ws,
      status: "queued",
      createdAt: now,
      startedAt: 0,
      updatedAt: now,
      endedAt: 0,
      latestStep: null,
      stopReason: "",
      steerQueued: 0,
      error: "",
      result: null,
      transcript: [],
      timeoutMs,
      wakeOnDone: ownerDm || args.wakeOnDone === true,
      ownerDm,
      ...(chain.jobEnded ? { afterJob: true } : {}),
      ...(sidebarWorkspace ? { sidebarWorkspace: { workspace: sidebarWorkspace, status: "pending" } } : {}),
    };

    taskTimeouts.set(taskId, timeoutMs);
    state.tasks.set(taskId, task);
    state.order.push(taskId);
    await launch(pubkey, orchMeta, worker, state, task);
    await filings.get(taskId);
    return started(task);
  }

  async function wait(rawPubkey, { taskId, timeoutMs, chat } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    await requireOptIn(pubkey);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    const state = await loadAgent(pubkey);
    const task = state.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    if (TERMINAL_STATUSES.has(task.status)) {
      return { task: toFullView(task, { includeTranscript: false }), timedOut: false };
    }
    if (closed) {
      return { task: toFullView(task, { includeTranscript: false }), timedOut: false, closed: true };
    }
    // A turn that waits keeps the owner out of their DM: it is woken instead.
    const from = typeof chat === "string" ? chat.trim() : "";
    if (task.ownerDm && (!from || from === toldChat(task))) {
      return { task: toFullView(task, { includeTranscript: false }), timedOut: false, note: DM_WAKE_NOTE };
    }

    const budget = Number.isFinite(Number(timeoutMs))
      ? Math.min(Math.max(Math.round(Number(timeoutMs)), 100), MAX_WAIT_MS)
      : DEFAULT_WAIT_MS;

    const outcome = await new Promise((resolve) => {
      let set = waiters.get(taskId);
      if (!set) waiters.set(taskId, (set = new Set()));
      const onDone = (info = {}) => {
        clearTimeout(timer);
        resolve({ timedOut: false, closed: info.closed === true });
      };
      const timer = setTimeout(() => {
        set.delete(onDone);
        if (set.size === 0) waiters.delete(taskId);
        resolve({ timedOut: true, closed: false });
      }, budget);
      timer.unref?.();
      set.add(onDone);
    });
    return {
      task: toFullView(task, { includeTranscript: false }),
      timedOut: outcome.timedOut,
      ...(outcome.closed ? { closed: true } : {}),
    };
  }

  async function status(rawPubkey, { taskId } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    await requireOptIn(pubkey);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    const state = await loadAgent(pubkey);
    const task = state.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    return { task: toFullView(task, { includeTranscript: true }) };
  }

  async function list(rawPubkey, { chat, status: wantStatus, limit } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    await requireOptIn(pubkey);
    const state = await loadAgent(pubkey);
    const max = Number.isFinite(Number(limit)) ? Math.min(Math.max(Math.round(Number(limit)), 1), MAX_TASKS_SAVED) : 50;
    let items = [...state.tasks.values()];
    if (typeof chat === "string" && chat.trim()) {
      const target = chat.trim();
      items = items.filter((t) => t.chat === target);
    }
    if (typeof wantStatus === "string" && wantStatus.trim()) {
      const st = wantStatus.trim();
      items = items.filter((t) => t.status === st);
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { tasks: items.slice(0, max).map(toSummaryView) };
  }

  /**
   * Go on with a task that has ended, in the Solo chat it has: `prompt` is the worker's next turn.
   * `from` is what requireOwnerChat said of the chat asking. A wake there keeps the owner as its
   * author, so the owner's own message is asked for too: an agent woken by a job's end can't keep it going by itself.
   */
  async function continueTask(pubkey, state, task, { prompt, timeoutMs, chat }, from) {
    const checkEnded = () => {
      if (!CONTINUABLE_STATUSES.has(task.status) || task.cancelRequested) {
        throw new Error(`This task is ${task.status}, so it can't be continued. If your owner wants it done after all, start a new one with orch_delegate.`);
      }
    };
    checkEnded();
    if (!from.originEventId || from.observed) { // a message a watch saw wasn't written to this agent
      throw new Error("A finished task goes on only in a turn that your owner's message started. Tell or ask them what is needed, and end your turn.");
    }
    if (!task.workerChannelId) throw new Error("This task never got a Solo chat, so there is nothing to continue. Start it again with orch_delegate.");
    if (!Object.hasOwn(allRuntimes(), task.runtime)) throw new Error(runtimeProblem(task.runtime) || `Unknown runtime "${task.runtime}".`);
    // As orch_delegate: the agent may have been boxed, or become a guest's, since it started the task.
    const boxed = isSandboxed(from.meta);
    if (task.host?.linkId && boxed) throw new Error("A sandboxed agent can only delegate to its owner's sandboxed agents on this machine.");
    if (isCustomId(task.runtime) && (boxed || !(await ownerOnlyOk(from.meta)))) throw new Error(`Runtime ${task.runtime} is a custom runtime: only the owner's own host agents can use it.`);
    let link = null;
    let atCap = false;
    let worker;
    if (task.host?.linkId) {
      ({ link, worker, atCap } = await remoteTarget(task.host.linkId, task.runtime, task.workerPubkey));
    } else {
      const found = await resolveTargetAgent(pubkey, from.meta, task.workerPubkey);
      if (!found.worker) throw new Error(found.error);
      worker = found.worker;
      await checkWorkerRuntime(worker, task.runtime);
      await checkRuntimeSignedIn(task.runtime);
    }
    // No await from here until launch has its place: another call may have continued it meanwhile.
    checkEnded();
    checkQueueRoom(state);
    const revived = (Number(task.revived) || 0) + 1; // its end is told again: a wake id runs only once
    Object.assign(task, {
      status: "queued",
      followUp: prompt,
      revived,
      priorReplyId: task.replyEventId || "", // not part of the new answer
      continuedIn: chat.trim() === task.chat ? "" : chat.trim(),
      ownerDm: from.ownerDm,
      wakeOnDone: from.ownerDm || task.wakeOnDone === true,
      timeoutMs: timeoutMs === undefined ? Math.max(Number(task.timeoutMs) || 0, taskTimeout(undefined, from.ownerDm)) : taskTimeout(timeoutMs, from.ownerDm),
      wakeId: "", // none yet for this turn: a restart before that must not look for the last one's end
      stopReason: "",
      error: "",
      result: null,
      turnOutputs: [],
      steerPrompts: [],
      steerQueued: 0,
      latestStep: null,
      startedAt: 0,
      endedAt: 0,
      updatedAt: Date.now(),
      ...(link ? { remoteRef: `${machineId || "local"}:${task.taskId}-${revived}`, remoteSeq: 0, followSeq: 0 } : {}),
    });
    delete task.followUpPosted;
    taskTimeouts.set(task.taskId, task.timeoutMs);
    appendTranscript(task, "status", "Continued with a follow-up.");
    try {
      await launch(pubkey, from.meta, worker, state, task, { link, atCap });
    } catch (error) {
      throw new Error(`Couldn't continue this task in its Solo chat (${error?.message || error}). If the chat is gone, start a new one with orch_delegate.`);
    }
    return started(task);
  }

  async function steer(rawPubkey, { taskId, prompt, timeoutMs, chat } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    const from = await requireOwnerChat(pubkey, chat);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt is required");
    if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) throw new Error("prompt exceeds 60 KiB limit");
    const state = await loadAgent(pubkey);
    const task = state.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    if (task.status === "queued") throw new Error("Cannot steer a queued task (worker Solo chat has not started yet).");
    if (TERMINAL_STATUSES.has(task.status)) return continueTask(pubkey, state, task, { prompt, timeoutMs, chat }, from);
    const driver = drivers.get(taskId);
    if (!driver) throw new Error("Worker driver is not active.");
    driver.steer(prompt);
    return toFullView(task, { includeTranscript: false });
  }

  async function cancelInternal(pubkey, taskId) {
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    const state = await loadAgent(pubkey);
    const task = state.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    if (TERMINAL_STATUSES.has(task.status)) return toFullView(task, { includeTranscript: false });
    // The parent asked for this end: no wakeOnDone wake for it.
    task.cancelRequested = true;
    if (task.status === "queued") {
      const idx = state.queue.indexOf(taskId);
      if (idx >= 0) state.queue.splice(idx, 1);
      await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
      return toFullView(task, { includeTranscript: false });
    }
    const driver = drivers.get(taskId);
    if (driver) {
      await driver.cancel();
    } else {
      // Task is mid-setup inside startSoloWorker (before driver registration), or a remote
      // task waiting to be re-attached after a restart: stop its worker on the peer too.
      startingCancelled.add(taskId);
      await finishTask(pubkey, state, task, { status: "cancelled", stopReason: "cancelled" });
      if (!task.host?.linkId && task.workerChannelId) void cancelWorker(task.workerPubkey, task.workerChannelId).catch(() => {});
      if (task.host?.linkId && task.remoteRef && links) {
        // links.call connects on demand (after a restart nothing else may have).
        void links.call(task.host.linkId, "delegate.cancel", { ref: task.remoteRef })
          .then(() => links.untrackRef(task.host.linkId, task.remoteRef))
          .catch(() => queuePendingRemoteOp(pendingRemoteCancels, task.host.linkId, task.remoteRef));
      }
    }
    return toFullView(task, { includeTranscript: false });
  }

  async function cancelTool(rawPubkey, { taskId, chat } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    await requireOwnerChat(pubkey, chat);
    return cancelInternal(pubkey, taskId);
  }

  // ---------- host RPCs ----------

  async function tasks({ pubkey: rawPubkey, channelId, threadRootId, workerChannelId, taskId, since, full = false } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    const state = await loadAgent(pubkey);
    const format = full ? (t) => toFullView(t, { includeTranscript: true }) : toSummaryView;
    if (taskId) {
      const found = state.tasks.get(taskId);
      if (!found) return { tasks: [], task: null };
      const view = format(found);
      return { tasks: [view], task: view };
    }
    let items = [...state.tasks.values()];
    if (channelId) {
      const wantChat = threadRootId ? `${channelId}_${threadRootId}` : channelId;
      items = items.filter((t) => t.chat === wantChat);
    }
    // The task that opened a given worker Solo chat (its delegation line there).
    if (workerChannelId) items = items.filter((t) => t.workerChannelId === workerChannelId);
    const sinceNum = since != null ? Number(since) : NaN;
    if (Number.isFinite(sinceNum)) {
      items = items.filter((t) => (t.createdAt || 0) >= sinceNum);
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { tasks: items.map(format) };
  }

  async function cancel({ pubkey: rawPubkey, taskId } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    const task = await cancelInternal(pubkey, taskId);
    return { task };
  }

  // The owner's Retry in the app: the same brief, worker, runtime, model and
  // place as a finished task, started again as a new task in the same chat.
  // It goes through delegate(), so every orch_delegate check still applies
  // (Orchestrator on, owner-initiated chat, worker, runtime, sandbox and host).
  async function retry({ pubkey: rawPubkey, taskId } = {}) {
    const pubkey = checkPubkey(rawPubkey);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    const state = await loadAgent(pubkey);
    const old = state.tasks.get(taskId);
    if (!old) throw new Error(`Unknown taskId: ${taskId}`);
    if (!TERMINAL_STATUSES.has(old.status)) throw new Error("This task is still running.");
    if (typeof old.prompt !== "string" || !old.prompt.trim()) throw new Error("This task's brief is no longer stored.");
    const task = await delegate(pubkey, {
      chat: old.chat,
      runtime: old.runtime,
      prompt: old.prompt,
      context: old.context ?? "",
      label: old.label ?? "",
      agent: old.workerPubkey,
      ...(old.host?.name ? { host: old.host.name } : {}),
      model: old.model ?? "",
      effort: old.effort ?? "",
      ...(old.workspace ? { workspace: old.workspace } : {}),
      ...(old.sidebarWorkspace ? { sidebarWorkspace: old.sidebarWorkspace.workspace } : {}),
      ...(Number.isFinite(Number(old.timeoutMs)) ? { timeoutMs: Number(old.timeoutMs) } : {}),
      wakeOnDone: old.wakeOnDone === true,
    }, { byOwner: true });
    return { task };
  }

  async function forget(rawPubkey) {
    const pubkey = checkPubkey(rawPubkey);
    forgetting.add(pubkey);
    try {
      // Fail any active tasks on other orchestrators whose worker target is this removed agent.
      const affected = [...soloByChannel.values()].filter(
        (d) => d.workerPubkey === pubkey && d.orchestratorPubkey !== pubkey,
      );
      await Promise.all(affected.map((d) => d.failWorkerRemoved?.().catch(() => {})));

      const timer = saveTimers.get(pubkey);
      if (timer) {
        clearTimeout(timer);
        saveTimers.delete(pubkey);
      }
      if (loaded.has(pubkey)) {
        const state = await loaded.get(pubkey).catch(() => null);
        if (state) {
          const queuedIds = state.queue.splice(0, state.queue.length);
          for (const tid of queuedIds) {
            const t = state.tasks.get(tid);
            if (t && t.status === "queued") {
              await finishTask(pubkey, state, t, { status: "cancelled", stopReason: "cancelled" });
            }
          }
          const liveIds = [...state.tasks.values()].filter((t) => LIVE_STATUSES.has(t.status)).map((t) => t.taskId);
          await Promise.all(
            liveIds.map(async (tid) => {
              const d = drivers.get(tid);
              if (d) await d.forceClose().catch(() => {});
              drivers.delete(tid);
              taskTimeouts.delete(tid);
              notifyWaiters(tid, { closed: true });
            }),
          );
        }
      }
      await (saveChains.get(pubkey) ?? Promise.resolve()).catch(() => {});
      loaded.delete(pubkey);
      saveChains.delete(pubkey);
      await fs.rm(agentFile(pubkey), { force: true }).catch(() => {});
    } finally {
      forgetting.delete(pubkey);
    }
  }

  async function close() {
    // Flush debounced saves first (a restart resumes remote tasks from this file: their
    // status and last peer seq), then stop.
    const pendingSaves = [...saveTimers.keys()];
    for (const t of saveTimers.values()) clearTimeout(t);
    saveTimers.clear();
    await Promise.all(pendingSaves.map(async (pk) => {
      const state = await loaded.get(pk)?.catch(() => null);
      if (state) await persistNow(pk, state).catch(() => {});
    }));
    closed = true;
    for (const t of stepNotices.values()) clearTimeout(t);
    stepNotices.clear();
    workerWatch.close();
    const closingDrivers = [...drivers.values()];
    drivers.clear();
    soloByChannel.clear();
    await Promise.all(closingDrivers.map((d) => d.forceClose({ keepWake: true }).catch(() => {})));
    for (const taskId of [...waiters.keys()]) {
      notifyWaiters(taskId, { closed: true });
    }
    await relay.close?.().catch(() => {});
    // Let an in-flight queue pump finish (it sees `closed` and stops) before the last saves.
    await Promise.all([...pumpChains.values()].map((p) => p.catch(() => {})));
    await Promise.all([...saveChains.values()].map((p) => p.catch(() => {})));
  }

  // ---------- peer link event handlers ----------

  function pumpAllLoaded() {
    for (const pk of loaded.keys()) {
      void pumpQueue(pk);
    }
  }

  function handleDelegateEvent(linkId, evt) {
    if (!evt || typeof evt.ref !== "string") return;
    const driver = remoteByRef.get(evt.ref);
    if (!driver && !PEER_LOST_TASK.test(evt.error)) void reviveRemoteTask(linkId, evt.ref);
    if (!driver || driver.linkId !== linkId) {
      if (evt.type === "turn_done" || evt.type === "ended") pumpAllLoaded();
      return;
    }
    // The seq a resume replays after is saved only once its event is fully applied: if this
    // host stops mid-way (closed), the peer replays that event to the next run.
    const applied = () => {
      if (!closed && !PEER_LOST_TASK.test(evt.error)) driver.noteSeq?.(evt.seq);
    };
    if (evt.type === "turn_step") {
      noteStep(driver, evt); // not numbered: never replayed
    } else if (evt.type === "turn_start") {
      driver.onTurnStart(evt);
      applied();
    } else if (evt.type === "turn_done") {
      void driver.onTurnDone(evt).then(applied, () => {}).finally(() => pumpAllLoaded());
    } else if (evt.type === "ended") {
      void driver.onRemoteEnded(evt).then(applied, () => {}).finally(() => pumpAllLoaded());
    } else if (evt.type === "wake_unclaimed") {
      void Promise.resolve(driver.onWakeUnclaimed?.(evt)).then(applied, () => {});
    } else {
      applied();
    }
  }

  function handleLinkDisconnect(linkId) {
    for (const driver of remoteByRef.values()) {
      if (driver.linkId === linkId) driver.onLinkDisconnect?.();
    }
  }

  async function handleLinkReconnect(linkId) {
    if (!links) return;
    for (const driver of remoteByRef.values()) {
      if (driver.linkId === linkId) driver.onLinkReconnect?.();
    }
    const cancels = pendingRemoteCancels.get(linkId);
    if (cancels) {
      pendingRemoteCancels.delete(linkId);
      for (const ref of cancels) {
        await links.call(linkId, "delegate.cancel", { ref }).catch(() => {
          queuePendingRemoteOp(pendingRemoteCancels, linkId, ref);
        });
      }
    }
    const releases = pendingRemoteReleases.get(linkId);
    if (releases) {
      pendingRemoteReleases.delete(linkId);
      for (const ref of releases) {
        await links.call(linkId, "delegate.release", { ref }).catch(() => {
          queuePendingRemoteOp(pendingRemoteReleases, linkId, ref);
        });
      }
    }
    pumpAllLoaded();
  }

  async function handleLinkRevoked(link, reason = "revoked") {
    const linkId = link?.id;
    if (!linkId) return;
    const msg = `Host ${link.name || linkId} delegate token ${reason}.`;
    for (const [pk, statePromise] of loaded) {
      const state = await statePromise.catch(() => null);
      if (!state) continue;
      for (const tid of [...state.queue]) {
        const t = state.tasks.get(tid);
        if (t && t.status === "queued" && t.host?.linkId === linkId) {
          const idx = state.queue.indexOf(tid);
          if (idx >= 0) state.queue.splice(idx, 1);
          await finishTask(pk, state, t, { status: "failed", error: msg });
        }
      }
    }
    for (const driver of [...remoteByRef.values()]) {
      if (driver.linkId === linkId) {
        await driver.onRemoteEnded?.({ reason, error: msg });
      }
    }
  }

  return {
    handles: (name) => /^orch_/.test(String(name ?? "")) || TURN_SIGNALS.has(name),
    async call(rawPubkey, name, args = {}) {
      if (TURN_SIGNALS.has(name)) {
        return handleProxyTurnEvent(rawPubkey, name, args);
      }
      const pubkey = checkPubkey(rawPubkey);
      const table = {
        orch_capabilities: () => capabilities(pubkey, args),
        orch_delegate: () => delegate(pubkey, args),
        orch_wait: () => wait(pubkey, args),
        orch_status: () => status(pubkey, args),
        orch_list: () => list(pubkey, args),
        orch_steer: () => steer(pubkey, args),
        orch_cancel: () => cancelTool(pubkey, args),
      };
      if (!Object.hasOwn(table, name)) throw new Error(`No tool ${name}`);
      return JSON.stringify(await table[name]());
    },
    handleDelegateEvent,
    resumeTasks,
    handleLinkDisconnect,
    handleLinkReconnect,
    handleLinkRevoked,
    capabilities,
    tasks,
    cancel,
    retry,
    forget,
    close,
  };
}
