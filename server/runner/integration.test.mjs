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

function createFakeRelay({ memberships = [CHANNEL], roster = null } = {}) {
  const published = [];
  const authEvents = [];
  const subs = new Map();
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
        subs.set(a, b);
        if (b?.kinds?.includes(39002) && a.startsWith("q-")) {
          for (const ch of memberships) {
            const mem = signEvent(OWNER_SK, { kind: 39002, tags: [["d", ch], ["p", AGENT_PK]], content: "" });
            this.emit("message", { data: JSON.stringify(["EVENT", a, mem]) });
          }
          this.emit("message", { data: JSON.stringify(["EOSE", a]) });
        } else if (b?.kinds?.includes(13534) && a.startsWith("q-")) {
          if (roster) this.emit("message", { data: JSON.stringify(["EVENT", a, roster]) });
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

  function deliver(event) {
    for (const [subId, filter] of subs.entries()) {
      if (subId.startsWith("q-")) continue;
      if (filter.kinds?.length && !filter.kinds.includes(event.kind)) continue;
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

  return { WebSocketImpl: FakeWebSocket, published, authEvents, subs, deliver };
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

test("respondTo admins: the native runner admits the owner and the relay roster's admins, live", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-admins-"));
  const ADMIN_SK = "44".repeat(32);
  const ADMIN_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(ADMIN_SK)));
  const MEMBER_SK = "55".repeat(32);
  const MEMBER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(MEMBER_SK)));
  const RELAY_SK = "66".repeat(32);
  const rosterOf = (created_at, adminRole) => signEvent(RELAY_SK, {
    kind: 13534,
    created_at,
    tags: [["-"], ["member", OWNER_PK, "owner"], ["member", ADMIN_PK, adminRole], ["member", MEMBER_PK, "member"]],
    content: "",
  });
  const fakeRelay = createFakeRelay({ roster: rosterOf(1_800_000_000, "admin") });
  const driver = createMockDriver({ script: [{ text: "ok" }, { text: "ok" }, { text: "ok" }] });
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
      // As agent-run hands a host "admins" agent over when no admins were resolved yet.
      BUZZ_HOST_RESPOND_TO: "admins",
      BUZZ_ACP_RESPOND_TO: "owner-only",
      BUZZ_ACP_ALLOWED_RESPOND_TO: "owner-only",
      BUZZ_ACP_NO_PRESENCE: "true",
      BUZZ_ACP_RELAY_OBSERVER: "false",
    },
    WebSocketImpl: fakeRelay.WebSocketImpl,
    driverFactory: async () => driver,
    notifyHost: async () => {},
    replyFallback: async () => true,
    wakes: false,
    batchWindowMs: 5,
    log: { warn() {}, error() {}, log() {} },
  });
  t.after(async () => {
    await runner.stop();
    // Admitted turns may still be writing session files as they wind down.
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await runner.start();
  assert.ok([...fakeRelay.subs.values()].some((f) => f.kinds?.includes(13534)), "subscribes to roster changes");

  const mention = (sk, content) => signEvent(sk, { kind: 9, tags: [["h", CHANNEL], ["p", AGENT_PK]], content });
  const decide = (sk, content) => runner.handleEvent(mention(sk, content), { channelId: CHANNEL });
  assert.equal((await decide(OWNER_SK, "owner")).type, "answer");
  assert.equal((await decide(ADMIN_SK, "admin")).type !== "ignore", true, "a community admin is admitted");
  assert.equal((await decide(MEMBER_SK, "member")).reason, "not-admin", "a plain member is not");
  assert.equal((await decide(STRANGER_SK, "stranger")).reason, "not-admin");

  // The relay pushes a new roster: the admin was demoted to member.
  fakeRelay.deliver(rosterOf(1_800_000_100, "member"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await decide(ADMIN_SK, "admin again")).reason, "not-admin", "demotion applies without a restart");
});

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
  const compactReply = await sendControl(sock, { op: "compact", channel: CHANNEL });
  assert.equal(compactReply.compacted, true);
});

test("host plumbing: agent-run dispatches native harness from meta.json or env override, keeps acp default", async (t) => {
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
});

test("host plumbing: writeSandboxEnv propagates BUZZ_HOST_HARNESS=native only when meta.harness is native", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-sbx-"));
  const runDir = path.join(dir, "run");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${AGENT_SK}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), '["auth"]\n');

  const metaBase = { runtime: "claude", community: "wss://relay.local", owner: OWNER_PK, concurrency: 2 };
  const acpEnv = await fs.readFile(
    await writeSandboxEnv({ agentDir: dir, sandboxRunDir: runDir, pubkey: AGENT_PK, meta: metaBase, proxyToken: "tok" }),
    "utf8",
  );
  assert.ok(!acpEnv.includes("BUZZ_HOST_HARNESS="));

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

test("host plumbing: deploy.sh --local copies runner/ (excluding tests) and installs working bin/git-sign-nostr", async (t) => {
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
