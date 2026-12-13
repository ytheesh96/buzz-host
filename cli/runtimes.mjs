// `buzz-host runtimes`: register any CLI that speaks ACP v1 over stdio as a
// runtime on this machine ("bring your own harness"). Definitions live in
// ~/.config/buzz-host/runtimes.json and secret values in
// ~/.config/buzz-host/runtime-secrets.json (both 0600). Only this CLI writes
// them: no Buzz RPC can add or change a command (server/runner/drivers/custom-runtimes.mjs).

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writePrivateJson } from "../server/connectors/files.mjs";
import { redact } from "../server/connectors/redact.mjs";
import { AcpProcess } from "../server/runner/drivers/acp/process.mjs";
import { targetEnv } from "../server/runner/drivers/acp/targets.mjs";
import {
  checkEnvNameForSecret,
  clearCustomRuntimeCache,
  CustomRuntimeError,
  customId,
  LIMITS,
  normalizeDefinition,
  publicView,
  readDefinitions,
  readSecrets,
  readStoreForEdit,
  resolveCommand,
  resolveCustom,
  runtimesFile,
  secretsFile,
  SLUG_RE,
} from "../server/runner/drivers/custom-runtimes.mjs";
import { readSecretFromStdin } from "./claude-token.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const RUNTIMES_USAGE = `Usage: buzz-host runtimes <command> [options]

Register a CLI that speaks ACP (Agent Client Protocol) over stdio, such as
\`opencode acp\` or \`gemini --experimental-acp\`, as a runtime for your agents.
It then appears as \`custom:<name>\` in /runtime, the composer's runtime menu,
agent Settings and orch_delegate. Only add a CLI you would run in your own
terminal: it runs as you, with your files, like Claude Code and Hermes do.

Commands:
  add <name> [options] -- <command> [args...]
                 Register (or with --replace, redefine) a runtime. <name> is
                 1-32 lowercase letters, digits or "-". The command is
                 resolved to an absolute path now (from PATH if bare).
      --title <text>          Shown in Buzz (default: <name>)
      --env NAME=VALUE        A plain (non-secret) env var for it; repeatable
      --path-prepend <dir>    Put <dir> in front of its PATH; repeatable
      --cwd folder|workspace  Start in the chat's first folder (default) or
                              always in the agent's workspace
      --default-model <id>    Model a new session starts on
      --sign-in-hint <text>   What to tell the owner when it isn't signed in
      --icon <png|jpg|webp>   Icon for the app's pickers (up to 64 KiB)
      --disabled              Register it switched off
      --replace               Replace an existing definition (keeps secrets)
  list                        Every runtime: name, title, command, state
  show <name>                 One runtime, with env names and secret names
  rm <name> [--force]         Remove it (and its secrets). Refused while an
                              agent or chat uses it, unless --force
  enable <name> | disable <name>
  secret set <name> <ENV_NAME>   Store a secret env value read from stdin
  secret rm <name> <ENV_NAME>    Remove one
  test <name>                 Start it, run the ACP handshake and open one
                              session (no prompt, no model call); print its
                              name, version, capabilities, models, sign-in

Every command takes --json. Edits apply the next time the CLI starts for an
agent: running agents restart an idle one on their own.`;

const ACP_HANDSHAKE_TIMEOUT_MS = 60_000;

function checkSlug(slug) {
  if (!slug) throw new UsageError("name the runtime (see `buzz-host runtimes list`)");
  if (!SLUG_RE.test(slug)) throw new UsageError(`"${slug}" isn't a runtime name: use 1-32 lowercase letters, digits or "-"`);
  return slug;
}

function paths(host) {
  const env = { ...host.env, HOME: host.home };
  return { env, defs: runtimesFile(env), secrets: secretsFile(env) };
}

/** `add`'s own parser: repeatable --env/--path-prepend, then `--` and the command. */
export function parseAddArgs(argv) {
  const split = argv.indexOf("--");
  const head = split >= 0 ? argv.slice(0, split) : argv;
  const command = split >= 0 ? argv.slice(split + 1) : [];
  const opts = { env: {}, pathPrepend: [] };
  const positional = [];
  const values = new Set(["title", "env", "path-prepend", "cwd", "default-model", "sign-in-hint", "icon"]);
  const flags = new Set(["disabled", "replace", "json", "help"]);
  for (let i = 0; i < head.length; i++) {
    const arg = head[i] === "-h" ? "--help" : head[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq > 0 ? eq : undefined);
    if (flags.has(name) && eq < 0) {
      opts[name] = true;
      continue;
    }
    if (!values.has(name)) throw new UsageError(`unknown option ${arg}`);
    const value = eq > 0 ? arg.slice(eq + 1) : head[++i];
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    if (name === "env") {
      const at = value.indexOf("=");
      if (at <= 0) throw new UsageError(`--env takes NAME=VALUE (got "${value}")`);
      opts.env[value.slice(0, at)] = value.slice(at + 1);
    } else if (name === "path-prepend") opts.pathPrepend.push(value);
    else opts[name] = value;
  }
  return { opts, positional, command };
}

/** Agents (meta.json runtime or backup) and chats (chat-settings.json) that use `custom:<slug>`. */
export async function runtimeUsers(host, slug) {
  const id = customId(slug);
  const users = [];
  const names = await host.fs.readdir(host.paths.agents).catch(() => []);
  for (const pubkey of names.filter((n) => /^[0-9a-f]{64}$/.test(n))) {
    const dir = path.join(host.paths.agents, pubkey);
    const meta = await host.fs.readFile(path.join(dir, "meta.json"), "utf8").then(JSON.parse).catch(() => null);
    const name = typeof meta?.name === "string" && meta.name ? meta.name : pubkey.slice(0, 8);
    if (String(meta?.runtime ?? "").toLowerCase() === id) users.push(`agent ${name} (its default runtime)`);
    const settings = await host.fs.readFile(path.join(dir, "chat-settings.json"), "utf8").then(JSON.parse).catch(() => null);
    const chats = Object.values(settings && typeof settings === "object" ? settings : {})
      .filter((entry) => String(entry?.runtime ?? "").toLowerCase() === id).length;
    if (chats) users.push(`${chats} chat${chats === 1 ? "" : "s"} of ${name}`);
  }
  return users;
}

async function readIcon(file) {
  const ext = path.extname(file).toLowerCase();
  const type = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" }[ext];
  if (!type) throw new UsageError("--icon must be a .png, .jpg or .webp file");
  const data = await fs.readFile(file);
  if (data.length * 1.34 > LIMITS.iconBytes) throw new UsageError(`--icon is too big (keep it under ${Math.floor(LIMITS.iconBytes / 1.4 / 1024)} KiB)`);
  return `data:image/${type};base64,${data.toString("base64")}`;
}

function describe(view) {
  const state = view.enabled ? (view.available ? "ready" : `unavailable: ${view.reason}`) : "disabled";
  return `${view.id.padEnd(24)} ${view.title.padEnd(16)} ${[view.command, ...view.args].join(" ")}  [${state}]`;
}

function withStatus(slug, def, env) {
  const view = publicView(slug, def, { env });
  const status = resolveCustom(slug, { env });
  return { ...view, available: status.available === true, ...(status.available ? {} : { reason: status.reason }) };
}

/**
 * No-cost ACP check: spawn, `initialize`, `session/new` in a temp folder,
 * close. Never prompts, so no model is called. Secrets are redacted from
 * anything it reports.
 */
export async function handshake(slug, { env, timeoutMs = ACP_HANDSHAKE_TIMEOUT_MS, spawnImpl } = {}) {
  const spec = resolveCustom(slug, { env });
  if (!spec.available) return { ok: false, error: spec.reason };
  const scrub = (text) => redact(String(text ?? ""), spec.secretValues);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-runtime-test-"));
  const child = new AcpProcess({
    command: spec.command,
    args: spec.args,
    env: targetEnv(env, spec.env),
    cwd,
    label: spec.title,
    initTimeoutMs: timeoutMs,
    requestTimeoutMs: timeoutMs,
    redact: scrub,
    ...(spawnImpl ? { spawnImpl } : {}),
    log: { warn() {}, debug() {}, info() {} },
  });
  const out = { ok: false, title: spec.title };
  try {
    const init = await child.start();
    out.protocolVersion = init?.protocolVersion ?? null;
    out.agentInfo = init?.agentInfo ?? null;
    out.agentCapabilities = init?.agentCapabilities ?? {};
    out.authMethods = (init?.authMethods ?? []).map((m) => ({ id: m?.id, name: m?.name, ...(m?.description ? { description: m.description } : {}) }));
    try {
      const session = await child.request("session/new", { cwd, mcpServers: [] }, { timeoutMs });
      const options = Array.isArray(session?.configOptions) ? session.configOptions : [];
      const modelOption = options.find((o) => o?.category === "model" || o?.id === "model");
      const flat = (option) => (option?.options ?? []).flatMap((v) => (Array.isArray(v?.options) ? v.options : [v])).filter((v) => typeof v?.value === "string");
      const models = modelOption
        ? flat(modelOption).map((v) => v.value)
        : (session?.models?.availableModels ?? []).map((m) => m?.modelId).filter(Boolean);
      out.models = models;
      out.currentModel = modelOption?.currentValue ?? session?.models?.currentModelId ?? "";
      out.session = true;
      out.ok = true;
    } catch (error) {
      out.error = scrub(`session/new failed: ${error.message}`);
      out.signedIn = false;
    }
  } catch (error) {
    out.error = scrub(error.message);
  } finally {
    await child.close().catch(() => {});
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  const caps = out.agentCapabilities ?? {};
  out.warnings = [];
  if (out.protocolVersion != null && out.protocolVersion !== 1) out.warnings.push(`it answered protocol ${out.protocolVersion}; buzz-host speaks ACP v1`);
  if (out.agentCapabilities && !caps.loadSession && !caps.sessionCapabilities?.resume) out.warnings.push("it can't resume sessions: after a restart a chat starts a new session (with a history note)");
  if (out.agentCapabilities && !caps.mcpCapabilities && !caps.mcp) out.warnings.push("it doesn't advertise MCP support: Buzz tools may be missing (replies are still posted)");
  return out;
}

export async function runRuntimesCommand(argv, host, io) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    io.out(RUNTIMES_USAGE);
    return command ? 0 : 2;
  }
  const { env, defs: defsFile, secrets: secretsPath } = paths(host);
  clearCustomRuntimeCache();
  const fail = (error) => {
    if (error instanceof CustomRuntimeError) throw new Error(error.message);
    throw error;
  };

  if (command === "list") {
    const { opts } = parseArgs(rest, { flags: ["json"] });
    if (opts.help) return io.out(RUNTIMES_USAGE), 0;
    const all = readDefinitions(env);
    const rows = Object.entries(all.runtimes).map(([slug, def]) => withStatus(slug, def, env));
    const invalid = Object.entries(all.invalid).map(([slug, reason]) => ({ id: customId(slug), slug, invalid: reason }));
    if (opts.json) {
      printJson(io, { runtimes: rows, invalid, ...(all.error ? { error: all.error } : {}) });
      return all.error ? 1 : 0;
    }
    if (all.error) io.err(`runtimes: ${all.error}`);
    if (!rows.length && !invalid.length) io.out("No custom runtimes. Add one with `buzz-host runtimes add <name> -- <command> [args...]`.");
    for (const row of rows) io.out(describe(row));
    for (const row of invalid) io.out(`${row.id.padEnd(24)} INVALID: ${row.invalid}`);
    return all.error ? 1 : 0;
  }

  if (command === "show") {
    const { opts, positional } = parseArgs(rest, { flags: ["json"] });
    const slug = checkSlug(positional[0]);
    const all = readDefinitions(env);
    if (all.error) throw new Error(all.error);
    const def = all.runtimes[slug];
    if (!def) throw new Error(all.invalid[slug] ? `custom:${slug} is invalid: ${all.invalid[slug]}` : `no runtime "${slug}" (see \`buzz-host runtimes list\`)`);
    const view = withStatus(slug, def, env);
    if (opts.json) printJson(io, { ...view, users: await runtimeUsers(host, slug) });
    else {
      io.out(describe(view));
      io.out(`  cwd: ${view.cwd}${view.defaultModel ? `  default model: ${view.defaultModel}` : ""}`);
      io.out(`  env: ${view.envNames.join(", ") || "(none)"}`);
      io.out(`  secrets: ${view.secretNames.join(", ") || "(none)"}`);
      if (view.signInHint) io.out(`  sign-in: ${view.signInHint}`);
      const users = await runtimeUsers(host, slug);
      io.out(`  used by: ${users.join("; ") || "nothing"}`);
    }
    return 0;
  }

  if (command === "add") {
    const { opts, positional, command: argvCommand } = parseAddArgs(rest);
    if (opts.help) return io.out(RUNTIMES_USAGE), 0;
    const slug = checkSlug(positional[0]);
    if (positional.length > 1) throw new UsageError(`unexpected argument "${positional[1]}" (put the command after --)`);
    if (!argvCommand.length) throw new UsageError("give the command after --, e.g. `buzz-host runtimes add opencode -- opencode acp`");
    const store = (() => { try { return readStoreForEdit(defsFile); } catch (error) { return fail(error); } })();
    if (Object.keys(store.runtimes).length >= LIMITS.runtimes && !Object.hasOwn(store.runtimes, slug)) throw new Error(`at most ${LIMITS.runtimes} custom runtimes`);
    if (Object.hasOwn(store.runtimes, slug) && !opts.replace) throw new Error(`"${slug}" already exists; pass --replace to redefine it`);
    let def;
    try {
      const commandPath = resolveCommand(argvCommand[0], { env, cwd: process.cwd() });
      def = normalizeDefinition(slug, {
        title: opts.title ?? slug,
        command: commandPath,
        args: argvCommand.slice(1),
        env: opts.env,
        pathPrepend: opts.pathPrepend,
        cwd: opts.cwd,
        defaultModel: opts["default-model"],
        signInHint: opts["sign-in-hint"],
        icon: opts.icon ? await readIcon(opts.icon) : undefined,
        enabled: !opts.disabled,
      }, { checkCommand: true, uid: host.uid });
    } catch (error) {
      if (error instanceof CustomRuntimeError) throw new UsageError(error.message);
      throw error;
    }
    store.runtimes[slug] = def;
    await writePrivateJson(defsFile, store);
    clearCustomRuntimeCache();
    const view = withStatus(slug, def, env);
    if (opts.json) printJson(io, view);
    else {
      io.out(`${opts.replace ? "Updated" : "Added"} ${view.id}: ${describe(view)}`);
      io.out(`Next: \`buzz-host runtimes test ${slug}\` (no prompt, no model call).`);
    }
    return 0;
  }

  if (command === "rm" || command === "enable" || command === "disable") {
    const { opts, positional } = parseArgs(rest, { flags: ["json", "force"] });
    const slug = checkSlug(positional[0]);
    const store = (() => { try { return readStoreForEdit(defsFile); } catch (error) { return fail(error); } })();
    if (!Object.hasOwn(store.runtimes, slug)) throw new Error(`no runtime "${slug}" (see \`buzz-host runtimes list\`)`);
    if (command === "rm" || command === "disable") {
      const users = await runtimeUsers(host, slug);
      if (users.length && !opts.force) {
        throw new Error(`custom:${slug} is in use (${users.join("; ")}). Move them to another runtime first, or pass --force: they then run on their agent's own runtime (or Claude Code) and /runtime says why.`);
      }
    }
    if (command === "rm") {
      delete store.runtimes[slug];
      await writePrivateJson(defsFile, store);
      const secrets = (() => { try { return readStoreForEdit(secretsPath, { secret: true }); } catch (error) { return fail(error); } })();
      if (Object.hasOwn(secrets.runtimes, slug)) {
        delete secrets.runtimes[slug];
        await writePrivateJson(secretsPath, secrets);
      }
    } else {
      store.runtimes[slug] = { ...store.runtimes[slug], enabled: command === "enable" };
      await writePrivateJson(defsFile, store);
    }
    clearCustomRuntimeCache();
    if (opts.json) printJson(io, { id: customId(slug), [command === "rm" ? "removed" : "enabled"]: command === "rm" ? true : command === "enable" });
    else io.out(command === "rm" ? `Removed custom:${slug} and its secrets.` : `custom:${slug} is ${command}d.`);
    return 0;
  }

  if (command === "secret") {
    const { opts, positional } = parseArgs(rest, { flags: ["json"] });
    const [action, rawSlug, name, extra] = positional;
    if (!["set", "rm", "list"].includes(action)) throw new UsageError("usage: buzz-host runtimes secret set|rm <name> <ENV_NAME>, or secret list <name>");
    const slug = checkSlug(rawSlug);
    if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}" (the value is read from stdin, not argv)`);
    const defs = readDefinitions(env);
    if (defs.error) throw new Error(defs.error);
    if (!defs.runtimes[slug] && !defs.invalid[slug]) throw new Error(`no runtime "${slug}" (see \`buzz-host runtimes list\`)`);
    if (action === "list") {
      const names = Object.keys(readSecrets(env).runtimes?.[slug] ?? {}).sort();
      if (opts.json) printJson(io, { id: customId(slug), secretNames: names });
      else io.out(names.join("\n") || "(no secrets)");
      return 0;
    }
    try { checkEnvNameForSecret(name); } catch (error) { throw new UsageError(error.message); }
    const store = (() => { try { return readStoreForEdit(secretsPath, { secret: true }); } catch (error) { return fail(error); } })();
    const values = { ...(store.runtimes[slug] ?? {}) };
    if (action === "set") {
      if (!Object.hasOwn(values, name) && Object.keys(values).length >= LIMITS.secrets) throw new Error(`at most ${LIMITS.secrets} secrets per runtime`);
      const raw = await (io.readSecret ?? (() => readSecretFromStdin({ prompt: `Paste the value for ${name}, then press Enter: ` })))();
      const value = String(raw ?? "").replace(/\r?\n$/, "");
      if (!value) throw new UsageError("the value is empty");
      if (Buffer.byteLength(value) > LIMITS.secretBytes || value.includes("\u0000")) throw new UsageError(`the value must be under ${LIMITS.secretBytes / 1024} KiB with no NUL bytes`);
      values[name] = value;
    } else {
      if (!Object.hasOwn(values, name)) throw new Error(`custom:${slug} has no secret ${name}`);
      delete values[name];
    }
    store.runtimes[slug] = values;
    if (!Object.keys(values).length) delete store.runtimes[slug];
    await writePrivateJson(secretsPath, store);
    clearCustomRuntimeCache();
    if (opts.json) printJson(io, { id: customId(slug), secret: name, [action === "set" ? "stored" : "removed"]: true });
    else io.out(action === "set" ? `Stored ${name} for custom:${slug} (never shown again).` : `Removed ${name} from custom:${slug}.`);
    return 0;
  }

  if (command === "test") {
    const { opts, positional } = parseArgs(rest, { flags: ["json"] });
    const slug = checkSlug(positional[0]);
    const result = await (io.handshake ?? handshake)(slug, { env });
    if (opts.json) printJson(io, { id: customId(slug), ...result });
    else {
      if (result.agentInfo) io.out(`${result.title}: ${result.agentInfo.name ?? "?"} ${result.agentInfo.version ?? ""} (ACP v${result.protocolVersion ?? "?"})`.trim());
      if (result.agentCapabilities) {
        const caps = result.agentCapabilities;
        const list = [caps.loadSession && "load session", caps.sessionCapabilities?.resume && "resume", caps.sessionCapabilities?.additionalDirectories && "extra folders", caps.mcpCapabilities && "MCP", caps.promptCapabilities?.image && "images"].filter(Boolean);
        io.out(`  can: ${list.join(", ") || "(nothing advertised)"}`);
      }
      if (result.authMethods?.length) io.out(`  sign-in: ${result.authMethods.map((m) => m.description || m.name || m.id).join("; ")}`);
      if (result.models) io.out(`  models (${result.models.length}): ${result.models.slice(0, 20).join(", ")}${result.models.length > 20 ? ", …" : ""}${result.currentModel ? `  [default ${result.currentModel}]` : ""}`);
      for (const warning of result.warnings ?? []) io.out(`  note: ${warning}`);
      io.out(result.ok ? "ok: it starts and opens a session." : `FAILED: ${result.error}`);
    }
    return result.ok ? 0 : 1;
  }

  throw new UsageError(`unknown runtimes command "${command}" (see \`buzz-host runtimes --help\`)`);
}
