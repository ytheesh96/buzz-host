// Regression tests for the PR #17 review (native runner core).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decrypt, encrypt, getConversationKey } from "../nip44.mjs";
import { buildTurns } from "./build-turns.test.mjs";
import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { createRunner, wakeOutcome, EXIT_CONFIG, EXIT_TRANSIENT } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { RelayClient, CHAT_KINDS, rateLimitRetryHintMs } from "./relay/client.mjs";
import { ChannelDirectory, METADATA_RETRY_MS } from "./relay/channels.mjs";
import { EventQueue, MAX_DELIVERED_IDS } from "./intake/queue.mjs";
import { SessionPool } from "./session/pool.mjs";
import { applyModelEffortToSession, picksOf } from "./session/picks.mjs";
import { readModelRestore } from "./session/chat-settings.mjs";
import { serveControl, MAX_CONTROL_LINE_BYTES } from "./session/control.mjs";
import { createActivityPublisher, OBSERVER_KIND } from "./activity/frames.mjs";

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.mjs");
const FAKE_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), "drivers", "claude", "testing", "fake-claude.mjs");
const AGENT_SK = "11".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "22".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const STRANGER_SK = "33".repeat(32);
const CHANNEL = "33333333-3333-4333-8333-333333333333";
const SOLO = "44444444-4444-4444-8444-444444444444";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, { timeoutMs = 3_000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(stepMs);
  }
  return false;
}
const exists = (file) => fs.stat(file).then(() => true, () => false);

/** In-memory stand-in for RelayClient used by createRunner. */
function stubRelay({ query = () => [] } = {}) {
  return {
    published: [],
    queries: [],
    observerFilters: [],
    async connect() {},
    async query(filter) { this.queries.push(filter); return query(filter); },
    subscribeChannel(id) { return `ch-${id}`; },
    subscribeDirectMessages() { return "dm"; },
    subscribeChannelMetadata() { return "meta"; },
    subscribeMemberships() { return "mem"; },
    subscribeObserverControl(filter) { this.observerFilters.push(filter); return "obs"; },
    closeSubscription() {},
    async publish(event) { this.published.push(event); return { accepted: true }; },
    async publishTyping() {},
    startPresence() {},
    async close() {},
  };
}

function runnerEnv(dir, extra = {}) {
  return {
    HOME: dir,
    BUZZ_HOST_HARNESS: "native",
    BUZZ_HOST_AGENT: AGENT_PK,
    BUZZ_ACP_AGENT_OWNER: OWNER_PK,
    BUZZ_PRIVATE_KEY: AGENT_SK,
    BUZZ_RELAY_URL: "wss://relay.local",
    BUZZ_HOST_AGENT_DIR: dir,
    BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
    BUZZ_ACP_NO_PRESENCE: "true",
    ...extra,
  };
}

async function makeRunner(t, { script = [], relay = stubRelay(), env = {}, options = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-review-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const driver = createMockDriver({ script });
  const done = [];
  const runner = await createRunner({
    env: runnerEnv(dir, env),
    relayClient: relay,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    control: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {} },
    ...options,
  });
  t.after(() => runner.stop());
  return { dir, driver, done, runner, relay };
}

function chat(sk, { channel = SOLO, content = "hi", tags, kind = 9, created_at } = {}) {
  return signEvent(sk, { kind, tags: tags ?? [["h", channel], ["p", AGENT_PK]], content, ...(created_at ? { created_at } : {}) });
}

const SOLO_INFO = { id: SOLO, name: "Solo", labels: ["buzz.solo"] };

// --- Blocker 1: best-effort telemetry/usage -------------------------------

test("telemetry: a relay whose publish rejects never fails the turn (real activity + usage publishers)", async (t) => {
  const relay = stubRelay();
  relay.publish = async () => { throw new Error("relay down"); };
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { runner, done } = await makeRunner(t, {
    relay,
    script: [{ text: "done anyway", usage: { input_tokens: 5, output_tokens: 1 }, onStart: (o) => o.onEvent?.({ type: "tool_start", id: "t1", title: "x" }) }],
  });
  await runner.handleEvent(chat(OWNER_SK), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  await tick(20);
  assert.equal(done[0].stopReason, "end_turn");
  assert.equal(done[0].finalText, "done anyway");
  assert.deepEqual(unhandled, []);
});

// --- Blocker 2: fresh/<key> markers ----------------------------------------

test("fresh marker: an ignored message leaves fresh/<key> in place; the next real turn consumes it", async (t) => {
  const { dir, runner, driver, done } = await makeRunner(t, { script: [{ text: "one" }, { text: "two" }] });
  const marker = path.join(dir, "fresh", SOLO);
  await runner.handleEvent(chat(OWNER_SK, { content: "first" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));

  await fs.mkdir(path.dirname(marker), { recursive: true });
  await fs.writeFile(marker, "");
  const ignored = await runner.handleEvent(chat(STRANGER_SK, { content: "not yours" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.equal(ignored.type, "ignore");
  await tick(30);
  assert.equal(await exists(marker), true, "an ignored message must not consume the marker");

  await runner.handleEvent(chat(OWNER_SK, { content: "second" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  const opens = driver.calls.filter((call) => call.method === "open");
  assert.equal(opens.length, 2, "the marker forces a new session for the turn that starts");
  assert.equal(await exists(marker), false);
});

test("queue: a fresh request survives batching, steer absorption, and an intervening wake", async () => {
  const queue = new EventQueue({ batchWindowMs: 5, maxConcurrent: 1 });
  const batches = [];
  const handler = async (batch) => { batches.push(batch); };
  await queue.enqueue("k", { id: "1".repeat(64) }, { handler, scope: { fresh: true } });
  await queue.enqueue("k", { id: "2".repeat(64) }, { handler });
  await until(() => batches.length === 1);
  assert.equal(batches[0].fresh, true);
  assert.equal(batches[0].events.length, 2);

  await queue.enqueue("k", { id: "3".repeat(64) }, { handler });
  await until(() => batches.length === 2);
  assert.equal(batches[1].fresh, undefined, "fresh is not sticky after it was delivered");

  // A wake that runs ahead of a queued fresh message neither takes nor drops the flag.
  let release;
  const blocker = async (batch) => { batches.push(batch); await new Promise((r) => { release = r; }); };
  await queue.enqueue("k", { id: "4".repeat(64) }, { handler: blocker });
  await until(() => batches.length === 3);
  await queue.enqueue("k", { id: "5".repeat(64) }, { handler, steer: false, fresh: true });
  const wake = queue.beginWake("k", "wake", async (batch) => { batches.push(batch); return "ok"; });
  release();
  await wake;
  await until(() => batches.length === 5);
  assert.equal(batches[3].wake, true);
  assert.equal(batches[3].fresh, undefined);
  assert.equal(batches[4].fresh, true);
});

// --- Blocker 3: subscribed/admitted kinds ----------------------------------

test("kinds: subscriptions match buzz-acp mention kinds; kind:7 is ignored and kind:40007 admitted end-to-end", async (t) => {
  assert.deepEqual(CHAT_KINDS, [9, 40003, 40007, 46010]);
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: null });
  client.subscribeChannel(CHANNEL, 100);
  client.subscribeDirectMessages(100);
  for (const sub of client.subscriptions.values()) {
    assert.ok(!sub.filter.kinds.includes(7), "never subscribe to reactions");
    assert.ok(sub.filter.kinds.includes(40007) && sub.filter.kinds.includes(40003));
    // Only reactions p-tagged to the agent in the channel: the picks of its options.
    for (const extra of sub.extraFilters ?? []) assert.deepEqual(extra, { kinds: [7], "#h": [CHANNEL], "#p": [AGENT_PK] });
  }

  const { runner, done } = await makeRunner(t, { script: [{ text: "reminded" }, { text: "edited" }] });
  const reaction = await runner.handleEvent(chat(OWNER_SK, { kind: 7, content: "+" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.equal(reaction.type, "ignore");
  // A reaction without a choice tag is no pick (admission.mjs choiceReaction).
  assert.equal(reaction.reason, "reaction");
  const reminder = await runner.handleEvent(chat(OWNER_SK, { kind: 40007, content: "reminder: ship" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.equal(reminder.type, "answer");
  assert.ok(await until(() => done.length === 1));
  const original = "f".repeat(64);
  const edit = await runner.handleEvent(chat(OWNER_SK, { kind: 40003, content: "fixed text", tags: [["h", SOLO], ["e", original], ["p", AGENT_PK]] }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.equal(edit.type, "answer", "a p-tagged edit is not dropped");
  assert.ok(await until(() => done.length === 2));
});

// --- Blocker 4: channel metadata after startup + DM classification ---------

test("channels: a channel joined after startup fetches kind:39000 (Solo label) before its first message is classified", async () => {
  const metaSubs = [];
  const queries = [];
  const relay = {
    async connect() {},
    async query(filter) {
      queries.push(filter);
      await tick(10);
      return [{ kind: 39000, tags: [["d", SOLO], ["name", "Worker"], ["t", "buzz.solo"]] }];
    },
    subscribeChannel(id) { return `ch-${id}`; },
    subscribeDirectMessages() { return "dm"; },
    subscribeChannelMetadata(ids) { metaSubs.push(ids); return `meta-${metaSubs.length}`; },
    subscribeMemberships() { return "mem"; },
    closeSubscription() {},
  };
  const seen = [];
  const dir = new ChannelDirectory({ relay, agentPubkey: AGENT_PK, onMessage: async (event, ctx) => seen.push(ctx) });
  await dir.start({ channelIds: [CHANNEL] });
  assert.deepEqual(metaSubs, [[CHANNEL]]);

  await dir.handleEvent({ kind: 39002, created_at: 1_700_000_000, tags: [["d", SOLO], ["p", AGENT_PK]] }, { type: "membership" });
  assert.deepEqual(metaSubs.at(-1), [SOLO], "a live metadata subscription is opened for the new channel");

  await dir.handleEvent({ id: "1".repeat(64), kind: 9, pubkey: OWNER_PK, tags: [["h", SOLO]], content: "hello" }, { channelId: SOLO });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].channelInfo.solo, true);
  assert.deepEqual(seen[0].channelInfo.labels, ["buzz.solo"]);
  assert.equal(queries.length, 1);

  // Cached: a second message does not refetch.
  await dir.handleEvent({ id: "2".repeat(64), kind: 9, pubkey: OWNER_PK, tags: [["h", SOLO]], content: "again" }, { channelId: SOLO });
  assert.equal(queries.length, 1);
});

test("channels: failed kind:39000 queries use a short negative cache, then retry", async () => {
  let now = 1_000;
  let queries = 0;
  const relay = {
    async query() {
      queries++;
      if (queries === 1) throw new Error("relay unavailable");
      return [{ kind: 39000, tags: [["d", CHANNEL], ["name", "Recovered"]] }];
    },
  };
  const dir = new ChannelDirectory({ relay, agentPubkey: AGENT_PK, clock: () => now, log: { warn() {} } });
  await dir.ensureChannelInfo(CHANNEL);
  await dir.ensureChannelInfo(CHANNEL);
  assert.equal(queries, 1, "the failure is not retried for every message");
  now += METADATA_RETRY_MS;
  const recovered = await dir.ensureChannelInfo(CHANNEL);
  assert.equal(queries, 2);
  assert.equal(recovered.name, "Recovered");
});

test("channels: an h-tagged event on the p-tag subscription is never classified as a DM", async () => {
  const relay = {
    async connect() {},
    async query() { return [{ kind: 39000, tags: [["d", CHANNEL], ["name", "Engineering"]] }]; },
    subscribeChannel() { return "ch"; }, subscribeDirectMessages() { return "dm"; },
    subscribeChannelMetadata() { return "meta"; }, subscribeMemberships() { return "mem"; }, closeSubscription() {},
  };
  const seen = [];
  const dir = new ChannelDirectory({ relay, agentPubkey: AGENT_PK, onMessage: async (event, ctx) => seen.push(ctx) });
  await dir.start({ channelIds: [] });
  await dir.handleEvent({ id: "1".repeat(64), kind: 9, pubkey: OWNER_PK, tags: [["h", CHANNEL], ["p", AGENT_PK]] }, { type: "dm", channelId: "" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].channelId, CHANNEL);
  assert.notEqual(seen[0].type, "dm");
  assert.notEqual(seen[0].channelInfo?.type, "dm");
  assert.equal(seen[0].channelInfo.name, "Engineering");
});

test("channels: a DM is known by the relay's `t dm` tag; a CLI-sent DM with no p-tag starts a DM-conversation turn (#44)", async (t) => {
  const DM = "55555555-5555-4555-8555-555555555555";
  // kind:39000 as the relay publishes it for `buzz dms open`: no `type` tag, the type is a `t` tag.
  const dmMeta = { kind: 39000, tags: [["d", DM], ["name", "DM"], ["private"], ["restricted"], ["hidden"], ["p", AGENT_PK], ["p", OWNER_PK], ["closed"], ["t", "dm"], ["P", OWNER_PK], ["join_role", "member"]] };
  const relay = stubRelay({ query: (filter) => (filter.kinds?.includes(39000) ? [dmMeta] : []) });
  const { runner, driver, done } = await makeRunner(t, { relay, script: [{ text: "pong" }, { text: "pong again" }] });
  assert.equal((await runner.channels.ensureChannelInfo(DM)).type, "dm");

  // `buzz messages send --channel <dm>` signs a kind:9 with only the `h` tag.
  await runner.channels.handleEvent(chat(OWNER_SK, { channel: DM, content: "ping from the CLI", tags: [["h", DM]] }), { channelId: DM });
  assert.ok(await until(() => done.length === 1), "the CLI DM reaches the agent");
  const prompt = driver.calls.find((c) => c.method === "prompt").blocks.join("\n");
  assert.match(prompt, /ping from the CLI/);
  assert.match(prompt, /Scope: dm/);
  assert.equal(runner.pool.scopes.has(DM), true, "one DM conversation, keyed by the channel");

  // The app's DM (p-tagged) joins the same conversation instead of opening a per-message thread scope.
  const app = chat(OWNER_SK, { channel: DM, content: "ping from the app", tags: [["h", DM], ["p", AGENT_PK]] });
  await runner.channels.handleEvent(app, { channelId: DM });
  assert.ok(await until(() => done.length === 2));
  assert.equal(runner.pool.scopes.has(`${DM}_${app.id}`), false);

  // Another sender's DM is still refused: DM hardening is unchanged.
  const decision = await runner.handleEvent(chat(STRANGER_SK, { channel: DM, content: "hi", tags: [["h", DM]] }), { channelId: DM, channelInfo: runner.channels.channelInfo(DM) });
  assert.equal(decision.reason, "dm-not-owner");
});

// --- Blocker 5: startup failures and exit codes ----------------------------

function runMain(env, args = [AGENT_PK], timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`runner hung after a failed start: ${stderr}`)); }, timeoutMs);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
  });
}

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("startup: an unreachable relay exits promptly with a non-78 code and removes its control socket", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rr-main-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const sock = path.join(dir, "ctl.sock");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    BUZZ_HOST_AGENT: AGENT_PK,
    BUZZ_ACP_AGENT_OWNER: OWNER_PK,
    BUZZ_PRIVATE_KEY: AGENT_SK,
    BUZZ_RELAY_URL: `ws://127.0.0.1:${await closedPort()}`,
    BUZZ_HOST_CONTROL_SOCK: sock,
  };
  const result = await runMain(env);
  assert.equal(result.signal, null);
  assert.equal(result.code, EXIT_TRANSIENT, result.stderr);
  assert.notEqual(result.code, EXIT_CONFIG);
  assert.equal(await exists(sock), false, "the control socket is closed and unlinked");
});

test("startup: unusable identity/config exits 78 so systemd stops restarting", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rr-main-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const result = await runMain({ PATH: process.env.PATH, HOME: dir, BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: "nope" });
  assert.equal(result.code, EXIT_CONFIG, result.stderr);
  assert.match(result.stderr, /BUZZ_PRIVATE_KEY/);
});

// --- Blocker 6: since watermark on reconnect -------------------------------

test("relay reconnect resumes each subscription from max(original since, newest seen - 5)", async () => {
  const sockets = [];
  class FakeWS {
    constructor() {
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => this.emit("open", {}));
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn); }
    emit(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(raw) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      if (frame[0] === "AUTH") this.emit("message", { data: JSON.stringify(["OK", frame[1].id, true, ""]) });
    }
    close() { this.emit("close", {}); }
  }
  const seen = [];
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: FakeWS, onEvent: (event) => seen.push(event.id), log: { warn() {} } });
  const quiet = client.subscribeChannel(SOLO, 900);
  const busy = client.subscribeChannel(CHANNEL, 1_000);
  const connected = client.connect();
  sockets[0].emit("message", { data: JSON.stringify(["AUTH", "challenge"]) });
  await connected;
  sockets[0].emit("message", { data: JSON.stringify(["EVENT", busy, { id: "1".repeat(64), created_at: 2_000 }]) });
  sockets[0].emit("message", { data: JSON.stringify(["EVENT", busy, { id: "2".repeat(64), created_at: 1_500 }]) });
  assert.equal(seen.length, 2);

  sockets[0].close();
  clearTimeout(client.retryTimer);
  client.retryTimer = null;
  const reconnected = client.connect();
  sockets[1].emit("message", { data: JSON.stringify(["AUTH", "challenge-2"]) });
  await reconnected;
  const reqs = new Map(sockets[1].sent.filter((frame) => frame[0] === "REQ").map((frame) => [frame[1], frame[2]]));
  assert.equal(reqs.get(busy).since, 1_995, "advanced to newest seen - 5");
  assert.equal(reqs.get(quiet).since, 900, "a subscription that saw nothing keeps its original since");
  await client.close();
});

test("a relay that stops answering is replaced; one that answers anything is kept", async () => {
  const sockets = [];
  const mode = { answerPresence: true, talks: false };
  class FakeWS {
    constructor() {
      this.sent = [];
      this.listeners = new Map();
      this.index = sockets.push(this) - 1;
      queueMicrotask(() => { this.emit("open", {}); this.emit("message", { data: JSON.stringify(["AUTH", "challenge"]) }); });
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn); }
    emit(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(raw) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      const dead = this.index === 0 && !mode.answerPresence;
      if (frame[0] === "AUTH" || (frame[0] === "EVENT" && !dead)) this.emit("message", { data: JSON.stringify(["OK", frame[1].id, true, ""]) });
      else if (frame[0] === "EVENT" && mode.talks) setTimeout(() => this.emit("message", { data: JSON.stringify(["NOTICE", "busy"]) }), 5);
    }
    close() {} // a dead connection sends no close event
  }
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: FakeWS, log: { warn() {} } });
  const sub = client.subscribeChannel(CHANNEL, 1_000);
  await client.connect();
  client.startPresence(20, 40);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sockets.length, 1);
  mode.answerPresence = false;
  mode.talks = true; // slow to confirm, but alive
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sockets.length, 1, "still the same connection");
  mode.talks = false;
  const query = assert.rejects(client.query({ kinds: [1] }), /connection closed/);
  for (let i = 0; i < 300 && !(sockets.length === 2 && client.ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await query;
  assert.equal(sockets.length, 2, "one new connection");
  assert.ok(sockets[1].sent.some((frame) => frame[0] === "REQ" && frame[1] === sub), "and its subscriptions are asked for again");
  // The old one comes back to life: nobody listens to it any more.
  sockets[0].emit("close", {});
  assert.equal(client.ready, true);
  await client.close();
});

test("a relay that is only slow isn't dropped again and again; after a healthy while the wait is normal again", async () => {
  let connections = 0;
  let slowMs = 90;
  class SlowWS {
    constructor() {
      connections++;
      this.listeners = new Map();
      queueMicrotask(() => { this.emit("open", {}); this.emit("message", { data: JSON.stringify(["AUTH", "challenge"]) }); });
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn); }
    emit(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(raw) {
      const [type, event] = JSON.parse(raw);
      const answer = () => this.emit("message", { data: JSON.stringify(["OK", event.id, true, ""]) });
      if (type === "AUTH") answer(); else if (type === "EVENT") setTimeout(answer, slowMs);
    }
    close() { this.emit("close", {}); }
  }
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: SlowWS, log: { warn() {} } });
  await client.connect();
  const beat = () => client.publishPresence(40).then(() => true, () => false);
  const beats = [];
  for (let i = 0; i < 8; i++) beats.push(await beat());
  assert.deepEqual(beats, [false, false, true, true, true, true, true, true], "given 40, 80, then 160 ms");
  assert.equal(connections, 3);
  slowMs = 1;
  await beat();
  assert.ok(client.patience > 1, "not back at the first quick answer");
  for (let i = 0; i < 10; i++) await beat();
  assert.equal(client.patience, 1);
  await client.close();
});

test("relay CLOSED: a per-channel access denial drops that channel subscription (not replayed); other CLOSEDs keep theirs", async () => {
  const sockets = [];
  class FakeWS {
    constructor() {
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => this.emit("open", {}));
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn); }
    emit(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(raw) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      if (frame[0] === "AUTH") this.emit("message", { data: JSON.stringify(["OK", frame[1].id, true, ""]) });
    }
    close() { this.emit("close", {}); }
  }
  const closed = [];
  const warnings = [];
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: FakeWS, onClosed: (id, sub, reason) => closed.push({ id, channelId: sub.channelId, reason }), log: { warn: (m) => warnings.push(m) } });
  const archived = client.subscribeChannel(CHANNEL, 1_000);
  const other = client.subscribeChannel(SOLO, 1_000);
  const dm = client.subscribeDirectMessages(1_000);
  const connected = client.connect();
  sockets[0].emit("message", { data: JSON.stringify(["AUTH", "challenge"]) });
  await connected;
  const relayCloses = (id, reason) => sockets[0].emit("message", { data: JSON.stringify(["CLOSED", id, reason]) });
  relayCloses(archived, "restricted: channel access revoked");
  relayCloses(other, "error: shutting down"); // not a per-channel denial
  relayCloses(dm, "restricted: not a channel member"); // not a channel subscription
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closed, [{ id: archived, channelId: CHANNEL, reason: "restricted: channel access revoked" }]);
  assert.equal(client.subscriptions.has(archived), false);
  assert.equal(client.subscriptions.has(other), true);
  assert.equal(client.subscriptions.has(dm), true);
  assert.equal(warnings.length, 2);

  // refreshSubscription re-sends a live REQ under the same id; unknown ids are refused.
  assert.equal(client.refreshSubscription(other), true);
  const resent = client.subscriptions.get(other);
  // A channel REQ carries a second filter for option picks, resumed from the same since.
  assert.deepEqual(sockets[0].sent.at(-1), ["REQ", other, resent.filter, { ...resent.extraFilters[0], since: resent.filter.since }]);
  assert.equal(client.refreshSubscription(archived), false);

  // A reconnect does not replay the dropped subscription.
  sockets[0].close();
  clearTimeout(client.retryTimer);
  client.retryTimer = null;
  const reconnected = client.connect();
  sockets[1].emit("message", { data: JSON.stringify(["AUTH", "challenge-2"]) });
  await reconnected;
  const reqIds = sockets[1].sent.filter((frame) => frame[0] === "REQ").map((frame) => frame[1]);
  assert.equal(reqIds.includes(archived), false);
  assert.equal(reqIds.includes(other), true);
  await client.close();
});

test("relay CLOSED rate-limited: the subscription is asked for again after the relay's retry hint (jittered, doubling), nothing else before, not left dead", async (t) => {
  const sockets = [];
  class FakeWS {
    constructor() {
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => this.emit("open", {}));
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn); }
    emit(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(raw) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      if (frame[0] === "AUTH") this.emit("message", { data: JSON.stringify(["OK", frame[1].id, true, ""]) });
    }
    close() { this.emit("close", {}); }
  }
  assert.equal(rateLimitRetryHintMs("rate-limited: quota exceeded; retry in 4s"), 4_000);
  assert.equal(rateLimitRetryHintMs("rate-limited: slow down; retry in 250ms"), 250);
  assert.equal(rateLimitRetryHintMs("rate-limited: quota exceeded"), null);
  assert.equal(rateLimitRetryHintMs("rate-limited: retry in 2 minutes"), 120_000);
  assert.equal(rateLimitRetryHintMs("rate-limited: retry in 0s"), 0);
  const closed = [];
  const warnings = [];
  const client = new RelayClient({ url: "wss://x", privateKey: AGENT_SK, pubkey: AGENT_PK, WebSocketImpl: FakeWS, random: () => 0.5, onClosed: (id) => closed.push(id), log: { warn: (m) => warnings.push(m) } });
  const channel = client.subscribeChannel(CHANNEL, 1_000);
  const notices = client.subscribeMembershipNotices();
  const gone = client.subscribeDirectMessages(1_000);
  const connected = client.connect();
  sockets[0].emit("message", { data: JSON.stringify(["AUTH", "challenge"]) });
  await connected;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const relayCloses = (id, reason) => sockets[0].emit("message", { data: JSON.stringify(["CLOSED", id, reason]) });
  const reqsFor = (id) => sockets[0].sent.filter((frame) => frame[0] === "REQ" && frame[1] === id).length;
  relayCloses(channel, "rate-limited: quota exceeded; retry in 4s");
  relayCloses(notices, "rate-limited: quota exceeded");
  relayCloses(gone, "rate-limited: quota exceeded; retry in 4s");
  client.closeSubscription(gone); // closed locally meanwhile: never re-sent
  assert.deepEqual(closed, [], "a rate limit is not an access denial");
  assert.equal(client.subscriptions.has(channel), true);
  assert.equal(reqsFor(channel), 1);
  const later = client.subscribeChannel("33333333-3333-4333-8333-333333333333", 1_000);
  t.mock.timers.tick(4_499);
  assert.deepEqual([reqsFor(channel), reqsFor(notices), reqsFor(later)], [1, 1, 0], "not before the hint and jitter (4s x 1.125)");
  t.mock.timers.tick(1);
  assert.equal(reqsFor(channel), 2, "re-sent under the same id");
  assert.deepEqual([reqsFor(notices), reqsFor(later), reqsFor(gone)], [2, 1, 1]);
  // Limited again, nothing accepted in between: the delay doubles (4s x 2 x 1.125).
  relayCloses(channel, "rate-limited: quota exceeded; retry in 4s");
  t.mock.timers.tick(8_999);
  assert.equal(reqsFor(channel), 2);
  t.mock.timers.tick(1);
  assert.equal(reqsFor(channel), 3);
  assert.ok(warnings.some((w) => w.includes("going on in 4500ms")), warnings.join("\n"));
  // Accepted: the next refusal starts over, by the 5s default without a hint.
  sockets[0].emit("message", { data: JSON.stringify(["EOSE", channel]) });
  relayCloses(channel, "rate-limited: quota exceeded");
  t.mock.timers.tick(5_624);
  assert.equal(reqsFor(channel), 3);
  t.mock.timers.tick(1);
  assert.equal(reqsFor(channel), 4);
  sockets[0].emit("message", { data: JSON.stringify(["EOSE", channel]) });
  // "retry in 0s" still waits the 500ms floor instead of looping on the round trip.
  relayCloses(notices, "rate-limited: quota exceeded; retry in 0s");
  t.mock.timers.tick(499);
  assert.equal(reqsFor(notices), 2);
  t.mock.timers.tick(1);
  assert.equal(reqsFor(notices), 3);
  // close() cancels pending retries.
  relayCloses(channel, "rate-limited: quota exceeded; retry in 4s");
  await client.close();
  t.mock.timers.tick(60_000);
  assert.equal(reqsFor(channel), 4);
});

// --- Should-fix 7: the mock driver -----------------------------------------

test("native runner: BUZZ_RUNNER_DRIVER=mock selects the mock driver when no factory is injected", async (t) => {
  const { runner } = await makeRunner(t, { env: { BUZZ_RUNNER_DRIVER: "mock" }, options: { driverFactory: undefined } });
  const result = await runner.pool.runTurn({ kind: "channel", channelId: SOLO, key: SOLO }, { prompt: "hello" });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "mock reply");
});

test("native runner: the default Claude factory publishes activity, usage, and structured quota telemetry", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-claude-native-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const sessions = path.join(dir, "fake-sessions");
  await fs.mkdir(sessions);
  const relay = stubRelay();
  const done = [];
  const runner = await createRunner({
    env: runnerEnv(dir, {
      PATH: process.env.PATH,
      BUZZ_HOST_RUNTIME: "claude",
      BUZZ_HOST_WORKSPACE: dir,
      BUZZ_HOST_CLAUDE_BIN: FAKE_CLAUDE,
      BUZZ_ACP_MODEL: "sonnet",
      FAKE_CLAUDE_LOG: path.join(dir, "fake.jsonl"),
      FAKE_CLAUDE_SESSIONS: sessions,
      // The limit below holds Claude until 2026-11; auto-resume would queue the next turn behind it.
      BUZZ_HOST_QUOTA_AUTO_RESUME: "0",
    }),
    relayClient: relay,
    notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    control: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {}, debug() {} },
  });
  t.after(() => runner.stop());
  await runner.handleEvent(chat(OWNER_SK, { content: "[limit] go" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].stopReason, "error");
  assert.equal(done[0].errorCode, -32001, JSON.stringify(done[0]));
  assert.equal(done[0].usageLimited, true);
  assert.equal(done[0].limit.window, "five_hour");
  assert.equal(done[0].limit.resetsAtEpoch, 1796025000);
  assert.ok(relay.published.some((event) => event.kind === 24200), "kind:24200 activity frames");
  assert.ok(relay.published.some((event) => event.kind === 44200), "kind:44200 usage telemetry");

  // The session's system prompt carries the thread policy's Session Model (buzz-acp parity).
  const fakeLog = (await fs.readFile(path.join(dir, "fake.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const init = fakeLog.find((entry) => entry.in?.request?.subtype === "initialize");
  assert.equal(init.in.request.appendSystemPrompt.split("## Session Model").length - 1, 1);
  assert.match(init.in.request.appendSystemPrompt, /each thread gets its own independent conversation context/);

  // Real Claude activity frames, decrypted as the owner's Buzz does, rebuild in the plugin's Activity tab.
  await runner.handleEvent(chat(OWNER_SK, { content: "[tool] check the repo" }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  const ownerKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const records = relay.published.filter((event) => event.kind === 24200).map((event) => ({ agent: event.pubkey, createdAt: event.created_at, plaintext: decrypt(event.content, ownerKey) }));
  const turns = buildTurns(records, AGENT_PK);
  assert.equal(turns.length, 2);
  const toolTurn = turns.find((turn) => turn.request.includes("[tool] check the repo"));
  assert.ok(toolTurn, JSON.stringify(turns.map((turn) => turn.request)));
  assert.equal(toolTurn.channelId, SOLO);
  assert.equal(toolTurn.ended, true);
  assert.equal(toolTurn.outcome, "end_turn");
  assert.match(toolTurn.reply, /Let me check\.[\s\S]*done/);
  assert.deepEqual([...toolTurn.tools.values()], [{ title: "Bash: git status", status: "completed", kind: "execute" }]);
  const limitTurn = turns.find((turn) => turn !== toolTurn);
  assert.equal(limitTurn.outcome, "error");
});

// --- Should-fix 8: observer control frames ---------------------------------

function controlFrame(sk, payload, { created_at = Math.floor(Date.now() / 1000), frame = "control", to = AGENT_PK } = {}) {
  const key = getConversationKey(hexToBytes(sk), AGENT_PK);
  return signEvent(sk, { kind: OBSERVER_KIND, tags: [["p", to], ["frame", frame]], content: encrypt(JSON.stringify(payload), key), created_at });
}

test("observer control: owner replay requests re-serve the buffer; stale, foreign, forged frames are dropped", async () => {
  const published = [];
  const activity = createActivityPublisher({ privateKey: AGENT_SK, agentPubkey: AGENT_PK, ownerPubkey: OWNER_PK, relay: { publish: async (event) => { published.push(event); } }, log: { warn() {} } });
  await activity.turnStarted({ turnId: "t1", channelId: SOLO });
  await activity.finish({ turnId: "t1", channelId: SOLO });
  assert.equal(published.length, 2);

  const replayed = await activity.handleControl(controlFrame(OWNER_SK, { type: "replay" }));
  assert.deepEqual(replayed, { handled: true, type: "replay", sent: 2 });
  assert.equal(published.length, 4);
  assert.ok(published.slice(2).every((event) => event.tags.some((tag) => tag[0] === "frame" && tag[1] === "telemetry")));
  assert.equal((await activity.handleControl(controlFrame(OWNER_SK, { type: "replay", afterSeq: 1 }))).sent, 1);

  assert.equal((await activity.handleControl(controlFrame(STRANGER_SK, { type: "replay" }))).reason, "non-owner");
  assert.equal((await activity.handleControl(controlFrame(OWNER_SK, { type: "replay" }, { created_at: 1_000 }))).reason, "stale");
  assert.equal((await activity.handleControl(controlFrame(OWNER_SK, { type: "replay" }, { frame: "telemetry" }))).reason, "not-control");
  const forged = { ...controlFrame(OWNER_SK, { type: "replay" }), content: controlFrame(OWNER_SK, { type: "cancel_turn", channelId: SOLO }).content };
  assert.equal((await activity.handleControl(forged)).reason, "bad-signature");

  const cancels = [];
  const cancelled = await activity.handleControl(controlFrame(OWNER_SK, { type: "cancel_turn", channelId: SOLO }), { cancel: async (key) => { cancels.push(key); return { cancelled: true }; } });
  assert.equal(cancelled.handled, true);
  assert.deepEqual(cancels, [SOLO]);
});

test("observer control: the runner subscribes to owner frames and routes them to the publisher", async (t) => {
  const { runner, relay } = await makeRunner(t);
  await runner.start();
  assert.deepEqual(relay.observerFilters.map((f) => ({ kinds: f.kinds, authors: f.authors, p: f["#p"] })), [{ kinds: [24200], authors: [OWNER_PK], p: [AGENT_PK] }]);
});

// --- Should-fix 9: prompt parity wired through the runner ------------------

test("runner prompt: @mention tag, steered messages framed, conversation context on a fresh thread session", async (t) => {
  const root = signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL]], content: "root message", created_at: 1_700_000_000 });
  const relay = stubRelay({ query: (filter) => (filter.ids?.includes(root.id) ? [root] : []) });
  let releaseTurn;
  const { runner, driver, done } = await makeRunner(t, {
    relay,
    script: [{ text: "ok", onStart: () => {} }, { text: "second" }],
  });
  const originalPrompt = driver.prompt.bind(driver);
  let hold = true;
  driver.prompt = async (...args) => {
    if (hold) { hold = false; await new Promise((r) => { releaseTurn = r; }); }
    return originalPrompt(...args);
  };
  const channelInfo = { id: CHANNEL, name: "Engineering" };
  const reply = signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["e", root.id, "", "root"], ["p", AGENT_PK]], content: "please look" });
  await runner.handleEvent(reply, { channelId: CHANNEL, channelInfo });
  assert.ok(await until(() => typeof releaseTurn === "function"));

  const steer = signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["e", root.id, "", "root"], ["p", AGENT_PK]], content: "also this" });
  const steered = await runner.handleEvent(steer, { channelId: CHANNEL, channelInfo });
  assert.equal(steered.queue, "steered");
  releaseTurn();
  assert.ok(await until(() => done.length === 1));

  const prompt = driver.calls.find((call) => call.method === "prompt").blocks[0];
  assert.ok(prompt.includes('<buzz-event type="@mention">'));
  assert.match(prompt, /<thread-context included="1" total="1" truncated="false">\n\[2023-11-14T22:13:20\+00:00\] .* root message\n<\/thread-context>/);
  const steerCall = driver.calls.find((call) => call.method === "steer");
  assert.ok(steerCall.text.startsWith('<buzz-event type="@mention">'));
  assert.ok(steerCall.text.includes(`Event ID: ${steer.id}`));
  assert.ok(steerCall.text.includes("Content: also this"));

  // Buzz attaches the turn's bubble and outcome to the exact messages it answers
  // (buzz-acp parity): the start names the request and thread, the steer joins it.
  const ownerKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const frames = relay.published.filter((event) => event.kind === 24200).map((event) => JSON.parse(decrypt(event.content, ownerKey)));
  const started = frames.find((frame) => frame.kind === "turn_started");
  assert.deepEqual(started.payload, { triggeringEventIds: [reply.id], threadRootEventId: root.id });
  assert.ok(await until(() => relay.published.filter((event) => event.kind === 24200).map((event) => JSON.parse(decrypt(event.content, ownerKey))).some((frame) => frame.kind === "turn_steered")));
  const steeredFrame = relay.published.filter((event) => event.kind === 24200).map((event) => JSON.parse(decrypt(event.content, ownerKey))).find((frame) => frame.kind === "turn_steered");
  assert.equal(steeredFrame.turnId, started.turnId);
  assert.deepEqual(steeredFrame.payload, { triggeringEventIds: [steer.id] });
});

test("activity: a failed turn's start names its request and its turn_error carries the reason", async (t) => {
  const { runner, relay, done } = await makeRunner(t, { script: [{ stopReason: "error", error: "Claude isn't signed in on box: run `claude auth login` there" }] });
  // A top-level channel request: its session is rooted at it, but it is not in a thread,
  // so Buzz shows the outcome under the message in the channel.
  const request = chat(OWNER_SK, { channel: CHANNEL, content: "hello?", tags: [["h", CHANNEL], ["p", AGENT_PK]] });
  await runner.handleEvent(request, { channelId: CHANNEL, channelInfo: { id: CHANNEL, name: "Engineering" } });
  assert.ok(await until(() => done.length === 1));
  await tick(20);
  const ownerKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const frames = relay.published.filter((event) => event.kind === 24200).map((event) => JSON.parse(decrypt(event.content, ownerKey)));
  const started = frames.find((frame) => frame.kind === "turn_started");
  assert.deepEqual(started.payload, { triggeringEventIds: [request.id] });
  const failed = frames.find((frame) => frame.kind === "turn_error");
  assert.equal(failed.turnId, started.turnId);
  assert.match(failed.payload.error, /claude auth login/);
  assert.equal(done[0].fallbackPosted, false, "a failure is never posted as the agent's reply");
});

// --- Should-fix 10: picks and heartbeat sessions ---------------------------

test("picks: restore point recorded when the runner never knew the model; nothing applied when setModel declines", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rr-picks-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const driver = createMockDriver();
  const session = await driver.open({ model: "session-default" });
  const picks = { accepted: true, model: "one-off", effort: "" };
  const applied = await applyModelEffortToSession({ driver, session, sessionId: "s1", picks, currentModel: "", agentDir: dir });
  assert.equal(applied.modelApplied, true);
  assert.deepEqual((await readModelRestore(dir)).s1, { model: "session-default" });

  const declining = { ...createMockDriver(), setModel: async () => false };
  const s2 = await declining.open({ model: "base" });
  const declined = await applyModelEffortToSession({ driver: declining, session: s2, sessionId: "s2", picks, agentDir: dir });
  assert.equal(declined.modelApplied, false);
  assert.equal((await readModelRestore(dir)).s2, undefined, "no restore point for a pick that never applied");

  const pool = new SessionPool({ driverFactory: async () => declining, sessionOptions: async () => ({ model: "base" }) });
  t.after(() => pool.close());
  await pool.runTurn({ kind: "channel", channelId: SOLO, key: SOLO }, { prompt: "x" }, { picks });
  assert.equal(pool.scopes.get(SOLO).model, "base", "a declined pick is not recorded as the session model");

  assert.deepEqual(picksOf([{ pubkey: OWNER_PK, tags: [["model", AGENT_PK, "evil"]] }], AGENT_PK, ""), {}, "fail closed without an owner");
});

test("wakes: heartbeat sessions are released after completion and stop reasons map to honest outcomes", async (t) => {
  const { dir, runner, driver } = await makeRunner(t, { env: {}, options: {} });
  const wakeDir = path.join(dir, "wake");
  await fs.mkdir(wakeDir, { recursive: true });
  await fs.writeFile(path.join(wakeDir, `${Date.now()}-hb-1.json`), JSON.stringify({ id: "hb-1", prompt: "heartbeat" }));
  await runner.wakes.scanOnce();
  assert.ok(await until(() => exists(path.join(wakeDir, "results", "hb-1.json"))));
  assert.equal(JSON.parse(await fs.readFile(path.join(wakeDir, "results", "hb-1.json"), "utf8")).outcome, "ok");
  assert.ok(await until(() => ![...runner.pool.scopes.keys()].some((key) => key.startsWith("wake-"))));
  assert.ok(driver.calls.some((call) => call.method === "close"));

  assert.equal(wakeOutcome({ stopReason: "end_turn" }).outcome, "ok");
  assert.equal(wakeOutcome({ stopReason: "cancelled" }).outcome, "cancelled");
  assert.deepEqual(wakeOutcome({ stopReason: "max_tokens" }), { outcome: "error", detail: "turn stopped: max_tokens" });
  assert.deepEqual(wakeOutcome({ stopReason: "refusal" }), { outcome: "error", detail: "turn stopped: refusal" });
  assert.equal(wakeOutcome({ stopReason: "error", error: "turn timed out" }).outcome, "timeout");
});

// --- Should-fix 11: bounds ---------------------------------------------------

test("bounds: steer-delivered ids and control socket lines are capped", async (t) => {
  const queue = new EventQueue({ batchWindowMs: 5 });
  for (let i = 0; i < MAX_DELIVERED_IDS + 50; i++) queue.markSteerDelivered("k", `id-${i}`);
  assert.equal(queue.state("k").delivered.size, MAX_DELIVERED_IDS);

  const dir = await fs.mkdtemp(path.join("/tmp", "rr-ctl-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const control = await serveControl({ pool: null, sockPath: path.join(dir, "c.sock") });
  t.after(() => control.close());
  const reply = await new Promise((resolve, reject) => {
    const socket = net.createConnection(control.paths[0]);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { buffer += chunk; });
    socket.on("close", () => resolve(buffer));
    socket.on("error", (error) => (error.code === "EPIPE" || error.code === "ECONNRESET" ? resolve(buffer) : reject(error)));
    socket.on("connect", () => socket.write("x".repeat(MAX_CONTROL_LINE_BYTES + 10)));
  });
  assert.match(reply, /request too large/);
});
