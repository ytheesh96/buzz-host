import test from "node:test";
import assert from "node:assert/strict";
import { LIVENESS_HEARTBEAT_MS, SessionPool, TYPING_HEARTBEAT_MS } from "./pool.mjs";
import { RelayClient } from "../relay/client.mjs";

const A = "a".repeat(64);
const B = "b".repeat(64);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** A driver whose turns run until the test ends them. */
function heldDriver() {
  const pending = [];
  return {
    id: "held",
    capabilities: { steer: true, interrupt: true },
    pending,
    async open() { return { id: `s-${Math.random()}` }; },
    prompt(_session, _blocks, options) {
      return new Promise((resolve, reject) => { pending.push({ resolve, reject, options, text: _blocks.join("") }); });
    },
    async interrupt() { pending.shift()?.resolve({ stopReason: "cancelled", text: "" }); },
    async close() {},
  };
}

function setup(t, { relay } = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const driver = heldDriver();
  const typing = [];
  const liveness = [];
  const pool = new SessionPool({
    driverFactory: async () => driver,
    relay: relay ?? { async publishTyping(channelId) { typing.push(channelId); } },
    activity: { async liveness(context) { liveness.push(context.channelId); } },
  });
  t.after(() => pool.close());
  return { driver, pool, typing, liveness };
}

const scopeOf = (channelId) => ({ kind: "channel", channelId, key: channelId });
const count = (list, id) => list.filter((value) => value === id).length;

async function started(driver, n = 1) {
  for (let i = 0; i < 50 && driver.pending.length < n; i++) await settle();
  assert.equal(driver.pending.length, n, "the turn reached the driver");
}

test("heartbeat: typing at start, again every 5 s, liveness every 15 s, nothing after end_turn", async (t) => {
  const { driver, pool, typing, liveness } = setup(t);
  const turn = pool.runTurn(scopeOf(A), { prompt: "long job" });
  await started(driver);
  assert.deepEqual(typing, [A], "one typing event at turn start");

  t.mock.timers.tick(TYPING_HEARTBEAT_MS);
  await settle();
  assert.equal(count(typing, A), 2);
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 5);
  await settle();
  assert.equal(count(typing, A), 7, "refreshed every 5 s for 30 s");
  assert.equal(count(liveness, A), (TYPING_HEARTBEAT_MS * 6) / LIVENESS_HEARTBEAT_MS, "a liveness frame every 15 s");

  driver.pending.shift().resolve({ stopReason: "end_turn", text: "" });
  assert.equal((await turn).stopReason, "end_turn");
  const [typed, lived] = [typing.length, liveness.length];
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 10);
  await settle();
  assert.equal(typing.length, typed, "no typing after the turn ended");
  assert.equal(liveness.length, lived, "no liveness after the turn ended");
});

for (const [name, end] of [
  ["an error result", (p) => p.resolve({ stopReason: "error", error: "boom" })],
  ["a thrown driver error", (p) => p.reject(new Error("driver crashed"))],
]) {
  test(`heartbeat: stops on ${name}`, async (t) => {
    const { driver, pool, typing } = setup(t);
    const turn = pool.runTurn(scopeOf(A), { prompt: "x" });
    await started(driver);
    t.mock.timers.tick(TYPING_HEARTBEAT_MS);
    await settle();
    assert.equal(typing.length, 2);
    end(driver.pending.shift());
    assert.equal((await turn).stopReason, "error");
    t.mock.timers.tick(TYPING_HEARTBEAT_MS * 4);
    await settle();
    assert.equal(typing.length, 2);
  });
}

test("heartbeat: stops when the turn is cancelled", async (t) => {
  const { driver, pool, typing } = setup(t);
  const turn = pool.runTurn(scopeOf(A), { prompt: "x" });
  await started(driver);
  assert.equal(pool.cancel(A).cancelled, true);
  assert.equal((await turn).stopReason, "cancelled");
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 4);
  await settle();
  assert.deepEqual(typing, [A]);
});

test("heartbeat: stops when the runner stops mid-turn", async (t) => {
  const { driver, pool, typing } = setup(t);
  const turn = pool.runTurn(scopeOf(A), { prompt: "x" });
  await started(driver);
  pool.stopping = true;
  driver.pending.shift().resolve({ stopReason: "cancelled", text: "" });
  const result = await turn;
  assert.equal(result.restarted, true);
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 4);
  await settle();
  assert.deepEqual(typing, [A]);
});

test("heartbeat: concurrent turns in different channels each keep their own", async (t) => {
  const { driver, pool, typing } = setup(t);
  const first = pool.runTurn(scopeOf(A), { prompt: "a" });
  const second = pool.runTurn(scopeOf(B), { prompt: "b" });
  await started(driver, 2);
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 2);
  await settle();
  assert.equal(count(typing, A), 3);
  assert.equal(count(typing, B), 3);

  const endA = driver.pending.find((p) => p.text === "a");
  driver.pending.splice(driver.pending.indexOf(endA), 1);
  endA.resolve({ stopReason: "end_turn", text: "" });
  await first;
  const before = { a: count(typing, A), b: count(typing, B) };
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 2);
  await settle();
  assert.equal(count(typing, A), before.a, "the ended turn's heartbeat stopped");
  assert.equal(count(typing, B), before.b + 2, "the other channel's heartbeat keeps going");

  driver.pending.shift().resolve({ stopReason: "end_turn", text: "" });
  await Promise.all([first, second]);
  const total = typing.length;
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 4);
  await settle();
  assert.equal(typing.length, total, "no timer leaks once both turns ended");
});

test("heartbeat: a noTyping relay client sends no typing events", async (t) => {
  const published = [];
  const relay = new RelayClient({ url: "ws://unused.invalid", privateKey: "1".repeat(64), pubkey: A, noTyping: true, noPresence: true, log: { warn() {} } });
  relay.publish = async (event) => { published.push(event); };
  const { driver, pool } = setup(t, { relay });
  const turn = pool.runTurn(scopeOf(A), { prompt: "x" });
  await started(driver);
  t.mock.timers.tick(TYPING_HEARTBEAT_MS * 3);
  await settle();
  driver.pending.shift().resolve({ stopReason: "end_turn", text: "" });
  await turn;
  assert.equal(published.filter((event) => event.kind === 20002).length, 0);
});

test("heartbeat: typing events carry the turn's channel", async (t) => {
  const published = [];
  const relay = new RelayClient({ url: "ws://unused.invalid", privateKey: "1".repeat(64), pubkey: A, noPresence: true, log: { warn() {} } });
  relay.publish = async (event) => { published.push(event); };
  const { driver, pool } = setup(t, { relay });
  const turn = pool.runTurn(scopeOf(B), { prompt: "x" });
  await started(driver);
  t.mock.timers.tick(TYPING_HEARTBEAT_MS);
  await settle();
  driver.pending.shift().resolve({ stopReason: "end_turn", text: "" });
  await turn;
  const typing = published.filter((event) => event.kind === 20002);
  assert.equal(typing.length, 2);
  for (const event of typing) assert.deepEqual(event.tags, [["h", B]]);
});

test("activity: liveness publishes a turn_liveness frame for the turn", async () => {
  const { createActivityPublisher } = await import("../activity/frames.mjs");
  const { decrypt, getConversationKey } = await import("../../nip44.mjs");
  const { bytesToHex, hexToBytes, schnorr } = await import("../../noble.mjs");
  const agentSk = "2".repeat(64);
  const ownerSk = "3".repeat(64);
  const agentPk = bytesToHex(schnorr.getPublicKey(hexToBytes(agentSk)));
  const ownerPk = bytesToHex(schnorr.getPublicKey(hexToBytes(ownerSk)));
  const published = [];
  const activity = createActivityPublisher({ privateKey: agentSk, agentPubkey: agentPk, ownerPubkey: ownerPk, relay: { async publish(event) { published.push(event); } } });
  await activity.liveness({ channelId: A, sessionId: "sid", turnId: "turn-1", startedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(published.length, 1);
  assert.equal(published[0].kind, 24200);
  const frame = JSON.parse(decrypt(published[0].content, getConversationKey(hexToBytes(ownerSk), agentPk)));
  assert.equal(frame.kind, "turn_liveness");
  assert.equal(frame.turnId, "turn-1");
  assert.equal(frame.channelId, A);
  assert.deepEqual(frame.payload, {});
});
