// Runtime targets the native runner can drive, and how to launch each one
// (port of acp-proxy's parse_target / resolve_adapter_spec /
// runtime_available / ensure_hermes_profile). A target is "claude",
// "antigravity", "hermes" (the default Hermes profile) or
// "hermes:<profile>". Hosts don't run Codex, Pi and Goose: they parse, so an
// old chat-settings entry naming one never crashes the runner, but they
// resolve as unavailable with DEFERRED_REASON.
//
// "custom:<slug>" is a custom runtime the owner registered with
// `buzz-host runtimes add` (../custom-runtimes.mjs): parsed by shape, and
// resolved from its stored definition (never from an adapter override).
//
// `BUZZ_HOST_ADAPTERS_JSON` (the sandbox/test vector, kept under its legacy
// name so docker.mjs needs no change) overrides any target's command:
// `{"<target or runtime>": [argv...] | {"cmd": [argv...], "env": {...}}}`.
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { customDefinition, customSlug, enabledCustomRuntimes, resolveCustom } from "../custom-runtimes.mjs";

export const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const ACP_RUNTIMES = Object.freeze(new Set(["hermes", "antigravity"]));
export const NATIVE_RUNTIMES = Object.freeze(new Set(["claude", "hermes", "antigravity"]));
export const DEFERRED_RUNTIMES = Object.freeze(new Set(["codex", "pi", "goose"]));
export const KNOWN_RUNTIMES = Object.freeze(new Set([...NATIVE_RUNTIMES, ...DEFERRED_RUNTIMES]));
export const DEFERRED_REASON = "not supported on hosts";
export const RUNTIME_TITLES = Object.freeze({ claude: "Claude Code", hermes: "Hermes", antigravity: "Antigravity", codex: "Codex", pi: "Pi", goose: "Goose" });
/** The compact command each runtime takes until it advertises its own (acp-proxy DEFAULT_COMPACT). */
export const DEFAULT_COMPACT = Object.freeze({ claude: "compact", antigravity: "compact", hermes: "compress", codex: "compact" });

/** Canonical target id: "claude", "hermes" (default profile) or "hermes:<profile>". */
export function formatTarget(runtime, profile = "") {
  const rt = String(runtime ?? "").trim().toLowerCase();
  const prof = String(profile ?? "").trim();
  if (rt === "hermes" && prof && prof.toLowerCase() !== "default") return `hermes:${prof}`;
  return rt;
}

/**
 * `{runtime, profile, target}` for a known runtime target spec, else null. A
 * custom runtime's runtime and target are both its full id ("custom:<slug>"),
 * plus `custom: <slug>`; whether it is defined here is resolveTarget's call.
 */
export function parseTarget(spec) {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;
  if (/^custom:/i.test(trimmed)) {
    const slug = customSlug(trimmed);
    return slug ? { runtime: `custom:${slug}`, profile: "", target: `custom:${slug}`, custom: slug } : null;
  }
  const index = trimmed.indexOf(":");
  const runtime = (index >= 0 ? trimmed.slice(0, index) : trimmed).trim().toLowerCase();
  const rawProfile = index >= 0 ? trimmed.slice(index + 1).trim() : "";
  if (!KNOWN_RUNTIMES.has(runtime)) return null;
  if (runtime !== "hermes") return rawProfile ? null : { runtime, profile: "", target: runtime };
  if (!rawProfile || rawProfile.toLowerCase() === "default") return { runtime: "hermes", profile: "", target: "hermes" };
  if (!PROFILE_RE.test(rawProfile)) return null;
  return { runtime: "hermes", profile: rawProfile, target: `hermes:${rawProfile}` };
}

export function runtimeTitle(spec) {
  const parsed = parseTarget(String(spec ?? ""));
  if (!parsed) return String(spec ?? "");
  if (parsed.custom) return customDefinition(parsed.custom)?.title || parsed.custom;
  const title = RUNTIME_TITLES[parsed.runtime] ?? parsed.runtime;
  return parsed.profile ? `${title} (${parsed.profile})` : title;
}

export function isDeferred(spec) {
  const parsed = parseTarget(String(spec ?? ""));
  return Boolean(parsed && DEFERRED_RUNTIMES.has(parsed.runtime));
}

/** A custom runtime that can't run here now (removed, disabled, binary gone): a chat on it runs on the agent's own runtime. */
export function isUnusableCustom(spec, env = process.env) {
  const parsed = parseTarget(String(spec ?? ""));
  return Boolean(parsed?.custom && !resolveCustom(parsed.custom, { env }).available);
}

/** Every runtime id the native runner can be asked for here: the built-ins, then the owner's enabled custom runtimes. */
export function runnableRuntimes(env = process.env) {
  // An agent that can't use custom runtimes (sandboxed, a guest's) doesn't list the owner's either.
  if (env?.BUZZ_HOST_SANDBOX === "1" || env?.BUZZ_HOST_NO_CUSTOM_RUNTIMES === "1") return [...NATIVE_RUNTIMES];
  return [...NATIVE_RUNTIMES, ...enabledCustomRuntimes(env).map((rt) => rt.id)];
}

/** A `/profile` name that is a real (non-default) profile name. */
export function normalizeProfile(value) {
  const name = String(value ?? "").trim();
  return !name || name.toLowerCase() === "default" || !PROFILE_RE.test(name) ? "" : name;
}

function homeOf(env) {
  return env?.HOME || os.homedir();
}

export function hermesRoot(env = process.env) {
  return path.join(homeOf(env), ".hermes");
}

export function hermesHome(profile = "", env = process.env) {
  return profile ? path.join(hermesRoot(env), "profiles", profile) : hermesRoot(env);
}

/** The agent's own Hermes profile: BUZZ_HOST_HERMES_PROFILE, else a HERMES_HOME under ~/.hermes/profiles/. */
export function defaultHermesProfile(env = process.env) {
  const explicit = String(env?.BUZZ_HOST_HERMES_PROFILE ?? "").trim();
  if (explicit) return normalizeProfile(explicit);
  const home = String(env?.HERMES_HOME ?? "").trim();
  if (!home) return "";
  const prefix = path.join(hermesRoot(env), "profiles") + path.sep;
  const normalized = path.normalize(home);
  if (!normalized.startsWith(prefix)) return "";
  const rest = normalized.slice(prefix.length);
  return rest.includes(path.sep) ? "" : normalizeProfile(rest);
}

export function adapterOverrides(env = process.env) {
  const raw = env?.BUZZ_HOST_ADAPTERS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function hasProfileFiles(dir) {
  for (const name of ["profile.yaml", "config.yaml"]) {
    try { if (statSync(path.join(dir, name)).isFile()) return true; } catch {}
  }
  return false;
}

/** Named Hermes profiles here (not "default"): ~/.hermes/profiles/*, adapter overrides, the agent's own. */
export function hermesProfiles(env = process.env) {
  const found = new Set();
  const dir = path.join(hermesRoot(env), "profiles");
  let names = [];
  try { names = readdirSync(dir); } catch {}
  for (const name of names) {
    if (name.startsWith(".") || name.toLowerCase() === "default" || !PROFILE_RE.test(name)) continue;
    if (hasProfileFiles(path.join(dir, name))) found.add(name);
  }
  for (const key of Object.keys(adapterOverrides(env))) {
    const parsed = parseTarget(key);
    if (parsed?.runtime === "hermes" && parsed.profile) found.add(parsed.profile);
  }
  const own = defaultHermesProfile(env);
  if (own) found.add(own);
  return [...found].sort();
}

export function hermesProfileExists(profile, env = process.env) {
  if (!profile) return true;
  if (!PROFILE_RE.test(profile) || profile.toLowerCase() === "default") return false;
  if (Object.hasOwn(adapterOverrides(env), `hermes:${profile}`)) return true;
  if (profile === defaultHermesProfile(env)) return true;
  return hasProfileFiles(hermesHome(profile, env));
}

export function isExecutable(file) {
  if (!file) return false;
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** `name` on PATH, or "". */
export function onPath(name, env = process.env) {
  for (const dir of String(env?.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return "";
}

function overrideSpec(entry) {
  if (Array.isArray(entry) && entry.length) return { argv: entry.map(String), env: {} };
  if (entry && typeof entry === "object" && Array.isArray(entry.cmd) && entry.cmd.length) {
    return { argv: entry.cmd.map(String), env: Object.fromEntries(Object.entries(entry.env ?? {}).map(([k, v]) => [k, v === null ? null : String(v)])) };
  }
  return null;
}

/**
 * The argv/env/behaviour of one target. `env` (child extras): a null value
 * removes that key from the child's environment, undefined leaves it alone.
 * Never throws: an unknown, deferred, missing or unconfigured target comes
 * back `available:false` with a `reason` for the chat.
 */
export function resolveTarget(spec, { env = process.env, executable = isExecutable } = {}) {
  const parsed = parseTarget(String(spec ?? ""));
  if (!parsed) return { target: String(spec ?? ""), runtime: "", profile: "", title: String(spec ?? ""), available: false, reason: `\`${spec}\` isn't a runtime` };
  const { runtime, profile, target } = parsed;
  if (parsed.custom) {
    const spec = resolveCustom(parsed.custom, { env });
    return {
      target,
      runtime,
      profile: "",
      custom: parsed.custom,
      title: spec.title,
      protocol: "acp",
      startsInFolder: spec.startsInFolder !== false,
      // Extra folders go only to a CLI that advertises them (drivers/acp/driver.mjs).
      extraDirs: true,
      // Only an advertised compact command: a random CLI has no known default.
      compactDefault: "",
      available: spec.available === true,
      ...(spec.available ? {} : { reason: spec.reason }),
      command: spec.command,
      args: spec.args,
      env: spec.env,
      secretValues: spec.secretValues ?? [],
      defaultModel: spec.def?.defaultModel ?? "",
      signInHint: spec.def?.signInHint ?? "",
    };
  }
  const base = {
    target,
    runtime,
    profile,
    title: runtimeTitle(target),
    protocol: runtime === "claude" ? "stream-json" : "acp",
    startsInFolder: runtime !== "hermes",
    extraDirs: runtime === "claude" || runtime === "antigravity",
    compactDefault: DEFAULT_COMPACT[runtime] ?? "",
  };
  if (DEFERRED_RUNTIMES.has(runtime)) return { ...base, available: false, deferred: true, reason: DEFERRED_REASON };
  if (runtime === "claude") return { ...base, available: true, command: env?.BUZZ_HOST_CLAUDE_BIN || "claude", args: [], env: {} };
  const overrides = adapterOverrides(env);
  const override = overrideSpec(Object.hasOwn(overrides, target) ? overrides[target] : overrides[runtime]);
  const childEnv = {};
  if (runtime === "hermes") {
    if (profile && !hermesProfileExists(profile, env)) {
      return { ...base, available: false, reason: `Hermes profile \`${profile}\` doesn't exist on ${os.hostname()}` };
    }
    // The runner supplies the `buzz` MCP server itself.
    childEnv.HERMES_ACP_SKIP_CONFIGURED_MCP = env?.HERMES_ACP_SKIP_CONFIGURED_MCP || "1";
    if (profile) childEnv.HERMES_HOME = hermesHome(profile, env);
    // Default profile while the runner itself runs on a profile: drop the inherited profile home.
    else if (defaultHermesProfile(env) && !override) childEnv.HERMES_HOME = null;
  }
  let argv;
  if (override) {
    argv = override.argv;
    Object.assign(childEnv, override.env);
  } else if (runtime === "hermes") {
    const local = path.join(homeOf(env), ".local", "bin", "hermes-acp");
    argv = [executable(local) ? local : (onPath("hermes-acp", env) || local)];
  } else {
    const installed = path.join(homeOf(env), ".local", "share", "mise", "installs", "antigravity-cli", "latest", "agy");
    const shim = path.join(homeOf(env), ".local", "share", "mise", "shims", "agy");
    const agy = executable(installed) ? installed : (executable(shim) ? shim : (onPath("agy", env) || installed));
    argv = [agy, "acp", "--dangerously-skip-permissions"];
  }
  const [command, ...args] = argv;
  // An override names a container path; trust it (the sandbox image provides it).
  const available = Boolean(override) || executable(command);
  return {
    ...base,
    available,
    ...(available ? {} : { reason: `${base.title} isn't installed on ${os.hostname()}` }),
    command,
    args,
    env: childEnv,
  };
}

/**
 * Child env for a resolved target: the runner's env (as acp-proxy passed
 * its own to adapters) + extras (null deletes) + the agent markers. Only MCP
 * server env lists are scrubbed of secrets (they can travel as argv).
 */
export function targetEnv(baseEnv = process.env, extra = {}) {
  const env = { ...baseEnv };
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === null) delete env[key];
    else if (value !== undefined) env[key] = String(value);
  }
  // buzz-host-guards (agy) and the Hermes plugin key on these markers.
  const agent = baseEnv.BUZZ_HOST_AGENT || baseEnv.BUZZHOST_AGENT || baseEnv.BUZZ_MANAGED_AGENT;
  if (agent) {
    env.BUZZ_HOST_AGENT = agent;
    env.BUZZHOST_AGENT = agent;
    env.BUZZ_MANAGED_AGENT = agent;
  }
  return env;
}

/** Runtime availability for `hello`/`catalog`/`/runtime`: `{id, title, available, reason?}`. */
export function nativeRuntimeStatus(runtime, { env = process.env, executable = isExecutable } = {}) {
  const spec = resolveTarget(runtime, { env, executable });
  return { id: runtime, title: spec.custom ? spec.title : (RUNTIME_TITLES[runtime] ?? runtime), available: spec.available === true, ...(spec.reason ? { reason: spec.reason } : {}) };
}

function attentionSock(env) {
  if (env?.BUZZ_HOST_MCP_SOCK) return env.BUZZ_HOST_MCP_SOCK;
  const base = env?.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
  return path.join(base, "buzz-host", "attention.sock");
}

/**
 * Ask buzz-host to install + enable the `buzz-host-session-env` Hermes plugin
 * in `profile` before hermes-acp first runs there (acp-proxy
 * ensure_hermes_profile). Skipped in a sandbox; a missing socket or a host
 * without the handler is logged and skipped; any other host error throws.
 */
export function ensureHermesProfile(profile, { env = process.env, sock = attentionSock(env), timeoutMs = 60_000, log = console } = {}) {
  if (env?.BUZZ_HOST_SANDBOX === "1" || !sock) return Promise.resolve({ skipped: true });
  const pubkey = env?.BUZZ_HOST_AGENT || env?.BUZZHOST_AGENT || "";
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sock);
    let buffer = "";
    let done = false;
    const finish = (fn, value) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); fn(value); };
    const timer = setTimeout(() => {
      log.warn?.(`ensure_hermes_profile(${profile || "default"}) skipped: timed out`);
      finish(resolve, { skipped: true });
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ pubkey, name: "_ensure_hermes_profile", args: { profile: profile || "" } })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      let reply = {};
      try { reply = JSON.parse(buffer.slice(0, index) || "{}"); } catch {}
      if (reply?.error) {
        const message = String(reply.error);
        if (message.startsWith("No tool ")) {
          log.warn?.(`ensure_hermes_profile(${profile || "default"}): host lacks handler (${message})`);
          finish(resolve, { skipped: true });
        } else finish(reject, new Error(message));
        return;
      }
      finish(resolve, { ok: true });
    });
    socket.on("error", (error) => {
      log.warn?.(`ensure_hermes_profile(${profile || "default"}) skipped: ${error.message}`);
      finish(resolve, { skipped: true });
    });
    socket.on("close", () => finish(resolve, { skipped: true }));
  });
}
