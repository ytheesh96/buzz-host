// TMPDIR=/tmp node --test server/runner/wake-picks.test.mjs
// A wake in a chat (a delegated task, a steered follow-up, an Attention wake)
// runs on the chat's configured model and effort, as a message there does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { createRunner } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { readRecoveryState } from "./recovery/state.mjs";

const AGENT_SK = "44".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "55".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const CHAT = "66666666-6666-4666-8666-666666666666";
const ROOT = "ab".repeat(32);
const OTHER_ROOT = "cd".repeat(32);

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

async function setup(t, { settings = {}, drivers, runtime = "claude", env = {} }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wake-picks-"));
  const wakeDir = path.join(dir, "wake");
  const settingsFile = path.join(dir, "chat-settings.json");
  await fs.mkdir(wakeDir);
  const saveSettings = (value) => fs.writeFile(settingsFile, JSON.stringify(value));
  await saveSettings(settings);
  const warnings = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_RUNTIME: runtime,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_RELAY_OBSERVER: "false",
      ...env,
    },
    relayClient: stubRelay(),
    drivers,
    notifyHost: async () => {},
    sendReply: async () => {},
    replyFallback: async () => false,
    control: false,
    batchWindowMs: 5,
    log: { warn(line) { warnings.push(line); }, error() {}, log() {}, debug() {} },
  });
  t.after(async () => {
    await runner.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let count = 0;
  const wake = async (fields = {}) => {
    const id = `w-${++count}`;
    await fs.writeFile(path.join(wakeDir, `${count}-${id}.json`), JSON.stringify({ id, prompt: "do the task", ...fields }));
    await runner.wakes.scanOnce();
    const file = path.join(wakeDir, "results", `${id}.json`);
    assert.ok(await until(() => fs.stat(file).then(() => true, () => false)), "the wake finished");
    return JSON.parse(await fs.readFile(file, "utf8"));
  };
  return { dir, runner, wake, warnings, saveSettings, settingsFile };
}

/** What each prompt ran on: the last model/effort set on its session before it (undefined = never set). */
function turns(driver) {
  const now = {};
  const out = [];
  for (const call of driver.calls) {
    const on = (now[call.sessionId] ??= {});
    if (call.method === "setModel") on.model = call.model;
    if (call.method === "setEffort") on.effort = call.effort;
    if (call.method === "prompt") out.push({ ...on });
  }
  return out;
}

test("a delegated task's first turn and its follow-ups run on the worker chat's model and effort", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const worker = { runtime: "claude", model: "fable", effort: "high", noOrchestrate: true };
  const { wake, saveSettings } = await setup(t, { settings: { [CHAT]: worker }, drivers: { claude } });
  assert.equal((await wake({ channel: CHAT })).outcome, "ok");
  assert.equal((await wake({ channel: CHAT, prompt: "and then this" })).outcome, "ok");
  assert.deepEqual(turns(claude), [{ model: "fable", effort: "high" }, { model: "fable", effort: "high" }]);
  // Read for each wake, so a changed setting reaches the next one.
  await saveSettings({ [CHAT]: { ...worker, model: "sonnet", effort: "low" } });
  await wake({ channel: CHAT });
  assert.deepEqual(turns(claude).at(-1), { model: "sonnet", effort: "low" });
});

test("a wake that names its model and effort runs on those, over the chat's own (orchestrator wakes)", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const worker = { runtime: "claude", model: "sonnet", effort: "low", noOrchestrate: true };
  const { runner, wake, dir } = await setup(t, { settings: { [CHAT]: worker, [`${CHAT}_${ROOT}`]: { model: "haiku" } }, drivers: { claude } });
  assert.equal((await wake({ channel: CHAT, model: "fable", effort: "high" })).outcome, "ok");
  // Only effort named: the chat's model stays.
  await wake({ channel: CHAT, effort: "max" });
  // A thread wake: the request beats the thread's own setting too.
  await wake({ channel: CHAT, root: ROOT, model: "opus" });
  // Over the control socket, the same request.
  const accepted = await runner.wakes.submit({ id: "w-socket", channel: CHAT, prompt: "do it", model: "fable", effort: "medium" });
  assert.deepEqual(accepted, { accepted: true, id: "w-socket" });
  const file = path.join(dir, "wake", "results", "w-socket.json");
  assert.ok(await until(() => fs.stat(file).then(() => true, () => false)), "the socket wake finished");
  assert.deepEqual(turns(claude), [
    { model: "fable", effort: "high" },
    { model: "sonnet", effort: "max" },
    { model: "opus", effort: "low" },
    { model: "fable", effort: "medium" },
  ]);
  // The chat's settings are not rewritten by a wake.
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "chat-settings.json"), "utf8"))[CHAT], worker);
});

test("a thread wake uses that thread's settings, and inherits its channel's otherwise", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const { wake } = await setup(t, {
    settings: { [CHAT]: { model: "sonnet", effort: "medium" }, [`${CHAT}_${ROOT}`]: { model: "fable" } },
    drivers: { claude },
  });
  await wake({ channel: CHAT, root: ROOT });
  await wake({ channel: CHAT, root: OTHER_ROOT });
  await wake({ channel: CHAT });
  assert.deepEqual(turns(claude), [
    { model: "fable", effort: "medium" },
    { model: "sonnet", effort: "medium" },
    { model: "sonnet", effort: "medium" },
  ]);
});

test("a thread on another runtime doesn't take the channel's model there", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const antigravity = createMockDriver({ id: "antigravity" });
  const { wake } = await setup(t, {
    settings: { [CHAT]: { model: "fable", effort: "high" }, [`${CHAT}_${ROOT}`]: { runtime: "antigravity" } },
    drivers: { claude, antigravity },
  });
  await wake({ channel: CHAT, root: ROOT });
  assert.deepEqual(turns(antigravity), [{}]);
  assert.deepEqual(turns(claude), []);
});

test("a wake without a chat keeps the agent's own runtime and model", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const antigravity = createMockDriver({ id: "antigravity" });
  const { wake } = await setup(t, {
    settings: { [CHAT]: { runtime: "antigravity", model: "gemini", effort: "high" }, "wake-w-1": { model: "gemini" } },
    drivers: { claude, antigravity },
    env: { BUZZ_ACP_MODEL: "opus" },
  });
  assert.equal((await wake()).outcome, "ok");
  assert.deepEqual(turns(claude), [{}]);
  assert.equal(claude.calls.find((call) => call.method === "open").options.model, "opus");
  assert.deepEqual(turns(antigravity), []);
});

test("a wake doesn't inherit an earlier message's one-turn pick", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const { runner, wake } = await setup(t, { settings: { [CHAT]: { model: "sonnet", effort: "medium" } }, drivers: { claude } });
  const picked = signEvent(OWNER_SK, { kind: 9, tags: [["h", CHAT], ["p", AGENT_PK], ["model", AGENT_PK, "opus"], ["effort", AGENT_PK, "max"]], content: "hi" });
  await runner.handleEvent(picked, { channelId: CHAT, channelInfo: { id: CHAT, labels: ["buzz.solo"] } });
  assert.ok(await until(() => turns(claude).length === 1 && runner.queue.busyKeys().length === 0));
  await wake({ channel: CHAT });
  assert.deepEqual(turns(claude), [{ model: "opus", effort: "max" }, { model: "sonnet", effort: "medium" }]);
});

test("a worker chat's setting naming another runtime's model doesn't move it on a wake, and is logged", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const antigravity = createMockDriver({ id: "antigravity" });
  const settings = { [CHAT]: { runtime: "claude", model: "antigravity::gemini", effort: "high", noOrchestrate: true } };
  const { wake, warnings, settingsFile } = await setup(t, { settings, drivers: { claude, antigravity } });
  await wake({ channel: CHAT });
  assert.deepEqual(turns(claude), [{}]);
  assert.deepEqual(turns(antigravity), []);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsFile, "utf8")), settings);
  assert.equal(warnings.filter((line) => /worker chats cannot switch runtimes/.test(line)).length, 1, warnings.join("\n"));
});

test("a runtime that refuses the model or has no effort still runs the wake, and says so once", async (t) => {
  for (const [target, refusal] of [["hermes", { setEffort: async () => false }], ["antigravity", { setModel: async () => false, setEffort: async () => false }]]) {
    const mock = createMockDriver({ id: target });
    const { wake, warnings } = await setup(t, {
      settings: { [CHAT]: { runtime: target, model: "m-1", effort: "high", noOrchestrate: true } },
      drivers: { [target]: { ...mock, ...refusal } },
    });
    assert.equal((await wake({ channel: CHAT })).outcome, "ok");
    assert.equal((await wake({ channel: CHAT })).outcome, "ok");
    const expected = target === "hermes" ? { model: "m-1" } : {};
    assert.deepEqual(turns(mock), [expected, expected]);
    const refused = warnings.filter((line) => /not applied/.test(line));
    assert.equal(refused.length, 1, refused.join("\n"));
    assert.match(refused[0], target === "hermes" ? /hermes: effort high not applied/ : /antigravity: model m-1 not applied, effort high not applied/);
  }
});

test("quota failover: the backup runtime runs its own model, never the chat's", async (t) => {
  const resetSec = Math.floor((Date.now() + 10 * 60_000) / 1000);
  const claude = createMockDriver({ id: "claude", script: [{ stopReason: "error", text: "", error: `Claude AI usage limit reached|${resetSec}` }] });
  const antigravity = createMockDriver({ id: "antigravity" });
  const { dir, wake } = await setup(t, {
    settings: { [CHAT]: { model: "fable", effort: "high" } },
    drivers: { claude, antigravity },
    env: { BUZZ_HOST_QUOTA_BACKUP_RUNTIME: "antigravity" },
  });
  // The limit is hit mid-wake, then a second wake starts on the backup.
  await wake({ channel: CHAT });
  await wake({ channel: CHAT });
  assert.deepEqual(turns(claude), [{ model: "fable", effort: "high" }]);
  assert.deepEqual(turns(antigravity), [{}, {}]);
  assert.equal((await readRecoveryState(dir)).failovers[CHAT].primary.model, "fable", "it switches back to the chat's own model");
});

test("a wake still runs, with a warning, when the chat's settings can't be read", async (t) => {
  const claude = createMockDriver({ id: "claude" });
  const { wake, warnings, settingsFile } = await setup(t, { drivers: { claude } });
  await fs.rm(settingsFile);
  await fs.mkdir(settingsFile);
  await wake({ channel: CHAT });
  assert.ok(warnings.some((line) => /couldn't read this chat's model and effort/.test(line)), warnings.join("\n"));
});
