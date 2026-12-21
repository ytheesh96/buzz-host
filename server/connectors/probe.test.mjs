// node --test server/connectors/probe.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { budgetWarnings, probeServer, summarizeTools, WARN_TOOL_COUNT } from "./probe.mjs";
import { redact } from "./redact.mjs";
import { startFakeHttp } from "./testing/fake-http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "testing", "fake-mcp.mjs");
const SECRET = "tok_live_9f8e7d6c5b4a";
const stdio = (env = {}) => ({ type: "stdio", command: process.execPath, args: [FAKE], env });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("stdio: handshake, tool names/count/schema bytes/latency; env reaches the server", async () => {
  const probe = await probeServer(stdio({ FAKE_SECRET: SECRET }), { serverId: "fake", timeoutMs: 10_000 });
  assert.equal(probe.status, "ready", probe.error);
  assert.equal(probe.serverId, "fake");
  assert.deepEqual(probe.tools.map((tool) => tool.name), ["read_file", "write_file", "delete_file"]);
  assert.equal(probe.toolCount, 3);
  assert.equal(probe.rawToolCount, 3);
  assert.ok(probe.totalSchemaBytes > 100 && probe.totalSchemaBytes === probe.rawSchemaBytes);
  assert.ok(probe.tools.every((tool) => tool.schemaBytes > 0 && tool.description.startsWith("The ")));
  assert.equal(typeof probe.latencyMs, "number");
  assert.equal(probe.serverInfo.version, "has-secret", "the connector's env reached the server");
  assert.equal(probe.protocolVersion, "2025-06-18");
});

test("stdio: tool policy gives effective counts; pagination is followed", async () => {
  const probe = await probeServer(stdio({ FAKE_PAGES: "1" }), { toolPolicy: { mode: "allow", tools: ["read_*"] }, timeoutMs: 10_000 });
  assert.equal(probe.rawToolCount, 3, "both pages");
  assert.equal(probe.toolCount, 1);
  assert.deepEqual(probe.tools.filter((tool) => tool.allowed).map((tool) => tool.name), ["read_file"]);
  assert.ok(probe.totalSchemaBytes < probe.rawSchemaBytes);
});

test("stdio: a crashing server is failed with stderr, and the secret is redacted", async () => {
  const probe = await probeServer(stdio({ FAKE_MODE: "crash", FAKE_SECRET: SECRET }), { timeoutMs: 10_000 });
  assert.equal(probe.status, "failed");
  assert.match(probe.error, /code 3/);
  assert.match(probe.error, /boom: bad token \[REDACTED\]/);
  assert.ok(!probe.error.includes(SECRET));
  assert.equal(probe.toolCount, 0);
});

test("stdio: a missing command fails cleanly", async () => {
  const probe = await probeServer({ type: "stdio", command: "/nonexistent/mcp-xyz", args: [], env: {} }, { timeoutMs: 5000 });
  assert.equal(probe.status, "failed");
  assert.match(probe.error, /not found|ENOENT/);
});

test("stdio: a hung server times out and its whole process group is killed", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-conn-probe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pidfile = path.join(dir, "child.pid");
  const started = Date.now();
  const probe = await probeServer(stdio({ FAKE_MODE: "child", FAKE_PIDFILE: pidfile }), { timeoutMs: 800 });
  assert.equal(probe.status, "failed");
  assert.match(probe.error, /timed out after 800 ms/);
  assert.ok(Date.now() - started < 6000);
  const grandchild = Number(await fs.readFile(pidfile, "utf8"));
  for (let i = 0; i < 40 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(grandchild), false, "the server's own child is gone too");
});

for (const mode of ["json", "sse"]) {
  test(`streamable HTTP (${mode} answers): bearer header from a secret, session id echoed`, async (t) => {
    const fake = await startFakeHttp({ token: SECRET, mode });
    t.after(() => fake.close());
    const probe = await probeServer({ type: "http", url: fake.url, headers: { authorization: `Bearer ${SECRET}` } }, { timeoutMs: 5000 });
    assert.equal(probe.status, "ready", probe.error);
    assert.deepEqual(probe.tools.map((tool) => tool.name), ["search", "fetch_page"]);
    const listed = fake.seen.find((req, i) => i > 0 && req.method === "POST");
    assert.equal(listed.headers["mcp-session-id"], "sess-1");
    assert.equal(listed.headers["mcp-protocol-version"], "2025-06-18");
  });
}

test("streamable HTTP: 401 is auth_expired, and the error carries no secret", async (t) => {
  const fake = await startFakeHttp({ token: "the-right-token" });
  t.after(() => fake.close());
  const probe = await probeServer({ type: "http", url: fake.url, headers: { authorization: `Bearer ${SECRET}` } }, { timeoutMs: 5000 });
  assert.equal(probe.status, "auth_expired");
  assert.match(probe.error, /HTTP 401/);
  assert.ok(!JSON.stringify(probe).includes(SECRET));
});

test("legacy HTTP+SSE: endpoint event, answers on the stream", async (t) => {
  const fake = await startFakeHttp({ token: SECRET, mode: "legacy", tools: ["a", "b", "c", "d"] });
  t.after(() => fake.close());
  const probe = await probeServer({ type: "sse", url: fake.url, headers: { authorization: `Bearer ${SECRET}` } }, { timeoutMs: 5000 });
  assert.equal(probe.status, "ready", probe.error);
  assert.equal(probe.toolCount, 4);
});

test("unreachable URL fails within the timeout", async () => {
  const probe = await probeServer({ type: "http", url: "http://127.0.0.1:9/mcp", headers: {} }, { timeoutMs: 3000 });
  assert.equal(probe.status, "failed");
});

test("budget warnings: many tools or big schemas make a probe degraded", async () => {
  const many = Array.from({ length: WARN_TOOL_COUNT + 5 }, (_, i) => `tool_${i}`).join(",");
  const probe = await probeServer(stdio({ FAKE_TOOLS: many }), { timeoutMs: 10_000 });
  assert.equal(probe.status, "degraded");
  assert.match(probe.warnings[0], /25 tools: consider an allow list/);
  assert.match(budgetWarnings(1, 40 * 1024, { runtime: "antigravity" })[0], /Antigravity's MCP schema budget/);
  assert.deepEqual(budgetWarnings(3, 1000), []);
  const summary = summarizeTools([{ name: "a", description: "x".repeat(500) }, { bogus: true }], { mode: "deny", tools: ["a"] });
  assert.equal(summary.rawToolCount, 1);
  assert.equal(summary.toolCount, 0);
  assert.equal(summary.tools[0].description.length, 240);
});

test("redact: stored secrets and common token shapes", () => {
  const text = `failed with ${SECRET}; Authorization: Bearer abc.def-123456; key sk-ant-api03-abcdefghijk ghp_0123456789abcdefABCDEF`; // guard-allow: fake key; the test checks redaction
  const out = redact(text, [SECRET, "short"]);
  assert.ok(!out.includes(SECRET));
  assert.match(out, /Bearer \[REDACTED\]/);
  assert.ok(!out.includes("sk-ant-api03"));
  assert.ok(!out.includes("ghp_0123"));
  assert.equal(redact("pin 4821 ok", ["4821"]), "pin [REDACTED] ok", "4+ character values are redacted");
  assert.equal(redact("an ox", ["ox"]), "an ox", "values under 4 characters are not (they would garble text)");
});
