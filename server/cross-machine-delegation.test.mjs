// node --test server/cross-machine-delegation.test.mjs
//
// End-to-end two-host tests (host A orchestrator + host B delegate executor
// over real loopback WebSockets, real tokenStore, real NIP-01/NIP-OA signed
// events, and a shared in-memory relay) plus security and CLI tests.

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { signEvent } from "./attention-relay.mjs";
import { assertMethodAllowed, createTokenStore, isTokenExpired } from "./auth.mjs";
import {
  buildDelegateAuthEvent,
  createDelegateExecutor,
  resolveDelegateWorkspace,
  verifyDelegateAuthEvent,
} from "./delegate-executor.mjs";
import {
  createLinkManager,
  decodeLinkBlob,
  encodeLinkBlob,
  validateRoutes,
} from "./links.mjs";
import { runLinks } from "./links-cli.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "./noble.mjs";
import { createOrchestrator } from "./orchestrator.mjs";
import { runTokens } from "./tokens-cli.mjs";
import { WORKER_RESTARTED } from "./worker-watch.mjs";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function genKeypair() {
  const secret = bytesToHex(randomBytes(32));
  const pubkey = bytesToHex(schnorr.getPublicKey(hexToBytes(secret)));
  return { secret, pubkey };
}

function makeAuthTag(ownerSecret, ownerPubkey, agentPubkey) {
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${agentPubkey}:`));
  const sig = bytesToHex(schnorr.sign(digest, hexToBytes(ownerSecret)));
  return ["auth", ownerPubkey, "", sig];
}

// Minimal RFC 6455 WebSocket server mirroring buzz-host.mjs token listener.
function wsFrame(opcode, payload) {
  const len = payload.length;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : len < 65536
        ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
        : (() => {
            const b = Buffer.alloc(10);
            b[0] = 0x80 | opcode;
            b[1] = 127;
            b.writeBigUInt64BE(BigInt(len), 2);
            return b;
          })();
  return Buffer.concat([head, payload]);
}

function attachWs(socket, onText) {
  let buf = Buffer.alloc(0);
  const send = (text) => socket.write(wsFrame(1, Buffer.from(text)));
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked) return socket.destroy();
      if (buf.length < offset + 4 + len) return;
      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(offset + 4 + len);
      if (opcode === 8) {
        socket.end(wsFrame(8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 9) {
        socket.write(wsFrame(10, payload));
        continue;
      }
      if (opcode === 1) onText(payload.toString("utf8"), send);
    }
  });
  socket.on("error", () => {});
  return send;
}

// Shared in-memory relay for two-host tests.
function createFakeSharedRelay() {
  const chats = new Map(); // channelId -> { createEvent, messages: [] }
  const watchers = new Map(); // channelId -> Set<{ authorPubkey, onMessage }>

  return {
    chats,
    async createSoloChat({ pubkey, ownerPubkey, workerPubkey, channelId, name }) {
      const createEvent = {
        id: bytesToHex(randomBytes(32)),
        pubkey,
        kind: 9007,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["h", channelId],
          ["name", name],
          ["t", "buzz.solo"],
          ["p", ownerPubkey],
          ...(workerPubkey && workerPubkey !== pubkey ? [["p", workerPubkey]] : []),
        ],
        content: "",
      };
      chats.set(channelId, { createEvent, messages: [] });
      return { channelId, eventId: createEvent.id };
    },
    async postMessage({ pubkey, channelId, mentionPubkey, content, extraTags = [] }) {
      const chat = chats.get(channelId);
      if (!chat) throw new Error(`Unknown channel ${channelId}`);
      const ev = {
        id: bytesToHex(randomBytes(32)),
        pubkey,
        kind: 9,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["h", channelId], ...(mentionPubkey ? [["p", mentionPubkey]] : []), ...extraTags],
        content,
      };
      chat.messages.push(ev);
      for (const w of watchers.get(channelId) ?? []) {
        if (!w.authorPubkey || w.authorPubkey === pubkey) {
          w.onMessage(ev);
        }
      }
      return { eventId: ev.id, createdAt: ev.created_at };
    },
    async getMessages({ channelId, authorPubkey, since }) {
      const chat = chats.get(channelId);
      if (!chat) return [];
      return chat.messages.filter(
        (m) => (!authorPubkey || m.pubkey === authorPubkey) && (!since || m.created_at >= since),
      );
    },
    async watchChannel({ channelId, authorPubkey, onMessage }) {
      let set = watchers.get(channelId);
      if (!set) watchers.set(channelId, (set = new Set()));
      const entry = { authorPubkey, onMessage };
      set.add(entry);
      return () => set.delete(entry);
    },
    verifySoloChat({ workerPubkey, channelId, orchestratorPubkey, ownerPubkey }) {
      const chat = chats.get(channelId);
      if (!chat) throw new Error("Solo chat does not exist on relay");
      const ev = chat.createEvent;
      if (ev.pubkey !== orchestratorPubkey) throw new Error("Solo chat creator mismatch");
      const hasSolo = ev.tags.some((t) => t[0] === "t" && t[1] === "buzz.solo");
      const hasOwner = ev.tags.some((t) => t[0] === "p" && t[1] === ownerPubkey);
      const hasWorker = ev.tags.some((t) => t[0] === "p" && t[1] === workerPubkey);
      if (!hasSolo || !hasOwner || !hasWorker) throw new Error("Solo chat tags invalid");
      return true;
    },
    async close() {},
  };
}

async function writeAgent(dataDir, { keypair, owner, ownerSecret, name, runner = "host", orchestrate = false, createdByTokenId }) {
  const dir = path.join(dataDir, keypair.pubkey);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const authTag = makeAuthTag(ownerSecret, owner, keypair.pubkey);
  await fs.writeFile(path.join(dir, "key"), `${keypair.secret}\n`, { mode: 0o600 });
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(authTag), { mode: 0o600 });
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({
      pubkey: keypair.pubkey,
      name,
      owner,
      community: "wss://relay.example.test",
      runtime: "claude",
      runner,
      concurrency: 4,
      activated: true,
      orchestrate,
      ...(createdByTokenId ? { createdByTokenId } : {}),
    }),
  );
  return { pubkey: keypair.pubkey, authTag };
}

async function setupTwoHosts(
  t,
  { access = "host", maxConcurrency = 2, leaseMs = 60_000, workspaces = [], wakeFiles = false, wakeNudgeMs, workerWatch = {}, limitsA = {}, startGraceMs = 200 } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-xdelegate-"));

  const owner = genKeypair();
  const otherOwner = genKeypair();
  const orchAgent = genKeypair();
  const workerHost = genKeypair();
  const workerDocker = genKeypair();
  const guestAgent = genKeypair();

  const machineA = randomUUID();
  const machineB = randomUUID();
  const relay = createFakeSharedRelay();

  const dirA = path.join(root, "host-a");
  const dirB = path.join(root, "host-b");
  const dataA = path.join(dirA, "agents");
  const dataB = path.join(dirB, "agents");
  const workB = path.join(dirB, "work");
  const cfgB = path.join(dirB, "config");
  const allowedExtraWs = path.join(dirB, "projects", "repo1");
  await fs.mkdir(allowedExtraWs, { recursive: true });
  await fs.mkdir(cfgB, { recursive: true });

  await writeAgent(dataA, {
    keypair: orchAgent,
    owner: owner.pubkey,
    ownerSecret: owner.secret,
    name: "Conductor",
    orchestrate: true,
  });
  const parentChat = randomUUID();
  const originEventId = bytesToHex(randomBytes(32));
  await fs.writeFile(
    path.join(dataA, orchAgent.pubkey, "turn-authors.json"),
    JSON.stringify({ [parentChat]: { author: owner.pubkey, eventId: originEventId, at: Date.now() } }),
  );

  await writeAgent(dataB, {
    keypair: workerHost,
    owner: owner.pubkey,
    ownerSecret: owner.secret,
    name: "M1Host",
    runner: "host",
  });
  await writeAgent(dataB, {
    keypair: workerDocker,
    owner: owner.pubkey,
    ownerSecret: owner.secret,
    name: "M1Box",
    runner: "docker",
  });
  await writeAgent(dataB, {
    keypair: guestAgent,
    owner: owner.pubkey,
    ownerSecret: owner.secret,
    name: "GuestBox",
    runner: "docker",
    createdByTokenId: "tok_999999999999",
  });

  // Host B token store + delegate executor + WebSocket server.
  const tokenStoreB = createTokenStore({ filePath: path.join(dirB, "tokens.json") });
  const wakesB = [];
  const cancelsB = [];
  const socketsB = new Map(); // tokenId -> Set<socket>
  const allServerSockets = new Set();

  let serverUrlB = "";
  let executorB;
  const makeExecutorB = () =>
    createDelegateExecutor({
      dataDir: dataB,
      stateDir: path.join(dirB, "delegate"),
      workDir: workB,
      runDir: path.join(dirB, "run"),
      configDir: cfgB,
      homeDir: dirB,
      machineId: machineB,
      config: () => ({ machineName: "m1", publicGuestUrl: serverUrlB }),
      tokenStore: tokenStoreB,
      readRoutesFn: async () => [{ type: "wss", url: serverUrlB }],
      verifySoloChat: (p) => relay.verifySoloChat(p),
      wakeWorker: async (req) => {
        wakesB.push(req);
        if (!wakeFiles) return { id: req.wakeId, path: "" };
        const wakeDir = path.join(dirB, "wake");
        await fs.mkdir(wakeDir, { recursive: true });
        const wakePath = path.join(wakeDir, `${req.wakeId}.json`);
        await fs.writeFile(wakePath, JSON.stringify({ id: req.wakeId, channel: req.channelId }));
        req.path = wakePath;
        return { id: req.wakeId, path: wakePath };
      },
      ...(wakeNudgeMs !== undefined ? { wakeNudgeMs } : {}),
      cancelWorker: async (pk, ch) => {
        cancelsB.push({ workerPubkey: pk, channelId: ch });
        return { cancelled: true };
      },
      leaseMs,
      startGraceMs,
      workerWatch,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

  executorB = makeExecutorB();
  await executorB.start();

  const httpServerB = createServer((req, res) => {
    res.writeHead(200);
    res.end("ok\n");
  });
  httpServerB.on("upgrade", (req, socket) => {
    allServerSockets.add(socket);
    socket.on("close", () => allServerSockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const session = { authenticated: false, role: "guest", tokenId: null };
    let delegateSend = null;
    const send = attachWs(socket, async (text, replySend) => {
      let id;
      try {
        const msg = JSON.parse(text);
        id = msg.id;
        const m = msg.method;
        const params = msg.params ?? {};
        if (m === "auth") {
          const rec = await tokenStoreB.verify(params.token);
          if (!rec) throw new Error("Invalid or revoked access token");
          session.authenticated = true;
          session.role = rec.role;
          session.tokenId = rec.id;
          session.ownerPubkey = rec.ownerPubkey;
          let set = socketsB.get(rec.id);
          if (!set) socketsB.set(rec.id, (set = new Set()));
          set.add(socket);
          if (rec.role === "delegate") {
            delegateSend = replySend;
            executorB.registerSocket(rec.id, replySend);
          }
          replySend(JSON.stringify({ id, result: { role: rec.role, tokenId: rec.id } }));
          return;
        }
        assertMethodAllowed(session, m);
        const handler = executorB.methods[m];
        if (!handler) throw new Error(`Unknown method ${m}`);
        const result = await handler({}, params, session);
        replySend(JSON.stringify({ id, result }));
      } catch (err) {
        replySend(JSON.stringify({ id, error: String(err.message ?? err) }));
      }
    });
    socket.on("close", () => {
      if (session.tokenId) {
        socketsB.get(session.tokenId)?.delete(socket);
        if (delegateSend) executorB.unregisterSocket(session.tokenId, delegateSend);
      }
    });
    void send;
  });

  await new Promise((resolve) => httpServerB.listen(0, "127.0.0.1", resolve));
  const portB = httpServerB.address().port;
  serverUrlB = `ws://127.0.0.1:${portB}`;

  // Mint delegate token on B and install link on A.
  const minted = await tokenStoreB.createDelegate({
    label: "from omarchy",
    ownerPubkey: owner.pubkey,
    peerMachineId: machineA,
    agents: "all",
    allowedRuntimes: ["claude", "hermes"],
    access,
    workspaces,
    maxConcurrency,
  });

  let orchA;
  const wakesA = [];
  const makeLinkManagerA = () => createLinkManager({
    filePath: path.join(dirA, "links.json"),
    reconnectMinMs: 40,
    reconnectMaxMs: 120,
    onDelegateEvent: (linkId, evt) => orchA?.handleDelegateEvent(linkId, evt),
    onLinkDisconnect: (linkId) => orchA?.handleLinkDisconnect(linkId),
    onLinkReconnect: (linkId) => void orchA?.handleLinkReconnect(linkId),
    onLinkRevoked: (link, reason) => void orchA?.handleLinkRevoked(link, reason),
    log: { log: () => {}, warn: () => {}, error: () => {} },
  });
  let linkManagerA = makeLinkManagerA();

  const blob = encodeLinkBlob({
    machineId: machineB,
    name: "m1",
    routes: [{ type: "wss", url: serverUrlB }],
    token: minted.token,
  });
  const { link } = await linkManagerA.add({ blob });

  const makeOrchA = () => createOrchestrator({
    dataDir: dataA,
    stateDir: path.join(dirA, "orchestrator"),
    machineId: machineA,
    links: linkManagerA,
    relay,
    // The parent's completion wakes (wakeOnDone) land here.
    wakeWorker: async (req) => {
      wakesA.push(req);
      return { id: req.wakeId, path: "" };
    },
    limits: { cancelGraceMs: 120, defaultTimeoutMs: 5_000, minTimeoutMs: 100, catalogBudgetMs: 2_000, ...limitsA },
    log: { log: () => {}, warn: () => {}, error: () => {} },
  });
  orchA = makeOrchA();

  t.after(async () => {
    await orchA.close();
    await linkManagerA.close();
    await executorB.close();
    for (const s of allServerSockets) s.destroy();
    allServerSockets.clear();
    httpServerB.closeAllConnections?.();
    await new Promise((r) => httpServerB.close(r));
    // A settled task can still flush a last write into host-a while we clean up (ENOTEMPTY).
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return {
    root,
    dirA,
    dirB,
    dataA,
    dataB,
    workB,
    cfgB,
    allowedExtraWs,
    owner,
    otherOwner,
    orchAgent,
    workerHost,
    workerDocker,
    guestAgent,
    machineA,
    machineB,
    parentChat,
    relay,
    tokenStoreB,
    minted,
    wakesB,
    cancelsB,
    socketsB,
    serverUrlB,
    link,
    linkManagerA,
    orchA,
    wakesA,
    // Host A (the orchestrator's buzz-host) stops and starts again from its files.
    restartA: async ({ beforeStart, afterCreate } = {}) => {
      await orchA.close();
      await linkManagerA.close();
      await beforeStart?.();
      linkManagerA = makeLinkManagerA();
      orchA = makeOrchA();
      await afterCreate?.();
      return orchA.resumeTasks();
    },
    getExecutorB: () => executorB,
    restartExecutorB: async ({ beforeStart } = {}) => {
      await executorB.close();
      await beforeStart?.();
      for (const set of socketsB.values()) {
        for (const s of set) s.destroy();
      }
      socketsB.clear();
      executorB = makeExecutorB();
      await executorB.start();
      return executorB;
    },
    stopServerB: () => {
      httpServerB.close();
      for (const s of allServerSockets) s.destroy();
    },
    dropAllSocketsB: () => {
      for (const set of socketsB.values()) {
        for (const s of set) s.destroy();
      }
      socketsB.clear();
    },
    callA: async (name, args = {}) =>
      JSON.parse(await orchA.call(orchAgent.pubkey, name, { chat: parentChat, cwd: dirA, ...args })),
  };
}

// ---------- tests ----------

test("two-host delegate, steer, and release end-to-end", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", workspaces: [] });

  // 1. orch_capabilities lists m1 with both eligible agents (guest-created agent excluded!).
  const caps = await h.callA("orch_capabilities");
  assert.equal(caps.hosts.length, 1);
  assert.equal(caps.hosts[0].host, "m1");
  assert.equal(caps.hosts[0].online, true);
  assert.deepEqual(
    caps.hosts[0].agents.map((a) => a.name),
    ["M1Box", "M1Host"],
    "guest-created agent must never appear in delegate.hello",
  );
  assert.deepEqual(
    caps.hosts[0].runtimes.map((r) => r.id),
    ["claude", "hermes"],
  );

  // 2. Multiple eligible agents on m1 require specifying `agent`.
  await assert.rejects(
    () => h.callA("orch_delegate", { host: "m1", runtime: "claude", prompt: "hi" }),
    /multiple eligible agents/i,
  );

  // 3. Delegate to M1Host on m1.
  const task = await h.callA("orch_delegate", {
    host: "m1",
    agent: "M1Host",
    runtime: "claude",
    prompt: "Compute 2+2",
    context: "Use arithmetic",
  });
  assert.equal(task.host.name, "m1");
  assert.equal(task.host.machineId, h.machineB);
  assert.equal(task.workerPubkey, h.workerHost.pubkey);
  assert.match(task.link, /^buzz:\/\/message\?channel=/);
  assert.equal(h.wakesB.length, 1);
  assert.match(h.wakesB[0].prompt, /<delegated-worker-task /);
  assert.match(h.wakesB[0].prompt, /Compute 2\+2/);

  // Verify B wrote chat-settings.json with noOrchestrate: true and delegatedBy.
  const cs = JSON.parse(await fs.readFile(path.join(h.dataB, h.workerHost.pubkey, "chat-settings.json"), "utf8"));
  assert.equal(cs[task.workerChannelId].noOrchestrate, true);
  assert.equal(cs[task.workerChannelId].delegatedBy, h.minted.record.id);

  // 4. B signals turn_start; A queues a steer follow-up.
  const exB = h.getExecutorB();
  assert.ok(exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId, runtime: "claude" }));
  const stepOnA = async () => (await h.callA("orch_status", { taskId: task.taskId })).task.latestStep?.title;
  for (let i = 0; i < 40 && (await stepOnA()) !== "Working"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await stepOnA(), "Working");
  assert.ok(exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_step", { channel: task.workerChannelId, turnId: "t".repeat(5_000), title: "Run the tests", at: 1 }));
  for (let i = 0; i < 40 && (await stepOnA()) !== "Run the tests"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await stepOnA(), "Run the tests", "the worker's step reaches the delegating host");
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "Also check 3+3" });

  // 5. Worker posts first reply over shared relay + B signals turn_done -> triggers follow-up wake on B.
  const waitP = h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Answer 1: 4" });
  const relayed = [];
  exB.registerSocket(h.minted.record.id, (text) => { if (text.includes('"turn_step"')) relayed.push(JSON.parse(text).params); });
  await new Promise((r) => setTimeout(r, 550));
  for (let i = 0; i < 50; i++) exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_step", { channel: task.workerChannelId, turnId: "t".repeat(5_000), title: `Flood ${i}`, at: i });
  assert.deepEqual(relayed.map((p) => [p.title, p.turnId.length]), [["Flood 0", 128]], "a flood of steps goes out as one, its turn id cut");
  for (let i = 0; i < 40 && (await stepOnA()) !== "Flood 0"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await stepOnA(), "Flood 0");
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: task.workerChannelId,
    runtime: "claude",
    stopReason: "end_turn",
  });

  // Wait for follow-up wake to arrive on B.
  for (let i = 0; i < 40 && h.wakesB.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.wakesB.length, 2);
  assert.match(h.wakesB[1].prompt, /<delegated-worker-followup /);
  assert.match(h.wakesB[1].prompt, /Also check 3\+3/);
  assert.equal(await stepOnA(), "Answer 1: 4", "the first turn's step ended with it");

  // 6. Worker posts second reply + B signals turn_done -> A settles completed and releases B's slot.
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Answer 2: 6" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: task.workerChannelId,
    runtime: "claude",
    stopReason: "end_turn",
  });

  const waited = await waitP;
  assert.equal(waited.task.status, "completed");
  assert.match(waited.task.result.text, /Answer 1: 4/);
  assert.match(waited.task.result.text, /Answer 2: 6/);

  // Wait briefly for release RPC to prune chat-settings and free liveCount on B.
  for (let i = 0; i < 40 && exB.liveCount(h.minted.record.id) > 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(exB.liveCount(h.minted.record.id), 0);
  const csAfter = JSON.parse(await fs.readFile(path.join(h.dataB, h.workerHost.pubkey, "chat-settings.json"), "utf8"));
  assert.equal(csAfter[task.workerChannelId], undefined);
});

test("a finished remote task goes on in its Solo chat, as a new start on the peer that still can't delegate", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", maxConcurrency: 1 });
  const exB = h.getExecutorB();
  const worker = h.workerHost.pubkey;
  const status = async (task) => (await h.callA("orch_status", { taskId: task.taskId })).task;
  const ended = async (task) => {
    for (let i = 0; i < 80 && (await status(task)).status !== "completed"; i++) await new Promise((r) => setTimeout(r, 25));
    return status(task);
  };
  const work = async (task, wake, text) => {
    exB.onProxyTurnEvent(worker, "_acp_turn_start", { channel: task.workerChannelId, turnId: wake.wakeId, model: "a-reported-name" });
    await h.relay.postMessage({ pubkey: worker, channelId: task.workerChannelId, content: text });
    exB.onProxyTurnEvent(worker, "_acp_turn_done", { channel: task.workerChannelId, turnId: wake.wakeId, stopReason: "end_turn" });
  };
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Paint it", wakeOnDone: true });
  await work(task, h.wakesB[0], "Blue or green?");
  assert.equal((await ended(task)).result.text, "Blue or green?");

  const going = await h.callA("orch_steer", { taskId: task.taskId, prompt: "Green." });
  assert.equal(going.workerChannelId, task.workerChannelId);
  assert.notEqual(going.remoteRef, task.remoteRef);
  assert.equal(h.relay.chats.size, 1);
  const wake = h.wakesB.at(-1);
  assert.deepEqual([h.wakesB.length, wake.channelId, wake.model], [2, task.workerChannelId, ""]);
  assert.match(wake.prompt, /<delegated-worker-followup[\s\S]*Green\./);
  const settings = async () => JSON.parse(await fs.readFile(path.join(h.dataB, worker, "chat-settings.json"), "utf8"))[task.workerChannelId];
  assert.equal((await settings()).noOrchestrate, true);
  // A late release of its first run leaves this one alone.
  await h.linkManagerA.call(h.link.id, "delegate.release", { ref: task.remoteRef });
  assert.equal((await settings())?.noOrchestrate, true);
  // A turn from before that ends now isn't this one's end.
  exB.onProxyTurnEvent(worker, "_acp_turn_done", { channel: task.workerChannelId, turnId: "an-older-turn", stopReason: "end_turn" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await status(task)).status, "starting");
  await work(task, wake, "Painted it green.");
  assert.equal((await ended(task)).result.text, "Painted it green.");
  for (let i = 0; i < 40 && h.wakesA.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(h.wakesA.map((w) => w.wakeId), [`orch-done-${task.taskId}`, `orch-done-${task.taskId}-1`]);
});

test("a continued remote task that waits for the peer's slot is posted once, also over a restart of A", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", maxConcurrency: 1 });
  const exB = h.getExecutorB();
  const worker = h.workerHost.pubkey;
  const until = async (check) => { for (let i = 0; i < 120 && !(await check()); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(await check()); };
  const status = async (task) => (await h.callA("orch_status", { taskId: task.taskId })).task.status;
  const finish = async (task, text) => {
    await h.relay.postMessage({ pubkey: worker, channelId: task.workerChannelId, content: text });
    exB.onProxyTurnEvent(worker, "_acp_turn_start", { channel: task.workerChannelId });
    exB.onProxyTurnEvent(worker, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
    await until(async () => (await status(task)) === "completed");
  };
  const delegate = (prompt) => h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt });
  const first = await delegate("One");
  await finish(first, "Which?");
  const busy = await delegate("Two");
  assert.equal((await h.callA("orch_steer", { taskId: first.taskId, prompt: "That one." })).status, "queued");
  await h.restartA();
  await until(async () => (await status(first)) === "queued"); // tried at once, and refused
  await finish(busy, "ok");
  await until(async () => (await status(first)) === "starting" && h.wakesB.length === 3);
  await finish(first, "Did it.");
  assert.equal(h.relay.chats.get(first.workerChannelId).messages.filter((m) => m.content === "That one.").length, 1);
});

test("link drop mid-task keeps worker running and delegate.sync replays missed turn_done on reconnect", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", {
    host: "m1",
    agent: "M1Host",
    runtime: "claude",
    prompt: "Long job",
  });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId, runtime: "claude" });

  // Drop the socket between A and B while running.
  h.dropAllSocketsB();
  await new Promise((r) => setTimeout(r, 30));

  // Worker posts reply over relay and finishes turn on B while link is down.
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Done despite drop" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: task.workerChannelId,
    runtime: "claude",
    stopReason: "end_turn",
  });

  // A reconnects automatically, calls delegate.sync, replays turn_done, and settles completed!
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "completed");
  assert.equal(waited.task.result.text, "Done despite drop");
  const st = await h.callA("orch_status", { taskId: task.taskId });
  assert.ok(st.task.transcript.some((e) => e.text.includes("link to m1 lost; reconnecting")));
});

// The link has closed just before a task's start goes out, so the start reopens it: a reconnect with
// a task to sync that the peer hasn't been told of. `oldA` / `oldB`: that side as it was before.
async function startOnReopenedLink(t, { oldA = false, oldB = false } = {}) {
  const h = await setupTwoHosts(t, { access: "host" });
  if (oldA) {
    const { trackRef } = h.linkManagerA;
    h.linkManagerA.trackRef = (linkId, ref, seq) => trackRef(linkId, ref, seq);
  }
  const { methods } = h.getExecutorB();
  const sync = methods["delegate.sync"];
  const syncs = [];
  methods["delegate.sync"] = async (cfg, params, session) => {
    const answer = await sync(cfg, params, session);
    syncs.push(...params.refs);
    if (oldB) {
      for (const item of answer.tasks) {
        if (item.phase === "unknown") item.events = [{ seq: (Number(params.after[item.ref]) || 0) + 1, type: "ended", at: Date.now(), reason: "interrupted", error: "Remote host has no record of task" }];
      }
    }
    return answer;
  };
  const { watchChannel } = h.relay;
  h.relay.watchChannel = async (args) => {
    const unwatch = await watchChannel(args);
    h.dropAllSocketsB();
    while (h.linkManagerA.isConnected(h.link.id)) await new Promise((r) => setTimeout(r, 5));
    return unwatch;
  };
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Starts on a reopened link", wakeOnDone: true });
  h.relay.watchChannel = watchChannel;
  const finish = async () => {
    const signal = (name, args = {}) => h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, name, { channel: task.workerChannelId, ...args });
    signal("_acp_turn_start");
    await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "The report" });
    signal("_acp_turn_done", { stopReason: "end_turn" });
  };
  const statusOnA = async () => (await h.callA("orch_status", { taskId: task.taskId })).task;
  return { h, task, syncs, finish, statusOnA };
}

for (const [name, sides] of [["both sides new", {}], ["an older peer", { oldB: true }], ["an older asking side", { oldA: true }]]) {
  test(`a sync before a task's start is answered doesn't end it: ${name}`, async (t) => {
    const { h, syncs, finish, statusOnA, task } = await startOnReopenedLink(t, sides);
    assert.equal(syncs.length, sides.oldA ? 1 : 0);
    await new Promise((r) => setTimeout(r, 300)); // past B's startGraceMs
    assert.equal(h.wakesB.length, 1, "B runs it");
    assert.equal((await statusOnA()).status, "starting");
    await finish();
    const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 3_000 });
    assert.equal(waited.task.status, "completed");
    assert.equal(waited.task.result.text, "The report");
  });
}

test("a task ended as unknown to the peer that then reports on it gets its result", async (t) => {
  const { h, finish, statusOnA } = await startOnReopenedLink(t, { oldA: true, oldB: true });
  assert.equal((await statusOnA()).status, "interrupted");
  assert.equal(h.wakesB.length, 1, "B runs it all the same");
  assert.ok(await waitFor(() => h.wakesA.length === 1), "its first end is saved and told before the report comes");
  await finish();
  for (let i = 0; i < 80 && (await statusOnA()).status !== "completed"; i++) await new Promise((r) => setTimeout(r, 25));
  const done = await statusOnA();
  assert.equal(done.status, "completed");
  assert.equal(done.result.text, "The report");
  assert.equal(done.error, "");
  await waitFor(() => h.wakesA.length === 2);
  assert.match(h.wakesA[1].prompt, /The report/);
  assert.notEqual(h.wakesA[1].wakeId, h.wakesA[0].wakeId, "or its agent would drop it as one it had");
  assert.equal(h.getExecutorB().liveCount(h.minted.record.id), 0, "and its slot on B is released");
});

// Both events are handled in one go, so the second always comes while the first end is being saved.
for (const waiting of [false, true]) {
  test(`a report that comes while a task's end as unknown is still being saved: only the result is told (${waiting ? "orch_wait" : "wakeOnDone"})`, async (t) => {
    const h = await setupTwoHosts(t, { access: "host" });
    const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Runs after all", wakeOnDone: true });
    const waited = waiting ? h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 3_000 }) : null;
    if (waiting) await new Promise((r) => setTimeout(r, 50));
    const ref = `${h.machineA}:${task.taskId}`;
    h.orchA.handleDelegateEvent(h.link.id, { ref, seq: 1, type: "ended", reason: "interrupted", error: "Remote host has no record of task" });
    h.orchA.handleDelegateEvent(h.link.id, { ref, seq: 1, type: "turn_start" });
    const statusOnA = async () => (await h.callA("orch_status", { taskId: task.taskId })).task;
    assert.ok(await waitFor(async () => (await statusOnA()).transcript.some((e) => /^Resynced with m1/.test(e.text))), "A follows it again");
    await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "The report" });
    h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
    if (waiting) {
      const { task: done } = await waited;
      assert.equal(done.status, "completed");
      assert.equal(done.result.text, "The report");
    } else {
      assert.ok(await waitFor(() => h.wakesA.length > 0));
      // An agent runs a wake id once, so the first wake with this one has to carry the result.
      assert.match(h.wakesA[0].prompt, /ended: completed\.[^]*The report/);
      assert.equal(h.wakesA.length, 1);
    }
  });
}

test("the link drops before a start or a follow-up is answered: the task fails, says so, and nothing stays on the peer", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const { methods } = h.getExecutorB();
  const dropAfter = (name) => {
    const real = methods[name];
    methods[name] = async (...args) => {
      const answer = await real(...args);
      methods[name] = real;
      h.dropAllSocketsB();
      return answer;
    };
  };
  const live = () => h.getExecutorB().liveCount(h.minted.record.id);
  const ask = (prompt) => h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt });
  dropAfter("delegate.start");
  await assert.rejects(ask("One"), /closed/);
  assert.ok(await waitFor(() => live() === 0), "its slot is free again");
  assert.equal(h.cancelsB.length, 1, "and its worker stopped");

  const task = await ask("Two");
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "And this" });
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "And that" });
  dropAfter("delegate.followup");
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn", finalText: "Done" });
  const { task: failed } = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 3_000 });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /m1 may have got "And this".*Not delivered: "And that"$/);
});

test("a sync of a task the peer never got ends it once its start stays out", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const ref = `${h.machineA}:never-started`;
  const session = { authenticated: true, role: "delegate", tokenId: h.minted.record.id };
  const sent = [];
  h.getExecutorB().registerSocket(session.tokenId, (text) => sent.push(JSON.parse(text).params));
  const sync = (after) => h.getExecutorB().methods["delegate.sync"]({}, { refs: [ref], after: { [ref]: after } }, session);
  assert.deepEqual((await sync(3)).tasks[0].events.map((e) => [e.seq, e.type]), [[4, "ended"]], "one it had reported on before ends at once");
  assert.deepEqual((await sync(0)).tasks, [{ ref, phase: "unknown", events: [] }]);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(sent.map((e) => [e.ref, e.seq, e.type, e.reason]), [[ref, 1, "ended", "interrupted"]]);
});

test("B restart mid-task: the worker carries on, and its result still reaches A", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", {
    host: "m1",
    agent: "M1Host",
    runtime: "claude",
    prompt: "Outlives B's buzz-host",
  });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });

  await h.restartExecutorB();
  assert.deepEqual(h.cancelsB, [], "the worker isn't stopped");
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Done after B's restart" });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "completed");
  assert.equal(waited.task.result.text, "Done after B's restart");
});

test("B restart: a task whose token was revoked meanwhile is stopped, not carried on", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Revoked while B was down" });
  await h.restartExecutorB({ beforeStart: () => h.tokenStoreB.revoke(h.minted.record.id) });
  assert.ok(h.cancelsB.some((c) => c.channelId === task.workerChannelId));
});

test("a worker killed on B ends its task on A as failed, with why", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", workerWatch: { intervalMs: 10, goneMs: 40, state: async () => "none" } });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Gets killed" });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "failed");
  assert.equal(waited.task.error, WORKER_RESTARTED);
  assert.equal(h.getExecutorB().liveCount(h.minted.record.id), 0, "its slot on B is free again");
});

test("a host out of reach for too long ends its tasks; one that comes back in time doesn't", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", limitsA: { linkLostMs: 400 } });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Long" });
  h.dropAllSocketsB(); // reconnects within 120 ms
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await h.callA("orch_status", { taskId: task.taskId })).task.status, "starting");
  h.stopServerB();
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 3_000 });
  assert.equal(waited.task.status, "failed");
  assert.match(waited.task.error, /out of reach/);
});

test("A restart mid-task: the remote task resyncs instead of being interrupted, and its result still arrives", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Survive A's restart" });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));

  assert.equal(await h.restartA(), 1, "one agent with live remote tasks");
  const during = await h.callA("orch_status", { taskId: task.taskId });
  assert.equal(during.task.status, "running", "not interrupted (close() saved the running status)");
  assert.equal(during.task.remoteSeq, 1, "and the last peer seq it had seen");
  assert.match(during.task.transcript.map((e) => e.text).join("\n"), /resyncing with m1/);
  for (let i = 0; i < 60 && !/Resynced with m1/.test(JSON.stringify((await h.callA("orch_status", { taskId: task.taskId })).task.transcript)); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.match(JSON.stringify((await h.callA("orch_status", { taskId: task.taskId })).task.transcript), /Resynced with m1 \(running\)/);
  assert.equal(h.cancelsB.length, 0, "B's worker was never stopped");

  // The worker finishes after A came back: the result reaches A's orch_wait.
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Done after the restart" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "completed");
  assert.match(waited.task.result.text, /Done after the restart/);
  assert.equal(h.wakesA.length, 0, "no completion wake unless asked for");
});

test("A restart: a turn that ended while A was down is replayed by delegate.sync, and wakeOnDone wakes the parent chat", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Finish while A is down", wakeOnDone: true });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  // Let A see turn_start (seq 1 on B), so the resync replays only what came after.
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));

  await h.restartA({
    beforeStart: async () => {
      // A is down: the worker replies and B records turn_done for nobody.
      await new Promise((r) => setTimeout(r, 50));
      await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Finished while you were away" });
      exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
    },
  });
  for (let i = 0; i < 80 && !h.wakesA.length; i++) await new Promise((r) => setTimeout(r, 25));
  const st = await h.callA("orch_status", { taskId: task.taskId });
  assert.equal(st.task.status, "completed");
  assert.match(st.task.result.text, /Finished while you were away/);
  assert.equal(h.wakesA.length, 1, "one completion wake");
  const wake = h.wakesA[0];
  assert.equal(wake.workerPubkey, h.orchAgent.pubkey, "the parent agent is woken");
  assert.equal(wake.channelId, h.parentChat);
  assert.match(wake.prompt, /ended: completed/);
  assert.match(wake.prompt, /Finished while you were away/);
  assert.match(wake.wakeId, new RegExp(task.taskId));
});

test("A restart: a follow-up queued with orch_steer before the restart is still sent after the turn ends", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "First part" });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "Second part, queued before the restart" });
  await h.restartA();
  for (let i = 0; i < 60 && !/Resynced/.test(JSON.stringify((await h.callA("orch_status", { taskId: task.taskId })).task.transcript)); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal((await h.callA("orch_status", { taskId: task.taskId })).task.steerQueued, 1);

  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Part one done" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  for (let i = 0; i < 80 && !h.wakesB.some((w) => /Second part/.test(w.prompt)); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(h.wakesB.some((w) => /Second part, queued before the restart/.test(w.prompt)), "B got the follow-up");

  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  await new Promise((r) => setTimeout(r, 30));
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Part two done" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "completed");
  assert.match(waited.task.result.text, /Part one done[\s\S]*Part two done/);
});

test("A restart while a refused follow-up waits to be posted again: it is still sent, once", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", limitsA: { postRetryMs: 10 } });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Part one" });
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "Part two" });
  const turnDone = async (content) => {
    await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content });
    h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  };
  const real = h.relay.postMessage;
  const refusals = ["retry in 20ms", "retry in 20ms", "retry in 60s"];
  h.relay.postMessage = async (req) => {
    if (req.pubkey === h.orchAgent.pubkey && refusals.length) throw new Error(`rate-limited: quota exceeded; ${refusals.shift()}`);
    return real(req);
  };
  await turnDone("Part one done");
  assert.ok(await waitFor(() => refusals.length === 0), "refused twice, then told to wait longer");
  await h.restartA();
  assert.ok(await waitFor(() => h.wakesB.length === 2), "the follow-up reached the worker");
  assert.match(h.wakesB[1].prompt, /Part two/);
  await turnDone("Part two done");
  const { task: done } = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(done.status, "completed");
  assert.equal(done.result.text, "Part one done\n\nPart two done");
  assert.equal(h.relay.chats.get(task.workerChannelId).messages.filter((m) => m.content === "Part two").length, 1);
});

test("A restart: a task saved before remoteSeq existed is interrupted as before (no whole-history replay)", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Old record" });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));
  await h.restartA({
    beforeStart: async () => {
      const file = path.join(h.dirA, "orchestrator", `${h.orchAgent.pubkey}.json`);
      const saved = JSON.parse(await fs.readFile(file, "utf8"));
      for (const rec of saved.tasks) delete rec.remoteSeq;
      await fs.writeFile(file, JSON.stringify(saved));
    },
  });
  const st = await h.callA("orch_status", { taskId: task.taskId });
  assert.equal(st.task.status, "interrupted");
});

test("cancel: a remote task cancelled before its resume re-attaches is stopped on the peer, and wakeOnDone stays quiet", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Cancel during resume", wakeOnDone: true });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));
  // Cancel as the new orchestrator loads the task, before its resume re-attaches a driver.
  let cancelled;
  await h.restartA({ afterCreate: async () => { cancelled = await h.callA("orch_cancel", { taskId: task.taskId }); } });
  assert.equal(cancelled.status, "cancelled");
  for (let i = 0; i < 80 && !h.cancelsB.some((c) => c.channelId === task.workerChannelId); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(h.cancelsB.some((c) => c.channelId === task.workerChannelId), "B stopped the worker");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.wakesA.length, 0, "the parent's own cancel wakes nobody");
});

test("A restart while a turn_done is still being handled: the peer replays it, so the result isn't lost", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Restart mid-handling" });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  for (let i = 0; i < 40 && (await h.callA("orch_status", { taskId: task.taskId })).task.status !== "running"; i++) await new Promise((r) => setTimeout(r, 25));
  // The worker's reply is on the relay but A's watch missed it, so handling turn_done reads it
  // back, and that read is slow the first time.
  h.relay.chats.get(task.workerChannelId).messages.push({
    id: bytesToHex(randomBytes(32)), pubkey: h.workerHost.pubkey, kind: 9, created_at: Math.floor(Date.now() / 1000),
    tags: [["h", task.workerChannelId]], content: "Reply read back after the restart",
  });
  const realGet = h.relay.getMessages;
  let slow = true;
  h.relay.getMessages = async (args) => {
    if (slow) {
      slow = false;
      await new Promise((r) => setTimeout(r, 300));
    }
    return realGet(args);
  };
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  await new Promise((r) => setTimeout(r, 60)); // A is inside onTurnDone's slow read
  await h.restartA();
  const waited = await h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  assert.equal(waited.task.status, "completed");
  assert.match(waited.task.result.text, /Reply read back after the restart/);
});

test("wakeOnDone: no wake while the parent is already in orch_wait for the task", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Waited on", wakeOnDone: true });
  const exB = h.getExecutorB();
  const waiting = h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "Answer" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });
  assert.equal((await waiting).task.status, "completed");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.wakesA.length, 0);
});

test("A restart: B lost the task (no record) settles it interrupted; a queued remote task is requeued, not dropped", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", maxConcurrency: 1 });
  const t1 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Lost on B" });
  const t2 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Queued behind it" });
  assert.equal(t2.status, "queued");
  // Both hosts restart, and B has lost its record of the task, so its sync says "interrupted".
  await h.restartA({ beforeStart: () => h.restartExecutorB({ beforeStart: () => fs.rm(path.join(h.dirB, "delegate"), { recursive: true }) }) });
  const w1 = await h.callA("orch_wait", { taskId: t1.taskId, timeoutMs: 5_000 });
  assert.equal(w1.task.status, "interrupted");
  // The freed slot starts the queued task on B.
  for (let i = 0; i < 80 && h.wakesB.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.match(h.wakesB.at(-1).prompt, /Queued behind it/);
  const st2 = await h.callA("orch_status", { taskId: t2.taskId });
  assert.ok(["starting", "running"].includes(st2.task.status), st2.task.status);
});

test("B at maxConcurrency queues on A and dispatches once slot frees", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", maxConcurrency: 1 });
  const t1 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "First" });
  assert.equal(t1.status, "starting");

  const t2 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Second" });
  assert.equal(t2.status, "queued");
  assert.equal(h.wakesB.length, 1);

  // Finish t1 -> t2 should automatically start on B.
  const exB = h.getExecutorB();
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: t1.workerChannelId, content: "One" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" });

  for (let i = 0; i < 60 && h.wakesB.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.wakesB.length, 2);
  assert.match(h.wakesB[1].prompt, /Second/);
});

test("revocation cancels live tasks on B, fails queued tasks on A, and reports error in capabilities", async (t) => {
  const h = await setupTwoHosts(t, { access: "host", maxConcurrency: 1 });
  const t1 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Running" });
  const t2 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Queued" });
  assert.equal(t2.status, "queued");

  // Revoke token on B and drop access.
  await h.tokenStoreB.revoke(h.minted.record.id);
  await h.getExecutorB().dropToken(h.minted.record.id, "revoked");
  h.dropAllSocketsB();

  const w1 = await h.callA("orch_wait", { taskId: t1.taskId, timeoutMs: 5_000 });
  assert.equal(w1.task.status, "failed");
  assert.match(w1.task.error, /revoked/i);

  // Re-checking capabilities notices revocation and fails queued t2.
  const caps = await h.callA("orch_capabilities");
  assert.equal(caps.hosts[0].online, false);
  assert.equal(caps.hosts[0].error, "revoked");

  const w2 = await h.callA("orch_wait", { taskId: t2.taskId, timeoutMs: 5_000 });
  assert.equal(w2.task.status, "failed");
});

test("cancel sends delegate.cancel on B and per-host auth failure does not pollute local runtime", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });

  // Cancel test.
  const t1 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Cancel me" });
  const cancelP = h.callA("orch_cancel", { taskId: t1.taskId });
  for (let i = 0; i < 40 && h.cancelsB.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(h.cancelsB.some((c) => c.channelId === t1.workerChannelId));
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: t1.workerChannelId,
    stopReason: "cancelled",
  });
  const cancelled = await cancelP;
  assert.equal(cancelled.status, "cancelled");

  // Auth error on B's hermes must NOT mark A's local hermes unavailable!
  const t2 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "hermes", prompt: "Auth fail" });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: t2.workerChannelId,
    runtime: "hermes",
    error: "Authentication required",
  });
  const w2 = await h.callA("orch_wait", { taskId: t2.taskId, timeoutMs: 5_000 });
  assert.equal(w2.task.status, "failed");

  const caps = await h.callA("orch_capabilities");
  const localHermes = caps.runtimes.find((r) => r.id === "hermes");
  const remoteHermes = caps.hosts[0].runtimes.find((r) => r.id === "hermes");
  assert.equal(localHermes.available, true, "local runtime must remain available");
  assert.equal(remoteHermes.available, false, "remote runtime on m1 should be marked unavailable");
});

test("security: sandboxed access, workspace realpath jail, auth event verification, and cross-token isolation", async (t) => {
  // 1. access: "sandboxed" hides host-runner workers and defaults to the single Docker worker.
  const h = await setupTwoHosts(t, { access: "sandboxed", workspaces: ["~/projects"] });
  const caps = await h.callA("orch_capabilities");
  assert.deepEqual(
    caps.hosts[0].agents.map((a) => a.name),
    ["M1Box"],
    "sandboxed delegate token must expose only Docker-runner agents",
  );

  // Attempting to specify the host-runner agent is refused.
  await assert.rejects(
    () => h.callA("orch_delegate", { host: "m1", agent: h.workerHost.pubkey, runtime: "claude", prompt: "nope" }),
    /not eligible/i,
  );

  // Workspace inside allowed prefix succeeds; outside or symlink escape is refused.
  const okTask = await h.callA("orch_delegate", {
    host: "m1",
    runtime: "claude",
    prompt: "Allowed ws",
    workspace: h.allowedExtraWs,
  });
  assert.equal(okTask.workspace, await fs.realpath(h.allowedExtraWs));
  await h.callA("orch_cancel", { taskId: okTask.taskId });

  const outsideDir = path.join(h.dirB, "outside-secret");
  await fs.mkdir(outsideDir, { recursive: true });
  await assert.rejects(
    () => h.callA("orch_delegate", { host: "m1", runtime: "claude", prompt: "bad ws", workspace: outsideDir }),
    /outside the allowed directories/i,
  );

  // Symlink inside allowed prefix pointing into forbidden buzz-sandboxes or outside is rejected!
  const sandboxDir = path.join(h.dirB, "buzz-sandboxes", "friend1");
  await fs.mkdir(sandboxDir, { recursive: true });
  const escapeLink = path.join(h.allowedExtraWs, "escape-link");
  await fs.symlink(sandboxDir, escapeLink);
  await assert.rejects(
    () =>
      resolveDelegateWorkspace({
        requested: escapeLink,
        workerPubkey: h.workerDocker.pubkey,
        workDir: h.workB,
        allowedPrefixes: [path.join(h.dirB, "projects")],
        forbiddenDirs: [path.join(h.dirB, "buzz-sandboxes"), h.dataB, h.cfgB],
        homeDir: h.dirB,
      }),
    /forbidden host directory/i,
  );

  // 2. Auth event negative checks: tampered, stale, replayed, wrong owner, wrong machine.
  const ref = `${h.machineA}:task-sec-1`;
  const ch = randomUUID();
  const authTag = makeAuthTag(h.owner.secret, h.owner.pubkey, h.orchAgent.pubkey);
  const validEv = buildDelegateAuthEvent({
    secretKey: h.orchAgent.secret,
    authTag,
    targetMachineId: h.machineB,
    ref,
    channelId: ch,
    workerPubkey: h.workerDocker.pubkey,
  });
  const cache = new Map();
  verifyDelegateAuthEvent({
    event: validEv,
    targetMachineId: h.machineB,
    expectedOwnerPubkey: h.owner.pubkey,
    ref,
    channelId: ch,
    workerPubkey: h.workerDocker.pubkey,
    replayCache: cache,
  });
  // Replay must fail!
  assert.throws(
    () =>
      verifyDelegateAuthEvent({
        event: validEv,
        targetMachineId: h.machineB,
        expectedOwnerPubkey: h.owner.pubkey,
        ref,
        channelId: ch,
        workerPubkey: h.workerDocker.pubkey,
        replayCache: cache,
      }),
    /Replayed/,
  );
  // Stale timestamp (>120s) fails.
  const staleEv = buildDelegateAuthEvent({
    secretKey: h.orchAgent.secret,
    authTag,
    targetMachineId: h.machineB,
    ref,
    channelId: ch,
    workerPubkey: h.workerDocker.pubkey,
    created_at: Math.floor(Date.now() / 1000) - 300,
  });
  assert.throws(
    () =>
      verifyDelegateAuthEvent({
        event: staleEv,
        targetMachineId: h.machineB,
        expectedOwnerPubkey: h.owner.pubkey,
        ref,
        channelId: ch,
        workerPubkey: h.workerDocker.pubkey,
      }),
    /outside ±120s/,
  );
  // Wrong owner attestation fails.
  assert.throws(
    () =>
      verifyDelegateAuthEvent({
        event: validEv,
        targetMachineId: h.machineB,
        expectedOwnerPubkey: h.otherOwner.pubkey,
        ref,
        channelId: ch,
        workerPubkey: h.workerDocker.pubkey,
      }),
    /owner does not match/,
  );
  // Tampered signature fails.
  assert.throws(
    () =>
      verifyDelegateAuthEvent({
        event: { ...validEv, content: "tampered" },
        targetMachineId: h.machineB,
        expectedOwnerPubkey: h.owner.pubkey,
        ref,
        channelId: ch,
        workerPubkey: h.workerDocker.pubkey,
      }),
    /signature/,
  );

  // 3. Route validation rejects non-loopback ws:// and iroh node id mismatch.
  assert.throws(() => validateRoutes([{ type: "wss", url: "ws://192.168.1.50:8467" }]), /Insecure ws:\/\//);
  assert.doesNotThrow(() => validateRoutes([{ type: "wss", url: "wss://m1.example.com/_buzz-host" }]));
  assert.throws(
    () =>
      decodeLinkBlob(
        encodeLinkBlob({
          machineId: h.machineB,
          name: "m1",
          routes: [{ type: "iroh", nodeId: "nodeA", endpointAddr: "addrA" }],
          irohNodeId: "nodeA",
          token: h.minted.token,
        }) + "corrupted",
      ),
    /Invalid link blob/,
  );
});

test("CLI round-trip: create-delegate prints pairing blob, links CLI adds/lists/tests/updates/removes", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const out = [];
  const err = [];
  const io = { out: (l) => out.push(l), err: (l) => err.push(l) };

  // 1. Mint delegate token via tokens-cli.mjs
  const code1 = await runTokens(
    [
      "create-delegate",
      "--label",
      "cli-link",
      "--owner",
      h.owner.pubkey,
      "--access",
      "host",
      "--runtimes",
      "claude,hermes",
      "--expires",
      "30d",
      "--url",
      h.serverUrlB,
      "--json",
    ],
    {
      tokensFile: path.join(h.dirB, "tokens.json"),
      configFile: path.join(h.dirB, "config.json"),
      machineIdFile: path.join(h.dirB, "machine-id"),
      runDir: path.join(h.dirB, "run-empty"),
      ...io,
    },
  );
  assert.equal(code1, 0, err.join("\n"));
  const minted = JSON.parse(out.join("\n"));
  assert.match(minted.token, /^bhd_[0-9a-f]{48}$/);
  assert.match(minted.pairingBlob, /^buzz-host-link:v1:/);
  assert.equal(isTokenExpired(minted.record), false);

  // Overwrite machineId in blob to match running host B's machineId for live test.
  const blobForB = encodeLinkBlob({
    machineId: h.machineB,
    name: "m1-cli",
    routes: [{ type: "wss", url: h.serverUrlB }],
    token: minted.token,
  });

  const linksFile = path.join(h.dirA, "cli-links.json");
  const runL = async (argv) => {
    const o = [];
    const e = [];
    const code = await runLinks(argv, { linksFile, configFile: path.join(h.dirA, "none.json"), out: (l) => o.push(l), err: (l) => e.push(l) });
    return { code, out: o.join("\n"), err: e.join("\n") };
  };

  const added = await runL(["add", blobForB, "--json"]);
  assert.equal(added.code, 0, added.err);
  const addJson = JSON.parse(added.out);
  assert.equal(addJson.link.name, "m1-cli");
  assert.equal(addJson.link.token, undefined, "links output must never leak bearer secret");

  const listed = await runL(["list", "--json"]);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(JSON.parse(listed.out).links.length, 1);
  assert.ok(!listed.out.includes(minted.token), "list must never include token secret");

  const tested = await runL(["test", "m1-cli", "--json"]);
  assert.equal(tested.code, 0, tested.err);
  const testJson = JSON.parse(tested.out);
  assert.equal(testJson.ok, true);
  assert.equal(testJson.hello.machineId, h.machineB);

  const updated = await runL(["update", "m1-cli", "--name", "m1-renamed", "--json"]);
  assert.equal(updated.code, 0, updated.err);
  assert.equal(JSON.parse(updated.out).link.name, "m1-renamed");

  const removed = await runL(["remove", "m1-renamed", "--json"]);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(JSON.parse((await runL(["list", "--json"])).out).links.length, 0);
});

test("security: cross-token isolation on B and fail-fast when remote host is offline", async (t) => {
  const h = await setupTwoHosts(t, { access: "host" });
  const t1 = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Owned by tok1" });

  // Mint a second delegate token for the same owner and try to touch t1's ref.
  const tok2 = await h.tokenStoreB.createDelegate({
    label: "other-peer",
    ownerPubkey: h.owner.pubkey,
    access: "host",
  });
  const exB = h.getExecutorB();
  const sess2 = { authenticated: true, role: "delegate", tokenId: tok2.record.id, ownerPubkey: h.owner.pubkey };
  await assert.rejects(() => exB.methods["delegate.cancel"]({}, { ref: t1.remoteRef }, sess2), /not found/);
  await assert.rejects(() => exB.methods["delegate.followup"]({}, { ref: t1.remoteRef, prompt: "hijack" }, sess2), /not active/);
  const sync2 = await exB.methods["delegate.sync"]({}, { refs: [t1.remoteRef] }, sess2);
  assert.equal(sync2.tasks[0].phase, "unknown");

  // Offline host fails fast on orch_delegate without queuing.
  const deadLink = await h.linkManagerA.add({
    blob: encodeLinkBlob({
      machineId: randomUUID(),
      name: "deadbox",
      routes: [{ type: "wss", url: "ws://127.0.0.1:1" }],
      token: tok2.token,
    }),
  });
  assert.equal(deadLink.link.name, "deadbox");
  await assert.rejects(
    () => h.callA("orch_delegate", { host: "deadbox", runtime: "claude", prompt: "hello?" }),
    /unreachable/i,
  );
  const listed = await h.callA("orch_list", { status: "queued" });
  assert.equal(listed.tasks.length, 0, "offline host must fail fast, not queue");
});

// ---------- sleeping remote workers (lazy pool never read the wake file) ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => fs.access(p).then(() => true, () => false);
const nudgesIn = (h, channelId) =>
  (h.relay.chats.get(channelId)?.messages ?? []).filter((m) =>
    m.tags.some((tg) => tg[0] === "t" && tg[1] === "buzz.orch.nudge"),
  );
async function waitFor(pred, ms = 2_000) {
  for (let waited = 0; waited < ms; waited += 20) {
    if (await pred()) return true;
    await sleep(20);
  }
  return Boolean(await pred());
}

test("remote wake: an unclaimed wake on B gets claimed back and A mentions the sleeping worker once", async (t) => {
  const h = await setupTwoHosts(t, { wakeFiles: true, wakeNudgeMs: 60 });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Say hi" });
  const wakePath = h.wakesB[0].path;
  assert.ok(wakePath);

  assert.ok(await waitFor(() => nudgesIn(h, task.workerChannelId).length === 1), "A posts one nudge");
  assert.equal(await exists(wakePath), false, "B claimed the wake file back");
  const [nudge] = nudgesIn(h, task.workerChannelId);
  assert.equal(nudge.pubkey, h.orchAgent.pubkey);
  assert.ok(nudge.tags.some((tg) => tg[0] === "p" && tg[1] === h.workerHost.pubkey), "nudge p-tags the worker");
  assert.match(nudge.content, /^@M1Host please do the task above\./);

  // The mention woke the worker; it runs once and replies.
  const exB = h.getExecutorB();
  const waitP = h.callA("orch_wait", { taskId: task.taskId, timeoutMs: 3_000 });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId, runtime: "claude" });
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "hi" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", {
    channel: task.workerChannelId,
    runtime: "claude",
    stopReason: "end_turn",
  });
  const waited = await waitP;
  assert.equal(waited.task.status, "completed");
  assert.equal(waited.task.result.text, "hi", "the nudge is not counted as worker output");
  assert.equal(nudgesIn(h, task.workerChannelId).length, 1);
});

test("remote wake: no nudge when the worker already claimed the wake file", async (t) => {
  const h = await setupTwoHosts(t, { wakeFiles: true, wakeNudgeMs: 60 });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Say hi" });
  await fs.unlink(h.wakesB[0].path); // buzz-acp's claim
  await sleep(250);
  assert.equal(nudgesIn(h, task.workerChannelId).length, 0);
});

test("remote wake: no nudge once the worker's turn has started", async (t) => {
  const h = await setupTwoHosts(t, { wakeFiles: true, wakeNudgeMs: 60 });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "Say hi" });
  h.getExecutorB().onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  await sleep(250);
  assert.equal(nudgesIn(h, task.workerChannelId).length, 0);
});

test("remote wake: a follow-up the sleeping worker missed gets its own follow-up nudge", async (t) => {
  const h = await setupTwoHosts(t, { wakeFiles: true, wakeNudgeMs: 60 });
  const task = await h.callA("orch_delegate", { host: "m1", agent: "M1Host", runtime: "claude", prompt: "First" });
  const exB = h.getExecutorB();
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_start", { channel: task.workerChannelId });
  await h.callA("orch_steer", { taskId: task.taskId, prompt: "Second" });
  await h.relay.postMessage({ pubkey: h.workerHost.pubkey, channelId: task.workerChannelId, content: "one" });
  exB.onProxyTurnEvent(h.workerHost.pubkey, "_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" });

  assert.ok(await waitFor(() => h.wakesB.length === 2), "follow-up wake dropped on B");
  assert.ok(await waitFor(() => nudgesIn(h, task.workerChannelId).length === 1), "follow-up nudge posted");
  assert.equal(await exists(h.wakesB[1].path), false);
  assert.match(nudgesIn(h, task.workerChannelId)[0].content, /please do the follow-up above/);
});
