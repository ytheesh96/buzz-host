// Holding a new session back while the machine is low on memory. Every reading
// here is simulated: nothing puts real pressure on the machine.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { EventQueue } from "./intake/queue.mjs";
import { createMemoryCheck, memoryCheckFrom, parsePressure, SESSION_BYTES } from "./session/memory.mjs";
import { SessionPool } from "./session/pool.mjs";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const UNIT = "/user.slice/app.slice/app-buzz.slice/buzz-agent@79.service";
const PSI = (avg10, avg60 = avg10) => `some avg10=90.00 avg60=90.00 avg300=1.00 total=1\nfull avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\n`;

/** A Linux machine's files: plenty free unless `over` says otherwise. */
function machine(over = {}) {
  const files = {
    "/proc/self/cgroup": `0::${UNIT}\n`,
    "/proc/meminfo": `MemTotal: 7973000 kB\nMemAvailable: ${3 * GB / 1024} kB\n`,
    "/proc/pressure/memory": PSI(0),
    [`${UNIT}/memory.current`]: String(600 * MB),
    [`${UNIT}/memory.high`]: String(2 * GB),
    [`${UNIT}/memory.max`]: String(4 * GB),
    [`${UNIT}/memory.stat`]: `anon 1\nfile ${100 * MB}\nkernel 1\n`,
    [`${UNIT}/memory.pressure`]: PSI(0),
    "/user.slice/app.slice/memory.high": "max\n",
    "/user.slice/app.slice/memory.max": "max\n",
    "/user.slice/app.slice/memory.current": String(6 * GB),
    "/user.slice/app.slice/memory.pressure": PSI(0),
    ...over,
  };
  return createMemoryCheck({ platform: "linux", procDir: "/proc", cgroupDir: "/", read: (file) => files[path.posix.normalize(file)] ?? "" });
}

test("memory check: room on a quiet machine; the limits, pressure and free memory that stop a session", async () => {
  assert.equal(await machine()(), "");
  // Both oomd kills (2026-12-09 22:52, 2026-12-10 00:05): the unit at its 2 GB MemoryHigh, the slice stalled.
  const atLimit = { [`${UNIT}/memory.current`]: String(2 * GB) };
  assert.match(await machine(atLimit)(), /^100 MB left before this agent's memory limit$/);
  assert.match(await machine({ "/user.slice/app.slice/memory.pressure": PSI(70.03, 51.27) })(), /^memory pressure 70%$/);
  // Once throttling has pushed the unit back under its limit, the minute average still shows it.
  assert.match(await machine({ "/user.slice/app.slice/memory.pressure": PSI(2, 41.9) })(), /^memory pressure 42%$/);
  assert.match(await machine({ "/proc/pressure/memory": PSI(12) })(), /pressure 12%/);
  assert.match(await machine({ "/proc/meminfo": "MemAvailable: 204800 kB\n" })(), /^200 MB of memory available$/);
  assert.equal(await machine({ "/user.slice/app.slice/memory.pressure": PSI(4) })(), "", "a little pressure is normal");
});

test("memory check: cached files aren't in the way, sessions just started are", async () => {
  const busy = { [`${UNIT}/memory.current`]: String(1700 * MB) };
  assert.match(await machine(busy)(), /left before/);
  assert.equal(await machine({ ...busy, [`${UNIT}/memory.stat`]: `file ${500 * MB}\n` })(), "");
  assert.equal(await machine({ [`${UNIT}/memory.current`]: String(1500 * MB) })(), "");
  assert.match(await machine({ [`${UNIT}/memory.current`]: String(1500 * MB) })(SESSION_BYTES), /left before/);
  assert.match(await machine({ "/user.slice/app.slice/memory.max": String(6 * GB) })(), /before app\.slice's memory limit/);
});

test("memory check: files it can't read never hold a session back", async () => {
  assert.equal(await createMemoryCheck({ platform: "linux", read: () => "" })(), "");
  assert.equal(await createMemoryCheck({ platform: "win32" })(), "");
  // A container: its cgroup is the root of its own namespace.
  const files = { "/proc/self/cgroup": "0::/\n", "/cg/memory.max": String(GB), "/cg/memory.current": String(900 * MB) };
  assert.match(await createMemoryCheck({ platform: "linux", cgroupDir: "/cg", read: (f) => files[path.posix.normalize(f)] ?? "" })(), /^124 MB left/);
  assert.equal(parsePressure("some avg10=1.00 avg60=1.00 avg300=1.00 total=1"), null);
});

test("memory check: macOS goes by the kernel's pressure level, and by nothing when sysctl fails", async () => {
  const mac = (sysctl) => createMemoryCheck({ platform: "darwin", sysctl })();
  assert.equal(await mac(async () => "1"), "");
  assert.equal(await mac(async () => "2"), "", "a Mac sits at 'warning' for hours");
  assert.match(await mac(async () => "4"), /macOS/);
  assert.equal(await mac(async () => { throw new Error("no sysctl"); }), "");
});

test("memory check: BUZZ_HOST_MEMORY_FLOOR_MB, 0 turns it off", () => {
  assert.equal(loadConfig({}).memoryFloorMb, 512);
  assert.equal(memoryCheckFrom(loadConfig({ BUZZ_HOST_MEMORY_FLOOR_MB: "0" })), null);
  assert.equal(typeof memoryCheckFrom(loadConfig({})), "function");
});

// ---------- the pool ----------

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what = "condition") {
  for (let i = 0; i < 400; i++) { if (check()) return; await tick(); }
  assert.fail(`timed out waiting for: ${what}`);
}

/** A pool whose turns end when the test says, on a machine whose memory the test sets. */
function harness({ low = "", maxConcurrent = 4, memoryWait = {}, ...over } = {}) {
  const h = { low, opened: [], closed: [], running: new Map(), logs: [], notices: [], owns: [], host: [], busyInBackground: new Set(), checks: [] };
  const driver = {
    id: "fake",
    open: async ({ scopeKey }) => { h.opened.push(scopeKey); return { id: scopeKey, scopeKey }; },
    prompt: (session) => new Promise((resolve) => h.running.set(session.scopeKey, () => { h.running.delete(session.scopeKey); resolve({ stopReason: "end_turn", text: "" }); })),
    isActive: (session) => h.busyInBackground.has(session.scopeKey),
    close: async (session) => { h.closed.push(session.scopeKey); },
  };
  const line = (text) => h.logs.push(text);
  h.pool = new SessionPool({
    maxConcurrent,
    driverFactory: async () => driver,
    memoryCheck: async (reserved) => { h.checks.push(reserved); return typeof h.low === "function" ? h.low(h) : h.low; },
    memoryWait: { pollMs: 10, noticeMs: 40, maxMs: 60_000, spacingMs: 60_000, ...memoryWait },
    onMemoryWait: async (scope, _batch, { own }) => { h.notices.push(scope.key); h.owns.push(own); },
    notifyHost: async (name, args) => { h.host.push({ name, ...args }); },
    log: { log: line, warn: line },
    ...over,
  });
  h.run = (key, options) => h.pool.runTurn({ key, channelId: key }, { prompt: key }, options);
  h.finish = async (key) => { await until(() => h.running.has(key), `${key} running`); h.running.get(key)(); };
  return h;
}

test("pool: a new session waits while memory is low, says so, and starts when it frees up", async () => {
  const h = harness();
  const first = h.run("a");
  await until(() => h.running.has("a"));
  h.low = "memory pressure 70%";
  const second = h.run("b");
  await until(() => h.logs.some((l) => l.includes("b: low on memory (memory pressure 70%)")));
  await until(() => h.notices.length === 1, "its chat told");
  assert.deepEqual([h.opened, h.pool.running], [["a"], 1], "not started, and not in a slot");
  assert.deepEqual(h.pool.busyKeys(), ["a", "b"], "an agent restart waits for it");
  await tick(60);
  assert.equal(h.notices.length, 1, "told once");
  h.low = "";
  await h.finish("b");
  assert.equal((await second).stopReason, "end_turn");
  await h.finish("a");
  await first;
  assert.equal(h.logs.filter((l) => /low on memory/.test(l)).length, 1, "logged once");
});

test("pool: a turn in an open session is never held", async () => {
  const h = harness({ maxConcurrent: 2 });
  for (const key of ["a", "b"]) { const turn = h.run(key); await h.finish(key); await turn; }
  const busy = h.run("a");
  await until(() => h.running.has("a"));
  h.busyInBackground.add("b"); // b's session can't be closed to make room
  h.low = "low";
  const held = h.run("c");
  await until(() => h.logs.some((l) => l.startsWith("c: low on memory")));
  const open = h.run("b");
  await h.finish("b");
  assert.equal((await open).stopReason, "end_turn");
  h.low = "";
  await h.finish("c");
  await held;
  await h.finish("a");
  await busy;
});

test("pool: idle sessions are closed first, longest idle first, before anyone waits", async () => {
  const h = harness();
  for (const key of ["old", "new"]) { const turn = h.run(key); await h.finish(key); await turn; await tick(3); }
  const busy = h.run("busy");
  await until(() => h.running.has("busy"));
  h.low = ({ closed }) => (closed.length ? "" : "low");
  const turn = h.run("fresh");
  await h.finish("fresh");
  await turn;
  assert.deepEqual(h.closed, ["old"], "one was enough");
  assert.ok(!h.logs.some((l) => l.includes("fresh: low on memory")));
  await h.finish("busy");
  await busy;
});

test("pool: an agent with nothing open starts whatever the memory, one at a time", async () => {
  const h = harness({ low: "low" });
  const both = [h.run("a"), h.run("b")];
  await until(() => h.running.size === 1);
  await until(() => h.logs.some((l) => l.includes("b: low on memory")));
  assert.deepEqual(h.opened, ["a"]);
  await h.finish("a");
  await h.finish("b"); // a's idle session is closed for it
  await Promise.all(both);
  assert.deepEqual(h.closed, ["a"]);
});

test("pool: sessions that just started are counted until the readings show them", async () => {
  const h = harness();
  const turns = ["a", "b", "c"].map((key) => h.run(key));
  await until(() => h.running.size === 3);
  assert.deepEqual(h.checks, [SESSION_BYTES, 2 * SESSION_BYTES]);
  for (const key of ["a", "b", "c"]) await h.finish(key);
  await Promise.all(turns);
});

test("pool: after the longest wait a session starts anyway, one at a time, in order", async () => {
  const h = harness({ memoryWait: { maxMs: 60, spacingMs: 80 } });
  const turns = [h.run("a")];
  await until(() => h.running.has("a"));
  h.low = "low";
  turns.push(h.run("b"), h.run("c"));
  await until(() => h.running.has("b"));
  assert.ok(!h.opened.includes("c"), "c still waits its turn");
  await until(() => h.running.has("c"));
  assert.equal(h.logs.filter((l) => l.includes("anyway")).length, 2);
  for (const key of ["a", "b", "c"]) await h.finish(key);
  await Promise.all(turns);
});

test("pool: at the agent's own limit a turn waits less long than on a full computer, and its chat is told which it is", async () => {
  const h = harness({ memoryWait: { noticeMs: 0, maxMs: 60_000, ownMaxMs: 60, spacingMs: 0 } });
  const turns = [h.run("a")];
  await until(() => h.running.has("a"));
  h.low = await machine({ [`${UNIT}/memory.current`]: String(2 * GB) })();
  turns.push(h.run("b"));
  await until(() => h.running.has("b"));
  h.low = "200 MB of memory available";
  turns.push(h.run("c"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(!h.running.has("c"), "a full computer: the long wait");
  assert.deepEqual(h.owns, [true, false]);
  h.low = "";
  await until(() => h.running.has("c"));
  for (const key of ["a", "b", "c"]) await h.finish(key);
  await Promise.all(turns);
});

test("pool: Stop ends a turn that is waiting, and tells the host", async () => {
  const h = harness();
  const busy = h.run("a");
  await until(() => h.running.has("a"));
  h.low = "low";
  const held = h.run("b", { turnId: "t1" });
  await until(() => h.logs.some((l) => l.startsWith("b: low")));
  assert.deepEqual(h.pool.cancel("b"), { cancelled: true });
  assert.deepEqual(await held, { stopReason: "cancelled", turnId: "t1" });
  assert.ok(h.host.some((e) => e.name === "_acp_turn_done" && e.channel === "b" && e.stopReason === "cancelled"));
  h.low = "";
  const again = h.run("b");
  await h.finish("b");
  await again;
  await h.finish("a");
  await busy;
});

test("pool: a runner that stops doesn't wait for turns that are waiting for memory", async () => {
  const h = harness();
  const busy = h.run("a");
  await until(() => h.running.has("a"));
  h.low = "low";
  const held = h.run("b");
  await until(() => h.logs.some((l) => l.startsWith("b: low")));
  h.pool.stopMemoryWaits();
  assert.match((await held).error, /shutting down/);
  await h.finish("a");
  await busy;
});

test("queue: turns waiting for memory give up their place, so a message to an open session goes ahead", async () => {
  const queue = new EventQueue({ batchWindowMs: 1, maxConcurrent: 2 });
  const done = [];
  const holds = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = async (_batch, active) => { active.onHold(true); active.onHold(true); holds.push(active); await gate; active.onHold(false); done.push("held"); };
  const ready = async () => { done.push("ready"); };
  await queue.enqueue("one", { id: "1" }, { handler: held });
  await queue.enqueue("two", { id: "2" }, { handler: held });
  await until(() => holds.length === 2);
  await queue.enqueue("three", { id: "3" }, { handler: ready });
  await until(() => done.includes("ready"));
  const wake = await queue.beginWake("four", "go", async (_batch, active) => { assert.equal(typeof active.onHold, "function"); return "woke"; });
  assert.equal(wake, "woke");
  release();
  await until(() => done.length === 3);
  await tick(10);
  assert.equal(queue.running, 0);
});
