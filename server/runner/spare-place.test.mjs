// node --test server/runner/spare-place.test.mjs
// One place more than the agent's own, only for the owner's messages in their DM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventQueue } from "./intake/queue.mjs";
import { SessionPool } from "./session/pool.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what = "condition") {
  for (let i = 0; i < 400; i++) { if (check()) return; await tick(5); }
  assert.fail(`timed out waiting for: ${what}`);
}

/** Turns that run until `end(key)`. */
function turns() {
  const running = new Map();
  const seen = [];
  const handler = (key) => async (batch, active) => {
    seen.push(batch.wake ? `${key}:wake` : key);
    await new Promise((resolve) => running.set(key, resolve));
    running.delete(key);
    return active.ownerDm;
  };
  return { running, seen, handler, end: (key) => running.get(key)() };
}

/** End every turn until nothing runs or waits. */
const drain = (queue, t) => until(() => { for (const key of [...t.running.keys()]) t.end(key); return !queue.busyKeys().length; }, "the queue to empty");

let n = 0;
const message = () => ({ id: (++n).toString(16).padStart(64, "0"), content: "hi" });

test("queue: with every place taken, only the owner's DM starts, one turn at a time", async () => {
  const queue = new EventQueue({ batchWindowMs: 1, maxConcurrent: 2 });
  const t = turns();
  const send = (key, options = {}) => queue.enqueue(key, message(), { handler: t.handler(key), ...options });
  await send("a");
  await send("b");
  await until(() => t.running.size === 2);
  await send("c");
  await send("dm", { ownerDm: true });
  await until(() => t.running.has("dm"), "the DM's turn");
  assert.ok(!t.running.has("c"), "another chat has to wait");
  assert.equal(queue.running, 2);
  // The DM's next message is another turn: after this one, still in the spare place.
  await send("dm", { ownerDm: true });
  // A second DM doesn't get a second spare place.
  await send("dm2", { ownerDm: true });
  await tick();
  assert.ok(!t.running.has("dm2"));
  t.end("dm");
  await until(() => t.seen.filter((k) => k.startsWith("dm")).length === 2);
  assert.ok(!t.running.has("c"), "the spare place never goes to another chat");
  t.end("a");
  await until(() => t.running.has("c"), "c in the freed place");
  await drain(queue, t);
  assert.deepEqual([queue.running, queue.spare], [0, null]);
  assert.deepEqual([...new Set(t.seen)].sort(), ["a", "b", "c", "dm", "dm2"]);
});

test("queue: what the owner didn't write in their DM waits for a normal place", async () => {
  const queue = new EventQueue({ batchWindowMs: 1, maxConcurrent: 1 });
  const t = turns();
  await queue.enqueue("a", message(), { handler: t.handler("a") });
  await until(() => t.running.has("a"));
  // A job's end, a timer or Attention in the DM: a wake.
  const wake = queue.beginWake("dm", "a job ended", t.handler("dm"));
  // A message of someone else, also batched with one of the owner's.
  await queue.enqueue("mixed", message(), { handler: t.handler("mixed"), ownerDm: true });
  await queue.enqueue("mixed", message(), { handler: t.handler("mixed") });
  assert.equal(await queue.beginRecovery("dm3", async () => "ran"), "busy");
  await tick();
  assert.deepEqual(t.seen, ["a"]);
  // The owner writes: before the wake that still waits, which then runs in a normal place.
  await queue.enqueue("dm", message(), { handler: t.handler("dm"), ownerDm: true });
  await until(() => t.running.has("dm"));
  assert.deepEqual(t.seen, ["a", "dm"]);
  t.end("dm");
  await tick();
  assert.deepEqual(t.seen, ["a", "dm"], "the wake doesn't take the spare place over");
  t.end("a");
  await drain(queue, t);
  assert.equal(await wake, false);
  assert.deepEqual([...t.seen].sort(), ["a", "dm", "dm:wake", "mixed"]);
  assert.deepEqual([queue.running, queue.spare], [0, null]);
});

test("queue: a turn in the spare place that waits for memory leaves the count of the others alone", async () => {
  const queue = new EventQueue({ batchWindowMs: 1, maxConcurrent: 1 });
  const t = turns();
  await queue.enqueue("a", message(), { handler: t.handler("a") });
  await until(() => t.running.has("a"));
  let active;
  let end;
  await queue.enqueue("dm", message(), { handler: async (_batch, a) => { active = a; a.onHold(true); await new Promise((r) => { end = r; }); a.onHold(false); }, ownerDm: true });
  await until(() => active);
  await queue.enqueue("b", message(), { handler: t.handler("b") });
  await tick();
  assert.deepEqual([queue.running, t.running.has("b")], [1, false]);
  end();
  await until(() => queue.spare === null);
  assert.equal(queue.running, 1);
  t.end("a");
  await until(() => t.running.has("b"));
  t.end("b");
  await until(() => queue.running === 0);
});

test("pool: the owner's DM turn gets a slot of its own, also after a failed one; memory is still checked", async () => {
  const running = new Map();
  let low = "";
  const pool = new SessionPool({
    maxConcurrent: 1,
    driverFactory: async ({ key }) => ({
      open: async () => { if (key === "broken") throw new Error("no"); return { id: key }; },
      prompt: () => new Promise((resolve) => running.set(key, () => { running.delete(key); resolve({ stopReason: "end_turn", text: "" }); })),
      close: async () => {},
    }),
    memoryCheck: async () => low,
    memoryWait: { pollMs: 5, noticeMs: 60_000, maxMs: 60_000, spacingMs: 60_000 },
    log: quiet,
  });
  const run = (key, options) => pool.runTurn({ key, channelId: key }, { prompt: "go", events: [] }, options);
  const a = run("a");
  await until(() => running.has("a"));
  const b = run("b");
  assert.equal((await run("broken", { ownerDm: true })).stopReason, "error");
  assert.equal(pool.spare, null);
  low = "low";
  const dm = run("dm", { ownerDm: true });
  await tick(30);
  assert.ok(!running.has("dm"), "low on memory: it waits as before");
  low = "";
  await until(() => running.has("dm"));
  assert.ok(!running.has("b"));
  running.get("dm")();
  await dm;
  await tick();
  assert.ok(!running.has("b"), "its slot goes to nobody else");
  running.get("a")();
  await a;
  await until(() => running.has("b"));
  running.get("b")();
  await b;
  assert.deepEqual([pool.running, pool.spare], [0, null]);
  await pool.close();
});
