import { eventChannelId, threadRoot } from "./scope.mjs";

// Matches buzz-acp's default mention kinds (and buzz-app attention CHAT_KINDS):
// stream message, edit, reminder, workflow approval. Reactions (kind:7) and
// deletions are addressed to the agent but are not someone talking to it.
export const KIND_EDIT = 40003;
export const KIND_REMINDER = 40007;
export const KIND_WORKFLOW_APPROVAL = 46010;
export const MENTION_KINDS = Object.freeze([9, KIND_EDIT, KIND_REMINDER, KIND_WORKFLOW_APPROVAL]);
const CHAT_KINDS = new Set(MENTION_KINDS);
const HEX64 = /^[0-9a-f]{64}$/i;

function hasPubkeyMention(event, pubkey) {
  return (event?.tags ?? []).some((tag) => tag?.[0] === "p" && String(tag?.[1] ?? "").toLowerCase() === pubkey.toLowerCase());
}

function hasTextMention(event, pubkey, npub = "") {
  const text = String(event?.content ?? "").toLowerCase();
  return text.includes(pubkey.toLowerCase()) || (npub && text.includes(npub.toLowerCase()));
}

function isDmChannel(channelInfo = {}, context = {}) {
  return channelInfo.type === "dm" || channelInfo.channel_type === "dm" || context.isDm === true;
}

function isSoloChannel(channelInfo = {}) {
  const labels = channelInfo.labels ?? channelInfo.tags ?? [];
  return Boolean(channelInfo.solo === true || labels.includes?.("buzz.solo") || labels.some?.((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.solo"));
}

/** The orchestrator's visible brief/follow-up in a worker chat; the wake file is what delivers it. */
export function isOrchPrompt(event) {
  return (event?.tags ?? []).some((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.orch.prompt");
}

/**
 * The route a message's turn belongs to; a new message steers a running turn only on the
 * same route. A thread is its root. A DM or Solo chat is one top-level conversation, so its
 * top-level messages share one route; any other top-level channel message is its own route.
 */
export function turnRoute(event, channelInfo = {}, context = {}) {
  const root = threadRoot(event);
  if (root) return root;
  return isDmChannel(channelInfo, context) || isSoloChannel(channelInfo) ? "conversation" : event.id;
}

/** Pure admission decision: authorization and mention rules only; never dispatches. */
export function classify(event, context = {}) {
  if (!event || typeof event !== "object" || !HEX64.test(event.id ?? "") || !HEX64.test(event.pubkey ?? "")) {
    return { type: "ignore", reason: "invalid-event" };
  }
  const agent = String(context.agentPubkey ?? "").toLowerCase();
  const sender = event.pubkey.toLowerCase();
  if (agent && sender === agent) return { type: "ignore", reason: "self" };
  if (!CHAT_KINDS.has(Number(event.kind))) return { type: "ignore", reason: event.kind === 5 ? "deletion" : "kind" };

  const channelId = eventChannelId(event) || context.channelId || "";
  const channelInfo = context.channelInfo ?? {};
  const isDm = isDmChannel(channelInfo, context);
  const isSolo = isSoloChannel(channelInfo);
  const respondTo = context.respondTo ?? "owner-only";
  const owner = String(context.ownerPubkey ?? "").toLowerCase();
  // Fail closed: an unknown owner must never widen owner-only/allowlist admission.
  if (!HEX64.test(owner)) return { type: "ignore", reason: "no-owner" };
  const allowlist = new Set((context.respondToAllowlist ?? []).map((item) => String(item).toLowerCase()));
  // buzz-acp's author gate: the owner and same-owner sibling agents (an owner-signed
  // NIP-OA auth tag on their profile, resolved by the caller) count as the owner.
  const ownerSide = sender === owner || context.senderIsOwnerSibling === true;
  if (respondTo !== "owner-only" && respondTo !== "allowlist" && respondTo !== "anyone") {
    return { type: "ignore", reason: "invalid-policy" };
  }
  // DM hardening (buzz-acp author_allowed): clients p-tag every DM participant, so in a
  // DM only the owner side may fire a turn; the allowlist and "anyone" don't apply.
  if (isDm && !ownerSide) return { type: "ignore", reason: "dm-not-owner" };
  if (respondTo === "owner-only" && !ownerSide) return { type: "ignore", reason: "owner-only" };
  if (respondTo === "allowlist" && !allowlist.has(sender) && !ownerSide) return { type: "ignore", reason: "not-allowlisted" };
  // A delegated worker gets its brief and follow-ups from the orchestrator's wake file. The
  // visible copy in the Solo chat comes from the delegating sibling (owner side), so answering
  // it too would run every task twice.
  if (isOrchPrompt(event)) return { type: "ignore", reason: "orch-prompt" };

  const directMention = Boolean(agent) && (hasPubkeyMention(event, agent) || hasTextMention(event, agent, context.agentNpub));
  const mentioned = context.noMentionFilter === true || isDm || isSolo || directMention;
  const repliesToAgent = Boolean(context.replyToPubkey && String(context.replyToPubkey).toLowerCase() === agent && threadRoot(event));
  if (!mentioned && !repliesToAgent) return { type: "ignore", reason: "not-addressed" };
  if (context.wakeInFlight) return { type: "wait", reason: "wake-in-flight", channelId, mentioned, directMention };
  if (context.inFlight) {
    const routeKey = turnRoute(event, channelInfo, context);
    if (context.steerable !== false && context.inFlightRoute === routeKey) {
      return { type: "steer", reason: "same-route", channelId, mentioned, directMention };
    }
    return { type: "wait", reason: "different-route", channelId, mentioned, directMention };
  }
  return { type: "answer", channelId, mentioned, directMention };
}

export { hasPubkeyMention };
