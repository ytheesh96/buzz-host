// Claude's own timers, mirrored so the owner can see them (owner decision 2026-12-12).
//
// Hosted Claude agents may use CronCreate, CronDelete, CronList and ScheduleWakeup.
// Claude reports pending timers only as tool_use/tool_result pairs in the stream
// (verified on CLI 2.1.337), so this ledger reads those pairs:
//   - CronCreate {cron, prompt, recurring} → "Scheduled one-shot task <id> (…). Next run: …"
//     or "Scheduled recurring job <id> (…). … Auto-expires after 30 days."
//   - ScheduleWakeup {delaySeconds, prompt, reason, stop} → "Next wakeup scheduled for 06:35:00 (in 83s)."
//     One per session: a new one replaces the last; `stop: true` ends it.
//   - CronDelete {id} → the job is gone.
// A fire arrives as an autonomous turn (`command_lifecycle started` with
// `wakeup_source`: `loop_wakeup` for ScheduleWakeup, `schedule_wakeup` for cron);
// `fired()` clears a one-shot and moves a recurring job to its next run.
//
// Claude restores CronCreate jobs when it resumes the session (`--resume`), so
// they are never fired from here. A ScheduleWakeup lives only in the process
// that set it: the session pool delivers one whose process is gone.
//
// The owner can cancel a timer (buzz-host `timers.cancel` → control op
// `timer_cancel` → `cancel()`). It leaves the ledger, and a tombstone stays in
// `cancelled` until the timer could no longer fire: a live Claude process (or a
// resumed one, which restores its crons) may still fire it, and the session pool
// stops that turn instead of running it (`suppressed()`).
//
// While the owner has Claude turned off nothing fires, and nothing is dropped
// for being late: on again, a recurring job goes on at its next run, and what
// was due once is marked `missed`, for the session pool to deliver.
//
// Persisted to <agentDir>/runtime-timers.json, keyed by scope and session id.
import fs from "node:fs/promises";
import path from "node:path";

export const TIMERS_FILE = "runtime-timers.json";
/** Claude auto-expires a recurring job after 30 days. */
export const RECURRING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** ScheduleWakeup's delay is clamped to [60, 3600] s by Claude. */
export const WAKEUP_MIN_S = 60;
export const WAKEUP_MAX_S = 3600;
/** A fire is matched to the job due within this much of it. */
export const FIRE_MATCH_MS = 3 * 60_000;
/** A job whose run passed this long ago without a fire seen is stale (one-shot: dropped). */
export const STALE_AFTER_MS = 10 * 60_000;
/** Guest (shared-access) agents: at most this many timers, and none more often than every 5 min. */
export const GUEST_TIMER_CAPS = Object.freeze({ maxTimers: 5, minIntervalMs: 5 * 60_000 });
const PROMPT_CAP = 500;

export const TIMER_TOOLS = Object.freeze(["CronCreate", "CronDelete", "ScheduleWakeup"]);

// ---------- cron (5 fields, local time, as CronCreate takes it) ----------

const FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] },
  { min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
];

function fieldValue(text, spec) {
  const lower = text.toLowerCase();
  const named = spec.names?.indexOf(lower) ?? -1;
  if (named >= 0) return spec.min === 1 ? named + 1 : named;
  if (!/^\d+$/.test(text)) throw new Error(`bad cron value ${text}`);
  const value = Number(text);
  if (value < spec.min || value > spec.max) throw new Error(`cron value ${text} out of range`);
  return value;
}

function parseField(text, spec) {
  const values = new Set();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step ${part}`);
    let lo;
    let hi;
    if (range === "*") { lo = spec.min; hi = spec.max; }
    else if (range.includes("-")) {
      const [a, b] = range.split("-");
      lo = fieldValue(a, spec);
      hi = fieldValue(b, spec);
      if (hi < lo) throw new Error(`bad cron range ${range}`);
    } else {
      lo = fieldValue(range, spec);
      hi = stepText === undefined ? lo : spec.max;
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

/** Parse a 5-field cron expression. Throws on anything else. */
export function parseCron(expression) {
  const parts = String(expression ?? "").trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("cron needs 5 fields");
  const [minute, hour, dom, month, dow] = parts.map((part, i) => parseField(part, FIELDS[i]));
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { minute, hour, dom, month, dow, domAny: parts[2] === "*", dowAny: parts[4] === "*" };
}

function dayMatches(cron, date) {
  const dom = cron.dom.has(date.getDate());
  const dow = cron.dow.has(date.getDay());
  // Vixie cron: with both restricted, either one matches.
  if (!cron.domAny && !cron.dowAny) return dom || dow;
  return dom && dow;
}

/** The first run strictly after `after` (ms), in local time; null within ~4 years. */
export function nextCronRun(expression, after) {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const date = new Date(after);
  date.setSeconds(0, 0);
  date.setMinutes(date.getMinutes() + 1);
  const limit = after + 4 * 366 * 24 * 60 * 60 * 1000;
  while (date.getTime() <= limit) {
    if (!cron.month.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(cron, date)) {
      date.setDate(date.getDate() + 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cron.hour.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!cron.minute.has(date.getMinutes())) {
      date.setMinutes(date.getMinutes() + 1, 0, 0);
      continue;
    }
    return date.getTime();
  }
  return null;
}

/** The shortest gap between a cron's runs over its next `count` runs (ms); Infinity for one run or none. */
export function cronMinInterval(expression, from, count = 48) {
  let previous = nextCronRun(expression, from);
  let shortest = Infinity;
  for (let i = 1; previous !== null && i < count; i++) {
    const next = nextCronRun(expression, previous);
    if (next === null) break;
    shortest = Math.min(shortest, next - previous);
    previous = next;
  }
  return shortest;
}

/** How far `at` is from the cron's nearest run (ms); Infinity beyond FIRE_MATCH_MS or for a bad expression. */
export function cronRunDistance(expression, at) {
  let best = Infinity;
  try {
    const cron = parseCron(expression);
    for (let run = nextCronRun(cron, at - FIRE_MATCH_MS - 60_000); run !== null && run <= at + FIRE_MATCH_MS; run = nextCronRun(cron, run)) {
      if (Math.abs(run - at) <= FIRE_MATCH_MS) best = Math.min(best, Math.abs(run - at));
    }
  } catch { return Infinity; }
  return best;
}

// ---------- tool results ----------

const text = (value) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));

/** The job id in a CronCreate result ("Scheduled one-shot task f5d2d30d (…)"). */
export function cronJobIdOf(result) {
  return text(result).match(/\b(?:task|job)\s+([0-9A-Za-z_-]{4,40})\b/)?.[1] ?? "";
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A CronCreate result's first run ("Next run: Dec 12 6:37am", local time, no
 * year) as ms, or null. Claude's own word beats our cron reading for the first run.
 */
export function nextRunOf(result, now) {
  const match = text(result).match(/Next run:\s*([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1].toLowerCase());
  if (month < 0) return null;
  let hour = Number(match[3]);
  const meridiem = (match[5] ?? "").toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  const year = new Date(now).getFullYear();
  for (const y of [year, year + 1]) {
    const at = new Date(y, month, Number(match[2]), hour, Number(match[4])).getTime();
    // A run is never more than a minute in the past; Dec → Jan rolls the year.
    if (at >= now - 60_000) return at;
  }
  return null;
}

/** Seconds until a ScheduleWakeup fires, from its result ("… (in 83s)"), else null. */
export function wakeupDelayOf(result) {
  const match = text(result).match(/\(in\s+(\d+)\s*s\)/i);
  return match ? Number(match[1]) : null;
}

const clampDelay = (seconds) => Math.min(WAKEUP_MAX_S, Math.max(WAKEUP_MIN_S, Number(seconds) || WAKEUP_MIN_S));
const cap = (value) => {
  const s = String(value ?? "").trim();
  return s.length > PROMPT_CAP ? `${s.slice(0, PROMPT_CAP)}…` : s;
};

/**
 * Why a guest agent may not set this timer ("" = it may). `count` is how many
 * timers the agent already has; `replacing` whether a ScheduleWakeup replaces
 * one of them (Claude keeps one per session).
 */
export function guestTimerDenial(tool, input = {}, { count = 0, replacing = false, now = Date.now(), caps = GUEST_TIMER_CAPS } = {}) {
  const minutes = Math.round(caps.minIntervalMs / 60_000);
  if (tool === "ScheduleWakeup") {
    if (input?.stop === true) return "";
    if (count - (replacing ? 1 : 0) >= caps.maxTimers) return `This agent already has ${count} timers, the most a shared agent may have (${caps.maxTimers}). Cancel one with CronDelete first, or use Buzz Attention.`;
    // A wakeup re-arms itself each tick, so it is a loop: the same floor as a recurring job.
    if (clampDelay(input?.delaySeconds) * 1000 < caps.minIntervalMs) return `A shared agent's ScheduleWakeup must be at least ${minutes} minutes away (it repeats each time it fires).`;
    return "";
  }
  if (tool === "CronCreate") {
    if (count >= caps.maxTimers) return `This agent already has ${count} timers, the most a shared agent may have (${caps.maxTimers}). Cancel one with CronDelete first, or use Buzz Attention.`;
    if (input?.recurring !== false) {
      let gap;
      try { gap = cronMinInterval(String(input?.cron ?? ""), now); } catch { return ""; }
      if (gap < caps.minIntervalMs) return `A shared agent's recurring job may run at most every ${minutes} minutes; "${input?.cron}" runs more often.`;
    } else {
      // The same floor for a one-shot, or one-shots chained a minute apart would make a loop.
      let next;
      try { next = nextCronRun(String(input?.cron ?? ""), now); } catch { return ""; }
      if (next !== null && next - now < caps.minIntervalMs) return `A shared agent's one-shot job must be at least ${minutes} minutes away; "${input?.cron}" runs sooner.`;
    }
  }
  return "";
}

// ---------- the ledger ----------

/** The scope fields a timer needs to reach its chat again after a restart. */
function scopeSnapshot(scope) {
  if (!scope || typeof scope !== "object") return null;
  const out = {};
  for (const key of ["key", "kind", "channelId", "root", "replyTo"]) if (typeof scope[key] === "string" && scope[key]) out[key] = scope[key];
  return out.key ? out : null;
}

export class RuntimeTimers {
  constructor({ agentDir = "", clock = Date.now, log = console, onChange = () => {}, readOnly = false, offPeriods = [] } = {}) {
    /** When Claude was turned off: [[from, to]] in ms, `to` null while it is (claude-switch.mjs). Null: not known yet, so nothing is dropped for being late. */
    this.offPeriods = offPeriods;
    this.file = agentDir ? path.join(agentDir, TIMERS_FILE) : "";
    /** buzz-host reading a stopped agent's ledger: never write it. */
    this.readOnly = readOnly === true;
    this.clock = clock;
    this.log = log;
    this.onChange = onChange;
    /** scopeKey → sessionId → { scope, timers: { id → entry } } */
    this.scopes = {};
    /** Timers the owner cancelled that Claude may still fire: [{scopeKey, sessionId, id, kind, cron?, recurring, nextFireAt, expiresAt?, cancelledAt}]. */
    this.cancelled = [];
    /** tool_use id → { tool, input, scopeKey, sessionId, scope } until its result. */
    this.pending = new Map();
    this.writing = Promise.resolve();
    this.loaded = false;
  }

  async load() {
    if (this.loaded || !this.file) { this.loaded = true; return this; }
    this.loaded = true;
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (parsed?.version === 1 && parsed.scopes && typeof parsed.scopes === "object") this.scopes = parsed.scopes;
      if (parsed?.version === 1 && Array.isArray(parsed.cancelled)) this.cancelled = parsed.cancelled.filter((tomb) => tomb && typeof tomb === "object" && tomb.scopeKey && tomb.sessionId && tomb.id);
      // A new runner: no process holds a ScheduleWakeup any more (Claude does not restore them).
      for (const sessions of Object.values(this.scopes)) for (const slot of Object.values(sessions ?? {})) if (slot?.timers?.wakeup) slot.timers.wakeup.lost = true;
    } catch (error) {
      if (error?.code !== "ENOENT") this.log.warn?.(`runtime timers: can't read ${this.file} (${error.message}); starting empty`);
    }
    this.prune();
    return this;
  }

  slot(scopeKey, sessionId, scope) {
    this.scopes[scopeKey] ??= {};
    const slot = (this.scopes[scopeKey][sessionId] ??= { scope: scopeSnapshot(scope) ?? { key: scopeKey }, timers: {} });
    const snap = scopeSnapshot(scope);
    if (snap) slot.scope = snap;
    return slot;
  }

  changed() {
    if (this.file && !this.readOnly) {
      const data = JSON.stringify({ version: 1, scopes: this.scopes, ...(this.cancelled.length ? { cancelled: this.cancelled } : {}) });
      this.writing = this.writing.then(async () => {
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, data, { mode: 0o600 });
        await fs.rename(tmp, this.file);
      }).catch((error) => this.log.warn?.(`runtime timers: can't save (${error.message})`));
    }
    try { this.onChange(this.list()); } catch (error) { this.log.warn?.(`runtime timers: ${error.message}`); }
  }

  /** Wait for the last save (tests, shutdown). */
  flush() { return this.writing; }

  /**
   * One tool event of a Claude turn in `scopeKey`'s session `sessionId`.
   * Returns true when the ledger changed.
   */
  observe(scopeKey, sessionId, event, scope = null) {
    if (!event || !scopeKey || !sessionId) return false;
    if (event.type === "tool_start") {
      if (!TIMER_TOOLS.includes(event.name)) return false;
      const id = String(event.id ?? "");
      if (!id) return false;
      this.pending.set(id, { tool: event.name, input: event.input && typeof event.input === "object" ? event.input : {}, scopeKey, sessionId, scope });
      if (this.pending.size > 500) this.pending.delete(this.pending.keys().next().value);
      return false;
    }
    if (event.type !== "tool_result") return false;
    const id = String(event.tool_use_id ?? event.id ?? "");
    const call = this.pending.get(id);
    if (!call) return false;
    this.pending.delete(id);
    if (event.is_error) return false;
    return this.apply(call, event.preview ?? event.text ?? "");
  }

  apply({ tool, input, scopeKey, sessionId, scope }, result) {
    const now = this.clock();
    if (tool === "CronDelete") {
      const jobId = String(input.id ?? "");
      const slot = this.scopes[scopeKey]?.[sessionId];
      // Claude deleted a job the owner had cancelled: nothing left to stop.
      if (jobId && this.dropTombstones((tomb) => tomb.scopeKey === scopeKey && tomb.sessionId === sessionId && tomb.id === jobId) && !slot?.timers?.[jobId]) {
        this.changed();
        return true;
      }
      if (!jobId || !slot?.timers?.[jobId]) return false;
      delete slot.timers[jobId];
      this.tidy(scopeKey, sessionId);
      this.changed();
      return true;
    }
    if (tool === "ScheduleWakeup") {
      const slot = this.slot(scopeKey, sessionId, scope);
      const had = Boolean(slot.timers.wakeup);
      // Claude keeps one wakeup per session: a new one (or stop) replaces a cancelled one.
      this.dropTombstones((tomb) => tomb.scopeKey === scopeKey && tomb.sessionId === sessionId && tomb.kind === "wakeup");
      if (input.stop === true) {
        delete slot.timers.wakeup;
        this.tidy(scopeKey, sessionId);
        if (had) this.changed();
        return had;
      }
      const delay = wakeupDelayOf(result) ?? clampDelay(input.delaySeconds);
      slot.timers.wakeup = {
        id: "wakeup",
        kind: "wakeup",
        tool: "ScheduleWakeup",
        prompt: cap(input.prompt),
        reason: cap(input.reason),
        createdAt: now,
        nextFireAt: now + delay * 1000,
        recurring: false,
      };
      this.changed();
      return true;
    }
    if (tool === "CronCreate") {
      const jobId = cronJobIdOf(result);
      if (!jobId) return false;
      const cron = String(input.cron ?? "");
      const recurring = input.recurring !== false;
      let nextFireAt = nextRunOf(result, now);
      if (nextFireAt === null) {
        try { nextFireAt = nextCronRun(cron, now); } catch (error) { this.log.warn?.(`runtime timers: can't read cron "${cron}" (${error.message})`); }
      }
      const slot = this.slot(scopeKey, sessionId, scope);
      slot.timers[jobId] = {
        id: jobId,
        kind: "cron",
        tool: "CronCreate",
        cron,
        prompt: cap(input.prompt),
        createdAt: now,
        nextFireAt,
        recurring,
        ...(recurring ? { expiresAt: now + RECURRING_TTL_MS } : {}),
      };
      this.changed();
      return true;
    }
    return false;
  }

  tidy(scopeKey, sessionId) {
    const sessions = this.scopes[scopeKey];
    if (!sessions?.[sessionId]) return;
    if (!Object.keys(sessions[sessionId].timers ?? {}).length) delete sessions[sessionId];
    if (!Object.keys(sessions).length) delete this.scopes[scopeKey];
  }

  /**
   * Claude started an autonomous turn in this session: a timer fired. Clears a
   * one-shot (or the wakeup) and moves a recurring job to its next run.
   * Returns the matched entry (a copy), or null for a fire nothing here explains.
   */
  fired(scopeKey, sessionId, { source = "", scheduledFor = null, at = this.clock() } = {}) {
    const slot = this.scopes[scopeKey]?.[sessionId];
    if (!slot) return null;
    let match = null;
    if (source === "loop_wakeup") {
      match = slot.timers.wakeup ?? null;
      if (match) delete slot.timers.wakeup;
    } else if (source === "schedule_wakeup") {
      const due = Number.isFinite(scheduledFor) ? scheduledFor : at;
      const crons = Object.values(slot.timers).filter((entry) => entry.kind === "cron" && Number.isFinite(entry.nextFireAt));
      const nearest = (entries) => entries.filter((entry) => Math.abs(entry.nextFireAt - due) <= FIRE_MATCH_MS).sort((a, b) => Math.abs(a.nextFireAt - due) - Math.abs(b.nextFireAt - due))[0];
      // Claude doesn't say which job fired. One that just came due goes first: Claude runs recurring jobs a little late,
      // so an older one may still be waiting for its own fire. Then the longest overdue: what came due during a turn
      // fires when that turn ends. One not due yet is last, or a frequent job's next run would be taken for that fire.
      match = nearest(crons.filter((entry) => entry.nextFireAt <= due)) ?? null;
      if (!match && !this.cancelledFire(scopeKey, sessionId, { source, scheduledFor, at })) {
        match = crons.filter((entry) => !entry.missed && entry.nextFireAt < due).sort((a, b) => a.nextFireAt - b.nextFireAt)[0] ?? null;
      }
      match ??= nearest(crons) ?? null;
      if (match) {
        if (match.recurring) {
          // Only this job moves on: several due together are one fire each, and
          // the others' fires must still find them.
          match.nextFireAt = this.nextRun(match, Math.max(at, match.nextFireAt));
          match.lastFiredAt = at;
        } else {
          delete slot.timers[match.id];
        }
      }
    }
    if (!match) return null;
    this.tidy(scopeKey, sessionId);
    this.changed();
    return { ...match, scope: slot.scope };
  }

  nextRun(entry, after) {
    if (entry.expiresAt && after >= entry.expiresAt) return null;
    try {
      const next = nextCronRun(entry.cron, after);
      return next !== null && (!entry.expiresAt || next < entry.expiresAt) ? next : null;
    } catch { return null; }
  }

  /**
   * Drop what can no longer fire: expired recurring jobs, one-shots and wakeups
   * long past their time. A recurring job whose run passed moves to its next.
   * A lost wakeup stays until the pool delivers it, and so does what was due
   * once while Claude was off. What a session in `live` has is left alone: its
   * process is up and fires it, however late.
   */
  prune(now = this.clock(), live = new Set()) {
    if (this.offPeriods === null) return false;
    let dirty = false;
    for (const [scopeKey, sessions] of Object.entries(this.scopes)) {
      for (const [sessionId, slot] of Object.entries(sessions)) {
        if (live.has(sessionId)) continue;
        for (const [id, entry] of Object.entries(slot.timers ?? {})) {
          if (entry.kind === "cron" && entry.recurring) {
            if ((entry.expiresAt && now >= entry.expiresAt) || entry.nextFireAt === null) { delete slot.timers[id]; dirty = true; continue; }
            if (Number.isFinite(entry.nextFireAt) && (now - entry.nextFireAt > STALE_AFTER_MS || (entry.nextFireAt <= now && this.dueWhileOff(entry.nextFireAt)))) {
              entry.nextFireAt = this.nextRun(entry, now);
              if (entry.nextFireAt === null) delete slot.timers[id];
              dirty = true;
            }
          } else if (entry.nextFireAt <= now && this.dueWhileOff(entry.nextFireAt)) {
            if (entry.kind === "cron" && !entry.missed) { entry.missed = true; dirty = true; }
          } else if (entry.kind === "cron" && !entry.missed && (!Number.isFinite(entry.nextFireAt) || now - entry.nextFireAt > STALE_AFTER_MS)) {
            delete slot.timers[id];
            dirty = true;
          } else if (entry.kind === "wakeup" && !entry.lost && now - entry.nextFireAt > STALE_AFTER_MS) {
            // Its process is up but never fired it: nothing will.
            delete slot.timers[id];
            dirty = true;
          }
        }
        this.tidy(scopeKey, sessionId);
      }
    }
    if (this.dropTombstones((tomb) => !this.tombstoneLive(tomb, now))) dirty = true;
    if (dirty) this.changed();
    return dirty;
  }

  /** Did this run come due while Claude was off? One due a little earlier that is still here hadn't fired either. */
  dueWhileOff(at) {
    return Number.isFinite(at) && (this.offPeriods ?? []).some(([from, to]) => at >= from - STALE_AFTER_MS && (to === null || at <= to));
  }

  /** A process of this session just started. Claude restores only jobs still to come: a one-shot that came due before is Buzz's to deliver, unless Claude fires it within `graceMs`. */
  markMissed(scopeKey, sessionId, graceMs, now = this.clock()) {
    let marked = false;
    for (const entry of this.forSession(scopeKey, sessionId)) {
      if (entry.kind !== "cron" || entry.recurring || entry.missed || !Number.isFinite(entry.nextFireAt) || entry.nextFireAt > now) continue;
      entry.missed = true;
      entry.notBefore = now + graceMs;
      marked = true;
    }
    if (marked) this.changed();
    return marked;
  }

  /** The session couldn't be reopened for its runs up to `until`: a one-shot is Buzz's to deliver then, a recurring job goes on at its next run. */
  reopenFailed(scopeKey, sessionId, until, graceMs) {
    for (const entry of this.forSession(scopeKey, sessionId)) {
      if (entry.kind !== "cron" || entry.missed || !Number.isFinite(entry.nextFireAt) || entry.nextFireAt > until) continue;
      if (entry.recurring) entry.nextFireAt = this.nextRun(entry, until);
      // A message may still open the session in time, and Claude fire it.
      else Object.assign(entry, { missed: true, notBefore: Math.max(entry.nextFireAt, this.clock()) + graceMs });
    }
    this.changed();
  }

  /** What Buzz has to deliver itself, soonest first: a wakeup whose process is gone, a one-shot job Claude won't fire any more. */
  undelivered(scopeKey, sessionId) {
    return this.forSession(scopeKey, sessionId).filter((entry) => (entry.kind === "wakeup" && entry.lost) || entry.missed).sort((a, b) => a.nextFireAt - b.nextFireAt);
  }

  // ---------- the owner's cancels ----------

  /**
   * The owner cancelled one timer: it leaves the ledger, and a tombstone keeps
   * a live (or resumed) Claude process from running it. Returns the entry as
   * `list()` shows it, or null when there is no such timer.
   */
  cancel(scopeKey, sessionId, id, at = this.clock()) {
    const slot = this.scopes[scopeKey]?.[sessionId];
    const entry = slot?.timers?.[id];
    if (!entry) return null;
    const shown = this.list().find((timer) => timer.scopeKey === scopeKey && timer.sessionId === sessionId && timer.id === id) ?? null;
    delete slot.timers[id];
    this.tidy(scopeKey, sessionId);
    const tomb = {
      scopeKey,
      sessionId,
      id,
      kind: entry.kind,
      ...(entry.cron ? { cron: entry.cron } : {}),
      recurring: entry.recurring === true,
      nextFireAt: Number.isFinite(entry.nextFireAt) ? entry.nextFireAt : null,
      ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
      cancelledAt: at,
    };
    this.dropTombstones((old) => old.scopeKey === scopeKey && old.sessionId === sessionId && old.id === id);
    // A lost wakeup has no process to fire it, and a stale entry nothing will fire: no tombstone needed.
    if (!entry.lost && this.tombstoneLive(tomb, at)) this.cancelled.push(tomb);
    if (this.cancelled.length > 200) this.cancelled.splice(0, this.cancelled.length - 200);
    this.changed();
    return shown;
  }

  /** Could Claude still fire this cancelled timer at `now`? */
  tombstoneLive(tomb, now) {
    if (tomb.kind === "cron" && tomb.recurring) {
      const until = Number.isFinite(tomb.expiresAt) ? tomb.expiresAt : (Number(tomb.cancelledAt) || now) + RECURRING_TTL_MS;
      return now < until;
    }
    if (!Number.isFinite(tomb.nextFireAt)) return false;
    return now - tomb.nextFireAt <= STALE_AFTER_MS;
  }

  dropTombstones(predicate) {
    const before = this.cancelled.length;
    this.cancelled = this.cancelled.filter((tomb) => !predicate(tomb));
    return this.cancelled.length !== before;
  }

  /**
   * Claude started a turn for a timer the ledger doesn't explain (call after
   * `fired()` returned null): was it one the owner cancelled? Returns the
   * tombstone (a one-shot's is used up), or null.
   */
  suppressed(scopeKey, sessionId, fire = {}) {
    const match = this.cancelledFire(scopeKey, sessionId, fire);
    if (!match) return null;
    if (!(match.kind === "cron" && match.recurring)) {
      this.dropTombstones((tomb) => tomb === match);
      this.changed();
    }
    return { ...match };
  }

  /** The tombstone that explains this fire, or null. */
  cancelledFire(scopeKey, sessionId, { source = "", scheduledFor = null, at = this.clock() } = {}) {
    const due = Number.isFinite(scheduledFor) ? scheduledFor : at;
    const mine = this.cancelled.filter((tomb) => tomb.scopeKey === scopeKey && tomb.sessionId === sessionId && this.tombstoneLive(tomb, at));
    let match = null;
    if (source === "loop_wakeup") match = mine.find((tomb) => tomb.kind === "wakeup") ?? null;
    else if (source === "schedule_wakeup") {
      // The cancelled job due nearest the fire.
      let best = Infinity;
      for (const tomb of mine) {
        if (tomb.kind !== "cron") continue;
        const distance = tomb.recurring
          ? cronRunDistance(tomb.cron, due)
          : Number.isFinite(tomb.nextFireAt) && Math.abs(tomb.nextFireAt - due) <= FIRE_MATCH_MS ? Math.abs(tomb.nextFireAt - due) : Infinity;
        if (distance < best) { best = distance; match = tomb; }
      }
    }
    return match;
  }

  /** Remove one entry (a delivered wakeup, a stale job). */
  remove(scopeKey, sessionId, id) {
    const slot = this.scopes[scopeKey]?.[sessionId];
    if (!slot?.timers?.[id]) return false;
    delete slot.timers[id];
    this.tidy(scopeKey, sessionId);
    this.changed();
    return true;
  }

  /** Forget a session's timers (it ended: `/new`, a runtime move, a resume miss). */
  dropSession(scopeKey, sessionId, reason = "") {
    // A session that ended can't fire what the owner cancelled in it.
    const tombs = this.dropTombstones((tomb) => tomb.scopeKey === scopeKey && tomb.sessionId === sessionId);
    const slot = this.scopes[scopeKey]?.[sessionId];
    if (!slot) { if (tombs) this.changed(); return []; }
    const gone = Object.values(slot.timers ?? {});
    delete this.scopes[scopeKey][sessionId];
    this.tidy(scopeKey, sessionId);
    if (gone.length || tombs) {
      if (gone.length) this.log.log?.(`${scopeKey}: dropped ${gone.length} Claude timer(s) of session ${String(sessionId).slice(0, 8)}${reason ? ` (${reason})` : ""}`);
      this.changed();
    }
    return gone;
  }

  /** Every session with timers: [{scopeKey, sessionId, scope, timers: [entry]}]. */
  sessions() {
    const out = [];
    for (const [scopeKey, sessions] of Object.entries(this.scopes)) {
      for (const [sessionId, slot] of Object.entries(sessions)) out.push({ scopeKey, sessionId, scope: slot.scope ?? { key: scopeKey }, timers: Object.values(slot.timers ?? {}) });
    }
    return out;
  }

  forSession(scopeKey, sessionId) {
    return Object.values(this.scopes[scopeKey]?.[sessionId]?.timers ?? {});
  }

  /** The soonest run of a session's timers (ms), or null. `kind` limits it to cron or wakeup. */
  nextFire(scopeKey, sessionId, kind = "") {
    let soonest = null;
    for (const entry of this.forSession(scopeKey, sessionId)) {
      if (kind && entry.kind !== kind) continue;
      if (entry.missed) continue; // Buzz's to deliver, not Claude's to fire
      if (Number.isFinite(entry.nextFireAt) && (soonest === null || entry.nextFireAt < soonest)) soonest = entry.nextFireAt;
    }
    return soonest;
  }

  count() {
    let n = 0;
    for (const sessions of Object.values(this.scopes)) for (const slot of Object.values(sessions)) n += Object.keys(slot.timers ?? {}).length;
    return n;
  }

  /** The waiting list buzz-host shows the owner (soonest first). */
  list() {
    const out = [];
    for (const { scopeKey, sessionId, scope, timers } of this.sessions()) {
      for (const entry of timers) {
        out.push({
          id: entry.id,
          kind: entry.kind,
          tool: entry.tool,
          scopeKey,
          sessionId,
          ...(scope?.channelId ? { channelId: scope.channelId } : {}),
          ...(scope?.root ? { root: scope.root } : {}),
          prompt: entry.prompt,
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.cron ? { cron: entry.cron } : {}),
          recurring: entry.recurring === true,
          createdAt: entry.createdAt,
          nextFireAt: entry.nextFireAt ?? null,
          ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
          ...(entry.lost ? { lost: true } : {}),
        });
      }
    }
    return out.sort((a, b) => (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity));
  }

  /** Mark a session's wakeup lost (its process exited; Claude won't fire it). */
  markWakeupLost(scopeKey, sessionId) {
    const entry = this.scopes[scopeKey]?.[sessionId]?.timers?.wakeup;
    if (!entry || entry.lost) return null;
    entry.lost = true;
    this.changed();
    return entry;
  }
}
