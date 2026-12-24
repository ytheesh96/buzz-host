// TMPDIR=/tmp node --test server/runner/missed.test.mjs
// Messages sent while the agent was off, or whose turn a crash cut short, are answered at the next
// start, once (intake/inbox.mjs, intake/missed.mjs). A crash: the agent's folder as it is on disk
// mid-turn, given to a new runner.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { createRunner } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { MAX_PER_CHAT, planMissed } from "./intake/missed.mjs";

const key = (sk) => bytesToHex(schnorr.getPublicKey(hexToBytes(sk)));
const AGENT_SK = "11".repeat(32);
const OWNER_SK = "22".repeat(32);
const OTHER_SK = "33".repeat(32);
const AGENT_PK = key(AGENT_SK);
const OWNER_PK = key(OWNER_SK);
const SOLO = "66666666-6666-4666-8666-666666666666";
const SOLO2 = "77777777-7777-4777-8777-777777777777";
const now = () => Math.floor(Date.now() / 1000);

async function until(check, what, ms = 4_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for a turn that shouldn't be there. */
const settle = () => pause(250);

function matches(filter, event) {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  return ["h", "p", "d"].every((name) => !filter[`#${name}`] || (event.tags ?? []).some((tag) => tag[0] === name && filter[`#${name}`].includes(tag[1])));
}

/** What the relay holds; `refuse`: how many reads of messages fail first. */
function relayWith(stored = [], { refuse = 0 } = {}) {
  const meta = [SOLO, SOLO2].map((id) => ({ id: "", kind: 39000, pubkey: OWNER_PK, created_at: 1, tags: [["d", id], ["t", "buzz.solo"]] }));
  const members = [SOLO, SOLO2].map((id) => ({ id: "", kind: 39002, pubkey: OWNER_PK, created_at: 1, tags: [["d", id], ["p", AGENT_PK]] }));
  return {
    stored,
    reads: 0,
    heardAt: Date.now(),
    async connect() {},
    async query(filter) {
      if (filter["#h"]) {
        this.reads++;
        if (refuse-- > 0) throw new Error("rate-limited: quota exceeded");
      }
      return [...meta, ...members, ...stored].filter((event) => matches(filter, event)).slice(-(filter.limit ?? 500));
    },
    subscribeChannel: (id) => `ch-${id}`,
    subscribeDirectMessages: () => "dm",
    subscribeChannelMetadata: () => "meta",
    subscribeMemberships: () => "mem",
    closeSubscription() {},
    async publish() { return { accepted: true }; },
    async publishTyping() {},
    startPresence() {},
    async close() {},
  };
}

const say = (content, { channel = SOLO, sk = OWNER_SK, ago = 0, tags = [] } = {}) =>
  signEvent(sk, { kind: 9, created_at: now() - ago, tags: [["h", channel], ["p", AGENT_PK], ...tags], content });

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "missed-"));
  let runs = 0;
  const live = [];
  t.after(async () => {
    await Promise.all(live.map((runner) => runner.stop().catch(() => {})));
    await fs.rm(root, { recursive: true, force: true });
  });
  /** A runner on `dir`. Its prompts, and what it told people itself. */
  const start = async (dir, relay, { script = [], env = {} } = {}) => {
    const driver = createMockDriver({ script });
    const told = [];
    const runner = await createRunner({
      env: {
        HOME: root, BUZZ_HOST_HARNESS: "native", BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: AGENT_SK,
        BUZZ_RELAY_URL: "wss://relay.local", BUZZ_HOST_AGENT_DIR: dir, BUZZ_ACP_NO_PRESENCE: "true", BUZZ_ACP_RELAY_OBSERVER: "false", ...env,
      },
      relayClient: relay,
      driverFactory: async () => driver,
      isOwnerSibling: async (pubkey) => pubkey === key(OTHER_SK),
      notifyHost: async () => {},
      sendReply: async (text, { channelId }) => { told.push({ text, channelId }); },
      replyFallback: async () => false,
      control: false,
      batchWindowMs: 5,
      log: { warn() {}, error() {}, log() {} },
    });
    live.push(runner);
    await runner.start();
    return { runner, told, prompts: () => driver.calls.filter((call) => call.method === "prompt").map((call) => call.blocks.join("\n")) };
  };
  const dir = path.join(root, "agent");
  await fs.mkdir(dir);
  /** The agent's folder as a crash would leave it now. */
  const crash = async (from = dir) => {
    const to = path.join(root, `after-crash-${++runs}`);
    await fs.cp(from, to, { recursive: true });
    return to;
  };
  const inbox = async (from = dir) => JSON.parse(await fs.readFile(path.join(from, "inbox.json"), "utf8"));
  /** An agent that has been around for an hour, last heard the relay `heardAgo` seconds ago, and is off. */
  const wasHere = async ({ heardAgo = 1_800, open = {}, done = {} } = {}) => fs.writeFile(path.join(dir, "inbox.json"), JSON.stringify({ version: 1, since: now() - 3 * 86_400, heardAt: now() - heardAgo, open, done }));
  return { dir, start, crash, inbox, wasHere };
}

test("messages sent while the agent was off: one turn per chat, each answered once, also over quick restarts", async (t) => {
  const { dir, start, inbox, wasHere } = await setup(t);
  await wasHere();
  const relay = relayWith([say("one", { ago: 300 }), say("two", { ago: 200 }), say("three", { channel: SOLO2, ago: 250 })]);
  const first = await start(dir, relay);
  await until(() => first.prompts().length === 2, "both chats answered");
  await settle();
  const prompts = first.prompts();
  assert.equal(prompts.length, 2);
  const both = prompts.find((prompt) => prompt.includes("Content: one"));
  assert.match(both, /Content: one[\s\S]*Content: two/, "in order, in one turn");
  assert.match(both, /<late-messages>[\s\S]*while you were off/);
  assert.ok(prompts.some((prompt) => prompt.includes("Content: three")));
  await first.runner.stop();
  assert.equal(Object.keys((await inbox()).done).length, 3);
  for (let i = 0; i < 2; i++) {
    const next = await start(dir, relay);
    await settle();
    assert.deepEqual(next.prompts(), []);
    // The relay sends the last seconds again at each start.
    assert.equal((await next.runner.handleEvent(relay.stored[1], { channelId: SOLO })).reason, "already-taken");
    await next.runner.stop();
  }
});

test("a first start, and what lies too far back, answer nothing old", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  const relay = relayWith([say("from before", { ago: 60 })]);
  const first = await start(dir, relay);
  await settle();
  assert.deepEqual(first.prompts(), []);
  await first.runner.stop();
  await wasHere({ heardAgo: 2 * 86_400 });
  relay.stored.splice(0, 1, say("thirteen hours", { ago: 13 * 3_600 }), say("eleven hours", { ago: 11 * 3_600 }));
  const later = await start(dir, relay);
  await until(() => later.prompts().length === 1, "the newer one is answered");
  assert.doesNotMatch(later.prompts()[0].split("<buzz-event")[1], /thirteen hours/, "only read as context");
});

test("left out: other agents, what the agent answered already, and commands with what /stop took back", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const relay = relayWith([
    say("agent chatter", { sk: OTHER_SK, ago: 500 }),
    say("answered", { ago: 400 }),
    signEvent(AGENT_SK, { kind: 9, created_at: now() - 390, tags: [["h", SOLO]], content: "the answer" }),
    say("taken back", { channel: SOLO2, ago: 300 }),
    say("/stop", { channel: SOLO2, ago: 290 }),
  ]);
  const { prompts, told, runner } = await start(dir, relay, { env: { BUZZ_ACP_RESPOND_TO: "anyone" } });
  await until(async () => relay.reads > 0, "asked");
  await settle();
  assert.deepEqual(prompts(), []);
  assert.deepEqual(told, []);
  await runner.stop();
});

test("a crash mid-turn: one new try that knows it, then the person is told", async (t) => {
  const { dir, start, crash, inbox } = await setup(t);
  const relay = relayWith();
  const question = say("build it");
  const first = await start(dir, relay, { script: [{ delayMs: 3_000 }] });
  await first.runner.handleEvent(question, { channelId: SOLO });
  relay.stored.push(question);
  await until(() => first.prompts().length === 1, "the turn runs");
  // It had already said something: still unfinished.
  relay.stored.push(signEvent(AGENT_SK, { kind: 9, created_at: now() + 1, tags: [["h", SOLO]], content: "on it" }));

  const second = await start(await crash(), relay, { script: [{ delayMs: 3_000 }] });
  // The relay sends the last seconds again: that is not a new message.
  assert.equal((await second.runner.handleEvent(question, { channelId: SOLO })).type, "ignore");
  await until(() => second.prompts().length === 1, "one new try");
  assert.match(second.prompts()[0], /<late-messages>[\s\S]*stopped partway[\s\S]*build it/);
  assert.deepEqual(second.told, []);

  const afterTwo = await crash(path.join(path.dirname(dir), "after-crash-1"));
  const third = await start(afterTwo, relay);
  await until(() => third.told.length === 1, "the person is told");
  assert.match(third.told[0].text, /stopped twice/);
  await settle();
  assert.deepEqual(third.prompts(), [], "no third try");
  await third.runner.stop();
  assert.deepEqual((await inbox(afterTwo)).open, {});
  const fourth = await start(afterTwo, relay);
  await settle();
  assert.deepEqual([fourth.prompts(), fourth.told], [[], []], "told once");
});

test("a restart mid-turn goes on with it and is no crash; a message waiting behind it isn't lost either", async (t) => {
  const { dir, start, inbox } = await setup(t);
  const relay = relayWith();
  const events = [say("long work", { ago: 2 }), say("and this", { ago: 1 })];
  relay.stored.push(...events);
  await fs.writeFile(path.join(dir, "inbox.json"), JSON.stringify({ version: 1, since: now() - 60, heardAt: 0, open: {}, done: {} }));
  for (let i = 0; i < 3; i++) {
    const run = await start(dir, relay, { script: [{ delayMs: 200, stopReason: "cancelled" }] });
    await until(() => run.prompts().length === 1, `start ${i + 1} works on it`);
    assert.match(run.prompts()[0], /long work[\s\S]*and this/);
    if (i) assert.match(run.prompts()[0], /stopped partway/);
    await run.runner.stop();
    assert.deepEqual(Object.values((await inbox()).open).map((entry) => entry.tries), [0, 0]);
  }
  const last = await start(dir, relay);
  await until(async () => last.prompts().length === 1 && !Object.keys((await inbox()).open).length, "done");
  assert.deepEqual(last.told, []);
});

test("a relay that refuses the look back is asked again, and the mark stays where it was", async (t) => {
  const { dir, start, inbox, wasHere } = await setup(t);
  await wasHere({ heardAgo: 1_000 });
  const before = (await inbox()).heardAt;
  const relay = relayWith([say("hello", { ago: 100 })], { refuse: 1 });
  const { prompts, runner } = await start(dir, relay);
  await until(() => relay.reads === 1, "asked");
  await settle();
  assert.deepEqual(prompts(), []);
  await runner.stop();
  assert.equal((await inbox()).heardAt, before, "the next start looks as far back");
  const next = await start(dir, relay);
  await until(() => next.prompts().length === 1, "answered then");
});

test("limits: the newest per chat, a total, the chat that waited longest first", () => {
  let n = 0;
  const item = (channelId, extra = {}) => ({ event: { id: `${channelId}-${++n}`, created_at: n, tags: [] }, scope: { key: channelId }, channelId, settingsKey: channelId, tries: 0, open: false, ...extra });
  const items = [...Array.from({ length: MAX_PER_CHAT + 2 }, () => item("a")), item("b"), item("c", { tries: 2, open: true }), item("d"), item("d")];
  const plan = planMissed(items, { maxTotal: MAX_PER_CHAT + 2 });
  assert.deepEqual(plan.turns.map((turn) => [turn[0].channelId, turn.length]), [["a", MAX_PER_CHAT], ["b", 1]]);
  assert.equal(plan.turns[0][0].event.id, "a-3", "the two oldest are left out");
  assert.deepEqual(plan.gaveUp.map((entry) => entry.channelId), ["c"]);
  assert.deepEqual(plan.left.map((entry) => entry.channelId).sort(), ["a", "a", "d", "d"]);
});
