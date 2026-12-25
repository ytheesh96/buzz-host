// TMPDIR=/tmp node --test server/runner/background-turns.test.mjs
// Claude withholds `idle` until its background agents end, so the turn that started one stays open
// meanwhile. Messages and wakes for that chat must not wait for it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { EventQueue } from "./intake/queue.mjs";
import { createRunner } from "./main.mjs";

const FAKE_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), "drivers", "claude", "testing", "fake-claude.mjs");
const AGENT_SK = "44".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "55".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const DM = "66666666-6666-4666-8666-666666666666";
const BG_MS = 2_500;

async function until(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

function stubRelay() {
  return {
    async connect() {},
    async query() { return []; },
    subscribeChannel(id) { return `ch-${id}`; },
    subscribeDirectMessages() { return "dm"; },
    subscribeChannelMetadata() { return "meta"; },
    subscribeMemberships() { return "mem"; },
    subscribeObserverControl() { return "obs"; },
    closeSubscription() {},
    async publish() { return { accepted: true }; },
    async publishTyping() {},
    startPresence() {},
    async close() {},
  };
}

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "background-turns-"));
  const wakeDir = path.join(dir, "wake");
  const sessions = path.join(dir, "fake-sessions");
  const logFile = path.join(dir, "fake.jsonl");
  await fs.mkdir(wakeDir);
  await fs.mkdir(sessions);
  const runner = await createRunner({
    env: {
      HOME: dir,
      PATH: process.env.PATH,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_RUNTIME: "claude",
      BUZZ_HOST_CLAUDE_BIN: FAKE_CLAUDE,
      BUZZ_HOST_WORKSPACE: dir,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_RELAY_OBSERVER: "false",
      FAKE_CLAUDE_LOG: logFile,
      FAKE_CLAUDE_SESSIONS: sessions,
      FAKE_CLAUDE_BG_MS: String(BG_MS),
    },
    relayClient: stubRelay(),
    notifyHost: async () => {},
    sendReply: async () => {},
    replyFallback: async () => false,
    control: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {}, debug() {} },
  });
  t.after(async () => {
    await runner.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  /** Claude got a message containing `text`. */
  const reached = async (text) => (await fs.readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line)).some((entry) => entry.in?.type === "user" && String(entry.in.message.content).includes(text));
  let count = 0;
  const say = (content) => runner.handleEvent(
    signEvent(OWNER_SK, { kind: 9, tags: [["h", DM], ["p", AGENT_PK], ["n", String(++count)]], content }),
    { channelId: DM, channelInfo: { type: "dm" } },
  );
  const wake = async (prompt) => {
    const id = `w-${++count}`;
    await fs.writeFile(path.join(wakeDir, `${count}-${id}.json`), JSON.stringify({ id, prompt, channel: DM }));
    await runner.wakes.scanOnce();
  };
  const turn = () => runner.queue.scopes.get(DM)?.active;
  /** The chat's turn is answered and only its background agent holds it open. */
  const heldOpen = () => until(() => turn() && runner.pool.scopes.get(DM)?.session?.process?.onlyBackground);
  return { runner, say, wake, reached, turn, heldOpen };
}

test("a wake and a message both get through while a message's turn waits on a background agent", async (t) => {
  const { say, wake, reached, heldOpen, turn } = await setup(t);
  await say("[bg-agent] review the fork");
  assert.ok(await heldOpen(), "the turn is held open");
  const started = Date.now();
  await wake("a delegated task ended");
  assert.ok(await until(() => reached("a delegated task ended"), BG_MS / 2), "the wake runs at once");
  await say("status?");
  assert.ok(await until(() => reached("status?"), BG_MS / 2), "so does the message");
  assert.ok(Date.now() - started < BG_MS, "both before the background agent ended");
  assert.ok(await until(() => !turn(), BG_MS * 2), "and everything settles once it has");
});

test("a message gets through when a wake's turn waits on a background agent", async (t) => {
  const { say, wake, reached, heldOpen, turn } = await setup(t);
  await wake("[bg-agent] nightly review");
  assert.ok(await heldOpen());
  assert.equal(turn().wake, true);
  const decision = await say("status?");
  assert.equal(decision.type, "wait", "never steered into a wake's turn");
  assert.ok(await until(() => reached("status?"), BG_MS / 2), "it gets its own turn instead");
  assert.equal(turn().wake, false);
});

test("a message sent before the turn is down to its background agent runs as soon as it is", async (t) => {
  const { runner, say, wake, reached } = await setup(t);
  const woken = wake("[bg-agent] nightly review");
  assert.ok(await until(() => runner.queue.scopes.get(DM)?.active?.wake));
  await say("status?");
  await woken;
  assert.ok(await until(() => reached("status?"), BG_MS / 2));
});

test("a wake that is only waiting doesn't keep messages out of the running turn", async (t) => {
  const { runner, say, wake, turn } = await setup(t);
  await say("[slow] build it");
  assert.ok(await until(() => runner.pool.scopes.get(DM)?.session?.process?.replying && turn()));
  await wake("a delegated task ended");
  assert.equal(runner.wakes.isWakeScope(DM), true, "the wake is claimed and waits its turn");
  const decision = await say("also update the docs");
  assert.deepEqual([decision.type, decision.queue], ["steer", "steered"]);
});

test("a message alone joins a turn held open by a background agent, which stays open", async (t) => {
  const { say, reached, heldOpen, turn } = await setup(t);
  await say("[bg-agent] review the fork");
  assert.ok(await heldOpen());
  const turnId = turn().turnId;
  const decision = await say("status?");
  assert.deepEqual([decision.type, decision.queue], ["steer", "steered"]);
  assert.ok(await reached("status?"));
  assert.equal(turn()?.turnId, turnId, "nothing waits for it, so it isn't ended early");
});

test("queue: a running turn hears about what waits behind it, including messages set aside for a wake", async () => {
  const waiting = [];
  const queue = new EventQueue({ batchWindowMs: 1, onWaiting: (key) => waiting.push(key) });
  const gates = [];
  const runs = [];
  const handler = (name) => async (batch, active) => {
    runs.push({ name, active });
    await new Promise((resolve) => gates.push(resolve));
  };
  await queue.enqueue("chat", { id: "m1" }, { handler: handler("m1"), steer: false });
  assert.ok(await until(() => runs.length === 1));
  assert.equal(runs[0].active.shouldYield(), false);
  assert.deepEqual(waiting, []);
  await queue.enqueue("chat", { id: "m2" }, { handler: handler("m2"), steer: false });
  assert.equal(runs[0].active.shouldYield(), true);
  const woken = queue.beginWake("chat", "wake up", handler("wake"));
  assert.deepEqual(waiting, ["chat", "chat"]);
  gates.shift()();
  assert.ok(await until(() => runs.length === 2));
  assert.equal(runs[1].name, "wake", "wakes go first");
  assert.equal(runs[1].active.shouldYield(), true, "m2 still waits, behind the wake now");
  gates.shift()();
  await woken;
  assert.ok(await until(() => runs.length === 3));
  assert.equal(runs[2].active.shouldYield(), false);
  gates.shift()();
  assert.ok(await until(() => !queue.hasPendingFor("chat")));
});
