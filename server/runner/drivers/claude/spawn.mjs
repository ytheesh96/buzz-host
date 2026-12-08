// `claude` launch contract: argv, environment and the `--mcp-config` entry
// for the agent's `buzz` MCP server (plus, with an MCP server list, its listed
// servers in a 0600 file). Pure but for `writeMcpConfigFile`; `session.mjs` spawns it.
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { CRON_GUARD_TOOLS, normalizeEffort, normalizeModel } from "./protocol.mjs";
import { runtimeSchedulersAllowed } from "../../../runtime-schedulers.mjs";

/** Never forwarded to an MCP server's env (argv is world-readable via /proc). */
export const MCP_SECRET_ENV = Object.freeze(new Set(["BUZZ_PRIVATE_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]));

/**
 * Set by a parent Claude Code process. A `claude` started under them (e.g. a
 * runner launched from a Claude session) would think it is a child session.
 */
export const INHERITED_CLAUDE_ENV = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_STARTUP_FAILURE_RESULTS",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
]);

/** Always set for a driven `claude` (Buzz 1.0 `claude.ts` ENV + the legacy claude shim's cron guard). */
export const CLAUDE_ENV = Object.freeze({
  CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
  CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
});

/** `[{name,value}]` or `{k:v}` → `{k:v}` without secrets. */
export function mcpEnvObject(env) {
  const entries = Array.isArray(env)
    ? env.map((entry) => [String(entry?.name ?? ""), String(entry?.value ?? "")])
    : Object.entries(env ?? {}).map(([key, value]) => [key, String(value ?? "")]);
  return Object.fromEntries(entries.filter(([key]) => key && !MCP_SECRET_ENV.has(key)));
}

/** The `--mcp-config` JSON: one stdio `buzz` server (the agent's `mcp/buzz` wrapper). */
export function mcpConfigFor(mcp) {
  const servers = (Array.isArray(mcp) ? mcp : mcp ? [mcp] : []).filter((server) => server?.command);
  if (!servers.length) return null;
  return {
    mcpServers: Object.fromEntries(servers.map((server) => [String(server.name || "buzz"), {
      type: "stdio",
      command: String(server.command),
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      env: mcpEnvObject(server.env),
    }])),
  };
}

/**
 * Write a session's `--mcp-config` to `<dir>/<sessionId>-<random>.json` (0600
 * in a 0700 dir) and return its path, so the listed servers' launch lines
 * never sit in argv (/proc/<pid>/cmdline is world-readable). Each spawn gets
 * its own file, so two handles of one session never remove each other's.
 */
export async function writeMcpConfigFile(dir, sessionId, config) {
  if (!dir || !config) return "";
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const base = String(sessionId || "session").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  const file = path.join(dir, `${base}-${randomBytes(4).toString("hex")}.json`);
  const tmp = `${file}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(config), { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return file;
}

/**
 * Feature flags drop launch options an older CLI rejects:
 * `--system-prompt-snapshot` needs ≥ 2.1.267; `--thinking-display` is version-gated too.
 */
export function cliFeatures(version = "") {
  const match = String(version).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return { systemPromptSnapshot: true, thinkingDisplay: true };
  const [major, minor, patch] = match.slice(1).map(Number);
  const atLeast = (a, b, c) => major > a || (major === a && (minor > b || (minor === b && patch >= c)));
  return { systemPromptSnapshot: atLeast(2, 1, 267), thinkingDisplay: atLeast(2, 1, 267) };
}

/**
 * argv for one session process. `--print` is what `--input-format
 * stream-json` requires (the CLI refuses it otherwise when attached to a
 * terminal); stdin stays a live channel for steering, interrupts and control
 * calls, and the process ends on stdin EOF. `--resume` XOR `--session-id`. The system prompt is not here: it goes in
 * the `initialize` control request (stdin), never argv.
 */
export function launchArgs({
  model = "",
  effort = "",
  resume = "",
  sessionId = "",
  directories = [],
  mcp = null,
  mcpConfigFile = "",
  strictMcp = false,
  disallowedTools = CRON_GUARD_TOOLS,
  permissionMode = "bypassPermissions",
  features = cliFeatures(),
  extraArgs = [],
} = {}) {
  const args = [
    "--print",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--replay-user-messages",
  ];
  if (features.systemPromptSnapshot !== false) args.push("--system-prompt-snapshot", "off");
  if (features.thinkingDisplay !== false) args.push("--thinking-display", "summarized");
  args.push("--permission-mode", permissionMode);
  const denied = [...new Set((disallowedTools ?? []).map(String).filter(Boolean))];
  if (denied.length) args.push("--disallowed-tools", denied.join(","));
  for (const folder of [...new Set((directories ?? []).filter(Boolean).map(String))]) args.push("--add-dir", folder);
  const launchModel = normalizeModel(model);
  if (launchModel) args.push("--model", launchModel);
  const launchEffort = normalizeEffort(effort);
  if (launchEffort) args.push("--effort", launchEffort);
  if (resume) args.push("--resume", String(resume));
  else if (sessionId) args.push("--session-id", String(sessionId));
  const config = mcpConfigFor(mcp);
  if (config) args.push("--mcp-config", mcpConfigFile || JSON.stringify(config));
  // An agent with an MCP server list starts only `buzz` and that list, not ~/.claude.json's servers (as upstream).
  if (config && strictMcp) args.push("--strict-mcp-config");
  args.push(...(extraArgs ?? []).map(String));
  return args;
}

/** The scheduler tools to deny: none when the owner allowed runtime schedulers (#1). */
export function disallowedToolsFor(baseEnv = process.env) {
  return runtimeSchedulersAllowed(baseEnv) ? [] : CRON_GUARD_TOOLS;
}

/**
 * The child env: the runner's own (agent identity, PATH with agent-bin first), minus parent-Claude markers, plus CLAUDE_ENV.
 * An agent whose owner allowed runtime schedulers (#1) launches without the cron guard.
 */
export function launchEnv(baseEnv = process.env, extra = {}) {
  const env = { ...baseEnv };
  for (const key of INHERITED_CLAUDE_ENV) delete env[key];
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === null || value === undefined) delete env[key];
    else env[key] = String(value);
  }
  const merged = { ...env, ...CLAUDE_ENV };
  if (runtimeSchedulersAllowed(baseEnv)) delete merged.CLAUDE_CODE_DISABLE_CRON;
  return merged;
}
