// Quota recovery's on-disk state: <agentDir>/recovery-state.json (0600,
// read-modify-write under server/file-lock.mjs). Kept apart from
// chat-settings.json on purpose: recovery never writes an owner setting, so
// turning it off leaves every chat exactly as the owner set it.
//
// Deterministic resume delivery ids (`scope:turn:reset:attempt`) and the 24h
// overdue cut-off on restart follow t3code (pingdotgg/t3code, MIT:
// UsageLimitRecoveryWorker.ts).
import fs from "node:fs/promises";
import path from "node:path";
import { updateJsonLocked } from "../../file-lock.mjs";

export const STATE_FILE = "recovery-state.json";
export const SCHEMA_VERSION = 1;
export const MAX_HOLDS = 32;
export const MAX_PENDING_RESUMES = 100;
export const MAX_FAILOVERS = 200;
/** A resume's stored messages may not exceed this; a larger batch falls back to "continue". */
export const MAX_REPLAY_BYTES = 32 * 1024;
// trust/hop: a replayed agent-started turn keeps its owner-agent framing. missed/laterHere: a late message stays marked.
const REPLAY_FIELDS = ["id", "pubkey", "kind", "created_at", "content", "tags", "name", "promptTag", "trust", "hop", "missed", "laterHere"];

export function statePath(agentDir) {
  return path.join(agentDir, STATE_FILE);
}

export function emptyState(now = Date.now()) {
  return { schemaVersion: SCHEMA_VERSION, updatedAtMs: now, holds: {}, pendingResumes: {}, failovers: {} };
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

function cleanTarget(raw) {
  if (!isObject(raw)) return null;
  const target = String(raw.target ?? "");
  if (!target) return null;
  return { target, runtime: String(raw.runtime ?? ""), profile: String(raw.profile ?? ""), model: String(raw.model ?? ""), effort: String(raw.effort ?? "") };
}

/** Keep the newest `max` entries of `map` by `field`. */
function capMap(map, max, field) {
  const entries = Object.entries(map);
  if (entries.length <= max) return map;
  entries.sort((a, b) => Number(b[1]?.[field] ?? 0) - Number(a[1]?.[field] ?? 0));
  return Object.fromEntries(entries.slice(0, max));
}

/** A validated v1 state from anything (unknown/garbled entries dropped). */
export function normalizeState(raw, now = Date.now()) {
  const state = emptyState(now);
  if (!isObject(raw) || Number(raw.schemaVersion ?? SCHEMA_VERSION) !== SCHEMA_VERSION) return state;
  state.updatedAtMs = finite(raw.updatedAtMs) ?? now;
  for (const [key, hold] of Object.entries(isObject(raw.holds) ? raw.holds : {})) {
    if (!isObject(hold) || hold.holdKey !== key || !hold.target) continue;
    const untilMs = finite(hold.untilMs);
    if (untilMs == null) continue;
    state.holds[key] = {
      holdKey: key,
      target: String(hold.target),
      runtime: String(hold.runtime ?? ""),
      scope: String(hold.scope ?? "engine"),
      window: hold.window == null ? null : String(hold.window),
      errorKind: String(hold.errorKind ?? "usage_limit"),
      requestedModel: String(hold.requestedModel ?? ""),
      resetsAtMs: finite(hold.resetsAtMs),
      untilMs,
      guessed: hold.guessed === true,
      heldAtMs: finite(hold.heldAtMs) ?? now,
      boundaryAttempts: Math.max(0, Math.floor(finite(hold.boundaryAttempts) ?? 0)),
      nextProbeAtMs: finite(hold.nextProbeAtMs) ?? untilMs,
      exhausted: hold.exhausted === true,
      message: String(hold.message ?? "").slice(0, 500),
    };
  }
  for (const [key, entry] of Object.entries(isObject(raw.pendingResumes) ? raw.pendingResumes : {})) {
    if (!isObject(entry) || entry.scopeKey !== key || !entry.channelId) continue;
    const resumeAtMs = finite(entry.resumeAtMs);
    if (resumeAtMs == null) continue;
    const mode = entry.mode === "replay" ? "replay" : "continue";
    // With "continue": messages that came after the turn that was cut short.
    const replayEvents = compactReplayEvents(entry.replayEvents);
    state.pendingResumes[key] = {
      scopeKey: key,
      channelId: String(entry.channelId),
      root: String(entry.root ?? ""),
      replyTo: String(entry.replyTo ?? ""),
      scopeKind: String(entry.scopeKind ?? (entry.root ? "thread" : "channel")),
      holdKey: String(entry.holdKey ?? ""),
      failedTurnId: String(entry.failedTurnId ?? ""),
      failedAtMs: finite(entry.failedAtMs) ?? now,
      resetsAtMs: finite(entry.resetsAtMs),
      resumeAtMs,
      attempt: Math.max(0, Math.floor(finite(entry.attempt) ?? 0)),
      deliveryId: String(entry.deliveryId ?? ""),
      mode: mode === "replay" && replayEvents === null ? "continue" : mode,
      target: cleanTarget(entry.target),
      replayEvents: replayEvents ?? [],
      sourceAuthor: String(entry.sourceAuthor ?? ""),
      // A turn with it started, and how many of those never ended (the agent crashed).
      began: entry.began === true,
      starts: Math.max(0, Math.floor(finite(entry.starts) ?? 0)),
    };
  }
  for (const [key, entry] of Object.entries(isObject(raw.failovers) ? raw.failovers : {})) {
    if (!isObject(entry) || entry.scopeKey !== key) continue;
    const primary = cleanTarget(entry.primary);
    const backup = cleanTarget(entry.backup);
    if (!primary || !backup) continue;
    state.failovers[key] = {
      scopeKey: key,
      channelId: String(entry.channelId ?? key.split("_")[0]),
      root: String(entry.root ?? ""),
      holdKey: String(entry.holdKey ?? ""),
      primary,
      backup,
      resetsAtMs: finite(entry.resetsAtMs),
      startedAtMs: finite(entry.startedAtMs) ?? now,
      switchbackAttempts: Math.max(0, Math.floor(finite(entry.switchbackAttempts) ?? 0)),
    };
  }
  return capState(state);
}

/** Enforce the caps (oldest evicted). */
export function capState(state) {
  state.holds = capMap(state.holds, MAX_HOLDS, "heldAtMs");
  state.pendingResumes = capMap(state.pendingResumes, MAX_PENDING_RESUMES, "failedAtMs");
  state.failovers = capMap(state.failovers, MAX_FAILOVERS, "startedAtMs");
  return state;
}

/**
 * The compact fields of a batch's events for a later replay, or null when
 * they would exceed MAX_REPLAY_BYTES (the caller then resumes with "continue").
 */
export function compactReplayEvents(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const event of events) {
    if (!isObject(event)) continue;
    const compact = {};
    for (const field of REPLAY_FIELDS) if (event[field] !== undefined) compact[field] = event[field];
    out.push(compact);
  }
  return Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_REPLAY_BYTES ? null : out;
}

/** `scope:turn:reset:attempt`: one id per resume delivery, stable across restarts. */
export function deliveryIdFor({ scopeKey, failedTurnId, resetsAtMs, attempt }) {
  return `${scopeKey}:${failedTurnId || "turn"}:${resetsAtMs ?? "unknown"}:${attempt ?? 0}`;
}

/** Read the state; a missing or corrupt file is a clean empty state (never throws on bad JSON). */
export async function readRecoveryState(agentDir, { now = Date.now(), log = console } = {}) {
  if (!agentDir) return emptyState(now);
  try {
    return normalizeState(JSON.parse(await fs.readFile(statePath(agentDir), "utf8")), now);
  } catch (error) {
    if (error?.code !== "ENOENT") log.warn?.(`recovery state: ${error.message}; starting clean`);
    return emptyState(now);
  }
}

/** Read-modify-write under the file lock. `mutator(state)` edits in place (or returns a new state). */
export async function updateRecoveryState(agentDir, mutator, { now = Date.now() } = {}) {
  if (!agentDir) {
    const state = emptyState(now);
    return (await mutator(state)) ?? state;
  }
  await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
  let result;
  await updateJsonLocked(statePath(agentDir), async (raw) => {
    const state = normalizeState(raw, now);
    const next = (await mutator(state)) ?? state;
    next.updatedAtMs = now;
    result = capState(next);
    return result;
  });
  return result;
}
