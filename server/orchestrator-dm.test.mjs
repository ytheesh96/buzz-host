// node --test server/orchestrator-dm.test.mjs
// Jobs started from the owner's DM: the DM is always woken, never waited in.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOrchestrator } from "./orchestrator.mjs";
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
    cancelWorker: async (_worker, channelId) => { h.cancelled.push(channelId); return { cancelled: true }; },
    limits: { cancelGraceMs: 30, wakeNudgeMs: 0, workerWatch: { intervalMs: 60_000, state: async () => "running" }, ...limits },
    log: quiet,
  });
  h.orch = open();
  h.restart = async ({ whileDown } = {}) => { await h.orch.close(); await whileDown?.(); h.orch = open(); return h.orch.resumeTasks(); };
  let n = 0;
  /** A turn of the boss in `chat`, as its runner records it: started by `author`'s message, or by a wake (""). */
  h.turn = (chat, author = OWNER) =>
    recordTurnAuthor(path.join(dataDir, BOSS), chat, author ? [{ id: (++n).toString(16).padStart(64, "9"), pubkey: author, kind: 9, tags: [] }] : [], BOSS, Date.now(), OWNER, author ? null : { observed: [] }, chat === DM);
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
