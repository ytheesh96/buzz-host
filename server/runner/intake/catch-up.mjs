// The catch-up of a start: asks the relay for what was sent while no runner listened (missed.mjs
// has the rules and the limits) and answers it, before anything newer in the same conversation.
//  - Until the relay has been read, new messages wait here, for at most HOLD_MS, so that an old
//    request and its correction reach the agent together. After that they are answered at once,
//    and an older one found later in their conversation is not run any more, but told.
//  - Commands never wait: /stop, /new and Stop take back what was asked before them, also what
//    hasn't been read yet (inbox.stop).
//  - Nothing is decided about a chat whose type the relay didn't say, nor about a sender who may
//    be another agent: asked again for UNSURE_MS, then given up and told.
import { threadRoot } from "./scope.mjs";
import { isOrchNudge, isOrchPrompt, KIND_REACTION } from "./admission.mjs";
import { LOOK_BACK_MS } from "./inbox.mjs";
import { laterHere, LookBack, MAX_NOTICES, noticesFor, planMissed } from "./missed.mjs";
import { rateLimitRetryHintMs } from "../relay/client.mjs";

/** Waits before asking the relay again (longer when it says so); then the last of these each time. */
export const MISSED_RETRY_DELAYS_MS = Object.freeze([5_000, 20_000, 60_000, 300_000]);
/** How long a new message waits for the look back. */
export const HOLD_MS = 30_000;
/** How long a chat's type or a sender's role is asked for. */
export const UNSURE_MS = 10 * 60_000;
/** Chats in a row whose type can't be read before the rest waits for the next attempt. */
const MAX_META_FAILURES = 3;

export class CatchUp {
  /**
   * `take(event, { channelId, channelInfo, missed | released, prepare })`: main.mjs handleEvent.
   * `tell(notice)` posts one (missed.mjs noticesFor). `stopEarlier(key, beforeMs)` drops other
   * work that waits in a conversation since before then. `channelsKnown()`: did startup read the
   * agent's channels.
   */
  constructor({ inbox, relay, directory, queue, me, owner = "", chatKinds, take, scopeOf, tell, stopEarlier = async () => {}, channelsKnown = () => true, isStopping = () => false, delays = MISSED_RETRY_DELAYS_MS, holdMs = HOLD_MS, unsureMs = UNSURE_MS, clock = Date.now, log = console }) {
    Object.assign(this, { inbox, relay, directory, queue, me: String(me).toLowerCase(), owner: String(owner ?? "").toLowerCase(), chatKinds, take, scopeOf, tell, stopEarlier, channelsKnown, isStopping, delays, holdMs, unsureMs, clock, log });
    /** From the start until nothing is left to find out. */
    this.active = false;
    /** When (seconds): the relay sends the last moments before it again, which are not new. */
    this.beganAt = 0;
    /** The relay hasn't been read yet. */
    this.reading = false;
    /** New messages wait for it. */
    this.holding = false;
    /** [{ event, context }] in the order they came. */
    this.held = [];
    /** Items of the plan being made; /stop takes from them. */
    this.items = [];
    /** Old messages about which something is still unknown. */
    this.unsure = null;
    this.unsureSince = 0;
    /** Conversation key → when (seconds) the newest message worked on there was sent. */
    this.newer = new Map();
    this.told = new Set();
    this.lookBack = null;
    this.askedOwn = false;
    /** What the agent itself posted. */
    this.own = new Map();
    this.attempt = 0;
    this.timer = null;
    this.holdTimer = null;
    this.running = null;
    this.settling = false;
    this.releasing = null;
    /** The new message being looked at, and those taken back while they were. */
    this.current = null;
    this.takenBack = new Set();
    this.onRead = [];
  }

  /** Before the subscriptions start. */
  begin() {
    if (this.inbox.fresh) return;
    this.active = true;
    this.beganAt = Math.floor(this.clock() / 1000);
    this.reading = true;
    this.holding = true;
    this.holdTimer = setTimeout(() => void this.release(), this.holdMs);
    this.holdTimer.unref?.();
  }

  /** After them. When startup couldn't read the channels, their list comes in through the membership subscription. */
  start() {
    if (!this.active) return;
    if (this.channelsKnown()) this.run(); else this.later(this.delays[Math.min(1, this.delays.length - 1)]);
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.holdTimer);
    for (const resolve of this.onRead.splice(0)) resolve();
  }

  later(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), ms);
    this.timer.unref?.();
  }

  // ---------- new messages ----------

  /** Must a message of this chat wait? `known`: its type is; `command`: it is one of the owner's. */
  waits(event, { known, command }) {
    if (!this.active) return false;
    return !known || (!command && (this.holding || (this.reading && this.isOld(event))));
  }

  /** Sent before this start, so by the rules for old ones, however it came in. */
  isOld(event) { return Number(event.created_at) < this.beganAt; }

  keep(event, context) {
    if (!this.held.some((entry) => entry.event.id === event.id)) this.held.push({ event, context });
    // Its chat's type may be there by the next attempt; without a look back running, make one.
    if (!this.reading && !this.running && !this.timer) this.later(this.delays[0]);
    return { type: "held", reason: "catching-up" };
  }

  /** Something sent at `at` (seconds) in conversation `key` is worked on from now on. */
  note(key, at) {
    if (this.active) this.newer.set(key, Math.max(this.newer.get(key) ?? 0, Number(at) || 0));
  }

  /** May a request, or a /stop, from while the agent was off still turn up? */
  waitsFor() { return this.active && this.reading; }

  /** Resolves when not any more (or when the runner stops). */
  async wasRead() {
    if (this.waitsFor()) await new Promise((resolve) => { this.onRead.push(resolve); });
  }

  /**
   * /stop, /new or Stop in `key`: messages up to `at` (seconds) that wait here are dropped. The
   * ones not read yet are covered by inbox.stop.
   */
  takeBack(isOver, at) {
    const ids = [];
    this.held = this.held.filter(({ event, context }) => {
      const over = Number(event.created_at) <= at && isOver(context.scopeKey);
      if (over) ids.push(event.id);
      return !over;
    });
    if (this.current && Number(this.current.event.created_at) <= at && isOver(this.current.context.scopeKey)) {
      ids.push(this.current.event.id);
      this.takenBack.add(this.current.event.id);
    }
    this.items = this.items.filter((item) => {
      const over = Number(item.event.created_at) <= at && isOver(item.scope.key);
      if (over) ids.push(item.event.id);
      return !over;
    });
    return ids;
  }

  /** The look back takes too long: answer what is new, in order. Old ones and chats of an unknown type go on waiting. */
  release() {
    if (!this.holding || this.settling) return null;
    return (this.releasing ??= this.releaseAll().finally(() => { this.releasing = null; }));
  }

  async releaseAll() {
    const asked = new Set();
    for (;;) {
      const next = this.held.findIndex(({ event, context }) => !this.isOld(event) && this.isKnown(context));
      if (next < 0) {
        const unknown = this.held.map(({ context }) => context.channelId).find((channelId) => !asked.has(channelId));
        if (!unknown) break;
        asked.add(unknown);
        await this.directory.ensureChannelInfo?.(unknown);
        continue;
      }
      this.current = this.held.splice(next, 1)[0];
      const { event, context } = this.current;
      await this.take(event, { ...this.fresh(context), released: true }).catch((error) => this.log.warn?.(`missed messages: ${error.message}`));
      this.current = null;
    }
    this.holding = false;
  }

  isKnown({ channelId, channelInfo }) { return this.directory.isKnown?.(channelId) || Boolean(channelInfo?.tags || channelInfo?.labels?.length || channelInfo?.type || channelInfo?.solo); }

  fresh(context) { return { ...context, channelInfo: this.directory.channelInfo(context.channelId) ?? context.channelInfo ?? {} }; }

  // ---------- old ones ----------

  run() {
    this.timer = null;
    if (this.running || !this.active || this.isStopping()) return;
    this.running = this.round()
      .then(() => 0, (error) => {
        const delay = Math.max(this.delays[Math.min(this.attempt++, this.delays.length - 1)], rateLimitRetryHintMs(error.message) ?? 0);
        if (!this.isStopping()) this.log.warn?.(`missed messages: ${error.message}; asking again in ${Math.round(delay / 1000)}s`);
        return delay;
      })
      .then((delay) => {
        this.running = null;
        if (!this.active || this.isStopping()) return;
        if (delay) this.later(delay);
      });
  }

  async round() {
    if (this.reading) await this.read();
    await this.releasing;
    if (this.isStopping()) return;
    this.settling = true;
    try { await this.settle(); } finally { this.settling = false; }
    if (this.isStopping()) return;
    if (!this.unsure.length && !this.held.length) this.finish();
    else throw new Error("the relay didn't say what kind of chat, or who, some messages are from");
  }

  async read() {
    const channelIds = [...this.directory.memberships];
    if (!this.channelsKnown() && !channelIds.length) throw new Error("the agent's channels aren't known yet");
    const open = [...this.inbox.open].filter(([id]) => this.inbox.isLeft(id));
    // Did the agent do anything while this file's runner was off?
    const gap = this.inbox.gaps[0];
    if (gap && !this.askedOwn) {
      for (const event of await this.relay.query({ kinds: [KIND_REACTION, ...this.chatKinds], authors: [this.me], since: gap[0], limit: 200 }, 15_000)) if (this.isMine(event)) this.own.set(event.id, event);
      this.askedOwn = true;
    }
    this.lookBack ??= new LookBack(this.relay, {
      channelIds,
      since: this.inbox.missedSince(),
      filters: [{ kinds: [...this.chatKinds] }, { kinds: [KIND_REACTION], "#p": [this.me] }],
      ids: open.map(([id]) => id),
    });
    const oldest = Math.max((this.clock() - LOOK_BACK_MS) / 1000, Math.min(this.inbox.missedSince(), ...open.map(([, entry]) => entry.at || Infinity)));
    const events = (await this.lookBack.read()).filter((event) => this.directory.memberships.has(this.channelOf(event)) && Number(event.created_at) >= oldest);
    for (const event of events) if (this.isMine(event)) this.own.set(event.id, event);
    for (const event of this.own.values()) if (!isOrchPrompt(event) && !isOrchNudge(event)) this.inbox.ranElsewhere(Number(event.created_at));
    this.events = events;
    // Gone from the relay, too old, or its chat left.
    const there = new Set(events.map((event) => event.id));
    void this.inbox.finish(open.map(([id]) => id).filter((id) => !there.has(id)));
    this.unsure = events.filter((event) => !this.isMine(event));
  }

  channelOf(event) { return String((event.tags ?? []).find((tag) => tag?.[0] === "h")?.[1] ?? "").toLowerCase(); }

  isMine(event) { return String(event.pubkey).toLowerCase() === this.me; }

  /** Decide about everything whose chat and sender are known; the rest stays in `unsure` and `held`. */
  async settle() {
    const givingUp = this.unsureSince > 0 && this.clock() - this.unsureSince >= this.unsureMs;
    const infos = new Map();
    let failures = 0;
    const infoOf = async (channelId) => {
      if (!infos.has(channelId)) {
        if (!this.directory.isKnown(channelId) && failures < MAX_META_FAILURES) await this.directory.ensureChannelInfo(channelId, { again: true });
        const known = this.directory.isKnown(channelId);
        failures = known ? 0 : failures + 1;
        infos.set(channelId, known ? this.directory.channelInfo(channelId) : null);
      }
      return infos.get(channelId);
    };
    const unsure = [];
    const givenUp = [];
    const posts = [];
    const asPost = new Set();
    this.items = [];
    // Left over from a crash: the old copy knows how often it was tried.
    const read = new Set(this.unsure.map((event) => event.id));
    this.held = this.held.filter(({ event }) => !this.inbox.isLeft(event.id) && !(this.isOld(event) && read.has(event.id)));
    const isHeld = (id) => this.held.some((entry) => entry.event.id === id);
    for (const event of this.unsure) {
      if (isHeld(event.id)) continue;
      const channelId = this.channelOf(event);
      const channelInfo = await infoOf(channelId);
      if (!channelInfo) {
        if (!this.inbox.wants(event.id)) continue;
        // Whose chat it is isn't known, so nobody but the owner is told.
        if (!givingUp) unsure.push(event); else if (String(event.pubkey).toLowerCase() === this.owner) givenUp.push(await this.bare(event, channelId)); else void this.inbox.finish([event.id]);
        continue;
      }
      if (!asPost.has(channelId)) {
        asPost.add(channelId);
        for (const post of this.own.values()) if (this.channelOf(post) === channelId) posts.push({ key: (await this.scopeOf(post, channelInfo, channelId)).key, event: post });
      }
      if (!this.inbox.wants(event.id)) {
        // Dealt with, though something older there may not be.
        if (this.inbox.done.has(event.id)) this.note((await this.scopeOf(event, channelInfo, channelId)).key, event.created_at);
        continue;
      }
      const open = this.inbox.open.get(event.id);
      const item = await this.take(event, { channelId, channelInfo, missed: true });
      if (item?.type === "missed") this.items.push({ ...item, open: Boolean(open), tries: open?.tries ?? 0, began: open?.began === true });
      else if (item?.type !== "unsure") { if (open) void this.inbox.finish([event.id]); }
      else if (givingUp) givenUp.push(await this.bare(event, channelId));
      else unsure.push(event);
    }
    // What came meanwhile, in order; more may come while this runs.
    const waiting = [];
    const stopped = new Set();
    for (;;) {
      if (this.held.length) {
        this.current = this.held.shift();
        const { event, context } = this.current;
        const channelInfo = this.isKnown(context) ? this.fresh(context).channelInfo : await infoOf(context.channelId);
        const fromOwner = String(event.pubkey).toLowerCase() === this.owner;
        const item = channelInfo ? await this.take(event, { ...context, channelInfo, released: true, prepare: true }) : { type: "unsure" };
        this.current = null;
        if (this.takenBack.has(event.id)) void this.inbox.finish([event.id]);
        else if (item?.type === "missed") this.items.push({ ...item, ...(this.isOld(event) ? { taken: true } : { live: true }) });
        else if (item?.type !== "unsure") continue;
        else if (!givingUp) waiting.push({ event, context });
        else if (channelInfo || fromOwner) givenUp.push(await this.bare(event, context.channelId));
        else void this.inbox.finish([event.id]);
        continue;
      }
      // What else waits in that chat since before the /stop (a turn saved for the usage limit) goes first.
      const command = this.items.find((item) => ["stop", "new"].includes(item.command) && !stopped.has(item));
      if (!command) break;
      stopped.add(command);
      await this.stopEarlier(command.settingsKey, Number(command.event.created_at) * 1000).catch((error) => this.log.warn?.(`missed messages: ${error.message}`));
    }
    if (this.isStopping()) return;
    // From here to the end of the loop below nothing else runs: a /stop comes before or after all of it.
    const items = this.items.sort((a, b) => Number(a.event.created_at) - Number(b.event.created_at));
    this.items = [];
    const plan = planMissed(items, { posts, newer: this.newer, stopOver: (key, at) => this.inbox.stopOver(key, at), unsureBefore: this.inbox.unsureBefore });
    const left = [...plan.gaveUp.map((item) => ({ ...item, why: "crashed" })), ...plan.left, ...givenUp];
    void this.inbox.finish([...left, ...plan.drop].map((item) => item.event.id));
    for (const turn of plan.turns) {
      const later = laterHere(turn, this.events, { owner: this.owner });
      turn.forEach(({ event, scope, route, handler, began, live, taken }, i) => {
        if (!live && !taken && !this.inbox.accept(event)) return;
        const marked = live ? event : { ...event, missed: began ? "restart" : "off" };
        // All at once, without waiting: they become one batch.
        void this.queue.enqueue(scope.key, { ...marked, ...(later.length && i === turn.length - 1 ? { laterHere: later } : {}) }, { handler, route, scope, late: true })
          .catch((error) => this.log.warn?.(`missed message: ${error.message}`));
        this.note(scope.key, event.created_at);
      });
    }
    this.unsure = unsure;
    this.held.push(...waiting);
    this.reading = false;
    for (const resolve of this.onRead.splice(0)) resolve();
    this.holding = false;
    if ((unsure.length || this.held.length) && !this.unsureSince) this.unsureSince = this.clock();
    if (items.length || givenUp.length) this.log.log?.(`missed messages: ${plan.turns.flat().length} answered in ${plan.turns.length} turn(s), ${left.length} not run, ${plan.drop.length} need nothing`);
    for (const notice of noticesFor(left, { owner: this.owner })) {
      if (this.told.has(notice.key) || this.told.size >= MAX_NOTICES) continue;
      this.told.add(notice.key);
      await this.tell(notice).catch((error) => this.log.warn?.(`missed messages: ${error.message}`));
    }
  }

  /** An item for a notice alone: its scope is a guess, and nothing runs in it. */
  async bare(event, channelId) {
    return { event, channelId, scope: { ...(await this.scopeOf(event, this.directory.channelInfo(channelId) ?? {}, channelId)), replyTo: threadRoot(event) }, why: "unknown" };
  }

  finish() {
    this.active = false;
    this.reading = false;
    this.holding = false;
    clearTimeout(this.holdTimer);
    this.lookBack = null;
    this.events = [];
    this.own.clear();
    this.newer.clear();
    this.inbox.settled();
    this.onFinished?.();
  }
}
