// TMPDIR=/tmp node --test server/runner/missed.test.mjs
// Messages sent while the agent was off, or whose turn a crash cut short, are answered at the next
// start, once (intake/inbox.mjs, intake/missed.mjs). A crash: the agent's folder as it is on disk
// mid-turn, given to a new runner.
import { timerPrompt } from "../attention-core.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { bytesToHex, hexToBytes, schnorr, sha256 } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { createRunner } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { Inbox } from "./intake/inbox.mjs";
import { MAX_NOTICES, MAX_PER_CHAT, noticesFor, planMissed } from "./intake/missed.mjs";

const key = (sk) => bytesToHex(schnorr.getPublicKey(hexToBytes(sk)));
const AGENT_SK = "11".repeat(32);
const OWNER_SK = "22".repeat(32);
const OTHER_SK = "33".repeat(32);
const AGENT_PK = key(AGENT_SK);
const OWNER_PK = key(OWNER_SK);
const SOLO = "66666666-6666-4666-8666-666666666666";
const SOLO2 = "77777777-7777-4777-8777-777777777777";
const TEAM = "88888888-8888-4888-8888-888888888888";
const DM = "99999999-9999-4999-8999-999999999999";
const STRANGER_SK = "44".repeat(32);
/** The owner's NIP-OA attestation on an agent's profile. */
const ownerTag = (agent) => ["auth", OWNER_PK, "", bytesToHex(schnorr.sign(sha256(new TextEncoder().encode(`nostr:agent-auth:${agent}:`)), hexToBytes(OWNER_SK)))];
const now = () => Math.floor(Date.now() / 1000);

async function until(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for a turn that shouldn't be there. Not for one that should: `until`. */
const settle = () => pause(250);

function matches(filter, event) {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  return ["h", "p", "d"].every((name) => !filter[`#${name}`] || (event.tags ?? []).some((tag) => tag[0] === name && filter[`#${name}`].includes(tag[1])));
}

/** What the relay holds; `refuse`: how many reads of messages fail first. `on(filter)`: runs before each read, and may throw. */
function relayWith(stored = [], { refuse = 0, on = null } = {}) {
  const meta = [[SOLO, "buzz.solo"], [SOLO2, "buzz.solo"], [TEAM, "stream"], [DM, "dm"]].map(([id, type]) => ({ id: "", kind: 39000, pubkey: OWNER_PK, created_at: 1, tags: [["d", id], ["t", type]] }));
  const members = [SOLO, SOLO2, TEAM, DM].map((id) => ({ id: "", kind: 39002, pubkey: OWNER_PK, created_at: 1, tags: [["d", id], ["p", AGENT_PK]] }));
  return {
    stored,
    reads: 0,
    heardAt: Date.now(),
    async connect() {},
    async query(filter) {
      await on?.(filter);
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

const say = (content, { channel = SOLO, sk = OWNER_SK, ago = 0, tags = [], tagged = true } = {}) =>
  signEvent(sk, { kind: 9, created_at: now() - ago, tags: [["h", channel], ...(tagged ? [["p", AGENT_PK]] : []), ...tags], content });
const post = (content, options = {}) => say(content, { ...options, sk: AGENT_SK, tagged: false });
/** The messages of a prompt, in order. */
const contents = (prompt) => [...prompt.split(/<buzz-events?[ >]/).at(-1).matchAll(/^Content: (.*)$/gm)].map((match) => match[1]);
/** A new message, as the channel subscription hands it over. */
const hear = async (runner, event, channelId) => runner.handleEvent(event, { channelId, channelInfo: await runner.channels.ensureChannelInfo(channelId) });
/** Asks again quickly. */
const QUICK = { delays: [40, 80, 160] };

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "missed-"));
  let runs = 0;
  const live = [];
  /** Run first at the end: what a runner's stop would wait for. */
  const atEnd = [];
  t.after(async () => {
    for (const release of atEnd) release();
    await Promise.all(live.map((runner) => runner.stop().catch(() => {})));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  /** A runner on `dir`. Its prompts, and what it told people itself. */
  const start = async (dir, relay, { script = [], env = {}, catchUp = {}, driver = createMockDriver({ script }), options = {} } = {}) => {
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
      catchUp,
      ...options,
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
  const wasHere = async ({ heardAgo = 1_800, open = {}, done = {} } = {}) => {
    await fs.rm(path.join(dir, "recovery-state.json"), { force: true });
    await fs.writeFile(path.join(dir, "inbox.json"), JSON.stringify({ version: 1, since: now() - 3 * 86_400, heardAt: now() - heardAgo, open, done }));
  };
  return { dir, start, crash, inbox, wasHere, atEnd };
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
    // In a chat of its own: nothing else there keeps it out.
    say("agent chatter", { sk: OTHER_SK, ago: 500, channel: TEAM }),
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
  assert.ok(["ignore", "held"].includes((await second.runner.handleEvent(question, { channelId: SOLO })).type));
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

// ---------- taken back, and in order ----------

for (const [name, untilHeard] of [["the look back is refused at first", () => { throw new Error("rate-limited: quota exceeded"); }], ["the relay takes a moment", (heard) => heard]]) {
  test(`/stop and /new heard at the start take back what was asked before, also unread: ${name}`, async (t) => {
    for (const command of ["/stop", "/new"]) {
      const { dir, start, wasHere, inbox } = await setup(t);
      await wasHere();
      const stop = say(command, { ago: 3 });
      let isHeard = false;
      let open = () => {};
      const heard = new Promise((resolve) => { open = resolve; });
      const relay = relayWith([say("deploy it", { ago: 60 }), say("other chat", { ago: 60, channel: SOLO2 }), stop], { on: (filter) => (filter["#h"] && !isHeard ? untilHeard(heard) : null) });
      const { runner, prompts, told } = await start(dir, relay, { catchUp: { delays: [40] } });
      await hear(runner, stop, SOLO);
      isHeard = true;
      open();
      await until(() => prompts().length, "the other chat goes on");
      await settle();
      assert.deepEqual(prompts().flatMap(contents), ["other chat"]);
      assert.match(told[0].text, /nothing you sent here before this will be started/);
      assert.equal(told.length, 1);
      assert.deepEqual((await inbox()).open, {});
    }
  });
}

/** A driver whose session opens only when `open()` is called; `opening`: it was asked to. */
function heldDriver(atEnd, script) {
  const driver = createMockDriver({ script });
  const mockOpen = driver.open.bind(driver);
  const held = { driver, opening: false };
  const gate = new Promise((resolve) => { held.open = resolve; });
  atEnd.push(held.open);
  driver.open = async (...args) => { held.opening = true; await gate; return mockOpen(...args); };
  return held;
}
/** An inbox whose writes wait, once `hold()` was called, until `release()`: a slow disk. */
function slowInbox(atEnd, dir) {
  const inbox = new Inbox({ agentDir: dir, log: { warn() {} } });
  const write = inbox.write.bind(inbox);
  let gate = null;
  let release = () => {};
  inbox.write = async () => { await gate; return write(); };
  atEnd.push(() => release());
  return { inbox, hold: () => { gate = new Promise((resolve) => { release = resolve; }); }, release: () => release() };
}

for (const late of [true, false]) for (const slowDisk of [false, true]) {
  test(`/stop while a turn opens its session: it never starts (${late ? "sent while off" : "a new message"}, ${slowDisk ? "the session opens before the /stop is on disk" : "the /stop is through first"})`, async (t) => {
    const { dir, start, wasHere, atEnd } = await setup(t);
    await wasHere();
    const held = heldDriver(atEnd);
    const disk = slowInbox(atEnd, dir);
    const { runner, prompts, told } = await start(dir, relayWith(late ? [say("deploy it", { ago: 60 })] : []), { driver: held.driver, options: { inbox: disk.inbox } });
    if (!late) await hear(runner, say("deploy it"), SOLO);
    await until(() => held.opening, "it opens its session");
    if (slowDisk) disk.hold();
    const stopping = hear(runner, say("/stop"), SOLO);
    if (slowDisk) {
      held.open();
      await until(() => prompts().length || !runner.queue.busyKeys().length, "the turn is over");
      assert.deepEqual([prompts(), told], [[], []], "nothing is said before it is on disk");
      disk.release();
    }
    await stopping;
    held.open();
    await until(() => !runner.queue.busyKeys().length, "the turn is over");
    assert.deepEqual(prompts(), []);
    assert.deepEqual(told.map(({ text }) => text), ["Stopped the current turn."]);
  });
}

test("/stop once the prompt is out interrupts that turn at once, and a message sent after it is answered", async (t) => {
  const { dir, start, wasHere, atEnd } = await setup(t);
  await wasHere();
  const disk = slowInbox(atEnd, dir);
  const driver = createMockDriver({ script: [{ delayMs: 300 }] });
  const { runner, prompts, told } = await start(dir, relayWith([say("deploy it", { ago: 60 })]), { driver, options: { inbox: disk.inbox } });
  await until(() => prompts().length === 1, "it runs");
  disk.hold();
  const stopping = hear(runner, say("/stop"), SOLO);
  await until(() => driver.calls.some(({ method }) => method === "interrupt"), "interrupted, though the disk is slow");
  await until(() => !runner.queue.busyKeys().length, "the turn is over");
  await hear(runner, say("something else"), SOLO);
  disk.release();
  await stopping;
  await until(() => prompts().length === 2, "the new one is answered");
  assert.deepEqual(contents(prompts()[1]), ["something else"]);
  assert.equal(driver.calls.filter(({ method }) => method === "interrupt").length, 1);
  assert.deepEqual(told.map(({ text }) => text), ["Stopped the current turn."]);
});

test("/stop while a new message's turn is being prepared: it never starts", async (t) => {
  const { dir, start, wasHere, atEnd } = await setup(t);
  await wasHere();
  let runner = null;
  let asked = false;
  let answer = () => {};
  const gate = new Promise((resolve) => { answer = resolve; });
  atEnd.push(() => answer());
  const started = await start(dir, relayWith(), { options: { settingsProvider: async () => { if (runner?.queue.scopes.get(SOLO)?.active) { asked = true; await gate; } return {}; } } });
  runner = started.runner;
  const { prompts, told } = started;
  await hear(runner, say("deploy it"), SOLO);
  await until(() => asked, "it is prepared");
  const stopping = hear(runner, say("/stop"), SOLO);
  await settle();
  answer();
  await stopping;
  await until(() => !runner.queue.busyKeys().length, "over");
  assert.deepEqual(prompts(), []);
  assert.deepEqual(told.map(({ text }) => text), ["Stopped the current turn."]);
});

/** Chat settings that can't be read while `runner.queue` has a turn, until `open()`: that turn stays in its preparation. */
function slowSettings(atEnd) {
  const held = { runner: null, asked: false };
  const gate = new Promise((resolve) => { held.open = () => { held.runner = null; resolve(); }; });
  atEnd.push(() => held.open());
  held.settingsProvider = async () => { if (held.runner?.queue.scopes.get(SOLO)?.active) { held.asked = true; await gate; } return {}; };
  return held;
}

test("/stop while a message is being prepared at a usage limit: it isn't saved for after the reset", async (t) => {
  const { dir, start, wasHere, atEnd } = await setup(t);
  await wasHere();
  const held = slowSettings(atEnd);
  const { runner, prompts, told } = await start(dir, relayWith(), { env: { BUZZ_HOST_RUNTIME: "claude" }, options: { settingsProvider: held.settingsProvider } });
  held.runner = runner;
  const resetsAtMs = Date.now() + 3_600_000;
  runner.recovery.activeHold = () => ({ holdKey: "h", target: "claude", runtime: "claude", guessed: false, exhausted: false, boundaryAttempts: 0, resetsAtMs, nextProbeAtMs: resetsAtMs });
  await hear(runner, say("deploy it"), SOLO);
  await until(() => held.asked, "it is prepared");
  await hear(runner, say("/stop"), SOLO);
  held.open();
  await until(() => !runner.queue.busyKeys().length, "over");
  assert.deepEqual([prompts(), told.map(({ text }) => text), runner.recovery.state.pendingResumes], [[], ["Stopped the current turn."], {}]);
});

test("/stop while a wake is being prepared: it never starts, and its result says so", async (t) => {
  const { dir, start, wasHere, atEnd } = await setup(t);
  await wasHere();
  const held = slowSettings(atEnd);
  const { runner, prompts, told } = await start(dir, relayWith(), { options: { settingsProvider: held.settingsProvider } });
  held.runner = runner;
  await runner.wakes.submit({ id: "orch-done-a", channel: SOLO, prompt: TASK });
  await until(() => held.asked, "it is prepared");
  await hear(runner, say("/stop"), SOLO);
  held.open();
  await until(() => !runner.queue.busyKeys().length && !runner.wakes.busyCount(), "over");
  assert.deepEqual([prompts(), told.map(({ text }) => text)], [[], ["Stopped the current turn."]]);
  assert.equal(JSON.parse(await fs.readFile(path.join(runner.wakes.resultsDir, "orch-done-a.json"), "utf8")).outcome, "cancelled");
});

test("a message sent after Buzz's Stop, while that is being written, isn't taken for done", async (t) => {
  const { dir, start, wasHere, atEnd, inbox } = await setup(t);
  const { sock, click } = await stopButton(t);
  await wasHere();
  const box = new Inbox({ agentDir: dir, log: { warn() {} } });
  const { runner, prompts } = await start(dir, relayWith(), { script: [{ delayMs: 100 }, { delayMs: 1_500 }], env: { BUZZ_HOST_CONTROL_SOCK: sock }, options: { control: undefined, inbox: box } });
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  atEnd.push(() => release());
  const write = box.stop.bind(box);
  box.stop = async (...args) => { await write(...args); await gate; };
  await hear(runner, say("first"), SOLO);
  await until(() => prompts().length === 1, "it runs");
  runner.wakes.hasLeft = () => true;
  const clicked = click({ channel: SOLO });
  await until(() => !runner.queue.busyKeys().length, "stopped");
  const second = say("second");
  await hear(runner, second, SOLO);
  await until(() => prompts().length === 2, "the new one runs");
  release();
  assert.equal((await clicked).cancelled, true);
  await box.save();
  assert.ok((await inbox()).open[second.id], "still open: a crash now must not lose it");
});

test("/stop while what was missed still waits for its turn: it says what it dropped, never that nothing runs", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const { runner, prompts, told } = await start(dir, relayWith([say("deploy it", { ago: 60 })]), { options: { batchWindowMs: 60_000 } });
  await until(() => runner.queue.hasLate(SOLO), "it waits");
  await hear(runner, say("/stop"), SOLO);
  assert.equal(runner.queue.hasLate(SOLO), false);
  assert.match(told[0].text, /dropped one earlier message/);
  await runner.queue.flush(SOLO);
  assert.deepEqual(prompts(), []);
});

test("/stop heard just as the relay answers: one reply, and no notice about what it stopped", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const inbox = new Inbox({ agentDir: dir, log: { warn() {} } });
  const finish = inbox.finish.bind(inbox);
  let finishing = false;
  inbox.finish = async (ids) => { finishing = true; const written = finish(ids); await pause(120); return written; };
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const { runner, prompts, told } = await start(dir, relayWith([say("deploy it", { ago: 60 })], { on: (filter) => (filter["#h"] && filter.limit === 500 ? gate : null) }), { options: { inbox } });
  const stopping = hear(runner, say("/stop"), SOLO);
  await until(() => finishing, "the /stop is heard");
  open();
  await stopping;
  await settle();
  assert.deepEqual(prompts(), []);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /nothing you sent here before this will be started/);
});

test("killed just after /stop: the stopped request isn't run again, and one never read before isn't either", async (t) => {
  const { dir, start, crash, wasHere } = await setup(t);
  await wasHere();
  const relay = relayWith();
  const first = await start(dir, relay, { script: [{ delayMs: 3_000 }] });
  const ask = say("start A", { ago: 2 });
  relay.stored.push(ask);
  await hear(first.runner, ask, SOLO);
  await until(() => first.prompts().length === 1, "runs");
  const stop = say("/stop");
  relay.stored.push(stop, say("never heard", { ago: 1 }));
  await hear(first.runner, stop, SOLO);
  const second = await start(await crash(), relay);
  await settle();
  assert.deepEqual([second.prompts(), second.told], [[], []]);
});

/** Buzz's Stop button: `click(request)` on the control socket `sock`. */
async function stopButton(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "st-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sock = path.join(root, "c.sock");
  const click = (request) => new Promise((resolve, reject) => {
    const socket = net.createConnection(sock, () => socket.write(`${JSON.stringify({ op: "cancel", ...request })}\n`));
    socket.on("data", (chunk) => { resolve(JSON.parse(chunk)); socket.end(); }).on("error", reject);
  });
  return { sock, click };
}

test("Buzz's Stop during the look back, while a turn opens its session: it never starts, however slow the disk", async (t) => {
  const { dir, start, wasHere, atEnd } = await setup(t);
  const { sock, click } = await stopButton(t);
  await wasHere();
  const held = heldDriver(atEnd);
  const disk = slowInbox(atEnd, dir);
  const { runner, prompts } = await start(dir, relayWith([], { refuse: 1e9 }), { driver: held.driver, catchUp: { delays: [60_000], holdMs: 60_000 }, env: { BUZZ_HOST_CONTROL_SOCK: sock }, options: { control: undefined, inbox: disk.inbox } });
  await runner.wakes.submit({ id: "orch-done-a", channel: SOLO, prompt: TASK });
  await until(() => held.opening, "it opens its session");
  disk.hold();
  let writing = false;
  const write = disk.inbox.write;
  disk.inbox.write = () => { writing = true; return write(); };
  const clicked = click({ channel: SOLO });
  await until(() => writing, "the Stop is being written");
  held.open();
  await until(() => !runner.queue.busyKeys().length, "the turn is over");
  assert.deepEqual(prompts(), []);
  disk.release();
  assert.equal((await clicked).cancelled, true);
});

test("Buzz's Stop around a start takes back what was asked before, and says so", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  const { sock, click } = await stopButton(t);
  await wasHere();
  const relay = relayWith([say("deploy it", { ago: 60 })], { refuse: 1 });
  const { prompts, told, runner } = await start(dir, relay, { catchUp: QUICK, env: { BUZZ_HOST_CONTROL_SOCK: sock }, options: { control: undefined } });
  // As the app sends it for the turn that ran when the agent was killed: in a Solo chat a thread is no conversation of its own.
  await click({ channel: SOLO, root: "ab".repeat(32), turnId: "turn-from-before" });
  await until(() => told.length === 1, "told");
  await settle();
  assert.deepEqual(prompts(), []);
  assert.match(told[0].text, /haven't started on one message/);
  await hear(runner, say("something new"), SOLO);
  await until(() => prompts().length === 1, "new ones are answered");
});

test("an old request and its newer correction reach the agent in one turn, in order, the old one marked", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const relay = relayWith([say("deploy it", { ago: 60 })], { on: (filter) => (filter["#h"] ? gate : null) });
  const { runner, prompts } = await start(dir, relay, { script: [{ delayMs: 200 }] });
  const no = say("do NOT deploy after all");
  relay.stored.push(no);
  assert.equal((await hear(runner, no, SOLO)).type, "held");
  open();
  await until(() => prompts().length === 1, "answered");
  await pause(400);
  assert.equal(prompts().length, 1);
  assert.deepEqual(contents(prompts()[0]), ["deploy it", "do NOT deploy after all"]);
  const [, late, fresh] = prompts()[0].split("--- Event ");
  assert.match(late, /^Late: /m);
  assert.doesNotMatch(fresh, /^Late: /m);
  assert.match(prompts()[0], /<late-messages>[\s\S]*Newer messages count more/);
});

test("an old request the relay sends again with the new messages is still an old one", async (t) => {
  // The channel subscription starts some seconds back, so it brings the request too.
  const both = await setup(t);
  await both.wasHere();
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const ask = say("deploy it", { ago: 3 });
  const first = await both.start(both.dir, relayWith([ask], { on: (filter) => (filter["#h"] && filter.limit === 500 ? gate : null) }));
  const waiting = [hear(first.runner, ask, SOLO), hear(first.runner, say("do NOT deploy after all"), SOLO)];
  await settle();
  assert.deepEqual(first.prompts(), []);
  open();
  await Promise.all(waiting);
  await until(() => first.prompts().length === 1, "one turn");
  assert.deepEqual(contents(first.prompts()[0]), ["deploy it", "do NOT deploy after all"]);
  assert.match(first.prompts()[0], /Late: sent while you were off/);
  await settle();
  assert.equal(first.prompts().length, 1);

  // Only the subscription brings it; another agent's old one, which the look back read, is left out.
  const alone = await setup(t);
  await alone.wasHere();
  const other = say("ping from an agent", { channel: TEAM, sk: OTHER_SK, ago: 3 });
  let go = () => {};
  const read = new Promise((resolve) => { go = resolve; });
  const only = await alone.start(alone.dir, relayWith([other], { on: (filter) => (filter["#h"] && filter.limit === 500 ? read : null) }), { env: { BUZZ_ACP_RESPOND_TO: "anyone" } });
  await hear(only.runner, ask, SOLO);
  await hear(only.runner, other, TEAM);
  go();
  await until(() => only.prompts().length === 1, "answered");
  await settle();
  assert.equal(only.prompts().length, 1);
  assert.deepEqual(contents(only.prompts()[0]), ["deploy it"]);
  assert.match(only.prompts()[0], /Late: sent while you were off/);

  // The new message couldn't wait for the look back: the old one, already here, isn't run after it.
  const slow = await setup(t);
  await slow.wasHere();
  let answer = () => {};
  const later = new Promise((resolve) => { answer = resolve; });
  const second = await slow.start(slow.dir, relayWith([ask], { on: (filter) => (filter["#h"] && filter.limit === 500 ? later : null) }), { catchUp: { holdMs: 500 } });
  await hear(second.runner, ask, SOLO);
  await hear(second.runner, say("something else"), SOLO);
  await until(() => second.prompts().length === 1, "the new one");
  assert.deepEqual(contents(second.prompts()[0]), ["something else"]);
  answer();
  await until(() => second.told.length === 1, "told");
  await settle();
  assert.equal(second.prompts().length, 1);
});

test("the look back takes too long: the newer message is answered, the older one is told and not run, also after a restart", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const relay = relayWith([say("deploy it", { ago: 60 })], { refuse: 1 });
  const no = say("do NOT deploy after all");
  const first = await start(dir, relay, { catchUp: { delays: [60_000], holdMs: 60 } });
  relay.stored.push(no);
  await hear(first.runner, no, SOLO);
  await until(() => first.prompts().length === 1, "the new one doesn't wait for ever");
  assert.deepEqual(contents(first.prompts()[0]), ["do NOT deploy after all"]);
  await settle();
  await first.runner.stop();
  const second = await start(dir, relay);
  await until(() => second.told.length === 1, "told");
  assert.match(second.told[0].text, /already a newer one/);
  await settle();
  assert.deepEqual(second.prompts(), []);

  // The same without a restart in between.
  await wasHere();
  relay.stored.pop();
  let refuse = true;
  const third = await start(dir, relayWith(relay.stored, { on: (filter) => { if (filter["#h"] && refuse) throw new Error("rate-limited: quota exceeded"); } }), { catchUp: { delays: [200], holdMs: 40 } });
  await hear(third.runner, say("do NOT deploy after all"), SOLO);
  await until(() => third.prompts().length === 1, "answered");
  refuse = false;
  await until(() => third.told.length === 1, "told");
  await settle();
  assert.equal(third.prompts().length, 1);
});

test("a correction written elsewhere in the chat, without naming the agent, is shown with the old request", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const { prompts } = await start(dir, relayWith([say("deploy it", { channel: TEAM, ago: 60 }), say("never mind the deploy", { channel: TEAM, ago: 30, tagged: false }), say("mine is unrelated", { channel: TEAM, ago: 20, tagged: false, sk: STRANGER_SK })]));
  await until(() => prompts().length === 1, "answered");
  assert.match(prompts()[0], /<late-messages>[\s\S]*"never mind the deploy"[\s\S]*<\/late-messages>/);
  assert.doesNotMatch(prompts()[0], /mine is unrelated/);
});

// ---------- a turn that a restart cut short, and what was written meanwhile ----------

const TASK = "Delegated task \"a\" (t1) ended: merge its PR";
/** A task result's turn, cut short politely or killed; then `messages` are sent. Its folder. */
async function cutShort({ dir, start, crash }, relay, { kill = false, channel = SOLO } = {}) {
  await fs.writeFile(path.join(dir, "inbox.json"), JSON.stringify({ version: 1, since: now() - 600, heardAt: now() - 300, open: {}, done: {} }));
  const first = await start(dir, relay, { script: [{ delayMs: kill ? 3_000 : 150, stopReason: "cancelled" }] });
  await first.runner.wakes.submit({ id: "orch-done-a", channel, prompt: TASK });
  await until(() => first.prompts().length === 1, "the task result is worked on");
  if (!kill) { await first.runner.stop(); return dir; }
  const after = await crash();
  // As if by a process that is gone.
  const wake = path.join(after, "wake");
  for (const name of await fs.readdir(wake)) if (name.endsWith(".claimed")) await fs.rename(path.join(wake, name), path.join(wake, name.replace(`.json.${process.pid}.`, ".json.4194999.")));
  return after;
}
const claims = async (dir) => (await fs.readdir(path.join(dir, "wake"))).filter((name) => name.startsWith("."));

for (const kill of [false, true]) for (const command of ["/stop", "/new"]) {
  test(`${command} sent while off holds back the task result a ${kill ? "crash" : "restart"} cut short, and says so`, async (t) => {
    const all = await setup(t);
    const relay = relayWith([], { on: (filter) => (filter["#h"] ? pause(100) : null) });
    const dir = await cutShort(all, relay, { kill });
    relay.stored.push(say(command));
    const { prompts, told, runner } = await all.start(dir, relay);
    await until(() => told.length === 1, "told");
    await settle();
    assert.deepEqual(prompts(), []);
    assert.match(told[0].text, new RegExp(`You wrote ${command} while I was off, so I won't go on with what I was working on`));
    assert.deepEqual(await claims(dir), []);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, "wake", "results", "orch-done-a.json"), "utf8")).outcome, "cancelled");
    await runner.stop();
  });
}

test("/stop typed while the agent starts holds it back too, also if the agent is killed right after", async (t) => {
  const all = await setup(t);
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const dir = await cutShort(all, relayWith());
  const relay = relayWith([], { on: (filter) => (filter["#h"] && filter.limit === 500 ? gate : null) });
  const { runner, prompts, told } = await all.start(dir, relay);
  await runner.wakes.taken;
  assert.ok(runner.wakes.hasLeft(SOLO));
  const copy = await all.crash(dir);
  await hear(runner, say("/stop"), SOLO);
  assert.match(told[0].text, /won't go on with anything I was working on/);
  await fs.copyFile(path.join(dir, "inbox.json"), path.join(copy, "inbox.json"));
  open();
  await settle();
  assert.deepEqual(prompts(), []);
  // Killed after the /stop was noted, before the result was dropped.
  const wake = path.join(copy, "wake");
  for (const name of await fs.readdir(wake)) if (name.endsWith(".claimed")) await fs.rename(path.join(wake, name), path.join(wake, name.replace(`.json.${process.pid}.`, ".json.4194999.")));
  const next = await all.start(copy, relayWith());
  await settle();
  assert.deepEqual(next.prompts(), []);
});

for (const kill of [false, true]) {
  test(`a correction sent while off goes before the task result a ${kill ? "crash" : "restart"} cut short, which is told of it`, async (t) => {
    const all = await setup(t);
    const relay = relayWith([], { on: (filter) => (filter["#h"] ? pause(100) : null) });
    const dir = await cutShort(all, relay, { kill });
    relay.stored.push(say("don't merge A"));
    const { prompts, told } = await all.start(dir, relay, { script: [{ delayMs: 100 }] });
    await until(() => prompts().length === 2, "both");
    assert.deepEqual(contents(prompts()[0]), ["don't merge A"]);
    assert.match(prompts()[1], /stopped partway[\s\S]*counts more[\s\S]*"don't merge A"[\s\S]*merge its PR/);
    assert.deepEqual(told, []);
  });
}

test("a task result given up after two crashes is told in its chat, and results behind it still run", async (t) => {
  const all = await setup(t);
  const { dir } = all;
  await all.wasHere();
  const wake = path.join(dir, "wake");
  await fs.mkdir(wake);
  const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await fs.writeFile(path.join(wake, `.1-orch-done-a.json.4194999.${uuid}.again.claimed`), JSON.stringify({ id: "orch-done-a", channel: SOLO, prompt: `${TASK}\n\nResult: fine` }));
  await fs.writeFile(path.join(wake, `.2-orch-done-b.json.4194999.${uuid}.waits.claimed`), JSON.stringify({ id: "orch-done-b", channel: SOLO, prompt: "Task b ended" }));
  const { prompts, told } = await all.start(dir, relayWith());
  await until(() => prompts().length === 1 && told.length === 1, "one of each");
  await settle();
  assert.match(prompts()[0], /Task b ended/);
  assert.doesNotMatch(prompts()[0], /stopped partway/);
  assert.match(told[0].text, /delegated task "a": I stopped twice while working on it/);
  assert.equal(told.length, 1);
});

test("in a team channel a correction is a thread of its own: the task result still knows it, and /stop there counts", async (t) => {
  for (const text of ["don't merge A", "/stop"]) {
    const all = await setup(t);
    const relay = relayWith();
    const dir = await cutShort(all, relay, { channel: TEAM });
    relay.stored.push(say(text, { channel: TEAM }));
    const { prompts, told } = await all.start(dir, relay);
    await until(() => (text === "/stop" ? told.length : prompts().some((prompt) => prompt.includes(TASK))), "decided");
    await settle();
    const task = prompts().filter((prompt) => prompt.includes(TASK));
    if (text === "/stop") assert.deepEqual(prompts(), []);
    else { assert.equal(task.length, 1); assert.match(task[0], /"don't merge A"/); }
  }
});

test("a chat whose type can't be read: its interrupted turn waits, and a /stop from while off counts at once", async (t) => {
  for (const text of ["don't merge A", "/stop"]) {
    const all = await setup(t);
    const dir = await cutShort(all, relayWith());
    let refuse = true;
    const relay = relayWith([say(text)], { on: (filter) => { if (refuse && filter.kinds?.includes(39000)) throw new Error("no answer"); } });
    const { prompts, told } = await all.start(dir, relay, { catchUp: { delays: [60] } });
    if (text === "/stop") await until(() => told.length, "told");
    await settle();
    assert.deepEqual(prompts(), []);
    if (text === "/stop") { assert.equal(told.length, 1); continue; }
    refuse = false;
    await until(() => prompts().length === 2, "then both, in order");
    assert.deepEqual(contents(prompts()[0]), ["don't merge A"]);
  }
});

test("/stop where the chat's type isn't known stops the turn running there at once, the owner's only", async (t) => {
  for (const tagged of [true, false]) {
    const { dir, start, wasHere } = await setup(t);
    await wasHere();
    const relay = relayWith([say("something old", { channel: SOLO2, ago: 60 })], { on: (filter) => { if (filter.kinds?.includes(39000)) throw new Error("rate-limited"); } });
    const driver = createMockDriver({ script: [{ delayMs: 2_000 }] });
    const { runner, prompts, told } = await start(dir, relay, { driver, env: { BUZZ_ACP_RESPOND_TO: "anyone" }, catchUp: { delays: [100], holdMs: 100 } });
    await runner.wakes.submit({ id: "orch-done-a", channel: SOLO, prompt: TASK });
    await until(() => prompts().length === 1, "runs");
    const interrupted = () => driver.calls.some((call) => call.method === "interrupt");
    assert.equal((await hear(runner, say("/stop", { sk: STRANGER_SK }), SOLO)).type, "held");
    assert.equal(interrupted(), false);
    await hear(runner, say("/stop", { tagged }), SOLO);
    assert.equal(interrupted(), true);
    assert.match(told[0].text, /Stopped the current turn/);
  }
});

test("/stop from a clock that is ahead takes back what was sent before it, and nothing after it", async (t) => {
  const { dir, start } = await setup(t);
  await fs.writeFile(path.join(dir, "inbox.json"), JSON.stringify({ version: 1, since: now() - 600, heardAt: now() - 300, open: {}, done: {} }));
  const relay = relayWith([], { refuse: 1 });
  const first = await start(dir, relay, { catchUp: { delays: [60_000] } });
  await hear(first.runner, say("/stop", { ago: -300 }), SOLO);
  await first.runner.stop();
  // By the same clock before the /stop, and by a right one after it.
  relay.stored.push(say("deploy it", { ago: -290 }), say("now build the other thing"));
  const second = await start(dir, relay);
  await until(() => second.prompts().length === 1, "the later one is answered");
  await settle();
  assert.deepEqual(second.prompts().flatMap(contents), ["now build the other thing"]);
});

// ---------- a relay that goes on refusing ----------

test("the look back is refused for good: given up after a while, the owner told once, and the interrupted result isn't run but named", async (t) => {
  const all = await setup(t);
  const dir = await cutShort(all, relayWith());
  const relay = relayWith([say("deploy it", { ago: 100 })], { refuse: 1e9 });
  await fs.writeFile(path.join(dir, "session-chats.json"), JSON.stringify({ a: { key: TEAM, at: Date.now() - 1_000 }, b: { key: SOLO2, at: Date.now() - 9_000 } }));
  const began = Date.now();
  const { prompts, told, runner } = await all.start(dir, relay, { catchUp: { delays: [40], holdMs: 100, giveUpMs: 700 } });
  await until(() => told.length, "told");
  assert.ok(Date.now() - began >= 650, "not before it is given up");
  await until(() => told.length === 2, "both");
  await settle();
  // A /stop or a correction for it may be what couldn't be read.
  assert.deepEqual(prompts(), []);
  assert.match(told[0].text, /not going on with this:\n- the result of the delegated task "a": I had already started on it/);
  assert.equal(told[0].channelId, SOLO, "in its own chat");
  assert.match(told[1].text, /couldn't read what was sent to me while I was off.*I haven't started on any of it/);
  assert.equal(told[1].channelId, SOLO2, "a chat with the owner alone");
  assert.equal(told.length, 2);
  assert.deepEqual(await claims(dir), []);
  await hear(runner, say("something new"), SOLO);
  await until(() => prompts().length === 1, "new messages are answered");
  await runner.stop();
  // It was told, so it doesn't run later either.
  const next = await all.start(dir, relayWith(relay.stored));
  await settle();
  assert.deepEqual([next.prompts(), next.told], [[], []]);
});

/** A wake that a runner which is gone was working on, `hours` ago. */
async function leftWake(dir, id, prompt, hours) {
  const wake = path.join(dir, "wake");
  const file = path.join(wake, `.1-${id}.json.4194999.${crypto.randomUUID()}.cut.claimed`);
  await fs.mkdir(wake, { recursive: true });
  await fs.writeFile(file, JSON.stringify({ id, channel: SOLO, prompt }));
  const at = new Date(Date.now() - hours * 3_600_000);
  await fs.utimes(file, at, at);
}
const TIMER = "<buzz-timer>\nTimer: daily-look\nPrompt: look around\n</buzz-timer>";
const gone = async (dir) => (await fs.readdir(path.join(dir, "wake", "results")).catch(() => [])).sort();

test("work from too long ago: the owner is told of a delegated task's result by its name; the agent's own timer is only logged", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  await leftWake(dir, "att-1", TIMER, 8);
  await leftWake(dir, "orch-done-a", TASK, 8);
  const logged = [];
  const { prompts, told } = await start(dir, relayWith(), { options: { log: { warn: (line) => logged.push(line), error() {}, log() {} } } });
  await until(() => told.length, "told");
  await settle();
  assert.deepEqual(told, [{ channelId: SOLO, text: "I'm not going on with this:\n- the result of the delegated task \"a\": I was off for too long\nTell me if you still need it." }]);
  assert.deepEqual(prompts(), []);
  assert.ok(logged.some((line) => line.includes("att-1")));
  assert.deepEqual(await gone(dir), ["att-1.json", "orch-done-a.json"]);
});

test("work from too long ago: a timer that won't run again may be a reminder the owner asked for, so its chat is told", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const prompt = timerPrompt({ id: "call-mum", interest: "reminders", prompt: "Remind them to call mum", spent: true, conversation: true });
  await leftWake(dir, "att-1", prompt, 8);
  await leftWake(dir, "att-2", timerPrompt({ id: "daily-look", interest: "looks", prompt: "look around", spent: false, conversation: true }), 8);
  const { prompts, told } = await start(dir, relayWith());
  await until(() => told.length, "told");
  await settle();
  assert.deepEqual(told, [{ channelId: SOLO, text: "I'm not going on with this:\n- the timer \"Remind them to call mum\": I was off for too long\nTell me if you still need it." }]);
  assert.deepEqual(prompts(), []);
});

test("the look back is refused for good: the agent's own timer that waited is only logged", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  await leftWake(dir, "att-1", TIMER, 1);
  await fs.writeFile(path.join(dir, "session-chats.json"), JSON.stringify({ b: { key: SOLO, at: Date.now() - 9_000 } }));
  const { prompts, told } = await start(dir, relayWith([], { refuse: 1e9 }), { catchUp: { delays: [40], holdMs: 100, giveUpMs: 300 } });
  await until(() => told.length, "told that messages couldn't be read");
  await settle();
  assert.equal(told.length, 1);
  assert.match(told[0].text, /couldn't read what was sent to me/);
  assert.deepEqual(prompts(), []);
  assert.deepEqual(await gone(dir), ["att-1.json"]);
});

test("the first start after an update: what an older version left behind is cleared away without a notice", async (t) => {
  const { dir, start } = await setup(t);
  await leftWake(dir, "att-1", TIMER, 96);
  await leftWake(dir, "orch-done-a", TASK, 96);
  for (let i = 0; i < 2; i++) {
    const { runner, prompts, told } = await start(dir, relayWith());
    await until(async () => (await gone(dir)).length === 2, "recorded as lost");
    await settle();
    assert.deepEqual([prompts(), told], [[], []]);
    assert.deepEqual(await claims(dir), []);
    await runner.stop();
  }
});

test("the look back is refused for good: a message half done before is said to be started, and a turn saved for the usage limit isn't run", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  const [half, waited] = [say("deploy it", { ago: 100 }), say("only waited", { ago: 90 })];
  await wasHere({ open: { [half.id]: { at: half.created_at, tries: 0, began: true }, [waited.id]: { at: waited.created_at, tries: 0, began: false } } });
  await fs.writeFile(path.join(dir, "session-chats.json"), JSON.stringify({ b: { key: SOLO, at: Date.now() - 9_000 } }));
  const at = Date.now() - 60_000;
  await fs.writeFile(path.join(dir, "recovery-state.json"), JSON.stringify({ schemaVersion: 1, updatedAtMs: at, holds: {}, failovers: {}, pendingResumes: { [SOLO2]: { scopeKey: SOLO2, channelId: SOLO2, root: "", replyTo: "", scopeKind: "channel", holdKey: "", failedTurnId: "t", failedAtMs: at, resetsAtMs: at + 1_000, resumeAtMs: Date.now() + 1_500, attempt: 1, deliveryId: "d", mode: "continue", target: { target: "claude", runtime: "claude" }, replayEvents: [], sourceAuthor: OWNER_PK } } }));
  const { prompts, told } = await start(dir, relayWith([half, waited], { refuse: 1e9 }), { catchUp: { delays: [40], holdMs: 100, giveUpMs: 300 } });
  await until(() => told.length === 2, "told");
  await pause(1_800);
  assert.deepEqual(prompts(), []);
  assert.deepEqual(told.map(({ channelId }) => channelId), [SOLO2, SOLO]);
  assert.match(told[0].text, /What waited for the usage limit/);
  assert.match(told[1].text, /One message I had already started on; check what is done before you send it again\. I haven't started on any of the others/);
});

test("a new message in a chat whose type couldn't be read is answered once it can, before later ones, though the look back is still refused", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  let refuse = true;
  const on = (filter) => { if (filter["#h"] || (refuse && filter.kinds?.includes(39000))) throw new Error("rate-limited: quota exceeded"); };
  const { runner, prompts } = await start(dir, relayWith([], { on }), { catchUp: { delays: [60_000], holdMs: 60 } });
  assert.equal((await hear(runner, say("first"), SOLO)).type, "held");
  await settle();
  assert.deepEqual(prompts(), []);
  refuse = false;
  runner.channels.metaFailures.clear();
  await hear(runner, say("second"), SOLO);
  await until(() => prompts().flatMap(contents).length === 2, "both");
  assert.deepEqual(prompts().flatMap(contents), ["first", "second"]);
});

test("many senders whose profiles come slowly don't make the owner wait longer than the limit, and are answered after", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const people = Array.from({ length: 12 }, (_, i) => String(50 + i).repeat(32));
  const relay = relayWith(people.slice(0, 6).map((sk, i) => say(`old ${i}`, { channel: TEAM, sk, ago: 200 - i })), { on: (filter) => (filter.kinds?.includes(0) ? pause(200) : null) });
  const { runner, prompts } = await start(dir, relay, { env: { BUZZ_ACP_RESPOND_TO: "anyone" }, catchUp: { holdMs: 500 }, options: { isOwnerSibling: undefined } });
  const began = Date.now();
  for (const [i, sk] of people.slice(6).entries()) await hear(runner, say(`new ${i}`, { channel: TEAM, sk }), TEAM);
  await hear(runner, say("urgent"), SOLO);
  await until(() => prompts().some((prompt) => prompt.includes("urgent")), "the owner's");
  assert.ok(Date.now() - began < 2_000, `${Date.now() - began} ms`);
  await until(() => prompts().length === 13, "everyone");
  await settle();
  assert.equal(new Set(prompts().flatMap(contents)).size, 13);
});

// ---------- what isn't known isn't decided ----------

test("a chat whose type can't be read: nothing runs or is dropped until it is known", async (t) => {
  const { dir, start, wasHere, inbox } = await setup(t);
  await wasHere();
  const before = (await inbox()).heardAt;
  let refuse = true;
  const on = (filter) => { if (refuse && filter.kinds?.includes(39000)) throw new Error("rate-limited: quota exceeded"); };
  const stored = [say("no tag, Solo chat", { ago: 100, tagged: false }), say("stranger in a DM", { channel: DM, sk: STRANGER_SK, ago: 100 }), say("known sender", { channel: TEAM, ago: 90 })];
  const { runner, prompts, told } = await start(dir, relayWith(stored, { on }), { env: { BUZZ_ACP_RESPOND_TO: "anyone" }, catchUp: { delays: [60, 60, 60] } });
  assert.equal((await hear(runner, say("live, from a stranger", { channel: DM, sk: STRANGER_SK }), DM)).type, "held");
  await settle();
  assert.deepEqual([prompts(), told], [[], []]);
  assert.equal((await inbox()).heardAt, before);
  refuse = false;
  await until(() => prompts().length === 2, "then both of the owner's");
  await settle();
  assert.deepEqual(prompts().flatMap(contents).sort(), ["known sender", "no tag, Solo chat"]);
  assert.deepEqual(told, []);
});

test("another agent whose profile can't be read is not answered as if it were a person", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  let refuse = true;
  const on = (filter) => { if (refuse && filter.kinds?.includes(0)) throw new Error("rate-limited: quota exceeded"); };
  const relay = relayWith([say("agent to agent", { channel: TEAM, sk: OTHER_SK, ago: 100 }), say("a person", { channel: SOLO2, sk: STRANGER_SK, ago: 100 })], { on });
  relay.stored.push(signEvent(OTHER_SK, { kind: 0, created_at: 1, tags: [ownerTag(key(OTHER_SK))], content: "{}" }));
  const { prompts, told } = await start(dir, relay, { env: { BUZZ_ACP_RESPOND_TO: "anyone" }, catchUp: { delays: [60, 60, 60] }, options: { isOwnerSibling: undefined } });
  await settle();
  assert.deepEqual([prompts(), told], [[], []]);
  refuse = false;
  await until(() => prompts().length === 1, "the person is answered");
  await settle();
  assert.deepEqual(prompts().flatMap(contents), ["a person"]);
});

test("given up after a while: the owner is told, a stranger isn't", async (t) => {
  const { dir, start, wasHere, inbox } = await setup(t);
  await wasHere();
  const on = (filter) => { if (filter.kinds?.includes(39000)) throw new Error("no answer"); };
  const relay = relayWith([say("mine", { ago: 100 }), say("a stranger's", { channel: DM, sk: STRANGER_SK, ago: 100 })], { on });
  const { prompts, told } = await start(dir, relay, { env: { BUZZ_ACP_RESPOND_TO: "anyone" }, catchUp: { delays: [40], unsureMs: 100 } });
  await until(() => told.length === 1, "told");
  await settle();
  assert.deepEqual([prompts(), told.map((notice) => notice.channelId)], [[], [SOLO]]);
  assert.equal(Object.keys((await inbox()).done).length, 2);
});

// ---------- notices ----------

test("120 mentions in one chat: the newest ten are answered, one notice", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere({ heardAgo: 3_600 });
  const { prompts, told } = await start(dir, relayWith(Array.from({ length: 120 }, (_, i) => say(`question ${i}`, { channel: TEAM, ago: 3_000 - i }))));
  await until(() => prompts().length === 10 && told.length, "answered and told");
  await settle();
  assert.equal(prompts().length, 10);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /110 messages/);
});

test("notices: one per chat, one per thread for what was written in one, the owner first, and a limit", () => {
  const item = (channelId, at, { root = "", pubkey = "p" } = {}) => ({ event: { id: `${channelId}${at}`, pubkey, created_at: at, tags: root ? [["e", root, "", "root"]] : [] }, scope: { key: channelId, replyTo: root }, channelId, why: "many" });
  const thread = "cd".repeat(32);
  const notices = noticesFor([item("a", 1), item("a", 2), item("a", 3, { root: thread }), item("b", 9), item("c", 0, { pubkey: "me" })], { owner: "me" });
  assert.deepEqual(notices.map(({ channelId, replyTo }) => [channelId, replyTo]), [["c", ""], ["b", ""], ["a", thread], ["a", ""]]);
  assert.equal(noticesFor(Array.from({ length: 200 }, (_, i) => item(`chat ${i}`, i))).length, MAX_NOTICES);
});

// ---------- answered, or done by another runner ----------

test("an unrelated post of the agent answers nothing; a reply does", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere({ heardAgo: 120 });
  const answered = say("already answered", { channel: TEAM, ago: 100 });
  const relay = relayWith([say("please fix the login bug", { ago: 100 }), answered, post("fixed", { channel: TEAM, ago: 90, tags: [["e", answered.id, "", "root"]] })], { refuse: 1 });
  const { prompts, told } = await start(dir, relay, { catchUp: QUICK });
  relay.stored.push(post("Hourly check: all fine."));
  await until(() => prompts().length === 1, "answered");
  await settle();
  assert.deepEqual(prompts().flatMap(contents), ["please fix the login bug"]);
  assert.deepEqual(told, []);
});

for (const [name, trace] of [
  ["its files", async (dir) => fs.writeFile(path.join(dir, "recovery-state.json"), JSON.stringify({ schemaVersion: 1, updatedAtMs: Date.now() - 2 * 3_600_000, holds: {}, pendingResumes: {}, failovers: {} }))],
  ["a reaction of the agent", null],
]) {
  test(`an older version ran in between, seen by ${name}: nothing old runs a second time, not even if this start is cut short`, async (t) => {
    const { dir, start, wasHere, crash } = await setup(t);
    await wasHere({ heardAgo: 4 * 3_600 });
    await trace?.(dir);
    const merge = say("merge the pull request", { ago: 3 * 3_600 });
    const reaction = signEvent(AGENT_SK, { kind: 7, created_at: now() - 3 * 3_600 + 60, tags: [["h", SOLO], ["e", merge.id]], content: "ok" });
    const relay = relayWith([merge, say("restart the server", { channel: SOLO2, ago: 2.5 * 3_600 }), reaction], { refuse: 1 });
    const first = await start(dir, relay, { catchUp: { delays: [60_000] } });
    await settle();
    assert.deepEqual(first.prompts(), []);
    const { prompts, told } = await start(await crash(), relay);
    await until(() => told.length === 1, "told about the one that shows no sign of an answer");
    await settle();
    assert.deepEqual(prompts(), []);
    assert.equal(told[0].channelId, SOLO2);
  });
}

// ---------- what the relay is asked ----------

test("after a refusal only what is missing is asked for, not before the relay's own time", async (t) => {
  const { dir, start, wasHere } = await setup(t);
  await wasHere();
  const chats = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
  const asked = [];
  let refusedAt = 0;
  const relay = relayWith([say("hi", { channel: chats[199], ago: 100 })]);
  const query = relay.query.bind(relay);
  relay.query = async (filter) => {
    if (filter.kinds?.includes(39002)) return chats.map((id) => ({ id: "", kind: 39002, pubkey: OWNER_PK, created_at: 1, tags: [["d", id], ["p", AGENT_PK]] }));
    if (filter.kinds?.includes(39000)) return [{ id: "", kind: 39000, created_at: 1, tags: [["d", filter["#d"][0]], ["t", "buzz.solo"]] }];
    if (filter["#h"] && filter.limit === 500) {
      if (asked.length === 6 && !refusedAt) { refusedAt = Date.now(); throw new Error("relay refused query: rate-limited: quota exceeded; retry in 300ms"); }
      asked.push([filter["#h"][0], filter.kinds[0], Date.now()]);
    }
    return query(filter);
  };
  const { prompts } = await start(dir, relay, { catchUp: { delays: [10] } });
  await until(() => prompts().length === 1, "answered");
  assert.equal(asked.length, 10, "5 groups of chats, messages and picks");
  assert.equal(new Set(asked.map(([chat, kind]) => `${chat} ${kind}`)).size, 10, "none twice");
  assert.ok(asked[6][2] - refusedAt >= 295);
});
