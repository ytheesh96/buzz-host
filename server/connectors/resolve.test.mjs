// node --test server/connectors/resolve.test.mjs
// prepareSessionMcp end to end: an agent's McpList + values → resolved 0600
// file + one connectors-proxy entry per server, then each entry started the
// way a runtime starts it (stdio), against real stdio and HTTP MCP servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "./mcp-list.mjs";
import { fileMcpSource, LIST_FILE, VALUES_FILE } from "./source.mjs";
import { LIST_FAILURE, PROXY_PATH, prepareSessionMcp, readMcpFailures, runPaths } from "./resolve.mjs";
import { startFakeHttp } from "./testing/fake-http.mjs";
import { startMcpEntry } from "./testing/mcp-client.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "testing", "fake-mcp.mjs");
const SECRET = "ghp_resolvesecret0123456789abcd";
const SLOT_A = "aaaaaaaaaaaaaaaa";
const SLOT_B = "bbbbbbbbbbbbbbbb";
const SLOT_C = "cccccccccccccccc";

function quietLog() {
  const warnings = [];
  return { warnings, warn: (line) => warnings.push(line), log() {}, error() {} };
}

async function agentDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-mcp-agent-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// The agent's record holds its list (Connectors v2 Phase 2): meta.json `mcpServers`.
async function writeList(dir, servers, { mode = 0o600, enabledInherited = [] } = {}) {
  const file = path.join(dir, "meta.json");
  await fs.writeFile(file, JSON.stringify({ name: "agent", mcpServers: { servers, enabledInherited } }), { mode });
  await fs.chmod(file, mode);
}

async function writeValues(dir, values, { mode = 0o600 } = {}) {
  const file = path.join(dir, VALUES_FILE);
  await fs.writeFile(file, JSON.stringify({ version: 1, values }), { mode });
  await fs.chmod(file, mode);
}

const files = (overrides = {}) => ({ name: "files", enabled: true, slot: SLOT_A, transport: "stdio", command: process.execPath, args: [FAKE], env: ["FAKE_SECRET"], ...overrides });

test("no list: null, and nothing is written (the runner behaves as before lists)", async (t) => {
  const dir = await agentDir(t);
  assert.equal(await prepareSessionMcp({ agentDir: dir }, { log: quietLog() }), null);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal(await prepareSessionMcp({ agentDir: "" }), null);
});

test("a stdio server: proxy entry with no values in it; values only in the 0600 resolved file; tool filter holds", async (t) => {
  const dir = await agentDir(t);
  await writeList(dir, [files({ tools: { mode: "allow", names: ["read_*"] } }), files({ name: "off", slot: SLOT_B, enabled: false })]);
  await writeValues(dir, { [envName(SLOT_A, "FAKE_SECRET")]: SECRET, [envName(SLOT_B, "FAKE_SECRET")]: "other-server-value" });
  const entries = await prepareSessionMcp({ agentDir: dir }, { log: quietLog() });
  assert.equal(entries.length, 1, "disabled servers don't start");
  const [entry] = entries;
  const paths = runPaths(dir);
  assert.deepEqual(entry, { name: "files", command: process.execPath, args: [PROXY_PATH, "--resolved", paths.resolved, "--server", "files", "--failures", paths.failures], env: [] });
  assert.ok(!JSON.stringify(entries).includes(SECRET));
  assert.equal((await fs.stat(paths.resolved)).mode & 0o777, 0o600);
  const resolved = await fs.readFile(paths.resolved, "utf8");
  assert.ok(resolved.includes(SECRET));
  assert.ok(!resolved.includes("other-server-value"), "only enabled servers' values are resolved");

  const proxy = startMcpEntry(t, entry);
  const init = await proxy.handshake();
  assert.equal(init.result.serverInfo.version, "has-secret", "the value reached the server's env");
  assert.deepEqual((await proxy.request("tools/list", {})).result.tools.map((tool) => tool.name), ["read_file"]);
  const refused = await proxy.request("tools/call", { name: "delete_file", arguments: {} });
  assert.match(refused.error.message, /not enabled for this agent/);
  assert.equal((await proxy.request("tools/call", { name: "read_file", arguments: {} })).result.content[0].text, "called read_file");
  if (process.platform === "linux") assert.ok(!readFileSync(`/proc/${proxy.pid}/cmdline`, "utf8").includes(SECRET), "no value in the proxy's argv");
  assert.deepEqual(await readMcpFailures(dir), {});
});

test("an HTTP server is bridged through the proxy with its header value", async (t) => {
  const dir = await agentDir(t);
  const fake = await startFakeHttp({ token: SECRET, tools: ["search", "admin_reset"] });
  t.after(() => fake.close());
  await writeList(dir, [{ name: "web", enabled: true, slot: SLOT_C, transport: "http", url: fake.url, headers: ["authorization"], tools: { mode: "deny", names: ["admin_*"] } }]);
  await writeValues(dir, { [envName(SLOT_C, "authorization")]: `Bearer ${SECRET}` });
  const [entry] = await prepareSessionMcp({ agentDir: dir }, { log: quietLog() });
  assert.equal(entry.command, process.execPath, "every server is a stdio proxy entry, so any runtime can start it");
  const proxy = startMcpEntry(t, entry);
  assert.equal((await proxy.handshake()).result.serverInfo.name, "fake-http");
  assert.deepEqual((await proxy.request("tools/list", {})).result.tools.map((tool) => tool.name), ["search"]);
  assert.equal((await proxy.request("tools/call", { name: "search", arguments: {} })).result.content[0].text, "called search");
  assert.ok(fake.seen.length && fake.seen.every((req) => req.headers.authorization === `Bearer ${SECRET}`));
});

test("a broken server is reported (failures file, redacted), answers with no tools, and clears once it starts", async (t) => {
  const dir = await agentDir(t);
  await writeList(dir, [files({ args: [FAKE], env: ["FAKE_SECRET", "FAKE_MODE"] })]);
  await writeValues(dir, { [envName(SLOT_A, "FAKE_SECRET")]: SECRET, [envName(SLOT_A, "FAKE_MODE")]: "crash" });
  const [entry] = await prepareSessionMcp({ agentDir: dir }, { log: quietLog() });
  const broken = startMcpEntry(t, entry);
  assert.match((await broken.handshake()).result.serverInfo.name, /unavailable/);
  assert.deepEqual((await broken.request("tools/list", {})).result.tools, []);
  const failures = await readMcpFailures(dir);
  assert.match(failures.files, /server exited \(code 3\)/);
  assert.ok(!failures.files.includes(SECRET), "the reason is redacted");
  assert.equal((await fs.stat(path.join(runPaths(dir).failures, "files.json"))).mode & 0o777, 0o600);
  await broken.close();

  // A new session re-resolves; the start failure stays until the server starts.
  await writeValues(dir, { [envName(SLOT_A, "FAKE_SECRET")]: SECRET });
  const [again] = await prepareSessionMcp({ agentDir: dir }, { log: quietLog() });
  assert.match((await readMcpFailures(dir)).files ?? "", /exited/);
  const fixed = startMcpEntry(t, again);
  assert.equal((await fixed.handshake()).result.serverInfo.version, "has-secret");
  assert.deepEqual(await readMcpFailures(dir), {});
});

test("a server that left the list loses its failure record; a reserved name is reported, not started", async (t) => {
  const dir = await agentDir(t);
  await fs.mkdir(runPaths(dir).failures, { recursive: true });
  await fs.writeFile(path.join(runPaths(dir).failures, "gone.json"), JSON.stringify({ reason: "old" }));
  await writeList(dir, [files({ name: "buzz", env: [] }), files({ slot: SLOT_B, env: [] })]);
  const entries = await prepareSessionMcp({ agentDir: dir }, { log: quietLog() });
  assert.deepEqual(entries.map((e) => e.name), ["files"]);
  assert.deepEqual(Object.keys(await readMcpFailures(dir)), ["buzz"]);
});

test("a list file others can write, or an invalid list: buzz only, reported under @list", async (t) => {
  const dir = await agentDir(t);
  await writeList(dir, [files()], { mode: 0o622 });
  const log = quietLog();
  assert.deepEqual(await prepareSessionMcp({ agentDir: dir }, { log }), []);
  assert.match((await readMcpFailures(dir))[LIST_FAILURE], /writable by other users/);
  assert.match(log.warnings.join("\n"), /starting with buzz only/);

  await writeList(dir, [{ ...files(), slot: "nope" }]);
  assert.deepEqual(await prepareSessionMcp({ agentDir: dir }, { log }), []);
  assert.match((await readMcpFailures(dir))[LIST_FAILURE], /isn't a valid MCP server list/);
  assert.equal(await fs.stat(runPaths(dir).resolved).then(() => true, () => false), false);
});

test("a values file others can read is refused: servers start without values, with a warning", async (t) => {
  const dir = await agentDir(t);
  await writeList(dir, [files()]);
  await writeValues(dir, { [envName(SLOT_A, "FAKE_SECRET")]: SECRET }, { mode: 0o644 });
  const log = quietLog();
  const [entry] = await prepareSessionMcp({ agentDir: dir }, { log });
  assert.match(log.warnings.join("\n"), /readable by other users/);
  assert.ok(!(await fs.readFile(runPaths(dir).resolved, "utf8")).includes(SECRET));
  const proxy = startMcpEntry(t, entry);
  assert.equal((await proxy.handshake()).result.serverInfo.version, "no-secret");
});

test("in a sandbox the runner reads the mirrored file pair (BUZZ_HOST_MCP_DIR), not the record; a custom McpSource plugs in", async (t) => {
  const dir = await agentDir(t);
  const mirror = path.join(dir, "sandbox-mcp");
  await fs.mkdir(mirror, { mode: 0o700 });
  const env = { BUZZ_HOST_SANDBOX: "1", BUZZ_HOST_MCP_DIR: mirror };
  await writeList(dir, [files()]);
  assert.equal(await prepareSessionMcp({ agentDir: dir }, { env }), null, "no mirrored list: none (the agent folder's own list is ignored)");
  await fs.writeFile(path.join(mirror, LIST_FILE), JSON.stringify({ servers: [files({ name: "mirrored" })], enabledInherited: [] }), { mode: 0o600 });
  const [mirrored] = await prepareSessionMcp({ agentDir: dir }, { env, log: quietLog() });
  assert.equal(mirrored.name, "mirrored");
  assert.ok(fileMcpSource());

  const asked = [];
  const source = {
    async list(agent) {
      asked.push(["list", agent.pubkey]);
      return { servers: [files({ name: "from-store" })], enabledInherited: [] };
    },
    async values(agent, names) {
      asked.push(["values", agent.pubkey, names]);
      return { [envName(SLOT_A, "FAKE_SECRET")]: SECRET };
    },
  };
  const [entry] = await prepareSessionMcp({ agentDir: dir, pubkey: "ab".repeat(32) }, { source, log: quietLog() });
  assert.equal(entry.name, "from-store");
  assert.deepEqual(asked, [["list", "ab".repeat(32)], ["values", "ab".repeat(32), [envName(SLOT_A, "FAKE_SECRET")]]]);
  const proxy = startMcpEntry(t, entry);
  assert.equal((await proxy.handshake()).result.serverInfo.version, "has-secret");
});

test("a corrupt values file never puts its content in the log; folders others can write are refused; temp files survive cleanup", async (t) => {
  const dir = await agentDir(t);
  await writeList(dir, [files()]);
  await fs.writeFile(path.join(dir, VALUES_FILE), `{"version":1,"values":{"${envName(SLOT_A, "FAKE_SECRET")}":${SECRET}}}`, { mode: 0o600 });
  const log = quietLog();
  await prepareSessionMcp({ agentDir: dir }, { log });
  assert.match(log.warnings.join("\n"), /isn't valid JSON/);
  assert.ok(!log.warnings.join("\n").includes(SECRET.slice(0, 8)), "no part of the value is logged");

  // Another writer's temp file in failures/ is left alone.
  const tmp = path.join(runPaths(dir).failures, "files.json.1234.tmp");
  await fs.mkdir(runPaths(dir).failures, { recursive: true });
  await fs.writeFile(tmp, "{}");
  await prepareSessionMcp({ agentDir: dir }, { log });
  assert.equal(await fs.stat(tmp).then(() => true, () => false), true);

  await fs.chmod(dir, 0o777);
  t.after(() => fs.chmod(dir, 0o700).catch(() => {}));
  assert.deepEqual(await prepareSessionMcp({ agentDir: dir }, { log }), []);
  assert.match((await readMcpFailures(dir))[LIST_FAILURE] ?? "", /folder other users can write/);
});
