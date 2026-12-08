// node --test server/connectors/inherited.test.mjs
// The harness's own config servers (`inherited`): read per runtime, off until
// a list switches them on, then started through connectors-proxy like the
// list's own; never in a sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inheritedServers, transportOf, yamlBlock } from "./inherited.mjs";
import { agentMcpSource } from "./agent-mcp.mjs";
import { INHERITED_FAILURE, prepareSessionMcp, readMcpFailures, runPaths } from "./resolve.mjs";
import { startMcpEntry } from "./testing/mcp-client.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "testing", "fake-mcp.mjs");
const quiet = () => {
  const warnings = [];
  return { warnings, warn: (l) => warnings.push(l), log() {}, error() {} };
};

async function home(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-inherited-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const write = async (file, text) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof text === "string" ? text : JSON.stringify(text), { mode: 0o600 });
};

test("Claude: the folder's local scope, then user scope, then enabled user-scope plugins; disabled ones left out", async (t) => {
  const h = await home(t);
  const work = path.join(h, "work");
  await fs.mkdir(work);
  const plugin = path.join(h, ".claude", "plugins", "cache", "kit");
  await write(path.join(h, ".claude.json"), {
    mcpServers: { github: { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ${GH_TOKEN}" } }, off: { command: "x", disabled: true }, buzz: { command: "nope" } },
    projects: { [work]: { mcpServers: { github: { command: "local-gh" }, notes: { command: "notes-mcp", args: ["--dir", "${HOME}/n"] } }, disabledMcpServers: ["hidden"] } },
  });
  await write(path.join(h, ".claude", "settings.json"), { enabledPlugins: { "kit@market": true, "other@market": false } });
  await write(path.join(h, ".claude", "plugins", "installed_plugins.json"), {
    plugins: { "kit@market": [{ scope: "user", installPath: plugin }], "other@market": [{ scope: "user", installPath: "/nowhere" }] },
  });
  await write(path.join(plugin, ".mcp.json"), { mcpServers: { tools: { command: "${CLAUDE_PLUGIN_ROOT}/bin/tools" } } });
  const found = await inheritedServers({ runtime: "claude", cwd: work, home: h, env: { HOME: h, GH_TOKEN: "ghp_xyz" } });
  assert.deepEqual(found.servers, [
    { name: "github", source: "From your Claude Code config for this folder" },
    { name: "notes", source: "From your Claude Code config for this folder" },
    { name: "plugin:kit:tools", source: "From a Claude Code plugin" },
  ]);
  assert.deepEqual(found.definitions.notes, { type: "stdio", command: "notes-mcp", args: ["--dir", `${h}/n`], env: {} });
  assert.equal(found.definitions["plugin:kit:tools"].command, `${plugin}/bin/tools`);
  assert.equal(found.definitions["plugin:kit:tools"].env.CLAUDE_PLUGIN_ROOT, plugin);

  // Outside that folder, user scope's github (with its expanded header) is the one listed.
  const user = await inheritedServers({ runtime: "claude", cwd: h, home: h, env: { GH_TOKEN: "ghp_xyz" } });
  assert.deepEqual(user.definitions.github, { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ghp_xyz" } });
  assert.ok(!user.servers.some((s) => s.name === "buzz" || s.name === "off"));

  await write(path.join(h, ".claude.json"), "{ not json");
  await assert.rejects(inheritedServers({ runtime: "claude", home: h, env: {} }), /can't be read/);
});

test("Hermes: config.yaml mcp_servers of the agent's profile; Antigravity: mcp_config.json; unknown runtimes: none", async (t) => {
  const h = await home(t);
  await write(
    path.join(h, ".hermes", "config.yaml"),
    `model: x\nmcp_servers:\n  codebase:\n    command: /bin/cb   # the indexer\n    args: []\n    env:\n      CB_DIR: /tmp/cb\n    timeout: 120\n  web:\n    url: "https://h.example/mcp"\n    headers: {Authorization: "Bearer t0ken-value"}\n  skipped:\n    command: x\n    enabled: false\nother: 1\n`,
  );
  await write(path.join(h, ".hermes", "profiles", "work", "config.yaml"), `mcp_servers:\n  only-work:\n    command: w\n    args:\n      - --a\n      - "b c"\n`);
  const def = await inheritedServers({ runtime: "hermes", home: h, env: {} });
  assert.deepEqual(def.servers.map((s) => s.name), ["codebase", "web"]);
  assert.deepEqual(def.definitions.codebase, { type: "stdio", command: "/bin/cb", args: [], env: { CB_DIR: "/tmp/cb" } });
  assert.deepEqual(def.definitions.web, { type: "http", url: "https://h.example/mcp", headers: { Authorization: "Bearer t0ken-value" } });
  const work = await inheritedServers({ runtime: "hermes", profile: "work", home: h, env: {} });
  assert.deepEqual(work.definitions["only-work"].args, ["--a", "b c"]);

  await write(path.join(h, ".gemini", "config", "mcp_config.json"), { mcpServers: { maps: { serverUrl: "https://maps.example/mcp" }, local: { command: "l" } } });
  const agy = await inheritedServers({ runtime: "antigravity", home: h, env: {} });
  assert.deepEqual(agy.servers.map((s) => s.name), ["maps", "local"]);
  assert.equal(agy.definitions.maps.url, "https://maps.example/mcp");
  assert.deepEqual(await inheritedServers({ runtime: "codex", home: h, env: {} }), { servers: [], definitions: {} });
});

test("yamlBlock: the subset Hermes' config uses; anything it can't read throws", () => {
  assert.deepEqual(yamlBlock("a: 1\n", "mcp_servers"), {});
  assert.deepEqual(yamlBlock("mcp_servers: {}\n", "mcp_servers"), {});
  assert.deepEqual(yamlBlock("mcp_servers:\n  x:\n    args: ['it''s', \"a#b\"]  # c\n    list:\n    - k: v\n      j: w\n", "mcp_servers"), { x: { args: ["it's", "a#b"], list: [{ k: "v", j: "w" }] } });
  assert.throws(() => yamlBlock("mcp_servers:\n  x:\n    script: |\n      run\n", "mcp_servers"));
  assert.equal(transportOf({ url: "ftp://x" }), null);
  assert.equal(transportOf({ command: " " }), null);
});

test("prepareSessionMcp: a switched-on inherited server starts through the proxy with its config's values; off ones don't; never in a sandbox", async (t) => {
  const h = await home(t);
  const agentDir = path.join(h, "agent");
  await fs.mkdir(agentDir, { mode: 0o700 });
  const list = {
    servers: [{ name: "mine", enabled: true, slot: "aaaaaaaaaaaaaaaa", transport: "stdio", command: process.execPath, args: [FAKE], env: [] }],
    enabledInherited: ["from-config", "not-in-config"],
  };
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ mcpServers: list }), { mode: 0o600 });
  const config = {
    servers: [{ name: "from-config", source: "test" }, { name: "left-off", source: "test" }],
    definitions: {
      "from-config": { type: "stdio", command: process.execPath, args: [FAKE], env: { FAKE_SECRET: "inherited-secret-value" } },
      "left-off": { type: "stdio", command: "never", args: [], env: {} },
    },
  };
  const asked = [];
  const source = agentMcpSource({ inherited: async (ctx) => (asked.push(ctx), config) });
  const entries = await prepareSessionMcp({ agentDir, runtime: "claude", profile: "", cwd: "/w" }, { source, log: quiet() });
  assert.deepEqual(entries.map((e) => e.name), ["mine", "from-config"]);
  assert.deepEqual(asked.map((c) => [c.runtime, c.cwd]), [["claude", "/w"]]);
  assert.ok(!JSON.stringify(entries).includes("inherited-secret-value"), "the config's value is only in the 0600 resolved file");
  const resolved = JSON.parse(await fs.readFile(runPaths(agentDir).resolved, "utf8"));
  assert.equal(resolved.servers.find((s) => s.name === "from-config").transport.env.FAKE_SECRET, "inherited-secret-value");
  const proxy = startMcpEntry(t, entries[1]);
  assert.equal((await proxy.handshake()).result.serverInfo.version, "has-secret");

  // A list server of the same name gives way to the switched-on one.
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ mcpServers: { ...list, servers: [{ ...list.servers[0], name: "from-config" }] } }), { mode: 0o600 });
  const clash = await prepareSessionMcp({ agentDir, runtime: "claude" }, { source, log: quiet() });
  assert.deepEqual(clash.map((e) => e.name), ["from-config"]);
  assert.match((await readMcpFailures(agentDir))["from-config"] ?? "", /starts instead/);

  // In a sandbox the harness's config is never read.
  asked.length = 0;
  const sandboxSource = { ...source, list: source.list, values: source.values };
  const inSandbox = await prepareSessionMcp({ agentDir, runtime: "claude" }, { source: sandboxSource, env: { BUZZ_HOST_SANDBOX: "1" }, log: quiet() });
  assert.deepEqual(inSandbox.map((e) => e.name), ["from-config"], "only the list's own server");
  assert.deepEqual(asked, []);

  // A config that can't be read: the list's own servers start, and it's reported.
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ mcpServers: list }), { mode: 0o600 });
  const broken = agentMcpSource({ inherited: async () => { throw new Error("config.yaml can't be read"); } });
  const log = quiet();
  assert.deepEqual((await prepareSessionMcp({ agentDir, runtime: "hermes" }, { source: broken, log })).map((e) => e.name), ["mine"]);
  assert.match((await readMcpFailures(agentDir))[INHERITED_FAILURE], /can't be read/);
});
