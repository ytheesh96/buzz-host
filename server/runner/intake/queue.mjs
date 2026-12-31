import { inChannelScope } from "./scope.mjs";

// Bound on remembered steer-delivered ids per scope (each entry is dropped when
// its queued copy flushes; the cap only stops pathological growth).
export const MAX_DELIVERED_IDS = 1_000;

export class EventQueue {
  /** `onWaiting(key)`: something was queued behind `key`'s running turn. */
  constructor({ batchWindowMs = 250, maxConcurrent = 4, onError = console.error, onWaiting = () => {} } = {}) {
    this.batchWindowMs = batchWindowMs;
    this.maxConcurrent = maxConcurrent;
    this.onError = onError;
    this.onWaiting = onWaiting;
    this.scopes = new Map();
    this.running = 0;
    // One place more than `maxConcurrent`, only for messages from the owner in their DM: work that
    // fills all the others never keeps them waiting. The turn that has it, or null.
    this.spare = null;
    this.handlers = new Map();
  }

  state(key) {
    let state = this.scopes.get(key);
    if (!state) {
      state = { pending: [], active: null, cancelled: [], cancelReason: "", delivered: new Set(), pendingFresh: false, timer: null, wakePending: [], setAside: 0, lastUsed: 0 };
      this.scopes.set(key, state);
    }
    return state;
  }

  /** `ownerDm`: the owner's own message in their DM, which may take the spare place.
   *  `late`: from the catch-up of a start (catch-up.mjs). Never folded into a running turn, and nothing overtakes it. */
  async enqueue(key, event, { handler, route = "", steer = true, wake = false, scope = null, fresh = false, late = false, ownerDm = false } = {}) {
    const state = this.state(key);
    if (handler) this.handlers.set(key, handler);
    const item = { event, route, wake, fresh: fresh === true || scope?.fresh === true, ...(late ? { late } : {}), ...(ownerDm ? { ownerDm } : {}) };
    if (state.active) {
      if (!late && !state.pending.some((waiting) => waiting.late) && !state.active.wake && !wake && steer && state.active.steerable && state.active.route === route) {
        const steerFn = typeof state.active.steer === "function"
          ? state.active.steer
          : typeof state.active.driver?.steer === "function"
            ? (ev, ctx) => state.active.driver.steer(state.active.session ?? ev, ev.content ?? ev, ctx)
            : null;
        if (steerFn) {
          try {
            const delivered = await steerFn(event, { turnId: state.active.turnId });
            if (delivered) {
              this.rememberDelivered(state, event.id);
              if (item.fresh) state.pendingFresh = true;
              return "steered";
            }
          } catch (error) {
            this.onError(error);
          }
        }
      }
      state.pending.push(item);
      this.notifyWaiting(key);
      return "queued";
    }
    state.pending.push(item);
    this.schedule(key);
    return "queued";
  }

  /** Does a message or a wake wait for the turn running under `key`? */
  isWaitedFor(key) {
    const state = this.scopes.get(key);
    return Boolean(state?.pending.length || state?.wakePending.length || state?.setAside);
  }

  notifyWaiting(key) {
    try { this.onWaiting(key); } catch (error) { this.onError(error); }
  }

  schedule(key) {
    const state = this.state(key);
    if (state.timer || state.active || !state.pending.length) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flush(key).catch(this.onError);
      // Its messages may be taken back by now, with a wake still waiting behind them.
      this.pumpWaitingScopes();
    }, this.batchWindowMs);
    state.timer.unref?.();
  }

  /** Does a wake go next? One that lets messages go first (`behind`) waits for those there are. */
  isWakeNext(state) {
    return Boolean(state.wakePending.length) && !(state.wakePending[0].behind && state.pending.length);
  }

  isFull() {
    return this.running >= this.maxConcurrent;
  }

  /** May what waits in `state` start now? With every place taken, only the owner's DM may: in the spare one. */
  hasPlace(state) {
    return !this.isFull() || (!this.spare && state.pending.length > 0 && state.pending.every((item) => item.ownerDm));
  }

  pumpWaitingScopes(excludeKey = "") {
    for (const [scopeKey, state] of this.scopes) {
      if (this.isFull() && this.spare) break;
      if (scopeKey === excludeKey || state.active || !this.hasPlace(state)) continue;
      if (!this.isFull() && this.isWakeNext(state)) {
        const next = state.wakePending.shift();
        void this.dispatchWake(scopeKey, next).catch(this.onError);
      } else if (state.pending.length && !state.timer) {
        void this.flush(scopeKey).catch(this.onError);
      }
    }
  }

  /**
   * `onHold(held)` for a turn that waits for memory (SessionPool): meanwhile it gives up its
   * place, so messages to conversations with an open session don't wait behind it.
   */
  holdFor(active) {
    return (held) => {
      if (Boolean(active.held) === held) return;
      active.held = held;
      if (this.spare === active) return; // it has no place others could use
      this.running += held ? -1 : 1;
      if (held) this.pumpWaitingScopes();
    };
  }

  async flush(key, handler = this.handlers.get(key)) {
    const state = this.state(key);
    if (state.active || !state.pending.length || typeof handler !== "function") return null;
    if (!this.hasPlace(state)) return null;
    clearTimeout(state.timer);
    state.timer = null;
    const first = state.pending[0];
    const all = state.pending.splice(0);
    // Any batched (or steer-absorbed) message that asked for a fresh session
    // keeps that request for the batch that actually runs.
    const fresh = state.pendingFresh || all.some((item) => item.fresh === true);
    const events = all.map((item) => item.event).filter((event) => !state.delivered.delete(event.id));
    if (!events.length) {
      state.pendingFresh = fresh;
      state.lastUsed = Date.now();
      if (state.pending.length) this.schedule(key);
      return null;
    }
    const cancelledEvents = state.cancelled.splice(0);
    const cancelReason = cancelledEvents.length ? (state.cancelReason || "steer") : "";
    state.cancelReason = "";
    state.pendingFresh = false;
    const batch = { events, cancelledEvents, ...(cancelReason ? { cancelReason } : {}), ...(fresh ? { fresh: true } : {}), scopeKey: key, wake: first.wake };
    const active = {
      route: first.route,
      wake: first.wake,
      steerable: !first.wake && handler.capabilities?.steer !== false,
      driver: handler.driver,
      session: handler.session,
      steer: handler.steer,
      shouldYield: () => this.isWaitedFor(key),
      turnId: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: Date.now(),
      late: all.filter((item) => item.late).map((item) => item.event.id),
      ownerDm: all.every((item) => item.ownerDm),
    };
    active.onHold = this.holdFor(active);
    state.active = active;
    if (this.isFull()) this.spare = active;
    else this.running++;
    try {
      return await handler(batch, active);
    } catch (error) {
      if (fresh) state.pendingFresh = true;
      state.cancelled.push(...batch.events);
      state.cancelReason = "interrupt";
      throw error;
    } finally {
      if (this.spare === active) this.spare = null;
      else this.running--;
      state.active = null;
      state.lastUsed = Date.now();
      // After a turn in the spare place, a wake still waits for one of the others.
      if (!this.isFull() && this.isWakeNext(state)) {
        const nextWake = state.wakePending.shift();
        void this.dispatchWake(key, nextWake).catch(this.onError);
      } else if (state.pending.length) {
        this.schedule(key);
      }
      this.pumpWaitingScopes(key);
    }
  }

  async dispatchWake(key, { prompt, handler, resolve, reject }) {
    const state = this.state(key);
    const wakeEvent = { id: `wake-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, content: prompt, kind: "wake" };
    const savedPending = state.pending.splice(0);
    state.setAside = savedPending.length;
    state.aside = savedPending;
    // A wake never inherits (or consumes) a message's fresh-session request.
    const savedFresh = state.pendingFresh;
    state.pendingFresh = false;
    state.pending.push({ event: wakeEvent, route: "wake", wake: true });
    const wrapped = async (batch, active) => {
      try {
        const res = await handler(batch, active);
        resolve?.(res);
        return res;
      } catch (error) {
        reject?.(error);
        throw error;
      } finally {
        state.setAside = 0;
        state.aside = null;
        if (savedPending.length) state.pending.unshift(...savedPending);
        state.pendingFresh = state.pendingFresh || savedFresh;
      }
    };
    wrapped.capabilities = { steer: false };
    return this.flush(key, wrapped);
  }

  /** `behind`: messages that wait there already go first. */
  beginWake(key, prompt, handler, { behind = false } = {}) {
    const state = this.state(key);
    if (state.active || (behind && state.pending.length) || state.wakePending.length || this.running >= this.maxConcurrent) {
      return new Promise((resolve, reject) => {
        state.wakePending.push({ prompt, handler, resolve, reject, behind });
        if (state.active) this.notifyWaiting(key);
      });
    }
    return new Promise((resolve, reject) => {
      void this.dispatchWake(key, { prompt, handler, resolve, reject }).catch(() => {});
    });
  }

  /**
   * Run a quota-recovery resume for `key` now, serialized like any turn.
   * Resolves "busy" (nothing run) while the conversation has a turn running
   * or waiting, or every slot is taken: the coordinator tries again later,
   * and a waiting message from the owner has already cancelled the resume.
   */
  async beginRecovery(key, handler) {
    const state = this.state(key);
    if (state.active || state.pending.length || state.wakePending.length || state.timer || this.running >= this.maxConcurrent) return "busy";
    const active = {
      route: "recovery",
      wake: false,
      steerable: false,
      shouldYield: () => this.isWaitedFor(key),
      turnId: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: Date.now(),
    };
    active.onHold = this.holdFor(active);
    state.active = active;
    this.running++;
    try {
      return await handler(active);
    } finally {
      this.running--;
      state.active = null;
      state.lastUsed = Date.now();
      if (this.isWakeNext(state)) {
        const nextWake = state.wakePending.shift();
        void this.dispatchWake(key, nextWake).catch(this.onError);
      } else if (state.pending.length) {
        this.schedule(key);
      }
      this.pumpWaitingScopes(key);
    }
  }

  /** Is something from the catch-up of a start still to be started in `key`? */
  hasLate(key) {
    return [...this.scopes].some(([scopeKey, state]) => (scopeKey === key || inChannelScope(scopeKey, key))
      && ([...state.pending, ...(state.aside ?? [])].some((item) => item.late) || (state.active?.late?.length > 0 && !state.active.reachedPool)));
  }

  /**
   * /stop, /new or Stop in `key` (a channel: all its conversations): what a start is still to
   * answer there no longer runs. The ids taken back. A turn that didn't reach the pool yet ends
   * by itself (`active.takenBack`).
   */
  takeBack(key) {
    const ids = [];
    for (const [scopeKey, state] of this.scopes) {
      if (scopeKey !== key && !inChannelScope(scopeKey, key)) continue;
      for (const list of [state.pending, state.aside ?? []]) {
        const over = list.filter((item) => item.late);
        if (!over.length) continue;
        ids.push(...over.map((item) => item.event.id));
        list.splice(0, list.length, ...list.filter((item) => !item.late));
      }
      if (state.active?.late?.length && !state.active.reachedPool && !state.active.takenBack) {
        state.active.takenBack = true;
        ids.push(...state.active.late);
      }
    }
    return ids;
  }

  /** /stop: a turn that didn't reach the pool yet ends by itself, as in takeBack. Was there one? */
  stopPreparing(key, { inChannel = false } = {}) {
    let found = false;
    for (const [scopeKey, { active }] of this.scopes) {
      if (!(inChannel ? inChannelScope(scopeKey, key) : scopeKey === key) || !active?.stoppedBefore || active.reachedPool || active.takenBack) continue;
      active.takenBack = true;
      found = true;
    }
    return found;
  }

  rememberDelivered(state, eventId) {
    state.delivered.add(eventId);
    while (state.delivered.size > MAX_DELIVERED_IDS) {
      state.delivered.delete(state.delivered.values().next().value);
    }
  }

  markSteerDelivered(key, eventId) {
    this.rememberDelivered(this.state(key), eventId);
  }

  requeueCancelled(key, events, reason = "steer") {
    const state = this.state(key);
    state.cancelled.push(...events.map((event) => ({ ...event, promptTag: event.promptTag ?? "message" })));
    state.cancelReason = reason;
  }

  hasPendingFor(key) {
    const state = this.scopes.get(key);
    return Boolean(state?.pending.length || state?.active || state?.wakePending.length);
  }

  /** Conversations with a turn running or about to run (queued, batching, or a wake waiting). */
  busyKeys() {
    const keys = [];
    for (const [key, state] of this.scopes) {
      if (state.active || state.pending.length || state.wakePending.length || state.timer) keys.push(key);
    }
    return keys;
  }

  isWakeInFlight(key) {
    return Boolean(this.scopes.get(key)?.active?.wake);
  }

  getState(key) {
    const state = this.scopes.get(key);
    if (!state?.active) return { state: "idle", hasSession: Boolean(state?.hasSession), lastUsed: state?.lastUsed ?? 0 };
    return { state: state.active.compacting ? "compacting" : "active", hasSession: Boolean(state.hasSession), lastUsed: state.lastUsed ?? 0 };
  }

  /** Interrupt the active turn under `key`; with `inChannel`, every conversation in channel `key` (never agent-wide). */
  cancel(key, { inChannel = false } = {}) {
    let cancelled = false;
    for (const [scopeKey, state] of this.scopes) {
      if (!(inChannel ? inChannelScope(scopeKey, key) : scopeKey === key) || !state.active) continue;
      cancelled = true;
      void state.active.driver?.interrupt?.(state.active.session);
    }
    return { cancelled };
  }

  async newSession(key) {
    const state = this.state(key);
    if (state.active) return { error: "Wait for the turn to finish before starting a new session." };
    await state.session?.close?.();
    state.session = null;
    state.hasSession = false;
    return { ok: true };
  }

  async compact(key) {
    const state = this.state(key);
    if (!state.session) return { compacted: false, error: "No session here yet" };
    if (state.active) return { compacted: false, error: "A turn is already active" };
    state.active = { compacting: true, startedAt: Date.now() };
    try {
      const result = await state.session.compact?.();
      return { compacted: result?.compacted !== false, stopReason: result?.stopReason ?? "end_turn" };
    } finally {
      state.active = null;
      state.lastUsed = Date.now();
      if (state.pending.length) this.schedule(key);
    }
  }
}

export function createEventQueue(options) {
  return new EventQueue(options);
}
