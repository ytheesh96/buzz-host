// node --test server/connectors/store.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConnectorStore, checkServerInput, checkToolPolicy, effectivePolicy, toolAllowed, RESERVED_IDS } from "./store.mjs";

const SECRET = "ghp_supersecretvalue0123456789";
const PK_A = "a".repeat(64);
const PK_B = "b".repeat(64);

async function tmpStore(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-conn-store-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, store: createConnectorStore({ dir }) };
}

const stdioInput = (id = "github") => ({
  id,
  name: "GitHub",
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: { GITHUB_TOKEN: { kind: "secret" }, GITHUB_ORG: { kind: "plain", value: "acme" } },
  },
});

const mode = async (file) => (await fs.stat(file)).mode & 0o777;

test("add: secrets go to the 0600 secrets file only; connectors.json holds a ref", async (t) => {
  const { store } = await tmpStore(t);
  const out = await store.add(stdioInput(), { "env:GITHUB_TOKEN": SECRET });
  const ref = out.server.transport.env.GITHUB_TOKEN;
  assert.equal(ref.kind, "secret");
  assert.match(ref.secretId, /^sec_[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(out).includes(SECRET), "the add answer never carries the value");
  assert.equal(out.secrets[0].fingerprint.startsWith("sha256:"), true);
  const storeText = await fs.readFile(store.files.store, "utf8");
  assert.ok(!storeText.includes(SECRET), "connectors.json never holds a secret value");
  assert.ok((await fs.readFile(store.files.secrets, "utf8")).includes(SECRET));
  assert.equal(await mode(store.files.store), 0o600);
  assert.equal(await mode(store.files.secrets), 0o600);
  const snap = await store.snapshot();
  assert.ok(!JSON.stringify(snap.secrets).includes(SECRET), "secret metadata has no value");
  assert.deepEqual(snap.secrets[0].usedBy, ["github"]);
});

test("validation: reserved ids, bad ids, URLs, inline secret values and blocked env are refused", async (t) => {
  const { store } = await tmpStore(t);
  assert.ok(RESERVED_IDS.has("buzz"));
  await assert.rejects(store.add({ ...stdioInput("buzz") }, { "env:GITHUB_TOKEN": SECRET }), /reserved/);
  for (const id of ["", "Bad", "-x", "a b", "x".repeat(65), "a.b"]) assert.throws(() => checkServerInput({ ...stdioInput(id) }), /Connector id/);
  const http = (url, extra = {}) => ({ id: "remote", name: "R", transport: { type: "http", url, headers: {}, ...extra } });
  assert.throws(() => checkServerInput(http("http://example.com/mcp")), /https/);
  assert.doesNotThrow(() => checkServerInput(http("http://127.0.0.1:9/mcp")));
  assert.doesNotThrow(() => checkServerInput(http("http://localhost:9/mcp")));
  assert.throws(() => checkServerInput(http("https://user:pw@example.com/mcp")), /credentials/);
  assert.throws(() => checkServerInput(http("ftp://example.com")), /https/);
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "ws", url: "wss://x" } }), /stdio, http or sse/);
  assert.throws(
    () => checkServerInput({ id: "x", transport: { type: "stdio", command: "a", env: { TOKEN: { kind: "secret", value: SECRET } } } }),
    /inlineSecrets/,
    "a secret value inside the definition is refused",
  );
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "stdio", command: "a", env: { BUZZ_PRIVATE_KEY: "x" } } }), /can't be set/);
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "stdio", command: "a", cwd: "rel/dir" } }), /absolute/);
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "stdio", command: "" } }), /Command/);
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "stdio", command: "a", env: { "bad-key": "x" } } }), /valid name/);
  assert.throws(() => checkServerInput({ id: "x", transport: { type: "stdio", command: "a", env: { T: { kind: "secret", template: "Bearer" } } } }), /\$\{secret\}/);
  await assert.rejects(store.add(stdioInput("gh2")), /enter the secret value/, "a secret field needs a value");
  await assert.rejects(store.add(stdioInput("gh3"), { "env:OTHER": SECRET }), /doesn't match/);
  const failed = await store.add(stdioInput("gh4"), { "env:GITHUB_TOKEN": `bad\0${SECRET}` }).catch((error) => error);
  assert.ok(!failed.message.includes(SECRET), "validation errors never echo a secret");
});

test("tool policy: modes, globs, effective policy (agent override wins)", () => {
  assert.equal(toolAllowed(undefined, "x"), true);
  assert.equal(toolAllowed({ mode: "all", tools: [] }, "x"), true);
  const allow = checkToolPolicy({ mode: "allow", tools: ["get_*", "search"] });
  assert.equal(toolAllowed(allow, "get_issue"), true);
  assert.equal(toolAllowed(allow, "search"), true);
  assert.equal(toolAllowed(allow, "search_code"), false);
  assert.equal(toolAllowed(allow, "create_issue"), false);
  const deny = checkToolPolicy({ mode: "deny", tools: ["delete_*"] });
  assert.equal(toolAllowed(deny, "delete_repo"), false);
  assert.equal(toolAllowed(deny, "get_repo"), true);
  assert.equal(toolAllowed(checkToolPolicy({ mode: "allow", tools: ["a.b"] }), "aXb"), false, "dots are literal");
  assert.throws(() => checkToolPolicy({ mode: "allow", tools: [] }), /at least one/);
  assert.throws(() => checkToolPolicy({ mode: "some" }), /mode/);
  assert.throws(() => checkToolPolicy({ mode: "deny", tools: ["bad tool"] }), /not a tool name/);
  const server = { toolPolicy: deny };
  assert.deepEqual(effectivePolicy(server, undefined), deny);
  assert.deepEqual(effectivePolicy(server, { overrides: { toolPolicy: allow } }), allow);
  assert.deepEqual(effectivePolicy({}, {}), { mode: "all", tools: [] });
});

test("update: keeps a secret not re-entered, rotates a re-entered one, purges a dropped one, refuses stale edits", async (t) => {
  const { store } = await tmpStore(t);
  const added = await store.add(stdioInput(), { "env:GITHUB_TOKEN": SECRET });
  const sid = added.server.transport.env.GITHUB_TOKEN.secretId;
  const renamed = await store.update("github", { name: "GitHub (work)", transport: { ...stdioInput().transport } });
  assert.equal(renamed.server.transport.env.GITHUB_TOKEN.secretId, sid, "an unchanged secret field keeps its secret");
  assert.equal(renamed.server.name, "GitHub (work)");
  await store.update("github", {}, { "env:GITHUB_TOKEN": "ghp_rotatedvalue987654321" });
  assert.equal((await store.secretValues())[sid], "ghp_rotatedvalue987654321", "re-entering rotates in place");
  await assert.rejects(store.update("github", { name: "x" }, undefined, "1999-01-01T00:00:00.000Z"), /changed since/);
  const plain = await store.update("github", { transport: { type: "stdio", command: "npx", args: [], env: { GITHUB_ORG: "acme" } } });
  assert.equal(plain.server.transport.env.GITHUB_TOKEN, undefined);
  assert.equal((await store.secretValues())[sid], undefined, "a secret no longer used is purged");
  await assert.rejects(store.update("nope", {}), /No connector/);
});

test("assign / unassign / remove: per-agent maps, overrides limited to toolPolicy, remove detaches and purges", async (t) => {
  const { store } = await tmpStore(t);
  await store.add(stdioInput(), { "env:GITHUB_TOKEN": SECRET });
  const a = await store.assign(PK_A, "github", { overrides: { toolPolicy: { mode: "allow", tools: ["get_*"] } } });
  assert.equal(a.assignment.enabled, true);
  assert.deepEqual(a.assignment.overrides.toolPolicy, { mode: "allow", tools: ["get_*"] });
  await store.assign(PK_B, "github", { enabled: false });
  const again = await store.assign(PK_A, "github", { enabled: false });
  assert.deepEqual(again.assignment.overrides.toolPolicy.tools, ["get_*"], "toggling keeps the override");
  await assert.rejects(store.assign(PK_A, "github", { overrides: { env: { X: "1" } } }), /only toolPolicy/);
  await assert.rejects(store.assign(PK_A, "missing"), /No connector/);
  await assert.rejects(store.assign("zz", "github"), /pubkey/);
  assert.deepEqual(await store.unassign(PK_B, "github"), { removed: true });
  assert.equal((await store.load()).assignments[PK_B], undefined);
  const removed = await store.remove("github");
  assert.deepEqual(removed.detachedAgents, [PK_A]);
  assert.equal(removed.purgedSecrets, 1);
  assert.deepEqual(await store.secretValues(), {});
  assert.deepEqual((await store.load()).assignments, {});
});

test("secrets: set/rotate/remove; removing a used secret needs force; metadata never has the value", async (t) => {
  const { store } = await tmpStore(t);
  const created = await store.setSecret({ label: "PG dev", value: "postgres://u:pw@db/dev" });
  assert.ok(!JSON.stringify(created).includes("pw@db"));
  const id = created.secret.id;
  await store.add({ id: "pg", name: "PG", transport: { type: "stdio", command: "pg-mcp", env: { DSN: { kind: "secret", secretId: id } } } });
  await assert.rejects(store.removeSecret(id), /still used by pg/);
  const rotated = await store.setSecret({ secretId: id, label: "PG dev", value: "postgres://u:pw2@db/dev" });
  assert.equal(rotated.secret.usedByCount, 1);
  assert.equal((await store.secretValues())[id], "postgres://u:pw2@db/dev");
  assert.deepEqual(await store.removeSecret(id, { force: true }), { removed: true });
  await assert.rejects(store.add({ id: "pg2", name: "PG", transport: { type: "stdio", command: "x", env: { DSN: { kind: "secret", secretId: id } } } }), /doesn't exist/);
  await assert.rejects(store.setSecret({ label: "x", value: "" }), /required/);
});

test("concurrent writers: every change lands (one lock across the store)", async (t) => {
  const { store } = await tmpStore(t);
  await Promise.all(Array.from({ length: 12 }, (_, i) => store.add({ id: `s${i}`, name: `S${i}`, transport: { type: "stdio", command: "x" } })));
  const loaded = await store.load();
  assert.equal(Object.keys(loaded.servers).length, 12);
  await Promise.all(Array.from({ length: 12 }, (_, i) => store.assign(PK_A, `s${i}`)));
  assert.equal(Object.keys((await store.load()).assignments[PK_A]).length, 12);
});

test("probe cache: saved per key, dropped by match", async (t) => {
  const { store } = await tmpStore(t);
  await store.saveProbe("gh", { status: "ready" });
  await store.saveProbe(`gh@${PK_A}`, { status: "ready" });
  await store.saveProbe("other", { status: "failed" });
  await store.dropProbes((key) => key === "gh" || key.startsWith("gh@"));
  assert.deepEqual(Object.keys((await store.loadCache()).probes), ["other"]);
  assert.equal(await mode(store.files.cache), 0o600);
});
