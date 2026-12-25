// Native Claude Code driver: the runner's `Driver` over `claude`'s
// stream-json protocol (retires `claude-agent-acp` for native agents). One
// `claude` process per driver session (= per scope). Drivers know nothing
// about Buzz: the runner core hands in cwd, folders, MCP server, system
// prompt and model/effort, and turns `TurnEvent`s into activity frames.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeSession, DEFAULT_HARD_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS } from "./session.mjs";
import { cliFeatures, launchArgs, launchEnv, mcpConfigFor, writeMcpConfigFile } from "./spawn.mjs";
import { catalogModels, normalizeEffort, normalizeModel } from "./protocol.mjs";
import { claudeCredentials } from "../../claude-key.mjs";
import { CLAUDE_OFF_MESSAGE, claudeIsOff } from "../../claude-switch.mjs";

export const CLAUDE_DRIVER_ID = "claude";

/** `claude --version` once per driver, to drop launch flags an old CLI rejects. */
function probeVersion(command, commandArgs, env) {
  return new Promise((resolve) => {
    try {
      execFile(command, [...commandArgs, "--version"], { env, timeout: 15_000 }, (error, stdout) => resolve(error ? "" : String(stdout ?? "").trim()));
    } catch { resolve(""); }
  });
}

/**
 * Whether Claude saved a transcript for `sessionId` (any project folder). A
 * `--resume` of a missing session never answers `initialize` (verified on
 * 2.1.332: it only fails at the first message), so a miss is detected here.
 */
export async function claudeSessionExists(sessionId, env = process.env) {
  if (!/^[0-9a-f-]{8,64}$/i.test(String(sessionId ?? ""))) return false;
  const root = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"), "projects");
  let entries;
  try { entries = await fs.readdir(root, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { await fs.access(path.join(root, entry.name, `${sessionId}.jsonl`)); return true; } catch {}
  }
  return false;
}

/**
 * @param {object} options
 * @param {string} [options.command] the `claude` binary (default `claude` on PATH; `BUZZ_HOST_CLAUDE_BIN` overrides)
 * @param {object} [options.env] base env for the child (the runner's own)
 * @param {object|(() => object)} [options.extraEnv] e.g. git identity GIT_CONFIG_* pairs
 * @param {string|(() => string|Promise<string>)} [options.systemPrompt] appended system prompt (base + instructions)
 * @param {string} [options.version] skip the `--version` probe (tests)
 * @param {(env: object) => Promise<{id?: string, env: object, args: string[]}>} [options.credentials] the stored API key or `claude setup-token` token (read at each spawn; `id` changes with it, and a process started with another one is replaced)
 * @param {(options: {env: object}) => Promise<boolean>} [options.isOff] whether the owner turned Claude off on this computer (asked before each turn)
 */
export function createClaudeDriver({
  env = process.env,
  command = env.BUZZ_HOST_CLAUDE_BIN || "claude",
  commandArgs = [],
  extraEnv = {},
  systemPrompt = "",
  spawnImpl,
  version,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  killGraceMs,
  initTimeoutMs,
  callTimeoutMs,
  sessionExists = (sessionId) => claudeSessionExists(sessionId, env),
  credentials = claudeCredentials,
  isOff = claudeIsOff,
  mcpConfigDir = "",
  log = console,
} = {}) {
  let features;
  const featuresOf = async () => {
    features ??= (version !== undefined ? Promise.resolve(version) : probeVersion(command, commandArgs, env)).then((found) => {
      if (!found) log.warn?.("claude: `claude --version` failed; launching with every flag");
      return cliFeatures(found);
    });
    return features;
  };
  // --mcp-config files: one per spawn of a session with an MCP server list.
  // The first spawn clears what an earlier runner left (one runner per agent).
  let sweptConfigs;
  async function sessionConfigFile(handle, sessionId, mcp) {
    if (!mcpConfigDir) return "";
    sweptConfigs ??= fs.readdir(mcpConfigDir)
      .then((names) => Promise.all(names.filter((name) => /\.json(\.tmp)?$/.test(name)).map((name) => fs.rm(path.join(mcpConfigDir, name), { force: true }))))
      .catch(() => {});
    await sweptConfigs;
    await dropConfigFile(handle);
    try {
      handle.mcpConfigFile = await writeMcpConfigFile(mcpConfigDir, sessionId, mcpConfigFor(mcp));
    } catch (error) {
      // The entries hold no values, so argv JSON is the safe fallback: the session still starts.
      log.warn?.(`claude: can't write the --mcp-config file (${error.message}); passing it on argv`);
      return "";
    }
    if (handle.closed) await dropConfigFile(handle);
    return handle.mcpConfigFile ?? "";
  }
  async function dropConfigFile(handle) {
    const file = handle.mcpConfigFile;
    handle.mcpConfigFile = "";
    if (file) await fs.rm(file, { force: true }).catch(() => {});
  }

  const resolveValue = async (value, ...args) => (typeof value === "function" ? value(...args) : value);
  const notify = (handle, name, info) => {
    try { handle.options?.[name]?.(info); } catch (error) { log.warn?.(`claude: ${name}: ${error.message}`); }
  };

  async function spawnSession(handle, { resume }) {
    const options = handle.options;
    const sessionId = resume ? handle.sessionId : (handle.sessionId || randomUUID());
    const mcp = options.mcp ?? options.mcpServers ?? null;
    const strictMcp = Boolean(options.mcpStrict);
    const mcpConfigFile = strictMcp ? await sessionConfigFile(handle, sessionId, mcp) : "";
    const signIn = await credentials(env);
    const args = [...commandArgs, ...launchArgs({
      model: handle.launchModel,
      effort: handle.launchEffort,
      resume: resume ? sessionId : "",
      sessionId: resume ? "" : sessionId,
      directories: options.additionalDirectories ?? options.directories ?? [],
      mcp,
      mcpConfigFile,
      strictMcp,
      features: await featuresOf(),
      extraArgs: signIn.args,
    })];
    const child = new ClaudeSession({
      command,
      args,
      cwd: options.cwd || undefined,
      env: launchEnv(env, { ...signIn.env, ...(await resolveValue(extraEnv, options)) }),
      spawnImpl,
      sessionId,
      resuming: resume,
      systemPrompt: (await resolveValue(options.systemPrompt ?? systemPrompt, options)) || "",
      launchModel: handle.launchModel,
      launchEffort: handle.launchEffort,
      idleTimeoutMs,
      hardTimeoutMs,
      // A turn Claude starts by itself (a timer fired): the session's owner runs it as a wake turn.
      onAutonomous: (auto) => {
        if (handle.closed) return;
        const hook = handle.options.onAutonomousTurn;
        if (typeof hook === "function") hook({ ...auto, sessionId: handle.sessionId || auto.sessionId });
        else void auto.attach({});
      },
      onTimerInTurn: (fire) => notify(handle, "onTimerInTurn", { ...fire, sessionId: handle.sessionId || sessionId }),
      ...(typeof options.timerGuard === "function" ? { timerGuard: (tool, input) => options.timerGuard(tool, input, { sessionId: handle.sessionId || sessionId }) } : {}),
      ...(killGraceMs !== undefined ? { killGraceMs } : {}),
      ...(initTimeoutMs !== undefined ? { initTimeoutMs } : {}),
      ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
      log,
    });
    await child.start();
    handle.process = child;
    handle.credentialId = signIn.id;
    handle.sessionId = sessionId;
    // The runtime-timer ledger follows which sessions have a live process (Claude restores crons on --resume).
    notify(handle, "onProcessStart", { sessionId, resumed: Boolean(resume) });
    void child.exited.then((info) => notify(handle, "onProcessExit", { sessionId: child.sessionId || sessionId, code: info?.code ?? null, signal: info?.signal ?? null, closing: child.closing === true || handle.closed === true }));
    // A respawn (crash restart, resume-miss) launches with the open-time model/effort: re-apply the picks in force.
    if (handle.pickedModel) await child.setModel(handle.pickedModel);
    if (handle.pickedEffort) await child.setEffort(handle.pickedEffort);
    return child;
  }

  /**
   * Whether the handle's process holds a key, token or login that was removed or replaced since it
   * started. A running `claude` keeps the one it has (2.1.354: also a key whose helper prints another one now).
   */
  async function outdated(handle) {
    return Boolean(handle?.process?.alive) && (await credentials(env)).id !== handle.credentialId;
  }

  /** Start (or restart) a handle's process: resume its session, else a fresh one. A resume miss falls back to fresh. */
  async function ensureProcess(handle) {
    // Off reaches other agents' Claude chats and workers too, from their next turn.
    if (await isOff({ env })) {
      await handle.process?.close().catch(() => {});
      throw new Error(CLAUDE_OFF_MESSAGE);
    }
    if (handle.process?.alive) {
      if (!(await outdated(handle))) return handle.process;
      // A turn Claude started by itself ends first; background work goes with the process, as it would use the old key too.
      if (handle.process.work?.autonomous) await handle.process.work.autonomous.settled;
      else if (handle.process.busy) return handle.process;
      if (handle.process.active) notify(handle, "onWorkStopped");
      await handle.process.close().catch(() => {});
      handle.process = null;
    }
    const previous = handle.process;
    handle.process = null;
    const resume = Boolean(handle.sessionId) && (handle.started || handle.resumeRequested);
    if (previous) {
      handle.restarts++;
      log.warn?.(`claude ${handle.sessionId.slice(0, 8)}: process gone (${previous.exitInfo?.error?.message ?? "exited"}); ${resume ? "restarting with --resume" : "restarting in a new session"}`);
    }
    if (!resume) return spawnSession(handle, { resume: false });
    if (!(await sessionExists(handle.sessionId))) return startFresh(handle);
    try {
      const child = await spawnSession(handle, { resume: true });
      handle.resumed = true;
      return child;
    } catch (error) {
      // A resume Claude cannot load never answers `initialize`: an init timeout on a resume is a miss too.
      if (!error?.resumeMiss && !error?.initTimeout) throw error;
      return startFresh(handle);
    }
  }

  /** Report a resume-miss once (on the turn that hit it), then forget it. */
  function takeResumeMiss(handle) {
    const missed = handle.resumeMiss;
    handle.resumeMiss = false;
    return missed ? { resumeMiss: missed } : {};
  }

  /** A session Claude no longer has: start a new one (logged as resume-miss). */
  function startFresh(handle) {
    log.warn?.(`claude: resume-miss for ${handle.sessionId}; starting a new session`);
    handle.resumeMiss = handle.sessionId;
    handle.resumed = false;
    handle.sessionId = randomUUID();
    handle.started = false;
    handle.resumeRequested = false;
    return spawnSession(handle, { resume: false });
  }

  const driver = {
    id: CLAUDE_DRIVER_ID,
    startsInFolder: true,
    extraDirs: true,
    compactCommand: "compact",
    capabilities: { systemPrompt: true, steer: true, interrupt: true, compact: true, effort: true, resume: true, protocol: "stream-json" },

    /**
     * options: {cwd, additionalDirectories, mcp, systemPrompt, model, effort,
     * resumeSessionId}. Spawns now (the turn follows immediately) so
     * model/effort picks and `get_settings` have a live process.
     */
    async open(options = {}) {
      const handle = {
        id: "",
        sessionId: options.resumeSessionId || "",
        resumeRequested: Boolean(options.resumeSessionId),
        started: false,
        options,
        launchModel: normalizeModel(options.model),
        launchEffort: normalizeEffort(options.effort),
        process: null,
        restarts: 0,
        closed: false,
        resumeMiss: false,
        /** The saved session was resumed (it already holds this chat's earlier turns). */
        resumed: false,
        /** The model/effort last set on the session ("" = its own), re-applied after a respawn. */
        pickedModel: "",
        pickedEffort: "",
      };
      await ensureProcess(handle);
      handle.id = handle.sessionId;
      return handle;
    },

    async prompt(handle, blocks, { onEvent, onResumeMiss, shouldYield, turnId, signal } = {}) {
      if (handle.closed) return { stopReason: "error", error: "Claude session is closed", sessionId: handle.sessionId };
      let child;
      try {
        child = await ensureProcess(handle);
      } catch (error) {
        return { stopReason: "error", error: error.message, sessionId: handle.sessionId };
      }
      handle.id = handle.sessionId;
      const text = (Array.isArray(blocks) ? blocks : [blocks]).filter((block) => block != null && block !== "").join("\n");
      let settled = await child.send(text, { onEvent, shouldYield, turnId, signal });
      // A resume that still misses surfaces as an exit at the first message: run the turn once more in a new session.
      if (settled.resumeMiss && !handle.started) {
        try {
          child = await startFresh(handle);
          // The caller may rebuild the prompt for a new session (it was written for a resumed one).
          const rebuilt = typeof onResumeMiss === "function" ? await Promise.resolve(onResumeMiss()).catch(() => "") : "";
          settled = await child.send(rebuilt || text, { onEvent, shouldYield, turnId, signal });
        } catch (error) {
          return { stopReason: "error", error: error.message, sessionId: handle.sessionId, ...takeResumeMiss(handle) };
        }
      }
      // Stopped before Claude got the message: the session is as it was.
      if (settled.undelivered) return { stopReason: "cancelled", text: "", undelivered: true, sessionId: handle.sessionId, ...takeResumeMiss(handle) };
      // Established: the turn ran, failed inside Claude, or Claude saved a transcript before dying.
      // A first turn that crashed before any of that stays unstarted, so the restart is not a --resume of nothing.
      if (!settled.resumeMiss && (settled.ok || !settled.exited || await sessionExists(handle.sessionId))) handle.started = true;
      handle.id = handle.sessionId;
      return { ...settled, sessionId: handle.sessionId, ...takeResumeMiss(handle) };
    },

    async steer(handle, text) {
      const child = handle?.process;
      if (!child?.alive) return false;
      return child.steer(String(text ?? ""));
    },

    /** End the running turn if only background work holds it open (its message is already answered). */
    yieldTurn(handle) {
      return handle?.process?.yieldTurn() ?? false;
    },

    async interrupt(handle, { turnId } = {}) {
      await handle?.process?.interrupt({ turnId });
    },

    async compact(handle) {
      let child;
      try { child = await ensureProcess(handle); }
      catch (error) { return { compacted: false, stopReason: "error", error: error.message }; }
      if (!handle.started && !handle.resumeRequested) return { compacted: false, stopReason: "error", error: "Nothing to compact yet" };
      return child.compact();
    },

    async setModel(handle, model) {
      const child = handle?.process?.alive ? handle.process : await ensureProcess(handle).catch(() => null);
      const applied = child ? await child.setModel(model) : false;
      if (applied) handle.pickedModel = normalizeModel(model);
      return applied;
    },

    async setEffort(handle, level) {
      const child = handle?.process?.alive ? handle.process : await ensureProcess(handle).catch(() => null);
      const applied = child ? await child.setEffort(level) : false;
      if (applied) handle.pickedEffort = normalizeEffort(level);
      return applied;
    },

    /** The session's own model, concrete when known (`/status` shows what actually runs). */
    async currentModel(handle) {
      const child = handle?.process;
      if (!child) return handle?.launchModel ?? "";
      if (!child.ownModel && child.alive) await child.readOwn().catch(() => {});
      return child.ownModel || child.reportedModel || "";
    },

    /** The session's own effort, used to restore a one-turn pick. */
    async currentEffort(handle) {
      const child = handle?.process;
      if (!child) return handle?.launchEffort ?? "";
      if (!child.ownEffort && child.alive) await child.readOwn().catch(() => {});
      return child.ownEffort || child.effort || "";
    },

    /** Composer/catalog view: model + effort options with alias resolutions shown. */
    async configOptions(handle) {
      const child = handle?.process;
      const models = catalogModels(child?.models ?? []);
      if (!models.length) return [];
      const current = child?.model || child?.ownModel || "default";
      const active = models.find((model) => model.id === current || model.resolvedModel === current) ?? models[0];
      return [
        { id: "model", category: "model", currentValue: active.id, options: models.map((model) => ({ value: model.id, name: model.label, resolvedModel: model.resolvedModel })) },
        { id: "effort", category: "thought_level", currentValue: child?.effort || child?.ownEffort || "", options: active.efforts.map((level) => ({ value: level, name: level })) },
      ];
    },

    outdated,

    /** The owner signed Claude in again: what this session's process holds is the login from before. */
    signInChanged(handle) {
      if (handle?.process) handle.credentialId = null;
    },

    /** True while foreground or non-ambient background work still needs the child. */
    isActive(handle) {
      const child = handle?.process;
      return Boolean(child?.alive && child.active);
    },

    async close(handle) {
      if (!handle) return;
      handle.closed = true;
      handle.closing ??= Promise.resolve(handle.process?.close());
      await handle.closing;
      // The session's --mcp-config file goes with it (a later resume writes a fresh one).
      await dropConfigFile(handle);
    },

    onEvent() {},
  };
  return driver;
}
