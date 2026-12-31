#!/usr/bin/env node
// Sandboxed Buzz MCP server (stdio JSON-RPC) running inside a Docker container.
//
// Connects ONLY to the agent's host-scoped Unix socket (/run/buzz-sandbox/mcp.sock),
// which pins the agent's pubkey server-side and allows only Memory tools (+ Attention
// tools if enabled). With BUZZ_SANDBOX_COMPUTER=1 it also lists and forwards
// the computer tools of the agent's own desktop, which runs in a separate
// sidecar container (never on the host's displays). It also lists the orch_*
// tools the bridge returns (none unless the owner turned Orchestrator on),
// except in a delegated worker chat (BUZZHOST_NO_ORCHESTRATE=1, MAX_DEPTH = 1).
// It asks the bridge rather than reading a container env flag, because some
// runtimes don't pass their env on to MCP servers; the bridge re-checks the
// setting on every call.

import { createConnection } from "node:net";
import readline from "node:readline";
import { ATTENTION_TOOLS } from "../attention-core.mjs";
import { MEMORY_TOOLS, readSessionFile } from "../memory.mjs";
import { PLUGIN_TOOLS } from "../plugin-tools-list.mjs";
import { sessionPlugins } from "../plugin-tools-on.mjs";

const SOCKET = process.env.BUZZ_HOST_MCP_SOCK || "/run/buzz-sandbox/mcp.sock";
const withAttention = process.env.BUZZ_SANDBOX_ATTENTION === "1";
const TOOLS = [...MEMORY_TOOLS, ...PLUGIN_TOOLS, ...(withAttention ? ATTENTION_TOOLS : [])];
const withComputer = process.env.BUZZ_SANDBOX_COMPUTER === "1";
const withOrchestrate = process.env.BUZZHOST_NO_ORCHESTRATE !== "1";
const CALL_TIMEOUT_MS = 60_000;
// Same budget rules as buzz-mcp.mjs: orch_wait may wait as long as it asked.
const ORCH_WAIT_DEFAULT_MS = 120_000;
const ORCH_WAIT_MAX_MS = 600_000;
function callTimeoutFor(name, args) {
  if (name !== "orch_wait") return CALL_TIMEOUT_MS;
  const parsed = Number(args?.timeoutMs);
  const requested = Number.isFinite(parsed) ? parsed : ORCH_WAIT_DEFAULT_MS;
  return Math.min(Math.max(requested, 1_000), ORCH_WAIT_MAX_MS) + 15_000;
}
const ORCHESTRATE_GUIDE =
  "Orchestration: you can delegate tasks to real Solo-chat workers, on yourself or on your owner's other sandboxed agents on this machine, with orch_capabilities, orch_delegate, orch_wait, orch_status, orch_list, orch_steer, and orch_cancel. orch_capabilities lists the agents and runtimes you can use. Workers see no history from this chat, so write each orch_delegate prompt as a self-contained brief and put background (decisions, constraints, findings so far) in its optional context field. Each worker works in its own /workspace. Each delegated task opens a real Solo chat that links back to the owner's message here. The owner's app already shows delegation lines in this chat that open each worker's Solo chat, so don't paste the worker chat's buzz://message link into your messages. Don't post in or @mention a worker in its Solo chat yourself: it is already started, and the orchestrator returns its reply to you. Use orch_steer for follow-ups, also to go on with a finished task: a worker's result can be a question, and orch_steer brings it your owner's answer.";
let orchTools = null; // [{name, description, inputSchema}] once listed
// The desktop starts on first use (up to a minute), and a computer call may
// itself take up to two minutes (desktop/computer.mjs).
const COMPUTER_TIMEOUT_MS = 200_000;
let computer = null; // { tools, instructions } once listed

async function prepareArgs(name, args) {
  if ((name === "mem_set" || name === "doc_set") && typeof args.path === "string" && args.path) {
    if (name === "doc_set" && args.text !== undefined) throw new Error("Give exactly one of text or path.");
    const { path: wanted, ...rest } = args;
    return { ...rest, text: await readSessionFile("/workspace", wanted) };
  }
  if (name.startsWith("orch_")) {
    // The chat key lets buzz-host check the chat is owner-initiated and scope
    // tasks to it. Workers always run in their own /workspace.
    const { cwd: _cwd, workspace: _ws, ...rest } = args;
    return name === "orch_list" ? rest : { ...rest, chat: process.env.BUZZHOST_CHAT || "" };
  }
  return args;
}

function call(name, args, signal) {
  return bridgeRequest({ name, args }, callTimeoutFor(name, args), signal).then((reply) => reply.result);
}

async function orchestratorTools() {
  if (!withOrchestrate) return [];
  orchTools ??= await bridgeRequest({ op: "orch.tools" }).then((reply) => reply.result?.tools ?? []);
  return orchTools;
}

async function computerTools() {
  if (!withComputer) return null;
  computer ??= await bridgeRequest({ op: "computer.tools" }, COMPUTER_TIMEOUT_MS).then((reply) => reply.result);
  return computer;
}

function bridgeRequest(payload, timeoutMs = CALL_TIMEOUT_MS, signal) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(SOCKET);
    let buf = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      sock.destroy();
      finish(reject, new Error("buzz-host sandbox MCP bridge did not answer"));
    }, timeoutMs);
    // Hanging up tells buzz-host to stop the call.
    signal?.addEventListener("abort", () => {
      sock.destroy();
      finish(reject, new Error("The call was stopped."));
    }, { once: true });
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on("data", (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      sock.end();
      try {
        const reply = JSON.parse(buf.slice(0, i));
        if (reply.error) finish(reject, new Error(reply.error));
        else finish(resolve, reply);
      } catch (error) {
        finish(reject, error);
      }
    });
    sock.on("error", (error) => {
      finish(
        reject,
        error.code === "ENOENT" || error.code === "ECONNREFUSED"
          ? new Error("buzz-host sandbox MCP bridge is not available")
          : error,
      );
    });
    sock.on("close", () => {
      finish(reject, new Error("buzz-host closed the connection before answering"));
    });
  });
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle(request, signal) {
  const { id, method, params } = request;
  switch (method) {
    case "initialize": {
      const desk = await computerTools().catch(() => null);
      return {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "buzz", version: "1.0.0" },
        instructions: [
          "Your memory: core, injected into your context, and cold mem/ entries you read on demand.",
          ...(withAttention
            ? [
                "Your Attention: Interests you are responsible for, event watches that wake you when a matching message arrives, and timers that wake you on a schedule.",
              ]
            : []),
          ...(desk?.instructions ? [desk.instructions] : []),
          ...((await orchestratorTools().catch(() => [])).length ? [ORCHESTRATE_GUIDE] : []),
        ].join("\n"),
      };
    }
    case "ping":
      return {};
    case "tools/list": {
      const own = await plugins.list(TOOLS);
      const ownNames = new Set(TOOLS.map((t) => t.name));
      const orch = (await orchestratorTools().catch(() => [])).filter((t) => !ownNames.has(t.name));
      for (const t of orch) ownNames.add(t.name);
      const desk = await computerTools().catch(() => null);
      return { tools: [...own, ...orch, ...(desk?.tools ?? []).filter((t) => !ownNames.has(t.name))] };
    }
    case "tools/call": {
      const name = params?.name;
      try {
        const isOrch = (await orchestratorTools().catch(() => [])).some((t) => t.name === name);
        if (!isOrch && !TOOLS.some((t) => t.name === name)) {
          const desk = await computerTools().catch(() => null);
          if (!desk?.tools?.some((t) => t.name === name)) throw new Error(`No tool ${name}`);
          const reply = await bridgeRequest(
            { name, args: params?.arguments ?? {}, chat: process.env.BUZZHOST_CHAT || "" },
            COMPUTER_TIMEOUT_MS,
          );
          return reply.computer;
        }
        const prepared = await prepareArgs(name, params?.arguments ?? {});
        const text = await call(name, prepared, signal);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { content: [{ type: "text", text: String(error.message ?? error) }], isError: true };
      }
    }
    default:
      if (id === undefined) return undefined;
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const plugins = sessionPlugins({
  ask: (name, args, { signal, timeoutMs }) => bridgeRequest({ name, args }, timeoutMs, signal).then((reply) => reply.result),
  changed: () => send({ method: "notifications/tools/list_changed" }),
  signal: new AbortController().signal, // for as long as this process runs
});
const running = new Map(); // request id -> AbortController
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (request.method === "notifications/cancelled") return running.get(request.params?.requestId)?.abort();
  const stop = new AbortController();
  if (request.id !== undefined) running.set(request.id, stop);
  try {
    const result = await handle(request, stop.signal);
    if (request.id !== undefined && result !== undefined) send({ id: request.id, result });
  } catch (error) {
    if (request.id !== undefined)
      send({ id: request.id, error: { code: error.code ?? -32603, message: String(error.message ?? error) } });
  } finally {
    if (running.get(request.id) === stop) running.delete(request.id);
  }
});
lines.on("close", () => process.exit(0));
