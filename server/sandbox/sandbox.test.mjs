// node --test server/sandbox/sandbox.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  agentWorkspaceDir,
  assertSandboxRestrictions,
  createRunnerManager,
  guestSandboxDir,
  isSandboxed,
  normalizeAllowlist,
  normalizeRespondTo,
  normalizeRunner,
  agentRecordFields,
} from "./index.mjs";
import { createHostCredentialLoaders, createSandboxProxy, parseDotEnvValue } from "./proxy.mjs";
import { claudeState, writeClaudeSwitch } from "../runner/claude-switch.mjs";
import { createSandboxMcpBridge, isAllowedSandboxTool } from "./mcp-bridge.mjs";
import { ENTRY as DESKTOP_ENTRY, buildDesktopArgs, containerName as desktopContainerName } from "./desktop-sidecar.mjs";
import {
  AGY_BLOCKED_HOSTS,
  SANDBOX_BRIDGE,
  SANDBOX_FIREWALL_UNIT,
  SANDBOX_GATEWAY,
  SANDBOX_NETWORK,
  SANDBOX_RELAY_PORT,
  SANDBOX_RELAY_UNIT,
  buildDockerArgs,
  containerName,
  prepareSandboxHome,
  sandboxHosts,
  sandboxRelayHost,
  writeSandboxEnv,
} from "./docker.mjs";

const PUBKEY_A = "a".repeat(64);
const PUBKEY_B = "b".repeat(64);
const OWNER = "1".repeat(64);

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function unixHttpRequest(sockPath, { method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: sockPath,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function unixJsonLine(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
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

test("runner and respondTo are independent; respondTo and allowlist are validated", () => {
  assert.equal(normalizeRespondTo(undefined), "owner-only");
  assert.equal(normalizeRespondTo("ALLOWLIST"), "allowlist");
  assert.equal(normalizeRespondTo("anyone"), "anyone");
  assert.throws(() => normalizeRespondTo("everybody"), /Invalid respondTo/);

  // An omitted runner takes the fallback (host by default), shared or not.
  assert.equal(normalizeRunner(undefined, "owner-only"), "host");
  assert.equal(normalizeRunner(undefined, "anyone"), "host");
  assert.equal(normalizeRunner("", "allowlist"), "host");
  assert.equal(normalizeRunner("", "anyone", "docker"), "docker");
  assert.equal(normalizeRunner("docker", "owner-only"), "docker");
  assert.equal(normalizeRunner("docker", "anyone"), "docker");

  // A shared agent may run on the host.
  assert.equal(normalizeRunner("host", "anyone"), "host");
  assert.equal(normalizeRunner("host", "allowlist"), "host");
  assert.throws(() => normalizeRunner("host", "everybody"), /Invalid respondTo/);

  // OpenShell stub is registered but clearly refused until installed.
  assert.throws(() => normalizeRunner("openshell", "anyone"), /OpenShell/);
  assert.throws(() => normalizeRunner("unknown", "owner-only"), /Unknown runner/);

  // Allowlist normalization: deduplicates, lowercases, accepts string or array, rejects bad keys.
  assert.deepEqual(
    normalizeAllowlist(`${PUBKEY_A.toUpperCase()}, ${PUBKEY_B}\n${PUBKEY_A}`),
    [PUBKEY_A, PUBKEY_B],
  );
  assert.throws(() => normalizeAllowlist(["not-a-pubkey"]), /Invalid pubkey/);

  // Sandboxed agents may orchestrate (orchestrator.mjs keeps them to their
  // owner's sandboxed agents) and have a desktop (a sidecar container).
  assert.equal(isSandboxed({ runner: "host" }), false);
  assert.equal(isSandboxed({ runner: "docker" }), true);
  assert.doesNotThrow(() => assertSandboxRestrictions({ runner: "host", desktop: true, orchestrate: true }));
  assert.doesNotThrow(() => assertSandboxRestrictions({ runner: "docker", desktop: true }));
  assert.doesNotThrow(() => assertSandboxRestrictions({ runner: "docker", orchestrate: true }));
});

test("agentRecordFields gives the kind:30177 respond_to fields for meta.json", () => {
  assert.deepEqual(agentRecordFields({}), { respond_to: "owner-only" });
  assert.deepEqual(agentRecordFields({ respondTo: "anyone", respondToAllowlist: [PUBKEY_A] }), { respond_to: "anyone" });
  assert.deepEqual(agentRecordFields({ respondTo: "allowlist", owner: PUBKEY_A, respondToAllowlist: [PUBKEY_A, PUBKEY_B.toUpperCase()] }), {
    respond_to: "allowlist",
    respond_to_allowlist: [PUBKEY_B],
  });
  assert.deepEqual(agentRecordFields({ respondTo: "allowlist", owner: PUBKEY_A, respondToAllowlist: [PUBKEY_A] }), { respond_to: "owner-only" });
  assert.equal(agentRecordFields({ respondTo: "everybody" }), null);
  assert.equal(agentRecordFields({ respondTo: "allowlist", respondToAllowlist: ["bad"] }), null);
});

test("parseDotEnvValue parses quoted, unquoted, and export dotenv lines", () => {
  const sample = [
    "# OPENCODE_GO_API_KEY=commented",
    "export OPENCODE_GO_API_KEY='real-secret-123'",
    'OTHER_KEY="abc"',
  ].join("\n");
  assert.equal(parseDotEnvValue(sample, "OPENCODE_GO_API_KEY"), "real-secret-123");
  assert.equal(parseDotEnvValue(sample, "OTHER_KEY"), "abc");
  assert.equal(parseDotEnvValue(sample, "MISSING"), "");
});

test("host credential proxy authenticates per-agent tokens and swaps real credentials for OpenCode Go, Claude, and Antigravity", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-proxy-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstreamCalls = [];
  let agyRefreshCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const bodyText = init.body ? Buffer.from(init.body).toString("utf8") : "";
    upstreamCalls.push({ url, method: init.method, headers, bodyText });

    if (url === "https://opencode.example/zen/go/v1/chat/completions") {
      return new Response(JSON.stringify({ ok: true, provider: "opencode-go" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://anthropic.example/v1/messages?beta=true") {
      return new Response("event: ping\ndata: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url === "https://cloudcode.example/v1internal:loadCodeAssist") {
      return new Response(JSON.stringify({ tier: "pro" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://gemini.example/v1beta/models/gemini-4-neon:generateContent") {
      return new Response(JSON.stringify({ ok: true, provider: "gemini" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("unexpected", { status: 500 });
  };

  const proxy = createSandboxProxy({
    dataDir: path.join(tmp, "data"),
    runDir: path.join(tmp, "run"),
    fetchImpl: mockFetch,
    upstreams: {
      opencodeGo: "https://opencode.example/zen/go",
      anthropic: "https://anthropic.example",
      agyCloudcode: "https://cloudcode.example",
      agyGemini: "https://gemini.example",
    },
    credentials: {
      opencodeGo: async () => ({ apiKey: "REAL_OPENCODE_SECRET" }),
      anthropic: async () => ({ mode: "oauth", value: "REAL_CLAUDE_OAUTH_SECRET" }),
      geminiApiKey: async () => ({ apiKey: "REAL_GEMINI_API_SECRET" }),
      hasGeminiApiKey: async () => true,
      agyAccessToken: async () => {
        agyRefreshCalls += 1;
        return "REAL_GOOGLE_ACCESS_SECRET";
      },
      agyProjectId: async () => "my-agy-project",
    },
    rateLimit: 20,
    log: { warn() {} },
  });
  t.after(() => proxy.close());

  const { token, sockPath } = await proxy.ensureAgent(PUBKEY_A);
  assert.match(token, /^bhs_[0-9a-f]{32}$/);

  // 1. Missing/wrong token is rejected with 401.
  const badAuth = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/opencode-go/v1/chat/completions",
    headers: { authorization: "Bearer wrong_token" },
    body: "{}",
  });
  assert.equal(badAuth.status, 401);

  // 2. OpenCode Go route swaps fake bearer token for real host API key.
  const oc = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/opencode-go/v1/chat/completions",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash" }),
  });
  assert.equal(oc.status, 200);
  assert.equal(JSON.parse(oc.body).provider, "opencode-go");
  assert.equal(upstreamCalls.at(-1).headers.authorization, "Bearer REAL_OPENCODE_SECRET");
  assert.ok(!oc.body.includes("REAL_OPENCODE_SECRET"));

  // 3. Claude Code connectivity probe HEAD /anthropic/api/hello succeeds without auth.
  const hello = await unixHttpRequest(sockPath, { method: "HEAD", path: "/anthropic/api/hello" });
  assert.equal(hello.status, 200);

  // 4. Claude Code /anthropic/v1/messages swaps fake OAuth token for real host OAuth token & streams SSE.
  const claude = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/anthropic/v1/messages?beta=true",
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: "claude-sonnet" }),
  });
  assert.equal(claude.status, 200);
  assert.match(claude.body, /event: ping/);
  assert.equal(upstreamCalls.at(-1).headers.authorization, "Bearer REAL_CLAUDE_OAUTH_SECRET");
  assert.equal(upstreamCalls.at(-1).headers["anthropic-beta"], "oauth-2025-04-20");

  // 5. Antigravity /agy/token rejects wrong refresh_token and issues synthetic token for valid one.
  const badToken = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/agy/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=refresh_token&refresh_token=bogus",
  });
  assert.equal(badToken.status, 401);

  const okToken = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/agy/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=refresh_token&refresh_token=${token}`,
  });
  assert.equal(okToken.status, 200);
  assert.equal(JSON.parse(okToken.body).access_token, token);

  // 6. Antigravity /agy/cloudcode/* swaps fake bearer for real Google access token.
  const agy = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/agy/cloudcode/v1internal:loadCodeAssist",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ project: "my-agy-project" }),
  });
  assert.equal(agy.status, 200);
  assert.equal(JSON.parse(agy.body).tier, "pro");
  assert.equal(upstreamCalls.at(-1).headers.authorization, "Bearer REAL_GOOGLE_ACCESS_SECRET");
  assert.equal(agyRefreshCalls, 1);

  // 6b. Antigravity /agy/gemini/* swaps x-goog-api-key for real host GEMINI_API_KEY.
  const gem = await unixHttpRequest(sockPath, {
    method: "POST",
    path: "/agy/gemini/v1beta/models/gemini-4-neon:generateContent",
    headers: { "x-goog-api-key": token, "content-type": "application/json" },
    body: JSON.stringify({ contents: [] }),
  });
  assert.equal(gem.status, 200);
  assert.equal(JSON.parse(gem.body).provider, "gemini");
  assert.equal(upstreamCalls.at(-1).headers["x-goog-api-key"], "REAL_GEMINI_API_SECRET");

  // 7. Unknown route returns 404.
  const missing = await unixHttpRequest(sockPath, {
    method: "GET",
    path: "/evil/ssrf",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(missing.status, 404);
});

test("a sandboxed runner learns from its proxy whether Claude is off, and when it was", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-off-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const proxy = createSandboxProxy({ dataDir: path.join(tmp, "data"), runDir: path.join(tmp, "run"), homeDir: tmp, env: {}, log: { warn() {} } });
  t.after(() => proxy.close());
  const { token, sockPath } = await proxy.ensureAgent(PUBKEY_A);
  const fetchImpl = async (url, { headers }) => {
    const { status, body } = await unixHttpRequest(sockPath, { path: new URL(url).pathname, headers });
    return { ok: status === 200, status, json: async () => JSON.parse(body) };
  };
  const ask = (CLAUDE_CODE_OAUTH_TOKEN = token) => claudeState({ env: { HOME: "/nonexistent", BUZZ_HOST_CLAUDE_STATE_URL: "http://127.0.0.1:1/claude/state", CLAUDE_CODE_OAUTH_TOKEN }, fetchImpl });
  assert.deepEqual(await ask(), { off: false, offPeriods: [] });
  const changedAt = "2026-01-02T03:04:05.000Z";
  await writeClaudeSwitch({ enabled: false, changedAt, leftStopped: [PUBKEY_B] }, { env: { HOME: tmp } });
  assert.deepEqual(await ask(), { off: true, offPeriods: [[Date.parse(changedAt), null]] }, "and nothing else of that file");
  await assert.rejects(ask("someone-else"), /HTTP 401/);
});

test("host credential proxy enforces per-agent rate limit", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-rl-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const proxy = createSandboxProxy({
    dataDir: path.join(tmp, "data"),
    runDir: path.join(tmp, "run"),
    rateLimit: 2,
    log: { warn() {} },
  });
  t.after(() => proxy.close());

  const { sockPath } = await proxy.ensureAgent(PUBKEY_A);
  const r1 = await unixHttpRequest(sockPath, { method: "HEAD", path: "/anthropic/api/hello" });
  const r2 = await unixHttpRequest(sockPath, { method: "HEAD", path: "/anthropic/api/hello" });
  const r3 = await unixHttpRequest(sockPath, { method: "HEAD", path: "/anthropic/api/hello" });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
});

test("scoped MCP bridge pins pubkey server-side, allows memory/optional attention, and blocks host tools", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-mcp-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  let attentionEnabled = false;
  let orchestrateEnabled = false;
  const seenCalls = [];
  const bridge = createSandboxMcpBridge({
    runDir: path.join(tmp, "run"),
    isAttentionEnabled: async () => attentionEnabled,
    isOrchestrateEnabled: async () => orchestrateEnabled,
    orchestratorTools: [{ name: "orch_delegate" }, { name: "orch_capabilities" }],
    callTool: async (pubkey, name, args) => {
      seenCalls.push({ pubkey, name, args });
      return `ok:${pubkey.slice(0, 4)}:${name}`;
    },
    log: { warn() {} },
  });
  t.after(() => bridge.close());

  const { sockPath } = await bridge.ensureAgent(PUBKEY_A);

  // Spoofed pubkey in payload is ignored; server pins PUBKEY_A.
  const mem = await unixJsonLine(sockPath, { pubkey: PUBKEY_B, name: "mem_get", args: { slug: "core" } });
  assert.equal(mem.result, `ok:${PUBKEY_A.slice(0, 4)}:mem_get`);
  assert.equal(seenCalls.at(-1).pubkey, PUBKEY_A);

  // acp-proxy reads core memory at session start via memory_core.
  const core = await unixJsonLine(sockPath, { pubkey: PUBKEY_B, name: "memory_core", args: {} });
  assert.equal(core.result, `ok:${PUBKEY_A.slice(0, 4)}:memory_core`);
  assert.equal(seenCalls.at(-1).pubkey, PUBKEY_A);

  // Attention tools blocked while Attention is off.
  const attOff = await unixJsonLine(sockPath, { name: "interest_list", args: {} });
  assert.match(attOff.error, /not permitted/);
  assert.equal(isAllowedSandboxTool("interest_list", { attentionEnabled: false }), false);

  // Attention tools allowed once enabled.
  attentionEnabled = true;
  const attOn = await unixJsonLine(sockPath, { name: "interest_list", args: {} });
  assert.equal(attOn.result, `ok:${PUBKEY_A.slice(0, 4)}:interest_list`);

  // Host-only tools (hermes profile, unknown) are ALWAYS blocked; orch_* only
  // while Orchestrator is off.
  for (const blocked of ["orch_delegate", "orch_capabilities", "_ensure_hermes_profile", "desktop_click"]) {
    const res = await unixJsonLine(sockPath, { name: blocked, args: {} });
    assert.match(res.error, /not permitted/, `${blocked} should be blocked`);
  }
  assert.deepEqual((await unixJsonLine(sockPath, { op: "orch.tools" })).result.tools, []);

  // Orchestrator on: orch_* tools listed and forwarded under the socket's own pubkey.
  orchestrateEnabled = true;
  assert.deepEqual((await unixJsonLine(sockPath, { op: "orch.tools" })).result.tools.map((t) => t.name), ["orch_delegate", "orch_capabilities"]);
  const orch = await unixJsonLine(sockPath, { pubkey: PUBKEY_B, name: "orch_delegate", args: { chat: "x" } });
  assert.equal(orch.result, `ok:${PUBKEY_A.slice(0, 4)}:orch_delegate`);
  assert.equal(seenCalls.at(-1).pubkey, PUBKEY_A);
  for (const blocked of ["orch_unknown", "_ensure_hermes_profile"]) {
    const res = await unixJsonLine(sockPath, { name: blocked, args: {} });
    assert.match(res.error, /not permitted/, `${blocked} should be blocked`);
  }
  orchestrateEnabled = false;

  // The runner's turn notices always pass (orchestrator.mjs only accepts them
  // for this agent's own worker chats), pinned to this agent.
  for (const name of ["_acp_turn_start", "_acp_turn_step", "_acp_turn_done"]) {
    const res = await unixJsonLine(sockPath, { pubkey: PUBKEY_B, name, args: { channel: "c" } });
    assert.equal(res.result, `ok:${PUBKEY_A.slice(0, 4)}:${name}`);
    assert.equal(seenCalls.at(-1).pubkey, PUBKEY_A);
  }
});

test("scoped MCP bridge forwards computer tools only while the agent has a desktop", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-mcp-desk-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  let desktopOn = false;
  const created = [];
  const calls = [];
  const computerModule = async () => ({
    instructions: (pk) => `desk:${pk.slice(0, 4)}`,
    createComputer(pk, opts) {
      created.push({ pk, opts });
      return {
        tools: async () => [{ name: "click", description: "c", inputSchema: { type: "object" } }],
        call: async (name, args, o) => {
          calls.push({ name, args, chat: o?.chat });
          return { content: [{ type: "text", text: `did ${name}` }] };
        },
        close() {},
      };
    },
  });
  const bridge = createSandboxMcpBridge({
    runDir: path.join(tmp, "run"),
    isAttentionEnabled: async () => false,
    isDesktopEnabled: async () => desktopOn,
    computerModule,
    callTool: async (pubkey, name) => `ok:${name}`,
    log: { warn() {} },
  });
  t.after(() => bridge.close());
  const { sockPath } = await bridge.ensureAgent(PUBKEY_A);

  // No desktop: no tools, and computer names are refused like any host tool.
  assert.match((await unixJsonLine(sockPath, { op: "computer.tools" })).error, /no desktop/);
  assert.match((await unixJsonLine(sockPath, { name: "click", args: {} })).error, /not permitted/);
  assert.equal(created.length, 0);

  desktopOn = true;
  const listed = await unixJsonLine(sockPath, { op: "computer.tools" });
  assert.deepEqual(listed.result.tools.map((x) => x.name), ["click"]);
  assert.equal(listed.result.instructions, `desk:${PUBKEY_A.slice(0, 4)}`);
  // Always a sidecar desktop for the socket's own agent, never another pubkey.
  assert.deepEqual(created, [{ pk: PUBKEY_A, opts: { sandboxed: true } }]);

  const chat = "61ace2b8-1160-44c8-ad2b-6efd96b816af";
  const res = await unixJsonLine(sockPath, { pubkey: PUBKEY_B, name: "click", args: { x: 1 }, chat });
  assert.equal(res.computer.content[0].text, "did click");
  assert.deepEqual(calls.at(-1), { name: "click", args: { x: 1 }, chat });
  // A malformed chat key is dropped, not passed through.
  await unixJsonLine(sockPath, { name: "click", args: {}, chat: "../../etc" });
  assert.equal(calls.at(-1).chat, "");
  // Memory still goes to buzz-host's own handler; orchestrator stays blocked.
  assert.equal((await unixJsonLine(sockPath, { name: "mem_get", args: {} })).result, "ok:mem_get");
  assert.match((await unixJsonLine(sockPath, { name: "orch_delegate", args: {} })).error, /not permitted/);

  desktopOn = false;
  assert.match((await unixJsonLine(sockPath, { name: "click", args: {} })).error, /not permitted/);
});

test("container MCP lists and forwards computer tools through the scoped bridge", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-cmcp-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const calls = [];
  const bridge = createSandboxMcpBridge({
    runDir: path.join(tmp, "run"),
    isAttentionEnabled: async () => false,
    isDesktopEnabled: async () => true,
    computerModule: async () => ({
      instructions: () => "Your computer: test desktop",
      createComputer: () => ({
        tools: async () => [{ name: "click", description: "c", inputSchema: { type: "object" } }],
        call: async (name, args, o) => {
          calls.push({ name, args, chat: o.chat });
          return { content: [{ type: "text", text: "clicked" }] };
        },
        close() {},
      }),
    }),
    callTool: async (pubkey, name) => `mem:${name}`,
    log: { warn() {} },
  });
  t.after(() => bridge.close());
  const { sockPath } = await bridge.ensureAgent(PUBKEY_A);
  const chat = "61ace2b8-1160-44c8-ad2b-6efd96b816af";
  const { spawn } = await import("node:child_process");
  const readline = (await import("node:readline")).default;
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "container-mcp.mjs")], {
    env: { ...process.env, BUZZ_HOST_MCP_SOCK: sockPath, BUZZ_SANDBOX_COMPUTER: "1", BUZZHOST_CHAT: chat },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => child.kill());
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const i = ++id;
      waiting.set(i, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method, params })}\n`);
    });
  const init = await rpc("initialize", {});
  assert.match(init.result.instructions, /Your computer: test desktop/);
  const names = (await rpc("tools/list", {})).result.tools.map((x) => x.name);
  assert.ok(names.includes("mem_get") && names.includes("click"));
  const res = await rpc("tools/call", { name: "click", arguments: { x: 3 } });
  assert.equal(res.result.content[0].text, "clicked");
  assert.deepEqual(calls, [{ name: "click", args: { x: 3 }, chat }]);
  assert.equal((await rpc("tools/call", { name: "mem_get", arguments: {} })).result.content[0].text, "mem:mem_get");
  assert.equal((await rpc("tools/call", { name: "orch_delegate", arguments: {} })).result.isError, true);
});

test("desktop sidecar args: hardened, filtered network, only the desktop's own dirs", () => {
  const dir = `/home/u/.local/share/buzz-host/agents/${PUBKEY_A}/desktop`;
  const socketDir = `/run/user/1000/buzz-host/desktop/${PUBKEY_A.slice(0, 16)}`;
  const args = buildDesktopArgs({
    pubkey: PUBKEY_A,
    dir,
    socketDir,
    launcherDir: "/home/u/.local/lib/buzz-host/desktop",
    cuaDriver: "/home/u/.local/share/buzz-host/tools/cua/cua-driver",
    env: { HERMES_BD_DISPLAY_NUM: "1" },
    uid: 1000,
    gid: 1000,
  });
  // The entry script's dir is this checkout, wherever it lives (maybe under ~/buzz-agents).
  const joined = args.join(" ").replaceAll(path.dirname(DESKTOP_ENTRY), "<entry>");
  assert.equal(args[args.indexOf("--name") + 1], desktopContainerName(PUBKEY_A));
  assert.notEqual(desktopContainerName(PUBKEY_A), containerName(PUBKEY_A));
  for (const flag of ["--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--read-only", "--init"])
    assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--network") + 1], "buzz-sandbox");
  assert.equal(args[args.indexOf("--user") + 1], "1000:1000");
  assert.ok(args.some((a) => a.startsWith("--memory=")) && args.some((a) => a.startsWith("--pids-limit=")));
  const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
  for (const m of mounts) {
    const [src, dst, mode] = m.split(":");
    if (dst === "/etc/passwd" || dst === "/etc/group") {
      assert.equal(mode, "ro");
      continue;
    }
    assert.equal(src, dst, "mounted at its host path");
    if (mode === "rw") assert.ok([dir, socketDir].includes(src), `only the desktop's own dirs are writable: ${m}`);
  }
  // Nothing of the agent's identity, workspace or credentials.
  assert.doesNotMatch(joined, /sandbox\.env|\/key\b|auth\.json|buzz-agents|proxy\.sock|docker\.sock|\/dev\/uinput/);
  assert.throws(() => buildDesktopArgs({ pubkey: PUBKEY_A, dir, socketDir, launcherDir: "/x", cuaDriver: "/y", env: { A: "a\nb" } }), /newline/);
});

test("Docker sandbox config and args harden container and never leak host secrets or meta.json", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-docker-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const agentDir = path.join(tmp, "agents", PUBKEY_A);
  const sandboxRunDir = path.join(tmp, "run", "sandbox", PUBKEY_A.slice(0, 16));
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(sandboxRunDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "key"), "f".repeat(64) + "\n", { mode: 0o600 });
  await fs.writeFile(path.join(agentDir, "auth.json"), JSON.stringify(["auth", OWNER, "sig", "0".repeat(128)]), {
    mode: 0o600,
  });

  const proxyToken = "bhs_" + "9".repeat(32);
  const sandboxHome = await prepareSandboxHome({
    agentDir,
    pubkey: PUBKEY_A,
    model: "opencode-go:deepseek-v4.1-flash",
    proxyToken,
    agyProjectId: "proj-123",
  });

  const hermesYaml = await fs.readFile(path.join(sandboxHome, ".hermes/config.yaml"), "utf8");
  const hermesEnv = await fs.readFile(path.join(sandboxHome, ".hermes/.env"), "utf8");
  const agySettings = JSON.parse(
    await fs.readFile(path.join(sandboxHome, ".gemini/antigravity-acp/settings.json"), "utf8"),
  );
  const agyToken = JSON.parse(
    await fs.readFile(path.join(sandboxHome, ".gemini/antigravity-acp/acp_token.json"), "utf8"),
  );
  assert.match(hermesYaml, /http:\/\/127\.0\.0\.1:18461\/opencode-go\/v1/);
  assert.match(hermesYaml, /disabled_toolsets:\n\s+- cronjob/);
  assert.match(hermesEnv, new RegExp(`OPENCODE_GO_API_KEY=${proxyToken}`));
  assert.deepEqual(agySettings, { auth: { type: "oauth-personal" } });
  assert.equal(agyToken.token_uri, "http://127.0.0.1:18461/agy/token");

  // Antigravity PreToolUse guard plugin denies built-in `schedule` inside sandbox.
  const agyGuardHooks = JSON.parse(
    await fs.readFile(path.join(sandboxHome, ".gemini/config/plugins/buzz-host-guards/hooks.json"), "utf8"),
  );
  assert.equal(agyGuardHooks["buzz-host-no-schedule"].PreToolUse[0].matcher, "schedule");
  const denyStat = await fs.stat(path.join(sandboxHome, ".gemini/config/plugins/buzz-host-guards/deny-schedule.sh"));
  assert.ok((denyStat.mode & 0o111) !== 0, "sandbox deny-schedule.sh must be executable");
  assert.equal(agyToken.refresh_token, proxyToken);
  assert.equal(agyToken.project_id, "proj-123");

  // Antigravity >= 1.5.21 signs in from antigravity-cli/antigravity-oauth-token (keyring format).
  const agyOauth = JSON.parse(
    await fs.readFile(path.join(sandboxHome, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8"),
  );
  assert.equal(agyOauth.auth_method, "consumer");
  assert.equal(agyOauth.token.access_token, proxyToken);
  assert.equal(agyOauth.token.refresh_token, proxyToken);
  assert.ok(Date.parse(agyOauth.token.expiry) > Date.parse("2090-01-01"));
  const agyOauthStat = await fs.stat(path.join(sandboxHome, ".gemini/antigravity-cli/antigravity-oauth-token"));
  assert.equal(agyOauthStat.mode & 0o777, 0o600);

  const envFile = await writeSandboxEnv({
    agentDir,
    sandboxRunDir,
    pubkey: PUBKEY_A,
    meta: {
      community: "wss://buzz.example.ts.net",
      owner: OWNER,
      runtime: "hermes",
      model: "",
      concurrency: 2,
      respondTo: "anyone",
      respondToAllowlist: [],
      hasInstructions: true,
    },
    proxyToken,
    withAttention: false,
  });
  const envContent = await fs.readFile(envFile, "utf8");
  assert.match(envContent, /BUZZ_ACP_RESPOND_TO=anyone/);
  assert.match(envContent, /BUZZ_ACP_LAZY_POOL=true/);
  assert.match(envContent, /BUZZ_ACP_IDLE_POOL_SLEEP=300/);
  assert.match(envContent, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:18461\/anthropic/);
  assert.match(envContent, new RegExp(`CLAUDE_CODE_OAUTH_TOKEN=${proxyToken}`));
  assert.match(envContent, /BUZZ_HOST_CLAUDE_STATE_URL=http:\/\/127\.0\.0\.1:18461\/claude\/state/);
  assert.match(envContent, /BUZZ_HOST_SANDBOX=1/);
  assert.doesNotMatch(envContent, /BUZZ_HOST_GUEST_TIMER_CAPS/, "the owner's own agent");
  // An agent the admin made for a guest (no createdByTokenId): the caller says it is a guest's.
  const guestEnv = await fs.readFile(
    await writeSandboxEnv({ agentDir, sandboxRunDir, pubkey: PUBKEY_A, meta: { community: "wss://buzz.example.ts.net", owner: OWNER, runtime: "claude" }, proxyToken, guestTimerCaps: true }),
    "utf8",
  );
  assert.match(guestEnv, /^BUZZ_HOST_GUEST_TIMER_CAPS=1$/m);
  // Without the caller's answer, one a guest token created still counts.
  const createdEnv = await fs.readFile(
    await writeSandboxEnv({ agentDir, sandboxRunDir, pubkey: PUBKEY_A, meta: { community: "wss://buzz.example.ts.net", owner: OWNER, runtime: "claude", createdByTokenId: "tok_x" }, proxyToken }),
    "utf8",
  );
  assert.match(createdEnv, /^BUZZ_HOST_GUEST_TIMER_CAPS=1$/m);
  await writeSandboxEnv({ agentDir, sandboxRunDir, pubkey: PUBKEY_A, meta: { community: "wss://buzz.example.ts.net", owner: OWNER, runtime: "hermes", concurrency: 2, respondTo: "anyone", respondToAllowlist: [], hasInstructions: true }, proxyToken });
  // Hermes needs no host overrides.
  assert.equal(await fs.readFile(path.join(agentDir, "sandbox-hosts"), "utf8"), "");

  const args = buildDockerArgs({
    pubkey: PUBKEY_A,
    agentDir,
    workspaceDir: path.join(tmp, "work", PUBKEY_A),
    sandboxRunDir,
    controlDir: path.join(tmp, "run", `${PUBKEY_A.slice(0, 16)}.d`),
    libDir: "/opt/host-lib",
    agyBinaryPath: "/opt/host-agy",
    hasInstructions: true,
    uid: 1000,
    gid: 1000,
  });

  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--security-opt=no-new-privileges:true"));
  assert.ok(args.includes("--read-only"));
  assert.equal(args[args.indexOf("--network") + 1], SANDBOX_NETWORK);
  assert.ok(args.includes("--dns"));
  assert.ok(args.includes("1.1.1.1"));
  assert.ok(args.includes("--dns-search"));
  assert.ok(args.includes("--user"));
  assert.ok(args.includes("1000:1000"));
  assert.ok(args.includes("--env-file"));
  assert.ok(args.includes(containerName(PUBKEY_A)));
  // Secrets must NOT appear in CLI argv, and agentDir itself must NOT be mounted directly.
  assert.ok(!args.join(" ").includes(proxyToken));
  assert.ok(!args.includes(`${agentDir}:`));
  assert.ok(args.includes(`${path.join(agentDir, "instructions.md")}:/run/buzz-sandbox/instructions.md:ro`));
  assert.ok(args.includes("/opt/host-agy:/opt/antigravity/agy:ro"));
  assert.ok(!args.includes("--add-host"));
  // The relay's name is recorded for the local relay forwarder.
  assert.equal(await fs.readFile(path.join(agentDir, "sandbox-relay-host"), "utf8"), "buzz.example.ts.net\n");
  const relayArgs = buildDockerArgs({
    pubkey: PUBKEY_A,
    agentDir,
    workspaceDir: path.join(tmp, "work", PUBKEY_A),
    sandboxRunDir,
    controlDir: path.join(tmp, "run", `${PUBKEY_A.slice(0, 16)}.d`),
    libDir: "/opt/host-lib",
    relayHost: "buzz.example.ts.net",
  });
  assert.equal(relayArgs[relayArgs.indexOf("--add-host") + 1], `buzz.example.ts.net:${SANDBOX_GATEWAY}`);
  assert.ok(relayArgs.indexOf("--add-host") < relayArgs.indexOf("buzz-host-sandbox:latest"));
  // DNS stays on the public resolvers (Docker's embedded DNS can't reach the host through the filter).
  assert.equal(relayArgs.filter((a) => a === "--dns").length, 2);

  // Antigravity: its direct Google calls are pointed at a closed port.
  await writeSandboxEnv({
    agentDir,
    sandboxRunDir,
    pubkey: PUBKEY_A,
    meta: { community: "wss://buzz.example.ts.net", owner: OWNER, runtime: "antigravity" },
    proxyToken,
  });
  const hostsFile = await fs.readFile(path.join(agentDir, "sandbox-hosts"), "utf8");
  assert.equal(hostsFile, AGY_BLOCKED_HOSTS.map((h) => `${h} 127.0.0.1\n`).join(""));
  assert.ok(hostsFile.includes("www.googleapis.com 127.0.0.1"));
  assert.deepEqual(sandboxHosts("antigravity", true), []);
  assert.deepEqual(sandboxHosts("claude"), []);
  const agyArgs = buildDockerArgs({
    pubkey: PUBKEY_A,
    agentDir,
    workspaceDir: path.join(tmp, "work", PUBKEY_A),
    sandboxRunDir,
    controlDir: path.join(tmp, "run", `${PUBKEY_A.slice(0, 16)}.d`),
    libDir: "/opt/host-lib",
    hosts: sandboxHosts("antigravity"),
  });
  assert.ok(agyArgs.includes("www.googleapis.com:127.0.0.1"));
  assert.ok(agyArgs.indexOf("--add-host") < agyArgs.indexOf("buzz-host-sandbox:latest"));
});

test("sandboxRelayHost: only a wss:// DNS name on port 443 goes through the local forwarder", () => {
  assert.equal(sandboxRelayHost("wss://relay.example.ts.net"), "relay.example.ts.net");
  assert.equal(sandboxRelayHost("wss://Relay.Example.ts.net/"), "relay.example.ts.net");
  assert.equal(sandboxRelayHost("wss://relay.example.ts.net:443"), "relay.example.ts.net");
  for (const other of [
    "",
    undefined,
    "not a url",
    "ws://relay.example.ts.net",
    "https://relay.example.ts.net",
    "wss://relay.example.ts.net:8443",
    "wss://203.0.113.7",
    "wss://[2001:db8::1]",
    "wss://localhost",
  ]) {
    assert.equal(sandboxRelayHost(other), "", String(other));
  }
});

test("prepareSandboxHome skips the Antigravity OAuth token file in Gemini API key mode", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-agykey-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const agentDir = path.join(tmp, "agent");
  const proxyToken = "bhs_" + "8".repeat(32);
  await prepareSandboxHome({ agentDir, pubkey: PUBKEY_A, proxyToken });
  const tokenFile = path.join(agentDir, "sandbox-home/.gemini/antigravity-cli/antigravity-oauth-token");
  await fs.access(tokenFile);
  await prepareSandboxHome({ agentDir, pubkey: PUBKEY_A, proxyToken, useGeminiApiKey: true });
  await assert.rejects(fs.access(tokenFile));
});

test("runnerManager prepares and cleans up a docker agent cleanly", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-mgr-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, "data");
  const runDir = path.join(tmp, "run");
  const workDir = path.join(tmp, "work");
  const agentDir = path.join(dataDir, PUBKEY_A);
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "key"), "e".repeat(64) + "\n", { mode: 0o600 });
  await fs.writeFile(path.join(agentDir, "auth.json"), JSON.stringify(["auth", OWNER, "sig", "0".repeat(128)]), {
    mode: 0o600,
  });

  const mgr = createRunnerManager({
    dataDir,
    runDir,
    workDir,
    libDir: "/opt/lib",
    homeDir: tmp,
    callTool: async () => "ok",
    isAttentionEnabled: async () => false,
    log: { warn() {}, error() {} },
  });
  t.after(() => mgr.close());

  const prepared = await mgr.prepareAgent(PUBKEY_A, {
    pubkey: PUBKEY_A,
    owner: OWNER,
    community: "wss://buzz.example.ts.net",
    runtime: "claude",
    model: "",
    concurrency: 2,
    runner: "docker",
    respondTo: "anyone",
    respondToAllowlist: [],
    hasInstructions: false,
  });

  assert.ok(prepared);
  await fs.access(path.join(prepared.sandboxRunDir, "proxy.sock"));
  await fs.access(path.join(prepared.sandboxRunDir, "mcp.sock"));
  await fs.access(prepared.envFile);

  await mgr.cleanupAgent(PUBKEY_A);
  await assert.rejects(() => fs.access(path.join(prepared.sandboxRunDir, "proxy.sock")));
});

test("egress filter: nft table, systemd unit and docker-run agree on the bridge and unit", async () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const nft = await fs.readFile(path.join(here, "firewall", "buzz-sandbox.nft"), "utf8");
  const unit = await fs.readFile(path.join(here, "firewall", SANDBOX_FIREWALL_UNIT), "utf8");
  const dockerRun = await fs.readFile(path.join(here, "docker-run"), "utf8");

  // Every rule is scoped to the sandbox bridge, which docker-run creates by name.
  const ifRules = nft.split("\n").filter((l) => /^\s*iifname /.test(l));
  assert.ok(ifRules.length >= 3);
  for (const rule of ifRules) assert.match(rule, new RegExp(`iifname (!= )?"${SANDBOX_BRIDGE}"`));
  assert.match(dockerRun, new RegExp(`com\\.docker\\.network\\.bridge\\.name=${SANDBOX_BRIDGE}`));
  assert.match(dockerRun, /enable_icc=false/);
  assert.match(dockerRun, /--network "\$network"/);
  assert.match(dockerRun, new RegExp(`network="\\$\\{BUZZ_SANDBOX_NETWORK:-${SANDBOX_NETWORK}\\}"`));

  // Host-bound traffic is dropped on input; LAN, tailnet, link-local and loopback on forward.
  assert.match(nft, /hook input[^}]*iifname "buzzsbx0" counter drop/s);
  for (const cidr of ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]) {
    assert.ok(nft.includes(cidr), `blocked4 must include ${cidr}`);
  }
  assert.match(nft, /meta nfproto ipv6 counter drop/);

  // Fail closed: docker-run checks the same unit the installer enables.
  assert.match(dockerRun, new RegExp(`firewall_unit="${SANDBOX_FIREWALL_UNIT.replace(".", "\\.")}"`));
  assert.match(dockerRun, /systemctl is-active --quiet "\$firewall_unit"/);
  assert.match(unit, /ExecStart=\/usr\/bin\/nft -f \/etc\/buzz-host\/buzz-sandbox\.nft/);
  assert.match(unit, /Before=docker\.service/);
});

test("egress filter: the only opening is the relay forwarder on the bridge gateway, port 443, while it runs", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const nft = await fs.readFile(path.join(here, "firewall", "buzz-sandbox.nft"), "utf8");
  const socket = await fs.readFile(path.join(here, "firewall", "buzz-sandbox-relay.socket"), "utf8");
  const service = await fs.readFile(path.join(here, "firewall", "buzz-sandbox-relay.service"), "utf8");
  const firewallUnit = await fs.readFile(path.join(here, "firewall", SANDBOX_FIREWALL_UNIT), "utf8");
  const code = nft.replace(/#.*$/gm, "");

  // The file itself accepts nothing: the forwarder's opening is an empty chain
  // that only the relay socket fills.
  assert.ok(!/\baccept\b/.test(code.replace(/policy accept;/g, "")), "buzz-sandbox.nft must not accept anything itself");
  assert.match(code, /chain relay_forwarder \{\s*\}/);
  // Base chains stay policy accept for other traffic, so default-deny for the
  // bridge comes from the catch-all drops, which must follow the jump.
  const rules = code.slice(code.lastIndexOf("table inet buzz_sandbox {")); // what comes before only clears the old ones
  const input = rules.slice(rules.indexOf("chain input"), rules.indexOf("chain forward"));
  const inputRules = input.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("iifname"));
  assert.deepEqual(inputRules, [
    `iifname "${SANDBOX_BRIDGE}" ip daddr ${SANDBOX_GATEWAY} tcp dport ${SANDBOX_RELAY_PORT} jump relay_forwarder`,
    `iifname "${SANDBOX_BRIDGE}" counter drop`,
    `iifname != "${SANDBOX_BRIDGE}" ip daddr ${SANDBOX_GATEWAY} tcp dport ${SANDBOX_RELAY_PORT} counter drop`,
  ]);
  assert.equal(code.match(/jump relay_forwarder/g).length, 1);
  // The forward chain (LAN, tailnet, IPv6, other containers) has no exception.
  const forward = rules.slice(rules.indexOf("chain forward"));
  assert.ok(!/\baccept\b/.test(forward.replace(/policy accept;/, "")));

  // Only the socket opens the chain, once it is bound. It closes it before it lets go of
  // the address, and after any failure. The firewall unit starts with it closed, and its
  // reload leaves it alone.
  const execs = (unit) => unit.match(/^Exec.*$/gm);
  const flush = "/usr/bin/nft flush chain inet buzz_sandbox relay_forwarder";
  const load = "/usr/bin/nft -f /etc/buzz-host/buzz-sandbox.nft";
  assert.deepEqual(execs(socket), [
    "ExecStartPost=/usr/bin/nft 'flush chain inet buzz_sandbox relay_forwarder; add rule inet buzz_sandbox relay_forwarder counter accept'",
    `ExecStopPre=-${flush}`,
    `ExecStopPost=-${flush}`,
  ]);
  assert.deepEqual(execs(firewallUnit), [`ExecStartPre=-${flush}`, `ExecStart=${load}`, `ExecReload=${load}`, "ExecStop=/usr/bin/nft delete table inet buzz_sandbox"]);
  // Loading the file replaces every set and chain in it but that one.
  assert.deepEqual(
    [...code.matchAll(/^delete (set|chain) inet buzz_sandbox (\w+)$/gm)].map(([, kind, name]) => `${kind} ${name}`).sort(),
    [...rules.matchAll(/^\t(set|chain) (\w+) \{/gm)].map(([, kind, name]) => `${kind} ${name}`).filter((one) => one !== "chain relay_forwarder").sort(),
  );

  // The forwarder listens on that same address and port, only for the sandbox subnet.
  assert.match(socket, new RegExp(`^ListenStream=${SANDBOX_GATEWAY.replaceAll(".", "\\.")}:${SANDBOX_RELAY_PORT}$`, "m"));
  assert.match(socket, /^FreeBind=yes$/m);
  assert.match(socket, /^IPAddressDeny=any$/m);
  assert.match(socket, /^IPAddressAllow=172\.30\.0\.0\/24$/m);
  assert.match(socket, /^Requires=buzz-sandbox-firewall\.service$/m);
  assert.equal(path.basename(SANDBOX_RELAY_UNIT), "buzz-sandbox-relay.socket");
  // A byte pipe (no TLS termination), unprivileged, and its own egress limited too.
  assert.match(service, /^ExecStart=\/usr\/lib\/systemd\/systemd-socket-proxyd .*\$\{BUZZ_SANDBOX_RELAY_UPSTREAM\}$/m);
  assert.match(service, /^DynamicUser=yes$/m);
  assert.match(service, /^CapabilityBoundingSet=$/m);
  assert.match(service, /^IPAddressDeny=any$/m);

  // Syntax check with nft itself when an unprivileged network namespace is available.
  const check = await promisify(execFile)("unshare", ["-rn", "nft", "-c", "-f", path.join(here, "firewall", "buzz-sandbox.nft")]).then(
    () => "ok",
    (error) => (/nft: (Error|.*syntax)/i.test(String(error.stderr)) ? String(error.stderr) : null),
  );
  if (check === null) t.diagnostic("skipped nft -c (no unshare/nft here)");
  else assert.equal(check, "ok");
});

// A unit folder as `systemctl enable` leaves it, with the shipped units, a stand-in
// Docker (`docker`: more of its [Unit]), and the relay socket (`socket` is its text) wanted by `wantedBy`.
async function bootUnits(t, { socket, wantedBy, docker }) {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const dir = await makeTempDir("buzz-boot-units-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of [SANDBOX_FIREWALL_UNIT, "buzz-sandbox-relay.service"]) await fs.copyFile(path.join(here, "firewall", name), path.join(dir, name));
  await fs.writeFile(path.join(dir, SANDBOX_RELAY_UNIT), socket);
  await fs.writeFile(path.join(dir, "docker.service"), `[Unit]\n${docker}Requires=docker.socket\nAfter=docker.socket\n[Service]\nExecStart=/bin/true\n`);
  await fs.writeFile(path.join(dir, "docker.socket"), "[Socket]\nListenStream=/run/docker.sock\n");
  for (const [target, unit] of [
    ["multi-user.target", SANDBOX_FIREWALL_UNIT],
    ["multi-user.target", "docker.service"],
    ["sockets.target", "docker.socket"],
    [wantedBy, SANDBOX_RELAY_UNIT],
  ]) {
    await fs.mkdir(path.join(dir, `${target}.wants`), { recursive: true });
    await fs.symlink(`../${unit}`, path.join(dir, `${target}.wants`, unit));
  }
  return dir;
}

/** What systemd says about starting multi-user.target with those units: the lines about an ordering cycle through ours, or null without
 * systemd-analyze. It starts its account at any unit of the cycle, so ours may only be in a "Found dependency on" line (systemd 255). */
async function bootCycles(dir) {
  const vendor = "/usr/lib/systemd/system";
  const have = await promisify(execFile)("systemd-analyze", ["--version"]).then(() => fs.access(path.join(vendor, "multi-user.target"))).then(() => true, () => false);
  if (!have) return null;
  // Never /etc: this computer's own units (maybe the old ones) must not be read.
  const env = { PATH: process.env.PATH, SYSTEMD_UNIT_PATH: `${dir}:${vendor}` };
  const out = await promisify(execFile)("systemd-analyze", ["verify", "--man=no", "multi-user.target"], { env }).then(
    (r) => r.stdout + r.stderr,
    (e) => `${e.stdout}${e.stderr}`,
  );
  return out.split("\n").filter((l) => /ordering cycle|found dependency/i.test(l) && l.includes("buzz-sandbox"));
}

test("relay forwarder: the socket starts at boot (no ordering cycle), after the filter and before Docker", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const socket = await fs.readFile(path.join(here, "firewall", SANDBOX_RELAY_UNIT), "utf8");
  const lines = socket.split("\n");
  for (const line of [
    `Requires=${SANDBOX_FIREWALL_UNIT}`,
    `After=${SANDBOX_FIREWALL_UNIT}`,
    "DefaultDependencies=no",
    "Requires=sysinit.target",
    "After=sysinit.target",
    "Conflicts=shutdown.target",
    "Before=shutdown.target",
    "Before=docker.service",
  ])
    assert.ok(lines.includes(line), line);
  assert.deepEqual(lines.filter((l) => l.startsWith("WantedBy=")), ["WantedBy=multi-user.target"]);

  const cycles = async (text, wantedBy, docker = "") => bootCycles(await bootUnits(t, { socket: text, wantedBy, docker }));
  const now = await cycles(socket, "multi-user.target");
  if (now === null) {
    t.diagnostic("skipped the boot check (no systemd-analyze here)");
    return;
  }
  assert.deepEqual(now, []);
  // Some systems' Docker has no default dependencies, so it isn't ordered after basic.target.
  assert.deepEqual(await cycles(socket, "multi-user.target", "DefaultDependencies=no\n"), []);
  // An install that stopped half-way (new unit, old link) boots too.
  assert.deepEqual(await cycles(socket, "sockets.target"), []);
  // The check does find the cycle: the unit as it was before, and with only its WantedBy= changed.
  const old = lines.filter((l) => !/^(DefaultDependencies|(Requires|After)=sysinit|(Conflicts|Before)=)/.test(l)).join("\n");
  assert.notDeepEqual(await cycles(old, "sockets.target"), []);
  assert.notDeepEqual(await cycles(old, "multi-user.target"), []);
});

test("install-relay-forwarder.sh: re-running it moves the old sockets.target link over, --remove leaves none", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  // The script's own enable and disable commands, on a throwaway root.
  const enable = script.match(/^systemctl (\S*enable) "\$socket"$/m)[1];
  assert.match(script, /^ {2}systemctl disable --now "\$socket"/m);
  const root = await makeTempDir("buzz-fwd-root-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const units = path.join(root, "etc/systemd/system");
  await fs.mkdir(path.join(units, "sockets.target.wants"), { recursive: true });
  await fs.copyFile(path.join(here, "firewall", SANDBOX_RELAY_UNIT), path.join(units, SANDBOX_RELAY_UNIT));
  await fs.symlink(`/etc/systemd/system/${SANDBOX_RELAY_UNIT}`, path.join(units, "sockets.target.wants", SANDBOX_RELAY_UNIT));
  const links = async () => (await fs.readdir(units, { recursive: true })).filter((f) => f.endsWith(`.wants/${SANDBOX_RELAY_UNIT}`));
  const systemctl = (verb) => promisify(execFile)("systemctl", [`--root=${root}`, verb, SANDBOX_RELAY_UNIT]);
  if (!(await promisify(execFile)("systemctl", ["--version"]).then(() => true, () => false))) {
    t.diagnostic("skipped (no systemctl here)");
    return;
  }
  for (const run of ["first", "second"]) {
    await systemctl(enable);
    assert.deepEqual(await links(), [`multi-user.target.wants/${SANDBOX_RELAY_UNIT}`], run);
  }
  await systemctl("disable");
  assert.deepEqual(await links(), []);
});

test("egress filter: port 443 opens and closes with the forwarder only, and a reload leaves it as it is (nft in a user namespace)", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const nftFile = path.join(here, "firewall", "buzz-sandbox.nft");
  const socket = await fs.readFile(path.join(here, "firewall", "buzz-sandbox-relay.socket"), "utf8");
  const firewallUnit = await fs.readFile(path.join(here, "firewall", SANDBOX_FIREWALL_UNIT), "utf8");
  const installer = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  // Run the units' own commands (systemd word splitting is plain shell quoting here).
  const cmd = (unit, key) => unit.match(new RegExp(`^${key}=(.*)$`, "m"))[1].replace(/^-/, "");
  const local = (command) => command.replaceAll("/usr/bin/nft", "nft").replace("/etc/buzz-host/buzz-sandbox.nft", `"${nftFile}"`);
  const [open, close, closed, before, load, reload, unload] = [
    [socket, "ExecStartPost"], [socket, "ExecStopPre"], [socket, "ExecStopPost"],
    [firewallUnit, "ExecStartPre"], [firewallUnit, "ExecStart"], [firewallUnit, "ExecReload"], [firewallUnit, "ExecStop"],
  ].map(([unit, key]) => local(cmd(unit, key)));
  const removeFlush = installer.match(/^\s*(nft flush chain inet buzz_sandbox relay_forwarder) 2>\/dev\/null \|\| true$/m)[1];
  const state = (label) => `printf '%s ' ${label}; nft list chain inet buzz_sandbox relay_forwarder | grep -c 'accept' || true`;
  const others = "nft list table inet buzz_sandbox | grep -v 'counter packets 0 bytes 0 accept'";
  const start = `{ ${before} 2>/dev/null || true; }; ${load}`;
  const script = [
    "set -e",
    start, state("fresh"), `all="$(${others})"`,
    open, state("socket-on"),
    // A reload, twice: open as before, once, and the other rules made anew.
    "nft add rule inet buzz_sandbox forward counter accept; nft add element inet buzz_sandbox blocked4 '{ 203.0.113.0/24 }'",
    reload, reload, state("reload-on"), `[[ "$(${others})" == "$all" ]] && echo same-rules`,
    close, state("socket-stops"), closed,
    reload, state("reload-off"),
    // The filter starts closed, also over what an earlier run left.
    open, start, state("filter-starts"),
    // A restart of it: the socket is stopped first and opens the port again after it.
    open, close, closed, unload, start, state("filter-restarts"), open, state("socket-back"),
    removeFlush, state("removed"),
    // Over the rules an older version loaded.
    unload, "nft 'table inet buzz_sandbox { set blocked4 { type ipv4_addr; flags interval; }; chain relay_forwarder { }; chain input { type filter hook input priority filter - 10; policy accept; iifname \"buzzsbx0\" drop; }; chain forward { type filter hook forward priority filter - 10; policy accept; ip daddr @blocked4 drop; }; }'",
    load, `[[ "$(${others})" == "$all" ]] && echo same-rules`,
  ].join("\n");
  const run = await promisify(execFile)("unshare", ["-rn", "bash", "-c", script]).then(
    ({ stdout }) => stdout,
    (error) => ({ error }),
  );
  if (typeof run !== "string") {
    t.diagnostic(`skipped (no unprivileged nft here: ${String(run.error.stderr || run.error.message).trim().split("\n")[0]})`);
    return;
  }
  assert.deepEqual(run.trim().split("\n"), [
    "fresh 0", "socket-on 1", "reload-on 1", "same-rules", "socket-stops 0", "reload-off 0",
    "filter-starts 0", "filter-restarts 0", "socket-back 1", "removed 0", "same-rules",
  ]);
});

test("install-relay-forwarder.sh refuses bad upstreams before touching the system", async () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  assert.match(script, /\[\[ \$EUID -eq 0 \]\]/);
  // Unit names and the forwarder rule it checks for match the shipped files.
  assert.match(script, /socket=buzz-sandbox-relay\.socket/);
  assert.match(script, /service=buzz-sandbox-relay\.service/);
  assert.match(script, new RegExp(`ip daddr ${SANDBOX_GATEWAY.replaceAll(".", "\\.")} tcp dport ${SANDBOX_RELAY_PORT} jump relay_forwarder`));
  // The upstream address check, run without root: extract it and try a few values.
  const start = script.indexOf('upstream="${1:-}"');
  const end = script.indexOf("systemctl is-active --quiet buzz-sandbox-firewall.service");
  const snippet = `set -euo pipefail\n${script.slice(start, end)}\necho "$ip $port $upstream"\n`;
  const tryUpstream = (value) =>
    promisify(execFile)("bash", ["-c", snippet, "x", value]).then(
      ({ stdout }) => stdout.trim(),
      () => null,
    );
  // Loopback only, normalised to base 10 (a leading zero is not octal).
  assert.equal(await tryUpstream("127.0.0.1:8443"), "127.0.0.1 8443 127.0.0.1:8443");
  assert.equal(await tryUpstream("127.0.0.1:0443"), "127.0.0.1 443 127.0.0.1:443");
  assert.equal(await tryUpstream("127.0.0.1:010"), "127.0.0.1 10 127.0.0.1:10");
  assert.equal(await tryUpstream("127.000.0.010:8443"), "127.0.0.10 8443 127.0.0.10:8443");
  assert.equal(await tryUpstream("[::1]:443"), "::1 443 [::1]:443");
  assert.equal(await tryUpstream("[::1]:08"), "::1 8 [::1]:8");
  // The long spelling of ::1 becomes ::1, which is what ss prints for the listener check.
  assert.equal(await tryUpstream("[0:0:0:0:0:0:0:1]:443"), "::1 443 [::1]:443");
  for (const bad of [
    "",
    "relay.example.ts.net:443",
    "127.0.0.1",
    "127.0.0.1:0",
    "127.0.0.1:00000",
    "127.0.0.1:70000",
    "127.0.0.1:65536",
    "127.0.0.256:443",
    "172.30.0.1:443",
    "1.2.3.4:443 -x",
    // Tailscale Serve on the tailnet IP would stamp the owner's identity headers.
    "100.64.0.5:443",
    "100.100.100.100:443",
    "[fd7a:115c:a1e0::1]:443",
    "192.168.1.10:443",
    "0.0.0.0:443",
    "[::]:443",
  ]) {
    assert.equal(await tryUpstream(bad), null, bad);
  }
});

// Runs a marked block of install-relay-forwarder.sh with stand-in commands on PATH.
async function forwarderBlock(t, begin, end, stubs) {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  const start = script.indexOf(begin);
  const stop = script.indexOf(end);
  assert.ok(start > 0 && stop > start, `${begin} .. ${end}`);
  const bin = await makeTempDir("buzz-fwd-stubs-");
  t.after(() => fs.rm(bin, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(stubs)) {
    await fs.writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  // Only the stubs and the basics: no real ufw, nft, firewall-cmd or iptables.
  const basics = await makeTempDir("buzz-fwd-basics-");
  t.after(() => fs.rm(basics, { recursive: true, force: true }));
  for (const tool of ["awk", "grep", "head", "sed", "cat", "touch", "rm"]) {
    const { stdout } = await promisify(execFile)("bash", ["-c", `command -v ${tool}`]);
    await fs.symlink(stdout.trim(), path.join(basics, tool));
  }
  return { block: script.slice(start, stop), env: { PATH: `${bin}:${basics}`, LOG: path.join(bin, "log") }, bin };
}
const runBlock = (block, tail, env, args = []) =>
  promisify(execFile)("/bin/bash", ["-c", `set -euo pipefail\n${block}\n${tail}`, "x", ...args], { env }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
  );
const readLog = (file) => fs.readFile(file, "utf8").catch(() => "");

test("install-relay-forwarder.sh: with ufw active it adds exactly the narrow rule, and --remove deletes it", async (t) => {
  const RULE = "in on buzzsbx0 to 172.30.0.1 port 443 proto tcp";
  // A stand-in ufw: "status" from $UFW_STATUS, "show added" lists the rule while $LOG/rule exists.
  const { block, env } = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    ufw: `echo "ufw $*" >> "$LOG"
case "$1" in
  status) echo "Status: $UFW_STATUS" ;;
  show) echo "Added user rules (see 'ufw status' for running firewall):"; [[ -e "$LOG.rule" ]] && echo "ufw allow ${RULE} comment 'buzz-sandbox-relay'"; true ;;
  allow) touch "$LOG.rule"; echo "Rule added" ;;
  delete) rm -f "$LOG.rule"; echo "Rule deleted" ;;
esac`,
    nft: `echo "nft $*" >> "$LOG"; cat <<'NFT'
table ip filter {
	chain ufw-user-input {
	}
	chain INPUT {
		type filter hook input priority filter; policy drop;
	}
}
table inet buzz_sandbox {
	chain input {
		type filter hook input priority filter - 10; policy accept;
	}
}
NFT`,
  });
  const ufwCalls = async () => (await readLog(env.LOG)).split("\n").filter((l) => l.startsWith("ufw ") && !/^ufw (status|show)/.test(l));

  // Active, no rule yet: added once, with the comment, and nothing else is warned about.
  let r = await runBlock(block, "open_host_firewall", { ...env, UFW_STATUS: "active" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(await ufwCalls(), [`ufw allow ${RULE} comment buzz-sandbox-relay`]);
  assert.match(r.stdout, /ufw is active: added 'ufw allow in on buzzsbx0 to 172\.30\.0\.1 port 443 proto tcp comment buzz-sandbox-relay'/);
  assert.equal(r.stderr, "");
  // A re-run doesn't add it again.
  r = await runBlock(block, "open_host_firewall", { ...env, UFW_STATUS: "active" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await ufwCalls()).length, 1);
  assert.match(r.stdout, /already there/);
  // --remove: deleted (ours: it carries the comment; ufw deletes it by the rule alone).
  r = await runBlock(block, "close_host_firewall", { ...env, UFW_STATUS: "active" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual((await ufwCalls()).slice(1), [`ufw delete allow ${RULE}`]);
  // Nothing to delete: ufw isn't asked to.
  r = await runBlock(block, "close_host_firewall", { ...env, UFW_STATUS: "inactive" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await ufwCalls()).length, 2);
  // Installed but inactive: no rule; the INPUT drop chain it would own is reported instead.
  r = await runBlock(block, "open_host_firewall", { ...env, UFW_STATUS: "inactive" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await ufwCalls()).length, 2);
  assert.match(r.stderr, /another firewall drops incoming traffic by default[\s\S]*  ip filter INPUT\n/);
  assert.doesNotMatch(r.stderr, /buzz_sandbox (input|filter)/);
  // ufw refusing the rule fails the install.
  const failing = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    ufw: `case "$1" in status) echo "Status: active" ;; show) echo "Added user rules" ;; allow) exit 1 ;; esac`,
  });
  r = await runBlock(failing.block, "open_host_firewall", failing.env);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /ufw refused: ufw allow in on buzzsbx0/);
});

test("install-relay-forwarder.sh: only a ufw rule with its comment is its own; a hand-added one is kept and never deleted", async (t) => {
  const RULE = "in on buzzsbx0 to 172.30.0.1 port 443 proto tcp";
  // A stand-in ufw whose "show added" prints $SHOWN as is.
  const { block, env } = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    ufw: `echo "ufw $*" >> "$LOG"
case "$1" in
  status) echo "Status: active" ;;
  show) echo "Added user rules (see 'ufw status' for running firewall):"; printf '%s\\n' "$SHOWN" ;;
esac`,
  });
  const changes = async () => (await readLog(env.LOG)).split("\n").filter((l) => /^ufw (allow|delete)/.test(l));
  for (const shown of [`ufw allow ${RULE}`, `ufw allow ${RULE} comment 'mine'`, `ufw allow ${RULE} comment 'buzz-sandbox-relay-old'`]) {
    let r = await runBlock(block, "open_host_firewall", { ...env, SHOWN: shown });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /already there without comment buzz-sandbox-relay, so it isn't this installer's/, shown);
    r = await runBlock(block, "close_host_firewall", { ...env, SHOWN: shown });
    assert.deepEqual([r.code, r.stdout], [0, ""], shown);
    assert.deepEqual(await changes(), [], shown);
  }
  // The exact rule with our comment, as ufw prints one added by hand with it too: ours.
  const ours = `ufw allow 22/tcp\nufw allow ${RULE} comment 'buzz-sandbox-relay'`;
  let r = await runBlock(block, "open_host_firewall", { ...env, SHOWN: ours });
  assert.match(r.stdout, /the rule for the forwarder is already there/);
  r = await runBlock(block, "close_host_firewall", { ...env, SHOWN: ours });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(await changes(), [`ufw delete allow ${RULE}`]);
  // A wider or different rule doesn't count as either.
  r = await runBlock(block, "open_host_firewall", { ...env, SHOWN: `ufw allow in on buzzsbx0 to any port 443 proto tcp comment 'buzz-sandbox-relay'` });
  assert.match(r.stdout, /ufw is active: added/);
});

test("install-firewall.sh: a filter that is on is reloaded in one step, never restarted (no moment without it)", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-firewall.sh"), "utf8");
  const install = script.slice(script.indexOf('systemctl enable "$unit"'), script.lastIndexOf('systemctl is-active --quiet "$unit"'));
  const { env } = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    systemctl: `echo "systemctl $*" >> "$LOG"; case "$1 $3" in "is-active buzz-sandbox-firewall.service") [[ -n "$FILTER_ON" ]] ;; "is-active buzz-sandbox-relay.socket") [[ -n "$SOCKET_ON" ]] ;; esac`,
    nft: `echo "nft $*" >> "$LOG"`,
  });
  const calls = async (more) => {
    await fs.rm(env.LOG, { force: true });
    const r = await runBlock("unit=buzz-sandbox-firewall.service", install, { ...env, ...more });
    assert.equal(r.code, 0, r.stderr);
    return (await readLog(env.LOG)).split("\n").filter((l) => l && !l.includes("is-active") && !l.includes(" enable "));
  };
  assert.deepEqual(await calls({}), ["systemctl restart buzz-sandbox-firewall.service"]);
  assert.deepEqual(await calls({ FILTER_ON: "1", SOCKET_ON: "1" }), ["systemctl reload buzz-sandbox-firewall.service", "systemctl try-restart buzz-sandbox-relay.socket"]);
  assert.deepEqual(await calls({ FILTER_ON: "1" }), [
    "systemctl reload buzz-sandbox-firewall.service", "systemctl try-restart buzz-sandbox-relay.socket", "nft flush chain inet buzz_sandbox relay_forwarder",
  ]);
});

test("install-relay-forwarder.sh: a ufw refusal stops the install before the socket is enabled or started", async (t) => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  const fw = script.slice(script.indexOf("# --- host firewall"), script.indexOf("# --- end host firewall ---"));
  const install = script.slice(script.indexOf('install -m 644 "$dir/$socket"'));
  const { env, bin } = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    ufw: `echo "ufw $*" >> "$LOG"; case "$1" in status) echo "Status: active" ;; show) echo "Added user rules" ;; allow) [[ -z "$REFUSE" ]] ;; esac`,
    systemctl: `echo "systemctl $*" >> "$LOG"`,
    install: `echo "install $*" >> "$LOG"`,
    chmod: "true",
  });
  const head = `dir=${bin} socket=buzz-sandbox-relay.socket service=buzz-sandbox-relay.service dropin_dir=${bin} upstream=127.0.0.1:18449 ip=127.0.0.1\n${fw}`;
  const calls = async () => (await readLog(env.LOG)).split("\n").filter((l) => /^(ufw allow|systemctl)/.test(l));

  let r = await runBlock(head, install, { ...env, REFUSE: "1" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /ufw refused/);
  assert.deepEqual(await calls(), ["systemctl daemon-reload", `ufw allow in on buzzsbx0 to 172.30.0.1 port 443 proto tcp comment buzz-sandbox-relay`]);

  await fs.rm(env.LOG);
  r = await runBlock(head, install, env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(await calls(), [
    "systemctl daemon-reload",
    `ufw allow in on buzzsbx0 to 172.30.0.1 port 443 proto tcp comment buzz-sandbox-relay`,
    "systemctl reenable buzz-sandbox-relay.socket",
    "systemctl restart buzz-sandbox-relay.socket",
    "systemctl try-restart buzz-sandbox-relay.service",
    "systemctl is-active --quiet buzz-sandbox-relay.socket",
  ]);
  assert.match(r.stdout, /installed buzz-sandbox-relay\.socket -> 127\.0\.0\.1:18449/);
});

test("install-relay-forwarder.sh: firewalld or another INPUT drop policy is reported with the rule to add, not changed", async (t) => {
  const quiet = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    nft: `cat <<'NFT'
table inet buzz_sandbox {
	chain input {
		type filter hook input priority filter - 10; policy accept;
	}
}
table inet filter {
	chain output {
		type filter hook output priority filter; policy drop;
	}
}
NFT`,
  });
  // No host firewall dropping input (and none of ours counts): silent.
  let r = await runBlock(quiet.block, "open_host_firewall", quiet.env);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  r = await runBlock(quiet.block, "close_host_firewall", quiet.env);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);

  const firewalld = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    "firewall-cmd": `[[ "$1" == --state ]] && echo running; echo "firewall-cmd $*" >> "$LOG"`,
  });
  r = await runBlock(firewalld.block, "open_host_firewall", firewalld.env);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /firewalld is running/);
  assert.match(r.stderr, /--add-rich-rule='rule family=ipv4 destination address=172\.30\.0\.1\/32 port port=443 protocol=tcp accept'/);
  assert.equal(await readLog(firewalld.env.LOG), "firewall-cmd --state\n", "only asked, never changed");

  const legacy = await forwarderBlock(t, "# --- host firewall", "# --- end host firewall ---", {
    "iptables-legacy": `printf -- '-P INPUT DROP\\n-A INPUT -i lo -j ACCEPT\\n'`,
  });
  r = await runBlock(legacy.block, "open_host_firewall", legacy.env);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /  iptables-legacy filter INPUT\n/);
  assert.match(r.stderr, /iptables -I INPUT -i buzzsbx0 -d 172\.30\.0\.1 -p tcp --dport 443 -j ACCEPT/);
});

test("install-relay-forwarder.sh: refuses a loopback upstream nothing listens on", async (t) => {
  // A stand-in ss: lists $LISTEN (space-separated local addresses) on the asked port.
  const { block, env } = await forwarderBlock(t, "# --- upstream listener ---", "# --- end upstream listener ---", {
    ss: `p="\${@: -1}"; p="\${p#*:}"; p="\${p% )}"
for a in $LISTEN; do [[ "\${a##*:}" == "$p" ]] && echo "LISTEN 0 4096 $a 0.0.0.0:*"; done; exit 0`,
  });
  const check = (ip, port, listen) =>
    runBlock(`ip='${ip}' port=${port} upstream='${ip.includes(":") ? `[${ip}]` : ip}:${port}'\n${block}`, "echo listening", { ...env, LISTEN: listen });
  assert.equal((await check("127.0.0.1", 8450, "127.0.0.1:8450")).stdout, "listening\n");
  assert.equal((await check("127.0.0.1", 8450, "*:8450")).stdout, "listening\n");
  assert.equal((await check("127.0.0.1", 8450, "0.0.0.0:8450")).stdout, "listening\n");
  assert.equal((await check("::1", 8450, "[::1]:8450")).stdout, "listening\n");
  for (const [ip, port, listen] of [
    ["127.0.0.1", 8450, ""],
    ["127.0.0.1", 8450, "127.0.0.1:8449 100.64.0.5:8450"], // another port, or the tailnet address only
    ["127.0.0.2", 8450, "127.0.0.1:8450"],
    ["::1", 8450, "127.0.0.1:8450"],
  ]) {
    const r = await check(ip, port, listen);
    assert.equal(r.code, 1, `${ip}:${port} with ${listen}`);
    assert.match(r.stderr, /nothing listens on .*:8450\. Install the front door first/);
  }
});

test("install-relay-forwarder.sh: opens the host firewall before the socket starts, closes it on --remove, prints the container test", async () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const script = await fs.readFile(path.join(here, "install-relay-forwarder.sh"), "utf8");
  const remove = script.slice(script.indexOf('if [[ "${1:-}" == "--remove" ]]; then'), script.indexOf('upstream="${1:-}"'));
  assert.match(remove, /\n  close_host_firewall \|\| true\n/);
  const open = script.indexOf("\nopen_host_firewall\n");
  assert.ok(open > 0 && open < script.indexOf('systemctl reenable "$socket"\n'));
  // The listener check runs before anything is installed.
  assert.ok(script.indexOf("# --- upstream listener ---") < script.indexOf('install -m 644 "$dir/$socket"'));
  assert.ok(script.indexOf("# --- upstream listener ---") > script.indexOf("systemctl is-active --quiet buzz-sandbox-firewall.service"));
  assert.ok(
    script.includes(
      `docker run --rm --network buzz-sandbox --add-host <relay-name>:${SANDBOX_GATEWAY} curlimages/curl -sS -m 8 https://<relay-name>/ -H 'Accept: application/nostr+json'`,
    ),
  );
});

test("agentWorkspaceDir: only a guest's owner-only sandboxed agents share ~/buzz-sandboxes/<tokenId>", () => {
  const homeDir = "/home/u";
  const workDir = "/home/u/buzz-agents";
  const opts = { homeDir, workDir };
  const guest = { runner: "docker", respondTo: "owner-only", createdByTokenId: "tok_0123456789ab" };
  const shared = "/home/u/buzz-sandboxes/tok_0123456789ab";
  assert.equal(guestSandboxDir("tok_0123456789ab", homeDir), shared);
  assert.equal(agentWorkspaceDir(PUBKEY_A, guest, opts), shared);
  assert.equal(agentWorkspaceDir(PUBKEY_B, guest, opts), shared, "both of the guest's agents share one folder");
  assert.equal(agentWorkspaceDir(PUBKEY_A, { ...guest, respondTo: undefined }, opts), shared, "owner-only is the default");
  assert.equal(
    agentWorkspaceDir(PUBKEY_A, { ...guest, createdByTokenId: "tok_ffffffffffff" }, opts),
    "/home/u/buzz-sandboxes/tok_ffffffffffff",
    "another guest gets its own folder",
  );
  // Everyone else keeps a per-agent folder, so outsiders never reach a guest's files.
  const own = `${workDir}/${PUBKEY_A}`;
  for (const m of [
    { ...guest, respondTo: "allowlist", respondToAllowlist: [OWNER] },
    { ...guest, respondTo: "anyone" },
    { ...guest, respondTo: "bogus" },
    { ...guest, runner: "host" },
    { ...guest, runner: undefined },
    { runner: "docker", respondTo: "owner-only" },
    { ...guest, createdByTokenId: "tok_../../etc" },
    { ...guest, createdByTokenId: "tok_0123456789AB" },
    { ...guest, createdByTokenId: 42 },
    {},
  ]) {
    assert.equal(agentWorkspaceDir(PUBKEY_A, m, opts), own, JSON.stringify(m));
  }
  assert.throws(() => agentWorkspaceDir("../x", guest, opts), /Invalid agent pubkey/);
  assert.throws(() => guestSandboxDir("tok_../x", homeDir), /Invalid guest token id/);
});

test("runnerManager prepares a guest's owner-only agent in its shared 0700 sandbox folder", async (t) => {
  const tmp = await makeTempDir("buzz-sandbox-shared-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, "data");
  const workDir = path.join(tmp, "work");
  for (const pk of [PUBKEY_A, PUBKEY_B]) {
    const agentDir = path.join(dataDir, pk);
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, "key"), "e".repeat(64) + "\n", { mode: 0o600 });
    await fs.writeFile(path.join(agentDir, "auth.json"), JSON.stringify(["auth", OWNER, "", "0".repeat(128)]));
  }
  const mgr = createRunnerManager({
    dataDir,
    runDir: path.join(tmp, "run"),
    workDir,
    libDir: "/opt/lib",
    homeDir: tmp,
    callTool: async () => "ok",
    isAttentionEnabled: async () => false,
    log: { warn() {}, error() {} },
  });
  t.after(() => mgr.close());
  const base = { owner: OWNER, community: "wss://relay.example", runtime: "claude", model: "", concurrency: 1, runner: "docker", hasInstructions: false };
  const a = await mgr.prepareAgent(PUBKEY_A, { ...base, pubkey: PUBKEY_A, respondTo: "owner-only", createdByTokenId: "tok_0123456789ab" });
  const b = await mgr.prepareAgent(PUBKEY_B, { ...base, pubkey: PUBKEY_B, respondTo: "anyone", respondToAllowlist: [], createdByTokenId: "tok_0123456789ab" });
  const shared = path.join(tmp, "buzz-sandboxes", "tok_0123456789ab");
  assert.equal(a.workspaceDir, shared);
  assert.equal(b.workspaceDir, path.join(workDir, PUBKEY_B), "a shared (anyone) agent keeps its own folder");
  assert.equal((await fs.stat(shared)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(tmp, "buzz-sandboxes"))).mode & 0o777, 0o700);
  await fs.access(b.workspaceDir);
  await mgr.cleanupAgent(PUBKEY_A);
  await mgr.cleanupAgent(PUBKEY_B);
  await fs.access(shared); // cleanup never deletes the guest's files
});

test("desktop sidecar mounts the agent's workspace at /workspace only when given one", () => {
  const dir = `/home/u/.local/share/buzz-host/agents/${PUBKEY_A}/desktop`;
  const base = {
    pubkey: PUBKEY_A,
    dir,
    socketDir: `/run/user/1000/buzz-host/desktop/${PUBKEY_A.slice(0, 16)}`,
    launcherDir: "/home/u/.local/lib/buzz-host/desktop",
    cuaDriver: "/home/u/.local/share/buzz-host/tools/cua/cua-driver",
    uid: 1000,
    gid: 1000,
  };
  const mountsOf = (args) => args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
  assert.ok(!mountsOf(buildDesktopArgs(base)).some((m) => m.includes(":/workspace")));
  const shared = buildDesktopArgs({ ...base, workspaceDir: "/home/u/buzz-sandboxes/tok_0123456789ab" });
  const ws = mountsOf(shared).filter((m) => m.endsWith(":/workspace:rw"));
  assert.deepEqual(ws, ["/home/u/buzz-sandboxes/tok_0123456789ab:/workspace:rw"]);
  // The desktop starts in it (Terminal, Files, bookmark: launcher.sh), and only when it is mounted.
  assert.equal(shared[shared.indexOf("BUZZ_DESKTOP_WORKDIR=/workspace") - 1], "-e");
  assert.ok(!buildDesktopArgs(base).some((a) => a.startsWith("BUZZ_DESKTOP_WORKDIR=")));
  // Still hardened, and still nothing of the agent's identity or credentials.
  for (const flag of ["--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--read-only"]) assert.ok(shared.includes(flag));
  assert.doesNotMatch(shared.join(" "), /sandbox\.env|\/key\b|auth\.json|proxy\.sock|docker\.sock/);
  const own = buildDesktopArgs({ ...base, workspaceDir: `/home/u/buzz-agents/${PUBKEY_A}` });
  assert.ok(own.includes(`/home/u/buzz-agents/${PUBKEY_A}:/workspace:rw`));
  for (const bad of ["relative/dir", "/x:/etc", "/x,y", "/x\n"]) {
    assert.throws(() => buildDesktopArgs({ ...base, workspaceDir: bad }), /workspaceDir/, bad);
  }
});

test("docker-run accepts only the agent's own folder or a guest sandbox folder as /workspace", async (t) => {
  const tmp = await makeTempDir("buzz-docker-run-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const here = path.dirname(new URL(import.meta.url).pathname);
  const run = (workspace) =>
    promisify(execFile)("bash", [path.join(here, "docker-run"), PUBKEY_A], {
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        XDG_RUNTIME_DIR: path.join(tmp, "run"),
        ...(workspace === undefined ? {} : { BUZZ_SANDBOX_WORKSPACE_DIR: workspace }),
      },
    }).then(
      () => ({ code: 0, stderr: "" }),
      (error) => ({ code: error.code, stderr: error.stderr }),
    );
  // Accepted values get past the check and stop at the next one (no sandbox.env here).
  for (const ok of [undefined, `${tmp}/buzz-agents/${PUBKEY_A}`, `${tmp}/buzz-sandboxes/tok_0123456789ab`]) {
    const r = await run(ok);
    assert.equal(r.code, 78, String(ok));
    assert.match(r.stderr, /sandbox\.env missing/, String(ok));
  }
  for (const bad of [
    "/etc",
    `${tmp}`,
    `${tmp}/buzz-agents/${PUBKEY_B}`,
    `${tmp}/buzz-sandboxes/tok_0123456789ab/..`,
    `${tmp}/buzz-sandboxes/tok_0123456789ab/sub`,
    `${tmp}/buzz-sandboxes/tok_0123456789AB`,
    `${tmp}/buzz-sandboxes/../.ssh`,
    `/elsewhere/buzz-sandboxes/tok_0123456789ab`,
  ]) {
    const r = await run(bad);
    assert.equal(r.code, 78, bad);
    assert.match(r.stderr, /BUZZ_SANDBOX_WORKSPACE_DIR must be/, bad);
  }
  // A symlinked shared folder is refused too.
  await fs.mkdir(path.join(tmp, "buzz-sandboxes"), { recursive: true });
  await fs.symlink(path.join(tmp, ".ssh"), path.join(tmp, "buzz-sandboxes", "tok_aaaaaaaaaaaa"));
  const linked = await run(`${tmp}/buzz-sandboxes/tok_aaaaaaaaaaaa`);
  assert.equal(linked.code, 78);
  assert.match(linked.stderr, /symlinked shared workspace/);
});

test("docker-run adds the sandbox-hosts overrides and skips malformed lines", async (t) => {
  const tmp = await makeTempDir("buzz-docker-run-hosts-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const here = path.dirname(new URL(import.meta.url).pathname);
  const stubs = path.join(tmp, "stubs");
  await fs.mkdir(stubs);
  const argsLog = path.join(tmp, "docker-args");
  await fs.writeFile(path.join(stubs, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(
    path.join(stubs, "docker"),
    `#!/bin/sh\ncase "$1" in\n  network) [ "$2" = inspect ] && [ "$3" = -f ] && echo buzzsbx0; exit 0 ;;\n  run) printf '%s\\n' "$@" > '${argsLog}' ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );
  const agentDir = path.join(tmp, ".local/share/buzz-host/agents", PUBKEY_A);
  const sockDir = path.join(tmp, "run/buzz-host/sandbox", PUBKEY_A.slice(0, 16));
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(sockDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "sandbox.env"), "X=1\n");
  await fs.writeFile(
    path.join(agentDir, "sandbox-hosts"),
    "www.googleapis.com 127.0.0.1\n\nbad;host 127.0.0.1\naicode.googleapis.com 1.2.3.4; rm\n",
  );
  const sock = (await import("node:net")).createServer();
  await new Promise((resolve) => sock.listen(path.join(sockDir, "proxy.sock"), resolve));
  t.after(() => sock.close());

  await promisify(execFile)("bash", [path.join(here, "docker-run"), PUBKEY_A], {
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: tmp, XDG_RUNTIME_DIR: path.join(tmp, "run") },
  });
  const args = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
  const added = args.flatMap((a, i) => (a === "--add-host" ? [args[i + 1]] : []));
  assert.deepEqual(added, ["www.googleapis.com:127.0.0.1"]);
  assert.ok(args.indexOf("--add-host") < args.indexOf("buzz-host-sandbox:latest"));
});

test("docker-run maps the relay name to the forwarder only while it is active", async (t) => {
  const tmp = await makeTempDir("buzz-docker-run-relay-");
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const here = path.dirname(new URL(import.meta.url).pathname);
  const stubs = path.join(tmp, "stubs");
  await fs.mkdir(stubs);
  const argsLog = path.join(tmp, "docker-args");
  // systemctl: the firewall is always active; the relay socket only when RELAY_ACTIVE=1,
  // and it is installed (enabled) when RELAY_ENABLED=1.
  await fs.writeFile(
    path.join(stubs, "systemctl"),
    `#!/bin/sh\ncase "$*" in\n  *is-enabled*) [ "$RELAY_ENABLED" = 1 ] ;;\n  *${SANDBOX_RELAY_UNIT}*) [ "$RELAY_ACTIVE" = 1 ] ;;\n  *) exit 0 ;;\nesac\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(stubs, "docker"),
    `#!/bin/sh\ncase "$1" in\n  network) case "$4" in *Gateway*) echo "$GATEWAY " ;; *) echo buzzsbx0 ;; esac; exit 0 ;;\n  run) printf '%s\\n' "$@" > '${argsLog}' ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );
  const agentDir = path.join(tmp, ".local/share/buzz-host/agents", PUBKEY_A);
  const sockDir = path.join(tmp, "run/buzz-host/sandbox", PUBKEY_A.slice(0, 16));
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(sockDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "sandbox.env"), "X=1\n");
  const sock = (await import("node:net")).createServer();
  await new Promise((resolve) => sock.listen(path.join(sockDir, "proxy.sock"), resolve));
  t.after(() => sock.close());

  const added = async ({ relayActive, relayEnabled = relayActive, gateway = SANDBOX_GATEWAY, relayHost = "relay.example.ts.net\n" }) => {
    await fs.writeFile(path.join(agentDir, "sandbox-relay-host"), relayHost);
    await fs.rm(argsLog, { force: true });
    const { stderr } = await promisify(execFile)("bash", [path.join(here, "docker-run"), PUBKEY_A], {
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        HOME: tmp,
        XDG_RUNTIME_DIR: path.join(tmp, "run"),
        RELAY_ACTIVE: relayActive ? "1" : "0",
        RELAY_ENABLED: relayEnabled ? "1" : "0",
        GATEWAY: gateway,
      },
    });
    const args = (await fs.readFile(argsLog, "utf8")).trim().split("\n");
    return { hosts: args.flatMap((a, i) => (a === "--add-host" ? [args[i + 1]] : [])), stderr, args };
  };

  const on = await added({ relayActive: true });
  assert.deepEqual(on.hosts, [`relay.example.ts.net:${SANDBOX_GATEWAY}`]);
  assert.ok(on.args.indexOf("--add-host") < on.args.indexOf("buzz-host-sandbox:latest"));
  // Forwarder not running: public name, as before (dual-stack with Funnel).
  const never = await added({ relayActive: false });
  assert.deepEqual(never.hosts, []);
  assert.equal(never.stderr, "");
  assert.equal(on.stderr, "");
  // Installed but off: the agent still starts, on the public name, and one line says so.
  const off = await added({ relayActive: false, relayEnabled: true });
  assert.deepEqual(off.hosts, []);
  assert.ok(off.args.includes("buzz-host-sandbox:latest"));
  assert.match(off.stderr, /^buzz-sandbox-relay\.socket is installed but not active; this agent uses the relay's public name .*\n$/);
  assert.equal((await added({ relayActive: false, relayEnabled: true, relayHost: "" })).stderr, "");
  // A network with another gateway would point the name at an unfiltered address.
  const wrongGw = await added({ relayActive: true, gateway: "172.31.0.1" });
  assert.deepEqual(wrongGw.hosts, []);
  assert.match(wrongGw.stderr, /using the relay's public name/);
  // Nothing recorded (relay not a wss:// name on 443), or junk in the file.
  assert.deepEqual((await added({ relayActive: true, relayHost: "" })).hosts, []);
  const junk = await added({ relayActive: true, relayHost: "evil host;rm -rf\n" });
  assert.deepEqual(junk.hosts, []);
  assert.match(junk.stderr, /ignoring bad sandbox-relay-host/);
});

test("Claude credentials: API key > CLAUDE_CODE_OAUTH_TOKEN env > stored setup-token > interactive login", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bh-claude-creds-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const loaders = (env = {}) => createHostCredentialLoaders({ homeDir: home, env, fetchImpl: async () => { throw new Error("no network"); } });

  // Nothing at all: the error names every way to sign in.
  await assert.rejects(loaders().anthropic(), /buzz-host claude-token set/);

  // Interactive login only: unchanged behavior.
  await fs.mkdir(path.join(home, ".claude"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake-interactive" } }), { mode: 0o600 });
  assert.deepEqual(await loaders().anthropic(), { mode: "oauth", value: "fake-interactive" });

  // A stored setup-token wins over the interactive login, read per request (no restart).
  const stored = "sk-ant-oat01-FAKE-stored-token-not-real-000000";
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(path.join(home, ".config/buzz-host/claude-oauth-token"), `${stored}\n`, { mode: 0o600 });
  const creds = loaders();
  assert.deepEqual(await creds.anthropic(), { mode: "oauth", value: stored });
  await fs.rm(path.join(home, ".config/buzz-host/claude-oauth-token"));
  assert.deepEqual(await creds.anthropic(), { mode: "oauth", value: "fake-interactive" }, "cleared: back to the login");
  await fs.writeFile(path.join(home, ".config/buzz-host/claude-oauth-token"), `${stored}\n`, { mode: 0o600 });

  // buzz-host's own env beats the file; an API key beats both.
  assert.deepEqual(await loaders({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-FAKE-env" }).anthropic(), { mode: "oauth", value: "sk-ant-oat01-FAKE-env" });
  assert.deepEqual(await loaders({ ANTHROPIC_API_KEY: "sk-ant-api-FAKE", CLAUDE_CODE_OAUTH_TOKEN: "x" }).anthropic(), { mode: "api-key", value: "sk-ant-api-FAKE" });
});
