// An agent's own MCP servers on buzz-host (Connectors v2 Phase 2, option A of
// the plan): the list is `mcpServers` in the agent's record (meta.json, 0600),
// in upstream Buzz's McpList shape, and its values are in
// `<agentDir>/mcp-values.json` (0600), by upstream's `envName`
// (BUZZMCP_<SLOT>_<HEX(name)>). Only owner-authenticated RPCs write either
// (mcp-rpc.mjs); nothing ever returns a value.
//
// `saveAgentMcp` is upstream's `saveMcp` (src/features/agents/mcp-servers.ts)
// as one locked transaction: stage the values, check they're there, write the
// list, and only then delete values no list uses any more. A failed write
// deletes nothing, so a crash can't leave a list without its values.
//
// `agentMcpSource` is the runner's McpSource (source.mjs) for host-run agents.
// A sandboxed agent's runner can't see its record, so `mirrorToSandbox` copies
// its list and values into its sandbox's agent folder, where the container's
// runner reads them with `fileMcpSource` (Phase 1's file pair).
import fs from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkBelow, updateJsonLocked, withFileLock } from "../file-lock.mjs";
import { readPrivateJson } from "./files.mjs";
import { EMPTY_LIST, listOf, RESERVED_NAMES, slotPrefix, SLOT, VALUE_NAME } from "./mcp-list.mjs";
import { inheritedServers } from "./inherited.mjs";
import { fileMcpSource, LIST_FILE, VALUES_FILE } from "./source.mjs";

export const META_FILE = "meta.json";
/** The largest value kept (a PEM or a long JWT fits). */
export const MAX_VALUE_BYTES = 16 * 1024;
export const MAX_SERVERS = 64;

export class McpInputError extends Error {}

/** The agent's list from its record: null for none, throws when it's there but isn't a list. */
export function listFromMeta(meta) {
  if (meta?.mcpServers === undefined || meta.mcpServers === null) return null;
  const list = listOf(meta.mcpServers);
  if (!list) throw new Error("meta.json's mcpServers isn't a valid MCP server list");
  return list;
}

/** Check a list an owner sends: upstream's `listOf`, plus what a launch here refuses anyway. */
export function checkList(input) {
  const list = listOf(input);
  if (!list) throw new McpInputError("Check these MCP servers' settings: the list isn't valid");
  if (list.servers.length > MAX_SERVERS) throw new McpInputError(`At most ${MAX_SERVERS} MCP servers`);
  for (const server of list.servers) {
    if (RESERVED_NAMES.has(server.name)) throw new McpInputError(`"${server.name}" is Buzz's own MCP server's name`);
  }
  if (new Set(list.enabledInherited).size !== list.enabledInherited.length || list.enabledInherited.some((n) => typeof n !== "string" || !n || n.length > 200)) {
    throw new McpInputError("enabledInherited must be distinct server names");
  }
  // A clean copy: only the fields upstream's shape has (plus `tools`).
  return {
    servers: list.servers.map((s) => {
      const base = { name: s.name, enabled: s.enabled, slot: s.slot, transport: s.transport };
      const shape = s.transport === "stdio" ? { command: s.command, args: [...s.args], env: [...s.env] } : { url: s.url, headers: [...s.headers] };
      return { ...base, ...shape, ...(s.tools ? { tools: { mode: s.tools.mode, names: [...s.tools.names] } } : {}) };
    }),
    enabledInherited: [...list.enabledInherited],
  };
}

/** Check `[{name, value}]` rows and `remove` names. */
export function checkValueRows(rows = [], remove = []) {
  if (!Array.isArray(rows) || !Array.isArray(remove)) throw new McpInputError("values must be [{name, value}] rows");
  for (const row of rows) {
    if (!row || typeof row !== "object" || typeof row.name !== "string" || !VALUE_NAME.test(row.name)) throw new McpInputError("A value name must be BUZZMCP_<SLOT>_<HEX>");
    if (typeof row.value !== "string" || Buffer.byteLength(row.value) > MAX_VALUE_BYTES || row.value.includes("\0")) throw new McpInputError(`A value must be a string under ${MAX_VALUE_BYTES} bytes`);
  }
  for (const name of remove) if (typeof name !== "string" || !VALUE_NAME.test(name)) throw new McpInputError("A value name must be BUZZMCP_<SLOT>_<HEX>");
  if (new Set(rows.map((r) => r.name)).size !== rows.length) throw new McpInputError("A value name appears twice");
  return { rows: rows.map(({ name, value }) => ({ name, value })), remove: [...new Set(remove)] };
}

const valuesFile = (agentDir) => path.join(agentDir, VALUES_FILE);

/** The value names saved for the agent (never the values). */
export async function valueNames(agentDir) {
  const raw = await readPrivateJson(valuesFile(agentDir), null, { secret: true });
  const values = raw?.values && typeof raw.values === "object" ? raw.values : {};
  return Object.keys(values).filter((name) => VALUE_NAME.test(name) && typeof values[name] === "string").sort();
}

/** Values for `names` only (host-internal: the runner, a probe). */
export async function valuesFor(agentDir, names) {
  if (!names.length) return {};
  const raw = await readPrivateJson(valuesFile(agentDir), null, { secret: true });
  const all = raw?.values && typeof raw.values === "object" ? raw.values : {};
  const out = {};
  for (const name of names) if (VALUE_NAME.test(name) && typeof all[name] === "string") out[name] = all[name];
  return out;
}

/** Add `rows` and delete `remove`, leaving every other value (upstream `agent_mcp_env_set`). */
export async function setValues(agentDir, rows, remove = []) {
  if (!rows.length && !remove.length) return;
  // The values file must be ours and private before we add to it.
  await readPrivateJson(valuesFile(agentDir), null, { secret: true });
  await updateJsonLocked(valuesFile(agentDir), (current) => {
    const values = current?.values && typeof current.values === "object" ? { ...current.values } : {};
    for (const name of remove) delete values[name];
    for (const { name, value } of rows) values[name] = value;
    return { version: 1, values };
  });
}

/**
 * Save `list` as the agent's list, as upstream's saveMcp does, in one
 * transaction under the agent's values lock:
 *   1. stage `values` beside the saved ones, and check they're all there;
 *   2. write the list into the agent's record (readMeta/writeMeta);
 *   3. with `removeUnused`, and only when the record now holds exactly the
 *      list written, delete values whose slot no server in it uses.
 * A failure before 2 deletes nothing, and staged values for a list that never
 * got written are only orphans the next cleanup removes.
 */
export async function saveAgentMcp({ agentDir, readMeta, writeMeta }, input, { values = [], removeUnused = false } = {}) {
  const list = checkList(input);
  const { rows } = checkValueRows(values);
  const slots = new Set(list.servers.map((s) => slotPrefix(s.slot)));
  for (const { name } of rows) {
    if (![...slots].some((prefix) => name.startsWith(prefix))) throw new McpInputError(`${name} isn't a value of any server in this list`);
  }
  return withFileLock(path.join(agentDir, "mcp-save"), async () => {
    if (rows.length) {
      await setValues(agentDir, rows);
      const saved = new Set(await valueNames(agentDir));
      if (!rows.every((r) => saved.has(r.name))) throw new Error("These values couldn't be saved on this host");
    }
    const meta = await readMeta();
    await writeMeta({ ...meta, mcpServers: list });
    let removed = [];
    if (removeUnused) {
      const after = listFromMeta(await readMeta());
      if (after && JSON.stringify(after) === JSON.stringify(list)) {
        const used = list.servers.map((s) => slotPrefix(s.slot));
        removed = (await valueNames(agentDir)).filter((name) => !used.some((prefix) => name.startsWith(prefix)));
        if (removed.length) await setValues(agentDir, [], removed);
      }
    }
    return { list, removed };
  });
}

/** Every value name the list's servers (enabled or not) could use, by slot prefix. */
export const usesSlot = (list, name) => (list?.servers ?? []).some((s) => name.startsWith(slotPrefix(s.slot)));

/**
 * The runner's McpSource for a host-run agent: the list from the agent's
 * record (`<agentDir>/meta.json`), values from `<agentDir>/mcp-values.json`,
 * and the harness's inherited servers via `inherited` (inherited.mjs).
 */
export function agentMcpSource({ inherited } = {}) {
  return {
    async list({ agentDir }) {
      if (!agentDir) return null;
      const meta = await readPrivateJson(path.join(agentDir, META_FILE), null);
      return meta ? listFromMeta(meta) : null;
    },
    async values({ agentDir }, names) {
      if (!agentDir) return {};
      return valuesFor(agentDir, names);
    },
    ...(inherited ? { inherited } : {}),
  };
}

/**
 * The runner's source: in a sandbox (BUZZ_HOST_SANDBOX=1) the file pair the
 * host mirrors into the sandbox's agent folder, with no inherited servers;
 * on the host, the agent's record and the harness configs of this machine.
 */
export function defaultMcpSource(env = process.env) {
  if (env.BUZZ_HOST_SANDBOX === "1") return fileMcpSource();
  return agentMcpSource({ inherited: (ctx) => inheritedServers({ ...ctx, env }) });
}

/**
 * Copy a sandboxed agent's list and the values its servers use into its
 * sandbox's agent folder (`fileMcpSource`'s pair), or remove them when it has
 * no list. The folder is the sandbox's to write, so: no symlinks between
 * `root` and it, and each file a fresh O_EXCL temp file renamed into place.
 * Sandboxed agents get no inherited servers (plan D4): `enabledInherited` is
 * dropped from the copy.
 */
export async function mirrorToSandbox({ agentDir, root, target }) {
  await assertNoSymlinkBelow(root, target);
  const meta = await readPrivateJson(path.join(agentDir, META_FILE), null);
  let list = null;
  try {
    list = meta ? listFromMeta(meta) : null;
  } catch {
    list = null;
  }
  const listPath = path.join(target, LIST_FILE);
  const valuesPath = path.join(target, VALUES_FILE);
  if (!list) {
    await fs.rm(listPath, { force: true });
    await fs.rm(valuesPath, { force: true });
    return { servers: 0 };
  }
  const names = (await valueNames(agentDir)).filter((name) => usesSlot(list, name));
  const values = await valuesFor(agentDir, names);
  await writeExclusive(valuesPath, { version: 1, values });
  await writeExclusive(listPath, { servers: list.servers, enabledInherited: [] });
  return { servers: list.servers.length };
}

async function writeExclusive(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export { EMPTY_LIST, SLOT };
