// `buzz-host harness`: inspect or switch an agent's execution harness ("native" | "acp").
// Claude, Hermes and Antigravity run on the native runner by default; Codex
// (no native driver yet) on the legacy "acp" harness (patched buzz-acp +
// acp-proxy). "acp" on a native runtime is the rollback path, kept until the
// next release (see server/harness-migration.mjs). Switching updates
// meta.json (+ runtime.env when present) and restarts an activated agent
// unless --no-restart is passed.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { parseArgs, printJson, UsageError } from "./host.mjs";
import { assertNativeDriver, defaultHarness, isLegacyRollback, nativeDriverMode } from "../server/runner/drivers/registry.mjs";
import { legacyHarnessMissing, migrateAgents, rollbackAgents, withHarnessChoice } from "../server/harness-migration.mjs";

const VALID_HARNESSES = new Set(["acp", "native"]);

export const HARNESS_USAGE = `Usage: buzz-host harness <list|get|set|migrate|rollback> [args] [options]

Subcommands:
  list                          Show each agent's harness (default: native for
                                claude/hermes/antigravity, acp for codex)
  get <agent>                   Show one agent's harness (name, pubkey, or 4+ hex prefix)
  set <agent> <native|acp>      Switch an agent's harness and restart it when activated.
                                acp on claude/hermes/antigravity is a rollback, kept
                                until the next release
  migrate                       Move claude/hermes/antigravity agents still on acp to
                                native now (buzz-host also does this once at start)
  rollback [<agent>]            Move agents the migration moved back to acp (all of
                                them, or one)

Options:
  --dry-run                     migrate/rollback: show what would change, change nothing
  --no-restart                  Write config without restarting the agent service
  --json                        Emit machine-readable JSON
  -h, --help                    Show this help`;

function normalizeHarness(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  if (!VALID_HARNESSES.has(clean)) {
    throw new UsageError(`unknown harness "${value}" (expected "native" or "acp")`);
  }
  return clean;
}

/** meta.json's harness, else the runtime's default. */
const harnessOf = (meta) => (meta?.harness === "native" || meta?.harness === "acp" ? meta.harness : defaultHarness(meta?.runtime));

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

/** Bring runtime.env in line with a moved agent and restart it when it runs. */
async function applyMove(host, entry, harness, { restart, env }) {
  const agentDir = path.join(host.paths.agents, entry.pubkey);
  await syncRuntimeEnvHarness(host.fs, agentDir, harness, entry.runtime, nativeDriverMode(env));
  if (entry.activated && restart) {
    await host.services.restart(entry.pubkey);
    return true;
  }
  return false;
}

export async function runHarness(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "no-restart", "dry-run"] });
  if (opts.help || positional.length === 0) {
    io.out(HARNESS_USAGE);
    return opts.help ? 0 : 2;
  }
  const [sub, ...rest] = positional;
  const env = host.env ?? process.env;
  if (sub === "list") {
    if (rest.length) throw new UsageError("`harness list` takes no arguments");
    const agents = (await host.agents()).map((a) => ({
      pubkey: a.pubkey,
      name: a.name,
      runtime: a.runtime,
      harness: a.harness || defaultHarness(a.runtime),
      rolledBack: a.rolledBack === true,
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
      // On acp with no rollback record: pinned by the migration opt-out, never migrated.
      const note = !isLegacyRollback(a.runtime, a.harness) ? ""
        : `  (${a.rolledBack ? "rolled back" : "pinned to acp, not migrated"}; acp for this runtime goes away next release)`;
      io.out(`${a.name.padEnd(nameW)}  ${a.runtime.padEnd(rtW)}  ${a.harness.padEnd(6)}  ${a.pubkey.slice(0, 12)}${note}`);
    }
    return 0;
  }

  if (sub === "get") {
    if (rest.length !== 1) throw new UsageError("Usage: buzz-host harness get <agent>");
    const agent = await host.findAgent(rest[0]);
    const payload = { pubkey: agent.pubkey, name: agent.name, runtime: agent.runtime, harness: agent.harness || defaultHarness(agent.runtime) };
    if (opts.json) printJson(io, payload);
    else io.out(`${agent.name} (${agent.pubkey.slice(0, 8)}): ${payload.harness}`);
    return 0;
  }

  if (sub === "set") {
    if (rest.length !== 2) throw new UsageError("Usage: buzz-host harness set <agent> <native|acp>");
    const [selector, wanted] = rest;
    const harness = normalizeHarness(wanted);
    const agent = await host.findAgent(selector);
    const agentDir = path.join(host.paths.agents, agent.pubkey);
    const metaPath = path.join(agentDir, "meta.json");
    const meta = JSON.parse(await host.fs.readFile(metaPath, "utf8"));
    const previous = harnessOf(meta);
    if (harness === "native" && previous !== "native") assertNativeDriver(meta.runtime, env, UsageError);
    const rollback = isLegacyRollback(meta.runtime, harness);
    if (rollback && (meta.runner || "host") === "host") {
      const missing = await legacyHarnessMissing({ fs: host.fs, lib: host.paths.lib, runtime: meta.runtime });
      if (missing.length) throw new UsageError(`the legacy acp harness for ${meta.runtime} isn't installed here (missing ${missing.join(", ")})`);
    }
    const next = withHarnessChoice(meta, harness);
    await writePrivateAtomic(host.fs, metaPath, `${JSON.stringify(next, null, 2)}\n`);
    await syncRuntimeEnvHarness(host.fs, agentDir, harness, meta.runtime, nativeDriverMode(env));
    let restarted = false;
    if (meta.activated === true && !opts["no-restart"] && harness !== previous) {
      await host.services.restart(agent.pubkey);
      restarted = true;
    }
    const payload = { pubkey: agent.pubkey, name: agent.name, previous, harness, restarted, ...(rollback ? { rollback: true } : {}) };
    if (opts.json) printJson(io, payload);
    else {
      io.out(`${agent.name}: harness ${previous} -> ${harness}${restarted ? " (restarted)" : ""}`);
      if (rollback) io.out(`note: acp on ${meta.runtime} is a rollback; it goes away in the next buzz-host release`);
    }
    return 0;
  }

  if (sub === "migrate" || sub === "rollback") {
    const dryRun = Boolean(opts["dry-run"]);
    const restart = !opts["no-restart"] && !dryRun;
    let rows;
    if (sub === "migrate") {
      if (rest.length) throw new UsageError("`harness migrate` takes no arguments");
      rows = await migrateAgents({ fs: host.fs, dataDir: host.paths.agents, dryRun });
    } else {
      if (rest.length > 1) throw new UsageError("Usage: buzz-host harness rollback [<agent>]");
      const pubkeys = rest.length ? [(await host.findAgent(rest[0])).pubkey] : null;
      if (!dryRun) {
        const candidates = pubkeys ?? (await rollbackAgents({ fs: host.fs, dataDir: host.paths.agents, dryRun: true })).map((r) => r.pubkey);
        const metas = await Promise.all(candidates.map(async (pk) => JSON.parse(await host.fs.readFile(path.join(host.paths.agents, pk, "meta.json"), "utf8"))));
        for (const meta of metas) {
          if ((meta.runner || "host") !== "host") continue;
          const missing = await legacyHarnessMissing({ fs: host.fs, lib: host.paths.lib, runtime: meta.runtime });
          if (missing.length) throw new UsageError(`the legacy acp harness for ${meta.runtime} isn't installed here (missing ${missing.join(", ")}); nothing was rolled back`);
        }
      }
      rows = await rollbackAgents({ fs: host.fs, dataDir: host.paths.agents, pubkeys, dryRun });
    }
    const to = sub === "migrate" ? "native" : "acp";
    const out = [];
    for (const row of rows) {
      const restarted = dryRun ? false : await applyMove(host, row, to, { restart, env });
      out.push({ pubkey: row.pubkey, name: row.name, runtime: row.runtime, from: row.from, harness: to, restarted, sandboxed: row.sandboxed });
    }
    if (opts.json) {
      printJson(io, { [sub === "migrate" ? "migrated" : "rolledBack"]: out, dryRun });
      return 0;
    }
    if (!out.length) {
      io.out(sub === "migrate" ? "No agents to migrate." : "No migrated agents to roll back.");
      return 0;
    }
    for (const row of out) {
      io.out(`${row.name} (${row.pubkey.slice(0, 8)}, ${row.runtime}): ${row.from} -> ${row.harness}${dryRun ? " (dry run)" : row.restarted ? " (restarted)" : ""}`);
    }
    if (!dryRun && out.some((row) => row.sandboxed)) io.out("Sandboxed agents pick the change up when buzz-host rewrites their container env: run `systemctl --user restart buzz-host`.");
    return 0;
  }

  throw new UsageError(`unknown harness subcommand "${sub}" (expected list, get, set, migrate or rollback)`);
}
