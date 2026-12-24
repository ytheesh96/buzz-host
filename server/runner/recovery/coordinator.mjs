// Quota recovery for the native runner: a hold ledger per quota meter,
// auto-resume once a quota resets, and opt-in failover to a backup runtime
// with automatic switchback. Each runs only when its setting is on
// (BUZZ_HOST_QUOTA_*; buzz-host turns auto-resume on by default), and both give way to
// the owner: /stop, /new or a Stop click cancels a pending resume. A further message
// joins it (both are answered, in order), and an explicit runtime/model/effort choice
// ends a failover and lets the resume try at once. Recovery never writes
// chat-settings.json; its state lives in recovery-state.json (state.mjs).
//
// The hold ledger per engine/meter, failover that keeps the original primary
// across chained failovers, automatic switchback and the 60-minute guessed
// hold follow OpenMausBot (https://github.com/milind-soni/OpenMausBot @
// ed31694, Apache-2.0: limit-failover.ts, limit-resets.ts,
// automatic-recovery.ts). Idempotent delivery ids, the 24h overdue cut-off on
// restart and owner-intervention suppression follow t3code
// (pingdotgg/t3code, MIT: UsageLimitRecoveryWorker.ts,
// ProviderRuntimeRecoveryService.ts).
import { formatTarget, parseTarget, runtimeTitle } from "../drivers/acp/targets.mjs";
import { inChannelScope } from "../intake/scope.mjs";
import { MAX_WAIT_MS } from "../clock-timer.mjs";
import { holdApplies } from "./limits.mjs";
import { compactReplayEvents, deliveryIdFor, emptyState, readRecoveryState, updateRecoveryState } from "./state.mjs";

export const AFTER_RESET_GRACE_MS = 30_000;
export const BOUNDARY_BACKOFF_MS = Object.freeze([60_000, 180_000, 300_000, 600_000]);
export const MAX_BOUNDARY_RETRIES = BOUNDARY_BACKOFF_MS.length;
export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60_000;
export const UNNAMED_LIMIT_MS = 60 * 60_000;
export const HOLD_RETENTION_GRACE_MS = 10 * 60_000;
export const BOOT_RESUME_JITTER_MS = 5_000;
/** Turns with saved messages that may end in a crash; then they are given up, and the person is told. */
export const MAX_CRASHED_STARTS = 2;
/** A resume whose conversation is busy (or the runner is at its slot cap) tries again after this. */
export const BUSY_RETRY_MS = 30_000;
/** A provider reset this much later than the held one is a new window, not a boundary re-rejection. */
export const NEW_WINDOW_MS = 60_000;

export const CONTINUE_PROMPT = "Your previous turn in this conversation stopped because the runtime hit its usage limit. Continue where you left off: check what you already did (messages you posted, files you changed) and finish the request without repeating completed steps.";

/**
 * Runtimes the native runner can fail over to: those with a native driver
 * (createDriverSet). A stored backup naming another (Codex) is ignored.
 */
export const BACKUP_RUNTIMES = Object.freeze(["claude", "hermes", "antigravity"]);

/** Normalized quota-recovery settings (both features default off). */
export function normalizeRecoverySettings(raw = {}) {
  const backupRuntime = BACKUP_RUNTIMES.includes(raw?.backupRuntime) ? raw.backupRuntime : "";
  const graceSecs = Number(raw?.graceSecs ?? raw?.graceMs / 1000);
  return {
    autoResume: raw?.autoResume === true,
    backupRuntime,
    backupModel: backupRuntime ? String(raw?.backupModel ?? "").trim() : "",
    backupProfile: backupRuntime === "hermes" ? String(raw?.backupProfile ?? "").trim() : "",
    graceMs: Number.isFinite(graceSecs) && graceSecs >= 5 && graceSecs <= 600 ? Math.round(graceSecs * 1000) : AFTER_RESET_GRACE_MS,
  };
}

/** A runtime target with model/effort: `{ target, runtime, profile, model, effort }`. */
export function targetSpec(target, { model = "", effort = "" } = {}) {
  const parsed = parseTarget(target);
  if (!parsed) return null;
  return { target: parsed.target, runtime: parsed.runtime, profile: parsed.profile ?? "", model: String(model ?? ""), effort: String(effort ?? "") };
}

/** The newest event id in a batch ("" for a continuation): per-message notice tags. */
const messageIdOf = (batch) => String(batch?.events?.at?.(-1)?.id ?? "");

/** `first`, then what `later` adds, each event once. */
function joinEvents(first = [], later = []) {
  const seen = new Set();
  return [...first, ...later].filter((event) => event && !seen.has(event.id) && seen.add(event.id));
}

/** Every message a batch's turn took in, those folded into it while it ran included. */
const eventsOf = (batch) => joinEvents(batch?.events, batch?.steered);

const inScope = (entryKey, key) => entryKey === key || entryKey.startsWith(`${key}_`) || (!key.includes("_") && entryKey.split("_")[0] === key);

export class RecoveryCoordinator {
  constructor({
    agentDir = "",
    settings = {},
    clock = Date.now,
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
    notify = async () => {},
    buildNote = async () => "",
    dispatchResume = async () => "busy",
    onCancel = () => 0,
    onRelease = () => {},
    canFailover = true,
    timeZone = "",
    log = console,
  } = {}) {
    this.agentDir = agentDir;
    this.settings = normalizeRecoverySettings(settings);
    this.clock = clock;
    this.timers = timers;
    this.notify = notify;
    this.buildNote = buildNote;
    this.dispatchResume = dispatchResume;
    /** The wakes that wait for a reset are the wake scanner's (wake.mjs): drop those of a chat ("" = all), or let all try now. */
    this.onCancel = onCancel;
    this.onRelease = onRelease;
    this.canFailover = canFailover;
    this.timeZone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    this.log = log;
    this.state = emptyState(clock());
    this.timer = null;
    this.stopped = false;
    this.inFlight = new Set();
    this.canaries = new Set();
    this.noticed = new Set();
    /** turnId → a turn between its usage limit and its backup attempt: no turn runs, so the pool can't stop it. */
    this.gaps = new Map();
    this.writes = Promise.resolve();
  }

  get enabled() { return this.settings.autoResume || Boolean(this.settings.backupRuntime); }

  /** The backup target for a scope whose primary is `primary`, or null (none, or the same runtime). */
  backupFor(primary) {
    const { backupRuntime, backupProfile, backupModel } = this.settings;
    if (!backupRuntime || !this.canFailover || !primary) return null;
    if (backupRuntime === primary.runtime) return null;
    return { target: formatTarget(backupRuntime, backupRuntime === "hermes" ? backupProfile : ""), runtime: backupRuntime, profile: backupRuntime === "hermes" ? backupProfile : "", model: backupModel, effort: "" };
  }

  // ---------- state ----------

  mutate(fn) {
    const run = this.writes.then(async () => {
      const now = this.clock();
      if (!this.agentDir) {
        this.state = (await fn(this.state, now)) ?? this.state;
        this.state.updatedAtMs = now;
        return this.state;
      }
      this.state = await updateRecoveryState(this.agentDir, (state) => fn(state, now), { now });
      return this.state;
    });
    this.writes = run.catch((error) => this.log.warn?.(`recovery state: ${error.message}`));
    return run;
  }

  /** The hold blocking `spec` right now (before its next probe time), else null. */
  activeHold(spec, now = this.clock()) {
    if (!spec) return null;
    for (const hold of Object.values(this.state.holds)) {
      if (hold.nextProbeAtMs > now && holdApplies(hold, spec)) return hold;
    }
    return null;
  }

  /** Any hold (active or past its reset) for `spec`. */
  anyHold(spec) {
    if (!spec) return null;
    return Object.values(this.state.holds).find((hold) => holdApplies(hold, spec)) ?? null;
  }

  // ---------- lifecycle ----------

  /** Load state, drop what the settings no longer allow or what is too old, and arm the timer. */
  async start() {
    this.stopped = false;
    this.state = await readRecoveryState(this.agentDir, { now: this.clock(), log: this.log });
    const gaveUp = [];
    await this.mutate((state, now) => {
      for (const [key, entry] of Object.entries(state.pendingResumes)) {
        if (!this.settings.autoResume || (entry.resetsAtMs != null && now - entry.resetsAtMs > MAX_OVERDUE_ARM_MS) || now - entry.resumeAtMs > MAX_OVERDUE_ARM_MS) {
          delete state.pendingResumes[key];
          continue;
        }
        // The agent stopped while a turn with this ran: once more, going on from there; not a third time.
        if (entry.starts >= MAX_CRASHED_STARTS) {
          delete state.pendingResumes[key];
          gaveUp.push(entry);
          continue;
        }
        if (entry.began) entry.mode = "continue";
        if (entry.resumeAtMs <= now) {
          // The reset passed while the runner was down: fire soon, once relay subscriptions are live.
          entry.resumeAtMs = now + BOOT_RESUME_JITTER_MS;
        }
      }
      for (const [key, entry] of Object.entries(state.failovers)) {
        const backup = this.backupFor(entry.primary);
        if (!backup || backup.target !== entry.backup.target) delete state.failovers[key];
      }
      const referenced = new Set([...Object.values(state.pendingResumes).map((e) => e.holdKey), ...Object.values(state.failovers).map((e) => e.holdKey)]);
      for (const [key, hold] of Object.entries(state.holds)) {
        if (now > hold.untilMs + HOLD_RETENTION_GRACE_MS && !referenced.has(key)) delete state.holds[key];
      }
      return state;
    });
    this.arm();
    for (const entry of gaveUp) {
      const scope = { key: entry.scopeKey, channelId: entry.channelId, root: entry.root, replyTo: entry.replyTo };
      await this.say(scope, `crashed:${entry.deliveryId}`, "I stopped twice while going on with this after the usage limit, so I'm not trying it a third time. Send your message again if you still need it.");
    }
    return this;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    await this.writes;
  }

  // ---------- owner intervention ----------

  /**
   * An admitted message reached `key`. A pending resume stays: the message's own
   * turn takes the saved ones with it, or joins them (`execute`). A composer
   * pick (runtime, model or effort) ends a failover, as the matching slash
   * command does (`onOwnerOverride`).
   */
  async onOwnerMessage(key, { picked = {} } = {}) {
    if (!this.enabled || !key) return;
    if (picked?.runtime || picked?.model || picked?.effort) await this.forgetFailovers(key);
  }

  /** /stop, Buzz's Stop, an observer cancel_turn, or control `cancel`. `before` (ms): only what has waited since before then. */
  async onOwnerCancel(key, { all = false, before = Infinity } = {}) {
    if (!this.enabled) return { cancelled: 0 };
    const { cancelled } = await (all ? this.cancelAll() : this.cancelFor(key, { before }));
    return { cancelled: cancelled + Number(await this.onCancel(all ? "" : key, before) || 0) };
  }

  /** /new or control `new`: cancel the resume; end the failover when the primary is no longer held. */
  async onOwnerNewSession(key) {
    if (!this.enabled || !key) return { cancelled: 0 };
    const fo = this.state.failovers[key];
    const forget = Boolean(fo) && !this.activeHold(fo.primary);
    return this.cancelFor(key, { forgetFailover: forget });
  }

  /**
   * /model, /effort, /runtime, /profile (with an argument): the owner chose, so a
   * failover ends. What waits for the reset tries again now: the choice may have
   * room, and if it hasn't, the turn is refused and saved again (`defer`).
   */
  async onOwnerOverride(key) {
    if (!this.enabled || !key) return;
    await this.forgetFailovers(key);
    this.onRelease();
    if (!Object.keys(this.state.pendingResumes).some((k) => inScope(k, key))) return;
    await this.mutate((state, now) => {
      for (const [k, entry] of Object.entries(state.pendingResumes)) if (inScope(k, key)) { entry.holdKey = ""; entry.resumeAtMs = now; }
      return state;
    });
    this.arm();
  }

  async forgetFailovers(key) {
    if (!Object.keys(this.state.failovers).some((k) => inScope(k, key))) return;
    await this.mutate((state) => {
      for (const k of Object.keys(state.failovers)) if (inScope(k, key)) delete state.failovers[k];
      return state;
    });
  }

  async cancelFor(key, { forgetFailover = false, before = Infinity } = {}) {
    const over = ([k, entry]) => inScope(k, key) && entry.failedAtMs <= before;
    const hasResume = Object.entries(this.state.pendingResumes).some(over);
    const hasFailover = forgetFailover && Object.keys(this.state.failovers).some((k) => inScope(k, key));
    if (!hasResume && !hasFailover) return { cancelled: 0 };
    let cancelled = 0;
    await this.mutate((state) => {
      for (const [k] of Object.entries(state.pendingResumes).filter(over)) { delete state.pendingResumes[k]; cancelled++; }
      if (forgetFailover) for (const k of Object.keys(state.failovers)) if (inScope(k, key)) delete state.failovers[k];
      return state;
    });
    this.arm();
    return { cancelled };
  }

  async cancelAll() {
    let cancelled = 0;
    await this.mutate((state) => {
      cancelled = Object.keys(state.pendingResumes).length;
      state.pendingResumes = {};
      return state;
    });
    this.arm();
    return { cancelled };
  }

  /** "Try primary now": drop holds (all, by key, or by runtime) and fire their resumes now. */
  async releaseHolds({ holdKey = "", runtime = "", all = false } = {}) {
    const releasedKeys = [];
    await this.mutate((state, now) => {
      for (const [key, hold] of Object.entries(state.holds)) {
        if (!all && key !== holdKey && !(runtime && hold.runtime === runtime)) continue;
        delete state.holds[key];
        releasedKeys.push(key);
      }
      for (const entry of Object.values(state.pendingResumes)) {
        if (releasedKeys.includes(entry.holdKey)) { entry.resumeAtMs = now; entry.attempt = 0; entry.deliveryId = deliveryIdFor(entry); }
      }
      return state;
    });
    this.arm();
    this.onRelease();
    return { releasedKeys };
  }

  // ---------- Stop between two attempts of one turn ----------

  openGap(key, turnId) {
    const gap = { key, stopped: false, failingOver: false };
    gap.decided = new Promise((resolve) => { gap.close = (stopped) => { if (this.gaps.get(turnId) === gap) this.gaps.delete(turnId); resolve(stopped); }; });
    this.gaps.set(turnId, gap);
    return gap;
  }

  keyOfTurn(channel, turnId) {
    const gap = this.gaps.get(turnId);
    return gap && inChannelScope(gap.key, channel) ? gap.key : "";
  }

  /** Stop `turnId` before its backup attempt starts. False when it isn't between attempts, or gets no second one. */
  async stopTurn(key, turnId) {
    const gap = this.gaps.get(turnId);
    if (!gap || gap.key !== key) return false;
    gap.stopped = true;
    return gap.failingOver || gap.decided;
  }

  // ---------- turns ----------

  /**
   * Run one conversational turn with recovery. `run(overrides)` runs a single
   * attempt through the SessionPool: `{ target?: spec, batch?, runtimeSwitch?,
   * historyNote?, onLimit? }`; it calls `onLimit` as soon as the attempt is known
   * to have hit a limit. `turnId` is the id every attempt runs under. `kind`: "message" | "resume" | "wake" | "heartbeat".
   * Worker chats and heartbeats only feed the hold ledger.
   */
  async execute({ scope, batch, primary, kind = "message", isWorker = false, resumeEntry = null, turnId, run }) {
    const key = scope?.key;
    if (!this.enabled || isWorker || kind === "heartbeat" || !key || !primary) {
      const result = await run({});
      if (this.enabled && primary) await this.observe(result, primary).catch((error) => this.log.warn?.(`recovery observe: ${error.message}`));
      return result;
    }
    // Messages saved for the reset come first, in this turn: they wait no longer than it does.
    const saved = (kind === "message" && this.state.pendingResumes[key]) || null; // proto-safe: keys are channel ids
    if (saved) batch = { ...batch, events: joinEvents(saved.replayEvents, batch?.events), ...(saved.mode === "continue" ? { recoveryPrompt: CONTINUE_PROMPT } : {}) };
    const now = this.clock();
    let failover = this.state.failovers[key] ?? null;
    const backup = this.backupFor(primary);
    if (failover && (failover.primary.target !== primary.target || !backup || failover.backup.target !== backup.target)) {
      await this.mutate((state) => { delete state.failovers[key]; return state; });
      failover = null;
    }
    const primaryHold = this.activeHold(primary, now);
    const backupHold = backup ? this.activeHold(backup, now) : null;
    let plan;
    if (failover) {
      if (!primaryHold) plan = { mode: "switchback", target: primary };
      else if (!backupHold) plan = { mode: "backup", target: backup };
      else plan = { mode: "blocked" };
    } else if (primaryHold && backup && !backupHold) {
      plan = { mode: "failover", target: backup, hold: primaryHold };
    } else if (primaryHold) {
      plan = { mode: "blocked" };
    } else {
      plan = { mode: "primary", target: primary };
    }
    if (plan.mode === "blocked") {
      const holds = [primaryHold, backup ? backupHold : null].filter(Boolean);
      // Work that ended (or a timer): nobody asked just now, so it waits without a word (wake.mjs keeps it).
      if (this.settings.autoResume && kind === "wake" && holds.length) {
        return { stopReason: "deferred", deferred: true, wakeHeldUntil: Math.min(...holds.map((hold) => hold.nextProbeAtMs)) };
      }
      const confirmed = holds.every((hold) => !hold.guessed && !hold.exhausted);
      if (this.settings.autoResume && confirmed) {
        const deferred = await this.defer({ scope, batch, primary, backup, kind, resumeEntry, saved });
        if (deferred) return deferred;
      }
      // No resume to queue (auto-resume off) and the provider named a reset that hasn't come
      // yet: the call would only be refused again, so answer with the reset time instead.
      // Past a reset (boundary backoff) the owner's message still goes through.
      const beforeReset = holds.every((hold) => hold.boundaryAttempts === 0);
      if (!this.settings.autoResume && kind === "message" && confirmed && beforeReset) return this.heldReply(scope, batch, holds);
      plan = failover ? { mode: "backup", target: backup } : { mode: "primary", target: primary };
    }
    if (plan.mode === "failover") {
      await this.recordFailover(scope, primary, backup, plan.hold);
      await this.say(scope, `failover:${plan.hold.holdKey}:${plan.hold.resetsAtMs}`, `${runtimeTitle(primary.target)} is at its usage limit${this.resetPhrase(plan.hold)}, so this chat continues on ${runtimeTitle(backup.target)} and moves back once it resets.`);
    }
    if (plan.mode === "switchback") {
      // Said before the turn, so it lands ahead of the answer. Keyed by the hold's boundary
      // attempts: a turn that errors and retries doesn't repeat it, a re-rejected one does.
      const attempts = this.anyHold(primary)?.boundaryAttempts ?? 0;
      await this.say(scope, `switchback:${primary.target}:${failover.startedAtMs}:${attempts}`, `${runtimeTitle(primary.target)}'s usage limit has reset; this chat is back on ${runtimeTitle(primary.target)}.`);
    }
    const switching = plan.mode === "failover" || plan.mode === "switchback";
    const note = switching ? await this.note(plan.mode === "switchback" ? "switchback" : "failover", scope, plan.mode === "switchback" ? backup : primary, plan.target, batch) : "";
    let gap = null;
    const onLimit = turnId && backup && plan.target !== backup ? { onLimit: () => { gap = this.openGap(key, turnId); } } : {};
    const counted = Boolean(this.state.pendingResumes[key]) && (kind === "resume" || Boolean(saved)); // proto-safe: keys are channel ids
    if (counted) await this.countStart(key, 1);
    try {
      const result = await run({ target: plan.target, ...(saved ? { batch } : {}), ...onLimit, ...(switching ? { runtimeSwitch: true, historyNote: note } : {}) });
      return await this.settle({ scope, batch, primary, backup, plan, kind, resumeEntry, saved, run, result, depth: 0, gap });
    } finally {
      gap?.close(false);
    }
  }

  async settle({ scope, batch, primary, backup, plan, kind, resumeEntry, saved = null, run, result, depth, gap = null }) {
    const key = scope.key;
    if (saved && ["cancelled", "canceled"].includes(result?.stopReason)) await this.dropResume(key);
    // The runner is stopping: what was saved stays for the next one.
    if (result?.restarted && !result.stopRequested) {
      if (this.state.pendingResumes[key]) await this.countStart(key, -1);
      return result;
    }
    if (!result || result.deferred || ["cancelled", "canceled"].includes(result.stopReason)) return result;
    const limit = result.recoveryLimit ?? null;
    const executed = plan.target;
    if (!limit) {
      if (result.stopReason !== "error") {
        await this.releaseFor(executed);
        if (plan.mode === "switchback") await this.mutate((state) => { delete state.failovers[key]; return state; });
      }
      if (kind === "resume" || saved) await this.dropResume(key);
      return result;
    }
    const hold = await this.recordHold(limit);
    // Stopped by the owner: no backup attempt, and no auto-resume.
    const stopped = () => Boolean(result.stopRequested || gap?.stopped);
    const asStopped = () => { gap?.close(true); return { ...result, stopReason: "cancelled", error: undefined }; };
    if (stopped()) return asStopped();
    const onBackup = backup && executed?.target === backup.target;
    if (!onBackup && backup && depth === 0 && !this.activeHold(backup)) {
      // The primary failed (or re-rejected a switchback): run this turn on the backup now.
      if (gap) gap.failingOver = true;
      const firstFailover = !this.state.failovers[key];
      if (firstFailover) {
        await this.recordFailover(scope, primary, backup, hold);
        await this.say(scope, `failover:${hold.holdKey}:${hold.resetsAtMs}`, `${runtimeTitle(primary.target)} hit its usage limit${this.resetPhrase(hold)}; continuing on ${runtimeTitle(backup.target)} until it resets.`);
      } else if (plan.mode === "switchback") {
        // The "back on" notice went out before the turn: correct it.
        await this.say(scope, `switchback-refused:${hold.holdKey}:${hold.boundaryAttempts}`, `${runtimeTitle(primary.target)} is still at its usage limit; this chat stays on ${runtimeTitle(backup.target)} for now.`);
      }
      const replay = !result.hadTool && !result.fallbackPosted;
      const note = await this.note("failover", scope, primary, backup, batch);
      if (stopped()) return asStopped();
      // The pool knows the turn again from here on: `run` queues it before anything else can happen.
      gap?.close(false);
      const second = await run({
        target: backup,
        runtimeSwitch: true,
        historyNote: note,
        ...(!replay ? { batch: this.continuationBatch(batch) } : saved ? { batch } : {}),
      });
      if ((second?.authFailed || second?.openFailed) && !second.stopRequested) {
        // The backup could not run at all (not signed in, failed to start): stay on the primary's hold.
        await this.mutate((state) => { delete state.failovers[key]; return state; });
        return this.waitAndResume({ scope, batch, primary, backup: null, kind, resumeEntry, saved, result, hold });
      }
      return this.settle({ scope, batch, primary, backup, plan: { mode: "backup", target: backup }, kind, resumeEntry, saved, run, result: second, depth: depth + 1 });
    }
    gap?.close(false);
    // Double quota (or a backup already held): resume at the earliest reset of the two.
    return this.waitAndResume({ scope, batch, primary, backup, kind, resumeEntry, saved, result, hold });
  }

  /** Worker / heartbeat turns: the ledger learns of a limit (or a success) but nothing else happens. */
  async observe(result, primary) {
    if (result?.recoveryLimit) await this.recordHold(result.recoveryLimit);
    else if (result && !["error", "cancelled"].includes(result.stopReason)) await this.releaseFor(primary);
  }

  /** Arm (or keep) a resume for the earliest reset among the held targets; else tell the chat. */
  async waitAndResume({ scope, batch, primary, backup, kind, resumeEntry, saved = null, result, hold }) {
    const primaryHold = this.anyHold(primary);
    const backupHold = backup ? this.anyHold(backup) : null;
    let wait = primaryHold ?? hold;
    if (backupHold && wait && backupHold.nextProbeAtMs < wait.nextProbeAtMs) wait = backupHold;
    if (this.settings.autoResume && kind === "wake") return { ...result, wakeHeldUntil: Math.max((wait ?? hold).nextProbeAtMs, this.clock()) };
    if (!this.settings.autoResume || kind === "wake") {
      if (kind !== "wake") await this.say(scope, `limit:${hold.holdKey}:${hold.resetsAtMs}:${hold.boundaryAttempts}:${messageIdOf(batch)}`, `${runtimeTitle(hold.target)} hit its usage limit${this.resetPhrase(hold)}. Send a message to try again${hold.resetsAtMs ? " after that" : ""}.`);
      return result;
    }
    if (!wait || wait.guessed || wait.exhausted) {
      if (kind === "resume") await this.dropResume(scope.key);
      const text = wait?.exhausted
        ? `Auto-resume paused after ${MAX_BOUNDARY_RETRIES} retries at the reset boundary; reply, or use "Try primary now" in the agent's settings, when ready.`
        : `${runtimeTitle(hold.target)} hit its usage limit without saying when it resets, so auto-resume isn't armed. Send a message to try again later.`;
      await this.say(scope, `noreset:${hold.holdKey}:${hold.boundaryAttempts}:${wait?.exhausted ? 1 : 0}`, text);
      return result;
    }
    if (saved && !result.hadTool && !result.fallbackPosted && !this.fits(batch)) return this.notSaved(scope, batch, saved, result);
    const entry = await this.upsertResume({ scope, batch, result, hold: wait, resumeEntry });
    if (kind !== "resume") {
      await this.say(scope, `armed:${scope.key}:${wait.holdKey}:${wait.resetsAtMs}`, `${runtimeTitle(hold.target)} hit its usage limit${this.resetPhrase(hold)}. Auto-resume is armed and will continue here once it resets. Messages you add until then are answered too, in order; /stop cancels.`);
    }
    return { ...result, recovery: { armed: true, resumeAtMs: entry.resumeAtMs, holdKey: entry.holdKey } };
  }

  /** Pre-turn deferral: the primary (and backup) are confirmed held, so don't spend a call; queue a resume. */
  async defer({ scope, batch, primary, backup, kind, resumeEntry, saved = null }) {
    const holds = [this.activeHold(primary), backup ? this.activeHold(backup) : null].filter(Boolean);
    const wait = holds.sort((a, b) => a.nextProbeAtMs - b.nextProbeAtMs)[0];
    if (!wait) return null;
    if (kind === "message" && !this.fits(batch)) {
      if (saved) return this.notSaved(scope, batch, saved, { stopReason: "deferred", deferred: true });
      return null; // too big to keep: let the turn run
    }
    const entry = await this.upsertResume({ scope, batch, result: { hadTool: false, fallbackPosted: false, turnId: "" }, hold: wait, resumeEntry });
    if (kind !== "resume") {
      await this.say(scope, `armed:${scope.key}:${wait.holdKey}:${wait.resetsAtMs}`, `${runtimeTitle(wait.target)} is at its usage limit${this.resetPhrase(wait)}. This message will be answered automatically once it resets, and so will any you add until then, in order; /stop cancels.`);
    }
    return { stopReason: "deferred", deferred: true, recovery: { armed: true, resumeAtMs: entry.resumeAtMs, holdKey: entry.holdKey } };
  }

  fits(batch) { return compactReplayEvents(eventsOf(batch)) !== null; }

  /** A turn with `key`'s saved messages starts (+1), or was stopped by a restart (-1). */
  async countStart(key, by) {
    await this.mutate((state) => {
      const entry = state.pendingResumes[key];
      if (entry) { entry.starts = Math.max(0, (entry.starts ?? 0) + by); entry.began = true; }
      return state;
    });
  }

  async dropResume(key) {
    if (this.state.pendingResumes[key]) await this.mutate((state) => { delete state.pendingResumes[key]; return state; });
  }

  /** No room for one more message next to the saved ones: those stay, and the person is told. */
  async notSaved(scope, batch, saved, result) {
    await this.say(scope, `full:${messageIdOf(batch)}`, "Too much is waiting here for the usage limit to reset, so I couldn't keep your last message. Send it again after the reset; the earlier ones are answered then.");
    return { ...result, recovery: { armed: true, resumeAtMs: saved.resumeAtMs, holdKey: saved.holdKey } };
  }

  /** A message that arrived while every usable target is held (auto-resume off): reply, don't run. */
  async heldReply(scope, batch, holds) {
    const wait = [...holds].sort((x, y) => x.nextProbeAtMs - y.nextProbeAtMs)[0];
    const names = [...new Set(holds.map((hold) => runtimeTitle(hold.target)))];
    const who = names.length > 1 ? `${names.join(" and ")} are at their usage limits` : `${names[0]} is at its usage limit`;
    const reset = holds.length > 1 ? ` (the first resets ${this.formatTime(wait.resetsAtMs)})` : this.resetPhrase(wait);
    // One reply per message: the owner asked something and is owed an answer each time.
    await this.say(scope, `held:${wait.holdKey}:${wait.resetsAtMs}:${messageIdOf(batch)}`, `${who}${reset}, so this message wasn't sent. Send it again after that, or use "Try primary now" in the agent's settings if the limit is already lifted.`);
    return { stopReason: "held", recovery: { held: true, holdKey: wait.holdKey, resetsAtMs: wait.resetsAtMs } };
  }

  async upsertResume({ scope, batch, result, hold, resumeEntry }) {
    let saved;
    await this.mutate((state, now) => {
      const previous = state.pendingResumes[scope.key] ?? resumeEntry;
      // A turn that did something already goes on from there: its messages are never given again.
      const replayEvents = !result.hadTool && !result.fallbackPosted ? compactReplayEvents(eventsOf(batch)) ?? [] : [];
      const mode = replayEvents.length && !batch?.recoveryPrompt ? "replay" : "continue";
      // A boundary re-rejection already advanced the attempt (recordHold); a new window starts again.
      const attempt = previous && previous.holdKey === hold.holdKey && previous.resetsAtMs === hold.resetsAtMs ? Math.max(previous.attempt, hold.boundaryAttempts) : hold.boundaryAttempts;
      const entry = {
        scopeKey: scope.key,
        channelId: scope.channelId,
        root: scope.root ?? "",
        replyTo: scope.replyTo ?? scope.root ?? "",
        scopeKind: scope.kind ?? (scope.root ? "thread" : "channel"),
        holdKey: hold.holdKey,
        failedTurnId: previous ? previous.failedTurnId : String(result.turnId ?? ""),
        failedAtMs: previous ? previous.failedAtMs : now,
        resetsAtMs: hold.resetsAtMs,
        resumeAtMs: Math.max(now, hold.nextProbeAtMs),
        attempt,
        deliveryId: "",
        mode,
        target: { ...hold.target ? targetSpec(hold.target) : {} },
        replayEvents,
        sourceAuthor: String(batch?.events?.at?.(-1)?.pubkey ?? previous?.sourceAuthor ?? ""),
      };
      entry.deliveryId = deliveryIdFor(entry);
      state.pendingResumes[scope.key] = entry;
      saved = entry;
      return state;
    });
    this.arm();
    return saved;
  }

  async recordFailover(scope, primary, backup, hold) {
    await this.mutate((state, now) => {
      const earlier = state.failovers[scope.key];
      state.failovers[scope.key] = {
        scopeKey: scope.key,
        channelId: scope.channelId,
        root: scope.root ?? "",
        holdKey: hold?.holdKey ?? "",
        // A chained failover keeps the original primary to switch back to.
        primary: earlier?.primary ?? { ...primary },
        backup: { ...backup },
        resetsAtMs: hold?.resetsAtMs ?? null,
        startedAtMs: earlier?.startedAtMs ?? now,
        switchbackAttempts: earlier ? earlier.switchbackAttempts + 1 : 0,
      };
      return state;
    });
  }

  /**
   * Record a limit in the ledger. A limit at or after a held reset is a
   * boundary re-rejection (backoff 1m, 3m, 5m, 10m, then exhausted) unless
   * the provider names a clearly later window, which starts a new hold.
   */
  async recordHold(limit) {
    let saved;
    let exhaustedNow = false;
    await this.mutate((state, now) => {
      const grace = this.settings.graceMs;
      const existing = state.holds[limit.holdKey];
      const named = limit.resetsAtMs ?? (limit.retryAfterMs ? now + limit.retryAfterMs : null);
      const base = {
        holdKey: limit.holdKey,
        target: limit.target,
        runtime: limit.runtime,
        scope: limit.scope,
        window: limit.window ?? null,
        errorKind: limit.errorKind,
        requestedModel: limit.requestedModel ?? "",
        message: String(limit.message ?? "").slice(0, 500),
      };
      let hold;
      const newWindow = existing && named != null && named > (existing.resetsAtMs ?? 0) + NEW_WINDOW_MS;
      if (!existing || newWindow) {
        const guessed = named == null;
        const untilMs = guessed ? now + UNNAMED_LIMIT_MS : named + grace;
        hold = { ...base, resetsAtMs: named, untilMs, guessed, heldAtMs: now, boundaryAttempts: 0, nextProbeAtMs: untilMs, exhausted: false };
      } else if (now >= existing.nextProbeAtMs) {
        // A probe at (or after) the reset was refused again: back off.
        const attempts = existing.boundaryAttempts + 1;
        if (attempts <= MAX_BOUNDARY_RETRIES) {
          const next = now + BOUNDARY_BACKOFF_MS[attempts - 1];
          hold = { ...existing, ...base, boundaryAttempts: attempts, nextProbeAtMs: next, untilMs: next, exhausted: false };
        } else {
          const next = now + UNNAMED_LIMIT_MS;
          hold = { ...existing, ...base, boundaryAttempts: attempts, nextProbeAtMs: next, untilMs: next, exhausted: true };
          exhaustedNow = !existing.exhausted;
        }
      } else {
        // Another scope met the hold before its next probe: keep it.
        hold = { ...existing, ...base };
      }
      state.holds[limit.holdKey] = hold;
      // Every resume waiting on this hold moves with it (or is dropped once exhausted).
      for (const [key, entry] of Object.entries(state.pendingResumes)) {
        if (entry.holdKey !== limit.holdKey) continue;
        if (hold.exhausted) { delete state.pendingResumes[key]; continue; }
        if (entry.resumeAtMs < hold.nextProbeAtMs) {
          entry.resumeAtMs = hold.nextProbeAtMs;
          entry.resetsAtMs = hold.resetsAtMs;
          entry.attempt = hold.boundaryAttempts;
          entry.deliveryId = deliveryIdFor(entry);
        }
      }
      saved = hold;
      return state;
    });
    this.arm();
    return { ...saved, exhaustedNow };
  }

  /** A successful turn on `spec`: its holds are over. */
  async releaseFor(spec) {
    if (!spec || !Object.values(this.state.holds).some((hold) => holdApplies(hold, spec))) return;
    await this.mutate((state) => {
      for (const [key, hold] of Object.entries(state.holds)) {
        if (!holdApplies(hold, spec)) continue;
        delete state.holds[key];
        for (const entry of Object.values(state.pendingResumes)) if (entry.holdKey === key) entry.resumeAtMs = Math.min(entry.resumeAtMs, this.clock());
      }
      return state;
    });
    this.arm();
    this.onRelease();
  }

  continuationBatch(batch = {}) {
    return { ...batch, events: [], cancelledEvents: [], recoveryPrompt: CONTINUE_PROMPT };
  }

  async note(kind, scope, from, to, batch) {
    try {
      return await this.buildNote({ kind, scope, from: from?.target ?? "", to: to?.target ?? "", exclude: (batch?.events ?? []).map((event) => event.id) }) ?? "";
    } catch (error) {
      this.log.warn?.(`recovery note: ${error.message}`);
      return "";
    }
  }

  /**
   * One notice per scope per transition (`tag`). Never throws. The dedup is
   * in memory on purpose: after a runner restart a chat can get one repeat
   * of a notice it already saw, which is harmless, and every tag already
   * names its hold and reset, so a new transition always gets through.
   */
  async say(scope, tag, text) {
    const id = `${scope.key}|${tag}`;
    if (this.noticed.has(id)) return;
    this.noticed.add(id);
    if (this.noticed.size > 2_000) this.noticed.delete(this.noticed.values().next().value);
    try { await this.notify(scope, text); } catch (error) { this.log.warn?.(`recovery notice: ${error.message}`); }
  }

  resetPhrase(hold) {
    if (!hold?.resetsAtMs) return "";
    return ` (resets ${this.formatTime(hold.resetsAtMs)})`;
  }

  formatTime(ms) {
    try {
      const sameDay = new Date(ms).toDateString() === new Date(this.clock()).toDateString();
      return new Date(ms).toLocaleString("en-US", {
        timeZone: this.timeZone,
        ...(sameDay ? {} : { month: "short", day: "numeric" }),
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      });
    } catch {
      return new Date(ms).toISOString();
    }
  }

  // ---------- resume timer (canary first) ----------

  arm() {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.settings.autoResume) return;
    const waiting = Object.values(this.state.pendingResumes).filter((entry) => !this.inFlight.has(entry.scopeKey) && !this.canaries.has(entry.holdKey));
    if (!waiting.length) return;
    const next = Math.min(...waiting.map((entry) => entry.resumeAtMs));
    // In short steps (fire() with nothing due arms again): a timer stands still while the computer sleeps.
    const delay = Math.max(0, Math.min(MAX_WAIT_MS, next - this.clock()));
    this.timer = this.timers.setTimeout(() => { this.timer = null; void this.fire().catch((error) => this.log.warn?.(`recovery resume: ${error.message}`)); }, delay);
    this.timer?.unref?.();
  }

  /** Fire due resumes: per hold, one canary while the hold is unproven; all at once once it is released. */
  async fire() {
    if (this.stopped) return;
    const now = this.clock();
    const due = Object.values(this.state.pendingResumes).filter((entry) => entry.resumeAtMs <= now && !this.inFlight.has(entry.scopeKey));
    const groups = new Map();
    for (const entry of due) {
      if (!groups.has(entry.holdKey)) groups.set(entry.holdKey, []);
      groups.get(entry.holdKey).push(entry);
    }
    const dispatches = [];
    for (const [holdKey, entries] of groups) {
      if (this.canaries.has(holdKey)) continue;
      const hold = this.state.holds[holdKey];
      if (hold && hold.nextProbeAtMs > now) {
        await this.mutate((state) => {
          for (const entry of entries) if (state.pendingResumes[entry.scopeKey]) state.pendingResumes[entry.scopeKey].resumeAtMs = hold.nextProbeAtMs;
          return state;
        });
        continue;
      }
      entries.sort((a, b) => a.failedAtMs - b.failedAtMs);
      if (hold) {
        this.canaries.add(holdKey);
        dispatches.push(this.dispatch(entries[0], holdKey));
      } else {
        for (const entry of entries) dispatches.push(this.dispatch(entry, ""));
      }
    }
    this.arm();
    await Promise.all(dispatches);
  }

  async dispatch(entry, canaryKey) {
    this.inFlight.add(entry.scopeKey);
    try {
      const outcome = await this.dispatchResume(entry);
      if (outcome === "skipped") {
        // The chat became a worker chat (orchestrator-owned): never resumed by the runner.
        await this.mutate((state) => {
          if (state.pendingResumes[entry.scopeKey]?.deliveryId === entry.deliveryId) delete state.pendingResumes[entry.scopeKey];
          return state;
        });
      } else if (outcome === "busy") {
        await this.mutate((state, now) => {
          const current = state.pendingResumes[entry.scopeKey];
          if (current && current.deliveryId === entry.deliveryId) current.resumeAtMs = now + BUSY_RETRY_MS;
          return state;
        });
      } else if (outcome?.stopReason === "error" && !outcome?.restarted && !outcome?.recoveryLimit && !outcome?.recovery) {
        // Not a quota failure: the resume ran and failed for another reason; don't retry it.
        await this.mutate((state) => {
          if (state.pendingResumes[entry.scopeKey]?.deliveryId === entry.deliveryId) delete state.pendingResumes[entry.scopeKey];
          return state;
        });
      }
    } catch (error) {
      this.log.warn?.(`recovery resume ${entry.scopeKey}: ${error.message}`);
      await this.mutate((state) => {
        if (state.pendingResumes[entry.scopeKey]?.deliveryId === entry.deliveryId) delete state.pendingResumes[entry.scopeKey];
        return state;
      });
    } finally {
      this.inFlight.delete(entry.scopeKey);
      if (canaryKey) this.canaries.delete(canaryKey);
      this.arm();
    }
  }

  // ---------- status ----------

  snapshot() {
    const now = this.clock();
    const { autoResume, backupRuntime, backupModel, backupProfile } = this.settings;
    return {
      enabled: this.enabled,
      settings: { autoResume, backupRuntime, backupModel, backupProfile },
      holds: Object.values(this.state.holds).map((hold) => ({ ...hold, active: hold.nextProbeAtMs > now })),
      pendingResumes: Object.values(this.state.pendingResumes).map(({ replayEvents, ...entry }) => ({ ...entry, replayEvents: replayEvents?.length ?? 0, inFlight: this.inFlight.has(entry.scopeKey) })),
      failovers: Object.values(this.state.failovers),
      checkedAtMs: now,
    };
  }

  /** One line for /status, or "". */
  statusLine(key) {
    if (!this.enabled || !key) return "";
    const parts = [];
    const fo = Object.values(this.state.failovers).find((entry) => inScope(entry.scopeKey, key) || inScope(key, entry.scopeKey));
    if (fo) {
      const hold = this.anyHold(fo.primary);
      parts.push(`on ${runtimeTitle(fo.backup.target)} while ${runtimeTitle(fo.primary.target)} is at its usage limit${hold?.resetsAtMs ? ` (resets ${this.formatTime(hold.resetsAtMs)})` : ""}`);
    }
    const pending = this.state.pendingResumes[key];
    if (pending) parts.push(`auto-resume armed for ${this.formatTime(pending.resumeAtMs)}`);
    if (!parts.length) {
      const held = Object.values(this.state.holds).filter((hold) => hold.nextProbeAtMs > this.clock());
      if (held.length) parts.push(`${held.map((hold) => runtimeTitle(hold.target)).join(", ")} at its usage limit`);
    }
    return parts.length ? `Quota recovery: ${parts.join("; ")}.` : "";
  }
}
