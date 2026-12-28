// node --test server/mcp-bridge.test.mjs
// Compiles the real server/buzz-mcp-bridge.c and drives it against the real
// createMcpServer over a temp mcp.sock: the init handshake, tool groups,
// memory/Attention/orchestrator calls, mem_set path confinement, orch chat/cwd
// injection (with quotes and backslashes), recovery across a buzz-host restart
// on the same socket, errors for calls lost in a restart, and stdin EOF. Also
// checks the bridge's resident size.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { ATTENTION_TOOLS } from "./attention-core.mjs";
import { MEMORY_TOOLS } from "./memory.mjs";
import { ORCHESTRATOR_TOOLS } from "./orchestrator.mjs";
import { createMcpServer } from "./mcp-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBKEY = "a".repeat(64);
const SILENT = { warn() {} };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** RSS of a live process, in KiB (Linux). */
async function rssKiB(pid) {
  const status = await fs.readFile(`/proc/${pid}/status`, "utf8");
  return Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1] ?? 0);
}

test("buzz-mcp-bridge", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-mcp-bridge-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const bin = path.join(tmp, "buzz-mcp-bridge");
  execFileSync(process.env.CC || "cc", ["-O2", "-Wall", "-Wextra", "-o", bin, path.join(HERE, "buzz-mcp-bridge.c")], {
    stdio: "pipe",
  });

  const runtime = path.join(tmp, "runtime");
  const runDir = path.join(runtime, "buzz-host");
  const calls = [];
  const callTool = async (pubkey, name, args, { chat, runtime, cwd }) => {
    calls.push({ pubkey, name, args, chat, runtime, cwd });
    if (name === "mem_get") return `core of ${pubkey.slice(0, 4)}: ${args.slug}`;
    if (name === "mem_set") return `saved ${args.slug}: ${args.text}`;
    if (name === "orch_list") return JSON.stringify({ chat: args.chat ?? null, cwd: args.cwd });
    if (name === "orch_delegate") return JSON.stringify({ chat: args.chat, cwd: args.cwd, prompt: args.prompt });
    return `ok ${name}`;
  };

  let server = createMcpServer({ runDir, callTool, log: SILENT });
  await server.start();
  t.after(() => server.stop());

  function startBridge({ args = [], env = {}, cwd } = {}) {
    const child = spawn(bin, [PUBKEY, ...args], {
      cwd: cwd ?? tmp,
      env: { ...process.env, XDG_RUNTIME_DIR: runtime, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    const messages = []; // every JSON line the bridge wrote to stdout
    let nextId = 1;
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      messages.push(message);
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code ?? -1)));
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`buzz-mcp-bridge did not answer ${method}: ${stderr}`));
        }, 5000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const close = async () => {
      child.stdin.end();
      return exited;
    };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return { child, rpc, send, messages, close, exited, stderr: () => stderr };
  }

  await t.test("initialize, ping and tools/list follow --attention and --orchestrate", async () => {
    const bridge = startBridge({ args: ["--attention", "--orchestrate"] });
    t.after(() => bridge.close());
    const init = await bridge.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.serverInfo.name, "buzz");
    assert.match(init.instructions, /Your memory/);
    assert.match(init.instructions, /Your Attention/);
    assert.match(init.instructions, /Orchestration/);
    assert.deepEqual(await bridge.rpc("ping"), {});

    const names = new Set((await bridge.rpc("tools/list")).tools.map((tool) => tool.name));
    for (const tool of [...MEMORY_TOOLS, ...ATTENTION_TOOLS, ...ORCHESTRATOR_TOOLS])
      assert.ok(names.has(tool.name), `${tool.name} listed`);

    const plain = startBridge();
    t.after(() => plain.close());
    await plain.rpc("initialize", {});
    const plainNames = new Set((await plain.rpc("tools/list")).tools.map((tool) => tool.name));
    assert.ok(plainNames.has("mem_get"));
    assert.equal(plainNames.has(ATTENTION_TOOLS[0].name), false);
    assert.equal(plainNames.has("orch_list"), false);

    // A worker Solo chat: --orchestrate plus BUZZHOST_NO_ORCHESTRATE=1 exposes none.
    const worker = startBridge({ args: ["--orchestrate"], env: { BUZZHOST_NO_ORCHESTRATE: "1" } });
    t.after(() => worker.close());
    const workerInit = await worker.rpc("initialize", {});
    const workerNames = new Set((await worker.rpc("tools/list")).tools.map((tool) => tool.name));
    assert.equal(workerNames.has("orch_list"), false);
    assert.doesNotMatch(workerInit.instructions, /Orchestration/);
  });

  await t.test("tools/call forwards memory, confines mem_set paths, injects orch chat/cwd", async () => {
    const cwd = path.join(tmp, 'agent "cwd" \\ back');
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "notes.md"), "notes from the session\n");
    await fs.mkdir(path.join(tmp, "outside"), { recursive: true });
    await fs.writeFile(path.join(tmp, "outside", "secret.txt"), "do not read me\n");
    // Quotes, backslashes, a tab and a control character all survive the C→JSON hop.
    const chat = 'chat "quoted" \\ with\\backslash\nand\ttab\x01end';

    const bridge = startBridge({ args: ["--orchestrate"], env: { BUZZHOST_CHAT: chat, BUZZHOST_RUNTIME: "claude:/a \"b\"" }, cwd });
    t.after(() => bridge.close());

    const got = await bridge.rpc("tools/call", { name: "mem_get", arguments: { slug: "core" } });
    assert.match(got.content[0].text, /core of aaaa: core/);
    assert.equal(calls.at(-1).pubkey, PUBKEY);
    // Every call says where it comes from.
    assert.deepEqual([calls.at(-1).chat, calls.at(-1).runtime, calls.at(-1).cwd], [chat, 'claude:/a "b"', await fs.realpath(cwd)]);

    const saved = await bridge.rpc("tools/call", { name: "mem_set", arguments: { slug: "notes", path: "notes.md" } });
    assert.equal(saved.content[0].text, "saved notes: notes from the session\n");
    assert.deepEqual(calls.at(-1).args, { slug: "notes", text: "notes from the session\n" });

    const escaped = await bridge.rpc("tools/call", {
      name: "mem_set",
      arguments: { slug: "leak", path: "../outside/secret.txt" },
    });
    assert.equal(escaped.isError, true);
    assert.match(escaped.content[0].text, /is outside/);
    assert.equal(calls.at(-1).name, "mem_set"); // nothing was read or routed

    const delegate = await bridge.rpc("tools/call", {
      name: "orch_delegate",
      arguments: { runtime: "claude", prompt: "do the thing" },
    });
    const injected = JSON.parse(delegate.content[0].text);
    assert.equal(injected.chat, chat);
    assert.equal(injected.cwd, await fs.realpath(cwd));
    assert.equal(injected.prompt, "do the thing");

    // orch_list carries no chat key, but still gets the session's cwd.
    const list = await bridge.rpc("tools/call", { name: "orch_list", arguments: {} });
    assert.deepEqual(JSON.parse(list.content[0].text), { chat: null, cwd: await fs.realpath(cwd) });
  });

  await t.test("computer tools stay lazy and arrive only with --computer", async () => {
    const otherRun = path.join(tmp, "computer-runtime", "buzz-host");
    const calls2 = [];
    const computerModule = async () => ({
      instructions: () => "Your computer: a test desktop.",
      createComputer: () => ({
        tools: async () => [{ name: "screenshot", description: "shot", inputSchema: {} }],
        call: async (name) => {
          calls2.push(name);
          return { content: [{ type: "text", text: `computer ${name}` }] };
        },
        close() {},
      }),
    });
    const local = createMcpServer({ runDir: otherRun, callTool, computerModule, log: SILENT });
    await local.start();
    t.after(() => local.stop());

    const bridge = startBridge({ args: ["--computer"], env: { XDG_RUNTIME_DIR: path.dirname(otherRun) } });
    t.after(() => bridge.close());
    const init = await bridge.rpc("initialize", {});
    assert.match(init.instructions, /Your computer: a test desktop/);
    const names = (await bridge.rpc("tools/list")).tools.map((tool) => tool.name);
    assert.ok(names.includes("screenshot"));
    const shot = await bridge.rpc("tools/call", { name: "screenshot", arguments: {} });
    assert.equal(shot.content[0].text, "computer screenshot");
    assert.deepEqual(calls2, ["screenshot"]);
  });

  await t.test("the same bridge reconnects and replays after a buzz-host restart", async () => {
    const bridge = startBridge();
    t.after(() => bridge.close());
    await bridge.rpc("initialize", {});
    assert.deepEqual(await bridge.rpc("ping"), {});

    await server.stop();
    // The bridge sees the socket EOF immediately; give it a beat to drop it.
    await sleep(300);
    const buffered = bridge.rpc("ping"); // waits for the reconnect, then replays
    server = createMcpServer({ runDir, callTool, log: SILENT });
    await server.start();
    assert.deepEqual(await buffered, {});

    const got = await bridge.rpc("tools/call", { name: "mem_get", arguments: { slug: "again" } });
    assert.match(got.content[0].text, /core of aaaa: again/);
  });

  /** A stand-in buzz-host on <runtime>/buzz-host/mcp.sock that records every
   * line and answers with onLine(message) (undefined = never answer). */
  async function fakeHost(runtime, { onLine = () => undefined, paused = false } = {}) {
    const dir = path.join(runtime, "buzz-host");
    await fs.mkdir(dir, { recursive: true });
    const sockPath = path.join(dir, "mcp.sock");
    await fs.rm(sockPath, { force: true });
    const lines = [];
    const conns = new Set();
    const srv = net.createServer((conn) => {
      conns.add(conn);
      conn.on("close", () => conns.delete(conn));
      conn.on("error", () => {});
      if (paused) {
        conn.pause();
        return;
      }
      readline.createInterface({ input: conn }).on("line", (line) => {
        lines.push(line);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return; // recorded: a test asserts no garbage line arrives
        }
        const result = message.id === undefined ? undefined : onLine(message);
        if (result !== undefined && !conn.destroyed)
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
      });
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    const kill = async () => {
      for (const conn of conns) conn.destroy();
      if (srv.listening) await new Promise((resolve) => srv.close(resolve));
    };
    t.after(kill); // a failed assertion must not leave the host listening
    return { lines, kill };
  }

  async function until(check, what, ms = 5000) {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(20);
    }
  }

  await t.test("calls in flight when buzz-host restarts get an error for their id", async () => {
    const runtime2 = path.join(tmp, "inflight-runtime");
    const answerPing = (message) => (message.method === "ping" ? {} : undefined); // the rest hang
    let host = await fakeHost(runtime2, { onLine: answerPing });
    const bridge = startBridge({ env: { XDG_RUNTIME_DIR: runtime2 } });
    t.after(() => bridge.close());

    const slow = { method: "tools/call", params: { name: "orch_wait", arguments: {} } };
    bridge.send({ id: 7, ...slow });
    bridge.send({ id: "7", ...slow });
    bridge.send({ id: "abc", ...slow });
    bridge.send({ method: "notifications/initialized" }); // no id: nothing to answer
    assert.deepEqual(await bridge.rpc("ping"), {}); // answered: not in flight any more
    await until(() => host.lines.length >= 6, "the host to read every line");
    assert.equal(JSON.parse(host.lines[0])._buzzMcpInit, true);

    await host.kill(); // buzz-host restarts while 7, "7" and "abc" are in flight
    const errors = () => bridge.messages.filter((message) => message.error);
    await until(() => errors().length >= 3, "errors for the lost calls");
    await sleep(300); // anything extra (a duplicate, the handshake) would show up by now
    assert.deepEqual(
      errors().map((message) => message.id),
      [7, "7", "abc"],
    );
    for (const message of errors()) {
      assert.equal(message.jsonrpc, "2.0");
      assert.equal(message.error.code, -32000);
      assert.match(message.error.message, /buzz-host restarted.*retry/);
    }
    assert.equal(bridge.messages.filter((message) => message.id === 1).length, 1); // the ping, once

    // Sent while buzz-host is down: never written, so replayed, not failed.
    bridge.send({ id: 9, method: "ping" });
    await sleep(100);
    host = await fakeHost(runtime2, { onLine: answerPing });
    await until(() => bridge.messages.some((message) => message.id === 9), "the replayed ping");
    assert.deepEqual(bridge.messages.find((message) => message.id === 9).result, {});
    assert.equal(JSON.parse(host.lines[0])._buzzMcpInit, true);
    assert.equal(host.lines.filter((line) => line.includes("_buzzMcpInit")).length, 1);

    // Nothing in flight: a second restart surfaces no errors.
    await host.kill();
    await sleep(300);
    assert.equal(errors().length, 3);
  });

  await t.test("a line cut off mid-write is replayed whole after a restart, not failed", async () => {
    const runtime3 = path.join(tmp, "partial-runtime");
    // This host never reads, so the socket buffer fills partway into a 2 MB line.
    let host = await fakeHost(runtime3, { paused: true });
    const bridge = startBridge({ env: { XDG_RUNTIME_DIR: runtime3 } });
    t.after(() => bridge.close());
    const blob = "x".repeat(2 << 20);
    bridge.send({ id: "big", method: "tools/call", params: { name: "mem_set", arguments: { text: blob } } });
    await sleep(300);
    await host.kill();
    await sleep(100);
    host = await fakeHost(runtime3, { onLine: (message) => ({ size: message.params.arguments.text.length }) });
    await until(() => bridge.messages.some((message) => message.id === "big"), "the replayed big call");
    await sleep(200);
    const answers = bridge.messages.filter((message) => message.id === "big");
    assert.equal(answers.length, 1);
    assert.deepEqual(answers[0].result, { size: blob.length });
    assert.equal(host.lines.length, 2); // a fresh handshake, then the whole line once
    assert.equal(JSON.parse(host.lines[0])._buzzMcpInit, true);
    await host.kill();
  });

  await t.test("a backlog too big to replay is failed, and a cut-off line is skipped", async () => {
    const runtime4 = path.join(tmp, "backlog-runtime");
    let host = await fakeHost(runtime4, { paused: true });
    const bridge = startBridge({ env: { XDG_RUNTIME_DIR: runtime4 } });
    t.after(() => bridge.close());
    const call = (id, text) => ({ id, method: "tools/call", params: { name: "mem_set", arguments: { text } } });
    // 4.5 MB queued behind a host that never reads: more than the bridge's 4 MB
    // replay cap, ending in the head of a line whose tail is still to come.
    bridge.send(call("a", "x".repeat(3.5 * (1 << 20))));
    bridge.send(call("b", "small"));
    const cut = `${JSON.stringify({ jsonrpc: "2.0", ...call("c", "y".repeat(1 << 20)) })}\n`;
    bridge.child.stdin.write(cut.slice(0, 1 << 20));
    await sleep(300);
    await host.kill();
    await sleep(100);
    host = await fakeHost(runtime4, { onLine: () => ({}) });
    await until(() => bridge.messages.filter((message) => message.error).length >= 2, "errors for the backlog");
    bridge.child.stdin.write(cut.slice(1 << 20));
    bridge.send({ id: "d", method: "ping" });
    await until(() => bridge.messages.some((message) => message.id === "d"), "the ping after the backlog");
    await sleep(200);
    assert.deepEqual(
      bridge.messages.filter((message) => message.error).map((message) => message.id),
      ["a", "b"],
    );
    assert.equal(bridge.messages.some((message) => message.id === "c"), false); // never sent whole
    assert.equal(host.lines.length, 2); // the handshake and the ping: no tail of "c"
    assert.equal(JSON.parse(host.lines[0])._buzzMcpInit, true);
    assert.equal(JSON.parse(host.lines[1]).id, "d");
    await host.kill();
  });

  await t.test("stdin EOF exits 0 promptly", async () => {
    const bridge = startBridge();
    await bridge.rpc("initialize", {});
    const started = Date.now();
    assert.equal(await bridge.close(), 0);
    assert.ok(Date.now() - started < 2000);
  });

  await t.test("the bridge's resident memory stays tiny", async () => {
    const bridge = startBridge({ args: ["--attention", "--orchestrate"] });
    t.after(() => bridge.close());
    await bridge.rpc("initialize", {});
    await bridge.rpc("tools/list");
    const kib = await rssKiB(bridge.child.pid);
    t.diagnostic(`buzz-mcp-bridge RSS: ${kib} KiB`);
    assert.ok(kib > 0 && kib < 8 * 1024, `RSS ${kib} KiB`);
  });
});
