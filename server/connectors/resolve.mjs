// Per-session MCP servers for the native runner: an agent's McpList (from an
// McpSource, source.mjs) plus its values become
//
//   <agentDir>/mcp/servers.resolved.json  0600  what connectors-proxy runs:
//       each enabled server's transport with its values filled in, and its
//       tool policy. Only this agent's enabled servers, so only their values.
//   <agentDir>/mcp/failures/<name>.json   0600  why a server didn't start
//       (written here for list problems, by the proxy for start failures).
//
// and one driver `mcp` entry per server that starts connectors-proxy for it:
// `node proxy.mjs --resolved <file> --server <name> --failures <dir>`. That
// entry is the same for every runtime (Claude --mcp-config, ACP session/new
// mcpServers), holds no values, and never fails to start: a broken server is
// answered by the proxy with no tools, so the session and `buzz` start as usual.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envName, RESERVED_NAMES, toolPolicyOf, valueKeys } from "./mcp-list.mjs";
import { writePrivateJson } from "./files.mjs";
import { defaultMcpSource } from "./agent-mcp.mjs";
import { redactSnippet } from "./redact.mjs";

export const RUN_DIR = "mcp";
export const RESOLVED_FILE = "servers.resolved.json";
export const FAILURES_DIR = "failures";
/** The failure record for the list itself (a name `NAME` never matches). */
export const LIST_FAILURE = "@list";
/** The failure record for the harness's own config, when switched-on servers can't be read from it. */
export const INHERITED_FAILURE = "@inherited";
export const PROXY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "proxy.mjs");

export const runPaths = (agentDir) => ({
  dir: path.join(agentDir, RUN_DIR),
  resolved: path.join(agentDir, RUN_DIR, RESOLVED_FILE),
  failures: path.join(agentDir, RUN_DIR, FAILURES_DIR),
});

/** Every value name the list's enabled servers use. */
export function valueNamesOf(list) {
  return (list?.servers ?? []).filter((s) => s.enabled).flatMap((s) => valueKeys(s).map((key) => envName(s.slot, key)));
}

/** A server's transport with its values filled in (an unset value is empty, as upstream). Host-internal only. */
export function materialize(server, values) {
  const filled = Object.fromEntries(valueKeys(server).map((key) => [key, values[envName(server.slot, key)] ?? ""]));
  return server.transport === "stdio"
    ? { type: "stdio", command: server.command, args: [...server.args], env: filled }
    : { type: "http", url: server.url, headers: filled };
}

/**
 * {resolved, entries, failures, missing} for a list and its values. Pure.
 * `missing`: value names with no value here (passed as empty, and logged).
 */
export function resolveList(list, values, { agentDir, nodePath = process.execPath, proxyPath = PROXY_PATH, inherited = null } = {}) {
  const paths = runPaths(agentDir);
  const servers = [];
  const failures = {};
  const missing = [];
  // Inherited servers the list switched on (and this harness's config has):
  // their definitions come from that config, values included. A server of
  // the list with the same name gives way to the one switched on.
  const switchedOn = (list?.enabledInherited ?? []).filter((name) => inherited?.definitions && Object.hasOwn(inherited.definitions, name));
  for (const server of list?.servers ?? []) {
    if (!server.enabled) continue;
    if (switchedOn.includes(server.name)) {
      failures[server.name] = `"${server.name}" is also a server from the harness's own config, which is switched on; that one starts instead`;
      continue;
    }
    if (RESERVED_NAMES.has(server.name)) {
      failures[server.name] = `"${server.name}" is Buzz's own server's name`;
      continue;
    }
    for (const key of valueKeys(server)) if (values[envName(server.slot, key)] === undefined) missing.push(`${server.name}: ${key}`);
    servers.push({ id: server.name, name: server.name, transport: materialize(server, values), toolPolicy: toolPolicyOf(server), timeouts: {} });
  }
  for (const name of switchedOn) {
    if (RESERVED_NAMES.has(name)) continue;
    servers.push({ id: name, name, transport: inherited.definitions[name], toolPolicy: { mode: "all", tools: [] }, timeouts: {}, inherited: true });
  }
  const entries = servers.map((server) => ({
    name: server.name,
    command: nodePath,
    args: [proxyPath, "--resolved", paths.resolved, "--server", server.name, "--failures", paths.failures],
    env: [],
  }));
  return { resolved: { version: 1, servers }, entries, failures, missing };
}

async function writeFailures(dir, failures, keep) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json")) continue; // another writer's temp file
    const server = name.slice(0, -5);
    if (!(server in failures) && !keep.has(server)) await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
  for (const [name, reason] of Object.entries(failures)) {
    await writePrivateJson(path.join(dir, `${name}.json`), { reason: redactSnippet(reason), at: new Date().toISOString(), stage: "list" });
  }
}

/** Why the agent's servers didn't start, by name (upstream `mcpFailures` shape); `@list` for the list itself. */
export async function readMcpFailures(agentDir) {
  const dir = runPaths(agentDir).failures;
  const out = {};
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
      if (typeof record?.reason === "string") out[name.slice(0, -5)] = record.reason;
    } catch {}
  }
  return out;
}

/**
 * The extra MCP servers for one new session of the agent, as driver `mcp`
 * entries, or null when the agent has no list (the runner then starts exactly
 * what it did before lists existed). Never throws: a list that can't be read
 * is reported (log + `@list` failure) and the session gets `buzz` alone.
 *
 * In a sandbox (BUZZ_HOST_SANDBOX=1) the runner, and so every server it
 * starts, is inside the agent's container, and inherited servers are never
 * read (plan D4). `runtime`/`profile`/`cwd` pick the harness config whose
 * switched-on servers join the list (inherited.mjs).
 */
export async function prepareSessionMcp(
  { agentDir, pubkey = "", runtime = "", profile = "", cwd = "" } = {},
  { env = process.env, source = defaultMcpSource(env), log = console, nodePath, proxyPath } = {},
) {
  if (!agentDir) return null;
  const sandboxed = env.BUZZ_HOST_SANDBOX === "1";
  const paths = runPaths(agentDir);
  let list;
  try {
    list = await source.list({ agentDir, pubkey });
  } catch (error) {
    log.warn?.(`mcp: the agent's MCP server list can't be used (${error.message}); starting with buzz only`);
    await fs.rm(paths.resolved, { force: true }).catch(() => {});
    await writeFailures(paths.failures, { [LIST_FAILURE]: error.message }, new Set()).catch(() => {});
    return [];
  }
  if (!list) {
    await fs.rm(paths.resolved, { force: true }).catch(() => {});
    await fs.rm(paths.failures, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  let values = {};
  try {
    values = await source.values({ agentDir, pubkey }, valueNamesOf(list));
  } catch (error) {
    log.warn?.(`mcp: the agent's MCP values can't be read (${error.message}); its servers start without them`);
  }
  // Servers from the harness's own config, for the lists that switch some on.
  // Never in a sandbox (plan D4): a sandboxed agent gets only its own list.
  let inherited = null;
  const inheritedFailures = {};
  if (!sandboxed && list.enabledInherited?.length && typeof source.inherited === "function") {
    try {
      inherited = await source.inherited({ agentDir, pubkey, runtime, profile, cwd });
    } catch (error) {
      log.warn?.(`mcp: the harness's own MCP config can't be read (${error.message}); its servers don't start`);
      inheritedFailures[INHERITED_FAILURE] = error.message;
    }
  }
  const resolvedList = resolveList(list, values, { agentDir, nodePath, proxyPath, inherited });
  const { resolved, entries, missing } = resolvedList;
  const failures = { ...resolvedList.failures, ...inheritedFailures };
  if (missing.length) log.warn?.(`mcp: no value on this host for ${missing.join(", ")} (passed empty)`);
  for (const [name, reason] of Object.entries(failures)) log.warn?.(`mcp: ${name} not started: ${reason}`);
  // Start-time failures the proxies recorded stay until that server starts (or leaves the list).
  const listed = new Set(resolved.servers.map((s) => s.name));
  await writeFailures(paths.failures, failures, listed);
  if (resolved.servers.length) await writePrivateJson(paths.resolved, resolved);
  else await fs.rm(paths.resolved, { force: true });
  return entries;
}
