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

const HEX64_RE = /^[0-9a-f]{64}$/i;
const KIND_REACTION = 7;

/** Who a plugin's watch wake is from (plugin-watches.mjs): nobody on Buzz, so never the owner. */
export const OUTSIDE = "0".repeat(64);
/** `kind` of such a wake when its text is all fixed sentences, with nothing anybody outside wrote,
 * and is about a pull request of the owner's own.
 * Not a field of its own: a runner from before this would refuse the wake. To it, any kind locks. */
export const FIXED_TEXT = 0;

/** NIP-25: a reaction's target is its last `e` tag. A choice turn event keeps the signed tags in `reactionTags`. */
function reactionTarget(event) {
  // A choice turn's pick, or a watch wake's observed event (wake.mjs), which carries the target itself.
  const picked = String(event?.choice?.messageId ?? event?.target ?? "");
  if (HEX64_RE.test(picked)) return picked.toLowerCase();
  const tags = Array.isArray(event?.reactionTags) ? event.reactionTags : event?.tags;
  const target = (Array.isArray(tags) ? tags : []).filter((tag) => tag?.[0] === "e" && HEX64_RE.test(String(tag?.[1] ?? ""))).at(-1)?.[1];
  return target ? target.toLowerCase() : "";
}

/**
 * Where a turn started, for turn-authors.json: `eventId` is the timeline row the app draws the
 * turn's delegation lines under (and links back to); `proof` is the signed event that shows who
 * started it, when that is another event (a reaction to `eventId`). A message is both.
 */
function originOf(event) {
  if (Number(event?.kind) === KIND_REACTION) {
    const target = reactionTarget(event);
    return { eventId: target, proof: String(event.id ?? "") };
  }
  return { eventId: String(event?.id ?? ""), proof: "" };
}

/**
 * Records who started the turn in chat `key`, which orch_delegate (and owner Workspaces) read as
 * "owner-initiated", and where it started.
 *
 * - Events in the batch: the newest non-agent author; anyone but the owner in the batch wins (not
 *   owner-initiated). A reaction (an option pick) records the message it is on.
 * - No events (a wake: timer, Attention, an orchestrator result): `wake.observed`, the events a
 *   watch observed (attention.mjs), count as the batch, so an owner's reaction there records as above
 *   and anyone else's event makes the turn not owner-initiated. With no origin the chat's author
 *   is kept as it was (wakes never changed it) but its `eventId` is dropped: that message didn't
 *   start this turn. The dropped id stays as `proof`, so a sandboxed agent's relay check is unchanged.
 * - A plugin's wake about the owner's own pull request, without outside text (FIXED_TEXT), takes
 *   only its own turn: `before` keeps the author and proof from before it, and the next wake with no
 *   origin puts them back. Background work that comes back (`continues`) doesn't, as it may be that
 *   turn's. Whose it is isn't known: an earlier owner turn's is refused too, and once a timer has
 *   put the author back, that turn's own is allowed. Any other outside wake drops `before`: its text
 *   stays in the conversation, and only a new owner turn unlocks.
 * - `dm`: the chat is a DM. Kept over wakes, which may not know it.
 * - `observed`: a watch saw the event; nobody wrote it to the agent. orch_steer doesn't continue a finished task then.
 * - `jobEnded`: a delegated task's end started the turn (`wake.jobEnded`), or the turn goes on with such a turn's
 *   work. `jobsSince`: when the first such turn since the owner's last message here began. Only a message (or
 *   pick) of theirs clears it, not one a watch saw (orchestrator.mjs MAX_CHAINED_JOBS).
 */
export async function recordTurnAuthor(agentDirOrFile, key, events, agentPubkey, now = Date.now(), ownerPubkey = "", wake = null, dm = false) {
  const file = agentDirOrFile.endsWith(".json") ? agentDirOrFile : path.join(agentDirOrFile, "turn-authors.json");
  const agent = String(agentPubkey).toLowerCase();
  const observed = !events?.length && Array.isArray(wake?.observed) && wake.observed.length ? wake.observed : events;
  const authored = [...(observed ?? [])].reverse().filter((event) =>
    typeof event?.pubkey === "string" && event.pubkey.toLowerCase() !== agent);
  // A turn with anyone but the owner in its batch (e.g. another agent's mention queued behind
  // an owner message) is not owner-initiated: record that author, so orch_delegate refuses it.
  const owner = String(ownerPubkey ?? "").toLowerCase();
  const last = (owner && authored.find((event) => event.pubkey.toLowerCase() !== owner)) || authored[0];
  const ownerWrote = observed === events && authored.some((event) => event.pubkey.toLowerCase() === owner);
  const save = (record) => updateJsonLocked(file, (records) => {
    const previous = records[key];
    const next = record(previous);
    if (!next) return records;
    const jobEnded = wake?.jobEnded === true || (wake?.continues === true && previous?.jobEnded === true);
    const jobsSince = ownerWrote ? 0 : previous?.jobsSince || (jobEnded ? now : 0);
    records[key] = {
      ...next,
      ...(dm || previous?.dm === true ? { dm: true } : {}),
      ...(last && observed !== events ? { observed: true } : {}),
      ...(jobEnded ? { jobEnded } : {}),
      ...(jobsSince ? { jobsSince } : {}),
    };
    const keys = Object.keys(records).sort((a, b) => Number(records[b]?.at ?? 0) - Number(records[a]?.at ?? 0));
    for (const stale of keys.slice(MAX_TURN_AUTHORS)) delete records[stale];
    return records;
  });
  const entry = (author, { eventId, proof }) => ({
    author,
    ...(eventId ? { eventId } : {}),
    ...(proof && proof !== eventId ? { proof } : {}),
    at: now,
  });
  if (last) {
    const fixedText = observed === wake?.observed && observed.every((event) => event?.pubkey === OUTSIDE && event.kind === FIXED_TEXT);
    return save((previous) => {
      const next = entry(last.pubkey, originOf(last));
      if (!fixedText || typeof previous?.author !== "string") return next;
      return { ...next, before: previous.before ?? { author: previous.author, proof: previous.proof || previous.eventId || "" } };
    });
  }
  if (!wake) return readJsonObject(file);
  return save((previous) => {
    if (!previous || typeof previous !== "object" || typeof previous.author !== "string") return null;
    const { before } = previous;
    if (!wake.continues && previous.author === OUTSIDE && typeof before?.author === "string") {
      return entry(before.author, { eventId: "", proof: before.proof });
    }
    const proof = previous.proof || previous.eventId || "";
    return { ...entry(previous.author, { eventId: "", proof }), ...(before ? { before } : {}) };
  });
}

export { MAX_SESSION_CHATS, MAX_TURN_AUTHORS };
