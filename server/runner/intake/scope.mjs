import fs from "node:fs/promises";
import path from "node:path";

const HEX64 = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function eventChannelId(event) {
  return event?.tags?.find((tag) => tag?.[0] === "h" && UUID.test(tag?.[1] ?? ""))?.[1]?.toLowerCase() ?? "";
}

export function threadRoot(event) {
  const eTags = (event?.tags ?? []).filter((tag) => tag?.[0] === "e" && HEX64.test(tag?.[1] ?? "") && tag[3] !== "mention");
  const markedRoot = eTags.find((tag) => tag[3] === "root")?.[1];
  if (markedRoot) return markedRoot.toLowerCase();
  const markedReply = eTags.find((tag) => tag[3] === "reply")?.[1];
  if (markedReply) return markedReply.toLowerCase();
  if (eTags.length >= 2) return eTags[0][1].toLowerCase();
  if (eTags.length === 1) return eTags[0][1].toLowerCase();
  return "";
}

/** The thread a turn runs in: its last message's, else its wake's or its session's own. "" at the chat's top level. */
export function turnRoot(batch) {
  const last = batch?.events?.at(-1);
  return (last ? threadRoot(last) : "") || (batch?.wake?.root ?? batch?.scope?.root ?? "");
}

/** Is conversation key `key` in channel `channel` (the channel's own key or one of its `channel_<root>` scopes)? */
export function inChannelScope(key, channel) {
  return Boolean(channel) && !channel.includes("_") && (key === channel || String(key ?? "").startsWith(`${channel}_`));
}

/** The channel and thread root ("" = none) of a conversation key. */
export function conversationOf(key) {
  const [channelId, root = ""] = String(key).split("_");
  return { channelId, root };
}

export function scopeKey(scope) {
  return scope?.kind === "thread" ? `${scope.channelId}_${scope.root}` : scope?.channelId ?? "";
}

/** Resolve per-chat session scope without consuming turn-start state. */
export async function scopeFor(event, {
  sessionPolicy = "thread",
  channelInfo = {},
  channelId,
} = {}) {
  channelId = channelId ?? eventChannelId(event) ?? channelInfo.id ?? "";
  if (!UUID.test(channelId)) throw new Error("invalid conversation");
  const isDm = channelInfo.type === "dm" || channelInfo.channel_type === "dm";
  const labels = channelInfo.labels ?? channelInfo.tags ?? [];
  const isSolo = labels.some((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.solo") || labels.includes?.("buzz.solo");
  const root = threadRoot(event) || (event?.id && HEX64.test(event.id) ? event.id.toLowerCase() : "");
  const kind = !isDm && !isSolo && sessionPolicy === "thread" && root ? "thread" : "channel";
  const scope = {
    kind,
    channelId,
    ...(kind === "thread" ? { root } : {}),
    key: kind === "thread" ? `${channelId}_${root}` : channelId,
    replyTo: threadRoot(event) || (kind === "thread" ? root : ""),
  };
  return scope;
}

/** Atomically consume a fresh-session marker when a turn is ready to start. */
export async function consumeFreshMarker(scope, freshDir = "") {
  if (!freshDir || !scope?.key) return false;
  try {
    await fs.unlink(path.join(freshDir, scope.key));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function recordChannelLabels(channelId, tags) {
  const labels = (tags ?? []).filter((tag) => Array.isArray(tag) && tag[0] === "t").map((tag) => tag[1]);
  return { channelId, labels, solo: labels.includes("buzz.solo") };
}

export const isValidConversation = (channelId, root) => UUID.test(channelId ?? "") && (root == null || HEX64.test(root));
