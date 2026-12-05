import fs from "node:fs/promises";
import path from "node:path";
import { updateJsonLocked } from "../../file-lock.mjs";

const MAX_TURN_AUTHORS = 200;
const MAX_SESSION_CHATS = 500;

export async function readJsonObject(filePath) {
  try {
    const value = JSON.parse(await fs.readFile(filePath, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return {};
    throw error;
  }
}

export function readChatSettings(agentDirOrFile) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "chat-settings.json");
  return readJsonObject(file);
}

export function updateChatSettings(agentDirOrFile, mutator) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "chat-settings.json");
  return updateJsonLocked(file, mutator);
}

/** Prune expired ephemeral chat-settings entries (e.g. orchestrated Solo chats with expiresAt) in place. */
export function pruneExpiredChatSettingsInPlace(settings, now = Date.now()) {
  if (!settings || typeof settings !== "object") return settings;
  for (const [k, v] of Object.entries(settings)) {
    if (v && typeof v === "object" && typeof v.expiresAt === "number" && v.expiresAt > 0 && v.expiresAt < now) {
      delete settings[k];
    }
  }
  return settings;
}

/** Resolve a channel or thread's explicit settings with native runner inheritance rules. */
export function wantedFor(settings, key, channelKey = key.split("_")[0]) {
  const all = settings && typeof settings === "object" ? settings : {};
  const base = all[channelKey] && typeof all[channelKey] === "object" ? all[channelKey] : {};
  const own = key === channelKey || !all[key] || typeof all[key] !== "object" ? {} : all[key];
  const changedTarget = ["runtime", "profile"].some((field) =>
    Object.hasOwn(own, field) && String(own[field] ?? "") !== String(base[field] ?? ""));
  const result = { ...base, ...own };
  if (changedTarget) {
    if (!Object.hasOwn(own, "model")) delete result.model;
    if (!Object.hasOwn(own, "effort")) delete result.effort;
  }
  return result;
}

export async function setChatSetting(agentDirOrFile, key, patch, { clear = [] } = {}) {
  if (!key || typeof key !== "string") throw new Error("chat settings key is required");
  return updateChatSettings(agentDirOrFile, (settings) => {
    const nextEntry = { ...(settings[key] ?? {}), ...(patch ?? {}) };
    for (const name of clear) delete nextEntry[name];
    if (Object.keys(nextEntry).length) settings[key] = nextEntry;
    else delete settings[key];
    return settings;
  });
}

export async function clearChatSetting(agentDirOrFile, key) {
  return updateChatSettings(agentDirOrFile, (settings) => {
    delete settings[key];
    return settings;
  });
}

export async function takeHandoff(agentDirOrFile, key) {
  let handoff;
  await updateChatSettings(agentDirOrFile, (settings) => {
    handoff = settings[key]?.handoff;
    if (settings[key]) {
      delete settings[key].handoff;
      if (!Object.keys(settings[key]).length) delete settings[key];
    }
    return settings;
  });
  return handoff ?? null;
}

export async function requestFresh(agentDirOrDirPath, key, freshDir = "") {
  const directory = freshDir || (agentDirOrDirPath.endsWith(".json") ? path.join(path.dirname(agentDirOrDirPath), "fresh") : path.join(agentDirOrDirPath, "fresh"));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const marker = path.join(directory, key);
  const handle = await fs.open(marker, "a", 0o600);
  await handle.close();
  await fs.chmod(marker, 0o600);
  return marker;
}

export async function readModelRestore(agentDirOrFile) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "model-restore.json");
  return readJsonObject(file);
}

export async function setModelRestore(agentDirOrFile, sessionId, value) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "model-restore.json");
  return updateJsonLocked(file, (restore) => {
    restore[sessionId] = { ...(restore[sessionId] ?? {}), ...value };
    return restore;
  });
}

/** A driver replaced `from` with a new session `to`: the restore point follows the conversation. */
export async function moveModelRestore(agentDirOrFile, from, to) {
  if (!from || !to || from === to) return;
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "model-restore.json");
  await updateJsonLocked(file, (restore) => {
    if (restore[from] && !restore[to]) restore[to] = { ...restore[from] };
    return restore;
  });
}

export async function readSessionChats(agentDirOrFile) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "session-chats.json");
  return readJsonObject(file);
}

export async function writeSessionChat(agentDirOrFile, sessionId, { chatSettings = {}, ...entry }, now = Date.now()) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "session-chats.json");
  return updateJsonLocked(file, (sessions) => {
    gcSessionChatsInPlace(sessions, chatSettings, now);
    // Reopening (resuming) a session keeps when its last turn ended: a runtime switch back reads it.
    const lastTurnAt = entry.lastTurnAt ?? sessions[sessionId]?.lastTurnAt;
    sessions[sessionId] = { ...entry, at: entry.at ?? now, ...(lastTurnAt ? { lastTurnAt } : {}) };
    const keys = Object.keys(sessions).sort((a, b) => Number(sessions[b]?.at ?? 0) - Number(sessions[a]?.at ?? 0));
    for (const stale of keys.slice(MAX_SESSION_CHATS)) delete sessions[stale];
    return sessions;
  });
}

/** Record when a saved session's last turn ended (ms), so a resume can be given only what it missed. */
export async function touchSessionChat(agentDirOrFile, sessionId, lastTurnAt = Date.now()) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "session-chats.json");
  return updateJsonLocked(file, (sessions) => {
    if (sessions[sessionId] && typeof sessions[sessionId] === "object") sessions[sessionId].lastTurnAt = lastTurnAt;
    return sessions;
  });
}

/** `/new`: forget every runtime's saved session for `key`, so a later switch back can't resume one either. */
export async function forgetSessionChats(agentDirOrFile, key) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "session-chats.json");
  return updateJsonLocked(file, (sessions) => {
    for (const [sid, entry] of Object.entries(sessions)) if (entry?.key === key) delete sessions[sid];
    return sessions;
  });
}

/** The newest saved session for a scope on `runtime` (session-chats.json), for a resume after a restart or a runtime switch back. */
export async function latestSessionFor(agentDir, key, runtime) {
  if (!agentDir || !key) return "";
  const sessions = await readSessionChats(agentDir).catch(() => ({}));
  let best = "";
  let bestAt = -Infinity;
  for (const [sid, entry] of Object.entries(sessions ?? {})) {
    if (entry?.key !== key || (runtime && entry?.runtime !== runtime)) continue;
    const at = Number(entry?.at ?? 0);
    if (at > bestAt) { best = sid; bestAt = at; }
  }
  return best;
}

export function gcSessionChatsInPlace(sessions, chatSettings = {}, now = Date.now()) {
  for (const [sid, entry] of Object.entries(sessions)) {
    const expiry = Number(chatSettings?.[entry?.key]?.expiresAt ?? 0);
    if (expiry && expiry <= now) delete sessions[sid];
  }
  return sessions;
}

export async function recordTurnAuthor(agentDirOrFile, key, events, agentPubkey, now = Date.now(), ownerPubkey = "") {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "turn-authors.json");
  const authored = [...(events ?? [])].reverse().filter((event) =>
    typeof event?.pubkey === "string" && event.pubkey.toLowerCase() !== String(agentPubkey).toLowerCase());
  // A turn with anyone but the owner in its batch (e.g. another agent's mention queued behind
  // an owner message) is not owner-initiated: record that author, so orch_delegate refuses it.
  const owner = String(ownerPubkey ?? "").toLowerCase();
  const last = (owner && authored.find((event) => event.pubkey.toLowerCase() !== owner)) || authored[0];
  if (!last) return readJsonObject(file);
  return updateJsonLocked(file, (records) => {
    records[key] = { author: last.pubkey, eventId: last.id, at: now };
    const keys = Object.keys(records).sort((a, b) => Number(records[b]?.at ?? 0) - Number(records[a]?.at ?? 0));
    for (const stale of keys.slice(MAX_TURN_AUTHORS)) delete records[stale];
    return records;
  });
}

export { MAX_SESSION_CHATS, MAX_TURN_AUTHORS };
