import { BACKUP_RUNTIMES } from "./recovery/coordinator.mjs";
import { normalizeHopCap } from "./intake/agent-guard.mjs";
import { runtimeSchedulersAllowed } from "../runtime-schedulers.mjs";

const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "off"]);

function bool(value, fallback) {
  if (value == null || value === "") return fallback;
  const normalized = String(value).toLowerCase();
  if (TRUE.has(normalized)) return true;
  if (FALSE.has(normalized)) return false;
  return fallback;
}

function integer(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function loadConfig(env = process.env) {
  const harness = env.BUZZ_HOST_HARNESS === "native" ? "native" : "acp";
  const concurrency = integer(env.BUZZ_RUNNER_CONCURRENCY ?? env.BUZZ_ACP_AGENTS, 4, 1, 16);
  const agentDir = env.BUZZ_HOST_AGENT_DIR || "";
  const wakeDir = env.BUZZ_ACP_WAKE_DIR || (agentDir ? `${agentDir}/wake` : "");
  const freshDir = env.BUZZ_ACP_FRESH_SESSION_DIR || (agentDir ? `${agentDir}/fresh` : "");
  return Object.freeze({
    harness,
    agentPubkey: env.BUZZ_HOST_AGENT || env.BUZZHOST_AGENT || env.BUZZ_MANAGED_AGENT || "",
    ownerPubkey: env.BUZZ_ACP_AGENT_OWNER || "",
    relayUrl: env.BUZZ_RELAY_URL || "",
    privateKey: env.BUZZ_PRIVATE_KEY || "",
    authTag: env.BUZZ_AUTH_TAG || "",
    agentDir,
    dataDir: agentDir,
    workspaceDir: env.BUZZ_HOST_WORKSPACE || "",
    controlDir: env.BUZZ_HOST_CONTROL_DIR || "",
    controlSock: env.BUZZ_HOST_CONTROL_SOCK || "",
    wakeDir,
    freshDir,
    sessionPolicy: env.BUZZ_ACP_SESSION_POLICY === "channel" ? "channel" : "thread",
    respondTo: env.BUZZ_ACP_RESPOND_TO || "owner-only",
    respondToAllowlist: String(env.BUZZ_ACP_RESPOND_TO_ALLOWLIST || "").split(",").map((x) => x.trim()).filter(Boolean),
    // owner-agents: how many agent hops a chain of agent mentions may take (1, at most 2).
    agentHopCap: normalizeHopCap(env.BUZZ_HOST_AGENT_HOP_CAP),
    concurrency,
    lazyPool: bool(env.BUZZ_ACP_LAZY_POOL, true),
    idlePoolSleepMs: integer(env.BUZZ_ACP_IDLE_POOL_SLEEP, 300, 0, 86_400) * 1000,
    // Free memory a new session needs; 0 turns the check off (session/memory.mjs).
    memoryFloorMb: integer(env.BUZZ_HOST_MEMORY_FLOOR_MB, 512, 0, 65_536),
    batchWindowMs: integer(env.BUZZ_ACP_BATCH_WINDOW_MS, 250, 0, 10_000),
    // buzz-acp defaults (config.rs): idle 1500s (above the 1200s max shell timeout), max turn 7200s.
    turnIdleTimeoutMs: integer(env.BUZZ_ACP_IDLE_TIMEOUT, 1500, 1, 86_400) * 1000,
    turnHardTimeoutMs: integer(env.BUZZ_ACP_MAX_TURN_DURATION ?? env.BUZZ_ACP_TURN_TIMEOUT, 7200, 1, 604_800) * 1000,
    heartbeatMs: integer(env.BUZZ_ACP_HEARTBEAT_INTERVAL, 0, 0, 86_400) * 1000,
    replayFloor: integer(env.BUZZ_ACP_REPLAY_FLOOR, 0, 0, 4_102_444_800),
    contextMessageLimit: integer(env.BUZZ_ACP_CONTEXT_MESSAGE_LIMIT, 20, 1, 500),
    noMentionFilter: bool(env.BUZZ_ACP_NO_MENTION_FILTER, false),
    noPresence: bool(env.BUZZ_ACP_NO_PRESENCE, false),
    observerEnabled: bool(env.BUZZ_ACP_RELAY_OBSERVER, true),
    systemPromptFile: env.BUZZ_ACP_SYSTEM_PROMPT_FILE || "",
    mcpCommand: env.BUZZ_ACP_MCP_COMMAND || "",
    profile: env.BUZZ_HOST_HERMES_PROFILE || "",
    runtime: env.BUZZ_HOST_RUNTIME || "",
    noOrchestrate: env.BUZZHOST_NO_ORCHESTRATE === "1",
    // The owner allowed this agent's runtime schedulers (meta.json allowRuntimeSchedulers; default deny).
    allowRuntimeSchedulers: runtimeSchedulersAllowed(env),
    // Quota recovery (meta.json quotaRecovery): auto-resume on unless BUZZ_HOST_QUOTA_AUTO_RESUME=0
    // (an agent whose runtime.env predates the default has no line: on); backup off unless set.
    quotaRecovery: Object.freeze(quotaRecoveryFrom(env, env.BUZZ_HOST_RUNTIME || "")),
  });
}

/**
 * BUZZ_HOST_QUOTA_*: { autoResume, backupRuntime, backupModel, backupProfile, graceSecs }.
 * A backup equal to the primary, or one with no native driver (codex, pi, goose), is dropped.
 */
export function quotaRecoveryFrom(env = process.env, runtime = "") {
  const raw = String(env.BUZZ_HOST_QUOTA_BACKUP_RUNTIME ?? "").trim().toLowerCase();
  const backupRuntime = BACKUP_RUNTIMES.includes(raw) && raw !== runtime ? raw : "";
  return {
    autoResume: bool(env.BUZZ_HOST_QUOTA_AUTO_RESUME, true),
    backupRuntime,
    backupModel: backupRuntime ? String(env.BUZZ_HOST_QUOTA_BACKUP_MODEL ?? "").trim() : "",
    backupProfile: backupRuntime === "hermes" ? String(env.BUZZ_HOST_QUOTA_BACKUP_PROFILE ?? "").trim() : "",
    graceSecs: integer(env.BUZZ_HOST_QUOTA_GRACE_SECS, 30, 5, 600),
  };
}

export { bool as parseBoolean, integer as parseInteger };
