// Which runtime target a chat runs on, and moving a chat between runtimes
// (acp-proxy `_entry_target` / `chat_runtime` / `switch_chat_runtime` /
// `take_handoff` / `rollback_switch` / `history_note`, ported). The runner
// owns every session, so a move is: rewrite the chat's entry (the old
// runtime's model/effort go, `handoff {from, at}` is set); the next turn
// closes the scope's session and opens one on the new target, resuming that
// target's saved session for the chat when it has one, and gives that turn a
// short `<conversation-history>` note. A resumed session is given only the
// messages since its last turn; a new one the usual recent context, once.
import path from "node:path";
import fs from "node:fs/promises";
import { readChatSettings, setChatSetting, updateChatSettings } from "./chat-settings.mjs";
import { formatTarget, isDeferred, isUnusableCustom, normalizeProfile, parseTarget, runtimeTitle } from "../drivers/acp/targets.mjs";

/** Messages the relay is asked for, the newest kept, and their byte budget (acp-proxy HISTORY_*). */
export const HISTORY_FETCH = 10;
export const HISTORY_MESSAGES = 2;
export const HISTORY_BYTES = 2_000;
export const HISTORY_ITEM_CHARS = 1_000;
const HISTORY_ELLIPSIS = "…";
const HISTORY_SKIP_COMMANDS = new Set(["runtime", "profile"]);
const HISTORY_NOTICE_PREFIXES = ["Runtime for this chat:", "Runtime for this thread:", "Runtime set to", "Runtime reset to"];

const settingsFile = (agentDir) => path.join(agentDir, "chat-settings.json");

/** The target an entry names, else `inherited` (a profile-only entry moves within Hermes). */
export function entryTarget(raw, inherited) {
  if (!raw || typeof raw !== "object") return inherited;
  const hasRuntime = typeof raw.runtime === "string" && raw.runtime.trim() !== "";
  const hasProfile = Object.hasOwn(raw, "profile") && typeof raw.profile === "string";
  if (!hasRuntime && !hasProfile) return inherited;
  if (hasRuntime) {
    const parsed = parseTarget(raw.runtime);
    if (!parsed) return inherited;
    if (parsed.runtime !== "hermes") return parsed.target;
    return formatTarget("hermes", parsed.profile || (hasProfile ? normalizeProfile(raw.profile) : ""));
  }
  const inheritedParsed = parseTarget(inherited);
  if (inheritedParsed?.runtime !== "hermes") return inherited;
  return formatTarget("hermes", normalizeProfile(raw.profile));
}

/** The configured target for a chat key (`<channel>` or `<channel>_<root>`); a thread inherits its channel's. */
export function chatTarget(settings, key, defaultTarget) {
  const all = settings && typeof settings === "object" ? settings : {};
  if (!key) return defaultTarget;
  const channelKey = key.split("_")[0];
  const base = entryTarget(all[channelKey], defaultTarget);
  return key === channelKey ? base : entryTarget(all[key], base);
}

/**
 * The target a scope's turns run on. An old entry naming an unsupported
 * runtime (e.g. `runtime: "codex"`) keeps the agent's own runtime: it never
 * crashes the runner, and `/runtime` says so. So does a chat on a custom
 * runtime that was removed or disabled here (`buzz-host runtimes rm --force`).
 */
export function effectiveTarget(settings, key, defaultTarget) {
  const configured = chatTarget(settings, key, defaultTarget);
  return isDeferred(configured) || (configured !== defaultTarget && isUnusableCustom(configured)) ? defaultTarget : configured;
}

/**
 * Make `target` the chat's runtime. The old runtime's model/effort go
 * (unless `model` names the new one's); `handoff {from, at}` hands the next
 * session a history note. No fresh marker: the next turn resumes `target`'s
 * saved session for this chat if there is one (`freshDir` is accepted for
 * callers and unused). Returns the settings dropped, `{model?, effort?}`.
 */
export async function switchChatRuntime(agentDir, key, target, { model = "", from = "", defaultTarget = "", freshDir = "", now = Date.now() } = {}) {
  const parsed = parseTarget(target);
  if (!parsed) throw new Error(`Unknown runtime: ${target}`);
  const settings = await readChatSettings(agentDir);
  const inherited = key.includes("_") ? chatTarget(settings, key.split("_")[0], defaultTarget) : defaultTarget;
  const inheritedParsed = parseTarget(inherited);
  const dropped = {};
  await updateChatSettings(settingsFile(agentDir), (all) => {
    const entry = { ...(all[key] ?? {}) };
    for (const kind of ["model", "effort"]) {
      if (entry[kind]) { dropped[kind] = entry[kind]; delete entry[kind]; }
    }
    if (parsed.target === inherited) {
      delete entry.runtime;
      delete entry.profile;
    } else {
      entry.runtime = parsed.runtime;
      if (parsed.runtime === "hermes") {
        if (parsed.profile) entry.profile = parsed.profile;
        else if (inheritedParsed?.runtime === "hermes" && inheritedParsed.profile) entry.profile = "";
        else delete entry.profile;
      } else delete entry.profile;
    }
    if (model && model.toLowerCase() !== "default") {
      entry.model = model;
      if (dropped.model === model) delete dropped.model;
    }
    entry.handoff = { from: from || defaultTarget, at: now };
    all[key] = entry;
    return all;
  });
  return dropped;
}

/**
 * The agent's own runtime moved from `fromTarget` to `toTarget` (Settings):
 * every chat that ran on it by inheritance moves too, so its saved model and
 * effort (the old runtime's) go, as `/runtime` drops them for one chat. A
 * chat or thread that names its own runtime keeps its picks. Returns the
 * keys changed.
 */
export async function dropInheritedPicks(agentDir, fromTarget, toTarget) {
  if (!agentDir || !fromTarget || fromTarget === toTarget) return [];
  const changed = [];
  await updateChatSettings(settingsFile(agentDir), (all) => {
    for (const [key, entry] of Object.entries(all)) {
      if (!entry || typeof entry !== "object" || !(entry.model || entry.effort)) continue;
      if (chatTarget(all, key, fromTarget) !== fromTarget || chatTarget(all, key, toTarget) === fromTarget) continue;
      delete entry.model;
      delete entry.effort;
      if (!Object.keys(entry).length) delete all[key];
      changed.push(key);
    }
    return all;
  });
  return changed;
}

/** A composer value that clears a chat setting (back to what it inherits). */
const clears = (value) => value === null || value === "" || String(value).toLowerCase() === "default";

/**
 * The composer's pick saved as the chat's own setting (buzz-host
 * `chat.settings.set`): the very entry `/runtime`, `/model` and `/effort`
 * write for `key`, never a store of its own. Each of `runtime`, `model`,
 * `effort` is left alone when undefined, cleared when null, "" or
 * "default", else set. A runtime other than the chat's moves it there as
 * `/runtime` does (handoff note; the old runtime's model and effort go),
 * keeping a `model` picked with it. A worker chat (`noOrchestrate`) can't
 * move. Returns the chat's entry after the write.
 */
export async function setChatPick(agentDir, key, { runtime, model, effort } = {}, { defaultTarget = "", now = Date.now() } = {}) {
  if (!agentDir || !key) throw new Error("chat settings key is required");
  const settings = await readChatSettings(agentDir);
  const channel = settings[key.split("_")[0]];
  const own = settings[key];
  const keepModel = typeof model === "string" && !clears(model) ? model : "";
  let moved = false;
  if (runtime !== undefined) {
    const wanted = clears(runtime) ? (key.includes("_") ? chatTarget(settings, key.split("_")[0], defaultTarget) : defaultTarget) : parseTarget(String(runtime))?.target;
    if (!wanted) throw new Error(`Unknown runtime: ${runtime}`);
    const current = chatTarget(settings, key, defaultTarget);
    if (wanted !== current) {
      if (own?.noOrchestrate === true || channel?.noOrchestrate === true) throw new Error("Worker chats cannot switch runtimes");
      await switchChatRuntime(agentDir, key, wanted, { model: keepModel, from: current, defaultTarget, now });
      moved = true;
    }
  }
  const patch = {};
  const clear = [];
  for (const [name, value] of [["model", model], ["effort", effort]]) {
    if (value === undefined || (moved && name === "model" && keepModel)) continue;
    if (clears(value)) clear.push(name);
    else patch[name] = String(value);
  }
  if (Object.keys(patch).length || clear.length) await setChatSetting(path.join(agentDir, "chat-settings.json"), key, patch, { clear });
  return (await readChatSettings(agentDir))[key] ?? {};
}

/** The runtime a chat moved from, once (its own entry first, then its channel's). */
export async function takeChatHandoff(agentDir, key) {
  if (!agentDir || !key) return null;
  const keys = [...new Set([key, key.split("_")[0]])];
  let found = null;
  await updateChatSettings(settingsFile(agentDir), (all) => {
    for (const k of keys) {
      const entry = all[k];
      if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "handoff")) continue;
      if (!found && entry.handoff && typeof entry.handoff === "object") found = { ...entry.handoff, key: k };
      delete entry.handoff;
      if (!Object.keys(entry).length) delete all[k];
    }
    return all;
  });
  return found;
}

/**
 * The chat's new runtime couldn't start a session (installed, but not
 * signed in): put it back on `from`. Only when the chat still names
 * `target` (a newer move wins). Returns the target the chat is on now.
 */
export async function rollbackSwitch(agentDir, key, target, from, { defaultTarget = "", freshDir = "" } = {}) {
  const settings = await readChatSettings(agentDir);
  const fromTarget = parseTarget(String(from ?? ""))?.target ?? defaultTarget;
  const inherited = key.includes("_") ? chatTarget(settings, key.split("_")[0], defaultTarget) : defaultTarget;
  if (chatTarget(settings, key, defaultTarget) !== target) return chatTarget(settings, key, defaultTarget);
  const fromParsed = parseTarget(fromTarget) ?? { runtime: "", profile: "" };
  const inheritedParsed = parseTarget(inherited);
  await updateChatSettings(settingsFile(agentDir), (all) => {
    const entry = { ...(all[key] ?? {}) };
    if (entryTarget(entry, inherited) !== target) return all;
    delete entry.handoff;
    delete entry.model;
    if (fromTarget === inherited) {
      delete entry.runtime;
      delete entry.profile;
    } else {
      entry.runtime = fromParsed.runtime;
      if (fromParsed.runtime === "hermes") {
        if (fromParsed.profile) entry.profile = fromParsed.profile;
        else if (inheritedParsed?.runtime === "hermes" && inheritedParsed.profile) entry.profile = "";
        else delete entry.profile;
      } else delete entry.profile;
    }
    if (Object.keys(entry).length) all[key] = entry;
    else delete all[key];
    return all;
  });
  if (freshDir) await fs.rm(path.join(freshDir, key), { force: true }).catch(() => {});
  return chatTarget(await readChatSettings(agentDir), key, defaultTarget);
}

/** `text` in at most `limit` UTF-8 bytes, never splitting a character; a cut text ends with "…". */
export function clipUtf8(text, limit, mark = HISTORY_ELLIPSIS) {
  const raw = Buffer.from(String(text ?? ""), "utf8");
  if (raw.length <= limit) return String(text ?? "");
  const keep = Math.max(0, limit - Buffer.byteLength(mark));
  if (!keep) return "";
  return raw.subarray(0, keep).toString("utf8").replace(/�+$/u, "") + mark;
}

/** An owner's lone `/runtime` or `/profile` command, and the runner's own confirmation of it. */
function switchNoise(text, author, { agentPubkey = "" } = {}) {
  if (agentPubkey && author === agentPubkey.toLowerCase()) return HISTORY_NOTICE_PREFIXES.some((prefix) => text.startsWith(prefix));
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length > 1) return false;
  const match = lines[0]?.replace(/^(?:\s*(?:@\S+|nostr:n(?:pub|profile)1[0-9a-z]+)[,:]?)+\s*/i, "").match(/^\/(\w+)\b/);
  return Boolean(match && HISTORY_SKIP_COMMANDS.has(match[1].toLowerCase()));
}

/** Bounded transcript lines: the newest HISTORY_MESSAGES within HISTORY_BYTES (acp-proxy history_lines). */
export function historyLines(rows, { ownerPubkey = "", agentPubkey = "", exclude = [] } = {}) {
  const room = Math.max(1, Math.floor((HISTORY_BYTES - (HISTORY_MESSAGES - 1)) / HISTORY_MESSAGES));
  const owner = ownerPubkey.toLowerCase();
  const me = agentPubkey.toLowerCase();
  const skip = new Set(exclude);
  let lines = [];
  for (const event of [...(rows ?? [])].sort((a, b) => Number(a?.created_at ?? 0) - Number(b?.created_at ?? 0))) {
    let text = String(event?.content ?? "").trim();
    if (!text || skip.has(event?.id) || ![1, 9].includes(Number(event?.kind ?? 9))) continue;
    const author = String(event?.pubkey ?? "").toLowerCase();
    if (switchNoise(text, author, { agentPubkey })) continue;
    const who = owner && author === owner ? "owner" : me && author === me ? "you" : author ? `${author.slice(0, 8)}…` : "someone";
    const at = new Date(Number(event?.created_at ?? 0) * 1000).toISOString().replace(/:\d{2}\.\d{3}Z$/, " UTC").replace("T", " ");
    const head = `[${at}] ${who}: `;
    if (text.length > HISTORY_ITEM_CHARS) text = text.slice(0, HISTORY_ITEM_CHARS);
    lines.push(head + clipUtf8(text, room - Buffer.byteLength(head)));
  }
  lines = lines.slice(-HISTORY_MESSAGES);
  while (lines.length && Buffer.byteLength(lines.join("\n")) > HISTORY_BYTES) lines.shift();
  return lines;
}

/**
 * The `<conversation-history>` body for the first turn on a chat's new runtime.
 * `resumed`: that runtime's own earlier session for this chat was resumed, so
 * only what it missed follows (`missed` messages in the context section).
 * `contextIncluded`: a new session whose recent messages are already in the
 * context section, so no lines here and no request to fetch them again.
 */
export function handoffNoteBody({ key, from, to, lines = [], resumed = false, missed = 0, contextIncluded = false }) {
  const [channel, root] = String(key ?? "").split("_");
  const fetch = root ? `buzz messages thread --channel ${channel} --event ${root}` : `buzz messages get --channel ${channel} --limit 20`;
  if (resumed) {
    return [
      `This chat is back on ${runtimeTitle(to)} after ${runtimeTitle(from)}; this is your earlier ${runtimeTitle(to)} session for it, resumed.`,
      missed
        ? `The messages posted since your last turn here (including ${runtimeTitle(from)}'s replies, which appear as yours) are in the context section above.`
        : "Nothing was posted since your last turn here besides the new message.",
      `If something seems missing, fetch it: \`${fetch}\`.`,
    ].join("\n");
  }
  if (contextIncluded) {
    return [
      `This chat moved from ${runtimeTitle(from)} to ${runtimeTitle(to)}, so this session is new.`,
      "The recent conversation is in the context section above; fetch older messages only if you need them.",
      "Continue from the current task state on disk and the user's latest message.",
    ].join("\n");
  }
  return [
    `This chat moved from ${runtimeTitle(from)} to ${runtimeTitle(to)}, so this session is new.`,
    `${lines.length ? "Only the newest messages are included, for orientation. " : ""}The full conversation is not replayed; fetch it if you need it: \`${fetch}\`.`,
    "",
    ...(lines.length ? [...lines, ""] : []),
    "Continue from the current task state on disk and the user's latest message.",
  ].join("\n");
}

/** Recent chat messages from the runner's relay connection (thread: its replies + root). Never throws. */
export async function fetchHistoryRows(relay, key, { timeoutMs = 5_000 } = {}) {
  if (typeof relay?.query !== "function" || !key) return [];
  const [channel, root] = key.split("_");
  try {
    if (root) {
      const [rootEvents, replies] = await Promise.all([
        relay.query({ ids: [root], limit: 1 }, timeoutMs),
        relay.query({ kinds: [9], "#h": [channel], "#e": [root], limit: HISTORY_FETCH }, timeoutMs),
      ]);
      return [...rootEvents, ...replies];
    }
    return await relay.query({ kinds: [9], "#h": [channel], limit: HISTORY_FETCH }, timeoutMs);
  } catch { return []; }
}
