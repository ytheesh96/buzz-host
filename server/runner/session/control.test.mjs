import test from "node:test";
import assert from "node:assert/strict";
import { createControlHandler } from "./control.mjs";
import { SessionPool } from "./pool.mjs";
import { createMockDriver } from "../drivers/mock/driver.mjs";

const CHANNEL = "77e78581-d798-404c-a7ec-e0ea3bb5e25b";
const MESSAGE = "949226fea117585efe13a9f9f85e397dde368feb5630adb0f43630cfadd33574";
const OTHER = "a".repeat(64);

function poolWith(script) {
  const driver = createMockDriver({ script });
  const pool = new SessionPool({ maxConcurrent: 2, driverFactory: async () => driver, promptBuilder: async (b) => b.prompt });
  return { driver, pool };
}

async function untilActive(pool, key) {
  for (let i = 0; i < 200 && pool.getState(key).state !== "active"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(pool.getState(key).state, "active");
}

// Buzz's Stop names the user's top-level message as the thread root, but a Solo
// chat (or DM) runs one session per channel, keyed by the channel alone.
test("Stop with a thread root reaches a channel-scoped (Solo/DM) turn", async (t) => {
  const { driver, pool } = poolWith([{ delayMs: 200, text: "long turn" }]);
  t.after(() => pool.close());
  const control = createControlHandler({ pool });
  const turn = pool.runTurn({ kind: "channel", channelId: CHANNEL, key: CHANNEL }, { prompt: "go" });
  await untilActive(pool, CHANNEL);

  assert.deepEqual(await control({ op: "state", channel: CHANNEL, root: MESSAGE }), { state: "active" });
  assert.deepEqual(await control({ op: "cancel", channel: CHANNEL, root: MESSAGE }), { cancelled: true });
  assert.ok(driver.calls.some((call) => call.method === "interrupt"));
  assert.equal((await turn).stopReason, "cancelled");
});

test("a thread's own session wins, and a thread-scoped channel never falls back to another thread", async (t) => {
  const { driver, pool } = poolWith([{ delayMs: 200 }]);
  t.after(() => pool.close());
  const control = createControlHandler({ pool });
  const key = `${CHANNEL}_${MESSAGE}`;
  const turn = pool.runTurn({ kind: "thread", channelId: CHANNEL, root: MESSAGE, key }, { prompt: "go" });
  await untilActive(pool, key);

  assert.deepEqual(await control({ op: "cancel", channel: CHANNEL, root: OTHER }), { cancelled: false });
  assert.ok(!driver.calls.some((call) => call.method === "interrupt"));
  assert.deepEqual(await control({ op: "cancel", channel: CHANNEL, root: MESSAGE }), { cancelled: true });
  await turn;
});

// The orchestrator cancels one task with { op: "cancel", channel, all: true }.
// `all` covers that channel (its own session and its `channel_<root>` scopes),
// never the worker's turns in other channels (2026-12-08: cancelling one task
// ended the worker's two other tasks in the same second).
test("cancel with all stops every conversation in the channel and leaves other channels running", async (t) => {
  const drivers = [];
  const pool = new SessionPool({
    maxConcurrent: 3,
    driverFactory: async () => { const d = createMockDriver({ script: [{ delayMs: 300 }] }); drivers.push(d); return d; },
    promptBuilder: async (b) => b.prompt,
  });
  t.after(() => pool.close());
  const cancelledResumes = [];
  const recovery = { onOwnerCancel: async (key, opts) => { cancelledResumes.push({ key, opts }); return { cancelled: 1 }; } };
  const control = createControlHandler({ pool, recovery });
  const OTHER_CHANNEL = "5fa25373-7b39-4832-ac20-3db0b965c180";
  const threadKey = `${CHANNEL}_${MESSAGE}`;
  const own = pool.runTurn({ kind: "channel", channelId: CHANNEL, key: CHANNEL }, { prompt: "a" });
  const thread = pool.runTurn({ kind: "thread", channelId: CHANNEL, root: MESSAGE, key: threadKey }, { prompt: "a thread" });
  const other = pool.runTurn({ kind: "channel", channelId: OTHER_CHANNEL, key: OTHER_CHANNEL }, { prompt: "b" });
  await untilActive(pool, CHANNEL);
  await untilActive(pool, threadKey);
  await untilActive(pool, OTHER_CHANNEL);

  assert.deepEqual(await control({ op: "cancel", channel: CHANNEL, all: true }), { cancelled: true, cancelledResumes: 1 });
  assert.equal(pool.getState(OTHER_CHANNEL).state, "active", "another channel's turn keeps running");
  assert.deepEqual(cancelledResumes, [{ key: CHANNEL, opts: undefined }], "resumes are cancelled for this channel only, not agent-wide");
  assert.equal((await own).stopReason, "cancelled");
  assert.equal((await thread).stopReason, "cancelled");
  assert.notEqual((await other).stopReason, "cancelled");
  assert.equal(drivers.flatMap((d) => d.calls).filter((c) => c.method === "interrupt").length, 2);
});

test("SessionPool.cancel inChannel matches the channel and its scopes, not a channel sharing its prefix", async (t) => {
  const pool = new SessionPool({ maxConcurrent: 2, driverFactory: async () => createMockDriver({ script: [{ delayMs: 200 }] }), promptBuilder: async (b) => b.prompt });
  t.after(() => pool.close());
  const lookalike = `${CHANNEL}x`;
  const turn = pool.runTurn({ kind: "channel", channelId: lookalike, key: lookalike }, { prompt: "go" });
  await untilActive(pool, lookalike);
  assert.deepEqual(pool.cancel(CHANNEL, { inChannel: true }), { cancelled: false });
  assert.equal(pool.getState(lookalike).state, "active");
  assert.deepEqual(pool.cancel(lookalike, { inChannel: true }), { cancelled: true });
  await turn;
});

test("timer_cancel: validated, then handed to the pool's cancelTimer", async () => {
  const calls = [];
  const pool = { cancelTimer: (...args) => { calls.push(args); return { cancelled: true, live: false, timer: { id: args[2] } }; } };
  const control = createControlHandler({ pool });
  assert.deepEqual(await control({ op: "timer_cancel", scopeKey: `${CHANNEL}_${MESSAGE}`, sessionId: "11111111-2222-3333-4444-555555555555", id: "ab12cd34" }), { cancelled: true, live: false, timer: { id: "ab12cd34" } });
  assert.deepEqual(calls, [[`${CHANNEL}_${MESSAGE}`, "11111111-2222-3333-4444-555555555555", "ab12cd34"]]);
  assert.deepEqual(await control({ op: "timer_cancel", scopeKey: "a b", sessionId: "s", id: "x" }), { error: "invalid scope" });
  assert.deepEqual(await control({ op: "timer_cancel", scopeKey: CHANNEL, sessionId: "../x/y", id: "x" }), { error: "invalid session" });
  assert.deepEqual(await control({ op: "timer_cancel", scopeKey: CHANNEL, sessionId: "s", id: "x/../y" }), { error: "invalid timer id" });
  assert.deepEqual(await createControlHandler({ pool: {} })({ op: "timer_cancel", scopeKey: CHANNEL, sessionId: "s", id: "x" }), { cancelled: false }, "a pool without timers");
});
