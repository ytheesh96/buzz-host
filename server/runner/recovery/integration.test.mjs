// TMPDIR=/tmp node --test server/runner/recovery/integration.test.mjs
// Quota recovery through a real createRunner: SessionPool, EventQueue,
// control socket and recovery-state.json on disk, with per-runtime mock
// drivers, a stub relay and a fake recovery clock/timer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { bytesToHex, hexToBytes, schnorr } from "../../noble.mjs";
import { signEvent } from "../../attention-relay.mjs";
import { createRunner } from "../main.mjs";
import { createControlHandler } from "../session/control.mjs";
import { createMockDriver } from "../drivers/mock/driver.mjs";
import { readRecoveryState, statePath } from "./state.mjs";
import { AFTER_RESET_GRACE_MS, BOOT_RESUME_JITTER_MS } from "./coordinator.mjs";

const AGENT_SK = "44".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "55".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const SOLO = "66666666-6666-4666-8666-666666666666";
const SOLO_INFO = { id: SOLO, name: "Solo", labels: ["buzz.solo"] };
const quiet = { warn() {}, error() {}, log() {}, debug() {} };
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, { timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(10);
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

const ownerMessage = (content) => signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO], ["p", AGENT_PK]], content });

/** A recovery clock that runs ahead of real time by `offset`, and timers fired by hand. */
function fakeTime() {
  let offset = 0;
  let seq = 0;
  const timers = new Map();
  return {
    clock: () => Date.now() + offset,
    timers: { setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: Date.now() + offset + ms, fn }); return id; }, clearTimeout(id) { timers.delete(id); } },
    skip(ms) { offset += ms; },
    fireDue() {
      const now = Date.now() + offset;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
  };
}

async function makeRunner(t, { dir, runtime, quota, drivers, time = fakeTime(), controlSock = "", sendReply, wakes = false }) {
  const env = {
    HOME: dir,
    BUZZ_HOST_HARNESS: "native",
    BUZZ_HOST_RUNTIME: runtime,
    BUZZ_ACP_AGENT_OWNER: OWNER_PK,
    BUZZ_PRIVATE_KEY: AGENT_SK,
    BUZZ_HOST_AGENT: AGENT_PK,
    BUZZ_RELAY_URL: "wss://relay.local",
    BUZZ_HOST_AGENT_DIR: dir,
    BUZZ_ACP_MCP_COMMAND: "/opt/mcp/buzz",
    BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
    BUZZ_ACP_NO_PRESENCE: "true",
    BUZZ_ACP_RELAY_OBSERVER: "false",
    ...(controlSock ? { BUZZ_HOST_CONTROL_SOCK: controlSock } : {}),
    ...quota,
  };
  const done = [];
  const replies = [];
  const fallback = [];
  const runner = await createRunner({
    env,
    relayClient: stubRelay(),
    drivers,
    notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    sendReply: async (text) => { replies.push(text); await sendReply?.(text); },
    replyFallback: async ({ result }) => { fallback.push(result.text); return false; },
    ...(controlSock ? {} : { control: false }),
    ...(wakes ? {} : { wakes: false }),
    batchWindowMs: 5,
    clock: time.clock,
    timers: time.timers,
    log: quiet,
  });
  t.after(() => runner.stop().catch(() => {}));
  return { runner, done, replies, fallback, time };
}

const tmp = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-int-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};

test("Antigravity's quota banner (end_turn) is caught before replyFallback and the turn fails over to Claude", async (t) => {
  const dir = await tmp(t);
  const agy = createMockDriver({ id: "antigravity", script: [{ text: "⚠ Individual quota reached. Resets in 5m." }] });
  const claude = createMockDriver({ id: "claude", script: [{ text: "answered on claude" }] });
  const { runner, done, replies, fallback } = await makeRunner(t, {
    dir,
    runtime: "antigravity",
    quota: { BUZZ_HOST_QUOTA_BACKUP_RUNTIME: "claude" },
    drivers: { antigravity: agy, claude },
  });
  assert.equal(runner.recovery.enabled, true);
  await runner.handleEvent(ownerMessage("summarize the plan"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2), JSON.stringify(done));
  assert.equal(done[0].runtime, "antigravity");
  assert.equal(done[0].stopReason, "error");
  assert.equal(done[0].usageLimited, true);
  assert.match(done[0].limit.resetsAt, /^\d{4}-/);
  assert.equal(done[1].runtime, "claude");
  assert.equal(done[1].stopReason, "end_turn");
  assert.deepEqual(fallback, ["answered on claude"], "the banner never reaches the reply fallback");
  // Each session tells buzz-host what it runs on (server/shell-access.mjs), the backup's too.
  const saysRuntime = (driver) => driver.calls.find((c) => c.method === "open").options.mcp.env.find((e) => e.name === "BUZZHOST_RUNTIME").value;
  assert.deepEqual([agy, claude].map(saysRuntime), ["antigravity", "claude"]);
  assert.ok(replies.some((text) => /Antigravity hit its usage limit \(resets .*\); continuing on Claude Code/.test(text)), replies.join(" | "));
  const claudePrompt = claude.calls.find((c) => c.method === "prompt").blocks[0];
  assert.match(claudePrompt, /<conversation-history>\nAntigravity hit its usage limit, so this chat is temporarily running on Claude Code/);
  assert.match(claudePrompt, /summarize the plan/, "nothing ran on Antigravity: the request is replayed");
  const state = await readRecoveryState(dir);
  assert.equal(state.holds["antigravity:engine"].target, "antigravity");
  assert.equal(state.failovers[SOLO].backup.target, "claude");
  assert.equal((await fs.stat(statePath(dir))).mode & 0o777, 0o600);
  const chat = JSON.parse(await fs.readFile(path.join(dir, "chat-settings.json"), "utf8").catch(() => "{}"));
  assert.equal(chat[SOLO], undefined, "recovery never writes the chat's runtime/model settings");
});

// Both attempts run under one turn id, so a Stop that names it must hold while neither runs.
test("a Stop between a usage limit and the backup attempt, or while that one opens, keeps the backup from running", async (t) => {
  for (const when of ["between", "opening"]) {
    const dir = await tmp(t);
    let release;
    const paused = new Promise((resolve) => { release = resolve; });
    let reached = false;
    const pause = async () => { reached = true; await paused; };
    const agy = createMockDriver({ id: "antigravity", script: [{ text: "⚠ Individual quota reached. Resets in 5m." }] });
    const claude = createMockDriver({ id: "claude", script: [{ text: "answered on claude" }] });
    if (when === "opening") {
      const { open } = claude;
      claude.open = async (options) => { await pause(); return open(options); };
    }
    const { runner, done, fallback } = await makeRunner(t, {
      dir,
      runtime: "antigravity",
      quota: { BUZZ_HOST_QUOTA_BACKUP_RUNTIME: "claude", BUZZ_HOST_QUOTA_AUTO_RESUME: "1" },
      drivers: { antigravity: agy, claude },
      ...(when === "between" ? { sendReply: async (text) => { if (/continuing on/.test(text)) await pause(); } } : {}),
    });
    t.after(() => release());
    const control = createControlHandler({ pool: runner.pool, recovery: runner.recovery });
    await runner.handleEvent(ownerMessage("first"), { channelId: SOLO, channelInfo: SOLO_INFO });
    assert.ok(await until(() => reached));
    assert.equal(done.length, 1);
    const { turnId } = done[0];
    assert.deepEqual(await control({ op: "cancel", channel: SOLO, turnId: "another" }), { cancelled: false, reason: "turn-changed" });
    assert.deepEqual(await control({ op: "cancel", channel: "77777777-7777-4777-8777-777777777777", turnId }), { cancelled: false, reason: "turn-changed" });
    assert.deepEqual(await control({ op: "cancel", channel: SOLO, turnId }), { cancelled: true });
    release();
    assert.ok(await until(() => !runner.queue.hasPendingFor(SOLO)), "the queue moves on");
    assert.equal(claude.calls.filter((c) => c.method === "prompt").length, 0, `${when}: the backup never ran`);
    assert.deepEqual(runner.recovery.state.pendingResumes, {}, "and nothing resumes it later");
    assert.deepEqual(await control({ op: "cancel", channel: SOLO, turnId }), { cancelled: false, reason: "turn-changed" }, "over now");
    await runner.handleEvent(ownerMessage("second"), { channelId: SOLO, channelInfo: SOLO_INFO });
    assert.ok(await until(() => fallback.length === 1), "the next message is answered");
    assert.deepEqual(fallback, ["answered on claude"]);
  }
});

test("restart persistence: runner 1 arms an auto-resume; runner 2 on the same agentDir delivers it", async (t) => {
  const dir = await tmp(t);
  const time = fakeTime();
  const resetSec = Math.floor((Date.now() + 10 * 60_000) / 1000);
  const claude1 = createMockDriver({ id: "claude", script: [{ stopReason: "error", text: "", error: `Claude AI usage limit reached|${resetSec}` }] });
  const first = await makeRunner(t, { dir, runtime: "claude", quota: { BUZZ_HOST_QUOTA_AUTO_RESUME: "1" }, drivers: { claude: claude1 }, time });
  await first.runner.start();
  await first.runner.handleEvent(ownerMessage("write the report"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => first.done.length === 1));
  assert.ok(await until(async () => Boolean((await readRecoveryState(dir)).pendingResumes[SOLO])));
  // The "armed" reply is published after the state write, so wait for it rather than checking once.
  assert.ok(await until(() => first.replies.some((text) => /Auto-resume is armed/.test(text))), first.replies.join(" | "));
  await first.runner.stop();

  // Down through the reset: the new runner fires it (after the boot jitter).
  time.skip(10 * 60_000 + AFTER_RESET_GRACE_MS + 60_000);
  const claude2 = createMockDriver({ id: "claude", script: [{ text: "the report" }] });
  const second = await makeRunner(t, { dir, runtime: "claude", quota: { BUZZ_HOST_QUOTA_AUTO_RESUME: "1" }, drivers: { claude: claude2 }, time });
  await second.runner.start();
  assert.ok(second.runner.recovery.state.pendingResumes[SOLO]);
  time.skip(BOOT_RESUME_JITTER_MS);
  time.fireDue();
  assert.ok(await until(() => second.done.length === 1), "the resume ran");
  assert.equal(second.done[0].stopReason, "end_turn");
  assert.match(claude2.calls.find((c) => c.method === "prompt").blocks[0], /write the report/, "the unanswered message is replayed");
  assert.deepEqual(second.fallback, ["the report"]);
  assert.ok(await until(async () => !(await readRecoveryState(dir)).pendingResumes[SOLO]), "delivered once, then cleared");
});

test("control socket: recovery_status / recovery_cancel / recovery_release_hold round-trip", async (t) => {
  const dir = await tmp(t);
  const sock = path.join("/tmp", `rq-${process.pid}-${Date.now() % 100000}.sock`);
  t.after(() => fs.rm(sock, { force: true }));
  const resetSec = Math.floor((Date.now() + 30 * 60_000) / 1000);
  const claude = createMockDriver({ id: "claude", script: [{ stopReason: "error", error: `Claude AI usage limit reached|${resetSec}` }] });
  const { runner, done } = await makeRunner(t, { dir, runtime: "claude", quota: { BUZZ_HOST_QUOTA_AUTO_RESUME: "true" }, drivers: { claude }, controlSock: sock });
  await runner.recovery.start();
  const call = (request) => new Promise((resolve, reject) => {
    const socket = net.createConnection(sock);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => { buffer += chunk; if (buffer.includes("\n")) { socket.end(); resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n")))); } });
    socket.on("error", reject);
  });
  await runner.handleEvent(ownerMessage("go"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.ok(await until(() => Boolean(runner.recovery.state.pendingResumes[SOLO])));
  const status = await call({ op: "recovery_status" });
  assert.equal(status.live, true);
  assert.equal(status.settings.autoResume, true);
  assert.deepEqual(status.holds.map((h) => h.holdKey), ["claude:engine"]);
  assert.equal(status.pendingResumes[0].scopeKey, SOLO);
  assert.equal(typeof status.pendingResumes[0].replayEvents, "number");
  assert.deepEqual(await call({ op: "recovery_cancel", channel: SOLO }), { cancelledCount: 1 });
  assert.deepEqual(await call({ op: "recovery_cancel", channel: "not-a-uuid" }), { error: "invalid conversation" });
  assert.deepEqual(await call({ op: "recovery_release_hold", runtime: "claude" }), { releasedKeys: ["claude:engine"] });
  const after = await call({ op: "recovery_status" });
  assert.deepEqual([after.holds, after.pendingResumes], [[], []]);
});

test("auto-resume is on when runtime.env has no BUZZ_HOST_QUOTA_AUTO_RESUME line (the default)", async (t) => {
  const { runner } = await makeRunner(t, { dir: await tmp(t), runtime: "claude", quota: {}, drivers: { claude: createMockDriver({ id: "claude", script: [] }) } });
  assert.equal(runner.recovery.enabled, true);
});

test("recovery off (BUZZ_HOST_QUOTA_AUTO_RESUME=0, the opt-out): the banner is posted as before and nothing is written", async (t) => {
  const dir = await tmp(t);
  const agy = createMockDriver({ id: "antigravity", script: [{ text: "⚠ Individual quota reached. Resets in 5m." }] });
  const { runner, done, fallback } = await makeRunner(t, { dir, runtime: "antigravity", quota: { BUZZ_HOST_QUOTA_AUTO_RESUME: "0" }, drivers: { antigravity: agy } });
  assert.equal(runner.recovery.enabled, false);
  await runner.handleEvent(ownerMessage("hi"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].stopReason, "end_turn");
  assert.deepEqual(fallback, ["⚠ Individual quota reached. Resets in 5m."]);
  await assert.rejects(fs.access(statePath(dir)));
});

test("work that ends during the usage limit: its wake waits without a call, and runs after the reset, also after a restart", async (t) => {
  const dir = await tmp(t);
  const quota = { BUZZ_HOST_QUOTA_AUTO_RESUME: "1" };
  const time = fakeTime();
  const agy = createMockDriver({ id: "antigravity", script: [{ text: "⚠ Individual quota reached. Resets in 5m." }] });
  const prompts = (driver) => driver.calls.filter((c) => c.method === "prompt").map((c) => c.blocks[0]);
  const { runner, replies } = await makeRunner(t, { dir, runtime: "antigravity", quota, drivers: { antigravity: agy }, time, wakes: true });
  await runner.wakes.submit({ id: "orch-done-1", channel: SOLO, prompt: "task one ended" });
  assert.ok(await until(() => runner.wakes.held.size === 1), "the first meets the limit");
  await runner.wakes.submit({ id: "orch-done-2", channel: SOLO, prompt: "task two ended" });
  assert.ok(await until(() => runner.wakes.held.size === 2));
  assert.equal(prompts(agy).length, 1, "the second costs no call");
  assert.deepEqual(replies, [], "nobody asked anything just now");
  await runner.stop();

  const again = createMockDriver({ id: "antigravity", script: [] });
  const next = await makeRunner(t, { dir, runtime: "antigravity", quota, drivers: { antigravity: again }, time, wakes: true });
  await next.runner.recovery.start();
  await next.runner.wakes.scanOnce();
  await tick(50);
  assert.deepEqual(prompts(again), [], "still limited");
  time.skip(5 * 60_000 + AFTER_RESET_GRACE_MS + 1_000);
  await next.runner.wakes.scanOnce();
  assert.ok(await until(() => prompts(again).length === 1));
  assert.match(prompts(again)[0], /task one ended[\s\S]*task two ended/, "together in one turn");
  await tick(50);
  assert.equal(prompts(again).length, 1, "once");
});

test("saved messages whose turn crashes the agent get one new try, then the person is told", async (t) => {
  const dir = await tmp(t);
  const quota = { BUZZ_HOST_QUOTA_AUTO_RESUME: "1" };
  const time = fakeTime();
  const limited = createMockDriver({ id: "antigravity", script: [{ text: "⚠ Individual quota reached. Resets in 5m." }] });
  const first = await makeRunner(t, { dir, runtime: "antigravity", quota, drivers: { antigravity: limited }, time });
  await first.runner.handleEvent(ownerMessage("the question"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(async () => (await readRecoveryState(dir)).pendingResumes[SOLO]));
  await first.runner.stop();
  time.skip(5 * 60_000 + AFTER_RESET_GRACE_MS + 1_000);
  let from = dir;
  for (let i = 0; i < 2; i++) {
    const slow = createMockDriver({ id: "antigravity", script: [{ delayMs: 500 }] });
    const run = await makeRunner(t, { dir: from, runtime: "antigravity", quota, drivers: { antigravity: slow }, time });
    await run.runner.recovery.start();
    time.skip(BOOT_RESUME_JITTER_MS + 1);
    time.fireDue();
    assert.ok(await until(() => slow.calls.some((c) => c.method === "prompt")), `try ${i + 1}`);
    assert.match(slow.calls.find((c) => c.method === "prompt").blocks[0], /the question/);
    // The folder as a crash leaves it.
    const to = `${dir}/crash-${i}`;
    await fs.mkdir(to);
    await fs.copyFile(statePath(from), statePath(to));
    from = to;
    // Only the copy goes on.
    await run.runner.stop();
  }
  const last = await makeRunner(t, { dir: from, runtime: "antigravity", quota, drivers: { antigravity: createMockDriver({ id: "antigravity" }) }, time });
  await last.runner.recovery.start();
  assert.ok(last.replies.some((text) => /stopped twice/.test(text)), last.replies.join(" | "));
  assert.deepEqual((await readRecoveryState(from)).pendingResumes, {});
});
