// TMPDIR=/tmp node --test plugin/mcp.test.mjs
// Self-hosted Agents: the MCP servers section's backend over the host's mcp.* RPCs (Connectors v2 Phase 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostedMcpBackend, hostedMcpCapability, mcpUnsupported } from "./src/mcp.js";

const pubkey = "ef".repeat(32);
const server = { name: "github", enabled: true, slot: "0123456789abcdef", transport: "http", url: "https://x.test/mcp", headers: ["Authorization"] };
const view = (extra = {}) => ({
  list: { servers: [server], enabledInherited: [] },
  valueNames: [],
  failures: {},
  transports: ["stdio", "http"],
  inheritedAllowed: true,
  sandboxed: false,
  runtime: "claude",
  appliesTo: "next-session",
  carriesValues: true,
  ...extra,
});

function recorder(results = {}) {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    return results[method] ?? {};
  };
  return { calls, call };
}

test("the backend reads the view and saves through mcp.set in one call, values and all", async () => {
  const next = view({ list: { servers: [], enabledInherited: [] } });
  const { calls, call } = recorder({ "mcp.set": next, "mcp.values.names": { names: ["BUZZMCP_X"] } });
  const seen = [];
  const backend = hostedMcpBackend({ view: view({ failures: { github: "401" } }), pubkey, call, where: "omarchy", onView: (v) => seen.push(v) });
  assert.deepEqual(backend.status(), { ok: true, list: view().list });
  assert.deepEqual(backend.failures(), { github: "401" });
  assert.equal(backend.failures(), backend.failures(), "the same object while unchanged");
  assert.equal(backend.where, "omarchy");
  assert.equal(backend.appliesNextSession, true);
  assert.equal(backend.values, undefined, "values never come back from the host");
  assert.deepEqual(await backend.valueNames(), ["BUZZMCP_X"]);
  const values = [{ name: "BUZZMCP_0123456789ABCDEF_41", value: "s3cret" }];
  await backend.save({ servers: [], enabledInherited: [] }, values);
  assert.deepEqual(calls.at(-1), ["mcp.set", { pubkey, list: { servers: [], enabledInherited: [] }, values, carry: [], removeUnused: true }]);
  assert.deepEqual(seen, [next]);
});

test("an edited server's new slot carries its saved values on the host, not through this device", async () => {
  const { calls, call } = recorder({ "mcp.set": view() });
  const backend = hostedMcpBackend({ view: view(), pubkey, call, where: "omarchy", onView() {} });
  assert.equal(backend.carriesValues, true);
  assert.equal(hostedMcpBackend({ view: view({ carriesValues: undefined }), pubkey, call, where: "m1", onView() {} }).carriesValues, false, "only where the host says it takes carry");
  const edited = { ...server, slot: "fedcba9876543210", url: "https://y.test/mcp" };
  await backend.save({ servers: [edited], enabledInherited: [] }, [], [{ from: server.slot, to: edited.slot, extra: "dropped" }]);
  assert.deepEqual(calls.at(-1), ["mcp.set", { pubkey, list: { servers: [edited], enabledInherited: [] }, values: [], carry: [{ from: server.slot, to: edited.slot }], removeUnused: true }]);
});

test("a list error shows as the backend's notice", () => {
  const { call } = recorder();
  assert.equal(hostedMcpBackend({ view: view(), pubkey, call, where: "m1", onView() {} }).notice, undefined);
  assert.equal(hostedMcpBackend({ view: view({ listError: "bad config" }), pubkey, call, where: "m1", onView() {} }).notice, "bad config");
});

test("the harness's own servers are offered only where the host allows them", async () => {
  const { calls, call } = recorder({ "mcp.inherited": { servers: [{ name: "linear", source: "~/.claude.json" }], runtime: "claude" } });
  const owner = hostedMcpCapability({ view: view(), pubkey, call, label: "Claude Code" });
  assert.deepEqual(owner.transports, ["stdio", "http"]);
  assert.deepEqual(await owner.inherited(), { servers: [{ name: "linear", source: "~/.claude.json" }] });
  assert.deepEqual(calls.at(-1), ["mcp.inherited", { pubkey }]);
  const sandboxed = hostedMcpCapability({ view: view({ inheritedAllowed: false, sandboxed: true }), pubkey, call, label: "Claude Code" });
  assert.equal(sandboxed.inherited, undefined);
  assert.match(sandboxed.note, /sandbox/);
});

test("a host without mcp.* hides the section", () => {
  assert.equal(mcpUnsupported(new Error("Unknown method mcp.get")), true);
  assert.equal(mcpUnsupported(new Error("Agent not found on this host")), false);
});

test("the Tools picker's names come from the host's probe of the saved server; a sandboxed agent's owner types them", async () => {
  const { calls, call } = recorder({ "mcp.test": { name: "github", status: "ok", tools: ["search", "get_issue"], toolCount: 2, warnings: [] } });
  const backend = hostedMcpBackend({ view: view(), pubkey, call, where: "omarchy", onView: () => {} });
  assert.deepEqual(await backend.toolNames(server), ["search", "get_issue"]);
  assert.deepEqual(calls, [["mcp.test", { pubkey, name: "github" }]]);
  const failing = hostedMcpBackend({ view: view(), pubkey, call: async () => ({ status: "failed", tools: [], error: "401" }), where: "x", onView: () => {} });
  await assert.rejects(failing.toolNames(server), /401/);
  assert.equal(hostedMcpBackend({ view: view({ sandboxed: true }), pubkey, call, where: "x", onView: () => {} }).toolNames, undefined);
});

test("Machines section: names agents and summarizes each one's own servers", async () => {
  const { agentName, agentSettingsTarget, serversLine, registerMcpMachineSection, MACHINE_SECTION_ID } = await import("./src/mcp-machine.js");
  const agents = [{ pubkey: "a".repeat(64), name: "Ada" }, { pubkey: "b".repeat(64), name: "" }];
  assert.deepEqual(["a", "b", "c"].map((k) => agentName(k.repeat(64), agents)), ["Ada", "bbbbbbbb…", "cccccccc…"]);
  assert.deepEqual(agentSettingsTarget("a".repeat(64)).route.params, { agent: "a".repeat(64), revision: "" });
  assert.equal(
    serversLine([
      { name: "docs", enabled: true },
      { name: "files", enabled: true, tools: { mode: "allow", count: 2 } },
      { name: "gh", enabled: false, tools: { mode: "deny", count: 1 } },
    ]),
    "docs, files (only 2 tools), gh (off, 1 tool off)",
  );
  const registered = [];
  const ctx = { reflect: { get: (name) => (name === "machineSections" ? { version: 1, register: (s) => (registered.push(s), () => "removed") } : undefined) } };
  const remove = registerMcpMachineSection(ctx, () => null);
  assert.equal(registered[0].id, MACHINE_SECTION_ID);
  assert.equal(registered[0].title, "MCP servers");
  assert.equal(remove(), "removed");
  assert.equal(registerMcpMachineSection({ reflect: { get: () => undefined } }, () => null), undefined, "an older Buzz: nothing");
  assert.equal(registerMcpMachineSection({ reflect: { get: () => { throw new Error("not provided"); } } }, () => null), undefined);
});
