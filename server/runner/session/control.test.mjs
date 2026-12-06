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
