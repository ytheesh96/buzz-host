// One `claude` process = one driver session, driven over stream-json.
// Owns the child (spawn, framing, stderr ring, graceful shutdown with
// SIGTERM → SIGKILL fallback, exit reaping) and the turn state machine
// (Buzz 1.0 `claude.ts` semantics: a `pending` counter so steered messages
// settle with their turn on one `idle`, interrupt per work lifetime, `/compact`
// as a user message, every CLI request answered).
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  LineFramer,
  STDERR_LIMIT,
  LIMIT_ERROR_CODE,
  AUTH_ERROR_CODE,
  addUsage,
  answerHostRequest,
  controlRequest,
  detectLimit,
  authFailureMessage,
  isAuthFailure,
  isLimitRefusal,
  normalizeEffort,
  normalizeModel,
  turnEventsOf,
  usageOfResult,
  userMessage,
} from "./protocol.mjs";

export const DEFAULT_INIT_TIMEOUT_MS = 60_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_KILL_GRACE_MS = 3_000;
/** Upstream buzz-acp defaults: idle 1500s (above the 1200s max shell timeout), hard 7200s. */
export const DEFAULT_IDLE_TIMEOUT_MS = 1_500_000;
export const DEFAULT_HARD_TIMEOUT_MS = 7_200_000;
export const COMPACT_TIMEOUT_MS = 900_000;
/** A steer is delivered only when the CLI acknowledges its UUID; an unacknowledged write times out for requeue. */
const STEER_ACK_MS = 2_000;
/** The PreToolUse hook that vets timers (guest caps), registered at `initialize`. */
export const TIMER_GUARD_HOOK = "bh_timer_guard";
export const TIMER_GUARD_MATCHER = "CronCreate|ScheduleWakeup";
/** Events an autonomous turn holds until something attaches to it. */
const AUTONOMOUS_BUFFER = 5_000;

export class ClaudeExitError extends Error {
  constructor(message, { code = null, signal = null, stderr = "" } = {}) {
    super(message);
    this.name = "ClaudeExitError";
    this.code = code;
    this.signal = signal;
    this.stderr = stderr;
    this.resumeMiss = /no conversation found/i.test(stderr) || /no conversation found/i.test(message);
  }
}

function lastLine(text) {
  return String(text ?? "").trim().split("\n").filter((line) => line.trim()).at(-1) ?? "";
}

export class ClaudeSession {
  constructor({
    command = "claude",
    args = [],
    cwd,
    env = process.env,
    spawnImpl = nodeSpawn,
    sessionId = "",
    resuming = false,
    systemPrompt = "",
    launchModel = "",
    launchEffort = "",
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
    onAutonomous = null,
    onTimerInTurn = null,
    timerGuard = null,
    log = console,
  } = {}) {
    Object.assign(this, { command, args, cwd, env, spawnImpl, systemPrompt, initTimeoutMs, callTimeoutMs, killGraceMs, idleTimeoutMs, hardTimeoutMs, log });
    /** Told of a timer that fired while a turn of ours was already waiting. */
    this.onTimerInTurn = onTimerInTurn;
    /** Told of each turn Claude starts by itself (a timer fired, background work came back while idle). */
    this.onAutonomous = typeof onAutonomous === "function" ? onAutonomous : null;
    /** `(tool, input) => reason`: a non-empty reason denies a CronCreate/ScheduleWakeup (guest caps). */
    this.timerGuard = typeof timerGuard === "function" ? timerGuard : null;
    this.sessionId = sessionId;
    this.resuming = resuming;
    this.launchModel = normalizeModel(launchModel);
    this.launchEffort = normalizeEffort(launchEffort);
    /** The session's own model/effort: launch values, else what Claude reports before any change. */
    this.ownModel = this.launchModel;
    this.ownEffort = this.launchEffort;
    this.model = this.launchModel;
    this.effort = this.launchEffort;
    this.reportedModel = "";
    this.models = [];
    this.alive = false;
    this.closing = false;
    this.stderr = "";
    this.requests = 0;
    this.calls = new Map();
    this.pending = 0;
    this.working = false;
    this.reportsState = false;
    this.tasks = 0;
    this.taskIds = new Set();
    this.continuation = undefined;
    /** Claude itself (not a sub-agent) is answering something; a `result` ends it. */
    this.replying = false;
    this.work = null;
    this.waiters = [];
    this.receipts = new Map();
    this.stopRequest = null;
    this.exitInfo = null;
    this.framer = new LineFramer((message) => this.handle(message), { onJunk: (line) => this.log.debug?.(`claude: non-JSON stdout: ${line}`) });
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
  }

  /** Only foreground messages reject a second prompt; autonomous/background work does not. */
  get busy() { return this.pending > 0; }
  /** Background tasks and their completion continuations keep the child out of idle release. */
  get active() { return this.busy || this.working || this.tasks > 0 || this.continuation !== undefined; }

  /**
   * Everything asked in this turn is answered and only background tasks hold it open: Claude
   * withholds `idle` until its background agents end (which can be an hour), but takes a new
   * message at once meanwhile.
   */
  get onlyBackground() {
    const work = this.work;
    return Boolean(this.alive && work && !work.compacting && !work.stopping && !this.replying && this.tasks > 0 && work.uuids.size > 0 && work.completed.size === work.uuids.size);
  }

  /** Spawn and `initialize` (system prompt + model catalog). Rejects with ClaudeExitError if the CLI exits first. */
  async start() {
    let child;
    try {
      child = this.spawnImpl(this.command, this.args, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (error) {
      throw new ClaudeExitError(`Claude could not start: ${error.message}`);
    }
    this.child = child;
    this.alive = true;
    child.stdout.setEncoding?.("utf8");
    child.stderr.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => this.framer.push(chunk));
    child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-STDERR_LIMIT); });
    child.stdin.on("error", (error) => this.log.debug?.(`claude stdin: ${error.message}`));
    child.on("error", (error) => this.onExit(null, null, error));
    child.on("exit", (code, signal) => this.onExit(code, signal));
    const hooks = this.timerGuard ? { hooks: { PreToolUse: [{ matcher: TIMER_GUARD_MATCHER, hookCallbackIds: [TIMER_GUARD_HOOK] }] } } : {};
    const answer = this.call({ subtype: "initialize", ...(this.systemPrompt ? { appendSystemPrompt: this.systemPrompt } : {}), ...hooks }, { timeoutMs: this.initTimeoutMs });
    const exited = this.exited.then((info) => { throw info.error; });
    const response = await Promise.race([answer, exited]).catch(async (error) => {
      if (this.alive) await this.close();
      throw error instanceof ClaudeExitError ? error : new ClaudeExitError(`Claude did not initialize: ${error.message}`, { stderr: this.stderr });
    });
    if (response.subtype !== "success") {
      // The CLI died before answering: its exit (stderr, ENOENT, resume-miss) is the reason.
      if (this.exitInfo) throw this.exitInfo.error;
      await this.close();
      const failure = new ClaudeExitError(`Claude did not initialize: ${String(response.error ?? "error")}`, { stderr: this.stderr });
      failure.initTimeout = /timed out/.test(String(response.error ?? ""));
      throw failure;
    }
    this.models = Array.isArray(response.response?.models) ? response.response.models : [];
    this.apiProvider = response.response?.account?.apiProvider;
    return this;
  }

  write(message) {
    return new Promise((resolve, reject) => {
      if (!this.alive || !this.child?.stdin?.writable) { reject(new Error("Claude is not running")); return; }
      this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
    });
  }

  /** Send one control request; resolves with Claude's `response` object ({subtype, response|error}). */
  call(request, { timeoutMs = this.callTimeoutMs } = {}) {
    const id = `bh-${++this.requests}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        resolve({ subtype: "error", error: `timed out after ${timeoutMs}ms`, request_id: id });
      }, timeoutMs);
      timer.unref?.();
      this.calls.set(id, (response) => { clearTimeout(timer); resolve(response); });
      this.write(controlRequest(id, request)).catch((error) => {
        clearTimeout(timer);
        this.calls.delete(id);
        resolve({ subtype: "error", error: error.message, request_id: id });
      });
    });
  }

  newWork({ onEvent, shouldYield, compacting = false, timeoutMs, turnId } = {}) {
    const work = {
      turnId,
      onEvent: typeof onEvent === "function" ? onEvent : () => {},
      // Is something else waiting for this turn to end?
      shouldYield: typeof shouldYield === "function" ? shouldYield : () => false,
      compacting,
      stopping: false,
      stopped: false,
      error: "",
      limit: null,
      auth: false,
      authFailedMessage: false,
      rateLimitInfo: null,
      apiErrorStatus: null,
      usage: null,
      costUsd: null,
      textAfterTool: "",
      assistantText: "",
      hadTool: false,
      resultText: "",
      stopReasons: [],
      model: "",
      steers: 0,
      // Messages that belong to this turn (prompt + steers), and whether Claude has started one yet.
      uuids: new Set(),
      started: false,
      // Those of them Claude has finished with.
      completed: new Set(),
      // Sent while autonomous background work was running: that work's own idle/result is not this turn's.
      behindBackground: this.working || this.continuation !== undefined,
      timers: [],
      lastActivity: Date.now(),
    };
    const hard = timeoutMs ?? (compacting ? COMPACT_TIMEOUT_MS : this.hardTimeoutMs);
    if (hard > 0) work.timers.push(this.timer(hard, () => this.timeOut(work, `Claude turn timed out (${Math.round(hard / 1000)}s limit)`)));
    if (this.idleTimeoutMs > 0 && !compacting) {
      const check = () => {
        if (this.work !== work) return;
        const idleFor = Date.now() - work.lastActivity;
        if (idleFor >= this.idleTimeoutMs) this.timeOut(work, `Claude turn timed out (idle ${Math.round(this.idleTimeoutMs / 1000)}s)`);
        else work.timers.push(this.timer(this.idleTimeoutMs - idleFor, check));
      };
      work.timers.push(this.timer(this.idleTimeoutMs, check));
    }
    return work;
  }

  timer(ms, fn) {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  }

  /** A stalled turn: interrupt it, and kill the process if even that does not end it. */
  timeOut(work, message) {
    if (this.work !== work) return;
    work.error = work.error || message;
    work.timedOut = true;
    this.log.warn?.(`claude ${this.sessionId.slice(0, 8)}: ${message}`);
    void this.call({ subtype: "interrupt" }, { timeoutMs: this.killGraceMs });
    work.timers.push(this.timer(Math.max(this.killGraceMs * 2, 1_000), () => {
      if (this.work === work) void this.kill();
    }));
  }

  /**
   * Run one new turn. Resolves when it (and anything steered into it) has
   * settled: Claude reports `idle`, or `result` on a CLI without state events.
   * A turn held open only by background tasks also ends once `shouldYield()`
   * says something is waiting for it. Never rejects on a model error.
   * `signal` aborted before the message is sent: it never is (`undelivered`).
   */
  send(text, options = {}) {
    const { onEvent, shouldYield, compacting = false, timeoutMs, turnId, signal } = options;
    if (signal?.aborted) return Promise.resolve({ ok: true, stopped: true, undelivered: true });
    if (!this.alive) return Promise.resolve({ ok: false, error: lastLine(this.stderr) || "Claude is not running", exited: true });
    // A turn Claude started by itself (a timer fired) runs to its end first; Claude would queue this anyway.
    // A Stop for the waiting turn ends the wait.
    if (this.work?.autonomous) {
      const stopped = new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      return Promise.race([this.work.autonomous.settled, stopped]).then(() => this.send(text, options));
    }
    if (this.busy) return Promise.resolve({ ok: false, error: "Claude is already running a turn" });
    this.work = this.newWork({ onEvent, shouldYield, compacting, timeoutMs, turnId });
    this.replying = true;
    this.stopRequest = null;
    return this.enqueueMessage(text);
  }

  enqueueMessage(text, receipt = null) {
    const uuid = randomUUID();
    this.work?.uuids.add(uuid);
    if (receipt) { receipt.uuid = uuid; this.receipts.set(uuid, receipt); }
    this.pending++;
    const settled = new Promise((resolve) => this.waiters.push(resolve));
    this.write(userMessage(text, uuid)).then(
      () => receipt?.written?.(),
      (error) => {
        this.receipts.delete(uuid);
        receipt?.failed?.();
        if (!receipt) this.settle({ ok: false, error: `Claude did not take the message: ${error.message}` });
        else this.pending = Math.max(0, this.pending - 1);
      },
    );
    return settled;
  }

  /**
   * Fold a message into the running turn (true mid-turn steering). Claude
   * takes it at its next tool boundary, or right after the current reply;
   * either way it is answered before the turn settles. Resolves true once
   * the CLI queued/replayed it; false when nothing is running to fold into.
   */
  steer(text) {
    if (!this.alive || !this.work || !this.busy || this.work.stopping || this.work.compacting) return Promise.resolve(false);
    const work = this.work;
    return new Promise((resolve) => {
      let done = false;
      let ackTimer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(ackTimer);
        // Only a steer Claude acknowledged counts toward the turn.
        if (value) work.steers++;
        resolve(value);
      };
      const receipt = {
        acked: () => finish(true),
        written: () => {
          if (done) return;
          ackTimer = this.timer(STEER_ACK_MS, () => {
            if (this.receipts.get(receipt.uuid) === receipt) this.receipts.delete(receipt.uuid);
            finish(false);
          });
        },
        failed: () => finish(false),
        settled: () => finish(false),
      };
      void this.enqueueMessage(text, receipt);
    });
  }

  /**
   * End the running turn now if only background tasks hold it open; false otherwise. The tasks
   * go on, and what Claude says when they finish belongs to whatever turn is running then.
   */
  yieldTurn() {
    if (!this.onlyBackground) return false;
    this.done();
    return true;
  }

  yieldIfWanted() {
    if (this.onlyBackground && this.work.shouldYield()) this.yieldTurn();
  }

  /**
   * Stop the running turn (control `interrupt`; never SIGINT). Concurrent Stops share one request.
   * With `turnId`, only if that is the turn running (a timer's turn goes by its autonomous id).
   */
  interrupt({ turnId } = {}) {
    const work = this.work;
    if (turnId !== undefined && turnId !== (work?.turnId ?? work?.autonomous?.id)) return Promise.resolve();
    if (!this.alive || !work || !this.busy) return Promise.resolve();
    if (this.stopRequest?.work === work) return this.stopRequest.done;
    work.stopping = true;
    const done = this.call({ subtype: "interrupt" }).then((answer) => {
      if (answer.subtype === "error" && this.alive && this.work === work) {
        work.stopping = false;
        this.stopRequest = null;
        throw new Error(`Claude did not stop: ${String(answer.error)}`);
      }
    });
    this.stopRequest = { work, done };
    return done;
  }

  /** Run `/compact` as the session's own turn; its activity is suppressed. */
  async compact() {
    const settled = await this.send("/compact", { compacting: true });
    if (!settled.ok) return { compacted: false, stopReason: "error", error: settled.error };
    if (settled.stopped) return { compacted: false, stopReason: "cancelled" };
    return { compacted: true, stopReason: "end_turn" };
  }

  /** Switch model without a restart. "", "default" → the session's own model, sent explicitly (never Claude's own default). */
  async setModel(model) {
    if (!this.alive) return false;
    let next = normalizeModel(model);
    if (!next || next === this.ownModel) {
      if (!this.ownModel) await this.readOwn();
      next = this.ownModel;
    } else if (!this.ownModel) {
      await this.readOwn();
    }
    if (!next) {
      this.log.warn?.("claude: session's own model is unknown; refusing to fall back to Claude's default");
      return false;
    }
    if (next === this.model) return true;
    const answer = await this.call({ subtype: "set_model", model: next });
    if (answer.subtype !== "success") {
      this.log.warn?.(`claude: set_model ${next} failed: ${String(answer.error)}`);
      return false;
    }
    this.model = next;
    return true;
  }

  /** Change effort between turns (keeps the prompt cache). "", "default" → the session's own level. */
  async setEffort(level) {
    if (!this.alive) return false;
    let next = normalizeEffort(level);
    if (!this.ownEffort) await this.readOwn();
    if (!next) next = this.ownEffort;
    if (!next) { this.log.warn?.("claude: session's own effort is unknown; keeping the current one"); return false; }
    if (next === this.effort) return true;
    const answer = await this.call({ subtype: "apply_flag_settings", settings: { effortLevel: next } });
    if (answer.subtype !== "success") {
      this.log.warn?.(`claude: effort ${next} failed: ${String(answer.error)}`);
      return false;
    }
    this.effort = next;
    return true;
  }

  /** Read the session's own model/effort once, before the first change. */
  readOwn() {
    this.readingOwn ??= this.call({ subtype: "get_settings" }).then((answer) => {
      if (answer.subtype !== "success") {
        this.readingOwn = null;
        this.log.warn?.(`claude: get_settings failed: ${String(answer.error)}`);
        return;
      }
      const applied = answer?.response?.applied ?? {};
      if (!this.ownModel && typeof applied.model === "string" && applied.model) this.ownModel = applied.model;
      if (!this.ownEffort && typeof applied.effort === "string" && applied.effort) this.ownEffort = applied.effort;
      if (!this.model) this.model = this.ownModel;
      if (!this.effort) this.effort = this.ownEffort;
    });
    return this.readingOwn;
  }

  handle(message) {
    const work = this.work;
    if (work) work.lastActivity = Date.now();
    if (typeof message.session_id === "string" && message.session_id) this.sessionId = message.session_id;
    switch (message.type) {
      case "control_request":
        if (message.request?.subtype === "hook_callback" && message.request.callback_id === TIMER_GUARD_HOOK) {
          void this.write(this.answerTimerGuard(message)).catch(() => {});
          return;
        }
        void this.write(answerHostRequest(message)).catch(() => {});
        return;
      case "control_response": {
        const response = message.response ?? {};
        const id = String(response.request_id ?? "");
        const resolve = this.calls.get(id);
        if (resolve) { this.calls.delete(id); resolve(response); }
        return;
      }
      case "system":
        this.handleSystem(message, work);
        return;
      case "rate_limit_event":
        this.rateLimitInfo = message.rate_limit_info ?? null;
        if (work && this.ownsTurnEdge(work)) work.rateLimitInfo = this.rateLimitInfo;
        return;
      case "command_lifecycle": {
        const commandUuid = String(message.command_uuid ?? "");
        // Claude started something nobody sent now: a timer fired, or background work came back while idle.
        if (message.state === "started" && !this.work && this.alive) this.adopt({ commandUuid, source: message.wakeup_source, scheduledFor: message.scheduled_for });
        // It started just as a message was sent: it runs before that turn, not as one of its own.
        else if (message.state === "started" && message.wakeup_source) this.onTimerInTurn?.({ source: message.wakeup_source, scheduledFor: message.scheduled_for });
        const current = this.work;
        if (message.state === "started") this.replying = true;
        if (message.state === "started" && current?.uuids.has(commandUuid)) current.started = true;
        if (message.state === "completed" && current?.uuids.has(commandUuid)) current.completed.add(commandUuid);
        const receipt = this.receipts.get(commandUuid);
        if (message.state === "queued" || message.state === "started") receipt?.acked?.();
        // Stop means stop: a message queued behind the stopped turn is stopped as it starts.
        if (message.state === "started" && current?.stopping && this.alive) void this.call({ subtype: "interrupt" });
        this.yieldIfWanted();
        return;
      }
      case "user":
        if (message.isReplay === true) {
          if (work?.uuids.has(String(message.uuid ?? ""))) work.started = true;
          const receipt = this.receipts.get(String(message.uuid ?? ""));
          if (receipt) { this.receipts.delete(String(message.uuid)); receipt.acked?.(); }
          return;
        }
        this.emitEvents(message, work);
        return;
      case "assistant":
        // Output with no turn to own it (a CLI that does not say it started one): adopt it.
        if (!work && !message.parent_tool_use_id && this.alive) return this.handleAdopted(message, () => this.adopt({ source: "background" }));
        if (!message.parent_tool_use_id) this.replying = true;
        // Background work's output before this turn started is not this turn's model either.
        if (work && this.ownsTurnEdge(work) && typeof message.message?.model === "string") work.model = message.message.model;
        if (typeof message.message?.model === "string" && !message.parent_tool_use_id) this.reportedModel = message.message.model;
        // Claude's own API-error notice (`<synthetic>` model, `error` set), e.g. an expired sign-in.
        if (work && this.ownsTurnEdge(work) && message.error === "authentication_failed") work.authFailedMessage = true;
        this.emitEvents(message, work);
        return;
      case "result":
        this.replying = false;
        this.handleResult(message, work);
        // A follow-up adopted without a command of its own ends with its result while agents still run.
        if (work?.autonomous && this.work === work && work.uuids.size === 0 && this.tasks > 0) this.done();
        this.yieldIfWanted();
        return;
      default:
    }
  }

  handleSystem(message, work) {
    if (message.subtype === "init") {
      if (typeof message.model === "string" && message.model) {
        this.reportedModel = message.model;
        if (!this.ownModel && this.model === this.launchModel && !this.launchModel) this.ownModel = message.model;
      }
      return;
    }
    if (message.subtype === "session_state_changed") {
      this.reportsState = true;
      this.working = message.state !== "idle";
      if (this.working && this.continuation === "waiting") this.continuation = "running";
      if (!this.working && (this.continuation === "running" || work?.stopping)) this.continuation = undefined;
      if (!this.working && this.pending && this.ownsTurnEdge(work)) this.done();
      return;
    }
    if (message.subtype === "task_notification" && this.taskIds.has(String(message.task_id ?? ""))) {
      this.continuation = this.working ? "running" : "waiting";
      return;
    }
    // The whole set each time; ambient watchers are not activity.
    if (message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) {
      const tasks = message.tasks.filter((task) => !task?.ambient);
      this.tasks = tasks.length;
      this.taskIds = new Set(tasks.map((task) => task?.task_id ?? task?.id).filter((id) => typeof id === "string"));
      this.yieldIfWanted();
      return;
    }
    // `/compact` can end in a successful result even when compacting failed.
    if (message.subtype === "status" && work?.compacting && message.compact_result === "failed") {
      work.error = typeof message.compact_error === "string" && message.compact_error ? message.compact_error : "Claude could not compact the session";
    }
  }

  /** Re-dispatch `message` once `adoptFn` made a work for it. */
  handleAdopted(message, adoptFn) {
    adoptFn();
    this.handle(message);
  }

  /**
   * Claude started a turn by itself. Make it the current work so its events,
   * usage and result are kept, and hand it to `onAutonomous` as an adoptable
   * turn: `attach({onEvent, shouldYield})` replays what came so far and
   * resolves with the turn's result once it settles.
   */
  adopt({ commandUuid = "", source = "", scheduledFor = null } = {}) {
    const work = this.newWork({});
    const buffered = [];
    work.onEvent = (event) => { if (buffered.length < AUTONOMOUS_BUFFER) buffered.push(event); };
    // Nobody waits on background agents a timer's turn starts: it ends once only they are left.
    work.shouldYield = () => true;
    work.behindBackground = false;
    work.started = true;
    if (commandUuid) work.uuids.add(commandUuid);
    const settled = new Promise((resolve) => this.waiters.push(resolve));
    const info = {
      id: randomUUID(),
      source: typeof source === "string" && source ? source : "background",
      scheduledFor: Number.isFinite(scheduledFor) ? scheduledFor : null,
      commandUuid,
      sessionId: this.sessionId,
      startedAt: Date.now(),
    };
    work.autonomous = { ...info, settled };
    this.work = work;
    this.pending = 1;
    this.replying = true;
    this.stopRequest = null;
    const auto = {
      ...info,
      settled,
      attach: ({ onEvent, shouldYield } = {}) => {
        if (typeof onEvent === "function") {
          for (const event of buffered.splice(0)) {
            try { onEvent(event); } catch (error) { this.log.warn?.(`claude: activity handler: ${error.message}`); }
          }
          work.onEvent = onEvent;
        }
        if (typeof shouldYield === "function") work.shouldYield = shouldYield;
        if (this.work === work) this.yieldIfWanted();
        return settled;
      },
    };
    this.log.log?.(`claude ${this.sessionId.slice(0, 8)}: Claude started a turn by itself (${info.source})`);
    try { this.onAutonomous?.(auto); } catch (error) { this.log.warn?.(`claude: autonomous turn handler: ${error.message}`); }
    return auto;
  }

  /** Answer the timer guard's PreToolUse hook: deny with the guard's reason, else let the call run. */
  answerTimerGuard(message) {
    const requestId = message.request_id;
    const input = message.request?.input ?? {};
    let reason = "";
    try { reason = String(this.timerGuard?.(String(input.tool_name ?? ""), input.tool_input ?? {}) ?? ""); }
    catch (error) { this.log.warn?.(`claude: timer guard: ${error.message}`); }
    const response = reason
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
      : {};
    return { type: "control_response", response: { subtype: "success", request_id: requestId, response } };
  }

  /**
   * Whether an `idle`/`result` edge can end `work`. A prompt sent while
   * autonomous background work ran is queued behind it; that work's own end
   * must not settle the prompt before Claude has even started it.
   */
  ownsTurnEdge(work) {
    return !work || !work.behindBackground || work.started;
  }

  emitEvents(message, work) {
    if (!work || work.compacting) return;
    const ours = this.ownsTurnEdge(work);
    for (const event of turnEventsOf(message)) {
      // Background work's own output (before this turn started) is never this turn's reply text.
      if (ours && event.type === "tool_start") {
        work.hadTool = true;
        work.textAfterTool = "";
      } else if (ours && event.type === "message") {
        work.assistantText += (work.assistantText ? "\n\n" : "") + event.text;
        work.textAfterTool += (work.textAfterTool ? "\n\n" : "") + event.text;
      }
      // Background output from before this turn started is not this turn's activity.
      if (!ours) continue;
      try { work.onEvent(event); } catch (error) { this.log.warn?.(`claude: activity handler: ${error.message}`); }
    }
  }

  handleResult(message, work) {
    if (!this.ownsTurnEdge(work)) {
      // Background work's result: keep the cumulative cost baseline, nothing else.
      if (Number.isFinite(message.total_cost_usd)) this.costSoFar = message.total_cost_usd;
      return;
    }
    if (work) {
      const usage = usageOfResult(message);
      if (usage) work.usage = addUsage(work.usage, usage);
      // `total_cost_usd` is cumulative for the process: the turn's cost is the difference.
      if (Number.isFinite(message.total_cost_usd)) {
        const base = this.costSoFar ?? 0;
        const delta = message.total_cost_usd >= base ? message.total_cost_usd - base : message.total_cost_usd;
        work.costUsd = (work.costUsd ?? 0) + delta;
        this.costSoFar = message.total_cost_usd;
      }
      if (typeof message.stop_reason === "string") work.stopReasons.push(message.stop_reason);
      if (typeof message.result === "string") work.resultText = message.result;
      if (message.api_error_status != null) work.apiErrorStatus = message.api_error_status;
      const aborted = message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools";
      if (work.stopping && (message.is_error || aborted)) work.stopped = true;
      // An interrupt is not a failure: a turn stopped mid-tool ends as error_during_execution.
      if (message.is_error && !work.stopping && !aborted) {
        const text = typeof message.result === "string" && message.result
          ? message.result
          : (Array.isArray(message.errors) && message.errors.length ? message.errors.map(String).join("; ") : `Claude stopped (${String(message.subtype)})`);
        work.error = text;
        work.limit = detectLimit({ text, rateLimitInfo: work.rateLimitInfo, apiErrorStatus: work.apiErrorStatus });
        work.auth = !work.limit && (message.api_error_status === 401 || message.api_error_type === "authentication_error" || work.authFailedMessage === true || isAuthFailure(text));
      }
    }
    if (!this.reportsState && this.pending) this.done();
  }

  done() {
    const work = this.work;
    if (!work) { this.settle({ ok: true }); return; }
    // Claude can surface a quota stop as assistant text or a rejected
    // rate_limit_event followed by a nominally successful result. Classify it
    // at the turn boundary too; tool output is deliberately never scanned.
    // Text only counts when Claude marked the turn an error, or the whole
    // reply is one of its own quota refusals: a normal answer that talks
    // about 429s or usage limits is not a limit.
    if (!work.stopped && !work.limit) {
      const refusal = !work.error && !work.hadTool && isLimitRefusal(work.assistantText) ? work.assistantText.trim() : "";
      work.limit = detectLimit({
        text: work.error || refusal,
        rateLimitInfo: work.rateLimitInfo,
        apiErrorStatus: work.apiErrorStatus,
      });
    }
    if (work.limit && !work.error) work.error = work.limit.message || `Claude ${work.limit.errorKind === "rate_limit" ? "rate" : "usage"} limit reached`;
    if (work.error) this.settle({ ok: false, error: work.error });
    else this.settle(work.stopped ? { ok: true, stopped: true } : { ok: true });
  }

  /** Resolve every waiter of the current work with its outcome. Idempotent. */
  settle(outcome) {
    const work = this.work;
    this.pending = 0;
    for (const receipt of this.receipts.values()) receipt.settled?.();
    this.receipts.clear();
    this.stopRequest = null;
    if (work) for (const timer of work.timers) clearTimeout(timer);
    const result = work ? this.turnResult(work, outcome) : { ...outcome };
    this.work = null;
    for (const resolve of this.waiters.splice(0)) resolve(result);
  }

  turnResult(work, outcome) {
    const stopReason = outcome.ok
      ? (outcome.stopped ? "cancelled" : (work.stopReasons.includes("max_tokens") ? "max_tokens" : "end_turn"))
      : (work.stopped ? "cancelled" : "error");
    const usage = work.usage ? { ...work.usage, ...(work.costUsd != null ? { costUsd: Number(work.costUsd.toFixed(8)) } : {}) } : null;
    // `result.result` is the last assistant text, which after a tool call can be
    // narration from before it: only a tool-free turn falls back to it.
    // A sign-in failure's text is Claude's error notice, never a reply.
    const text = work.auth ? "" : work.textAfterTool || (outcome.ok && !work.hadTool ? work.resultText : "");
    return {
      ...outcome,
      stopReason,
      text,
      usage,
      model: work.model || this.reportedModel || this.model || "",
      steers: work.steers,
      hadTool: work.hadTool === true,
      ...(stopReason === "error" ? { error: work.auth ? authFailureMessage(outcome.error || work.error) : (outcome.error || work.error || "Claude turn failed") } : {}),
      ...(work.timedOut ? { timedOut: true } : {}),
      ...(work.limit ? { usageLimited: true, limit: work.limit, errorCode: LIMIT_ERROR_CODE } : {}),
      ...(work.auth ? { authFailed: true, errorCode: AUTH_ERROR_CODE } : {}),
    };
  }

  onExit(code, signal, error) {
    if (!this.alive && this.exitInfo) return;
    this.alive = false;
    this.framer.flush();
    const stderr = this.stderr;
    const message = error ? `Claude could not start: ${error.message}` : (lastLine(stderr) || `Claude exited (${code ?? signal ?? "unknown"})`);
    const exitError = new ClaudeExitError(code === 127 ? "Claude Code is not installed (claude: command not found)" : message, { code, signal, stderr });
    this.exitInfo = { code, signal, error: exitError };
    for (const resolve of this.calls.values()) resolve({ subtype: "error", error: "Claude exited" });
    this.calls.clear();
    if (this.work || this.waiters.length) {
      const work = this.work;
      if (work?.stopped || (work?.stopping && this.closing)) this.settle({ ok: true, stopped: true });
      else this.settle({ ok: false, error: work?.error || exitError.message, exited: true, ...(exitError.resumeMiss ? { resumeMiss: true } : {}) });
    }
    this.resolveExit(this.exitInfo);
  }

  signal(sig) {
    const pid = this.child?.pid;
    if (!pid) return;
    try { process.kill(-pid, sig); return; } catch {}
    try { this.child.kill(sig); } catch {}
  }

  /** SIGTERM, then SIGKILL to the whole process group. Resolves once the child is reaped. */
  async kill() {
    if (!this.alive) return this.exited;
    // The child leads its own process group: grandchildren (tools, MCP servers) get SIGTERM too.
    this.signal("SIGTERM");
    const reaped = await Promise.race([this.exited.then(() => true), new Promise((resolve) => this.timer(this.killGraceMs, () => resolve(false)))]);
    if (!reaped) this.signal("SIGKILL");
    return this.exited;
  }

  /** Graceful: close stdin (the CLI exits on EOF), then escalate. Idempotent; safe after a crash. */
  async close() {
    if (!this.child) return { code: null, signal: null };
    if (!this.alive) return this.exited;
    this.closing = true;
    if (this.work) this.work.stopping = true;
    try { this.child.stdin.end(); } catch {}
    const reaped = await Promise.race([this.exited.then(() => true), new Promise((resolve) => this.timer(this.killGraceMs, () => resolve(false)))]);
    if (!reaped) await this.kill();
    return this.exited;
  }
}
