// buzz-host's copy of each agent's Claude timers (owner decision 2026-12-12:
// the owner must always be able to see them). The agent's runner mirrors
// CronCreate/ScheduleWakeup into its ledger (server/runner/runtime-timers.mjs)
// and reports the whole waiting list here as `_runtime_timers` on every change.
// This keeps the latest list per agent in memory; the next PR shows it in
// `attention.view` and adds Cancel.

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

export function createRuntimeTimersHost({ clock = Date.now } = {}) {
  /** pubkey → { timers, at } */
  const latest = new Map();
  return {
    handles: (name) => name === RUNTIME_TIMERS_NOTICE,
    async call(pubkey, _name, args) {
      if (typeof pubkey !== "string" || !HEX64.test(pubkey)) throw new Error("Invalid agent pubkey");
      const timers = (Array.isArray(args?.timers) ? args.timers : []).slice(0, MAX_TIMERS).map(cleanTimer).filter(Boolean);
      latest.set(pubkey, { timers, at: clock() });
      return { ok: true, count: timers.length };
    },
    /** The agent's waiting list as last reported ([] when it never reported). */
    list(pubkey) {
      return latest.get(pubkey)?.timers ?? [];
    },
    reportedAt(pubkey) {
      return latest.get(pubkey)?.at ?? 0;
    },
  };
}
