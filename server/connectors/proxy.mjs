#!/usr/bin/env node
// connectors-proxy: how an agent's runtime reaches one connector.
//
//   node proxy.mjs --resolved <agentDir>/connectors.resolved.json --server <id>
//
// The runtime (Claude, hermes-acp, agy acp) starts this as a plain stdio MCP
// server. The proxy reads the connector's materialized transport from the
// agent's 0600 resolved file, so secret env vars and headers never sit in a
// runtime config file, an ACP request or anyone's argv, and connects
// upstream over stdio, Streamable HTTP or legacy SSE. On the way through it
// enforces the agent's tool policy: tools/list answers carry only allowed
// tools, and a tools/call for any other tool is refused.
//
// A connector that can't start never takes the agent down with it: the proxy
// then answers `initialize` itself with no tools, so the runtime's session
// (and Buzz's own `buzz` server) start normally.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { openTransport, MCP_PROTOCOL_VERSION } from "./transport.mjs";
import { redactSnippet, secretsOf } from "./redact.mjs";
import { DEFAULT_STARTUP_MS, toolAllowed } from "./store.mjs";

export const POLICY_ERROR_CODE = -32601;

/** The server entry `id` from a resolved file, or null. */
export function loadResolvedServer(file, id) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  return (parsed?.servers ?? []).find((server) => server?.id === id) ?? null;
}

/** Filter a tools/list result by policy. */
export function filterToolsResult(result, policy) {
  if (!result || !Array.isArray(result.tools)) return result;
  return { ...result, tools: result.tools.filter((tool) => toolAllowed(policy, tool?.name)) };
}

/**
 * @param {object} options
 * @param {object|null} options.server  resolved entry {id, transport, toolPolicy, timeouts}
 * @param {(message:object)=>void} options.write  send a message to the runtime
 * @param {(code:number)=>void} [options.exit]
 */
export function createProxy({ server, write, exit = () => {}, log = (line) => process.stderr.write(`${line}\n`), open = openTransport, transportOptions = {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const policy = server?.toolPolicy;
  const redactList = secretsOf(server?.transport?.env, server?.transport?.headers);
  const say = (text) => log(`[connectors-proxy ${server?.id ?? "?"}] ${redactSnippet(text, redactList)}`);
  const listIds = new Set(); // client tools/list request ids awaiting the upstream answer
  const inflight = new Set(); // all client request ids awaiting upstream
  let upstream = null;
  let degraded = server ? "" : "connector is not configured for this agent";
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
    for (const id of inflight) if (id !== initId) replyError(id, -32000, `Connector unavailable: ${redactSnippet(reason, redactList, 200)}`);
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
      serverInfo: { name: `${server?.id ?? "connector"} (unavailable)`, version: "0" },
      instructions: `This connector couldn't start: ${redactSnippet(degraded, redactList, 300)}`,
    });
  }

  function fromUpstream(message) {
    if (closed) return;
    if (message?.id !== undefined && !message.method) {
      // An answer to a runtime request.
      inflight.delete(message.id);
      if (message.id === initId && !initialized) {
        initialized = true;
        clearTimer(initTimer);
      }
      if (listIds.has(message.id)) {
        listIds.delete(message.id);
        if (message.result) return write({ ...message, result: filterToolsResult(message.result, policy) });
      }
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
          for (const id of inflight) replyError(id, -32000, "Connector exited");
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
      return replyError(message.id, -32601, `Connector unavailable: ${redactSnippet(degraded, redactList, 200)}`);
    }
    if (isRequest && message.method === "tools/call") {
      const name = message.params?.name;
      if (!toolAllowed(policy, name)) {
        return replyError(message.id, POLICY_ERROR_CODE, `Tool "${String(name).slice(0, 80)}" is not enabled for this agent (Connectors tool policy)`);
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

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--resolved") out.resolved = argv[++i];
    else if (argv[i] === "--server") out.server = argv[++i];
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  let server = null;
  let loadError = "";
  try {
    if (!args.resolved || !args.server) throw new Error("usage: proxy.mjs --resolved <file> --server <id>");
    server = loadResolvedServer(args.resolved, args.server);
    if (!server) loadError = `connector "${args.server}" is no longer assigned to this agent`;
  } catch (error) {
    loadError = error.code === "ENOENT" ? "this agent has no connectors file" : error.message;
  }
  if (loadError) process.stderr.write(`[connectors-proxy ${args.server ?? "?"}] ${loadError}\n`);
  const proxy = createProxy({
    server,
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
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
