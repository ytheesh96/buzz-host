// node --test server/connectors/agent-mcp.test.mjs
// The per-agent store: the list in the agent's record, values in a 0600 file,
// upstream saveMcp's order as one transaction, the runner's source, the
// sandbox copy, and the shared upstream fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentMcpSource,
  checkList,
  checkValueRows,
  defaultMcpSource,
  listFromMeta,
  MAX_LIST_BYTES,
  MAX_VALUES,
  mirrorToSandbox,
  saveAgentMcp,
  setValues,
  valueNames,
  valuesFor,
} from "./agent-mcp.mjs";
import { envName, isServer, listOf } from "./mcp-list.mjs";
import { fileMcpSource, LIST_FILE, VALUES_FILE } from "./source.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = JSON.parse(readFileSync(path.join(HERE, "testing", "upstream-mcp-fixtures.json"), "utf8"));
const SLOT_A = "aaaaaaaaaaaaaaaa";
const SLOT_B = "bbbbbbbbbbbbbbbb";
const SECRET = "ghp_agentmcpsecret0123456789abcd";

const docs = (over = {}) => ({ name: "docs", enabled: true, slot: SLOT_A, transport: "stdio", command: "docs-mcp", args: [], env: ["TOKEN"], ...over });
const web = (over = {}) => ({ name: "web", enabled: true, slot: SLOT_B, transport: "http", url: "https://mcp.example.com/mcp", headers: ["Authorization"], ...over });

async function agent(t, meta = { name: "a" }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-agent-mcp-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
  const readMeta = async () => JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
  const writeMeta = async (next) => fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(next), { mode: 0o600 });
  return { dir, agentDir: dir, readMeta, writeMeta };
}

test("shared fixtures: the port accepts and refuses exactly what upstream's isServer/listOf do", () => {
  for (const server of FIXTURES.servers.valid) assert.ok(isServer(server), server.name);
  for (const { why, server } of FIXTURES.servers.invalid) assert.equal(isServer(server), false, why);
  for (const list of FIXTURES.lists.valid) assert.ok(listOf(list));
  for (const { why, list } of FIXTURES.lists.invalid) assert.equal(listOf(list), undefined, why);
  for (const { slot, name, value } of FIXTURES.envName) assert.equal(envName(slot, name), value);
  // checkList takes every valid fixture list (a reserved name aside), and refuses every invalid one.
  for (const list of FIXTURES.lists.valid) assert.deepEqual(checkList(list), list);
  for (const { list } of FIXTURES.lists.invalid) assert.throws(() => checkList(list), /isn't valid/);
});

test("checkList: a clean copy, refusing `buzz`, repeated inherited names and unknown keys", () => {
  const copy = checkList({ servers: [{ ...docs(), extra: "dropped", tools: { mode: "allow", names: ["read_*"] } }], enabledInherited: ["github"] });
  assert.deepEqual(copy.servers[0], { ...docs(), tools: { mode: "allow", names: ["read_*"] } });
  assert.throws(() => checkList({ servers: [docs({ name: "buzz" })], enabledInherited: [] }), /Buzz's own/);
  assert.throws(() => checkList({ servers: [], enabledInherited: ["a", "a"] }), /distinct/);
});

test("checkValueRows: value names must be envName's shape; values strings under 16 KiB", () => {
  const name = envName(SLOT_A, "TOKEN");
  assert.deepEqual(checkValueRows([{ name, value: "x" }], [name]), { rows: [{ name, value: "x" }], remove: [name] });
  for (const bad of ["TOKEN", "BUZZMCP_aaaaaaaaaaaaaaaa_544F", "BUZZMCP_AAAAAAAAAAAAAAAA_5", "BUZZMCP_AAAAAAAAAAAAAAAA_"]) {
    assert.throws(() => checkValueRows([{ name: bad, value: "x" }]), /BUZZMCP_/, bad);
    assert.throws(() => checkValueRows([], [bad]), /BUZZMCP_/, bad);
  }
  assert.throws(() => checkValueRows([{ name, value: 5 }]), /string/);
  assert.throws(() => checkValueRows([{ name, value: "x".repeat(16 * 1024 + 1) }]), /string/);
  assert.throws(() => checkValueRows([{ name, value: "a" }, { name, value: "b" }]), /twice/);
});

test("saveAgentMcp: stages values (0600), writes the list into the record, then removes only unused values", async (t) => {
  const a = await agent(t, { name: "a", runtime: "claude" });
  const tokenA = envName(SLOT_A, "TOKEN");
  const authB = envName(SLOT_B, "Authorization");
  await saveAgentMcp(a, { servers: [docs(), web()], enabledInherited: [] }, { values: [{ name: tokenA, value: SECRET }, { name: authB, value: "Bearer zzzzzzzz" }] });
  const meta = await a.readMeta();
  assert.equal(meta.runtime, "claude", "the rest of the record is kept");
  assert.deepEqual(listFromMeta(meta).servers.map((s) => s.name), ["docs", "web"]);
  assert.ok(!JSON.stringify(meta).includes(SECRET), "no value in the record");
  const valuesFile = path.join(a.dir, VALUES_FILE);
  assert.equal((await fs.stat(valuesFile)).mode & 0o777, 0o600);
  assert.deepEqual(await valueNames(a.dir), [tokenA, authB].sort());

  // Dropping `web` without removeUnused keeps its value (a newer list may need it)…
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] });
  assert.deepEqual(await valueNames(a.dir), [tokenA, authB].sort());
  // …with removeUnused it goes, and `docs`' stays.
  const { removed } = await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { removeUnused: true });
  assert.deepEqual(removed, [authB]);
  assert.deepEqual(await valuesFor(a.dir, [tokenA, authB]), { [tokenA]: SECRET });
});

test("saveAgentMcp: a failed list write deletes nothing; values for slots not in the list are refused", async (t) => {
  const a = await agent(t);
  const tokenA = envName(SLOT_A, "TOKEN");
  const authB = envName(SLOT_B, "Authorization");
  await setValues(a.dir, [{ name: tokenA, value: SECRET }, { name: authB, value: "keep-me-please" }]);
  const failing = { ...a, writeMeta: async () => { throw new Error("disk full"); } };
  await assert.rejects(saveAgentMcp(failing, { servers: [web({ slot: "cccccccccccccccc" })], enabledInherited: [] }, { removeUnused: true }), /disk full/);
  assert.deepEqual(await valueNames(a.dir), [tokenA, authB].sort(), "nothing removed after a failed write");
  assert.equal((await a.readMeta()).mcpServers, undefined);

  await assert.rejects(saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { values: [{ name: authB, value: "x" }] }), /isn't a value of any server/);
  // A record that changed under the save (another writer) keeps every value.
  let reads = 0;
  const racing = {
    ...a,
    readMeta: async () => {
      const m = await a.readMeta();
      return ++reads > 1 ? { ...m, mcpServers: { servers: [web()], enabledInherited: [] } } : m;
    },
  };
  const { removed } = await saveAgentMcp(racing, { servers: [docs()], enabledInherited: [] }, { removeUnused: true });
  assert.deepEqual(removed, []);
  assert.deepEqual(await valueNames(a.dir), [tokenA, authB].sort());
});

test("values: a file others can read is refused for reads and writes", async (t) => {
  const a = await agent(t);
  const tokenA = envName(SLOT_A, "TOKEN");
  await fs.writeFile(path.join(a.dir, VALUES_FILE), JSON.stringify({ version: 1, values: { [tokenA]: SECRET } }), { mode: 0o644 });
  await fs.chmod(path.join(a.dir, VALUES_FILE), 0o644);
  await assert.rejects(valueNames(a.dir), /readable by other users/);
  await assert.rejects(setValues(a.dir, [{ name: tokenA, value: "x" }]), /readable by other users/);
});

test("agentMcpSource: the list from meta.json, values only for the names asked; no list → null; a bad list throws", async (t) => {
  const a = await agent(t, { name: "a" });
  const source = agentMcpSource();
  assert.equal(await source.list({ agentDir: a.dir }), null);
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }] });
  await setValues(a.dir, [{ name: envName(SLOT_B, "Authorization"), value: "other" }]);
  assert.deepEqual((await source.list({ agentDir: a.dir })).servers.map((s) => s.name), ["docs"]);
  assert.deepEqual(await source.values({ agentDir: a.dir }, [envName(SLOT_A, "TOKEN")]), { [envName(SLOT_A, "TOKEN")]: SECRET });
  await a.writeMeta({ name: "a", mcpServers: { servers: [{ name: "x" }], enabledInherited: [] } });
  await assert.rejects(source.list({ agentDir: a.dir }), /isn't a valid MCP server list/);
  // The runner's default source: the record on the host, the mirrored files in a sandbox.
  assert.equal(typeof defaultMcpSource({}).inherited, "function");
  assert.equal(defaultMcpSource({ BUZZ_HOST_SANDBOX: "1" }).inherited, undefined);
});

test("mirrorToSandbox: a host-only copy (no inherited) with only its servers' values; cleared with no list; only in the agent's own folder", async (t) => {
  const a = await agent(t);
  const target = path.join(a.dir, "sandbox-mcp");
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: ["github"] }, { values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }] });
  await setValues(a.dir, [{ name: envName(SLOT_B, "Authorization"), value: "not-for-the-sandbox" }]);
  assert.deepEqual(await mirrorToSandbox({ agentDir: a.dir, target }), { servers: 1 });
  assert.equal((await fs.stat(target)).mode & 0o777, 0o700);
  const copied = JSON.parse(await fs.readFile(path.join(target, LIST_FILE), "utf8"));
  assert.deepEqual(copied.enabledInherited, [], "no inherited servers in a sandbox");
  const values = JSON.parse(await fs.readFile(path.join(target, VALUES_FILE), "utf8")).values;
  assert.deepEqual(Object.keys(values), [envName(SLOT_A, "TOKEN")]);
  assert.equal((await fs.stat(path.join(target, VALUES_FILE))).mode & 0o777, 0o600);
  // The container's runner reads this pair (mounted read-only at BUZZ_HOST_MCP_DIR) with the file source.
  const inSandbox = defaultMcpSource({ BUZZ_HOST_SANDBOX: "1", BUZZ_HOST_MCP_DIR: target });
  assert.equal((await inSandbox.list({ agentDir: "/run/buzz-sandbox/agent" })).servers[0].name, "docs");
  assert.deepEqual(await inSandbox.values({ agentDir: "/x" }, [envName(SLOT_A, "TOKEN")]), { [envName(SLOT_A, "TOKEN")]: SECRET });
  assert.equal((await fileMcpSource().list({ agentDir: target })).servers[0].name, "docs");

  await a.writeMeta({ name: "a" });
  await mirrorToSandbox({ agentDir: a.dir, target });
  assert.deepEqual(await fs.readdir(target), []);
  await assert.rejects(mirrorToSandbox({ agentDir: a.dir, target: path.join(os.tmpdir(), "elsewhere") }), /agent's own folder/);
});

test("a guest's list is the sandbox's only: the host source refuses it until the owner saves it again", async (t) => {
  const a = await agent(t, { name: "a", runner: "docker" });
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { by: "guest" });
  assert.equal((await a.readMeta()).mcpServersBy, "guest");
  // The sandbox copy has it…
  await mirrorToSandbox({ agentDir: a.dir, target: path.join(a.dir, "sandbox-mcp") });
  assert.equal((await fileMcpSource().list({ agentDir: path.join(a.dir, "sandbox-mcp") })).servers.length, 1);
  // …but moved to the host runner, it doesn't start.
  await assert.rejects(agentMcpSource().list({ agentDir: a.dir }), /run only in a sandbox/);
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] });
  assert.equal((await agentMcpSource().list({ agentDir: a.dir })).servers.length, 1);
});

test("values: capped in number and size; a values file that can't be read is never replaced", async (t) => {
  const a = await agent(t);
  const many = Array.from({ length: MAX_VALUES + 1 }, (_, i) => ({ name: envName(SLOT_A, `K${i}`), value: "v" }));
  await assert.rejects(setValues(a.dir, many), /At most/);
  const big = Array.from({ length: 80 }, (_, i) => ({ name: envName(SLOT_A, `B${i}`), value: "x".repeat(15 * 1024) }));
  await assert.rejects(setValues(a.dir, big), /KiB/);
  assert.deepEqual(await valueNames(a.dir), [], "a refused save writes nothing");
  await fs.writeFile(path.join(a.dir, VALUES_FILE), "{ not json", { mode: 0o600 });
  await assert.rejects(setValues(a.dir, [{ name: envName(SLOT_A, "TOKEN"), value: "x" }]), /isn't valid JSON/);
  assert.equal(await fs.readFile(path.join(a.dir, VALUES_FILE), "utf8"), "{ not json", "left as it was");
});

test("agentMcpSource: a record without a list is no list, even one others could write (as before lists)", async (t) => {
  const a = await agent(t, { name: "a" });
  await fs.chmod(path.join(a.dir, "meta.json"), 0o666);
  assert.equal(await agentMcpSource().list({ agentDir: a.dir }), null);
  await fs.writeFile(path.join(a.dir, "meta.json"), JSON.stringify({ name: "a", mcpServers: { servers: [docs()], enabledInherited: [] } }));
  await fs.chmod(path.join(a.dir, "meta.json"), 0o666);
  await assert.rejects(agentMcpSource().list({ agentDir: a.dir }), /writable by other users/);
});

test("checkList: a list over MAX_LIST_BYTES is refused", () => {
  const big = { ...docs(), args: Array.from({ length: 100 }, () => "a".repeat(4 * 1024)) };
  assert.ok(JSON.stringify(big).length > MAX_LIST_BYTES);
  assert.throws(() => checkList({ servers: [big], enabledInherited: [] }), /at most/);
});

test("mirrorToSandbox: a record it can't read clears the copy (no stale list or values stay)", async (t) => {
  const a = await agent(t);
  const target = path.join(a.dir, "sandbox-mcp");
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }] });
  await mirrorToSandbox({ agentDir: a.dir, target });
  assert.equal((await fs.readdir(target)).length, 2);
  await fs.chmod(path.join(a.dir, "meta.json"), 0o666);
  await assert.rejects(mirrorToSandbox({ agentDir: a.dir, target }));
  assert.deepEqual(await fs.readdir(target), []);
});

test("saveAgentMcp carry: an edited server's values move to its new slot (upstream submit), only for the names it still lists", async (t) => {
  const a = await agent(t);
  const SLOT_C = "cccccccccccccccc";
  const SLOT_D = "dddddddddddddddd";
  const stdio2 = docs({ env: ["TOKEN", "REGION"] });
  await saveAgentMcp(a, { servers: [stdio2, web()], enabledInherited: [] }, {
    values: [
      { name: envName(SLOT_A, "TOKEN"), value: SECRET },
      { name: envName(SLOT_A, "REGION"), value: "eu-west-1" },
      { name: envName(SLOT_B, "Authorization"), value: "Bearer webtokenvalue1" },
    ],
  });
  // Renamed, new command, REGION dropped, LEVEL added: TOKEN carries, REGION doesn't, LEVEL has none.
  const edited = docs({ name: "docs2", slot: SLOT_C, command: "other-mcp", env: ["TOKEN", "LEVEL"] });
  // web: new URL, and a typed value wins over the carried one.
  const moved = web({ slot: SLOT_D, url: "https://elsewhere.example.org/mcp" });
  await saveAgentMcp(
    a,
    { servers: [edited, moved], enabledInherited: [] },
    { values: [{ name: envName(SLOT_D, "Authorization"), value: "Bearer typednew" }], carry: [{ from: SLOT_A, to: SLOT_C }, { from: SLOT_B, to: SLOT_D }], removeUnused: true },
  );
  assert.deepEqual(await valueNames(a.dir), [envName(SLOT_C, "TOKEN"), envName(SLOT_D, "Authorization")].sort(), "old slots removed; only listed names carried");
  assert.deepEqual(await valuesFor(a.dir, [envName(SLOT_C, "TOKEN"), envName(SLOT_D, "Authorization")]), {
    [envName(SLOT_C, "TOKEN")]: SECRET,
    [envName(SLOT_D, "Authorization")]: "Bearer typednew",
  });
});

test("saveAgentMcp carry: a value left under the old slot for a name the old server no longer listed stays behind", async (t) => {
  const a = await agent(t);
  const SLOT_C = "cccccccccccccccc";
  await saveAgentMcp(a, { servers: [docs({ env: ["TOKEN", "OLD"] })], enabledInherited: [] }, {
    values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }, { name: envName(SLOT_A, "OLD"), value: "stale-old-token" }],
  });
  // An earlier edit (that kept the slot) dropped OLD, leaving its value.
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] });
  // Re-adding OLD on a moved server doesn't revive it.
  await saveAgentMcp(a, { servers: [docs({ slot: SLOT_C, env: ["TOKEN", "OLD"] })], enabledInherited: [] }, { carry: [{ from: SLOT_A, to: SLOT_C }], removeUnused: true });
  assert.deepEqual(await valueNames(a.dir), [envName(SLOT_C, "TOKEN")]);
});

test("saveAgentMcp carry: refuses bad, unknown or overlapping slots and changes nothing", async (t) => {
  const a = await agent(t);
  const SLOT_C = "cccccccccccccccc";
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }] });
  const next = { servers: [docs({ slot: SLOT_C })], enabledInherited: [] };
  const cases = [
    [[{ from: "AAAAAAAAAAAAAAAA", to: SLOT_C }], /16 lowercase hex/],
    [[{ from: SLOT_A, to: "BUZZMCP_x" }], /16 lowercase hex/],
    [{ from: SLOT_A, to: SLOT_C }, /slot pairs/],
    [[{ from: "eeeeeeeeeeeeeeee", to: SLOT_C }], /No saved MCP server has slot/],
    [[{ from: SLOT_A, to: "ffffffffffffffff" }], /only be carried to a server in this list/],
    [[{ from: SLOT_A, to: SLOT_C }, { from: SLOT_A, to: SLOT_C }], /carried twice/],
  ];
  for (const [carry, why] of cases) await assert.rejects(saveAgentMcp(a, next, { carry, removeUnused: true }), why, JSON.stringify(carry));
  // `from` kept in the new list, or `to` already saved: no copying into another server.
  await assert.rejects(saveAgentMcp(a, { servers: [docs(), web({ slot: SLOT_C })], enabledInherited: [] }, { carry: [{ from: SLOT_A, to: SLOT_C }] }), /server this save replaces/);
  await saveAgentMcp(a, { servers: [docs(), web()], enabledInherited: [] });
  await assert.rejects(saveAgentMcp(a, { servers: [web()], enabledInherited: [] }, { carry: [{ from: SLOT_A, to: SLOT_B }] }), /already belongs to a saved MCP server/);
  assert.deepEqual(listFromMeta(await a.readMeta()).servers.map((s) => s.slot), [SLOT_A, SLOT_B]);
  assert.deepEqual(await valueNames(a.dir), [envName(SLOT_A, "TOKEN")], "a refused carry stages nothing");
});

test("saveAgentMcp carry: the owner taking over a guest's list carries none of the guest's values", async (t) => {
  const a = await agent(t, { name: "a", runner: "docker" });
  const SLOT_C = "cccccccccccccccc";
  await saveAgentMcp(a, { servers: [docs()], enabledInherited: [] }, { values: [{ name: envName(SLOT_A, "TOKEN"), value: SECRET }], by: "guest" });
  await saveAgentMcp(a, { servers: [docs({ slot: SLOT_C })], enabledInherited: [] }, { carry: [{ from: SLOT_A, to: SLOT_C }], removeUnused: true });
  assert.deepEqual(await valueNames(a.dir), [], "nothing carried, the guest's value dropped");
  assert.equal((await a.readMeta()).mcpServersBy, "owner");
});
