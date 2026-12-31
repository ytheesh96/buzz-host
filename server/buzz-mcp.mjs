#!/usr/bin/env node
// The agent's Buzz tools as an MCP server named "buzz", as Buzz's own (stdio,
// newline-delimited JSON-RPC), started by the agent's runtime for each session
// through BUZZ_ACP_MCP_COMMAND: Buzz's memory tools (memory.mjs) always, and
// its Attention tools (attention-core.mjs) while the owner has Attention on,
// and the computer tools for the agent's own desktop (desktop/computer.mjs)
// while the owner has given it one.
// Each call goes to buzz-host on $XDG_RUNTIME_DIR/buzz-host/attention.sock,
// which owns the agent's records and key. mem_set's `path` is read here, in
// the session's folder, as Buzz reads it in the agent's workspace.
//
//   buzz-mcp.mjs <agent-pubkey> [--attention] [--computer] [--orchestrate]   (buzz-host writes a per-agent wrapper)

import { createConnection } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { ATTENTION_TOOLS } from "./attention-core.mjs";
import { MEMORY_TOOLS, readSessionFile } from "./memory.mjs";
import { ORCHESTRATOR_TOOLS } from "./orchestrator.mjs";
import { PLUGIN_TOOLS } from "./plugin-tools-list.mjs";
import { sessionPlugins } from "./plugin-tools-on.mjs";
import { isWorkspaceTool, WORKSPACE_TOOLS } from "./sidebar-workspaces.mjs";

const pubkey = process.argv[2] ?? process.env.BUZZHOST_AGENT ?? "";
const withAttention = process.argv.includes("--attention");
const withComputer = process.argv.includes("--computer");
// Worker Solo chats set BUZZHOST_NO_ORCHESTRATE=1 via the runner so even an
// orchestrator delegating to itself has zero orch_* tools (MAX_DEPTH = 1).
const withOrchestrate =
  process.argv.includes("--orchestrate") && process.env.BUZZHOST_NO_ORCHESTRATE !== "1";
if (!/^[0-9a-f]{64}$/.test(pubkey)) {
  process.stderr.write("buzz-mcp: usage: buzz-mcp.mjs <agent-pubkey> [--attention] [--computer] [--orchestrate]\n");
  process.exit(2);
}
const TOOLS = [
  ...MEMORY_TOOLS,
  ...WORKSPACE_TOOLS,
  ...PLUGIN_TOOLS,
  ...(withAttention ? ATTENTION_TOOLS : []),
  ...(withOrchestrate ? ORCHESTRATOR_TOOLS : []),
];
// Loaded only for agents with a desktop: everyone else never imports it.
const computerModule = withComputer ? await import("./desktop/computer.mjs") : null;
const computer = computerModule?.createComputer(pubkey);
let computerNames = new Set();
async function computerTools() {
  if (!computer) return [];
  const own = new Set(TOOLS.map((t) => t.name));
  const list = (await computer.tools()).filter((t) => !own.has(t.name));
  computerNames = new Set(list.map((t) => t.name));
  return list;
}

/** mem_set's `path`: a file inside this session's folder, sent as its text.
 *  orch_* tools: attach the session's chat key (from the runner's BUZZHOST_CHAT)
 *  and working directory so buzz-host can enforce owner-initiated chat checks,
 *  scope tasks to the conversation, and default the worker workspace. */
async function prepareArgs(name, args) {
  if ((name === "mem_set" || name === "doc_set") && typeof args.path === "string" && args.path) {
    if (name === "doc_set" && args.text !== undefined) throw new Error("Give exactly one of text or path.");
    const { path: wanted, ...rest } = args;
    return { ...rest, text: await readSessionFile(process.cwd(), wanted) };
  }
  if (isWorkspaceTool(name)) return { ...args, chat: process.env.BUZZHOST_CHAT || "" };
  if (name.startsWith("orch_")) {
    const out = { ...args, cwd: process.cwd() };
    if (name !== "orch_list") out.chat = process.env.BUZZHOST_CHAT || "";
    return out;
  }
  return args;
}
const runDir = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "buzz-host");
const SOCKET = path.join(runDir, "attention.sock");
const CALL_TIMEOUT_MS = 60_000;
const ORCH_WAIT_DEFAULT_MS = 120_000;
const ORCH_WAIT_MAX_MS = 600_000;

function timeoutFor(name, args) {
  if (name !== "orch_wait") return CALL_TIMEOUT_MS;
  const parsed = Number(args?.timeoutMs);
  const requested = Number.isFinite(parsed) ? parsed : ORCH_WAIT_DEFAULT_MS;
  return Math.min(Math.max(requested, 1_000), ORCH_WAIT_MAX_MS) + 15_000;
}

function call(name, args, timeoutMs, signal) {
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
      finish(reject, new Error("buzz-host did not answer"));
    }, timeoutMs);
    // Hanging up tells buzz-host to stop the call.
    signal?.addEventListener("abort", () => {
      sock.destroy();
      finish(reject, new Error("The call was stopped."));
    }, { once: true });
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify({ pubkey, name, args, chat: process.env.BUZZHOST_CHAT || "", runtime: process.env.BUZZHOST_RUNTIME || "", cwd: process.cwd() })}\n`));
    sock.on("data", (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      sock.end();
      try {
        const reply = JSON.parse(buf.slice(0, i));
        if (reply.error) finish(reject, new Error(reply.error));
        else finish(resolve, reply.result);
      } catch (error) {
        finish(reject, error);
      }
    });
    sock.on("error", (error) => {
      finish(
        reject,
        error.code === "ENOENT" || error.code === "ECONNREFUSED"
          ? new Error("buzz-host is not running on this host")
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
    case "initialize":
      return {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "buzz", version: "1.0.0" },
        instructions: [
          "Your memory: core, injected into your context, and cold mem/ entries you read on demand. Your owner sees it in your Memory tab in Buzz.",
          ...(withAttention
            ? [
                "Your Attention: Interests you are responsible for, event watches that wake you when a matching message arrives, and timers that wake you on a schedule.",
              ]
            : []),
          ...(computerModule ? [computerModule.instructions(pubkey)] : []),
          ...(withOrchestrate
            ? [
                "Orchestration: you can delegate tasks to real Solo-chat workers on other runtimes (claude, hermes, antigravity, or a custom runtime listed in orch_capabilities) with orch_capabilities, orch_delegate, orch_wait, orch_status, orch_list, orch_steer, and orch_cancel. Workers see no history from this chat, so write each orch_delegate prompt as a self-contained brief and put background (decisions, constraints, findings so far) in its optional context field. Each delegated task opens a real Solo chat that links back to the owner's message here. The owner's app already shows delegation lines in this chat that open each worker's Solo chat, so don't paste the worker chat's buzz://message link into your messages. Don't post in or @mention a worker in its Solo chat yourself: it is already started, and the orchestrator returns its reply to you. Use orch_steer for follow-ups, also to go on with a finished task: a worker's result can be a question, and orch_steer brings it your owner's answer.",
              ]
            : []),
        ].join("\n"),
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: [
          ...(await plugins.list(TOOLS)),
          // A desktop that cannot start must not take memory and Attention down with it.
          ...(await computerTools().catch((error) => {
            process.stderr.write(`buzz-mcp: computer tools unavailable: ${error.message}\n`);
            return [];
          })),
        ],
      };
    case "tools/call": {
      const name = params?.name;
      if (computer && (computerNames.has(name) || !TOOLS.some((t) => t.name === name))) {
        if (!computerNames.size) await computerTools().catch(() => {});
        if (computerNames.has(name)) return computer.call(name, params?.arguments ?? {});
      }
      try {
        if (!TOOLS.some((t) => t.name === name)) throw new Error(`No tool ${name}`);
        const prepared = await prepareArgs(name, params?.arguments ?? {});
        const text = await call(name, prepared, timeoutFor(name, prepared), signal);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { content: [{ type: "text", text: String(error.message ?? error) }], isError: true };
      }
    }
    default:
      if (id === undefined) return undefined; // a notification
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const plugins = sessionPlugins({
  ask: (name, args, { signal, timeoutMs = CALL_TIMEOUT_MS }) => call(name, args, timeoutMs, signal),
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
lines.on("close", () => {
  computer?.close();
  process.exit(0);
});
