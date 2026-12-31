import { randomUUID } from "node:crypto";
import { forgetSessionChats, moveModelRestore, recordTurnAuthor, requestFresh, touchSessionChat, writeSessionChat } from "./chat-settings.mjs";
import { splitNoReply } from "./fallback.mjs";
import { isTaskResult } from "./wake.mjs";
import { applyModelEffortToSession } from "./picks.mjs";
import { UsageTracker, usageOfTurn } from "../activity/usage.mjs";
import { stepLabel, toolDescription, toolDescriptionMeta } from "../activity/frames.mjs";
import { isDmChannel } from "../intake/admission.mjs";
import { consumeFreshMarker, inChannelScope, threadRoot, turnRoot } from "../intake/scope.mjs";
import { atClockTime } from "../clock-timer.mjs";
import { OWN_LIMIT, SESSION_BYTES } from "./memory.mjs";
import { CLAUDE_OFF_MESSAGE } from "../claude-switch.mjs";

/** A turn the runner's own stop cut short (systemd ends the runtime's process along with the runner). */
export const RESTARTED = "The agent was restarted partway through this turn. Its files are as it left them.";

function normalizeStopReason(result) {
  if (result?.error || result?.stopReason === "error") return "error";
  if (["cancelled", "canceled", "interrupted"].includes(result?.stopReason)) return "cancelled";
  if (["end_turn", "max_tokens", "refusal", "unknown"].includes(result?.stopReason)) return result.stopReason;
  return "error";
}

const SHUTTING_DOWN = "The runner is shutting down";

const TIMER_TOOL_OF_SOURCE = Object.freeze({ loop_wakeup: "ScheduleWakeup", schedule_wakeup: "CronCreate" });

/** What an adopted turn's activity shows as its prompt: the timer that fired, or the background work that came back. */
export function adoptedPromptText(auto = {}) {
  const fire = auto.timer ?? {};
  const tool = fire.tool || TIMER_TOOL_OF_SOURCE[auto.source] || "";
  if (!tool) return "[Claude continued by itself: background work it started finished]";
  return `[Claude ${tool} timer fired${fire.id && fire.id !== "wakeup" ? ` (${fire.id})` : ""}]${fire.prompt ? ` ${fire.prompt}` : ""}`;
}

/** The wake prompt for a timer Claude can't fire any more, so Buzz delivers it: its process is gone, or Claude was off. */
export function lostWakeupPrompt(fire = {}) {
  if (fire.workStopped) return "The owner changed the key or sign-in Claude uses on this computer, so the Claude process of this chat was closed, and background work it still ran was stopped before it finished. Check what is left to do: start it again if it is still wanted, and tell the chat if a result it waits for won't come.";
  const at = Number.isFinite(fire.dueAt) ? ` (due ${new Date(fire.dueAt).toISOString()})` : "";
  const why = fire.whileOff ? "Claude was turned off on this computer when it was due" : "The Claude process that held it had stopped";
  return `A ${fire.tool || "ScheduleWakeup"} you set fired${at}. ${why}, so Buzz delivered it. Its prompt:\n\n${fire.prompt || "(no prompt)"}`;
}
/** A turn waiting for memory: how often to look again, when its chat is told, and when it starts anyway (one a minute). */
export const MEMORY_WAIT = Object.freeze({ pollMs: 3_000, noticeMs: 30_000, maxMs: 5 * 60_000, ownMaxMs: 60_000, spacingMs: 60_000, settleMs: 20_000 });
/** Buzz treats typing as fresh for 8 s: re-send well inside that. */
export const TYPING_HEARTBEAT_MS = 5_000;
/** Buzz treats a telemetry frame as fresh for 30 s. */
export const LIVENESS_HEARTBEAT_MS = 15_000;
/** How often to look whether Claude was turned on or off, or its key changed, in case buzz-host's word (control op `claude_changed`) didn't come. */
export const CLAUDE_POLL_MS = 10_000;
/** At most one step report to buzz-host per turn in this time. */
export const STEP_REPORT_MS = 2_000;
/** Unfinished steps sent again with each liveness frame: the newest ones. */
const OPEN_STEPS_RESENT = 8;
/**
 * Claude's own timers (runtime-timers.mjs): an idle session whose next timer is
 * within `keepAliveMs` keeps its process; otherwise it is released and reopened
 * (`--resume`, which restores its cron jobs) `reopenLeadMs` before the next cron run.
 * What came due once while Claude was off is delivered `missedSpacingMs` apart.
 */
export const RUNTIME_TIMER_POLICY = Object.freeze({ keepAliveMs: 10 * 60_000, reopenLeadMs: 60_000, missedSpacingMs: 20_000, missedGraceMs: 30_000 });

export class SessionPool {
  constructor({ maxConcurrent = 4, idlePoolSleepMs = 0, agentDir = "", agentPubkey = "", ownerPubkey = "", driverFactory, promptBuilder, activity, usagePublisher, relay, freshDir = "", notifyHost = async () => {}, replyFallback = async () => false, ownPosts = null, settingsProvider = async () => ({}), sessionOptions = async () => ({}), workspace = async () => ({}), targetOf = null, onOpenFailed = null, onPicksApplied = null, classifyLimit = null, onToolEvent = null, memoryCheck = null, memoryWait = {}, onMemoryWait = null, runtimeTimers = null, timerPolicy = {}, onAutonomousTurn = null, onLostWakeup = null, timerGuard = null, claudeState = null, claudePollMs = CLAUDE_POLL_MS, setTimer = null, typingHeartbeatMs = TYPING_HEARTBEAT_MS, livenessHeartbeatMs = LIVENESS_HEARTBEAT_MS, clock = Date.now, log = console } = {}) {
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
    /** Tells whose turn the agent's posts belong to (own-posts.mjs). */
    this.ownPosts = ownPosts;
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
    // Claude's own timers: the ledger, how a turn Claude starts by itself runs, how a wakeup
    // whose process is gone is delivered, and the guest caps' PreToolUse check.
    this.runtimeTimers = runtimeTimers;
    this.timerPolicy = { ...RUNTIME_TIMER_POLICY, ...timerPolicy };
    this.onAutonomousTurn = onAutonomousTurn;
    this.onLostWakeup = onLostWakeup;
    this.timerGuard = timerGuard;
    // By the clock, not by time awake: a laptop's sleep must not push Claude's timers back.
    this.setTimer = setTimer ?? ((ms, fn) => atClockTime(this.clock() + ms, fn, { clock: this.clock }));
    /** Sessions with a live Claude process (it holds their timers). */
    this.liveSessions = new Set();
    /** sessionId → { reopen, wakeup } alarm handles. */
    this.alarms = new Map();
    /** `() => {off, offPeriods}` (claude-switch.mjs): while Claude is off, no process of it stays and no timer runs. */
    this.claudeState = claudeState;
    this.claudePollMs = claudePollMs;
    this.claudePoll = null;
    this.claudeOff = false;
    this.nextMissedAt = -Infinity;
    if (claudeState && runtimeTimers) runtimeTimers.offPeriods = null; // until it was read
    this.typingHeartbeatMs = typingHeartbeatMs;
    this.livenessHeartbeatMs = livenessHeartbeatMs;
    this.clock = clock;
    this.log = log;
    this.scopes = new Map();
    this.running = 0;
    this.spare = null; // the turn in the owner's DM's own slot
    this.slotWaiters = [];
    this.closed = false;
    this.stopping = false; // set by the runner's stop(), before anything is closed
  }

  state(key) {
    let state = this.scopes.get(key);
    if (!state) {
      state = { key, scope: null, driver: null, session: null, sessionId: "", runtime: "", target: "", model: "", effort: "", active: null, waiting: new Set(), tail: Promise.resolve(), pendingTurns: 0, lastUsed: 0, firstTurn: true, idleTimer: null, opening: false, openedAt: -Infinity, memoryWait: null };
      this.scopes.set(key, state);
    }
    return state;
  }

  scheduleIdleRelease(state, delayMs = this.idlePoolSleepMs) {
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
      // A Claude timer due soon: keep the process that holds it, and look again after it fires.
      const keep = this.timerKeepAlive(state);
      if (keep > 0) {
        this.scheduleIdleRelease(state, keep);
        return;
      }
      void this.releaseIdle(state);
    }, delayMs);
    state.idleTimer.unref?.();
  }

  /** How long to keep `state`'s idle process for its next Claude timer (0 = release it). */
  timerKeepAlive(state) {
    if (!this.runtimeTimers || !state.sessionId) return 0;
    const next = this.runtimeTimers.nextFire(state.key, state.sessionId);
    if (next === null) return 0;
    const until = next - this.clock();
    if (until > this.timerPolicy.keepAliveMs) return 0;
    // Past due: give the fire a little time to arrive before looking again.
    return Math.max(until, 0) + Math.min(this.idlePoolSleepMs, 60_000);
  }

  /** Close an idle conversation's process; its next turn resumes the saved session. */
  async releaseIdle(state) {
    const { driver, session } = state;
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    state.driver = null;
    state.session = null;
    state.hasSession = false;
    state.closing = Promise.resolve(driver?.close?.(session)).catch(() => {});
    await state.closing;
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
    // A turn Claude already runs needs no new session: only a slot.
    if (options.adopt) { await this.acquireSlot(options); return true; }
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
              void this.bestEffort("memory notice", () => this.onMemoryWait?.(scope, batch, { own: reason.endsWith(OWN_LIMIT) }));
            }
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, this.memoryWait.pollMs);
              wait.wake = () => { clearTimeout(timer); resolve(); };
            });
            continue;
          }
        }
        const asked = this.clock();
        await this.acquireSlot(options);
        // After a long wait for the slot, the memory may be gone again.
        admitted = !wait?.cancelled && (!state.opening || this.closed || this.clock() - asked < this.memoryWait.pollMs);
        if (admitted) return true;
        this.releaseSlot(options);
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
    // At its own limit, waiting helps less: its other chats hold that memory, and the computer has some.
    const { maxMs, ownMaxMs } = this.memoryWait;
    if (waited >= (reason.endsWith(OWN_LIMIT) ? Math.min(ownMaxMs, maxMs) : maxMs) && now - this.forcedAt >= this.memoryWait.spacingMs) {
      this.forcedAt = now;
      this.log.warn?.(`${state.key}: still low on memory (${reason}) after ${Math.round(waited / 1000)}s; starting its session anyway`);
      return "";
    }
    state.opening = false;
    return reason;
  }

  startMemoryWait(state, reason, options) {
    const wait = { turnId: options.turnId, since: this.clock(), reason, cancelled: false, told: false, wake: null };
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

  /** With every slot taken, the owner's message in their DM (`ownerDm`) gets the spare one (EventQueue.spare). */
  async acquireSlot(turn = {}) {
    if (this.running < this.maxConcurrent) { this.running++; return; }
    if (turn.ownerDm === true && !this.spare) { this.spare = turn; return; }
    await new Promise((resolve) => this.slotWaiters.push(resolve));
    this.running++;
  }

  releaseSlot(turn = {}) {
    if (this.spare === turn) { this.spare = null; return; }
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
    if (typeof scope === "object" && scope) state.scope = scope;
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    state.pendingTurns++;
    // `stop` is this turn's alone: aborted by a Stop, checked before its prompt reaches the driver.
    const turn = { turnId: options.turnId ?? randomUUID(), stop: new AbortController() };
    state.waiting.add(turn);
    const task = state.tail.catch(() => {}).then(() => this.executeTurn(state, scope, batch, options, turn));
    state.tail = task.catch(() => {});
    return task.finally(() => {
      state.waiting.delete(turn);
      state.pendingTurns = Math.max(0, state.pendingTurns - 1);
      this.scheduleIdleRelease(state);
      // What changed during the turn waited for its end.
      if (state.driver?.outdated) void this.checkClaude();
    });
  }

  async ensureSession(state, scope, { fresh = false, consumeForceFresh = true, retried = false, target: override = "", model: modelOverride, resumeSessionId: resumeOverride = "" } = {}) {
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
      // That session's Claude timers end with its process (a later resume would restore its crons, but nothing resumes it now).
      this.forgetTimers(state, fresh ? "new session" : "runtime switch");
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
      // Reopening a session for its Claude timers: only Claude can resume it (the chat may have moved runtime since).
      if (resumeOverride && driver?.id !== "claude") throw new Error(`this chat runs on ${target || "another runtime"} now`);
      options = { ...(await this.sessionOptions(scope, state, { fresh, target, driver, ...(modelOverride !== undefined ? { model: modelOverride } : {}) })), ...(selected?.options ?? {}), ...(resumeOverride ? { resumeSessionId: resumeOverride } : {}), scopeKey: state.key, ...this.sessionHooks(state) };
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

  async executeTurn(state, scope, batch, options, turn) {
    if (!await this.admit(state, scope, batch, options)) {
      const ended = this.memoryCheck ? { stopReason: "cancelled" } : { stopReason: "error", error: SHUTTING_DOWN };
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, turnId: options.turnId, ...ended }));
      return { ...ended, turnId: options.turnId };
    }
    if (this.closed) {
      state.opening = false;
      this.releaseSlot(options);
      return { stopReason: "error", error: SHUTTING_DOWN, turnId: options.turnId };
    }
    const key = state.key;
    const { turnId } = turn;
    const stop = turn.stop.signal;
    const startedAtMs = this.clock();
    const startedAt = new Date(startedAtMs).toISOString();
    const context = { channelId: scope?.channelId, sessionId: state.sessionId, turnId, startedAt };
    const mark = this.ownPosts?.begin(key, batch?.events, options.adopt?.mark);
    let result = { stopReason: "error" };
    let error = null;
    let session;
    let stopHeartbeat = () => {};
    try {
      // A `fresh/<key>` marker is consumed only here, when a turn really starts:
      // ignored or still-queued messages must leave it in place.
      // Wake turns leave it for the next conversational turn.
      let markerFresh = false;
      if (options.wake !== true && !options.adopt) {
        try { markerFresh = await consumeFreshMarker({ key }, this.freshDir); }
        catch (markerError) { this.log.warn?.(`fresh marker: ${markerError.message}`); }
      }
      const fresh = markerFresh || scope?.fresh === true || batch?.fresh === true || options.fresh === true;
      try {
        // An adopted turn (Claude started it: a timer fired) runs in the session that started it, whatever the chat's settings say now.
        session = options.adopt
          ? state.session
          : await this.ensureSession(state, scope, { fresh, consumeForceFresh: options.wake !== true, ...(options.target ? { target: options.target } : {}), ...(options.targetModel !== undefined ? { model: options.targetModel } : {}) });
      } catch (openError) {
        openError.openFailed = true;
        throw openError;
      } finally {
        if (state.opening) state.openedAt = this.clock();
        state.opening = false;
      }
      context.sessionId = options.adopt?.sessionId || state.sessionId;
      if (options.picks && !options.adopt) {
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
      // A wake (timer, Attention, orchestrator result) has no events: it moves the chat's origin
      // off the last message, to the events a watch observed when the wake names them.
      const events = Array.isArray(batch?.events) ? batch.events : [];
      if (this.agentDir && (events.length || options.wake === true)) {
        // Work of an earlier turn that came back, or was stopped, goes on with that turn.
        const continues = Boolean(options.adopt ? !options.adopt.timer : batch?.timerFire?.workStopped);
        const wake = !events.length ? { observed: batch?.wake?.observed ?? [], continues, jobEnded: isTaskResult(String(batch?.wake?.id ?? "")) } : null;
        await recordTurnAuthor(this.agentDir, state.key, events, this.agentPubkey, this.clock(), this.ownerPubkey, wake, isDmChannel(batch?.channelInfo ?? {}));
      }
      const active = { turnId, stop: turn.stop, driver: state.driver, session, wake: options.wake === true, compacting: false, route: options.route ?? "", startedAt: startedAtMs };
      state.active = active;
      state.waiting.delete(turn);
      const steps = this.trackSteps(scope, turnId);
      stopHeartbeat = this.startTurnHeartbeat(scope?.channelId, context, steps);
      await this.bestEffort("host turn start", () => this.notifyHost("_acp_turn_start", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, model: state.model, effort: state.effort, turnId, startedAt }));
      const triggers = {
        triggeringEventIds: (Array.isArray(batch?.events) ? batch.events : []).map((event) => event?.id),
        // Only a real thread (the request replies under a root). A top-level
        // request also gets a thread-scoped session rooted at itself, but its
        // outcome belongs under it in the channel, not inside a thread.
        threadRootEventId: threadRoot(batch?.events?.[0]),
        // The thread it runs in, as its prompt's <context> names it (prompt/format.mjs): "" at the top level.
        placeRoot: turnRoot({ ...batch, scope }),
      };
      await this.bestEffort("activity turnStarted", () => this.activity?.turnStarted?.(context, triggers));
      const text = options.adopt
        ? adoptedPromptText(options.adopt)
        : typeof this.promptBuilder === "function"
          ? await this.promptBuilder(batch, { scope, session, sessionId: state.sessionId, firstTurn: state.firstTurn, options, driver: state.driver, target: state.target })
          : Array.isArray(batch?.blocks) ? batch.blocks.join("\n") : String(batch?.prompt ?? batch?.content ?? "");
      await this.bestEffort("activity promptWrite", () => this.activity?.promptWrite?.(text, context, turnId));
      let emittedMessage = false;
      /** Each tool call's kind, so a later update's description is checked against it. */
      const toolKinds = new Map();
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
          const toolCallId = event.id ?? randomUUID();
          const kind = event.kind ?? "execute";
          toolKinds.set(toolCallId, kind);
          steps.open({ id: toolCallId, kind, status: event.status ?? "in_progress", description: toolDescription(kind, event.input) });
          publishUpdate({ sessionUpdate: "tool_call", toolCallId, title: event.title ?? event.name ?? "tool", status: event.status ?? "in_progress", kind, ...toolDescriptionMeta(kind, event.input) });
        } else if (event?.type === "tool_update") {
          // ACP adapters often send the full rawInput only on the first update.
          const kind = event.kind ?? toolKinds.get(event.id);
          steps.update({ id: event.id, kind, status: event.status, description: toolDescription(kind, event.input) });
          publishUpdate({ sessionUpdate: "tool_call_update", toolCallId: event.id, title: event.title, status: event.status, kind: event.kind, ...toolDescriptionMeta(kind, event.input) });
        } else if (event?.type === "tool_result") {
          steps.close(event.id ?? event.tool_use_id);
          publishUpdate({ sessionUpdate: "tool_call_update", toolCallId: event.id ?? event.tool_use_id, status: event.is_error ? "failed" : "completed" });
        }
        if (this.runtimeTimers && (event?.type === "tool_start" || event?.type === "tool_result")) {
          const timerSession = options.adopt?.sessionId || session?.sessionId || state.sessionId;
          try { this.runtimeTimers.observe(state.key, timerSession, event, state.scope ?? scope); } catch (error) { this.log.warn?.(`runtime timers: ${error.message}`); }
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
      // Stopped while its prompt was being built: the driver had nothing to interrupt, so never start it.
      // (An adopted turn is running already: the driver was interrupted, and it ends as stopped.)
      const stoppedEarly = stop.aborted;
      if (stoppedEarly && !options.adopt) result = { stopReason: "cancelled", text: "", undelivered: true };
      else result = options.adopt
        ? { ...(await options.adopt.attach({ onEvent: emit, shouldYield: options.shouldYield })), sessionId: options.adopt.sessionId }
        : await state.driver.prompt(session, [text], { turnId, steerOf: options.steerOf, signal: stop, onEvent: emit, onResumeMiss, shouldYield: options.shouldYield });
      // The model is done: the chat stops showing it as working (the reply fallback may still post).
      active.settled = true;
      stopHeartbeat();
      if (stoppedEarly) result = { ...result, stopReason: "cancelled", error: undefined };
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
          options.onLimit?.();
        }
      }
      // A driver may replace its session mid-turn (Claude resume-miss → new session): follow it.
      if (!options.adopt && result.sessionId && result.sessionId !== state.sessionId) {
        const previousSessionId = state.sessionId;
        // The session Claude could not resume took its cron jobs with it.
        if (this.runtimeTimers && previousSessionId) this.dropTimers(state.key, previousSessionId, "session not resumed");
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
        ? await this.replyFallback({ scope, batch, session, result, startedAtMs, mark }).catch((fallbackError) => { this.log.warn?.(`reply fallback: ${fallbackError.message}`); return false; })
        : false;
      // The session has seen the chat up to this turn's start (a switch back is given what came after).
      // Only for a turn the model really took in: an errored one may never have reached it.
      if (this.agentDir && state.sessionId && !result.undelivered && (stopReason === "end_turn" || stopReason === "cancelled")) {
        await this.bestEffort("session last turn", () => touchSessionChat(this.agentDir, state.sessionId, startedAtMs));
      }
      // A turn stopped before its prompt leaves the session as it was: the next one still opens it.
      if (!result.undelivered) state.firstTurn = false;
      else if (result.resumeMiss) state.firstTurn = true;
      state.lastUsed = this.clock();
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, model: state.model, effort: state.effort, turnId, stopReason, error: result.error, ...(result.restarted ? { restarted: true } : {}), ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}), ...(result.limit ? { usageLimited: true, limit: result.limit } : {}), finalText: result.text, fallbackPosted: Boolean(fallbackPosted) }));
      return { ...result, turnId, fallbackPosted: Boolean(fallbackPosted), hadTool: Boolean(result.hadTool), ...(stop.aborted ? { stopRequested: true } : {}) };
    } catch (cause) {
      error = cause;
      await this.bestEffort("activity result", () => this.activity?.result?.({ error: cause.message }, context));
      await this.bestEffort("host turn done", () => this.notifyHost("_acp_turn_done", { channel: scope?.channelId, root: scope?.root, runtime: state.runtime, turnId, stopReason: "error", error: cause.message }));
      return { stopReason: "error", error: cause.message, turnId, ...(cause?.openFailed ? { openFailed: true } : {}), ...(stop.aborted ? { stopRequested: true } : {}) };
    } finally {
      stopHeartbeat();
      if (state.active?.turnId === turnId) state.active = null;
      this.ownPosts?.end(key);
      state.lastUsed = this.clock();
      const finishError = error ? error.message : (result.stopReason === "error" ? (result.error ?? "turn error") : undefined);
      await this.bestEffort("activity finish", () => this.activity?.finish?.({ turnId, channelId: scope?.channelId, sessionId: state.sessionId, startedAt, ...(finishError ? { error: finishError } : {}) }));
      this.releaseSlot(options);
    }
  }

  /**
   * Keep Buzz showing the agent as working for as long as its turn runs. Buzz
   * counts a typing event (kind 20002) as working for only 8 s and a telemetry
   * frame for 30 s, so one of each at turn start goes stale during a long tool
   * call. Typing is re-sent every `typingHeartbeatMs` (in the turn's channel;
   * the relay client drops it under noTyping) and a `turn_liveness` frame every
   * `livenessHeartbeatMs`, with the turn's unfinished steps. One timer per turn;
   * the returned stop is idempotent.
   */
  startTurnHeartbeat(channelId, context, steps) {
    const typing = () => { void this.bestEffort("typing", () => this.relay?.publishTyping?.(channelId)); };
    const liveness = () => {
      void this.bestEffort("activity liveness", () => this.activity?.liveness?.(context, steps.unfinished()));
      steps.report({ again: true });
    };
    typing();
    const every = Number(this.typingHeartbeatMs);
    if (!(every > 0)) return () => steps.stop();
    const livenessTicks = Number(this.livenessHeartbeatMs) > 0 ? Math.max(1, Math.round(this.livenessHeartbeatMs / every)) : 0;
    let ticks = 0;
    let stopped = false;
    const handle = setInterval(() => {
      if (stopped) return;
      ticks++;
      typing();
      if (livenessTicks && ticks % livenessTicks === 0) liveness();
    }, every);
    handle.unref?.();
    return () => {
      if (stopped) return;
      stopped = true;
      clearInterval(handle);
      steps.stop();
    };
  }

  /**
   * A turn's unfinished tool calls, as { id, kind, status, description } only.
   * Their short label goes to buzz-host as `_acp_turn_step` (a worker's step
   * under "Tasks it handed out"): when it changes, at most every
   * STEP_REPORT_MS, and again with each liveness frame, since buzz-host keeps
   * it in memory only and may have restarted.
   */
  trackSteps(scope, turnId) {
    const open = new Map();
    let latest = null; // the last step started, kept when it is done
    let sent = null;
    let sentAt = -Infinity;
    let timer = null;
    let stopped = false;
    const send = () => {
      timer = null;
      if (stopped || !latest) return;
      sent = latest;
      sentAt = this.clock();
      void this.bestEffort("host turn step", () => this.notifyHost("_acp_turn_step", { channel: scope?.channelId, root: scope?.root, turnId, ...latest }));
    };
    const report = ({ again = false } = {}) => {
      if (stopped || timer || !latest || (again ? !open.size : latest === sent)) return;
      timer = setTimeout(send, Math.max(0, sentAt + STEP_REPORT_MS - this.clock()));
      timer.unref?.();
    };
    const changed = (startedAt) => {
      const title = stepLabel([...open.values()]);
      if (!title || (title === latest?.title && startedAt === undefined)) return;
      latest = { title, at: startedAt ?? latest?.at ?? this.clock() };
      report();
    };
    // Any other status ends the step, as in Buzz (an agent may say "cancelled").
    const done = (status) => Boolean(status) && status !== "pending" && status !== "in_progress";
    const close = (id) => { if (open.delete(id)) changed(); };
    return {
      open: (step) => {
        if (done(step.status)) return close(step.id);
        open.set(step.id, step);
        changed(this.clock());
      },
      update: ({ id, ...fields }) => {
        const step = open.get(id);
        if (!step) return;
        if (done(fields.status)) return close(id);
        open.set(id, { ...step, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)) });
        changed();
      },
      close,
      unfinished: () => [...open.values()].slice(-OPEN_STEPS_RESENT),
      report,
      stop: () => { stopped = true; clearTimeout(timer); },
    };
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
   *
   * With `turnId` (the id in the turn's activity frames), only that turn is
   * interrupted; when it isn't the one running, nothing is stopped and the
   * answer is `reason: "turn-changed"`. Keep this synchronous: no other turn
   * can start between the check and the interrupt.
   *
   * The turn is also marked as stopped: a driver has nothing to interrupt
   * until the prompt reaches it, so the turn ends there instead of running.
   */
  cancel(key, { inChannel = false, turnId } = {}) {
    const targets = inChannel ? [...this.scopes].filter(([k]) => inChannelScope(k, key)).map(([, state]) => state) : [this.scopes.get(key)].filter(Boolean);
    let cancelled = false;
    for (const state of targets) {
      if (turnId !== undefined) {
        const waiting = [...state.waiting].find((turn) => turn.turnId === turnId);
        if (waiting) {
          // Not started yet (a backup attempt opening its session): it ends before its prompt.
          cancelled = true;
          waiting.stop.abort();
          if (state.memoryWait?.turnId === turnId) this.cancelMemoryWait(state.memoryWait);
          continue;
        }
        // A settled turn is over for the model: its session may already be on another one (a Claude timer).
        if (state.active?.turnId !== turnId || state.active.settled) continue;
      }
      if (state.memoryWait) {
        cancelled = true;
        this.cancelMemoryWait(state.memoryWait);
      }
      if (!state.active) {
        // Its turn is still opening the session: it ends before its prompt.
        const [opening] = turnId === undefined ? state.waiting : [];
        if (opening) { cancelled = true; opening.stop.abort(); }
        continue;
      }
      cancelled = true;
      state.active.stop?.abort();
      // Named, so a driver whose session is on other work (a Claude timer's turn) leaves that alone.
      void state.driver?.interrupt?.(state.session, turnId === undefined ? {} : { turnId }).catch?.((error) => this.log.warn?.(`cancel: ${error.message}`));
    }
    return turnId !== undefined && !cancelled ? { cancelled, reason: "turn-changed" } : { cancelled };
  }

  /** The conversation in `channel` whose turn `turnId` is running or about to start ("" = none there). */
  keyOfTurn(channel, turnId) {
    for (const [key, state] of this.scopes) {
      if (!inChannelScope(key, channel)) continue;
      if ((state.active?.turnId === turnId && !state.active.settled) || [...state.waiting].some((turn) => turn.turnId === turnId)) return key;
    }
    return "";
  }

  async newSession(key) {
    const state = this.state(key);
    if (state.active || state.pendingTurns > 0) return { error: "Wait for the turn to finish before starting a new session." };
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    this.forgetTimers(state, "new session");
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
    // A one-off session's timers have no chat to come back to.
    this.forgetTimers(state, "one-off session");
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

  // ---------- Claude turned off or on, its key or sign-in changed ----------

  /**
   * Look at both, and let go of every idle Claude process that may not go on:
   * it would run its timers, on the key it started with. The next message
   * resumes the session; its timers are kept (armTimers). A running turn ends
   * first. `signIn`: the owner signed in again, which only buzz-host can tell.
   */
  async checkClaude({ signIn = false } = {}) {
    if (this.closed) return;
    if (this.claudeState) {
      const now = await this.bestEffort("claude state", () => this.claudeState());
      if (this.closed) return;
      if (now) this.setClaudeOff(now);
    }
    await Promise.all([...this.scopes.values()].map(async (state) => {
      const { driver, session } = state;
      if (!session) return state.closing; // another check may be closing it right now
      if (!driver?.outdated) return;
      if (signIn) driver.signInChanged?.(session);
      if (!this.claudeOff && !await this.bestEffort("claude key", () => driver.outdated(session))) return;
      if (state.session !== session) return state.closing;
      if (state.active || state.pendingTurns > 0) return;
      this.log.log?.(`${state.key}: closing its Claude process (${this.claudeOff ? "Claude is turned off" : "its key or sign-in changed"})`);
      const working = !this.claudeOff && driver.isActive?.(session) === true;
      await this.releaseIdle(state);
      if (working) this.tellWorkStopped(state);
    }));
  }

  /** Background work ended with a process whose key or sign-in changed: its chat would wait for it forever. */
  tellWorkStopped({ key, scope }) {
    if (scope?.channelId) this.runDelivered(key, scope, { workStopped: true, delivered: true });
  }

  setClaudeOff({ off, offPeriods }) {
    const before = this.claudeOff;
    this.claudeOff = off;
    const first = this.runtimeTimers?.offPeriods === null;
    if (this.runtimeTimers) this.runtimeTimers.offPeriods = offPeriods;
    if (off) for (const sessionId of [...this.alarms.keys()]) this.clearAlarms(sessionId);
    else if (before || (first && this.runtimeTimers.loaded)) this.armAllTimers();
  }

  watchClaude() {
    if (!this.claudeState || this.claudePoll || !(this.claudePollMs > 0)) return;
    this.claudePoll = setInterval(() => {
      if (this.claudeOff || this.runtimeTimers?.count() || [...this.scopes.values()].some((state) => state.session && state.driver?.outdated)) void this.checkClaude();
    }, this.claudePollMs);
    this.claudePoll.unref?.();
  }

  // ---------- Claude's own timers (runtime-timers.mjs) ----------

  /** Per-session callbacks a driver may call (Claude's): autonomous turns, process lifetime, the timer guard. */
  sessionHooks(state) {
    if (!this.runtimeTimers && !this.onAutonomousTurn) return {};
    return {
      onAutonomousTurn: (auto) => this.adoptAutonomous(state, auto),
      onProcessStart: (info) => this.processStarted(state, info),
      onProcessExit: (info) => this.processExited(state, info),
      onWorkStopped: () => this.tellWorkStopped(state),
      onTimerInTurn: ({ sessionId, source, scheduledFor }) => this.runtimeTimers?.fired(state.key, sessionId, { source, scheduledFor, at: this.clock() }),
      ...(typeof this.timerGuard === "function" ? { timerGuard: (tool, input, info = {}) => this.timerGuard(tool, input, { ...info, scopeKey: state.key }) } : {}),
    };
  }

  /**
   * Claude started a turn by itself in `state`'s session: a timer fired (its
   * ledger entry moves on) or background work came back while idle. It runs
   * as a wake turn of this conversation, so its reply, activity and usage
   * reach the chat that set the timer.
   */
  adoptAutonomous(state, auto) {
    // It runs already, and may post before its turn here begins.
    auto.mark = this.ownPosts?.here();
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
    if (!this.claudeState || !state.driver?.outdated) return this.runAutonomous(state, auto);
    void this.vetAutonomous(state, auto).catch((error) => {
      this.log.warn?.(`${state.key}: autonomous turn: ${error.message}`);
      void auto.attach({});
    });
  }

  /** Claude was turned off, or its key changed, a moment before this turn: stop it, let the process go, and keep its timer. */
  async vetAutonomous(state, auto) {
    const { driver, session } = state;
    let stopped = false;
    state.pendingTurns++; // nothing else releases or replaces this session meanwhile
    try {
      await this.checkClaude();
      stopped = this.claudeOff || await driver.outdated(session);
      if (stopped) {
        this.log.log?.(`${state.key}: Claude started a turn by itself, but ${this.claudeOff ? "it is turned off" : "its key or sign-in changed"}; stopping that turn`);
        const settled = Promise.resolve(auto.attach({}));
        await this.bestEffort("stopping Claude's own turn", () => driver.interrupt(session, { turnId: auto.id }));
        await settled;
      }
    } finally {
      state.pendingTurns = Math.max(0, state.pendingTurns - 1);
    }
    if (!stopped) return this.runAutonomous(state, auto);
    // Off: the ledger still has it, for when Claude is on again. A new key: this run is delivered on a new process.
    const entry = this.claudeOff ? null : this.runtimeTimers?.fired(state.key, auto.sessionId, { source: auto.source, scheduledFor: auto.scheduledFor, at: this.clock() });
    // Not a timer's turn: background work came back with it.
    let workStopped = !this.claudeOff && !TIMER_TOOL_OF_SOURCE[auto.source];
    if (state.session === session && !state.active && !state.pendingTurns) {
      workStopped ||= !this.claudeOff && driver.isActive?.(session) === true;
      await this.releaseIdle(state);
    }
    if (workStopped) this.tellWorkStopped(state);
    if (entry) this.deliver(state.key, state.scope ?? entry.scope ?? { key: state.key }, { ...entry, nextFireAt: auto.scheduledFor ?? auto.startedAt });
  }

  runAutonomous(state, auto) {
    const entry = this.runtimeTimers?.fired(state.key, auto.sessionId, { source: auto.source, scheduledFor: auto.scheduledFor, at: this.clock() }) ?? null;
    // A timer the owner cancelled that Claude still held: stop its turn, run nothing.
    const cancelled = entry ? null : this.runtimeTimers?.suppressed?.(state.key, auto.sessionId, { source: auto.source, scheduledFor: auto.scheduledFor, at: this.clock() }) ?? null;
    if (cancelled) {
      this.log.log?.(`${state.key}: Claude fired ${cancelled.kind === "wakeup" ? "a ScheduleWakeup" : `cron job ${cancelled.id}`} the owner cancelled; stopping that turn`);
      const settled = Promise.resolve(auto.attach({}));
      void Promise.resolve(state.driver?.interrupt?.(state.session)).catch((error) => this.log.warn?.(`${state.key}: stopping a cancelled timer's turn: ${error.message}`));
      void settled.catch(() => {}).finally(() => { if (!state.active) this.scheduleIdleRelease(state); });
      return;
    }
    if (entry?.kind === "wakeup") this.clearAlarms(auto.sessionId, "wakeup");
    const tool = entry?.tool || TIMER_TOOL_OF_SOURCE[auto.source] || "";
    auto.timer = tool ? { source: auto.source, tool, id: entry?.id ?? "", prompt: entry?.prompt ?? "" } : null;
    const scope = state.scope ?? entry?.scope ?? { key: state.key };
    this.log.log?.(`${state.key}: ${tool ? `Claude ${tool} timer fired` : "Claude continued by itself"}${entry ? "" : tool ? " (not in the ledger)" : ""}; running it as a wake turn`);
    const run = typeof this.onAutonomousTurn === "function"
      ? this.onAutonomousTurn(scope, auto)
      : this.runTurn(scope, { events: [], timerFire: auto.timer }, { wake: true, adopt: auto, turnId: auto.id });
    Promise.resolve(run).catch((error) => {
      this.log.warn?.(`${state.key}: autonomous turn: ${error.message}`);
      void auto.attach({});
    });
  }

  processStarted(state, { sessionId, resumed } = {}) {
    if (!sessionId) return;
    this.liveSessions.add(sessionId);
    // A resumed process restored the session's cron jobs: no reopen needed. A lost wakeup stays armed.
    if (resumed) this.clearAlarms(sessionId, "reopen");
    if (this.runtimeTimers?.markMissed(state.key, sessionId, this.timerPolicy.missedGraceMs)) this.armTimers(state.key, sessionId);
  }

  processExited(state, { sessionId } = {}) {
    if (!sessionId) return;
    this.liveSessions.delete(sessionId);
    if (!this.runtimeTimers || !this.runtimeTimers.forSession(state.key, sessionId).length) return;
    // Its ScheduleWakeup died with it; its cron jobs come back when the session is resumed.
    this.runtimeTimers.markWakeupLost(state.key, sessionId);
    if (this.closed || this.stopping) return; // re-armed from the ledger when the runner starts again
    this.armTimers(state.key, sessionId);
  }

  clearAlarms(sessionId, which = "") {
    const alarms = this.alarms.get(sessionId);
    if (!alarms) return;
    for (const name of which ? [which] : ["reopen", "wakeup"]) {
      alarms[name]?.clear();
      delete alarms[name];
    }
    if (!alarms.reopen && !alarms.wakeup) this.alarms.delete(sessionId);
  }

  /** A session with no live process: reopen it before its next cron run, and deliver a lost wakeup when it is due. */
  armTimers(key, sessionId) {
    if (!this.runtimeTimers || this.closed) return;
    this.clearAlarms(sessionId);
    if (this.claudeOff) return; // armed again when it is on
    const now = this.clock();
    const alarms = {};
    const cronNext = this.runtimeTimers.nextFire(key, sessionId, "cron");
    if (cronNext !== null && !this.liveSessions.has(sessionId)) {
      alarms.reopen = this.setTimer(cronNext - this.timerPolicy.reopenLeadMs - now, () => {
        this.clearAlarms(sessionId, "reopen");
        void this.reopenForTimers(key, sessionId).catch((error) => this.log.warn?.(`${key}: reopen for Claude timers: ${error.message}`));
      });
    }
    const [wakeup] = this.runtimeTimers.undelivered(key, sessionId);
    if (wakeup) {
      alarms.wakeup = this.setTimer(Math.max(wakeup.nextFireAt, wakeup.notBefore ?? -Infinity, this.runtimeTimers.dueWhileOff(wakeup.nextFireAt) ? this.nextMissedAt : -Infinity) - now, () => {
        this.clearAlarms(sessionId, "wakeup");
        void this.deliverLostWakeup(key, sessionId).catch((error) => this.log.warn?.(`${key}: lost wakeup: ${error.message}`));
      });
    }
    if (alarms.reopen || alarms.wakeup) this.alarms.set(sessionId, alarms);
  }

  /** Resume a released session shortly before its next cron run: Claude restores its jobs and fires them itself. */
  async reopenForTimers(key, sessionId) {
    if (this.claudeState) await this.checkClaude();
    // Not known yet whether it is off: armed again once it is.
    if (this.claudeOff || this.closed || this.runtimeTimers?.offPeriods === null || this.liveSessions.has(sessionId) || !this.runtimeTimers?.nextFire(key, sessionId, "cron")) return;
    const record = this.runtimeTimers.sessions().find((entry) => entry.scopeKey === key && entry.sessionId === sessionId);
    const state = this.state(key);
    state.scope ??= record?.scope ?? { key };
    const scope = state.scope;
    if (state.forceFresh) { this.dropTimers(key, sessionId, "a new session was asked for"); return; }
    if (state.session && state.sessionId !== sessionId) { this.dropTimers(key, sessionId, "the chat is on another session now"); return; }
    if (state.session) return;
    state.pendingTurns++;
    const task = state.tail.catch(() => {}).then(async () => {
      if (state.session || this.closed) return;
      if (!await this.admit(state, scope, { events: [] }, {})) return;
      try {
        await this.ensureSession(state, scope, { consumeForceFresh: false, resumeSessionId: sessionId });
      } catch (error) {
        // Turned off just now: its timers wait for Claude to be on again.
        if (error.message === CLAUDE_OFF_MESSAGE) this.claudeOff = true;
        else {
          this.log.warn?.(`${key}: can't reopen session ${sessionId.slice(0, 8)} for its Claude timers: ${error.message}`);
          this.runtimeTimers.reopenFailed(key, sessionId, this.clock() + this.timerPolicy.reopenLeadMs, this.timerPolicy.missedGraceMs);
          this.armTimers(key, sessionId);
        }
        return;
      } finally {
        if (state.opening) state.openedAt = this.clock();
        state.opening = false;
        this.releaseSlot();
      }
      if (state.sessionId !== sessionId) this.dropTimers(key, sessionId, "the session could not be resumed");
      else this.log.log?.(`${key}: resumed session ${sessionId.slice(0, 8)} for its Claude timers`);
    });
    state.tail = task.catch(() => {});
    try { await task; } finally {
      state.pendingTurns = Math.max(0, state.pendingTurns - 1);
      this.scheduleIdleRelease(state);
    }
  }

  /** A timer Claude can't fire any more (`undelivered()`): Buzz delivers its prompt as a wake turn of the chat that set it. */
  async deliverLostWakeup(key, sessionId) {
    if (this.claudeState) await this.checkClaude();
    if (this.claudeOff || this.closed || this.runtimeTimers?.offPeriods === null) return;
    const [entry] = this.runtimeTimers?.undelivered(key, sessionId) ?? [];
    if (!entry) return;
    if (entry.notBefore && this.liveSessions.has(sessionId) && this.scopes.get(key)?.active) {
      // It came due while its process started, which may hold it after all: Claude fires it once this turn ends.
      entry.notBefore = this.clock() + this.timerPolicy.missedGraceMs;
      return this.armTimers(key, sessionId);
    }
    if (this.runtimeTimers.dueWhileOff(entry.nextFireAt)) {
      // One at a time: many can have come due while Claude was off.
      if (this.clock() < this.nextMissedAt) return this.armTimers(key, sessionId);
      this.nextMissedAt = this.clock() + this.timerPolicy.missedSpacingMs;
    }
    const record = this.runtimeTimers.sessions().find((item) => item.scopeKey === key && item.sessionId === sessionId);
    this.runtimeTimers.remove(key, sessionId, entry.id);
    if (this.runtimeTimers.forSession(key, sessionId).length) this.armTimers(key, sessionId);
    this.deliver(key, this.scopes.get(key)?.scope ?? record?.scope ?? { key }, entry);
  }

  deliver(key, scope, entry) {
    if (!scope.channelId) { this.log.warn?.(`${key}: a lost ${entry.tool} has no chat to go to; dropped`); return; }
    const fire = { source: entry.kind === "wakeup" ? "loop_wakeup" : "schedule_wakeup", tool: entry.tool, id: entry.id, prompt: entry.prompt ?? "", delivered: true, setAt: entry.createdAt, dueAt: entry.nextFireAt, ...(this.runtimeTimers.dueWhileOff(entry.nextFireAt) ? { whileOff: true } : {}) };
    this.log.log?.(`${key}: delivering a ${entry.tool} Claude can't fire any more`);
    this.runDelivered(key, scope, fire);
  }

  runDelivered(key, scope, fire) {
    const run = typeof this.onLostWakeup === "function"
      ? this.onLostWakeup(scope, fire)
      : this.runTurn(scope, { events: [], prompt: lostWakeupPrompt(fire), wakePrompt: lostWakeupPrompt(fire), timerFire: fire }, { wake: true });
    Promise.resolve(run).catch((error) => this.log.warn?.(`${key}: lost wakeup: ${error.message}`));
  }

  /**
   * The owner cancelled one timer (control op `timer_cancel`). It leaves the
   * ledger at once; alarms are re-armed without it (no reopen or lost-wakeup
   * delivery for it), and a fire from a process that still holds it is stopped
   * (adoptAutonomous). Returns {cancelled, timer?, live}.
   */
  cancelTimer(key, sessionId, id) {
    if (!this.runtimeTimers) return { cancelled: false };
    const timer = this.runtimeTimers.cancel(key, sessionId, id, this.clock());
    if (!timer) return { cancelled: false };
    this.clearAlarms(sessionId);
    if (this.runtimeTimers.forSession(key, sessionId).length) this.armTimers(key, sessionId);
    this.log.log?.(`${key}: the owner cancelled Claude ${timer.tool} ${timer.id} of session ${String(sessionId).slice(0, 8)}`);
    return { cancelled: true, timer, live: this.liveSessions.has(sessionId) };
  }

  forgetTimers(state, reason) {
    if (this.runtimeTimers && state?.sessionId) this.dropTimers(state.key, state.sessionId, reason);
  }

  dropTimers(key, sessionId, reason) {
    this.clearAlarms(sessionId);
    this.runtimeTimers?.dropSession(key, sessionId, reason);
  }

  /** Runner start: load the ledger and re-arm every session's timers (no process holds any yet). */
  async startTimers() {
    this.watchClaude();
    if (!this.runtimeTimers) return;
    // First: whether Claude was off decides what is late and what is only waiting.
    await this.checkClaude();
    await this.runtimeTimers.load();
    this.armAllTimers();
    this.runtimeTimers.changed();
  }

  armAllTimers() {
    if (!this.runtimeTimers) return;
    this.runtimeTimers.prune(this.clock(), this.liveSessions);
    for (const { scopeKey, sessionId, scope } of this.runtimeTimers.sessions()) {
      const state = this.state(scopeKey);
      state.scope ??= scope;
      this.armTimers(scopeKey, sessionId);
    }
  }

  async close() {
    // First: turns still queued behind a slot or a scope's tail must not open new children.
    this.closed = true;
    this.stopMemoryWaits();
    clearInterval(this.claudePoll);
    for (const sessionId of [...this.alarms.keys()]) this.clearAlarms(sessionId);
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
