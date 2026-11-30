export class EventQueue {
  constructor({ batchWindowMs = 250, maxConcurrent = 4, onError = console.error } = {}) {
    this.batchWindowMs = batchWindowMs;
    this.maxConcurrent = maxConcurrent;
    this.onError = onError;
    this.scopes = new Map();
    this.running = 0;
    this.handlers = new Map();
  }

  state(key) {
    let state = this.scopes.get(key);
    if (!state) {
      state = { pending: [], active: null, cancelled: [], cancelReason: "", delivered: new Set(), timer: null, wakePending: [], lastUsed: 0 };
      this.scopes.set(key, state);
    }
    return state;
  }

  async enqueue(key, event, { handler, route = "", steer = true, wake = false } = {}) {
    const state = this.state(key);
    if (handler) this.handlers.set(key, handler);
    const item = { event, route, wake };
    if (state.active) {
      if (!state.active.wake && !wake && steer && state.active.steerable && state.active.route === route) {
        const steerFn = typeof state.active.steer === "function"
          ? state.active.steer
          : typeof state.active.driver?.steer === "function"
            ? (ev, ctx) => state.active.driver.steer(state.active.session ?? ev, ev.content ?? ev, ctx)
            : null;
        if (steerFn) {
          try {
            const delivered = await steerFn(event, { turnId: state.active.turnId });
            if (delivered) {
              state.delivered.add(event.id);
              return "steered";
            }
          } catch (error) {
            this.onError(error);
          }
        }
      }
      state.pending.push(item);
      return "queued";
    }
    state.pending.push(item);
    this.schedule(key);
    return "queued";
  }

  schedule(key) {
    const state = this.state(key);
    if (state.timer || state.active || !state.pending.length) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flush(key).catch(this.onError);
    }, this.batchWindowMs);
    state.timer.unref?.();
  }

  pumpWaitingScopes(excludeKey = "") {
    if (this.running >= this.maxConcurrent) return;
    for (const [scopeKey, state] of this.scopes) {
      if (this.running >= this.maxConcurrent) break;
      if (scopeKey === excludeKey || state.active) continue;
      if (state.wakePending.length) {
        const next = state.wakePending.shift();
        void this.dispatchWake(scopeKey, next).catch(this.onError);
      } else if (state.pending.length && !state.timer) {
        void this.flush(scopeKey).catch(this.onError);
      }
    }
  }

  async flush(key, handler = this.handlers.get(key)) {
    const state = this.state(key);
    if (state.active || !state.pending.length || typeof handler !== "function") return null;
    if (this.running >= this.maxConcurrent) return null;
    clearTimeout(state.timer);
    state.timer = null;
    const first = state.pending[0];
    const all = state.pending.splice(0);
    const events = all.map((item) => item.event).filter((event) => !state.delivered.delete(event.id));
    if (!events.length) {
      state.lastUsed = Date.now();
      if (state.pending.length) this.schedule(key);
      return null;
    }
    const cancelledEvents = state.cancelled.splice(0);
    const cancelReason = cancelledEvents.length ? (state.cancelReason || "steer") : "";
    state.cancelReason = "";
    const batch = { events, cancelledEvents, ...(cancelReason ? { cancelReason } : {}), scopeKey: key, wake: first.wake };
    const active = {
      route: first.route,
      wake: first.wake,
      steerable: !first.wake && handler.capabilities?.steer !== false,
      driver: handler.driver,
      session: handler.session,
      steer: handler.steer,
      turnId: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: Date.now(),
    };
    state.active = active;
    this.running++;
    try {
      return await handler(batch, active);
    } catch (error) {
      state.cancelled.push(...batch.events);
      state.cancelReason = "interrupt";
      throw error;
    } finally {
      this.running--;
      state.active = null;
      state.lastUsed = Date.now();
      if (state.wakePending.length) {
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
        if (savedPending.length) state.pending.unshift(...savedPending);
      }
    };
    wrapped.capabilities = { steer: false };
    return this.flush(key, wrapped);
  }

  beginWake(key, prompt, handler) {
    const state = this.state(key);
    if (state.active || state.wakePending.length || this.running >= this.maxConcurrent) {
      return new Promise((resolve, reject) => {
        state.wakePending.push({ prompt, handler, resolve, reject });
      });
    }
    return new Promise((resolve, reject) => {
      void this.dispatchWake(key, { prompt, handler, resolve, reject }).catch(() => {});
    });
  }

  markSteerDelivered(key, eventId) {
    this.state(key).delivered.add(eventId);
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

  isWakeInFlight(key) {
    return Boolean(this.scopes.get(key)?.active?.wake);
  }

  getState(key) {
    const state = this.scopes.get(key);
    if (!state?.active) return { state: "idle", hasSession: Boolean(state?.hasSession), lastUsed: state?.lastUsed ?? 0 };
    return { state: state.active.compacting ? "compacting" : "active", hasSession: Boolean(state.hasSession), lastUsed: state.lastUsed ?? 0 };
  }

  cancel(key, { all = false } = {}) {
    let cancelled = false;
    for (const [scopeKey, state] of this.scopes) {
      if ((!all && scopeKey !== key) || !state.active) continue;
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
