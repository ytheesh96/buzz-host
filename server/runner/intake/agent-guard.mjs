// Guards for turns another agent starts (the `owner-agents` respond-to mode).
//
// A message from one of the owner's own agents (a NIP-OA "sibling") may wake
// this agent only within these limits, all checked here:
//
// - Hop cap. Every chat message has a hop: the owner's messages are hop 0,
//   and anyone else's (an agent's, or a person's) is one more than the
//   hop of the latest message that addressed (p-tagged) that agent in the
//   channel since the owner last spoke there (the highest one), else 1. A `["buzz.hop", n]` tag
//   on the event can only raise it: an agent can't lower its own hop. With the
//   default cap of 1, A (asked by the owner) -> B is allowed, but B -> C on A's
//   behalf (hop 2) is not. The hop is worked out from channel history, which
//   every member's runner sees, because the buzz CLI that agents post with
//   can't add tags.
// - Ping-pong breaker: at most PING_PONG_MAX agent-to-agent mentions between
//   the same two agents in a channel with no owner message in between.
// - Per (channel, peer) cooldown and rate limit on the turns a peer starts.
//
// State is in memory per runner; a restart forgets it (the next agent mention
// is then assumed to be the first hop), which only ever loosens the counts
// back to their state after an owner message.

export const HOP_TAG = "buzz.hop";
export const DEFAULT_HOP_CAP = 1;
export const MAX_HOP_CAP = 2;
export const PING_PONG_MAX = 2;
export const COOLDOWN_MS = 10_000;
export const RATE_WINDOW_MS = 10 * 60_000;
export const RATE_MAX = 5;
const SEEN_CAP = 2_048;
const CHANNEL_CAP = 512;
const HEX64 = /^[0-9a-f]{64}$/i;

/** The hop cap a runner uses: 1 by default, never above MAX_HOP_CAP. */
export function normalizeHopCap(value) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_HOP_CAP;
  return Math.min(n, MAX_HOP_CAP);
}

/** The explicit hop on an event's `buzz.hop` tag, or 0. */
export function taggedHop(event) {
  const tag = (event?.tags ?? []).find((item) => Array.isArray(item) && item[0] === HOP_TAG);
  const n = Number.parseInt(String(tag?.[1] ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pTags(event) {
  const out = new Set();
  for (const tag of event?.tags ?? []) {
    if (Array.isArray(tag) && tag[0] === "p" && HEX64.test(String(tag[1] ?? ""))) out.add(String(tag[1]).toLowerCase());
  }
  return out;
}

const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

export function createAgentGuard({
  hopCap = DEFAULT_HOP_CAP,
  pingPongMax = PING_PONG_MAX,
  cooldownMs = COOLDOWN_MS,
  rateWindowMs = RATE_WINDOW_MS,
  rateMax = RATE_MAX,
  now = Date.now,
} = {}) {
  const cap = normalizeHopCap(hopCap);
  const channels = new Map(); // channelId -> { addressed: Map<pubkey, hop>, pairs: Map<pairKey, count> }
  const seen = new Map(); // event id -> true, so a replayed event is counted once
  const admitted = new Map(); // `${channel}:${peer}` -> [ms, ...] admitted turn starts

  function channelState(channelId) {
    let state = channels.get(channelId);
    if (!state) {
      if (channels.size >= CHANNEL_CAP) channels.delete(channels.keys().next().value);
      state = { addressed: new Map(), pairs: new Map() };
      channels.set(channelId, state);
    }
    return state;
  }

  // Only the owner's messages are hop 0. Anyone else counts as an agent here, so a sender whose
  // NIP-OA lookup failed (or a guest relaying an agent's ask) can't reset a chain's hop.
  function hopOf(event, channelId, role) {
    if (role === "owner") return 0;
    const sender = String(event.pubkey ?? "").toLowerCase();
    const inferred = (channels.get(channelId)?.addressed.get(sender) ?? 0) + 1;
    return Math.max(inferred, taggedHop(event));
  }

  /**
   * Record one chat event (any sender) so later checks see it. `role` is
   * "owner", "agent" (this agent or a verified sibling) or "other".
   */
  function observe(event, { channelId, role }) {
    const id = String(event?.id ?? "").toLowerCase();
    if (!channelId || !HEX64.test(id) || seen.has(id)) return;
    if (seen.size >= SEEN_CAP) seen.delete(seen.keys().next().value);
    seen.set(id, true);
    const sender = String(event.pubkey ?? "").toLowerCase();
    if (role === "owner") {
      // The owner spoke: every loop count in this channel starts over.
      const state = channelState(channelId);
      state.addressed.clear();
      state.pairs.clear();
      for (const target of pTags(event)) state.addressed.set(target, 0);
      return;
    }
    const hop = hopOf(event, channelId, role);
    const targets = pTags(event);
    targets.delete(sender);
    if (!targets.size) return;
    const state = channelState(channelId);
    for (const target of targets) {
      // Only the owner lowers a hop: until they speak, it only goes up.
      state.addressed.set(target, Math.max(hop, state.addressed.get(target) ?? 0));
      if (role === "agent") {
        const key = pairKey(sender, target);
        state.pairs.set(key, (state.pairs.get(key) ?? 0) + 1);
      }
    }
  }

  /**
   * May this sibling agent's message (p-tagging `agentPubkey`) start a turn?
   * Call before observe() for the same event. Pure: admit() records the turn.
   */
  function check(event, { channelId, agentPubkey }) {
    const sender = String(event?.pubkey ?? "").toLowerCase();
    const me = String(agentPubkey ?? "").toLowerCase();
    const hop = hopOf(event, channelId, "agent");
    if (hop > cap) return { ok: false, reason: "agent-hop-cap", hop };
    const pairs = channels.get(channelId)?.pairs.get(pairKey(sender, me)) ?? 0;
    if (pairs + 1 > pingPongMax) return { ok: false, reason: "agent-ping-pong", hop };
    const times = (admitted.get(`${channelId}:${sender}`) ?? []).filter((t) => now() - t < rateWindowMs);
    if (times.length && now() - times.at(-1) < cooldownMs) return { ok: false, reason: "agent-cooldown", hop };
    if (times.length >= rateMax) return { ok: false, reason: "agent-rate-limit", hop };
    return { ok: true, hop };
  }

  /** Count a turn a peer started, for its cooldown and rate limit. */
  function admit(event, { channelId }) {
    const key = `${channelId}:${String(event?.pubkey ?? "").toLowerCase()}`;
    const times = (admitted.get(key) ?? []).filter((t) => now() - t < rateWindowMs);
    times.push(now());
    admitted.delete(key);
    if (admitted.size >= CHANNEL_CAP) admitted.delete(admitted.keys().next().value);
    admitted.set(key, times);
  }

  return { observe, check, admit, hopOf, hopCap: cap };
}
