// The session pool and Claude's own timers: keep a process for a timer due
// soon, release it otherwise and reopen (--resume) before its cron runs, deliver
// a ScheduleWakeup whose process is gone, re-arm from the ledger after a restart,
// and never fire anything twice. Real driver over testing/fake-claude.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeDriver } from "../drivers/claude/driver.mjs";
import { SessionPool, adoptedPromptText, lostWakeupPrompt } from "./pool.mjs";
import { RuntimeTimers, TIMERS_FILE } from "../runtime-timers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drivers", "claude", "testing", "fake-claude.mjs");
const quiet = { warn() {}, debug() {}, log() {}, error() {} };
const SCOPE = { kind: "channel", channelId: "chan-1", key: "chan-1" };

const waitFor = async (predicate, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await predicate()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

async function setup(t, { dir = null, timerPolicy = {}, idlePoolSleepMs = 100, lostWakeups = true, guard = null, env = {}, promptBuilder } = {}) {
  const root = dir ?? await fs.mkdtemp(path.join(os.tmpdir(), "pool-timers-"));
  const sessions = path.join(root, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const driver = createClaudeDriver({
    command: FAKE,
    env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: path.join(root, "claude-oauth-token"), FAKE_CLAUDE_SESSIONS: sessions, FAKE_CLAUDE_TOOL_MS: "50", ...env },
    version: "2.1.337 (Claude Code)",
    sessionExists: async (id) => existsSync(path.join(sessions, id)),
    killGraceMs: 300,
    log: quiet,
  });
  const runtimeTimers = new RuntimeTimers({ agentDir: root, log: quiet });
  const host = [];
  const delivered = [];
  const opens = [];
  const pool = new SessionPool({
    agentDir: root,
    idlePoolSleepMs,
    timerPolicy,
    runtimeTimers,
    driverFactory: async () => driver,
    promptBuilder,
    sessionOptions: async (scope, state) => {
      const resumeSessionId = state.sessionId || undefined;
      opens.push({ resumeSessionId });
      return { cwd: root, ...(resumeSessionId ? { resumeSessionId } : {}) };
    },
    notifyHost: async (name, args) => { host.push({ name, args }); },
    ...(lostWakeups ? { onLostWakeup: async (scope, fire) => { delivered.push({ scope, fire }); } } : {}),
    ...(guard ? { timerGuard: guard } : {}),
    log: quiet,
  });
  t.after(async () => {
    await pool.close();
    await runtimeTimers.flush();
    if (!dir) await fs.rm(root, { recursive: true, force: true });
  });
  const state = () => pool.scopes.get(SCOPE.key);
  const done = () => host.filter((event) => event.name === "_acp_turn_done");
  const fired = () => done().filter((event) => /^fired:/.test(event.args.finalText ?? ""));
  // Claude prints a cron's next run to the minute; these tests fire in ms, so pin the ledger to the real time.
  const pin = (at) => {
    for (const sessions of Object.values(runtimeTimers.scopes)) {
      for (const slot of Object.values(sessions)) for (const entry of Object.values(slot.timers)) if (entry.kind === "cron") entry.nextFireAt = at;
    }
  };
  return { root, sessions, pool, runtimeTimers, host, delivered, opens, state, done, fired, pin };
}

test("keep-alive: an idle session whose next timer is due soon keeps its process; the fire runs as a wake turn of its chat", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 5_000 } });
  const turn = await h.pool.runTurn(SCOPE, { prompt: "[cron-once:700]" });
  assert.equal(turn.stopReason, "end_turn");
  h.pin(Date.now() + 700);
  assert.equal(h.runtimeTimers.count(), 1, "the CronCreate is in the ledger");
  const [entry] = h.runtimeTimers.list();
  assert.equal(entry.scopeKey, SCOPE.key);
  assert.equal(entry.sessionId, h.state().sessionId);
  assert.equal(entry.channelId, "chan-1");
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(h.state().session?.process?.alive, "past the 100 ms idle window, still alive for its timer");
  assert.ok(await waitFor(() => h.fired().length === 1), "the fire ran as a turn");
  const [fire] = h.fired();
  assert.equal(fire.args.channel, "chan-1", "in the chat that set it");
  assert.equal(h.runtimeTimers.count(), 0, "the one-shot is gone from the ledger");
  // With nothing pending, normal idle release follows.
  assert.ok(await waitFor(() => !h.state().session), "released once no timer holds it");
});

test("release + reopen: a session whose next cron run is far off is released, then resumed shortly before it; Claude's own restore fires it once", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 300, reopenLeadMs: 600 } });
  const before = Date.now();
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:1800]" });
  h.pin(before + 1800);
  const sessionId = h.state().sessionId;
  assert.ok(await waitFor(() => !h.state().session, 1_500), "released (next run beyond keep-alive)");
  assert.ok(await waitFor(() => h.pool.alarms.get(sessionId)?.reopen), "a reopen alarm is armed once its process is gone");
  assert.ok(await waitFor(() => h.state().session?.process?.alive, 2_000), "reopened before the run");
  assert.equal(h.state().sessionId, sessionId, "the same session, resumed");
  assert.equal(h.opens.at(-1).resumeSessionId, sessionId);
  assert.ok(await waitFor(() => h.fired().length === 1, 3_000));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(h.fired().length, 1, "fired once: never by the runner itself");
  assert.equal(h.delivered.length, 0, "a cron is never delivered as a lost wakeup");
});

test("lost ScheduleWakeup: its process released before it fired, Buzz delivers its prompt once at the due time (Claude can't)", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 100 } });
  const before = Date.now();
  await h.pool.runTurn(SCOPE, { prompt: "[wakeup:1200]" });
  assert.ok(await waitFor(() => !h.state().session, 1_000), "released");
  assert.ok(await waitFor(() => h.runtimeTimers.list()[0]?.lost === true), "shown as lost once its process is gone");
  assert.ok(await waitFor(() => h.delivered.length === 1, 3_000));
  assert.ok(Date.now() - before >= 1_000, "not before it was due");
  const [{ scope, fire }] = h.delivered;
  assert.equal(scope.channelId, "chan-1");
  assert.equal(fire.tool, "ScheduleWakeup");
  assert.equal(fire.prompt, "WAKE-FIRE");
  assert.match(lostWakeupPrompt(fire), /The Claude process that held it had stopped, so Buzz delivered it\. Its prompt:\n\nWAKE-FIRE/);
  assert.equal(h.runtimeTimers.count(), 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.delivered.length, 1);
  assert.equal(h.fired().length, 0, "no process fired it as well");
});

test("no double fire: a wakeup whose process stays up is fired by Claude only, never delivered", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 5_000 } });
  await h.pool.runTurn(SCOPE, { prompt: "[wakeup:500]" });
  assert.ok(await waitFor(() => h.fired().length === 1, 3_000));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(h.delivered.length, 0);
  assert.equal(h.fired().length, 1);
  assert.equal(h.runtimeTimers.count(), 0);
});

test("lost ScheduleWakeup without a runner hook: the pool runs it as a wake turn carrying its prompt", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 100 }, lostWakeups: false });
  await h.pool.runTurn(SCOPE, { prompt: "[wakeup:700]" });
  assert.ok(await waitFor(() => h.done().length === 2, 3_000), "a second turn ran");
  const last = h.done().at(-1);
  assert.equal(last.args.channel, "chan-1");
  assert.match(last.args.finalText, /^echo: A ScheduleWakeup you set fired/);
});

test("restart: a new pool re-arms from the ledger: crons reopen their session (Claude restores them), a lost wakeup is delivered", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pool-timers-restart-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // The first runner: a cron 2 s out, a wakeup 1.2 s out; then it stops (agent restart).
  const first = await setup(t, { dir, timerPolicy: { keepAliveMs: 10_000 } });
  const before = Date.now();
  await first.pool.runTurn(SCOPE, { prompt: "[cron-once:2000] [wakeup:1200]" });
  first.pin(before + 2000);
  const sessionId = first.state().sessionId;
  assert.equal(first.runtimeTimers.count(), 2);
  first.pool.stopping = true;
  await first.pool.close();
  await first.runtimeTimers.flush();
  const saved = JSON.parse(await fs.readFile(path.join(dir, TIMERS_FILE), "utf8"));
  assert.equal(Object.keys(saved.scopes[SCOPE.key][sessionId].timers).length, 2, "kept across the stop");

  // The next runner.
  const second = await setup(t, { dir, timerPolicy: { keepAliveMs: 10_000, reopenLeadMs: 900 } });
  await second.pool.startTimers();
  assert.equal(second.runtimeTimers.list().find((timer) => timer.kind === "wakeup").lost, true);
  assert.ok(await waitFor(() => second.delivered.length === 1, 3_000), "the lost wakeup is delivered");
  assert.equal(second.delivered[0].scope.channelId, "chan-1", "its chat came from the ledger");
  assert.ok(await waitFor(() => second.state()?.session?.process?.alive, 3_000), "reopened for the cron");
  assert.equal(second.state().sessionId, sessionId);
  assert.ok(await waitFor(() => second.fired().length === 1, 3_000), "Claude's restore fired the cron");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(second.fired().length, 1);
  assert.equal(second.delivered.length, 1);
});

test("forget: /new drops the old session's timers (its process takes them along)", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 10_000 } });
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:5000]" });
  assert.equal(h.runtimeTimers.count(), 1);
  await h.pool.newSession(SCOPE.key);
  assert.equal(h.runtimeTimers.count(), 0);
  assert.equal(h.pool.alarms.size, 0);
});

test("guest caps: the pool's timerGuard is asked with the scope and session; a denial leaves nothing in the ledger", async (t) => {
  const asked = [];
  const h = await setup(t, { guard: (tool, input, info) => { asked.push({ tool, info }); return "no timers for you"; } });
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:500]" });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].info.scopeKey, SCOPE.key);
  assert.equal(asked[0].info.sessionId, h.state().sessionId);
  assert.equal(h.runtimeTimers.count(), 0);
});

test("adoptedPromptText: what an adopted turn's activity shows", () => {
  assert.equal(adoptedPromptText({ source: "schedule_wakeup", timer: { tool: "CronCreate", id: "ab12cd34", prompt: "check CI" } }), "[Claude CronCreate timer fired (ab12cd34)] check CI");
  assert.equal(adoptedPromptText({ source: "loop_wakeup", timer: { tool: "ScheduleWakeup", id: "wakeup", prompt: "x" } }), "[Claude ScheduleWakeup timer fired] x");
  assert.match(adoptedPromptText({ source: "background" }), /background work it started finished/);
});

test("cancel: a cron and a wakeup Claude still holds leave the ledger; their fires are stopped, never run as turns", async (t) => {
  const h = await setup(t, { idlePoolSleepMs: 5_000, timerPolicy: { keepAliveMs: 5_000 } });
  const before = Date.now();
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:900] [wakeup:1100]" });
  h.pin(before + 900);
  const sessionId = h.state().sessionId;
  const cron = h.runtimeTimers.list().find((timer) => timer.kind === "cron");
  const interrupts = [];
  const { driver } = h.state();
  const interrupt = driver.interrupt.bind(driver);
  driver.interrupt = (handle) => { interrupts.push(Date.now()); return interrupt(handle); };

  assert.deepEqual(h.pool.cancelTimer(SCOPE.key, sessionId, "nope"), { cancelled: false });
  const one = h.pool.cancelTimer(SCOPE.key, sessionId, cron.id);
  assert.equal(one.cancelled, true);
  assert.equal(one.live, true, "a live Claude process holds it");
  assert.equal(one.timer.id, cron.id);
  assert.equal(h.pool.cancelTimer(SCOPE.key, sessionId, "wakeup").timer.tool, "ScheduleWakeup");
  assert.equal(h.runtimeTimers.count(), 0);
  assert.ok(await waitFor(() => interrupts.length === 2, 3_000), "both fires were stopped");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.fired().length, 0, "neither ran as a Buzz turn");
  assert.deepEqual(h.runtimeTimers.cancelled, [], "one-shot tombstones are used up");
  // The session still works.
  assert.equal((await h.pool.runTurn(SCOPE, { prompt: "hello" })).stopReason, "end_turn");
});

test("cancel: a lost ScheduleWakeup is not delivered, and a released session's cron is not reopened", async (t) => {
  const h = await setup(t, { timerPolicy: { keepAliveMs: 100, reopenLeadMs: 600 } });
  const before = Date.now();
  await h.pool.runTurn(SCOPE, { prompt: "[wakeup:1200] [cron-once:1800]" });
  h.pin(before + 1800);
  const sessionId = h.state().sessionId;
  assert.ok(await waitFor(() => h.runtimeTimers.list().find((timer) => timer.kind === "wakeup")?.lost === true, 1_500), "released; the wakeup is lost");
  assert.ok(h.pool.alarms.get(sessionId)?.wakeup && h.pool.alarms.get(sessionId)?.reopen, "both armed");
  assert.equal(h.pool.cancelTimer(SCOPE.key, sessionId, "wakeup").live, false);
  assert.ok(!h.pool.alarms.get(sessionId)?.wakeup, "no delivery alarm");
  assert.ok(h.pool.alarms.get(sessionId)?.reopen, "the cron still reopens");
  const cron = h.runtimeTimers.list()[0];
  h.pool.cancelTimer(SCOPE.key, sessionId, cron.id);
  assert.equal(h.pool.alarms.has(sessionId), false, "nothing left to arm");
  await new Promise((r) => setTimeout(r, 2_200));
  assert.equal(h.delivered.length, 0);
  assert.equal(h.fired().length, 0);
  assert.equal(h.state().session, null, "never reopened");
});

test("Stop for a turn that waits behind a timer's turn: it ends without running, and the timer's turn goes on", async (t) => {
  for (const when of ["building", "waiting"]) {
    let release;
    const building = new Promise((resolve) => { release = resolve; });
    let started = false;
    const h = await setup(t, {
      idlePoolSleepMs: 5_000,
      timerPolicy: { keepAliveMs: 5_000 },
      env: { FAKE_CLAUDE_FIRE_MS: "1200" },
      promptBuilder: async (batch) => { if (batch.prompt === "user") { started = true; await building; } return batch.prompt; },
    });
    await h.pool.runTurn(SCOPE, { prompt: "[cron-once:300]" });
    const user = h.pool.runTurn(SCOPE, { prompt: "user" }, { turnId: "user-turn" });
    const claude = h.state().session.process;
    assert.ok(await waitFor(() => started && claude.work?.autonomous), "the timer fired while the prompt was being built");
    const timerWork = claude.work;
    if (when === "waiting") { release(); await new Promise((r) => setTimeout(r, 50)); }
    assert.equal(h.pool.getState(SCOPE.key).state, "active");
    assert.deepEqual(h.pool.cancel(SCOPE.key, { turnId: "user-turn" }), { cancelled: true });
    release();
    assert.equal((await user).stopReason, "cancelled");
    assert.equal(timerWork.stopping, false, "the timer's turn was not interrupted");
    assert.ok(claude.work === timerWork, `${when}: the stopped turn did not wait for it to end`);
    assert.ok(await waitFor(() => h.fired().length === 1), "the timer's turn still answers");
    assert.equal((await h.pool.runTurn(SCOPE, { prompt: "next" })).text, "echo: next");
    assert.deepEqual(h.done().map((event) => event.args.stopReason), ["end_turn", "cancelled", "end_turn", "end_turn"]);
    assert.ok(!h.done().some((event) => event.args.finalText === "echo: user"), "the stopped turn never ran");
  }
});

test("Stop with a timer turn's own id interrupts it", async (t) => {
  const h = await setup(t, { idlePoolSleepMs: 5_000, timerPolicy: { keepAliveMs: 5_000 }, env: { FAKE_CLAUDE_FIRE_MS: "500" } });
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:200]" });
  assert.ok(await waitFor(() => h.state().active));
  const { work } = h.state().session.process;
  assert.deepEqual(h.pool.cancel(SCOPE.key, { turnId: h.state().active.turnId }), { cancelled: true });
  assert.equal(work.stopping, true);
});

test("cancel: a cron Claude restores when the session is resumed for a message is stopped when it fires", async (t) => {
  const h = await setup(t, { idlePoolSleepMs: 1_000, timerPolicy: { keepAliveMs: 100, reopenLeadMs: 100 } });
  const before = Date.now();
  await h.pool.runTurn(SCOPE, { prompt: "[cron-once:3000]" });
  h.pin(before + 3000);
  const sessionId = h.state().sessionId;
  assert.ok(await waitFor(() => !h.state().session, 2_000), "released");
  assert.equal(h.pool.cancelTimer(SCOPE.key, sessionId, h.runtimeTimers.list()[0].id).cancelled, true);
  // A message after the release window resumes the session: Claude restores the job (as the CLI does).
  await waitFor(() => Date.now() - before >= 2_300, 3_000);
  await h.pool.runTurn(SCOPE, { prompt: "hello" });
  assert.equal(h.state().sessionId, sessionId, "resumed");
  const interrupts = [];
  const { driver } = h.state();
  const interrupt = driver.interrupt.bind(driver);
  driver.interrupt = (handle) => { interrupts.push(Date.now()); return interrupt(handle); };
  assert.ok(await waitFor(() => interrupts.length === 1, 3_000), "the restored job's fire was stopped");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(h.fired().length, 0);
});
