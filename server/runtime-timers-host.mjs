// buzz-host's copy of each agent's Claude timers (owner decision 2026-12-12:
// the owner must always be able to see them). The agent's runner mirrors
// CronCreate/ScheduleWakeup into its ledger (server/runner/runtime-timers.mjs)
// and reports the whole waiting list here as `_runtime_timers` on every change.
// This keeps the latest list per agent in memory, and `createRuntimeTimersRpc`
// serves it to the app (`timers.list`) with Cancel (`timers.cancel`).
import { RuntimeTimers } from "./runner/runtime-timers.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
export const RUNTIME_TIMERS_NOTICE = "_runtime_timers";
const MAX_TIMERS = 200;
const TEXT_CAP = 600;

const str = (value, cap = TEXT_CAP) => (typeof value === "string" ? value.slice(0, cap) : "");
const num = (value) => (Number.isFinite(value) ? value : null);

/** One reported timer, reduced to known fields of known types. */
export function cleanTimer(timer) {
  if (!timer || typeof timer !== "object") return null;
  const kind = timer.kind === "cron" || timer.kind === "wakeup" ? timer.kind : "";
  const id = str(timer.id, 64);
  const scopeKey = str(timer.scopeKey, 200);
  const sessionId = str(timer.sessionId, 80);
  if (!kind || !id || !scopeKey || !sessionId) return null;
  return {
    id,
    kind,
    tool: kind === "cron" ? "CronCreate" : "ScheduleWakeup",
    scopeKey,
    sessionId,
    ...(str(timer.channelId, 80) ? { channelId: str(timer.channelId, 80) } : {}),
    ...(str(timer.root, 80) ? { root: str(timer.root, 80) } : {}),
    prompt: str(timer.prompt),
    ...(str(timer.reason) ? { reason: str(timer.reason) } : {}),
    ...(str(timer.cron, 120) ? { cron: str(timer.cron, 120) } : {}),
    recurring: timer.recurring === true,
    createdAt: num(timer.createdAt),
    nextFireAt: num(timer.nextFireAt),
    ...(num(timer.expiresAt) !== null ? { expiresAt: num(timer.expiresAt) } : {}),
    ...(timer.lost === true ? { lost: true } : {}),
  };
}

export function createRuntimeTimersHost({ clock = Date.now, onChange = () => {} } = {}) {
  /** pubkey → { timers, at } */
  const latest = new Map();
  const changed = (pubkey) => {
    try {
      onChange(pubkey);
    } catch {
      // A listener's failure is not the runner's.
    }
  };
  return {
    handles: (name) => name === RUNTIME_TIMERS_NOTICE,
    async call(pubkey, _name, args) {
      if (typeof pubkey !== "string" || !HEX64.test(pubkey)) throw new Error("Invalid agent pubkey");
      const timers = (Array.isArray(args?.timers) ? args.timers : []).slice(0, MAX_TIMERS).map(cleanTimer).filter(Boolean);
      const before = latest.get(pubkey);
      latest.set(pubkey, { timers, at: clock() });
      if (!before || JSON.stringify(before.timers) !== JSON.stringify(timers)) changed(pubkey);
      return { ok: true, count: timers.length };
    },
    /** The agent's waiting list as last reported ([] when it never reported). */
    list(pubkey) {
      return latest.get(pubkey)?.timers ?? [];
    },
    reportedAt(pubkey) {
      return latest.get(pubkey)?.at ?? 0;
    },
    /** Did this agent's runner report since buzz-host started? */
    has(pubkey) {
      return latest.has(pubkey);
    },
    /** Drop one timer from the copy (cancelled; the runner's next report agrees). */
    forget(pubkey, { scopeKey, sessionId, id }) {
      const entry = latest.get(pubkey);
      if (!entry) return;
      const kept = entry.timers.filter((timer) => !(timer.scopeKey === scopeKey && timer.sessionId === sessionId && timer.id === id));
      if (kept.length === entry.timers.length) return;
      entry.timers = kept;
      changed(pubkey);
    },
  };
}

const SCOPE_KEY = /^[A-Za-z0-9:._@/+-]{1,200}$/;
const SESSION_ID = /^[A-Za-z0-9._-]{1,80}$/;
const TIMER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The app's view of each agent's Claude timers, with Cancel.
 *
 *   timers.list   {pubkey}  → {pubkey, timers: [Timer], reportedAt, source: "runner" | "ledger"}
 *   timers.list   {}        → {agents: [{pubkey, name, timers, reportedAt, source}]}  (agents with any)
 *   timers.cancel {pubkey, scopeKey, sessionId, id}
 *                           → {cancelled, timer?, runner: "running" | "stopped", heldByClaude, reason?: "not_found"}
 *
 * Access is the agent's: the owner/admin sees every agent, a guest only its own
 * (`canAccessAgent`). The list comes from the runner's last report; for an
 * agent whose runner hasn't reported since buzz-host started (stopped), it is
 * read from the agent's ledger file. Cancel goes to the live runner over its
 * control socket (op `timer_cancel`); with no runner, the ledger file is
 * edited, which the runner reads when it starts.
 *
 * deps: host (createRuntimeTimersHost), readMeta(pubkey), listMetas(),
 * canAccessAgent(session, meta), ledgerDir(pubkey, meta), proxy(pubkey, request, notRunning).
 */
export function createRuntimeTimersRpc({ host, readMeta, listMetas, canAccessAgent, ledgerDir, proxy, offPeriods = async () => [], clock = Date.now, log = console }) {
  const checkPubkey = (pubkey) => {
    if (typeof pubkey !== "string" || !HEX64.test(pubkey)) throw new Error("Invalid agent pubkey");
  };
  const accessible = async (pubkey, session) => {
    checkPubkey(pubkey);
    const m = await readMeta(pubkey);
    if (!canAccessAgent(session, m)) throw new Error("Agent not found on this host");
    return m;
  };
  const fromLedger = async (pubkey, m) => {
    const agentDir = ledgerDir(pubkey, m);
    if (!agentDir) return [];
    const ledger = new RuntimeTimers({ agentDir, clock, log: { log() {}, warn() {} }, readOnly: true, offPeriods: await offPeriods() });
    await ledger.load();
    return ledger.list().map(cleanTimer).filter(Boolean);
  };
  const view = async (pubkey, m) => {
    if (host.has(pubkey)) return { pubkey, timers: host.list(pubkey), reportedAt: host.reportedAt(pubkey), source: "runner" };
    return { pubkey, timers: await fromLedger(pubkey, m).catch(() => []), reportedAt: 0, source: "ledger" };
  };
  return {
    async "timers.list"(_config, { pubkey } = {}, session) {
      if (pubkey !== undefined && pubkey !== "") return view(pubkey, await accessible(pubkey, session));
      const agents = [];
      for (const m of await listMetas()) {
        if (!m?.pubkey || !HEX64.test(m.pubkey) || !canAccessAgent(session, m)) continue;
        const one = await view(m.pubkey, m);
        if (one.timers.length) agents.push({ ...one, name: typeof m.name === "string" ? m.name : "" });
      }
      return { agents };
    },
    async "timers.cancel"(_config, { pubkey, scopeKey, sessionId, id } = {}, session) {
      const m = await accessible(pubkey, session);
      if (typeof scopeKey !== "string" || !SCOPE_KEY.test(scopeKey)) throw new Error("Invalid timer scope");
      if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw new Error("Invalid timer session");
      if (typeof id !== "string" || !TIMER_ID.test(id)) throw new Error("Invalid timer id");
      const which = { scopeKey, sessionId, id };
      const reply = await proxy(pubkey, { op: "timer_cancel", ...which }, { notRunning: true });
      if (reply?.error) throw new Error(reply.error === "unknown op" ? "This agent's runner is too old to cancel timers; restart the agent and try again" : String(reply.error));
      let result;
      if (reply?.notRunning) {
        // No runner: edit its ledger; the tombstone stops a cron Claude restores on --resume.
        const agentDir = ledgerDir(pubkey, m);
        const ledger = agentDir ? new RuntimeTimers({ agentDir, clock, log, offPeriods: await offPeriods() }) : null;
        await ledger?.load();
        const timer = ledger?.cancel(scopeKey, sessionId, id, clock()) ?? null;
        await ledger?.flush();
        result = { cancelled: Boolean(timer), ...(timer ? { timer: cleanTimer(timer) } : {}), runner: "stopped", heldByClaude: false };
      } else {
        result = { cancelled: reply?.cancelled === true, ...(reply?.timer ? { timer: cleanTimer(reply.timer) } : {}), runner: "running", heldByClaude: reply?.live === true };
      }
      // Gone either way (cancelled now, or already fired/cancelled): the app's list should drop it.
      host.forget(pubkey, which);
      return result.cancelled ? result : { ...result, reason: "not_found" };
    },
  };
}
