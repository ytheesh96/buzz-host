// TMPDIR=/tmp node --test server/runner/recovery/coordinator.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AFTER_RESET_GRACE_MS,
  BOOT_RESUME_JITTER_MS,
  BOUNDARY_BACKOFF_MS,
  CONTINUE_PROMPT,
  MAX_OVERDUE_ARM_MS,
  RecoveryCoordinator,
  targetSpec,
} from "./coordinator.mjs";
import { classifyTurnLimit } from "./limits.mjs";
import { readRecoveryState, updateRecoveryState } from "./state.mjs";
import { runCommand } from "../session/commands.mjs";
import { createControlHandler } from "../session/control.mjs";

const T0 = Date.parse("2026-11-30T12:00:00Z");
const MIN = 60_000;
const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);
const CHANNEL = "11111111-1111-4111-8111-111111111111";

/** Fake clock + timers, and a coordinator whose resumes run `resumeRun`. */
function harness({ settings = {}, agentDir = "", resumeRun } = {}) {
  let now = T0;
  let seq = 0;
  const timers = new Map();
  const notices = [];
  const dispatched = [];
  const runs = [];
  const h = {
    get now() { return now; },
    notices,
    dispatched,
    runs,
    primary: targetSpec("claude", { model: "claude-sonnet-4-6" }),
    async idle() {
      for (let i = 0; i < 50; i++) {
        await h.coordinator.writes;
        await new Promise((resolve) => setImmediate(resolve));
        if (!h.coordinator.inFlight.size) break;
      }
      await h.coordinator.writes;
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
        await h.idle();
      }
      now = end;
      await h.idle();
    },
    set(ms) { now = ms; },
    nextTimerAt() { return Math.min(...[...timers.values()].map((t) => t.at)); },
  };
  h.coordinator = new RecoveryCoordinator({
    agentDir,
    settings,
    clock: () => now,
    timers: { setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout(id) { timers.delete(id); } },
    notify: async (scope, text) => { notices.push({ key: scope.key, text }); },
    buildNote: async ({ kind, from, to }) => `${kind}:${from}->${to}`,
    dispatchResume: async (entry) => {
      dispatched.push({ key: entry.scopeKey, at: now, attempt: entry.attempt, mode: entry.mode });
      const scope = { key: entry.scopeKey, channelId: entry.channelId, kind: entry.scopeKind };
      const batch = entry.mode === "replay" ? { events: entry.replayEvents } : { events: [], recoveryPrompt: CONTINUE_PROMPT };
      return h.coordinator.execute({ scope, batch, primary: h.primary, kind: "resume", resumeEntry: entry, run: (o) => { runs.push({ key: entry.scopeKey, ...o, kind: "resume" }); return resumeRun(entry, o, now); } });
    },
    log: { warn() {}, log() {} },
  });
  return h;
}

/** A pool result for a limit on `runtime` with an optional reset. */
function limited(runtime, now, { resetMs = null, model = "", hadTool = false, fallbackPosted = false, window = "five_hour" } = {}) {
  const limit = { errorKind: "usage_limit", window: runtime === "claude" ? window : null, resetsAtEpoch: resetMs ? Math.floor(resetMs / 1000) : null, message: `${runtime} usage limit reached` };
  return {
    stopReason: "error",
    error: limit.message,
    usageLimited: true,
    limit,
    hadTool,
    fallbackPosted,
    turnId: `turn-${now}`,
    recoveryLimit: classifyTurnLimit({ runtime, model, result: { stopReason: "error", limit }, now }),
  };
}
const ok = (text = "done") => ({ stopReason: "end_turn", text, turnId: "t-ok" });
const scopeOf = (key) => ({ key, channelId: key.split("_")[0], kind: key.includes("_") ? "thread" : "channel", ...(key.includes("_") ? { root: key.split("_")[1] } : {}) });
const msgBatch = (id = "e1") => ({ events: [{ id, pubkey: OWNER, kind: 9, content: "please do it", created_at: 1, tags: [] }] });

test("disabled (the default): execute just runs once and records nothing", async () => {
  const h = harness();
  assert.equal(h.coordinator.enabled, false);
  let calls = 0;
  const result = await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async (o) => { calls++; assert.deepEqual(o, {}); return limited("claude", h.now, { resetMs: h.now + 10 * MIN }); } });
  assert.equal(calls, 1);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(h.coordinator.state.holds, {});
  assert.deepEqual(h.notices, []);
});

test("auto-resume happy path: armed at reset + grace, canary fires, hold and resume clear", async () => {
  const h = harness({ settings: { autoResume: true }, resumeRun: () => ok("resumed") });
  await h.coordinator.start();
  const reset = h.now + 10 * MIN;
  const result = await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: reset }) });
  assert.equal(result.recovery.armed, true);
  const entry = h.coordinator.state.pendingResumes.c1;
  assert.equal(entry.resumeAtMs, reset + AFTER_RESET_GRACE_MS);
  assert.equal(entry.mode, "replay", "nothing ran or posted: replay the message");
  assert.match(entry.deliveryId, /^c1:turn-\d+:\d+:0$/);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /Auto-resume is armed/);
  await h.advance(10 * MIN);
  assert.equal(h.dispatched.length, 0, "not before reset + grace");
  await h.advance(AFTER_RESET_GRACE_MS);
  assert.deepEqual(h.dispatched.map((d) => [d.key, d.at]), [["c1", reset + AFTER_RESET_GRACE_MS]]);
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
  assert.deepEqual(h.coordinator.state.holds, {});
  assert.equal(h.notices.length, 1, "no extra notice for a quiet resume");
});

test("auto-resume after tool work continues (never replays the request)", async () => {
  const h = harness({ settings: { autoResume: true }, resumeRun: () => ok() });
  await h.coordinator.start();
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: h.now + MIN, hadTool: true }) });
  assert.equal(h.coordinator.state.pendingResumes.c1.mode, "continue");
  await h.advance(MIN + AFTER_RESET_GRACE_MS);
  assert.equal(h.dispatched[0].mode, "continue");
  assert.equal(h.runs[0].batch, undefined, "the resume batch itself carries the continuation prompt");
});

test("no reset time named: auto-resume is not armed, the chat is told", async () => {
  const h = harness({ settings: { autoResume: true } });
  await h.coordinator.start();
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now) });
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
  assert.equal(h.coordinator.state.holds["claude:engine"].guessed, true);
  assert.match(h.notices[0].text, /without saying when it resets/);
});

test("boundary re-rejection backs off 1m, 3m, 5m, 10m, then disarms with one notice", async () => {
  const h = harness({ settings: { autoResume: true }, resumeRun: (_e, _o, now) => limited("claude", now) });
  await h.coordinator.start();
  const reset = h.now + 10 * MIN;
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: reset }) });
  let at = reset + AFTER_RESET_GRACE_MS;
  await h.advance(at - h.now);
  const times = [h.dispatched.at(-1).at];
  for (const delay of BOUNDARY_BACKOFF_MS) {
    at += delay;
    await h.advance(at - h.now);
    times.push(h.dispatched.at(-1).at);
  }
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.deepEqual(gaps, [...BOUNDARY_BACKOFF_MS]);
  assert.equal(h.dispatched.length, 5);
  assert.deepEqual(h.dispatched.map((d) => d.attempt), [0, 1, 2, 3, 4], "each delivery has its own attempt (and delivery id)");
  assert.deepEqual(h.coordinator.state.pendingResumes, {}, "the 5th rejection disarms");
  assert.equal(h.coordinator.state.holds["claude:engine"].exhausted, true);
  assert.equal(h.notices.filter((n) => /Auto-resume paused after 4 retries/.test(n.text)).length, 1);
  await h.advance(2 * 60 * MIN);
  assert.equal(h.dispatched.length, 5, "never retries forever");
});

test("a strictly later reset at the boundary is a new window: backoff counter resets", async () => {
  let later = 0;
  const h = harness({ settings: { autoResume: true }, resumeRun: (_e, _o, now) => limited("claude", now, { resetMs: (later = now + 3 * 60 * MIN), window: "seven_day" }) });
  await h.coordinator.start();
  const reset = h.now + 10 * MIN;
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: reset }) });
  await h.advance(10 * MIN + AFTER_RESET_GRACE_MS);
  const hold = h.coordinator.state.holds["claude:engine"];
  assert.equal(hold.boundaryAttempts, 0);
  assert.equal(hold.resetsAtMs, later);
  assert.equal(h.coordinator.state.pendingResumes.c1.resumeAtMs, later + AFTER_RESET_GRACE_MS);
});

test("concurrent scopes: one canary probes; on refusal all shift together; on success the rest drain", async () => {
  let refuse = true;
  const h = harness({ settings: { autoResume: true }, resumeRun: (_e, _o, now) => (refuse ? limited("claude", now) : ok()) });
  await h.coordinator.start();
  const reset = h.now + 10 * MIN;
  for (const key of ["c1", "c2", "c3"]) {
    await h.coordinator.execute({ scope: scopeOf(key), batch: msgBatch(key), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: reset }) });
    await h.advance(1_000);
  }
  assert.equal(Object.keys(h.coordinator.state.holds).length, 1, "one hold for the shared meter");
  await h.advance(reset + AFTER_RESET_GRACE_MS - h.now);
  assert.deepEqual(h.dispatched.map((d) => d.key), ["c1"], "only the earliest scope probes");
  const shifted = Object.values(h.coordinator.state.pendingResumes).map((e) => e.resumeAtMs);
  assert.deepEqual(shifted, Array(3).fill(reset + AFTER_RESET_GRACE_MS + BOUNDARY_BACKOFF_MS[0]));
  refuse = false;
  await h.advance(BOUNDARY_BACKOFF_MS[0]);
  assert.deepEqual(h.dispatched.map((d) => d.key), ["c1", "c1", "c2", "c3"]);
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
});

test("owner intervention cancels a pending resume: message, /stop, /new, /model, /runtime, pick, control cancel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-owner-"));
  const h = harness({ settings: { autoResume: true }, agentDir: dir, resumeRun: () => ok() });
  await h.coordinator.start();
  const arm = async (key) => {
    await h.coordinator.execute({ scope: scopeOf(key), batch: msgBatch(key), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: h.now + 30 * MIN }) });
    assert.ok(h.coordinator.state.pendingResumes[key], `armed ${key}`);
  };
  const cmd = (key, content) => runCommand({ events: [{ id: "x", pubkey: OWNER, content, tags: [] }], ownerPubkey: OWNER, agentPubkey: AGENT, key, agentDir: dir, control: { new: async () => ({ ok: true }), cancel: async () => ({ cancelled: false }), state: async () => ({ state: "idle" }) }, runtimes: { defaultTarget: "claude", status: () => ({ available: true }), profiles: () => [] }, recovery: h.coordinator, reply: async () => {} });
  const control = createControlHandler({ pool: { cancel: () => ({ cancelled: false }) }, recovery: h.coordinator });

  await arm(`${CHANNEL}`);
  await h.coordinator.onOwnerMessage(CHANNEL, {});
  assert.equal(h.coordinator.state.pendingResumes[CHANNEL], undefined, "(a) message");
  for (const [label, content] of [["/stop", "/stop"], ["/new", "/new"], ["/model", "/model claude-opus-5"], ["/runtime", "/runtime hermes"], ["/effort", "/effort high"]]) {
    await arm(CHANNEL);
    const done = await cmd(CHANNEL, content);
    assert.equal(done.handled, true);
    assert.equal(h.coordinator.state.pendingResumes[CHANNEL], undefined, label);
  }
  await arm(CHANNEL);
  await h.coordinator.onOwnerMessage(CHANNEL, { picked: { model: "claude::claude-opus-5" } });
  assert.equal(h.coordinator.state.pendingResumes[CHANNEL], undefined, "(f) composer pick");
  await arm(CHANNEL);
  await h.coordinator.onOwnerCancel(CHANNEL);
  assert.equal(h.coordinator.state.pendingResumes[CHANNEL], undefined, "(g) observer cancel_turn");
  await arm(CHANNEL);
  assert.deepEqual(await control({ op: "recovery_cancel", channel: CHANNEL }), { cancelledCount: 1 });
  await arm(CHANNEL);
  const cancelled = await control({ op: "cancel", channel: CHANNEL });
  assert.equal(cancelled.cancelledResumes, 1, "(h) Buzz's Stop over the control socket");
  // /status reports, and /status itself doesn't cancel.
  await arm(CHANNEL);
  const status = await cmd(CHANNEL, "/status");
  assert.match(status.response, /Quota recovery: auto-resume armed/);
  assert.ok(h.coordinator.state.pendingResumes[CHANNEL]);
  // A channel-level /stop cancels the channel's thread resumes too.
  const thread = `${CHANNEL}_${"c".repeat(64)}`;
  await arm(thread);
  await cmd(CHANNEL, "/stop");
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
});

test("failover: primary limit → backup now (replay with handoff), stays quietly, switches back after reset", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-fo-"));
  const chatSettings = path.join(dir, "chat-settings.json");
  await fs.writeFile(chatSettings, JSON.stringify({ [CHANNEL]: { model: "claude-sonnet-4-6" } }));
  const before = await fs.readFile(chatSettings, "utf8");
  const h = harness({ settings: { autoResume: true, backupRuntime: "antigravity", backupModel: "gemini-3-pro" }, agentDir: dir });
  await h.coordinator.start();
  const reset = h.now + 60 * MIN;
  const calls = [];
  const run = (results) => async (o) => { calls.push(o); return results.shift()(); };
  const scope = scopeOf(CHANNEL);
  await h.coordinator.execute({ scope, batch: msgBatch(), primary: h.primary, run: run([() => limited("claude", h.now, { resetMs: reset }), () => ok("from agy")]) });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].target.target, "claude");
  assert.equal(calls[1].target.target, "antigravity");
  assert.equal(calls[1].target.model, "gemini-3-pro");
  assert.equal(calls[1].runtimeSwitch, true);
  assert.equal(calls[1].historyNote, "failover:claude->antigravity");
  assert.equal(calls[1].batch, undefined, "no tool ran and nothing posted: replay the same batch");
  assert.equal(h.coordinator.state.failovers[CHANNEL].primary.target, "claude");
  assert.deepEqual(h.coordinator.state.pendingResumes, {}, "the backup answered: nothing to resume");
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /Claude Code hit its usage limit .*continuing on Antigravity/);

  calls.length = 0;
  await h.advance(10 * MIN);
  await h.coordinator.execute({ scope, batch: msgBatch("e2"), primary: h.primary, run: run([() => ok()]) });
  assert.deepEqual(calls.map((c) => [c.target.target, c.runtimeSwitch ?? false]), [["antigravity", false]], "stays on backup, no handoff");
  assert.equal(h.notices.length, 1, "no repeated banner");

  calls.length = 0;
  await h.advance(reset + AFTER_RESET_GRACE_MS - h.now);
  await h.coordinator.execute({ scope, batch: msgBatch("e3"), primary: h.primary, run: run([() => ok()]) });
  assert.deepEqual(calls.map((c) => [c.target.target, c.runtimeSwitch, c.historyNote]), [["claude", true, "switchback:antigravity->claude"]]);
  assert.deepEqual(h.coordinator.state.failovers, {});
  assert.match(h.notices.at(-1).text, /back on Claude Code/);
  assert.equal(await fs.readFile(chatSettings, "utf8"), before, "chat-settings.json never touched");
});

test("failover after tool work sends a continuation, not the original request", async () => {
  const h = harness({ settings: { backupRuntime: "hermes", backupProfile: "work" } });
  await h.coordinator.start();
  const calls = [];
  const results = [() => limited("claude", h.now, { resetMs: h.now + MIN, hadTool: true }), () => ok()];
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async (o) => { calls.push(o); return results.shift()(); } });
  assert.equal(calls[1].target.target, "hermes:work");
  assert.equal(calls[1].batch.recoveryPrompt, CONTINUE_PROMPT);
  assert.deepEqual(calls[1].batch.events, []);
});

test("pre-turn failover: a known hold routes the next message straight to the backup", async () => {
  const h = harness({ settings: { backupRuntime: "antigravity" } });
  await h.coordinator.start();
  // Another chat already proved the hold.
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, isWorker: true, run: async () => limited("claude", h.now, { resetMs: h.now + 30 * MIN }) });
  const calls = [];
  await h.coordinator.execute({ scope: scopeOf("c2"), batch: msgBatch(), primary: h.primary, run: async (o) => { calls.push(o); return ok(); } });
  assert.deepEqual(calls.map((c) => [c.target.target, c.runtimeSwitch]), [["antigravity", true]]);
  assert.match(h.notices[0].text, /is at its usage limit .*continues on Antigravity/);
});

test("switchback re-rejected at the boundary: primary backs off, the turn completes on the backup", async () => {
  const h = harness({ settings: { backupRuntime: "antigravity" } });
  await h.coordinator.start();
  const reset = h.now + 30 * MIN;
  const scope = scopeOf("c1");
  await h.coordinator.execute({ scope, batch: msgBatch(), primary: h.primary, run: (() => { const r = [() => limited("claude", h.now, { resetMs: reset }), () => ok()]; return async () => r.shift()(); })() });
  await h.advance(reset + AFTER_RESET_GRACE_MS - h.now);
  const calls = [];
  const results = [() => limited("claude", h.now), () => ok("agy again")];
  const result = await h.coordinator.execute({ scope, batch: msgBatch("e2"), primary: h.primary, run: async (o) => { calls.push(o); return results.shift()(); } });
  assert.deepEqual(calls.map((c) => c.target.target), ["claude", "antigravity"]);
  assert.equal(result.text, "agy again");
  assert.ok(h.coordinator.state.failovers.c1, "failover kept, original primary remembered");
  assert.equal(h.coordinator.state.failovers.c1.primary.target, "claude");
  const hold = h.coordinator.state.holds["claude:engine"];
  assert.equal(hold.boundaryAttempts, 1);
  assert.equal(hold.nextProbeAtMs, h.now + BOUNDARY_BACKOFF_MS[0]);
});

test("double quota: backup also limited → one resume at the earliest reset, no ping-pong", async () => {
  const h = harness({ settings: { autoResume: true, backupRuntime: "antigravity" } });
  await h.coordinator.start();
  const calls = [];
  const primaryReset = h.now + 120 * MIN;
  const backupReset = h.now + 60 * MIN;
  const results = [() => limited("claude", h.now, { resetMs: primaryReset }), () => limited("antigravity", h.now, { resetMs: backupReset })];
  const result = await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async (o) => { calls.push(o); return results.shift()(); } });
  assert.equal(calls.length, 2, "exactly one failover attempt");
  assert.equal(result.recovery.armed, true);
  const entry = h.coordinator.state.pendingResumes.c1;
  assert.equal(entry.resumeAtMs, backupReset + AFTER_RESET_GRACE_MS);
  assert.equal(entry.holdKey, "antigravity:engine");
  assert.equal(h.coordinator.state.failovers.c1.primary.target, "claude");
  // A message while both are held is deferred without spending a call.
  let spent = 0;
  const deferred = await h.coordinator.execute({ scope: scopeOf("c2"), batch: msgBatch("e9"), primary: h.primary, run: async () => { spent++; return ok(); } });
  assert.equal(deferred.deferred, true);
  assert.equal(spent, 0);
  assert.equal(h.coordinator.state.pendingResumes.c2.mode, "replay");
});

test("worker chats and heartbeats: no failover, no resume; the error comes back as is", async () => {
  const h = harness({ settings: { autoResume: true, backupRuntime: "antigravity" } });
  await h.coordinator.start();
  for (const opts of [{ isWorker: true }, { kind: "heartbeat" }]) {
    let calls = 0;
    const result = await h.coordinator.execute({ scope: scopeOf("w1"), batch: msgBatch(), primary: h.primary, ...opts, run: async (o) => { calls++; assert.deepEqual(o, {}); return limited("claude", h.now, { resetMs: h.now + MIN }); } });
    assert.equal(calls, 1);
    assert.equal(result.usageLimited, true);
  }
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
  assert.deepEqual(h.coordinator.state.failovers, {});
  assert.deepEqual(h.notices, []);
  assert.ok(h.coordinator.state.holds["claude:engine"], "the ledger still learns of the hold");
});

test("restart: overdue (>24h) resumes are dropped; ones due while down fire after the boot jitter", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-restart-"));
  const base = { channelId: "c", holdKey: "claude:engine", failedAtMs: T0 - 2 * MAX_OVERDUE_ARM_MS, mode: "continue" };
  await updateRecoveryState(dir, (state) => {
    state.holds["claude:engine"] = { holdKey: "claude:engine", target: "claude", runtime: "claude", scope: "engine", resetsAtMs: T0 - MIN, untilMs: T0 - MIN + AFTER_RESET_GRACE_MS, heldAtMs: T0 - 60 * MIN };
    state.pendingResumes.old = { ...base, scopeKey: "old", channelId: "old", resetsAtMs: T0 - MAX_OVERDUE_ARM_MS - MIN, resumeAtMs: T0 - MAX_OVERDUE_ARM_MS };
    state.pendingResumes.due = { ...base, scopeKey: "due", channelId: "due", failedAtMs: T0 - 60 * MIN, resetsAtMs: T0 - MIN, resumeAtMs: T0 - MIN + AFTER_RESET_GRACE_MS };
    state.pendingResumes.later = { ...base, scopeKey: "later", channelId: "later", holdKey: "claude:model:seven_day_opus", failedAtMs: T0 - 60 * MIN, resetsAtMs: T0 + 10 * MIN, resumeAtMs: T0 + 10 * MIN + AFTER_RESET_GRACE_MS };
  });
  const h = harness({ settings: { autoResume: true }, agentDir: dir, resumeRun: () => ok() });
  await h.coordinator.start();
  assert.deepEqual(Object.keys(h.coordinator.state.pendingResumes).sort(), ["due", "later"]);
  assert.equal(h.coordinator.state.pendingResumes.due.resumeAtMs, T0 + BOOT_RESUME_JITTER_MS);
  await h.advance(BOOT_RESUME_JITTER_MS);
  assert.deepEqual(h.dispatched.map((d) => d.key), ["due"]);
});

test("rollback: turning features off drops persisted resumes and failovers; nothing else runs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-off-"));
  const on = harness({ settings: { autoResume: true, backupRuntime: "antigravity" }, agentDir: dir });
  await on.coordinator.start();
  const results = [() => limited("claude", on.now, { resetMs: on.now + 60 * MIN }), () => limited("antigravity", on.now, { resetMs: on.now + 30 * MIN })];
  await on.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: on.primary, run: async () => results.shift()() });
  await on.coordinator.stop();
  let state = await readRecoveryState(dir);
  assert.ok(state.pendingResumes.c1 && state.failovers.c1);

  const onlyResume = harness({ settings: { autoResume: true }, agentDir: dir });
  await onlyResume.coordinator.start();
  assert.deepEqual(onlyResume.coordinator.state.failovers, {}, "failover off → failovers dropped");
  assert.ok(onlyResume.coordinator.state.pendingResumes.c1);
  await onlyResume.coordinator.stop();

  const off = harness({ settings: { backupRuntime: "antigravity" }, agentDir: dir });
  await off.coordinator.start();
  state = await readRecoveryState(dir);
  assert.deepEqual(state.pendingResumes, {}, "auto-resume off → armed resumes dropped");
  await off.advance(24 * 60 * MIN);
  assert.deepEqual(off.dispatched, []);
});

test("Try primary now: releasing a hold fires its resumes now; status snapshot hides replay bodies", async () => {
  const h = harness({ settings: { autoResume: true }, resumeRun: () => ok() });
  await h.coordinator.start();
  await h.coordinator.execute({ scope: scopeOf("c1"), batch: msgBatch(), primary: h.primary, run: async () => limited("claude", h.now, { resetMs: h.now + 3 * 60 * MIN }) });
  const snap = h.coordinator.snapshot();
  assert.equal(snap.pendingResumes[0].replayEvents, 1, "a count, never message bodies");
  assert.equal(snap.holds[0].active, true);
  const control = createControlHandler({ pool: {}, recovery: h.coordinator });
  assert.deepEqual((await control({ op: "recovery_status" })).holds.map((x) => x.holdKey), ["claude:engine"]);
  assert.deepEqual(await control({ op: "recovery_release_hold", holdKey: "bad key with spaces" }), { error: "invalid hold key" });
  assert.deepEqual(await control({ op: "recovery_release_hold" }), { error: "name a holdKey, a runtime, or all" });
  assert.deepEqual(await control({ op: "recovery_release_hold", holdKey: "claude:engine" }), { releasedKeys: ["claude:engine"] });
  await h.advance(0);
  assert.deepEqual(h.dispatched.map((d) => d.key), ["c1"]);
  assert.deepEqual(h.coordinator.state.pendingResumes, {});
});
