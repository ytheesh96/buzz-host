// Custom runtimes ("bring your own harness"): any CLI that speaks ACP v1 over
// stdio, registered by the owner at a shell on this machine with
// `buzz-host runtimes add`. Its target id is `custom:<slug>`.
//
//   ~/.config/buzz-host/runtimes.json         definitions (0600; no secret values)
//   ~/.config/buzz-host/runtime-secrets.json  secret env values per runtime (0600)
//
// Security boundary (README "Custom runtimes"):
// - Only the owner's shell adds, edits or removes a runtime: these files are
//   written by the CLI alone. No RPC writes them, so no token (admin in a
//   browser extension, guest, linked machine) can make the host run a new
//   binary. `runtimes.list` (admin RPC) returns names, titles and secret
//   *names* only.
// - A file that another user owns or could write (secrets: or read), or that
//   sits in a folder others can write, is refused: no custom runtime starts.
// - The command is an absolute path to an executable file that no other user
//   can write (nor its folder). It is spawned as argv, never through a shell.
// - Secret values reach the child only through its environment: never argv,
//   runtime.env, meta.json, `hello`, catalog answers or logs.
// - Custom runtimes run on the host runner for the owner's own agents only:
//   never in the Docker sandbox, never for guest tokens (see resolveTarget).
//
// Reads are synchronous (target resolution is) and cached on the files'
// identity (inode, size, mtime), so an edit is seen at the next read.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const CUSTOM_PREFIX = "custom:";
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
/** Slugs refused so `custom:<slug>` never reads like a built-in runtime. */
export const RESERVED_SLUGS = Object.freeze(new Set(["claude", "hermes", "antigravity", "codex", "pi", "goose", "default", "custom", "mock"]));
/** Env names a definition or secret can't set: the runner's own markers and identity, and the child's home. */
export const RESERVED_ENV = Object.freeze(new Set(["HOME", "PATH", "XDG_RUNTIME_DIR", "HERMES_ACP_SKIP_CONFIGURED_MCP", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]));
const RESERVED_ENV_PREFIX = /^(BUZZ_|BUZZHOST_|GIT_CONFIG_KEY_|GIT_CONFIG_VALUE_)/;
export const LIMITS = Object.freeze({
  runtimes: 32,
  args: 64,
  argBytes: 4096,
  env: 64,
  envValueBytes: 8192,
  secrets: 32,
  secretBytes: 16 * 1024,
  title: 48,
  hint: 300,
  model: 128,
  iconBytes: 64 * 1024,
  pathPrepend: 8,
  fileBytes: 1024 * 1024,
});
const ICON_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MODEL_RE = /^[\w.:/[\]-]{1,128}$/;

export class CustomRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = "CustomRuntimeError";
  }
}

const homeOf = (env) => env?.HOME || os.homedir();
const configDir = (env) => path.join(homeOf(env), ".config", "buzz-host");
/** `$BUZZ_HOST_RUNTIMES_FILE`, else ~/.config/buzz-host/runtimes.json. */
export const runtimesFile = (env = process.env) => env?.BUZZ_HOST_RUNTIMES_FILE || path.join(configDir(env), "runtimes.json");
/** `$BUZZ_HOST_RUNTIME_SECRETS_FILE`, else ~/.config/buzz-host/runtime-secrets.json. */
export const secretsFile = (env = process.env) => env?.BUZZ_HOST_RUNTIME_SECRETS_FILE || path.join(configDir(env), "runtime-secrets.json");

/** "custom:<slug>" → slug ("" when it isn't a well-formed custom id). */
export function customSlug(spec) {
  const text = String(spec ?? "").trim().toLowerCase();
  if (!text.startsWith(CUSTOM_PREFIX)) return "";
  const slug = text.slice(CUSTOM_PREFIX.length);
  return SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug) ? slug : "";
}
export const isCustomId = (spec) => Boolean(customSlug(spec));
export const customId = (slug) => `${CUSTOM_PREFIX}${slug}`;

function bytes(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

function checkEnvName(name, what) {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) throw new CustomRuntimeError(`${what} name "${name}" must match ${ENV_NAME_RE}`);
  if (RESERVED_ENV.has(name) || RESERVED_ENV_PREFIX.test(name)) throw new CustomRuntimeError(`${what} name "${name}" is reserved for buzz-host`);
  return name;
}

/** Throws unless `name` can hold a secret env value (same rules as plain env). */
export function checkEnvNameForSecret(name) {
  return checkEnvName(name, "The secret");
}

/** Printable single-line text, trimmed, at most `max` characters. */
function cleanText(value, what, max, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CustomRuntimeError(`${what} is required`);
    return "";
  }
  if (typeof value !== "string") throw new CustomRuntimeError(`${what} must be text`);
  const text = value.trim();
  if (!text && required) throw new CustomRuntimeError(`${what} is required`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new CustomRuntimeError(`${what} must be one line of printable text`);
  if (text.length > max) throw new CustomRuntimeError(`${what} is longer than ${max} characters`);
  return text;
}

/**
 * Why `file` (an executable) isn't safe to run, or "": it must be a regular,
 * executable file that only its owner (this user or root) can write, in
 * folders only their owner can write, all the way along its real path.
 */
export function commandProblem(file, { uid = process.getuid?.() } = {}) {
  if (!path.isAbsolute(file)) return `${file} isn't an absolute path`;
  let real;
  try { real = realpathSync(file); } catch { return `${file} doesn't exist`; }
  let stat;
  try { stat = statSync(real); } catch { return `${file} doesn't exist`; }
  if (!stat.isFile()) return `${file} isn't a file`;
  if (!(stat.mode & 0o111)) return `${file} isn't executable`;
  const trusted = (st) => uid === undefined || st.uid === uid || st.uid === 0;
  if (!trusted(stat)) return `${file} belongs to another user`;
  if (stat.mode & 0o022) return `${file} can be changed by other users (chmod go-w)`;
  // Every folder from the binary's real location up to /, and along the path as written (a symlink
  // in a folder someone else can write could be swapped): a writable one lets someone swap it.
  const seen = new Set();
  for (const start of [path.dirname(real), path.dirname(file)]) {
    for (let dir = start; !seen.has(dir); dir = path.dirname(dir)) {
      seen.add(dir);
      let st;
      try { st = statSync(dir); } catch { return `${dir} can't be read`; }
      const sticky = (st.mode & 0o1000) !== 0;
      if (!trusted(st)) return `${dir} (a folder above ${file}) belongs to another user`;
      if ((st.mode & 0o022) && !sticky) return `${dir} (a folder above ${file}) can be changed by other users`;
      if (dir === path.dirname(dir)) break;
    }
  }
  return "";
}

/** `name` resolved against PATH (absolute), or "" when not found. */
export function findOnPath(name, env = process.env) {
  for (const dir of String(env?.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && st.mode & 0o111) return candidate;
    } catch {}
  }
  return "";
}

/** The absolute path `command` names: as is when it has a slash, else from PATH. */
export function resolveCommand(command, { env = process.env, cwd = process.cwd() } = {}) {
  const text = cleanText(command, "The command", 4096, { required: true });
  if (text.includes("/")) return path.resolve(cwd, text);
  const found = findOnPath(text, env);
  if (!found) throw new CustomRuntimeError(`\`${text}\` isn't on PATH; give its full path`);
  return found;
}

/**
 * A stored definition, validated and normalized. Throws CustomRuntimeError.
 * `checkCommand`: also require the command to exist and be safe (on add; at
 * spawn time resolveCustom re-checks it).
 */
export function normalizeDefinition(slug, input, { checkCommand = false, uid } = {}) {
  if (!SLUG_RE.test(String(slug ?? "")) || RESERVED_SLUGS.has(slug)) {
    throw new CustomRuntimeError(`"${slug}" isn't a usable name: use 1-32 lowercase letters, digits or "-" (not a built-in runtime's name)`);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CustomRuntimeError(`${slug}: the definition must be an object`);
  const title = cleanText(input.title, `${slug}: the title`, LIMITS.title) || slug;
  const command = cleanText(input.command, `${slug}: the command`, 4096, { required: true });
  if (!path.isAbsolute(command)) throw new CustomRuntimeError(`${slug}: the command must be an absolute path`);
  if (checkCommand) {
    const problem = commandProblem(command, { uid });
    if (problem) throw new CustomRuntimeError(`${slug}: ${problem}`);
  }
  const rawArgs = input.args ?? [];
  if (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== "string")) throw new CustomRuntimeError(`${slug}: args must be a list of strings`);
  if (rawArgs.length > LIMITS.args) throw new CustomRuntimeError(`${slug}: at most ${LIMITS.args} args`);
  for (const arg of rawArgs) {
    if (bytes(arg) > LIMITS.argBytes) throw new CustomRuntimeError(`${slug}: an arg is longer than ${LIMITS.argBytes} bytes`);
    if (arg.includes("\u0000")) throw new CustomRuntimeError(`${slug}: an arg contains a NUL byte`);
  }
  const rawEnv = input.env ?? {};
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) throw new CustomRuntimeError(`${slug}: env must be an object`);
  const envEntries = Object.entries(rawEnv);
  if (envEntries.length > LIMITS.env) throw new CustomRuntimeError(`${slug}: at most ${LIMITS.env} env entries`);
  const childEnv = {};
  for (const [name, value] of envEntries) {
    checkEnvName(name, `${slug}: env`);
    if (typeof value !== "string") throw new CustomRuntimeError(`${slug}: env ${name} must be text`);
    if (bytes(value) > LIMITS.envValueBytes || value.includes("\u0000")) throw new CustomRuntimeError(`${slug}: env ${name} is too long or has a NUL byte`);
    childEnv[name] = value;
  }
  const rawPrepend = input.pathPrepend ?? [];
  if (!Array.isArray(rawPrepend) || rawPrepend.length > LIMITS.pathPrepend || rawPrepend.some((dir) => typeof dir !== "string" || !path.isAbsolute(dir) || dir.includes(path.delimiter))) {
    throw new CustomRuntimeError(`${slug}: pathPrepend must be a list of up to ${LIMITS.pathPrepend} absolute folders`);
  }
  const cwd = input.cwd === undefined || input.cwd === "" ? "folder" : input.cwd;
  if (cwd !== "folder" && cwd !== "workspace") throw new CustomRuntimeError(`${slug}: cwd must be "folder" or "workspace"`);
  const defaultModel = cleanText(input.defaultModel, `${slug}: defaultModel`, LIMITS.model);
  if (defaultModel && !MODEL_RE.test(defaultModel)) throw new CustomRuntimeError(`${slug}: defaultModel isn't a model id`);
  const signInHint = cleanText(input.signInHint, `${slug}: signInHint`, LIMITS.hint);
  let icon = "";
  if (input.icon !== undefined && input.icon !== "") {
    if (typeof input.icon !== "string" || bytes(input.icon) > LIMITS.iconBytes || !ICON_RE.test(input.icon)) {
      throw new CustomRuntimeError(`${slug}: icon must be a PNG, JPEG or WebP data: URL up to ${LIMITS.iconBytes / 1024} KiB`);
    }
    icon = input.icon;
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new CustomRuntimeError(`${slug}: enabled must be true or false`);
  return {
    title,
    command,
    args: [...rawArgs],
    env: childEnv,
    ...(rawPrepend.length ? { pathPrepend: [...rawPrepend] } : {}),
    cwd,
    ...(defaultModel ? { defaultModel } : {}),
    ...(signInHint ? { signInHint } : {}),
    ...(icon ? { icon } : {}),
    enabled: input.enabled !== false,
  };
}

/**
 * Read a private JSON file synchronously, refusing one another user owns or
 * can write (`secret`: or read), or one in a folder others can write.
 * `{value}` (fallback when missing), or `{error}`; `stamp` identifies the
 * file's version for caching.
 */
function readPrivateSync(file, fallback, { secret = false } = {}) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if (error.code === "ENOENT") return { value: fallback, stamp: "missing" };
    if (error.code === "ELOOP") return { error: `${path.basename(file)} is a symlink; make it a plain file`, stamp: "symlink" };
    return { error: `${path.basename(file)} can't be read (${error.code})`, stamp: `err:${error.code}` };
  }
  try {
    const stat = fstatSync(fd);
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}`;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return { error: `${path.basename(file)} belongs to another user`, stamp };
    if (stat.mode & (secret ? 0o077 : 0o022)) return { error: `${path.basename(file)} is ${secret ? "readable" : "writable"} by other users; chmod 600 it`, stamp };
    let dir;
    try { dir = statSync(path.dirname(file)); } catch { return { error: `${path.basename(file)}'s folder can't be read`, stamp }; }
    if ((uid !== undefined && dir.uid !== uid) || dir.mode & 0o022) return { error: `${path.basename(file)} is in a folder other users can change; chmod 700 it`, stamp };
    // The folders above it too (sticky ones like /tmp are fine): another user mustn't be able to swap the folder.
    for (let up = path.dirname(path.dirname(file)); ; up = path.dirname(up)) {
      let st;
      try { st = statSync(up); } catch { return { error: `${up} (a folder above ${path.basename(file)}) can't be read`, stamp }; }
      if ((uid !== undefined && st.uid !== uid && st.uid !== 0) || ((st.mode & 0o022) && !(st.mode & 0o1000))) {
        return { error: `${up} (a folder above ${path.basename(file)}) can be changed by other users`, stamp };
      }
      if (up === path.dirname(up)) break;
    }
    if (stat.size > LIMITS.fileBytes) return { error: `${path.basename(file)} is larger than ${LIMITS.fileBytes} bytes`, stamp };
    const text = readFileSync(fd, "utf8");
    try { return { value: JSON.parse(text), stamp }; }
    // Never the parser's message: it can quote the file (and its values).
    catch { return { error: `${path.basename(file)} isn't valid JSON`, stamp }; }
  } finally {
    closeSync(fd);
  }
}

const cache = new Map();
function cachedRead(file, secret, parse) {
  // The stamp is from a fresh stat each time: cheap, and an edit is seen at once.
  // The folders' owners and modes are part of it, since readPrivateSync checks
  // them too: a fixed (or loosened) folder permission is seen at once as well.
  let probe = "missing";
  try {
    const st = statSync(file);
    probe = `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
  } catch {}
  for (let up = path.dirname(file); ; up = path.dirname(up)) {
    try {
      const st = statSync(up);
      probe += `|${st.ino}:${st.uid}:${st.mode}`;
    } catch {
      probe += "|-";
    }
    if (up === path.dirname(up)) break;
  }
  const hit = cache.get(file);
  if (hit && hit.probe === probe && hit.secret === secret) return hit.result;
  const raw = readPrivateSync(file, null, { secret });
  const result = parse(raw);
  cache.set(file, { probe, secret, result });
  return result;
}

/** Test hook: forget cached reads. */
export function clearCustomRuntimeCache() {
  cache.clear();
}

/**
 * Every stored definition: `{runtimes: {slug: def}, error?, invalid: {slug: reason}}`.
 * A file that fails its safety checks yields no runtimes and an `error`.
 */
export function readDefinitions(env = process.env) {
  const file = runtimesFile(env);
  return cachedRead(file, false, (raw) => {
    if (raw.error) return { runtimes: {}, invalid: {}, error: raw.error, file };
    const data = raw.value;
    if (data === null) return { runtimes: {}, invalid: {}, file };
    if (!data || typeof data !== "object" || Array.isArray(data) || (data.runtimes && typeof data.runtimes !== "object")) {
      return { runtimes: {}, invalid: {}, error: `${path.basename(file)} isn't a runtimes file`, file };
    }
    const runtimes = {};
    const invalid = {};
    for (const [slug, def] of Object.entries(data.runtimes ?? {}).slice(0, LIMITS.runtimes)) {
      try { runtimes[slug] = normalizeDefinition(slug, def); }
      catch (error) { invalid[slug] = error.message; }
    }
    return { runtimes, invalid, file };
  });
}

/** Secret values: `{runtimes: {slug: {NAME: value}}, error?}`. Values never leave this module except into a child env. */
export function readSecrets(env = process.env) {
  const file = secretsFile(env);
  return cachedRead(file, true, (raw) => {
    if (raw.error) return { runtimes: {}, error: raw.error, file };
    const data = raw.value;
    const out = {};
    if (data && typeof data === "object" && data.runtimes && typeof data.runtimes === "object") {
      for (const [slug, values] of Object.entries(data.runtimes)) {
        if (!SLUG_RE.test(slug) || !values || typeof values !== "object") continue;
        const clean = {};
        for (const [name, value] of Object.entries(values)) {
          if (typeof value !== "string" || !ENV_NAME_RE.test(name) || RESERVED_ENV.has(name) || RESERVED_ENV_PREFIX.test(name)) continue;
          clean[name] = value;
        }
        out[slug] = clean;
      }
    }
    return { runtimes: out, file };
  });
}

/** One definition by slug (any state), or null. */
export function customDefinition(slug, env = process.env) {
  const defs = readDefinitions(env).runtimes;
  return Object.hasOwn(defs, slug) ? defs[slug] : null;
}

/** The custom runtimes the owner has enabled: `[{id, slug, title, ...def}]` sorted by title. */
export function enabledCustomRuntimes(env = process.env) {
  return Object.entries(readDefinitions(env).runtimes)
    .filter(([, def]) => def.enabled)
    .map(([slug, def]) => ({ id: customId(slug), slug, ...def }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug));
}

/** A definition as anyone may see it (CLI `list`, `runtimes.list`): no env values, no secret values. */
export function publicView(slug, def, { env = process.env, withEnv = false } = {}) {
  const secrets = readSecrets(env);
  const names = Object.keys(secrets.runtimes?.[slug] ?? {}).sort();
  return {
    id: customId(slug),
    slug,
    title: def.title,
    command: def.command,
    args: def.args,
    cwd: def.cwd,
    enabled: def.enabled,
    ...(def.defaultModel ? { defaultModel: def.defaultModel } : {}),
    ...(def.signInHint ? { signInHint: def.signInHint } : {}),
    ...(def.icon ? { icon: def.icon } : {}),
    ...(def.pathPrepend ? { pathPrepend: def.pathPrepend } : {}),
    envNames: Object.keys(def.env).sort(),
    ...(withEnv ? { env: def.env } : {}),
    secretNames: names,
  };
}

/**
 * How to start `custom:<slug>`: `{available, reason?, title, command, args,
 * env, secretValues, startsInFolder, def}`. `env` holds the child's extras
 * including secret values (only ever passed to spawn). Never throws.
 */
export function resolveCustom(slug, { env = process.env } = {}) {
  const title = customDefinition(slug, env)?.title || slug;
  const unavailable = (reason) => ({ available: false, reason, title, command: "", args: [], env: {}, secretValues: [], startsInFolder: true });
  // The Docker sandbox has none of the host's files, and custom runtimes are owner-only on the host runner.
  if (env?.BUZZ_HOST_SANDBOX === "1") return unavailable(`custom runtimes run only on the host runner, not in the Docker sandbox`);
  // The runner sets this unless its runtime.env opts in (BUZZ_HOST_CUSTOM_RUNTIMES=1: the owner's own host agents).
  if (env?.BUZZ_HOST_NO_CUSTOM_RUNTIMES === "1") {
    return unavailable(`custom runtimes are only for the host owner's own agents; one set up before them gets them after a restart`);
  }
  const defs = readDefinitions(env);
  if (defs.error) return unavailable(`custom runtimes are off: ${defs.error}`);
  if (Object.hasOwn(defs.invalid, slug)) return unavailable(`its definition is invalid: ${defs.invalid[slug]}`);
  const def = Object.hasOwn(defs.runtimes, slug) ? defs.runtimes[slug] : null;
  if (!def) return unavailable(`\`custom:${slug}\` isn't set up on ${os.hostname()} (\`buzz-host runtimes list\`)`);
  if (!def.enabled) return { ...unavailable(`${def.title} is disabled on ${os.hostname()}`), title: def.title };
  const problem = commandProblem(def.command);
  if (problem) {
    const missing = /doesn't exist$/.test(problem);
    return { ...unavailable(missing ? `${def.title} isn't installed on ${os.hostname()} (${def.command})` : `${def.title} can't start: ${problem}`), title: def.title };
  }
  // Start the file that was checked (its real path), not whatever the written path points at by then.
  let command;
  try { command = realpathSync(def.command); } catch { return { ...unavailable(`${def.title} isn't installed on ${os.hostname()} (${def.command})`), title: def.title }; }
  const secrets = readSecrets(env);
  if (secrets.error) return { ...unavailable(`its secrets can't be used: ${secrets.error}`), title: def.title };
  const values = secrets.runtimes[slug] ?? {};
  const childEnv = { ...def.env, ...values };
  if (def.pathPrepend?.length) childEnv.PATH = [...def.pathPrepend, env?.PATH ?? ""].filter(Boolean).join(path.delimiter);
  return {
    available: true,
    title: def.title,
    command,
    args: [...def.args],
    env: childEnv,
    secretValues: Object.values(values).filter((value) => value.length >= 4),
    startsInFolder: def.cwd !== "workspace",
    def,
  };
}

/** A short fingerprint of everything that changes how `custom:<slug>` starts (definition + its secrets). */
export function customFingerprint(slug, env = process.env) {
  const def = customDefinition(slug, env);
  const values = readSecrets(env).runtimes?.[slug] ?? {};
  return createHash("sha256").update(JSON.stringify([def, Object.entries(values).sort()])).digest("hex").slice(0, 16);
}

/**
 * The raw store (`runtimes.json` or, with `secret`, `runtime-secrets.json`)
 * for the CLI to edit: `{version: 1, runtimes: {...}}`. Throws when the file
 * fails its safety checks, so an edit never launders a planted file.
 */
export function readStoreForEdit(file, { secret = false } = {}) {
  const raw = readPrivateSync(file, null, { secret });
  if (raw.error) throw new CustomRuntimeError(raw.error);
  const data = raw.value;
  if (data === null) return { version: 1, runtimes: {} };
  if (!data || typeof data !== "object" || Array.isArray(data) || (data.runtimes !== undefined && (typeof data.runtimes !== "object" || Array.isArray(data.runtimes)))) {
    throw new CustomRuntimeError(`${path.basename(file)} isn't a runtimes file`);
  }
  return { ...data, version: 1, runtimes: { ...(data.runtimes ?? {}) } };
}
