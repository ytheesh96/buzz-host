import { randomUUID } from "node:crypto";
import { forgetSessionChats, moveModelRestore, recordTurnAuthor, requestFresh, touchSessionChat, writeSessionChat } from "./chat-settings.mjs";
import { splitNoReply } from "./fallback.mjs";
import { applyModelEffortToSession } from "./picks.mjs";
import { UsageTracker, usageOfTurn } from "../activity/usage.mjs";
import { consumeFreshMarker, inChannelScope, threadRoot } from "../intake/scope.mjs";
import { SESSION_BYTES } from "./memory.mjs";

/** A turn the runner's own stop cut short (systemd ends the runtime's process along with the runner). */
export const RESTARTED = "The agent was restarted partway through this turn. Its files are as it left them.";

function normalizeStopReason(result) {
  if (result?.error || result?.stopReason === "error") return "error";
  if (["cancelled", "canceled", "interrupted"].includes(result?.stopReason)) return "cancelled";
  if (["end_turn", "max_tokens", "refusal", "unknown"].includes(result?.stopReason)) return result.stopReason;
  return "error";
}

const SHUTTING_DOWN = "The runner is shutting down";
/** A turn waiting for memory: how often to look again, when its chat is told, and when it starts anyway (one a minute). */
export const MEMORY_WAIT = Object.freeze({ pollMs: 3_000, noticeMs: 30_000, maxMs: 5 * 60_000, spacingMs: 60_000, settleMs: 20_000 });

export class SessionPool {
  constructor({ maxConcurrent = 4, idlePoolSleepMs = 0, agentDir = "", agentPubkey = "", ownerPubkey = "", driverFactory, promptBuilder, activity, usagePublisher, relay, freshDir = "", notifyHost = async () => {}, replyFallback = async () => false, settingsProvider = async () => ({}), sessionOptions = async () => ({}), workspace = async () => ({}), targetOf = null, onOpenFailed = null, onPicksApplied = null, classifyLimit = null, onToolEvent = null, memoryCheck = null, memoryWait = {}, onMemoryWait = null, clock = Date.now, log = console } = {}) {
    this.maxConcurrent = Math.max(1, Math.min(16, Number(maxConcurrent) || 4));
    this.idlePoolSleepMs = Math.max(0, Number(idlePoolSleepMs) || 0);
    this.agentDir = agentDir;
    this.agentPubkey = agentPubkey;
    this.ownerPubkey = ownerPubkey;
    this.driverFactory = driverFactory;
    this.promptBuilder = promptBuilder;
    this.activity = activity;
    this.usagePublisher = usagePublisher;
    this.usageTracker = new UsageTracker();
    this.relay = relay;
    this.freshDir = freshDir;
    this.notifyHost = notifyHost;
    this.replyFallback = replyFallback;
    this.settingsProvider = settingsProvider;
    this.sessionOptions = sessionOptions;
    this.workspace = workspace;
    // Multi-runtime: the target a scope should run on now (chat settings), a hook that may roll a
    // failed runtime switch back (true = retry the open once), and one told what picks applied.
    this.targetOf = targetOf;
    this.onOpenFailed = onOpenFailed;
    this.onPicksApplied = onPicksApplied;
    // Quota recovery (set only while it is on): names the limit a finished turn hit, including a
    // runtime's short quota banner, so it is never posted as a normal reply.
    this.classifyLimit = classifyLimit;
    // Each tool event of a turn (scheduler-denial telemetry); never blocks or breaks the turn.
    this.onToolEvent = onToolEvent;
    // `memoryCheck(reservedBytes)` says why a new session can't start yet ("" = it can).
    // `onMemoryWait` tells a chat its turn is waiting.
    this.memoryCheck = memoryCheck;
    this.memoryWait = { ...MEMORY_WAIT, ...memoryWait };
    this.onMemoryWait = onMemoryWait;
    this.memoryWaits = []; // oldest first; only the first one is checked
    this.forcedAt = -Infinity;
    this.clock = clock;
    this.log = log;
    this.scopes = new Map();
    this.running = 0;
    this.slotWaiters = [];
    this.closed = false;
    this.stopping = false; // set by the runner's stop(), before anything is closed
  }

  state(key) {
    let state = this.scopes.get(key);
    if (!state) {
      state = { key, driver: null, session: null, sessionId: "", runtime: "", target: "", model: "", effort: "", active: null, tail: Promise.resolve(), pendingTurns: 0, lastUsed: 0, firstTurn: true, idleTimer: null, opening: false, openedAt: -Infinity, memoryWait: null };
      this.scopes.set(key, state);
    }
    return state;
  }

  scheduleIdleRelease(state) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    if (!this.idlePoolSleepMs || !state.session || state.active || state.pendingTurns > 0) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.active || state.pendingTurns > 0 || !state.session) return;
      // Claude can have non-ambient background tasks after the foreground
      // turn settles. Keep the child and re-check after the next idle window.
      if (state.driver?.isActive?.(state.session)) {
        this.scheduleIdleRelease(state);
        return;
      }
      void this.releaseIdle(state);
    }, this.idlePoolSleepMs);
    state.idleTimer.unref?.();
  }

  /** Close an idle conversation's process; its next turn resumes the saved session. */
  async releaseIdle(state) {
    const { driver, session } = state;
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    state.driver = null;
    state.session = null;
    state.hasSession = false;
    await Promise.resolve(driver?.close?.(session)).catch(() => {});
  }

  /** Why a new session for `state` can't start now ("" = it can), after closing idle sessions to make room. */
  async memoryShortage(state) {
    for (;;) {
      const others = [...this.scopes.values()].filter((other) => other !== state && (other.session || other.opening));
      // An agent with nothing open always starts: waiting could not free anything of its own.
      if (!others.length) return "";
      const unseen = others.filter((other) => other.opening || this.clock() - other.openedAt < this.memoryWait.settleMs).length;
      const reason = await this.bestEffort("memory check", () => this.memoryCheck?.(unseen * SESSION_BYTES));
      if (!reason) return "";
      const idle = others
        .filter((other) => other.session && !other.active && !other.pendingTurns && !other.driver?.isActive?.(other.session))
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) return reason;
      this.log.log?.(`${idle.key}: closing this idle session, low on memory (${reason})`);
      await this.releaseIdle(idle);
    }
  }

  /**
   * Take a slot for `state`'s turn, once there is also memory for the session it has to open. A turn
   * in an open session needs none. False when the turn was cancelled while it waited.
   */
  async admit(state, scope, batch, options) {
    let wait = null;
    let admitted = false;
    try {
      while (!wait?.cancelled) {
        if (this.memoryCheck && !state.session && !this.closed) {
          const reason = await this.memoryReason(state, wait);
          if (wait?.cancelled) break;
          if (reason) {
            wait ??= this.startMemoryWait(state, reason, options);
            wait.reason = reason;
            if (!wait.told && this.clock() - wait.since >= this.memoryWait.noticeMs) {
              wait.told = true;
              void this.bestEffort("memory notice", () => this.onMemoryWait?.(scope, batch, options));
            }
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, this.memoryWait.pollMs);
              wait.wake = () => { clearTimeout(timer); resolve(); };
            });
            continue;
          }
        }
        const asked = this.clock();
        await this.acquireSlot();
        // After a long wait for the slot, the memory may be gone again.
        admitted = !wait?.cancelled && (!state.opening || this.closed || this.clock() - asked < this.memoryWait.pollMs);
        if (admitted) return true;
        this.releaseSlot();
      }
      return false;
    } finally {
      if (!admitted) state.opening = false;
      if (wait) {
        this.memoryWaits.splice(this.memoryWaits.indexOf(wait), 1);
        this.memoryWaits[0]?.wake?.();
        state.memoryWait = null;
        options.onHold?.(false);
      }
    }
  }

  /** Why `state`'s turn has to wait for memory now; "" marks its session as opening. */
  async memoryReason(state, wait) {
    const first = this.memoryWaits[0];
    if (first && first !== wait) return first.reason;
    // Set before the check, so another turn starting right now counts this one.
    state.opening = true;
    const reason = await this.memoryShortage(state);
    if (!reason) {
      if (wait) this.log.log?.(`${state.key}: starting its session`);
      return "";
    }
    const now = this.clock();
    const waited = now - (wait?.since ?? now);
    if (waited >= this.memoryWait.maxMs && now - this.forcedAt >= this.memoryWait.spacingMs) {
      this.forcedAt = now;
      this.log.warn?.(`${state.key}: still low on memory (${reason}) after ${Math.round(waited / 1000)}s; starting its session anyway`);
      return "";
    }
    state.opening = false;
    return reason;
  }

  startMemoryWait(state, reason, options) {
    const wait = { since: this.clock(), reason, cancelled: false, told: false, wake: null };
    this.memoryWaits.push(wait);
    state.memoryWait = wait;
    options.onHold?.(true);
    this.log.warn?.(`${state.key}: low on memory (${reason}); its turn waits to start a session`);
    return wait;
  }

  /** Shutdown: turns waiting for memory give up, so nothing waits for them. */
  stopMemoryWaits() {
    this.memoryCheck = null;
    for (const wait of this.memoryWaits) this.cancelMemoryWait(wait);
  }

  cancelMemoryWait(wait) {
    wait.cancelled = true;
    wait.wake?.();
  }

  async acquireSlot() {
    if (this.running < this.maxConcurrent) { this.running++; return; }
    await new Promise((resolve) => this.slotWaiters.push(resolve));
    this.running++;
  }

  releaseSlot() {
    this.running = Math.max(0, this.running - 1);
    this.slotWaiters.shift()?.();
  }

  async bestEffort(label, operation) {
    try {
      return await operation();
    } catch (error) {
      try { this.log.warn?.(`${label}: ${error?.message ?? String(error)}`); } catch {}
      return null;
    }
  }

  /** Say (once per session, not every turn) that a wanted model or effort isn't what the turn runs on. */
  logRefusedPicks(state, picks, applied) {
    const refused = picks.accepted ? (applied.missed ?? []).map((miss) => `${miss.kind} ${miss.value} not applied`).join(", ") : `model and effort not applied: ${picks.reason ?? "refused"}`;
    const seen = refused && `${state.sessionId} ${refused}`;
    if (refused && seen !== state.refusedPicks) this.log.warn?.(`${state.key}: ${state.target}: ${refused}; keeping the session's own`);
    state.refusedPicks = seen;
  }

  runTurn(scope, batch, options = {}) {
    const key = typeof scope === "string" ? scope : scope.key;
    if (!key) return Promise.reject(new Error("scope key is required"));
    if (this.closed) return Promise.resolve({ stopReason: "error", error: SHUTTING_DOWN });
    const state = this.state(key);
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    state.pendingTurns++;
    const task = state.tail.catch(() => {}).then(() => this.executeTurn(state, scope, batch, options));
    state.tail = task.catch(() => {});
    return task.finally(() => {
      state.pendingTurns = Math.max(0, state.pendingTurns - 1);
      this.scheduleIdleRelease(state);
    });
  }

  async ensureSession(state, scope, { fresh = false, consumeForceFresh = true, retried = false, target: override = "", model: modelOverride } = {}) {
    // `/new` (newSession) asks for a fresh session too: never resume the old one.
    // A chat wake leaves that request pending for the next conversational turn.
    fresh = fresh || (consumeForceFresh && state.forceFresh === true);
    if (consumeForceFresh) state.forceFresh = false;
    let switchTarget = false;
    // The chat moved to another runtime (settings changed under a live session, or a
    // quota-recovery move): close this session and resume the other runtime's own saved
    // session for this chat, if it has one, rather than paying to rebuild its context.
    if (!fresh && state.session && (override || typeof this.targetOf === "function")) {
      const wanted = override || await this.targetOf(scope, state);
      if (wanted && state.target && wanted !== state.target) switchTarget = true;
    }
    if ((fresh || switchTarget) && state.session) {
      await state.driver?.close?.(state.session).catch?.(() => {});
      state.driver = null;
      state.session = null;
      state.sessionId = "";
      state.hasSession = false;
      state.firstTurn = true;
    }
    if (state.driver && state.session) return state.session;
    // Shutdown: a queued turn (fresh or cold) must not open a child that close() never sees.
    if (this.closed) throw new Error(SHUTTING_DOWN);
    if (typeof this.driverFactory !== "function") throw new Error("runner has no configured driver factory");
    let selected;
    let driver;
    let target;
    let options;
    let session;
    try {
      selected = await this.driverFactory(scope, state, override ? { target: override } : {});
      driver = selected?.driver ?? selected;
      target = selected?.target ?? driver?.id ?? "";
      options = { ...(await this.sessionOptions(scope, state, { fresh, target, driver, ...(modelOverride !== undefined ? { model: modelOverride } : {}) })), ...(selected?.options ?? {}), scopeKey: state.key };
      session = await driver.open(options);
    } catch (error) {
      // A chat that just moved to a runtime that can't start (not signed in) goes back and retries once,
      // resuming the session it had there unless this turn asked for a fresh one.
      if (!retried && !this.closed && typeof this.onOpenFailed === "function" && await this.onOpenFailed(scope, error, { target, state }).catch(() => false)) {
        // The rolled-back chat's target comes from its settings again: an override naming the runtime
        // that just failed (quota recovery passes the chat's primary as one) would retry that runtime.
        const keep = override && override !== target;
        return this.ensureSession(state, scope, { fresh, consumeForceFresh: false, retried: true, target: keep ? override : "", ...(keep ? { model: modelOverride } : {}) });
      }
      throw error;
    }
    if (this.closed) {
      await Promise.resolve(driver.close?.(session)).catch(() => {});
      throw new Error(SHUTTING_DOWN);
    }
    state.driver = driver;
    state.session = session;
    state.sessionId = session.sessionId ?? session.id ?? randomUUID();
    state.target = target || driver.id || options.runtime || "unknown";
    state.runtime = state.target;
    state.model = options.model ?? "";
    state.effort = options.effort ?? "";
    // The agent's default effort: Claude takes it at launch; an ACP session (Hermes, Antigravity)
    // only through its config option, so set it here. Claude's setEffort is a no-op at that level.
    if (state.effort && typeof driver.setEffort === "function") {
      const applied = await Promise.resolve(driver.setEffort(session, state.effort)).catch((error) => {
        this.log.warn?.(`effort ${state.effort}: ${error.message}`);
        return false;
      });
      if (!applied) {
        this.log.warn?.(`${state.target}: effort ${state.effort} not offered; keeping the session's default`);
        state.effort = "";
      }
    }
    state.hasSession = true;
    state.firstTurn = true;
    state.recoveryTarget = Boolean(override);
    // The driver could not resume the saved session and started a new one: keep its restore point.
    if (this.agentDir && options.resumeSessionId && options.resumeSessionId !== state.sessionId) {
      await this.bestEffort("model restore", () => moveModelRestore(this.agentDir, options.resumeSessionId, state.sessionId));
    }
    if (this.agentDir) {
      await writeSessionChat(this.agentDir, state.sessionId, {
        key: state.key,
        runtime: state.runtime,
        chatSettings: await this.settingsProvider(scope),
        at: this.clock(),
      });
    }
    return session;
  }

  async executeTurn(state, scope, batch, options = {}) {
    if (!await this.admit(state, scope, batch, options)) {
      const ended = this.memoryCheck ? { stopReason: "cancelled" } : { stopReason: "error", error: SHUTTING_DOWN };
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, turnId: options.turnId, ...ended }));
      return { ...ended, turnId: options.turnId };
    }
    if (this.closed) {
      state.opening = false;
      this.releaseSlot();
      return { stopReason: "error", error: SHUTTING_DOWN, turnId: options.turnId };
    }
    const key = state.key;
    const turnId = options.turnId ?? randomUUID();
    const startedAtMs = this.clock();
    const startedAt = new Date(startedAtMs).toISOString();
    const context = { channelId: scope?.channelId, sessionId: state.sessionId, turnId, startedAt };
    let result = { stopReason: "error" };
    let error = null;
    let session;
    try {
      // A `fresh/<key>` marker is consumed only here, when a turn really starts:
      // ignored or still-queued messages must leave it in place.
      // Wake turns leave it for the next conversational turn.
      let markerFresh = false;
      if (options.wake !== true) {
        try { markerFresh = await consumeFreshMarker({ key }, this.freshDir); }
        catch (markerError) { this.log.warn?.(`fresh marker: ${markerError.message}`); }
      }
      const fresh = markerFresh || scope?.fresh === true || batch?.fresh === true || options.fresh === true;
      try {
        session = await this.ensureSession(state, scope, { fresh, consumeForceFresh: options.wake !== true, ...(options.target ? { target: options.target } : {}), ...(options.targetModel !== undefined ? { model: options.targetModel } : {}) });
      } catch (openError) {
        openError.openFailed = true;
        throw openError;
      } finally {
        if (state.opening) state.openedAt = this.clock();
        state.opening = false;
      }
      context.sessionId = state.sessionId;
      if (options.picks) {
        const applied = await applyModelEffortToSession({
          driver: state.driver,
          session,
          sessionId: state.sessionId,
          picks: options.picks,
          currentModel: state.model,
          currentEffort: state.effort,
          agentDir: this.agentDir,
        });
        if (applied.modelApplied) state.model = applied.model;
        if (applied.effortApplied) state.effort = applied.effort;
        this.logRefusedPicks(state, options.picks, applied);
        await this.bestEffort("picks applied", () => this.onPicksApplied?.(scope, options.picks, applied, { ...options, target: state.target }));
      }
      // Before the prompt, as acp-proxy does: buzz-host's owner-initiated chat
      // check (orch_delegate) reads this during the turn.
      if (this.agentDir && Array.isArray(batch?.events) && batch.events.length) {
        await recordTurnAuthor(this.agentDir, state.key, batch.events, this.agentPubkey, this.clock(), this.ownerPubkey);
      }
      const active = { turnId, driver: state.driver, session, wake: options.wake === true, compacting: false, route: options.route ?? "", startedAt: startedAtMs };
      state.active = active;
      void this.bestEffort("typing", () => this.relay?.publishTyping?.(scope?.channelId));
      await this.bestEffort("host turn start", () => this.notifyHost("_acp_turn_start", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, model: state.model, effort: state.effort, turnId, startedAt }));
      const triggers = {
        triggeringEventIds: (Array.isArray(batch?.events) ? batch.events : []).map((event) => event?.id),
        // Only a real thread (the request replies under a root). A top-level
        // request also gets a thread-scoped session rooted at itself, but its
        // outcome belongs under it in the channel, not inside a thread.
        threadRootEventId: threadRoot(batch?.events?.[0]),
      };
      await this.bestEffort("activity turnStarted", () => this.activity?.turnStarted?.(context, triggers));
      const text = typeof this.promptBuilder === "function"
        ? await this.promptBuilder(batch, { scope, session, sessionId: state.sessionId, firstTurn: state.firstTurn, options, driver: state.driver, target: state.target })
        : Array.isArray(batch?.blocks) ? batch.blocks.join("\n") : String(batch?.prompt ?? batch?.content ?? "");
      await this.bestEffort("activity promptWrite", () => this.activity?.promptWrite?.(text, context, turnId));
      let emittedMessage = false;
      const publishUpdate = (update) => {
        void this.bestEffort("activity update", () => this.activity?.update?.(update, context));
      };
      const emit = (event) => {
        if (event?.type === "message" && typeof event.text === "string") {
          emittedMessage = true;
          publishUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text } });
        } else if (event?.type === "thought" && typeof event.text === "string") {
          publishUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.text } });
        } else if (event?.type === "tool_start") {
          publishUpdate({ sessionUpdate: "tool_call", toolCallId: event.id ?? randomUUID(), title: event.title ?? event.name ?? "tool", status: event.status ?? "in_progress", kind: event.kind ?? "execute" });
        } else if (event?.type === "tool_update") {
          publishUpdate({ sessionUpdate: "tool_call_update", toolCallId: event.id, title: event.title, status: event.status, kind: event.kind });
        } else if (event?.type === "tool_result") {
          publishUpdate({ sessionUpdate: "tool_call_update", toolCallId: event.id ?? event.tool_use_id, status: event.is_error ? "failed" : "completed" });
        }
        if (this.onToolEvent && (event?.type === "tool_start" || event?.type === "tool_update")) {
          try {
            void Promise.resolve(this.onToolEvent(event, { scope, target: state.target, events: batch?.events ?? [], wake: options.wake === true })).catch((error) => this.log.warn?.(`tool event: ${error.message}`));
          } catch (error) { this.log.warn?.(`tool event: ${error.message}`); }
        }
        state.driver?.onEvent?.(session, event);
      };
      // A resume that misses only at the first message (Claude) reruns the turn in a new session:
      // rebuild its prompt then, so a prompt cut down for the resumed session isn't all it gets.
      const onResumeMiss = typeof this.promptBuilder === "function"
        ? () => this.promptBuilder(batch, { scope, session, sessionId: state.sessionId, firstTurn: true, options, driver: state.driver, target: state.target })
        : undefined;
      result = await state.driver.prompt(session, [text], { turnId, steerOf: options.steerOf, signal: options.signal, onEvent: emit, onResumeMiss, shouldYield: options.shouldYield });
      let stopReason = normalizeStopReason(result);
      result = { ...result, stopReason };
      if (this.stopping && stopReason !== "end_turn") {
        stopReason = "error";
        result = { ...result, stopReason, error: RESTARTED, restarted: true };
      }
      if (this.classifyLimit && stopReason !== "cancelled") {
        const detected = await this.bestEffort("limit classify", () => this.classifyLimit({
          target: state.target,
          model: result.model || state.model,
          requestedModel: options.picks?.model || state.model || "",
          result,
          now: this.clock(),
        }));
        if (detected) {
          result.recoveryLimit = detected;
          if (!result.limit) {
            // A quota banner the driver let through as a reply: a limit, never posted as an answer.
            const resetsAt = detected.resetsAtIso;
            result = {
              ...result,
              stopReason: "error",
              text: "",
              usageLimited: true,
              errorCode: -32001,
              error: detected.message || "usage limit reached",
              limit: { errorKind: detected.errorKind, window: detected.window, resetsAt, resetsAtEpoch: resetsAt ? Math.floor(detected.resetsAtMs / 1000) : null, resetsAtText: detected.resetsAtText, message: detected.message },
            };
            stopReason = "error";
          }
        }
      }
      // A driver may replace its session mid-turn (Claude resume-miss → new session): follow it.
      if (result.sessionId && result.sessionId !== state.sessionId) {
        const previousSessionId = state.sessionId;
        state.sessionId = result.sessionId;
        context.sessionId = state.sessionId;
        if (this.agentDir) {
          await this.bestEffort("model restore", () => moveModelRestore(this.agentDir, previousSessionId, state.sessionId));
          await this.bestEffort("session chat", async () => writeSessionChat(this.agentDir, state.sessionId, { key: state.key, runtime: state.runtime, chatSettings: await this.settingsProvider(scope), at: this.clock() }));
        }
      }
      // "[no-reply]": the agent declined to reply. The marker never leaves the runner, and the
      // reply fallback posts nothing for this turn.
      if (result.text) {
        const { text: kept, noReply, found } = splitNoReply(result.text);
        if (found) result = { ...result, text: kept, ...(noReply ? { noReply: true } : {}) };
      }
      if (result.text && !emittedMessage) emit({ type: "message", text: result.text });
      const usage = usageOfTurn({
        sessionId: state.sessionId,
        turnId,
        channelId: scope?.channelId,
        harness: "buzz-host-native",
        model: result.model ?? options.picks?.model ?? state.model ?? options.model,
        usage: result.usage,
        tracker: this.usageTracker,
        stop: stopReason,
      });
      if (usage) await this.bestEffort("usage publish", () => this.usagePublisher?.(usage));
      await this.bestEffort("activity result", () => this.activity?.result?.(stopReason === "error" ? { error: result.error ?? "turn error" } : { result: { stopReason } }, context));
      const fallbackPosted = stopReason === "end_turn" && result.text && !result.noReply
        ? await this.replyFallback({ scope, batch, session, result, startedAtMs }).catch((fallbackError) => { this.log.warn?.(`reply fallback: ${fallbackError.message}`); return false; })
        : false;
      // The session has seen the chat up to this turn's start (a switch back is given what came after).
      // Only for a turn the model really took in: an errored one may never have reached it.
      if (this.agentDir && state.sessionId && (stopReason === "end_turn" || stopReason === "cancelled")) {
        await this.bestEffort("session last turn", () => touchSessionChat(this.agentDir, state.sessionId, startedAtMs));
      }
      state.firstTurn = false;
      state.lastUsed = this.clock();
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, model: state.model, effort: state.effort, turnId, stopReason, error: result.error, ...(result.restarted ? { restarted: true } : {}), ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}), ...(result.limit ? { usageLimited: true, limit: result.limit } : {}), finalText: result.text, fallbackPosted: Boolean(fallbackPosted) }));
      return { ...result, turnId, fallbackPosted: Boolean(fallbackPosted), hadTool: Boolean(result.hadTool) };
    } catch (cause) {
      error = cause;
      await this.bestEffort("activity result", () => this.activity?.result?.({ error: cause.message }, context));
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, turnId, stopReason: "error", error: cause.message }));
      return { stopReason: "error", error: cause.message, turnId, ...(cause?.openFailed ? { openFailed: true } : {}) };
    } finally {
      if (state.active?.turnId === turnId) state.active = null;
      state.lastUsed = this.clock();
      const finishError = error ? error.message : (result.stopReason === "error" ? (result.error ?? "turn error") : undefined);
      await this.bestEffort("activity finish", () => this.activity?.finish?.({ turnId, channelId: scope?.channelId, sessionId: state.sessionId, startedAt, ...(finishError ? { error: finishError } : {}) }));
      this.releaseSlot();
    }
  }

  /** Conversations with a turn running or waiting for a slot. */
  busyKeys() {
    const keys = [];
    for (const [key, state] of this.scopes) if (state.active || state.pendingTurns > 0) keys.push(key);
    return keys;
  }

  /** Does this process hold a session scope under `key`? */
  has(key) {
    return this.scopes.has(key);
  }

  getState(key) {
    const state = this.scopes.get(key);
    if (!state) return { state: "idle", hasSession: false, lastUsed: 0 };
    return { state: state.active?.compacting ? "compacting" : state.active ? "active" : "idle", hasSession: Boolean(state.session), lastUsed: state.lastUsed ?? 0 };
  }

  /** Something waits behind the turn under `key`: end that turn if only background work holds it open. */
  yieldTurn(key) {
    const state = this.scopes.get(key);
    return Boolean(state?.active && state.driver?.yieldTurn?.(state.session));
  }

  /**
   * Interrupt the running turn under `key`. With `inChannel`, `key` is a
   * channel and every conversation in it is interrupted: the channel's own
   * session plus its `channel_<root>` thread/Solo scopes. Never agent-wide.
   */
  cancel(key, { inChannel = false } = {}) {
    const targets = inChannel ? [...this.scopes].filter(([k]) => inChannelScope(k, key)).map(([, state]) => state) : [this.scopes.get(key)].filter(Boolean);
    let cancelled = false;
    for (const state of targets) {
      if (state.memoryWait) {
        cancelled = true;
        this.cancelMemoryWait(state.memoryWait);
      }
      if (!state.active) continue;
      cancelled = true;
      void state.driver?.interrupt?.(state.session).catch?.((error) => this.log.warn?.(`cancel: ${error.message}`));
    }
    return { cancelled };
  }

  async newSession(key) {
    const state = this.state(key);
    if (state.active || state.pendingTurns > 0) return { error: "Wait for the turn to finish before starting a new session." };
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    await state.driver?.close?.(state.session);
    state.driver = null;
    state.session = null;
    state.sessionId = "";
    state.hasSession = false;
    state.firstTurn = true;
    state.forceFresh = true;
    // Persist the request too: a runner restart before the next turn must not resume the old session.
    if (this.freshDir) await this.bestEffort("fresh marker", () => requestFresh(this.agentDir, key, this.freshDir));
    // Every runtime's: a later runtime switch back must not resume a session from before `/new`.
    if (this.agentDir) await this.bestEffort("forget sessions", () => forgetSessionChats(this.agentDir, key));
    return { ok: true };
  }

  /** Close and forget an idle scope (one-off heartbeat sessions). */
  async release(key) {
    const state = this.scopes.get(key);
    if (!state || state.active || state.pendingTurns > 0) return false;
    clearTimeout(state.idleTimer);
    this.scopes.delete(key);
    await state.driver?.close?.(state.session)?.catch?.((error) => this.log.warn?.(`release: ${error.message}`));
    return true;
  }

  compact(key) {
    const state = this.state(key);
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    const compactTask = state.tail.catch(() => {}).then(async () => {
      if (!state.session || !state.driver) return { compacted: false, error: "No session here yet" };
      state.active = { compacting: true, startedAt: this.clock() };
      try {
        const result = await state.driver.compact?.(state.session);
        return { compacted: result?.compacted !== false, stopReason: result?.stopReason ?? "end_turn", ...(result?.error ? { error: result.error } : {}) };
      } catch (error) {
        return { compacted: false, stopReason: "error", error: error.message };
      } finally {
        state.active = null;
        state.lastUsed = this.clock();
        this.scheduleIdleRelease(state);
      }
    });
    state.tail = compactTask.catch(() => {});
    return compactTask;
  }

  async close() {
    // First: turns still queued behind a slot or a scope's tail must not open new children.
    this.closed = true;
    this.stopMemoryWaits();
    const states = [...this.scopes.values()];
    for (const state of states) clearTimeout(state.idleTimer);
    // Settle protocol turns by closing their processes first. Awaiting the
    // tails before this would leave a wedged Claude turn running until its
    // idle/hard timeout and hang runner shutdown.
    await Promise.allSettled(states.map((state) => state.driver?.close?.(state.session)));
    await Promise.allSettled(states.map((state) => state.tail));
  }
}

export function createSessionPool(options) { return new SessionPool(options); }
