import { eventChannelId, threadRoot } from "./scope.mjs";

// Matches buzz-acp's default mention kinds (and buzz-app attention CHAT_KINDS):
// stream message, edit, reminder, workflow approval. Reactions (kind:7) and
// deletions are addressed to the agent but are not someone talking to it.
export const KIND_EDIT = 40003;
export const KIND_REMINDER = 40007;
export const KIND_WORKFLOW_APPROVAL = 46010;
export const MENTION_KINDS = Object.freeze([9, KIND_EDIT, KIND_REMINDER, KIND_WORKFLOW_APPROVAL]);
const CHAT_KINDS = new Set(MENTION_KINDS);
export const KIND_REACTION = 7;
const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** Who may start a turn: the owner; + the owner's own agents; + listed people; + anyone. */
export const RESPOND_TO_MODES = Object.freeze(["owner-only", "owner-agents", "allowlist", "anyone"]);
const HEX64 = /^[0-9a-f]{64}$/i;

function hasPubkeyMention(event, pubkey) {
  return (event?.tags ?? []).some((tag) => tag?.[0] === "p" && String(tag?.[1] ?? "").toLowerCase() === pubkey.toLowerCase());
}

/** True when the event p-tags someone other than `owner` (the same test as commandForOther). */
function tagsSomeoneBesides(event, owner) {
  return (event?.tags ?? []).some((tag) => tag?.[0] === "p" && HEX64.test(String(tag?.[1] ?? "")) && String(tag[1]).toLowerCase() !== owner);
}

function hasTextMention(event, pubkey, npub = "") {
  const text = String(event?.content ?? "").toLowerCase();
  return text.includes(pubkey.toLowerCase()) || (npub && text.includes(npub.toLowerCase()));
}

function pTagged(tags = []) {
  return tags.filter((tag) => tag?.[0] === "p" && HEX64.test(String(tag?.[1] ?? ""))).map((tag) => String(tag[1]).toLowerCase());
}

/**
 * True when the DM's members are exactly `sender` and `agent`: the `p` tags on the channel's
 * kind:39000 metadata, as the relay publishes it for a DM. It goes by the metadata the caller has:
 * no member list gives false, but it can't tell when that list is out of date. The members are the
 * authority: a message that @mentions a third person is still part of this 1:1 DM.
 */
function isOneToOneDm(channelInfo, sender, agent) {
  if (!agent || !sender) return false;
  const members = new Set(pTagged(channelInfo.tags ?? []));
  return members.size === 2 && members.has(sender) && members.has(agent);
}

function isDmChannel(channelInfo = {}, context = {}) {
  return channelInfo.type === "dm" || channelInfo.channel_type === "dm" || context.isDm === true;
}

function isSoloChannel(channelInfo = {}) {
  const labels = channelInfo.labels ?? channelInfo.tags ?? [];
  return Boolean(channelInfo.solo === true || labels.includes?.("buzz.solo") || labels.some?.((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.solo"));
}

/** The Solo chat's creator: the `P` tag on its kind:39000 metadata, lowercased, or "". */
export function soloCreator(channelInfo = {}) {
  const tag = (channelInfo.tags ?? []).find((item) => Array.isArray(item) && item[0] === "P" && HEX64.test(String(item[1] ?? "")));
  return tag ? String(tag[1]).toLowerCase() : "";
}

/**
 * True when this agent created the Solo chat to host another agent: the orchestrator's
 * delegated worker chat (orchestrator.mjs createSoloChat). The chat's own agent is the worker,
 * so the creator answers there only when mentioned. A chat it delegated to itself is marked
 * as its own worker chat (chat-settings noOrchestrate) and stays its own.
 */
export function hostsSoloChat(channelInfo = {}, context = {}) {
  const agent = String(context.agentPubkey ?? "").toLowerCase();
  return Boolean(agent) && isSoloChannel(channelInfo) && soloCreator(channelInfo) === agent && context.ownWorkerChat !== true;
}

/** The orchestrator's visible brief/follow-up in a worker chat; the wake file is what delivers it. */
export function isOrchPrompt(event) {
  return (event?.tags ?? []).some((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.orch.prompt");
}

/** The orchestrator's wake nudge to a sleeping worker (orchestrator.mjs nudgeSleepingWorker). */
export function isOrchNudge(event) {
  return (event?.tags ?? []).some((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.orch.nudge");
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

/**
 * A tap on one of the agent's tap-to-choose options (`buzz messages send --option`): a kind:7
 * reaction to the offering message whose content is the label, with `["choice", "<option id>"]`
 * and a `p` tag naming this agent. Null for anything else, ordinary reactions included.
 */
export function choiceReaction(event, agentPubkey) {
  if (Number(event?.kind) !== KIND_REACTION) return null;
  const agent = String(agentPubkey ?? "").toLowerCase();
  if (!agent || !hasPubkeyMention(event, agent)) return null;
  const optionId = (event.tags ?? []).find((tag) => tag?.[0] === "choice")?.[1];
  if (!OPTION_ID.test(String(optionId ?? ""))) return null;
  // NIP-25: the last event reference is the reaction's target.
  const target = (event.tags ?? []).filter((tag) => tag?.[0] === "e" && HEX64.test(String(tag?.[1] ?? ""))).at(-1)?.[1];
  if (!target) return null;
  return { optionId, messageId: target.toLowerCase(), label: String(event.content ?? "").trim() };
}

/**
 * The pick as a turn sees it: the reaction, routed to the offer's conversation (its thread; in a
 * DM or Solo chat a top-level offer's conversation is the chat), with its content saying what was
 * chosen. `reactionTags` keeps the signed tags for the prompt; `tags` is only the route, so a
 * label can never read as a command and a top-level pick is never answered in a thread.
 * `offer` is the offering message when it could be read; null when it could not.
 */
export function choiceTurnEvent(event, choice, offer, channelInfo = {}, context = {}) {
  const offerRoot = offer ? threadRoot(offer) : "";
  const conversational = isDmChannel(channelInfo, context) || isSoloChannel(channelInfo);
  const root = offerRoot || (conversational ? "" : choice.messageId);
  const channelTags = (event.tags ?? []).filter((tag) => tag?.[0] === "h" || tag?.[0] === "p");
  return {
    ...event,
    content: `Chose "${choice.label}" (option ${choice.optionId}) on your message ${choice.messageId}. This is a tap on one of your message's options: a reaction, not a reply.`,
    tags: [...channelTags, ...(root ? [["e", root, "", "root"]] : [])],
    reactionTags: event.tags ?? [],
    choice,
  };
}

/** Pure admission decision: authorization and mention rules only; never dispatches. */
export function classify(event, context = {}) {
  if (!event || typeof event !== "object" || !HEX64.test(event.id ?? "") || !HEX64.test(event.pubkey ?? "")) {
    return { type: "ignore", reason: "invalid-event" };
  }
  const agent = String(context.agentPubkey ?? "").toLowerCase();
  const sender = event.pubkey.toLowerCase();
  if (agent && sender === agent) return { type: "ignore", reason: "self" };
  const isChoice = Boolean(event.choice) && Number(event.kind) === KIND_REACTION;
  if (!CHAT_KINDS.has(Number(event.kind)) && !isChoice) return { type: "ignore", reason: event.kind === 5 ? "deletion" : "kind" };

  const channelId = eventChannelId(event) || context.channelId || "";
  const channelInfo = context.channelInfo ?? {};
  const isDm = isDmChannel(channelInfo, context);
  const isSolo = isSoloChannel(channelInfo);
  const respondTo = context.respondTo ?? "owner-only";
  const owner = String(context.ownerPubkey ?? "").toLowerCase();
  // Fail closed: an unknown owner must never widen owner-only/allowlist admission.
  if (!HEX64.test(owner)) return { type: "ignore", reason: "no-owner" };
  const allowlist = new Set((context.respondToAllowlist ?? []).map((item) => String(item).toLowerCase()));
  if (!RESPOND_TO_MODES.includes(respondTo)) return { type: "ignore", reason: "invalid-policy" };
  const isOwner = sender === owner;
  // A same-owner agent (an owner-signed NIP-OA auth tag on its profile, resolved by the caller).
  const sibling = !isOwner && context.senderIsOwnerSibling === true;
  // The orchestrator's wake nudge in a delegated worker chat is signed by the delegating sibling;
  // it is orchestration, not one agent talking to another, so it is admitted as the owner side.
  // Only there, and only as a p-tag mention outside a DM: the tag is easy to add to any event.
  const orchestration = sibling && isOrchNudge(event) && context.workerChat === true && !isDm && Boolean(agent) && hasPubkeyMention(event, agent);
  const fromAgent = sibling && !orchestration;
  const ownerSide = isOwner || orchestration;
  // DM hardening (buzz-acp author_allowed): clients p-tag every DM participant, so a group DM
  // would wake the agent on every message. Another agent never fires a turn in a DM; a person
  // other than the owner does only in a 1:1 DM with this agent, and only when respondTo admits them.
  if (isDm && !ownerSide) {
    if (fromAgent) return { type: "ignore", reason: "dm-agent" };
    const admitted = respondTo === "anyone" || (respondTo === "allowlist" && allowlist.has(sender));
    if (!admitted || !isOneToOneDm(channelInfo, sender, agent)) return { type: "ignore", reason: "dm-not-owner" };
    // An agent whose sibling lookup failed or is still pending would pass as a person here and
    // skip the agent guards; refuse until it is known.
    if (context.senderKnown === false) return { type: "ignore", reason: "dm-sender-unknown" };
    // The caller's per-(channel, sender) limit (dm-rate.mjs): the only loop guard a DM has.
    if (context.dmRate && context.dmRate.ok === false) return { type: "ignore", reason: "dm-rate-limited" };
  }
  const dmGuest = isDm && !ownerSide;
  if (fromAgent) {
    // The owner's other agents are admitted only in modes that let anyone but the owner in.
    if (respondTo === "owner-only") return { type: "ignore", reason: "owner-only" };
  } else if (!ownerSide) {
    if (respondTo === "owner-only") return { type: "ignore", reason: "owner-only" };
    if (respondTo === "owner-agents") return { type: "ignore", reason: "owner-agents" };
    if (respondTo === "allowlist" && !allowlist.has(sender)) return { type: "ignore", reason: "not-allowlisted" };
  }
  if (isOrchPrompt(event)) return { type: "ignore", reason: "orch-prompt" };

  if (fromAgent) {
    // Another agent wakes this one only with an explicit p-tag mention: no Solo/reply/no-filter
    // auto-wake, no npub in the text. Then the hop, loop and rate guards (agent-guard.mjs).
    if (!agent || !hasPubkeyMention(event, agent)) return { type: "ignore", reason: "agent-not-mentioned" };
    const guard = context.agentGuard ?? { ok: false, reason: "agent-guard-missing" };
    if (!guard.ok) return { type: "ignore", reason: guard.reason || "agent-guard", hop: guard.hop };
    const base = { channelId, mentioned: true, directMention: true, fromAgent: true, trust: "owner-agent", hop: guard.hop };
    if (context.wakeInFlight) return { type: "wait", reason: "wake-in-flight", ...base };
    // Never steered into a running turn: that turn may be the owner's, with the owner's tools.
    if (context.inFlight) return { type: "wait", reason: "agent-no-steer", ...base };
    return { type: "answer", ...base };
  }
  const directMention = Boolean(agent) && (hasPubkeyMention(event, agent) || hasTextMention(event, agent, context.agentNpub));
  // In a Solo chat this agent created for another agent, only a mention addresses it. In any
  // Solo chat, a message that p-tags another agent but not this one (the composer's agent
  // picker) is for them alone; an untagged message still goes to the chat's agents.
  const tagsOthersOnly = Boolean(agent) && !directMention && tagsSomeoneBesides(event, owner);
  const soloAddressed = isSolo && !hostsSoloChat(channelInfo, context) && !tagsOthersOnly;
  const mentioned = context.noMentionFilter === true || isDm || soloAddressed || directMention;
  const repliesToAgent = Boolean(context.replyToPubkey && String(context.replyToPubkey).toLowerCase() === agent && threadRoot(event));
  if (!mentioned && !repliesToAgent) return { type: "ignore", reason: "not-addressed" };
  if (context.wakeInFlight) return { type: "wait", reason: "wake-in-flight", channelId, mentioned, directMention, ...(dmGuest ? { dmGuest } : {}) };
  if (context.inFlight) {
    const routeKey = turnRoute(event, channelInfo, context);
    // A nudge is a poke from another agent's key: it starts a turn, never steers one.
    if (!orchestration && context.steerable !== false && context.inFlightRoute === routeKey) {
      return { type: "steer", reason: "same-route", channelId, mentioned, directMention, ...(dmGuest ? { dmGuest } : {}) };
    }
    return { type: "wait", reason: "different-route", channelId, mentioned, directMention, ...(dmGuest ? { dmGuest } : {}) };
  }
  return { type: "answer", channelId, mentioned, directMention, ...(dmGuest ? { dmGuest } : {}) };
}

export { hasPubkeyMention };
