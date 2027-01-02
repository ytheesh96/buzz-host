// A worker that is killed or restarted mid-turn ends its task (worker-watch.mjs).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createOrchestrator } from "./orchestrator.mjs";
import { createMockDriver } from "./runner/drivers/mock/driver.mjs";
import { RESTARTED, SessionPool } from "./runner/session/pool.mjs";
import { serveControl } from "./runner/session/control.mjs";
import { createWorkerWatch, WORKER_NOT_RUNNING, WORKER_OUT_OF_MEMORY, WORKER_RESTARTED, workerState } from "./worker-watch.mjs";

const OWNER = "1".repeat(64);
const BOSS = "a".repeat(64);
const WORKER = "c".repeat(64);
const CHANNEL = "123e4567-e89b-42d3-a456-426614174000";
const ROOT = "f".repeat(64);
const CHAT = `${CHANNEL}_${ROOT}`;
const quiet = { log() {}, warn() {}, error() {} };
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what = "condition") {
  for (let i = 0; i < 400; i++) { if (await check()) return; await tick(); }
  assert.fail(`timed out waiting for: ${what}`);
}
async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "worker-watch-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function watchHarness(t, opts = {}) {
  const dataDir = await tempDir(t);
  await fs.mkdir(path.join(dataDir, WORKER, "wake", "results"), { recursive: true });
  await fs.writeFile(path.join(dataDir, WORKER, "meta.json"), JSON.stringify({ runtime: "claude" }));
  const h = { now: 0, state: "running", ended: [], dataDir };
  h.watch = createWorkerWatch({ dataDir, runDir: "", intervalMs: 1e9, goneMs: 60_000, clock: () => h.now, state: async () => h.state, log: quiet, ...opts });
  h.start = (opts) => h.watch.watch("t1", { workerPubkey: WORKER, channelId: CHANNEL, wakeId: "orch-t1-1", onGone: (done) => h.ended.push(done), ...opts });
  h.at = async (secs, state) => { h.now = secs * 1000; h.state = state; await h.watch.check(); };
  t.after(() => h.watch.close());
  return h;
}

test("watch: a turn is gone only once its worker has run nothing for a minute", async (t) => {
  const h = await watchHarness(t);
  h.start();
  h.watch.seen("t1", { started: true });
  await h.at(0, "running");
  await h.at(15, "none");
  await h.at(60, "none");
  await h.at(74, "none");
  assert.deepEqual(h.ended, []);
  await h.at(75, "none");
  assert.deepEqual(h.ended, [{ stopReason: "error", error: WORKER_RESTARTED, restarted: true }]);
  await h.at(200, "none");
  assert.equal(h.ended.length, 1, "once");
});

test("watch: out of memory is said only when the service manager reports it, since the worker was last alive", async (t) => {
  const asked = [];
  let answer = async () => true;
  const h = await watchHarness(t, { ranOutOfMemory: (pubkey, since) => { asked.push([pubkey, since]); return answer(); } });
  const die = async (from) => {
    h.start({ started: true });
    await h.at(from, "running");
    await h.at(from + 15, "none");
    await h.at(from + 75, "none");
    return h.ended.pop().error;
  };
  assert.equal(await die(100), WORKER_OUT_OF_MEMORY);
  assert.deepEqual(asked, [[WORKER, 100_000]]);
  answer = async () => false;
  assert.equal(await die(300), WORKER_RESTARTED);
  answer = async () => { throw new Error("no journal"); };
  assert.equal(await die(500), WORKER_RESTARTED);
  assert.doesNotMatch(WORKER_RESTARTED, /memory/);
});

test("watch: a restart that picks the turn up again, or an unclear answer, isn't a death", async (t) => {
  const h = await watchHarness(t);
  h.start();
  for (let secs = 0; secs < 600; secs += 30) await h.at(secs, secs % 60 ? "none" : secs % 120 ? "running" : "unknown");
  assert.deepEqual(h.ended, []);
  await h.at(600, "running");
  await h.at(630, "none");
  h.watch.seen("t1"); // the worker itself was heard from
  await h.at(690, "none");
  assert.deepEqual(h.ended, []);
  h.watch.unwatch("t1");
  await h.at(900, "none");
  assert.deepEqual(h.ended, []);
});

test("watch: a worker that never started says so, and one whose wake did end passes that on", async (t) => {
  const h = await watchHarness(t);
  h.start();
  await h.at(0, "none");
  await h.at(60, "none");
  assert.equal(h.ended.pop().error, WORKER_NOT_RUNNING);

  for (const [result, expected] of [
    [{ outcome: "ok", detail: "" }, { stopReason: "end_turn" }],
    [{ outcome: "cancelled" }, { stopReason: "cancelled" }],
    [{ outcome: "error", detail: "boom" }, { stopReason: "error", error: "boom" }],
  ]) {
    await fs.writeFile(path.join(h.dataDir, WORKER, "wake", "results", "orch-t1-1.json"), JSON.stringify(result));
    h.start({ started: true });
    await h.at(100, "none");
    await h.at(160, "none");
    assert.deepEqual(h.ended.pop(), expected);
  }
});

test("workerState: asks a real runner's control socket", async (t) => {
  const runDir = await tempDir(t);
  const controlDir = path.join(runDir, `${WORKER.slice(0, 16)}.d`);
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "none", "no runner at all");
  let turnEnds;
  const pool = new SessionPool({ driverFactory: async () => ({ ...createMockDriver(), prompt: () => new Promise((resolve) => { turnEnds = () => resolve({ stopReason: "end_turn" }); }) }) });
  let queued = [];
  const control = await serveControl({ pool, controlDir, busy: () => ({ keys: pool.busyKeys(), wakes: 0, wakeScopes: queued }) });
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "none");
  const turn = pool.runTurn({ key: CHAT, channelId: CHANNEL }, { prompt: "go" });
  await until(() => turnEnds);
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "running", "in one of the channel's threads");
  assert.equal(await workerState(runDir, WORKER, "00000000-e89b-42d3-a456-426614174000"), "none");
  turnEnds();
  await turn;
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "none");
  queued = [CHANNEL];
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "running", "a wake that is still waiting");
  await control.close();
  // A runner that was killed leaves its socket file behind; one from before this op answers "unknown op".
  await fs.writeFile(path.join(controlDir, "1.sock"), "");
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "none");
  const { createServer } = await import("node:net");
  const old = createServer((socket) => socket.on("data", () => socket.end('{"error":"unknown op"}\n')));
  await new Promise((resolve) => old.listen(path.join(controlDir, "2.sock"), resolve));
  assert.equal(await workerState(runDir, WORKER, CHANNEL), "unknown");
  old.close();
});

test("runner: a turn its own stop cuts short says the agent was restarted", async () => {
  const host = [];
  let fail;
  const pool = new SessionPool({
    driverFactory: async () => ({ ...createMockDriver(), prompt: () => new Promise((resolve) => { fail = () => resolve({ stopReason: "error", error: "claude exited (143)" }); }) }),
    notifyHost: async (name, args) => { host.push({ name, ...args }); },
    log: quiet,
  });
  const turn = pool.runTurn({ key: CHANNEL, channelId: CHANNEL }, { prompt: "go" });
  await until(() => fail);
  pool.stopping = true;
  fail();
  assert.equal((await turn).error, RESTARTED);
  const done = host.find((e) => e.name === "_acp_turn_done");
  assert.deepEqual([done.stopReason, done.error, done.restarted], ["error", RESTARTED, true]);
});

// ---------- the orchestrator ----------

/** A relay that keeps messages in memory. */
function makeRelay() {
  const messages = [];
  const watches = new Set();
  let seq = 1;
  const add = (ev) => { messages.push(ev); for (const w of watches) if (w.channelId === ev.channelId && w.authorPubkey === ev.pubkey) w.onMessage(ev); return ev; };
  const event = (pubkey, channelId, content, tags = []) => ({ id: (seq++).toString(16).padStart(64, "0"), pubkey, channelId, content, tags, created_at: Math.floor(Date.now() / 1000) });
  return {
    messages,
    say: (channelId, pubkey, content) => add(event(pubkey, channelId, content)),
    createSoloChat: async ({ channelId }) => ({ channelId, eventId: "e".repeat(64) }),
    postMessage: async ({ pubkey, channelId, content, extraTags }) => ({ eventId: add(event(pubkey, channelId, content, extraTags)).id }),
    getMessages: async ({ channelId, authorPubkey, since }) => messages.filter((e) => e.channelId === channelId && e.pubkey === authorPubkey && e.created_at >= since),
    watchChannel: async (w) => { watches.add(w); return () => watches.delete(w); },
  };
}

async function orchHarness(t, { goneMs = 60 } = {}) {
  const dir = await tempDir(t);
  const dataDir = path.join(dir, "agents");
  for (const [pubkey, name, orchestrate] of [[BOSS, "Boss", true], [WORKER, "Worker", false]]) {
    await fs.mkdir(path.join(dataDir, pubkey), { recursive: true });
    await fs.writeFile(path.join(dataDir, pubkey, "meta.json"), JSON.stringify({ pubkey, name, owner: OWNER, runtime: "claude", activated: true, orchestrate }));
  }
  await fs.writeFile(path.join(dataDir, BOSS, "turn-authors.json"), JSON.stringify({ [CHAT]: { author: OWNER, eventId: "e".repeat(64), at: Math.floor(Date.now() / 1000) } }));
  const h = { dataDir, relay: makeRelay(), state: "running", cancelled: [] };
  const open = () => createOrchestrator({
    dataDir,
    stateDir: path.join(dir, "orchestrator"),
    runDir: path.join(dir, "run"),
    relay: h.relay,
    cancelWorker: async (_worker, channelId) => { h.cancelled.push(channelId); return { cancelled: true }; },
    limits: { cancelGraceMs: 30, wakeNudgeMs: 0, workerWatch: { intervalMs: 10, goneMs, state: async () => h.state } },
    log: quiet,
  });
  h.orch = open();
  h.restart = async ({ whileDown } = {}) => { await h.orch.close(); await whileDown?.(); h.orch = open(); return h.orch.resumeTasks(); };
  h.call = async (name, args = {}, pubkey = BOSS) => JSON.parse(await h.orch.call(pubkey, name, { chat: CHAT, cwd: dir, ...args }));
  h.delegate = (args = {}) => h.call("orch_delegate", { runtime: "claude", prompt: "Build it", agent: "Worker", wakeOnDone: true, ...args });
  h.wakes = (pubkey) => fs.readdir(path.join(dataDir, pubkey, "wake")).catch(() => []);
  /** The worker's runner claims the wake and starts the turn. */
  h.begin = async (task, worker = WORKER) => {
    const name = (await h.wakes(worker)).find((f) => f.startsWith(`orch-${task.taskId}`));
    await fs.rm(path.join(dataDir, worker, "wake", name));
    await h.call("_acp_turn_start", { channel: task.workerChannelId }, worker);
    return name.replace(/\.json$/, "");
  };
  h.status = async (task) => (await h.call("orch_status", { taskId: task.taskId })).task;
  h.parentWake = (task) => fs.readFile(path.join(dataDir, BOSS, "wake", `orch-done-${task.taskId}.json`), "utf8").catch(() => "");
  t.after(() => h.orch.close());
  return h;
}

test("a killed worker fails its task, keeps what it posted, and wakes the orchestrator", async (t) => {
  const h = await orchHarness(t);
  const task = await h.delegate();
  await h.begin(task);
  h.relay.say(task.workerChannelId, WORKER, "Halfway there");
  await tick(120);
  assert.equal((await h.status(task)).status, "running");
  h.state = "none";
  await until(async () => (await h.status(task)).status === "failed", "the task to fail");
  const ended = await h.status(task);
  assert.equal(ended.error, WORKER_RESTARTED);
  assert.equal(ended.result.text, "Halfway there");
  await until(async () => (await h.parentWake(task)).includes("partway through"), "the orchestrator's wake");
});

test("a worker on the orchestrator's own agent: killed with it, so it is woken even though it was in orch_wait", async (t) => {
  const h = await orchHarness(t);
  const task = await h.delegate({ agent: "" });
  await h.begin(task, BOSS);
  const waiting = h.call("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  h.state = "none";
  assert.equal((await waiting).task.status, "failed");
  await until(() => h.parentWake(task), "the orchestrator's wake");
});

test("a restart the runner itself reports ends the task at once, with why", async (t) => {
  const h = await orchHarness(t);
  const task = await h.delegate();
  await h.begin(task);
  await h.call("_acp_turn_done", { channel: task.workerChannelId, stopReason: "error", error: RESTARTED, restarted: true }, WORKER);
  const ended = await h.status(task);
  assert.deepEqual([ended.status, ended.error], ["failed", RESTARTED]);
});

test("a buzz-host restart alone ends nothing: the worker's result still arrives", async (t) => {
  const h = await orchHarness(t);
  const task = await h.delegate();
  await h.begin(task);
  h.relay.say(task.workerChannelId, WORKER, "Before");
  await h.call("orch_steer", { taskId: task.taskId, prompt: "And then this" });
  await h.restart({ whileDown: () => h.relay.say(task.workerChannelId, WORKER, "While down") });
  await until(async () => (await h.status(task)).transcript.some((e) => e.text === "While down"), "what it posted meanwhile");
  assert.equal((await h.status(task)).status, "running");
  assert.equal((await h.status(task)).transcript.filter((e) => e.text === "Before").length, 1);

  await h.call("_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" }, WORKER);
  await until(async () => (await h.wakes(WORKER)).includes(`orch-${task.taskId}-2.json`), "the queued follow-up");
  h.relay.say(task.workerChannelId, WORKER, "And that");
  await h.begin(task);
  await h.call("_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" }, WORKER);
  // "Turn done" is answered before the task has ended: that reads runtimes.json first.
  await until(async () => (await h.status(task)).status !== "running", "the task to end");
  const ended = await h.status(task);
  assert.deepEqual([ended.status, ended.result.text], ["completed", "Before\n\nWhile down\n\nAnd that"]);
  await until(() => h.parentWake(task), "the orchestrator's wake");
});

test("a turn that ended while buzz-host was down is found by its wake's result", async (t) => {
  const h = await orchHarness(t);
  const task = await h.delegate();
  const wakeId = await h.begin(task);
  h.state = "none";
  await h.restart({
    whileDown: async () => {
      h.relay.say(task.workerChannelId, WORKER, "All done");
      const results = path.join(h.dataDir, WORKER, "wake", "results");
      await fs.writeFile(path.join(results, `${wakeId}.json`), JSON.stringify({ id: wakeId, outcome: "ok" }));
    },
  });
  await until(async () => (await h.status(task)).status === "completed", "the task to complete");
  assert.equal((await h.status(task)).result.text, "All done");
});

test("a worker killed while buzz-host was down fails, and Cancel still reaches a resumed one", async (t) => {
  const h = await orchHarness(t);
  const [dead, live] = [await h.delegate(), await h.delegate()];
  await h.begin(dead);
  await h.begin(live);
  await h.restart();
  assert.equal((await h.call("orch_cancel", { taskId: live.taskId })).status, "cancelled");
  assert.ok(h.cancelled.includes(live.workerChannelId));
  h.state = "none";
  await until(async () => (await h.status(dead)).status === "failed", "the task to fail");
});
