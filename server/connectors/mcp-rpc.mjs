// mcp.* RPCs: an agent's own MCP servers (Connectors v2 Phase 2), in upstream
// Buzz's McpList shape (block/buzz-app #4440). The contract is in
// docs/mcp-contract.md.
//
// Who may call them (checked here, and again by auth.mjs for delegates):
//   admin (the machine's owner: tailnet login, an admin token, or the
//     owner's desktop)          any agent on this host.
//   guest (bhg_)                only agents it owns (canAccessAgent), only
//                               sandboxed ones, and never inherited servers:
//                               its stdio servers run inside the agent's
//                               container (plan D4).
//   delegate (bhd_)             never (none of these is in DELEGATE_ALLOWED_METHODS).
//
// Nothing here returns a value: lists carry names only, `mcp.values.names`
// names only, and failures/probe errors are redacted against the agent's values.
import { constants as fsc } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { readJsonObjectSafe } from "../file-lock.mjs";
import { checkList, checkValueRows, listFromMeta, McpInputError, saveAgentMcp, setValues, usesSlot, valueNames, valuesFor, withMcpSaveLock, WRITTEN_BY_GUEST, WRITTEN_BY_OWNER } from "./agent-mcp.mjs";
import { inheritedServers, INHERITED_RUNTIMES } from "./inherited.mjs";
import { EMPTY_LIST, envName, toolPolicyOf, valueKeys } from "./mcp-list.mjs";
import { probeServer } from "./probe.mjs";
import { redact } from "./redact.mjs";
import { INHERITED_FAILURE, LIST_FAILURE, materialize, runPaths } from "./resolve.mjs";

export const MCP_METHODS = Object.freeze(["mcp.get", "mcp.set", "mcp.values.names", "mcp.values.set", "mcp.inherited", "mcp.test", "mcp.machine"]);
/** Reads that must not wait behind an agent's slow calls (a compaction). */
export const MCP_UNSERIALIZED = Object.freeze(["mcp.get", "mcp.values.names", "mcp.inherited", "mcp.test", "mcp.machine"]);
/** What the Self-hosted type offers (upstream `AgentType.mcpServers.transports`). */
export const MCP_TRANSPORTS = Object.freeze(["stdio", "http"]);

const MAX_REASON = 160;

/** A start error made safe to show (upstream `sanitizeMcpError`): one line, short, values redacted. */
export function sanitizeMcpError(raw, secrets = []) {
  let text = String(raw ?? "").replace(/^MCP client for `[^`]*` failed to start: (MCP startup failed: )?/, "");
  text = redact(text, secrets);
  text = text.replace(/\s+/g, " ").trim() || "unknown error";
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/**
 * Upstream `reportMcpFailures`: only the names the agent's session started
 * (its own servers and the inherited ones its list switched on), each reason
 * sanitized against `values`.
 */
export function reportMcpFailures(list, reported, values = {}) {
  const own = new Set([...(list?.servers ?? []).map((s) => s.name), ...(list?.enabledInherited ?? [])]);
  const secrets = Object.values(values);
  return Object.fromEntries(
    Object.entries(reported ?? {})
      .filter(([name]) => own.has(name))
      .map(([name, why]) => [name, sanitizeMcpError(why, secrets)]),
  );
}

/**
 * The JSON files of `rel` below `root`, a folder a sandbox can write, read
 * without following any link it planted: each folder is opened with
 * O_NOFOLLOW through the one before it (/proc/self/fd, openat's stand-in),
 * so a folder swapped for a symlink mid-read is refused, not followed.
 * Linux only (where sandboxes run); elsewhere, nothing.
 */
export async function readSandboxJsonFiles(root, rel) {
  const handles = [];
  try {
    let handle = await fs.open(root, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
    handles.push(handle);
    for (const part of rel.split("/").filter(Boolean)) {
      handle = await fs.open(`/proc/self/fd/${handle.fd}/${part}`, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
      handles.push(handle);
    }
    const dir = `/proc/self/fd/${handle.fd}`;
    const out = {};
    for (const name of await fs.readdir(dir)) {
      if (!name.endsWith(".json")) continue;
      out[name.slice(0, -5)] = await readJsonObjectSafe(path.join(dir, name), {});
    }
    return out;
  } catch {
    return {};
  } finally {
    for (const handle of handles.reverse()) await handle.close().catch(() => {});
  }
}

/** Refuse anyone but the agent's owner; for guests, only sandboxed agents (plan D4). */
export function assertMcpAccess(session, m, { canAccessAgent, isSandboxed }) {
  if (!session?.authenticated) throw new Error("Authentication required");
  if (session.role === "delegate") throw new Error("MCP servers are managed by the agent's owner only");
  if (session.role !== "admin" && session.role !== "guest") throw new Error("MCP servers are managed by the agent's owner only");
  if (!m || !canAccessAgent(session, m)) throw new Error("Agent not found on this host");
  if (session.role === "guest" && !isSandboxed(m)) throw new Error("A guest's agents get their own MCP servers only in a sandbox");
}

/**
 * @param {object} deps
 * @param {(pk:string)=>string} deps.agentDir         the agent's dir on this host
 * @param {(pk:string)=>Promise<object>} deps.readMeta     throws when absent
 * @param {(pk:string, m:object)=>Promise<void>} deps.writeMeta
 * @param {(s:object, m:object)=>boolean} deps.canAccessAgent
 * @param {(m:object)=>boolean} deps.isSandboxed
 * @param {(pk:string)=>Promise<object>} [deps.syncSandbox]  mirror a sandboxed agent's list into its container
 * @param {(pk:string)=>{root:string, dir:string}} [deps.sandboxAgentDir]
 * @param {(pk:string)=>string} [deps.workspaceOf]   the agent's default workspace (Claude's local scope)
 * @param {()=>Promise<object[]>} [deps.listMetas]   every agent record on this host (mcp.machine)
 */
export function createMcpRpc({
  agentDir,
  readMeta,
  writeMeta,
  canAccessAgent,
  isSandboxed,
  syncSandbox = async () => ({}),
  sandboxAgentDir = null,
  workspaceOf = () => "",
  listMetas = async () => [],
  inherited = inheritedServers,
  probe = probeServer,
  env = process.env,
  log = console,
}) {
  const policy = { canAccessAgent, isSandboxed };

  async function access(pubkey, session) {
    if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/.test(pubkey)) throw new Error("Invalid agent pubkey");
    const m = await readMeta(pubkey);
    assertMcpAccess(session, m, policy);
    return m;
  }

  const safeList = (m) => {
    try {
      return { list: listFromMeta(m) ?? EMPTY_LIST, error: "" };
    } catch (error) {
      return { list: EMPTY_LIST, error: error.message };
    }
  };

  /** The failure records of the agent's latest sessions; a sandboxed agent's are in its sandbox's folder. */
  async function rawFailures(pubkey, m) {
    if (isSandboxed(m)) {
      if (!sandboxAgentDir) return {};
      const { root, dir } = sandboxAgentDir(pubkey);
      const rel = path.relative(root, runPaths(dir).failures);
      const out = {};
      for (const [name, record] of Object.entries(await readSandboxJsonFiles(root, rel))) {
        if (typeof record.reason === "string") out[name] = record.reason;
      }
      return out;
    }
    const dir = runPaths(agentDir(pubkey)).failures;
    const out = {};
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!name.endsWith(".json")) continue;
      const record = await readJsonObjectSafe(path.join(dir, name), {});
      if (typeof record.reason === "string") out[name.slice(0, -5)] = record.reason;
    }
    return out;
  }

  async function allValues(pubkey) {
    const dir = agentDir(pubkey);
    return valuesFor(dir, await valueNames(dir).catch(() => [])).catch(() => ({}));
  }

  async function view(pubkey, m, session) {
    const { list, error } = safeList(m);
    const dir = agentDir(pubkey);
    const [names, reported, values] = await Promise.all([valueNames(dir).catch(() => []), rawFailures(pubkey, m), allValues(pubkey)]);
    const secrets = Object.values(values);
    const sandboxed = isSandboxed(m);
    const guestsOnHost = !sandboxed && m.mcpServersBy === WRITTEN_BY_GUEST && list.servers.length ? "A guest set these MCP servers, and they run only in a sandbox; save them again (re-entering their values) to run them on this host" : "";
    const listError = [error, guestsOnHost, reported[LIST_FAILURE], reported[INHERITED_FAILURE]].filter(Boolean).map((why) => sanitizeMcpError(why, secrets)).filter((v, i, a) => a.indexOf(v) === i).join("; ");
    return {
      list,
      valueNames: names,
      failures: reportMcpFailures(list, reported, values),
      ...(listError ? { listError } : {}),
      transports: [...MCP_TRANSPORTS],
      // mcp.set takes `carry`: an edited server's values move to its new slot here.
      carriesValues: true,
      // Sandboxed agents (and every guest's) never get the harness's own servers (plan D4).
      inheritedAllowed: !sandboxed && session?.role === "admin",
      sandboxed,
      runtime: m.runtime ?? "",
      appliesTo: "next-session",
    };
  }

  return {
    // {pubkey} → the list, the value names saved (never values), each
    // server's latest start failure, and what this agent can take.
    async "mcp.get"(_config, { pubkey } = {}, session) {
      const m = await access(pubkey, session);
      return view(pubkey, m, session);
    },

    // {pubkey, list, base, values:[{name, value}], carry:[{from, to}], removeUnused} → the new view.
    // Refused when `base`, the list it was made from, isn't the saved one any more.
    // One transaction, as upstream's saveMcp: stage values (and the saved ones
    // an edited server carries to its new slot), check, write the list, then
    // (removeUnused) delete values no server in it uses.
    async "mcp.set"(_config, { pubkey, list, base, values = [], carry = [], removeUnused = false } = {}, session) {
      const m = await access(pubkey, session);
      const checked = checkList(list);
      if (checked.enabledInherited.length && (session.role !== "admin" || isSandboxed(m))) {
        throw new McpInputError(isSandboxed(m) ? "A sandboxed agent can't use servers from this machine's harness config" : "Only the machine's owner can switch on its harness's servers");
      }
      await saveAgentMcp(
        { agentDir: agentDir(pubkey), readMeta: () => readMeta(pubkey), writeMeta: (next) => writeMeta(pubkey, next) },
        checked,
        { values, carry, base, removeUnused: removeUnused === true, by: session.role === "admin" ? WRITTEN_BY_OWNER : WRITTEN_BY_GUEST },
      );
      if (isSandboxed(m)) await syncSandbox(pubkey).catch((error) => log.warn?.(`mcp: agent ${pubkey.slice(0, 8)}: sandbox copy not refreshed: ${error.message}`));
      // A new list starts with no failures until a session reports some (upstream clearMcpFailures).
      if (!isSandboxed(m)) await fs.rm(runPaths(agentDir(pubkey)).failures, { recursive: true, force: true }).catch(() => {});
      return view(pubkey, await readMeta(pubkey), session);
    },

    // {pubkey} → {names}: the value names saved here (upstream agent_mcp_env_status).
    async "mcp.values.names"(_config, { pubkey } = {}, session) {
      await access(pubkey, session);
      return { names: await valueNames(agentDir(pubkey)) };
    },

    // {pubkey, rows:[{name, value}], remove:[name]} → {names}. Leaves every other value.
    async "mcp.values.set"(_config, { pubkey, rows = [], remove = [] } = {}, session) {
      const m = await access(pubkey, session);
      const checked = checkValueRows(rows, remove);
      // Under mcp.set's lock, so a save (and what it carries) never sees a
      // guest's value land between reading the record and writing the list.
      await withMcpSaveLock(agentDir(pubkey), async () => {
        const now = await readMeta(pubkey);
        // New values only for servers in the agent's list (mcp.set stages a new server's).
        const { list } = safeList(now);
        const stray = checked.rows.find((row) => !usesSlot(list, row.name));
        if (stray) throw new McpInputError(`${stray.name} isn't a value of any server in this agent's list`);
        // A guest's values make the list the guest's too: it runs only in a sandbox
        // (plan D4). Marked before the values are written, so a failure can't skip it.
        if (session.role !== "admin" && now.mcpServersBy !== WRITTEN_BY_GUEST && checked.rows.length) {
          await writeMeta(pubkey, { ...now, mcpServersBy: WRITTEN_BY_GUEST });
        }
        await setValues(agentDir(pubkey), checked.rows, checked.remove);
      });
      if (isSandboxed(m)) await syncSandbox(pubkey).catch(() => {});
      return { names: await valueNames(agentDir(pubkey)) };
    },

    // {pubkey, runtime?} → {servers:[{name, source}], runtime}: the servers the
    // harness's own config on this machine defines (off until switched on).
    async "mcp.inherited"(_config, { pubkey, runtime } = {}, session) {
      const m = await access(pubkey, session);
      const target = typeof runtime === "string" && runtime ? runtime : m.runtime;
      if (!INHERITED_RUNTIMES.includes(target)) return { servers: [], runtime: target ?? "" };
      if (session.role !== "admin" || isSandboxed(m)) return { servers: [], runtime: target };
      try {
        const found = await inherited({ runtime: target, profile: target === m.runtime ? m.profile || "" : "", cwd: workspaceOf(pubkey, m), env });
        return { servers: found.servers.map(({ name, source }) => ({ name, source })), runtime: target };
      } catch (error) {
        return { servers: [], runtime: target, error: sanitizeMcpError(error.message) };
      }
    },

    // {} → the machine's MCP picture for the Machines page (plan D6, read
    // only): the servers each harness config here defines, which agents
    // switched each on, and each agent's own servers (names, never values or
    // commands). The owner's only: it spans every agent on the host.
    async "mcp.machine"(_config, _params, session) {
      if (!session?.authenticated || session.role !== "admin") throw new Error("Only the machine's owner can see its MCP servers");
      const inheritedByKey = new Map();
      const agents = [];
      for (const m of await listMetas()) {
        if (!m?.pubkey || !canAccessAgent(session, m)) continue;
        const { list, error } = safeList(m);
        const sandboxed = isSandboxed(m);
        agents.push({
          pubkey: m.pubkey,
          name: typeof m.name === "string" ? m.name : "",
          runtime: typeof m.runtime === "string" ? m.runtime : "",
          sandboxed,
          servers: list.servers.map((s) => ({ name: s.name, enabled: s.enabled, transport: s.transport, ...(s.tools ? { tools: { mode: s.tools.mode, count: s.tools.names.length } } : {}) })),
          enabledInherited: [...list.enabledInherited],
          ...(error ? { listError: sanitizeMcpError(error) } : {}),
        });
        // Sandboxed agents never get the harness's own servers (plan D4).
        if (sandboxed || !INHERITED_RUNTIMES.includes(m.runtime)) continue;
        let found;
        try {
          found = await inherited({ runtime: m.runtime, profile: m.profile || "", cwd: workspaceOf(m.pubkey, m), env });
        } catch {
          continue;
        }
        for (const { name, source } of found.servers ?? []) {
          const key = `${m.runtime}\u0000${name}\u0000${source}`;
          const row = inheritedByKey.get(key) ?? { name, source, runtime: m.runtime, offeredTo: [], usedBy: [] };
          row.offeredTo.push(m.pubkey);
          if (list.enabledInherited.includes(name)) row.usedBy.push(m.pubkey);
          inheritedByKey.set(key, row);
        }
      }
      const inheritedRows = [...inheritedByKey.values()].sort((a, b) => a.runtime.localeCompare(b.runtime) || a.name.localeCompare(b.name));
      return { inherited: inheritedRows, agents: agents.sort((a, b) => a.name.localeCompare(b.name)) };
    },

    // {pubkey, name} → a probe of one of the agent's own servers: status, tool
    // names, a redacted error. It starts the server on the host, so only for
    // host-run agents (a sandboxed agent's servers start only in its container).
    async "mcp.test"(_config, { pubkey, name } = {}, session) {
      const m = await access(pubkey, session);
      if (isSandboxed(m)) throw new Error("A sandboxed agent's MCP servers start only inside its sandbox; start a session to try them");
      if (m.mcpServersBy === WRITTEN_BY_GUEST) throw new Error("A guest set these MCP servers, and they run only in a sandbox; save them again to try them on this host");
      const { list } = safeList(m);
      const server = list.servers.find((s) => s.name === name);
      if (!server) throw new Error("No MCP server of that name in this agent's list");
      const names = valueKeys(server).map((key) => envName(server.slot, key));
      const values = await valuesFor(agentDir(pubkey), names);
      const spec = materialize(server, values);
      const result = await probe(spec, { serverId: server.name, toolPolicy: toolPolicyOf(server), secrets: Object.values(values), runtime: m.runtime });
      return {
        name: server.name,
        status: result.status,
        latencyMs: result.latencyMs,
        toolCount: result.toolCount ?? 0,
        tools: (result.tools ?? []).map((tool) => (typeof tool === "string" ? tool : tool?.name)).filter(Boolean),
        warnings: result.warnings ?? [],
        ...(result.error ? { error: sanitizeMcpError(result.error, Object.values(values)) } : {}),
      };
    },
  };
}
