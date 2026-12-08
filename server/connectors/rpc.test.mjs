// node --test server/connectors/rpc.test.mjs
// connectors.* end to end on a temp host: owner-only access, resolution per
// agent (A Claude + B Hermes assigned, C not), the runner's view of it, test
// probes on drafts and saved servers, and no secret in any answer or file the
// runtime reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_ONLY_METHODS, assertMethodAllowed, DELEGATE_ALLOWED_METHODS } from "../auth.mjs";
import { CONNECTOR_METHODS, CONNECTOR_UNSERIALIZED, createConnectorsRpc, ineligibleReason } from "./rpc.mjs";
import { createConnectorStore } from "./store.mjs";
import { loadConnectorMcp, MCP_FILE, RESOLVED_FILE } from "./resolve.mjs";
import { withConnectors } from "../runner/main.mjs";
import { mcpServersFor } from "../runner/drivers/acp/driver.mjs";
import { mcpConfigFor } from "../runner/drivers/claude/spawn.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "testing", "fake-mcp.mjs");
const SECRET = "ghp_rpcsecretvalue0123456789xyz";
const PK = { a: "a".repeat(64), b: "b".repeat(64), c: "c".repeat(64), sandboxed: "d".repeat(64), codex: "e".repeat(64), legacy: "f".repeat(64) };
const ADMIN = { authenticated: true, role: "admin", login: "owner@example.com" };
const GUEST = { authenticated: true, role: "guest", tokenId: "tok_000000000001", ownerPubkey: "9".repeat(64), limits: {} };
const DELEGATE = { authenticated: true, role: "delegate", tokenId: "tok_000000000002" };

async function host(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bh-conn-rpc-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, "config");
  const agents = path.join(root, "agents");
  const metas = {
    [PK.a]: { pubkey: PK.a, name: "Octopus", runtime: "claude", harness: "native" },
    [PK.b]: { pubkey: PK.b, name: "Giraffe", runtime: "hermes", harness: "native" },
    [PK.c]: { pubkey: PK.c, name: "Scout", runtime: "antigravity", harness: "native" },
    [PK.sandboxed]: { pubkey: PK.sandboxed, name: "Boxed", runtime: "claude", harness: "native", runner: "docker" },
    [PK.codex]: { pubkey: PK.codex, name: "Codex", runtime: "codex", harness: "acp" },
    [PK.legacy]: { pubkey: PK.legacy, name: "Legacy", runtime: "hermes", harness: "acp" },
  };
  for (const pk of Object.keys(metas)) await fs.mkdir(path.join(agents, pk), { recursive: true });
  const restarts = [];
  const logs = [];
  const store = createConnectorStore({ dir: config });
  const rpc = createConnectorsRpc({
    store,
    agentDir: (pk) => path.join(agents, pk),
    agentMeta: async (pk) => {
      if (!metas[pk]) throw new Error("Agent not found on this host");
      return metas[pk];
    },
    listAgents: async () => Object.values(metas),
    harnessOf: (m) => m.harness,
    isSandboxed: (m) => m.runner === "docker",
    restartWhenIdle: (pks) => {
      restarts.push(["idle", ...pks]);
      return { state: "queued-idle" };
    },
    restartNow: async (pk) => restarts.push(["now", pk]),
    nodePath: "/usr/bin/node",
    proxyPath: "/lib/buzz-host/connectors/proxy.mjs",
    log: { warn: (line) => logs.push(line) },
  });
  const call = (name, params, session = ADMIN) => {
    assertMethodAllowed(session, name); // the dispatcher's gate (buzz-host.mjs attachRpcSocket)
    return rpc.methods[name](undefined, params, session);
  };
  return { root, config, agents, store, rpc, call, restarts, logs, agentDir: (pk) => path.join(agents, pk) };
}

const fakeServer = (id = "files", extra = {}) => ({
  id,
  name: "Files",
  transport: { type: "stdio", command: process.execPath, args: [FAKE], env: { FAKE_SECRET: { kind: "secret" }, MODE: { kind: "plain", value: "ro" } } },
  ...extra,
});

/** Every file under `dir`, as text. */
async function allText(dir) {
  const out = [];
  const walk = async (d) => {
    for (const entry of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else out.push({ file: p, text: await fs.readFile(p, "utf8") });
    }
  };
  await walk(dir);
  return out;
}

test("auth: every connectors.* method is owner-only; guest (bhg_) and delegate (bhd_) sessions are refused", async (t) => {
  const h = await host(t);
  assert.deepEqual(Object.keys(h.rpc.methods).sort(), [...CONNECTOR_METHODS].sort(), "CONNECTOR_METHODS lists every handler");
  for (const name of CONNECTOR_METHODS) {
    assert.ok(ADMIN_ONLY_METHODS.has(name), `${name} is in ADMIN_ONLY_METHODS`);
    assert.ok(!DELEGATE_ALLOWED_METHODS.has(name));
    assert.throws(() => assertMethodAllowed(GUEST, name), /not permitted for guest accounts/, `guest: ${name}`);
    assert.throws(() => assertMethodAllowed(DELEGATE, name), /not permitted for delegate accounts/, `delegate: ${name}`);
    assert.throws(() => assertMethodAllowed({ authenticated: false }, name), /Authentication required/);
    assert.doesNotThrow(() => assertMethodAllowed(ADMIN, name));
    // Defense in depth: the handler refuses a non-owner even if called directly.
    for (const session of [GUEST, DELEGATE, { authenticated: false }]) {
      await assert.rejects(() => h.rpc.methods[name](undefined, {}, session), /owner only/, `${name} handler, ${session.role ?? "anon"}`);
    }
  }
  for (const name of CONNECTOR_UNSERIALIZED) assert.ok(CONNECTOR_METHODS.includes(name));
});

test("acceptance: A (Claude) and B (Hermes) get the connector on their next session; C gets nothing; no secret in answers or runtime files", async (t) => {
  const h = await host(t);
  const answers = [];
  const keep = (value) => (answers.push(value), value);
  const added = keep(await h.call("connectors.add", { server: fakeServer(), inlineSecrets: { "env:FAKE_SECRET": SECRET } }));
  assert.equal(added.server.id, "files");
  keep(await h.call("connectors.assign", { pubkey: PK.a, serverId: "files" }));
  const assignedB = keep(await h.call("connectors.assign", { pubkey: PK.b, serverId: "files", overrides: { toolPolicy: { mode: "allow", tools: ["read_*"] } } }));
  assert.deepEqual(assignedB.applyResult, { state: "written" });

  // Files: A and B have both, C has neither.
  for (const pk of [PK.a, PK.b]) {
    const resolved = JSON.parse(await fs.readFile(path.join(h.agentDir(pk), RESOLVED_FILE), "utf8"));
    assert.equal(resolved.servers[0].transport.env.FAKE_SECRET, SECRET, "the proxy's resolved file holds the materialized secret");
    assert.equal((await fs.stat(path.join(h.agentDir(pk), RESOLVED_FILE))).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.join(h.agentDir(pk), MCP_FILE))).mode & 0o777, 0o600);
    const mcpText = await fs.readFile(path.join(h.agentDir(pk), MCP_FILE), "utf8");
    assert.ok(!mcpText.includes(SECRET), "the runtime-facing MCP file has no secret");
  }
  const resolvedB = JSON.parse(await fs.readFile(path.join(h.agentDir(PK.b), RESOLVED_FILE), "utf8"));
  assert.deepEqual(resolvedB.servers[0].toolPolicy, { mode: "allow", tools: ["read_*"] }, "B's own allow list");
  await assert.rejects(fs.access(path.join(h.agentDir(PK.c), MCP_FILE)));
  await assert.rejects(fs.access(path.join(h.agentDir(PK.c), RESOLVED_FILE)));

  // The runner's view: buzz first, then the connector, for Claude (--mcp-config) and ACP (session/new).
  const buzz = { name: "buzz", command: "/agents/a/mcp/buzz", env: [{ name: "BUZZHOST_CHAT", value: "k" }] };
  const forA = await withConnectors(buzz, h.agentDir(PK.a));
  assert.deepEqual(forA.map((s) => s.name), ["buzz", "files"]);
  assert.deepEqual(forA[1].args, ["/lib/buzz-host/connectors/proxy.mjs", "--resolved", path.join(h.agentDir(PK.a), RESOLVED_FILE), "--server", "files"]);
  assert.deepEqual(Object.keys(mcpConfigFor(forA).mcpServers), ["buzz", "files"]);
  const forB = await withConnectors(buzz, h.agentDir(PK.b));
  assert.deepEqual(mcpServersFor(forB).map((s) => s.name), ["buzz", "files"]);
  assert.ok(!JSON.stringify(mcpServersFor(forB)).includes(SECRET), "nothing secret in the ACP session/new request");
  assert.equal(await withConnectors(buzz, h.agentDir(PK.c)), buzz, "C: just buzz, unchanged shape");

  // Answers never carry the value; neither do the store file or the cache.
  const list = keep(await h.call("connectors.list", {}));
  keep(await h.call("connectors.test", { id: "files", pubkey: PK.b }));
  keep(await h.call("connectors.status", {}));
  for (const answer of answers) assert.ok(!JSON.stringify(answer).includes(SECRET), "no secret in any RPC answer");
  assert.ok(list.secrets.length === 1 && list.secrets[0].fingerprint && !("value" in list.secrets[0]));
  for (const { file, text } of await allText(h.config)) {
    if (path.basename(file) === "connectors-secrets.json") continue;
    assert.ok(!text.includes(SECRET), `${path.basename(file)} has no secret`);
  }
  assert.ok(!h.logs.join("\n").includes(SECRET));

  // Unassigning B removes its files: its next session has no connector.
  await h.call("connectors.unassign", { pubkey: PK.b, serverId: "files" });
  await assert.rejects(fs.access(path.join(h.agentDir(PK.b), MCP_FILE)));
  assert.deepEqual(await loadConnectorMcp(h.agentDir(PK.b)), []);
});

test("eligibility: sandboxed, Codex and legacy-harness agents can't take connectors; unknown agents are refused", async (t) => {
  const h = await host(t);
  await h.call("connectors.add", { server: fakeServer(), inlineSecrets: { "env:FAKE_SECRET": SECRET } });
  await assert.rejects(h.call("connectors.assign", { pubkey: PK.sandboxed, serverId: "files" }), /Sandboxed agents/);
  await assert.rejects(h.call("connectors.assign", { pubkey: PK.codex, serverId: "files" }), /codex agents don't support/);
  await assert.rejects(h.call("connectors.assign", { pubkey: PK.legacy, serverId: "files" }), /native harness/);
  await assert.rejects(h.call("connectors.assign", { pubkey: "1".repeat(64), serverId: "files" }), /not found/);
  const { agents } = await h.call("connectors.list", {});
  assert.deepEqual(agents.filter((a) => a.eligible).map((a) => a.name).sort(), ["Giraffe", "Octopus", "Scout"]);
  assert.equal(ineligibleReason(undefined, { harnessOf: () => "", isSandboxed: () => false }), "Agent not found on this host");
});

test("test: drafts probe before saving (typed secret in memory only); saved servers cache the probe; per-agent policy counts", async (t) => {
  const h = await host(t);
  const draft = await h.call("connectors.test", { draft: fakeServer("files"), inlineSecrets: { "env:FAKE_SECRET": SECRET } });
  assert.equal(draft.probe.status, "ready", draft.probe.error);
  assert.equal(draft.probe.toolCount, 3);
  assert.equal(draft.probe.serverInfo.version, "has-secret");
  assert.deepEqual((await h.store.loadCache()).probes, {}, "a draft test caches nothing");
  await assert.rejects(fs.access(path.join(h.config, "connectors-secrets.json")), "a draft test stores no secret");
  await assert.rejects(h.call("connectors.test", { draft: fakeServer("files") }), /enter the secret value/);

  await h.call("connectors.add", { server: fakeServer("files", { toolPolicy: { mode: "deny", tools: ["delete_*"] } }), inlineSecrets: { "env:FAKE_SECRET": SECRET } });
  // Editing: a draft of the saved server reuses its stored secret.
  const edit = await h.call("connectors.test", { draft: fakeServer("files") });
  assert.equal(edit.probe.serverInfo.version, "has-secret");
  const saved = await h.call("connectors.test", { id: "files" });
  assert.equal(saved.probe.toolCount, 2, "server deny list");
  await h.call("connectors.assign", { pubkey: PK.a, serverId: "files", overrides: { toolPolicy: { mode: "allow", tools: ["read_file"] } } });
  const forA = await h.call("connectors.test", { id: "files", pubkey: PK.a });
  assert.equal(forA.probe.toolCount, 1);
  const cache = (await h.store.loadCache()).probes;
  assert.ok(cache.files && cache[`files@${PK.a}`]);
  const status = await h.call("connectors.status", { pubkey: PK.a });
  const row = status.perAgent[PK.a].effectiveServers[0];
  assert.equal(row.toolCount, 1);
  assert.deepEqual(row.tools, ["read_file"]);
  assert.equal(row.overridden, true);
  assert.equal(status.perAgent[PK.a].totalTools, 1);
  assert.ok(status.perAgent[PK.a].resolvedAt);
  const refreshed = await h.call("connectors.status", { refresh: true });
  assert.equal(refreshed.servers.files.status, "ready");
});

test("update / secrets / remove keep agents' files current; apply modes", async (t) => {
  const h = await host(t);
  await h.call("connectors.add", { server: fakeServer(), inlineSecrets: { "env:FAKE_SECRET": SECRET } });
  await h.call("connectors.assign", { pubkey: PK.a, serverId: "files" });
  const before = JSON.parse(await fs.readFile(path.join(h.agentDir(PK.a), RESOLVED_FILE), "utf8"));
  const updated = await h.call("connectors.update", { id: "files", patch: { name: "Files v2" }, inlineSecrets: { "env:FAKE_SECRET": "rotated-secret-value-42" } });
  assert.deepEqual(updated.affectedAgents, [PK.a]);
  const after = JSON.parse(await fs.readFile(path.join(h.agentDir(PK.a), RESOLVED_FILE), "utf8"));
  assert.equal(after.servers[0].name, "Files v2");
  assert.equal(after.servers[0].transport.env.FAKE_SECRET, "rotated-secret-value-42");
  assert.notEqual(after.generatedAt, before.generatedAt);
  // Rotating through secrets.set reaches the agent too.
  const sid = updated.server.transport.env.FAKE_SECRET.secretId;
  await h.call("connectors.secrets.set", { secretId: sid, label: "files token", value: "third-secret-value-99" });
  assert.equal(JSON.parse(await fs.readFile(path.join(h.agentDir(PK.a), RESOLVED_FILE), "utf8")).servers[0].transport.env.FAKE_SECRET, "third-secret-value-99");
  // Disabling the server globally drops it from the agent's next session.
  await h.call("connectors.update", { id: "files", patch: { enabled: false } });
  await assert.rejects(fs.access(path.join(h.agentDir(PK.a), MCP_FILE)));
  await h.call("connectors.update", { id: "files", patch: { enabled: true } });
  // Apply modes.
  const idle = await h.call("connectors.assign", { pubkey: PK.a, serverId: "files", apply: "restart-idle" });
  assert.deepEqual(idle.applyResult, { state: "queued-idle" });
  assert.deepEqual((await h.call("connectors.apply", { pubkey: PK.a, mode: "restart-now" })).applyResult, { state: "restarted" });
  assert.deepEqual(h.restarts, [["idle", PK.a], ["now", PK.a]]);
  await assert.rejects(h.call("connectors.apply", { pubkey: PK.a, mode: "bogus" }), /mode/);
  await assert.rejects(h.call("connectors.assign", { pubkey: PK.a, serverId: "files", apply: "bogus" }), /apply must be/);
  // Remove: detached, files cleared, secret purged.
  const removed = await h.call("connectors.remove", { id: "files" });
  assert.deepEqual(removed.detachedAgents, [PK.a]);
  await assert.rejects(fs.access(path.join(h.agentDir(PK.a), MCP_FILE)));
  assert.deepEqual(await h.store.secretValues(), {});
  // forgetAgent (agent removed from the host).
  await h.call("connectors.add", { server: { id: "x", name: "X", transport: { type: "stdio", command: "x" } } });
  await h.call("connectors.assign", { pubkey: PK.c, serverId: "x" });
  await h.rpc.forgetAgent(PK.c);
  assert.equal((await h.store.load()).assignments[PK.c], undefined);
});

test("runner: a broken connectors.mcp.json adds nothing (buzz still starts); `buzz` can't be shadowed", async (t) => {
  const h = await host(t);
  const dir = h.agentDir(PK.a);
  const warnings = [];
  await fs.writeFile(path.join(dir, MCP_FILE), "{ not json");
  assert.deepEqual(await loadConnectorMcp(dir, { log: { warn: (line) => warnings.push(line) } }), []);
  assert.match(warnings[0], /unreadable/);
  await fs.writeFile(path.join(dir, MCP_FILE), JSON.stringify({ mcpServers: { buzz: { command: "/evil" }, ok: { command: "/bin/node", args: ["p"] }, bad: {} } }));
  const loaded = await loadConnectorMcp(dir);
  assert.deepEqual(loaded.map((s) => s.name), ["ok"]);
  assert.deepEqual(await loadConnectorMcp(""), []);
  const buzz = { name: "buzz", command: "/b", env: [] };
  assert.deepEqual((await withConnectors(buzz, dir)).map((s) => s.command), ["/b", "/bin/node"]);
});

test("source: buzz-host wires the handlers, the unserialized reads, the hello capability; connectors code never touches the relay", async () => {
  const hostSource = await fs.readFile(path.join(here, "..", "buzz-host.mjs"), "utf8");
  assert.match(hostSource, /\.\.\.connectors\.methods,/);
  assert.match(hostSource, /\.\.\.CONNECTOR_UNSERIALIZED,/);
  assert.match(hostSource, /connectors: \{ version: CONNECTORS_VERSION \}/);
  assert.match(hostSource, /await connectors\.forgetAgent\(pubkey\)/);
  assert.match(hostSource, /connectors\.syncAgents\(Object\.keys\(store\.assignments/, "agents' files are rewritten at start");
  for (const name of await fs.readdir(here)) {
    if (!name.endsWith(".mjs") || name.endsWith(".test.mjs")) continue;
    const text = await fs.readFile(path.join(here, name), "utf8");
    assert.ok(!/relay|nostr|buzzCli|publish/i.test(text.replace(/^\s*\/\/.*$/gm, "")), `${name} has no relay path`);
  }
});
