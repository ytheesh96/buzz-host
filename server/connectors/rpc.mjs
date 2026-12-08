// connectors.* RPC handlers (owner only). buzz-host.mjs merges these into its
// method table; auth.mjs lists every one of them in ADMIN_ONLY_METHODS, and
// each handler checks the role again, so a guest (bhg_) or delegate (bhd_)
// token is refused even if the table is ever wired differently.
//
// Responses never carry a secret value: servers hold secret refs only,
// secrets are {id, label, fingerprint, usedBy}, probe errors are redacted.
import fs from "node:fs/promises";
import path from "node:path";
import { probeServer } from "./probe.mjs";
import { effectiveServers, materializeTransport, MCP_FILE, writeAgentConnectors } from "./resolve.mjs";
import { secretsOf } from "./redact.mjs";
import {
  checkPubkey,
  checkServerId,
  checkServerInput,
  ConnectorError,
  effectivePolicy,
  probeKey,
  publicServer,
  secretFields,
  toolAllowed,
} from "./store.mjs";

export const CONNECTORS_VERSION = 1;
export const CONNECTOR_RUNTIMES = Object.freeze(["claude", "hermes", "antigravity"]);
export const APPLY_MODES = Object.freeze(["next-session", "restart-idle", "restart-now"]);

/** Every connectors.* method: auth.mjs keeps them all admin-only. */
export const CONNECTOR_METHODS = Object.freeze([
  "connectors.list",
  "connectors.add",
  "connectors.update",
  "connectors.remove",
  "connectors.assign",
  "connectors.unassign",
  "connectors.test",
  "connectors.status",
  "connectors.apply",
  "connectors.secrets.set",
  "connectors.secrets.remove",
]);
/** Read-only / slow probe methods that need not queue behind agent RPCs. */
export const CONNECTOR_UNSERIALIZED = Object.freeze(["connectors.list", "connectors.test", "connectors.status"]);

export function assertOwner(session) {
  if (!session?.authenticated || session.role !== "admin") throw new Error("Connectors are managed by the machine's owner only");
}

/**
 * Why an agent can't take connectors, or "" when it can. Connectors reach
 * native-harness agents on the host (Claude, Hermes, Antigravity).
 */
export function ineligibleReason(m, { harnessOf, isSandboxed }) {
  if (!m) return "Agent not found on this host";
  if (isSandboxed(m)) return "Sandboxed agents can't use host connectors yet (their secrets would leave the host)";
  if (!CONNECTOR_RUNTIMES.includes(m.runtime)) return `${m.runtime ?? "This runtime"} agents don't support connectors yet`;
  if (harnessOf(m) !== "native") return "Switch this agent to the native harness to use connectors";
  return "";
}

/** Tool counts an agent gets from a cached probe under its policy. */
function agentToolsFrom(probe, policy) {
  if (!probe || !Array.isArray(probe.tools)) return null;
  const allowed = probe.tools.filter((tool) => toolAllowed(policy, tool.name));
  return { toolCount: allowed.length, totalSchemaBytes: allowed.reduce((sum, tool) => sum + (tool.schemaBytes || 0), 0), tools: allowed.map((tool) => tool.name) };
}

/**
 * @param {object} deps
 * @param {object} deps.store            createConnectorStore(...)
 * @param {(pk:string)=>string} deps.agentDir
 * @param {(pk:string)=>Promise<object>} deps.agentMeta    throws when absent
 * @param {()=>Promise<object[]>} deps.listAgents         all metas on this host
 * @param {(m:object)=>string} deps.harnessOf
 * @param {(m:object)=>boolean} deps.isSandboxed
 * @param {(pks:string[])=>Promise<object>|object} [deps.restartWhenIdle]
 * @param {(pk:string)=>Promise<void>} [deps.restartNow]
 * @param {(spec:object, opts:object)=>Promise<object>} [deps.probe]
 */
export function createConnectorsRpc({
  store,
  agentDir,
  agentMeta,
  listAgents,
  harnessOf,
  isSandboxed,
  restartWhenIdle = () => ({ state: "unsupported" }),
  restartNow = async () => {},
  probe = probeServer,
  nodePath = process.execPath,
  proxyPath,
  log = console,
}) {
  const eligibility = { harnessOf, isSandboxed };
  let syncChain = Promise.resolve();

  /** Rewrite the resolved files of `pubkeys` from the latest store. Serialized. */
  function syncAgents(pubkeys) {
    const list = [...new Set(pubkeys)].filter(Boolean);
    const task = async () => {
      if (!list.length) return {};
      const store_ = await store.load();
      const values = await store.secretValues();
      const out = {};
      for (const pk of list) {
        const dir = agentDir(pk);
        try {
          await fs.access(dir);
        } catch {
          continue; // agent not on this host (any more)
        }
        try {
          out[pk] = await writeAgentConnectors(store_, pk, values, { agentDir: dir, nodePath, ...(proxyPath ? { proxyPath } : {}) });
          for (const error of out[pk].errors) log.warn?.(`connectors: agent ${pk.slice(0, 8)}: ${error.id}: ${error.error}`);
        } catch (error) {
          log.warn?.(`connectors: agent ${pk.slice(0, 8)}: ${error.message}`);
          out[pk] = { error: error.message };
        }
      }
      return out;
    };
    const next = syncChain.then(task, task);
    syncChain = next.catch(() => {});
    return next;
  }

  const allAssigned = (s) => Object.keys(s.assignments ?? {});

  async function eligibleMeta(pubkey) {
    const m = await agentMeta(pubkey).catch(() => undefined);
    const reason = ineligibleReason(m, eligibility);
    if (reason) throw new ConnectorError(reason, "ineligible");
    return m;
  }

  async function applyChange(pubkey, apply) {
    const mode = apply ?? "next-session";
    if (!APPLY_MODES.includes(mode)) throw new ConnectorError("apply must be next-session, restart-idle or restart-now");
    if (mode === "next-session") return { state: "written" };
    if (mode === "restart-now") {
      await restartNow(pubkey);
      return { state: "restarted" };
    }
    const result = await restartWhenIdle([pubkey]);
    return { state: result?.state ?? "queued-idle" };
  }

  async function resolvedAt(pubkey) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(agentDir(pubkey), MCP_FILE), "utf8"));
      return parsed.generatedAt ?? null;
    } catch {
      return null;
    }
  }

  /** Materialize a draft or saved server for a probe (secrets in memory only). */
  async function probeTarget({ id, pubkey, draft, inlineSecrets }) {
    const values = await store.secretValues();
    const snapshot = await store.load();
    const inline = inlineSecrets && typeof inlineSecrets === "object" ? inlineSecrets : {};
    let server;
    if (draft) {
      // An unsaved form may not have an id yet; it probes as "draft".
      server = checkServerInput(draft, { id: draft.id ? checkServerId(draft.id) : "draft" });
      // A draft's secret fields: a typed value wins, else the saved secret it points at.
      const previous = snapshot.servers[server.id];
      const prevIds = new Map(secretFields(previous?.transport).map((f) => [f.field, f.value.secretId]));
      const local = { ...values };
      for (const { field, key, value } of secretFields(server.transport)) {
        const typed = inline[field];
        if (typeof typed === "string" && typed) {
          const tmp = `draft:${field}`;
          local[tmp] = typed;
          value.secretId = tmp;
        } else {
          value.secretId ??= prevIds.get(field);
          if (!value.secretId || local[value.secretId] === undefined) throw new ConnectorError(`${key}: enter the secret value to test`);
        }
      }
      return { server, spec: materializeTransport(server.transport, local), cacheKey: null, policy: server.toolPolicy };
    }
    const sid = checkServerId(id);
    server = snapshot.servers[sid];
    if (!server) throw new ConnectorError(`No connector named "${sid}"`, "not_found");
    const assignment = pubkey ? snapshot.assignments[pubkey]?.[sid] : undefined;
    return {
      server,
      spec: materializeTransport(server.transport, values),
      cacheKey: probeKey(sid, pubkey),
      policy: pubkey ? effectivePolicy(server, assignment) : server.toolPolicy,
    };
  }

  async function runProbe(params) {
    const pubkey = params.pubkey ? checkPubkey(params.pubkey) : undefined;
    const target = await probeTarget({ ...params, pubkey });
    const m = pubkey ? await agentMeta(pubkey).catch(() => undefined) : undefined;
    const record = await probe(target.spec, {
      serverId: target.server.id,
      pubkey,
      toolPolicy: target.policy,
      timeoutMs: params.timeoutMs ?? target.server.timeouts?.startupMs,
      runtime: m?.runtime,
      secrets: secretsOf(await store.secretValues(), params.inlineSecrets),
    });
    if (target.cacheKey) await store.saveProbe(target.cacheKey, record);
    return record;
  }

  async function agentRows() {
    const metas = await listAgents().catch(() => []);
    return metas.map((m) => ({
      pubkey: m.pubkey,
      name: m.name ?? "",
      runtime: m.runtime ?? "",
      harness: harnessOf(m),
      sandboxed: Boolean(isSandboxed(m)),
      eligible: !ineligibleReason(m, eligibility),
      reason: ineligibleReason(m, eligibility) || undefined,
    }));
  }

  async function perAgentStatus(snapshot, probes, pubkeys) {
    const out = {};
    for (const pk of pubkeys) {
      const rows = effectiveServers(snapshot, pk).map(({ server, assignment, toolPolicy }) => {
        const cached = probes[probeKey(server.id, pk)] ?? probes[server.id];
        const counts = agentToolsFrom(cached, toolPolicy);
        return {
          serverId: server.id,
          name: server.name,
          transport: server.transport.type,
          toolPolicy,
          overridden: Boolean(assignment?.overrides?.toolPolicy),
          status: cached?.status ?? "untested",
          probedAt: cached?.probedAt ?? null,
          latencyMs: cached?.latencyMs ?? null,
          error: cached?.error,
          ...(counts ?? { toolCount: null, totalSchemaBytes: null, tools: [] }),
          rawToolCount: cached?.rawToolCount ?? null,
        };
      });
      out[pk] = {
        effectiveServers: rows,
        totalTools: rows.reduce((sum, row) => sum + (row.toolCount ?? 0), 0),
        totalSchemaBytes: rows.reduce((sum, row) => sum + (row.totalSchemaBytes ?? 0), 0),
        resolvedAt: await resolvedAt(pk),
      };
    }
    return out;
  }

  const methods = {
    async "connectors.list"(_config, params = {}, session) {
      assertOwner(session);
      const pubkey = params.pubkey ? checkPubkey(params.pubkey) : undefined;
      const { store: snapshot, secrets, probes } = await store.snapshot();
      const assignments = pubkey ? { [pubkey]: snapshot.assignments[pubkey] ?? {} } : snapshot.assignments;
      return {
        version: CONNECTORS_VERSION,
        updatedAt: snapshot.updatedAt,
        servers: Object.values(snapshot.servers).map(publicServer).sort((a, b) => a.id.localeCompare(b.id)),
        assignments,
        probes,
        secrets,
        agents: await agentRows(),
        capabilities: { transports: ["stdio", "http", "sse"], runtimes: CONNECTOR_RUNTIMES, toolPolicy: true, keyring: false, applyModes: APPLY_MODES },
      };
    },

    async "connectors.add"(_config, { server, inlineSecrets } = {}, session) {
      assertOwner(session);
      return store.add(server, inlineSecrets);
    },

    async "connectors.update"(_config, { id, patch, inlineSecrets, expectedUpdatedAt } = {}, session) {
      assertOwner(session);
      const result = await store.update(id, patch, inlineSecrets, expectedUpdatedAt);
      await store.dropProbes((key) => key === result.server.id || key.startsWith(`${result.server.id}@`));
      await syncAgents(result.affectedAgents);
      return result;
    },

    async "connectors.remove"(_config, { id, purgeUnusedSecrets } = {}, session) {
      assertOwner(session);
      const result = await store.remove(id, { purgeUnusedSecrets: purgeUnusedSecrets !== false });
      const sid = checkServerId(id);
      await store.dropProbes((key) => key === sid || key.startsWith(`${sid}@`));
      await syncAgents(result.detachedAgents);
      return result;
    },

    async "connectors.assign"(_config, { pubkey, serverId, enabled, overrides, apply } = {}, session) {
      assertOwner(session);
      const pk = checkPubkey(pubkey);
      await eligibleMeta(pk);
      const { assignment } = await store.assign(pk, serverId, { enabled, overrides });
      const synced = await syncAgents([pk]);
      if (synced[pk]?.error) throw new Error(`Saved, but writing the agent's connectors failed: ${synced[pk].error}`);
      const applyResult = await applyChange(pk, apply);
      return { assignment, applyResult, errors: synced[pk]?.errors ?? [] };
    },

    async "connectors.unassign"(_config, { pubkey, serverId, apply } = {}, session) {
      assertOwner(session);
      const pk = checkPubkey(pubkey);
      const result = await store.unassign(pk, serverId);
      await store.dropProbes((key) => key === probeKey(checkServerId(serverId), pk));
      await syncAgents([pk]);
      const applyResult = await applyChange(pk, apply);
      return { ...result, applyResult };
    },

    async "connectors.test"(_config, params = {}, session) {
      assertOwner(session);
      return { probe: await runProbe(params) };
    },

    async "connectors.status"(_config, { pubkey, refresh } = {}, session) {
      assertOwner(session);
      const pk = pubkey ? checkPubkey(pubkey) : undefined;
      let snapshot = await store.load();
      if (refresh) {
        const ids = pk ? effectiveServers(snapshot, pk).map((row) => row.server.id) : Object.keys(snapshot.servers);
        await Promise.allSettled(ids.map((id) => runProbe({ id, ...(pk ? { pubkey: pk } : {}) })));
        snapshot = await store.load();
      }
      const { probes } = await store.loadCache();
      const servers = Object.fromEntries(Object.keys(snapshot.servers).map((id) => [id, probes[id] ?? null]));
      return { servers, perAgent: await perAgentStatus(snapshot, probes, pk ? [pk] : allAssigned(snapshot)) };
    },

    /** "Apply to active chats": restart the agent when idle (or now); chats resume with the new tools. */
    async "connectors.apply"(_config, { pubkey, mode } = {}, session) {
      assertOwner(session);
      const pk = checkPubkey(pubkey);
      await eligibleMeta(pk);
      await syncAgents([pk]);
      if (mode !== "restart-idle" && mode !== "restart-now") throw new ConnectorError("mode must be restart-idle or restart-now");
      return { applyResult: await applyChange(pk, mode) };
    },

    async "connectors.secrets.set"(_config, { secretId, label, value } = {}, session) {
      assertOwner(session);
      const result = await store.setSecret({ secretId, label, value });
      // A rotated secret reaches every agent using it on its next session.
      if (secretId) await syncAgents(allAssigned(await store.load()));
      return result;
    },

    async "connectors.secrets.remove"(_config, { secretId, force } = {}, session) {
      assertOwner(session);
      const result = await store.removeSecret(secretId, { force: force === true });
      await syncAgents(allAssigned(await store.load()));
      return result;
    },
  };

  return {
    methods,
    syncAgents,
    /** An agent left this host: drop its assignments. */
    async forgetAgent(pubkey) {
      await store.forgetAgent(pubkey).catch(() => {});
      await store.dropProbes((key) => key.endsWith(`@${pubkey}`)).catch(() => {});
    },
  };
}
