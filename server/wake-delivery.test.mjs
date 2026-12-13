// TMPDIR=/tmp node --test server/wake-delivery.test.mjs
// A delegated turn goes over the worker runner's control socket and is acked
// once queued; a wake file is written only when no runner takes it, and a wake
// id runs once whichever way (or ways) it arrived.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deliverWake } from "./wake-delivery.mjs";
import { serveControl } from "./runner/session/control.mjs";
import { WakeScanner } from "./runner/session/wake.mjs";

const WORKER = "b".repeat(64);
const CHANNEL = "123e4567-e89b-42d3-a456-426614174000";

async function until(check, what, ms = 3_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** A worker agent: its wake dir, runner scanner(s), and optionally a control socket. */
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wake-deliv-"));
  const dataDir = path.join(root, "agents");
  const runDir = path.join(root, "run");
  const wakeDir = path.join(dataDir, WORKER, "wake");
  await fs.mkdir(wakeDir, { recursive: true });
  const ran = [];
  const scanners = [];
  const scanner = ({ runWake } = {}) => {
    const s = new WakeScanner({
      wakeDir,
      intervalMs: 60_000,
      unwatchedMs: 60_000,
      log: { error() {} },
      runWake: runWake ?? (async (request) => void ran.push(request)),
    });
    scanners.push(s);
    return s;
  };
  const servers = [];
  // One per test: the socket is named after this process's pid.
  const serve = async (s) => {
    const server = await serveControl({
      pool: null,
      controlDir: path.join(runDir, `${WORKER.slice(0, 16)}.d`),
      wake: s ? (request) => s.submit(request) : null,
    });
    servers.push(server);
    return server;
  };
  t.after(async () => {
    await Promise.all(servers.map((s) => s.close()));
    await Promise.all(scanners.map((s) => s.stop()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const wakeFiles = async () => (await fs.readdir(wakeDir)).filter((name) => name.endsWith(".json") && !name.startsWith("."));
  const deliver = (fields = {}) =>
    deliverWake({ dataDir, runDir, workerPubkey: WORKER, wakeId: "orch-t1-1", channelId: CHANNEL, prompt: "do it", log: { warn() {} }, ...fields });
  return { root, dataDir, runDir, wakeDir, ran, scanner, serve, wakeFiles, deliver };
}

test("over the control socket: acked once queued, carries model and effort, writes no wake file", async (t) => {
  const h = await setup(t);
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = h.scanner({ runWake: async (request) => { h.ran.push(request); await gate; return { turnId: "turn-1" }; } });
  await h.serve(s);
  const wake = await h.deliver({ model: "claude-fable-5-2", effort: "high" });
  // The ack comes before the turn ends: the turn is still held open here.
  assert.deepEqual(wake, { id: "orch-t1-1", via: "socket" });
  await until(() => h.ran.length === 1, "the turn started");
  assert.equal(s.busyCount(), 1, "counted as a wake in flight (busy op)");
  assert.deepEqual(h.ran[0], { id: "orch-t1-1", channel: CHANNEL, prompt: "do it", model: "claude-fable-5-2", effort: "high" });
  assert.deepEqual(await h.wakeFiles(), []);
  release();
  const result = path.join(h.wakeDir, "results", "orch-t1-1.json");
  await until(() => fs.stat(result).then(() => true, () => false), "its result");
  assert.equal(JSON.parse(await fs.readFile(result, "utf8")).turn_id, "turn-1");
});

test("no runner socket, a stale one, or a runner without the op: a wake file, without model and effort", async (t) => {
  const h = await setup(t);
  // 1. No socket at all (runner stopped).
  const first = await h.deliver({ wakeId: "w-none", model: "m", effort: "low" });
  assert.equal(first.via, "file");
  assert.equal(first.path, path.join(h.wakeDir, "w-none.json"));
  assert.deepEqual(JSON.parse(await fs.readFile(first.path, "utf8")), { id: "w-none", channel: CHANNEL, prompt: "do it" });

  // 2. A socket file nobody listens on (runner restarting).
  const dead = path.join(h.runDir, `${WORKER.slice(0, 16)}.d`, "999.sock");
  await fs.mkdir(path.dirname(dead), { recursive: true });
  await fs.writeFile(dead, "");
  assert.equal((await h.deliver({ wakeId: "w-dead" })).via, "file");
  await fs.rm(dead);

  // 3. A runner from before the op answers "unknown op".
  await h.serve(null);
  assert.equal((await h.deliver({ wakeId: "w-off" })).via, "file");

  assert.deepEqual((await h.wakeFiles()).sort(), ["w-dead.json", "w-none.json", "w-off.json"]);
  // Whoever reads the dir later runs them.
  const s = h.scanner();
  await s.scanOnce();
  await until(() => h.ran.length === 3, "all three");
  assert.deepEqual(h.ran.map((r) => r.id).sort(), ["w-dead", "w-none", "w-off"]);
});

test("a runner that refuses the request: falls back to the file", async (t) => {
  const h = await setup(t);
  await h.serve(h.scanner());
  const warnings = [];
  const wake = await h.deliver({ model: "bad model id", log: { warn: (line) => warnings.push(line) } });
  assert.equal(wake.via, "file");
  assert.match(warnings.join("\n"), /model must be a model id/);
});

test("both paths race: one turn per wake id, whichever arrives first", async (t) => {
  const h = await setup(t);
  // Two runner processes of the same agent share the wake dir; one serves the socket.
  const a = h.scanner();
  const b = h.scanner();
  await h.serve(a);

  // Socket first, then a file copy (the ack was lost on the way back), read by the other process.
  assert.equal((await h.deliver({ wakeId: "w-1" })).via, "socket");
  await fs.writeFile(path.join(h.wakeDir, "w-1.json"), JSON.stringify({ id: "w-1", channel: CHANNEL, prompt: "do it" }));
  await b.scanOnce();
  await a.scanOnce();

  // File first (old orchestrator), then the same id over the socket: acked, not run again.
  await fs.writeFile(path.join(h.wakeDir, "w-2.json"), JSON.stringify({ id: "w-2", channel: CHANNEL, prompt: "do it" }));
  await b.scanOnce();
  assert.deepEqual(await a.submit({ id: "w-2", channel: CHANNEL, prompt: "do it" }), { accepted: true, id: "w-2", duplicate: true });

  // Both at once.
  await fs.writeFile(path.join(h.wakeDir, "w-3.json"), JSON.stringify({ id: "w-3", channel: CHANNEL, prompt: "do it" }));
  const [sent] = await Promise.all([h.deliver({ wakeId: "w-3" }), b.scanOnce(), a.scanOnce()]);
  assert.equal(sent.via, "socket");

  await pause(50);
  assert.deepEqual(h.ran.map((r) => r.id).sort(), ["w-1", "w-2", "w-3"]);
  assert.deepEqual(await h.wakeFiles(), [], "the dropped copies are gone");
});

test("submit refuses an invalid request, and any wake once stopping", async (t) => {
  const h = await setup(t);
  const s = h.scanner();
  assert.match((await s.submit({ id: "../x", prompt: "x" })).error, /id must match/);
  assert.match((await s.submit({ id: "w", prompt: "x", effort: "high" })).error, /need a channel/);
  await s.stop();
  assert.deepEqual(await s.submit({ id: "w", channel: CHANNEL, prompt: "x" }), { error: "wakes are stopping" });
  assert.deepEqual(h.ran, []);
});

test("a runner that is shutting down refuses socket wakes, so the file waits for the next one", async (t) => {
  const h = await setup(t);
  let stopping = false;
  const s = new WakeScanner({ wakeDir: h.wakeDir, isStopping: () => stopping, runWake: async (r) => void h.ran.push(r), log: { error() {} } });
  t.after(() => s.stop());
  await h.serve(s);
  stopping = true;
  const wake = await h.deliver({ wakeId: "w-late", log: { warn() {} } });
  assert.equal(wake.via, "file");
  assert.deepEqual(await h.wakeFiles(), ["w-late.json"]);
  assert.deepEqual(h.ran, []);
  // The marker was not taken: the next runner runs the file.
  const next = h.scanner();
  await next.scanOnce();
  await until(() => h.ran.length === 1, "the next runner ran it");
});
