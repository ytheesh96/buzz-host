// Claude's model catalog for buzz-host's composer picker and `models` RPC,
// read the native way: start `claude` in stream-json mode, send `initialize`
// and read `response.models` (each with its effort levels). Never prompts, so
// no transcript is written. Replaces the old probe through the legacy
// claude-agent-acp shim. The result has the shape server/catalog.mjs `probe()`
// returns, so toModels()/toModelList() and the probe cache take it as is.
import { execFile } from "node:child_process";
import { catalogModels } from "./protocol.mjs";
import { ClaudeSession } from "./session.mjs";
import { cliFeatures, launchArgs, launchEnv } from "./spawn.mjs";
import { claudeCredentials } from "../../claude-key.mjs";

function cliVersion(command, commandArgs, env) {
  return new Promise((resolve) => {
    execFile(command, [...commandArgs, "--version"], { env, timeout: 15_000 }, (error, stdout) => resolve(error ? "" : String(stdout ?? "").trim()));
  });
}

const option = (value, label) => ({ value, name: label });

/**
 * `{command, env, cwd}` → catalog probe result. `commandArgs` go before
 * the launch flags (a script run by node, in tests); `version` skips the
 * `claude --version` check.
 */
export async function probeClaudeCatalog({ command = "claude", commandArgs = [], env = process.env, cwd, version, initTimeoutMs = 60_000, spawnImpl, credentials = claudeCredentials } = {}) {
  const signIn = await credentials(env);
  const childEnv = launchEnv(env, signIn.env);
  const found = version !== undefined ? version : await cliVersion(command, commandArgs, childEnv);
  const session = new ClaudeSession({
    command,
    args: [...commandArgs, ...launchArgs({ features: cliFeatures(found), extraArgs: signIn.args })],
    cwd,
    env: childEnv,
    initTimeoutMs,
    ...(spawnImpl ? { spawnImpl } : {}),
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  try {
    await session.start();
    const models = catalogModels(session.models);
    const levels = (efforts) => ({ current: "", options: efforts.map((level) => option(level, level)) });
    const efforts = Object.fromEntries(models.map((model) => [model.id, model.efforts.length ? levels(model.efforts) : null]));
    const first = models.find((model) => model.id === "default") ?? models[0];
    return {
      model: models.length ? { id: "model", current: first.id, options: models.map((model) => option(model.id, model.label)) } : null,
      effort: first?.efforts.length ? levels(first.efforts) : null,
      available: [],
      current: first?.id ?? "",
      efforts,
      unavailable: [],
      partial: false,
    };
  } finally {
    await session.close().catch(() => {});
  }
}
