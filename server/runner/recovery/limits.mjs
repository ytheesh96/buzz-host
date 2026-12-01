// Usage/quota limits across runtimes, normalized for quota recovery: which
// quota a failed turn hit (its hold key), and when that quota resets.
//
// The drivers already flag most limits (`result.limit`: Claude's
// rate_limit_event / 429 / refusal text, ACP's QUOTA_EXHAUSTED / 429 lines).
// This module adds what recovery needs on top: a hold key per separately
// metered quota, a validated future reset time, and a last-chance check for a
// runtime's own short quota banner the driver let through as a normal reply.
//
// Quota-meter scoping (Antigravity quota families, Claude per-model weekly
// windows vs the engine-wide 5h/weekly windows, ignoring Claude overage, and
// a 60-minute guessed hold when no reset time is named) follows OpenMausBot
// (https://github.com/milind-soni/OpenMausBot @ ed31694, Apache-2.0:
// antigravity-turn-outcome.ts antigravityQuotaFamily, limit-resets.ts,
// claude-limits.ts). The strict future-reset invariant (a reset at or before
// the failure is unknown, never an instant retry) follows t3code
// (pingdotgg/t3code, MIT: UsageLimitRecoveryWorker.ts).
import { formatTarget } from "../drivers/acp/targets.mjs";

/** A reset further off than this (Google's longest window is a week) is not a reset time. */
export const MAX_RESET_AHEAD_MS = 8 * 24 * 3_600_000;
/** A reply longer than this is never read as a quota banner. */
export const BANNER_MAX_CHARS = 400;

const WEEKDAYS = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_UNIT_MS = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const RELATIVE_UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

// Antigravity's own banner ("⚠ Individual quota reached. Resets in 2h14m.").
const AGY_BANNER = /^[⚠‼]?️?\s*(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b/i;
const RESETS_IN = /\bResets?\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+)/i;
// Claude's own refusals (as drivers/claude/protocol.mjs LIMIT_REFUSAL).
const CLAUDE_BANNER = /^(?:Claude AI usage limit reached\|\s*\d{9,13}\b|You(?:'|’)ve hit your (?:\d+-hour |five-hour |weekly |session |opus |sonnet )?limit\b|Out of (?:extra )?usage\b)/i;
// Hermes reports a failed provider call as its whole reply.
const HERMES_BANNER = /^\W*(?:API (?:call |request )?(?:failed|error)|Error(?: code)?:|HTTP \d{3}:|Request failed|Provider error)[^\n]{0,400}?\b(?:HTTP 429|Error code: 429|status(?: code)?:? 429|rate[- ]?limit(?:ed)?|usage limit|quota (?:exceeded|exhausted)|insufficient_quota|RESOURCE_EXHAUSTED|(?:5[- ]?hour|weekly|monthly) limit)/i;
/** Broad: only for text a driver already marked as an error. */
const ERROR_LIMIT = /usage[-_ ]?limit|rate[-_ ]?limit|quota[_ ](?:exceeded|exhausted)|insufficient_quota|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|too many requests|\b429\b|limit reached|hit your limit|credits? (?:are )?required|out of (?:extra )?usage|out of credits/i;
const RATE_ONLY = /rate[-_ ]?limit|too many requests|retry-?after|retryDelay/i;
const CREDITS = /credits? (?:are )?required|credits_required|out[_ ]of[_ ]credits|credit balance is too low/i;

const validFuture = (ms, now) => Number.isFinite(ms) && ms > now && ms <= now + MAX_RESET_AHEAD_MS;

/** Epoch seconds or ms (> 1e12 is ms) as ms, or NaN. */
function epochMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Number.NaN;
  return n > 1e12 ? n : n * 1000;
}

function goDurationMs(text) {
  let ms = 0;
  let any = false;
  for (const [, amount, unit] of String(text).matchAll(GO_DURATION_PART)) {
    ms += Number(amount) * (GO_UNIT_MS[unit] ?? 0);
    any = true;
  }
  return any ? ms : Number.NaN;
}

function relativeMs(text) {
  let ms = 0;
  let any = false;
  for (const [, amount, unit] of String(text).matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) {
    ms += Number(amount) * RELATIVE_UNIT_MS[unit[0].toLowerCase()];
    any = true;
  }
  return any ? ms : Number.NaN;
}

/** UTC offset (ms) of `timeZone` at instant `ms`. */
function zoneOffsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant a wall-clock time in `timeZone` names (two offset passes, so DST edges resolve). */
function zonedToUtc({ year, month, day, hour, minute }, timeZone) {
  const guess = Date.UTC(year, month, day, hour, minute);
  let at = guess - zoneOffsetMs(guess, timeZone);
  at = guess - zoneOffsetMs(at, timeZone);
  return at;
}

function zonedDate(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((part) => part.type === type)?.value);
  const year = get("year");
  const month = get("month") - 1;
  const day = get("day");
  return { year, month, day, weekday: new Date(Date.UTC(year, month, day)).getUTCDay() };
}

function validZone(zone) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

/**
 * A wall-clock reset in text ("resets 3:40 PM", "resets Nov 30, 8pm
 * (America/New_York)", "resets at 14:00 UTC", "resets Dec 2 at 5am"), or NaN.
 */
function wallClockMs(text, now, defaultZone) {
  const match = /\bresets?\b(?:\s+(?:at|on))?\s+([^|\n]{1,80})/i.exec(String(text));
  if (!match) return Number.NaN;
  const phrase = match[1];
  let zone = defaultZone;
  const named = /\(([A-Za-z_]+\/[A-Za-z_/+-]+|UTC|GMT)\)/.exec(phrase)?.[1] ?? (/\b(UTC|GMT)\b/.exec(phrase)?.[1]);
  if (named) zone = named === "GMT" ? "UTC" : named;
  if (!validZone(zone)) zone = "UTC";
  const dateMatch = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i.exec(phrase);
  let rest = dateMatch ? phrase.slice(0, dateMatch.index) + " " + phrase.slice(dateMatch.index + dateMatch[0].length) : phrase;
  const weekdayMatch = dateMatch ? null : /\b(sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)[a-z]*\.?(?=[\s,]|$)/i.exec(rest);
  if (weekdayMatch) rest = rest.slice(0, weekdayMatch.index) + " " + rest.slice(weekdayMatch.index + weekdayMatch[0].length);
  const time = /(?:^|[\s,])(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=$|[\s,.()])/i.exec(rest);
  if (!time) return Number.NaN;
  let hour = Number(time[1]);
  const minute = Number(time[2] ?? 0);
  const meridiem = (time[3] ?? "").replace(/\./g, "").toLowerCase();
  if (!meridiem && time[2] === undefined) return Number.NaN; // a bare number is not a time
  if (minute > 59 || hour > 24 || (meridiem && (hour < 1 || hour > 12))) return Number.NaN;
  if (meridiem === "pm" && hour !== 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  const today = zonedDate(now, zone);
  let day = { ...today };
  if (dateMatch) {
    day = { year: today.year, month: MONTHS[dateMatch[1].toLowerCase()], day: Number(dateMatch[2]) };
    let at = zonedToUtc({ ...day, hour: hour % 24, minute }, zone) + (hour === 24 ? 86_400_000 : 0);
    if (at <= now) at = zonedToUtc({ ...day, year: day.year + 1, hour: hour % 24, minute }, zone) + (hour === 24 ? 86_400_000 : 0);
    return at;
  }
  if (weekdayMatch) {
    // "resets Mon 9am": the next such weekday (today, if that time is still ahead).
    const ahead = (WEEKDAYS[weekdayMatch[1].toLowerCase()] - today.weekday + 7) % 7;
    const target = new Date(Date.UTC(today.year, today.month, today.day + ahead));
    day = { year: target.getUTCFullYear(), month: target.getUTCMonth(), day: target.getUTCDate() };
    let at = zonedToUtc({ ...day, hour: hour % 24, minute }, zone) + (hour === 24 ? 86_400_000 : 0);
    if (at <= now) at += 7 * 86_400_000;
    return at;
  }
  let at = zonedToUtc({ ...day, hour: hour % 24, minute }, zone) + (hour === 24 ? 86_400_000 : 0);
  if (at <= now) at += 86_400_000;
  return at;
}

/**
 * When a limit resets: `{ resetsAtMs, retryAfterMs }`, each null when unknown.
 * Structured epochs/ISO first, then Go/relative durations, then a
 * wall-clock phrase. A reset not in (now, now + 8 days] is unknown, so a
 * stale or garbled time can never start an instant retry loop.
 */
export function parseResetTimeMs(text = "", structured = {}, { now = Date.now(), timeZone } = {}) {
  const raw = String(text ?? "");
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let retryAfterMs = null;
  const candidates = [];
  try {
    if (structured?.resetsAtEpoch != null) candidates.push(epochMs(structured.resetsAtEpoch));
    if (typeof structured?.resetsAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(structured.resetsAt)) candidates.push(Date.parse(structured.resetsAt));
    else if (typeof structured?.resetsAt === "number") candidates.push(epochMs(structured.resetsAt));
    const piped = /\|\s*(\d{9,13})\b/.exec(raw);
    if (piped) candidates.push(epochMs(piped[1]));
    const stamp = /\bquotaResetTimeStamp:(\d{4}-\d{2}-\d{2}T[^\s\]]+)/.exec(raw)?.[1];
    if (stamp) candidates.push(Date.parse(stamp));
    for (const at of candidates) if (validFuture(at, now)) return { resetsAtMs: at, retryAfterMs };
    const resetsIn = RESETS_IN.exec(raw)?.[1];
    if (resetsIn) {
      const at = Math.round(now + relativeMs(resetsIn));
      if (validFuture(at, now)) return { resetsAtMs: at, retryAfterMs };
    }
    const delay = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)/.exec(raw)?.[1];
    if (delay) {
      const at = Math.round(now + goDurationMs(delay));
      if (validFuture(at, now)) return { resetsAtMs: at, retryAfterMs };
    }
    const retryDelay = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)/.exec(raw)?.[1];
    if (retryDelay) {
      const ms = goDurationMs(retryDelay);
      if (ms > 0 && validFuture(now + ms, now)) retryAfterMs = Math.round(ms);
    }
    const retryAfter = /\bRetry-After:\s*(\d+)\b/i.exec(raw)?.[1];
    if (retryAfter && retryAfterMs == null) retryAfterMs = Number(retryAfter) * 1000;
    const tryAgain = /\btry again in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i.exec(raw);
    if (tryAgain && retryAfterMs == null) retryAfterMs = Number(tryAgain[1]) * RELATIVE_UNIT_MS[tryAgain[2][0].toLowerCase()];
    if (retryAfterMs != null && !(retryAfterMs > 0 && retryAfterMs <= MAX_RESET_AHEAD_MS)) retryAfterMs = null;
    const wall = wallClockMs(raw, now, zone);
    if (validFuture(wall, now)) return { resetsAtMs: wall, retryAfterMs };
  } catch {
    // A malformed date never throws out of the classifier.
  }
  return { resetsAtMs: null, retryAfterMs };
}

/** Which of Antigravity's separately metered allowances a model draws on (OpenMausBot, Apache-2.0). */
export function antigravityQuotaFamily(model = "") {
  const id = String(model ?? "");
  if (!id) return "";
  if (!/^gemini-/i.test(id)) return "shared";
  return /(?:^|-)argon(?:-|$)/i.test(id) ? "gemini-argon" : /(?:^|-)carbon(?:-|$)/i.test(id) ? "gemini-carbon" : "gemini";
}

/** A Hermes model id's provider: "opencode-go:x" → "opencode-go", "custom:<name>:x" → "custom:<name>" (plugin/src/ui.js providerOf). */
export function hermesProvider(model = "") {
  const parts = String(model ?? "").split(":");
  if (parts.length < 2 || !parts[0]) return "";
  return parts[0] === "custom" && parts.length > 2 ? `${parts[0]}:${parts[1]}` : parts[0];
}

/** Claude's per-model weekly window for a model id ("seven_day_opus" for an Opus model), or "". */
export function claudeModelWindow(model = "") {
  const id = String(model ?? "").toLowerCase();
  if (id.includes("opus")) return "seven_day_opus";
  if (id.includes("sonnet")) return "seven_day_sonnet";
  return "";
}

const MODEL_WINDOW = /^seven_day_(?!overage)[a-z]+$/;

/**
 * The quota a limit holds: `{ holdKey, scope }`. Claude: credits per model,
 * per-model weekly windows, else the whole account. Antigravity: its quota
 * family. Hermes: the profile's provider. Unknown model → the engine.
 */
export function meterKeyFor({ runtime = "", profile = "", model = "", limit = {} } = {}) {
  if (runtime === "claude") {
    if (limit.errorKind === "credits") return { holdKey: `claude:credits:${model || "default"}`, scope: "credits" };
    if (MODEL_WINDOW.test(String(limit.window ?? ""))) return { holdKey: `claude:model:${limit.window}`, scope: "model" };
    return { holdKey: "claude:engine", scope: "engine" };
  }
  if (runtime === "antigravity") {
    const family = antigravityQuotaFamily(model);
    return family ? { holdKey: `antigravity:family:${family}`, scope: "family" } : { holdKey: "antigravity:engine", scope: "engine" };
  }
  if (runtime === "hermes") {
    const provider = hermesProvider(model);
    return provider ? { holdKey: `hermes:${profile}:${provider}`, scope: "provider" } : { holdKey: `hermes:${profile}:engine`, scope: "engine" };
  }
  return { holdKey: `${runtime || "unknown"}:engine`, scope: "engine" };
}

/** True when `hold` blocks a turn on `target` (a formatTarget string) with `model`. */
export function holdApplies(hold, { target = "", runtime = "", profile = "", model = "" } = {}) {
  if (!hold || hold.target !== target) return false;
  if (hold.scope === "engine") return true;
  if (model === "" && (hold.requestedModel ?? "") === "") return true;
  if (hold.scope === "model") return claudeModelWindow(model) === hold.window;
  return meterKeyFor({ runtime, profile, model, limit: { errorKind: hold.errorKind, window: hold.window } }).holdKey === hold.holdKey;
}

/** A tool-free, single-paragraph short reply that is wholly the runtime's own quota banner. */
function bannerOf(runtime, text, hadTool) {
  const reply = String(text ?? "").trim();
  if (hadTool || !reply || reply.length > BANNER_MAX_CHARS || /\n\s*\n/.test(reply)) return "";
  if (runtime === "claude") return CLAUDE_BANNER.test(reply) ? reply : "";
  if (runtime === "antigravity") {
    if (AGY_BANNER.test(reply)) return reply;
    return RESETS_IN.test(reply) && /^[^.]{0,120}\b(?:quota|usage limit|rate limit)\b/i.test(reply) ? reply : "";
  }
  if (runtime === "hermes") return HERMES_BANNER.test(reply) ? reply : "";
  return "";
}

/**
 * The normalized limit a finished turn hit, or null. Uses the driver's
 * `result.limit` when set; otherwise a driver-marked error naming a quota,
 * or a short tool-free reply that is wholly a quota banner. Ordinary replies
 * that talk about 429s or limits are never limits.
 */
export function classifyTurnLimit({ runtime = "", profile = "", model = "", requestedModel = model, result = {}, now = Date.now(), timeZone } = {}) {
  if (!result || ["cancelled", "canceled"].includes(result.stopReason)) return null;
  const driverLimit = result.limit && typeof result.limit === "object" ? result.limit : null;
  let message = "";
  let errorKind = "";
  if (driverLimit) {
    message = String(driverLimit.message || result.error || "");
    errorKind = driverLimit.errorKind || "usage_limit";
  } else if (result.stopReason === "error" && result.error && ERROR_LIMIT.test(String(result.error))) {
    message = String(result.error);
    errorKind = RATE_ONLY.test(message) && !/usage|quota|credit|limit reached|hit your/i.test(message) ? "rate_limit" : "usage_limit";
  } else if (runtime === "antigravity" && result.stopReason === "refusal") {
    message = String(result.text || result.error || "Antigravity quota exhausted");
    errorKind = "usage_limit";
  } else if (["end_turn", "refusal", "max_tokens"].includes(result.stopReason)) {
    message = bannerOf(runtime, result.text, result.hadTool === true);
    if (!message) return null;
    errorKind = RATE_ONLY.test(message) && !/usage|quota|limit/i.test(message) ? "rate_limit" : "usage_limit";
  } else {
    return null;
  }
  if (driverLimit?.credits === true || driverLimit?.scope === "credits" || CREDITS.test(message)) errorKind = "credits";
  const window = driverLimit?.window ?? null;
  // A credits stop doesn't end at a quota reset: no auto-resume on a billing-period guess.
  const reset = errorKind === "credits" ? { resetsAtMs: null, retryAfterMs: null } : parseResetTimeMs(`${message} ${driverLimit?.resetsAtText ? `resets ${driverLimit.resetsAtText}` : ""}`, {
    resetsAtEpoch: driverLimit?.resetsAtEpoch,
    resetsAt: driverLimit?.resetsAt,
  }, { now, timeZone });
  const usedModel = String(model ?? "");
  const { holdKey, scope } = meterKeyFor({ runtime, profile, model: usedModel || requestedModel, limit: { errorKind, window } });
  return {
    runtime,
    target: formatTarget(runtime, runtime === "hermes" ? profile : ""),
    errorKind,
    scope,
    holdKey,
    window,
    model: usedModel,
    requestedModel: String(requestedModel ?? ""),
    resetsAtMs: reset.resetsAtMs,
    resetsAtIso: reset.resetsAtMs != null ? new Date(reset.resetsAtMs).toISOString() : "",
    resetsAtText: String(driverLimit?.resetsAtText ?? ""),
    retryAfterMs: reset.retryAfterMs,
    message: message.slice(0, 500),
  };
}
