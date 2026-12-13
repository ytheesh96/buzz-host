// Server push (host-events.mjs): events.subscribe, what each change sends and
// to whom. Unit tests for createHostEvents, then buzz-host end to end.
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
import { createHostEvents, emitForMethod, HOST_EVENT_TOPICS } from "./host-events.mjs";
import { createRuntimeTimersHost } from "./runtime-timers-host.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHANNEL = "11111111-2222-4333-8444-555555555555";
const A = "a".repeat(64);
const B = "b".repeat(64);

const tmpdir = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A subscriber's socket: the frames buzz-host sent it, parsed. */
function inbox() {
  const got = [];
  return { got, send: (text) => got.push(JSON.parse(text)), changes: () => got.filter((m) => m.event === "host.changed").map((m) => m.data) };
}

// ---------- createHostEvents ----------

test("subscribers get one host.changed per change, only for their topics and the agents they can see", async (t) => {
  const events = createHostEvents({
    canSee: (session, pubkey) => session.role === "admin" || session.owns === pubkey,
    coalesceMs: 5,
  });
  t.after(() => events.close());
  const admin = { role: "admin" };
  const guest = { role: "guest", owns: B };
  const owner = inbox();
  const friend = inbox();
  assert.deepEqual(events.subscribe(admin, owner.send).topics, [...HOST_EVENT_TOPICS]);
  assert.deepEqual(events.subscribe(guest, friend.send, { topics: ["agents", "nonsense"] }).topics, ["agents"]);

  // Three saves in a row are one event.
  events.emit("agents", A);
  events.emit("agents", A);
  events.emit("agents", A);
  events.emit("agents", B);
  events.emit("attention", B);
  events.emit("agents"); // host-wide: the owner's only
  events.emit("bogus", A); // not a topic: dropped
  await tick(30);
  assert.deepEqual(owner.changes(), [
    { topic: "agents", pubkey: A },
    { topic: "agents", pubkey: B },
    { topic: "attention", pubkey: B },
    { topic: "agents" },
  ]);
  assert.deepEqual(friend.changes(), [{ topic: "agents", pubkey: B }], "the guest sees its own agent, on its topics");

  // After unsubscribing (or the socket closing) nothing more arrives.
  events.unsubscribe(guest);
  events.emit("agents", B);
  await tick(30);
  assert.equal(friend.changes().length, 1);
  assert.equal(owner.changes().length, 5);
  assert.throws(() => events.subscribe(admin, null), /cannot receive events/);
  assert.throws(() => events.subscribe(admin, owner.send, { topics: "agents" }), /list of topic names/);
});

test("the watch runs only while someone is subscribed, and reports what changed since its last look", async (t) => {
  let prints = new Map([[A, "1"], [B, "1"]]);
  let reads = 0;
  const events = createHostEvents({
    canSee: () => true,
    coalesceMs: 1,
    heartbeatMs: 15,
    sources: [{ topic: "agents", everyMs: 10, read: async () => (reads++, new Map(prints)) }],
  });
  t.after(() => events.close());
  await tick(40);
  assert.equal(reads, 0, "no subscriber, no watch");

  const owner = inbox();
  const session = { role: "admin" };
  events.subscribe(session, owner.send);
  await tick(30);
  assert.ok(reads >= 2);
  assert.deepEqual(owner.changes(), [], "the first look is the baseline");
  prints = new Map([[A, "2"]]); // A changed, B was removed
  await tick(40);
  assert.deepEqual(
    owner.changes().sort((x, y) => x.pubkey.localeCompare(y.pubkey)),
    [
      { topic: "agents", pubkey: A },
      { topic: "agents", pubkey: B },
    ],
  );
  assert.ok(owner.got.some((m) => m.event === "host.ping" && typeof m.data.at === "number"), "heartbeat while subscribed");

  events.unsubscribe(session);
  const before = reads;
  await tick(40);
  assert.equal(reads, before, "the watch stops with the last subscriber");
});

test("emitForMethod: a successful write announces the topics it changes", () => {
  const sent = [];
  const events = { emit: (topic, pubkey) => sent.push([topic, pubkey]) };
  emitForMethod(events, "settings.set", { pubkey: A });
  emitForMethod(events, "provision", {}, { pubkey: B });
  emitForMethod(events, "attention.set", { pubkey: A });
  emitForMethod(events, "list", {}); // a read: nothing
  emitForMethod(events, "timers.cancel", { pubkey: "not-hex" });
  assert.deepEqual(sent, [
    ["agents", A],
    ["agents", B],
    ["agents", A],
    ["attention", A],
    ["timers", undefined],
  ]);
});

test("the runner's timer reports announce a change only when the list changed", async () => {
  const changed = [];
  const host = createRuntimeTimersHost({ onChange: (pubkey) => changed.push(pubkey) });
  const timer = { id: "t1", kind: "wakeup", scopeKey: "chat", sessionId: "s1", prompt: "check", nextFireAt: 1 };
  await host.call(A, "x", { timers: [timer] });
  await host.call(A, "x", { timers: [timer] });
  assert.deepEqual(changed, [A], "the same list again is no change");
  host.forget(A, { scopeKey: "chat", sessionId: "s1", id: "nope" });
  assert.deepEqual(changed, [A]);
  host.forget(A, { scopeKey: "chat", sessionId: "s1", id: "t1" });
  assert.deepEqual(changed, [A, A]);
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
  const events = [];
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
      if (message.event) {
        events.push(message);
        continue;
      }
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
    events,
    close: () => socket.destroy(),
  };
}


test("buzz-host events.subscribe: the owner and a guest each hear about the changes they can see", { timeout: 90_000 }, async (t) => {
  const defer = cleanup(t);
  const home = await tmpdir("host-events-home-");
  defer(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const run = await tmpdir("host-events-run-");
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
  const mine = await writeAgent(data, owner, { activated: false, runtime: "claude", runner: "host" });
  const friends = await writeAgent(data, friend, { activated: false, runtime: "claude", runner: "docker" });
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const friendToken = (await tokens.create({ label: "friend", ownerPubkey: friend.pubkey, allowedRuntimes: ["claude"] })).token;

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
  const oldApp = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
  defer(() => [admin, asFriend, oldApp].forEach((c) => c.close()));
  await asFriend.call("auth", { token: friendToken });

  // hello says the host can push, so the app stops polling.
  assert.equal((await admin.call("hello")).capabilities.events, 1);
  const sub = await admin.call("events.subscribe");
  assert.equal(sub.version, 1);
  assert.ok(sub.topics.includes("agents") && sub.heartbeatMs > 0);
  await asFriend.call("events.subscribe", { topics: ["agents", "recovery"] });

  const changes = (c) => c.events.filter((m) => m.event === "host.changed").map((m) => m.data);
  const heard = (c, topic, pubkey) => changes(c).some((d) => d.topic === topic && d.pubkey === pubkey);

  // A write through the RPC: announced at once, to whoever may see that agent.
  await admin.call("chat.settings.set", { pubkey: mine.pubkey, channelId: CHANNEL, model: "opus" });
  await until(() => heard(admin, "recovery", mine.pubkey), { what: "the owner's event" });
  await asFriend.call("chat.settings.set", { pubkey: friends.pubkey, channelId: CHANNEL, model: "sonnet" });
  await until(() => heard(asFriend, "recovery", friends.pubkey) && heard(admin, "recovery", friends.pubkey), {
    what: "the guest's event",
  });
  assert.ok(!heard(asFriend, "recovery", mine.pubkey), "a guest never hears about the owner's own agents");

  // A change no call announced (an edit on disk): the watch finds it.
  const file = path.join(data, mine.pubkey, "meta.json");
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), name: "Renamed" }));
  await until(() => heard(admin, "agents", mine.pubkey), { what: "the watch to see the rename", timeoutMs: 15_000 });
  assert.ok(!heard(asFriend, "agents", mine.pubkey));

  // A client that never subscribed (an older app) gets no frames it didn't ask for.
  assert.deepEqual(oldApp.events, []);
  // Unsubscribing stops the stream.
  assert.deepEqual((await admin.call("events.unsubscribe")).unsubscribed, true);
});
