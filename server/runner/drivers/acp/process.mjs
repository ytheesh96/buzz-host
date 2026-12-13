// One ACP v1 adapter child (`hermes-acp`, `agy acp`) over stdio JSON-RPC:
// spawn in its own process group, `initialize` (protocolVersion 1 only —
// recent adapters reject buzz-acp's v2-flavoured handshake), a waiter map
// for our requests, answers for the adapter's own requests (with the
// adapter's original id), a stderr ring, and crash failover: when the child
// exits every in-flight request rejects, so every turn settles and the
// runner's `_acp_turn_done` always fires. Ports acp-proxy's ensure_adapter /
// _fail_adapter_exit / pending_adapter_req handling.
import { spawn as nodeSpawn } from "node:child_process";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_INIT_TIMEOUT_MS = 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_KILL_GRACE_MS = 3_000;
/** Bytes of stderr kept for exit messages. */
export const STDERR_LIMIT = 16 * 1024;
/** A protocol line larger than this kills the child (a runaway adapter must not eat the runner's memory). */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** `_acp_turn_done.errorCode` for an adapter that died under a turn (acp-proxy `_fail_adapter_exit`). */
export const EXIT_ERROR_CODE = -32000;
export const METHOD_NOT_FOUND = -32601;
// agy prints this (with a Google OAuth link) on stderr when it is not signed in.
const AUTH_LINK_PREFIX = "Open the following link to authenticate the ACP server:";

export class AcpError extends Error {
  constructor(message, { code = null, data = undefined } = {}) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Human text of a JSON-RPC error: `data.details` (Hermes/claude-agent-acp) beats `message`. */
export function errorText(error) {
  if (!error || typeof error !== "object") return String(error ?? "ACP error");
  const details = error.data && typeof error.data === "object" ? error.data.details ?? error.data.message : undefined;
  return String(details || error.message || "ACP error");
}

/** A stderr line with any sign-in link masked: authorization links must never reach logs. */
export function maskSecrets(line) {
  return String(line ?? "").replace(/https?:\/\/\S+/g, (url) => (/oauth|auth|token|code=/i.test(url) ? "[sign-in link]" : url));
}

export function isAuthLinkLine(line) {
  return String(line ?? "").includes(AUTH_LINK_PREFIX);
}

/**
 * The answer to an adapter-initiated request. `session/request_permission`
 * is allowed (the runner runs adapters with their permission bypass, so this
 * only covers a runtime that asks anyway: never stall a turn on it); every
 * other method gets "method not found" with its original id.
 */
export function answerAdapterRequest(message) {
  const method = String(message?.method ?? "");
  if (method === "session/request_permission") {
    const options = Array.isArray(message.params?.options) ? message.params.options : [];
    const pick = options.find((option) => option?.kind === "allow_always")
      ?? options.find((option) => option?.kind === "allow_once")
      ?? options.find((option) => /^allow/i.test(String(option?.kind ?? option?.optionId ?? "")));
    return pick?.optionId
      ? { result: { outcome: { outcome: "selected", optionId: pick.optionId } } }
      : { result: { outcome: { outcome: "cancelled" } } };
  }
  return { error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method || "(none)"}` } };
}

export class AcpProcess {
  constructor({
    command,
    args = [],
    env = process.env,
    cwd,
    label = "acp",
    spawnImpl = nodeSpawn,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    clientInfo = { name: "buzz-host", version: "1" },
    onNotification = () => {},
    onRequest = null,
    onStderrLine = () => {},
    onExit = () => {},
    // Masks the runtime's own secret values (custom runtimes) in stderr and error text.
    redact = (text) => text,
    log = console,
  } = {}) {
    Object.assign(this, { command, args, env, cwd, label, spawnImpl, initTimeoutMs, requestTimeoutMs, killGraceMs, clientInfo, onNotification, onRequest, onStderrLine, onExit, redact, log });
    this.child = null;
    this.alive = false;
    this.closing = false;
    this.nextId = 0;
    this.waiters = new Map();
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.stderr = "";
    this.exitInfo = null;
    this.initResult = null;
    this.authRequired = false;
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
  }

  /** Spawn and `initialize`. Rejects (and reaps the child) when it exits or fails first. */
  async start() {
    let child;
    try {
      child = this.spawnImpl(this.command, this.args, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (error) {
      throw new AcpError(`${this.label} could not start: ${error.message}`, { code: EXIT_ERROR_CODE });
    }
    this.child = child;
    this.alive = true;
    child.stdout.setEncoding?.("utf8");
    child.stderr.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    child.stderr.on("data", (chunk) => this.onStderr(chunk));
    child.stdin.on("error", (error) => this.log.debug?.(`${this.label} stdin: ${error.message}`));
    child.on("error", (error) => this.onChildExit(null, null, error));
    child.on("exit", (code, signal) => this.onChildExit(code, signal));
    try {
      this.initResult = await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: this.clientInfo,
      }, { timeoutMs: this.initTimeoutMs });
    } catch (error) {
      await this.close();
      throw error instanceof AcpError ? error : new AcpError(`${this.label} did not initialize: ${error.message}`, { code: EXIT_ERROR_CODE });
    }
    return this.initResult;
  }

  get agentCapabilities() { return this.initResult?.agentCapabilities ?? {}; }

  write(message) {
    if (!this.alive || !this.child?.stdin?.writable) throw new AcpError(`${this.label} is not running`, { code: EXIT_ERROR_CODE });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  /** One request; resolves with `result`, rejects with AcpError (adapter error, timeout, or exit). */
  request(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(this.exitError() ?? new AcpError(`${this.label} is not running`, { code: EXIT_ERROR_CODE }));
        return;
      }
      const id = ++this.nextId;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (!this.waiters.delete(id)) return;
        reject(new AcpError(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`, { code: EXIT_ERROR_CODE, data: { timeout: true } }));
      }, timeoutMs) : null;
      timer?.unref?.();
      this.waiters.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { this.write({ id, method, params }); }
      catch (error) { this.waiters.delete(id); clearTimeout(timer); reject(error); }
    });
  }

  notify(method, params = {}) {
    try { this.write({ method, params }); return true; } catch { return false; }
  }

  onStdout(chunk) {
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer) > MAX_LINE_BYTES && !this.stdoutBuffer.includes("\n")) {
      this.stdoutBuffer = "";
      this.log.warn?.(`${this.label}: protocol line over ${MAX_LINE_BYTES} bytes; stopping the adapter`);
      void this.kill();
      return;
    }
    let index;
    while ((index = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.log.debug?.(`${this.label}: non-JSON stdout dropped`); continue; }
      this.dispatch(message);
    }
  }

  dispatch(message) {
    if (!message || typeof message !== "object") return;
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && !message.method) {
      const waiter = this.waiters.get(message.id);
      if (!waiter) return;
      this.waiters.delete(message.id);
      if (message.error) waiter.reject(new AcpError(this.redact(errorText(message.error)), { code: message.error.code ?? null, data: message.error.data }));
      else waiter.resolve(message.result ?? null);
      return;
    }
    if (hasId && message.method) {
      void this.answer(message);
      return;
    }
    if (message.method) {
      try { this.onNotification(message); } catch (error) { this.log.warn?.(`${this.label}: notification handler: ${error.message}`); }
    }
  }

  /** Answer an adapter request with its original id; a handler failure still answers (never a hung turn). */
  async answer(message) {
    let reply;
    try {
      reply = (await this.onRequest?.(message)) ?? answerAdapterRequest(message);
    } catch (error) {
      reply = { error: { code: -32603, message: error.message } };
    }
    try { this.write({ id: message.id, ...reply }); } catch {}
  }

  onStderr(chunk) {
    this.stderrBuffer += chunk;
    let index;
    while ((index = this.stderrBuffer.indexOf("\n")) >= 0) {
      const line = this.stderrBuffer.slice(0, index);
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      // The rest of an over-long line is dropped: a secret cut in two would match redaction in neither half.
      if (this.stderrSkipping) this.stderrSkipping = false;
      else this.noteStderr(line);
    }
    if (this.stderrBuffer.length > STDERR_LIMIT) {
      if (!this.stderrSkipping) this.noteStderr(`${this.stderrBuffer} [...]`);
      this.stderrSkipping = true;
      this.stderrBuffer = "";
    }
  }

  noteStderr(rawLine) {
    if (isAuthLinkLine(rawLine)) this.authRequired = true;
    const line = this.redact(maskSecrets(rawLine));
    this.stderr = `${this.stderr}${line}\n`.slice(-STDERR_LIMIT);
    try { this.onStderrLine(line, { authRequired: isAuthLinkLine(rawLine) }); } catch {}
  }

  lastStderrLine() {
    return this.stderr.trim().split("\n").filter((line) => line.trim()).at(-1) ?? "";
  }

  exitError() {
    return this.exitInfo?.error ?? null;
  }

  onChildExit(code, signal, error) {
    if (this.exitInfo) return;
    this.alive = false;
    if (this.stderrBuffer && !this.stderrSkipping) { this.noteStderr(this.stderrBuffer); this.stderrBuffer = ""; }
    const detail = error ? `could not start: ${error.message}` : `exited unexpectedly (${code ?? signal ?? "unknown"})`;
    const tail = this.lastStderrLine();
    const message = this.closing
      ? `${this.label} adapter stopped`
      : `${this.label} adapter ${detail}${tail && !error ? `: ${tail}` : ""}`;
    const exitError = new AcpError(message, { code: EXIT_ERROR_CODE, data: { exitCode: code, signal, ...(this.authRequired ? { authRequired: true } : {}) } });
    this.exitInfo = { code, signal, error: exitError };
    // Crash failover: fail every in-flight request (prompts settle, `_acp_turn_done` fires).
    const waiters = [...this.waiters.values()];
    this.waiters.clear();
    for (const waiter of waiters) waiter.reject(exitError);
    try { this.onExit(this.exitInfo); } catch (handlerError) { this.log.warn?.(`${this.label}: exit handler: ${handlerError.message}`); }
    this.resolveExit(this.exitInfo);
  }

  signal(sig) {
    const pid = this.child?.pid;
    if (!pid) return;
    // The adapter leads its own process group: its tools and MCP servers get the signal too.
    try { process.kill(-pid, sig); return; } catch {}
    try { this.child.kill(sig); } catch {}
  }

  timer(ms) {
    return new Promise((resolve) => { const handle = setTimeout(() => resolve(false), ms); handle.unref?.(); });
  }

  /** SIGTERM the process group, then SIGKILL. Resolves once reaped. */
  async kill() {
    if (!this.alive) return this.exited;
    this.signal("SIGTERM");
    const reaped = await Promise.race([this.exited.then(() => true), this.timer(this.killGraceMs)]);
    if (!reaped) this.signal("SIGKILL");
    await Promise.race([this.exited, this.timer(this.killGraceMs)]);
    return this.exitInfo;
  }

  /** Graceful: close stdin, then escalate to the process group. Idempotent; safe after a crash. */
  async close() {
    if (!this.child) return null;
    if (!this.alive) return this.exited;
    this.closing = true;
    try { this.child.stdin.end(); } catch {}
    const reaped = await Promise.race([this.exited.then(() => true), this.timer(this.killGraceMs)]);
    if (!reaped) await this.kill();
    return this.exitInfo;
  }
}
