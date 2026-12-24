import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadConfig } from "./config.mjs";
import { createSchedulerDenials } from "./scheduler-denials.mjs";
import { gitEnv, loadIdentity } from "./identity.mjs";
import { CHAT_KINDS, RelayClient } from "./relay/client.mjs";
import { ChannelDirectory } from "./relay/channels.mjs";
import { choiceReaction, choiceTurnEvent, classify, hostsSoloChat, isOrchNudge, KIND_EDIT, KIND_REACTION, MENTION_KINDS, turnRoute } from "./intake/admission.mjs";
import { createSiblingResolver } from "./intake/siblings.mjs";
import { createAgentGuard } from "./intake/agent-guard.mjs";
import { eventChannelId, scopeFor, threadRoot } from "./intake/scope.mjs";
import { EventQueue } from "./intake/queue.mjs";
import { BEAT_MS, Inbox, LOOK_BACK_MS } from "./intake/inbox.mjs";
import { missedNote, planMissed, readMissed, RESTART_NOTE } from "./intake/missed.mjs";
import { formatPrompt, formatSteerMessage, formatTimestamp, bech32Npub } from "./prompt/format.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { CLAUDE_DRIVER_ID, createClaudeDriver } from "./drivers/claude/driver.mjs";
import { createAcpDriver } from "./drivers/acp/driver.mjs";
import { ACP_RUNTIMES, formatTarget, hermesProfiles, parseTarget, resolveTarget, runnableRuntimes, runtimeTitle } from "./drivers/acp/targets.mjs";
import { appendMiniAppsNote, appendReplyFallbackNote, appendSessionModel, framedSystemPrompt, loadBasePrompt, loadInstructions, miniAppsOn } from "./prompt/system.mjs";
import { nativeDriverMode, runtimeProblem } from "./drivers/registry.mjs";
import { createUnsupportedDriver } from "./drivers/unsupported.mjs";
import { createTurnNotes } from "./prompt/notes.mjs";
import { SessionPool, adoptedPromptText, lostWakeupPrompt } from "./session/pool.mjs";
import { RuntimeTimers, guestTimerDenial } from "./runtime-timers.mjs";
import { memoryCheckFrom } from "./session/memory.mjs";
import { createActivityPublisher, observerControlFilter } from "./activity/frames.mjs";
import { createUsagePublisher } from "./activity/usage.mjs";
import { serveControl } from "./session/control.mjs";
import { WakeScanner } from "./session/wake.mjs";
import { commandOf, runCommand } from "./session/commands.mjs";
import { applyTurnPicks, picksOf } from "./session/picks.mjs";
import { latestSessionFor, readChatSettings, readSessionChats, setChatSetting, wantedFor } from "./session/chat-settings.mjs";
import { chatTarget, effectiveTarget, fetchHistoryRows, handoffNoteBody, historyLines, rollbackSwitch, switchChatRuntime, takeChatHandoff } from "./session/runtimes.mjs";
import { createReplyFallback } from "./session/fallback.mjs";
import { createWorkspaceProvider } from "./session/workspace.mjs";
import { readWorkspace } from "../workspace.mjs";
import { prepareSessionMcp } from "../connectors/resolve.mjs";
import { CONTINUE_PROMPT, RecoveryCoordinator, targetSpec } from "./recovery/coordinator.mjs";
import { classifyTurnLimit } from "./recovery/limits.mjs";
import { buildRecoveryNote } from "./recovery/handoff.mjs";

const runFile = promisify(execFile);
const MCP_SECRET_ENV = new Set(["BUZZ_PRIVATE_KEY"]);
/** sysexits EX_CONFIG: buzz-agent@.service's RestartPreventExitStatus. Fatal config/identity errors only. */
export const EXIT_CONFIG = 78;
/** Any other startup failure (relay outage, auth hiccup): systemd restarts it. */
export const EXIT_TRANSIENT = 1;
const CONTEXT_QUERY_TIMEOUT_MS = 5_000;
/** How long a pick waits to read the message it picks from. */
const CHOICE_OFFER_TIMEOUT_MS = 5_000;
/** Offer+person pairs remembered for pick dedupe (oldest forgotten first). */
const MAX_ADMITTED_PICKS = 4_096;
/** Waits before re-asking for the agent's channels when startup's kind:39002 query fails. */
export const STARTUP_MEMBERSHIP_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000]);
/** Waits before asking again for the messages sent while the agent was off; then every 5 minutes. */
export const MISSED_RETRY_DELAYS_MS = Object.freeze([5_000, 20_000, 60_000, 300_000]);

/** Map a pool turn result to a wake result outcome (ok | cancelled | timeout | error). */
export function wakeOutcome(result = {}) {
  const stop = result.stopReason;
  if (stop === "end_turn") return { outcome: "ok", detail: result.error };
  if (stop === "cancelled") return { outcome: "cancelled", detail: result.error };
  if (stop === "timeout" || /timed? ?out/i.test(String(result.error ?? ""))) return { outcome: "timeout", detail: result.error };
  // max_tokens / refusal / unknown finished without a usable answer: report the real stop reason.
  const detail = result.error ?? (stop && stop !== "error" ? `turn stopped: ${stop}` : "turn error");
  return { outcome: "error", detail };
}

function attentionSocketPath(env = process.env) {
  // In a Docker sandbox this is the agent's own bridge socket (sandbox/mcp-bridge.mjs),
  // the same one targets.mjs uses.
  if (env.BUZZ_HOST_MCP_SOCK) return env.BUZZ_HOST_MCP_SOCK;
  const base = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
  return path.join(base, "buzz-host", "attention.sock");
}

async function callAttention(pubkey, name, args = {}, { sock = attentionSocketPath(), timeoutMs = 3_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sock);
    let buffer = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("attention request timed out")); }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ pubkey, name, args })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      clearTimeout(timer);
      socket.end();
      try {
        const reply = JSON.parse(buffer.slice(0, index));
        if (reply.error) reject(new Error(reply.error)); else resolve(reply.result);
      } catch (error) { reject(error); }
    });
    socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("close", () => clearTimeout(timer));
  });
}

/** Run the bundled `buzz` CLI as this agent; resolves with its stdout. */
async function runBuzz(config, identity, args, { timeout = 30_000, env: baseEnv = process.env } = {}) {
  const dir = baseEnv.BUZZ_HOST_BUNDLE_BIN || (baseEnv.BUZZ_HOST_LIB ? path.join(baseEnv.BUZZ_HOST_LIB, "bin") : "");
  if (!dir) throw new Error("no buzz CLI (BUZZ_HOST_BUNDLE_BIN / BUZZ_HOST_LIB unset)");
  const binary = path.join(dir, "buzz");
  const env = {
    ...baseEnv,
    BUZZ_PRIVATE_KEY: identity.privateKey,
    BUZZ_AUTH_TAG: config.authTag,
    BUZZ_RELAY_URL: config.relayUrl.replace(/^ws/, "http"),
    BUZZ_OUTPUT_FORMAT: "json",
  };
  const { stdout } = await runFile(binary, args, { env, timeout, maxBuffer: 1 << 20 });
  return String(stdout ?? "");
}

async function sendBuzz(config, identity, channelId, content, replyTo = "", env = process.env) {
  const args = ["messages", "send", "--channel", channelId, "--content", content];
  if (replyTo) args.push("--reply-to", replyTo);
  await runBuzz(config, identity, args, { env });
}

/**
 * The MCP servers for one new session: Buzz's own `buzz` server plus the
 * agent's MCP server list (read per session through `source`, so a change
 * reaches the next new session). Each listed server starts connectors-proxy,
 * which holds its values and tool filter. `{mcp, strict}`: `strict` is set
 * when the agent has a list (Claude then gets --strict-mcp-config). Without a
 * list this is exactly `{mcp: buzz}`; a list that can't be read gives `buzz`
 * alone, so `buzz` always starts.
 */
export async function sessionMcp(buzz, agent, { source, env = process.env, log = console } = {}) {
  const extra = await prepareSessionMcp(agent, { ...(source ? { source } : {}), env, log }).catch((error) => {
    log.warn?.(`mcp: ${error.message}; starting with buzz only`);
    return [];
  });
  if (!extra) return { mcp: buzz, strict: false };
  const reserved = buzz?.name ?? "buzz";
  return { mcp: [...(buzz ? [buzz] : []), ...extra.filter((server) => server.name !== reserved)], strict: true };
}

export function scrubMcpEnv(envList = []) {
  return (envList ?? []).filter((entry) => !MCP_SECRET_ENV.has(String(entry?.name ?? "")));
}

/** The agent's git identity (GIT_CONFIG_* pairs, signing via bin/git-sign-nostr) for spawned runtimes; {} when it cannot be built. */
export function agentGitEnv(config, identity, env = process.env, log = console) {
  const keyfile = config.agentDir ? path.join(config.agentDir, "key") : "";
  if (!keyfile || !existsSync(keyfile)) return {};
  try {
    return gitEnv({ pubkey: identity.agentPubkey, relayUrl: config.relayUrl, keyfile, privateKey: identity.privateKey }, env);
  } catch (error) {
    log.warn?.(`git identity: ${error.message}`);
    return {};
  }
}

/** The agent's own runtime target: "claude", "antigravity", "hermes" or "hermes:<profile>". */
export function defaultTargetOf(config) {
  return formatTarget(config.runtime, config.runtime === "hermes" ? config.profile : "");
}

/**
 * One driver per runtime target, created on first use: Claude (stream-json),
 * Hermes + its profiles and Antigravity (ACP). Only an agent whose own runtime
 * hosts don't run (Codex) gets the stand-in that says so: chat targets
 * resolve through `effectiveTarget`.
 */
export function createDriverSet(config, env, { identity, log = console, overrides = {} } = {}) {
  const drivers = new Map();
  let git;
  const extraEnv = () => (git ??= identity ? agentGitEnv(config, identity, env, log) : {});
  function build(target) {
    if (overrides[target]) return overrides[target];
    const parsed = parseTarget(target);
    if (parsed?.runtime === CLAUDE_DRIVER_ID) {
      // A session with an MCP server list gets its --mcp-config as a 0600 file here (never argv).
      const mcpConfigDir = config.agentDir ? path.join(config.agentDir, "mcp", "sessions") : "";
      return createClaudeDriver({ env, extraEnv, idleTimeoutMs: config.turnIdleTimeoutMs, hardTimeoutMs: config.turnHardTimeoutMs, mcpConfigDir, log });
    }
    // A custom runtime (any ACP CLI the owner registered) uses the same ACP driver, with none of Hermes' or agy's quirks.
    if (parsed && (ACP_RUNTIMES.has(parsed.runtime) || parsed.custom)) {
      return createAcpDriver({ target: parsed.target, env, extraEnv, idleTimeoutMs: config.turnIdleTimeoutMs, hardTimeoutMs: config.turnHardTimeoutMs, log });
    }
    return createUnsupportedDriver(target, runtimeProblem(target));
  }
  return {
    get(target) {
      const key = parseTarget(target)?.target ?? String(target ?? "");
      if (!drivers.has(key)) drivers.set(key, build(key));
      return drivers.get(key);
    },
    has(target) { return drivers.has(parseTarget(target)?.target ?? String(target ?? "")); },
    async shutdown() {
      await Promise.allSettled([...drivers.values()].map((driver) => driver.shutdown?.()));
    },
  };
}

function defaultDriverFactory(config, env, { identity, log = console, driverSet, targetFor } = {}) {
  if (nativeDriverMode(env) === "mock") {
    const driver = createMockDriver({ id: "mock" });
    return async () => driver;
  }
  // `target`: a quota-recovery override for this turn (the backup runtime, or back to the primary).
  return async (scope, _state, { target: override = "" } = {}) => {
    const target = override || await targetFor(scope);
    return { driver: driverSet.get(target), target };
  };
}

export { latestSessionFor };

/** cwd + extra folders: the chat's first existing folder (else the agent workspace); the rest and the agent workspace as extra dirs. */
export function sessionFolders(workspace = {}, agentWorkspace = "") {
  const folders = (workspace?.folders ?? []).map(String).filter((folder) => folder && existsSync(folder));
  const cwd = folders[0] || agentWorkspace;
  const additionalDirectories = [...new Set([...folders.slice(1), ...(agentWorkspace && agentWorkspace !== cwd ? [agentWorkspace] : [])])];
  return { cwd, additionalDirectories };
}

function displayName(event) {
  return event?.name || bech32Npub(String(event?.pubkey ?? ""));
}

/** Best-effort recent history for a brand-new session (thread replies and DM/Solo conversations). */
async function fetchConversationContext({ relay, scope, events, limit, since = 0 }) {
  if (typeof relay?.query !== "function" || !scope?.channelId) return null;
  const last = events?.at(-1);
  const root = last ? threadRoot(last) : "";
  const batchIds = new Set((events ?? []).map((event) => event.id));
  let records;
  let type;
  if (root) {
    type = "thread";
    // `since` (a resumed session): only the replies after its last turn; it already has the root.
    const [rootEvents, replies] = await Promise.all([
      since ? [] : relay.query({ ids: [root], limit: 1 }, CONTEXT_QUERY_TIMEOUT_MS),
      relay.query({ kinds: [9, KIND_EDIT], "#h": [scope.channelId], "#e": [root], limit: limit + 1, ...(since ? { since } : {}) }, CONTEXT_QUERY_TIMEOUT_MS),
    ]);
    records = [...rootEvents, ...replies];
  } else if (scope.kind === "channel" && last) {
    type = "conversation";
    records = await relay.query({ kinds: [9], "#h": [scope.channelId], until: Number(last.created_at ?? 0), limit: limit + 1, ...(since ? { since } : {}) }, CONTEXT_QUERY_TIMEOUT_MS);
  } else {
    return null;
  }
  const unique = [...new Map(records.filter((event) => event?.id && !batchIds.has(event.id) && event.kind !== KIND_EDIT).map((event) => [event.id, event])).values()]
    .sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0));
  if (!unique.length) return null;
  const included = unique.slice(-limit);
  return {
    type,
    included: included.length,
    total: unique.length,
    truncated: unique.length > included.length,
    text: included.map((event) => `[${formatTimestamp(event.created_at)}] ${displayName(event)} (hex: ${event.pubkey}, event: ${event.id}): ${String(event.content ?? "")}`).join("\n"),
  };
}

/** The base prompt, its `## Session Model`, the mini apps note (while switched on) and buzz-host's reply note; "" when the base prompt is off. */
export function runnerBasePrompt(env, config) {
  const base = appendSessionModel(loadBasePrompt(env), config.sessionPolicy);
  return appendReplyFallbackNote(appendMiniAppsNote(base, miniAppsOn(env, { guest: config.guestTimerCaps === true })));
}

/** `<base>` (+ the session model) and `<agent-instructions>` for a runtime that takes no system prompt. */
export function standingContextFor(env, config) {
  const base = runnerBasePrompt(env, config);
  const instructions = loadInstructions(config.systemPromptFile);
  return [
    ...(String(base ?? "").trim() ? [{ tag: "base", body: String(base).trimEnd() }] : []),
    ...(String(instructions ?? "").trim() ? [{ tag: "agent-instructions", body: String(instructions) }] : []),
  ];
}

export async function createRunner(options = {}) {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(env);
  const identity = options.identity ?? loadIdentity(config);
  let channelDirectory;
  const relay = options.relayClient ?? new RelayClient({
    url: config.relayUrl,
    privateKey: identity.privateKey,
    pubkey: identity.agentPubkey,
    authTag: config.authTag,
    WebSocketImpl: options.WebSocketImpl,
    replayFloor: config.replayFloor,
    noPresence: config.noPresence,
    log: options.log ?? console,
    onEvent: async (event, subscription) => routeRelayEvent(event, subscription),
    // A channel subscription the relay closed for lost access (archive, removal).
    onClosed: (subId, _subscription, reason) => channelDirectory?.handleSubscriptionClosed(subId, reason),
  });
  const handlers = new EventQueue({
    batchWindowMs: options.batchWindowMs ?? config.batchWindowMs,
    maxConcurrent: config.concurrency,
    onError: (error) => (options.log ?? console).warn?.(`queue: ${error.message}`),
    onWaiting: (key) => { pool.yieldTurn(key); },
  });
  // Same-owner agents: admitted (with agentGuard's limits) only under owner-agents/allowlist/anyone.
  const agentGuard = options.agentGuard ?? createAgentGuard({ hopCap: config.agentHopCap });
  const channelOrder = new Map(); // channelId -> tail of its guard bookkeeping chain
  const inChannelOrder = (channelId, fn) => {
    const run = (channelOrder.get(channelId) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    channelOrder.set(channelId, tail);
    void tail.then(() => { if (channelOrder.get(channelId) === tail) channelOrder.delete(channelId); });
    return run;
  };
  const isOwnerSibling = options.isOwnerSibling ?? createSiblingResolver({ relay, ownerPubkey: identity.ownerPubkey, log: options.log ?? console });
  const settingsProvider = options.settingsProvider ?? (async () => (config.agentDir ? readChatSettings(config.agentDir) : {}));
  const log = options.log ?? console;
  // The chat's folders: `/workspace` setting, else the owner-approved Canvas (read as this agent).
  const workspaceProvider = options.workspaceProvider ?? createWorkspaceProvider({
    settingsProvider,
    ownerPubkey: identity.ownerPubkey,
    readCanvas: (channelId) => readWorkspace(channelId, identity.ownerPubkey, (args) => runBuzz(config, identity, ["--format", "json", ...args], { timeout: 8_000, env })),
    log,
  });
  // Final text of an addressed turn the agent never posted itself goes to the chat (acp-proxy rule 7).
  const replyFallback = options.replyFallback ?? createReplyFallback({
    relay,
    agentPubkey: identity.agentPubkey,
    post: (channelId, text, replyTo) => (options.sendReply ? options.sendReply(text, { channelId, replyTo }) : sendBuzz(config, identity, channelId, text, replyTo, env)),
    isWorkerChat: async (scope) => config.noOrchestrate || wantedFor(await settingsProvider(scope), scope.key, scope.channelId).noOrchestrate === true,
    log,
  });
  const activity = options.activity ?? createActivityPublisher({
    privateKey: identity.privateKey,
    agentPubkey: identity.agentPubkey,
    ownerPubkey: identity.ownerPubkey,
    relay,
    enabled: config.observerEnabled,
    log: options.log ?? console,
  });
  const usagePublisher = options.usagePublisher ?? createUsagePublisher({
    privateKey: identity.privateKey,
    agentPubkey: identity.agentPubkey,
    ownerPubkey: identity.ownerPubkey,
    relay,
  });
  const notes = options.turnNotes ?? createTurnNotes({
    agentDir: config.agentDir,
    memoryCore: async () => {
      try { return await callAttention(identity.agentPubkey, "memory_core", {}); }
      catch { return ""; }
    },
    workspace: workspaceProvider,
    attentionEnabled: options.attentionEnabled ?? true,
  });
  // Multi-runtime: the agent's own target, one driver per target, and each chat's target from its settings.
  const defaultTarget = options.defaultTarget ?? defaultTargetOf(config);
  const driverSet = options.driverSet ?? createDriverSet(config, env, { identity, log, overrides: options.drivers ?? {} });
  const mockDrivers = nativeDriverMode(env) === "mock" && !options.driverFactory && !options.driverSet;
  const targetFor = async (scope) => {
    // Heartbeat wakes (no chat) and unknown/deferred chat targets run on the agent's own runtime.
    if (!scope?.channelId) return defaultTarget;
    const settings = await settingsProvider(scope).catch(() => ({}));
    return effectiveTarget(settings, scope.key, defaultTarget) || defaultTarget;
  };
  const runtimeStatus = (target) => {
    if (mockDrivers) return { available: true };
    const spec = resolveTarget(target, { env });
    return { available: spec.available === true, ...(spec.reason ? { reason: spec.reason } : {}) };
  };
  const runtimes = { defaultTarget, status: runtimeStatus, profiles: () => hermesProfiles(env), list: () => runnableRuntimes(env) };
  // Runtime moves in flight, by scope key: rollback on a failed open, and the handoff note.
  const switches = new Map();
  /** scope key → the batch of its running message turn; messages folded into it are added to `steered`. */
  const runningBatches = new Map();
  /** The messages taken and finished, for the next start (missed.mjs). */
  const inbox = options.inbox ?? new Inbox({ agentDir: config.agentDir, clock: options.clock ?? Date.now, log });
  const answersMissed = Boolean(config.agentDir) && typeof relay.query === "function";
  let channelsKnown = false;
  let beatTimer = null;
  let missedTimer = null;
  const wakeNeedsRetry = (result) => Boolean(result?.wakeHeldUntil);
  const chatReply = (scope, text) => (options.sendReply
    ? options.sendReply(text, { channelId: scope.channelId, replyTo: scope.replyTo || scope.root || "" })
    : sendBuzz(config, identity, scope.channelId, text, scope.replyTo || scope.root || "", env));
  // Quota recovery (BUZZ_HOST_QUOTA_*; auto-resume on by default): auto-resume after a limit resets, and
  // failover to a backup runtime (only with real per-target drivers: not the single mock driver).
  const multiRuntime = !options.driverFactory && !mockDrivers;
  const recovery = options.recovery ?? new RecoveryCoordinator({
    agentDir: config.agentDir,
    settings: config.quotaRecovery ?? {},
    canFailover: multiRuntime,
    clock: options.clock ?? Date.now,
    ...(options.timers ? { timers: options.timers } : {}),
    notify: (scope, text) => chatReply(scope, text),
    buildNote: ({ kind, scope, from, to, exclude }) => (options.recoveryNote
      ? options.recoveryNote({ kind, scope, from, to, exclude })
      : buildRecoveryNote({ relay, kind, key: scope.key, from, to, ownerPubkey: identity.ownerPubkey, agentPubkey: identity.agentPubkey, exclude })),
    dispatchResume: (entry) => dispatchResume(entry),
    // Wakes that wait for a usage limit: /stop drops them, and a hold that ends early lets them try now.
    onCancel: (key) => wakeScanner?.dropHeld(key) ?? 0,
    onRelease: () => wakeScanner?.retryHeld(),
    log,
  });
  const classifyLimit = recovery.enabled
    ? ({ target, model, requestedModel, result, now }) => {
      const parsed = parseTarget(target);
      return parsed ? classifyTurnLimit({ runtime: parsed.runtime, profile: parsed.profile ?? "", model, requestedModel, result, now }) : null;
    }
    : null;
  // Blocked runtime-scheduler attempts (#2): journal line, today's count, one owner notice per tool per day.
  const schedulerDenials = options.schedulerDenials ?? createSchedulerDenials({
    agentPubkey: identity.agentPubkey,
    agentDir: config.agentDir,
    notify: (scope, text) => chatReply(scope, text),
    clock: options.clock ?? Date.now,
    log,
  });
  // Claude's own timers (CronCreate/ScheduleWakeup), mirrored so the owner sees them; buzz-host gets the waiting list.
  const notifyHost = options.notifyHost ?? ((name, args) => callAttention(identity.agentPubkey, name, args).catch(() => null));
  let timersReport = null;
  const runtimeTimers = options.runtimeTimers ?? new RuntimeTimers({
    agentDir: config.agentDir,
    clock: options.clock ?? Date.now,
    log,
    // Coalesced: a burst of changes in one turn is one report.
    onChange: () => {
      if (timersReport) return;
      timersReport = setTimeout(() => {
        timersReport = null;
        void notifyHost("_runtime_timers", { timers: runtimeTimers.list() });
      }, 250);
      timersReport.unref?.();
    },
  });
  const pool = options.pool ?? new SessionPool({
    maxConcurrent: config.concurrency,
    idlePoolSleepMs: config.lazyPool ? config.idlePoolSleepMs : 0,
    agentDir: config.agentDir,
    agentPubkey: identity.agentPubkey,
    ownerPubkey: identity.ownerPubkey,
    driverFactory: options.driverFactory ?? defaultDriverFactory(config, env, { identity, log, driverSet, targetFor }),
    targetOf: options.driverFactory || mockDrivers ? null : targetFor,
    classifyLimit,
    onToolEvent: (event, { scope, target, events, wake }) => schedulerDenials.observe(event, {
      scope,
      runtime: parseTarget(target)?.runtime ?? config.runtime,
      // Only a turn the owner alone started gets the notice in its conversation.
      ownerTurn: !wake && Boolean(identity.ownerPubkey) && (events ?? []).length > 0 && events.every((ev) => ev?.pubkey === identity.ownerPubkey),
    }),
    // A chat that just moved to a runtime that can't start a session goes back, and says so.
    onOpenFailed: async (scope, error, { target } = {}) => {
      const move = switches.get(scope?.key);
      if (!move || move.rolledBack || (target && move.to !== target) || !config.agentDir) return false;
      move.rolledBack = true;
      const now = await rollbackSwitch(config.agentDir, move.settingsKey, move.to, move.from, { defaultTarget, freshDir: config.freshDir });
      log.warn?.(`${move.settingsKey}: ${move.to} couldn't start a session (${error.message}); back on ${now}`);
      await chatReply(scope, `Couldn't start a ${runtimeTitle(move.to)} session (${error.message}), so this chat stays on ${runtimeTitle(now)}.`).catch((replyError) => log.warn?.(`rollback reply: ${replyError.message}`));
      return true;
    },
    // After a move: a model/effort the new runtime doesn't offer is dropped from the chat, which is told.
    onPicksApplied: async (scope, _picks, applied, turnOptions = {}) => {
      const move = switches.get(scope?.key);
      const gone = (applied?.missed ?? []).filter((miss) => miss.source !== "restore");
      if (!move || move.rolledBack || !turnOptions.runtimeSwitch || !gone.length || !config.agentDir) return;
      const settings = await readChatSettings(config.agentDir);
      const entry = settings[move.settingsKey] ?? {};
      const clear = gone.filter((miss) => entry[miss.kind] === miss.value).map((miss) => miss.kind);
      if (clear.length) await setChatSetting(config.agentDir, move.settingsKey, {}, { clear });
      const title = runtimeTitle(turnOptions.target || move.to);
      await chatReply(scope, `${gone.map((miss) => `${miss.kind} \`${miss.value}\``).join(" and ")} isn't offered on ${title}, so this chat uses ${title}'s default.`).catch(() => {});
    },
    memoryCheck: options.memoryCheck ?? null,
    // Only someone waiting for an answer is told: not a wake, and not a worker chat, where it would read as the result.
    onMemoryWait: async (scope, batch) => {
      if (!scope?.channelId || !batch?.events?.length) return;
      if (config.noOrchestrate || wantedFor(await settingsProvider(scope).catch(() => ({})), scope.key, scope.channelId).noOrchestrate === true) return;
      await chatReply(scope, "This computer is low on memory, so I'll start on this when some frees up, or in a few minutes either way.");
    },
    freshDir: config.freshDir,
    activity,
    usagePublisher,
    relay,
    notifyHost,
    runtimeTimers,
    // A turn Claude starts by itself (a timer fired) runs like an Attention wake of the chat that set it.
    onAutonomousTurn: (scope, auto) => {
      const batch = { events: [], timerFire: auto.timer ?? null, scope, ...(scope?.channelId ? { channelInfo: channelDirectory.channelInfo(scope.channelId) ?? {} } : {}) };
      const run = (active = {}) => pool.runTurn(scope, batch, { wake: true, adopt: auto, turnId: auto.id, onHold: active.onHold, shouldYield: active.shouldYield });
      return scope?.channelId ? handlers.beginWake(scope.key, adoptedPromptText(auto), (_batch, active) => run(active)) : run();
    },
    // A ScheduleWakeup whose Claude process is gone: delivered as a wake turn carrying its prompt.
    onLostWakeup: (scope, fire) => {
      const prompt = lostWakeupPrompt(fire);
      const request = { prompt, channel: scope.channelId, ...(scope.root ? { root: scope.root } : {}) };
      const batch = { events: [], wake: request, wakePrompt: prompt, timerFire: fire, scope, channelInfo: channelDirectory.channelInfo(scope.channelId) ?? {} };
      return handlers.beginWake(scope.key, prompt, async (_batch, active) => {
        const pickResult = await wakePicks(scope);
        const result = await runRecoverable({ scope, batch, kind: "wake", pickResult, baseOptions: { wake: true, onHold: active.onHold, shouldYield: active.shouldYield, ...(pickResult ? { picks: pickResult } : {}) } });
        if (wakeNeedsRetry(result)) await wakeScanner?.hold({ id: `timer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, ...request }, { until: result.wakeHeldUntil, began: Boolean(result.hadTool) });
        return result;
      });
    },
    // A guest's agent: at most 5 timers, none more often than every 5 minutes (a PreToolUse deny).
    timerGuard: config.guestTimerCaps
      ? (tool, input, { sessionId, scopeKey } = {}) => guestTimerDenial(tool, input, {
        count: runtimeTimers.count(),
        replacing: tool === "ScheduleWakeup" && runtimeTimers.forSession(scopeKey, sessionId).some((entry) => entry.kind === "wakeup"),
        now: (options.clock ?? Date.now)(),
      })
      : null,
    replyFallback,
    settingsProvider,
    sessionOptions: options.sessionOptions ?? (async (scope, _state, { fresh = false, target = "", model: modelOverride } = {}) => {
      const mcpEnv = [{ name: "BUZZHOST_CHAT", value: scope.key }];
      const settings = scope?.channelId ? await settingsProvider(scope).catch(() => ({})) : {};
      // A delegated worker chat (orchestrator `noOrchestrate`) gets no orch_* tools (acp-proxy label_mcp).
      if (config.noOrchestrate || (scope?.key && wantedFor(settings, scope.key, scope.channelId).noOrchestrate === true)) mcpEnv.push({ name: "BUZZHOST_NO_ORCHESTRATE", value: "1" });
      const agentWorkspace = config.workspaceDir || path.join(env.HOME || ".", "buzz-agents", identity.agentPubkey);
      // Peek: the per-turn workspace note is the one that reports (and consumes) a vanished workspace.
      const workspace = await workspaceProvider({ scope, key: scope.key, peek: true }).catch(() => ({}));
      const { cwd, additionalDirectories } = sessionFolders(workspace, agentWorkspace);
      const runtimeTarget = target || defaultTarget;
      const parsedTarget = parseTarget(runtimeTarget);
      const buzzMcp = config.mcpCommand ? { name: "buzz", command: config.mcpCommand, env: scrubMcpEnv(mcpEnv) } : null;
      // The session's runtime picks whose own config the list's switched-on (inherited) servers come from.
      const mcpAgent = { agentDir: config.agentDir, pubkey: identity.agentPubkey, runtime: parsedTarget?.runtime ?? "", profile: parsedTarget?.profile ?? "", cwd };
      const { mcp, strict: mcpStrict } = await sessionMcp(buzzMcp, mcpAgent, { source: options.mcpSource, env, log });
      return {
        cwd,
        agentWorkspace,
        additionalDirectories,
        runtime: parsedTarget?.runtime ?? config.runtime,
        profile: parsedTarget?.profile ?? config.profile,
        // A quota-recovery backup turn names its own model ("" = that runtime's default).
        model: modelOverride !== undefined ? modelOverride : env.BUZZ_ACP_MODEL || "",
        // The agent's default effort; a backup turn runs its own runtime's default.
        effort: modelOverride !== undefined ? "" : env.BUZZ_ACP_EFFORT || "",
        mcp,
        ...(mcpStrict ? { mcpStrict } : {}),
        // Read per session, so an instructions edit applies to the next new session.
        systemPrompt: framedSystemPrompt({ cwd, basePrompt: runnerBasePrompt(env, config), instructions: loadInstructions(config.systemPromptFile) }),
        ...(!fresh && runtimeTarget ? { resumeSessionId: await latestSessionFor(config.agentDir, scope.key, runtimeTarget) } : {}),
      };
    }),
    promptBuilder: async (batch, { scope, session, sessionId, firstTurn, options: turnOptions, driver, target }) => {
      const injected = await notes({ scope, sessionId, key: scope.key, runtime: parseTarget(target)?.runtime ?? config.runtime });
      // A switch that ended where the live session already was (A → B → A with no turn between)
      // keeps that session: no switch note then.
      const move = turnOptions.runtimeSwitch === true && firstTurn ? switches.get(scope?.key) : null;
      // Back on a runtime whose own session for this chat was resumed: it already holds the earlier
      // turns, so it is given only the messages posted since its last turn (the other runtime's part).
      const resumedSwitch = Boolean(move && !move.rolledBack && session?.resumed === true);
      let since = 0;
      if (resumedSwitch && sessionId && config.agentDir) {
        since = Number((await readSessionChats(config.agentDir).catch(() => ({})))?.[sessionId]?.lastTurnAt ?? 0);
      }
      let conversationContext = batch.conversationContext;
      if (!conversationContext && firstTurn && batch.events?.length) {
        try {
          conversationContext = await (options.conversationContext ?? fetchConversationContext)({ relay, scope, events: batch.events, limit: config.contextMessageLimit, batch, ...(since ? { since: Math.floor(since / 1000) } : {}) });
        } catch (error) {
          (options.log ?? console).warn?.(`conversation context: ${error.message}`);
        }
      }
      let historyNote = turnOptions.historyNote;
      if (move && !move.rolledBack && !historyNote) {
        historyNote = handoffNoteBody({
          key: scope.key,
          from: move.from,
          to: move.to,
          resumed: resumedSwitch,
          missed: resumedSwitch ? (conversationContext?.included ?? 0) : 0,
          contextIncluded: Boolean(conversationContext?.included),
          lines: resumedSwitch || conversationContext?.included ? [] : historyLines(await fetchHistoryRows(relay, scope.key), { ownerPubkey: identity.ownerPubkey, agentPubkey: identity.agentPubkey, exclude: (batch.events ?? []).map((ev) => ev.id) }),
        });
      }
      // Runtimes without a system prompt (Hermes, Antigravity) get the standing context in a new
      // session's first prompt, as buzz-acp sends it to such adapters; a resumed session already has it.
      const standingContext = firstTurn && driver?.capabilities?.systemPrompt === false && !session?.resumed
        ? standingContextFor(env, config)
        : undefined;
      const rolledBack = switches.get(scope?.key)?.rolledBack === true;
      const late = missedNote(batch.events);
      return formatPrompt({ ...batch, ...(late ? { missedNote: late } : {}), ...(conversationContext ? { conversationContext } : {}), scope, channel: batch.channelInfo ?? batch.channel, wake: batch.wake }, {
        channel: batch.channelInfo ?? batch.channel,
        notes: injected,
        firstTurn,
        ...(standingContext?.length ? { standingContext } : {}),
        startedByAttention: turnOptions.wake === true,
        ...(batch.timerFire ? { startedBy: `a ${batch.timerFire.tool || "Claude"} timer you set` } : {}),
        wakePrompt: batch.wakePrompt ?? batch.wake?.prompt,
        runtimeSwitch: turnOptions.runtimeSwitch === true && !rolledBack && (firstTurn || Boolean(turnOptions.historyNote)),
        historyNote: rolledBack ? "" : historyNote,
        basePrompt: turnOptions.basePrompt,
        systemPrompt: turnOptions.systemPrompt,
      });
    },
    log: options.log ?? console,
  });
  channelDirectory = options.channelDirectory ?? new ChannelDirectory({
    relay,
    agentPubkey: identity.agentPubkey,
    log: options.log ?? console,
    onMessage: async (event, eventContext) => handleEvent(event, eventContext),
  });
  async function routeRelayEvent(event, subscription = {}) {
    if (subscription.type === "observer-control") {
      const outcome = await activity.handleControl?.(event, {
        cancel: async (key) => {
          await recovery.onOwnerCancel(key).catch(() => {});
          return pool.cancel(key);
        },
      });
      if (outcome && !outcome.handled && outcome.reason !== "not-control") (options.log ?? console).warn?.(`observer control ignored: ${outcome.reason}`);
      return outcome;
    }
    return channelDirectory.handleEvent(event, subscription);
  }
  if (relay && !options.relayClient) relay.onEvent = routeRelayEvent;

  /** A chat wake's model/effort: the chat's settings only. No message started it, so no tag can pick (or move) anything. */
  async function wakePicks(scope, wanted = {}) {
    try {
      let settings = await settingsProvider(scope);
      // A wake that names its model/effort (orchestrator) runs on those, over the chat's own.
      const own = Object.fromEntries(["model", "effort"].filter((name) => wanted[name]).map((name) => [name, wanted[name]]));
      if (Object.keys(own).length) settings = { ...settings, [scope.key]: { ...(settings?.[scope.key] ?? {}), ...own } };
      return await applyTurnPicks({
        events: [],
        agentPubkey: identity.agentPubkey,
        ownerPubkey: identity.ownerPubkey,
        settings,
        key: scope.key,
        channelKey: scope.channelId,
        sessionId: pool.scopes.get(scope.key)?.sessionId,
        agentDir: config.agentDir,
        noOrchestrate: config.noOrchestrate,
      });
    } catch (error) {
      log.warn?.(`${scope.key}: couldn't read this chat's model and effort for a wake: ${error.message}`);
      return null;
    }
  }

  const wakeScanner = options.wakes === false || !config.wakeDir ? null : new WakeScanner({
    wakeDir: config.wakeDir,
    ...(options.clock ? { clock: options.clock } : {}),
    log: options.log ?? console,
    isStopping: () => pool.stopping === true,
    runWake: async (request, metadata) => {
      const scope = request.channel
        ? { kind: request.root ? "thread" : "channel", channelId: request.channel, root: request.root, key: metadata.scope }
        : { kind: "heartbeat", key: `wake-${metadata.id}` };
      // A thread wake's fallback reply belongs in its thread.
      if (request.channel && request.root) scope.replyTo = request.root;
      const execute = async (active = {}) => {
        try {
          const prompt = metadata.began ? `${RESTART_NOTE}\n\n${request.prompt}` : request.prompt;
          const batch = { events: [], wake: request, wakePrompt: prompt, scope, channelInfo: request.channel ? channelDirectory.channelInfo(request.channel) : {} };
          // A chat wake runs on the chat's (or thread's) own model and effort, as a message there does.
          // The request's own model/effort win (the orchestrator sends them with the wake).
          const pickResult = request.channel ? await wakePicks(scope, request) : null;
          const baseOptions = { wake: true, turnId: metadata.id, fresh: !request.channel, onHold: active.onHold, shouldYield: active.shouldYield, ...(pickResult ? { picks: pickResult } : {}) };
          // Quota recovery: a chat wake may run on the backup runtime; a heartbeat only feeds the hold ledger.
          const result = await runRecoverable({ scope, batch, kind: request.channel ? "wake" : "heartbeat", pickResult, baseOptions });
          if (wakeNeedsRetry(result)) return { outcome: "held", until: result.wakeHeldUntil, began: Boolean(result.hadTool || result.fallbackPosted) };
          if (result.restarted) return { turnId: result.turnId, ...wakeOutcome(result), restarted: true };
          return { turnId: result.turnId, ...wakeOutcome(result) };
        } finally {
          // Heartbeat wakes get a one-off `wake-<id>` session: drop it once done.
          if (!request.channel) await pool.release?.(scope.key).catch?.(() => {});
        }
      };
      if (request.channel) {
        return handlers.beginWake(scope.key, request.prompt, (_batch, active) => execute(active));
      }
      return execute();
    },
  });

  /**
   * A reaction becomes a turn only as a tap on one of this agent's options (choiceReaction):
   * routed to the offer's conversation, which needs the offer itself. A pick of a message that
   * isn't this agent's, or of an option it doesn't offer, is dropped; one whose offer can't be
   * read still goes through, routed by the reaction alone.
   */
  const admittedPicks = new Set();
  async function choiceTurn(event, channelInfo) {
    const choice = choiceReaction(event, identity.agentPubkey);
    if (!choice) return { reason: "reaction" };
    const agent = String(identity.agentPubkey ?? "").toLowerCase();
    if (String(event.pubkey ?? "").toLowerCase() === agent) return { reason: "self" };
    let offer = null;
    try {
      offer = (await relay?.query?.({ ids: [choice.messageId], limit: 1 }, CHOICE_OFFER_TIMEOUT_MS))?.[0] ?? null;
    } catch {
      offer = null;
    }
    if (offer && String(offer.pubkey ?? "").toLowerCase() !== agent) return { reason: "choice-not-ours" };
    if (offer && !(offer.tags ?? []).some((tag) => tag?.[0] === "option" && tag[1] === choice.optionId)) return { reason: "choice-not-offered" };
    return { event: choiceTurnEvent(event, choice, offer, channelInfo, { ownerPubkey: identity.ownerPubkey }) };
  }

  async function handleEvent(incoming, eventContext = {}) {
    const channelId = eventContext.channelId || incoming.tags?.find((tag) => tag?.[0] === "h")?.[1] || eventContext.channelInfo?.id;
    if (!channelId) return { type: "ignore", reason: "missing-channel" };
    const channelInfo = eventContext.channelInfo ?? channelDirectory.channelInfo(channelId) ?? {};
    let event = incoming;
    if (Number(incoming?.kind) === KIND_REACTION) {
      const turn = await choiceTurn(incoming, channelInfo);
      if (!turn.event) return { type: "ignore", reason: turn.reason };
      event = turn.event;
    }
    const scope = await scopeFor(event, { sessionPolicy: config.sessionPolicy, channelInfo, channelId });
    const qState = handlers.scopes.get(scope.key);
    // A wake still waiting behind another turn must not keep messages out of that turn.
    const wakeInFlight = qState?.active ? Boolean(qState.active.wake) : Boolean(wakeScanner?.isWakeScope(scope.key));
    const sender = String(event.pubkey ?? "").toLowerCase();
    // Agent-to-agent guards (hop cap, ping-pong, cooldown): in arrival order per channel (the
    // NIP-OA lookup is async), each event is checked before it is counted, and every chat event
    // in the channel is counted, addressed to us or not.
    // One sent while the agent was off: only people's are answered, so nothing is counted.
    const missed = eventContext.missed === true;
    if (missed && sender !== String(identity.ownerPubkey ?? "").toLowerCase() && await isOwnerSibling(sender)) return { type: "ignore", reason: "missed-agent" };
    const { senderIsOwnerSibling, agentGuardVerdict } = missed ? { senderIsOwnerSibling: false } : await inChannelOrder(channelId, async () => {
      const owner = String(identity.ownerPubkey ?? "").toLowerCase();
      const isChat = MENTION_KINDS.includes(Number(event.kind)) || Boolean(event.choice);
      const sibling = isChat && sender !== owner && sender !== String(identity.agentPubkey ?? "").toLowerCase() && await isOwnerSibling(sender);
      const verdict = sibling ? agentGuard.check(event, { channelId, agentPubkey: identity.agentPubkey }) : undefined;
      if (isChat) agentGuard.observe(event, { channelId, role: sender === owner ? "owner" : "agent" });
      return { senderIsOwnerSibling: sibling, agentGuardVerdict: verdict };
    });
    // The orchestrator's nudge counts only in a delegated worker chat.
    const workerChat = senderIsOwnerSibling && isOrchNudge(event)
      ? config.noOrchestrate || wantedFor(await settingsProvider(scope), scope.key, channelId).noOrchestrate === true
      : false;
    // A Solo chat this agent created for another agent (an orchestrator worker chat) is the
    // worker's; it stays ours only if we delegated to ourselves (our settings mark it a worker chat).
    const ownWorkerChat = hostsSoloChat(channelInfo, { agentPubkey: identity.agentPubkey })
      ? config.noOrchestrate || wantedFor(await settingsProvider(scope), scope.key, channelId).noOrchestrate === true
      : false;
    const decision = classify(event, {
      senderIsOwnerSibling,
      ownWorkerChat,
      agentGuard: agentGuardVerdict,
      workerChat,
      agentPubkey: identity.agentPubkey,
      ownerPubkey: identity.ownerPubkey,
      respondTo: config.respondTo,
      respondToAllowlist: config.respondToAllowlist,
      channelId,
      channelInfo,
      noMentionFilter: config.noMentionFilter,
      inFlight: !missed && Boolean(qState?.active),
      wakeInFlight: !missed && wakeInFlight,
      inFlightRoute: qState?.active?.route ?? "",
      steerable: qState?.active?.steerable ?? true,
    });
    if (!["answer", "steer", "wait"].includes(decision.type)) {
      if (senderIsOwnerSibling && String(decision.reason ?? "").startsWith("agent-")) log.log?.(`intake: dropped ${sender.slice(0, 8)}'s message ${String(event.id).slice(0, 8)} in ${String(channelId).slice(0, 8)}: ${decision.reason}${decision.hop ? ` (hop ${decision.hop})` : ""}`);
      return decision;
    }
    // The relay sends the last seconds again at a start: one whose turn a crash cut short is not a new one.
    if (!missed && answersMissed && inbox.isLeft(event.id)) return { type: "ignore", reason: "left-over" };
    // Dealt with before a restart, or sent twice by the relay.
    if (missed ? !inbox.wants(event.id) : !inbox.accept(event)) return { type: "ignore", reason: "already-taken" };
    // A pick counts once per offer and person: a second tap (or a replay) can't swap the draft.
    if (event.choice) {
      const pickKey = `${event.choice.messageId}:${sender}`;
      if (admittedPicks.has(pickKey)) {
        void inbox.finish([event.id]);
        return { type: "ignore", reason: "choice-repeat" };
      }
      admittedPicks.add(pickKey);
      if (admittedPicks.size > MAX_ADMITTED_PICKS) admittedPicks.delete(admittedPicks.values().next().value);
    }
    if (decision.fromAgent) agentGuard.admit(event, { channelId });
    // Quota recovery: an explicit runtime/model pick ends a failover.
    if (recovery.enabled && !decision.fromAgent && !missed) await recovery.onOwnerMessage(scope.key, { picked: picksOf([event], identity.agentPubkey, identity.ownerPubkey) }).catch((error) => log.warn?.(`recovery: ${error.message}`));
    const editOf = event.kind === KIND_EDIT ? event.tags?.find((tag) => tag?.[0] === "e" && /^[0-9a-f]{64}$/i.test(tag?.[1] ?? ""))?.[1] : undefined;
    const promptEvent = {
      ...event,
      promptTag: decision.directMention ? "@mention" : "message",
      // Another of the owner's agents, not the owner: the prompt says so (format.mjs).
      ...(decision.fromAgent ? { trust: "owner-agent", hop: decision.hop } : {}),
      ...(editOf ? { editOf } : {}),
    };
    const topLevel = !threadRoot(event);
    const settingsKey = topLevel ? channelId : scope.key;
    const command = commandOf(event, { ownerPubkey: identity.ownerPubkey, agentPubkey: identity.agentPubkey, agentName: options.agentName });
    if (command && missed) return { type: "missed", event, scope, channelId, settingsKey, command: command.name };
    if (command) {
      // Never run again after a restart.
      await inbox.finish([event.id]);
      const control = {
        new: async (key) => pool.newSession(key),
        cancel: async (key) => pool.cancel(key),
        state: async (key) => pool.getState(key),
      };
      const replyFn = options.sendReply ?? (async (text) => sendBuzz(config, identity, channelId, text, threadRoot(event) || "", env));
      return runCommand({
        events: [event], ownerPubkey: identity.ownerPubkey, agentPubkey: identity.agentPubkey,
        agentName: options.agentName, key: settingsKey, agentDir: config.agentDir, freshDir: config.freshDir, control,
        catalog: options.catalog,
        runtimes,
        workspace: options.workspaceCommand ?? {},
        reply: replyFn,
        recovery: recovery.enabled ? recovery : null,
      });
    }
    const batchHandler = async (batch, active) => {
      const fullBatch = { ...batch, scope, channelInfo, events: batch.events, steered: [] };
      runningBatches.set(scope.key, fullBatch);
      const taken = () => [...batch.events, ...fullBatch.steered].map((item) => item?.id).filter(Boolean);
      await inbox.begin(taken());
      let result;
      try {
        result = await runBatch(fullBatch, active);
        return result;
      } finally {
        if (runningBatches.get(scope.key) === fullBatch) runningBatches.delete(scope.key);
        // Cut short because this runner is stopping: the next one goes on with it.
        const cutShort = pool.stopping === true && result?.stopReason !== "end_turn" && !result?.stopRequested && !result?.deferred && !result?.recovery;
        // Not waited for: the conversation is free now. stop() sees to it that it is written.
        void (cutShort ? inbox.release(taken()) : inbox.finish(taken()));
      }
    };
    const runBatch = async (fullBatch, active) => {
      const batch = fullBatch;
      const currentSettings = await settingsProvider(scope);
      const pickResult = await applyTurnPicks({
        events: batch.events,
        agentPubkey: identity.agentPubkey,
        ownerPubkey: identity.ownerPubkey,
        settings: currentSettings,
        key: settingsKey,
        channelKey: channelId,
        sessionId: pool.scopes.get(scope.key)?.sessionId,
        agentDir: config.agentDir,
        noOrchestrate: config.noOrchestrate,
      });
      // A composer pick naming another runtime moves the chat there, like /runtime (worker chats refused above).
      if (pickResult.accepted && pickResult.moveTo && config.agentDir) {
        const wanted = parseTarget(pickResult.moveTo);
        const current = chatTarget(currentSettings, settingsKey, defaultTarget);
        if (!wanted) {
          log.warn?.(`${settingsKey}: ignoring unknown runtime pick ${pickResult.moveTo}`);
          pickResult.model = "";
        } else if (wanted.target !== current) {
          const status = runtimeStatus(wanted.target);
          if (status.available) {
            await switchChatRuntime(config.agentDir, settingsKey, wanted.target, { model: pickResult.model, from: current, defaultTarget, freshDir: config.freshDir });
          } else {
            log.warn?.(`${settingsKey}: ignoring a pick on ${wanted.target}: ${status.reason ?? "not available here"}`);
            pickResult.model = "";
          }
        }
      }
      const handoff = config.agentDir ? await takeChatHandoff(config.agentDir, settingsKey).catch(() => null) : null;
      let historyNote = "";
      if (handoff) {
        const to = await targetFor(scope);
        switches.set(scope.key, { from: handoff.from || defaultTarget, to, settingsKey: handoff.key || settingsKey, rolledBack: false });
        // A custom provider's note is final; otherwise the prompt builder writes it once it knows
        // whether `to`'s own session for this chat was resumed (and what context it is given).
        historyNote = options.historyProvider ? (await options.historyProvider(scope, handoff) ?? "") : "";
      }
      try {
        return await runRecoverable({
          scope,
          batch: fullBatch,
          kind: "message",
          pickResult,
          isWorker: config.noOrchestrate || wantedFor(currentSettings, scope.key, channelId).noOrchestrate === true,
          baseOptions: {
            ...active,
            route: scope.key,
            picks: pickResult,
            runtimeSwitch: Boolean(handoff),
            historyNote,
          },
        });
      } finally {
        if (handoff) switches.delete(scope.key);
      }
    };
    batchHandler.capabilities = { steer: true };
    batchHandler.steer = async (ev, ctx) => {
      const st = pool.scopes.get(scope.key);
      // A driver that can't fold a message into a running turn (ACP): the queue keeps it for the next turn.
      if (!st?.driver?.steer || !st?.session || st.driver.capabilities?.steer === false) return false;
      const steered = await st.driver.steer(st.session, formatSteerMessage(ev, channelInfo), ctx);
      // The folded message joins the running turn: Buzz shows that turn's bubble/outcome under it too.
      const turnId = st.active?.turnId;
      // A usage limit later in this turn must not lose it either.
      if (steered) {
        runningBatches.get(scope.key)?.steered.push(ev);
        void inbox.begin([ev.id]);
      }
      if (steered && turnId) {
        void Promise.resolve()
          .then(() => activity.turnSteered?.({ channelId: scope.channelId, sessionId: st.sessionId, turnId }, { triggeringEventIds: [ev?.id] }))
          .catch((error) => log.warn?.(`activity turnSteered: ${error.message}`));
      }
      return steered;
    };
    const route = turnRoute(event, channelInfo);
    if (missed) return { type: "missed", event: promptEvent, scope, channelId, settingsKey, route, handler: batchHandler };
    const queued = await handlers.enqueue(scope.key, promptEvent, { handler: batchHandler, route, steer: decision.type === "steer", scope });
    return { ...decision, queue: queued, scope };
  }

  /**
   * Answers what was sent while no runner listened, and what a crash cut short (missed.mjs has the
   * limits). Until the relay could be asked, `inbox.heardAt` stays put, so nothing is skipped.
   */
  async function answerMissed(attempt = 0) {
    try {
      const channelIds = [...channelDirectory.memberships];
      if (!channelsKnown && !channelIds.length) throw new Error("the agent's channels aren't known yet");
      const open = new Map([...inbox.open].filter(([id]) => !inbox.taken.has(id)));
      const since = inbox.missedSince();
      const filters = [{ kinds: [...CHAT_KINDS] }, { kinds: [KIND_REACTION], "#p": [identity.agentPubkey] }];
      const events = channelIds.length || open.size ? await readMissed(relay, { channelIds, since, filters, ids: [...open.keys()] }) : [];
      const me = String(identity.agentPubkey).toLowerCase();
      const oldest = Math.min(since, ...[...open.values()].map((entry) => entry.at || since));
      const posts = [];
      const items = [];
      for (const event of events) {
        const channelId = eventChannelId(event);
        if (!channelDirectory.memberships.has(channelId) || Number(event.created_at) < Math.max(oldest, (Date.now() - LOOK_BACK_MS) / 1000)) continue;
        const own = String(event.pubkey).toLowerCase() === me;
        if (!own && !inbox.wants(event.id)) continue;
        const channelInfo = await channelDirectory.ensureChannelInfo(channelId) ?? {};
        if (own) {
          posts.push({ key: (await scopeFor(event, { sessionPolicy: config.sessionPolicy, channelInfo, channelId })).key, event });
          continue;
        }
        const item = await handleEvent(event, { channelId, channelInfo, missed: true });
        if (item?.type === "missed") items.push({ ...item, open: open.has(event.id), tries: open.get(event.id)?.tries ?? 0, began: open.get(event.id)?.began === true });
      }
      if (pool.stopping) return;
      const { turns, gaveUp, left, drop } = planMissed(items, { posts });
      const answering = new Set(turns.flat().map((item) => item.event.id));
      // Gone from the relay, too old, or not for this agent any more.
      const over = [...open.keys()].filter((id) => !answering.has(id));
      await inbox.finish([...over, ...[...gaveUp, ...left, ...drop].map((item) => item.event.id)]);
      if (items.length) log.log?.(`missed messages: ${answering.size} answered in ${turns.length} turn(s), ${gaveUp.length} given up, ${left.length} over the limit, ${drop.length} need nothing`);
      for (const turn of turns) {
        // All at once, without waiting: they become one batch.
        for (const { event, scope, route, handler, began } of turn) {
          if (inbox.accept(event)) void handlers.enqueue(scope.key, { ...event, missed: began ? "restart" : "off" }, { handler, route, scope }).catch((error) => log.warn?.(`missed message: ${error.message}`));
        }
      }
      await tellMissed(gaveUp, () => "I stopped twice while working on your last message here, so I'm not trying it a third time. Send it again if you still need it.");
      await tellMissed(left, (count) => `I was off, and more was waiting than I answer afterwards, so I left out ${count === 1 ? "one message" : `${count} messages`} here. Send again what you still need.`);
      caughtUp();
    } catch (error) {
      if (pool.stopping) return;
      const delay = MISSED_RETRY_DELAYS_MS[Math.min(attempt, MISSED_RETRY_DELAYS_MS.length - 1)];
      log.warn?.(`missed messages: ${error.message}; asking again in ${Math.round(delay / 1000)}s`);
      missedTimer = setTimeout(() => void answerMissed(attempt + 1), delay);
      missedTimer.unref?.();
    }
  }

  /** One line per conversation; a delegated worker chat gets none (it would read as the result). */
  async function tellMissed(items, text) {
    const byKey = new Map();
    for (const item of items) byKey.set(item.scope.key, [...(byKey.get(item.scope.key) ?? []), item]);
    for (const [key, group] of byKey) {
      const { scope } = group[0];
      if (config.noOrchestrate || wantedFor(await settingsProvider(scope).catch(() => ({})), key, scope.channelId).noOrchestrate === true) continue;
      await chatReply(scope, text(group.length)).catch((error) => log.warn?.(`missed messages: ${error.message}`));
    }
  }

  /** From now on this runner hears everything itself: note how far. */
  function caughtUp() {
    const beat = () => inbox.heard(relay.heardAt ?? 0);
    void beat();
    beatTimer = setInterval(beat, BEAT_MS);
    beatTimer.unref?.();
  }

  /**
   * One turn through quota recovery. `baseOptions` are the pool options the
   * turn would run with anyway; recovery may add a target (backup runtime or
   * back to the primary), a history note, or a continuation batch.
   */
  async function runRecoverable({ scope, batch, kind, pickResult = null, baseOptions = {}, isWorker = false, resumeEntry = null }) {
    if (!recovery.enabled) return pool.runTurn(scope, batch, baseOptions);
    const primaryTarget = await targetFor(scope);
    const primary = targetSpec(primaryTarget, { model: pickResult?.model || env.BUZZ_ACP_MODEL || "", effort: pickResult?.effort || env.BUZZ_ACP_EFFORT || "" });
    let worker = isWorker;
    if (!worker && kind === "wake" && scope?.channelId) {
      const settings = await settingsProvider(scope).catch(() => ({}));
      worker = config.noOrchestrate || wantedFor(settings, scope.key, scope.channelId).noOrchestrate === true;
    }
    return recovery.execute({
      scope,
      batch,
      primary,
      kind,
      isWorker: worker,
      resumeEntry,
      turnId: baseOptions.turnId,
      run: (overrides = {}) => {
        const target = overrides.target;
        const targetOptions = multiRuntime && target
          ? {
            target: target.target,
            // The backup runs its own model; the chat's model/effort belong to the primary.
            ...(target.target !== primary?.target ? { targetModel: target.model, picks: { accepted: true, model: target.model, effort: "", picked: {} } } : {}),
          }
          : {};
        return pool.runTurn(scope, overrides.batch ?? batch, {
          ...baseOptions,
          ...targetOptions,
          ...(overrides.onLimit ? { onLimit: overrides.onLimit } : {}),
          ...(overrides.runtimeSwitch ? { runtimeSwitch: true, historyNote: overrides.historyNote ?? "" } : {}),
        });
      },
    });
  }

  /** Fire a pending auto-resume (coordinator timer): replay the stored batch, or continue the turn. */
  async function dispatchResume(entry) {
    const scope = {
      kind: entry.scopeKind || (entry.root ? "thread" : "channel"),
      channelId: entry.channelId,
      ...(entry.root ? { root: entry.root } : {}),
      key: entry.scopeKey,
      ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    };
    return handlers.beginRecovery(scope.key, async (active) => {
      const settings = await settingsProvider(scope).catch(() => ({}));
      if (config.noOrchestrate || wantedFor(settings, scope.key, scope.channelId).noOrchestrate === true) return "skipped";
      const channelInfo = channelDirectory.channelInfo(entry.channelId) ?? {};
      const events = entry.replayEvents ?? [];
      const batch = { events, cancelledEvents: [], scope, channelInfo, scopeKey: scope.key, ...(entry.mode === "replay" && events.length ? {} : { recoveryPrompt: CONTINUE_PROMPT }) };
      const pickResult = await applyTurnPicks({
        events,
        agentPubkey: identity.agentPubkey,
        ownerPubkey: identity.ownerPubkey,
        settings,
        key: scope.key,
        channelKey: scope.channelId,
        sessionId: pool.scopes.get(scope.key)?.sessionId,
        agentDir: config.agentDir,
        noOrchestrate: config.noOrchestrate,
      }).catch(() => null);
      log.log?.(`${scope.key}: quota recovery resuming (${entry.mode}, attempt ${entry.attempt})`);
      return runRecoverable({
        scope,
        batch,
        kind: "resume",
        resumeEntry: entry,
        pickResult,
        baseOptions: { ...active, route: scope.key, ...(pickResult?.accepted ? { picks: { ...pickResult, moveTo: undefined } } : {}) },
      });
    });
  }

  const control = options.control === false || (!config.controlDir && !config.controlSock)
    ? null
    : await serveControl({ pool, recovery, controlDir: config.controlDir, sockPath: config.controlSock, freshDir: config.freshDir, drivers: options.driverInfo ?? {}, build: options.build ?? "native", wake: wakeScanner ? (request) => wakeScanner.submit(request) : null, busy: () => ({ keys: [...(pool.busyKeys?.() ?? []), ...handlers.busyKeys()], wakes: wakeScanner?.busyCount() ?? 0, wakeScopes: [...(wakeScanner?.activeScopes ?? [])] }) });

  const observerSubIds = [];
  return {
    config,
    identity,
    relay,
    channels: channelDirectory,
    pool,
    queue: handlers,
    control,
    recovery,
    wakes: wakeScanner,
    handleEvent,
    async start() {
      await inbox.load();
      let channels = [];
      if (typeof relay.query === "function") {
        // An unreachable relay fails here, as before (systemd restarts the runner). Once connected,
        // a refused query is retried: right after a reboot the relay can rate-limit or drop for a few seconds.
        await relay.connect?.();
        const delays = options.membershipQueryRetryDelaysMs ?? STARTUP_MEMBERSHIP_RETRY_DELAYS_MS;
        for (let attempt = 0; ; attempt++) {
          try {
            const records = await relay.query({ kinds: [39002], "#p": [identity.agentPubkey], limit: 500 });
            channels = records.filter((event) => (event.tags ?? []).some((tag) => tag?.[0] === "p" && tag[1] === identity.agentPubkey))
              .map((event) => event.tags?.find((tag) => tag?.[0] === "d")?.[1]).filter(Boolean);
            channelsKnown = true;
            break;
          } catch (error) {
            if (attempt >= delays.length) { (options.log ?? console).warn?.(`channel memberships unavailable: ${error.message}`); break; }
            await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
          }
        }
      }
      await channelDirectory.start({ channelIds: [...new Set(channels)], replayFloor: config.replayFloor });
      if (config.observerEnabled && identity.ownerPubkey && typeof activity.handleControl === "function") {
        const id = relay.subscribeObserverControl?.(observerControlFilter({ agentPubkey: identity.agentPubkey, ownerPubkey: identity.ownerPubkey }));
        if (id) observerSubIds.push(id);
      }
      relay.startPresence?.();
      wakeScanner?.start();
      // Claude timers saved before a restart: reopen their sessions before they are due, deliver lost wakeups.
      await pool.startTimers?.().catch((error) => log.warn?.(`runtime timers: ${error.message}`));
      // After the channel directory: a resume due while the runner was down needs live relay queries.
      if (recovery.enabled) await recovery.start().catch((error) => log.warn?.(`quota recovery: ${error.message}`));
      // Not waited for: a slow relay must not keep the agent from starting. When startup couldn't
      // read the channels, their list comes in through the membership subscription.
      if (answersMissed) {
        if (channelsKnown) void answerMissed();
        else {
          missedTimer = setTimeout(() => void answerMissed(), MISSED_RETRY_DELAYS_MS[1]);
          missedTimer.unref?.();
        }
      }
      return this;
    },
    async stop() {
      pool.stopping = true;
      clearInterval(beatTimer);
      clearTimeout(missedTimer);
      await recovery.stop().catch(() => {});
      pool.stopMemoryWaits?.();
      await wakeScanner?.stop();
      for (const id of observerSubIds.splice(0)) relay.closeSubscription?.(id);
      await channelDirectory.stop();
      await control?.close();
      await pool.close();
      await runtimeTimers.flush?.();
      // The turns just closed still say how they ended.
      await new Promise((resolve) => setImmediate(resolve));
      if (beatTimer) void inbox.heard(relay.heardAt ?? 0);
      await inbox.close();
      if (!options.driverSet) await driverSet.shutdown();
      await relay.close?.();
    },
  };
}

function withExitCode(error, exitCode) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  wrapped.exitCode = exitCode;
  return wrapped;
}

/**
 * Start the runner. Rejections carry `exitCode`: EXIT_CONFIG (78, systemd
 * stops restarting) only for unusable config/identity; anything else (relay
 * down, auth hiccup, socket error) is EXIT_TRANSIENT after every opened
 * resource is closed, so the process exits instead of hanging and systemd
 * restarts it.
 */
/**
 * Custom runtimes are opt-in per agent: buzz-host writes BUZZ_HOST_CUSTOM_RUNTIMES=1 into the runtime.env of the
 * owner's own host agents only, so an agent set up before custom runtimes existed (or a guest's) never runs one.
 */
export function applyCustomRuntimeOptIn(env) {
  if (env.BUZZ_HOST_CUSTOM_RUNTIMES !== "1") env.BUZZ_HOST_NO_CUSTOM_RUNTIMES = "1";
  return env;
}

export async function main(argv = process.argv.slice(2), { env = process.env, runnerOptions = {}, log = console, signals = true } = {}) {
  applyCustomRuntimeOptIn(env);
  let config;
  let identity;
  try {
    config = loadConfig(env);
    identity = loadIdentity(config);
    if (argv[0] && argv[0] !== identity.agentPubkey) throw new Error("runner pubkey argument does not match BUZZ_HOST_AGENT");
  } catch (error) {
    throw withExitCode(error, EXIT_CONFIG);
  }
  let runner;
  try {
    runner = await createRunner({ env, config, identity, log, memoryCheck: memoryCheckFrom(config), ...runnerOptions });
    await runner.start();
  } catch (error) {
    await runner?.stop().catch((stopError) => log.warn?.(`native runner: cleanup after failed start: ${stopError.message}`));
    throw withExitCode(error, EXIT_TRANSIENT);
  }
  if (signals) {
    const stop = async () => { await runner.stop().catch(() => {}); process.exitCode = 0; };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
  log.log?.(`native runner started for ${identity.agentPubkey.slice(0, 8)} (driver: ${nativeDriverMode(env) || defaultTargetOf(config) || "none"})`);
  return runner;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`native runner: ${error.message}`);
    process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : EXIT_TRANSIENT;
  });
}
