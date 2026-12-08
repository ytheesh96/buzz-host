// node --test server/connectors/proxy.test.mjs
// connectors-proxy as the runtime sees it: a stdio MCP server that enforces
// the agent's tool policy, bridges HTTP/SSE, degrades instead of failing, and
// keeps secrets out of its own argv.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProxy, filterToolsResult } from "./proxy.mjs";
import { startFakeHttp } from "./testing/fake-http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROXY = path.join(here, "proxy.mjs");
const FAKE = path.join(here, "testing", "fake-mcp.mjs");
const SECRET = "ghp_proxysecret0123456789abcd";

async function resolvedFile(t, servers) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-conn-proxy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "connectors.resolved.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, servers }), { mode: 0o600 });
  return file;
}

/** Start the proxy; returns {request(method, params), notify, close, stderr(), pid}. */
function startProxy(t, file, id) {
  const child = spawn(process.execPath, [PROXY, "--resolved", file, "--server", id], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const pending = new Map();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  let next = 1;
  const close = () => {
    child.stdin.end();
    return new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
  };
  t.after(close);
  return {
    pid: child.pid,
    stderr: () => stderr,
    request(method, params) {
      const id = next++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 10_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
    close,
  };
}

const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };

test("stdio upstream: tools/list filtered by the allow list; disallowed tools/call refused; allowed passes", async (t) => {
  const file = await resolvedFile(t, [{
    id: "files",
    transport: { type: "stdio", command: process.execPath, args: [FAKE], env: { FAKE_SECRET: SECRET } },
    toolPolicy: { mode: "allow", tools: ["read_*"] },
  }]);
  const proxy = startProxy(t, file, "files");
  const initAnswer = await proxy.request("initialize", init);
  assert.equal(initAnswer.result.serverInfo.version, "has-secret", "secret env reached the real server");
  proxy.notify("notifications/initialized");
  const list = await proxy.request("tools/list", {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["read_file"]);
  const denied = await proxy.request("tools/call", { name: "delete_file", arguments: {} });
  assert.equal(denied.error.code, -32601);
  assert.match(denied.error.message, /not enabled for this agent/);
  const ok = await proxy.request("tools/call", { name: "read_file", arguments: {} });
  assert.equal(ok.result.content[0].text, "called read_file");
  if (process.platform === "linux") {
    const cmdline = readFileSync(`/proc/${proxy.pid}/cmdline`, "utf8");
    assert.ok(!cmdline.includes(SECRET), "no secret in the proxy's argv");
    assert.ok(cmdline.includes("--resolved"));
  }
});

test("deny list: everything except the listed tools", async (t) => {
  const file = await resolvedFile(t, [{ id: "files", transport: { type: "stdio", command: process.execPath, args: [FAKE], env: {} }, toolPolicy: { mode: "deny", tools: ["delete_*", "write_file"] } }]);
  const proxy = startProxy(t, file, "files");
  await proxy.request("initialize", init);
  const list = await proxy.request("tools/list", {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["read_file"]);
});

test("a connector that can't start: initialize answered locally, no tools, secret redacted from logs", async (t) => {
  const file = await resolvedFile(t, [{ id: "broken", transport: { type: "stdio", command: process.execPath, args: [FAKE], env: { FAKE_MODE: "crash", FAKE_SECRET: SECRET } } }]);
  const proxy = startProxy(t, file, "broken");
  const initAnswer = await proxy.request("initialize", init);
  assert.match(initAnswer.result.serverInfo.name, /unavailable/);
  assert.ok(!JSON.stringify(initAnswer).includes(SECRET));
  const list = await proxy.request("tools/list", {});
  assert.deepEqual(list.result.tools, []);
  const call = await proxy.request("tools/call", { name: "x" });
  assert.match(call.error.message, /Connector unavailable/);
  await proxy.close();
  assert.match(proxy.stderr(), /unavailable/);
  assert.ok(!proxy.stderr().includes(SECRET), "stderr is redacted");
});

test("an agent whose connector was unassigned: proxy still answers (no tools)", async (t) => {
  const file = await resolvedFile(t, []);
  const proxy = startProxy(t, file, "gone");
  const initAnswer = await proxy.request("initialize", init);
  assert.ok(initAnswer.result);
  assert.deepEqual((await proxy.request("tools/list", {})).result.tools, []);
});

test("HTTP bridge: the runtime speaks stdio; the proxy adds the secret header and filters", async (t) => {
  const fake = await startFakeHttp({ token: SECRET, tools: ["search", "fetch_page", "admin_reset"] });
  t.after(() => fake.close());
  const file = await resolvedFile(t, [{ id: "web", transport: { type: "http", url: fake.url, headers: { authorization: `Bearer ${SECRET}` } }, toolPolicy: { mode: "deny", tools: ["admin_*"] } }]);
  const proxy = startProxy(t, file, "web");
  assert.equal((await proxy.request("initialize", init)).result.serverInfo.name, "fake-http");
  proxy.notify("notifications/initialized");
  assert.deepEqual((await proxy.request("tools/list", {})).result.tools.map((tool) => tool.name), ["search", "fetch_page"]);
  assert.match((await proxy.request("tools/call", { name: "admin_reset" })).error.message, /not enabled/);
  assert.equal((await proxy.request("tools/call", { name: "search", arguments: {} })).result.content[0].text, "called search");
  assert.ok(fake.seen.every((req) => req.headers.authorization === `Bearer ${SECRET}`));
});

test("SSE bridge works the same way", async (t) => {
  const fake = await startFakeHttp({ token: SECRET, mode: "legacy", tools: ["a", "b"] });
  t.after(() => fake.close());
  const file = await resolvedFile(t, [{ id: "legacy", transport: { type: "sse", url: fake.url, headers: { authorization: `Bearer ${SECRET}` } }, toolPolicy: { mode: "allow", tools: ["b"] } }]);
  const proxy = startProxy(t, file, "legacy");
  await proxy.request("initialize", init);
  assert.deepEqual((await proxy.request("tools/list", {})).result.tools.map((tool) => tool.name), ["b"]);
});

test("unit: initialize timeout degrades; filterToolsResult leaves non-tool results alone", async () => {
  const out = [];
  let fire;
  const proxy = createProxy({
    server: { id: "slow", transport: { type: "stdio" }, timeouts: { startupMs: 1000 } },
    write: (message) => out.push(message),
    log: () => {},
    open: () => ({ send() {}, close: async () => {} }),
    setTimer: (fn) => ((fire = fn), 1),
    clearTimer: () => {},
  });
  proxy.fromClient({ jsonrpc: "2.0", id: 1, method: "initialize", params: init });
  assert.equal(out.length, 0);
  fire();
  assert.match(out[0].result.serverInfo.name, /unavailable/);
  assert.match(proxy.degraded, /within 1000 ms/);
  proxy.fromClient({ jsonrpc: "2.0", id: 2, method: "ping" });
  assert.deepEqual(out[1].result, {});
  assert.deepEqual(filterToolsResult({ other: 1 }, { mode: "allow", tools: ["x"] }), { other: 1 });
});
