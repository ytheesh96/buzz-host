// TMPDIR=/tmp node --test server/runner/owner-dm.test.mjs
// The owner's DM in a whole runner: it answers while every other place is taken.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { createRunner } from "./main.mjs";

const key = (byte) => { const sk = byte.repeat(32); return [sk, bytesToHex(schnorr.getPublicKey(hexToBytes(sk)))]; };
const [AGENT_SK, AGENT_PK] = key("44");
const [OWNER_SK, OWNER_PK] = key("55");
const DM = "66666666-6666-4666-8666-666666666666";
const channel = (n) => `77777777-7777-4777-8777-77777777777${n}`;

async function until(predicate, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

/** A runner whose turns run until `end(chat)`. `prompts`: what the model was given, per turn. */
async function setup(t, { env = {}, settings = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "owner-dm-"));
  await fs.mkdir(path.join(dir, "wake"));
  await fs.writeFile(path.join(dir, "chat-settings.json"), JSON.stringify(settings));
  const running = new Map();
  const prompts = [];
  const nothing = async () => {};
  const runner = await createRunner({
    env: {
      HOME: dir, BUZZ_HOST_HARNESS: "native", BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_RELAY_URL: "wss://relay.local", BUZZ_HOST_AGENT_DIR: dir, BUZZ_ACP_NO_PRESENCE: "true", BUZZ_ACP_RELAY_OBSERVER: "false",
      BUZZ_ACP_AGENTS: "2", BUZZ_HOST_MEMORY_FLOOR_MB: "0", ...env,
    },
    relayClient: {
      connect: nothing, query: async () => [], subscribeChannel: (id) => `ch-${id}`, subscribeDirectMessages: () => "dm", subscribeChannelMetadata: () => "meta",
      subscribeMemberships: () => "mem", subscribeObserverControl: () => "obs", closeSubscription() {}, publish: async () => ({ accepted: true }), publishTyping: nothing, startPresence() {}, close: nothing,
    },
    driverFactory: async (scope) => ({
      id: "fake",
      capabilities: { steer: false },
      open: async () => ({ id: `s-${scope.key}` }),
      prompt: (_session, blocks) => new Promise((resolve) => {
        const text = typeof blocks === "string" ? blocks : JSON.stringify(blocks);
        prompts.push({ chat: scope.channelId, text });
        running.set(scope.channelId, () => { running.delete(scope.channelId); resolve({ stopReason: "end_turn", text: "ok" }); });
      }),
      close: nothing,
    }),
    notifyHost: nothing,
    sendReply: nothing,
    replyFallback: async () => false,
    control: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {}, debug() {} },
  });
  t.after(async () => {
    for (const end of running.values()) end();
    await runner.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let count = 0;
  const say = (chat, content, type = chat === DM ? "dm" : "stream") => runner.handleEvent(
    signEvent(OWNER_SK, { kind: 9, tags: [["h", chat], ["p", AGENT_PK], ["n", String(++count)]], content }),
    { channelId: chat, channelInfo: { type } },
  );
  const wake = async (chat, prompt, id = `w-${++count}`) => {
    await fs.writeFile(path.join(dir, "wake", `${count}-${id}.json`), JSON.stringify({ id, prompt, channel: chat }));
    await runner.wakes.scanOnce();
  };
  const started = (chat, text) => until(() => prompts.some((p) => p.chat === chat && p.text.includes(text)), `"${text}"`);
  return { dir, runner, running, prompts, say, wake, started, end: (chat) => running.get(chat)() };
}

test("with every place taken, the owner's DM still answers and a wake there waits for its turn", async (t) => {
  const h = await setup(t);
  await h.say(channel(1), "long work");
  await h.say(channel(2), "more work");
  await until(() => h.running.size === 2, "both places taken");
  await h.say(channel(3), "one too many");
  await h.wake(DM, "a job ended");
  await h.say(DM, "how is it going?");
  await h.started(DM, "how is it going?");
  assert.deepEqual([...h.running.keys()].sort(), [channel(1), channel(2), DM].sort());
  const authors = JSON.parse(await fs.readFile(path.join(h.dir, "turn-authors.json"), "utf8"));
  assert.deepEqual([authors[DM].author, authors[DM].dm], [OWNER_PK, true]);
  h.end(DM);
  await until(() => !h.running.has(DM), "the DM's turn to end");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.running.size, 2, "neither the wake nor the other chat took the DM's place");
  h.end(channel(1));
  h.end(channel(2));
  await h.started(DM, "a job ended");
  await h.started(channel(3), "one too many");
});

test("the rule to keep the DM free: only in the owner's own turns there, with the switch on", async (t) => {
  const RULE = "<owner-dm>";
  const promptOf = (h, text) => h.prompts.find((p) => p.text.includes(text)).text;
  const on = await setup(t, { env: { BUZZ_HOST_ORCHESTRATE: "1" }, settings: { [channel(2)]: { noOrchestrate: true } } });
  await on.say(DM, "build me a page");
  await on.started(DM, "build me a page");
  assert.match(promptOf(on, "build me a page"), /<owner-dm>[\s\S]*orch_delegate[\s\S]*end your turn[\s\S]*<\/owner-dm>[\s\S]*build me a page/);
  on.end(DM);
  // In every such turn, not only the first of a session.
  await on.say(DM, "and another");
  await on.started(DM, "and another");
  assert.ok(promptOf(on, "and another").includes(RULE));
  on.end(DM);
  await until(() => !on.running.size, "the turn to end");
  await on.wake(DM, "a job ended");
  await on.started(DM, "a job ended");
  assert.ok(!promptOf(on, "a job ended").includes(RULE), "a wake");
  on.end(DM);
  await on.say(channel(1), "in a channel");
  await on.started(channel(1), "in a channel");
  assert.ok(!promptOf(on, "in a channel").includes(RULE));
  await on.wake(channel(2), "the worker's brief");
  await on.started(channel(2), "the worker's brief");
  assert.ok(!promptOf(on, "the worker's brief").includes(RULE));

  for (const options of [{}, { env: { BUZZ_HOST_ORCHESTRATE: "1", BUZZHOST_NO_ORCHESTRATE: "1" } }, { env: { BUZZ_HOST_ORCHESTRATE: "1" }, settings: { [DM]: { noOrchestrate: true } } }]) {
    const off = await setup(t, options);
    await off.say(DM, "build me a page");
    await off.started(DM, "build me a page");
    assert.ok(!promptOf(off, "build me a page").includes(RULE));
  }
});

test("a guest's agent keeps its number of turns at once", async (t) => {
  // BUZZ_ACP_AGENTS is the guest token's cap (auth.mjs enforceGuestSettings); the caps flag marks a guest's agent.
  const h = await setup(t, { env: { BUZZ_ACP_AGENTS: "1", BUZZ_HOST_GUEST_TIMER_CAPS: "1" } });
  await h.say(channel(1), "long work");
  await until(() => h.running.size === 1, "the one place taken");
  await h.say(DM, "one more");
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual([...h.running.keys()], [channel(1)], "the DM waits for the guest's one place");
  h.end(channel(1));
  await h.started(DM, "one more");
});

test("a turn that a job's end began says so in turn-authors.json, until the owner writes", async (t) => {
  const h = await setup(t);
  const turn = async (begin, text) => {
    await begin;
    await h.started(DM, text);
    const { jobEnded, jobsSince } = JSON.parse(await fs.readFile(path.join(h.dir, "turn-authors.json"), "utf8"))[DM];
    h.end(DM);
    await until(() => !h.running.has(DM), "its end");
    return [jobEnded, jobsSince];
  };
  assert.deepEqual(await turn(h.say(DM, "build me a page"), "build me a page"), [undefined, undefined]);
  const [ended, since] = await turn(h.wake(DM, "job one ended", "orch-done-task-1"), "job one ended");
  assert.equal(ended, true);
  assert.ok(since > 0);
  assert.deepEqual(await turn(h.wake(DM, "a timer"), "a timer"), [undefined, since]);
  assert.deepEqual(await turn(h.wake(DM, "job two ended", "orch-done-task-2-1"), "job two ended"), [true, since]);
  assert.deepEqual(await turn(h.say(DM, "thanks"), "thanks"), [undefined, undefined]);
});
