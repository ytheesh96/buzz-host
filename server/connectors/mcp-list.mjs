// An agent's own MCP servers, in upstream Buzz's `McpList` shape
// (block/buzz-app #4440, src/features/agents/mcp-servers.ts):
//
//   McpServer = {name, enabled, slot, transport:"stdio", command, args, env:string[]}
//             | {name, enabled, slot, transport:"http", url, headers:string[]}
//   McpList   = {servers, enabledInherited}
//
// Env and header entries are names only. Their values are kept elsewhere, under
// `envName(slot, name)` = BUZZMCP_<SLOT>_<HEX(name)>, and never sit in the list.
//
// One addition, proposed upstream later (Connectors v2 plan D5): an optional
// per-server `tools: {mode:"allow"|"deny", names:string[]}`. `isServer`
// upstream ignores unknown keys, so the field survives a read there.
//
// `isServer`/`listOf` are a port of upstream's: keep them in step with it.

/** A server name: what a harness can take as a key and a tool prefix. */
export const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** An env var or header name. */
export const KEY = /^[A-Za-z0-9_.-]{1,48}$/;
/** Where a server's values are kept: 16 lowercase hex digits. */
export const SLOT = /^[0-9a-f]{16}$/;
/** A value name `envName` gives. */
export const VALUE_NAME = /^BUZZMCP_[0-9A-F]{16}_(?:[0-9A-F]{2})+$/;
/** Buzz's own MCP server: a listed server never takes its name. */
export const RESERVED_NAMES = Object.freeze(new Set(["buzz"]));
/** A tool name or glob (`*`, `?`) in a `tools` list. */
const TOOL_PATTERN = /^[A-Za-z0-9_.:*?/-]{1,128}$/;
export const TOOL_MODES = Object.freeze(["allow", "deny"]);

export const DEFAULT_STARTUP_MS = 15_000;
export const MAX_STARTUP_MS = 60_000;

export const EMPTY_LIST = Object.freeze({ servers: Object.freeze([]), enabledInherited: Object.freeze([]) });

const isStrings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");
const isKeys = (v) => isStrings(v) && v.every((k) => KEY.test(k)) && new Set(v).size === v.length;

/** Whether `url` is an http(s) URL. */
export function isHttpUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Whether `tools` is an absent or well-formed tool filter. */
export function isToolFilter(tools) {
  if (tools === undefined) return true;
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return false;
  if (!TOOL_MODES.includes(tools.mode)) return false;
  if (!isStrings(tools.names) || tools.names.length > 256) return false;
  return tools.names.every((n) => TOOL_PATTERN.test(n));
}

/** Whether `v` is a server a list can hold (upstream `isServer`, plus the optional `tools`). */
export function isServer(v) {
  if (!v || typeof v !== "object") return false;
  if (typeof v.name !== "string" || !NAME.test(v.name)) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (typeof v.slot !== "string" || !SLOT.test(v.slot)) return false;
  if (!isToolFilter(v.tools)) return false;
  return v.transport === "stdio"
    ? typeof v.command === "string" && v.command.trim() !== "" && isStrings(v.args) && isKeys(v.env)
    : v.transport === "http" && typeof v.url === "string" && isHttpUrl(v.url) && isKeys(v.headers);
}

/** The list `value` holds, or undefined when it isn't one (upstream `listOf`). */
export function listOf(value) {
  if (!value || typeof value !== "object") return undefined;
  const { servers, enabledInherited } = value;
  if (!Array.isArray(servers) || !servers.every(isServer)) return undefined;
  if (!isStrings(enabledInherited)) return undefined;
  if (new Set(servers.map((s) => s.name)).size !== servers.length) return undefined;
  if (new Set(servers.map((s) => s.slot)).size !== servers.length) return undefined;
  return { servers, enabledInherited };
}

const hex = (text) => Buffer.from(String(text), "utf8").toString("hex").toUpperCase();

/** The prefix of every value kept under `slot`. */
export const slotPrefix = (slot) => `BUZZMCP_${String(slot).toUpperCase()}_`;

/** The name a server's env var or header value is kept under (upstream `envName`). */
export const envName = (slot, name) => `${slotPrefix(slot)}${hex(name)}`;

/** A server's value names (env for stdio, headers for http). */
export const valueKeys = (server) => (server.transport === "stdio" ? server.env : server.headers);

function globRe(pattern) {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/**
 * The proxy's tool policy for a server: `{mode:"all"|"allow"|"deny", tools}`.
 * No `tools` field → every tool. An allow list with no names allows none.
 */
export function toolPolicyOf(server) {
  const tools = server?.tools;
  if (!tools) return { mode: "all", tools: [] };
  return { mode: tools.mode, tools: [...new Set(tools.names)] };
}

/** Whether `toolName` passes `policy` ({mode, tools}); no policy = all. */
export function toolAllowed(policy, toolName) {
  if (!policy || !policy.mode || policy.mode === "all") return true;
  const hit = (policy.tools ?? []).some((pattern) => globRe(pattern).test(String(toolName)));
  return policy.mode === "allow" ? hit : !hit;
}
