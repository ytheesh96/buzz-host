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
import { withFileLock } from "../file-lock.mjs";
import { readPrivateJson, writePrivateJson } from "./files.mjs";
import { EMPTY_LIST, envName, listOf, RESERVED_NAMES, slotPrefix, SLOT, VALUE_NAME, valueKeys } from "./mcp-list.mjs";
import { inheritedServers } from "./inherited.mjs";
import { fileMcpSource, LIST_FILE, VALUES_FILE } from "./source.mjs";

export const META_FILE = "meta.json";
/** The largest value kept (a PEM or a long JWT fits). */
export const MAX_VALUE_BYTES = 16 * 1024;
export const MAX_SERVERS = 64;
/** The most a saved list may take in the record (meta.json is read by every RPC). */
export const MAX_LIST_BYTES = 256 * 1024;
/** At most this many values per agent, and this many bytes of them (a store, not a dump). */
export const MAX_VALUES = 256;
export const MAX_VALUES_BYTES = 1024 * 1024;
/** A sandboxed agent's copy of its list and values: host-only, mounted read-only at /run/buzz-sandbox/mcp. */
export const MCP_SANDBOX_DIR = "sandbox-mcp";
/** Who last wrote the list (`mcpServersBy`): a guest's runs only in a sandbox. */
export const WRITTEN_BY_GUEST = "guest";
export const WRITTEN_BY_OWNER = "owner";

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
  const clean = {
    servers: list.servers.map((s) => {
      const base = { name: s.name, enabled: s.enabled, slot: s.slot, transport: s.transport };
      const shape = s.transport === "stdio" ? { command: s.command, args: [...s.args], env: [...s.env] } : { url: s.url, headers: [...s.headers] };
      return { ...base, ...shape, ...(s.tools ? { tools: { mode: s.tools.mode, names: [...s.tools.names] } } : {}) };
    }),
    enabledInherited: [...list.enabledInherited],
  };
  if (Buffer.byteLength(JSON.stringify(clean)) > MAX_LIST_BYTES) throw new McpInputError(`An agent's MCP server list may take at most ${MAX_LIST_BYTES / 1024} KiB`);
  return clean;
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

/**
 * Add `rows` and delete `remove`, leaving every other value (upstream
 * `agent_mcp_env_set`), under the values file's lock. A file that's there
 * but can't be read (not ours, not private, not JSON) is never replaced, so
 * a bad read can't wipe the values; and the store stays under
 * MAX_VALUES / MAX_VALUES_BYTES.
 */
export async function setValues(agentDir, rows, remove = []) {
  if (!rows.length && !remove.length) return;
  const file = valuesFile(agentDir);
  await withFileLock(file, async () => {
    const current = await readPrivateJson(file, null, { secret: true });
    if (current !== null && (!current || typeof current !== "object" || (current.values !== undefined && (typeof current.values !== "object" || current.values === null)))) {
      throw new Error(`${VALUES_FILE} isn't a values file; nothing was changed`);
    }
    const values = { ...(current?.values ?? {}) };
    for (const name of remove) delete values[name];
    for (const { name, value } of rows) values[name] = value;
    const names = Object.keys(values);
    if (names.length > MAX_VALUES) throw new McpInputError(`At most ${MAX_VALUES} MCP values per agent`);
    const bytes = names.reduce((sum, name) => sum + Buffer.byteLength(name) + Buffer.byteLength(String(values[name])), 0);
    if (bytes > MAX_VALUES_BYTES) throw new McpInputError(`An agent's MCP values may hold at most ${MAX_VALUES_BYTES / 1024} KiB`);
    await writePrivateJson(file, { version: 1, values });
  });
}

/** The agent's save lock: `mcp.set`, `mcp.values.set` and the sandbox mirror each hold it. */
export const withMcpSaveLock = (agentDir, fn) => withFileLock(path.join(agentDir, "mcp-save"), fn);

/**
 * Save `list` as the agent's list, as upstream's saveMcp does, in one
 * transaction under the agent's values lock:
 *   1. stage `values` beside the saved ones, and check they're all there;
 *   2. write the list into the agent's record (readMeta/writeMeta);
 *   3. with `removeUnused`, and only when the record now holds exactly the
 *      list written, delete values whose slot no server in it uses.
 * A failure before 2 deletes nothing, and staged values for a list that never
 * got written are only orphans the next cleanup removes.
 *
 * `carry: [{from, to}]` is upstream's edit (AgentMcpServers `submit`): an
 * edited server moves to a new slot `to`, taking the saved values of its old
 * slot `from` for each env/header name `to`'s server still lists, read and
 * staged here because values never leave the host. `from` must be a slot of
 * the saved list that the new list drops, `to` a slot the new list adds; a
 * value in `values` for the same name wins. The owner taking over a guest's
 * list carries nothing (see below).
 *
 * `base` is the list the change was made from: when another one is saved by now,
 * nothing is written. Without it (older apps) the save goes over what is there.
 */
export async function saveAgentMcp({ agentDir, readMeta, writeMeta }, input, { values = [], carry = [], removeUnused = false, base, by = WRITTEN_BY_OWNER } = {}) {
  const list = checkList(input);
  const { rows } = checkValueRows(values);
  const moves = checkCarry(carry, list);
  const slots = new Set(list.servers.map((s) => slotPrefix(s.slot)));
  for (const { name } of rows) {
    if (![...slots].some((prefix) => name.startsWith(prefix))) throw new McpInputError(`${name} isn't a value of any server in this list`);
  }
  return withMcpSaveLock(agentDir, async () => {
    const meta = await readMeta();
    if (base !== undefined && base !== null && !isSavedList(base, meta)) throw new McpInputError("This agent's MCP servers were changed somewhere else meanwhile, so nothing was saved. Load the list again and redo your change.");
    const owner = by !== WRITTEN_BY_GUEST;
    const takeover = owner && meta?.mcpServersBy === WRITTEN_BY_GUEST;
    // Carried values: read under the lock, from the list saved now.
    const carried = moves.length && !takeover ? await carryRows(agentDir, meta, list, moves, rows) : [];
    const staged = [...rows, ...carried];
    if (staged.length) {
      await setValues(agentDir, staged);
      const saved = new Set(await valueNames(agentDir));
      if (!staged.every((r) => saved.has(r.name))) throw new Error("These values couldn't be saved on this host");
    }
    // The owner taking over a guest's list doesn't take over the guest's values:
    // every value not entered in this save is dropped first (they'd run on the host),
    // and nothing is carried.
    let removed = [];
    if (takeover) {
      const entered = new Set(rows.map((r) => r.name));
      removed = (await valueNames(agentDir)).filter((name) => !entered.has(name));
      if (removed.length) await setValues(agentDir, [], removed);
    }
    await writeMeta({ ...meta, mcpServers: list, mcpServersBy: owner ? WRITTEN_BY_OWNER : WRITTEN_BY_GUEST });
    if (removeUnused) {
      const after = listFromMeta(await readMeta());
      if (after && JSON.stringify(after) === JSON.stringify(list)) {
        const used = list.servers.map((s) => slotPrefix(s.slot));
        const unused = (await valueNames(agentDir)).filter((name) => !used.some((prefix) => name.startsWith(prefix)));
        if (unused.length) await setValues(agentDir, [], unused);
        removed = [...removed, ...unused];
      }
    }
    return { list, removed };
  });
}

/** Is `base` the list in the record? One that can't be read shows as an empty one (mcp.get). */
function isSavedList(base, meta) {
  let saved = EMPTY_LIST;
  try {
    saved = listFromMeta(meta) ?? EMPTY_LIST;
  } catch {}
  try {
    return JSON.stringify(checkList(base)) === JSON.stringify(checkList(saved));
  } catch {
    return false;
  }
}

/** Check `carry` against the new list: distinct slot pairs, each `to` a slot of the list, no `from` in it. */
export function checkCarry(carry, list) {
  if (!Array.isArray(carry) || carry.length > MAX_SERVERS) throw new McpInputError("carry must be [{from, to}] slot pairs");
  const listed = new Set(list.servers.map((s) => s.slot));
  const froms = new Set();
  const tos = new Set();
  for (const move of carry) {
    if (!move || typeof move !== "object" || typeof move.from !== "string" || typeof move.to !== "string" || !SLOT.test(move.from) || !SLOT.test(move.to)) {
      throw new McpInputError("A carried slot must be 16 lowercase hex digits");
    }
    if (froms.has(move.from) || tos.has(move.to)) throw new McpInputError("A slot is carried twice");
    if (!listed.has(move.to)) throw new McpInputError(`Values can only be carried to a server in this list (${move.to})`);
    if (listed.has(move.from)) throw new McpInputError(`Values can only be carried from a server this save replaces (${move.from})`);
    froms.add(move.from);
    tos.add(move.to);
  }
  return carry.map(({ from, to }) => ({ from, to }));
}

/**
 * The rows `moves` copy: for each `to` server's env/header names, the value
 * saved under `from` for the same name, unless `rows` sets it. Refuses a
 * `from` the saved list doesn't have, or a `to` it already has.
 */
async function carryRows(agentDir, meta, list, moves, rows) {
  let saved;
  try {
    saved = listFromMeta(meta) ?? EMPTY_LIST;
  } catch {
    throw new McpInputError("The saved MCP server list can't be read, so nothing can be carried from it");
  }
  const entered = new Set(rows.map((r) => r.name));
  const wanted = [];
  for (const { from, to } of moves) {
    const old = saved.servers.find((s) => s.slot === from);
    if (!old) throw new McpInputError(`No saved MCP server has slot ${from}`);
    if (saved.servers.some((s) => s.slot === to)) throw new McpInputError(`Slot ${to} already belongs to a saved MCP server`);
    // Only names both the old and the edited server list: a value left under
    // the old slot for a name it no longer listed stays behind.
    const had = new Set(valueKeys(old));
    const server = list.servers.find((s) => s.slot === to);
    for (const key of valueKeys(server)) {
      const name = envName(to, key);
      if (had.has(key) && !entered.has(name)) wanted.push({ name, from: envName(from, key) });
    }
  }
  const found = await valuesFor(agentDir, wanted.map((w) => w.from));
  return wanted.filter((w) => typeof found[w.from] === "string").map((w) => ({ name: w.name, value: found[w.from] }));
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
      const file = path.join(agentDir, META_FILE);
      // No list: exactly as before lists existed, whatever the file's mode
      // (dropping a list can only give the harness's own servers back).
      const peek = await fs.readFile(file, "utf8").then(
        (text) => (text.includes('"mcpServers"') ? text : null),
        () => null,
      );
      if (peek === null) return null;
      // A list is used only from a record no one else could have written.
      const meta = await readPrivateJson(file, null);
      if (!meta || meta.mcpServers === undefined || meta.mcpServers === null) return null;
      // A guest's list runs only in a sandbox (plan D4): the agent was moved to the host since.
      if (meta.mcpServersBy === WRITTEN_BY_GUEST) throw new Error("A guest set these MCP servers, and they run only in a sandbox; the owner must save them again to run them on this host");
      return listFromMeta(meta);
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
  if (env.BUZZ_HOST_SANDBOX === "1") return fileMcpSource({ dir: env.BUZZ_HOST_MCP_DIR || "/run/buzz-sandbox/mcp" });
  return agentMcpSource({ inherited: (ctx) => inheritedServers({ ...ctx, env }) });
}

/**
 * Copy a sandboxed agent's list and the values its servers use into `target`
 * (`fileMcpSource`'s pair), or remove them when it has no list. `target` is
 * `<agentDir>/sandbox-mcp`: only the host writes it, and the container gets it
 * read-only (never write into a folder the container can write: it could
 * swap the folder for a symlink between our check and our write). Sandboxed
 * agents get no inherited servers (plan D4): `enabledInherited` is dropped.
 */
export async function mirrorToSandbox({ agentDir, target }) {
  if (path.dirname(target) !== agentDir) throw new Error("The sandbox's MCP copy must be in the agent's own folder");
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  // Under saveAgentMcp's lock, so an older copy can't land over a newer one;
  // on any failure the copy is cleared (a stale list or value never stays).
  return withMcpSaveLock(agentDir, async () => {
    try {
      return await copyToSandbox(agentDir, target);
    } catch (error) {
      await fs.rm(path.join(target, LIST_FILE), { force: true }).catch(() => {});
      await fs.rm(path.join(target, VALUES_FILE), { force: true }).catch(() => {});
      throw error;
    }
  });
}

async function copyToSandbox(agentDir, target) {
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
  await writePrivateJson(valuesPath, { version: 1, values });
  await writePrivateJson(listPath, { servers: list.servers, enabledInherited: [] });
  return { servers: list.servers.length };
}

export { EMPTY_LIST, SLOT };
