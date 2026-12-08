// Connectors store: MCP server definitions, per-agent assignments, write-only
// secrets and the last probe of each server, kept on the machine that hosts
// the agents (never in the app, never on the relay).
//
//   <dir>/connectors.json          0600  servers + assignments (secret refs only)
//   <dir>/connectors-secrets.json  0600  secret values, never returned over RPC
//   <dir>/connectors-cache.json    0600  last probe per server (redacted)
//
// Every change runs under one cross-process lock on connectors.json (it also
// covers the secrets file) and writes through a temp file + rename.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../file-lock.mjs";

export const STORE_VERSION = 1;
/** Buzz's own MCP server: a connector can never take its name. */
export const RESERVED_IDS = Object.freeze(new Set(["buzz"]));
export const SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SECRET_ID_RE = /^sec_[0-9a-f]{16}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const TOOL_PATTERN_RE = /^[A-Za-z0-9_.:*?\/-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const TOOL_POLICY_MODES = Object.freeze(["all", "allow", "deny"]);
export const DEFAULT_STARTUP_MS = 15_000;
export const MAX_STARTUP_MS = 60_000;
export const DEFAULT_CALL_MS = 60_000;
const MAX_ARGS = 64;
const MAX_ENTRIES = 64;
const MAX_VALUE = 8192;
const MAX_SECRET = 16_384;
/** Hard-to-guess env names that would hand a connector the agent's own credentials: never set by a connector. */
const BLOCKED_ENV = new Set(["BUZZ_PRIVATE_KEY", "BUZZ_AUTH_TAG", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]);

export class ConnectorError extends Error {
  constructor(message, code = "invalid") {
    super(message);
    this.code = code;
  }
}
const fail = (message, code) => {
  throw new ConnectorError(message, code);
};

export const nowIso = (clock = Date.now) => new Date(clock()).toISOString();

export function emptyStore(clock = Date.now) {
  return { version: STORE_VERSION, updatedAt: nowIso(clock), servers: {}, assignments: {} };
}

// ---------- validation ----------

export function checkServerId(id) {
  const clean = String(id ?? "").trim();
  if (!SERVER_ID_RE.test(clean)) fail("Connector id must be 1-64 characters: lowercase letters, digits, - or _, starting with a letter or digit");
  if (RESERVED_IDS.has(clean)) fail(`"${clean}" is reserved for Buzz's own tools`, "reserved");
  return clean;
}

export function checkPubkey(pubkey) {
  const clean = String(pubkey ?? "").trim().toLowerCase();
  if (!HEX64.test(clean)) fail("Invalid agent pubkey");
  return clean;
}

function checkString(value, name, { max = MAX_VALUE, allowEmpty = false } = {}) {
  if (typeof value !== "string") fail(`${name} must be text`);
  if (!allowEmpty && !value.trim()) fail(`${name} is required`);
  if (value.length > max) fail(`${name} is too long (max ${max} characters)`);
  if (value.includes("\0")) fail(`${name} must not contain NUL`);
  return value;
}

export function checkToolPolicy(policy, name = "toolPolicy") {
  if (policy === undefined || policy === null) return undefined;
  if (typeof policy !== "object" || Array.isArray(policy)) fail(`${name} must be an object`);
  const mode = policy.mode ?? "all";
  if (!TOOL_POLICY_MODES.includes(mode)) fail(`${name}.mode must be all, allow or deny`);
  const tools = policy.tools ?? [];
  if (!Array.isArray(tools) || tools.length > 256) fail(`${name}.tools must be a list of up to 256 tool names`);
  const clean = [...new Set(tools.map((tool) => String(tool ?? "").trim()).filter(Boolean))];
  for (const tool of clean) if (!TOOL_PATTERN_RE.test(tool)) fail(`${name}: "${tool.slice(0, 40)}" is not a tool name or pattern`);
  if (mode === "allow" && !clean.length) fail(`${name}: an allow list needs at least one tool`);
  return { mode, tools: mode === "all" ? [] : clean };
}

function checkTimeouts(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) fail("timeouts must be an object");
  const out = {};
  const num = (v, name, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) fail(`timeouts.${name} must be an integer between ${min} and ${max}`);
    return n;
  };
  if (value.startupMs !== undefined) out.startupMs = num(value.startupMs, "startupMs", 1000, MAX_STARTUP_MS);
  if (value.callMs !== undefined) out.callMs = num(value.callMs, "callMs", 1000, 600_000);
  return Object.keys(out).length ? out : undefined;
}

/**
 * One env/header value as input: `{kind:"plain", value}` or
 * `{kind:"secret", secretId?, template?}`. A secret without a secretId takes
 * its value from `inlineSecrets[<field key>]` (resolved by the caller).
 */
function checkValue(raw, label) {
  if (typeof raw === "string") return { kind: "plain", value: checkString(raw, label, { allowEmpty: true }) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${label} must be a value`);
  if (raw.kind === "plain") return { kind: "plain", value: checkString(raw.value ?? "", label, { allowEmpty: true }) };
  if (raw.kind !== "secret") fail(`${label}: kind must be plain or secret`);
  if ("value" in raw) fail(`${label}: send secret values in inlineSecrets, never inline`);
  const out = { kind: "secret" };
  if (raw.secretId !== undefined && raw.secretId !== null && raw.secretId !== "") {
    if (!SECRET_ID_RE.test(String(raw.secretId))) fail(`${label}: invalid secretId`);
    out.secretId = String(raw.secretId);
  }
  if (raw.template !== undefined && raw.template !== null && raw.template !== "") {
    const template = checkString(raw.template, `${label} template`, { max: 512 });
    if (!template.includes("${secret}")) fail(`${label}: a template must contain \${secret}`);
    out.template = template;
  }
  return out;
}

function checkMap(raw, label, keyRe, { blocked } = {}) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) fail(`${label} must be an object`);
  const entries = Object.entries(raw);
  if (entries.length > MAX_ENTRIES) fail(`${label}: at most ${MAX_ENTRIES} entries`);
  const out = {};
  for (const [key, value] of entries) {
    if (!keyRe.test(key)) fail(`${label}: "${key.slice(0, 40)}" is not a valid name`);
    if (blocked?.has(key)) fail(`${label}: ${key} can't be set by a connector`);
    out[key] = checkValue(value, `${label}.${key}`);
  }
  return out;
}

function isLoopbackHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

export function checkTransport(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("transport is required");
  const type = raw.type;
  if (type === "stdio") {
    const command = checkString(raw.command, "Command", { max: 4096 }).trim();
    const args = raw.args ?? [];
    if (!Array.isArray(args) || args.length > MAX_ARGS) fail(`Arguments must be a list of up to ${MAX_ARGS} items`);
    const out = {
      type,
      command,
      args: args.map((arg, i) => checkString(typeof arg === "string" ? arg : String(arg ?? ""), `Argument ${i + 1}`, { allowEmpty: true })),
      env: checkMap(raw.env, "env", ENV_KEY_RE, { blocked: BLOCKED_ENV }),
    };
    if (raw.cwd !== undefined && raw.cwd !== null && raw.cwd !== "") {
      const cwd = checkString(raw.cwd, "Working folder", { max: 4096 });
      if (!path.isAbsolute(cwd)) fail("Working folder must be an absolute path");
      out.cwd = cwd;
    }
    return out;
  }
  if (type === "http" || type === "sse") {
    const text = checkString(raw.url, "URL", { max: 4096 }).trim();
    let url;
    try {
      url = new URL(text);
    } catch {
      fail("URL is not valid");
    }
    if (url.username || url.password) fail("Put credentials in a secret header, not in the URL");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname)))
      fail("URL must be https:// (http:// only for localhost)");
    return { type, url: url.toString(), headers: checkMap(raw.headers, "headers", HEADER_RE) };
  }
  fail("transport.type must be stdio, http or sse");
}

/** A full server definition from client input (no ids/timestamps trusted). */
export function checkServerInput(input, { id } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("server is required");
  const out = {
    id: id ?? checkServerId(input.id),
    name: checkString(String(input.name ?? input.id ?? ""), "Name", { max: 80 }).trim(),
    enabled: input.enabled === undefined ? true : input.enabled === true,
    transport: checkTransport(input.transport),
  };
  const toolPolicy = checkToolPolicy(input.toolPolicy);
  if (toolPolicy && toolPolicy.mode !== "all") out.toolPolicy = toolPolicy;
  const timeouts = checkTimeouts(input.timeouts);
  if (timeouts) out.timeouts = timeouts;
  return out;
}

export function checkOverrides(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("overrides must be an object");
  const extra = Object.keys(raw).filter((key) => key !== "toolPolicy");
  if (extra.length) fail(`Per-agent overrides support only toolPolicy for now (got ${extra.join(", ")})`);
  const toolPolicy = checkToolPolicy(raw.toolPolicy, "overrides.toolPolicy");
  return toolPolicy ? { toolPolicy } : undefined;
}

/** Each secret field of a transport: `env:NAME` / `header:Name` → value entry. */
export function secretFields(transport) {
  const out = [];
  const map = transport?.type === "stdio" ? transport.env : transport?.headers;
  const prefix = transport?.type === "stdio" ? "env" : "header";
  for (const [key, value] of Object.entries(map ?? {})) if (value?.kind === "secret") out.push({ field: `${prefix}:${key}`, key, value });
  return out;
}

export function secretIdsOf(server) {
  return secretFields(server?.transport).map((f) => f.value.secretId).filter(Boolean);
}

// ---------- tool policy ----------

function globRe(pattern) {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/** Whether `toolName` passes `policy` ({mode, tools}); no policy = all. */
export function toolAllowed(policy, toolName) {
  if (!policy || policy.mode === "all" || !policy.mode) return true;
  const hit = (policy.tools ?? []).some((pattern) => globRe(pattern).test(String(toolName)));
  return policy.mode === "allow" ? hit : !hit;
}

/** The policy an agent gets for a server: its own override, else the server's. */
export function effectivePolicy(server, assignment) {
  return assignment?.overrides?.toolPolicy ?? server?.toolPolicy ?? { mode: "all", tools: [] };
}

// ---------- secrets ----------

export function fingerprint(value) {
  return `sha256:${createHash("sha256").update(String(value)).digest("hex").slice(0, 8)}`;
}

export function newSecretId() {
  return `sec_${randomBytes(8).toString("hex")}`;
}

function usedBy(store, secretId) {
  return Object.values(store.servers).filter((server) => secretIdsOf(server).includes(secretId)).map((server) => server.id);
}

export function secretMeta(store, secrets, id) {
  const record = secrets.secrets[id];
  if (!record) return null;
  const servers = usedBy(store, id);
  return {
    id,
    label: record.label,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    fingerprint: fingerprint(record.value),
    usedBy: servers,
    usedByCount: servers.length,
  };
}

function checkSecretValue(value, label = "Secret") {
  if (typeof value !== "string" || !value.length) fail(`${label} value is required`);
  if (value.length > MAX_SECRET) fail(`${label} value is too long`);
  if (value.includes("\0")) fail(`${label} value must not contain NUL`);
  return value;
}

// ---------- public views ----------

/** What leaves the host: no secret values (only refs + fingerprints). */
export function publicServer(server) {
  return JSON.parse(JSON.stringify(server));
}

// ---------- file store ----------

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writePrivateJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
}

function normalizeStore(raw, clock) {
  const store = raw && typeof raw === "object" ? raw : emptyStore(clock);
  if (store.version !== STORE_VERSION) fail(`connectors.json version ${store.version} is not supported by this buzz-host`, "version");
  store.servers ??= {};
  store.assignments ??= {};
  return store;
}

/**
 * @param {object} options
 * @param {string} options.dir  ~/.config/buzz-host
 */
export function createConnectorStore({ dir, clock = Date.now, lockOptions } = {}) {
  if (!dir) throw new Error("createConnectorStore needs a dir");
  const files = {
    store: path.join(dir, "connectors.json"),
    secrets: path.join(dir, "connectors-secrets.json"),
    cache: path.join(dir, "connectors-cache.json"),
  };

  const load = async () => normalizeStore(await readJson(files.store, null), clock);
  const loadSecrets = async () => {
    const raw = await readJson(files.secrets, null);
    return raw && typeof raw === "object" && raw.secrets ? raw : { version: 1, secrets: {} };
  };
  const loadCache = async () => {
    const raw = await readJson(files.cache, null);
    return raw && typeof raw === "object" && raw.probes ? raw : { version: 1, probes: {} };
  };

  /**
   * Run `fn({store, secrets})` under the lock; it mutates both in place and
   * returns a result. Both files are written only if `fn` returns normally.
   */
  async function mutate(fn) {
    return withFileLock(files.store, async () => {
      const store = await load();
      const secrets = await loadSecrets();
      const before = JSON.stringify(secrets);
      const result = await fn({ store, secrets });
      store.updatedAt = nowIso(clock);
      // Secrets first: the store never names a secret that isn't on disk yet.
      if (JSON.stringify(secrets) !== before) await writePrivateJson(files.secrets, secrets);
      await writePrivateJson(files.store, store);
      return result;
    }, lockOptions);
  }

  /** Turn input secret fields into stored refs (creating/rotating secrets from `inlineSecrets`). */
  function bindSecrets(server, inlineSecrets, secrets, previous) {
    const inline = inlineSecrets && typeof inlineSecrets === "object" ? inlineSecrets : {};
    const fields = secretFields(server.transport);
    const known = new Set(fields.map((f) => f.field));
    for (const key of Object.keys(inline)) if (!known.has(key)) fail(`inlineSecrets.${key.slice(0, 60)} doesn't match a secret field of this connector`);
    const prevFields = new Map(secretFields(previous?.transport).map((f) => [f.field, f.value]));
    for (const { field, key, value } of fields) {
      const supplied = inline[field];
      if (supplied !== undefined && supplied !== null && supplied !== "") {
        const plain = checkSecretValue(supplied, key);
        const id = value.secretId ?? prevFields.get(field)?.secretId;
        if (id && secrets.secrets[id]) {
          secrets.secrets[id] = { ...secrets.secrets[id], value: plain, updatedAt: nowIso(clock) };
          value.secretId = id;
        } else {
          const created = newSecretId();
          secrets.secrets[created] = { label: `${server.id} ${key}`, value: plain, createdAt: nowIso(clock), updatedAt: nowIso(clock) };
          value.secretId = created;
        }
      }
      // An edit that keeps a secret field without re-entering it keeps its secret.
      if (!value.secretId && prevFields.get(field)?.secretId) value.secretId = prevFields.get(field).secretId;
      if (!value.secretId) fail(`${key}: enter the secret value`);
      if (!secrets.secrets[value.secretId]) fail(`${key}: secret ${value.secretId} doesn't exist on this host`);
    }
  }

  function purgeUnused(store, secrets, candidates) {
    const removed = [];
    for (const id of candidates) {
      if (secrets.secrets[id] && usedBy(store, id).length === 0) {
        delete secrets.secrets[id];
        removed.push(id);
      }
    }
    return removed;
  }

  return {
    files,
    load,
    loadCache,

    /** {store, secretsMeta, probes}: everything the app may see. */
    async snapshot() {
      const store = await load();
      const secrets = await loadSecrets();
      const cache = await loadCache();
      return {
        store,
        secrets: Object.keys(secrets.secrets).map((id) => secretMeta(store, secrets, id)),
        probes: cache.probes,
      };
    },

    async add(input, inlineSecrets) {
      const server = checkServerInput(input);
      return mutate(({ store, secrets }) => {
        if (store.servers[server.id]) fail(`A connector named "${server.id}" already exists`, "exists");
        bindSecrets(server, inlineSecrets, secrets);
        const stamp = nowIso(clock);
        store.servers[server.id] = { ...server, source: "custom", createdAt: stamp, updatedAt: stamp };
        return { server: publicServer(store.servers[server.id]), secrets: secretIdsOf(server).map((id) => secretMeta(store, secrets, id)) };
      });
    },

    async update(id, patch, inlineSecrets, expectedUpdatedAt) {
      const serverId = checkServerId(id);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail("patch is required");
      return mutate(({ store, secrets }) => {
        const previous = store.servers[serverId];
        if (!previous) fail(`No connector named "${serverId}"`, "not_found");
        if (expectedUpdatedAt && expectedUpdatedAt !== previous.updatedAt)
          fail("This connector changed since you opened it; reload and try again", "conflict");
        const merged = { ...previous, ...patch, id: serverId };
        if (patch.toolPolicy === null) delete merged.toolPolicy;
        const server = checkServerInput(merged, { id: serverId });
        bindSecrets(server, inlineSecrets, secrets, previous);
        const next = { ...server, source: previous.source ?? "custom", createdAt: previous.createdAt, updatedAt: nowIso(clock) };
        store.servers[serverId] = next;
        const dropped = secretIdsOf(previous).filter((sid) => !secretIdsOf(next).includes(sid));
        purgeUnused(store, secrets, dropped);
        const affectedAgents = Object.entries(store.assignments).filter(([, map]) => map[serverId]).map(([pk]) => pk);
        return { server: publicServer(next), affectedAgents };
      });
    },

    async remove(id, { purgeUnusedSecrets = true } = {}) {
      const serverId = checkServerId(id);
      return mutate(({ store, secrets }) => {
        const previous = store.servers[serverId];
        if (!previous) fail(`No connector named "${serverId}"`, "not_found");
        delete store.servers[serverId];
        const detachedAgents = [];
        for (const [pk, map] of Object.entries(store.assignments)) {
          if (!map[serverId]) continue;
          delete map[serverId];
          detachedAgents.push(pk);
          if (!Object.keys(map).length) delete store.assignments[pk];
        }
        const purged = purgeUnusedSecrets ? purgeUnused(store, secrets, secretIdsOf(previous)) : [];
        return { removed: true, detachedAgents, purgedSecrets: purged.length };
      });
    },

    async assign(pubkey, serverId, { enabled = true, overrides } = {}) {
      const pk = checkPubkey(pubkey);
      const sid = checkServerId(serverId);
      const cleanOverrides = checkOverrides(overrides);
      return mutate(({ store }) => {
        if (!store.servers[sid]) fail(`No connector named "${sid}"`, "not_found");
        const map = (store.assignments[pk] ??= {});
        const next = { enabled: enabled !== false, updatedAt: nowIso(clock) };
        const keep = overrides === undefined ? map[sid]?.overrides : cleanOverrides;
        if (keep) next.overrides = keep;
        map[sid] = next;
        return { assignment: next };
      });
    },

    async unassign(pubkey, serverId) {
      const pk = checkPubkey(pubkey);
      const sid = checkServerId(serverId);
      return mutate(({ store }) => {
        const removed = Boolean(store.assignments[pk]?.[sid]);
        if (removed) delete store.assignments[pk][sid];
        if (store.assignments[pk] && !Object.keys(store.assignments[pk]).length) delete store.assignments[pk];
        return { removed };
      });
    },

    /** Drop every assignment of an agent (agent removed from the host). */
    async forgetAgent(pubkey) {
      const pk = checkPubkey(pubkey);
      return mutate(({ store }) => {
        const had = Boolean(store.assignments[pk]);
        delete store.assignments[pk];
        return { removed: had };
      });
    },

    async setSecret({ secretId, label, value }) {
      const plain = checkSecretValue(value);
      const cleanLabel = checkString(String(label ?? ""), "Label", { max: 80 }).trim();
      return mutate(({ store, secrets }) => {
        const stamp = nowIso(clock);
        let id = secretId;
        if (id) {
          if (!SECRET_ID_RE.test(String(id))) fail("Invalid secretId");
          if (!secrets.secrets[id]) fail(`No secret ${id}`, "not_found");
          secrets.secrets[id] = { ...secrets.secrets[id], label: cleanLabel, value: plain, updatedAt: stamp };
        } else {
          id = newSecretId();
          secrets.secrets[id] = { label: cleanLabel, value: plain, createdAt: stamp, updatedAt: stamp };
        }
        return { secret: secretMeta(store, secrets, id) };
      });
    },

    async removeSecret(secretId, { force = false } = {}) {
      if (!SECRET_ID_RE.test(String(secretId ?? ""))) fail("Invalid secretId");
      return mutate(({ store, secrets }) => {
        if (!secrets.secrets[secretId]) fail(`No secret ${secretId}`, "not_found");
        const users = usedBy(store, secretId);
        if (users.length && !force) fail(`Secret is still used by ${users.join(", ")}`, "in_use");
        delete secrets.secrets[secretId];
        return { removed: true };
      });
    },

    /** Plaintext secret values by id: host-internal only (resolve, probe). */
    async secretValues() {
      const secrets = await loadSecrets();
      return Object.fromEntries(Object.entries(secrets.secrets).map(([id, record]) => [id, record.value]));
    },

    async saveProbe(key, probe) {
      return withFileLock(files.cache, async () => {
        const cache = await loadCache();
        cache.probes[key] = probe;
        await writePrivateJson(files.cache, cache);
      }, lockOptions);
    },

    async dropProbes(match) {
      return withFileLock(files.cache, async () => {
        const cache = await loadCache();
        for (const key of Object.keys(cache.probes)) if (match(key, cache.probes[key])) delete cache.probes[key];
        await writePrivateJson(files.cache, cache);
      }, lockOptions);
    },
  };
}

/** Cache key for a probe: the server, or the server as one agent sees it. */
export const probeKey = (serverId, pubkey) => (pubkey ? `${serverId}@${pubkey}` : serverId);
