// TMPDIR=/tmp node --test server/runner/recovery/limits.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { antigravityQuotaFamily, classifyTurnLimit, holdApplies, meterKeyFor, parseResetTimeMs } from "./limits.mjs";
import { detectLimit, rejectedWindow } from "../drivers/claude/protocol.mjs";

const NOW = Date.parse("2026-11-30T12:00:00Z"); // a Monday
const iso = (text, structured = {}, timeZone = "UTC") => {
  const { resetsAtMs } = parseResetTimeMs(text, structured, { now: NOW, timeZone });
  return resetsAtMs == null ? null : new Date(resetsAtMs).toISOString();
};

test("parseResetTimeMs: structured epochs, piped CLI form, Antigravity timestamps and delays", () => {
  assert.equal(iso("", { resetsAtEpoch: 1796050800 }), "2026-11-30T15:00:00.000Z");
  assert.equal(iso("", { resetsAtEpoch: 1796050800000 }), "2026-11-30T15:00:00.000Z");
  assert.equal(iso("", { resetsAt: "2026-11-30T18:00:00Z" }), "2026-11-30T18:00:00.000Z");
  assert.equal(iso("Claude AI usage limit reached|1796050800"), "2026-11-30T15:00:00.000Z");
  assert.equal(iso("reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-30T20:00:00Z]"), "2026-11-30T20:00:00.000Z");
  assert.equal(iso("quotaResetDelay:1h30m"), "2026-11-30T13:30:00.000Z");
  assert.equal(iso("Resets in 2h15m30s"), "2026-11-30T14:15:30.000Z");
  assert.equal(iso("Resets in 4h 12m"), "2026-11-30T16:12:00.000Z");
  assert.equal(iso("Resets in 45s"), "2026-11-30T12:00:45.000Z");
});

test("parseResetTimeMs: wall-clock phrases with zones, dates, weekdays and roll-forward", () => {
  assert.equal(iso("You've hit your limit · resets 3:40 PM"), "2026-11-30T15:40:00.000Z");
  assert.equal(iso("resets 9am"), "2026-12-01T09:00:00.000Z", "a time already past today is tomorrow");
  assert.equal(iso("resets Nov 30, 8pm (America/New_York)"), "2026-12-01T01:00:00.000Z");
  assert.equal(iso("resets at 14:00 UTC", {}, "Europe/Berlin"), "2026-11-30T14:00:00.000Z");
  assert.equal(iso("resets 3pm", {}, "Europe/Berlin"), "2026-11-30T14:00:00.000Z", "the default zone applies");
  assert.equal(iso("resets Dec 2 at 5am"), "2026-12-02T05:00:00.000Z");
  assert.equal(iso("Weekly limit reached ∙ resets Wed 9am"), "2026-12-02T09:00:00.000Z");
  assert.equal(iso("Weekly limit reached ∙ resets Mon 9am"), "2026-12-07T09:00:00.000Z", "a weekday time already past is next week");
});

test("parseResetTimeMs: retry hints, and stale / far / malformed resets are unknown (never instant retry)", () => {
  assert.deepEqual(parseResetTimeMs("HTTP 429 Retry-After: 120", {}, { now: NOW }), { resetsAtMs: null, retryAfterMs: 120_000 });
  assert.deepEqual(parseResetTimeMs("retryDelay:45s", {}, { now: NOW }), { resetsAtMs: null, retryAfterMs: 45_000 });
  assert.equal(parseResetTimeMs("try again in 5 minutes", {}, { now: NOW }).retryAfterMs, 300_000);
  assert.equal(iso("", { resetsAtEpoch: Math.floor(NOW / 1000) - 60 }), null, "past");
  assert.equal(iso("", { resetsAtEpoch: Math.floor(NOW / 1000) }), null, "now is not the future");
  assert.equal(iso("", { resetsAtEpoch: Math.floor(NOW / 1000) + 9 * 86_400 }), null, "more than 8 days ahead");
  assert.equal(iso("resets 2"), null, "a bare number is not a time");
  assert.equal(iso("resets 25:99 PM"), null);
  assert.equal(iso("quotaResetTimeStamp:not-a-dateT]"), null);
  assert.doesNotThrow(() => parseResetTimeMs("resets Foo 31, 13pm (Not/AZone)", { resetsAt: "garbage" }, { now: NOW }));
});

test("meterKeyFor + antigravityQuotaFamily: separately metered quotas", () => {
  assert.equal(antigravityQuotaFamily("gemini-3-pro"), "gemini");
  assert.equal(antigravityQuotaFamily("gemini-3-argon-flash"), "gemini-argon");
  assert.equal(antigravityQuotaFamily("gemini-carbon-2"), "gemini-carbon");
  assert.equal(antigravityQuotaFamily("claude-sonnet-4-6"), "shared");
  assert.equal(antigravityQuotaFamily(""), "");
  assert.deepEqual(meterKeyFor({ runtime: "antigravity", model: "gpt-5" }), { holdKey: "antigravity:family:shared", scope: "family" });
  assert.deepEqual(meterKeyFor({ runtime: "antigravity", model: "" }), { holdKey: "antigravity:engine", scope: "engine" });
  assert.deepEqual(meterKeyFor({ runtime: "claude", limit: { window: "seven_day_opus" } }), { holdKey: "claude:model:seven_day_opus", scope: "model" });
  assert.deepEqual(meterKeyFor({ runtime: "claude", limit: { window: "seven_day_overage" } }), { holdKey: "claude:engine", scope: "engine" });
  assert.deepEqual(meterKeyFor({ runtime: "claude", limit: { window: "five_hour" } }), { holdKey: "claude:engine", scope: "engine" });
  assert.deepEqual(meterKeyFor({ runtime: "claude", model: "claude-opus-5", limit: { errorKind: "credits" } }), { holdKey: "claude:credits:claude-opus-5", scope: "credits" });
  assert.deepEqual(meterKeyFor({ runtime: "hermes", profile: "work", model: "opencode-go:deepseek-v4" }), { holdKey: "hermes:work:opencode-go", scope: "provider" });
  assert.deepEqual(meterKeyFor({ runtime: "hermes", profile: "", model: "custom:local:qwen" }), { holdKey: "hermes::custom:local", scope: "provider" });
  assert.deepEqual(meterKeyFor({ runtime: "hermes", profile: "", model: "plain" }), { holdKey: "hermes::engine", scope: "engine" });
});

test("holdApplies: a Gemini hold leaves Antigravity's Claude/GPT models and other families free", () => {
  const gemini = { target: "antigravity", holdKey: "antigravity:family:gemini", scope: "family", requestedModel: "gemini-3-pro" };
  assert.equal(holdApplies(gemini, { target: "antigravity", runtime: "antigravity", model: "gemini-3-flash" }), true);
  assert.equal(holdApplies(gemini, { target: "antigravity", runtime: "antigravity", model: "claude-sonnet-4-6" }), false);
  assert.equal(holdApplies(gemini, { target: "antigravity", runtime: "antigravity", model: "gemini-3-argon" }), false);
  assert.equal(holdApplies(gemini, { target: "claude", runtime: "claude", model: "gemini-3-pro" }), false);
  const opus = { target: "claude", holdKey: "claude:model:seven_day_opus", scope: "model", window: "seven_day_opus", requestedModel: "claude-opus-5" };
  assert.equal(holdApplies(opus, { target: "claude", runtime: "claude", model: "claude-opus-5" }), true);
  assert.equal(holdApplies(opus, { target: "claude", runtime: "claude", model: "claude-sonnet-5" }), false);
  const engine = { target: "claude", holdKey: "claude:engine", scope: "engine" };
  assert.equal(holdApplies(engine, { target: "claude", runtime: "claude", model: "anything" }), true);
  const goHold = { target: "hermes:work", holdKey: "hermes:work:opencode-go", scope: "provider", requestedModel: "opencode-go:x" };
  assert.equal(holdApplies(goHold, { target: "hermes:work", runtime: "hermes", profile: "work", model: "opencode-go:y" }), true);
  assert.equal(holdApplies(goHold, { target: "hermes:work", runtime: "hermes", profile: "work", model: "nous:z" }), false);
  assert.equal(holdApplies(goHold, { target: "hermes", runtime: "hermes", profile: "", model: "opencode-go:y" }), false, "another profile");
});

test("classifyTurnLimit: Claude driver limits keep their window, reset and scope", () => {
  const info = { status: "rejected", rateLimitType: "five_hour", resetsAt: 1796050800 };
  const limit = detectLimit({ text: "You've hit your limit", rateLimitInfo: info });
  const detected = classifyTurnLimit({ runtime: "claude", model: "claude-sonnet-4-6", result: { stopReason: "error", limit }, now: NOW });
  assert.equal(detected.holdKey, "claude:engine");
  assert.equal(detected.window, "five_hour");
  assert.equal(detected.resetsAtIso, "2026-11-30T15:00:00.000Z");
  const opus = classifyTurnLimit({ runtime: "claude", model: "claude-opus-5", result: { stopReason: "error", limit: detectLimit({ rateLimitInfo: { status: "rejected", rateLimitType: "seven_day_opus", resetsAt: 1796200000 } }) }, now: NOW });
  assert.equal(opus.holdKey, "claude:model:seven_day_opus");
  assert.equal(opus.scope, "model");
  const piped = classifyTurnLimit({ runtime: "claude", result: { stopReason: "end_turn", text: "Claude AI usage limit reached|1796050800", hadTool: false }, now: NOW });
  assert.equal(piped.resetsAtIso, "2026-11-30T15:00:00.000Z");
  const http = classifyTurnLimit({ runtime: "claude", result: { stopReason: "error", error: "API Error: 429 rate_limit_error · Retry-After: 30" }, now: NOW });
  assert.equal(http.errorKind, "rate_limit");
  assert.equal(http.retryAfterMs, 30_000);
});

test("Claude protocol: overage is no limit; out of credits is a credits hold that never auto-resumes", () => {
  assert.equal(rejectedWindow({ status: "rejected", rateLimitType: "five_hour", isUsingOverage: true }), null);
  assert.equal(detectLimit({ rateLimitInfo: { status: "rejected", rateLimitType: "five_hour", isUsingOverage: true } }), null);
  const credits = detectLimit({ text: "", rateLimitInfo: { status: "rejected", rateLimitType: "five_hour", errorCode: "credits_required" } });
  assert.equal(credits.credits, true);
  const detected = classifyTurnLimit({ runtime: "claude", model: "claude-opus-5", result: { stopReason: "error", limit: { ...credits, resetsAtEpoch: 1796050800 } }, now: NOW });
  assert.equal(detected.errorKind, "credits");
  assert.equal(detected.holdKey, "claude:credits:claude-opus-5");
  assert.equal(detected.resetsAtMs, null, "no billing-period auto-resume");
  // Out of credits with a resetting window: the window decides, not credits.
  const windowed = detectLimit({ rateLimitInfo: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1796050800, overageDisabledReason: "out_of_credits" } });
  assert.equal(windowed.credits, undefined);
});

test("classifyTurnLimit: Antigravity refusals, quota lines and its short banner (before replyFallback)", () => {
  const banner = classifyTurnLimit({ runtime: "antigravity", model: "gemini-3-pro", result: { stopReason: "end_turn", text: "⚠ Individual quota reached. Resets in 2h14m.", hadTool: false }, now: NOW });
  assert.equal(banner.holdKey, "antigravity:family:gemini");
  assert.equal(banner.resetsAtIso, "2026-11-30T14:14:00.000Z");
  const refusal = classifyTurnLimit({ runtime: "antigravity", model: "claude-sonnet-4-6", result: { stopReason: "refusal", text: "" }, now: NOW });
  assert.equal(refusal.holdKey, "antigravity:family:shared");
  const exhausted = classifyTurnLimit({ runtime: "antigravity", model: "gemini-3-pro", result: { stopReason: "error", error: "Error 429, Message: quota, Status: RESOURCE_EXHAUSTED quotaResetDelay:3h" }, now: NOW });
  assert.equal(exhausted.resetsAtIso, "2026-11-30T15:00:00.000Z");
});

test("classifyTurnLimit: Hermes provider errors scope to the provider", () => {
  const go = classifyTurnLimit({ runtime: "hermes", profile: "work", model: "opencode-go:deepseek-v4", result: { stopReason: "end_turn", text: "API call failed after 3 retries: HTTP 429: opencode-go 5-hour limit reached. Retry-After: 600", hadTool: false }, now: NOW });
  assert.equal(go.holdKey, "hermes:work:opencode-go");
  assert.equal(go.target, "hermes:work");
  assert.equal(go.retryAfterMs, 600_000);
  const monthly = classifyTurnLimit({ runtime: "hermes", model: "opencode-go:x", result: { stopReason: "error", error: "Error: usage limit reached (monthly limit)" }, now: NOW });
  assert.equal(monthly.holdKey, "hermes::opencode-go");
});

test("classifyTurnLimit: ordinary replies about 429s or limits are never limits", () => {
  const prose = "HTTP 429 means too many requests. Your usage limit resets daily; quota reached errors are retried with backoff.";
  for (const runtime of ["claude", "antigravity", "hermes"]) {
    assert.equal(classifyTurnLimit({ runtime, result: { stopReason: "end_turn", text: prose, hadTool: false }, now: NOW }), null, runtime);
  }
  // A banner-looking reply after tool work, a long reply, or two paragraphs: not a limit.
  assert.equal(classifyTurnLimit({ runtime: "antigravity", result: { stopReason: "end_turn", text: "⚠ Individual quota reached. Resets in 2h.", hadTool: true }, now: NOW }), null);
  assert.equal(classifyTurnLimit({ runtime: "antigravity", result: { stopReason: "end_turn", text: `⚠ Individual quota reached. ${"x".repeat(500)}`, hadTool: false }, now: NOW }), null);
  assert.equal(classifyTurnLimit({ runtime: "claude", result: { stopReason: "end_turn", text: "You've hit your limit\n\nbut here is the answer anyway", hadTool: false }, now: NOW }), null);
  assert.equal(classifyTurnLimit({ runtime: "claude", result: { stopReason: "cancelled", limit: { message: "x" } }, now: NOW }), null);
  assert.equal(classifyTurnLimit({ runtime: "claude", result: { stopReason: "error", error: "spawn ENOENT" }, now: NOW }), null);
});
