// connectors.test: connect to an MCP server the way an agent would, run the
// handshake (initialize → notifications/initialized → tools/list, following
// pagination) and report what it offers: tool names, count, schema bytes and
// latency, before and after the tool policy. Bounded by a timeout and a byte
// cap; a stdio server's whole process group is killed afterwards. Errors are
// redacted against the connector's own secrets before they leave this module.
import { DEFAULT_MAX_BYTES, MCP_PROTOCOL_VERSION, openTransport } from "./transport.mjs";
import { redactSnippet, secretsOf } from "./redact.mjs";
import { DEFAULT_STARTUP_MS, MAX_STARTUP_MS, toolAllowed } from "./mcp-list.mjs";

export const DESCRIPTION_MAX = 240;
export const WARN_TOOL_COUNT = 20;
export const WARN_SCHEMA_BYTES = 25 * 1024;
export const SLOW_MS = 5000;
const MAX_PAGES = 20;

/** Bytes a tool costs the model's context: its full definition as JSON. */
export const schemaBytes = (tool) => Buffer.byteLength(JSON.stringify(tool ?? {}), "utf8");

/** Budget warnings for a tool set (shown in the UI). */
export function budgetWarnings(toolCount, totalSchemaBytes, { runtime } = {}) {
  const warnings = [];
  const kb = (totalSchemaBytes / 1024).toFixed(1);
  if (toolCount > WARN_TOOL_COUNT) warnings.push(`${toolCount} tools: consider an allow list (Hermes and Antigravity load every tool into each turn)`);
  if (totalSchemaBytes > WARN_SCHEMA_BYTES)
    warnings.push(`~${kb} KB of tool schema${runtime === "antigravity" ? ": Antigravity's MCP schema budget is tight" : ""}; consider an allow list`);
  return warnings;
}

/** Summarize a raw tools/list result under a policy. */
export function summarizeTools(rawTools, policy) {
  const all = (Array.isArray(rawTools) ? rawTools : []).filter((tool) => tool && typeof tool.name === "string");
  const shown = all.map((tool) => ({
    name: tool.name,
    description: String(tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_MAX),
    schemaBytes: schemaBytes(tool),
    allowed: toolAllowed(policy, tool.name),
  }));
  const allowed = shown.filter((tool) => tool.allowed);
  return {
    tools: shown,
    rawToolCount: shown.length,
    toolCount: allowed.length,
    rawSchemaBytes: shown.reduce((sum, tool) => sum + tool.schemaBytes, 0),
    totalSchemaBytes: allowed.reduce((sum, tool) => sum + tool.schemaBytes, 0),
  };
}

function statusFor(error) {
  if (error?.status === 401 || error?.status === 403) return "auth_expired";
  return "failed";
}

/**
 * Probe one materialized transport. Never throws: failures are a `failed` /
 * `auth_expired` record with a redacted error.
 *
 * @param {object} spec materialized transport (plaintext env/headers)
 * @param {object} options {serverId, pubkey, toolPolicy, timeoutMs, secrets (extra redaction), runtime, clock, transportOptions}
 */
export async function probeServer(spec, {
  serverId = "",
  pubkey,
  toolPolicy,
  timeoutMs = DEFAULT_STARTUP_MS,
  secrets = [],
  runtime,
  clock = Date.now,
  maxBytes = DEFAULT_MAX_BYTES,
  open = openTransport,
  transportOptions = {},
} = {}) {
  const limit = Math.min(Math.max(Number(timeoutMs) || DEFAULT_STARTUP_MS, 500), MAX_STARTUP_MS);
  const redactList = secretsOf(secrets, spec.env, spec.headers);
  const started = clock();
  const pending = new Map();
  let nextId = 1;
  let transport;
  let received = 0;
  let fatal = null;
  let rejectAll = () => {};
  const failure = new Promise((_, reject) => {
    rejectAll = reject;
  });
  failure.catch(() => {});

  const onMessage = (message) => {
    received += Buffer.byteLength(JSON.stringify(message));
    if (received > maxBytes) {
      fatal = new Error(`server sent over ${maxBytes} bytes`);
      rejectAll(fatal);
      return;
    }
    if (message?.id !== undefined && pending.has(message.id) && !message.method) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message || `error ${message.error.code}`);
        if (message.error.data?.status) error.status = message.error.data.status;
        reject(error);
      } else resolve(message.result);
    } else if (message?.method && message.id !== undefined) {
      // A server→client request (roots/list, sampling…): a probe has none to offer.
      transport?.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported by the buzz-host probe" } });
    }
  };
  const request = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    transport.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    return Promise.race([promise, failure]);
  };

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`timed out after ${limit} ms`), { timeout: true })), limit);
  });
  const base = { serverId, ...(pubkey ? { agentPubkey: pubkey } : {}), probedAt: new Date(started).toISOString() };
  try {
    const run = (async () => {
      transport = open(spec, {
        ...transportOptions,
        onMessage,
        onError: (error) => {
          fatal ??= error;
          rejectAll(error);
        },
        onClose: ({ code, signal, stderr } = {}) => {
          const tail = String(stderr ?? "").trim().split("\n").slice(-6).join("\n");
          const error = new Error(`server exited${code !== undefined && code !== null ? ` (code ${code})` : signal ? ` (${signal})` : ""}${tail ? `: ${tail}` : ""}`);
          fatal ??= error;
          rejectAll(error);
        },
      });
      const init = await request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "buzz-host-connectors", version: "1" },
      });
      transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const tools = [];
      let cursor;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await request("tools/list", cursor ? { cursor } : undefined);
        tools.push(...(Array.isArray(result?.tools) ? result.tools : []));
        cursor = result?.nextCursor;
        if (!cursor) break;
      }
      return { init, tools };
    })();
    const { init, tools } = await Promise.race([run, timeout]);
    const latencyMs = clock() - started;
    const summary = summarizeTools(tools, toolPolicy);
    const warnings = budgetWarnings(summary.toolCount, summary.totalSchemaBytes, { runtime });
    if (latencyMs > SLOW_MS) warnings.push(`slow to start (${(latencyMs / 1000).toFixed(1)} s)`);
    return {
      ...base,
      status: warnings.length ? "degraded" : "ready",
      latencyMs,
      protocolVersion: init?.protocolVersion,
      serverInfo: init?.serverInfo ? { name: String(init.serverInfo.name ?? ""), ...(init.serverInfo.version ? { version: String(init.serverInfo.version) } : {}) } : undefined,
      ...summary,
      warnings,
    };
  } catch (error) {
    const stderr = typeof transport?.stderr === "function" ? transport.stderr() : "";
    const detail = error?.timeout && stderr.trim() ? `${error.message}; stderr: ${stderr.trim().split("\n").slice(-4).join("\n")}` : error?.message ?? String(error);
    return {
      ...base,
      status: statusFor(error),
      latencyMs: clock() - started,
      tools: [],
      rawToolCount: 0,
      toolCount: 0,
      rawSchemaBytes: 0,
      totalSchemaBytes: 0,
      warnings: [],
      error: redactSnippet(detail, redactList),
    };
  } finally {
    clearTimeout(timer);
    await transport?.close?.().catch(() => {});
  }
}
