// The `claude.*` RPCs: this computer's one Claude, for the owner's app. What
// it is, installing it, signing it in, its API key, and turning it on or off.
// README "Claude on this computer" lists the answers.
//
// Owner only, twice: auth.mjs ADMIN_ONLY_METHODS refuses guests and delegate
// tokens, and every method checks the session again here. Agents have no way
// to call RPCs at all (their tools come through mcp.sock).
import path from "node:path";
import { assertOwnerSession } from "./auth.mjs";
import { createClaudeInstaller } from "./claude-install.mjs";
import { createClaudeSignIn } from "./claude-signin.mjs";
import { createClaudeStatus } from "./claude-status.mjs";
import { claudeKeyStatus, removeClaudeKey, writeClaudeKey } from "./runner/claude-key.mjs";
import { CLAUDE_OFF_MESSAGE, readClaudeSwitch, writeClaudeSwitch } from "./runner/claude-switch.mjs";

/** `hello.capabilities.claude` for the owner: the version of these methods. */
export const CLAUDE_RPC_VERSION = 1;

const RUNNING = new Set(["active", "activating", "reloading"]);
const isClaude = (m) => m?.activated === true && m.runtime === "claude";

/**
 * Claude on or off for this computer. Off stops the Claude agents (whoever
 * they belong to) and keeps them from starting; nothing of theirs is deleted.
 * `services` is the plain service manager.
 */
export function createClaudeSwitch({ env, services, listMetas, log = console } = {}) {
  let queue = Promise.resolve();
  const serialized = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };
  const read = () => readClaudeSwitch({ env: env() });
  const save = (value) => writeClaudeSwitch({ ...value, changedAt: value.changedAt ?? new Date().toISOString() }, { env: env() });
  const claudeAgents = async () => (await listMetas()).filter(isClaude);

  async function each(agents, act) {
    const done = [];
    const failed = [];
    await Promise.all(
      agents.map(async (m) => {
        try {
          await act(m.pubkey);
          done.push({ pubkey: m.pubkey, name: m.name });
        } catch (error) {
          log.error?.(`claude switch: ${m.pubkey.slice(0, 8)}: ${error.message}`);
          failed.push({ pubkey: m.pubkey, name: m.name });
        }
      }),
    );
    return { done, failed };
  }

  async function stopRunning(agents, leftStopped = []) {
    // One that was stopped by hand stays as it is: agent-run keeps it down.
    return each(agents.filter((m) => !leftStopped.includes(m.pubkey)), (pubkey) => services.disableAndStop(pubkey));
  }

  const startAll = async (leftStopped) =>
    each((await claudeAgents()).filter((m) => !leftStopped.includes(m.pubkey)), (pubkey) => services.enableAndStart(pubkey));

  return {
    read,
    isOff: async () => (await read()).enabled === false,

    /** Whether this agent must stay down now. */
    async holds(m) {
      return m?.runtime === "claude" && (await read()).enabled === false;
    },

    /** `{ on, agents: [{pubkey, name, runner, running}] }`. Never chosen: on when there are Claude agents. */
    async state() {
      const [{ enabled }, agents] = await Promise.all([read(), claudeAgents()]);
      return {
        on: enabled ?? agents.length > 0,
        agents: await Promise.all(
          agents.map(async (m) => ({ pubkey: m.pubkey, name: m.name, runner: m.runner || "host", running: RUNNING.has(await services.status(m.pubkey).catch(() => "unknown")) })),
        ),
      };
    },

    set: (enabled) =>
      serialized(async () => {
        const before = await read();
        if (!enabled) {
          const agents = await claudeAgents();
          let { leftStopped } = before;
          if (before.enabled !== false) {
            const states = await Promise.all(agents.map((m) => services.status(m.pubkey).catch(() => "unknown")));
            leftStopped = agents.filter((_m, i) => states[i] === "inactive").map((m) => m.pubkey);
          }
          // Saved first: from here on nothing starts them again.
          await save({ enabled: false, leftStopped, ...(before.enabled === false ? { changedAt: before.changedAt } : {}) });
          const { done, failed } = await stopRunning(agents, leftStopped);
          log.log?.(`claude switch: off, ${done.length} agent(s) stopped`);
          return { on: false, stopped: done, failed };
        }
        if (before.enabled === true && !before.starting) return { on: true, started: [], failed: [] };
        const wasOff = before.enabled === false || before.starting;
        await save({ enabled: true, ...(wasOff ? { starting: true, leftStopped: before.leftStopped } : {}) });
        const { done, failed } = wasOff ? await startAll(before.leftStopped) : { done: [], failed: [] };
        if (wasOff) await save({ enabled: true });
        log.log?.(`claude switch: on, ${done.length} agent(s) started`);
        return { on: true, started: done, failed };
      }),

    /** A Claude agent was set up: with no choice made yet, Claude counts as on from now. */
    used: () =>
      serialized(async () => {
        if ((await read()).enabled === null) await save({ enabled: true });
      }),

    /** At start-up: record an existing setup as on, and finish a switch that a restart cut short. */
    reconcile: () =>
      serialized(async () => {
        const now = await read();
        const agents = await claudeAgents();
        if (now.enabled === null) {
          if (agents.length) await save({ enabled: true });
        } else if (now.enabled === false) {
          const states = await Promise.all(agents.map((m) => services.status(m.pubkey).catch(() => "unknown")));
          await stopRunning(agents.filter((_m, i) => RUNNING.has(states[i])));
        } else if (now.starting) {
          await startAll(now.leftStopped);
          await save({ enabled: true });
        }
      }),
  };
}

/**
 * @param {object} deps
 * @param {() => string} deps.command     the `claude` the agents start ("" when there is none)
 * @param {() => object} deps.env         the env they start it with
 * @param {string} deps.dataDir           buzz-host's data folder
 * @param {ReturnType<typeof createClaudeSwitch>} deps.claudeSwitch
 * @param {() => Promise<void>} [deps.onSignInChanged]  the credential changed: running agents take it up when idle
 * @param {() => boolean} [deps.pasteCode]  config `claudePasteCode`
 * @param {() => void} [deps.onChange]    something `claude.status` shows changed
 */
export function createClaudeRpc({ command, env, dataDir, claudeSwitch, onSignInChanged = async () => {}, onChange = () => {}, installer: installerOptions = {}, signIn: signInOptions = {}, pasteCode = () => false, log = console } = {}) {
  const status = createClaudeStatus({ command, env });
  const signInChanged = async () => {
    status.changed();
    await onSignInChanged().catch((error) => log.error?.(`claude: restarting agents: ${error.message}`));
  };
  const installer = createClaudeInstaller({ dir: path.join(dataDir, "claude-install"), env, installed: () => status.installed(), onChange: () => (status.changed(), onChange()), log, ...installerOptions });
  const signIn = createClaudeSignIn({
    dir: path.join(dataDir, "claude-signin"),
    command,
    env,
    pasteCode,
    signedIn: async () => (await status.signIn({ refresh: true })).subscription === true,
    onChange: (event) => {
      if (event === "end" && signIn.status().state === "done") void signInChanged();
      onChange();
    },
    log,
    ...signInOptions,
  });

  const methods = {
    async "claude.status"(_config, params) {
      const [installed, login, power] = await Promise.all([status.installed(), status.signIn({ refresh: params?.refresh === true }), claudeSwitch.state()]);
      return { version: CLAUDE_RPC_VERSION, ...power, claude: installed, signIn: login, install: installer.status(), attempt: signIn.status(), pasteCode: pasteCode() };
    },
    async "claude.install.start"() {
      return installer.start();
    },
    async "claude.install.cancel"() {
      return installer.cancel();
    },
    async "claude.signin.start"() {
      return signIn.start();
    },
    async "claude.signin.cancel"() {
      return signIn.cancel();
    },
    async "claude.signin.code"(_config, params) {
      return signIn.code(params?.code);
    },
    // Cheap, for polling while one of them runs.
    async "claude.progress"() {
      return { install: installer.status(), attempt: signIn.status() };
    },
    async "claude.key.set"(_config, params) {
      await writeClaudeKey(params?.key, { env: env() });
      log.log?.("claude: API key saved");
      await signInChanged();
      return { key: await claudeKeyStatus({ env: env() }) };
    },
    async "claude.key.remove"() {
      const removed = await removeClaudeKey({ env: env() });
      if (removed) {
        log.log?.("claude: API key removed");
        await signInChanged();
      }
      return { removed, key: { set: false } };
    },
    async "claude.set"(_config, params) {
      if (typeof params?.enabled !== "boolean") throw new Error("enabled must be true or false");
      return claudeSwitch.set(params.enabled);
    },
  };

  return {
    methods: Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        async (config, params, session) => {
          assertOwnerSession(session, name);
          return method(config, params ?? {}, session);
        },
      ]),
    ),
    /** Throws when Claude is off: for what would start a Claude agent or chat. */
    async assertOn(runtime) {
      if (runtime === "claude" && (await claudeSwitch.isOff())) throw new Error(CLAUDE_OFF_MESSAGE);
    },
    async start() {
      await signIn.sweep();
      await claudeSwitch.reconcile();
    },
    async close() {
      await Promise.all([installer.cancel(), signIn.cancel()]);
    },
  };
}
