// Client-side MCP transports for buzz-host (probe and connectors-proxy):
// stdio (newline-delimited JSON-RPC to a child process), Streamable HTTP and
// legacy HTTP+SSE. Message level only: `send(message)` and an `onMessage`
// callback; request/response matching lives in the caller.
//
// stdio children run in their own process group (detached), so close() and
// timeouts kill the whole tree (npx + its node child), never just the head.
import { spawn } from "node:child_process";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const STDERR_KEEP = 8192;

/** Env for a stdio connector: the host's PATH/HOME/locale basics plus its own env. Nothing else leaks in. */
export function childEnv(base = process.env, extra = {}) {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];
  const env = {};
  for (const key of keep) if (base[key] !== undefined) env[key] = base[key];
  return { ...env, ...extra };
}

function killGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

/** Splits a byte stream into lines; calls `onLine` per complete line. Enforces `maxBytes` per line. */
function lineReader(onLine, onOverflow, maxBytes) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    if (buffer.length > maxBytes && !buffer.includes("\n")) {
      buffer = "";
      onOverflow();
      return;
    }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
    }
  };
}

/**
 * spec: {type:"stdio", command, args, env, cwd}. env is the connector's own
 * (already materialized) env; it is merged over a minimal base env.
 */
export function openStdio(spec, { onMessage, onError, onClose, baseEnv = process.env, cwd, maxBytes = DEFAULT_MAX_BYTES, spawnImpl = spawn, killGraceMs = 1500 } = {}) {
  let stderr = "";
  let closed = false;
  let child;
  try {
    child = spawnImpl(spec.command, spec.args ?? [], {
      cwd: spec.cwd || cwd || undefined,
      env: childEnv(baseEnv, spec.env ?? {}),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      shell: false,
    });
  } catch (error) {
    queueMicrotask(() => onError?.(error));
    return { send() {}, close: async () => {}, stderr: () => "", pid: null };
  }
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", lineReader((line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // servers sometimes log to stdout; skip non-JSON lines
    }
    onMessage?.(message);
  }, () => onError?.(new Error(`connector sent a message over ${maxBytes} bytes`)), maxBytes));
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_KEEP);
  });
  child.on("error", (error) => {
    if (!closed) onError?.(error.code === "ENOENT" ? new Error(`command not found: ${spec.command}`) : error);
  });
  child.stdin.on("error", () => {});
  child.on("exit", (code, signal) => {
    if (!closed) onClose?.({ code, signal, stderr });
    closed = true;
  });
  return {
    pid: child.pid,
    stderr: () => stderr,
    send(message) {
      if (closed || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      if (closed && child.exitCode !== null) return;
      closed = true;
      try {
        child.stdin.end();
      } catch {}
      killGroup(child, "SIGTERM");
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(() => {
          killGroup(child, "SIGKILL");
          resolve();
        }, killGraceMs);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          // The head is gone; anything left in its group goes too.
          killGroup(child, "SIGKILL");
          resolve();
        });
      });
    },
  };
}

/** Parses an SSE byte stream into {event, data} records. */
export async function* sseEvents(body, { maxBytes = DEFAULT_MAX_BYTES, signal } = {}) {
  const decoder = new TextDecoder();
  let buffer = "";
  let total = 0;
  let event = "message";
  let data = [];
  for await (const chunk of body) {
    if (signal?.aborted) return;
    total += chunk.length;
    if (total > maxBytes) throw new Error(`response over ${maxBytes} bytes`);
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.search(/\r?\n/)) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + (buffer[index] === "\r" ? 2 : 1));
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith(":")) {
        // comment / keep-alive
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value || "message";
        else if (field === "data") data.push(value);
      }
    }
  }
  if (data.length) yield { event, data: data.join("\n") };
}

function parseMessages(text) {
  const value = JSON.parse(text);
  return Array.isArray(value) ? value : [value];
}

function httpError(status, statusText) {
  const error = new Error(`HTTP ${status}${statusText ? ` ${statusText}` : ""}`);
  error.status = status;
  return error;
}

/** A JSON-RPC error answer for a request the transport couldn't deliver. */
function failRequest(message, error, onMessage) {
  if (message && message.id !== undefined && message.method) {
    onMessage?.({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error.message, data: error.status ? { status: error.status } : undefined } });
  }
}

/**
 * Streamable HTTP (MCP 2025-03-26+): each client message is POSTed; the answer
 * is JSON or an SSE stream. Mcp-Session-Id from initialize is echoed back.
 */
export function openHttp(spec, { onMessage, onError, fetchImpl = fetch, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  let sessionId = "";
  let protocolVersion = "";
  let closed = false;
  const controllers = new Set();
  const headersFor = () => ({
    ...spec.headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
  });
  async function post(message) {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const response = await fetchImpl(spec.url, { method: "POST", headers: headersFor(), body: JSON.stringify(message), signal: controller.signal, redirect: "error" });
      const sid = response.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      if (!response.ok) {
        await response.body?.cancel?.().catch?.(() => {});
        throw httpError(response.status, response.statusText);
      }
      if (response.status === 202 || !response.body) return;
      const type = response.headers.get("content-type") ?? "";
      if (type.includes("text/event-stream")) {
        for await (const record of sseEvents(response.body, { maxBytes, signal: controller.signal })) {
          if (record.event !== "message" || !record.data) continue;
          for (const item of parseMessages(record.data)) {
            if (message.method === "initialize" && item.id === message.id && item.result?.protocolVersion) protocolVersion = item.result.protocolVersion;
            onMessage?.(item);
          }
        }
      } else {
        const text = await readCapped(response, maxBytes);
        if (!text.trim()) return;
        for (const item of parseMessages(text)) {
          if (message.method === "initialize" && item.id === message.id && item.result?.protocolVersion) protocolVersion = item.result.protocolVersion;
          onMessage?.(item);
        }
      }
    } catch (error) {
      if (closed) return;
      failRequest(message, error, onMessage);
      onError?.(error);
    } finally {
      controllers.delete(controller);
    }
  }
  return {
    send(message) {
      if (!closed) void post(message);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of controllers) controller.abort();
      if (sessionId) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        await fetchImpl(spec.url, { method: "DELETE", headers: { ...spec.headers, "mcp-session-id": sessionId }, signal: controller.signal }).catch(() => {});
        clearTimeout(timer);
      }
    },
  };
}

async function readCapped(response, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`response over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Legacy HTTP+SSE (MCP 2024-11-05): GET opens the event stream, whose first
 * `endpoint` event names the URL to POST client messages to; answers arrive
 * on the stream.
 */
export function openSse(spec, { onMessage, onError, onClose, fetchImpl = fetch, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const controller = new AbortController();
  let closed = false;
  let resolveEndpoint;
  let rejectEndpoint;
  const endpoint = new Promise((resolve, reject) => {
    resolveEndpoint = resolve;
    rejectEndpoint = reject;
  });
  endpoint.catch(() => {});
  (async () => {
    try {
      const response = await fetchImpl(spec.url, { method: "GET", headers: { ...spec.headers, accept: "text/event-stream" }, signal: controller.signal, redirect: "error" });
      if (!response.ok) throw httpError(response.status, response.statusText);
      for await (const record of sseEvents(response.body, { maxBytes: Number.MAX_SAFE_INTEGER, signal: controller.signal })) {
        if (record.event === "endpoint") {
          const target = new URL(record.data.trim(), spec.url);
          if (target.origin !== new URL(spec.url).origin) throw new Error("SSE endpoint is on another origin");
          resolveEndpoint(target.toString());
        } else if (record.event === "message" && record.data) {
          if (record.data.length > maxBytes) throw new Error(`message over ${maxBytes} bytes`);
          for (const item of parseMessages(record.data)) onMessage?.(item);
        }
      }
      if (!closed) onClose?.({});
    } catch (error) {
      rejectEndpoint(error);
      if (!closed) onError?.(error);
    }
  })();
  return {
    send(message) {
      if (closed) return;
      void (async () => {
        try {
          const url = await endpoint;
          const response = await fetchImpl(url, { method: "POST", headers: { ...spec.headers, "content-type": "application/json" }, body: JSON.stringify(message), signal: controller.signal, redirect: "error" });
          await response.body?.cancel?.().catch?.(() => {});
          if (!response.ok) throw httpError(response.status, response.statusText);
        } catch (error) {
          if (closed) return;
          failRequest(message, error, onMessage);
          onError?.(error);
        }
      })();
    },
    async close() {
      closed = true;
      controller.abort();
    },
  };
}

/** Open the transport `spec` names (already materialized: plaintext env/headers). */
export function openTransport(spec, handlers = {}) {
  if (spec.type === "stdio") return openStdio(spec, handlers);
  if (spec.type === "http") return openHttp(spec, handlers);
  if (spec.type === "sse") return openSse(spec, handlers);
  throw new Error(`unknown transport ${spec.type}`);
}
