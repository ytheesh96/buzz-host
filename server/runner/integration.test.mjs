import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decrypt, getConversationKey } from "../nip44.mjs";
import { bytesToHex, hexToBytes, schnorr } from "../noble.mjs";
import { signEvent } from "../attention-relay.mjs";
import { buildTurns } from "../../plugin/src/activity.js";
import { createRunner, scrubMcpEnv } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { writeSandboxEnv } from "../sandbox/docker.mjs";
import { createHost } from "../../cli/host.mjs";
import { runHarness } from "../../cli/harness.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENT_RUN = path.join(REPO_ROOT, "server", "agent-run");

const AGENT_SK = "11".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "22".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const STRANGER_SK = "33".repeat(32);
const CHANNEL = "22222222-2222-4222-8222-222222222222";

// `hScoped`: like the real relay, an `h`-tagged chat event reaches only
// subscriptions filtered by that channel (`#h`), never a bare `#p` one. The
// relay's own membership notices (also `h`-tagged) still reach `#p` filters.
const NOTICE_KINDS = [44100, 44101];
// `failMembershipQueries`: how many kind:39002 queries the relay refuses (CLOSED) first, as a relay
// that is still starting up or rate-limiting does right after a reboot.
function createFakeRelay({ memberships = [CHANNEL], hScoped = false, failMembershipQueries = 0 } = {}) {
  const published = [];
  const queries = [];
  const authEvents = [];
  const subs = new Map();
  // Events the relay already holds: a new subscription's REQ replays the ones its filter matches.
  const stored = [];
  const reqs = [];
  let activeSocket = null;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      activeSocket = this;
      queueMicrotask(() => {
        this.emit("open", {});
        this.emit("message", { data: JSON.stringify(["AUTH", "challenge-123"]) });
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    send(raw) {
      const frame = JSON.parse(raw);
      const [type, a, b] = frame;
      if (type === "AUTH") {
        authEvents.push(a);
        this.emit("message", { data: JSON.stringify(["OK", a.id, true, ""]) });
      } else if (type === "REQ") {
        if (a.startsWith("q-")) queries.push(b); else { subs.set(a, b); reqs.push({ id: a, filter: b }); }
        if (!a.startsWith("q-")) {
          for (const event of stored.filter((e) => matches(b, e))) this.emit("message", { data: JSON.stringify(["EVENT", a, event]) });
        }
        if (b?.kinds?.includes(39002) && a.startsWith("q-") && failMembershipQueries > 0) {
          failMembershipQueries--;
          this.emit("message", { data: JSON.stringify(["CLOSED", a, "rate-limited: quota exceeded; retry in 4s"]) });
        } else if (b?.kinds?.includes(39002) && a.startsWith("q-")) {
          for (const ch of memberships.filter((id) => !b["#d"] || b["#d"].includes(id))) {
            const mem = signEvent(OWNER_SK, { kind: 39002, tags: [["d", ch], ["p", AGENT_PK]], content: "" });
            this.emit("message", { data: JSON.stringify(["EVENT", a, mem]) });
          }
          this.emit("message", { data: JSON.stringify(["EOSE", a]) });
        } else if (a.startsWith("q-")) {
          this.emit("message", { data: JSON.stringify(["EOSE", a]) });
        }
      } else if (type === "CLOSE") {
        subs.delete(a);
      } else if (type === "EVENT") {
        published.push(a);
        this.emit("message", { data: JSON.stringify(["OK", a.id, true, ""]) });
      }
    }
    close() {
      this.emit("close", {});
    }
  }

  function matches(filter, event) {
    if (filter.kinds?.length && !filter.kinds.includes(event.kind)) return false;
    if (filter.since !== undefined && Number(event.created_at) < filter.since) return false;
    const h = event.tags?.find((t) => t[0] === "h")?.[1];
    if (filter["#h"]?.length && !filter["#h"].includes(h)) return false;
    if (filter["#p"]?.length && !event.tags?.some((t) => t[0] === "p" && filter["#p"].includes(t[1]))) return false;
    return true;
  }

  // Server-side CLOSED, as the relay sends when it evicts a channel's live subscriptions on archive.
  function closeChannelSubs(channelId, reason = "restricted: channel access revoked") {
    for (const [subId, filter] of [...subs.entries()]) {
      if (!filter["#h"]?.includes(channelId)) continue;
      subs.delete(subId);
      activeSocket?.emit("message", { data: JSON.stringify(["CLOSED", subId, reason]) });
    }
  }

  function deliver(event) {
    for (const [subId, filter] of subs.entries()) {
      if (subId.startsWith("q-")) continue;
      if (filter.kinds?.length && !filter.kinds.includes(event.kind)) continue;
      if (hScoped && !NOTICE_KINDS.includes(event.kind) && event.tags?.some((t) => t[0] === "h") && !filter["#h"]?.length) continue;
      if (filter["#h"]?.length) {
        const h = event.tags?.find((t) => t[0] === "h")?.[1];
        if (!filter["#h"].includes(h)) continue;
      }
      if (filter["#p"]?.length) {
        const hasP = event.tags?.some((t) => t[0] === "p" && filter["#p"].includes(t[1]));
        if (!hasP) continue;
      }
      activeSocket?.emit("message", { data: JSON.stringify(["EVENT", subId, event]) });
      return;
    }
  }

  return { WebSocketImpl: FakeWebSocket, published, authEvents, subs, queries, reqs, stored, deliver, closeChannelSubs };
}

function sendControl(sockPath, req) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
    sock.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        sock.end();
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    });
    sock.on("error", reject);
  });
}

test("end-to-end: fake relay + mock driver runs mention, drops stranger, publishes activity/usage, executes wake & control ops", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-e2e-"));
  const controlDir = path.join(dir, `${AGENT_PK.slice(0, 16)}.d`);
  const wakeDir = path.join(dir, "wake");
  const freshDir = path.join(dir, "fresh");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const driver = createMockDriver({
    script: [
      {
        text: "All green!",
        usage: { input_tokens: 250, output_tokens: 75, cost_usd: 0.002 },
        onStart: (opts) => {
          opts.onEvent?.({ type: "tool_start", id: "tool-1", title: "Check status", kind: "execute" });
          opts.onEvent?.({ type: "tool_result", id: "tool-1", is_error: false });
        },
      },
      { text: "Wake handled." },
    ],
  });
  const hostEvents = [];
  const fallbacks = [];

  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_HOST_CONTROL_DIR: controlDir,
      BUZZ_ACP_WAKE_DIR: wakeDir,
      BUZZ_ACP_FRESH_SESSION_DIR: freshDir,
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_MCP_COMMAND: "/opt/buzz/mcp/buzz",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async (info) => { fallbacks.push(info.result.text); return true; },
    batchWindowMs: 15,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(() => runner.stop());

  await runner.start();

  // Verify NIP-42 AUTH included the NIP-OA auth tag
  assert.equal(fakeRelay.authEvents.length, 1);
  assert.ok(fakeRelay.authEvents[0].tags.some((tag) => tag[0] === "auth" && tag[1] === OWNER_PK));

  // Send channel metadata (kind:39000) marking Solo chat
  const metaEvent = signEvent(OWNER_SK, {
    kind: 39000,
    tags: [["d", CHANNEL], ["name", "Test Solo"], ["t", "buzz.solo"]],
    content: "",
  });
  fakeRelay.deliver(metaEvent);

  // Stranger mention must be ignored under owner-only
  const strangerEv = signEvent(STRANGER_SK, {
    kind: 9,
    tags: [["h", CHANNEL], ["p", AGENT_PK]],
    content: "Stranger message",
  });
  fakeRelay.deliver(strangerEv);

  // Owner mention triggers full turn
  const ownerEv = signEvent(OWNER_SK, {
    kind: 9,
    tags: [["h", CHANNEL], ["p", AGENT_PK]],
    content: "Check deploy status",
  });
  fakeRelay.deliver(ownerEv);

  // Wait for turn completion
  for (let i = 0; i < 40 && !hostEvents.some((e) => e.name === "_acp_turn_done"); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const doneEv = hostEvents.find((e) => e.name === "_acp_turn_done");
  assert.ok(doneEv, "expected _acp_turn_done notification");
  assert.equal(doneEv.args.stopReason, "end_turn");
  assert.equal(doneEv.args.fallbackPosted, true);
  assert.deepEqual(fallbacks, ["All green!"]);

  // Verify MCP env never leaks BUZZ_PRIVATE_KEY
  const openCall = driver.calls.find((c) => c.method === "open");
  assert.ok(openCall.options.mcp);
  assert.equal(openCall.options.mcp.env.some((e) => e.name === "BUZZ_PRIVATE_KEY"), false);
  assert.equal(scrubMcpEnv([{ name: "BUZZ_PRIVATE_KEY", value: "sec" }, { name: "BUZZHOST_CHAT", value: CHANNEL }]).length, 1);

  // Verify kind:24200 activity frames rebuild cleanly in plugin/src/activity.js buildTurns
  const ownerConvKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const activityEvents = fakeRelay.published.filter((e) => e.kind === 24200);
  assert.ok(activityEvents.length >= 4);
  const turns = buildTurns(
    activityEvents.map((e) => ({ agent: AGENT_PK, createdAt: e.created_at, plaintext: decrypt(e.content, ownerConvKey) })),
    AGENT_PK,
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, "Check deploy status");
  assert.equal(turns[0].reply, "All green!");
  assert.equal(turns[0].outcome, "end_turn");
  assert.equal(turns[0].ended, true);

  // Verify kind:44200 usage event was published
  const usageEvents = fakeRelay.published.filter((e) => e.kind === 44200);
  assert.equal(usageEvents.length, 1);
  const usagePayload = JSON.parse(decrypt(usageEvents[0].content, ownerConvKey));
  assert.equal(usagePayload.turn.inputTokens, 250);

  // Verify turn-authors.json recorded owner (never stranger)
  const turnAuthors = JSON.parse(await fs.readFile(path.join(dir, "turn-authors.json"), "utf8"));
  assert.equal(turnAuthors[CHANNEL].author, OWNER_PK);

  // Drop a wake file -> wake scanner executes turn and writes results/<id>.json
  await fs.mkdir(wakeDir, { recursive: true });
  await fs.writeFile(
    path.join(wakeDir, `${Date.now()}-wake-e2e.json`),
    JSON.stringify({ id: "wake-e2e", channel: CHANNEL, prompt: "Periodic check" }),
  );
  await runner.wakes.scanOnce();
  for (let i = 0; i < 40; i++) {
    const exists = await fs.stat(path.join(wakeDir, "results", "wake-e2e.json")).then(() => true, () => false);
    if (exists) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const wakeRes = JSON.parse(await fs.readFile(path.join(wakeDir, "results", "wake-e2e.json"), "utf8"));
  assert.equal(wakeRes.outcome, "ok");

  // Control socket works live
  const sock = runner.control.paths[0];
  const stateReply = await sendControl(sock, { op: "state", channel: CHANNEL, detail: true });
  assert.equal(stateReply.state, "idle");
  assert.equal(stateReply.hasSession, true);
  // `buzz-host update` asks whether any turn runs before restarting the agent.
  assert.deepEqual(await sendControl(sock, { op: "busy" }), { busy: false, turns: 0, wakes: 0 });
  const compactReply = await sendControl(sock, { op: "compact", channel: CHANNEL });
  assert.equal(compactReply.compacted, true);
});

test("end-to-end: an agent with an MCP server list opens sessions with buzz + its servers (proxy entries, strict, no values)", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-e2e-mcp-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const secret = "ghp_e2emcpvalue0123456789abcdef";
  const slot = "0123456789abcdef";
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ mcpServers: {
    servers: [
      { name: "files", enabled: true, slot, transport: "stdio", command: "npx", args: ["-y", "files-mcp"], env: ["TOKEN"] },
      { name: "off", enabled: false, slot: "fedcba9876543210", transport: "http", url: "https://example.com/mcp", headers: [] },
    ],
    enabledInherited: [],
  } }), { mode: 0o600 });
  await fs.writeFile(path.join(dir, "mcp-values.json"), JSON.stringify({ version: 1, values: { [`BUZZMCP_${slot.toUpperCase()}_544F4B454E`]: secret } }), { mode: 0o600 });
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const driver = createMockDriver({ script: [{ text: "ok" }] });
  const hostEvents = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_HOST_CONTROL_DIR: path.join(dir, `${AGENT_PK.slice(0, 16)}.d`),
      BUZZ_ACP_WAKE_DIR: path.join(dir, "wake"),
      BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_MCP_COMMAND: "/opt/buzz/mcp/buzz",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => true,
    batchWindowMs: 15,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 39000, tags: [["d", CHANNEL], ["name", "Test Solo"], ["t", "buzz.solo"]], content: "" }));
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "use your tools" }));
  for (let i = 0; i < 100 && !hostEvents.some((e) => e.name === "_acp_turn_done"); i++) await new Promise((r) => setTimeout(r, 20));
  const openCall = driver.calls.find((c) => c.method === "open");
  assert.ok(openCall, "a session opened");
  const { mcp, mcpStrict } = openCall.options;
  assert.equal(mcpStrict, true);
  assert.deepEqual(mcp.map((server) => server.name), ["buzz", "files"]);
  assert.equal(mcp[0].command, "/opt/buzz/mcp/buzz");
  assert.ok(mcp[1].args.includes("--resolved") && mcp[1].args.includes("files"));
  assert.ok(!JSON.stringify(openCall.options).includes(secret), "no value in the session options");
  assert.ok(!JSON.stringify(openCall.options).includes(AGENT_SK));
  const resolved = JSON.parse(await fs.readFile(path.join(dir, "mcp", "servers.resolved.json"), "utf8"));
  assert.deepEqual(resolved.servers.map((s) => [s.name, s.transport.env.TOKEN]), [["files", secret]]);
});

test("late join: a kind:44100 notice re-reads kind:39002, subscribes the new channel from created_at - 60 and the mention there runs a turn", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-latejoin-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const LATE = "33333333-3333-4333-8333-333333333333";
  const NOT_MEMBER = "44444444-4444-4444-8444-444444444444";
  const RELAY_SK = "44".repeat(32);
  const memberships = [];
  const fakeRelay = createFakeRelay({ memberships, hScoped: true });
  const driver = createMockDriver({ script: [{ text: "Joined late and answering." }] });
  const hostEvents = [];
  const fallbacks = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async (info) => { fallbacks.push(info.result.text); return true; },
    batchWindowMs: 15,
    control: false,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();

  const channelSubs = (id) => [...fakeRelay.subs.values()].filter((f) => f["#h"]?.includes(id));
  const memberQueries = (id) => fakeRelay.queries.filter((f) => f.kinds?.includes(39002) && f["#d"]?.includes(id));
  const settle = async (done) => {
    for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  const notice = (kind, channel, createdAt) => signEvent(RELAY_SK, {
    kind,
    created_at: createdAt,
    tags: [["p", AGENT_PK], ["h", channel], ["t", "stream"]],
    content: JSON.stringify({ actor: OWNER_PK, channel_id: channel, type: kind === 44100 ? "member_added" : "member_removed" }),
  });

  // The runner subscribes to its own membership notices.
  assert.ok([...fakeRelay.subs.values()].some((f) => f.kinds?.includes(44100) && f.kinds?.includes(44101) && f["#p"]?.includes(AGENT_PK)));
  assert.equal(channelSubs(LATE).length, 0);

  // A 44100 for a channel whose kind:39002 doesn't list the agent is ignored.
  fakeRelay.deliver(notice(44100, NOT_MEMBER, Math.floor(Date.now() / 1000)));
  await settle(() => memberQueries(NOT_MEMBER).length > 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(memberQueries(NOT_MEMBER).length, 1);
  assert.equal(channelSubs(NOT_MEMBER).length, 0);

  // The agent is added after start: the relay pushes only the 44100. The
  // owner's mention was posted right before the add reached the runner, so
  // only the subscription's replay from created_at - 60 can deliver it.
  memberships.push(LATE);
  const addedAt = Math.floor(Date.now() / 1000);
  fakeRelay.stored.push(signEvent(OWNER_SK, { kind: 9, created_at: addedAt - 1, tags: [["h", LATE], ["p", AGENT_PK]], content: "You there?" }));
  fakeRelay.deliver(notice(44100, LATE, addedAt));
  await settle(() => channelSubs(LATE).length > 0);
  assert.equal(memberQueries(LATE).length, 1, "kind:39002 re-queried for the notice's channel");
  assert.equal(channelSubs(LATE).length, 1);
  assert.equal(channelSubs(LATE)[0].since, addedAt - 60, "replays from 60s before the notice");

  // The replayed pre-add mention runs a turn.
  await settle(() => hostEvents.some((e) => e.name === "_acp_turn_done"));
  assert.ok(hostEvents.some((e) => e.name === "_acp_turn_done"), "expected a turn in the late-joined channel");
  assert.deepEqual(fallbacks, ["Joined late and answering."]);

  // A duplicate notice neither re-queries nor double-subscribes (it only
  // re-sends the live REQ under the same id), and the replay runs no second turn.
  fakeRelay.deliver(notice(44100, LATE, addedAt + 1));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(memberQueries(LATE).length, 1);
  assert.equal(channelSubs(LATE).length, 1);
  assert.equal(hostEvents.filter((e) => e.name === "_acp_turn_done").length, 1);

  // A 44101 whose kind:39002 no longer lists the agent closes the channel subscription.
  memberships.splice(memberships.indexOf(LATE), 1);
  fakeRelay.deliver(notice(44101, LATE, addedAt + 5));
  await settle(() => channelSubs(LATE).length === 0);
  assert.equal(channelSubs(LATE).length, 0);
  assert.equal(runner.channels.memberships.has(LATE), false);
});

test("archive/unarchive: a relay CLOSED (channel access revoked) drops the channel; the unarchive kind:44100 re-subscribes it and its mention runs a turn", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-unarchive-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const RELAY_SK = "44".repeat(32);
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL], hScoped: true });
  const driver = createMockDriver({ script: [{ text: "Back after the unarchive." }] });
  const hostEvents = [];
  const fallbacks = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async (info) => { fallbacks.push(info.result.text); return true; },
    batchWindowMs: 15,
    control: false,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();

  const channelReqs = () => fakeRelay.reqs.filter((r) => r.filter["#h"]?.includes(CHANNEL));
  const settle = async (done) => {
    for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  await settle(() => channelReqs().length > 0);
  assert.equal(channelReqs().length, 1);
  const original = channelReqs()[0].id;
  assert.equal(runner.channels.subscriptions.get(CHANNEL), original);

  // Archive: the relay evicts the live channel subscription with a CLOSED.
  fakeRelay.closeChannelSubs(CHANNEL);
  await settle(() => !runner.channels.subscriptions.has(CHANNEL));
  assert.equal(runner.channels.subscriptions.has(CHANNEL), false, "the stale subscription is dropped");
  assert.equal(runner.channels.memberships.has(CHANNEL), false);

  // Unarchive: the relay re-emits kind:44100 as the resubscribe trigger. The
  // owner mentioned the agent right after restoring the channel.
  const unarchivedAt = Math.floor(Date.now() / 1000);
  fakeRelay.stored.push(signEvent(OWNER_SK, { kind: 9, created_at: unarchivedAt, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "Welcome back" }));
  fakeRelay.deliver(signEvent(RELAY_SK, {
    kind: 44100,
    created_at: unarchivedAt,
    tags: [["p", AGENT_PK], ["h", CHANNEL], ["t", "stream"]],
    content: JSON.stringify({ actor: OWNER_PK, channel_id: CHANNEL, type: "member_added" }),
  }));
  await settle(() => channelReqs().length > 1);
  assert.equal(channelReqs().length, 2, "a new REQ for the restored channel");
  assert.notEqual(channelReqs()[1].id, original);
  assert.equal(channelReqs()[1].filter.since, unarchivedAt - 60);
  await settle(() => hostEvents.some((e) => e.name === "_acp_turn_done"));
  assert.ok(hostEvents.some((e) => e.name === "_acp_turn_done"), "expected a turn in the restored channel");
  assert.deepEqual(fallbacks, ["Back after the unarchive."]);
});

test("host plumbing: agent-run dispatches native harness from meta.json, env override or the runtime default", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "runner-agentrun-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const agentDir = path.join(home, ".local", "share", "buzz-host", "agents", AGENT_PK);
  const libDir = path.join(home, ".local", "lib", "buzz-host");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(path.join(libDir, "bin"), { recursive: true });
  await fs.mkdir(path.join(libDir, "runner"), { recursive: true });
  await fs.mkdir(path.join(home, "buzz-agents", AGENT_PK), { recursive: true });
  await fs.mkdir(path.join(home, "run"), { recursive: true });

  await fs.writeFile(path.join(agentDir, "auth.json"), '"auth"\n');
  await fs.writeFile(path.join(agentDir, "runtime.env"), "");
  await fs.writeFile(path.join(agentDir, "key"), `${AGENT_SK}\n`);
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT_PK, runtime: "claude", harness: "native" }));

  // Fake runner/main.mjs records that agent-run launched it with expected env
  const capture = path.join(home, "native-capture.json");
  await fs.writeFile(
    path.join(libDir, "runner", "main.mjs"),
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  argv: process.argv.slice(2),
  harness: process.env.BUZZ_HOST_HARNESS,
  runtime: process.env.BUZZ_HOST_RUNTIME,
  policy: process.env.BUZZ_ACP_SESSION_POLICY,
  wakeDir: process.env.BUZZ_ACP_WAKE_DIR,
  freshDir: process.env.BUZZ_ACP_FRESH_SESSION_DIR,
}));
`,
  );
  // Fake buzz-acp fails loudly if called in native mode
  await fs.writeFile(path.join(libDir, "bin", "buzz-acp"), "#!/bin/bash\nexit 99\n", { mode: 0o755 });

  const nodeDir = path.dirname(process.execPath);
  const res = spawnSync("bash", [AGENT_RUN, AGENT_PK], {
    env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: path.join(home, "run") },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `agent-run native failed: ${res.stderr}`);
  const seen = JSON.parse(await fs.readFile(capture, "utf8"));
  assert.deepEqual(seen.argv, [AGENT_PK]);
  assert.equal(seen.harness, "native");
  assert.equal(seen.policy, "thread");
  assert.equal(seen.wakeDir, path.join(agentDir, "wake"));
  assert.equal(seen.freshDir, path.join(agentDir, "fresh"));

  // No harness in meta.json: a Claude/Hermes/Antigravity agent defaults to native...
  for (const runtime of ["claude", "hermes", "antigravity"]) {
    await fs.rm(capture, { force: true });
    await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT_PK, runtime }));
    const def = spawnSync("bash", [AGENT_RUN, AGENT_PK], {
      env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: path.join(home, "run") },
      encoding: "utf8",
    });
    assert.equal(def.status, 0, `agent-run ${runtime} default failed: ${def.stderr}`);
    const got = JSON.parse(await fs.readFile(capture, "utf8"));
    assert.equal(got.harness, "native", runtime);
    assert.equal(got.runtime, runtime, "a pre-migration runtime.env has no BUZZ_HOST_RUNTIME: agent-run takes meta.json's");
  }
  // ...while Codex (no native driver) and an explicit acp (rollback) exec buzz-acp.
  for (const meta of [{ runtime: "codex" }, { runtime: "claude", harness: "acp" }]) {
    await fs.rm(capture, { force: true });
    await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT_PK, ...meta }));
    const legacy = spawnSync("bash", [AGENT_RUN, AGENT_PK], {
      env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: path.join(home, "run") },
      encoding: "utf8",
    });
    assert.equal(legacy.status, 99, `${JSON.stringify(meta)} should exec the (fake) buzz-acp`);
    assert.equal(await fs.stat(capture).then(() => true, () => false), false);
  }
});

test("host plumbing: writeSandboxEnv propagates BUZZ_HOST_HARNESS=native for native runtimes unless meta.harness is acp", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-sbx-"));
  const runDir = path.join(dir, "run");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${AGENT_SK}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), '["auth"]\n');

  const metaBase = { runtime: "claude", community: "wss://relay.local", owner: OWNER_PK, concurrency: 2 };
  const envFor = async (meta) =>
    fs.readFile(await writeSandboxEnv({ agentDir: dir, sandboxRunDir: runDir, pubkey: AGENT_PK, meta, proxyToken: "tok" }), "utf8");
  // No harness in meta.json: Claude defaults to native...
  assert.match(await envFor(metaBase), /^BUZZ_HOST_HARNESS=native$/m);
  // ...an explicit acp (rollback) and Codex (no native driver) stay on buzz-acp.
  assert.ok(!(await envFor({ ...metaBase, harness: "acp" })).includes("BUZZ_HOST_HARNESS="));
  assert.ok(!(await envFor({ ...metaBase, runtime: "codex" })).includes("BUZZ_HOST_HARNESS="));

  const nativeEnv = await fs.readFile(
    await writeSandboxEnv({ agentDir: dir, sandboxRunDir: runDir, pubkey: AGENT_PK, meta: { ...metaBase, harness: "native" }, proxyToken: "tok" }),
    "utf8",
  );
  assert.match(nativeEnv, /^BUZZ_HOST_HARNESS=native$/m);
  assert.match(nativeEnv, /^BUZZ_HOST_RUNTIME=claude$/m);
});

test("host plumbing: buzz-host harness CLI lists, gets, sets, updates runtime.env, and restarts when activated", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "runner-cli-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".local", "share", "buzz-host", "agents", AGENT_PK);
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT_PK, name: "Canary", runtime: "codex", activated: true }));
  await fs.writeFile(path.join(agentDir, "runtime.env"), "export BUZZ_HOST_RUNNER='host'\n");

  const calls = [];
  const host = createHost({
    home,
    platform: "linux",
    env: { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: path.join(home, "run") },
    run: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: "" }; },
  });
  const io = { lines: [], errs: [], out: (s = "") => io.lines.push(s), err: (s = "") => io.errs.push(s) };

  assert.equal(await runHarness(["get", "Canary", "--json"], host, io), 0);
  assert.equal(JSON.parse(io.lines.join("\n")).harness, "acp");

  // Codex is deferred (no native driver): switching a live Codex agent is refused...
  await assert.rejects(runHarness(["set", "Canary", "native", "--json"], host, io), /No native driver is available for runtime "codex"/);
  assert.equal(JSON.parse(await fs.readFile(path.join(agentDir, "meta.json"), "utf8")).harness, undefined);
  assert.equal(calls.length, 0);

  // ...unless the mock driver is explicitly opted into.
  host.env = { ...host.env, BUZZ_RUNNER_DRIVER: "mock" };
  io.lines.length = 0;
  assert.equal(await runHarness(["set", "Canary", "native", "--json"], host, io), 0);
  const setOut = JSON.parse(io.lines.join("\n"));
  assert.equal(setOut.harness, "native");
  assert.equal(setOut.restarted, true);
  assert.ok(calls.some((c) => c[0] === "systemctl" && c.includes("restart")));
  assert.equal(JSON.parse(await fs.readFile(path.join(agentDir, "meta.json"), "utf8")).harness, "native");
  assert.match(await fs.readFile(path.join(agentDir, "runtime.env"), "utf8"), /BUZZ_HOST_HARNESS='native'/);
  assert.match(await fs.readFile(path.join(agentDir, "runtime.env"), "utf8"), /BUZZ_RUNNER_DRIVER='mock'/);

  io.lines.length = 0;
  assert.equal(await runHarness(["set", "Canary", "acp", "--no-restart", "--json"], host, io), 0);
  assert.equal(JSON.parse(io.lines.join("\n")).restarted, false);
  assert.equal(JSON.parse(await fs.readFile(path.join(agentDir, "meta.json"), "utf8")).harness, "acp");
  assert.ok(!(await fs.readFile(path.join(agentDir, "runtime.env"), "utf8")).includes("BUZZ_HOST_HARNESS="));
  assert.ok(!(await fs.readFile(path.join(agentDir, "runtime.env"), "utf8")).includes("BUZZ_RUNNER_DRIVER="));

  // PR 3b: a Claude agent switches to the native harness with no mock opt-in.
  const claudeDir = path.join(home, ".local", "share", "buzz-host", "agents", OWNER_PK);
  await fs.mkdir(claudeDir, { recursive: true });
  await fs.writeFile(path.join(claudeDir, "meta.json"), JSON.stringify({ pubkey: OWNER_PK, name: "Claudia", runtime: "claude", activated: true }));
  await fs.writeFile(path.join(claudeDir, "runtime.env"), "export BUZZ_HOST_RUNNER='host'\n");
  host.env = { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: path.join(home, "run") };
  io.lines.length = 0;
  assert.equal(await runHarness(["set", "Claudia", "native", "--json"], host, io), 0);
  assert.equal(JSON.parse(io.lines.join("\n")).harness, "native");
  const claudeEnv = await fs.readFile(path.join(claudeDir, "runtime.env"), "utf8");
  assert.match(claudeEnv, /BUZZ_HOST_HARNESS='native'/);
  assert.match(claudeEnv, /BUZZ_HOST_RUNTIME='claude'/);
  assert.ok(!claudeEnv.includes("BUZZ_RUNNER_DRIVER="), "the real Claude driver, not the mock");
});

test("host plumbing: buzz-host harness migrate / rollback move agents, rewrite runtime.env and restart running ones", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "runner-cli-migrate-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agents = path.join(home, ".local", "share", "buzz-host", "agents");
  const lib = path.join(home, ".local", "lib", "buzz-host");
  const add = async (pubkey, meta) => {
    await fs.mkdir(path.join(agents, pubkey), { recursive: true });
    await fs.writeFile(path.join(agents, pubkey, "meta.json"), JSON.stringify({ pubkey, ...meta }));
    await fs.writeFile(path.join(agents, pubkey, "runtime.env"), "export BUZZ_HOST_RUNNER='host'\n");
  };
  await add(AGENT_PK, { name: "Claudia", runtime: "claude", activated: true });
  await add(OWNER_PK, { name: "Cody", runtime: "codex", activated: true });
  const calls = [];
  const host = createHost({
    home,
    platform: "linux",
    env: { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: path.join(home, "run") },
    run: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: "" }; },
  });
  const io = { lines: [], errs: [], out: (s = "") => io.lines.push(s), err: (s = "") => io.errs.push(s) };
  const meta = async (pubkey) => JSON.parse(await fs.readFile(path.join(agents, pubkey, "meta.json"), "utf8"));
  const env = (pubkey) => fs.readFile(path.join(agents, pubkey, "runtime.env"), "utf8");

  // list shows the runtime default before any migration: native for Claude, acp for Codex.
  assert.equal(await runHarness(["list", "--json"], host, io), 0);
  assert.deepEqual(JSON.parse(io.lines.join("\n")).agents.map((a) => [a.name, a.harness]), [["Claudia", "native"], ["Cody", "acp"]]);

  io.lines.length = 0;
  assert.equal(await runHarness(["migrate", "--dry-run", "--json"], host, io), 0);
  assert.deepEqual(JSON.parse(io.lines.join("\n")).migrated.map((r) => r.name), ["Claudia"]);
  assert.equal((await meta(AGENT_PK)).harness, undefined, "dry run writes nothing");
  assert.equal(calls.length, 0);

  io.lines.length = 0;
  assert.equal(await runHarness(["migrate", "--json"], host, io), 0);
  assert.deepEqual(JSON.parse(io.lines.join("\n")).migrated.map((r) => [r.name, r.from, r.restarted]), [["Claudia", "unset", true]]);
  assert.equal((await meta(AGENT_PK)).harness, "native");
  assert.match(await env(AGENT_PK), /BUZZ_HOST_HARNESS='native'/);
  assert.equal((await meta(OWNER_PK)).harness, undefined, "Codex is left on acp");
  assert.equal(calls.filter((c) => c.includes("restart")).length, 1);

  // Rollback refuses while the legacy pieces for Claude are missing (a fresh install has no claude-agent-acp)...
  await assert.rejects(runHarness(["rollback", "--json"], host, io), /legacy acp harness for claude isn't installed here .*claude-agent-acp.*nothing was rolled back/);
  assert.equal((await meta(AGENT_PK)).harness, "native");
  // ...and works once they are there (an upgraded host).
  for (const rel of ["bin/buzz-acp", "bin/acp-proxy", "shims/claude-agent-acp", "npm/node_modules/.bin/claude-agent-acp"]) {
    await fs.mkdir(path.dirname(path.join(lib, rel)), { recursive: true });
    await fs.writeFile(path.join(lib, rel), "", { mode: 0o755 });
  }
  io.lines.length = 0;
  assert.equal(await runHarness(["rollback", "Claudia", "--no-restart", "--json"], host, io), 0);
  assert.deepEqual(JSON.parse(io.lines.join("\n")).rolledBack.map((r) => [r.name, r.harness, r.restarted]), [["Claudia", "acp", false]]);
  assert.equal((await meta(AGENT_PK)).harness, "acp");
  assert.ok((await meta(AGENT_PK)).harnessMigration.rolledBackAt);
  assert.ok(!(await env(AGENT_PK)).includes("BUZZ_HOST_HARNESS="));
  // The text list tells a rollback from an agent only pinned to acp by the migration opt-out.
  const pinnedPk = "c".repeat(64);
  await add(pinnedPk, { name: "Pinny", runtime: "hermes", harness: "acp", activated: false });
  io.lines.length = 0;
  assert.equal(await runHarness(["list"], host, io), 0);
  assert.match(io.lines.find((l) => l.startsWith("Claudia")), /\(rolled back; /);
  assert.match(io.lines.find((l) => l.startsWith("Pinny")), /\(pinned to acp, not migrated; /);
  assert.doesNotMatch(io.lines.find((l) => l.startsWith("Cody")), /\(/, "Codex on acp is just its default");
  await fs.rm(path.join(agents, pinnedPk), { recursive: true, force: true });
  io.lines.length = 0;
  assert.equal(await runHarness(["migrate", "--json"], host, io), 0);
  assert.deepEqual(JSON.parse(io.lines.join("\n")).migrated, [], "a rolled-back agent stays on acp");

  // `set <agent> native` undoes the rollback; `set <agent> acp` is a rollback again.
  io.lines.length = 0;
  assert.equal(await runHarness(["set", "Claudia", "native", "--no-restart", "--json"], host, io), 0);
  assert.equal((await meta(AGENT_PK)).harnessMigration.rolledBackAt, undefined);
  io.lines.length = 0;
  assert.equal(await runHarness(["set", "Claudia", "acp", "--no-restart", "--json"], host, io), 0);
  assert.equal(JSON.parse(io.lines.join("\n")).rollback, true);
  assert.ok((await meta(AGENT_PK)).harnessMigration.rolledBackAt);
});

test("host plumbing: deploy.sh --local copies runner/ and connectors/ (excluding tests) and installs working bin/git-sign-nostr", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "runner-deploy-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const libDir = path.join(tmp, "lib");
  const res = spawnSync("bash", [path.join(REPO_ROOT, "deploy.sh"), "--local"], {
    env: {
      ...process.env,
      BUZZ_HOST_LIB_DIR: libDir,
      BUZZ_HOST_SYSTEMD_DIR: path.join(tmp, "systemd"),
      BUZZ_HOST_HERMES_DIR: path.join(tmp, "hermes"),
      BUZZ_HOST_GEMINI_DIR: path.join(tmp, "gemini"),
      BUZZ_HOST_SKIP_RESTART: "1",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `deploy.sh --local failed: ${res.stderr}`);
  assert.equal(await fs.stat(path.join(libDir, "runner", "main.mjs")).then(() => true, () => false), true);
  assert.equal(await fs.stat(path.join(libDir, "runner", "core.test.mjs")).then(() => true, () => false), false);
  // MCP servers: connectors-proxy, which agents' runtimes start, without tests or test fixtures.
  assert.equal(await fs.stat(path.join(libDir, "connectors", "proxy.mjs")).then(() => true, () => false), true);
  assert.equal(await fs.stat(path.join(libDir, "connectors", "proxy.test.mjs")).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(libDir, "connectors", "testing")).then(() => true, () => false), false);
  const gsn = path.join(libDir, "bin", "git-sign-nostr");
  assert.equal((await fs.stat(gsn)).mode & 0o111 ? true : false, true);

  // Verify the deployed bin/git-sign-nostr actually signs payload from stdin
  const signEnv = { ...process.env, NOSTR_PRIVATE_KEY: AGENT_SK };
  delete signEnv.BUZZ_AUTH_TAG;
  delete signEnv.BUZZ_PRIVATE_KEY;
  const signed = spawnSync(gsn, ["--status-fd=2", "-bsau", AGENT_PK], {
    input: "tree 0000\n\ntest\n",
    env: signEnv,
    encoding: "utf8",
  });
  assert.equal(signed.status, 0, `deployed git-sign-nostr failed: ${signed.stderr}`);
  assert.match(signed.stdout, /^-----BEGIN SIGNED MESSAGE-----/);
  assert.match(signed.stderr, new RegExp(`SIG_CREATED D 8 1 00 \\d+ ${AGENT_PK}`));
});

test("owner-agents end-to-end: a sibling's mention runs one owner-agent turn; unattested keys, hop-2 chains and the reply loop are dropped", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-owner-agents-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const SIB_A_SK = "44".repeat(32);
  const SIB_A = bytesToHex(schnorr.getPublicKey(hexToBytes(SIB_A_SK)));
  const SIB_B_SK = "55".repeat(32);
  const SIB_B = bytesToHex(schnorr.getPublicKey(hexToBytes(SIB_B_SK)));
  const STRANGER = bytesToHex(schnorr.getPublicKey(hexToBytes(STRANGER_SK)));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const driver = createMockDriver({ script: [{ text: "pong" }, { text: "owner turn" }] });
  const hostEvents = [];
  const logs = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_HOST_CONTROL_DIR: path.join(dir, "ctl.d"),
      BUZZ_ACP_WAKE_DIR: path.join(dir, "wake"),
      BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_RESPOND_TO: "owner-agents",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    // The NIP-OA lookup itself is covered by the sibling resolver tests.
    isOwnerSibling: async (pk) => pk === SIB_A || pk === SIB_B,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => true,
    batchWindowMs: 15,
    log: { warn() {}, error() {}, log(line) { logs.push(line); }, debug() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 39000, tags: [["d", CHANNEL], ["name", "Shared"]], content: "" }));

  const turnsDone = () => hostEvents.filter((e) => e.name === "_acp_turn_done").length;
  const settle = async (n) => {
    for (let i = 0; i < 100 && turnsDone() < n; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 60));
  };
  // Spaced like real messages: intake resolves an agent sender asynchronously (NIP-OA lookup).
  const say = async (sk, content, mentions) => {
    fakeRelay.deliver(signEvent(sk, { kind: 9, tags: [["h", CHANNEL], ...mentions.map((pk) => ["p", pk])], content }));
    await new Promise((r) => setTimeout(r, 30));
  };

  // An unattested key's mention gets nothing.
  await say(STRANGER_SK, "ping from a stranger", [AGENT_PK]);
  // The owner asks agent A; A mentions this agent: one turn, framed as owner-agent.
  await say(OWNER_SK, "ask the other agent", [SIB_A]);
  await say(SIB_A_SK, "ping", [AGENT_PK]);
  await settle(1);
  assert.equal(turnsDone(), 1);
  const prompt = driver.calls.find((c) => c.method === "prompt");
  const text = JSON.stringify(prompt.blocks);
  assert.match(text, /trust=\\"owner-agent\\"/);
  assert.match(text, /ping/);
  assert.doesNotMatch(text, /stranger/);
  const latestAuthor = async () => Object.values(JSON.parse(await fs.readFile(path.join(dir, "turn-authors.json"), "utf8"))).sort((a, b) => b.at - a.at)[0].author;
  assert.equal(await latestAuthor(), SIB_A, "orch_delegate sees an agent-initiated chat");

  // This agent's reply mentions A back; A's answer to that would be hop 3 here: dropped.
  await say(AGENT_SK, "pong", [SIB_A]);
  await say(SIB_A_SK, "ping again", [AGENT_PK]);
  // A asks B, and B passes it on to this agent (hop 2): dropped.
  await say(OWNER_SK, "ask B", [SIB_A]);
  await say(SIB_A_SK, "B, ask the third agent", [SIB_B]);
  await say(SIB_B_SK, "ping on A's behalf", [AGENT_PK]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(turnsDone(), 1, "no second agent turn");
  assert.equal(logs.filter((l) => /dropped .*agent-hop-cap/.test(String(l))).length, 2, logs.join("\n"));

  // The owner still gets answered.
  await say(OWNER_SK, "status?", [AGENT_PK]);
  await settle(2);
  assert.equal(turnsDone(), 2);
  assert.equal(await latestAuthor(), OWNER_PK);
});

test("owner-agents end-to-end: guard bookkeeping keeps arrival order even when a sibling lookup is slow", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-owner-agents-order-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const SIB_A_SK = "44".repeat(32);
  const SIB_A = bytesToHex(schnorr.getPublicKey(hexToBytes(SIB_A_SK)));
  const SIB_B_SK = "55".repeat(32);
  const SIB_B = bytesToHex(schnorr.getPublicKey(hexToBytes(SIB_B_SK)));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const driver = createMockDriver({ script: [{ text: "should not run" }] });
  const hostEvents = [];
  const logs = [];
  const runner = await createRunner({
    env: {
      HOME: dir, BUZZ_HOST_HARNESS: "native", BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]), BUZZ_RELAY_URL: "wss://relay.local", BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_HOST_CONTROL_DIR: path.join(dir, "ctl.d"), BUZZ_ACP_WAKE_DIR: path.join(dir, "wake"), BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
      BUZZ_ACP_BATCH_WINDOW_MS: "15", BUZZ_ACP_NO_PRESENCE: "true", BUZZ_ACP_RESPOND_TO: "owner-agents",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    // A's verdict takes a while (an uncached kind:0 read); B's is instant.
    isOwnerSibling: async (pk) => {
      if (pk === SIB_A) await new Promise((r) => setTimeout(r, 120));
      return pk === SIB_A || pk === SIB_B;
    },
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => true,
    batchWindowMs: 15,
    log: { warn() {}, error() {}, log(line) { logs.push(line); }, debug() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 39000, tags: [["d", CHANNEL], ["name", "Shared"]], content: "" }));
  await new Promise((r) => setTimeout(r, 30));
  const say = (sk, content, mentions) => fakeRelay.deliver(signEvent(sk, { kind: 9, tags: [["h", CHANNEL], ...mentions.map((pk) => ["p", pk])], content }));
  // Back to back: the owner asks A, A asks B, B passes it on to this agent (hop 2).
  say(OWNER_SK, "ask A", [SIB_A]);
  say(SIB_A_SK, "B, ask the third agent", [SIB_B]);
  say(SIB_B_SK, "ping on A's behalf", [AGENT_PK]);
  for (let i = 0; i < 50 && !logs.some((l) => /agent-hop-cap/.test(String(l))); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hostEvents.filter((e) => e.name === "_acp_turn_done").length, 0, "B's hop-2 mention ran no turn");
  assert.ok(logs.some((l) => /dropped .*agent-hop-cap \(hop 2\)/.test(String(l))), logs.join("\n"));
});

test("end-to-end: a blocked runtime-scheduler call in an owner's turn is logged, counted, and noticed once in that chat (#2)", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-sched-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const attempt = (id) => (opts) => opts.onEvent?.({ type: "tool_start", id, name: "CronCreate", title: "CronCreate", kind: "other", input: { cron: "*/5 * * * *", prompt: "check CI" } });
  const driver = createMockDriver({ script: [{ text: "Used Attention instead.", onStart: attempt("c1") }, { text: "Again.", onStart: attempt("c2") }] });
  const hostEvents = [];
  const warnings = [];
  const replies = [];
  const runner = await createRunner({
    env: {
      HOME: dir,
      BUZZ_HOST_HARNESS: "native",
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_ACP_AGENT_OWNER: OWNER_PK,
      BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
      BUZZ_RELAY_URL: "wss://relay.local",
      BUZZ_HOST_AGENT_DIR: dir,
      BUZZ_HOST_RUNTIME: "claude",
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => true,
    sendReply: async (text, where) => { replies.push({ text, ...where }); },
    batchWindowMs: 15,
    log: { warn: (line) => warnings.push(String(line)), error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  const turnsDone = async (n) => {
    for (let i = 0; i < 100 && hostEvents.filter((e) => e.name === "_acp_turn_done").length < n; i++) await new Promise((r) => setTimeout(r, 20));
  };
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "remind me in 5 minutes" }));
  await turnsDone(1);
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "and again" }));
  await turnsDone(2);
  for (let i = 0; i < 50 && !replies.length; i++) await new Promise((r) => setTimeout(r, 20));
  const logged = warnings.filter((line) => line.startsWith("scheduler-denied "));
  assert.equal(logged.length, 1, "second attempt within a minute is suppressed in the log");
  const line = JSON.parse(logged[0].slice("scheduler-denied ".length));
  assert.equal(line.tool, "CronCreate");
  assert.equal(line.runtime, "claude");
  assert.equal(line.agent, AGENT_PK);
  const notices = replies.filter((r) => r.text.includes("Blocked a runtime scheduler call"));
  assert.equal(notices.length, 1, "one notice per tool per day");
  assert.equal(notices[0].channelId, CHANNEL);
  const saved = JSON.parse(await fs.readFile(path.join(dir, "scheduler-denials.json"), "utf8"));
  assert.equal(saved.tools.CronCreate.count, 2);
});

function startupRunnerEnv(dir) {
  return {
    HOME: dir,
    BUZZ_HOST_HARNESS: "native",
    BUZZ_HOST_AGENT: AGENT_PK,
    BUZZ_ACP_AGENT_OWNER: OWNER_PK,
    BUZZ_PRIVATE_KEY: AGENT_SK,
    BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", "0".repeat(128)]),
    BUZZ_RELAY_URL: "wss://relay.local",
    BUZZ_HOST_AGENT_DIR: dir,
    BUZZ_ACP_BATCH_WINDOW_MS: "15",
    BUZZ_ACP_NO_PRESENCE: "true",
  };
}

test("startup: a refused channel-membership query is retried, and the channels it finds start from now", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-startup-retry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL], failMembershipQueries: 2 });
  const warnings = [];
  const runner = await createRunner({
    env: startupRunnerEnv(dir),
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => createMockDriver({ script: [] }),
    notifyHost: async () => {},
    replyFallback: async () => false,
    batchWindowMs: 15,
    control: false,
    membershipQueryRetryDelaysMs: [1, 1, 1],
    log: { warn(line) { warnings.push(line); }, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  const before = Math.floor(Date.now() / 1000);
  await runner.start();
  assert.equal(fakeRelay.queries.filter((f) => f.kinds?.includes(39002) && f["#p"]?.includes(AGENT_PK)).length, 3, "asked again after each refusal");
  assert.ok(!warnings.some((line) => line.includes("channel memberships unavailable")), warnings.join("\n"));
  assert.ok(runner.channels.startupChannels.has(CHANNEL));
  const sub = [...fakeRelay.subs.values()].find((f) => f["#h"]?.includes(CHANNEL) && f.kinds?.includes(9));
  assert.ok(sub, "the startup channel is subscribed");
  assert.ok(sub.since >= before - 6, `subscribed from about now, not history (since=${sub.since})`);
});

test("startup: when the membership query never succeeds, stored kind:39002 lists don't replay old history as new turns", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-startup-replay-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fakeRelay = createFakeRelay({ memberships: [], failMembershipQueries: 99 });
  const now = Math.floor(Date.now() / 1000);
  const monthAgo = now - 30 * 86_400;
  // The channel's member list was last written a month ago; an already-answered mention follows it.
  fakeRelay.stored.push(signEvent(OWNER_SK, { kind: 39002, created_at: monthAgo, tags: [["d", CHANNEL], ["p", AGENT_PK]], content: "" }));
  fakeRelay.stored.push(signEvent(OWNER_SK, { kind: 9, created_at: monthAgo + 60, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "answered weeks ago" }));
  const hostEvents = [];
  const warnings = [];
  const runner = await createRunner({
    env: startupRunnerEnv(dir),
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => createMockDriver({ script: [{ text: "should not run" }] }),
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => false,
    batchWindowMs: 15,
    control: false,
    membershipQueryRetryDelaysMs: [1],
    log: { warn(line) { warnings.push(line); }, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  assert.ok(warnings.some((line) => line.includes("channel memberships unavailable")));
  for (let i = 0; i < 50 && !runner.channels.memberships.has(CHANNEL); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(runner.channels.memberships.has(CHANNEL), "admitted from the stored member list");
  const sub = [...fakeRelay.subs.values()].find((f) => f["#h"]?.includes(CHANNEL) && f.kinds?.includes(9));
  assert.ok(sub.since >= now - 61, `not replayed from the member list's month-old created_at (since=${sub.since})`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hostEvents.filter((e) => e.name === "_acp_turn_done").length, 0, "no turn for the old mention");
});
