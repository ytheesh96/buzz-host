// Per-agent connector resolution: turns the store's servers + this agent's
// assignments into
//
//   <agentDir>/connectors.resolved.json  0600  what connectors-proxy runs:
//       materialized transports (secret values included) + tool policy.
//       Only this agent's enabled servers, so only their secrets.
//   <agentDir>/connectors.mcp.json       0600  Claude `--mcp-config` shape:
//       one stdio entry per connector that starts connectors-proxy for it.
//       No secrets (the proxy reads them from the resolved file).
//
// The native runner reads connectors.mcp.json for every new session and adds
// those entries next to Buzz's own `buzz` server, for Claude (--mcp-config
// file) and ACP runtimes (session/new mcpServers) alike.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { effectivePolicy, nowIso, writePrivateJson } from "./store.mjs";

export const RESOLVED_FILE = "connectors.resolved.json";
export const MCP_FILE = "connectors.mcp.json";
export const PROXY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "proxy.mjs");

/** `${secret}` in a template → the value; no template → the value itself. */
function materializeValue(entry, secretValues, label) {
  if (!entry) return "";
  if (entry.kind === "plain") return String(entry.value ?? "");
  const value = secretValues[entry.secretId];
  if (value === undefined) throw new Error(`${label}: its secret is missing on this host`);
  return entry.template ? entry.template.split("${secret}").join(value) : value;
}

function materializeMap(map, secretValues, label) {
  return Object.fromEntries(Object.entries(map ?? {}).map(([key, entry]) => [key, materializeValue(entry, secretValues, `${label} ${key}`)]));
}

/** A transport with plaintext env/headers: host-internal only. */
export function materializeTransport(transport, secretValues = {}) {
  if (transport.type === "stdio") {
    return {
      type: "stdio",
      command: transport.command,
      args: [...(transport.args ?? [])],
      env: materializeMap(transport.env, secretValues, "env"),
      ...(transport.cwd ? { cwd: transport.cwd } : {}),
    };
  }
  return { type: transport.type, url: transport.url, headers: materializeMap(transport.headers, secretValues, "header") };
}

/** The servers an agent gets: assigned, enabled on both sides, server present. */
export function effectiveServers(store, pubkey) {
  const map = store.assignments?.[pubkey] ?? {};
  return Object.entries(map)
    .filter(([id, assignment]) => assignment?.enabled !== false && store.servers?.[id]?.enabled !== false && store.servers?.[id])
    .map(([id, assignment]) => ({ server: store.servers[id], assignment, toolPolicy: effectivePolicy(store.servers[id], assignment) }))
    .sort((a, b) => a.server.id.localeCompare(b.server.id));
}

/** {resolved, mcp, errors} for one agent. A server whose secret is gone is skipped (and reported). */
export function resolveAgent(store, pubkey, secretValues, { agentDir, nodePath = process.execPath, proxyPath = PROXY_PATH, clock = Date.now } = {}) {
  const resolvedFile = path.join(agentDir, RESOLVED_FILE);
  const servers = [];
  const errors = [];
  for (const { server, toolPolicy } of effectiveServers(store, pubkey)) {
    try {
      servers.push({
        id: server.id,
        name: server.name,
        transport: materializeTransport(server.transport, secretValues),
        toolPolicy,
        timeouts: server.timeouts ?? {},
      });
    } catch (error) {
      errors.push({ id: server.id, error: error.message });
    }
  }
  const generatedAt = nowIso(clock);
  const resolved = { version: 1, pubkey, generatedAt, servers };
  const mcp = {
    generatedAt,
    mcpServers: Object.fromEntries(servers.map((server) => [server.id, {
      type: "stdio",
      command: nodePath,
      args: [proxyPath, "--resolved", resolvedFile, "--server", server.id],
      env: {},
    }])),
  };
  return { resolved, mcp, errors };
}

/**
 * Write (or clear) an agent's resolved files. With no servers both files are
 * removed, so an unassigned agent's runner adds nothing.
 */
export async function writeAgentConnectors(store, pubkey, secretValues, options) {
  const { agentDir } = options;
  const { resolved, mcp, errors } = resolveAgent(store, pubkey, secretValues, options);
  const resolvedFile = path.join(agentDir, RESOLVED_FILE);
  const mcpFile = path.join(agentDir, MCP_FILE);
  if (!resolved.servers.length) {
    await fs.rm(resolvedFile, { force: true });
    await fs.rm(mcpFile, { force: true });
  } else {
    await writePrivateJson(resolvedFile, resolved);
    await writePrivateJson(mcpFile, mcp);
  }
  return { servers: resolved.servers.map((server) => server.id), errors, generatedAt: resolved.generatedAt };
}

/**
 * Runner side: the connector entries for a new session, as driver `mcp`
 * entries `{name, command, args, env}`. Missing/invalid file → [] (a broken
 * connector file never costs the agent its `buzz` tools).
 */
export async function loadConnectorMcp(agentDir, { log = console, reserved = ["buzz"] } = {}) {
  if (!agentDir) return [];
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(agentDir, MCP_FILE), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") log.warn?.(`connectors: ${MCP_FILE} unreadable (${error.message}); starting without connectors`);
    return [];
  }
  const out = [];
  for (const [name, spec] of Object.entries(parsed?.mcpServers ?? {})) {
    if (reserved.includes(name) || !spec || typeof spec.command !== "string" || !spec.command) continue;
    out.push({ name, command: spec.command, args: Array.isArray(spec.args) ? spec.args.map(String) : [], env: [] });
  }
  return out;
}
