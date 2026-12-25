// Which of the agent's own posts were made during which turn, for the reply fallback's "did it
// answer?" (fallback.mjs). Event times are whole seconds, and a question may have waited behind
// another turn, so times alone take one question's answer for the next one's. The relay sends the
// agent its own posts like anybody's: what was there before a turn began is not that turn's.
import { isOrchNudge, isOrchPrompt } from "../intake/admission.mjs";
import { eventChannelId, threadRoot } from "../intake/scope.mjs";

const HEX64 = /^[0-9a-f]{64}$/i;
const MAX_KEPT = 1_000;

function keep(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_KEPT) map.delete(map.keys().next().value);
  return value;
}

/** No post from before this runner can be the answer. */
const NEVER = Infinity;

export class OwnPosts {
  /**
   * `answeredFrom(event)`: from when (seconds) a post made before this runner started may be the
   * answer to `event`: when an earlier runner began on it (inbox.mjs). Without that, when it was sent.
   */
  constructor({ agentPubkey = "", clock = Date.now, answeredFrom = (event) => Number(event?.created_at) || NEVER } = {}) {
    this.agentPubkey = String(agentPubkey).toLowerCase();
    this.clock = clock;
    this.answeredFrom = answeredFrom;
    this.startedAt = this.seconds();
    this.seq = 0;
    /** id → { seq, at, channelId, orch, turnKey }, in the order they were heard of. */
    this.posts = new Map();
    /** Ids of what the runner itself said as the agent: fallback answers, notices, command replies. */
    this.runners = new Map();
    /** Posts of the runner under way → their channel. */
    this.sending = new Map();
    /** Message id → where its first turn began. */
    this.begun = new Map();
    /** Conversation key → { from, to } (seconds) of its running or last turn. */
    this.turns = new Map();
  }

  seconds() { return Math.floor(this.clock() / 1000); }

  /** Where we are now: posts heard of later come after it. */
  here() { return { seq: this.seq, at: this.seconds() }; }

  /** The relay sent `event`; other people's and other kinds are not kept. */
  saw(event, channelId = eventChannelId(event)) {
    if (String(event?.pubkey ?? "").toLowerCase() !== this.agentPubkey || (event.kind !== undefined && Number(event.kind) !== 9)) return null;
    const known = this.posts.get(event.id);
    if (known) return known;
    const at = Number(event.created_at ?? 0);
    const root = threadRoot(event);
    const place = root ? `${channelId}_${root}` : channelId;
    const turn = this.turns.get(place);
    const post = { id: event.id, seq: ++this.seq, at, channelId, orch: isOrchPrompt(event) || isOrchNudge(event), turnKey: turn && at >= turn.from && at <= turn.to ? place : "" };
    return event.id ? keep(this.posts, event.id, post) : post;
  }

  /** The runner says something itself in `channelId`; `sending` resolves to the event's id. */
  async byRunner(channelId, sending) {
    const sent = Promise.resolve(sending).then((id) => { if (HEX64.test(id ?? "")) keep(this.runners, id, true); return id; });
    this.sending.set(sent, channelId);
    try { return await sent; } finally { this.sending.delete(sent); }
  }

  /** Resolves once what the runner is saying in `channelId` has its id. */
  async settled(channelId) {
    await Promise.allSettled([...this.sending].filter(([, where]) => where === channelId).map(([sent]) => sent));
  }

  /** A turn of conversation `key` begins with `events`. One tried again counts from its first try. */
  begin(key, events = [], mark = this.here()) {
    this.turns.delete(key);
    keep(this.turns, key, { from: mark.at, to: Infinity });
    this.ask(events, mark);
    return mark;
  }

  /** The agent is given `events` now (also into a running turn). */
  ask(events, mark = this.here()) {
    for (const { id } of events ?? []) if (id && !this.begun.has(id)) keep(this.begun, id, mark);
  }

  end(key) {
    const turn = this.turns.get(key);
    if (turn) turn.to = this.seconds();
  }

  /** From where a post answers `asked`, the newest of them; `mark` is where its turn began. */
  since(asked, mark) {
    const since = { ...mark, before: asked.length ? 0 : NEVER };
    let latest = null;
    for (const event of asked) {
      const begun = this.begun.get(event.id);
      if (begun && (!latest || begun.seq >= latest.seq)) latest = begun;
      since.before = Math.max(since.before, this.answeredFrom(event));
    }
    return { ...since, ...(latest ?? {}) };
  }

  /** Is `post` an answer the agent gave in the turn of conversation `key`? `roots`: the threads it was asked in. */
  answers(post, { key, channelId, since, roots = [] }) {
    if (!post || post.channelId !== channelId || post.orch || this.runners.has(post.id)) return false;
    // It went where another conversation's turn was running. Not so in a thread this turn was asked in: in a
    // Solo chat or DM a timer or watch of a thread is a conversation of its own, its messages are the chat's.
    if (post.turnKey && post.turnKey !== key && !roots.some((root) => root && post.turnKey === `${channelId}_${root}`)) return false;
    if (post.at < this.startedAt && post.at >= since.before) return true;
    return post.seq > since.seq && post.at >= since.at;
  }

  /** Is there one among those heard of? */
  answered(turn) {
    return [...this.posts.values()].some((post) => this.answers(post, turn));
  }
}
