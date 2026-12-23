import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createControlHandler, serveControl } from "./control.mjs";
import { SessionPool } from "./pool.mjs";
import { createMockDriver } from "../drivers/mock/driver.mjs";
import { createActivityPublisher } from "../activity/frames.mjs";
import { bytesToHex, schnorr } from "../../noble.mjs";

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

// ---------- cancel with `turnId`: stop that turn only ----------

/** A pool that publishes real activity frames; `turnIds` are the ids Buzz would read from them. */
function poolWithActivity(script, options = {}) {
  const pubkey = (secret) => bytesToHex(schnorr.getPublicKey(Uint8Array.from(Buffer.from(secret, "hex"))));
  const secret = "1".repeat(64); // a test key
  const publisher = createActivityPublisher({ privateKey: secret, agentPubkey: pubkey(secret), ownerPubkey: pubkey("2".repeat(64)), relay: { publish: async () => {} } });
  const driver = createMockDriver({ script });
  const pool = new SessionPool({ maxConcurrent: 2, driverFactory: async () => driver, promptBuilder: async (b) => b.prompt, activity: publisher, ...options });
  const resumes = [];
  const recovery = { onOwnerCancel: async (key) => { resumes.push(key); return { cancelled: 0 }; } };
  return {
    driver,
    pool,
    resumes,
    control: createControlHandler({ pool, recovery }),
    interrupts: () => driver.calls.filter((call) => call.method === "interrupt").length,
    turnIds: () => publisher.replay.filter((frame) => frame.kind === "turn_started").map((frame) => frame.turnId),
  };
}
const SOLO = { kind: "channel", channelId: CHANNEL, key: CHANNEL };
const CHANGED = { cancelled: false, reason: "turn-changed" };
async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check());
}

test("cancel with the running turn's id, as its activity frames carry it, stops it", async (t) => {
  // Ids the pool makes itself, and ones it is handed (wakes and Claude timers).
  for (const options of [{}, { turnId: "wake-1", wake: true }]) {
    const h = poolWithActivity([{ delayMs: 200 }]);
    t.after(() => h.pool.close());
    const turn = h.pool.runTurn(SOLO, { prompt: "go" }, options);
    await until(() => h.turnIds().length === 1);
    assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, root: MESSAGE, turnId: h.turnIds()[0] }), { cancelled: true });
    assert.equal(h.interrupts(), 1);
    assert.deepEqual(h.resumes, [CHANNEL], "and its armed auto-resume, as without an id");
    assert.equal((await turn).stopReason, "cancelled");
  }
});

test("cancel with an ended turn's id leaves the turn that followed it running", async (t) => {
  const h = poolWithActivity([{}, { delayMs: 200 }]);
  t.after(() => h.pool.close());
  const first = h.pool.runTurn(SOLO, { prompt: "one" });
  const second = h.pool.runTurn(SOLO, { prompt: "two" });
  await first;
  await until(() => h.turnIds().length === 2);
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: h.turnIds()[0] }), CHANGED);
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, all: true, turnId: h.turnIds()[0] }), CHANGED);
  assert.equal(h.interrupts(), 0);
  assert.deepEqual(h.resumes, [], "an armed auto-resume stays too");
  assert.equal((await second).stopReason, "end_turn");
});

test("cancel without an id stops whichever turn runs", async (t) => {
  const h = poolWithActivity([{}, { delayMs: 200 }]);
  t.after(() => h.pool.close());
  await h.pool.runTurn(SOLO, { prompt: "one" });
  const second = h.pool.runTurn(SOLO, { prompt: "two" });
  await until(() => h.turnIds().length === 2);
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL }), { cancelled: true });
  assert.equal((await second).stopReason, "cancelled");
});

test("cancel with an id and no turn running stops nothing; a malformed id is refused", async (t) => {
  const h = poolWithActivity([{}]);
  t.after(() => h.pool.close());
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: "t1" }), CHANGED, "no session yet");
  await h.pool.runTurn(SOLO, { prompt: "one" });
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: h.turnIds()[0] }), CHANGED);
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL }), { cancelled: false }, "no id: the answer is unchanged");
  for (const turnId of ["", 7, null]) assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId }), { error: "invalid turn id" });
  assert.equal(h.interrupts(), 0);
});

// Between the model's last word and the turn's end (the reply fallback posts), Claude
// may already run its next turn in the same session: that one must not be stopped.
test("cancel with the id of a turn whose model is done doesn't reach its session", async (t) => {
  let release;
  const posting = new Promise((resolve) => { release = resolve; });
  let fallback = false;
  const h = poolWithActivity([{}], { replyFallback: async () => { fallback = true; await posting; return true; } });
  t.after(() => h.pool.close());
  const turn = h.pool.runTurn(SOLO, { prompt: "one" });
  await until(() => fallback);
  assert.equal(h.pool.getState(CHANNEL).state, "active");
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: h.turnIds()[0] }), CHANGED);
  assert.equal(h.interrupts(), 0);
  release();
  await turn;
});

// A turn is announced before its prompt is built, and a driver has nothing to interrupt until it gets one.
test("a Stop while the prompt is being built ends that turn, with or without its id, and never the next one", async (t) => {
  for (const named of [true, false]) {
    let release;
    const building = new Promise((resolve) => { release = resolve; });
    const firstTurns = [];
    const done = [];
    const h = poolWithActivity([], {
      promptBuilder: async (batch, { firstTurn }) => { firstTurns.push(firstTurn); if (batch.prompt === "one") await building; return batch.prompt; },
      notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    });
    t.after(() => h.pool.close());
    const first = h.pool.runTurn(SOLO, { prompt: "one" });
    const second = h.pool.runTurn(SOLO, { prompt: "two" });
    await until(() => firstTurns.length === 1);
    assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, ...(named ? { turnId: h.turnIds()[0] } : {}) }), { cancelled: true });
    release();
    assert.equal((await first).stopReason, "cancelled");
    assert.equal((await second).stopReason, "end_turn", "the next turn runs");
    assert.deepEqual(h.driver.calls.filter((call) => call.method === "prompt").map((call) => call.blocks[0]), ["two"], "the stopped one never reached the model");
    assert.deepEqual(firstTurns, [true, true], "so the next prompt still opens the session");
    assert.deepEqual(done.map((args) => args.stopReason), ["cancelled", "end_turn"]);
    assert.equal(h.pool.getState(CHANNEL).state, "idle");
  }
});

test("cancel by id finds a top-level message's turn without its thread root, in the same channel only", async (t) => {
  const h = poolWithActivity([{ delayMs: 300 }, { delayMs: 300 }]);
  t.after(() => h.pool.close());
  const other = "88888888-8888-4888-8888-888888888888";
  const root = "a".repeat(64);
  const wanted = h.pool.runTurn({ kind: "thread", channelId: CHANNEL, root: MESSAGE, key: `${CHANNEL}_${MESSAGE}` }, { prompt: "one" }, { turnId: "wanted" });
  const neighbour = h.pool.runTurn({ kind: "thread", channelId: CHANNEL, root, key: `${CHANNEL}_${root}` }, { prompt: "two" }, { turnId: "neighbour" });
  await until(() => h.turnIds().length === 2);
  assert.deepEqual(await h.control({ op: "cancel", channel: other, turnId: "wanted" }), CHANGED, "another channel can't name it");
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: "wante" }), CHANGED, "the exact id only");
  assert.equal(h.interrupts(), 0);
  assert.deepEqual(await h.control({ op: "cancel", channel: CHANNEL, turnId: "wanted" }), { cancelled: true });
  assert.deepEqual(h.resumes, [`${CHANNEL}_${MESSAGE}`], "only that conversation's auto-resume");
  assert.equal(h.interrupts(), 1);
  assert.equal((await wanted).stopRequested, true);
  assert.equal((await neighbour).stopRequested, undefined);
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

// node:test fails a test on an uncaught exception, so an unhandled socket error (EPIPE) shows here.
test("a client that is gone before its answer arrives doesn't take the agent down", { timeout: 20_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "control-gone-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sockPath = path.join(dir, "c.sock");
  let asked = 0;
  let answer;
  let held = new Promise((resolve) => { answer = resolve; });
  const control = await serveControl({ pool: null, controlDir: "", sockPath, busy: async () => { asked++; await held; return { keys: [] }; } });
  t.after(() => control.close());
  const ask = (line) => new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath, () => socket.write(line, () => resolve(socket)));
    socket.on("error", reject);
  });
  const busy = '{"op":"busy"}\n';

  // Closed while the answer is still being worked out.
  const early = await ask(busy);
  while (asked < 1) await new Promise((r) => setTimeout(r, 5));
  early.destroy();
  await new Promise((r) => setTimeout(r, 50));
  answer();

  // Closed in the same tick the answer is written: the server hasn't noticed yet, so the write itself fails.
  for (let i = 0; i < 20; i++) {
    held = new Promise((resolve) => { answer = resolve; });
    const before = asked;
    const late = await ask(busy + busy + busy);
    while (asked < before + 3) await new Promise((r) => setTimeout(r, 1));
    late.destroy();
    answer();
    await new Promise((r) => setImmediate(r));
  }
  await new Promise((r) => setTimeout(r, 50));

  const live = await ask(busy);
  const reply = await new Promise((resolve) => live.once("data", (d) => resolve(JSON.parse(String(d)))));
  assert.deepEqual(reply, { busy: false, turns: 0, wakes: 0 });
  live.destroy();
});
