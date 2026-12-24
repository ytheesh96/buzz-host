import test from "node:test";
import assert from "node:assert/strict";
import { LIVENESS_HEARTBEAT_MS, SessionPool, STEP_REPORT_MS, TYPING_HEARTBEAT_MS } from "./pool.mjs";
import { RelayClient } from "../relay/client.mjs";
import { createActivityPublisher } from "../activity/frames.mjs";
import { bytesToHex, hexToBytes, schnorr } from "../../noble.mjs";

const A = "a".repeat(64);
const B = "b".repeat(64);
const OWNER = bytesToHex(schnorr.getPublicKey(hexToBytes("2".repeat(64))));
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

/** A pool whose frames and buzz-host notices are kept; `emit` plays the driver's tool events. */
async function withSteps(t, { scope = scopeOf(A), batch = { prompt: "long job" }, options } = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_800_000_000_000 });
  const notices = [];
  const activity = createActivityPublisher({ privateKey: "1".repeat(64), agentPubkey: A, ownerPubkey: OWNER, relay: { async publish() {} } });
  const driver = heldDriver();
  const pool = new SessionPool({ driverFactory: async () => driver, activity, notifyHost: async (name, args) => { notices.push({ name, ...args }); } });
  t.after(() => {
    // Also after a failed assertion: an open turn on a mocked clock never settles.
    for (const p of driver.pending.splice(0)) p.resolve({ stopReason: "end_turn", text: "" });
    t.mock.timers.reset();
    pool.close();
  });
  const turn = pool.runTurn(scope, batch, options);
  await started(driver);
  const emit = driver.pending[0].options.onEvent;
  const tick = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  const beat = async () => {
    const from = activity.replay.length;
    await tick(LIVENESS_HEARTBEAT_MS);
    return activity.replay.slice(from);
  };
  const reported = () => notices.filter((n) => n.name === "_acp_turn_step");
  const end = async () => { driver.pending.shift().resolve({ stopReason: "end_turn", text: "" }); await turn; };
  return { activity, emit, tick, beat, reported, end };
}
const BASH = { type: "tool_start", id: "t1", name: "Bash", title: "Bash: ./secret-command --token", kind: "execute", input: { command: "./secret-command --token", description: "Run the long job" } };

test("heartbeat: a step still running is sent again with every liveness frame, without its command", async (t) => {
  const { emit, beat, end } = await withSteps(t);
  assert.deepEqual((await beat()).map((f) => f.kind), ["turn_liveness"], "no step yet: as before");
  emit(BASH);
  await settle();
  for (let i = 0; i < 3; i++) {
    const [frame, ...more] = await beat();
    assert.equal(more.length, 0, "one frame per beat");
    assert.equal(frame.kind, "batch");
    const [alive, step] = frame.payload.events;
    assert.equal(alive.kind, "turn_liveness");
    assert.equal(new Set([frame.seq, alive.seq, step.seq].filter(Number.isSafeInteger)).size, 3, "Buzz can't place a turn whose frames share or lack a seq");
    for (const child of [alive, step]) {
      assert.equal(child.turnId, frame.turnId);
      assert.equal(child.channelId, A);
      assert.ok(Number.isFinite(Date.parse(child.timestamp)));
    }
    assert.equal(step.kind, "acp_read");
    assert.deepEqual(step.payload.params.update, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", kind: "execute", _meta: { buzz: { description: "Run the long job" } } });
    assert.equal(JSON.stringify(frame).includes("secret-command"), false);
  }
  emit({ type: "tool_result", id: "t1" });
  assert.deepEqual((await beat()).map((f) => f.kind), ["turn_liveness"], "a finished step is not sent again");
  await end();
});

test("heartbeat: buzz-host is told a step's short label, at most every 2 s, and again while it runs", async (t) => {
  const { emit, tick, beat, reported, end } = await withSteps(t);
  emit(BASH);
  await tick(0);
  assert.deepEqual(reported().map((n) => [n.channel, n.title]), [[A, "Run the long job"]]);
  assert.equal(JSON.stringify(reported()).includes("secret-command"), false);
  emit({ type: "tool_result", id: "t1" });
  // A burst of quick steps: only the last one counts.
  for (let i = 0; i < 20; i++) {
    emit({ type: "tool_start", id: `r${i}`, title: `Read: /private/${i}`, kind: "read", input: { file_path: `/private/${i}` } });
    emit({ type: "tool_result", id: `r${i}` });
  }
  await tick(STEP_REPORT_MS - 1);
  assert.equal(reported().length, 1);
  await tick(1);
  assert.deepEqual(reported().map((n) => n.title), ["Run the long job", "Reading"]);
  await beat();
  assert.equal(reported().length, 2, "nothing runs: nothing to repeat");
  emit({ type: "tool_start", id: "x", title: "mcp", kind: "other" });
  await tick(0);
  await beat();
  assert.deepEqual(reported().slice(2).map((n) => n.title), ["Running a tool", "Running a tool"], "repeated for a restarted buzz-host");
  const total = reported().length;
  await end();
  await tick(LIVENESS_HEARTBEAT_MS * 2);
  assert.equal(reported().length, total, "nothing after the turn ended");
});

test("heartbeat: parallel and updated steps", async (t) => {
  const { emit, tick, beat, reported, end } = await withSteps(t);
  emit({ type: "tool_start", id: "a", title: "Terminal", kind: "execute", status: "pending" });
  emit({ type: "tool_update", id: "a", status: "in_progress", input: { command: "ls", description: "List files" } });
  emit({ type: "tool_start", id: "b", title: "Read", kind: "read" });
  const [frame] = await beat();
  assert.deepEqual(frame.payload.events.slice(1).map((e) => e.payload.params.update).map((u) => [u.toolCallId, u.status, u._meta?.buzz.description]), [["a", "in_progress", "List files"], ["b", "in_progress", undefined]]);
  assert.equal(reported()[0].title, "Running 2 tools");
  emit({ type: "tool_update", id: "b", status: "completed" });
  await tick(STEP_REPORT_MS);
  assert.equal(reported().at(-1).title, "List files");
  emit({ type: "tool_update", id: "a", status: "cancelled" });
  assert.deepEqual((await beat()).map((f) => f.kind), ["turn_liveness"], "a cancelled step is over too");
  await end();
});

test("heartbeat: every beat says where its turn runs, also between two steps", async (t) => {
  const [M1, M2, ROOT] = ["1", "2", "3"].map((c) => c.repeat(64));
  const placed = async (setup, steer) => {
    const h = await withSteps(t, setup);
    // Buzz shows no step of the turn, new ones included, until a beat has said this.
    const placeOf = (frame) => (frame.kind === "batch" ? frame.payload.events : [frame]).filter((e) => e.kind !== "acp_read").map((e) => [e.kind, e.payload]);
    if (steer) await h.activity.turnSteered({ turnId: h.activity.replay[0].turnId, channelId: A }, { triggeringEventIds: [steer] });
    const [idle] = await h.beat();
    h.emit(BASH);
    await settle();
    const [busy] = await h.beat();
    await h.end();
    t.mock.timers.reset();
    assert.deepEqual(placeOf(busy), placeOf(idle));
    return placeOf(idle);
  };
  const message = (id, tags = []) => ({ events: [{ id, pubkey: OWNER, kind: 9, content: "go", tags, created_at: 1 }], prompt: "x" });
  assert.deepEqual(await placed({ batch: message(M1) }, M2), [["turn_liveness", { threadRootEventId: null }], ["turn_steered", { triggeringEventIds: [M1, M2] }]], "a message at the top level, and one folded in later");
  const many = Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(64, "0"));
  assert.deepEqual((await placed({ batch: { events: many.map((id) => message(id).events[0]), prompt: "x" } }))[1], ["turn_steered", { triggeringEventIds: many.slice(0, 64) }], "Buzz drops a longer list whole");
  const inThread = { kind: "thread", channelId: A, root: M1, key: `${A}_${M1}` };
  assert.deepEqual(await placed({ scope: inThread, batch: message(M1) }), [["turn_liveness", { threadRootEventId: M1 }], ["turn_steered", { triggeringEventIds: [M1] }]], "a message that starts its own thread, as its prompt names it");
  assert.deepEqual(await placed({ batch: message(M1, [["e", ROOT, "", "root"]]) }), [["turn_liveness", { threadRootEventId: ROOT }], ["turn_steered", { triggeringEventIds: [M1] }]]);
  assert.deepEqual(await placed({ options: { wake: true } }), [["turn_liveness", { threadRootEventId: null }]], "a wake at the top level");
  assert.deepEqual(await placed({ scope: { ...inThread, root: ROOT, key: `${A}_${ROOT}` }, options: { wake: true } }), [["turn_liveness", { threadRootEventId: ROOT }]], "a wake in a thread");
});
