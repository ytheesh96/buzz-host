// Custom runtimes end to end through buzz-host: who sees them (`hello`,
// `runtimes.list`, the composer catalog), who may pick them (owner's host
// agents only), the Settings guard for apps that can't list them, and that no
// secret value ever leaves the host in an answer.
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
import { readChatSettings } from "./runner/session/chat-settings.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "runner", "drivers", "acp", "testing", "fake-acp.mjs");
const CHANNEL = "11111111-2222-4333-8444-555555555555";
const SECRET = "sk-rpc-test-secret-value-987654";
const tmpdir = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));
// Every RPC answers in milliseconds; a stuck one fails the test naming it instead of waiting out the test timeout.
const CALL_TIMEOUT_MS = 15_000;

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
    req.setTimeout(CALL_TIMEOUT_MS, () => req.destroy(new Error(`WebSocket upgrade on port ${port} timed out`)));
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
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    }
  });
  let next = 1;
  return {
    call(method, params = {}) {
      const id = next++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method} got no answer within ${CALL_TIMEOUT_MS} ms`));
        }, CALL_TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer });
        socket.write(frame(Buffer.from(JSON.stringify({ id, method, params }))));
      });
    },
    close() {
      for (const pending of waiting.values()) clearTimeout(pending.timer);
      waiting.clear();
      socket.destroy();
    },
  };
}

test("buzz-host: custom runtimes are listed for the owner only, picked only for owner host agents, never leak secrets", { timeout: 60_000 }, async (t) => {
  // Runs last-added-first: close the sockets, stop buzz-host, then delete its HOME.
  const defer = cleanup(t);
  const home = await tmpdir("custom-rt-home-");
  defer(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const run = await tmpdir("custom-rt-run-");
  defer(() => fs.rm(run, { recursive: true, force: true, maxRetries: 3 }));
  await fs.chmod(run, 0o700);
  const port = await freePort();
  const guestPort = await freePort();
  const cfg = path.join(home, ".config/buzz-host");
  await fs.mkdir(cfg, { recursive: true, mode: 0o700 });
  await fs.chmod(cfg, 0o700);
  await fs.writeFile(path.join(cfg, "config.json"), JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false }));
  // The fake adapter as a registered CLI, offering two models.
  const bin = path.join(home, "bin");
  await fs.mkdir(bin, { mode: 0o700 });
  const cli = path.join(bin, "fake-cli");
  await fs.writeFile(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
  await fs.writeFile(
    path.join(cfg, "runtimes.json"),
    JSON.stringify({ version: 1, runtimes: { fake: { title: "Fake CLI", command: cli, args: ["acp"], env: { FAKE_PLAIN: "plain-value" }, enabled: true } } }),
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(cfg, "runtime-secrets.json"), JSON.stringify({ version: 1, runtimes: { fake: { FAKE_SECRET: SECRET } } }), { mode: 0o600 });

  const data = path.join(home, ".local/share/buzz-host/agents");
  const owner = keypair();
  const friend = keypair();
  const mine = await writeAgent(data, owner, { activated: false, runtime: "claude", runner: "host" });
  const onCustom = await writeAgent(data, owner, { activated: false, runtime: "custom:fake", model: "m-free", runner: "host" });
  const boxed = await writeAgent(data, owner, { activated: false, runtime: "claude", runner: "docker" });
  const friends = await writeAgent(data, friend, { activated: false, runtime: "claude", runner: "docker" });
  // A host-runner agent the admin made for the guest (its owner pubkey is bound to the guest token): the guest's.
  const givenToFriend = await writeAgent(data, friend, { activated: false, runtime: "claude", runner: "host" });
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const friendToken = (await tokens.create({ label: "friend", ownerPubkey: friend.pubkey, allowedRuntimes: ["claude"] })).token;

  const script = { configOptions: [{ id: "model", category: "model", type: "select", currentValue: "m-a", options: [{ value: "m-a", name: "A" }, { value: "m-free", name: "Free" }] }] };
  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: process.env.TMPDIR ?? "/tmp", FAKE_ACP_SCRIPT: JSON.stringify(script) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  defer(() => stopChild(child));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  await until(() => output.includes(`guest listening on 127.0.0.1:${guestPort}`) || child.exitCode !== null, { what: "buzz-host to listen" });
  assert.equal(child.exitCode, null, output);

  const admin = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
  defer(() => admin.close());
  const asFriend = await connect(guestPort);
  defer(() => asFriend.close());
  await asFriend.call("auth", { token: friendToken });
  const answers = [];
  const call = async (who, method, params) => {
    const result = await who.call(method, params);
    answers.push(JSON.stringify(result));
    return result;
  };

  // hello: the owner sees it (title, custom), a guest doesn't.
  const hello = await call(admin, "hello", {});
  const listed = hello.runtimes.find((r) => r.id === "custom:fake");
  assert.deepEqual({ ...listed, native: undefined }, { id: "custom:fake", title: "Fake CLI", available: true, custom: true, native: undefined });
  assert.deepEqual(hello.runtimes.slice(0, 3).map((r) => r.id), ["claude", "hermes", "antigravity"]);
  const guestHello = await call(asFriend, "hello", {});
  assert.equal(guestHello.runtimes.some((r) => r.custom || r.id.startsWith("custom:")), false);

  // hello names this machine's iroh node id only while iroh-addr.json exists
  // (apps pin a private route only to the node the TLS-checked hello names).
  assert.equal("irohNodeId" in hello, false);
  assert.equal("irohNodeId" in guestHello, false);
  const nodeId = "cd".repeat(32);
  await fs.writeFile(path.join(run, "buzz-host", "iroh-addr.json"), JSON.stringify({ nodeId: nodeId.toUpperCase(), endpointAddr: "eyJpZCI6ImNkIn0" }));
  assert.equal((await asFriend.call("hello", {})).irohNodeId, nodeId);
  assert.equal((await admin.call("hello", {})).irohNodeId, nodeId);
  await fs.writeFile(path.join(run, "buzz-host", "iroh-addr.json"), JSON.stringify({ nodeId: "not-a-node", endpointAddr: "x" }));
  assert.equal("irohNodeId" in (await admin.call("hello", {})), false);
  await fs.rm(path.join(run, "buzz-host", "iroh-addr.json"));

  // runtimes.list: admin only; names of env and secrets, never values.
  const list = await call(admin, "runtimes.list", {});
  assert.equal(list.runtimes.length, 1);
  assert.deepEqual(list.runtimes[0].secretNames, ["FAKE_SECRET"]);
  assert.deepEqual(list.runtimes[0].envNames, ["FAKE_PLAIN"]);
  assert.equal(list.runtimes[0].available, true);
  await assert.rejects(asFriend.call("runtimes.list", {}), /not permitted for guest accounts/);

  // A chat moves to it (the composer's pick); the catalog lists it with the CLI's own models.
  const picked = await call(admin, "chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, runtime: "custom:fake" });
  assert.equal(picked.chat.target, "custom:fake");
  assert.equal((await readChatSettings(path.join(data, mine.pubkey)))[CHANNEL].runtime, "custom:fake");
  const catalog = await call(admin, "catalog", { pubkey: mine.pubkey, channelId: CHANNEL });
  assert.ok(catalog.runtimes.some((r) => r.id === "custom:fake" && r.label === "Fake CLI"), JSON.stringify(catalog.runtimes));
  assert.equal(catalog.currentRuntime, "custom:fake");
  assert.deepEqual(catalog.models.map((m) => m.id).sort(), ["m-a", "m-free"]);
  await assert.rejects(admin.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, runtime: "custom:nope" }), /no custom runtime "nope"/);

  // Never for a sandboxed agent, even the owner's, nor a guest's.
  await assert.rejects(admin.call("chat.settings.set", { pubkey: boxed.pubkey, channelId: CHANNEL, runtime: "custom:fake" }), /only for the host owner's own agents/);
  await assert.rejects(asFriend.call("chat.settings.set", { pubkey: friends.pubkey, channelId: CHANNEL, runtime: "custom:fake" }), /only for the host owner's own agents|not enabled for this guest token/);
  await assert.rejects(admin.call("chat.settings.set", { pubkey: givenToFriend.pubkey, channelId: CHANNEL, runtime: "custom:fake" }), /only for the host owner's own agents/);
  await assert.rejects(admin.call("settings.set", { pubkey: givenToFriend.pubkey, runtime: "custom:fake", customRuntimes: true }), /only the host owner's own agents/);
  // (Its catalog probes Claude Code: a machine without it answers that instead, which lists nothing either.)
  const boxedCatalog = await call(admin, "catalog", { pubkey: boxed.pubkey }).catch((error) => {
    if (/isn't installed on this host/.test(error.message)) return {};
    throw error;
  });
  assert.equal(boxedCatalog.runtimes?.some((r) => r.id.startsWith("custom:")) ?? false, false);
  await assert.rejects(admin.call("settings.set", { pubkey: boxed.pubkey, runtime: "custom:fake", runner: "docker" }), /runs only on the host runner/);

  // Settings: an app that can't list custom runtimes (no customRuntimes flag) keeps the agent on it:
  // a save without a runtime applies, a save naming another runtime is refused with why.
  await call(admin, "settings.set", { pubkey: onCustom.pubkey, concurrency: 2 });
  let settings = await call(admin, "settings.get", { pubkey: onCustom.pubkey });
  assert.equal(settings.runtime, "custom:fake");
  assert.equal(settings.model, "m-free");
  assert.equal(settings.concurrency, 2);
  await assert.rejects(admin.call("settings.set", { pubkey: onCustom.pubkey, runtime: "claude", model: "" }), /custom runtime this version of Buzz can't show/);
  settings = await call(admin, "settings.get", { pubkey: onCustom.pubkey });
  assert.equal(settings.runtime, "custom:fake");
  assert.equal(settings.model, "m-free");
  // …and moves when an app that lists custom runtimes says so.
  await call(admin, "settings.set", { pubkey: onCustom.pubkey, runtime: "claude", model: "", customRuntimes: true });
  settings = await call(admin, "settings.get", { pubkey: onCustom.pubkey });
  assert.equal(settings.runtime, "claude");
  await call(admin, "settings.set", { pubkey: onCustom.pubkey, runtime: "custom:fake", model: "", customRuntimes: true });
  assert.equal((await call(admin, "settings.get", { pubkey: onCustom.pubkey })).runtime, "custom:fake");
  // models for the custom runtime, from the CLI itself.
  const models = await call(admin, "models", { runtime: "custom:fake" });
  assert.ok(JSON.stringify(models).includes("m-free"), JSON.stringify(models));
  await assert.rejects(asFriend.call("models", { runtime: "custom:fake" }), /not enabled for this guest token|Unknown runtime|no custom runtime/);

  // No answer carries a secret (or plain env) value.
  for (const text of answers) {
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes("plain-value"), false);
  }
  assert.equal(output.includes(SECRET), false, "nor buzz-host's log");
});
