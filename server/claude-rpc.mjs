// The `claude.*` RPCs: this computer's one Claude, for the owner's app. What
// it is, installing it, signing it in, its API key, and turning it on or off.
// README "Claude on this computer" lists the answers.
//
// Owner only, twice: auth.mjs ADMIN_ONLY_METHODS refuses guests and delegate
// tokens, and every method checks the session again here. Agents get no tool for
// it (theirs come through mcp.sock). One on the host runner is a program of this
// user, though, and can reach the local port as the owner, for any RPC.
import path from "node:path";
import { assertOwnerSession } from "./auth.mjs";
import { createClaudeInstaller } from "./claude-install.mjs";
import { createClaudeSignIn } from "./claude-signin.mjs";
import { createClaudeStatus } from "./claude-status.mjs";
import { claudeKeyStatus, removeClaudeKey, writeClaudeKey } from "./runner/claude-key.mjs";
import { CLAUDE_OFF_MESSAGE, forgetFailedStart, readClaudeSwitch, writeClaudeSwitch } from "./runner/claude-switch.mjs";

/** `hello.capabilities.claude` for the owner: the version of these methods. */
export const CLAUDE_RPC_VERSION = 1;

/** Off periods kept for timers that came due in them (runner/runtime-timers.mjs). */
const MAX_OFF_PERIODS = 10;
const RUNNING = new Set(["active", "activating", "reloading"]);
const isClaude = (m) => m?.activated === true && m.runtime === "claude";

/**
 * Claude on or off for this computer. Off stops the Claude agents (whoever
 * they belong to) and keeps them from starting; nothing of theirs is deleted.
 * `services` is the plain service manager; `onSwitched` tells the other agents'
 * runners, whose Claude chats and timers stop and go on too.
 */
export function createClaudeSwitch({ env, services, listMetas, onSwitched = async () => {}, log = console } = {}) {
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

  const statusOf = (m) => services.status(m.pubkey).catch(() => "unknown");

  /**
   * Start `agents` and save "on", with those that didn't start: the next "on" or
   * start-up tries them again. They run either way, so a failed save is only logged.
   */
  async function startAndSave(agents, offPeriods) {
    const result = await each(agents, (pubkey) => services.enableAndStart(pubkey));
    const retry = result.failed.map((m) => m.pubkey);
    await save({ enabled: true, offPeriods, ...(retry.length ? { retry } : {}) }).catch((error) => log.error?.(`claude switch: not saved: ${error.message}`));
    return result;
  }

  /** Those of `retry` that still don't run. */
  async function notStarted(retry) {
    const agents = (await claudeAgents()).filter((m) => retry.includes(m.pubkey));
    const states = await Promise.all(agents.map(statusOf));
    return agents.filter((_m, i) => !RUNNING.has(states[i]));
  }

  const switched = () => onSwitched().catch((error) => log.error?.(`claude switch: telling the agents: ${error.message}`));

  return {
    read,
    isOff: async () => (await read()).enabled === false,

    /** Whether this agent must stay down now. */
    async holds(m) {
      return m?.runtime === "claude" && (await read()).enabled === false;
    },

    /**
     * `{ on, agents: [{pubkey, name, runner, running, startFailed?, leftStopped?}] }`. Never chosen: on when there are
     * Claude agents. `leftStopped`: turning Claude on doesn't start it, since it was stopped by hand before.
     */
    async state() {
      const [{ enabled, starting, retry, leftStopped }, claude] = await Promise.all([read(), claudeAgents()]);
      const agents = await Promise.all(
        claude.map(async (m) => {
          const running = RUNNING.has(await statusOf(m));
          return { pubkey: m.pubkey, name: m.name, runner: m.runner || "host", running, ...(!running && retry.includes(m.pubkey) ? { startFailed: true } : {}), ...(!running && (enabled === false || starting) && leftStopped.includes(m.pubkey) ? { leftStopped: true } : {}) };
        }),
      );
      // Started after all: if it is stopped later, that is by hand.
      const started = agents.filter((a) => a.running && retry.includes(a.pubkey)).map((a) => a.pubkey);
      if (started.length) void serialized(() => forgetFailedStart(started, { env: env() })).catch((error) => log.error?.(`claude switch: not saved: ${error.message}`));
      return { on: enabled ?? agents.length > 0, agents };
    },

    set: (enabled) =>
      serialized(async () => {
        const before = await read();
        if (!enabled) {
          const agents = await claudeAgents();
          let { leftStopped } = before;
          // While turning on isn't finished, who was stopped by hand is still what "off" noted.
          if (before.enabled !== false && !before.starting) {
            const states = await Promise.all(agents.map(statusOf));
            // Down because turning on failed for it isn't stopped by hand.
            leftStopped = agents.filter((m, i) => states[i] === "inactive" && !before.retry.includes(m.pubkey)).map((m) => m.pubkey);
          }
          // Saved first: from here on nothing starts them again.
          await save({ enabled: false, leftStopped, offPeriods: before.offPeriods, ...(before.enabled === false ? { changedAt: before.changedAt } : {}) });
          const [{ done, failed }] = await Promise.all([stopRunning(agents, leftStopped), switched()]);
          log.log?.(`claude switch: off, ${done.length} agent(s) stopped`);
          return { on: false, stopped: done, failed };
        }
        if (before.enabled === true && !before.starting) {
          if (!before.retry.length) return { on: true, started: [], failed: [] };
          const { done, failed } = await startAndSave(await notStarted(before.retry), before.offPeriods);
          return { on: true, started: done, failed };
        }
        if (before.enabled === null) {
          await save({ enabled: true });
          return { on: true, started: [], failed: [] };
        }
        const offPeriods = before.enabled ? before.offPeriods : [...before.offPeriods, [before.changedAt ?? new Date(0).toISOString(), new Date().toISOString()]].slice(-MAX_OFF_PERIODS);
        await save({ enabled: true, starting: true, leftStopped: before.leftStopped, offPeriods });
        const wanted = (await claudeAgents()).filter((m) => !before.leftStopped.includes(m.pubkey));
        const [{ done, failed }] = await Promise.all([startAndSave(wanted, offPeriods), switched()]);
        log.log?.(`claude switch: on, ${done.length} agent(s) started`);
        return { on: true, started: done, failed };
      }),

    /** A Claude agent was set up: with no choice made yet, Claude counts as on from now (also when that can't be saved). */
    used: () =>
      serialized(async () => {
        if ((await read()).enabled === null) await save({ enabled: true }).catch((error) => log.error?.(`claude switch: not saved: ${error.message}`));
      }),

    /** At start-up: record an existing setup as on, and finish a switch that a restart cut short. */
    reconcile: () =>
      serialized(async () => {
        const now = await read();
        const agents = await claudeAgents();
        if (now.enabled === null) {
          if (agents.length) await save({ enabled: true });
        } else if (now.enabled === false) {
          const states = await Promise.all(agents.map(statusOf));
          await stopRunning(agents.filter((_m, i) => RUNNING.has(states[i])));
        } else if (now.starting) {
          await startAndSave(agents.filter((m) => !now.leftStopped.includes(m.pubkey)), now.offPeriods);
        } else if (now.retry.length) {
          await startAndSave(await notStarted(now.retry), now.offPeriods);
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
 * @param {(change: {signIn: boolean}) => Promise<void>} [deps.onSignInChanged]  the key changed, or (`signIn`) the owner signed in: running agents take it up
 * @param {() => boolean} [deps.pasteCode]  config `claudePasteCode`
 * @param {() => void} [deps.onChange]    something `claude.status` shows changed
 */
export function createClaudeRpc({ command, env, dataDir, claudeSwitch, onSignInChanged = async () => {}, onChange = () => {}, installer: installerOptions = {}, signIn: signInOptions = {}, pasteCode = () => false, log = console } = {}) {
  const status = createClaudeStatus({ command, env });
  const signInChanged = async (change = { signIn: false }) => {
    status.changed();
    await onSignInChanged(change).catch((error) => log.error?.(`claude: restarting agents: ${error.message}`));
  };
  const installer = createClaudeInstaller({ dir: path.join(dataDir, "claude-install"), env, installed: () => status.installed(), onChange: () => (status.changed(), onChange()), log, ...installerOptions });
  const signIn = createClaudeSignIn({
    dir: path.join(dataDir, "claude-signin"),
    command,
    env,
    pasteCode,
    // Only a clear no is a failure: what else Claude is set up with may hide the login from us, and it isn't what was asked.
    signedIn: async () => (await status.signIn({ refresh: true })).subscription !== false,
    onChange: (event) => {
      if (event === "end" && signIn.status().state === "done") void signInChanged({ signIn: true });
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
      // Without a saved choice nobody is held back, and this computer's other agents need buzz-host up.
      await claudeSwitch.reconcile().catch((error) => log.error?.(`claude switch: start-up: ${error.message}`));
    },
    async close() {
      await Promise.all([installer.cancel(), signIn.cancel()]);
    },
  };
}
