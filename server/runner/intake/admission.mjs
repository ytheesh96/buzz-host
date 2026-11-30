import { eventChannelId, threadRoot } from "./scope.mjs";

const CHAT_KINDS = new Set([1, 7, 9]);
const HEX64 = /^[0-9a-f]{64}$/i;

function hasPubkeyMention(event, pubkey) {
  return (event?.tags ?? []).some((tag) => tag?.[0] === "p" && String(tag?.[1] ?? "").toLowerCase() === pubkey.toLowerCase());
}

function hasTextMention(event, pubkey, npub = "") {
  const text = String(event?.content ?? "").toLowerCase();
  return text.includes(pubkey.toLowerCase()) || (npub && text.includes(npub.toLowerCase()));
}

/** Pure admission decision: authorization and mention rules only; never dispatches. */
export function classify(event, context = {}) {
  if (!event || typeof event !== "object" || !HEX64.test(event.id ?? "") || !HEX64.test(event.pubkey ?? "")) {
    return { type: "ignore", reason: "invalid-event" };
  }
  const agent = String(context.agentPubkey ?? "").toLowerCase();
  const sender = event.pubkey.toLowerCase();
  if (agent && sender === agent) return { type: "ignore", reason: "self" };
  if (event.kind === 5 || event.kind === 40003) return { type: event.kind === 40003 ? "edit" : "ignore", reason: event.kind === 40003 ? "edit" : "deletion" };
  if (!CHAT_KINDS.has(Number(event.kind))) return { type: "ignore", reason: "kind" };

  const channelId = eventChannelId(event) || context.channelId || "";
  const channelInfo = context.channelInfo ?? {};
  const isDm = channelInfo.type === "dm" || channelInfo.channel_type === "dm" || context.isDm === true;
  const labels = channelInfo.labels ?? [];
  const isSolo = labels.includes?.("buzz.solo") || labels.some?.((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.solo");
  const respondTo = context.respondTo ?? "owner-only";
  const owner = String(context.ownerPubkey ?? "").toLowerCase();
  const allowlist = new Set((context.respondToAllowlist ?? []).map((item) => String(item).toLowerCase()));
  if (respondTo === "owner-only" && owner && sender !== owner) return { type: "ignore", reason: "owner-only" };
  if (respondTo === "allowlist" && !allowlist.has(sender) && sender !== owner) return { type: "ignore", reason: "not-allowlisted" };
  if (respondTo !== "owner-only" && respondTo !== "allowlist" && respondTo !== "anyone") {
    return { type: "ignore", reason: "invalid-policy" };
  }

  const mentioned = context.noMentionFilter === true || isDm || isSolo || hasPubkeyMention(event, agent) || hasTextMention(event, agent, context.agentNpub);
  const repliesToAgent = Boolean(context.replyToPubkey && String(context.replyToPubkey).toLowerCase() === agent && threadRoot(event));
  if (!mentioned && !repliesToAgent) return { type: "ignore", reason: "not-addressed" };
  if (context.wakeInFlight) return { type: "wait", reason: "wake-in-flight", channelId, mentioned };
  if (context.inFlight) {
    const eventRoot = threadRoot(event);
    const routeKey = isDm ? (eventRoot || "conversation") : (eventRoot || event.id);
    if (context.steerable !== false && context.inFlightRoute === routeKey) {
      return { type: "steer", reason: "same-route", channelId, mentioned };
    }
    return { type: "wait", reason: "different-route", channelId, mentioned };
  }
  return { type: "answer", channelId, mentioned };
}

export { hasPubkeyMention };
