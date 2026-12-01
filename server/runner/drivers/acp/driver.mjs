// Native ACP v1 driver for Hermes (`hermes`, `hermes:<profile>`) and
// Antigravity (`antigravity`): the runner's `Driver` (drivers/driver.mjs)
// over one adapter process per target, with one ACP session per scope.
// Drivers know nothing about Buzz: the runner hands in cwd, folders, the MCP
// server and the prompt text, and turns TurnEvents into activity frames.
//
// Steering: neither adapter folds a second `session/prompt` into a running
// turn safely (hermes-acp queues or redirects it and answers `end_turn` at
// once with its own chunk on the same session; `/steer` does the same), so
// `capabilities.steer` is false and the runner queues mid-turn messages for
// the next turn instead of losing them (docs/runner-notes.md).
import { existsSync } from "node:fs";
import { AcpError, AcpProcess, EXIT_ERROR_CODE } from "./process.mjs";
import { AcpSession, DEFAULT_CANCEL_GRACE_MS, DEFAULT_HARD_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, isQuotaLine } from "./session.mjs";
import { ensureHermesProfile, parseTarget, resolveTarget, targetEnv } from "./targets.mjs";

/** Never forwarded to an MCP server's env (acp-proxy MCP_SECRET_ENV: argv/env lists are readable via /proc). */
export const MCP_SECRET_ENV = Object.freeze(new Set(["BUZZ_PRIVATE_KEY"]));
/** Config/command updates kept for a session id the driver has not registered yet (a response and its follow-ups can share a read). */
const EARLY_UPDATE_CAP = 64;
const EARLY_KINDS = new Set(["config_option_update", "available_commands_update", "current_model_update", "usage_update"]);

/** `{name, command, env}` (or a list) → ACP stdio `mcpServers`, secrets scrubbed. */
export function mcpServersFor(mcp) {
  const servers = (Array.isArray(mcp) ? mcp : mcp ? [mcp] : []).filter((server) => server?.command);
  return servers.map((server) => ({
    name: String(server.name || "buzz"),
    command: String(server.command),
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: (Array.isArray(server.env)
      ? server.env.map((entry) => ({ name: String(entry?.name ?? ""), value: String(entry?.value ?? "") }))
      : Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value: String(value ?? "") })))
      .filter((entry) => entry.name && !MCP_SECRET_ENV.has(entry.name)),
  }));
}

/**
 * @param {object} options
 * @param {string} options.target "hermes" | "hermes:<profile>" | "antigravity"
 * @param {object} [options.env] the runner's env (child env base, target resolution)
 * @param {object|(() => object)} [options.extraEnv] e.g. git identity GIT_CONFIG_* pairs
 */
export function createAcpDriver({
  target,
  env = process.env,
  extraEnv = {},
  resolve = resolveTarget,
  ensureProfile = ensureHermesProfile,
  spawnImpl,
  initTimeoutMs,
  requestTimeoutMs,
  killGraceMs,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
  sessionTimeoutMs,
  clock = Date.now,
  log = console,
} = {}) {
  const parsed = parseTarget(String(target ?? ""));
  if (!parsed || !["hermes", "antigravity"].includes(parsed.runtime)) throw new TypeError(`not an ACP runtime target: ${target}`);
  const shape = resolve(parsed.target, { env });
  let proc = null;
  let starting = null;
  let profileReady = false;
  const sessions = new Map();
  const early = new Map();

  function register(session) {
    sessions.set(session.sessionId, session);
    const pending = early.get(session.sessionId);
    early.delete(session.sessionId);
    for (const update of pending ?? []) session.handleUpdate(update);
  }

  function onNotification(child, message) {
    if (message.method !== "session/update") return;
    const sessionId = message.params?.sessionId;
    const update = message.params?.update;
    if (!sessionId || !update) return;
    const session = sessions.get(sessionId);
    if (session && session.process === child) { session.handleUpdate(update); return; }
    if (!EARLY_KINDS.has(update.sessionUpdate)) return;
    const list = early.get(sessionId) ?? [];
    list.push(update);
    early.set(sessionId, list.slice(-8));
    while (early.size > EARLY_UPDATE_CAP) early.delete(early.keys().next().value);
  }

  function liveSessions(child) {
    return [...sessions.values()].filter((session) => session.process === child);
  }

  function onStderrLine(child, line, { authRequired }) {
    // A quota notice on agy's stderr belongs to whichever turn is running on that process.
    if (isQuotaLine(line)) for (const session of liveSessions(child)) session.turn?.harnessLines.push(line);
    if (!authRequired) return;
    // Auth blip: agy lost its sign-in and waits for a browser. Fail its turns now (never the link
    // itself) and restart it on the next turn, which recovers once the owner signs in again.
    log.warn?.(`${shape.title}: not signed in (the adapter asked for a sign-in); stopping it until the next turn`);
    const error = new AcpError(`${shape.title} is not signed in on this server`, { code: EXIT_ERROR_CODE, data: { authRequired: true } });
    child.retired = true;
    if (proc === child) proc = null;
    for (const session of liveSessions(child)) session.failTurn(error);
    void child.kill();
  }

  /** A process that can take requests: running, and not retired after an auth blip. */
  function usable(child) {
    return Boolean(child?.alive && !child.retired);
  }

  function onExit(child, info) {
    if (proc === child) proc = null;
    for (const session of liveSessions(child)) session.failTurn(info.error);
  }

  async function ensureProcess(cwd) {
    if (usable(proc)) return proc;
    starting ??= (async () => {
      const spec = resolve(parsed.target, { env });
      if (!spec.available) throw new AcpError(spec.reason ?? `${spec.title} is not available here`, { code: EXIT_ERROR_CODE, data: { unavailable: true } });
      if (spec.runtime === "hermes" && !profileReady) {
        await ensureProfile(spec.profile, { env, log });
        profileReady = true;
      }
      const extras = typeof extraEnv === "function" ? extraEnv() : extraEnv;
      const child = new AcpProcess({
        command: spec.command,
        args: spec.args,
        env: targetEnv(env, { ...(extras ?? {}), ...(spec.env ?? {}) }),
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
        label: spec.title,
        spawnImpl,
        ...(initTimeoutMs !== undefined ? { initTimeoutMs } : {}),
        ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
        ...(killGraceMs !== undefined ? { killGraceMs } : {}),
        log,
      });
      child.onNotification = (message) => onNotification(child, message);
      child.onStderrLine = (line, info) => onStderrLine(child, line, info);
      child.onExit = (info) => onExit(child, info);
      await child.start();
      proc = child;
      return child;
    })().finally(() => { starting = null; });
    return starting;
  }

  function sessionCwd(options) {
    // Hermes keys the agent's identity on the session cwd (its gateway plugin): always the agent's own folder.
    return shape.startsInFolder ? (options.cwd || options.agentWorkspace || "") : (options.agentWorkspace || options.cwd || "");
  }

  /** Re-open a session whose process died (crash, auth blip, idle restart): load it back, else start anew. */
  async function reattach(session) {
    const child = await ensureProcess(session.spawnCwd);
    sessions.delete(session.sessionId);
    const previous = session.sessionId;
    session.resumed = false;
    session.resumeMiss = "";
    await session.open(child, { resumeSessionId: previous });
    register(session);
    return session;
  }

  function closeProcessIfIdle() {
    if (sessions.size || !proc) return;
    const child = proc;
    proc = null;
    void child.close();
  }

  const driver = {
    id: parsed.target,
    runtime: parsed.runtime,
    profile: parsed.profile,
    startsInFolder: shape.startsInFolder,
    extraDirs: shape.extraDirs,
    compactCommand: shape.compactDefault,
    // systemPrompt: neither adapter takes one on session/new, so the runner sends the standing
    // context (<base>, <agent-instructions>) in a new session's first prompt, as buzz-acp does.
    capabilities: { systemPrompt: false, steer: false, interrupt: true, compact: true, effort: true, resume: true, protocol: "acp" },

    /** options: {cwd, agentWorkspace, additionalDirectories, mcp, resumeSessionId}. */
    async open(options = {}) {
      const cwd = sessionCwd(options);
      const session = new AcpSession({
        runtime: parsed.runtime,
        target: shape.title,
        cwd,
        additionalDirectories: shape.extraDirs ? [...new Set((options.additionalDirectories ?? []).filter((dir) => dir && dir !== cwd))] : [],
        mcpServers: mcpServersFor(options.mcp ?? options.mcpServers),
        idleTimeoutMs,
        hardTimeoutMs,
        cancelGraceMs,
        ...(sessionTimeoutMs !== undefined ? { sessionTimeoutMs } : {}),
        clock,
        log,
      });
      session.spawnCwd = options.agentWorkspace || cwd;
      const child = await ensureProcess(session.spawnCwd);
      await session.open(child, { resumeSessionId: options.resumeSessionId || "" });
      register(session);
      return session;
    },

    async prompt(session, blocks, { onEvent } = {}) {
      if (!session || session.closed) return { stopReason: "error", error: `${shape.title} session is closed`, sessionId: session?.sessionId ?? "" };
      if (!usable(session.process)) {
        try { await reattach(session); }
        catch (error) {
          return { stopReason: "error", error: error.message, errorCode: error.code ?? EXIT_ERROR_CODE, sessionId: session.sessionId, ...(error.data?.authRequired ? { authFailed: true } : {}) };
        }
      }
      const text = (Array.isArray(blocks) ? blocks : [blocks]).filter((block) => block != null && block !== "").join("\n");
      const result = await session.prompt(text, { onEvent });
      const missed = session.resumeMiss;
      session.resumeMiss = "";
      return { ...result, sessionId: session.sessionId, ...(missed ? { resumeMiss: missed } : {}) };
    },

    /** Mid-turn steering is not safe on these adapters: the runner queues the message instead. */
    async steer() { return false; },

    async interrupt(session) {
      session?.cancel?.();
    },

    async compact(session) {
      if (!session || session.closed) return { compacted: false, stopReason: "error", error: "No session here yet" };
      if (!usable(session.process)) {
        try { await reattach(session); }
        catch (error) { return { compacted: false, stopReason: "error", error: error.message }; }
      }
      return session.compact(shape.compactDefault);
    },

    /** "" / "default" puts the session back on its own model (the one it opened with). */
    async setModel(session, model) {
      const value = !model || model === "default" ? session?.ownModel : String(model);
      if (!session || !value) return false;
      return session.setOption("model", value);
    },

    async setEffort(session, level) {
      const value = !level || level === "default" ? session?.ownEffort : String(level);
      if (!session || !value) return false;
      return session.setOption("effort", value);
    },

    async currentModel(session) { return session?.activeModel?.() ?? ""; },
    async currentEffort(session) { return session?.activeEffort?.() ?? ""; },
    async configOptions(session) { return session?.options?.() ?? []; },

    /** The compact command this session would run (advertised, else the runtime default). */
    compactCommandFor(session) { return session?.compactCommand?.(shape.compactDefault) ?? shape.compactDefault; },

    isActive(session) { return Boolean(session?.busy); },

    /** Forget a scope's session; the adapter exits once no scope uses it (lazy pool). */
    async close(session) {
      if (!session) return;
      if (session.busy) session.cancel();
      session.closed = true;
      if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId);
      closeProcessIfIdle();
    },

    /** Runner shutdown: stop the adapter process. */
    async shutdown() {
      for (const session of sessions.values()) session.closed = true;
      sessions.clear();
      const child = proc ?? (starting ? await starting.catch(() => null) : null);
      proc = null;
      await child?.close?.();
    },

    /** Test/diagnostic view. */
    get process() { return proc; },
    get sessionCount() { return sessions.size; },

    onEvent() {},
  };
  return driver;
}
