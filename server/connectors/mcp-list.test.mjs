// node --test server/connectors/mcp-list.test.mjs
// The McpList port must accept and refuse what upstream's listOf/isServer do
// (block/buzz-app #4440 src/features/agents/mcp-servers.ts), plus the optional `tools`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { envName, isServer, listOf, slotPrefix, toolAllowed, toolPolicyOf, VALUE_NAME } from "./mcp-list.mjs";

const SLOT = "0123456789abcdef";
const stdio = { name: "files", enabled: true, slot: SLOT, transport: "stdio", command: "npx", args: ["-y", "srv"], env: ["API_KEY"] };
const http = { name: "web", enabled: false, slot: "fedcba9876543210", transport: "http", url: "https://mcp.example.com/mcp", headers: ["Authorization"] };

test("envName: BUZZMCP_<SLOT>_<HEX(name)>, as upstream", () => {
  assert.equal(slotPrefix(SLOT), "BUZZMCP_0123456789ABCDEF_");
  assert.equal(envName(SLOT, "API_KEY"), "BUZZMCP_0123456789ABCDEF_4150495F4B4559");
  assert.equal(envName(SLOT, "é"), "BUZZMCP_0123456789ABCDEF_C3A9", "UTF-8 bytes, upper hex");
  assert.match(envName(SLOT, "Authorization"), VALUE_NAME);
});

test("isServer/listOf accept upstream's shapes and refuse what upstream refuses", () => {
  assert.ok(isServer(stdio));
  assert.ok(isServer(http));
  assert.deepEqual(listOf({ servers: [stdio, http], enabledInherited: ["github"] }), { servers: [stdio, http], enabledInherited: ["github"] });
  assert.deepEqual(listOf({ servers: [], enabledInherited: [] }), { servers: [], enabledInherited: [] });
  const bad = [
    { ...stdio, name: "has space" },
    { ...stdio, name: "x".repeat(65) },
    { ...stdio, enabled: "yes" },
    { ...stdio, slot: "0123456789ABCDEF" },
    { ...stdio, slot: "abc" },
    { ...stdio, command: "  " },
    { ...stdio, args: [1] },
    { ...stdio, env: ["A", "A"] },
    { ...stdio, env: ["BAD NAME"] },
    { ...http, url: "ftp://x" },
    { ...http, url: "not a url" },
    { ...http, headers: "Authorization" },
    { ...stdio, transport: "sse" },
  ];
  for (const server of bad) assert.equal(isServer(server), false, JSON.stringify(server));
  assert.equal(listOf({ servers: [stdio, { ...stdio, slot: "1111111111111111" }], enabledInherited: [] }), undefined, "duplicate names");
  assert.equal(listOf({ servers: [stdio, { ...http, slot: SLOT }], enabledInherited: [] }), undefined, "duplicate slots");
  assert.equal(listOf({ servers: [stdio] }), undefined, "enabledInherited is required");
  assert.equal(listOf(null), undefined);
});

test("tools: optional allow/deny filter; a bad one makes the server invalid", () => {
  assert.ok(isServer({ ...stdio, tools: { mode: "allow", names: ["read_*"] } }));
  assert.ok(isServer({ ...stdio, tools: { mode: "deny", names: [] } }));
  assert.equal(isServer({ ...stdio, tools: { mode: "all", names: [] } }), false);
  assert.equal(isServer({ ...stdio, tools: { mode: "allow", names: ["bad name"] } }), false);
  assert.equal(isServer({ ...stdio, tools: ["read_file"] }), false);
  assert.deepEqual(toolPolicyOf(stdio), { mode: "all", tools: [] });
  const allow = toolPolicyOf({ ...stdio, tools: { mode: "allow", names: ["read_*", "list"] } });
  assert.equal(toolAllowed(allow, "read_file"), true);
  assert.equal(toolAllowed(allow, "list"), true);
  assert.equal(toolAllowed(allow, "listing"), false);
  assert.equal(toolAllowed(allow, "delete_file"), false);
  const deny = toolPolicyOf({ ...stdio, tools: { mode: "deny", names: ["delete_*"] } });
  assert.equal(toolAllowed(deny, "delete_file"), false);
  assert.equal(toolAllowed(deny, "read_file"), true);
  assert.equal(toolAllowed(toolPolicyOf({ ...stdio, tools: { mode: "allow", names: [] } }), "read_file"), false, "an empty allow list allows none");
});
