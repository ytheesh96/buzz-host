// `chat.settings.set`: the composer's pick saved as the chat's own setting,
// in the chat-settings.json entry `/model` and `/effort` write. Unit tests for
// `setChatPick`, then buzz-host end to end: who may call it, where it writes,
// and the catalog's `saved` picks that follow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schnorr, sha256, bytesToHex, hexToBytes } from "./noble.mjs";
import { createTokenStore } from "./auth.mjs";
import { forComposer } from "./catalog.mjs";
import { readChatSettings } from "./runner/session/chat-settings.mjs";
import { runCommand } from "./runner/session/commands.mjs";
import { serveControl } from "./runner/session/control.mjs";
import { SessionPool } from "./runner/session/pool.mjs";
import { createMockDriver } from "./runner/drivers/mock/driver.mjs";
import { dropInheritedPicks, setChatPick } from "./runner/session/runtimes.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHANNEL = "11111111-2222-4333-8444-555555555555";
const ROOT = "a".repeat(64);

const tmpdir = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

// ---------- setChatPick ----------

test("setChatPick writes the entry /model and /effort write, and clears it the same way", async (t) => {
  const agentDir = await tmpdir("chat-pick-");
  t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
  const file = path.join(agentDir, "chat-settings.json");
  await fs.writeFile(file, JSON.stringify({ [CHANNEL]: { workspace: ["/w"] } }));

  assert.deepEqual(await setChatPick(agentDir, CHANNEL, { model: "opus", effort: "high" }, { defaultTarget: "claude" }), {
    workspace: ["/w"],
    model: "opus",
    effort: "high",
  });
  // `/model` (no argument) reads what the composer saved: one store.
  const replies = [];
  const owner = "b".repeat(64);
  const agent = "c".repeat(64);
  const ask = (content) =>
    runCommand({
      events: [{ id: "e".repeat(64), pubkey: owner, content, tags: [] }],
      ownerPubkey: owner,
      agentPubkey: agent,
      key: CHANNEL,
      agentDir,
      reply: async (text) => replies.push(text),
    });
  await ask("/model");
  await ask("/effort");
  assert.deepEqual(replies, ["Model: opus", "Effort: high"]);
  // …and `/model sonnet` changes what the composer reads back.
  await ask("/model sonnet");
  assert.equal((await readChatSettings(agentDir))[CHANNEL].model, "sonnet");

  // Absent fields are left alone; "default", "" and null clear.
  await setChatPick(agentDir, CHANNEL, { effort: "low" }, { defaultTarget: "claude" });
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], { workspace: ["/w"], model: "sonnet", effort: "low" });
  await setChatPick(agentDir, CHANNEL, { model: "default", effort: null }, { defaultTarget: "claude" });
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], { workspace: ["/w"] });
  await setChatPick(agentDir, CHANNEL, { model: "" }, { defaultTarget: "claude" });
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], { workspace: ["/w"] });

  // A thread's pick is its own entry; it inherits the channel's until then.
  await setChatPick(agentDir, `${CHANNEL}_${ROOT}`, { model: "haiku" }, { defaultTarget: "claude" });
  const all = await readChatSettings(agentDir);
  assert.deepEqual(all[`${CHANNEL}_${ROOT}`], { model: "haiku" });
  assert.deepEqual(all[CHANNEL], { workspace: ["/w"] });
});

test("setChatPick moves the chat to another runtime as /runtime does, keeping the model picked with it", async (t) => {
  const agentDir = await tmpdir("chat-pick-rt-");
  t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(agentDir, "chat-settings.json"), JSON.stringify({ [CHANNEL]: { model: "opus", effort: "high" } }));

  const entry = await setChatPick(
    agentDir,
    CHANNEL,
    { runtime: "hermes:work", model: "go:flash", effort: "medium" },
    { defaultTarget: "claude", now: 5 },
  );
  assert.deepEqual(entry, { runtime: "hermes", profile: "work", model: "go:flash", effort: "medium", handoff: { from: "claude", at: 5 } });

  // The same runtime again is no move: no new handoff, the model just changes.
  await setChatPick(agentDir, CHANNEL, { runtime: "hermes:work", model: "go:pro" }, { defaultTarget: "claude", now: 9 });
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], {
    runtime: "hermes",
    profile: "work",
    model: "go:pro",
    effort: "medium",
    handoff: { from: "claude", at: 5 },
  });

  // "default" goes back to the agent's own runtime; the old runtime's model and effort go.
  const back = await setChatPick(agentDir, CHANNEL, { runtime: "default" }, { defaultTarget: "claude", now: 11 });
  assert.deepEqual(back, { handoff: { from: "hermes:work", at: 11 } });

  await assert.rejects(setChatPick(agentDir, CHANNEL, { runtime: "nope" }, { defaultTarget: "claude" }), /Unknown runtime/);
});

test("setChatPick: a worker chat keeps its runtime, but its model may change", async (t) => {
  const agentDir = await tmpdir("chat-pick-worker-");
  t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(agentDir, "chat-settings.json"), JSON.stringify({ [CHANNEL]: { noOrchestrate: true } }));
  await assert.rejects(
    setChatPick(agentDir, CHANNEL, { runtime: "hermes", model: "x" }, { defaultTarget: "claude" }),
    /Worker chats cannot switch runtimes/,
  );
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], { noOrchestrate: true }, "nothing written");
  await setChatPick(agentDir, CHANNEL, { runtime: "claude", model: "opus" }, { defaultTarget: "claude" });
  assert.deepEqual((await readChatSettings(agentDir))[CHANNEL], { noOrchestrate: true, model: "opus" });
});

test("forComposer names the chat's saved picks apart from the runtime default", () => {
  const efforts = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
  const active = {
    target: "claude",
    current: "default",
    models: [
      { id: "default", label: "Default", efforts },
      { id: "opus", label: "Opus", efforts },
    ],
  };
  const chat = (model, effort) => ({ runtime: "claude", profile: "", target: "claude", model, effort });
  assert.deepEqual(forComposer({ active, currentRuntime: "claude", chat: chat("opus", "high") }).saved, { model: "opus", effort: "high" });
  assert.deepEqual(forComposer({ active, currentRuntime: "claude", chat: chat("", "low") }).saved, { effort: "low" });
  // Nothing saved: no `saved`, so the composer shows the default as unpicked.
  assert.equal(forComposer({ active, currentRuntime: "claude", chat: chat("", "") }).saved, undefined);
  assert.equal(forComposer({ active, currentRuntime: "claude" }).saved, undefined);
  // A preview of another runtime shows none of this chat's picks.
  assert.equal(forComposer({ active, currentRuntime: "hermes", chat: { ...chat("opus", "high"), target: "hermes" } }).saved, undefined);
});

test("forComposer never shows a saved model the chat's runtime doesn't offer", () => {
  const efforts = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
  // A Claude Code chat whose saved model is a Hermes one (saved before the
  // agent moved from Hermes to Claude Code; owner report 2026-12-08).
  const active = {
    target: "claude",
    current: "opus",
    models: [
      { id: "opus", label: "Opus 5.5", efforts, effort: "high" },
      { id: "sonnet", label: "Sonnet 5.5", efforts },
    ],
  };
  const chat = { runtime: "claude", profile: "", target: "claude", model: "opencode-go:deepseek-v4.1-flash", effort: "" };
  const out = forComposer({ active, currentRuntime: "claude", chat });
  assert.equal(out.current, "opus", "the runtime's own model stays current");
  assert.ok(!out.models.some((m) => m.id === chat.model), "not added to the list");
  assert.equal(out.saved, undefined, "not reported as the chat's pick");
  assert.deepEqual(out.stale, { model: "opencode-go:deepseek-v4.1-flash" });
  // An effort the current model doesn't offer is stale too.
  const effortOut = forComposer({ active, currentRuntime: "claude", chat: { ...chat, model: "", effort: "xhigh" } });
  assert.deepEqual(effortOut.stale, { effort: "xhigh" });
  assert.equal(effortOut.models.find((m) => m.id === "opus").effort, "high");
  // A valid pick: nothing stale.
  assert.equal(forComposer({ active, currentRuntime: "claude", chat: { ...chat, model: "sonnet" } }).stale, undefined);
  // A runtime that lists no models is taken at its word.
  assert.equal(forComposer({ active: { target: "claude", current: "", models: [] }, currentRuntime: "claude", chat }).current, chat.model);
});

test("dropInheritedPicks: an agent's runtime change clears the old runtime's picks in chats that follow it", async (t) => {
  const agentDir = await tmpdir("chat-pick-agent-runtime-");
  t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
  const OTHER = "22222222-2222-4333-8444-555555555555";
  const THREAD = `${CHANNEL}_${"a".repeat(64)}`;
  const OWN_THREAD = `${OTHER}_${"b".repeat(64)}`;
  await fs.writeFile(path.join(agentDir, "chat-settings.json"), JSON.stringify({
    [CHANNEL]: { model: "opencode-go:deepseek-v4.1-flash", effort: "high" },
    [THREAD]: { effort: "low" },
    [OTHER]: { runtime: "hermes", profile: "work", model: "go:flash" },
    [OWN_THREAD]: { runtime: "codex", model: "gpt-5" },
    "33333333-2222-4333-8444-555555555555": { runtime: "claude", model: "opus" },
    "44444444-2222-4333-8444-555555555555": { handoff: { from: "claude", at: 1 }, model: "x" },
  }));
  const changed = await dropInheritedPicks(agentDir, "hermes", "claude");
  assert.deepEqual(changed.sort(), [CHANNEL, THREAD, "44444444-2222-4333-8444-555555555555"].sort());
  const after = await readChatSettings(agentDir);
  assert.equal(after[CHANNEL], undefined, "an entry left empty goes");
  assert.equal(after[THREAD], undefined);
  assert.deepEqual(after[OTHER], { runtime: "hermes", profile: "work", model: "go:flash" }, "names its own runtime: kept");
  assert.deepEqual(after[OWN_THREAD], { runtime: "codex", model: "gpt-5" });
  assert.deepEqual(after["33333333-2222-4333-8444-555555555555"], { runtime: "claude", model: "opus" });
  assert.deepEqual(after["44444444-2222-4333-8444-555555555555"], { handoff: { from: "claude", at: 1 } });
  assert.deepEqual(await dropInheritedPicks(agentDir, "claude", "claude"), [], "no move: nothing");
});

// ---------- buzz-host end to end ----------

function keypair() {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
}

function attest(owner, agentPubkey) {
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${agentPubkey}:`));
  return ["auth", owner.pubkey, "", bytesToHex(schnorr.sign(digest, hexToBytes(owner.secret)))];
}

async function writeAgent(dataDir, owner, meta) {
  const agent = keypair();
  const dir = path.join(dataDir, agent.pubkey);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${agent.secret}\n`);
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({ pubkey: agent.pubkey, name: "Pick", community: "ws://127.0.0.1:9", owner: owner.pubkey, ...meta }),
  );
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(attest(owner, agent.pubkey)));
  return agent;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(check, { timeoutMs = 20_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function frame(payload) {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, len >> 8, len & 255]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, masked]);
}

/** One WebSocket to buzz-host: `call(method, params)` resolves its result or rejects its error. */
async function connect(port, headers = {}) {
  const { socket, head } = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    req.on("upgrade", (_res, s, h) => resolve({ socket: s, head: h }));
    req.on("response", (res) => reject(new Error(`upgrade refused (${res.statusCode})`)));
    req.on("error", reject);
    req.end();
  });
  const waiting = new Map();
  let buffer = Buffer.from(head ?? []);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + len) return;
      const opcode = buffer[0] & 0x0f;
      const payload = buffer.subarray(offset, offset + len);
      buffer = buffer.subarray(offset + len);
      if (opcode !== 1) continue;
      const message = JSON.parse(payload.toString("utf8"));
      const pending = waiting.get(message.id);
      if (!pending) continue;
      waiting.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    }
  });
  let next = 1;
  return {
    call(method, params = {}) {
      const id = next++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        socket.write(frame(Buffer.from(JSON.stringify({ id, method, params }))));
      });
    },
    close: () => socket.destroy(),
  };
}

test("buzz-host chat.settings.set: owners only, writes the agent's chat settings, session.state reads them back", { timeout: 90_000 }, async (t) => {
  // Runs last-added-first: close the sockets, stop buzz-host, then delete its HOME.
  const defer = cleanup(t);
  const home = await tmpdir("chat-pick-home-");
  defer(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const run = await tmpdir("chat-pick-run-");
  defer(() => fs.rm(run, { recursive: true, force: true, maxRetries: 3 }));
  await fs.chmod(run, 0o700);
  const port = await freePort();
  const guestPort = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false }),
  );
  const data = path.join(home, ".local/share/buzz-host/agents");
  const owner = keypair();
  const friend = keypair();
  const stranger = keypair();
  const mine = await writeAgent(data, owner, { activated: false, runtime: "claude", runner: "host" });
  // A guest's agent is sandboxed: its chat settings live in its container's agent dir.
  const friends = await writeAgent(data, friend, { activated: false, runtime: "claude", runner: "docker" });
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const friendToken = (await tokens.create({ label: "friend", ownerPubkey: friend.pubkey, allowedRuntimes: ["claude"] })).token;
  const strangerToken = (await tokens.create({ label: "stranger", ownerPubkey: stranger.pubkey })).token;

  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  defer(() => stopChild(child));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  await until(() => output.includes(`guest listening on 127.0.0.1:${guestPort}`) || child.exitCode !== null, {
    what: "buzz-host to listen",
  });
  assert.equal(child.exitCode, null, output);

  const admin = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
  const asFriend = await connect(guestPort);
  const asStranger = await connect(guestPort);
  defer(() => [admin, asFriend, asStranger].forEach((c) => c.close()));
  await asFriend.call("auth", { token: friendToken });
  await asStranger.call("auth", { token: strangerToken });

  // The owner (admin) saves a pick: the agent's own chat-settings.json, the
  // `/model` entry for the conversation (channel or thread).
  const reply = await admin.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, model: "opus", effort: "high" });
  assert.equal(reply.chat.model, "opus");
  assert.equal(reply.chat.effort, "high");
  assert.equal(reply.chat.target, "claude");
  assert.deepEqual((await readChatSettings(path.join(data, mine.pubkey)))[CHANNEL], { model: "opus", effort: "high" });
  await admin.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, threadRootId: ROOT, model: "haiku" });
  assert.deepEqual((await readChatSettings(path.join(data, mine.pubkey)))[`${CHANNEL}_${ROOT}`], { model: "haiku" });
  // session.state reads it back, as the plugin's catalog refresh does.
  const state = await admin.call("session.state", { pubkey: mine.pubkey, channelId: CHANNEL, threadRootId: ROOT });
  assert.equal(state.chat.model, "haiku");
  assert.equal(state.chat.effort, "high", "a thread inherits its channel's effort");
  // Clearing goes back to what the chat inherits.
  await admin.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, model: "default", effort: null });
  assert.equal((await readChatSettings(path.join(data, mine.pubkey)))[CHANNEL], undefined);

  // Bad input is refused before anything is written.
  for (const [params, error] of [
    [{ channelId: "not-a-channel", model: "opus" }, /Invalid channel id/],
    [{ channelId: CHANNEL, threadRootId: "x", model: "opus" }, /Invalid thread root/],
    [{ channelId: CHANNEL }, /Nothing to set/],
    [{ channelId: CHANNEL, model: "bad model!" }, /Invalid model/],
    [{ channelId: CHANNEL, model: "codex::gpt-5" }, /Invalid model/],
    [{ channelId: CHANNEL, effort: "HIGH!" }, /Invalid effort/],
    [{ channelId: CHANNEL, runtime: "gpt" }, /Unknown runtime/],
  ])
    await assert.rejects(admin.call("chat.settings.set", { pubkey: mine.pubkey, ...params }), error, JSON.stringify(params));

  // Another owner's guest can't see, let alone set, this owner's chat.
  await assert.rejects(
    asStranger.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, model: "opus" }),
    /Agent not found on this host/,
  );
  await assert.rejects(
    asStranger.call("chat.settings.set", { pubkey: friends.pubkey, channelId: CHANNEL, model: "opus" }),
    /Agent not found on this host/,
  );
  // The guest who owns an agent sets its picks, in its sandbox's agent dir…
  await asFriend.call("chat.settings.set", { pubkey: friends.pubkey, channelId: CHANNEL, model: "sonnet" });
  const sandboxDir = path.join(run, "buzz-host", "sandbox", friends.pubkey.slice(0, 16), "agent");
  assert.deepEqual((await readChatSettings(sandboxDir))[CHANNEL], { model: "sonnet" });
  assert.equal((await readChatSettings(path.join(data, friends.pubkey)))[CHANNEL], undefined, "not the host-side dir");
  // …but only on its token's runtimes, and never a host Hermes profile.
  await assert.rejects(
    asFriend.call("chat.settings.set", { pubkey: friends.pubkey, channelId: CHANNEL, runtime: "hermes" }),
    /not enabled for this guest token/,
  );
  await assert.rejects(
    asFriend.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, model: "opus" }),
    /Agent not found on this host/,
    "a guest never sets the owner's own agents' chats",
  );

  // Buzz's Stop (`interrupt`), over the same host: `turnId` names the turn to stop.
  const stop = (extra, by = admin) => by.call("interrupt", { pubkey: mine.pubkey, channelId: CHANNEL, ...extra });
  const changed = { cancelled: false, stopped: false, reason: "turn-changed" };
  assert.deepEqual(await stop({}), { cancelled: false }, "no runner");
  assert.deepEqual(await stop({ turnId: "t1" }), changed, "no runner, so no such turn");
  const pool = new SessionPool({ driverFactory: async () => createMockDriver({ script: [{ delayMs: 2_000 }, { delayMs: 2_000 }] }), promptBuilder: async (b) => b.prompt });
  const sock = path.join(run, "buzz-host", `${mine.pubkey.slice(0, 16)}.d`, "1.sock");
  const runner = await serveControl({ pool, controlDir: "", sockPath: sock });
  defer(async () => { await pool.close(); await runner.close(); });
  const start = async (turnId) => {
    void pool.runTurn({ kind: "channel", channelId: CHANNEL, key: CHANNEL }, { prompt: "go" }, { turnId });
    await until(() => pool.scopes.get(CHANNEL)?.active?.turnId === turnId, { what: turnId });
  };
  await start("t1");
  assert.deepEqual(await stop({ turnId: "t0" }), changed);
  await assert.rejects(stop({ turnId: "t1" }, asStranger), /Agent not found on this host/);
  for (const turnId of ["", 7, "x".repeat(257)]) await assert.rejects(stop({ turnId }), /Invalid turn id/);
  assert.equal(pool.getState(CHANNEL).state, "active", "still running");
  assert.deepEqual(await stop({ turnId: "t1" }), { cancelled: true, stopped: true });
  await start("t2");
  assert.deepEqual(await stop({}), { cancelled: true }, "an app that sends no id gets the answer it always got");
});
