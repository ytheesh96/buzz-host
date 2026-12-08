// Pluggable sandbox runner registry & policy enforcement for buzz-host.
//
// Runners:
//   - "host":      native systemd process on the host
//   - "docker":    hardened Docker container + host-side credential proxy
//   - "openshell": reserved stub for future NVIDIA OpenShell VPS deployments
//
// Runner choice and respondTo are independent: the owner may share a host
//   agent (people it answers can then run commands on this computer as the
//   owner; the Share access picker says so). Sandboxed agents cannot
//   enable host orchestration or host Hermes profiles. A sandboxed agent may
//   have a desktop: it runs in its own sidecar container
//   (desktop-sidecar.mjs), never on the host.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createSandboxProxy } from "./proxy.mjs";
import { createSandboxMcpBridge } from "./mcp-bridge.mjs";
import {
  DEFAULT_DOCKER_IMAGE,
  checkDockerAvailability,
  prepareSandboxHome,
  stopDockerContainer,
  writeSandboxEnv,
} from "./docker.mjs";
import { openshellRunner } from "./openshell.mjs";
import { remove as removeDesktopSidecar } from "./desktop-sidecar.mjs";
import { GUEST_TOKEN_ID, guestSandboxDir } from "../fs.mjs";
import { MCP_SANDBOX_DIR, mirrorToSandbox } from "../connectors/agent-mcp.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
export const MAX_ALLOWLIST = 200;

export const RESPOND_TO_MODES = new Set(["owner-only", "owner-agents", "allowlist", "anyone"]);

export const RUNNERS = {
  host: { id: "host", title: "Host", sandboxed: false },
  docker: { id: "docker", title: "Docker sandbox", sandboxed: true },
  openshell: { id: "openshell", title: "NVIDIA OpenShell", sandboxed: true },
};

export function normalizeRespondTo(value, fallback = "owner-only") {
  if (value === undefined || value === null || value === "") return fallback;
  const clean = String(value).trim().toLowerCase();
  if (!RESPOND_TO_MODES.has(clean)) {
    throw new Error(`Invalid respondTo mode "${value}" (expected owner-only, owner-agents, allowlist, or anyone)`);
  }
  return clean;
}

/** Normalize an allowlist from an array or comma/whitespace-separated string of 64-hex pubkeys. */
export function normalizeAllowlist(value, fallback = []) {
  if (value === undefined || value === null) return [...fallback];
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : null;
  if (!rawList) throw new Error("respondToAllowlist must be a list of 64-hex pubkeys");
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item ?? "").trim().toLowerCase();
    if (!clean) continue;
    if (!HEX64.test(clean)) {
      throw new Error(`Invalid pubkey in respondToAllowlist: "${clean.slice(0, 24)}"`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  if (out.length > MAX_ALLOWLIST) {
    throw new Error(`respondToAllowlist cannot exceed ${MAX_ALLOWLIST} pubkeys`);
  }
  return out;
}

/** BUZZ_ACP_RESPOND_TO for the legacy buzz-acp harness, which has no owner-agents mode:
 *  its owner-only already admits the owner's sibling agents (without the native guards). */
export function acpRespondTo(respondTo) {
  return respondTo === "owner-agents" ? "owner-only" : respondTo;
}

/** Validate and normalize a runner. respondTo is accepted (and validated) for
 *  callers that pass both, but no longer constrains the runner. */
export function normalizeRunner(value, respondTo = "owner-only", fallback = "host") {
  normalizeRespondTo(respondTo);
  const explicit = value !== undefined && value !== null && String(value).trim() !== "";
  const runner = explicit ? String(value).trim().toLowerCase() : fallback || "host";
  if (!Object.hasOwn(RUNNERS, runner)) {
    throw new Error(`Unknown runner "${runner}"`);
  }
  if (runner === "openshell") {
    openshellRunner.validateSelectable();
  }
  return runner;
}

/** The NIP-AP respond_to fields of an agent's kind:30177 record, which its
 *  owner's Buzz desktop (the Self-hosted Agents plugin, agent-records.js)
 *  publishes: only the owner can sign it. An allowlist with no one but the
 *  owner on it is owner-only. null when meta.json holds a value this server
 *  cannot read, so nothing is published for it. */
export function agentRecordFields(meta) {
  try {
    const respondTo = normalizeRespondTo(meta?.respondTo, "owner-only");
    if (respondTo === "anyone") return { respond_to: "anyone" };
    if (respondTo === "allowlist") {
      const owner = String(meta?.owner ?? "").toLowerCase();
      const list = normalizeAllowlist(meta?.respondToAllowlist, []).filter((pk) => pk !== owner);
      if (list.length) return { respond_to: "allowlist", respond_to_allowlist: list };
    }
    // owner-agents is owner-only to people: NIP-AP has no word for the owner's own agents.
    return { respond_to: "owner-only" };
  } catch {
    return null;
  }
}

export function isSandboxed(meta) {
  return Boolean(meta?.runner && meta.runner !== "host");
}

export { GUEST_TOKEN_ID, guestSandboxDir };

/** The host folder an agent works in (mounted at /workspace for sandboxed
 *  agents). Only a guest-created, sandboxed, owner-only agent shares its
 *  guest's ~/buzz-sandboxes/<tokenId>; every other agent (host agents,
 *  admin-created sandboxed agents, and any agent that answers other people —
 *  allowlist/anyone) keeps its own ~/buzz-agents/<pubkey>, so outsiders who
 *  talk to a shared agent never reach the guest's personal files. */
export function agentWorkspaceDir(pubkey, meta, { homeDir = os.homedir(), workDir = path.join(homeDir, "buzz-agents") } = {}) {
  if (!HEX64.test(pubkey ?? "")) throw new Error("Invalid agent pubkey");
  let respondTo;
  try {
    respondTo = normalizeRespondTo(meta?.respondTo, "owner-only");
  } catch {
    respondTo = "invalid";
  }
  if (
    isSandboxed(meta) &&
    typeof meta?.createdByTokenId === "string" &&
    GUEST_TOKEN_ID.test(meta.createdByTokenId) &&
    (respondTo === "owner-only" || respondTo === "owner-agents")
  ) {
    return guestSandboxDir(meta.createdByTokenId, homeDir);
  }
  return path.join(workDir, pubkey);
}

/** Create an agent's workspace folder; the shared guest folder is private (0700). */
export async function ensureAgentWorkspace(dir, { homeDir = os.homedir() } = {}) {
  const shared = path.dirname(dir) === path.join(homeDir, "buzz-sandboxes");
  await fs.mkdir(dir, { recursive: true, ...(shared ? { mode: 0o700 } : {}) });
  return dir;
}

// Settings a sandboxed agent may not use. Orchestrator is allowed: its orch_*
// tools go through the per-agent MCP bridge, and orchestrator.mjs limits a
// sandboxed orchestrator to its owner's other sandboxed agents on this host.
export function assertSandboxRestrictions(meta) {
  if (!isSandboxed(meta)) return;
}

export function createRunnerManager({
  dataDir,
  runDir,
  workDir,
  libDir,
  homeDir = os.homedir(),
  dockerImage = DEFAULT_DOCKER_IMAGE,
  callTool,
  isAttentionEnabled,
  isDesktopEnabled = null,
  computerModule = null,
  // pubkey -> the agent's workspace dir, for its sidecar desktop's /workspace.
  workspaceDirFor = null,
  // pubkey -> whether the owner turned Orchestrator on, and the orch_* tool list.
  isOrchestrateEnabled = null,
  orchestratorTools = [],
  log = console,
}) {
  const proxy = createSandboxProxy({ dataDir, runDir, homeDir, log });
  const mcpBridge = createSandboxMcpBridge({
    runDir,
    workspaceDirFor,
    callTool,
    isAttentionEnabled,
    isDesktopEnabled,
    computerModule,
    isOrchestrateEnabled,
    orchestratorTools,
    log,
  });

  const sandboxRunDir = (pubkey) => path.join(runDir, "sandbox", pubkey.slice(0, 16));
  const controlDirFor = (pubkey) => path.join(runDir, `${pubkey.slice(0, 16)}.d`);

  /**
   * Copy a sandboxed agent's MCP list and values into `<agentDir>/sandbox-mcp`
   * (or clear them): a host-only folder the container gets read-only at
   * /run/buzz-sandbox/mcp, so a new list reaches its next new session.
   */
  async function syncMcp(pubkey) {
    const agentDir = path.join(dataDir, pubkey);
    try {
      await fs.access(agentDir);
    } catch {
      return { servers: 0 };
    }
    return mirrorToSandbox({ agentDir, target: path.join(agentDir, MCP_SANDBOX_DIR) });
  }

  /** Where a sandboxed agent's runner keeps its MCP run files (failures), as the host sees it. */
  const sandboxAgentDir = (pubkey) => ({ root: sandboxRunDir(pubkey), dir: path.join(sandboxRunDir(pubkey), "agent") });

  async function availableRunners({ fresh = false } = {}) {
    const [docker, openshell] = await Promise.all([
      checkDockerAvailability({ image: dockerImage, fresh }),
      openshellRunner.availability(),
    ]);
    return [
      {
        id: "host",
        title: "Host",
        available: true,
        note: "Runs natively as a systemd service on this computer.",
      },
      docker,
      openshell,
    ];
  }

  /** Prepare sockets, isolated home, and env files for a sandboxed agent. No-op for host runner. */
  async function prepareAgent(pubkey, meta) {
    if (!isSandboxed(meta)) {
      await proxy.removeAgent(pubkey);
      await mcpBridge.removeAgent(pubkey);
      return null;
    }
    assertSandboxRestrictions(meta);

    const agentDir = path.join(dataDir, pubkey);
    const workspaceDir = agentWorkspaceDir(pubkey, meta, { homeDir, workDir });
    const runSubdir = sandboxRunDir(pubkey);
    const controlDir = controlDirFor(pubkey);
    await Promise.all([
      fs.mkdir(path.join(runSubdir, "agent"), { recursive: true, mode: 0o700 }),
      fs.mkdir(path.join(agentDir, "fresh"), { recursive: true, mode: 0o700 }),
      fs.mkdir(path.join(agentDir, "wake", "results"), { recursive: true, mode: 0o700 }),
      fs.mkdir(controlDir, { recursive: true, mode: 0o700 }),
      ensureAgentWorkspace(workspaceDir, { homeDir }),
    ]);

    // The agent's own MCP servers: its runner (in the container) reads this copy
    // of its list and values each new session (connectors/agent-mcp.mjs).
    // It must exist before `docker run` binds it (docker would create it root-owned).
    await fs.mkdir(path.join(agentDir, MCP_SANDBOX_DIR), { recursive: true, mode: 0o700 });
    await syncMcp(pubkey).catch((error) => log.error?.(`sandbox mcp ${pubkey.slice(0, 8)}: ${error.message}`));

    const [{ token }, _mcp, agyProjectId, useGeminiApiKey] = await Promise.all([
      proxy.ensureAgent(pubkey),
      mcpBridge.ensureAgent(pubkey),
      proxy.getAgyProjectId().catch(() => ""),
      proxy.hasGeminiApiKey().catch(() => false),
    ]);

    await prepareSandboxHome({
      agentDir,
      pubkey,
      model: meta.model || "",
      proxyToken: token,
      agyProjectId,
      useGeminiApiKey,
    });

    const withAttention = isAttentionEnabled ? await isAttentionEnabled(pubkey) : false;
    // A restart re-lists tools: drop the shared desktop client so the
    // agent's new sessions see its current desktop setting.
    mcpBridge.dropComputer(pubkey);
    const envFile = await writeSandboxEnv({
      agentDir,
      sandboxRunDir: runSubdir,
      pubkey,
      meta,
      proxyToken: token,
      withAttention,
      useGeminiApiKey,
    });

    return { sandboxRunDir: runSubdir, controlDir, envFile, libDir, workspaceDir };
  }

  /** Re-establish proxy and MCP Unix sockets on buzz-host startup for active sandboxed agents. */
  async function reconcileOnStartup(metas) {
    for (const m of metas) {
      if (!m?.activated || !isSandboxed(m)) continue;
      try {
        await prepareAgent(m.pubkey, m);
      } catch (error) {
        log.error?.(`sandbox reconcile ${m.pubkey.slice(0, 8)}: ${error.message}`);
      }
    }
  }

  async function cleanupAgent(pubkey) {
    await Promise.all([stopDockerContainer(pubkey), removeDesktopSidecar(pubkey)]);
    await Promise.all([proxy.removeAgent(pubkey), mcpBridge.removeAgent(pubkey)]);
    await fs.rm(sandboxRunDir(pubkey), { recursive: true, force: true }).catch(() => {});
  }

  async function close() {
    await Promise.all([proxy.close(), mcpBridge.close()]);
  }

  return {
    availableRunners,
    prepareAgent,
    syncMcp,
    sandboxAgentDir,
    reconcileOnStartup,
    cleanupAgent,
    close,
    proxy,
    mcpBridge,
  };
}
