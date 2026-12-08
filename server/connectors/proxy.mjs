#!/usr/bin/env node
// connectors-proxy: how an agent's runtime reaches one of its MCP servers.
//
//   node proxy.mjs --resolved <agentDir>/mcp/servers.resolved.json --server <name> [--failures <dir>]
//
// The runtime (Claude, hermes-acp, agy acp) starts this as a plain stdio MCP
// server. The proxy reads the server's materialized transport from the
// agent's 0600 resolved file, so secret env vars and headers never sit in a
// runtime config file, an ACP request or anyone's argv, and connects
// upstream over stdio, Streamable HTTP or legacy SSE. On the way through it
// enforces the agent's tool policy: tools/list answers carry only allowed
// tools, and a tools/call for any other tool is refused.
//
// A server that can't start never takes the agent down with it: the proxy
// then answers `initialize` itself with no tools, so the runtime's session
// (and Buzz's own `buzz` server) start normally.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openTransport, MCP_PROTOCOL_VERSION } from "./transport.mjs";
import { redactSnippet, secretsOf } from "./redact.mjs";
import { DEFAULT_STARTUP_MS, toolAllowed } from "./mcp-list.mjs";

export const POLICY_ERROR_CODE = -32601;

/** The server entry `id` from a resolved file, or null. */
export function loadResolvedServer(file, id) {
  const fd = fs.openSync(file, "r");
  let text;
  try {
    // Only a file this user owns and no one else can read or write: it names commands to run and holds values.
    const stat = fs.fstatSync(fd);
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) throw new Error(`${path.basename(file)} belongs to another user`);
    if (stat.mode & 0o077) throw new Error(`${path.basename(file)} is open to other users (needs 0600)`);
    text = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${path.basename(file)} isn't valid JSON`); // never the parser's message: it quotes the file
  }
  return (parsed?.servers ?? []).find((server) => server?.id === id) ?? null;
}

/** Filter a tools/list result by policy. */
export function filterToolsResult(result, policy) {
  if (!result || typeof result !== "object" || !Array.isArray(result.tools)) return result;
  return { ...result, tools: result.tools.filter((tool) => toolAllowed(policy, tool?.name)) };
}

/**
 * @param {object} options
 * @param {object|null} options.server  resolved entry {id, transport, toolPolicy, timeouts}
 * @param {(message:object)=>void} options.write  send a message to the runtime
 * @param {(code:number)=>void} [options.exit]
 */
export function createProxy({ server, write, report = () => {}, exit = () => {}, log = (line) => process.stderr.write(`${line}\n`), open = openTransport, transportOptions = {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const policy = server?.toolPolicy;
  const redactList = secretsOf(server?.transport?.env, server?.transport?.headers);
  const say = (text) => log(`[connectors-proxy ${server?.id ?? "?"}] ${redactSnippet(text, redactList)}`);
  const listIds = new Set(); // client tools/list request ids awaiting the upstream answer
  const inflight = new Set(); // all client request ids awaiting upstream
  let upstream = null;
  let degraded = server ? "" : "this MCP server is not configured for this agent";
  let initId = null;
  let initTimer = null;
  let initialized = false;
  let closed = false;

  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const replyError = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });

  function goDegraded(reason) {
    if (degraded) return;
    degraded = reason;
    say(`unavailable: ${reason}`);
    report(redactSnippet(reason, redactList, 300));
    inflight.delete(initId);
    for (const id of inflight) replyError(id, -32000, `MCP server unavailable: ${redactSnippet(reason, redactList, 200)}`);
    inflight.clear();
    listIds.clear();
    if (initId !== null && !initialized) answerInitLocally();
    void upstream?.close?.().catch(() => {});
    upstream = null;
  }

  function answerInitLocally() {
    const id = initId;
    if (id === null || initialized) return;
    initialized = true;
    clearTimer(initTimer);
    reply(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: `${server?.id ?? "mcp-server"} (unavailable)`, version: "0" },
      instructions: `This MCP server couldn't start: ${redactSnippet(degraded, redactList, 300)}`,
    });
  }

  function fromUpstream(message) {
    if (closed) return;
    if (Array.isArray(message)) return message.forEach(fromUpstream); // a batched answer: each item on its own
    if (!message || typeof message !== "object") return;
    if (message.id !== undefined && !message.method) {
      // An answer to a runtime request.
      inflight.delete(message.id);
      if (message.id === initId && !initialized) {
        // A server that refuses initialize (or an HTTP one that can't be reached) degrades like one that can't start.
        if (message.error) return goDegraded(String(message.error.message || `initialize failed (${message.error.code})`));
        initialized = true;
        clearTimer(initTimer);
        report("");
      }
      listIds.delete(message.id);
      // Any answer carrying a tool list is filtered, whatever its id, so an id the server rewrites can't skip the filter.
      if (message.result && Array.isArray(message.result.tools)) return write({ ...message, result: filterToolsResult(message.result, policy) });
    }
    write(message);
  }

  function startUpstream() {
    if (upstream || degraded) return;
    try {
      upstream = open(server.transport, {
        ...transportOptions,
        onMessage: fromUpstream,
        onError: (error) => {
          if (!initialized) goDegraded(error?.message ?? String(error));
          else say(`upstream error: ${error?.message ?? error}`);
        },
        onClose: ({ code, signal, stderr } = {}) => {
          const tail = String(stderr ?? "").trim().split("\n").slice(-4).join("\n");
          const reason = `server exited${code !== null && code !== undefined ? ` (code ${code})` : signal ? ` (${signal})` : ""}${tail ? `: ${tail}` : ""}`;
          if (!initialized) return goDegraded(reason);
          say(reason);
          for (const id of inflight) replyError(id, -32000, "MCP server exited");
          inflight.clear();
          close().then(() => exit(1));
        },
      });
    } catch (error) {
      goDegraded(error.message);
    }
  }

  /** One message from the runtime. */
  function fromClient(message) {
    // A batch goes through item by item, so every tools/call in it meets the filter.
    if (Array.isArray(message)) return message.forEach(fromClient);
    if (closed || !message || typeof message !== "object") return;
    const isRequest = message.method && message.id !== undefined;
    if (isRequest && message.method === "initialize") {
      initId = message.id;
      if (degraded) return answerInitLocally();
      startUpstream();
      if (degraded) return answerInitLocally();
      const startupMs = Number(server.timeouts?.startupMs) || DEFAULT_STARTUP_MS;
      initTimer = setTimer(() => goDegraded(`no answer to initialize within ${startupMs} ms`), startupMs);
      inflight.add(message.id);
      return upstream.send(message);
    }
    if (degraded) {
      if (!isRequest) return; // notifications (initialized, cancelled) need nothing
      if (message.method === "tools/list") return reply(message.id, { tools: [] });
      if (message.method === "ping") return reply(message.id, {});
      return replyError(message.id, -32601, `MCP server unavailable: ${redactSnippet(degraded, redactList, 200)}`);
    }
    if (isRequest && message.method === "tools/call") {
      const name = message.params?.name;
      if (!toolAllowed(policy, name)) {
        return replyError(message.id, POLICY_ERROR_CODE, `Tool "${String(name).slice(0, 80)}" is not enabled for this agent (MCP tool filter)`);
      }
    }
    if (isRequest && message.method === "tools/list") listIds.add(message.id);
    if (isRequest) inflight.add(message.id);
    startUpstream();
    upstream?.send(message);
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearTimer(initTimer);
    await upstream?.close?.().catch(() => {});
  }

  return { fromClient, close, get degraded() { return degraded; } };
}

/**
 * Record (or clear) why this server didn't start, as <dir>/<name>.json (0600),
 * for buzz-host to show. Best effort: a report never stops the proxy.
 */
export function failureReporter(dir, name) {
  if (!dir || !name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) return () => {};
  const file = path.join(dir, `${name}.json`);
  return (reason) => {
    try {
      if (!reason) return fs.rmSync(file, { force: true });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ reason, at: new Date().toISOString(), stage: "start" })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {}
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--resolved") out.resolved = argv[++i];
    else if (argv[i] === "--server") out.server = argv[++i];
    else if (argv[i] === "--failures") out.failures = argv[++i];
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  let server = null;
  let loadError = "";
  try {
    if (!args.resolved || !args.server) throw new Error("usage: proxy.mjs --resolved <file> --server <name> [--failures <dir>]");
    server = loadResolvedServer(args.resolved, args.server);
    if (!server) loadError = `MCP server "${args.server}" is no longer in this agent's list`;
  } catch (error) {
    loadError = error.code === "ENOENT" ? "this agent has no MCP server list" : error.message;
  }
  if (loadError) process.stderr.write(`[connectors-proxy ${args.server ?? "?"}] ${loadError}\n`);
  const proxy = createProxy({
    server,
    report: failureReporter(args.failures, args.server),
    write: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
    exit: (code) => process.exit(code),
  });
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        proxy.fromClient(JSON.parse(line));
      } catch {}
    }
  });
  const stop = () => proxy.close().then(() => process.exit(0));
  process.stdin.on("end", stop);
  // The runtime went away mid-write (EPIPE): stop, which also ends the upstream server's process group.
  process.stdout.on("error", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
