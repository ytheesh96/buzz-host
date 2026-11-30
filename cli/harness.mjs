// `buzz-host harness`: inspect or switch an agent's execution harness ("acp" | "native").
// Default is "acp" (legacy buzz-acp). Switching updates meta.json (+ runtime.env
// when present) and restarts an activated agent unless --no-restart is passed.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { parseArgs, printJson, UsageError } from "./host.mjs";
import { assertNativeDriver, nativeDriverMode } from "../server/runner/drivers/registry.mjs";

const VALID_HARNESSES = new Set(["acp", "native"]);

export const HARNESS_USAGE = `Usage: buzz-host harness <list|get|set> [args] [options]

Subcommands:
  list                          Show each agent's configured harness (default: acp)
  get <agent>                   Show one agent's harness (name, pubkey, or 4+ hex prefix)
  set <agent> <acp|native>      Switch an agent's harness and restart it when activated

Options:
  --no-restart                  Write config without restarting the agent service
  --json                        Emit machine-readable JSON
  -h, --help                    Show this help`;

function normalizeHarness(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  if (!VALID_HARNESSES.has(clean)) {
    throw new UsageError(`unknown harness "${value}" (expected "acp" or "native")`);
  }
  return clean;
}

async function writePrivateAtomic(fs, filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, filePath);
}

async function syncRuntimeEnvHarness(fs, agentDir, harness, runtime, driverMode = "") {
  const envFile = path.join(agentDir, "runtime.env");
  let existing;
  try {
    existing = await fs.readFile(envFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const lines = existing
    .split("\n")
    .filter((line) => line && !line.startsWith("export BUZZ_HOST_HARNESS=") && !line.startsWith("export BUZZ_HOST_RUNTIME=") && !line.startsWith("export BUZZ_RUNNER_DRIVER="));
  if (harness === "native") {
    lines.push("export BUZZ_HOST_HARNESS='native'");
    if (runtime) lines.push(`export BUZZ_HOST_RUNTIME='${String(runtime).replaceAll("'", `'\\''`)}'`);
    if (driverMode === "mock") lines.push("export BUZZ_RUNNER_DRIVER='mock'");
  }
  await writePrivateAtomic(fs, envFile, `${lines.join("\n")}\n`);
}

export async function runHarness(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "no-restart"] });
  if (opts.help || positional.length === 0) {
    io.out(HARNESS_USAGE);
    return opts.help ? 0 : 2;
  }
  const [sub, ...rest] = positional;
  if (sub === "list") {
    if (rest.length) throw new UsageError("`harness list` takes no arguments");
    const agents = (await host.agents()).map((a) => ({
      pubkey: a.pubkey,
      name: a.name,
      runtime: a.runtime,
      harness: a.harness || "acp",
      activated: a.activated,
    }));
    if (opts.json) {
      printJson(io, { agents });
      return 0;
    }
    if (!agents.length) {
      io.out("No agents provisioned.");
      return 0;
    }
    const nameW = Math.max(5, ...agents.map((a) => a.name.length));
    const rtW = Math.max(7, ...agents.map((a) => a.runtime.length));
    for (const a of agents) {
      io.out(`${a.name.padEnd(nameW)}  ${a.runtime.padEnd(rtW)}  ${a.harness.padEnd(6)}  ${a.pubkey.slice(0, 12)}`);
    }
    return 0;
  }

  if (sub === "get") {
    if (rest.length !== 1) throw new UsageError("Usage: buzz-host harness get <agent>");
    const agent = await host.findAgent(rest[0]);
    const payload = { pubkey: agent.pubkey, name: agent.name, runtime: agent.runtime, harness: agent.harness || "acp" };
    if (opts.json) printJson(io, payload);
    else io.out(`${agent.name} (${agent.pubkey.slice(0, 8)}): ${payload.harness}`);
    return 0;
  }

  if (sub === "set") {
    if (rest.length !== 2) throw new UsageError("Usage: buzz-host harness set <agent> <acp|native>");
    const [selector, wanted] = rest;
    const harness = normalizeHarness(wanted);
    const agent = await host.findAgent(selector);
    const agentDir = path.join(host.paths.agents, agent.pubkey);
    const metaPath = path.join(agentDir, "meta.json");
    const meta = JSON.parse(await host.fs.readFile(metaPath, "utf8"));
    const previous = meta.harness === "native" ? "native" : "acp";
    const env = host.env ?? process.env;
    if (harness === "native" && previous !== "native") assertNativeDriver(meta.runtime, env, UsageError);
    const next = { ...meta, harness };
    await writePrivateAtomic(host.fs, metaPath, `${JSON.stringify(next, null, 2)}\n`);
    await syncRuntimeEnvHarness(host.fs, agentDir, harness, meta.runtime, nativeDriverMode(env));
    let restarted = false;
    if (meta.activated === true && !opts["no-restart"] && harness !== previous) {
      await host.services.restart(agent.pubkey);
      restarted = true;
    }
    const payload = { pubkey: agent.pubkey, name: agent.name, previous, harness, restarted };
    if (opts.json) printJson(io, payload);
    else io.out(`${agent.name}: harness ${previous} -> ${harness}${restarted ? " (restarted)" : ""}`);
    return 0;
  }

  throw new UsageError(`unknown harness subcommand "${sub}" (expected list, get, or set)`);
}
