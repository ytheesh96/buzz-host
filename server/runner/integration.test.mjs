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
import { buildTurns } from "./build-turns.test.mjs";
import { createRunner, scrubMcpEnv } from "./main.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { writeSandboxEnv } from "../sandbox/docker.mjs";
import { createHost } from "../../cli/host.mjs";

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
// `quota`: at most `max` subscriptions per `everyMs`, the rest refused, as a relay does with a start's burst.
function createFakeRelay({ memberships = [CHANNEL], hScoped = false, failMembershipQueries = 0, quota = null } = {}) {
  const window = { from: 0, count: 0 };
  const answered = []; // [subscription id, accepted?]
  const published = [];
  const queries = [];
  const authEvents = [];
  const subs = new Map();
  // A REQ's further filters (NIP-01: an event matching any filter is sent).
  const extraFilters = new Map();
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
        if (a.startsWith("q-")) queries.push(b); else { subs.set(a, b); extraFilters.set(a, frame.slice(3)); reqs.push({ id: a, filter: b, extra: frame.slice(3) }); }
        if (quota && !a.startsWith("q-")) {
          if (Date.now() - window.from >= quota.everyMs) Object.assign(window, { from: Date.now(), count: 0 });
          const accepted = window.count++ < quota.max;
          answered.push([a, accepted]);
          const left = window.from + quota.everyMs - Date.now();
          queueMicrotask(() => this.emit("message", { data: JSON.stringify(accepted ? ["EOSE", a] : ["CLOSED", a, `rate-limited: quota exceeded; retry in ${left}ms`]) }));
          if (!accepted) return subs.delete(a);
        }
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
          // A read by id or by author finds what the relay holds.
          for (const event of b?.ids ? stored.filter((e) => b.ids.includes(e.id)) : b?.authors ? stored.filter((e) => b.authors.includes(e.pubkey) && matches(b, e)) : []) this.emit("message", { data: JSON.stringify(["EVENT", a, event]) });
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
    for (const [subId, first] of subs.entries()) {
      if (subId.startsWith("q-")) continue;
      for (const filter of [first, ...(extraFilters.get(subId) ?? [])]) {
        if (!delivers(filter, event)) continue;
        activeSocket?.emit("message", { data: JSON.stringify(["EVENT", subId, event]) });
        return;
      }
    }
  }

  function delivers(filter, event) {
    if (filter.kinds?.length && !filter.kinds.includes(event.kind)) return false;
    if (hScoped && !NOTICE_KINDS.includes(event.kind) && event.tags?.some((t) => t[0] === "h") && !filter["#h"]?.length) return false;
    if (filter["#h"]?.length) {
      const h = event.tags?.find((t) => t[0] === "h")?.[1];
      if (!filter["#h"].includes(h)) return false;
    }
    if (filter["#p"]?.length) {
      const hasP = event.tags?.some((t) => t[0] === "p" && filter["#p"].includes(t[1]));
      if (!hasP) return false;
    }
    return true;
  }

  return { WebSocketImpl: FakeWebSocket, published, authEvents, subs, queries, reqs, answered, stored, deliver, closeChannelSubs };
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

test("a start with many chats at a relay that lets in a few at a time: Stop first, then the chats by latest use, few refused", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-many-"));
  const chat = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
  const chats = Array.from({ length: 80 }, (_, n) => chat(n));
  await fs.writeFile(path.join(dir, "session-chats.json"), JSON.stringify({ a: { key: chat(70), at: 1_000 }, b: { key: chat(75), at: 500, lastTurnAt: 2_000 } }));
  const relay = createFakeRelay({ memberships: chats, quota: { max: 20, everyMs: 600 } });
  const runner = await createRunner({
    env: { HOME: dir, BUZZ_HOST_HARNESS: "native", BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: AGENT_SK, BUZZ_RELAY_URL: "wss://relay.local", BUZZ_HOST_AGENT_DIR: dir, BUZZ_ACP_NO_PRESENCE: "true", BUZZ_ACP_RELAY_OBSERVER: "true" },
    WebSocketImpl: relay.WebSocketImpl,
    driverFactory: async () => createMockDriver({ script: [] }),
    notifyHost: async () => {},
    control: false,
    wakes: false,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(async () => { await runner.stop(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await runner.start();
  const accepted = () => relay.answered.filter(([, ok]) => ok).map(([id]) => id);
  const accept = (id) => accepted().findIndex((other) => other.startsWith(`ch-${id.slice(0, 8)}-`));
  for (let i = 0; i < 1_000 && accepted().length < 85; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(new Set(accepted()).size, 85, "every chat, and the five others");
  assert.match(accepted()[0], /^obs-/);
  assert.deepEqual([accept(chat(75)), accept(chat(70))], [5, 6]);
  const refused = relay.answered.length - 85;
  assert.ok(refused <= 40, `${refused} refused`);
});

test("end-to-end: fake relay + mock driver runs mention, drops stranger, publishes activity/usage, executes wake & control ops", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-e2e-"));
  const controlDir = path.join(dir, `${AGENT_PK.slice(0, 16)}.d`);
  const wakeDir = path.join(dir, "wake");
  const freshDir = path.join(dir, "fresh");
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));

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

  // Verify kind:24200 activity frames rebuild cleanly into Buzz's turns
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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

test("host plumbing: agent-run starts the runner for every agent, whatever harness its record names", async (t) => {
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
  runtime: process.env.BUZZ_HOST_RUNTIME,
  policy: process.env.BUZZ_ACP_SESSION_POLICY,
  wakeDir: process.env.BUZZ_ACP_WAKE_DIR,
  freshDir: process.env.BUZZ_ACP_FRESH_SESSION_DIR,
}));
`,
  );
  // A buzz-acp left over from an older install fails loudly if called
  await fs.writeFile(path.join(libDir, "bin", "buzz-acp"), "#!/bin/bash\nexit 99\n", { mode: 0o755 });

  const nodeDir = path.dirname(process.execPath);
  const res = spawnSync("bash", [AGENT_RUN, AGENT_PK], {
    env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: path.join(home, "run") },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `agent-run failed: ${res.stderr}`);
  const seen = JSON.parse(await fs.readFile(capture, "utf8"));
  assert.deepEqual(seen.argv, [AGENT_PK]);
  assert.equal(seen.policy, "thread");
  assert.equal(seen.wakeDir, path.join(agentDir, "wake"));
  assert.equal(seen.freshDir, path.join(agentDir, "fresh"));

  // An agent last saved on the old acp harness, and one still on Codex (the runner answers for it).
  for (const meta of [...["claude", "hermes", "antigravity"].flatMap((runtime) => [{ runtime }, { runtime, harness: "acp" }]), { runtime: "codex" }]) {
    await fs.rm(capture, { force: true });
    await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT_PK, ...meta }));
    const run = spawnSync("bash", [AGENT_RUN, AGENT_PK], {
      env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, XDG_RUNTIME_DIR: path.join(home, "run") },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `agent-run ${JSON.stringify(meta)} failed: ${run.stderr}`);
    const got = JSON.parse(await fs.readFile(capture, "utf8"));
    assert.equal(got.runtime, meta.runtime, "a runtime.env without BUZZ_HOST_RUNTIME: agent-run takes meta.json's");
  }
});

test("host plumbing: writeSandboxEnv says native (what an older release rolled back to reads) whatever harness the record names", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-sbx-"));
  const runDir = path.join(dir, "run");
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${AGENT_SK}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), '["auth"]\n');

  const metaBase = { runtime: "claude", community: "wss://relay.local", owner: OWNER_PK, concurrency: 2 };
  const envFor = async (meta) =>
    fs.readFile(await writeSandboxEnv({ agentDir: dir, sandboxRunDir: runDir, pubkey: AGENT_PK, meta, proxyToken: "tok" }), "utf8");
  for (const harness of [undefined, "acp", "native"]) assert.match(await envFor({ ...metaBase, harness }), /^BUZZ_HOST_HARNESS=native$/m);

  const nativeEnv = await fs.readFile(
    await writeSandboxEnv({ agentDir: dir, sandboxRunDir: runDir, pubkey: AGENT_PK, meta: { ...metaBase, harness: "native" }, proxyToken: "tok" }),
    "utf8",
  );
  assert.match(nativeEnv, /^BUZZ_HOST_HARNESS=native$/m);
  assert.match(nativeEnv, /^BUZZ_HOST_RUNTIME=claude$/m);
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const attempt = (id) => (opts) => opts.onEvent?.({ type: "tool_start", id, name: "RemoteTrigger", title: "RemoteTrigger", kind: "other", input: { action: "create", prompt: "check CI" } });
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
  assert.equal(line.tool, "RemoteTrigger");
  assert.equal(line.runtime, "claude");
  assert.equal(line.agent, AGENT_PK);
  const notices = replies.filter((r) => r.text.includes("Blocked a runtime scheduler call"));
  assert.equal(notices.length, 1, "one notice per tool per day");
  assert.equal(notices[0].channelId, CHANNEL);
  const saved = JSON.parse(await fs.readFile(path.join(dir, "scheduler-denials.json"), "utf8"));
  assert.equal(saved.tools.RemoteTrigger.count, 2);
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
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

test("end-to-end: Claude's own CronCreate is mirrored to buzz-host, and its fire runs as a wake turn of the chat that set it (timer visibility)", async (t) => {
  const { createClaudeDriver } = await import("./drivers/claude/driver.mjs");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-timers-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const sessions = path.join(dir, "sessions");
  await fs.mkdir(sessions);
  // The agent's workspace (the session's cwd).
  await fs.mkdir(path.join(dir, "buzz-agents", AGENT_PK), { recursive: true });
  const fakeLog = path.join(dir, "fake.jsonl");
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const fake = path.join(REPO_ROOT, "server", "runner", "drivers", "claude", "testing", "fake-claude.mjs");
  const claude = createClaudeDriver({
    command: fake,
    env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: path.join(dir, "token"), FAKE_CLAUDE_SESSIONS: sessions, FAKE_CLAUDE_LOG: fakeLog },
    version: "2.1.337 (Claude Code)",
    sessionExists: async (id) => (await fs.stat(path.join(sessions, id)).catch(() => null)) !== null,
    killGraceMs: 300,
    log: { warn() {}, log() {}, debug() {} },
  });
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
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
      BUZZ_HOST_RUNTIME: "claude",
      BUZZ_ACP_BATCH_WINDOW_MS: "15",
      BUZZ_ACP_NO_PRESENCE: "true",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => claude,
    notifyHost: async (name, args) => { hostEvents.push({ name, args: JSON.parse(JSON.stringify(args)) }); },
    replyFallback: async (args) => { fallbacks.push(args); return true; },
    batchWindowMs: 15,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(() => runner.stop());
  await runner.start();
  const wait = async (predicate, ms = 5_000) => {
    for (let i = 0; i < ms / 20 && !predicate(); i++) await new Promise((r) => setTimeout(r, 20));
    return predicate();
  };
  const done = () => hostEvents.filter((e) => e.name === "_acp_turn_done");
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "remind me shortly [cron-once:1500]" }));
  assert.ok(await wait(() => done().length === 1), "the owner's turn ran");
  assert.equal(done()[0].args.stopReason, "end_turn", JSON.stringify(done()[0].args));
  // The prompt told Claude its timers are allowed and visible.
  const stdin = (await fs.readFile(fakeLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.in?.type === "user");
  assert.match(stdin[0].in.message.content, /You may use CronCreate and ScheduleWakeup/);
  // buzz-host hears the waiting list (coalesced).
  assert.ok(await wait(() => hostEvents.some((e) => e.name === "_runtime_timers" && e.args.timers.length === 1)));
  const [timer] = hostEvents.find((e) => e.name === "_runtime_timers" && e.args.timers.length === 1).args.timers;
  assert.equal(timer.kind, "cron");
  assert.equal(timer.channelId, CHANNEL);
  assert.equal(timer.prompt, "CRON-ONCE");
  assert.equal(timer.recurring, false);
  // The fire: a wake turn of the same chat, its reply offered to the fallback as answering whoever set it.
  assert.ok(await wait(() => done().length === 2, 6_000), "the fire ran as a turn");
  const fired = done()[1].args;
  assert.equal(fired.channel, CHANNEL);
  assert.equal(fired.finalText, "fired: CRON-ONCE");
  assert.equal(fired.stopReason, "end_turn");
  assert.ok(await wait(() => fallbacks.length === 2));
  assert.deepEqual(fallbacks[1].batch.timerFire, { source: "schedule_wakeup", tool: "CronCreate", id: timer.id, prompt: "CRON-ONCE" });
  assert.ok(await wait(() => hostEvents.filter((e) => e.name === "_runtime_timers").at(-1).args.timers.length === 0), "the fired one-shot leaves the list");
});

test("end-to-end: turning Claude off reaches another runtime's agent: its Claude chat's process and timer stop, and go on when it is on again", async (t) => {
  const { createClaudeDriver } = await import("./drivers/claude/driver.mjs");
  const { createClaudeSwitch } = await import("../claude-rpc.mjs");
  const { proxyControl } = await import("../control.mjs");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-off-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessions = path.join(dir, "sessions");
  await fs.mkdir(sessions);
  await fs.mkdir(path.join(dir, "buzz-agents", AGENT_PK), { recursive: true });
  const quietLog = { warn() {}, error() {}, log() {}, debug() {} };
  let session = null;
  const claude = createClaudeDriver({
    command: path.join(REPO_ROOT, "server/runner/drivers/claude/testing/fake-claude.mjs"),
    env: { PATH: process.env.PATH, HOME: dir, FAKE_CLAUDE_SESSIONS: sessions },
    version: "2.1.354 (Claude Code)",
    sessionExists: async (id) => (await fs.stat(path.join(sessions, id)).catch(() => null)) !== null,
    killGraceMs: 300,
    log: quietLog,
  });
  const open = claude.open;
  claude.open = async (options) => (session = await open(options));
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL] });
  const hostEvents = [];
  const runner = await createRunner({
    env: { ...startupRunnerEnv(dir), BUZZ_HOST_RUNTIME: "hermes", BUZZ_HOST_CONTROL_DIR: path.join(dir, `${AGENT_PK.slice(0, 16)}.d`) },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => claude,
    notifyHost: async (name, args) => { hostEvents.push({ name, args }); },
    replyFallback: async () => true,
    batchWindowMs: 15,
    log: quietLog,
  });
  t.after(() => runner.stop());
  await runner.start();
  const wait = async (predicate, ms = 5_000) => {
    for (let i = 0; i < ms / 20 && !predicate(); i++) await new Promise((r) => setTimeout(r, 20));
    return predicate();
  };
  const done = () => hostEvents.filter((e) => e.name === "_acp_turn_done");
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content: "[wakeup:700]" }));
  assert.ok(await wait(() => done().length === 1));
  const claudeSwitch = createClaudeSwitch({
    env: () => ({ HOME: dir }),
    services: {},
    listMetas: async () => [{ pubkey: AGENT_PK, name: "Hera", runtime: "hermes", activated: true }],
    onSwitched: () => proxyControl(dir, AGENT_PK, { op: "claude_changed" }, 5_000, {}),
    log: quietLog,
  });
  assert.equal(session.process.alive, true);
  await claudeSwitch.set(false);
  assert.equal(session.process.alive, false, "stopped when the owner has the answer");
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(done().length, 1, "its timer came due and ran nothing");
  await claudeSwitch.set(true);
  assert.ok(await wait(() => done().length === 2), "and runs once Claude is on");
  assert.equal(done()[1].args.stopReason, "end_turn");
});

test("end-to-end: a tap on the agent's option (a kind:7 choice reaction) wakes it in the offer's conversation; other reactions don't", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-choice-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  // hScoped: like the real relay, a channel's events reach only REQs filtered by that channel.
  const fakeRelay = createFakeRelay({ memberships: [CHANNEL], hScoped: true });
  const driver = createMockDriver({ script: [{ text: "Shipping." }, { text: "unexpected" }] });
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
      BUZZ_HOST_CONTROL_DIR: path.join(dir, "ctl.d"),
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
  // A Solo chat: one top-level conversation.
  fakeRelay.deliver(signEvent(OWNER_SK, { kind: 39000, tags: [["d", CHANNEL], ["name", "Test Solo"], ["t", "buzz.solo"]], content: "" }));

  // The channel's REQ also asks for reactions p-tagged to the agent there, and only those.
  const channelReq = fakeRelay.reqs.find(({ filter }) => filter["#h"]?.includes(CHANNEL));
  assert.ok(channelReq, "expected a channel subscription");
  assert.equal(channelReq.filter.kinds.includes(7), false);
  assert.deepEqual(channelReq.extra.map(({ since: _, ...filter }) => filter), [{ kinds: [7], "#h": [CHANNEL], "#p": [AGENT_PK] }]);

  const offer = signEvent(AGENT_SK, {
    kind: 9,
    tags: [["h", CHANNEL], ["p", OWNER_PK], ["option", "ship", "Ship it"], ["option", "hold", "/new"]],
    content: "Ready to ship?",
  });
  fakeRelay.stored.push(offer);
  const react = (sk, content, tags) => signEvent(sk, { kind: 7, content, tags: [["e", offer.id], ["p", AGENT_PK], ["h", CHANNEL], ...tags] });

  // Ordinary reactions, a stranger's pick, and a pick of an option not offered start nothing.
  fakeRelay.deliver(react(OWNER_SK, "👍", []));
  fakeRelay.deliver(react(STRANGER_SK, "Ship it", [["choice", "ship"]]));
  fakeRelay.deliver(react(OWNER_SK, "Later", [["choice", "later"]]));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(driver.calls.filter((c) => c.method === "prompt").length, 0);

  // The owner's tap: a label that looks like a command is only a pick.
  const pick = react(OWNER_SK, "/new", [["choice", "hold"]]);
  fakeRelay.deliver(pick);
  for (let i = 0; i < 100 && !hostEvents.some((e) => e.name === "_acp_turn_done"); i++) await new Promise((r) => setTimeout(r, 20));
  const prompts = driver.calls.filter((c) => c.method === "prompt");
  assert.equal(prompts.length, 1);
  const blocks = prompts[0].blocks;
  const text = typeof blocks === "string" ? blocks : Array.isArray(blocks) ? blocks.map((block) => (typeof block === "string" ? block : block.text ?? "")).join("\n") : String(blocks);
  assert.match(text, new RegExp(`Event ID: ${pick.id}`));
  assert.match(text, /Kind: 7/);
  assert.match(text, new RegExp(`Content: Chose "/new" \\(option hold\\) on your message ${offer.id}`));
  // The reaction's own signed tags, not its route.
  assert.ok(text.includes(`Tags: ${JSON.stringify(pick.tags)}`));
  // A top-level offer in a Solo chat: the pick is answered at the top level.
  assert.doesNotMatch(text, /Thread root:/);
  assert.equal(text.includes(`--reply-to ${offer.id}`), false);
  assert.equal(driver.calls.some((c) => c.method === "close"), false);

  // A second tap by the same person on the same offer starts nothing: the first pick stands.
  fakeRelay.deliver(react(OWNER_SK, "Ship it", [["choice", "ship"]]));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(driver.calls.filter((c) => c.method === "prompt").length, 1);
});

/**
 * A runner on a fake relay that keeps what the agent posts. `answers`: what the model writes, turn by
 * turn; `script` instead for more. `live: false`: the relay doesn't send the agent its own posts.
 */
async function chattingRunner(t, { answers = [], script = answers.map((text) => ({ text })), solo = true, live = true, capabilities = {}, env = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-posts-"));
  const relay = createFakeRelay({ memberships: [CHANNEL] });
  const done = [];
  const replies = [];
  const post = (content, { at = Math.floor(Date.now() / 1000), root = "", tags = [] } = {}) => {
    const event = signEvent(AGENT_SK, { kind: 9, created_at: at, tags: [["h", CHANNEL], ...(root ? [["e", root, "", "root"]] : []), ...tags], content });
    relay.stored.push(event);
    if (live) relay.deliver(event);
    return event;
  };
  const driver = createMockDriver({ script, capabilities });
  const runner = await createRunner({
    env: {
      HOME: dir, BUZZ_HOST_HARNESS: "native", BUZZ_HOST_AGENT: AGENT_PK, BUZZ_ACP_AGENT_OWNER: OWNER_PK, BUZZ_PRIVATE_KEY: AGENT_SK,
      BUZZ_RELAY_URL: "wss://relay.local", BUZZ_HOST_AGENT_DIR: dir, BUZZ_ACP_NO_PRESENCE: "true", BUZZ_ACP_RELAY_OBSERVER: "false", ...env,
    },
    WebSocketImpl: relay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    sendReply: async (text, { replyTo } = {}) => {
      const event = post(text, { root: replyTo });
      replies.push(event);
      return event.id;
    },
    control: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(async () => {
    await runner.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runner.start();
  if (solo) relay.deliver(signEvent(OWNER_SK, { kind: 39000, tags: [["d", CHANNEL], ["name", "Solo"], ["t", "buzz.solo"]], content: "" }));
  const ask = (content, { at = Math.floor(Date.now() / 1000), tags = [] } = {}) => {
    const event = signEvent(OWNER_SK, { kind: 9, created_at: at, tags: [["h", CHANNEL], ["p", AGENT_PK], ...tags], content });
    relay.deliver(event);
    return event;
  };
  const turns = async (count) => {
    for (let i = 0; i < 250 && done.length < count; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(done.length, count, `${count} turns ended`);
  };
  return { relay, runner, driver, post, ask, turns, replies: () => replies.map((event) => event.content), posted: replies };
}

test("a question sent in the same second as the answer to the one before it gets its answer posted", async (t) => {
  for (const live of [true, false]) {
    const chat = await chattingRunner(t, { answers: ["first answer", "second answer"], live });
    chat.ask("first question");
    await chat.turns(1);
    assert.deepEqual(chat.replies(), ["first answer"]);
    chat.ask("second question", { at: chat.posted[0].created_at });
    await chat.turns(2);
    assert.deepEqual(chat.replies(), ["first answer", "second answer"], live ? "" : "the relay didn't send the agent's own posts");
  }
});

const own = (relay) => relay.queries.filter((filter) => filter.authors?.includes(AGENT_PK));

test("a question that waited behind the turn before it isn't taken as answered by that turn's post", async (t) => {
  let chat;
  const script = [
    { text: "done", onStart: () => { chat.ask("second question", { at: Math.floor(Date.now() / 1000) - 30 }); chat.post("first answer, sent by the agent"); }, delayMs: 5 },
    { text: "second answer" },
  ];
  // Its driver takes nothing into a running turn, so the second question waits. Its sender's clock is behind.
  chat = await chattingRunner(t, { script, capabilities: { steer: false } });
  chat.ask("first question");
  await chat.turns(2);
  assert.deepEqual(chat.replies(), ["second answer"], "and the first turn's closing words stay private");
});

test("what the agent sent itself in its turn is not posted twice, and heard live it costs no read", async (t) => {
  for (const live of [true, false]) {
    let chat;
    const script = ["one", "two"].map((name) => ({ text: `closing words ${name}`, onStart: () => { chat.post(`answer ${name}`); } }));
    chat = await chattingRunner(t, { script, live });
    const { created_at: at } = chat.ask("first question");
    await chat.turns(1);
    chat.ask("second question", { at });
    await chat.turns(2);
    assert.deepEqual(chat.replies(), []);
    assert.equal(own(chat.relay).length, live ? 0 : 2);
  }
});

test("an answer in another thread, the runner's own words, edits and reactions don't stand in for an answer", async (t) => {
  let chat;
  let second;
  let release;
  const other = new Promise((resolve) => { release = resolve; });
  const script = [
    { text: "answer in the first thread" },
    { text: "closing words", onStart: () => { chat.post("answer in the second thread", { root: second.id }); } },
  ];
  chat = await chattingRunner(t, { script, solo: false });
  const prompt = chat.driver.prompt;
  let started = 0;
  chat.driver.prompt = async (...args) => {
    const n = ++started;
    const result = await prompt(...args);
    if (n === 1) await other;
    return result;
  };
  const first = chat.ask("first thread");
  for (let i = 0; i < 100 && !started; i++) await new Promise((r) => setTimeout(r, 10));
  second = chat.ask("second thread");
  await chat.turns(1);
  // The first thread's turn still runs. The owner asks for its state: the runner answers that itself.
  chat.ask("/status", { tags: [["e", first.id, "", "root"]] });
  for (let i = 0; i < 100 && chat.posted.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(chat.posted.length, 1, "the command's reply");
  for (const kind of [7, 40003]) {
    const event = signEvent(AGENT_SK, { kind, tags: [["h", CHANNEL], ["e", first.id, "", "root"]], content: "+" });
    chat.relay.stored.push(event);
    chat.relay.deliver(event);
  }
  release();
  await chat.turns(2);
  assert.deepEqual(chat.replies().slice(1), ["answer in the first thread"]);
});

test("a message folded into a running turn gets its answer, though the agent had posted before it", async (t) => {
  let chat;
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  chat = await chattingRunner(t, { script: [{ text: "answer to the second" }] });
  const prompt = chat.driver.prompt;
  chat.driver.prompt = async (...args) => {
    chat.post("answer to the first");
    chat.ask("second question");
    await waiting;
    return prompt(...args);
  };
  chat.ask("first question");
  for (let i = 0; i < 100 && !chat.driver.calls.some((call) => call.method === "steer"); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  release();
  await chat.turns(1);
  assert.deepEqual(chat.replies(), ["answer to the second"]);
});

test("a timer or watch of a thread that works at the same time: the answer in that thread is still the asker's", async (t) => {
  for (const live of [true, false]) {
    const R = "ab".repeat(32);
    let chat;
    let woken;
    let release;
    const started = new Promise((resolve) => { woken = resolve; });
    const waiting = new Promise((resolve) => { release = resolve; });
    chat = await chattingRunner(t, { live });
    chat.driver.prompt = async (session, blocks) => {
      if (blocks.join("\n").includes("WATCH")) { woken(); await waiting; return { stopReason: "end_turn", text: "", sessionId: session.id }; }
      chat.post("the answer", { root: R });
      return { stopReason: "end_turn", text: "closing words", sessionId: session.id };
    };
    await chat.runner.wakes.submit({ id: "watch-1", channel: CHANNEL, root: R, prompt: "WATCH" });
    await started;
    chat.ask("question in the thread", { tags: [["e", R, "", "root"]] });
    await chat.turns(1);
    release();
    await chat.turns(2);
    assert.deepEqual(chat.replies(), [], `live: ${live}`);
  }
});

test("a wake that posts with the CLI and ends with a remark posts once; a message that waited behind it is answered", async (t) => {
  for (const live of [true, false]) {
    let chat;
    chat = await chattingRunner(t, { live, env: { BUZZHOST_NO_ORCHESTRATE: "1" } });
    chat.driver.prompt = async (session, blocks) => {
      if (!blocks.join("\n").includes("WATCH")) return { stopReason: "end_turn", text: "the answer", sessionId: session.id };
      chat.ask("question");
      await new Promise((r) => setTimeout(r, 30));
      chat.post("the report");
      return { stopReason: "end_turn", text: "a remark", sessionId: session.id };
    };
    await chat.runner.wakes.submit({ id: "watch-2", channel: CHANNEL, prompt: "WATCH" });
    await chat.turns(2);
    assert.deepEqual(chat.replies(), ["the answer"], `live: ${live}`);
  }
});

test("a turn Claude started by itself (its timer) that posts before it is taken over", async (t) => {
  for (const live of [true, false]) for (const posts of [true, false]) {
    const chat = await chattingRunner(t, { live, answers: ["hello"] });
    chat.ask("first");
    await chat.turns(1);
    const state = chat.runner.pool.scopes.get(CHANNEL);
    chat.runner.pool.adoptAutonomous(state, { id: "auto-1", sessionId: state.sessionId, source: "schedule_wakeup", startedAt: Date.now(), attach: async () => ({ stopReason: "end_turn", text: "timer words" }) });
    if (posts) chat.post("timer report");
    await chat.turns(2);
    assert.deepEqual(chat.replies(), posts ? ["hello"] : ["hello", "timer words"], `live ${live} posts ${posts}`);
  }
});
