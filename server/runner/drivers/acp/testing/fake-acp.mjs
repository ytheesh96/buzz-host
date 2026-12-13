#!/usr/bin/env node
// Test-only stand-in for an ACP v1 adapter (`hermes-acp`, `agy acp`): a
// scriptable stdio JSON-RPC server. Never shipped (deploy.sh drops
// drivers/*/testing). Behaviour comes from FAKE_ACP_SCRIPT (JSON) and from
// `[[scenario]]` markers in a prompt's text; every message received (plus
// the launch argv/env/cwd) is appended to FAKE_ACP_LOG as JSON lines.
import fs from "node:fs";

const script = (() => { try { return JSON.parse(process.env.FAKE_ACP_SCRIPT || "{}"); } catch { return {}; } })();
const logFile = process.env.FAKE_ACP_LOG || "";
const record = (entry) => { if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

record({
  type: "launch",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    HERMES_HOME: process.env.HERMES_HOME ?? null,
    HERMES_ACP_SKIP_CONFIGURED_MCP: process.env.HERMES_ACP_SKIP_CONFIGURED_MCP ?? null,
    BUZZ_HOST_AGENT: process.env.BUZZ_HOST_AGENT ?? null,
    BUZZ_MANAGED_AGENT: process.env.BUZZ_MANAGED_AGENT ?? null,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT ?? null,
    // Custom-runtime tests: a plain env value and a secret one.
    FAKE_PLAIN: process.env.FAKE_PLAIN ?? null,
    FAKE_SECRET: process.env.FAKE_SECRET ?? null,
  },
});
// A CLI that prints its own secret on stderr (custom runtimes must redact it).
if (script.echoSecret && process.env.FAKE_SECRET) process.stderr.write(`fake-acp: using key ${process.env.FAKE_SECRET}\n`);

let sessionCounter = Number(script.sessionStart ?? 0);
let requestCounter = 0;
const sessions = new Map();
const pendingClient = new Map();
const running = new Map();
const configTemplate = () => JSON.parse(JSON.stringify(script.configOptions ?? []));
const modelsTemplate = () => (script.models ? JSON.parse(JSON.stringify(script.models)) : undefined);

function send(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function update(sessionId, body) { send({ method: "session/update", params: { sessionId, update: body } }); }
function chunk(sessionId, text) { update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function askClient(method, params) {
  const id = `fake-${++requestCounter}`;
  return new Promise((resolve) => {
    pendingClient.set(id, resolve);
    send({ id, method, params });
  });
}

function newSession(cwd, extra = {}) {
  const sessionId = `fake-session-${++sessionCounter}`;
  const state = { sessionId, cwd, configOptions: configTemplate(), models: modelsTemplate(), ...extra };
  sessions.set(sessionId, state);
  return state;
}

function advertiseCommands(sessionId) {
  if (!Array.isArray(script.commands)) return;
  setTimeout(() => update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: script.commands.map((name) => ({ name, description: name })) }), 5);
}

async function prompt(id, params) {
  const { sessionId } = params;
  const text = (params.prompt ?? []).map((block) => block?.text ?? "").join("");
  const scenario = text.match(/\[\[(\w[\w-]*)\]\]/)?.[1] ?? (text.startsWith("/") ? "command" : "default");
  const done = (stopReason, extra = {}) => { running.delete(sessionId); send({ id, result: { stopReason, ...extra } }); };
  running.set(sessionId, { id, done });
  switch (scenario) {
    case "command": {
      const command = text.trim().split(/\s+/)[0].slice(1);
      record({ type: "command", sessionId, command });
      chunk(sessionId, `compacted via /${command}`);
      done("end_turn");
      return;
    }
    case "tool":
      chunk(sessionId, "Let me check.");
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", kind: "execute", status: "pending" });
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      chunk(sessionId, "All done.");
      done("end_turn");
      return;
    case "permission": {
      const answer = await askClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "p1", title: "Write file" },
        options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }, { optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      record({ type: "permission-answer", answer });
      chunk(sessionId, `permission:${answer?.result?.outcome?.optionId ?? answer?.result?.outcome?.outcome}`);
      done("end_turn");
      return;
    }
    case "unknown-request": {
      const answer = await askClient("fs/read_text_file", { sessionId, path: "/etc/hostname" });
      record({ type: "unknown-answer", answer });
      chunk(sessionId, `unknown:${answer?.error?.code}`);
      done("end_turn");
      return;
    }
    case "sleep":
      chunk(sessionId, "napping…");
      await sleep(Number(script.sleepMs ?? 250));
      chunk(sessionId, " awake");
      done("end_turn");
      return;
    case "slow":
      chunk(sessionId, "working…");
      return; // settles on session/cancel
    case "crash":
      chunk(sessionId, "about to die");
      await sleep(5);
      process.exit(3);
      return;
    case "refusal":
      done("refusal");
      return;
    case "quota-stderr":
      process.stderr.write("E1201 agent: Error 429, Message: Resource has been exhausted, Status: RESOURCE_EXHAUSTED [quotaResetDelay:2h30m]\n");
      await sleep(10);
      chunk(sessionId, "I could not reach the model.");
      done("end_turn");
      return;
    case "hermes-limit":
      chunk(sessionId, "API call failed after 3 retries: HTTP 429: rate limit exceeded for model");
      done("end_turn");
      return;
    case "talks-about-429":
      chunk(sessionId, "HTTP 429 means too many requests; back off and retry.");
      done("end_turn");
      return;
    case "rpc-error":
      running.delete(sessionId);
      send({ id, error: { code: -32603, message: "Internal error", data: { details: "Quota exceeded for quota metric 'Generate requests'" } } });
      return;
    case "auth":
      process.stderr.write("Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?code=SECRET123&state=x\n");
      return; // waits for a browser forever
    case "replay":
      chunk(sessionId, "The answer is 42.");
      chunk(sessionId, "> 💭 thinking about it\n\nThe answer is 42.");
      done("end_turn");
      return;
    case "usage":
      chunk(sessionId, "counted");
      done("end_turn", { usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedReadTokens: 100 } });
      return;
    case "late-update":
      chunk(sessionId, "first");
      done("end_turn");
      setTimeout(() => chunk(sessionId, "LATE"), 5);
      return;
    default:
      chunk(sessionId, "hello ");
      chunk(sessionId, "world");
      done("end_turn");
  }
}

function handle(message) {
  record({ type: "in", message });
  if (message.id !== undefined && !message.method) {
    const resolve = pendingClient.get(message.id);
    pendingClient.delete(message.id);
    resolve?.(message);
    return;
  }
  const { id, method, params = {} } = message;
  switch (method) {
    case "initialize":
      if (script.initError) { send({ id, error: { code: -32603, message: script.initError } }); return; }
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: script.loadSession !== false, ...(script.agentCapabilities ?? {}) }, authMethods: script.authMethods ?? [], ...(script.agentInfo ? { agentInfo: script.agentInfo } : {}) } });
      return;
    case "session/new": {
      if (script.newError) { send({ id, error: { code: -32000, message: "Authentication required", data: { details: script.newError } } }); return; }
      if (script.newErrorSecret && process.env.FAKE_SECRET) { send({ id, error: { code: -32603, message: `bad key ${process.env.FAKE_SECRET}` } }); return; }
      const state = newSession(params.cwd);
      record({ type: "session/new", sessionId: state.sessionId, cwd: params.cwd, additionalDirectories: params.additionalDirectories ?? null, mcpServers: params.mcpServers });
      send({ id, result: { sessionId: state.sessionId, ...(state.configOptions.length ? { configOptions: state.configOptions } : {}), ...(state.models ? { models: state.models } : {}) } });
      advertiseCommands(state.sessionId);
      return;
    }
    case "session/load": {
      if (script.loadMissing || !String(params.sessionId ?? "").startsWith("fake-session-")) { send({ id, result: null }); return; }
      const state = sessions.get(params.sessionId) ?? { sessionId: params.sessionId, cwd: params.cwd, configOptions: configTemplate(), models: modelsTemplate() };
      sessions.set(params.sessionId, state);
      chunk(params.sessionId, "REPLAYED HISTORY");
      send({ id, result: { ...(state.configOptions.length ? { configOptions: state.configOptions } : {}), ...(state.models ? { models: state.models } : {}) } });
      advertiseCommands(params.sessionId);
      return;
    }
    case "session/prompt":
      void prompt(id, params);
      return;
    case "session/cancel": {
      const turn = running.get(params.sessionId);
      if (turn && !script.ignoreCancel) turn.done("cancelled");
      return;
    }
    case "session/set_config_option": {
      const state = sessions.get(params.sessionId);
      const option = state?.configOptions.find((o) => o.id === params.configId);
      if (!option) { send({ id, error: { code: -32602, message: "unknown option" } }); return; }
      option.currentValue = params.value;
      send({ id, result: { configOptions: state.configOptions } });
      return;
    }
    case "session/set_model": {
      const state = sessions.get(params.sessionId);
      if (!state?.models) { send({ id, error: { code: -32601, message: "Method not found" } }); return; }
      state.models.currentModelId = params.modelId;
      send({ id, result: {} });
      return;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  buffer += data;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (error) { process.stderr.write(`fake-acp: ${error.message}\n`); }
  }
});
process.stdin.on("end", () => process.exit(0));
