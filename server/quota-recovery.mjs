// buzz-host's side of quota recovery (the native runner does the work, see
// server/runner/recovery/): the agent's `quotaRecovery` settings in
// meta.json, their runtime.env lines, and the recovery.* RPCs, which ask the
// live runner over its control socket and fall back to the agent's
// recovery-state.json while it is stopped.
import path from "node:path";
import { readRecoveryState, updateRecoveryState } from "./runner/recovery/state.mjs";
import { hasNativeDriver } from "./runner/drivers/registry.mjs";
import { BACKUP_RUNTIMES } from "./runner/recovery/coordinator.mjs";

/** Primary runtimes quota recovery knows (a hold can name any of them). */
export const QUOTA_RECOVERY_RUNTIMES = Object.freeze(["claude", "codex", "hermes", "antigravity"]);
/** Runtimes a backup may name: the native runner's failover targets (no Codex). */
export const QUOTA_BACKUP_RUNTIMES = BACKUP_RUNTIMES;
const MODEL = /^[A-Za-z0-9._:/@+-]{0,200}$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HOLD_KEY = /^[A-Za-z0-9:._@/+-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;

// Auto-resume is on unless the owner turned it off (explicit `false`); a backup runtime is off unless set.
export const EMPTY_QUOTA_RECOVERY = Object.freeze({ autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });

/**
 * A stored value without further validation: missing → auto-resume on (only
 * an explicit `false` turns it off), no backup runtime. A
 * stored backup that can't be one (e.g. Codex, saved before backups were
 * limited to QUOTA_BACKUP_RUNTIMES) reads as no backup.
 */
export function storedQuotaRecovery(value) {
  const raw = value && typeof value === "object" ? value : {};
  const backupRuntime = typeof raw.backupRuntime === "string" ? raw.backupRuntime : "";
  const usable = !backupRuntime || QUOTA_BACKUP_RUNTIMES.includes(backupRuntime.trim());
  return {
    autoResume: raw.autoResume !== false,
    backupRuntime: usable ? backupRuntime : "",
    backupModel: usable && typeof raw.backupModel === "string" ? raw.backupModel : "",
    backupProfile: usable && typeof raw.backupProfile === "string" ? raw.backupProfile : "",
  };
}

/**
 * Validated settings. `input` undefined keeps `previous` (a backup that
 * became the primary runtime is cleared then); an explicit input naming the
 * primary as backup is refused. A backup profile only for a host Hermes
 * backup. Under the native harness the backup needs a native driver.
 */
export function normalizeQuotaRecovery(input, previous, { runtime, runner = "host", harness = "acp", env = process.env } = {}) {
  const explicit = input !== undefined && input !== null;
  if (explicit && (typeof input !== "object" || Array.isArray(input))) throw new Error("quotaRecovery must be an object");
  const prior = storedQuotaRecovery(previous);
  const raw = explicit ? { ...prior, ...input } : prior;
  if (raw.autoResume !== undefined && typeof raw.autoResume !== "boolean") throw new Error("quotaRecovery.autoResume must be true or false");
  const autoResume = raw.autoResume !== false;
  let backupRuntime = String(raw.backupRuntime ?? "").trim();
  if (backupRuntime && !QUOTA_BACKUP_RUNTIMES.includes(backupRuntime)) {
    throw new Error(QUOTA_RECOVERY_RUNTIMES.includes(backupRuntime) ? `${backupRuntime} can't be a backup runtime (choose Claude, Hermes or Antigravity)` : "Unknown backup runtime");
  }
  if (backupRuntime && backupRuntime === runtime) {
    if (explicit && Object.hasOwn(input, "backupRuntime")) throw new Error("Backup runtime must be different from the primary runtime");
    backupRuntime = "";
  }
  if (backupRuntime && harness === "native" && !hasNativeDriver(backupRuntime, env)) {
    throw new Error(`No native driver is available for backup runtime "${backupRuntime}" yet`);
  }
  const backupModel = backupRuntime ? String(raw.backupModel ?? "").trim() : "";
  if (!MODEL.test(backupModel)) throw new Error("Invalid backup model id");
  let backupProfile = backupRuntime === "hermes" && runner === "host" ? String(raw.backupProfile ?? "").trim() : "";
  if (backupProfile === "default") backupProfile = "";
  if (backupProfile && !PROFILE.test(backupProfile)) throw new Error("Invalid backup Hermes profile name");
  return { autoResume, backupRuntime, backupModel, backupProfile };
}

/** runtime.env lines: auto-resume always explicit ("1"/"0"), backup lines only when set. */
export function quotaRecoveryEnv(value) {
  const qr = storedQuotaRecovery(value);
  return {
    BUZZ_HOST_QUOTA_AUTO_RESUME: qr.autoResume ? "1" : "0",
    BUZZ_HOST_QUOTA_BACKUP_RUNTIME: qr.backupRuntime || undefined,
    BUZZ_HOST_QUOTA_BACKUP_MODEL: qr.backupRuntime && qr.backupModel ? qr.backupModel : undefined,
    BUZZ_HOST_QUOTA_BACKUP_PROFILE: qr.backupRuntime === "hermes" && qr.backupProfile ? qr.backupProfile : undefined,
  };
}

/** Guest tokens: a backup only among the token's runtimes, and never a host Hermes profile. */
export function enforceGuestQuotaRecovery(value, limits = {}) {
  const qr = storedQuotaRecovery(value);
  const allowed = Array.isArray(limits.allowedRuntimes) ? limits.allowedRuntimes : [];
  if (qr.backupRuntime && !allowed.includes(qr.backupRuntime)) {
    throw new Error(`Backup runtime "${qr.backupRuntime}" is not enabled for this guest token`);
  }
  return { ...qr, backupProfile: "" };
}

function checkPlace(channelId, threadRootId) {
  if (typeof channelId !== "string" || !UUID.test(channelId)) throw new Error("Invalid channel id");
  if (threadRootId != null && threadRootId !== "" && (typeof threadRootId !== "string" || !HEX64.test(threadRootId))) throw new Error("Invalid thread root");
}

function summarize(state, now) {
  return {
    holds: Object.values(state.holds).map((hold) => ({ ...hold, active: hold.nextProbeAtMs > now })),
    pendingResumes: Object.values(state.pendingResumes).map(({ replayEvents, ...entry }) => ({ ...entry, replayEvents: replayEvents?.length ?? 0, inFlight: false })),
    failovers: Object.values(state.failovers),
  };
}

/**
 * recovery.* RPCs for one agent. `proxy(request)` asks its live runner
 * (resolving `notRunning` when none is up); `agentDir` holds its
 * recovery-state.json for a stopped host runner ("" for a sandboxed agent,
 * whose state lives inside its container).
 */
export function createRecoveryRpc({ proxy, agentDir = "", now = Date.now }) {
  const NOT_RUNNING = { notRunning: true };
  // An acp-proxy (legacy harness) runner doesn't know these ops: answer from the file.
  const unknownOp = (reply) => typeof reply?.error === "string" && /unknown op/i.test(reply.error);
  const live = (reply) => reply && !reply.notRunning && !reply.error;
  const ask = async (request) => {
    const reply = await proxy(request, NOT_RUNNING).catch(() => NOT_RUNNING);
    if (unknownOp(reply)) return NOT_RUNNING;
    if (reply?.error) throw new Error(reply.error);
    return reply;
  };
  return {
    async status({ harness = "acp", settings = {} } = {}) {
      const reply = await ask({ op: "recovery_status" });
      if (live(reply) && Array.isArray(reply.holds)) {
        return { harness, settings: storedQuotaRecovery(settings), live: true, holds: reply.holds, pendingResumes: reply.pendingResumes ?? [], failovers: reply.failovers ?? [], checkedAtMs: reply.checkedAtMs ?? now() };
      }
      const state = agentDir ? await readRecoveryState(agentDir, { now: now(), log: { warn() {} } }) : { holds: {}, pendingResumes: {}, failovers: {} };
      return { harness, settings: storedQuotaRecovery(settings), live: false, ...summarize(state, now()), checkedAtMs: now() };
    },
    async cancel({ channelId, threadRootId, all = false } = {}) {
      if (all !== true) checkPlace(channelId, threadRootId);
      const request = all === true ? { op: "recovery_cancel", all: true } : { op: "recovery_cancel", channel: channelId, ...(threadRootId ? { root: threadRootId } : {}) };
      const reply = await ask(request);
      if (live(reply)) return { cancelledCount: Number(reply.cancelledCount ?? 0) };
      if (!agentDir) return { cancelledCount: 0 };
      const key = threadRootId ? `${channelId}_${threadRootId}` : channelId;
      let cancelledCount = 0;
      await updateRecoveryState(agentDir, (state) => {
        for (const k of Object.keys(state.pendingResumes)) {
          if (all === true || k === key || k.startsWith(`${key}_`)) { delete state.pendingResumes[k]; cancelledCount++; }
        }
        return state;
      }, { now: now() });
      return { cancelledCount };
    },
    async releaseHold({ holdKey, runtime, all = false } = {}) {
      if (holdKey != null && (typeof holdKey !== "string" || !HOLD_KEY.test(holdKey))) throw new Error("Invalid hold key");
      if (runtime != null && !QUOTA_RECOVERY_RUNTIMES.includes(runtime)) throw new Error("Unknown runtime");
      if (all !== true && !holdKey && !runtime) throw new Error("Name a hold, a runtime, or all");
      const request = { op: "recovery_release_hold", ...(all === true ? { all: true } : {}), ...(holdKey ? { holdKey } : {}), ...(runtime ? { runtime } : {}) };
      const reply = await ask(request);
      if (live(reply)) return { releasedKeys: Array.isArray(reply.releasedKeys) ? reply.releasedKeys : [] };
      if (!agentDir) return { releasedKeys: [] };
      const releasedKeys = [];
      await updateRecoveryState(agentDir, (state) => {
        for (const [key, hold] of Object.entries(state.holds)) {
          if (all === true || key === holdKey || (runtime && hold.runtime === runtime)) { delete state.holds[key]; releasedKeys.push(key); }
        }
        for (const entry of Object.values(state.pendingResumes)) if (releasedKeys.includes(entry.holdKey)) entry.resumeAtMs = now();
        return state;
      }, { now: now() });
      return { releasedKeys };
    },
  };
}

/** The agent's recovery-state.json directory on the host, or "" when it lives in a sandbox. */
export function hostRecoveryDir(agentDir, meta = {}) {
  return (meta.runner || "host") === "host" ? path.resolve(agentDir) : "";
}
