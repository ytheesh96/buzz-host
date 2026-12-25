// node --test server/connectors/mcp-rpc.test.mjs
// mcp-rpc's own rules, with fake deps: failures in upstream's
// reportMcpFailures shape and redacted, probe errors redacted, a sandboxed
// agent's failures read from its sandbox without following links.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMcpRpc, reportMcpFailures, sanitizeMcpError } from "./mcp-rpc.mjs";
import { envName } from "./mcp-list.mjs";
import { runPaths } from "./resolve.mjs";

const PK = "a".repeat(64);
const SECRET = "sk-mcprpcsecretvalue-0123456789";
const SLOT = "aaaaaaaaaaaaaaaa";
const admin = { authenticated: true, role: "admin" };
const docs = { name: "docs", enabled: true, slot: SLOT, transport: "stdio", command: "docs-mcp", args: [], env: ["TOKEN"] };

async function setup(t, meta = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bh-mcp-rpc-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, PK);
  await fs.mkdir(dir, { mode: 0o700 });
  let m = { pubkey: PK, owner: "o".repeat(64), runtime: "claude", runner: "host", ...meta };
  const sandboxRoot = path.join(root, "sandbox");
  const probes = [];
  const rpc = createMcpRpc({
    agentDir: () => dir,
    readMeta: async () => structuredClone(m),
    writeMeta: async (_pk, next) => {
      m = structuredClone(next);
    },
    canAccessAgent: (session) => session.role === "admin" || session.role === "guest",
    isSandboxed: (x) => x.runner !== "host",
    sandboxAgentDir: () => ({ root: sandboxRoot, dir: path.join(sandboxRoot, "agent") }),
    probe: async (spec, opts) => {
      probes.push({ spec, opts });
      return { status: "failed", latencyMs: 3, tools: [], toolCount: 0, warnings: [], error: `server exited (code 1): bad token ${spec.env.TOKEN}` };
    },
    listMetas: async () => [structuredClone(m), { pubkey: "b".repeat(64), name: "Boxed", runtime: "claude", runner: "docker", mcpServers: { servers: [{ ...docs, tools: { mode: "allow", names: ["read_*", "list"] } }], enabledInherited: [] } }],
    inherited: async () => ({ servers: [{ name: "gh", source: "From your Claude Code config" }], definitions: { gh: { type: "http", url: "https://x", headers: { Authorization: "Bearer hidden-config-value" } } } }),
  });
  return { rpc, dir, sandboxRoot, probes, meta: () => m };
}

test("sanitizeMcpError/reportMcpFailures: upstream's shape (own servers only, one line, ≤160, values redacted)", () => {
  assert.equal(sanitizeMcpError("MCP client for `docs` failed to start: MCP startup failed: boom\n  at x"), "boom at x");
  assert.equal(sanitizeMcpError(`token ${SECRET} refused`, [SECRET]), "token [REDACTED] refused");
  assert.equal(sanitizeMcpError("x".repeat(400)).length, 160);
  assert.deepEqual(
    reportMcpFailures({ servers: [docs], enabledInherited: ["gh"] }, { docs: `bad ${SECRET}`, gh: "down", other: "not ours", "@list": "x" }, { [envName(SLOT, "TOKEN")]: SECRET }),
    { docs: "bad [REDACTED]", gh: "down" },
  );
});

test("mcp.get: failures from the agent's run folder, redacted; mcp.inherited: names and sources only", async (t) => {
  const { rpc, dir } = await setup(t);
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] }, values: [{ name: envName(SLOT, "TOKEN"), value: SECRET }] }, admin);
  const failures = runPaths(dir).failures;
  await fs.mkdir(failures, { recursive: true });
  await fs.writeFile(path.join(failures, "docs.json"), JSON.stringify({ reason: `401 for ${SECRET}` }));
  await fs.writeFile(path.join(failures, "@list.json"), JSON.stringify({ reason: "list broke" }));
  const view = await rpc["mcp.get"]({}, { pubkey: PK }, admin);
  assert.deepEqual(view.failures, { docs: "401 for [REDACTED]" });
  assert.equal(view.listError, "list broke");
  assert.deepEqual(view.valueNames, [envName(SLOT, "TOKEN")]);
  // A save clears the failures (upstream clearMcpFailures); the next session reports again.
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  assert.deepEqual((await rpc["mcp.get"]({}, { pubkey: PK }, admin)).failures, {});
  const inherited = await rpc["mcp.inherited"]({}, { pubkey: PK }, admin);
  assert.deepEqual(inherited, { servers: [{ name: "gh", source: "From your Claude Code config" }], runtime: "claude" });
  assert.ok(!JSON.stringify(inherited).includes("hidden-config-value"));
});

test("mcp.set: two saves made from the same list at once: the second is refused, nothing of it written; without a base it still saves", async (t) => {
  const { rpc, meta } = await setup(t);
  const list = (...servers) => ({ servers, enabledInherited: [] });
  const named = (name, digit) => ({ ...docs, name, slot: digit.repeat(16) });
  const value = { name: envName("c".repeat(16), "TOKEN"), value: SECRET };
  const base = (await rpc["mcp.get"]({}, { pubkey: PK }, admin)).list;
  const results = await Promise.allSettled([
    rpc["mcp.set"]({}, { pubkey: PK, base, list: list(named("one", "b")) }, admin),
    rpc["mcp.set"]({}, { pubkey: PK, base, list: list(named("two", "c")), values: [value] }, admin),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(results.find((r) => r.status === "rejected").reason.message, /changed somewhere else.*nothing was saved/);
  const won = results.find((r) => r.status === "fulfilled").value;
  assert.deepEqual(meta().mcpServers, won.list);
  assert.deepEqual(won.valueNames, won.list.servers[0].name === "two" ? [value.name] : []);
  // From the list as it is now, and from an app that doesn't say.
  await rpc["mcp.set"]({}, { pubkey: PK, base: won.list, list: list(docs) }, admin);
  await rpc["mcp.set"]({}, { pubkey: PK, list: list(named("old", "d")) }, admin);
  assert.deepEqual(meta().mcpServers.servers.map((s) => s.name), ["old"]);
  await assert.rejects(rpc["mcp.set"]({}, { pubkey: PK, base: "nonsense", list: list(docs) }, admin), /changed somewhere else/);
});

test("mcp.test: probes the server with its values on the host; the error comes back redacted", async (t) => {
  const { rpc, probes } = await setup(t);
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] }, values: [{ name: envName(SLOT, "TOKEN"), value: SECRET }] }, admin);
  const result = await rpc["mcp.test"]({}, { pubkey: PK, name: "docs" }, admin);
  assert.equal(probes[0].spec.env.TOKEN, SECRET, "the probe gets the value");
  assert.equal(result.status, "failed");
  assert.equal(result.error, "server exited (code 1): bad token [REDACTED]");
  await assert.rejects(rpc["mcp.test"]({}, { pubkey: PK, name: "nope" }, admin), /No MCP server of that name/);
});

test("a sandboxed agent: failures read from its sandbox folder, never through a link it planted; no probe on the host", async (t) => {
  const { rpc, sandboxRoot } = await setup(t, { runner: "docker" });
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  const failures = runPaths(path.join(sandboxRoot, "agent")).failures;
  await fs.mkdir(failures, { recursive: true });
  await fs.writeFile(path.join(failures, "docs.json"), JSON.stringify({ reason: "npx not found" }));
  assert.deepEqual((await rpc["mcp.get"]({}, { pubkey: PK }, admin)).failures, { docs: "npx not found" });
  // A link to a host file reads as nothing.
  const outside = path.join(sandboxRoot, "..", "host-secret.json");
  await fs.writeFile(outside, JSON.stringify({ reason: "host file content" }));
  await fs.rm(path.join(failures, "docs.json"));
  await fs.symlink(outside, path.join(failures, "docs.json"));
  assert.deepEqual((await rpc["mcp.get"]({}, { pubkey: PK }, admin)).failures, {});
  await assert.rejects(rpc["mcp.test"]({}, { pubkey: PK, name: "docs" }, admin), /only inside its sandbox/);
  await assert.rejects(rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [], enabledInherited: ["gh"] } }, admin), /sandboxed agent can't use/);
  assert.deepEqual((await rpc["mcp.inherited"]({}, { pubkey: PK }, admin)).servers, []);
});

test("refused: unauthenticated, delegates, bad pubkeys", async (t) => {
  const { rpc } = await setup(t);
  await assert.rejects(rpc["mcp.get"]({}, { pubkey: PK }, { authenticated: false }), /Authentication required/);
  await assert.rejects(rpc["mcp.get"]({}, { pubkey: PK }, { authenticated: true, role: "delegate" }), /owner only/);
  await assert.rejects(rpc["mcp.get"]({}, { pubkey: "nope" }, admin), /Invalid agent pubkey/);
});

test("provenance: a guest's list or values mark it guest-written; on the host runner mcp.get says so until the owner saves it", async (t) => {
  const guest = { authenticated: true, role: "guest", tokenId: "tok_123456789abc" };
  const { rpc, meta, probes } = await setup(t, { runner: "docker" });
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  assert.equal(meta().mcpServersBy, "owner");
  // A guest adding values to the owner's list makes it the guest's.
  await rpc["mcp.values.set"]({}, { pubkey: PK, rows: [{ name: envName(SLOT, "TOKEN"), value: "guest-value" }] }, guest);
  assert.equal(meta().mcpServersBy, "guest");
  // The owner's save takes the list back, but not the guest's values (not re-entered: dropped).
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  assert.equal(meta().mcpServersBy, "owner");
  assert.deepEqual((await rpc["mcp.values.names"]({}, { pubkey: PK }, admin)).names, []);
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] }, values: [{ name: envName(SLOT, "TOKEN"), value: "guest-value" }] }, guest);
  assert.equal(meta().mcpServersBy, "guest");
  // Moved to the host runner: the guest can't touch it, the owner sees why it won't run, and Test won't start it.
  meta().runner = "host";
  await assert.rejects(rpc["mcp.get"]({}, { pubkey: PK }, guest), /only in a sandbox/);
  assert.match((await rpc["mcp.get"]({}, { pubkey: PK }, admin)).listError, /A guest set these MCP servers/);
  await assert.rejects(rpc["mcp.test"]({}, { pubkey: PK, name: "docs" }, admin), /only in a sandbox/);
  assert.equal(probes.length, 0, "the guest's command never ran on the host");
  // Re-saved by the owner with a value entered in that save: kept, and it runs.
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] }, values: [{ name: envName(SLOT, "TOKEN"), value: SECRET }] }, admin);
  assert.equal((await rpc["mcp.get"]({}, { pubkey: PK }, admin)).listError, undefined);
  assert.deepEqual((await rpc["mcp.values.names"]({}, { pubkey: PK }, admin)).names, [envName(SLOT, "TOKEN")]);
  await rpc["mcp.test"]({}, { pubkey: PK, name: "docs" }, admin);
  assert.equal(probes[0].spec.env.TOKEN, SECRET);
});

test("mcp.values.set: only names of servers in the list", async (t) => {
  const { rpc } = await setup(t);
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  await assert.rejects(rpc["mcp.values.set"]({}, { pubkey: PK, rows: [{ name: envName("bbbbbbbbbbbbbbbb", "TOKEN"), value: "x" }] }, admin), /isn't a value of any server/);
  assert.deepEqual((await rpc["mcp.values.set"]({}, { pubkey: PK, rows: [{ name: envName(SLOT, "TOKEN"), value: "x" }] }, admin)).names, [envName(SLOT, "TOKEN")]);
});

test("mcp.values.set by a guest: marked guest-written before the values land (a failed write can't skip it)", async (t) => {
  const guest = { authenticated: true, role: "guest", tokenId: "tok_123456789abc" };
  const { rpc, meta, dir } = await setup(t, { runner: "docker" });
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [docs], enabledInherited: [] } }, admin);
  await fs.writeFile(path.join(dir, "mcp-values.json"), "{ broken", { mode: 0o600 });
  await assert.rejects(rpc["mcp.values.set"]({}, { pubkey: PK, rows: [{ name: envName(SLOT, "TOKEN"), value: "x" }] }, guest));
  assert.equal(meta().mcpServersBy, "guest");
});

test("mcp.machine: the owner's read-only view of the machine: harness servers, who switched each on, agents' own server names; never values or targets", async (t) => {
  const { rpc } = await setup(t, { name: "Ada" });
  await rpc["mcp.set"]({}, { pubkey: PK, list: { servers: [{ ...docs, tools: { mode: "deny", names: ["delete_*"] } }], enabledInherited: ["gh"] }, values: [{ name: envName(SLOT, "TOKEN"), value: SECRET }] }, admin);
  const view = await rpc["mcp.machine"]({}, {}, admin);
  assert.deepEqual(view.inherited, [{ name: "gh", source: "From your Claude Code config", runtime: "claude", offeredTo: [PK], usedBy: [PK] }], "a sandboxed agent is never offered the host's servers");
  assert.deepEqual(
    view.agents.map((a) => [a.name, a.sandboxed, a.servers, a.enabledInherited]),
    [
      ["Ada", false, [{ name: "docs", enabled: true, transport: "stdio", tools: { mode: "deny", count: 1 } }], ["gh"]],
      ["Boxed", true, [{ name: "docs", enabled: true, transport: "stdio", tools: { mode: "allow", count: 2 } }], []],
    ],
  );
  const text = JSON.stringify(view);
  for (const hidden of [SECRET, "hidden-config-value", docs.command]) assert.ok(!text.includes(hidden), `no ${hidden.slice(0, 6)}…`);
  for (const session of [{ authenticated: true, role: "guest" }, { authenticated: true, role: "delegate" }, { authenticated: false }]) {
    await assert.rejects(rpc["mcp.machine"]({}, {}, session), /Only the machine's owner/);
  }
});
