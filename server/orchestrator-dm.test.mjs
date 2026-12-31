// node --test server/orchestrator-dm.test.mjs
// Jobs started from the owner's DM: the DM is always woken, never waited in.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOrchestrator, MAX_CHAINED_JOBS } from "./orchestrator.mjs";
import { recordTurnAuthor } from "./runner/session/chat-settings.mjs";

const OWNER = "1".repeat(64);
const OTHER = "2".repeat(64);
const BOSS = "a".repeat(64);
const WORKER = "b".repeat(64);
const DM = "123e4567-e89b-42d3-a456-426614174000";
const CHAT = `223e4567-e89b-42d3-a456-426614174000_${"f".repeat(64)}`; // a channel thread
const quiet = { log() {}, warn() {}, error() {} };

async function until(check, what = "it", ms = 3_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeRelay() {
  const messages = [];
  const chats = [];
  const watches = new Set();
  let seq = 1;
  const add = (pubkey, channelId, content, tags = []) => {
    const ev = { id: (seq++).toString(16).padStart(64, "0"), pubkey, channelId, content, tags, created_at: Math.floor(Date.now() / 1000) };
    messages.push(ev);
    for (const w of watches) if (w.channelId === channelId && w.authorPubkey === pubkey) w.onMessage(ev);
    return ev;
  };
  return {
    messages,
    chats,
    say: (channelId, pubkey, content) => add(pubkey, channelId, content),
    createSoloChat: async ({ channelId }) => { chats.push(channelId); return { channelId, eventId: "e".repeat(64) }; },
    postMessage: async ({ pubkey, channelId, content, extraTags }) => ({ eventId: add(pubkey, channelId, content, extraTags).id }),
    getMessages: async ({ channelId, authorPubkey, since }) => messages.filter((e) => e.channelId === channelId && e.pubkey === authorPubkey && e.created_at >= since),
    watchChannel: async (w) => { watches.add(w); return () => watches.delete(w); },
  };
}

async function harness(t, { limits = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-orch-dm-"));
  const dataDir = path.join(dir, "agents");
  const meta = (pubkey, more = {}) => fs.writeFile(path.join(dataDir, pubkey, "meta.json"), JSON.stringify({ pubkey, name: pubkey === BOSS ? "Boss" : "Worker", owner: OWNER, runtime: "claude", activated: true, orchestrate: pubkey === BOSS, ...more }));
  for (const pubkey of [BOSS, WORKER]) {
    await fs.mkdir(path.join(dataDir, pubkey), { recursive: true });
    await meta(pubkey);
  }
  const h = { dir, dataDir, meta, relay: makeRelay(), cancelled: [] };
  const open = () => createOrchestrator({
    dataDir,
    stateDir: path.join(dir, "orchestrator"),
    runDir: path.join(dir, "run"),
    relay: h.relay,
    customRuntimes: () => [{ id: "custom:mine", title: "Mine" }],
    cancelWorker: async (_worker, channelId) => { h.cancelled.push(channelId); return { cancelled: true }; },
    limits: { cancelGraceMs: 30, wakeNudgeMs: 0, workerWatch: { intervalMs: 60_000, state: async () => "running" }, ...limits },
    log: quiet,
  });
  h.orch = open();
  h.restart = async ({ whileDown } = {}) => { await h.orch.close(); await whileDown?.(); h.orch = open(); return h.orch.resumeTasks(); };
  let n = 0;
  /** A turn of the boss in `chat`, as its runner records it: started by `author`'s message, or by a wake (""). */
  h.turn = (chat, author = OWNER, wake = {}) =>
    recordTurnAuthor(path.join(dataDir, BOSS), chat, author ? [{ id: (++n).toString(16).padStart(64, "9"), pubkey: author, kind: 9, tags: [] }] : [], BOSS, Date.now(), OWNER, author ? null : { observed: [], ...wake }, chat === DM);
  h.call = async (name, args = {}, pubkey = BOSS) => JSON.parse(await h.orch.call(pubkey, name, { chat: DM, cwd: dir, ...args }));
  h.delegate = (args = {}) => h.call("orch_delegate", { runtime: "claude", prompt: "Build it", agent: "Worker", ...args });
  h.status = async (task) => (await h.call("orch_status", { taskId: task.taskId })).task;
  h.wakes = async (pubkey) => {
    const names = (await fs.readdir(path.join(dataDir, pubkey, "wake")).catch(() => [])).filter((f) => f.endsWith(".json"));
    return Promise.all(names.map(async (f) => JSON.parse(await fs.readFile(path.join(dataDir, pubkey, "wake", f), "utf8"))));
  };
  h.wake = (pubkey, id) => until(async () => (await h.wakes(pubkey)).find((w) => w.id === id), `wake ${id}`);
  /** The worker picks up wake `seq`, says `text` and ends its turn. */
  h.work = async (task, seq, text, done = { stopReason: "end_turn" }) => {
    const wake = await h.wake(WORKER, `orch-${task.taskId}-${seq}`);
    await fs.rm(path.join(dataDir, WORKER, "wake", `${wake.id}.json`));
    await h.call("_acp_turn_start", { channel: task.workerChannelId, turnId: wake.id }, WORKER);
    if (text) h.relay.say(task.workerChannelId, WORKER, text);
    await h.call("_acp_turn_done", { channel: task.workerChannelId, turnId: wake.id, ...done }, WORKER);
    return wake;
  };
  h.settings = async () => JSON.parse(await fs.readFile(path.join(dataDir, WORKER, "chat-settings.json"), "utf8"));
  await h.turn(DM);
  await h.turn(CHAT);
  t.after(async () => { await h.orch.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return h;
}

test("owner's DM: orch_wait returns at once and the end always wakes the DM", async (t) => {
  const h = await harness(t);
  const task = await h.delegate({ wakeOnDone: false });
  assert.match(task.note, /You will be woken in this chat/);
  const asked = Date.now();
  const waited = await h.call("orch_wait", { taskId: task.taskId, timeoutMs: 60_000 });
  assert.ok(Date.now() - asked < 2_000, "it didn't wait");
  assert.deepEqual([waited.task.status, waited.timedOut], ["starting", false]);
  assert.match(waited.note, /end your turn/);

  // Even while another chat of the agent waits for it.
  const elsewhere = h.call("orch_wait", { taskId: task.taskId, timeoutMs: 5_000, chat: CHAT });
  await h.work(task, 1, "Built.");
  assert.equal((await elsewhere).task.status, "completed");
  const wake = await h.wake(BOSS, `orch-done-${task.taskId}`);
  assert.equal(wake.channel, DM);
  assert.match(wake.prompt, /completed[\s\S]*Built\./);
  // Ended: the answer, no note.
  const after = await h.call("orch_wait", { taskId: task.taskId });
  assert.deepEqual([after.task.result.text, after.note], ["Built.", undefined]);
});

test("a channel is as before: orch_wait waits, and only wakeOnDone wakes it", async (t) => {
  const h = await harness(t);
  const task = await h.delegate({ chat: CHAT });
  assert.equal(task.note, undefined);
  assert.equal((await h.call("orch_wait", { taskId: task.taskId, chat: CHAT, timeoutMs: 100 })).timedOut, true);
  await h.work(task, 1, "Built.");
  await until(async () => (await h.status(task)).status === "completed");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await h.wakes(BOSS), []);
});

test("owner's DM: a job that ends across a buzz-host restart still wakes it, once", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.restart();
  await until(async () => (await h.status(task)).transcript.some((e) => /carries on/.test(e.text)));
  await h.work(task, 1, "Built.");
  await h.wake(BOSS, `orch-done-${task.taskId}`);
  await h.restart();
  assert.equal((await h.wakes(BOSS)).length, 1);
});

test("a DM stays one over wakes; a turn someone else started may not use orch_* there", async (t) => {
  const h = await harness(t);
  await h.turn(DM, "");
  assert.match((await h.delegate()).note, /woken/);
  await h.turn(DM, OTHER);
  await assert.rejects(() => h.delegate(), /owner-initiated/);
});

test("a job from the owner's DM may take 2 hours, unless less is asked; a channel's 20 minutes", async (t) => {
  const h = await harness(t);
  const saved = async (task) => JSON.parse(await fs.readFile(path.join(h.dir, "orchestrator", `${BOSS}.json`), "utf8")).tasks.find((x) => x.taskId === task.taskId).timeoutMs;
  const limit = async (args) => { const task = await h.delegate(args); return until(() => saved(task).catch(() => 0)); };
  assert.equal(await limit(), 2 * 3600_000);
  assert.equal(await limit({ timeoutMs: 15 * 60_000 }), 15 * 60_000);
  assert.equal(await limit({ timeoutMs: 9 * 3600_000 }), 2 * 3600_000);
  assert.equal(await limit({ chat: CHAT }), 20 * 60_000);
});

// ---------- a finished job that goes on (orch_steer) ----------

const steer = (h, task, prompt, args = {}) => h.call("orch_steer", { taskId: task.taskId, prompt, ...args });
const posted = (h, task) => h.relay.messages.filter((m) => m.channelId === task.workerChannelId && m.pubkey === BOSS).map((m) => m.content);

test("a question comes back, and the owner's answer continues the same job in the same Solo chat", async (t) => {
  const h = await harness(t);
  const task = await h.delegate({ timeoutMs: 60_000, model: "sonnet" });
  const first = await h.work(task, 1, "Blue or green?", { stopReason: "end_turn", model: "claude-sonnet-long-name" });
  const asked = await h.wake(BOSS, `orch-done-${task.taskId}`);

  // Its settings are long expired by now (Solo chats live a day).
  const file = path.join(h.dataDir, WORKER, "chat-settings.json");
  await fs.writeFile(file, JSON.stringify({ [task.workerChannelId]: { runtime: "claude", noOrchestrate: true, expiresAt: 1 } }));
  await h.turn(DM);
  const going = await steer(h, task, "Green.");
  assert.deepEqual([going.taskId, going.workerChannelId, going.workerPubkey], [task.taskId, task.workerChannelId, WORKER]);
  assert.deepEqual([going.status, going.result, going.timeoutMs], ["starting", null, 2 * 3600_000]);
  assert.match(going.note, /woken/);
  assert.equal(h.relay.chats.length, 1, "no new chat");
  assert.equal(posted(h, task).at(-1), "Green.");
  const settings = (await h.settings())[task.workerChannelId];
  assert.deepEqual([settings.noOrchestrate, settings.model, settings.expiresAt > Date.now()], [true, "sonnet", true], "still can't delegate");

  assert.match(first.prompt, /end with one clear question/);
  assert.match(asked.prompt, new RegExp(`Blue or green\\?[\\s\\S]*a question your owner has to answer[\\s\\S]*orch_steer ${task.taskId}`));
  const wake = await h.work(task, 2, "Painted it green.");
  assert.match(wake.prompt, /end with one clear question/);
  assert.match(wake.prompt, /<delegated-worker-followup[\s\S]*Green\./);
  const told = await h.wake(BOSS, `orch-done-${task.taskId}-1`);
  assert.match(told.prompt, /Result:\nPainted it green\./);
  assert.doesNotMatch(told.prompt, /Blue or green/, "only the new answer");
  // And once more.
  await h.turn(DM);
  await steer(h, task, "Now the door.", { timeoutMs: 30_000 });
  assert.equal((await h.status(task)).timeoutMs, 30_000);
  await h.work(task, 3, "Done too.");
  await h.wake(BOSS, `orch-done-${task.taskId}-2`);
});

test("only a turn the owner's message started continues a job", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Blue or green?");
  await until(async () => (await h.status(task)).status === "completed");
  const refused = async (reason, args) => {
    await assert.rejects(() => steer(h, task, "Green.", args), reason);
    assert.equal((await h.status(task)).status, "completed");
    assert.equal(posted(h, task).length, 1);
  };
  await h.turn(DM, ""); // woken by the job's end, a timer or Attention
  await refused(/only in a turn that your owner's message started/);
  await h.turn(DM, "", { observed: [{ id: "8".repeat(64), pubkey: OWNER, kind: 9 }] }); // a watch saw a message of theirs
  await refused(/only in a turn that your owner's message started/);
  await h.turn(DM, OTHER);
  await refused(/owner-initiated/);
  await h.turn(DM);
  await refused(/owner-initiated/, { chat: "unknown-chat" });
  await refused(/missing chat context/, { chat: "" });
  // From inside the worker's own chat, even right after the owner wrote there.
  await h.turn(task.workerChannelId);
  await fs.writeFile(path.join(h.dataDir, BOSS, "chat-settings.json"), JSON.stringify({ [task.workerChannelId]: { noOrchestrate: true } }));
  await refused(/cannot delegate further/, { chat: task.workerChannelId });
  // Another agent, also with the switch on: not its job.
  await h.meta(WORKER, { orchestrate: true });
  await recordTurnAuthor(path.join(h.dataDir, WORKER), DM, [{ id: "7".repeat(64), pubkey: OWNER, kind: 9, tags: [] }], WORKER, Date.now(), OWNER, null, true);
  await assert.rejects(() => h.call("orch_steer", { taskId: task.taskId, prompt: "Green." }, WORKER), /Unknown taskId/);
  // The switch is off.
  await h.meta(BOSS, { orchestrate: false });
  await assert.rejects(() => steer(h, task, "Green."), /Orchestration is off/);
  await h.meta(BOSS);
  assert.equal((await steer(h, task, "Green.")).status, "starting");
});

test("a job someone stopped isn't continued, nor one that ran out of time", async (t) => {
  const h = await harness(t, { limits: { minTimeoutMs: 1 } });
  const task = await h.delegate();
  await h.call("orch_cancel", { taskId: task.taskId });
  await assert.rejects(() => steer(h, task, "Go on."), /is cancelled, so it can't be continued/);
  // Stopped in the worker's chat.
  const stopped = await h.delegate();
  await h.work(stopped, 1, "Half", { stopReason: "cancelled" });
  await until(async () => (await h.status(stopped)).status === "cancelled");
  await assert.rejects(() => steer(h, stopped, "Go on."), /can't be continued/);
  const slow = await h.delegate({ timeoutMs: 40 });
  await until(async () => (await h.status(slow)).status === "timed_out");
  await assert.rejects(() => steer(h, slow, "Go on."), /is timed_out, so it can't be continued/);
});

test("a failed job goes on; the limits on tasks at once count", async (t) => {
  const h = await harness(t, { limits: { maxLive: 1, maxQueue: 1 } });
  const failed = await h.delegate();
  await h.work(failed, 1, "", { stopReason: "error", error: "crashed" });
  await until(async () => (await h.status(failed)).status === "failed");
  const busy = await h.delegate();
  const waiting = await steer(h, failed, "Try again.");
  assert.deepEqual([waiting.status, waiting.error], ["queued", ""]);
  assert.equal(posted(h, failed).length, 1, "not posted while it waits");
  await assert.rejects(() => h.delegate(), /queue is full/);
  await h.work(busy, 1, "ok");
  await h.work(failed, 2, "Worked this time.");
  await until(async () => (await h.status(failed)).status === "completed");
  assert.deepEqual(posted(h, failed).slice(1), ["Try again."]);
  await assert.rejects(async () => { await h.delegate(); await h.delegate(); await steer(h, failed, "More."); }, /queue is full/);
  assert.equal((await h.status(failed)).status, "completed", "refused: as it was");
});

test("a job a usage limit stopped goes on, and its worker is told where to find the brief it may never have read", async (t) => {
  const h = await harness(t);
  for (const done of [{ stopReason: "error", error: "You've hit your usage limit", errorCode: -32001, usageLimited: true }, { stopReason: "end_turn", finalText: "Usage limit reached. Resets at 3pm." }]) {
    const task = await h.delegate();
    await h.work(task, 1, "", done);
    assert.match((await h.wake(BOSS, `orch-done-${task.taskId}`)).prompt, /ended: failed[\s\S]*usage limit/i);
    await h.turn(DM);
    await steer(h, task, "Go on now.");
    const wake = await h.work(task, 2, "Finished it.");
    assert.ok(wake.prompt.includes(`read this chat first (\`buzz messages get --channel ${task.workerChannelId}\`)`));
    assert.match((await h.wake(BOSS, `orch-done-${task.taskId}-1`)).prompt, /completed[\s\S]*Finished it/);
  }
});

test("two answers at once continue a job once", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which?");
  await until(async () => (await h.status(task)).status === "completed");
  const both = await Promise.allSettled([steer(h, task, "One."), steer(h, task, "Two.")]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(posted(h, task).length, 2);
});

test("a turn from before that ends meanwhile doesn't end the continued job", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which?");
  await until(async () => (await h.status(task)).status === "completed");
  // The owner had written in the worker's chat: that turn still ran.
  await steer(h, task, "One.");
  await h.call("_acp_turn_done", { channel: task.workerChannelId, turnId: "turn-of-the-owner", stopReason: "end_turn" }, WORKER);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await h.status(task)).status, "starting");
  await h.work(task, 2, "Did one.");
  assert.match((await h.wake(BOSS, `orch-done-${task.taskId}-1`)).prompt, /Did one/);
});

test("a chat that is gone: said at once, and the job has failed", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which?");
  await until(async () => (await h.status(task)).status === "completed");
  h.relay.postMessage = async () => { throw new Error("channel not found"); };
  await assert.rejects(() => steer(h, task, "One."), /Couldn't continue[\s\S]*channel not found[\s\S]*orch_delegate/);
  assert.equal((await h.status(task)).status, "failed");
});

test("restart: a continued job's worker carries on; one still waiting is interrupted, says so, and can be continued", async (t) => {
  const h = await harness(t, { limits: { maxLive: 1 } });
  const first = await h.delegate();
  await h.work(first, 1, "Which?");
  await until(async () => (await h.status(first)).status === "completed");
  const second = await h.delegate();
  await h.work(second, 1, "What?");
  await until(async () => (await h.status(second)).status === "completed");
  await steer(h, first, "One.");
  assert.equal((await steer(h, second, "That.")).status, "queued");
  await h.restart();
  await until(async () => (await h.status(first)).transcript.some((e) => /carries on/.test(e.text)));
  const told = await h.wake(BOSS, `orch-done-${second.taskId}-1`);
  assert.match(told.prompt, /interrupted[\s\S]*host restarted/);
  assert.doesNotMatch(told.prompt, /may still be running/);
  await h.work(first, 2, "Did one.");
  assert.match((await h.wake(BOSS, `orch-done-${first.taskId}-1`)).prompt, /Result:\nDid one\./);
  await steer(h, second, "That, please.");
  await h.work(second, 2, "Did that.");
  await h.wake(BOSS, `orch-done-${second.taskId}-2`);
});

test("restart before the continued job's worker was woken: interrupted, not taken for the turn before", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which?");
  await until(async () => (await h.status(task)).status === "completed");
  h.relay.postMessage = () => new Promise(() => {}); // the relay doesn't answer
  void steer(h, task, "One.").catch(() => {});
  await until(async () => (await h.status(task)).status === "starting");
  await h.call("orch_steer", { taskId: task.taskId, prompt: "and" }).catch(() => {}); // saves it
  await until(async () => /"status": ?"starting"/.test(await fs.readFile(path.join(h.dir, "orchestrator", `${BOSS}.json`), "utf8")));
  await h.restart();
  await until(async () => (await h.status(task)).status === "interrupted");
  await h.wake(BOSS, `orch-done-${task.taskId}-1`);
});

test("continued in another chat than it was started in: that one hears of it", async (t) => {
  const h = await harness(t);
  const task = await h.delegate({ chat: CHAT });
  await h.work(task, 1, "Which?");
  await until(async () => (await h.status(task)).status === "completed");
  await steer(h, task, "One.");
  assert.match((await h.call("orch_wait", { taskId: task.taskId, timeoutMs: 60_000 })).note, /woken/);
  await h.work(task, 2, "Did one.");
  assert.equal((await h.wake(BOSS, `orch-done-${task.taskId}-1`)).channel, DM);
});

test("a continued job runs on the runtime that was checked, whatever its chat's settings say by then", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which colour?");
  await until(async () => (await h.status(task)).status === "completed");
  const file = path.join(h.dataDir, WORKER, "chat-settings.json");
  const data = JSON.parse(await fs.readFile(file, "utf8"));
  data[task.workerChannelId] = { ...data[task.workerChannelId], runtime: "hermes", model: "picked", noOrchestrate: false };
  await fs.writeFile(file, JSON.stringify(data));
  await h.turn(DM);
  await h.call("orch_steer", { taskId: task.taskId, prompt: "Blue." });
  await h.wake(WORKER, `orch-${task.taskId}-2`);
  const { runtime, model, noOrchestrate } = (await h.settings())[task.workerChannelId];
  assert.deepEqual([runtime, model, noOrchestrate], ["claude", "picked", true]);
});

test("continuing asks again what the agent itself may use", async (t) => {
  const h = await harness(t);
  const task = await h.delegate();
  await h.work(task, 1, "Which colour?");
  await until(async () => (await h.status(task)).status === "completed");
  // As saved for a job on a custom runtime, or on a paired host; since then the agent became a guest's, or boxed.
  const as = async (change, meta, reason) => {
    await h.restart({ whileDown: async () => {
      const file = path.join(h.dir, "orchestrator", `${BOSS}.json`);
      const data = JSON.parse(await fs.readFile(file, "utf8"));
      Object.assign(data.tasks[0], { host: null, runtime: "claude" }, change);
      await fs.writeFile(file, JSON.stringify(data));
    } });
    await h.meta(BOSS, meta);
    if (meta.runner) { // a boxed agent's own record, and the owner's message it names
      const state = path.join(h.dir, "run", "sandbox", BOSS.slice(0, 16), "agent");
      await fs.mkdir(state, { recursive: true });
      const said = h.relay.say(DM, OWNER, "Blue.");
      await recordTurnAuthor(state, DM, [{ id: said.id, pubkey: OWNER, kind: 9, tags: [] }], BOSS, Date.now(), OWNER, null, true);
    } else await h.turn(DM);
    await assert.rejects(() => steer(h, task, "Blue."), reason);
    await h.meta(BOSS);
  };
  await as({ host: { linkId: "l1", name: "peer" } }, { runner: "docker", respondTo: "owner-only" }, /sandboxed agent can only delegate/);
  await as({ runtime: "custom:mine" }, { createdByTokenId: "tok_1" }, /custom runtime: only the owner's own host agents/);
});

test("tasks that a task's end starts: 20 until the owner writes again, also over a restart", async (t) => {
  const h = await harness(t, { limits: { maxLive: 100 } });
  const limit = /20 tasks one after another[\s\S]*Tell your owner where things stand/;
  const ended = (chat = DM) => h.turn(chat, "", { jobEnded: true });
  await h.delegate(); // the owner's own turn doesn't count
  await ended();
  const last = [];
  for (let i = 0; i < MAX_CHAINED_JOBS; i++) {
    if (i === 5) await h.turn(DM, ""); // neither counts, nor starts the count again
    if (i === 5) await h.delegate();
    if (i === 5) await ended();
    if (i === 10) await h.restart();
    last.push(await h.delegate());
  }
  await assert.rejects(() => h.delegate(), limit);
  await h.restart();
  await ended();
  await assert.rejects(() => h.delegate(), limit);
  // The rest of such a turn's work, once it comes back, is still that turn's.
  await h.turn(DM, "", { continues: true });
  await assert.rejects(() => h.delegate(), limit);
  // A message a watch saw doesn't start the count again.
  await h.turn(DM, "", { observed: [{ id: "8".repeat(64), pubkey: OWNER, kind: 9 }] });
  await ended();
  await assert.rejects(() => h.delegate(), limit);
  // Another chat has its own count, a timer's turn none, and the owner's Retry goes through.
  await ended(CHAT);
  await h.delegate({ chat: CHAT });
  await h.turn(DM, "");
  await h.delegate();
  await ended();
  await h.call("orch_cancel", { taskId: last[0].taskId });
  await until(async () => (await h.status(last[0])).status === "cancelled");
  await h.orch.retry({ pubkey: BOSS, taskId: last[0].taskId });
  await assert.rejects(() => h.delegate(), limit);
  await h.turn(DM);
  await ended();
  await h.delegate();
});
