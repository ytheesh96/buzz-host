// The MCP servers a harness's own config on this machine defines, which an
// owner can switch on for an agent (`enabledInherited` in its McpList). They
// are off until switched on, as upstream Buzz has them (block/buzz-app #4440,
// src/bundled/claude-code/inherited.ts): every session with a list is strict,
// and gets only the inherited servers its list names.
//
//   claude       ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json): the
//                folder's local scope (`projects[<cwd>]`), then user scope,
//                then the servers of plugins the user's settings enable.
//                A workspace's own `.mcp.json` is never read.
//   hermes       <HERMES_HOME>/config.yaml `mcp_servers` (the agent's profile).
//   antigravity  ~/.gemini/antigravity/mcp_config.json, else
//                ~/.gemini/config/mcp_config.json (`mcpServers`).
//
// `inheritedServers` gives `{servers:[{name, source}], definitions}`. The
// definitions hold the config's values (tokens in env or headers): they stay
// on this host, only the runner reads them, and only for servers switched on.
// Nothing that answers an RPC returns them.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NAME, RESERVED_NAMES } from "./mcp-list.mjs";

export const INHERITED_RUNTIMES = Object.freeze(["claude", "hermes", "antigravity"]);

const SOURCES = {
  claudeLocal: "From your Claude Code config for this folder",
  claude: "From your Claude Code config",
  claudePlugin: "From a Claude Code plugin",
  hermes: "From your Hermes config",
  antigravity: "From your Antigravity config",
};

const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const NONE = Object.freeze({ servers: Object.freeze([]), definitions: Object.freeze({}) });

/** A JSON file: undefined when absent, null when it can't be read or parsed. */
async function json(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : null;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return null;
  }
}

/** `${VAR}` and `${VAR:-default}` in a string, from `env` (as Claude Code expands its config). */
function expand(value, env) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name, fallback) => env[name] ?? fallback ?? "");
}

const stringMap = (value, env) =>
  plain(value) ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, expand(String(v), env)])) : {};

/**
 * A config's server definition as a connectors-proxy transport, or null when
 * it isn't one we can start. Claude/Antigravity JSON and Hermes YAML share it.
 */
export function transportOf(def, env = process.env) {
  if (!plain(def)) return null;
  const url = typeof def.url === "string" ? def.url : typeof def.serverUrl === "string" ? def.serverUrl : typeof def.httpUrl === "string" ? def.httpUrl : "";
  if (url) {
    const type = def.type === "sse" || def.transport === "sse" ? "sse" : "http";
    try {
      const { protocol } = new URL(expand(url, env));
      if (protocol !== "http:" && protocol !== "https:") return null;
    } catch {
      return null;
    }
    return { type, url: expand(url, env), headers: stringMap(def.headers, env) };
  }
  if (typeof def.command !== "string" || !def.command.trim()) return null;
  const args = Array.isArray(def.args) ? def.args.map((a) => expand(String(a), env)) : [];
  return { type: "stdio", command: expand(def.command, env), args, env: stringMap(def.env, env), ...(typeof def.cwd === "string" ? { cwd: expand(def.cwd, env) } : {}) };
}

function collect(tables, env) {
  const seen = new Set();
  const servers = [];
  const definitions = {};
  for (const [table, source, extraOff = []] of tables) {
    for (const [name, def] of Object.entries(plain(table) ? table : {})) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (def?.disabled === true || def?.enabled === false || def?.enabled === "false" || extraOff.includes(name)) continue;
      if (RESERVED_NAMES.has(name)) continue;
      const transport = transportOf(def, env);
      if (!transport) continue;
      definitions[name] = transport;
      servers.push({ name, source });
    }
  }
  return { servers, definitions };
}

// ---------- Claude Code ----------

const serverFile = (file) => (file === undefined ? {} : plain(file) ? (plain(file.mcpServers) ? file.mcpServers : file) : null);

async function manifestServers(root, inline) {
  if (inline === undefined) return {};
  if (plain(inline)) return inline;
  const servers = {};
  for (const entry of Array.isArray(inline) ? inline : [inline]) {
    if (plain(entry)) {
      Object.assign(servers, entry);
      continue;
    }
    if (typeof entry !== "string" || entry.startsWith("/") || entry.split(/[\\/]/).includes("..")) return null;
    const file = serverFile(await json(path.join(root, entry)));
    if (!file) return null;
    Object.assign(servers, file);
  }
  return servers;
}

function rooted(value, root) {
  if (typeof value === "string") return value.replaceAll("${CLAUDE_PLUGIN_ROOT}", root);
  if (Array.isArray(value)) return value.map((v) => rooted(v, root));
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rooted(v, root)]));
  return value;
}

/** The servers of the Claude Code plugins the user's settings enable (user-scope installs), as `plugin:<plugin>:<server>`. */
async function claudePlugins(configDir) {
  const [settings, installed] = await Promise.all([json(path.join(configDir, "settings.json")), json(path.join(configDir, "plugins", "installed_plugins.json"))]);
  if (installed === null || settings === null) return null;
  if (installed === undefined) return {};
  const enabled = plain(settings?.enabledPlugins) ? settings.enabledPlugins : {};
  if (!plain(installed.plugins)) return null;
  const servers = {};
  for (const [id, installs] of Object.entries(installed.plugins)) {
    if (enabled[id] !== true || !Array.isArray(installs)) continue;
    const install = installs.find((i) => i?.scope === "user");
    if (!install) continue;
    const root = install.installPath;
    if (typeof root !== "string") return null;
    const [file, manifest] = await Promise.all([json(path.join(root, ".mcp.json")), json(path.join(root, ".claude-plugin", "plugin.json"))]);
    if (manifest === null || (manifest !== undefined && !plain(manifest))) return null;
    const listed = serverFile(file);
    const inline = await manifestServers(root, manifest?.mcpServers);
    if (!listed || !inline) return null;
    const name = typeof manifest?.name === "string" && manifest.name ? manifest.name : id.split("@")[0];
    if (!NAME.test(name)) continue; // a name that couldn't be a key (or a file name) here
    for (const [server, def] of Object.entries({ ...listed, ...inline })) {
      if (!NAME.test(server)) continue;
      const d = rooted(def, root);
      servers[`plugin:${name}:${server}`] = plain(d) && d.url === undefined ? { ...d, env: { ...(plain(d.env) ? d.env : {}), CLAUDE_PLUGIN_ROOT: root } } : d;
    }
  }
  return servers;
}

async function claudeInherited({ home, env, cwd }) {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const userFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json");
  const mine = await json(userFile);
  if (mine === null) throw new Error(`${path.basename(userFile)} can't be read`);
  const folder = cwd ? await fs.realpath(cwd).catch(() => path.resolve(cwd)) : "";
  const projects = plain(mine?.projects) ? mine.projects : {};
  const local = folder && Object.hasOwn(projects, folder) ? projects[folder] : undefined;
  const off = Array.isArray(local?.disabledMcpServers) ? local.disabledMcpServers : [];
  const plugins = await claudePlugins(configDir);
  return collect(
    [
      [local?.mcpServers, SOURCES.claudeLocal, off],
      [mine?.mcpServers, SOURCES.claude, off],
      [plugins ?? {}, SOURCES.claudePlugin, off],
    ],
    env,
  );
}

// ---------- Hermes ----------

/** Hermes' home for `profile` (as the runner's ACP target resolution has it). */
export function hermesHomeFor(profile, { home = os.homedir(), env = process.env } = {}) {
  const root = env.HERMES_ROOT || path.join(home, ".hermes");
  return profile ? path.join(root, "profiles", profile) : env.HERMES_HOME || root;
}

async function hermesInherited({ home, env, profile }) {
  const file = path.join(hermesHomeFor(profile, { home, env }), "config.yaml");
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return NONE;
    throw new Error("Hermes' config.yaml can't be read");
  }
  let table;
  try {
    table = yamlBlock(text, "mcp_servers");
  } catch (error) {
    throw new Error(`Hermes' config.yaml mcp_servers can't be read (${error.message})`);
  }
  return collect([[table, SOURCES.hermes]], env);
}

// A small YAML reader for one top-level block of Hermes' config.yaml: block
// maps, block sequences, flow `[]`/`{}` of scalars, quoted and plain scalars,
// comments. Enough for `mcp_servers`; anything else throws (the block is then
// reported as unreadable rather than guessed at).
export function yamlBlock(text, key) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^${key}\\s*:\\s*(#.*)?$`).test(line));
  if (start < 0) {
    const inline = lines.find((line) => new RegExp(`^${key}\\s*:\\s*\\S`).test(line));
    if (!inline) return {};
    return scalarOrFlow(stripComment(inline.slice(inline.indexOf(":") + 1)).trim());
  }
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line) && !/^#/.test(line)) break;
    body.push(line);
  }
  const rows = body
    .map((line, n) => ({ indent: line.length - line.trimStart().length, text: stripComment(line).trimEnd(), line: start + n + 2 }))
    .filter((row) => row.text.trim() !== "");
  if (rows.some((row) => /\t/.test(row.text.slice(0, row.indent)))) throw new Error("tabs in indentation");
  const [value, next] = parseNode(rows, 0, rows[0]?.indent ?? 0);
  if (next !== rows.length) throw new Error("unexpected indentation");
  return value ?? {};
}

function stripComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote && (quote === "'" || line[i - 1] !== "\\")) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseNode(rows, i, indent) {
  if (i >= rows.length || rows[i].indent < indent) return [null, i];
  return rows[i].text.trimStart().startsWith("- ") || rows[i].text.trim() === "-" ? parseSeq(rows, i, rows[i].indent) : parseMap(rows, i, rows[i].indent);
}

function parseMap(rows, i, indent) {
  const out = {};
  while (i < rows.length && rows[i].indent === indent) {
    const text = rows[i].text.trim();
    const m = /^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*))?$/.exec(text);
    // Never the line itself in the error: it may hold a token.
    if (!m) throw new Error(`can't read line ${rows[i].line ?? "?"}`);
    const key = unquote(m[1]);
    const rest = (m[2] ?? "").trim();
    i++;
    if (rest) out[key] = scalarOrFlow(rest);
    else if (i < rows.length && rows[i].indent > indent) [out[key], i] = parseNode(rows, i, rows[i].indent);
    else if (i < rows.length && rows[i].indent === indent && rows[i].text.trim().startsWith("- ")) [out[key], i] = parseSeq(rows, i, indent);
    else out[key] = null;
  }
  if (i < rows.length && rows[i].indent > indent) throw new Error("unexpected indentation");
  return [out, i];
}

function parseSeq(rows, i, indent) {
  const out = [];
  while (i < rows.length && rows[i].indent === indent && /^-(\s|$)/.test(rows[i].text.trim())) {
    const rest = rows[i].text.trim().slice(1).trim();
    i++;
    if (!rest) {
      let value = null;
      if (i < rows.length && rows[i].indent > indent) [value, i] = parseNode(rows, i, rows[i].indent);
      out.push(value);
    } else if (/^("[^"]*"|'[^']*'|[^:'"{[]+?)\s*:(\s|$)/.test(rest)) {
      // `- key: value` starts a map item; its other keys sit two columns in.
      const dash = rows[i - 1].text.trimStart();
      const inner = indent + dash.length - dash.slice(1).trimStart().length;
      const head = { indent: inner, text: `${" ".repeat(inner)}${rest}` };
      const sub = [head];
      while (i < rows.length && rows[i].indent >= inner) sub.push(rows[i++]);
      const [value, used] = parseMap(sub, 0, inner);
      if (used !== sub.length) throw new Error("unexpected indentation");
      out.push(value);
    } else out.push(scalarOrFlow(rest));
  }
  return [out, i];
}

function unquote(text) {
  const t = text.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      throw new Error("a quoted value can't be read"); // never the parser's message: it quotes the text
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

function splitFlow(body) {
  const parts = [];
  let quote = "";
  let depth = 0;
  let cur = "";
  for (const c of body) {
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim());
}

function scalarOrFlow(text) {
  const t = text.trim();
  if (t.startsWith("[")) {
    if (!t.endsWith("]")) throw new Error("unclosed [");
    return splitFlow(t.slice(1, -1)).map(scalarOrFlow);
  }
  if (t.startsWith("{")) {
    if (!t.endsWith("}")) throw new Error("unclosed {");
    return Object.fromEntries(
      splitFlow(t.slice(1, -1)).map((pair) => {
        const at = pair.search(/:(\s|$)/);
        if (at < 0) throw new Error("bad flow map");
        return [unquote(pair.slice(0, at)), scalarOrFlow(pair.slice(at + 1))];
      }),
    );
  }
  if (t.startsWith("|") || t.startsWith(">")) throw new Error("block scalars aren't supported");
  // YAML 1.1 booleans, as PyYAML (and so Hermes) reads them.
  if (/^(?:true|True|TRUE|yes|Yes|YES|on|On|ON)$/.test(t)) return true;
  if (/^(?:false|False|FALSE|no|No|NO|off|Off|OFF)$/.test(t)) return false;
  if (t === "null" || t === "~") return null;
  return unquote(t);
}

// ---------- Antigravity ----------

async function antigravityInherited({ home, env }) {
  for (const file of [path.join(home, ".gemini", "antigravity", "mcp_config.json"), path.join(home, ".gemini", "config", "mcp_config.json")]) {
    const config = await json(file);
    if (config === undefined) continue;
    if (config === null) throw new Error(`${path.basename(file)} can't be read`);
    if (!plain(config.mcpServers)) continue;
    return collect([[config.mcpServers, SOURCES.antigravity]], env);
  }
  return NONE;
}

// ---------- entry point ----------

/**
 * `{servers:[{name, source}], definitions:{name: transport}}` for `runtime`
 * on this machine. Unknown runtimes have none. Throws when a config file
 * exists but can't be read (the caller reports it, and starts none).
 */
export async function inheritedServers({ runtime, profile = "", cwd = "", home = os.homedir(), env = process.env } = {}) {
  let found = NONE;
  if (runtime === "claude") found = await claudeInherited({ home, env, cwd });
  else if (runtime === "hermes") found = await hermesInherited({ home, env, profile });
  else if (runtime === "antigravity") found = await antigravityInherited({ home, env });
  // Only names a harness can take as a key, and never Buzz's own.
  const ok = (name) => (NAME.test(name) || /^plugin:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(name)) && !RESERVED_NAMES.has(name);
  return {
    servers: found.servers.filter((s) => ok(s.name)),
    definitions: Object.fromEntries(Object.entries(found.definitions).filter(([name]) => ok(name))),
  };
}
