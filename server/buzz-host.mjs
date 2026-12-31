#!/usr/bin/env node
// buzz-host: a self-hosted provider for Buzz "remote" agents.
//
// Buzz's remote agent type (the same contract Builderlab uses) calls
// provision → activate → profile / instructions / remove. This server keeps
// each agent's key on this machine and runs it with the native runner
// (runner/main.mjs) as a systemd user unit (buzz-agent@<pubkey>.service), so
// agents answer while the owner's laptop is closed. On macOS the same agent runs as a launchd LaunchAgent
// (service-manager.mjs).
//
// Transport: JSON over WebSocket on 127.0.0.1, published to the tailnet with
// `tailscale serve`, which adds the caller's Tailscale-User-Login header. Only
// logins listed in config.json are served. A second listener (guestPort) takes
// access tokens instead, for public tunnels (Funnel, zrok, any wss:// proxy):
// guest tokens, and admin tokens for an owner whose devices are not on the
// tailnet. With no allowLogins the tailnet listener is not started at all.
// No dependencies beyond Node.

import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { replaceFile } from "./atomic-write.mjs";
import { createAttention } from "./attention.mjs";
import { startedAgain } from "./host-stopped.mjs";
import { createUpdateService } from "./host-update.mjs";
import { createMcpServer } from "./mcp-server.mjs";
import { createMemory } from "./memory.mjs";
import { createPluginSwitches } from "./plugin-switches.mjs";
import { createPluginTools, GUEST_PLUGINS } from "./plugin-tools.mjs";
import { PLUGINS } from "./plugin-tools-list.mjs";
import { createOrchestrator, ORCHESTRATOR_TOOLS, TURN_SIGNALS } from "./orchestrator.mjs";
import { createSidebarWorkspaces } from "./sidebar-workspaces.mjs";
import { createRelayWatcher } from "./attention-relay.mjs";
import { createDelegateExecutor } from "./delegate-executor.mjs";
import {
  configuredOwner,
  createDiscoveryPublisher,
  discoveryRelays,
  loadMachineId,
  loadMachineKey,
  machineName,
  parseOwnerProof,
  parsePubkey,
  readIrohAddr,
  inviteRoutes,
  readRoutes,
} from "./discovery.mjs";
import { createLinkManager } from "./links.mjs";
import { approveDevice, listDevices, removeDevice, renameDevice } from "./gateway-devices.mjs";
import * as gatewayPairing from "./gateway-pairing.mjs";
import {
  autoPairPolicy,
  createPairingService,
  linksDueForRenewal,
  machineIdentity,
  pairAndSave,
} from "./pairing.mjs";
import { catalogs, forComposer, probe as probeAcp, formatTarget, parseTarget, resolveChatSettings, toModelList, toModels } from "./catalog.mjs";
import {
  createDirectory as createHostDirectory,
  deletePath as deleteHostPath,
  fsOptionsForSession,
  listDirectory as listHostDirectory,
  readFile as readHostFile,
  renamePath as renameHostPath,
  writeFile as writeHostFile,
} from "./fs.mjs";
import { proxyControl as routeControl } from "./control.mjs";
import { claudeState } from "./runner/claude-switch.mjs";
import * as desktop from "./desktop/desktop.mjs";
import { acquire as leaseAcquire, release as leaseRelease, publicView } from "./desktop/lease.mjs";
import { acceptUpgrade, bridge as rfbBridge } from "./desktop/rfb-bridge.mjs";
import { snapshot as desktopSnapshot } from "./desktop/snapshot.mjs";
import {
  agentWorkspaceDir,
  assertSandboxRestrictions,
  createRunnerManager,
  isSandboxed,
  normalizeAllowlist,
  agentRecordFields,
  normalizeRespondTo,
  normalizeRunner,
} from "./sandbox/index.mjs";
import { createMcpRpc, MCP_UNSERIALIZED } from "./connectors/mcp-rpc.mjs";
import {
  assertAgentAccess,
  assertMethodAllowed,
  assertSandboxedShare,
  buildInviteUrl,
  canAccessAgent,
  createAuthRateLimiter,
  createTokenStore,
  assertGuestDesktop,
  assertOwnerSession,
  desktopTicketTokenAllowed,
  enforceGuestSettings,
  findIdleDesktops,
  guestRuntimeLimit,
  isGuestAgentFor,
  isTokenExpired,
  isValidDesktopTicket,
  parseListenerConfig,
  sandboxDesktopAllowed,
} from "./auth.mjs";
import { createServiceManager, ensurePrivateDir, runDir, runtimeBase } from "./service-manager.mjs";
import { createIdleRestarter } from "./agent-restart.mjs";
import { CLAUDE_RPC_VERSION, createClaudeRpc, createClaudeSwitch } from "./claude-rpc.mjs";
import { createIrohSupervisor } from "./iroh-supervisor.mjs";
import { isCustomRuntime, isSupportedRuntime, nativeDriverMode, runtimeList, runtimeListTitle, RUNTIME_TITLES, runtimeProblem } from "./runner/drivers/registry.mjs";
import { publicView as customRuntimeView, readDefinitions, resolveCustom } from "./runner/drivers/custom-runtimes.mjs";
import { probeClaudeCatalog } from "./runner/drivers/claude/probe.mjs";
import { createHostEvents, emitForMethod, EVENTS_VERSION } from "./host-events.mjs";
import { createRecoveryRpc, hostRecoveryDir, normalizeQuotaRecovery, quotaRecoveryEnv, storedQuotaRecovery } from "./quota-recovery.mjs";
import { createRuntimeTimersHost, createRuntimeTimersRpc } from "./runtime-timers-host.mjs";
import { readDenialSummary } from "./runner/scheduler-denials.mjs";
import { nativeRuntimeStatus, resolveTarget, runtimeTitle, targetEnv } from "./runner/drivers/acp/targets.mjs";
import { dropInheritedPicks, setChatPick } from "./runner/session/runtimes.mjs";
import {
  clientIpFromForwardedFor,
  createFragmentBuffer,
  createGuestSocketRegistry,
  createIdleWatch,
  GUEST_IDLE_TIMEOUT_MS,
  MAX_GUEST_SOCKETS,
  MAX_MESSAGE_BYTES,
  MAX_UNAUTHENTICATED_GUEST_SOCKETS,
  isLoopbackAddress,
  closeWebSocket,
  watchWebSocket,
} from "./ws-security.mjs";

const run = promisify(execFile);
const HOME = os.homedir();
const LIB = path.join(HOME, ".local/lib/buzz-host");
const DATA = path.join(HOME, ".local/share/buzz-host/agents");
// Release updates (bundle installs; git-deployed hosts report managed: false).
const hostUpdates = createUpdateService({ run });
const WORK = path.join(HOME, "buzz-agents");
const CONFIG = path.join(HOME, ".config/buzz-host/config.json");
const BIN = path.join(LIB, "bin");
const VERSION = 2;
// macOS has no XDG_RUNTIME_DIR: use the short per-user base service-manager.mjs
// picks, and export it so every child (agent-run, docker-run, …) agrees.
if (process.platform === "darwin" && !process.env.XDG_RUNTIME_DIR) process.env.XDG_RUNTIME_DIR = runtimeBase();
const RUN_DIR = runDir();
// Agent desktops (Xvnc + Xfce + cua-driver, bwrap) exist on Linux hosts only.
const DESKTOP_SUPPORTED = process.platform === "linux";
function assertDesktopSupported() {
  if (!DESKTOP_SUPPORTED)
    throw new Error(`Agent desktops are not supported on ${process.platform === "darwin" ? "macOS" : process.platform} hosts`);
}
const plainServices = createServiceManager();
/** Claude on or off for this computer (claude-rpc.mjs). */
const claudeSwitch = createClaudeSwitch({ env: () => process.env, services: plainServices, listMetas: () => listAllMetas(), onSwitched: () => tellRunners({}) });
const heldByClaudeSwitch = async (pubkey) => claudeSwitch.holds(await meta(pubkey).catch(() => null));
// While Claude is off, no save, tool switch or start-up step starts a Claude agent.
const services = {
  ...plainServices,
  async enableAndStart(pubkey) {
    if (!(await heldByClaudeSwitch(pubkey))) await plainServices.enableAndStart(pubkey);
  },
  async restart(pubkey) {
    if (!(await heldByClaudeSwitch(pubkey))) await plainServices.restart(pubkey);
  },
};
// Saving an agent's settings or instructions restarts it when its turns end,
// not in the middle of one (BUZZHOST_IDLE_POLL_MS is for tests).
let idleRestarter = null;
const restartWhenIdle = (pubkey, name) => {
  idleRestarter ??= createIdleRestarter({
    services,
    runDir: RUN_DIR,
    ...(Number(process.env.BUZZHOST_IDLE_POLL_MS) > 0 ? { pollMs: Number(process.env.BUZZHOST_IDLE_POLL_MS) } : {}),
    log: (line) => console.log(`settings restart: ${line}`),
  });
  return idleRestarter.request(pubkey, name);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// What an agent saved without a setting of its own runs at (was 4), and what new ones start at.
const DEFAULT_CONCURRENCY = 2;
const NEW_AGENT_CONCURRENCY = 2;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 16;

// Route one control request to `pubkey`'s runner.
function proxyControl(pubkey, request, timeoutMs = 10_000, notRunning = { cancelled: false }) {
  return routeControl(RUN_DIR, pubkey, request, timeoutMs, notRunning);
}

/** Where an agent's runner keeps scheduler-denials.json: a sandboxed runner's agent dir is
 *  /run/buzz-sandbox/agent in its container, i.e. <run dir>/sandbox/<pk16>/agent here. */
function denialsDir(pubkey, m) {
  return isSandboxed(m) ? path.join(RUN_DIR, "sandbox", pubkey.slice(0, 16), "agent") : dir(pubkey);
}

/** The recovery.* RPCs for one agent (live runner over its control socket, else its state file). */
function recoveryRpc(pubkey, m) {
  return createRecoveryRpc({
    proxy: (request, notRunning) => proxyControl(pubkey, request, 10_000, notRunning),
    agentDir: hostRecoveryDir(dir(pubkey), m),
  });
}

const HEX64 = /^[0-9a-f]{64}$/;
const MODEL = /^[A-Za-z0-9._:/@+-]{0,200}$/;
// An effort level as runtimes name them ("low", "high", "xhigh"); "" = the runtime's default.
const EFFORT = /^[a-z0-9-]{0,32}$/;
const MAX_INSTRUCTIONS = 64 * 1024;

// ---------- Hermes profiles ----------
// A Hermes agent runs on one profile: a Hermes home with its own config,
// memory, skills, sessions and provider sign-ins. "" is the default profile
// (~/.hermes); others are ~/.hermes/profiles/<name>, chosen with HERMES_HOME as
// Buzz's own Hermes plugin does. The profile's gateway runs the agent's tools,
// so the profile needs the buzz-host-session-env plugin (see ensureSessionEnv).
const HERMES = path.join(HOME, ".local/bin/hermes");
const HERMES_ROOT = path.join(HOME, ".hermes");
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SESSION_ENV = "buzz-host-session-env";
const hermesHome = (profile) => (profile ? path.join(HERMES_ROOT, "profiles", profile) : HERMES_ROOT);
const profileArgs = (profile) => (profile ? ["-p", profile] : []);

/** `hermes profile list`'s table: name, default model, gateway state. */
function parseProfiles(text) {
  const rows = [];
  for (const raw of text.split("\n")) {
    const cells = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\s*◆?/, "").trim().split(/\s{2,}/);
    if (cells.length < 3 || cells[0] === "Profile" || !PROFILE.test(cells[0])) continue;
    rows.push({ name: cells[0], model: cells[1] === "—" ? "" : cells[1], gateway: cells[2] });
  }
  return rows;
}
let profileCache;
async function hermesProfiles(fresh = false) {
  if (!fresh && profileCache && Date.now() - profileCache.at < 30_000) return profileCache.rows;
  const { stdout } = await run(HERMES, ["profile", "list"], { timeout: 60_000, maxBuffer: 1 << 20 });
  profileCache = { at: Date.now(), rows: parseProfiles(stdout) };
  return profileCache.rows;
}
async function checkProfile(profile) {
  if (!profile) return;
  const known = async (fresh) => (await hermesProfiles(fresh)).some((row) => row.name === profile);
  if (!(await known(false)) && !(await known(true)))
    throw new Error(`There is no Hermes profile "${profile}" on this server`);
}

/** Puts buzz-host's Hermes plugin in the profile and enables it there. Hermes
 * runs an agent's commands in the profile's gateway, outside agent-run's env;
 * the plugin gives each buzz-host session its agent (BUZZHOST_AGENT), which
 * the `buzz` CLI needs to post. Plugins are per profile and opt-in. Enabling
 * reloads the gateway's plugins in place; sessions keep running. */
const sessionEnvReady = new Set();
async function ensureSessionEnv(profile) {
  if (sessionEnvReady.has(profile)) return;
  const source = path.join(LIB, "hermes-plugin", SESSION_ENV);
  const target = path.join(hermesHome(profile), "plugins", SESSION_ENV);
  const files = (await fs.readdir(source, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile())
    .map((e) => e.name);
  if (!files.length) throw new Error(`buzz-host's Hermes plugin is missing (${source}); run deploy.sh`);
  const same = await Promise.all(
    files.map(async (name) => {
      const [a, b] = await Promise.all([
        fs.readFile(path.join(source, name)),
        fs.readFile(path.join(target, name)).catch(() => undefined),
      ]);
      return b !== undefined && a.equals(b);
    }),
  );
  if (!same.every(Boolean)) {
    await fs.rm(target, { recursive: true, force: true });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(source, target, { recursive: true, filter: (from) => !from.includes("__pycache__") });
  }
  const { stdout } = await run(HERMES, [...profileArgs(profile), "config", "get", "plugins.enabled"], {
    timeout: 60_000,
  }).catch(() => ({ stdout: "" }));
  if (!stdout.split("\n").some((line) => line.replace(/^[\s-]+/, "").trim() === SESSION_ENV))
    await run(HERMES, [...profileArgs(profile), "plugins", "enable", SESSION_ENV, "--no-allow-tool-override"], {
      timeout: 120_000,
    }).catch((error) => {
      throw new Error(
        `Could not enable ${SESSION_ENV} in Hermes profile ${profile || "default"}: ${(error.stderr || error.message).trim().slice(0, 300)}`,
      );
    });
  sessionEnvReady.add(profile);
}

function parseConfig(raw, file = CONFIG) {
  const { allowLogins, guestPort } = parseListenerConfig(raw, file);
  return {
    port: raw.port ?? 8457,
    // Dedicated localhost listener for public tunnel traffic (Tailscale Funnel,
    // zrok, any wss:// proxy). Ignores Tailscale-User-Login headers completely
    // and requires an access token (guest bhg_ or admin bha_).
    guestPort,
    // Where the token listener binds: loopback by default (reach it through
    // Tailscale Serve/Funnel, SSH or iroh); "0.0.0.0" (`buzz-host up --lan`)
    // also takes LAN connections, still token-gated.
    guestHost: parseGuestHost(raw.guestHost),
    publicGuestUrl: raw.publicGuestUrl ?? "",
    maxGuestDesktops: Number.isInteger(raw.maxGuestDesktops) && raw.maxGuestDesktops >= 0 ? raw.maxGuestDesktops : 1,
    guestDesktopIdleMs:
      Number.isFinite(raw.guestDesktopIdleMs) && raw.guestDesktopIdleMs >= 0
        ? raw.guestDesktopIdleMs
        : 15 * 60_000,
    // The owner's own agents' desktops: stopped after this long with no
    // viewer, no take-over and no computer tool use; 0 keeps them running.
    // The next computer tool call or view starts the desktop again.
    desktopIdleMs:
      Number.isFinite(raw.desktopIdleMs) && raw.desktopIdleMs >= 0 ? raw.desktopIdleMs : 30 * 60_000,
    // A public guest socket that never authenticates is closed after this long.
    guestSocketIdleMs:
      Number.isFinite(raw.guestSocketIdleMs) && raw.guestSocketIdleMs > 0
        ? raw.guestSocketIdleMs
        : GUEST_IDLE_TIMEOUT_MS,
    guestMaxSockets:
      Number.isInteger(raw.guestMaxSockets) && raw.guestMaxSockets > 0
        ? raw.guestMaxSockets
        : MAX_GUEST_SOCKETS,
    guestMaxUnauthenticated:
      Number.isInteger(raw.guestMaxUnauthenticated) && raw.guestMaxUnauthenticated >= 0
        ? raw.guestMaxUnauthenticated
        : MAX_UNAUTHENTICATED_GUEST_SOCKETS,
    allowLogins,
    allowOrigins: new Set(
      raw.allowOrigins ?? [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
      ],
    ),
    // Communities agents may join; empty means any wss:// URL.
    allowCommunities: new Set(raw.allowCommunities ?? []),
    // Machine discovery (discovery.mjs): an encrypted status event per owner
    // on their relay. `discovery: false` turns it off.
    discovery: raw.discovery !== false,
    // Whether the app may hand Claude's sign-in a pasted code (claude.signin.code). Off unless set: it isn't
    // settled that Anthropic's terms allow it.
    claudePasteCode: raw.claudePasteCode === true,
    discoveryIntervalMs:
      Number.isFinite(raw.discoveryIntervalMs) && raw.discoveryIntervalMs >= 5_000 ? raw.discoveryIntervalMs : 45_000,
    // Zero-agent discovery (discovery.mjs): the machine's owner, their
    // relays and the owner's attestation of the machine key.
    ownerPubkey: typeof raw.ownerPubkey === "string" ? raw.ownerPubkey : undefined,
    discoveryRelays: discoveryRelays(raw),
    ownerAuth: Array.isArray(raw.ownerAuth) ? raw.ownerAuth : undefined,
    machineId: typeof raw.machineId === "string" ? raw.machineId : undefined,
    machineName: typeof raw.machineName === "string" ? raw.machineName : undefined,
    publicUrl: typeof raw.publicUrl === "string" ? raw.publicUrl : undefined,
    // Optional Iroh QUIC -> guestPort sidecar (buzz-host-iroh).
    iroh: raw.iroh !== false,
    irohBin: typeof raw.irohBin === "string" ? raw.irohBin.trim() : "",
    irohMaxStreams:
      Number.isInteger(raw.irohMaxStreams) && raw.irohMaxStreams > 0
        ? raw.irohMaxStreams
        : undefined,
  };
}

function parseGuestHost(value) {
  if (value === undefined || value === null || value === "") return "127.0.0.1";
  if (value === "127.0.0.1" || value === "0.0.0.0") return value;
  throw new Error(`${CONFIG}: guestHost must be "127.0.0.1" (default) or "0.0.0.0" (LAN)`);
}

/** Merge `changes` into config.json on disk (the owner's other keys kept). */
async function updateConfigFile(changes) {
  const raw = JSON.parse(await fs.readFile(CONFIG, "utf8"));
  await writePrivate(CONFIG, `${JSON.stringify({ ...raw, ...changes }, null, 2)}\n`);
}

async function loadConfig() {
  return parseConfig(JSON.parse(await fs.readFile(CONFIG, "utf8")));
}

// ---------- agent storage ----------

const dir = (pubkey) => path.join(DATA, pubkey);
function checkPubkey(pubkey) {
  if (typeof pubkey !== "string" || !HEX64.test(pubkey))
    throw new Error("Invalid agent pubkey");
  return pubkey;
}
async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}
async function writePrivate(file, text) {
  await replaceFile(file, text);
}
async function meta(pubkey) {
  const value = await readJson(path.join(dir(pubkey), "meta.json"), undefined);
  if (!value) throw new Error("Agent not found on this host");
  return value;
}
async function saveMeta(pubkey, value) {
  await writePrivate(
    path.join(dir(pubkey), "meta.json"),
    JSON.stringify(value, null, 2),
  );
}

function checkCommunity(config, community) {
  let url;
  try {
    url = new URL(community);
  } catch {
    throw new Error("Invalid community URL");
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:")
    throw new Error("Community must be a ws(s):// URL");
  if (config.allowCommunities.size && !config.allowCommunities.has(community))
    throw new Error(`This host does not serve the community ${community}`);
  return community;
}

function checkConcurrency(value, fallback = DEFAULT_CONCURRENCY) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_CONCURRENCY || n > MAX_CONCURRENCY) {
    throw new Error(`Concurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}`);
  }
  return n;
}

/** Refuse a runtime this host can't run, saying so plainly for Codex. */
function checkRuntime(runtime) {
  const problem = runtimeProblem(runtime);
  if (problem) throw new Error(problem);
}

/** An agent's saved runtime and Hermes profile, as they are (it may be one hosts no longer run). */
const runtimeOf = (m) => ({ runtime: m.runtime, profile: m.runtime === "hermes" && !isSandboxed(m) ? m.profile || "" : "" });

function settingsFrom(input, previous = {}) {
  const runtime = input?.runtime ?? previous.runtime ?? "claude";
  checkRuntime(runtime);
  const model = String(input?.model ?? previous.model ?? "").trim();
  if (!MODEL.test(model)) throw new Error("Invalid model id");
  // Effort levels belong to a runtime: a runtime change drops a stored level it didn't ask for.
  let effort = String(input?.effort ?? (runtime === previous.runtime ? previous.effort ?? "" : "")).trim().toLowerCase();
  if (effort === "default") effort = "";
  if (!EFFORT.test(effort)) throw new Error("Invalid effort level");
  const respondTo = normalizeRespondTo(input?.respondTo, previous.respondTo ?? "owner-only");
  const respondToAllowlist =
    respondTo === "allowlist"
      ? normalizeAllowlist(input?.respondToAllowlist, previous.respondToAllowlist ?? [])
      : [];
  const runner = normalizeRunner(input?.runner, respondTo, previous.runner ?? "host");
  if (isCustomRuntime(runtime) && runner !== "host") throw new Error(`${runtimeListTitle(runtime)} is a custom runtime: it runs only on the host runner, not in the Docker sandbox`);
  // Only host-native Hermes agents use host Hermes profiles; sandboxed Hermes uses its own container home.
  const kept = runtime === previous.runtime ? previous.profile : "";
  let profile =
    runtime === "hermes" && runner === "host" ? String(input?.profile ?? kept ?? "").trim() : "";
  if (profile === "default") profile = "";
  if (profile && !PROFILE.test(profile)) throw new Error("Invalid Hermes profile name");
  const concurrency = checkConcurrency(input?.concurrency, previous.concurrency ?? DEFAULT_CONCURRENCY);
  // Quota recovery: auto-resume on unless explicitly false; backup off unless set; never the primary as backup.
  const quotaRecovery = normalizeQuotaRecovery(input?.quotaRecovery, previous.quotaRecovery, { runtime, runner });
  // No runtime-scheduler setting (owner decision 2026-12-12): Claude's own timers are always
  // allowed and shown to the owner; an old app's `allowRuntimeSchedulers` is ignored.
  return { runtime, model, effort, profile, concurrency, runner, respondTo, respondToAllowlist, quotaRecovery };
}
function checkInstructions(text) {
  if (typeof text !== "string") throw new Error("Instructions must be text");
  if (Buffer.byteLength(text) > MAX_INSTRUCTIONS)
    throw new Error("Instructions are longer than 64 KiB");
  return text;
}

// Single-quoted for bash `source`; values are validated, quoting is defense.
const sq = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/** The host folder mounted at a sandboxed agent's /workspace (and its sidecar
 *  desktop's): a guest's shared ~/buzz-sandboxes/<tokenId> for that guest's
 *  owner-only agents, else the agent's own ~/buzz-agents/<pubkey>. */
const workspaceDirOf = (pubkey, m) => agentWorkspaceDir(pubkey, m, { homeDir: HOME, workDir: WORK });
const sandboxDesktopOpts = (pubkey, m) =>
  isSandboxed(m) ? { sandboxed: true, workspaceDir: workspaceDirOf(pubkey, m) } : { sandboxed: false };

async function writeRuntimeEnv(pubkey, m) {
  const sandboxed = isSandboxed(m);
  const runner = m.runner || "host";
  const respondTo = normalizeRespondTo(m.respondTo, "owner-only");
  const allowlist = respondTo === "allowlist" ? normalizeAllowlist(m.respondToAllowlist, []) : [];
  if (sandboxed) {
    assertSandboxRestrictions(m);
    await runnerManager.prepareAgent(pubkey, { ...m, runner, respondTo, respondToAllowlist: allowlist });
  } else {
    await runnerManager.cleanupAgent(pubkey).catch(() => {});
  }
  const profile = m.runtime === "hermes" && !sandboxed ? m.profile || "" : "";
  if (m.runtime === "hermes" && !sandboxed) await ensureSessionEnv(profile);
  const concurrency = checkConcurrency(m.concurrency, DEFAULT_CONCURRENCY);
  const lines = {
    BUZZ_HOST_RUNNER: runner,
    // For a rollback: releases up to v0.1.5 pick the runner by this.
    BUZZ_HOST_HARNESS: "native",
    BUZZ_HOST_RUNTIME: m.runtime,
    BUZZ_RUNNER_DRIVER: nativeDriverMode(process.env) === "mock" ? "mock" : undefined,
    // docker-run mounts this at /workspace (and re-validates it).
    BUZZ_SANDBOX_WORKSPACE_DIR: sandboxed ? workspaceDirOf(pubkey, { ...m, runner, respondTo }) : undefined,
    // The owner's own sandboxed agents may get extra folders (sandbox-mounts, `buzz-host mounts`);
    // docker-run refuses them without this line, so a guest's agent never has one.
    BUZZ_SANDBOX_OWNER_MOUNTS: sandboxed && !(await isGuestAgent(m)) ? "1" : undefined,
    BUZZ_RELAY_URL: m.community,
    BUZZ_ACP_AGENT_OWNER: m.owner,
    BUZZ_ACP_AGENTS: String(concurrency),
    BUZZ_ACP_MODEL: m.model || undefined,
    // The agent's default effort (native runner); a chat's /effort or a composer pick wins.
    BUZZ_ACP_EFFORT: m.effort || undefined,
    BUZZ_ACP_RESPOND_TO: respondTo,
    BUZZ_ACP_RESPOND_TO_ALLOWLIST: allowlist.length ? allowlist.join(",") : undefined,
    // The Hermes profile: hermes-acp and its gateway session use this home.
    HERMES_HOME: profile ? hermesHome(profile) : undefined,
    BUZZ_HOST_HERMES_PROFILE: profile || undefined,
    // Custom runtimes (`buzz-host runtimes`) are the owner's: opt-in, so only the owner's own host agents run one
    // (the runner treats a runtime.env without this line as "none").
    BUZZ_HOST_CUSTOM_RUNTIMES: (await customRuntimesFor(m)) ? "1" : undefined,
    // A guest's agent on the host runner (one the admin made for a guest): Claude timers capped, as in a sandbox.
    BUZZ_HOST_GUEST_TIMER_CAPS: (await isGuestAgent(m)) ? "1" : undefined,
    // The "Hand out tasks" switch: the runner then tells it to keep its owner's DM free (prompt/format.mjs).
    BUZZ_HOST_ORCHESTRATE: m.orchestrate === true ? "1" : undefined,
    // Quota recovery: auto-resume always explicit (1/0), backup lines only when set.
    ...quotaRecoveryEnv(sandboxed ? { ...storedQuotaRecovery(m.quotaRecovery), backupProfile: "" } : m.quotaRecovery),
    BUZZ_ACP_SYSTEM_PROMPT_FILE: m.hasInstructions
      ? path.join(dir(pubkey), "instructions.md")
      : undefined,
    // Buzz's tools: memory always, Attention while the owner has it on.
    BUZZ_ACP_MCP_COMMAND: sandboxed ? undefined : await writeBuzzMcp(pubkey, m),
  };
  const text = Object.entries(lines)
    .filter(([, value]) => value)
    .map(([key, value]) => `export ${key}=${sq(value)}`)
    .join("\n");
  await writePrivate(path.join(dir(pubkey), "runtime.env"), `${text}\n`);
  await attention.syncNotes([pubkey]);
}

// The agent's Buzz MCP server: a per-agent wrapper, because the runner starts
// BUZZ_ACP_MCP_COMMAND without arguments and names the server after the file
// ("buzz", as Buzz's own). Memory tools always; Attention tools while the
// owner has Attention on; computer tools while the agent has a desktop;
// orchestrator tools while the owner has Orchestrator on (turning any on or
// off restarts the agent).
//
// The wrapper starts the compiled stdio bridge (server/buzz-mcp-bridge.c,
// installed as bin/buzz-mcp-bridge) when it is present: that is a few hundred
// KB per session talking to buzz-host's shared mcp.sock server. Without it the
// wrapper falls back to the standalone buzz-mcp.mjs Node server.
const BRIDGE = path.join(BIN, "buzz-mcp-bridge");
async function hasBridge() {
  try {
    await fs.access(BRIDGE, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeBuzzMcp(pubkey, m) {
  const mcp = path.join(dir(pubkey), "mcp");
  const file = path.join(mcp, "buzz");
  const withAttention = (await attention.load(pubkey)).record.attentionEnabled;
  const withComputer = m.desktop === true;
  const withOrchestrate = m.orchestrate === true;
  const flags = `${withAttention ? " --attention" : ""}${withComputer ? " --computer" : ""}${withOrchestrate ? " --orchestrate" : ""}`;
  const command = (await hasBridge())
    ? `exec ${sq(BRIDGE)} ${pubkey}${flags}`
    : `exec ${sq(process.execPath)} ${sq(path.join(LIB, "buzz-mcp.mjs"))} ${pubkey}${flags}`;
  await fs.mkdir(mcp, { recursive: true, mode: 0o700 });
  await fs.rm(path.join(mcp, "attention"), { force: true }); // before 2026-11-17
  await writePrivate(
    file,
    `#!/bin/sh\n# Buzz tools for buzz-host agent ${pubkey} (written by buzz-host).\n${command}\n`,
  );
  await fs.chmod(file, 0o700);
  return file;
}

// Agent processes: systemd --user units on Linux, launchd LaunchAgents on macOS.
const active = (pubkey) => services.status(pubkey);

async function buzzCli(pubkey, args) {
  const m = await meta(pubkey);
  const env = {
    PATH: process.env.PATH,
    HOME,
    BUZZ_RELAY_URL: m.community.replace(/^ws/, "http"),
    BUZZ_PRIVATE_KEY: (await fs.readFile(path.join(dir(pubkey), "key"), "utf8")).trim(),
    BUZZ_AUTH_TAG: await fs.readFile(path.join(dir(pubkey), "auth.json"), "utf8"),
  };
  try {
    const { stdout } = await run(path.join(BIN, "buzz"), args, {
      env,
      timeout: 60_000,
    });
    return stdout;
  } catch (error) {
    throw new Error(
      `buzz ${args.slice(0, 2).join(" ")} failed: ${(error.stderr || error.message).trim().slice(0, 500)}`,
    );
  }
}
async function publishProfile(pubkey, name, picture) {
  const args = ["users", "set-profile", "--name", name];
  if (picture) args.push("--avatar", picture);
  await buzzCli(pubkey, args);
}
function checkPicture(picture) {
  if (picture === undefined || picture === "") return undefined;
  const url = new URL(picture);
  if (url.protocol !== "https:") throw new Error("Picture must be an https URL");
  return picture;
}
function checkName(name) {
  if (typeof name !== "string" || !name.trim() || name.length > 128)
    throw new Error("Invalid agent name");
  return name.trim();
}

// ---------- methods ----------

// Each runtime's (and Hermes profile's) models and effort levels, probed
// with an unprompted session and kept for six hours (catalog.mjs).
const PROBE_DIR = path.join(LIB, "probe");
const catalog = catalogs({ dir: path.join(HOME, ".local/share/buzz-host/catalog"), probeWith: probeCatalog });

// The PATH agent-run gives an agent (minus buzz-host's own dirs), where the
// native runner finds `claude`. buzz-host's own PATH may be shorter.
const AGENT_PATH_DIRS = [
  path.join(HOME, ".local/share/mise/command-wrappers/bin"),
  path.join(HOME, ".local/share/mise/shims"),
  path.join(HOME, ".local/bin"),
  "/usr/local/bin",
  "/usr/bin",
  "/opt/homebrew/bin",
  "/bin",
];
const agentPath = (env = process.env) => [...AGENT_PATH_DIRS, ...String(env.PATH ?? "").split(":").filter(Boolean)].join(":");

/** The `claude` CLI the native runner would start ("" when there is none). */
function claudeCommand(env = process.env) {
  if (env.BUZZ_HOST_CLAUDE_BIN) return env.BUZZ_HOST_CLAUDE_BIN;
  for (const folder of agentPath(env).split(":")) {
    const file = path.join(folder, "claude");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {}
  }
  return "";
}

/**
 * Any agent can have Claude chats. Tell every runner that Claude was turned on or
 * off or has another key or sign-in; it lets go of its idle Claude processes before
 * it answers. One that doesn't answer finds out by itself, except about a sign-in.
 */
async function tellRunners({ signIn = false }) {
  const agents = (await listAllMetas()).filter((m) => m.activated);
  await Promise.all(
    agents.map((m) =>
      proxyControl(m.pubkey, { op: "claude_changed", ...(signIn && !isSandboxed(m) ? { signIn } : {}) }, 5_000, {})
        // A runner from before the switch, not restarted since the update, would never find out.
        .then((reply) => (reply?.error === "unknown op" && m.runtime !== "claude" ? restartWhenIdle(m.pubkey, m.name) : null))
        .catch((error) => console.error(`agent ${m.pubkey.slice(0, 8)}: not told about Claude: ${error.message}`)),
    ),
  );
}

/** The owner's `claude.*` RPCs. */
const claudeRpc = createClaudeRpc({
  command: claudeCommand,
  env: () => ({ ...process.env, PATH: agentPath() }),
  dataDir: path.join(HOME, ".local/share/buzz-host"),
  claudeSwitch,
  pasteCode: () => config.claudePasteCode,
  onChange: () => hostEvents.emit("claude"),
  // A running `claude` keeps the credential it started with. Sandboxed agents' come from the proxy, per request.
  onSignInChanged: async ({ signIn }) => {
    await tellRunners({ signIn });
    const agents = (await listAllMetas()).filter((m) => m.activated && m.runtime === "claude" && !isSandboxed(m));
    await Promise.all(agents.map(async (m) => (await active(m.pubkey)) === "active" && restartWhenIdle(m.pubkey, m.name)));
  },
});

/** Whether a runtime can be used here now: installed, and for Claude not turned off. */
async function runtimeUsable(id) {
  return (await runtimeInstalled(id)) && !(id === "claude" && (await claudeSwitch.isOff()));
}

/** Whether a runtime can run here: the native runner's binary. */
async function runtimeInstalled(id) {
  if (id === "claude") return Boolean(claudeCommand());
  return resolveTarget(id).available === true;
}

/**
 * How to start a runtime for the catalog probe: what the native runner starts.
 * Claude is read over stream-json (`initialize` lists the models and their
 * effort levels); Hermes (each profile) and Antigravity run their ACP adapter
 * through the runner's target resolution (HERMES_HOME,
 * HERMES_ACP_SKIP_CONFIGURED_MCP=1, `agy acp --dangerously-skip-permissions`).
 */
function probeSpecFor(runtime, profile = "", env = process.env) {
  if (runtime === "claude") {
    const command = claudeCommand(env);
    return command ? { kind: "claude", command, env: { ...env, PATH: agentPath(env) } } : { kind: "unavailable", reason: "Claude Code isn't installed on this host" };
  }
  const spec = resolveTarget(formatTarget(runtime, profile), { env });
  if (!spec.available || !spec.command) return { kind: "unavailable", reason: spec.reason || `${runtimeListTitle(runtime) || runtime} isn't installed on this host` };
  return { command: spec.command, args: spec.args ?? [], env: targetEnv(env, spec.env) };
}

/** The catalog probe for one spec (probeSpecFor): stream-json for Claude, ACP for the rest. */
function probeCatalog(options) {
  if (options.kind === "unavailable") return Promise.reject(new Error(options.reason));
  if (options.kind === "claude") return probeClaudeCatalog({ command: options.command, env: options.env, cwd: options.cwd });
  return probeAcp(options);
}

async function probeRuntime(runtime, profile = "", { wait = true } = {}) {
  checkRuntime(runtime);
  await fs.mkdir(PROBE_DIR, { recursive: true });
  const spec = probeSpecFor(runtime, profile);
  return catalog(
    // Claude's key changed with the probe (stream-json, not claude-agent-acp): no stale ACP model ids.
    runtime === "claude" ? "claude-native:" : `${runtime}:${profile}`,
    {
      ...spec,
      cwd: PROBE_DIR,
      // hermes-acp lists one set of levels (reasoning_effort) for every model.
      perModel: runtime !== "hermes",
    },
    { wait },
  );
}

async function runtimeCatalog(runtime, profile = "", configured = "", { wait = true } = {}) {
  const probed = await probeRuntime(runtime, profile, { wait });
  return probed && toModels(probed, configured);
}

const RUNTIME_IDS = new Set(Object.keys(RUNTIME_TITLES));
/** Built-in runtime ids plus the owner's enabled custom ones (`custom:<slug>`): what an owner's host agent may name. */
const ownerRuntimeIds = () => new Set(runtimeList().map((rt) => rt.id));

/** The directory holding an agent's chat-settings.json (a sandboxed agent's is in its container's). */
const chatSettingsDir = (pubkey, sandboxed = false) =>
  sandboxed ? path.join(RUN_DIR, "sandbox", pubkey.slice(0, 16), "agent") : dir(pubkey);

/**
 * Whether an agent may use the owner's custom runtimes: the owner's own agents on the host runner only. Not a
 * sandboxed agent, not one a guest token created, and not one the admin made for or gave to a guest (an owner
 * pubkey bound to a guest token, as guestRuntimeLimit counts it). If the tokens can't be read, no.
 */
/** Whether an agent is a guest's, for the guest caps (Claude timers): made with a guest token, or for or
 *  given to a guest (its owner pubkey bound to a guest token). If the tokens can't be read, yes. */
async function isGuestAgent(m) {
  if (m?.createdByTokenId) return true;
  return isGuestAgentFor(await tokenStore.list().catch(() => null), m);
}

async function customRuntimesFor(m) {
  if (!m || isSandboxed(m) || m.createdByTokenId) return false;
  const tokens = await tokenStore.list().catch(() => null);
  return Boolean(tokens) && guestRuntimeLimit(tokens, m) === null;
}

async function chatSettingsFor(pubkey, channelId, threadRootId, defaultRuntime, defaultProfile = "", sandboxed = false, withCustom = false) {
  const settings = await readJson(path.join(chatSettingsDir(pubkey, sandboxed), "chat-settings.json"), {});
  return resolveChatSettings(settings, channelId, threadRootId, defaultRuntime, withCustom && !sandboxed ? ownerRuntimeIds() : RUNTIME_IDS, defaultProfile);
}

/** Build the composer catalog for one agent (Option A: separate runtime/profile
 * selector + clean model list for the displayed runtime/profile).
 * Only the displayed runtime/profile is waited for; other non-Hermes runtimes
 * probe in the background (so unsigned-in ones stay hidden), and
 * other Hermes profiles are listed immediately and probed lazily on demand when
 * selected. */
async function chatCatalog(
  ownRuntime,
  ownProfile,
  configured,
  chat = null,
  requestedRuntime = "",
  { allowedRuntimes = null, allowHermesProfiles = true, allowCustom = false } = {},
) {
  const allowedSet = allowedRuntimes ? new Set(allowedRuntimes) : null;
  // The ids this agent may name: built-ins, plus the owner's custom runtimes for the owner's host agents.
  const knownIds = allowCustom ? ownerRuntimeIds() : RUNTIME_IDS;
  const titles = Object.fromEntries((allowCustom ? runtimeList() : runtimeList().filter((rt) => !rt.custom)).map((rt) => [rt.id, rt.title]));
  const ownTarget = formatTarget(ownRuntime, allowHermesProfiles ? ownProfile : "");
  const currentTarget = chat?.target || ownTarget;
  let display = parseTarget(currentTarget, knownIds) ?? {
    runtime: ownRuntime,
    profile: ownRuntime === "hermes" && allowHermesProfiles ? ownProfile : "",
    target: ownTarget,
  };
  if (requestedRuntime) {
    const parsed = parseTarget(requestedRuntime, knownIds);
    if (!parsed) throw new Error("Unknown runtime");
    if (allowedSet && !allowedSet.has(parsed.runtime)) {
      throw new Error(`Runtime "${parsed.runtime}" is not enabled for this guest token`);
    }
    if (parsed.runtime === "hermes" && parsed.profile) {
      if (!allowHermesProfiles) throw new Error("Host Hermes profiles are not available for guest agents");
      await checkProfile(parsed.profile);
    }
    display = parsed;
  }

  let pending = false;
  const runtimes = [];
  for (const [id, title] of Object.entries(titles)) {
    if (allowedSet && !allowedSet.has(id)) continue;
    if (!(await runtimeInstalled(id))) continue;
    if (id === "claude" && ownRuntime !== "claude" && display.runtime !== "claude" && (await claudeSwitch.isOff())) continue;
    if (id === "hermes") {
      if (!allowHermesProfiles) {
        runtimes.push({ id: "hermes", label: "Hermes" });
        continue;
      }
      const rows = await hermesProfiles().catch(() => []);
      const names = [];
      const addName = (n) => {
        const clean = n === "" || n === "default" ? "default" : n;
        if (!names.includes(clean)) names.push(clean);
      };
      addName("default");
      for (const row of rows) addName(row.name);
      if (ownRuntime === "hermes" && ownProfile) addName(ownProfile);
      if (chat?.runtime === "hermes" && chat.profile) addName(chat.profile);
      if (display.runtime === "hermes" && display.profile) addName(display.profile);
      const multi = names.length > 1;
      for (const name of names) {
        const targetId = name === "default" ? "hermes" : `hermes:${name}`;
        runtimes.push({
          id: targetId,
          label: multi ? `Hermes · ${name}` : "Hermes",
          ...(multi ? { group: "Hermes" } : {}),
        });
      }
      continue;
    }
    const mustInclude = id === ownRuntime || id === chat?.runtime || id === display.runtime;
    if (mustInclude) {
      runtimes.push({ id, label: title });
      continue;
    }
    const models = await runtimeCatalog(id, "", "", { wait: false }).catch(() => null);
    if (models === undefined) pending = true;
    if (models?.models?.length) runtimes.push({ id, label: title });
  }

  // An agent left on a runtime hosts no longer run (Codex): named, so the picker shows what it is moving from.
  const gone = !knownIds.has(display.runtime);
  if (gone) runtimes.unshift({ id: display.runtime, label: runtimeTitle(display.runtime) });

  const activeConfigured = display.target === ownTarget ? configured : "";
  const activeModels = gone ? {} : await runtimeCatalog(display.runtime, display.profile, activeConfigured, { wait: true });
  const result = {
    ...forComposer({
      active: { ...display, ...activeModels },
      runtimes,
      currentRuntime: currentTarget,
      chat,
    }),
    // A conversation's catalog: the composer saves its picks with `chat.settings.set`.
    ...(chat ? { savesPicks: true } : {}),
  };
  return pending ? { ...result, runtimesPending: true } : result;
}

function checkPlace(channelId, threadRootId) {
  if (typeof channelId !== "string" || !UUID.test(channelId)) throw new Error("Invalid channel id");
  if (threadRootId != null && (typeof threadRootId !== "string" || !HEX64.test(threadRootId)))
    throw new Error("Invalid thread root");
}

// Calls that only read, or only reach the agent's runtime, and must not wait
// behind a slow call for the same agent (a compaction runs for minutes).
const UNSERIALIZED = new Set([
  ...MCP_UNSERIALIZED,
  "auth",
  "hello",
  "events.subscribe",
  "events.unsubscribe",
  "tokens.list",
  "host.update.status",
  // Short or in the background; the switch and the sign-in take one at a time themselves.
  "claude.status",
  "claude.progress",
  "claude.install.start",
  "claude.install.cancel",
  "claude.signin.start",
  "claude.signin.cancel",
  "claude.signin.code",
  "claude.set",
  "catalog",
  // A small locked write to chat-settings.json: a pick must not wait behind a compaction.
  "chat.settings.set",
  "models",
  "hermes.profiles",
  "session.state",
  "session.control",
  "interrupt",
  "fs.list",
  "fs.read",
  "fs.write",
  "fs.mkdir",
  "fs.rename",
  "fs.delete",
  "desktop.status",
  "desktop.view",
  "desktop.lease",
  "desktop.snapshot",
  "orchestrator.tasks",
  "orchestrator.cancel",
  // A long poll; answers are matched by lease.
  "workspaces.next",
  "workspaces.answer",
  "links.list",
  "links.test",
  // Small locked file edits; an approval must not wait behind an agent turn.
  "gateway.devices.list",
  "gateway.devices.approve",
  "gateway.devices.remove",
  "gateway.devices.rename",
  "gateway.pair.start",
  "gateway.pair.status",
  "gateway.pair.confirm",
  "gateway.pair.cancel",
  "gateway.pair.list",
  "pair.challenge",
  "pairing.status",
  "delegate.hello",
  "delegate.cancel",
  "delegate.release",
  "delegate.sync",
]);

// ---------- agent desktops (desktop/) ----------
// One headless Xfce desktop per agent that the owner gives one, driven by the
// agent through its computer tools and watched (or taken over) from the
// plugin's full-screen view over /desktop. A view ticket is single-use and short-
// lived; its viewer id is the lease capability for that viewing session.
const VIEW_TICKET_MS = 60_000;
const viewTickets = new Map(); // ticket -> { pubkey, viewer, expires, role, tokenId }
const activeDesktopViewers = new Map(); // pubkey -> live RFB viewer count
const desktopLastActivity = new Map(); // pubkey -> timestamp ms
function touchDesktop(pubkey) {
  desktopLastActivity.set(pubkey, Date.now());
}
function trackViewer(pubkey, socket) {
  activeDesktopViewers.set(pubkey, (activeDesktopViewers.get(pubkey) ?? 0) + 1);
  touchDesktop(pubkey);
  let closed = false;
  socket.on("close", () => {
    if (closed) return;
    closed = true;
    const next = (activeDesktopViewers.get(pubkey) ?? 1) - 1;
    if (next <= 0) activeDesktopViewers.delete(pubkey);
    else activeDesktopViewers.set(pubkey, next);
    touchDesktop(pubkey);
  });
}
async function assertGuestDesktopCapacity(cfg, pubkey, m) {
  if (!m?.createdByTokenId) return;
  if (desktop.status(pubkey).running) return;
  const max = cfg.maxGuestDesktops ?? 1;
  const metas = await listAllMetas();
  let running = 0;
  for (const item of metas) {
    if (item.createdByTokenId && item.pubkey !== pubkey && desktop.status(item.pubkey).running) {
      running++;
    }
  }
  if (running >= max) {
    throw new Error(
      `The server is at its guest desktop limit (${running}/${max} running). Stop another desktop or try again later.`,
    );
  }
}
// Activity before this buzz-host started is unknown (it lives in memory), so
// a desktop gets a full idle period after a restart before it can be stopped.
const hostStartedAt = Date.now();
async function stopIdleDesktops(cfg) {
  if (!DESKTOP_SUPPORTED || !(cfg.guestDesktopIdleMs > 0 || cfg.desktopIdleMs > 0)) return;
  const idleOf = (metas) =>
    findIdleDesktops({
      metas,
      isRunning: (pubkey) => desktop.status(pubkey).running,
      activeViewers: (pubkey) => activeDesktopViewers.get(pubkey) ?? 0,
      humanHolds: (pubkey) => desktop.status(pubkey).lease?.holder === "human",
      lastActivityAt: (pubkey) =>
        Math.max(desktop.lastUse(pubkey)?.at ?? 0, desktopLastActivity.get(pubkey) ?? 0, hostStartedAt),
      guestIdleMs: cfg.guestDesktopIdleMs,
      ownerIdleMs: cfg.desktopIdleMs,
    });
  const metas = await listAllMetas();
  const idle = new Set(idleOf(metas));
  for (const m of metas) {
    const { pubkey } = m;
    if (!idle.has(pubkey)) continue;
    console.log(`desktop idle stop: agent=${pubkey.slice(0, 8)}`);
    // Its turn can come much later: the stops before it take up to 20 s each,
    // and a start holds its lock. Somebody may be using it by then.
    const onlyIf = () => {
      if (idleOf([m]).length) {
        desktopLastActivity.delete(pubkey);
        return true;
      }
      if (desktop.status(pubkey).running) console.log(`desktop in use again, not stopped: agent=${pubkey.slice(0, 8)}`);
      return false;
    };
    await desktop.stop(pubkey, { onlyIf }).catch(() => {});
  }
}
function desktopView(pubkey) {
  const st = desktop.status(pubkey);
  return { ...st, rfbSocket: undefined, cuaSocket: undefined, lastUse: desktop.lastUse(pubkey) };
}

// Stills for the in-chat preview. Several cards (and Buzz windows) may poll the
// same agent: one capture serves every request within SNAPSHOT_REUSE_MS.
const SNAPSHOT_REUSE_MS = 700;
const snapshots = new Map(); // `${pubkey}:${width}` -> { at, promise }
function sharedSnapshot(pubkey, socketPath, width) {
  const key = `${pubkey}:${width}`;
  const hit = snapshots.get(key);
  if (hit && Date.now() - hit.at < SNAPSHOT_REUSE_MS) return hit.promise;
  const promise = desktopSnapshot(socketPath, { width });
  snapshots.set(key, { at: Date.now(), promise });
  promise.catch(() => snapshots.delete(key));
  return promise;
}

async function listAllMetas() {
  const names = await fs.readdir(DATA).catch(() => []);
  const out = [];
  for (const name of names.filter((n) => HEX64.test(n))) {
    const m = await meta(name).catch(() => undefined);
    if (m) out.push(m);
  }
  return out;
}

/** Where a session's fs.* calls may reach: an admin works in this host's
 *  home; a guest only inside its token's shared sandbox folder (the one its
 *  owner-only sandboxed agents see as /workspace), never anywhere else. */
const fsOptionsFor = (session) => fsOptionsForSession(session, { homeDir: HOME });

async function ownedMeta(pubkey, session) {
  checkPubkey(pubkey);
  const m = await meta(pubkey);
  assertAgentAccess(session, m);
  return m;
}

// An agent's own MCP servers (connectors/mcp-rpc.mjs, docs/mcp-contract.md).
const mcpRpc = createMcpRpc({
  agentDir: (pubkey) => dir(pubkey),
  readMeta: meta,
  writeMeta: saveMeta,
  canAccessAgent,
  isSandboxed,
  syncSandbox: (pubkey) => runnerManager.syncMcp(pubkey),
  sandboxAgentDir: (pubkey) => runnerManager.sandboxAgentDir(pubkey),
  workspaceOf: (pubkey, m) => workspaceDirOf(pubkey, m),
  listMetas: () => listAllMetas(),
});

// Each agent's Claude timers as its runner last reported them (the owner's
// waiting list), and the app's timers.list / timers.cancel over them.
// Server push (host-events.mjs): what changed, for clients that subscribed on
// their control socket. The watch below runs only while someone is subscribed.
/** pubkey → meta as last seen (this watch and the one before), so a removed
 * agent's event still reaches its guest. */
let eventMetas = new Map();
let eventMetasBefore = new Map();
const AGENT_PRINT_FIELDS = ["name", "runtime", "model", "profile", "concurrency", "runner", "respondTo", "quotaRecovery",
  "owner", "community", "activated", "desktop", "orchestrate", "picture", "effort", "attentionEnabled"];
const hostEvents = createHostEvents({
  async canSee(session, pubkey) {
    if (session?.role === "admin") return true;
    const m = (await meta(pubkey).catch(() => undefined)) ?? eventMetas.get(pubkey) ?? eventMetasBefore.get(pubkey);
    return canAccessAgent(session, m);
  },
  sources: [
    {
      // The agent list: its metas and desktops (cheap: local files and memory).
      topic: "agents",
      everyMs: 5_000,
      async read() {
        const out = new Map();
        const seen = new Map();
        for (const m of await listAllMetas()) {
          seen.set(m.pubkey, m);
          const dst = m.desktop === true ? desktop.status(m.pubkey) : null;
          out.set(
            m.pubkey,
            JSON.stringify([
              AGENT_PRINT_FIELDS.map((k) => m[k] ?? null),
              agentRecordFields(m),
              dst ? [dst.running === true, dst.lease ?? null] : null,
            ]),
          );
        }
        eventMetasBefore = eventMetas;
        eventMetas = seen;
        return out;
      },
    },
    {
      // Queued wakes and watches catching up: Attention's in-memory counts.
      topic: "attention",
      everyMs: 5_000,
      read: async () => attention.liveSignatures(),
    },
    {
      // Whether each agent runs: one systemctl call (crashes, idle restarts).
      topic: "agents",
      everyMs: 15_000,
      async read() {
        const metas = (await listAllMetas()).filter((m) => m.activated);
        const pubkeys = metas.map((m) => m.pubkey);
        if (services.statusMany) return services.statusMany(pubkeys);
        return new Map(await Promise.all(pubkeys.map(async (p) => [p, await active(p)])));
      },
    },
    {
      // Quota recovery: the runner saves recovery-state.json on every change.
      topic: "recovery",
      everyMs: 5_000,
      async read() {
        const out = new Map();
        for (const m of await listAllMetas()) {
          if (!m.activated) continue;
          const st = await fs.stat(path.join(denialsDir(m.pubkey, m), "recovery-state.json")).catch(() => null);
          out.set(m.pubkey, st ? `${st.mtimeMs}:${st.size}` : "");
        }
        return out;
      },
    },
  ],
});

const runtimeTimersHost = createRuntimeTimersHost({ onChange: (pubkey) => hostEvents.emit("timers", pubkey) });
const timersRpc = createRuntimeTimersRpc({
  host: runtimeTimersHost,
  readMeta: meta,
  listMetas: () => listAllMetas(),
  canAccessAgent,
  // The runner's agent dir, where runtime-timers.json lives (as scheduler-denials.json).
  ledgerDir: (pubkey, m) => denialsDir(pubkey, m),
  proxy: (pubkey, request, notRunning) => proxyControl(pubkey, request, 10_000, notRunning),
  offPeriods: async () => (await claudeState()).offPeriods,
});

const methods = {
  ...claudeRpc.methods,
  ...mcpRpc,
  ...timersRpc,
  async auth(config, { token }, session) {
    if (session.role === "admin" && session.authenticated) {
      return {
        role: "admin",
        ...(session.login ? { login: session.login } : {}),
        ...(session.tokenId ? { tokenId: session.tokenId, label: session.label, ownerPubkey: session.ownerPubkey } : {}),
      };
    }
    // One identity per socket: a socket already signed in with a guest token
    // cannot switch tokens (reconnect to use another one).
    if (session.authenticated) throw new Error("This connection is already authenticated");
    const key = session.remoteAddress || "unknown";
    if (authRateLimiter.isLimited(key)) {
      throw new Error("Too many failed authentication attempts; try again in a minute");
    }
    const record = await tokenStore.verify(token);
    if (!record) {
      authRateLimiter.recordFailure(key);
      throw new Error("Invalid or revoked access token");
    }
    authRateLimiter.clear(key);
    if (record.role === "admin") {
      // Admin access token: the owner on a device without Tailscale. Full
      // access, like the tailnet listener; revoking it closes this socket.
      session.authenticated = true;
      session.role = "admin";
      session.tokenId = record.id;
      session.label = record.label;
      session.ownerPubkey = record.ownerPubkey;
      session.limits = null;
      session.registerTokenSocket?.(record.id);
      session.onAuthenticated?.();
      console.log(`admin token authenticated: ${record.label} (${record.id})`);
      return { role: "admin", tokenId: record.id, label: record.label, ownerPubkey: record.ownerPubkey };
    }
    if (record.role === "delegate") {
      session.authenticated = true;
      session.role = "delegate";
      session.tokenId = record.id;
      session.label = record.label;
      session.ownerPubkey = record.ownerPubkey;
      session.limits = {
        access: record.access,
        maxConcurrency: record.maxConcurrency,
        maxTaskMs: record.maxTaskMs,
        expiresAt: record.expiresAt,
      };
      session.registerTokenSocket?.(record.id, "delegate");
      session.onAuthenticated?.();
      console.log(`delegate token authenticated: ${record.label} (${record.id})`);
      return {
        role: "delegate",
        tokenId: record.id,
        label: record.label,
        ownerPubkey: record.ownerPubkey,
        limits: session.limits,
      };
    }
    session.authenticated = true;
    session.role = "guest";
    session.tokenId = record.id;
    session.label = record.label;
    session.ownerPubkey = record.ownerPubkey;
    session.invitedBy = record.invitedBy ?? null;
    session.limits = {
      maxAgents: record.maxAgents,
      maxConcurrency: record.maxConcurrency,
      allowedRuntimes: record.allowedRuntimes,
      allowHostDesktop: record.allowHostDesktop === true,
      allowSandboxDesktop: sandboxDesktopAllowed(record),
    };
    session.registerTokenSocket?.(record.id);
    session.onAuthenticated?.();
    console.log(`guest authenticated: ${record.label} (${record.id})`);
    return {
      role: "guest",
      label: record.label,
      ownerPubkey: record.ownerPubkey,
      limits: session.limits,
    };
  },

  // Server push: this socket gets host.changed events from now on (host-events.mjs).
  async "events.subscribe"(config, { topics } = {}, session) {
    if (session.role !== "admin" && session.role !== "guest") throw new Error("Events are for the owner's and guests' apps");
    return hostEvents.subscribe(session, session.sendEvent, { topics });
  },
  async "events.unsubscribe"(config, _params, session) {
    return hostEvents.unsubscribe(session);
  },

  async hello(config, _params, session) {
    const isGuest = session?.role === "guest";
    const allowedSet = isGuest ? new Set(session.limits?.allowedRuntimes ?? []) : null;
    const [allRuntimes, allRunners] = await Promise.all([
      Promise.all(
        // Guests never see the owner's custom runtimes (`custom: true`); they can't use them.
        runtimeList().filter((rt) => !isGuest || !rt.custom).map(async ({ id, title, custom, icon }) => {
          // `native`: whether the native runner drives it here.
          const native = nativeRuntimeStatus(id);
          return {
            id,
            title,
            available: await runtimeUsable(id),
            // Installed, but the owner turned it off here.
            ...(id === "claude" && (await claudeSwitch.isOff()) ? { off: true } : {}),
            native: { available: native.available, ...(native.reason ? { reason: native.reason } : {}) },
            ...(custom ? { custom: true, ...(icon ? { icon } : {}) } : {}),
          };
        }),
      ),
      runnerManager.availableRunners(),
    ]);
    // This machine's own iroh node id (from the running tunnel's iroh-addr.json).
    // Apps trust an invite's iroh route only when a hello over the TLS-checked
    // wss URL names the same node, so a forged invite can't pin another node.
    const irohNodeId = (await readIrohAddr(RUN_DIR))?.nodeId?.toLowerCase();
    const runtimes = allowedSet ? allRuntimes.filter((r) => allowedSet.has(r.id)) : allRuntimes;
    const runners = isGuest
      ? session.limits?.allowHostDesktop
        ? allRunners.filter((r) => r.id === "host" || r.id === "docker")
        : allRunners.filter((r) => r.id === "docker")
      : allRunners;
    return {
      version: VERSION,
      host: os.hostname(),
      // Stable across restarts: clients merge manual and discovered machines on it.
      machineId: MACHINE_ID,
      // Absent when iroh isn't running here (or on hosts older than this field).
      ...(/^[0-9a-f]{64}$/.test(irohNodeId ?? "") ? { irohNodeId } : {}),
      role: session?.role ?? "admin",
      // Host OS and what it can do, so clients hide what this host lacks.
      platform: process.platform,
      // sandboxDesktop: Docker agents can have a desktop (in a sidecar container).
      // fs/fsWrite: remote file browsing, preview and editing (fs.*). Admins
      // see this host's home; a guest sees only its shared sandbox folder
      // (~/buzz-sandboxes/<tokenId>, shown as /workspace).
      // events: the version of events.subscribe (server push), so clients stop polling.
      // gatewayDevices: the owner can list and approve iroh gateway devices (gateway.devices.*).
      // gatewayPairing: the owner can pair a new device by link / QR code (gateway.pair.*).
      // gatewayPersonPairing: gateway.pair.start takes a person (offer sent to a member, confirmed by their signature) and gateway.pair.list lists those offers.
      capabilities: {
        desktop: DESKTOP_SUPPORTED,
        sandboxDesktop: DESKTOP_SUPPORTED,
        fs: true,
        fsWrite: true,
        events: EVENTS_VERSION,
        gatewayDevices: true,
        gatewayPairing: true,
        gatewayPersonPairing: true,
        // plugins: the ones the owner's app reports the switches of (plugins.report).
        // A guest's agents get fewer, and this host asks no more of a guest than it needs.
        plugins: isGuest ? GUEST_PLUGINS : pluginSwitches.plugins,
        // claude: the version of the owner's claude.* methods (absent on hosts older than them).
        ...(isGuest ? {} : { claude: CLAUDE_RPC_VERSION }),
      },
      // Which access token this connection uses (never the secret).
      ...(session?.tokenId ? { tokenId: session.tokenId } : {}),
      ...(isGuest
        ? {
            label: session.label,
            ownerPubkey: session.ownerPubkey ?? null,
            // Who shared this machine with the guest (their Buzz pubkey), when known.
            sharedBy: session.invitedBy ?? null,
            limits: session.limits,
          }
        : {
            publicGuestUrl: config.publicGuestUrl,
            // This machine's Nostr key: the owner attests it (machine.attest)
            // so the machine can announce itself with no agents yet.
            machinePubkey: MACHINE_KEY.pubkey,
            discoveryOwner: discoveryOwnerState(config),
            // Installed vs latest release and any update in progress (README "Updates").
            update: await hostUpdates.summary(config).catch((error) => ({ error: error.message })),
          }),
      runtimes,
      runners,
    };
  },

  // A new key, not yet anyone's. Kept until activate or remove.
  async provision(config, { name, picture, community, config: settings }, session) {
    checkName(name);
    checkCommunity(config, community);
    const isGuest = session?.role === "guest";
    if (isGuest) {
      const existing = (await listAllMetas()).filter((m) => canAccessAgent(session, m));
      const maxAgents = session.limits?.maxAgents ?? 2;
      if (existing.length >= maxAgents) {
        throw new Error(`Agent limit reached (${existing.length}/${maxAgents} agents for this guest token)`);
      }
    }
    const defaultGuestRunner = session?.limits?.allowHostDesktop ? "host" : "docker";
    const rawSettings = isGuest
      ? {
          ...settings,
          runner: settings?.runner || defaultGuestRunner,
          concurrency: settings?.concurrency ?? session.limits?.maxConcurrency ?? 2,
        }
      : { ...settings, concurrency: settings?.concurrency ?? NEW_AGENT_CONCURRENCY };
    const s = enforceGuestSettings(session, settingsFrom(rawSettings));
    await claudeRpc.assertOn(s.runtime);
    await checkProfile(s.profile);
    await checkProfile(s.quotaRecovery.backupProfile);
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const jwk = privateKey.export({ format: "jwk" });
    const secret = Buffer.from(jwk.d, "base64url").toString("hex").padStart(64, "0");
    const pubkey = Buffer.from(jwk.x, "base64url").toString("hex").padStart(64, "0");
    await fs.mkdir(dir(pubkey), { recursive: true, mode: 0o700 });
    await writePrivate(path.join(dir(pubkey), "key"), `${secret}\n`);
    const instructions =
      typeof settings?.instructions === "string" ? settings.instructions : "";
    checkInstructions(instructions);
    await writePrivate(path.join(dir(pubkey), "instructions.md"), instructions);
    await saveMeta(pubkey, {
      pubkey,
      name: name.trim(),
      picture: checkPicture(picture),
      community,
      ...s,
      ...(isGuest
        ? {
            createdByTokenId: session.tokenId,
            ...(session.ownerPubkey ? { owner: session.ownerPubkey } : {}),
            lazyPool: true,
          }
        : {}),
      hasInstructions: instructions.trim().length > 0,
      createdAt: new Date().toISOString(),
      activated: false,
    });
    return { pubkey, ...(picture ? { picture } : {}) };
  },

  async activate(config, { pubkey, name, community, auth, config: settings }, session) {
    checkCommunity(config, community);
    if (
      !Array.isArray(auth) ||
      auth.length !== 4 ||
      auth[0] !== "auth" ||
      !HEX64.test(auth[1]) ||
      typeof auth[2] !== "string" ||
      !/^[0-9a-f]{128}$/.test(auth[3])
    )
      throw new Error("Invalid owner attestation");
    const m = await ownedMeta(pubkey, session);
    if (m.owner && m.owner !== auth[1])
      throw new Error("This agent already belongs to another owner");
    if (session?.role === "guest") {
      if (session.ownerPubkey && session.ownerPubkey !== auth[1]) {
        throw new Error("This access token is bound to another user");
      }
      const wasBound = Boolean(session.ownerPubkey);
      const bound = await tokenStore.bindOwner(session.tokenId, auth[1]);
      session.ownerPubkey = bound.ownerPubkey;
      // Newly bound: agents the admin made for that pubkey are the guest's now (no custom runtimes).
      if (!wasBound) await reconcileCustomRuntimes(await listAllMetas());
    }
    const mergedSettings = settings
      ? enforceGuestSettings(session, settingsFrom(settings, m))
      : enforceGuestSettings(session, settingsFrom(m, m));
    const next = {
      ...m,
      name: checkName(name ?? m.name),
      community,
      owner: auth[1],
      ...mergedSettings,
    };
    // A new agent of the machine's owner may hand out tasks ("orchestrator.set" turns it off). One set up
    // before keeps what it has, and so do a guest's, also when the admin makes it for them. Whose machine it
    // is: its configured owner's, else the admin token's; with neither known, any agent the admin makes counts.
    if (!m.activated && m.orchestrate === undefined && session?.role !== "guest" && !(await isGuestAgent(next))) {
      const machineOwner = configuredOwner(config, MACHINE_KEY.pubkey)?.ownerPubkey || session?.ownerPubkey;
      if (!machineOwner || machineOwner.toLowerCase() === next.owner.toLowerCase()) {
        next.orchestrate = true;
        next.orchestrateByDefault = true; // nobody chose it: it goes when the owner becomes a guest (reconcileCustomRuntimes)
      }
    }
    assertSandboxRestrictions(next);
    await claudeRpc.assertOn(next.runtime);
    await checkProfile(next.profile);
    await checkProfile(next.quotaRecovery?.backupProfile);
    if (typeof settings?.instructions === "string") {
      checkInstructions(settings.instructions);
      await writePrivate(path.join(dir(pubkey), "instructions.md"), settings.instructions);
      next.hasInstructions = settings.instructions.trim().length > 0;
    }
    await writePrivate(path.join(dir(pubkey), "auth.json"), JSON.stringify(auth));
    await writeRuntimeEnv(pubkey, next);
    await fs.mkdir(path.join(WORK, pubkey), { recursive: true });
    await publishProfile(pubkey, next.name, next.picture);
    next.activated = true;
    await saveMeta(pubkey, next);
    if (next.runtime === "claude") await claudeSwitch.used();
    await services.enableAndStart(pubkey);
    await services.restart(pubkey);
    discovery?.notifyChanged();
    return { status: await active(pubkey) };
  },

  // Zero-agent discovery: the owner attests this machine's key (NIP-OA, as for
  // an agent) and names the relay to announce it on. Saved in config.json.
  async "machine.attest"(config, { auth, relay }, session) {
    if (session?.role !== "admin") throw new Error('Method "machine.attest" is not permitted for guest accounts');
    const proof = parseOwnerProof(auth, MACHINE_KEY.pubkey);
    const ownerPubkey = parsePubkey(proof[1]);
    if (session.ownerPubkey && session.ownerPubkey !== ownerPubkey)
      throw new Error("This access token is bound to another user");
    const relays =
      relay === undefined || relay === null || relay === ""
        ? []
        : [relay].map((r) => {
            checkCommunity(config, r);
            return r.trim();
          });
    // A new owner replaces the old one (and their relays); the same owner adds relays.
    const sameOwner = configuredOwner(config, MACHINE_KEY.pubkey)?.ownerPubkey === ownerPubkey;
    const nextRelays = [...new Set([...(sameOwner ? config.discoveryRelays : []), ...relays])];
    await updateConfigFile({ ownerPubkey, ownerAuth: proof, discoveryRelays: nextRelays });
    config.ownerPubkey = ownerPubkey;
    config.ownerAuth = proof;
    config.discoveryRelays = nextRelays;
    discovery?.notifyChanged();
    return discoveryOwnerState(config);
  },

  async profile(config, { pubkey, name, picture }, session) {
    const m = await ownedMeta(pubkey, session);
    const next = { ...m, name: checkName(name), picture: checkPicture(picture) };
    if (m.activated) await publishProfile(pubkey, next.name, next.picture);
    await saveMeta(pubkey, next);
    discovery?.notifyChanged();
    return {};
  },

  async "instructions.get"(config, { pubkey }, session) {
    await ownedMeta(pubkey, session);
    return {
      instructions: await fs
        .readFile(path.join(dir(pubkey), "instructions.md"), "utf8")
        .catch(() => ""),
    };
  },

  // `base` is the copy the editor last read: refuse when it changed since.
  async "instructions.set"(config, { pubkey, instructions, base }, session) {
    checkInstructions(instructions);
    const m = await ownedMeta(pubkey, session);
    const file = path.join(dir(pubkey), "instructions.md");
    if (typeof base === "string") {
      const current = await fs.readFile(file, "utf8").catch(() => "");
      if (current !== base) throw new Error("CHANGED: Its instructions were changed elsewhere.");
    }
    await writePrivate(file, instructions);
    const next = { ...m, hasInstructions: instructions.trim().length > 0 };
    await saveMeta(pubkey, next);
    if (m.activated) {
      await writeRuntimeEnv(pubkey, next);
      return { restart: await restartWhenIdle(pubkey, m.name) };
    }
    return {};
  },

  // The owner's custom runtimes (`buzz-host runtimes`): names, titles, commands and the *names*
  // of their env vars and secrets; never a value. Admin only, and read-only: no RPC adds or
  // changes a runtime's command.
  async "runtimes.list"(config, _params, session) {
    if (session?.role !== "admin") throw new Error('Method "runtimes.list" is not permitted for guest accounts');
    const defs = readDefinitions();
    return {
      runtimes: Object.entries(defs.runtimes).map(([slug, def]) => {
        const status = resolveCustom(slug);
        return { ...customRuntimeView(slug, def), available: status.available === true, ...(status.available ? {} : { reason: status.reason }) };
      }),
      ...(defs.error ? { error: defs.error } : {}),
    };
  },

  async "settings.get"(config, { pubkey }, session) {
    const m = await ownedMeta(pubkey, session);
    return {
      runtime: m.runtime,
      model: m.model,
      effort: m.effort || "",
      profile: m.profile || "",
      concurrency: checkConcurrency(m.concurrency, DEFAULT_CONCURRENCY),
      runner: m.runner || "host",
      // For apps released before every agent ran natively.
      harness: "native",
      respondTo: normalizeRespondTo(m.respondTo, "owner-only"),
      respondToAllowlist: Array.isArray(m.respondToAllowlist) ? m.respondToAllowlist : [],
      quotaRecovery: storedQuotaRecovery(m.quotaRecovery),
      // Today's blocked runtime-scheduler attempts, by tool (#2): RemoteTrigger, Hermes and Antigravity schedulers.
      schedulerDenials: await readDenialSummary(denialsDir(pubkey, m)).catch(() => ({ tools: {} })),
      status: await active(pubkey),
    };
  },

  async "settings.set"(
    config,
    { pubkey, runtime, model, effort, profile, concurrency, runner, respondTo, respondToAllowlist, quotaRecovery, customRuntimes },
    session,
  ) {
    const m = await ownedMeta(pubkey, session);
    // An app from before custom runtimes can't list the agent's custom runtime in its
    // dropdown, so its save never moves the agent off one: it says why instead.
    if (isCustomRuntime(m.runtime) && typeof runtime === "string" && runtime !== m.runtime && customRuntimes !== true) {
      throw new Error(`This agent runs on ${runtimeListTitle(m.runtime) || m.runtime}, a custom runtime this version of Buzz can't show. Update Buzz to change its runtime here, or use /runtime in a chat.`);
    }
    const updated = enforceGuestSettings(
      session,
      settingsFrom({ runtime, model, effort, profile, concurrency, runner, respondTo, respondToAllowlist, quotaRecovery }, m),
    );
    const next = { ...m, ...updated };
    if (isCustomRuntime(next.runtime) && next.runtime !== m.runtime && !(await customRuntimesFor(next))) {
      throw new Error(`${runtimeListTitle(next.runtime) || next.runtime} is a custom runtime: only the host owner's own agents on the host runner can use it`);
    }
    if (next.runtime !== m.runtime) await claudeRpc.assertOn(next.runtime);
    // The retired per-agent switch (owner decision 2026-12-12) is not kept.
    delete next.allowRuntimeSchedulers;
    assertSandboxRestrictions(next);
    await checkProfile(next.profile);
    await checkProfile(next.quotaRecovery?.backupProfile);
    await saveMeta(pubkey, next);
    // Chats that follow the agent's runtime move with it: their saved model
    // and effort belong to the old one (the composer would show them).
    const sandboxed = isSandboxed(next);
    const targetOf = (s) => formatTarget(s.runtime, s.runtime === "hermes" && !sandboxed ? s.profile || "" : "");
    await dropInheritedPicks(chatSettingsDir(pubkey, sandboxed), targetOf(m), targetOf(next)).catch((error) =>
      console.error(`settings.set ${pubkey.slice(0, 8)}: chat picks: ${error.message}`),
    );
    let restart;
    if (m.activated) {
      await writeRuntimeEnv(pubkey, next);
      if (next.runtime === "claude") await claudeSwitch.used();
      // Off Claude while Claude is turned off: its unit was disabled with the others.
      else if (await claudeSwitch.holds(m)) await services.enableAndStart(pubkey);
      restart = await restartWhenIdle(pubkey, next.name);
      // A runner or respondTo change can move the agent's /workspace (e.g. a
      // guest's owner-only agent shared with others gets its own folder): a
      // running sidecar desktop restarts on the new mount.
      const before = sandboxDesktopOpts(pubkey, m);
      const after = sandboxDesktopOpts(pubkey, next);
      if (
        DESKTOP_SUPPORTED &&
        (before.sandboxed !== after.sandboxed || before.workspaceDir !== after.workspaceDir) &&
        desktop.status(pubkey).running
      ) {
        await desktop.stop(pubkey).catch(() => {});
        if (next.desktop === true && after.sandboxed) {
          await desktop.start(pubkey, after).catch((error) =>
            console.error(`desktop restart ${pubkey.slice(0, 8)}: ${error.message}`),
          );
        }
      }
    }
    // restart: "now", or "when-idle" while a turn runs (the save applies when it ends).
    return { status: await active(pubkey), ...(restart ? { restart } : {}) };
  },

  // Attention (the agent's Interests, watches and timers) for the plugin's tab.
  async "attention.get"(config, { pubkey }, session) {
    await ownedMeta(pubkey, session);
    return attention.get(pubkey);
  },

  // Buzz's own Attention tab (Buzz patch 0005): the record in Buzz's shape,
  // and the owner's edits in Buzz's AgentChange shape.
  async "attention.view"(config, { pubkey }, session) {
    await ownedMeta(pubkey, session);
    return attention.view(pubkey);
  },
  async "attention.change"(config, { pubkey, change }, session) {
    await ownedMeta(pubkey, session);
    if (!change || typeof change !== "object") throw new Error("change is required");
    return attention.ownerChange(pubkey, change);
  },

  // On or off. The agent restarts so its sessions gain or lose the tools.
  async "attention.set"(config, { pubkey, enabled }, session) {
    const m = await ownedMeta(pubkey, session);
    const result = await attention.setEnabled(pubkey, enabled === true);
    if (m.activated) {
      await writeRuntimeEnv(pubkey, m);
      await services.restart(pubkey);
    }
    return result;
  },

  // The owner's edits: pause/resume an Interest, remove it with its watches,
  // turn a watch on or off, remove a watch.
  async "attention.edit"(config, { pubkey, op, id, paused, enabled }, session) {
    await ownedMeta(pubkey, session);
    return attention.ownerEdit(pubkey, { op, id, paused, enabled });
  },

  async restart(config, { pubkey }, session) {
    const m = await ownedMeta(pubkey, session);
    if (!m.activated) throw new Error("Agent is not activated yet");
    await claudeRpc.assertOn(m.runtime);
    await services.restart(pubkey);
    return { status: await active(pubkey) };
  },

  async logs(config, { pubkey, lines = 80 }, session) {
    await ownedMeta(pubkey, session);
    return { text: await services.logs(pubkey, lines) };
  },

  // Model ids the runtime offers, from the cached ACP catalog probe.
  // For Hermes, the profile's: each profile has its own providers and sign-ins.
  async models(config, { runtime, profile }, session) {
    checkRuntime(runtime);
    if (session?.role === "guest") {
      if (!session.limits?.allowedRuntimes?.includes(runtime)) {
        throw new Error(`Runtime "${runtime}" is not enabled for this guest token`);
      }
      profile = "";
    }
    const { profile: home } = settingsFrom({ runtime, profile });
    await checkProfile(home);
    const probed = await probeRuntime(runtime, home, { wait: true });
    return toModelList(probed);
  },

  // The Hermes profiles an agent can run on, for the plugin's picker.
  async "hermes.profiles"() {
    return { profiles: await hermesProfiles(true) };
  },

  async list(_config, _params, session) {
    const metas = await listAllMetas();
    const agents = [];
    for (const m of metas) {
      if (!canAccessAgent(session, m)) continue;
      const dst = m.desktop === true ? desktop.status(m.pubkey) : null;
      agents.push({
        pubkey: m.pubkey,
        name: m.name,
        runtime: m.runtime,
        model: m.model,
        profile: m.profile || "",
        concurrency: checkConcurrency(m.concurrency, DEFAULT_CONCURRENCY),
        runner: m.runner || "host",
        harness: "native",
        respondTo: normalizeRespondTo(m.respondTo, "owner-only"),
        quotaRecovery: { autoResume: storedQuotaRecovery(m.quotaRecovery).autoResume, backupRuntime: storedQuotaRecovery(m.quotaRecovery).backupRuntime },
        // For the owner's kind:30177 record (the Self-hosted Agents plugin, in buzz-app).
        owner: m.owner,
        community: m.community,
        record: agentRecordFields(m),
        activated: m.activated,
        desktop: m.desktop === true,
        desktopRunning: dst ? dst.running === true : false,
        desktopLease: dst ? dst.lease : null,
        orchestrate: m.orchestrate === true,
        status: m.activated ? await active(m.pubkey) : "provisioned",
      });
    }
    return { agents };
  },

  // Quota recovery: holds, armed auto-resumes and failovers;
  // cancel armed resumes; "Try primary now" releases a hold. Any owner of the
  // agent (admin or its guest); the live runner answers, else its state file.
  async "recovery.status"(config, { pubkey }, session) {
    const m = await ownedMeta(pubkey, session);
    return recoveryRpc(pubkey, m).status({ settings: m.quotaRecovery });
  },
  async "recovery.cancel"(config, { pubkey, channelId, threadRootId, all }, session) {
    const m = await ownedMeta(pubkey, session);
    return recoveryRpc(pubkey, m).cancel({ channelId, threadRootId, all: all === true });
  },
  async "recovery.releaseHold"(config, { pubkey, holdKey, runtime, all }, session) {
    const m = await ownedMeta(pubkey, session);
    return recoveryRpc(pubkey, m).releaseHold({ holdKey, runtime, all: all === true });
  },

  // Buzz's Stop: cancel the turn running in one conversation (channel, and the
  // thread root Buzz names it by). False when nothing there was running.
  // `turnId` (optional, from the turn's activity) stops that turn only: when it
  // isn't the one running, nothing is stopped and `reason` is "turn-changed".
  async interrupt(config, { pubkey, channelId, threadRootId, turnId }, session) {
    await ownedMeta(pubkey, session);
    if (typeof channelId !== "string" || !UUID.test(channelId)) throw new Error("Invalid channel id");
    if (threadRootId != null && (typeof threadRootId !== "string" || !HEX64.test(threadRootId)))
      throw new Error("Invalid thread root");
    if (turnId != null && (typeof turnId !== "string" || !turnId || turnId.length > 256)) throw new Error("Invalid turn id");
    const reply = await proxyControl(pubkey, { op: "cancel", channel: channelId, root: threadRootId || undefined, turnId: turnId ?? undefined });
    if (reply.error) throw new Error(reply.error);
    const cancelled = !!reply.cancelled;
    if (turnId == null) return { cancelled };
    return cancelled ? { cancelled, stopped: true } : { cancelled, stopped: false, reason: "turn-changed" };
  },

  // The models and effort levels Buzz's composer offers for this agent's next
  // turn (Buzz's `Models`): its own runtime's, then other runtimes'
  // ("hermes::<id>"). When channelId (and optional threadRootId) is given,
  // `current` reflects that conversation's active runtime/model/effort from
  // chat-settings.json. The runner applies a pick from the message tags; one on
  // another runtime moves the chat there.
  async catalog(config, { pubkey, channelId, threadRootId, runtime: requestedRuntime }, session) {
    if (channelId != null) checkPlace(channelId, threadRootId);
    if (requestedRuntime != null && typeof requestedRuntime !== "string")
      throw new Error("Invalid runtime");
    const m = await ownedMeta(pubkey, session);
    const { runtime, profile } = runtimeOf(m);
    const sandboxed = isSandboxed(m);
    const isGuest = session?.role === "guest";
    const withCustom = !isGuest && (await customRuntimesFor(m));
    const chat = channelId
      ? await chatSettingsFor(pubkey, channelId, threadRootId, runtime, profile, sandboxed, withCustom)
      : null;
    return chatCatalog(runtime, profile, m.model || "", chat, requestedRuntime || "", {
      allowedRuntimes: isGuest ? session.limits?.allowedRuntimes : null,
      allowHermesProfiles: !isGuest && !sandboxed,
      allowCustom: withCustom,
    });
  },

  // The composer's model/effort (and runtime) pick, saved as this
  // conversation's own setting: the chat-settings.json entry `/model`,
  // `/effort` and `/runtime` write (`setChatPick`), so the catalog's `current`
  // and every later turn (owner, timer or worker) use it. Each field is left
  // alone when absent, cleared by null/""/"default". Any owner of the agent
  // (admin, or the guest that owns it); a guest only on its token's runtimes.
  async "chat.settings.set"(config, { pubkey, channelId, threadRootId, runtime, model, effort }, session) {
    checkPlace(channelId, threadRootId);
    const m = await ownedMeta(pubkey, session);
    // A model names no runtime here ("hermes::<id>"): a move gives `runtime`.
    const pickText = (name, value, pattern) => {
      if (value === undefined || value === null || value === "") return value;
      if (typeof value !== "string" || !pattern.test(value) || value.includes("::"))
        throw new Error(`Invalid ${name}`);
      return value;
    };
    const picked = {
      runtime: pickText("runtime", runtime, /^[A-Za-z0-9:._-]{1,80}$/),
      model: pickText("model", model, MODEL),
      effort: pickText("effort", effort, EFFORT),
    };
    if (picked.runtime === undefined && picked.model === undefined && picked.effort === undefined)
      throw new Error("Nothing to set: give runtime, model or effort");
    const sandboxed = isSandboxed(m);
    const isGuest = session?.role === "guest";
    const withCustom = !isGuest && (await customRuntimesFor(m));
    if (picked.runtime && picked.runtime.toLowerCase() !== "default") {
      const parsed = parseTarget(picked.runtime, withCustom ? ownerRuntimeIds() : RUNTIME_IDS);
      if (!parsed) {
        if (isCustomRuntime(picked.runtime) && !withCustom) throw new Error("Custom runtimes are only for the host owner's own agents on the host runner");
        throw new Error(runtimeProblem(picked.runtime.toLowerCase()));
      }
      if (isGuest && !(session.limits?.allowedRuntimes ?? []).includes(parsed.runtime))
        throw new Error(`Runtime "${parsed.runtime}" is not enabled for this guest token`);
      if (parsed.profile) {
        if (isGuest || sandboxed) throw new Error("Host Hermes profiles are not available for guest agents");
        await checkProfile(parsed.profile);
      }
      await claudeRpc.assertOn(parsed.runtime);
      if (!(await runtimeInstalled(parsed.runtime))) throw new Error(`${runtimeListTitle(parsed.runtime) || parsed.runtime} isn't installed on this server`);
    }
    const { runtime: own, profile } = runtimeOf(m);
    const key = threadRootId ? `${channelId}_${threadRootId}` : channelId;
    await setChatPick(chatSettingsDir(pubkey, sandboxed), key, picked, {
      defaultTarget: formatTarget(own, profile),
    });
    return { chat: await chatSettingsFor(pubkey, channelId, threadRootId, own, profile, sandboxed, withCustom) };
  },

  // Buzz's session controls for one conversation (channel + thread root).
  async "session.state"(config, { pubkey, channelId, threadRootId }, session) {
    checkPlace(channelId, threadRootId);
    const m = await ownedMeta(pubkey, session);
    const { runtime, profile } = runtimeOf(m);
    const [reply, chat] = await Promise.all([
      proxyControl(
        pubkey,
        { op: "state", channel: channelId, root: threadRootId || undefined },
        5_000,
        { state: "unavailable" },
      ).catch(() => ({ state: "unavailable" })),
      chatSettingsFor(pubkey, channelId, threadRootId, runtime, profile, isSandboxed(m), session?.role !== "guest" && (await customRuntimesFor(m))),
    ]);
    return { state: reply.state ?? "unavailable", chat };
  },
  async "session.control"(config, { pubkey, channelId, threadRootId, action }, session) {
    checkPlace(channelId, threadRootId);
    await ownedMeta(pubkey, session);
    const op = { interrupt: "cancel", new: "new", compact: "compact" }[action];
    if (!op) throw new Error("Unknown session action");
    const reply = await proxyControl(
      pubkey,
      { op, channel: channelId, root: threadRootId || undefined },
      op === "compact" ? 16 * 60_000 : 10_000,
      { error: "The agent isn't running on the server right now." },
    );
    if (reply.error) throw new Error(reply.error);
    return reply;
  },

  // Stops it and deletes its key. Already gone counts as removed.
  // The agent's desktop. `enabled` is the owner's choice (computer tools in
  // the agent's sessions); the desktop itself starts on first use.
  async "desktop.status"(config, { pubkey }, session) {
    const m = await ownedMeta(pubkey, session);
    if (!DESKTOP_SUPPORTED) return { enabled: false, supported: false, running: false };
    return { enabled: m.desktop === true, ...desktopView(pubkey) };
  },
  async "desktop.set"(config, { pubkey, enabled }, session) {
    const m = await ownedMeta(pubkey, session);
    if (enabled === true) assertDesktopSupported();
    const next = { ...m, desktop: enabled === true };
    if (next.desktop) {
      assertGuestDesktop(session, next);
      assertSandboxRestrictions(next);
    }
    await saveMeta(pubkey, next);
    // Restart the runner first: turning the desktop off must take the computer
    // tools away before the desktop goes, or a tool call in between would
    // start it again.
    if (m.activated && next.desktop !== (m.desktop === true)) {
      await writeRuntimeEnv(pubkey, next);
      await services.restart(pubkey);
    }
    if (!next.desktop) {
      desktopLastActivity.delete(pubkey);
      if (DESKTOP_SUPPORTED) await desktop.stop(pubkey);
    }
    return { enabled: next.desktop, ...desktopView(pubkey) };
  },
  async "desktop.start"(config, { pubkey }, session) {
    assertDesktopSupported();
    const m = await ownedMeta(pubkey, session);
    if (m.desktop !== true) throw new Error("This agent has no desktop; turn it on first");
    assertGuestDesktop(session, m);
    await assertGuestDesktopCapacity(config, pubkey, m);
    await desktop.start(pubkey, sandboxDesktopOpts(pubkey, m));
    touchDesktop(pubkey);
    return { enabled: true, ...desktopView(pubkey) };
  },
  async "desktop.stop"(config, { pubkey }, session) {
    assertDesktopSupported();
    await ownedMeta(pubkey, session);
    desktopLastActivity.delete(pubkey);
    await desktop.stop(pubkey);
    return desktopView(pubkey);
  },
  // A small PNG of the agent's screen for the owner's in-chat preview, with
  // when the agent last used a computer tool (scoped to the chat when given).
  // Never starts the desktop.
  // `since` (ms): no picture unless a computer tool was used since then.
  // `etag`: no picture when it has not changed since that one.
  async "desktop.snapshot"(config, { pubkey, width, since, etag, channelId, threadRootId }, session) {
    if (channelId != null) checkPlace(channelId, threadRootId);
    const m = await ownedMeta(pubkey, session);
    if (!DESKTOP_SUPPORTED) return { enabled: false, supported: false };
    if (m.desktop !== true) return { enabled: false };
    const st = desktop.status(pubkey);
    const place = channelId ? { channelId, threadRootId: threadRootId || undefined } : undefined;
    const base = { enabled: true, running: st.running, lastUse: desktop.lastUse(pubkey, place), lease: st.lease };
    if (!st.running) return base;
    if (Number.isFinite(since) && !(base.lastUse && base.lastUse.at >= since)) return base;
    const w = Math.max(160, Math.min(Number.isFinite(width) ? Math.round(width) : 480, 1280));
    const shot = await sharedSnapshot(pubkey, st.rfbSocket, w);
    const out = { ...base, at: Date.now(), etag: shot.etag, width: shot.width, height: shot.height };
    if (etag === shot.etag) return { ...out, same: true };
    return { ...out, image: `data:image/png;base64,${shot.png.toString("base64")}` };
  },
  // A ticket for one /desktop connection, and the viewer id that connection
  // takes over with. Starts the desktop if it is not running.
  async "desktop.view"(config, { pubkey }, session) {
    assertDesktopSupported();
    const m = await ownedMeta(pubkey, session);
    if (m.desktop !== true) throw new Error("This agent has no desktop; turn it on first");
    assertGuestDesktop(session, m);
    await assertGuestDesktopCapacity(config, pubkey, m);
    await desktop.start(pubkey, sandboxDesktopOpts(pubkey, m));
    touchDesktop(pubkey);
    const now = Date.now();
    for (const [t, v] of viewTickets) if (v.expires < now) viewTickets.delete(t);
    const ticket = randomBytes(24).toString("base64url");
    const viewer = randomBytes(24).toString("base64url");
    viewTickets.set(ticket, {
      pubkey,
      viewer,
      expires: now + VIEW_TICKET_MS,
      role: session?.role ?? "admin",
      tokenId: session?.tokenId ?? null,
    });
    return { ticket, viewer, path: `/desktop?ticket=${ticket}`, ...desktopView(pubkey) };
  },
  // take: true = Take over (this viewer drives; the agent is refused),
  // false = Hand back. Only the viewer that holds it can hand it back.
  async "desktop.lease"(config, { pubkey, viewer, take, reason }, session) {
    assertDesktopSupported();
    assertGuestDesktop(session, await ownedMeta(pubkey, session));
    if (typeof viewer !== "string" || viewer.length < 16) throw new Error("viewer is required");
    touchDesktop(pubkey);
    const leaseDir = desktop.desktopDir(pubkey);
    const lease = take
      ? leaseAcquire(leaseDir, viewer, typeof reason === "string" ? reason.slice(0, 200) : "")
      : leaseRelease(leaseDir, { viewerId: viewer });
    return { lease: publicView(lease), mine: lease.holder === "human" && lease.viewer_id === viewer };
  },

  // Cross-harness worker orchestration (orchestrator.mjs). Off by default;
  // turning it on or off rewrites the agent's MCP wrapper and restarts it.
  async "orchestrator.set"(config, { pubkey, enabled }, session) {
    const m = await ownedMeta(pubkey, session);
    const nextEnabled = enabled === true;
    // A guest's orchestrator must be sandboxed: orchestrator.mjs then keeps its
    // workers to the guest's own sandboxed agents (a host-runner agent would
    // get host workspaces, unowned agents and remote hosts).
    if (nextEnabled && session?.role === "guest" && !isSandboxed(m)) {
      throw new Error("Guest accounts can turn on Orchestrator only for sandboxed agents");
    }
    const { orchestrateByDefault: _, ...kept } = m; // chosen by hand from here on
    const next = { ...kept, orchestrate: nextEnabled };
    if (nextEnabled) {
      assertSandboxRestrictions(next);
      // Best-effort: prepare Hermes plugin so Hermes Solo-chat workers work.
      if (!isSandboxed(next)) await ensureSessionEnv(m.profile || "").catch(() => {});
    }
    await saveMeta(pubkey, next);
    if (m.activated && next.orchestrate !== (m.orchestrate === true)) {
      await writeRuntimeEnv(pubkey, next);
      await services.restart(pubkey);
    }
    return { enabled: next.orchestrate };
  },
  async "orchestrator.tasks"(config, { pubkey, channelId, threadRootId, workerChannelId, taskId, since, full }, session) {
    checkPubkey(pubkey);
    await ownedMeta(pubkey, session);
    if (channelId != null) checkPlace(channelId, threadRootId);
    if (workerChannelId != null && (typeof workerChannelId !== "string" || !UUID.test(workerChannelId))) throw new Error("Invalid worker channel id");
    if (taskId != null && (typeof taskId !== "string" || !taskId)) throw new Error("Invalid taskId");
    const parsedSince = since != null ? Number(since) : undefined;
    if (since != null && !Number.isFinite(parsedSince)) throw new Error("Invalid since timestamp");
    const m = await meta(pubkey);
    const view = await orchestrator.tasks({
      pubkey,
      channelId: channelId || undefined,
      threadRootId: threadRootId || undefined,
      workerChannelId: workerChannelId || undefined,
      taskId: taskId || undefined,
      since: parsedSince,
      full: full === true,
    });
    return {
      enabled: m.orchestrate === true,
      tasks: view?.tasks ?? [],
      ...(view?.task !== undefined ? { task: view.task } : {}),
    };
  },
  async "orchestrator.cancel"(config, { pubkey, taskId }, session) {
    await ownedMeta(pubkey, session);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    return orchestrator.cancel({ pubkey, taskId });
  },
  async "orchestrator.retry"(config, { pubkey, taskId }, session) {
    await ownedMeta(pubkey, session);
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId is required");
    return orchestrator.retry({ pubkey, taskId });
  },

  // Which plugins someone has on, signed by them, so guests say it for themselves (plugin-switches.mjs).
  "plugins.report": (config, { event }, session) => pluginSwitches.report(event, session),

  // The owner's sidebar Workspaces (sidebar-workspaces.mjs): their app takes
  // its agents' requests and answers them. Admin only: never a guest's app.
  "workspaces.next": (config, params) => sidebarWorkspaces.next(params),
  "workspaces.answer": (config, params) => sidebarWorkspaces.answer(params),

  // Admin-only guest token management (multi-tenant hosting). Sandboxed
  // guests only: a host-access guest or an admin token comes from the
  // `buzz-host tokens` CLI on the machine, never from an app connection.
  async "tokens.create"(config, params = {}) {
    assertSandboxedShare(params);
    const { label, ownerPubkey, maxAgents, maxConcurrency, allowedRuntimes, allowSandboxDesktop, invitedBy, withDirect } = params;
    const { token, record } = await tokenStore.create({
      label,
      ownerPubkey,
      maxAgents,
      maxConcurrency,
      allowedRuntimes,
      allowHostDesktop: false,
      allowSandboxDesktop: allowSandboxDesktop !== false,
      invitedBy,
    });
    // An owner pubkey bound to a guest token: that owner's agents lose custom runtimes now, not at the next start.
    if (record.ownerPubkey) await reconcileCustomRuntimes(await listAllMetas());
    // The machine's own iroh route, so the invite reaches it without the
    // public URL; absent without iroh-addr.json (then the invite is as before).
    // Node id + home relay only (invites get forwarded): `withDirect: true`
    // asks for the direct IP addresses too.
    const routes = inviteRoutes(await readRoutes(RUN_DIR, { publicGuestUrl: config.publicGuestUrl }), { direct: withDirect === true });
    return {
      token,
      record,
      inviteUrl: buildInviteUrl(config.publicGuestUrl, token),
      ...(routes.some((route) => route.type === "iroh") ? { routes } : {}),
    };
  },
  async "tokens.createDelegate"(
    config,
    { label, ownerPubkey, peerMachineId, agents, runtimes, allowedRuntimes, access, workspaces, maxConcurrency, maxTaskMs, expiresAt },
  ) {
    const { token, record } = await tokenStore.createDelegate({
      label,
      ownerPubkey,
      peerMachineId,
      agents,
      allowedRuntimes: allowedRuntimes ?? runtimes,
      access,
      workspaces,
      maxConcurrency,
      maxTaskMs,
      expiresAt,
    });
    const routes = await readRoutes(RUN_DIR, {
      publicGuestUrl: config.publicGuestUrl,
      publicUrl: config.publicUrl,
    });
    return { token, record, routes, machineId: MACHINE_ID };
  },
  // Admin only (auth.mjs ADMIN_ONLY_METHODS). {refresh: true} checks GitHub now.
  async "host.update.status"(config, params = {}) {
    return hostUpdates.summary(config, { refresh: params?.refresh === true });
  },
  async "host.update.start"(config, _params, session) {
    return hostUpdates.start(config, { by: session?.login || session?.label || "admin" });
  },

  async "tokens.list"() {
    const [tokens, metas] = await Promise.all([tokenStore.list(), listAllMetas()]);
    return {
      tokens: tokens.map((t) =>
        t.role === "admin"
          ? t
          : t.role === "delegate"
            ? {
                ...t,
                liveTasks: delegateExecutor.liveCount(t.id),
              }
            : {
                ...t,
                agentCount: metas.filter(
                  (m) => (t.ownerPubkey && m.owner === t.ownerPubkey) || (!m.activated && m.createdByTokenId === t.id),
                ).length,
              },
      ),
    };
  },
  // Change a guest's limits. Its open connections are closed so they sign in
  // again under the new limits (the Buzz client reconnects by itself).
  async "tokens.update"(_config, params = {}) {
    assertSandboxedShare(params);
    const { id, label, maxAgents, maxConcurrency, allowedRuntimes, allowSandboxDesktop } = params;
    const record = await tokenStore.update(id, { label, maxAgents, maxConcurrency, allowedRuntimes, allowSandboxDesktop });
    closeTokenSockets(record.id);
    return { record };
  },
  async "tokens.revoke"(_config, { id }) {
    const record = await tokenStore.revoke(id);
    await dropTokenAccess(record);
    if (record.ownerPubkey) await reconcileCustomRuntimes(await listAllMetas());
    return { record };
  },

  // Admin-only peer host link management (cross-machine delegation, host A).
  async "links.add"(_config, params) {
    return linkManager.add(params ?? {});
  },
  async "links.list"() {
    return linkManager.list();
  },
  async "links.update"(_config, params) {
    return linkManager.update(params ?? {});
  },
  async "links.remove"(_config, params) {
    return linkManager.remove(params ?? {});
  },
  async "links.test"(_config, { linkId, id, selector } = {}) {
    return linkManager.test(linkId ?? id ?? selector);
  },

  // Automatic same-owner pairing (pairing.mjs). pair.* need no token: they
  // check the caller's owner-attested machine key and mint a delegate token.
  async "pair.challenge"(_config, _params, session) {
    return pairingService.challenge(session);
  },
  async "pair.request"(_config, params, session) {
    return pairingService.request(session, params ?? {});
  },
  // Admin: pair this machine with another of the owner's machines (or renew
  // the auto-paired link `link`), and the receiving side's opt-in.
  async "links.pair"(config, { url, link, name, access, replace } = {}) {
    return pairAndSave({
      manager: linkManager,
      identity: machineIdentity(config, MACHINE_KEY),
      machineId: MACHINE_ID,
      name: machineName(config.machineName),
      url,
      link,
      access,
      replace: replace === true,
      linkName: name,
    });
  },
  async "pairing.status"(config) {
    return pairingStatus(config);
  },
  async "pairing.set"(config, { enabled, allowHost, denyHost, unblock } = {}) {
    const raw = JSON.parse(await fs.readFile(CONFIG, "utf8"));
    const next = { ...(raw.autoPair && typeof raw.autoPair === "object" ? raw.autoPair : {}) };
    if (enabled !== undefined) next.enabled = enabled === true;
    const hosts = new Set(autoPairPolicy({ autoPair: next }).hostMachines);
    if (allowHost !== undefined) hosts.add(parsePubkey(allowHost));
    if (denyHost !== undefined) hosts.delete(parsePubkey(denyHost));
    next.hostMachines = [...hosts];
    await updateConfigFile({ autoPair: next });
    config.autoPair = next;
    if (unblock !== undefined) await tokenStore.clearPairBlock(parsePubkey(unblock));
    return pairingStatus(config);
  },

  // Narrow executor API for peer-host delegate tokens (host B).
  async "delegate.hello"(config, params, session) {
    return delegateExecutor.methods["delegate.hello"](config, params, session);
  },
  async "delegate.start"(config, params, session) {
    return delegateExecutor.methods["delegate.start"](config, params, session);
  },
  async "delegate.followup"(config, params, session) {
    return delegateExecutor.methods["delegate.followup"](config, params, session);
  },
  async "delegate.cancel"(config, params, session) {
    return delegateExecutor.methods["delegate.cancel"](config, params, session);
  },
  async "delegate.release"(config, params, session) {
    return delegateExecutor.methods["delegate.release"](config, params, session);
  },
  async "delegate.sync"(config, params, session) {
    return delegateExecutor.methods["delegate.sync"](config, params, session);
  },

  // Devices approved for this machine's iroh gateway (gateway-devices.mjs;
  // `buzz-host devices` is the same at a shell). Owner only: ADMIN_ONLY_METHODS
  // refuses guests and delegates, and each method checks again here.
  async "gateway.devices.list"(_config, _params, session) {
    assertOwnerSession(session, "gateway.devices.list");
    return listDevices({ home: HOME });
  },
  async "gateway.devices.approve"(_config, params, session) {
    assertOwnerSession(session, "gateway.devices.approve");
    return approveDevice({ home: HOME }, params?.device, params?.label ?? "");
  },
  async "gateway.devices.remove"(_config, params, session) {
    assertOwnerSession(session, "gateway.devices.remove");
    return removeDevice({ home: HOME }, params?.device);
  },
  async "gateway.devices.rename"(_config, params, session) {
    assertOwnerSession(session, "gateway.devices.rename");
    return renameDevice({ home: HOME }, params?.device, params?.label ?? "");
  },
  // Pairing a new device by link / QR code (gateway-pairing.mjs): start mints a
  // one-time offer, status shows the claiming device and the code to compare,
  // confirm adds it to the allow file, cancel withdraws the offer.
  // With `person` (a member's pubkey) and `name`, the offer is for that
  // person: it lives 24 hours and their device's signature confirms it.
  async "gateway.pair.start"(_config, params, session) {
    assertOwnerSession(session, "gateway.pair.start");
    const result = await gatewayPairing.startPairing(
      { home: HOME, readRelay: readPairingRelay },
      {
        person: params?.person,
        name: params?.name,
        invite: params?.invite,
        relay: params?.relay,
        relayAuthor: params?.relayAuthor,
        members: params?.members,
      },
    );
    if (result.person || result.invite) personPairingTick();
    return result;
  },
  async "gateway.pair.list"(_config, _params, session) {
    assertOwnerSession(session, "gateway.pair.list");
    return gatewayPairing.listPersonPairings({ home: HOME });
  },
  async "gateway.pair.status"(_config, params, session) {
    assertOwnerSession(session, "gateway.pair.status");
    return gatewayPairing.pairingStatus({ home: HOME }, params?.offer);
  },
  async "gateway.pair.confirm"(_config, params, session) {
    assertOwnerSession(session, "gateway.pair.confirm");
    return gatewayPairing.confirmPairing({ home: HOME }, params?.offer, params?.device, params?.label ?? "");
  },
  // With `invite: {id}` or `{code}` (a revoked invite): cancels the pairing tied to it.
  async "gateway.pair.cancel"(_config, params, session) {
    assertOwnerSession(session, "gateway.pair.cancel");
    if (params?.invite) return gatewayPairing.cancelInvitePairing({ home: HOME }, params.invite);
    return gatewayPairing.cancelPairing({ home: HOME }, params?.offer);
  },

  // Remote files for Buzz Desktop (fs.mjs): admins work in this host's home,
  // guests only inside their jailed sandbox folder (fsOptionsFor). All are
  // unserialized: file work must never wait behind an agent turn.
  async "fs.list"(_config, params, session) {
    return listHostDirectory(params ?? {}, await fsOptionsFor(session));
  },
  async "fs.read"(_config, params, session) {
    return readHostFile(params ?? {}, await fsOptionsFor(session));
  },
  async "fs.write"(_config, params, session) {
    return writeHostFile(params ?? {}, await fsOptionsFor(session));
  },
  async "fs.mkdir"(_config, params, session) {
    return createHostDirectory(params ?? {}, await fsOptionsFor(session));
  },
  async "fs.rename"(_config, params, session) {
    return renameHostPath(params ?? {}, await fsOptionsFor(session));
  },
  async "fs.delete"(_config, params, session) {
    return deleteHostPath(params ?? {}, await fsOptionsFor(session));
  },

  async remove(config, { pubkey }, session) {
    checkPubkey(pubkey);
    // Not here is said, not refused: Buzz's Delete calls this again when a later step of it failed.
    const existing = await meta(pubkey).catch(() => undefined);
    if (!existing) return { notHere: true };
    assertAgentAccess(session, existing);
    await services.disableAndStop(pubkey).catch(() => {});
    await runnerManager.cleanupAgent(pubkey).catch(() => {});
    await orchestrator.forget(pubkey).catch(() => {});
    if (DESKTOP_SUPPORTED) await desktop.stop(pubkey).catch(() => {});
    await fs.rm(dir(pubkey), { recursive: true, force: true });
    watcher.sync(pubkey, null);
    attention.forget(pubkey);
    discovery?.notifyChanged();
    return {};
  },
};

// ---------- minimal WebSocket (RFC 6455) ----------

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 1 << 20;

function frame(opcode, payload) {
  const len = payload.length;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : len < 65536
        ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
        : (() => {
            const b = Buffer.alloc(10);
            b[0] = 0x80 | opcode;
            b[1] = 127;
            b.writeBigUInt64BE(BigInt(len), 2);
            return b;
          })();
  return Buffer.concat([head, payload]);
}

function serveSocket(socket, onText) {
  let buffer = Buffer.alloc(0);
  // A fragmented message may not exceed one MAX_FRAME-sized message in total.
  const message = createFragmentBuffer({ maxBytes: MAX_MESSAGE_BYTES });
  // A reply can finish after its client left: there is no one to send it to.
  const send = (text) => socket.writable && socket.write(frame(1, Buffer.from(text)));
  let closing = false;
  watchWebSocket(socket, { pingFrame: frame(9, Buffer.alloc(0)) });
  socket.on("data", (chunk) => {
    if (closing) return;
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const fin = buffer[0] & 0x80;
      const opcode = buffer[0] & 0x0f;
      const masked = buffer[1] & 0x80;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked || len > MAX_FRAME) return socket.destroy();
      if (buffer.length < offset + 4 + len) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(offset + 4 + len);
      if (opcode === 8) {
        closing = true;
        closeWebSocket(socket, frame(8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 9) {
        socket.write(frame(10, payload));
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 1 || opcode === 0) {
        // Continuation frames used to accumulate without a total cap, letting an
        // unauthenticated Funnel socket grow the server's heap without bound.
        if (!message.push(payload)) return socket.destroy();
        if (fin) onText(message.take().toString("utf8"), send);
      }
    }
  });
  socket.on("error", () => {});
}

// ---------- server ----------

const config = await loadConfig();
const MACHINE_ID = await loadMachineId({
  file: path.join(HOME, ".local/share/buzz-host/machine-id"),
  configured: config.machineId,
});
/** This machine's Nostr key (discovery with no agents; see machine.attest). */
const MACHINE_KEY = await loadMachineKey({ file: path.join(HOME, ".local/share/buzz-host/machine-key") });
/** What hello/pair report about the configured discovery owner (never the key). */
function discoveryOwnerState(config) {
  const owner = configuredOwner(config, MACHINE_KEY.pubkey);
  return owner
    ? { ownerPubkey: owner.ownerPubkey, relays: owner.relays, attested: owner.attested, enabled: config.discovery }
    : null;
}
/** Machine discovery publisher (set once boot reaches it; null when off). */
let discovery = null;
// macOS: the short /tmp base is shared space, so create it 0700 and refuse one
// another user planted. (Linux's /run/user/<uid> is already private.)
if (process.platform === "darwin") {
  await ensurePrivateDir(runtimeBase());
  await fs.mkdir(RUN_DIR, { recursive: true, mode: 0o700 });
}
const tokenStore = createTokenStore({ filePath: path.join(HOME, ".local/share/buzz-host/tokens.json") });
const authRateLimiter = createAuthRateLimiter({ maxFailures: 10, windowMs: 60_000 });
/** tokenId -> Set<Socket> (guest and admin token sockets) for immediate disconnect on revoke. */
const guestSockets = new Map();

/** Tokens revoked while this server runs: their sessions refuse every further call. */
const revokedTokenIds = new Set();

/** Close every open socket signed in with this token. */
function closeTokenSockets(tokenId) {
  const sockets = guestSockets.get(tokenId);
  if (!sockets) return;
  for (const sock of sockets) closeWebSocket(sock, frame(8, Buffer.alloc(0)));
  guestSockets.delete(tokenId);
}

/** Close a revoked/expired token's sockets, stop delegate tasks, drop desktop tickets, and stop guest desktops. */
async function dropTokenAccess(record, reason = "revoked") {
  revokedTokenIds.add(record.id);
  if (record.role === "delegate") {
    await delegateExecutor.dropToken(record.id, reason).catch(() => {});
  }
  closeTokenSockets(record.id);
  for (const [t, v] of viewTickets) {
    if (v.tokenId === record.id) viewTickets.delete(t);
  }
  // A revoked guest's desktops stop. Admin and delegate tokens never own desktops.
  if (record.role === "guest" && DESKTOP_SUPPORTED) {
    const metas = await listAllMetas();
    for (const m of metas) {
      if (m.createdByTokenId === record.id || (record.ownerPubkey && m.owner === record.ownerPubkey)) {
        desktopLastActivity.delete(m.pubkey);
        await desktop.stop(m.pubkey).catch(() => {});
      }
    }
  }
}

// `buzz-host-tokens revoke` only edits tokens.json: catch those revocations,
// expired delegate tokens, and deleted records for connected sockets and live tasks.
const REVOKE_SWEEP_MS = 15_000;
const revokeSweepTimer = setInterval(() => {
  void (async () => {
    const checked = new Set();
    for (const tokenId of [...guestSockets.keys()]) {
      checked.add(tokenId);
      const record = await tokenStore.getById(tokenId);
      if (record && !record.revokedAt && !isTokenExpired(record)) continue;
      const reason = record?.revokedAt ? "revoked" : record && isTokenExpired(record) ? "expired" : "revoked";
      console.log(`token ${tokenId} ${reason} or removed: closing its connections`);
      await dropTokenAccess(record ?? { id: tokenId, role: "guest", ownerPubkey: null }, reason);
    }
    const allTokens = await tokenStore.list().catch(() => []);
    for (const record of allTokens) {
      if (record.role !== "delegate" || checked.has(record.id)) continue;
      if (delegateExecutor.liveCount(record.id) === 0) continue;
      if (!record.revokedAt && !isTokenExpired(record)) continue;
      const reason = record.revokedAt ? "revoked" : "expired";
      console.log(`delegate token ${record.id} ${reason}: cancelling live tasks`);
      await dropTokenAccess(record, reason);
    }
  })().catch((error) => console.error(`token revoke sweep failed: ${error.message}`));
}, REVOKE_SWEEP_MS);
revokeSweepTimer.unref();
const memory = createMemory({ dataDir: DATA });
const pluginSwitches = createPluginSwitches({ file: path.join(HOME, ".local/share/buzz-host/plugin-switches.json"), plugins: PLUGINS.map(({ id }) => id) });
const pluginTools = createPluginTools({ dataDir: DATA, switches: pluginSwitches, isGuest: isGuestAgent, watches: () => attention.pluginWatches });
const delegateExecutor = createDelegateExecutor({
  dataDir: DATA,
  stateDir: path.join(HOME, ".local/share/buzz-host/delegate"),
  workDir: WORK,
  runDir: RUN_DIR,
  configDir: path.dirname(CONFIG),
  homeDir: HOME,
  machineId: MACHINE_ID,
  config: () => config,
  tokenStore,
  catalog: (runtime) => runtimeCatalog(runtime),
  customRuntimes: () => runtimeList().filter((rt) => rt.custom),
  ensureHermes: (profile) => ensureSessionEnv(profile || ""),
  workerWatch: { ranOutOfMemory: services.ranOutOfMemory },
});
await delegateExecutor.start();
let orchestrator;
const linkManager = createLinkManager({
  filePath: path.join(path.dirname(CONFIG), "links.json"),
  config: () => config,
  libDir: LIB,
  onDelegateEvent: (linkId, evt) => orchestrator?.handleDelegateEvent(linkId, evt),
  onLinkDisconnect: (linkId) => orchestrator?.handleLinkDisconnect(linkId),
  onLinkReconnect: (linkId) => void orchestrator?.handleLinkReconnect(linkId),
  onLinkRevoked: (link, reason) => void orchestrator?.handleLinkRevoked(link, reason),
});
async function installedRuntimes() {
  const ids = await Promise.all(Object.keys(RUNTIME_TITLES).map(async (id) => ((await runtimeUsable(id)) ? id : null)));
  return ids.filter(Boolean);
}
// Automatic same-owner pairing, receiving side. config.json is read on every
// request, so `buzz-host tokens auto-pair on|off` applies without a restart.
const pairingService = createPairingService({
  tokenStore,
  machineKey: MACHINE_KEY,
  machineId: MACHINE_ID,
  readConfig: async () => JSON.parse(await fs.readFile(CONFIG, "utf8")),
  machineName: () => machineName(config.machineName),
  routes: () => readRoutes(RUN_DIR, { publicGuestUrl: config.publicGuestUrl, publicUrl: config.publicUrl }),
  runtimes: installedRuntimes,
  rateLimiter: authRateLimiter,
  onSuperseded: (records) => {
    for (const record of records) void dropTokenAccess(record, "replaced by a new automatic pairing");
  },
});
async function pairingStatus(config) {
  const raw = JSON.parse(await fs.readFile(CONFIG, "utf8").catch(() => "{}"));
  const identity = machineIdentity(raw, MACHINE_KEY);
  const tokens = await tokenStore.list();
  const { links } = await linkManager.list();
  return {
    ...autoPairPolicy(raw),
    machinePubkey: MACHINE_KEY.pubkey,
    ready: !identity.error,
    reason: identity.error ?? null,
    issued: tokens.filter((t) => t.role === "delegate" && t.pairedMachinePubkey && !t.supersededBy),
    links: links.filter((l) => l.autoPair),
  };
}
// Renew auto-paired links (this machine as A) before their tokens expire.
const PAIR_RENEW_MS = 6 * 3_600_000;
async function renewAutoPairedLinks() {
  const identity = machineIdentity(config, MACHINE_KEY);
  if (identity.error) return;
  for (const link of linksDueForRenewal(await linkManager.store.list())) {
    if (linkManager.hasActiveTasks(link.id)) continue;
    try {
      await pairAndSave({
        manager: linkManager,
        identity,
        machineId: MACHINE_ID,
        name: machineName(config.machineName),
        link: link.id,
      });
      console.log(`auto-pair: renewed the link to ${link.name}`);
    } catch (error) {
      console.warn(`auto-pair: renewing the link to ${link.name} failed: ${error.message}`);
    }
  }
}
const pairRenewStart = setTimeout(() => void renewAutoPairedLinks(), 120_000);
pairRenewStart.unref?.();
const pairRenewTimer = setInterval(() => void renewAutoPairedLinks(), PAIR_RENEW_MS);

// Offers sent to a person are confirmed by their device's signature, so the
// owner's list shows the device paired within seconds even with the app closed.
// Invite offers check the signer against the relay's current member list,
// read as one of this host's agents in that community.
const readPairingRelay = gatewayPairing.createRelayReader({ dataDir: DATA });
let personPairingBusy = false;
function personPairingTick() {
  if (personPairingBusy) return;
  personPairingBusy = true;
  gatewayPairing
    .autoConfirmPersonOffers({ home: HOME, readRelay: readPairingRelay })
    .then((done) => {
      for (const d of done) {
        if (d.state === "confirmed") console.log(`gateway pairing: offer ${d.offer} confirmed by its person's signature (${d.label})`);
        else if (d.state === "refused") console.warn(`gateway pairing: offer ${d.offer} refused: the device's signature didn't match the person`);
        else if (d.state === "rejected")
          console.warn(
            `gateway pairing: offer ${d.offer}: a claim was turned down (${d.reason === "relay" ? "the member list couldn't be read" : "not a new member"}); the offer stays open`,
          );
        else console.warn(`gateway pairing: offer ${d.offer}: ${d.error}`);
      }
    })
    .catch(() => {})
    .finally(() => {
      personPairingBusy = false;
    });
}
const personPairingTimer = setInterval(personPairingTick, 1000);
personPairingTimer.unref?.();
pairRenewTimer.unref?.();
const sidebarWorkspaces = createSidebarWorkspaces({
  dataDir: DATA,
  file: path.join(HOME, ".local/share/buzz-host/sidebar-workspaces.json"),
});
orchestrator = createOrchestrator({
  dataDir: DATA,
  stateDir: path.join(HOME, ".local/share/buzz-host/orchestrator"),
  runDir: RUN_DIR,
  machineId: MACHINE_ID,
  links: linkManager,
  sidebarWorkspaces,
  catalog: (runtime) => runtimeCatalog(runtime),
  customRuntimes: () => runtimeList().filter((rt) => rt.custom),
  customRuntimesFor: (m) => customRuntimesFor(m),
  ensureHermes: (profile) => ensureSessionEnv(profile || ""),
  // A guest's sandboxed agent runs only the runtimes its guest token allows,
  // including agents the admin made for or gave to that guest (see guestRuntimeLimit).
  // If the tokens can't be read, allow none.
  sandboxRuntimes: async (m) => {
    const tokens = await tokenStore.list().catch(() => null);
    if (!tokens) return [];
    return guestRuntimeLimit(tokens, m);
  },
  onChange: (pubkey) => hostEvents.emit("orchestrator", pubkey),
  limits: { workerWatch: { ranOutOfMemory: services.ranOutOfMemory } },
});
// Tasks that were live when buzz-host stopped: follow their workers again, here and on linked hosts.
void orchestrator.resumeTasks().then(
  (n) => n && console.log(`orchestrator: picking up the live tasks of ${n} agent(s)`),
  (error) => console.warn(`orchestrator: picking up live tasks failed: ${error.message}`),
);
// Route _acp_turn_start / _acp_turn_step / _acp_turn_done to delegateExecutor first for channels
// owned by a cross-machine delegate task, falling through to local orchestrator.
const turnAndOrchExtra = {
  handles: (name) => orchestrator.handles(name),
  async call(pubkey, name, args) {
    if (TURN_SIGNALS.has(name)) {
      const delegated = delegateExecutor.onProxyTurnEvent(pubkey, name, args);
      if (delegated !== null) return delegated;
    }
    return orchestrator.call(pubkey, name, args);
  },
};
const hermesHostExtra = {
  handles: (name) => name === "_ensure_hermes_profile",
  async call(_pubkey, _name, args) {
    const raw = typeof args?.profile === "string" ? args.profile.trim() : "";
    const profile = raw.toLowerCase() === "default" ? "" : raw;
    if (profile && !PROFILE.test(profile)) throw new Error("Invalid Hermes profile name");
    await checkProfile(profile);
    await ensureSessionEnv(profile);
    return { ok: true, profile };
  },
};
const attention = createAttention({
  dataDir: DATA,
  runDir: RUN_DIR,
  extra: [memory, pluginTools, sidebarWorkspaces, turnAndOrchExtra, hermesHostExtra, runtimeTimersHost],
  pluginTools,
  runtimeNow: async (pubkey, { channel, root }) => {
    const m = await meta(pubkey);
    const { runtime, profile } = runtimeOf(m);
    return channel ? (await chatSettingsFor(pubkey, channel, root, runtime, profile, isSandboxed(m), await customRuntimesFor(m))).runtime : runtime;
  },
});
const runnerManager = createRunnerManager({
  dataDir: DATA,
  runDir: RUN_DIR,
  workDir: WORK,
  libDir: LIB,
  homeDir: HOME,
  // The bridge's allowlist decides what a sandboxed agent may call; Memory,
  // orchestrator and turn notices answer here, Attention the rest (no host
  // Hermes profile tools).
  callTool: (pubkey, name, args, call) => {
    const handler = [memory, pluginTools, turnAndOrchExtra, runtimeTimersHost].find((h) => h?.handles?.(name));
    return handler ? handler.call(pubkey, name, args ?? {}, call) : attention.callTool(pubkey, name, args, call);
  },
  isAttentionEnabled: async (pubkey) => (await attention.load(pubkey)).record.attentionEnabled,
  isOrchestrateEnabled: async (pubkey) => (await meta(pubkey).catch(() => ({}))).orchestrate === true,
  orchestratorTools: ORCHESTRATOR_TOOLS,
  isGuestAgent: (m) => isGuestAgent(m),
  // Computer tools for a Docker agent's own sidecar desktop.
  isDesktopEnabled: async (pubkey) => DESKTOP_SUPPORTED && (await meta(pubkey).catch(() => ({}))).desktop === true,
  computerModule: () => import("./desktop/computer.mjs"),
  // The sidecar desktop mounts the same /workspace as the agent's container.
  workspaceDirFor: async (pubkey) => {
    const m = await meta(pubkey).catch(() => null);
    return m && isSandboxed(m) ? workspaceDirOf(pubkey, m) : undefined;
  },
});
// Event watches: one relay connection per agent that has any, fed to Attention.
const watcher = createRelayWatcher({
  dataDir: DATA,
  onEvent: (pubkey, event) => attention.watchEvent(pubkey, event),
  // Each (re)connect: catch the agent's watches up to it.
  onReady: (pubkey) => attention.connected(pubkey),
});
attention.onChange = (pubkey, record) => {
  watcher.sync(pubkey, record);
  hostEvents.emit("attention", pubkey);
};
attention.relay = watcher;
await attention.start();
// Every agent session's MCP bridge talks to this one server on mcp.sock: the
// memory, orchestrator and Attention handlers stay in buzz-host, so a session
// costs the tiny C bridge instead of a Node process per session.
const mcpServer = createMcpServer({
  runDir: RUN_DIR,
  callTool: async (pubkey, name, args, call) => {
    const handler = [memory, pluginTools, sidebarWorkspaces, orchestrator, hermesHostExtra].find((h) => h?.handles?.(name));
    return handler ? handler.call(pubkey, name, args ?? {}, call) : attention.callTool(pubkey, name, args, call);
  },
  computerModule: () => import("./desktop/computer.mjs"),
});
await mcpServer.start();
for (const pubkey of await attention.enabledAgents())
  watcher.sync(pubkey, (await attention.load(pubkey)).record);
const allAgentMetas = [];
for (const name of (await fs.readdir(DATA).catch(() => [])).filter((n) => HEX64.test(n))) {
  const m = await meta(name).catch(() => undefined);
  if (m) allAgentMetas.push(m);
}
await runnerManager.reconcileOnStartup(allAgentMetas);
// Machine discovery: this host's status, encrypted to each owner, on their relay.
discovery = config.discovery
  ? createDiscoveryPublisher({
      dataDir: DATA,
      runDir: RUN_DIR,
      machineId: MACHINE_ID,
      machineKey: MACHINE_KEY,
      intervalMs: config.discoveryIntervalMs,
      config: () => config,
      runtimes: async () => {
        const ids = await Promise.all(
          Object.keys(RUNTIME_TITLES).map(async (id) => ((await runtimeUsable(id)) ? id : null)),
        );
        return ids.filter(Boolean);
      },
      capabilities: async () => ({
        desktop: DESKTOP_SUPPORTED,
        docker: (await runnerManager.availableRunners()).some((r) => r.id === "docker" && r.available),
        // As in hello (owner-only gateway.devices.* and gateway.pair.*).
        gatewayDevices: true,
        gatewayPairing: true,
        gatewayPersonPairing: true,
      }),
    })
  : null;
discovery?.start();
await attention.syncNotes(allAgentMetas.map((m) => m.pubkey));
// Sync Antigravity PreToolUse guard plugin (denies `schedule` for Buzz agents)
// into ~/.gemini/config/plugins/buzz-host-guards if bundled under LIB/agy-plugin.
try {
  const agySrc = path.join(LIB, "agy-plugin", "buzz-host-guards");
  const agyDst = path.join(HOME, ".gemini", "config", "plugins", "buzz-host-guards");
  const entries = await fs.readdir(agySrc, { withFileTypes: true }).catch(() => []);
  if (entries.length) {
    await fs.mkdir(agyDst, { recursive: true, mode: 0o700 });
    for (const e of entries) {
      if (!e.isFile()) continue;
      const srcFile = path.join(agySrc, e.name);
      const dstFile = path.join(agyDst, e.name);
      await fs.copyFile(srcFile, dstFile);
      if (e.name.endsWith(".sh")) await fs.chmod(dstFile, 0o755);
    }
  }
} catch (error) {
  console.warn(`agy guard plugin sync skipped: ${error.message}`);
}
// Agents an older release last set up for its acp runner: rewrite their
// runtime.env for the native runner and restart the running ones. meta.json
// says so too, so a rollback keeps them there. (A Codex agent is left as it
// is: the runner answers that hosts don't run it any more.)
for (const m of allAgentMetas) {
  if (!m?.activated || !isSupportedRuntime(m.runtime)) continue;
  const env = await fs.readFile(path.join(dir(m.pubkey), "runtime.env"), "utf8").catch(() => "");
  if (m.harness !== "acp" && env.includes("BUZZ_HOST_HARNESS='native'")) continue;
  try {
    m.harness = "native";
    await saveMeta(m.pubkey, m);
    await writeRuntimeEnv(m.pubkey, m);
    if ((await active(m.pubkey)) === "active") await services.restart(m.pubkey);
    console.log(`agent ${m.pubkey.slice(0, 8)}: moved to the native runner`);
  } catch (error) {
    console.error(`agent ${m.pubkey.slice(0, 8)}: not moved to the native runner: ${error.message}`);
  }
}
// Agents set up before the "buzz" MCP server (memory, 2026-11-17) still name
// mcp/attention, or nothing: rewrite their runtime.env once and restart them.
for (const m of allAgentMetas) {
  const name = m.pubkey;
  if (!m?.activated || isSandboxed(m)) continue;
  const env = await fs.readFile(path.join(dir(name), "runtime.env"), "utf8").catch(() => "");
  if (env.includes(path.join(dir(name), "mcp", "buzz"))) continue;
  try {
    await writeRuntimeEnv(name, m);
    if ((await active(name)) === "active") await services.restart(name);
    console.log(`agent ${name.slice(0, 8)}: now has the buzz MCP server (memory)`);
  } catch (error) {
    console.error(`agent ${name.slice(0, 8)}: buzz MCP server not set up: ${error.message}`);
  }
}
// Custom runtimes are opt-in per agent (BUZZ_HOST_CUSTOM_RUNTIMES=1, the owner's own host agents only): an
// agent whose runtime.env says otherwise (set up before custom runtimes, or since given to a guest) gets it
// rewritten, and so does one whose guest timer caps (BUZZ_HOST_GUEST_TIMER_CAPS) don't match. A running one
// restarts only to lose custom runtimes or gain the caps; the rest waits for its next restart. A guest's agent
// also loses "Hand out tasks" when that only came on by default (orchestrateByDefault); its tools refuse at once,
// so one that loses nothing else restarts when idle. Run at
// start-up and whenever a guest token is created or revoked (binding an owner pubkey to a guest token
// makes that owner's agents a guest's).
async function reconcileCustomRuntimes(metas) {
  for (const m of metas) {
    if (m?.activated && isSandboxed(m)) {
      await reconcileOwnerMounts(m);
      continue;
    }
    // A runtime hosts don't run any more (Codex) is left as it is, as above.
    if (!m?.activated || isSandboxed(m) || !(isSupportedRuntime(m.runtime) || isCustomRuntime(m.runtime))) continue;
    const env = await fs.readFile(path.join(dir(m.pubkey), "runtime.env"), "utf8").catch(() => null);
    if (env === null) continue;
    const want = await customRuntimesFor(m);
    // The guest timer caps follow the same binding.
    const caps = await isGuestAgent(m);
    const capsChange = env.includes("BUZZ_HOST_GUEST_TIMER_CAPS='1'") !== caps;
    // Tokens that can't be read make it a guest's too, but the switch wouldn't come back: not for that.
    const switchedOff = caps && m.orchestrate === true && m.orchestrateByDefault === true && (await tokenStore.list().catch(() => null)) !== null;
    // Written before that line was: the runner reads it from its next start (an update restarts it).
    const orchestrateChange = env.includes("BUZZ_HOST_ORCHESTRATE='1'") !== (m.orchestrate === true);
    if (env.includes("BUZZ_HOST_CUSTOM_RUNTIMES='1'") === want && !env.includes("BUZZ_HOST_NO_CUSTOM_RUNTIMES") && !capsChange && !orchestrateChange && !switchedOff) continue;
    try {
      if (switchedOff) {
        const { orchestrateByDefault: _, ...kept } = await meta(m.pubkey); // read again: restarts before this one take time
        Object.assign(m, kept, { orchestrate: false });
        await saveMeta(m.pubkey, { ...kept, orchestrate: false });
      }
      await writeRuntimeEnv(m.pubkey, m);
      if (switchedOff && !capsChange) await restartWhenIdle(m.pubkey, m.name);
      else if ((!want || (capsChange && caps)) && (await active(m.pubkey)) === "active") await services.restart(m.pubkey);
      console.log(
        `agent ${m.pubkey.slice(0, 8)}: custom runtimes ${want ? "allowed from its next restart" : "off"}` +
          (capsChange ? `; guest timer caps ${caps ? "on" : "off from its next restart"}` : "") +
          (switchedOff ? "; handing out tasks off" : ""),
      );
    } catch (error) {
      console.error(`agent ${m.pubkey.slice(0, 8)}: custom runtime setting not written: ${error.message}`);
    }
  }
}
// The same binding decides whether a sandboxed agent may get the owner's extra folders
// (BUZZ_SANDBOX_OWNER_MOUNTS): one that became a guest's restarts at once to lose them.
async function reconcileOwnerMounts(m) {
  const env = await fs.readFile(path.join(dir(m.pubkey), "runtime.env"), "utf8").catch(() => null);
  if (env === null) return;
  const want = !(await isGuestAgent(m));
  if (env.includes("BUZZ_SANDBOX_OWNER_MOUNTS='1'") === want) return;
  try {
    await writeRuntimeEnv(m.pubkey, m);
    // "activating" too: a unit that is starting (or waiting to auto-restart) may already have read the old runtime.env.
    if (!want && ["active", "activating", "reloading"].includes(await active(m.pubkey))) await services.restart(m.pubkey);
    console.log(`agent ${m.pubkey.slice(0, 8)}: extra sandbox folders ${want ? "allowed from its next restart" : "off"}`);
  } catch (error) {
    console.error(`agent ${m.pubkey.slice(0, 8)}: extra sandbox folder setting not written: ${error.message}`);
  }
}
await reconcileCustomRuntimes(allAgentMetas);
// `buzz-host down` had turned off starting at login.
async function startAtLoginAgain() {
  let done = false;
  try {
    const activated = (await listAllMetas()).filter((m) => m?.activated).map((m) => m.pubkey);
    done = await startedAgain({ home: HOME, services: plainServices, activated });
  } catch (error) {
    console.error(`starting at login: ${error.message}`);
  }
  if (!done) setTimeout(startAtLoginAgain, 5 * 60_000).unref();
}
await startAtLoginAgain();
await claudeRpc.start();
// Agents whose wrapper still starts the Node buzz-mcp.mjs switch to the C
// bridge once it is installed. Running sessions keep the process they have;
// the next session each runtime starts picks the bridge up.
if (await hasBridge()) {
  for (const m of allAgentMetas) {
    if (!m?.activated || isSandboxed(m)) continue;
    const wrapper = await fs.readFile(path.join(dir(m.pubkey), "mcp", "buzz"), "utf8").catch(() => "");
    if (!wrapper.includes("buzz-mcp.mjs")) continue;
    try {
      await writeBuzzMcp(m.pubkey, m);
      console.log(`agent ${m.pubkey.slice(0, 8)}: buzz MCP wrapper now uses the C bridge`);
    } catch (error) {
      console.error(`agent ${m.pubkey.slice(0, 8)}: buzz MCP wrapper not refreshed: ${error.message}`);
    }
  }
}
// One request at a time per agent, so retries and edits never interleave.
const locks = new Map();
function serialized(key, task) {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  locks.set(key, next.catch(() => {}));
  return next;
}

function attachRpcSocket(socket, session) {
  socket.once("close", () => hostEvents.unsubscribe(session));
  serveSocket(socket, async (text, send) => {
    session.sendEvent ??= send;
    let id;
    try {
      const message = JSON.parse(text);
      id = message.id;
      const methodName = message.method;
      const method = methods[methodName];
      if (!method) throw new Error(`Unknown method ${methodName}`);
      if (session.tokenId && revokedTokenIds.has(session.tokenId)) {
        socket.destroy();
        throw new Error("Access token has been revoked");
      }
      if (methodName !== "auth") assertMethodAllowed(session, methodName);
      const params = message.params ?? {};
      const result = UNSERIALIZED.has(methodName)
        ? await method(config, params, session)
        : await serialized(params.pubkey ?? `${session.tokenId || "admin"}:${methodName}`, () =>
            method(config, params, session),
          );
      send(JSON.stringify({ id, result }));
      emitForMethod(hostEvents, methodName, params, result);
    } catch (error) {
      console.error(`error (${session.role}${session.tokenId ? `:${session.tokenId}` : ""}): ${error.message}`);
      send(JSON.stringify({ id, error: String(error.message ?? error) }));
    }
  });
}

// Tailnet listener: trusts Tailscale-User-Login from `tailscale serve`. Off
// when allowLogins is empty (token-only hosts): nothing then listens on `port`,
// so no local process can forge that header to get in.
const server =
  config.allowLogins.size > 0
    ? createServer((req, res) => {
        res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "text/plain" });
        res.end(req.url === "/health" ? "ok\n" : "not found\n");
      })
    : null;

server?.on("upgrade", (req, socket) => {
  socket.on("error", () => {}); // Node's own handler comes off at the upgrade
  const login = req.headers["tailscale-user-login"];
  const origin = req.headers.origin;
  const refuse = (code, why) => {
    console.warn(`refused ${code}: ${why} (login=${login ?? "-"} origin=${origin ?? "-"})`);
    socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
    socket.destroySoon();
  };
  if (!login || !config.allowLogins.has(login)) return refuse("403 Forbidden", "login");
  if (origin && !config.allowOrigins.has(origin)) return refuse("403 Forbidden", "origin");
  const key = req.headers["sec-websocket-key"];
  if (!key || req.headers.upgrade?.toLowerCase() !== "websocket")
    return refuse("400 Bad Request", "not a websocket");
  // A desktop view: RFB over binary frames, for the ticket desktop.view issued.
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/desktop") {
    const ticket = url.searchParams.get("ticket") ?? "";
    const view = viewTickets.get(ticket);
    viewTickets.delete(ticket);
    if (!isValidDesktopTicket(view, "admin")) return refuse("403 Forbidden", "desktop ticket");
    const st = desktop.status(view.pubkey);
    if (!st.running) return refuse("409 Conflict", "desktop not running");
    acceptUpgrade(req, socket);
    trackViewer(view.pubkey, socket);
    console.log(`desktop view: ${login} agent=${view.pubkey.slice(0, 8)}`);
    const leaseDir = desktop.desktopDir(view.pubkey);
    rfbBridge(socket, { rfbSocket: st.rfbSocket, leaseDir, viewerId: view.viewer });
    // A viewer that goes away while in control hands it back, so a closed tab
    // never leaves the agent locked out.
    socket.on("close", () => {
      try {
        leaseRelease(leaseDir, { viewerId: view.viewer });
      } catch {}
    });
    return;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  console.log(`connected (admin): ${login} origin=${origin ?? "-"}`);
  attachRpcSocket(socket, {
    authenticated: true,
    role: "admin",
    login,
    remoteAddress: req.socket.remoteAddress || "127.0.0.1",
  });
});

if (server) {
  server.listen(config.port, "127.0.0.1", () =>
    console.log(`buzz-host admin listening on 127.0.0.1:${config.port}`),
  );
} else {
  console.log("buzz-host: allowLogins is empty; tailnet listener off, access tokens only");
}

// Token listener (Tailscale Funnel /_buzz-host, zrok, any wss:// proxy).
// NEVER trusts Tailscale-User-Login headers: every socket authenticates with a
// guest (bhg_) or admin (bha_) access token. Serves /desktop only for valid,
// single-use tickets minted by an admin token or a trusted guest token.
let guestServer = null;
let irohSupervisor = null;
if (Number.isInteger(config.guestPort) && config.guestPort > 0) {
  const guestSocketRegistry = createGuestSocketRegistry({
    maxSockets: config.guestMaxSockets,
    maxUnauthenticated: config.guestMaxUnauthenticated,
  });
  guestServer = createServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "text/plain" });
    res.end(req.url === "/health" ? "ok\n" : "not found\n");
  });
  guestServer.on("upgrade", async (req, socket) => {
    socket.on("error", () => {}); // Node's own handler comes off at the upgrade
    const origin = req.headers.origin;
    // Tailscale Funnel appends the peer address it saw to X-Forwarded-For, so
    // only the RIGHTMOST entry is trustworthy: everything to its left is
    // client-supplied and spoofable (it keys the auth rate limiter).
    // Only a loopback peer (the tunnel) may say who the client is: with
    // guestHost 0.0.0.0 a LAN client connects directly and could forge it.
    const peer = req.socket.remoteAddress || "unknown";
    const remoteAddress = isLoopbackAddress(peer)
      ? clientIpFromForwardedFor(req.headers["x-forwarded-for"], peer)
      : peer;
    const refuse = (code, why) => {
      console.warn(`guest refused ${code}: ${why} (remote=${remoteAddress} origin=${origin ?? "-"})`);
      socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
      socket.destroySoon();
    };
    // Charged before the upgrade is accepted: unauthenticated sockets are cheap
    // to open and each one pins memory until it authenticates or times out.
    const slot = guestSocketRegistry.admit();
    if (!slot) return refuse("503 Service Unavailable", "connection cap");
    socket.once("close", () => slot.release());
    const idle = createIdleWatch({
      timeoutMs: config.guestSocketIdleMs,
      onTimeout: () => {
        console.warn(
          `guest socket closed after ${config.guestSocketIdleMs}ms without auth (remote=${remoteAddress})`,
        );
        socket.destroy();
      },
    });
    socket.once("close", () => idle.cancel());
    try {
      if (origin && !config.allowOrigins.has(origin)) return refuse("403 Forbidden", "origin");
      const key = req.headers["sec-websocket-key"];
      if (!key || req.headers.upgrade?.toLowerCase() !== "websocket")
        return refuse("400 Bad Request", "not a websocket");
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/desktop") {
        const ticket = url.searchParams.get("ticket") ?? "";
        const view = viewTickets.get(ticket);
        viewTickets.delete(ticket);
        if (!isValidDesktopTicket(view, "guest")) return refuse("403 Forbidden", "desktop ticket");
        // The ticket's token must still be live and of the ticket's role:
        // admin tokens always may view; guest tokens only when trusted.
        const tokenRecord = await tokenStore.getById(view.tokenId);
        if (!desktopTicketTokenAllowed(view, tokenRecord)) {
          return refuse("403 Forbidden", "desktop not permitted");
        }
        const st = desktop.status(view.pubkey);
        if (!st.running) return refuse("409 Conflict", "desktop not running");
        slot.authenticate(); // the single-use ticket is the credential here
        acceptUpgrade(req, socket);
        let set = guestSockets.get(view.tokenId);
        if (!set) {
          set = new Set();
          guestSockets.set(view.tokenId, set);
        }
        set.add(socket);
        trackViewer(view.pubkey, socket);
        console.log(
          `${view.role === "admin" ? "admin token" : "guest"} desktop view: ${tokenRecord.label} (${view.tokenId}) agent=${view.pubkey.slice(0, 8)}`,
        );
        const leaseDir = desktop.desktopDir(view.pubkey);
        rfbBridge(socket, { rfbSocket: st.rfbSocket, leaseDir, viewerId: view.viewer });
        socket.on("close", () => {
          const activeSet = guestSockets.get(view.tokenId);
          activeSet?.delete(socket);
          if (activeSet && activeSet.size === 0) guestSockets.delete(view.tokenId);
          try {
            leaseRelease(leaseDir, { viewerId: view.viewer });
          } catch {}
        });
        return;
      }
      const accept = createHash("sha1").update(key + GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // Public Funnel socket: it must authenticate within the idle window.
      idle.arm();
      let registeredTokenId = null;
      let registeredDelegateSend = null;
      const sendFrame = (text) => socket.writable && socket.write(frame(1, Buffer.from(text)));
      const session = {
        authenticated: false,
        role: "guest",
        tokenId: null,
        label: null,
        ownerPubkey: null,
        limits: null,
        remoteAddress,
        // Called by methods.auth on a successful token exchange: the idle
        // timeout and unauthenticated accounting stop applying.
        onAuthenticated() {
          slot.authenticate();
          idle.cancel();
        },
        registerTokenSocket(tokenId, role = "guest") {
          // A socket that died while the token was being verified must not be
          // tracked: its close event has already fired.
          if (socket.destroyed) return;
          registeredTokenId = tokenId;
          let set = guestSockets.get(tokenId);
          if (!set) {
            set = new Set();
            guestSockets.set(tokenId, set);
          }
          set.add(socket);
          if (role === "delegate") {
            registeredDelegateSend = sendFrame;
            delegateExecutor.registerSocket(tokenId, sendFrame);
          }
        },
      };
      socket.on("close", () => {
        if (registeredTokenId) {
          const set = guestSockets.get(registeredTokenId);
          set?.delete(socket);
          if (set && set.size === 0) guestSockets.delete(registeredTokenId);
          if (registeredDelegateSend) {
            delegateExecutor.unregisterSocket(registeredTokenId, registeredDelegateSend);
            registeredDelegateSend = null;
          }
        }
      });
      console.log(`guest socket connected: remote=${remoteAddress} origin=${origin ?? "-"}`);
      attachRpcSocket(socket, session);
    } catch (error) {
      console.error(`guest upgrade error: ${error.message}`);
      try {
        refuse("500 Internal Server Error", "upgrade error");
      } catch {}
    }
  });
  guestServer.listen(config.guestPort, config.guestHost, () => {
    console.log(`buzz-host guest listening on ${config.guestHost}:${config.guestPort}`);
    if (!isLoopbackAddress(config.guestHost))
      console.warn(
        `buzz-host: the token listener takes LAN connections on port ${config.guestPort} (guestHost ${config.guestHost}); every socket still needs an access token`,
      );
    irohSupervisor = createIrohSupervisor({
      config,
      libDir: LIB,
      configDir: path.dirname(CONFIG),
      runDir: RUN_DIR,
    });
    irohSupervisor.start();
  });
}

const idleSweepTimer =
  config.guestDesktopIdleMs > 0 || config.desktopIdleMs > 0
    ? setInterval(() => {
        void stopIdleDesktops(config).catch((error) => console.error(`desktop idle sweep failed: ${error.message}`));
      }, Number(process.env.BUZZHOST_DESKTOP_SWEEP_MS) > 0 ? Number(process.env.BUZZHOST_DESKTOP_SWEEP_MS) : 60_000)
    : null;
idleSweepTimer?.unref();

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`buzz-host shutting down (${signal})`);
  hostEvents.close();
  await claudeRpc.close().catch(() => {});
  if (idleSweepTimer) clearInterval(idleSweepTimer);
  clearInterval(revokeSweepTimer);
  clearTimeout(pairRenewStart);
  clearInterval(pairRenewTimer);
  clearInterval(personPairingTimer);
  await discovery?.stop().catch(() => {});
  await irohSupervisor?.stop().catch(() => {});
  server?.close();
  guestServer?.close();
  await mcpServer.stop().catch(() => {});
  // Both at once: a tool call that sets up a watch may be waiting for its program.
  const watchesStopped = attention.pluginWatches.stop();
  pluginTools.stop();
  await watchesStopped;
  await runnerManager.close().catch(() => {});
  await linkManager.close().catch(() => {});
  await delegateExecutor.close().catch(() => {});
  await orchestrator.close().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
