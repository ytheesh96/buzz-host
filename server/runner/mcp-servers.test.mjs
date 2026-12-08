// node --test server/runner/mcp-servers.test.mjs
// An agent's MCP server list reaching each runtime's session (Connectors v2
// Phase 1): Claude through a 0600 --mcp-config file with --strict-mcp-config,
// Hermes and Antigravity through ACP session/new mcpServers. Every listed
// server is a connectors-proxy entry, so no value is in argv, the Claude
// config or the ACP payload. Without a list, sessions start as before.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionMcp } from "./main.mjs";
import { createClaudeDriver } from "./drivers/claude/driver.mjs";
import { createAcpDriver } from "./drivers/acp/driver.mjs";
import { envName } from "../connectors/mcp-list.mjs";
import { VALUES_FILE } from "../connectors/source.mjs";
import { startFakeHttp } from "../connectors/testing/fake-http.mjs";
import { startMcpEntry } from "../connectors/testing/mcp-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(HERE, "drivers", "claude", "testing", "fake-claude.mjs");
const FAKE_ACP = path.join(HERE, "drivers", "acp", "testing", "fake-acp.mjs");
const FAKE_MCP = path.join(HERE, "..", "connectors", "testing", "fake-mcp.mjs");
const SECRET = "ghp_runnermcpsecret0123456789ab";
const AGENT_KEY = "cd".repeat(32);
const SLOT_A = "aaaaaaaaaaaaaaaa";
const SLOT_B = "bbbbbbbbbbbbbbbb";
const quiet = { warn() {}, error() {}, log() {}, debug() {} };
const buzz = () => ({ name: "buzz", command: "/agents/x/mcp/buzz", env: [{ name: "BUZZHOST_CHAT", value: "chan_root" }] });

async function agentWithList(t, servers, values = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-mcp-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  if (servers) {
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ mcpServers: { servers, enabledInherited: [] } }), { mode: 0o600 });
    await fs.writeFile(path.join(dir, VALUES_FILE), JSON.stringify({ version: 1, values }), { mode: 0o600 });
  }
  return dir;
}

const filesServer = { name: "files", enabled: true, slot: SLOT_A, transport: "stdio", command: process.execPath, args: [FAKE_MCP], env: ["FAKE_SECRET"], tools: { mode: "deny", names: ["delete_*"] } };
const filesValues = { [envName(SLOT_A, "FAKE_SECRET")]: SECRET };

test("sessionMcp: no list → exactly the buzz server (as main); a list → buzz first, then its servers, strict", async (t) => {
  const none = await agentWithList(t, null);
  assert.deepEqual(await sessionMcp(buzz(), { agentDir: none }, { log: quiet }), { mcp: buzz(), strict: false });
  assert.deepEqual(await fs.readdir(none), [], "no files appear for an agent without a list");

  const dir = await agentWithList(t, [filesServer], filesValues);
  const { mcp, strict } = await sessionMcp(buzz(), { agentDir: dir }, { log: quiet });
  assert.equal(strict, true);
  assert.deepEqual(mcp.map((server) => server.name), ["buzz", "files"]);
  assert.ok(!JSON.stringify(mcp).includes(SECRET));

  // A source that throws costs nothing but the list.
  const broken = { list: async () => { throw new Error("store offline"); }, values: async () => ({}) };
  assert.deepEqual(await sessionMcp(buzz(), { agentDir: dir }, { source: broken, log: quiet }), { mcp: [buzz()], strict: true });
});

async function claudeHarness(t, agentDir, { mcpConfigDir = path.join(agentDir, "mcp", "sessions") } = {}) {
  const logFile = path.join(agentDir, "fake-claude.jsonl");
  const sessions = path.join(agentDir, "claude-sessions");
  await fs.mkdir(sessions, { recursive: true });
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const driver = createClaudeDriver({
    command: FAKE_CLAUDE,
    env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: path.join(agentDir, "none"), FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_SESSIONS: sessions, BUZZ_PRIVATE_KEY: AGENT_KEY },
    version: "2.1.332 (Claude Code)",
    sessionExists: async (id) => existsSync(path.join(sessions, id)),
    killGraceMs: 300,
    mcpConfigDir,
    log: quiet,
  });
  const launches = async () => (await fs.readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.argv);
  return { driver, launches };
}

test("Claude: a list → --strict-mcp-config + a 0600 --mcp-config file with buzz + its servers; no value in argv; file removed on close", async (t) => {
  const dir = await agentWithList(t, [filesServer], filesValues);
  const { driver, launches } = await claudeHarness(t, dir);
  const { mcp, strict } = await sessionMcp(buzz(), { agentDir: dir }, { log: quiet });
  const handle = await driver.open({ cwd: dir, mcp, mcpStrict: strict });
  t.after(() => driver.close(handle).catch(() => {}));
  const [launch] = await launches();
  assert.ok(launch.argv.includes("--strict-mcp-config"));
  const file = launch.argv[launch.argv.indexOf("--mcp-config") + 1];
  assert.equal(path.dirname(file), path.join(dir, "mcp", "sessions"));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
  const argvText = launch.argv.join(" ");
  assert.ok(!argvText.includes(SECRET) && !argvText.includes("mcpServers") && !argvText.includes(AGENT_KEY), "no MCP JSON or values on argv");
  const config = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(Object.keys(config.mcpServers), ["buzz", "files"]);
  assert.ok(!JSON.stringify(config).includes(SECRET), "values stay in the resolved file, not Claude's config");
  if (process.platform === "linux") assert.ok(!readFileSync(`/proc/${handle.process.pid ?? launch.pid}/cmdline`, "utf8").includes(SECRET));

  // Start the listed server the way Claude does, from its --mcp-config entry.
  const spec = config.mcpServers.files;
  const server = startMcpEntry(t, { command: spec.command, args: spec.args, env: Object.entries(spec.env).map(([name, value]) => ({ name, value })) });
  assert.equal((await server.handshake()).result.serverInfo.version, "has-secret");
  assert.deepEqual((await server.request("tools/list", {})).result.tools.map((tool) => tool.name), ["read_file", "write_file"]);
  assert.match((await server.request("tools/call", { name: "delete_file", arguments: {} })).error.message, /not enabled/);

  await driver.close(handle);
  assert.equal(existsSync(file), false, "the session's config file goes with it");
});

test("Claude: without a list the launch is main's (buzz JSON on argv, no strict, no session file)", async (t) => {
  const dir = await agentWithList(t, null);
  const { driver, launches } = await claudeHarness(t, dir);
  const { mcp, strict } = await sessionMcp(buzz(), { agentDir: dir }, { log: quiet });
  const handle = await driver.open({ cwd: dir, mcp, ...(strict ? { mcpStrict: strict } : {}) });
  t.after(() => driver.close(handle).catch(() => {}));
  const [launch] = await launches();
  assert.equal(launch.argv.includes("--strict-mcp-config"), false);
  const config = JSON.parse(launch.argv[launch.argv.indexOf("--mcp-config") + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), ["buzz"]);
  assert.equal(existsSync(path.join(dir, "mcp")), false);
});

for (const target of ["hermes", "antigravity"]) {
  test(`${target}: session/new mcpServers = buzz + proxy entries, no values; an HTTP server reaches the runtime through the proxy`, async (t) => {
    const fake = await startFakeHttp({ token: SECRET, tools: ["search", "admin_reset"] });
    t.after(() => fake.close());
    const web = { name: "web", enabled: true, slot: SLOT_B, transport: "http", url: fake.url, headers: ["authorization"], tools: { mode: "allow", names: ["search"] } };
    const dir = await agentWithList(t, [filesServer, web], { ...filesValues, [envName(SLOT_B, "authorization")]: `Bearer ${SECRET}` });
    const log = path.join(dir, "fake-acp.jsonl");
    const env = {
      ...process.env,
      HOME: dir,
      XDG_RUNTIME_DIR: path.join(dir, "run"),
      BUZZ_HOST_ADAPTERS_JSON: JSON.stringify({ [target]: [process.execPath, FAKE_ACP] }),
      FAKE_ACP_LOG: log,
      FAKE_ACP_SCRIPT: "{}",
    };
    const driver = createAcpDriver({ target, env, ensureProfile: async () => ({ ok: true }), log: quiet, cancelGraceMs: 200, killGraceMs: 200 });
    t.after(() => driver.shutdown());
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    const { mcp } = await sessionMcp(buzz(), { agentDir: dir }, { log: quiet });
    await driver.open({ cwd: workspace, agentWorkspace: workspace, mcp });
    const entries = (await fs.readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const created = entries.find((entry) => entry.type === "session/new");
    assert.deepEqual(created.mcpServers.map((server) => server.name), ["buzz", "files", "web"]);
    assert.ok(created.mcpServers.every((server) => server.command && Array.isArray(server.args)), "all stdio: no runtime needs native HTTP MCP");
    assert.ok(!JSON.stringify(entries).includes(SECRET), "no value in the ACP payload (or Hermes's session DB)");

    // Start the web entry as the runtime would: the proxy bridges stdio → HTTP with the header.
    const entry = created.mcpServers.find((server) => server.name === "web");
    const proxy = startMcpEntry(t, entry);
    assert.equal((await proxy.handshake()).result.serverInfo.name, "fake-http");
    assert.deepEqual((await proxy.request("tools/list", {})).result.tools.map((tool) => tool.name), ["search"]);
    assert.match((await proxy.request("tools/call", { name: "admin_reset", arguments: {} })).error.message, /not enabled/);
    assert.ok(fake.seen.every((req) => req.headers.authorization === `Bearer ${SECRET}`));
  });
}

test("Claude: a stale config file from an earlier runner is cleared; one that can't be written falls back to argv (no values), and the session starts", async (t) => {
  const dir = await agentWithList(t, [filesServer], filesValues);
  const stale = path.join(dir, "mcp", "sessions", "old-session-deadbeef.json");
  await fs.mkdir(path.dirname(stale), { recursive: true });
  await fs.writeFile(stale, "{}");
  const { driver, launches } = await claudeHarness(t, dir);
  const { mcp, strict } = await sessionMcp(buzz(), { agentDir: dir }, { log: quiet });
  const a = await driver.open({ cwd: dir, mcp, mcpStrict: strict });
  t.after(() => driver.close(a).catch(() => {}));
  assert.equal(existsSync(stale), false);
  assert.equal((await fs.readdir(path.dirname(stale))).length, 1, "one file per live spawn");

  const blocked = path.join(dir, "not-a-dir");
  await fs.writeFile(blocked, "");
  const other = await claudeHarness(t, dir, { mcpConfigDir: path.join(blocked, "sessions") });
  const b = await other.driver.open({ cwd: dir, mcp, mcpStrict: strict });
  t.after(() => other.driver.close(b).catch(() => {}));
  const launch = (await other.launches()).at(-1);
  assert.ok(launch.argv.includes("--strict-mcp-config"));
  const inline = JSON.parse(launch.argv[launch.argv.indexOf("--mcp-config") + 1]);
  assert.deepEqual(Object.keys(inline.mcpServers), ["buzz", "files"]);
  assert.ok(!launch.argv.join(" ").includes(SECRET));
});
