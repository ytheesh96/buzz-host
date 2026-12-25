import { randomUUID } from "node:crypto";
import { signEvent } from "../../attention-relay.mjs";
import { MENTION_KINDS } from "../intake/admission.mjs";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const AUTH_WAIT_MS = 5_000;
const PRESENCE_INTERVAL_MS = 45_000;
/**
 * A sign of life (presence) with no answer for this long, and nothing else heard from the relay
 * since, means the connection is dead: a dropped network or a relay that vanished closes nothing,
 * and Linux gives up on it only after a quarter of an hour. With the interval above, a dead
 * connection is replaced after about a minute.
 */
const PRESENCE_TIMEOUT_MS = 15_000;
/**
 * A relay that is only slow looks the same, and dropping it makes it slower: after each such drop
 * the next connections get twice as long, up to this many times the timeout. Back to normal once
 * the relay has answered within the normal time for HEALTHY_INTERVALS signs of life in a row.
 */
const MAX_PATIENCE = 8;
const HEALTHY_INTERVALS = 10;
/** A connection attempt that gets no answer is given up after this. */
const CONNECT_TIMEOUT_MS = 20_000;
const GENERATION_SIZE = 2_000;
// Same kinds buzz-acp subscribes to by default; never reactions (kind:7), except
// option picks (subscribeChannel).
const CHAT_KINDS = [...MENTION_KINDS];
/** Clock-skew slack when resuming a subscription from its newest seen event. */
const RESUME_SLACK_SECS = 5;
/** Relay membership notices: 44100 = member added, 44101 = member removed (`h` = channel). */
const MEMBERSHIP_NOTICE_KINDS = Object.freeze([44100, 44101]);
/**
 * CLOSED reasons that deny one channel, not the connection (same exact strings
 * as buzz-acp's CHANNEL_ACCESS_DENIED_REASONS; never a "restricted" prefix,
 * which would also match connection-level `restricted: insufficient scope`).
 * The relay sends "channel access revoked" when it evicts a channel's live
 * subscriptions (archive, member removal) and "not a channel member" on a REQ.
 */
const CHANNEL_ACCESS_DENIED_REASONS = Object.freeze([
  "restricted: not a channel member",
  "restricted: channel access revoked",
]);
/**
 * Subscriptions are asked for (REQ) in the order they were made, this many unanswered at a time.
 * A `rate-limited:` CLOSED ("rate-limited: quota exceeded; retry in 4s") ends one (NIP-01): it is
 * asked for again, and none are sent until the relay's hint (or the default) is over, a little
 * longer by jitter, doubling while the relay accepts nothing in between, capped. All at once, an
 * agent with 400 chats had most refused, and each came back on its own, in any order.
 */
const MAX_ASKED = 8;
/** A REQ with no answer for this long doesn't keep the next ones waiting. */
const ASK_WAIT_MS = 5_000;
const RATE_LIMIT_DEFAULT_RETRY_MS = 5_000;
const RATE_LIMIT_MIN_RETRY_MS = 500; // "retry in 0s" must not become a tight REQ/CLOSED loop
const RATE_LIMIT_MAX_RETRY_MS = 60_000;
/** Delay in ms from a relay's "retry in 4s" / "retry in 500ms" hint; null when there is none. */
export function rateLimitRetryHintMs(reason) {
  const match = /retry in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/i.exec(String(reason ?? ""));
  if (!match) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  const scale = unit.startsWith("ms") || unit.startsWith("milli") ? 1 : unit.startsWith("m") ? 60_000 : 1000;
  return Math.round(Number(match[1]) * scale);
}

function messageText(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return String(data);
}

function parseAuthTag(authTag) {
  if (Array.isArray(authTag)) return authTag;
  if (typeof authTag === "string" && authTag.trim()) return JSON.parse(authTag);
  return null;
}

export class RelayClient {
  constructor({ url, privateKey, pubkey, authTag, WebSocketImpl = globalThis.WebSocket, onEvent = () => {}, onClosed = () => {}, log = console, replayFloor = 0, noPresence = false, noTyping = false, random = Math.random }) {
    this.url = url;
    this.privateKey = privateKey;
    this.pubkey = pubkey;
    this.authTag = parseAuthTag(authTag);
    this.WebSocketImpl = WebSocketImpl;
    this.onEvent = onEvent;
    this.onClosed = onClosed;
    this.log = log;
    this.random = random;
    this.wanted = new Set(); // subscriptions to ask for
    this.asked = new Map(); // subscription id -> timer: its REQ isn't answered yet
    this.pause = null; // timer: the relay wants no REQ until then
    this.refusals = 0; // pauses since the relay last accepted one
    this.replayFloor = replayFloor;
    this.noPresence = noPresence;
    this.noTyping = noTyping;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.subscriptions = new Map();
    this.queries = new Map();
    this.pendingPublishes = new Map();
    this.backoff = RECONNECT_MIN_MS;
    this.retryTimer = null;
    this.presenceTimer = null;
    this.heardAt = 0; // when the relay last sent anything
    this.patience = 1; // times the presence timeout, after drops for silence
    this.promptAnswers = 0; // signs of life in a row answered within the normal time
    this.dropConnection = null; // gives the current connection up at once
    this.generations = [new Set(), new Set()];
    this.currentGeneration = 0;
    this.seenCount = 0;
    this.connectPromise = null;
  }

  connect() {
    if (this.closed) return Promise.reject(new Error("relay client is closed"));
    if (this.ready) return Promise.resolve(this);
    if (this.connectPromise) return this.connectPromise;
    if (!this.WebSocketImpl) return Promise.reject(new Error("WebSocket is unavailable in this Node runtime"));
    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.url);
      this.ws = ws;
      let settled = false;
      let authTimer;
      let openTimer;
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(authTimer);
        clearTimeout(openTimer);
        if (error) reject(error); else resolve(this);
      };
      // Once per connection, by its close event or before it: a dead one may never send that.
      let dropped = false;
      const drop = (error) => {
        if (dropped) return;
        dropped = true;
        clearTimeout(authTimer);
        clearTimeout(openTimer);
        this.ready = false;
        for (const query of [...this.queries.values()]) query.finish(new Error("relay connection closed"));
        for (const [id, finish] of [...this.pendingPublishes.entries()]) {
          this.pendingPublishes.delete(id);
          finish(new Error("relay connection closed"));
        }
        if (!settled && error) done(error);
        if (!this.closed && this.ws === ws) this.scheduleReconnect();
      };
      this.dropConnection = (reason) => {
        if (dropped) return;
        this.log.warn?.(`relay connection given up: ${reason}`);
        drop(new Error(reason));
        try { ws.close(); } catch {}
      };
      openTimer = setTimeout(() => { if (this.ws === ws) this.dropConnection?.("no answer to the connection attempt"); }, CONNECT_TIMEOUT_MS);
      openTimer.unref?.();
      ws.addEventListener("open", () => {
        if (dropped) return;
        clearTimeout(openTimer);
        authTimer = setTimeout(() => { this.ready = true; this.backoff = RECONNECT_MIN_MS; this.replaySubscriptions(); done(); }, AUTH_WAIT_MS);
        authTimer.unref?.();
      });
      ws.addEventListener("message", (message) => {
        if (dropped) return;
        this.heardAt = Date.now();
        let frame;
        try { frame = JSON.parse(messageText(message.data)); } catch { return; }
        const [type, id, payload, extra] = frame;
        if (type === "AUTH" && typeof id === "string") {
          const tags = [["relay", this.url], ["challenge", id]];
          if (Array.isArray(this.authTag)) tags.push(this.authTag);
          const authEvent = signEvent(this.privateKey, { kind: 22242, tags, content: "" });
          this.authEventId = authEvent.id;
          ws.send(JSON.stringify(["AUTH", authEvent]));
          return;
        }
        if (type === "OK" && id === this.authEventId) {
          clearTimeout(authTimer);
          const accepted = payload === true;
          const reason = typeof extra === "string" && extra ? extra : "unknown reason";
          if (accepted) {
            this.ready = true;
            this.backoff = RECONNECT_MIN_MS;
            this.replaySubscriptions();
            done();
          } else {
            const error = new Error(`relay auth refused: ${reason}`);
            this.log.warn?.(error.message);
            done(error);
            ws.close();
          }
          return;
        }
        if ((type === "EVENT" || type === "EOSE" || type === "CLOSED") && this.queries.has(id)) {
          const query = this.queries.get(id);
          if (type === "EVENT") query.events.push(payload);
          if (type === "EOSE") query.finish();
          if (type === "CLOSED") query.finish(new Error(`relay refused query: ${payload}`));
          return;
        }
        if (type === "OK" && this.pendingPublishes.has(id)) {
          const finish = this.pendingPublishes.get(id);
          this.pendingPublishes.delete(id);
          const accepted = payload === true;
          const reason = typeof extra === "string" && extra ? extra : "relay rejected event";
          finish(accepted ? null : new Error(reason));
          return;
        }
        if (type === "CLOSED" && this.subscriptions.has(id)) {
          this.handleClosed(id, typeof payload === "string" ? payload : "");
          return;
        }
        if (type === "EOSE" && this.asked.has(id)) {
          this.refusals = 0;
          this.answered(id);
          return;
        }
        if (type === "EVENT") {
          const sub = this.subscriptions.get(id);
          if (sub) this.noteSeen(sub, payload);
          if (sub && this.isNewEvent(payload?.id)) Promise.resolve(this.onEvent(payload, sub)).catch((error) => this.log.warn?.(`relay event handler: ${error.message}`));
        }
      });
      ws.addEventListener("error", (error) => { if (!settled) done(error instanceof Error ? error : new Error("relay websocket error")); });
      ws.addEventListener("close", () => drop());
    }).finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  /**
   * The relay closed a live subscription. A per-channel access denial on a
   * channel subscription is final for that subscription: forget it (so a
   * reconnect does not replay it) and tell `onClosed`, which drops the
   * channel until a membership notice re-admits it (buzz-acp
   * drop_channel_on_access_denied). Other reasons are only logged.
   */
  handleClosed(id, reason) {
    const sub = this.subscriptions.get(id);
    if (sub && /^rate-limited:/.test(reason)) {
      this.retryRateLimited(id, reason);
      return;
    }
    this.answered(id);
    if (!sub?.channelId || !id.startsWith("ch-") || !CHANNEL_ACCESS_DENIED_REASONS.includes(reason)) {
      this.log.warn?.(`relay closed subscription ${id}: ${reason || "no reason"}`);
      return;
    }
    this.subscriptions.delete(id);
    Promise.resolve()
      .then(() => this.onClosed(id, sub, reason))
      .catch((error) => this.log.warn?.(`relay closed handler: ${error.message}`));
  }

  scheduleReconnect() {
    if (this.retryTimer || this.closed) return;
    const delay = Math.min(this.backoff, RECONNECT_MAX_MS);
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect().catch((error) => this.log.warn?.(`relay reconnect failed: ${error.message}`));
    }, delay / 2 + Math.random() * delay / 2);
    this.retryTimer.unref?.();
  }

  isNewEvent(id) {
    if (!id) return false;
    if (this.generations.some((set) => set.has(id))) return false;
    const current = this.generations[this.currentGeneration];
    current.add(id);
    this.seenCount++;
    if (current.size >= GENERATION_SIZE) {
      this.currentGeneration = 1 - this.currentGeneration;
      this.generations[this.currentGeneration].clear();
    }
    return true;
  }

  /** Track the newest created_at per subscription so a reconnect resumes there, not at the original since. */
  noteSeen(sub, event) {
    const createdAt = Number(event?.created_at);
    if (Number.isSafeInteger(createdAt) && createdAt > (sub.maxSeen ?? 0)) sub.maxSeen = createdAt;
  }

  /** Filter to send for `sub` on (re)connect: since advanced to max(orig, newest seen - slack). */
  resumeFilter(sub) {
    if (sub.filter.since === undefined || !sub.maxSeen) return sub.filter;
    const since = Math.max(sub.origSince ?? sub.filter.since, sub.maxSeen - RESUME_SLACK_SECS);
    sub.filter = { ...sub.filter, since };
    return sub.filter;
  }

  addSubscription(id, entry) {
    const sub = { ...entry, origSince: entry.filter.since, maxSeen: 0 };
    this.subscriptions.set(id, sub);
    this.ask(id);
    return id;
  }

  /** A REQ for `sub`: its filter, then any `extraFilters`, which resume from the same since. */
  reqFrame(id, filter, sub) {
    const extra = (sub.extraFilters ?? []).map((item) => (filter.since === undefined ? item : { ...item, since: filter.since }));
    return ["REQ", id, filter, ...extra];
  }

  send(frame) {
    if (!this.ws || !this.ready) throw new Error("relay is not connected");
    this.ws.send(JSON.stringify(frame));
  }

  subscribeChannel(channelId, since = undefined) {
    const id = `ch-${channelId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
    const start = since ?? Math.max(this.replayFloor || 0, Math.floor(Date.now() / 1000) - 5);
    const filter = { kinds: CHAT_KINDS, "#h": [channelId], since: start };
    // Taps on this agent's tap-to-choose options are kind:7 reactions p-tagged to it. The relay
    // sends an h-tagged event only to a REQ filtered by its channel, so they ride along here; the
    // intake drops any that isn't a pick (admission.mjs choiceReaction).
    const picks = { kinds: [7], "#h": [channelId], "#p": [this.pubkey] };
    return this.addSubscription(id, { channelId, filter, extraFilters: [picks] });
  }

  subscribeDirectMessages(since = undefined) {
    const id = `dm-${randomUUID().slice(0, 8)}`;
    const filter = { kinds: CHAT_KINDS, "#p": [this.pubkey], since: since ?? Math.max(this.replayFloor || 0, Math.floor(Date.now() / 1000) - 5) };
    return this.addSubscription(id, { channelId: "", type: "dm", filter });
  }

  subscribeChannelMetadata(channelIds = []) {
    const id = `meta-${randomUUID().slice(0, 8)}`;
    const filter = channelIds.length ? { kinds: [39000], "#d": [...channelIds] } : { kinds: [39000] };
    return this.addSubscription(id, { channelId: "", type: "meta", filter });
  }

  subscribeMemberships(since = undefined) {
    const id = `mem-${randomUUID().slice(0, 8)}`;
    const filter = { kinds: [39002], "#p": [this.pubkey], ...(since ? { since } : {}) };
    return this.addSubscription(id, { channelId: "", type: "membership", filter });
  }

  /**
   * Relay-signed kind:44100 (member added) / 44101 (member removed) notices
   * p-tagged to the agent. The relay stores kind:39002 but does not push it
   * live, so these are how a running agent learns it joined or left a channel.
   */
  subscribeMembershipNotices(since = undefined) {
    const id = `notice-${randomUUID().slice(0, 8)}`;
    const filter = { kinds: [...MEMBERSHIP_NOTICE_KINDS], "#p": [this.pubkey], ...(since ? { since } : {}) };
    return this.addSubscription(id, { channelId: "", type: "membership-notice", filter });
  }

  /** Owner -> agent kind:24200 observer control frames. */
  subscribeObserverControl(filter) {
    return this.addSubscription(`obs-${randomUUID().slice(0, 8)}`, { channelId: "", type: "observer-control", filter });
  }

  replaySubscriptions() {
    if (!this.ready) return;
    // A new connection: every REQ goes out again.
    this.forgetAsked();
    for (const id of this.subscriptions.keys()) this.wanted.add(id);
    this.askNext();
  }

  /**
   * Re-send a live subscription's REQ (same id, so the relay replaces it),
   * resuming from its newest seen event. Recovers a subscription the relay
   * dropped without a CLOSED this client saw. Returns false if `id` is unknown.
   */
  refreshSubscription(id) {
    if (!this.subscriptions.has(id)) return false;
    this.ask(id);
    return true;
  }

  /** Ask for `id`, or ask again, when it is its turn. */
  ask(id) {
    this.wanted.add(id);
    this.askNext();
  }

  askNext() {
    for (const [id, sub] of this.subscriptions) {
      if (!this.ready || this.pause || this.asked.size >= MAX_ASKED) return;
      if (!this.wanted.delete(id)) continue;
      clearTimeout(this.asked.get(id));
      const timer = setTimeout(() => this.answered(id), ASK_WAIT_MS);
      timer.unref?.();
      this.asked.set(id, timer);
      this.send(this.reqFrame(id, this.resumeFilter(sub), sub));
    }
  }

  /** The relay answered the REQ of `id`, or won't. */
  answered(id) {
    clearTimeout(this.asked.get(id));
    if (this.asked.delete(id)) this.askNext();
  }

  forgetAsked() {
    for (const timer of [this.pause, ...this.asked.values()]) clearTimeout(timer);
    this.pause = null;
    this.asked.clear();
    this.wanted.clear();
  }

  /** `id` was refused: again after a pause (see MAX_ASKED). Refusals during one belong to what was sent before it. */
  retryRateLimited(id, reason) {
    this.wanted.add(id);
    if (!this.pause) {
      const hint = rateLimitRetryHintMs(reason);
      const backoff = (hint ?? RATE_LIMIT_DEFAULT_RETRY_MS) * 2 ** Math.min(this.refusals++, 4) * (1 + this.random() / 4);
      // Never earlier than the relay asked, nor sooner than the floor.
      const delay = Math.max(Math.min(Math.round(backoff), RATE_LIMIT_MAX_RETRY_MS), hint ?? 0, RATE_LIMIT_MIN_RETRY_MS);
      this.pause = setTimeout(() => { this.pause = null; this.askNext(); }, delay);
      this.pause.unref?.();
      this.log.warn?.(`relay closed subscription ${id}: ${reason}; ${this.wanted.size + this.asked.size - 1} to ask for, going on in ${delay}ms`);
    }
    this.answered(id);
  }

  closeSubscription(id) {
    this.subscriptions.delete(id);
    this.wanted.delete(id);
    if (this.ready) this.send(["CLOSE", id]);
    this.answered(id);
  }

  async publishPresence(timeoutMs = PRESENCE_TIMEOUT_MS) {
    if (this.noPresence || !this.privateKey) return null;
    const event = signEvent(this.privateKey, { kind: 20001, tags: [], content: "" });
    await this.connect();
    const ws = this.ws;
    const sentAt = Date.now();
    const waitMs = timeoutMs * this.patience;
    try {
      const result = await this.publish(event, waitMs);
      this.promptAnswers = Date.now() - sentAt < timeoutMs ? this.promptAnswers + 1 : 0;
      if (this.promptAnswers >= HEALTHY_INTERVALS) this.patience = 1;
      return result;
    } catch (error) {
      this.promptAnswers = 0;
      // Refused, or closed meanwhile: that is an answer. Silence is not.
      if (error.code === "TIMEOUT" && this.ws === ws && this.heardAt <= sentAt) {
        this.patience = Math.min(this.patience * 2, MAX_PATIENCE);
        this.dropConnection?.(`no sign of life from the relay for ${Math.round(waitMs / 1000)}s`);
      }
      throw error;
    }
  }

  startPresence(intervalMs = PRESENCE_INTERVAL_MS, timeoutMs = PRESENCE_TIMEOUT_MS) {
    if (this.noPresence || this.presenceTimer || this.closed) return;
    const beat = () => void this.publishPresence(timeoutMs).catch((error) => this.log.warn?.(`presence: ${error.message}`));
    beat();
    this.presenceTimer = setInterval(beat, intervalMs);
    this.presenceTimer.unref?.();
  }

  async publishTyping(channelId) {
    if (this.noTyping || !channelId || !this.privateKey) return null;
    const event = signEvent(this.privateKey, { kind: 20002, tags: [["h", channelId]], content: "" });
    return this.publish(event);
  }

  async query(filter, timeoutMs = 20_000) {
    await this.connect();
    const id = `q-${randomUUID().slice(0, 8)}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const entry = { events: [], finish: () => {} };
      const timer = setTimeout(() => finish(new Error("relay read timed out")), timeoutMs);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.queries.delete(id);
        if (this.ready) {
          try { this.send(["CLOSE", id]); } catch {}
        }
        if (error) reject(error); else resolve(entry.events);
      };
      entry.finish = finish;
      this.queries.set(id, entry);
      this.send(["REQ", id, filter]);
    });
  }

  async publish(event, timeoutMs = 20_000) {
    await this.connect();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingPublishes.delete(event.id);
        if (error) reject(error); else resolve({ accepted: true, id: event.id });
      };
      const timer = setTimeout(() => finish(Object.assign(new Error("relay publish timed out"), { code: "TIMEOUT" })), timeoutMs);
      this.pendingPublishes.set(event.id, finish);
      this.send(["EVENT", event]);
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.forgetAsked();
    clearInterval(this.presenceTimer);
    this.presenceTimer = null;
    this.ready = false;
    for (const query of [...this.queries.values()]) query.finish(new Error("relay client closed"));
    for (const [id, finish] of [...this.pendingPublishes.entries()]) {
      this.pendingPublishes.delete(id);
      finish(new Error("relay client closed"));
    }
    this.ws?.close();
    this.ws = null;
  }
}

export function createRelayClient(options) { return new RelayClient(options); }
export { CHANNEL_ACCESS_DENIED_REASONS, CHAT_KINDS, MEMBERSHIP_NOTICE_KINDS };
