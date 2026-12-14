// The access-token commands behind `buzz-host tokens …` and the
// `buzz-host-tokens` compatibility shim. Deployed next to auth.mjs.
//
//   create --label Alice [--owner <64-hex>] [--max-agents 2] [--max-concurrency 2] [--runtimes hermes,claude,antigravity] [--allow-host-desktop] [--no-sandbox-desktop] [--json [--with-direct]]
//   create-admin --label "My laptop" [--owner <64-hex>] [--url wss://...]      (same as: create --role admin ...)
//   list
//   revoke <tok_...>
//   auto-pair [status|on|off|allow-host <machine pubkey>|deny-host <machine pubkey>|unblock <machine pubkey>]
//   every command takes --json and --file <tokens.json>
//
// Guest tokens (bhg_) are scoped, sandboxed friend accounts. Admin tokens (bha_)
// give full access to this host over the token listener, for the owner's own
// devices that are not on the tailnet (server-only Funnel, zrok, any wss://).

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildInviteUrl, createTokenStore, isTokenExpired } from "./auth.mjs";
import { inviteRoutes, loadMachineId, loadMachineKey, machineName as resolveMachineName, parsePubkey, readRoutes } from "./discovery.mjs";
import { encodeLinkBlob } from "./links.mjs";
import { autoPairPolicy, machineIdentity, pairBlocked } from "./pairing.mjs";
import { runDir as resolveRunDir } from "./service-manager.mjs";

export const DEFAULT_GUEST_PORT = 8467;

// Switches that never take a value: `--with-direct Alice` keeps "Alice" as
// the positional label instead of reading it as the switch's value.
const SWITCHES = new Set(["with-direct"]);

export function parseFlags(argv, { switches = SWITCHES } = {}) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (switches.has(key) || val === undefined || val.startsWith("--")) flags[key] = true;
      else {
        flags[key] = val;
        i++;
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

/**
 * The URL clients should connect to: config.publicGuestUrl when set, else the
 * local token listener (a host that has no public URL yet). buzz-host.mjs
 * also treats an absent publicGuestUrl as empty.
 */
export function resolvePublicUrl(config) {
  const value = config?.publicGuestUrl;
  if (typeof value === "string" && value.trim()) return value.trim();
  return `ws://127.0.0.1:${Number.isInteger(config?.guestPort) ? config.guestPort : DEFAULT_GUEST_PORT}`;
}

export async function readConfig(configFile) {
  try {
    const parsed = JSON.parse(await fs.readFile(configFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function defaultTokenPaths({ env = process.env, home = os.homedir() } = {}) {
  return {
    tokensFile: env.BUZZ_HOST_TOKENS_FILE || path.join(home, ".local/share/buzz-host/tokens.json"),
    configFile: env.BUZZ_HOST_CONFIG || path.join(home, ".config/buzz-host/config.json"),
    machineIdFile: env.BUZZ_HOST_MACHINE_ID_FILE || path.join(home, ".local/share/buzz-host/machine-id"),
    machineKeyFile: env.BUZZ_HOST_MACHINE_KEY_FILE || path.join(home, ".local/share/buzz-host/machine-key"),
    runDir: resolveRunDir({ env }),
  };
}

/**
 * Run one tokens command. Returns the exit code: 0 ok, 1 error, 2 usage.
 * `prog` is how the command is spelled in hints ("buzz-host tokens" or
 * "buzz-host-tokens").
 */
export async function runTokens(
  argv,
  {
    prog = "buzz-host tokens",
    env = process.env,
    home = os.homedir(),
    out = (line) => process.stdout.write(`${line}\n`),
    err = (line) => process.stderr.write(`${line}\n`),
    ...overrides
  } = {},
) {
  const [cmd, ...args] = argv;
  const { flags, rest } = parseFlags(args);
  const defaults = defaultTokenPaths({ env, home });
  const tokensFile =
    typeof flags.file === "string" && flags.file.trim() ? flags.file.trim() : (overrides.tokensFile ?? defaults.tokensFile);
  const configFile = overrides.configFile ?? defaults.configFile;
  const machineIdFile = overrides.machineIdFile ?? defaults.machineIdFile;
  const runDirPath = overrides.runDir ?? defaults.runDir;
  const store = createTokenStore({ filePath: tokensFile });
  const role =
    cmd === "create-admin"
      ? "admin"
      : cmd === "create-delegate"
        ? "delegate"
        : typeof flags.role === "string"
          ? flags.role.trim().toLowerCase()
          : "guest";
  const json = (value) => out(JSON.stringify(value, null, 2));
  const publicUrl = async () => (typeof flags.url === "string" && flags.url.trim() ? flags.url.trim() : resolvePublicUrl(await readConfig(configFile)));

  try {
    if ((cmd === "create" || cmd === "create-admin" || cmd === "create-delegate") && role !== "guest" && role !== "admin" && role !== "delegate") {
      throw new Error(`--role must be "guest", "admin", or "delegate", not "${flags.role}"`);
    }
    if ((cmd === "create" || cmd === "create-delegate") && role === "delegate") {
      const allowedRuntimes =
        typeof flags.runtimes === "string"
          ? flags.runtimes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const workspaces =
        typeof flags.workspaces === "string"
          ? flags.workspaces
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const { token, record } = await store.createDelegate({
        label: flags.label ?? rest[0],
        ownerPubkey: flags.owner,
        peerMachineId: flags["peer-machine-id"],
        agents: flags.agents ?? "all",
        allowedRuntimes,
        access: flags.access ?? "sandboxed",
        workspaces,
        maxConcurrency: flags["max-concurrency"],
        maxTaskMs: flags["max-task-ms"],
        expiresAt: flags.expires ?? flags["expires-at"],
      });
      const cfg = await readConfig(configFile);
      const machineId = await loadMachineId({ file: machineIdFile, configured: cfg.machineId });
      const name = resolveMachineName(cfg.machineName);
      const explicitUrl = typeof flags.url === "string" && flags.url.trim() ? flags.url.trim() : undefined;
      let routes = await readRoutes(runDirPath, {
        publicGuestUrl: explicitUrl ?? (typeof cfg.publicGuestUrl === "string" ? cfg.publicGuestUrl : undefined),
        publicUrl: cfg.publicUrl,
      });
      if (!routes.length) {
        routes = [{ type: "wss", url: explicitUrl || resolvePublicUrl(cfg) }];
      }
      const irohNodeId = routes.find((r) => r.type === "iroh")?.nodeId ?? null;
      const pairingBlob = encodeLinkBlob({ machineId, name, routes, irohNodeId, token });
      if (flags.json) {
        json({ token, pairingBlob, routes, machineId, name, irohNodeId, record });
      } else {
        out(`Created DELEGATE token ${record.id} for "${record.label}"`);
        out(
          `Scope: owner=${record.ownerPubkey}  access=${record.access}  agents=${record.agents === "all" ? "all" : record.agents.length}  runtimes=${record.allowedRuntimes.join(",")}  maxConcurrency=${record.maxConcurrency}  expires=${record.expiresAt}`,
        );
        if (record.workspaces.length) out(`Workspaces:              ${record.workspaces.join(", ")}`);
        out(`\nToken (shown once):      ${token}`);
        out(`Pairing blob (1-paste):  ${pairingBlob}`);
        out(`Install on peer host:    buzz-host links add '${pairingBlob}'`);
        out(`Revoke with:             ${prog} revoke ${record.id}`);
      }
    } else if ((cmd === "create" || cmd === "create-admin") && role === "admin") {
      const guestOnly = ["max-agents", "max-concurrency", "runtimes", "allow-host-desktop", "no-sandbox-desktop", "trusted"].filter((f) => f in flags);
      if (guestOnly.length) throw new Error(`Admin tokens have no guest caps; drop --${guestOnly.join(", --")}`);
      const { token, record } = await store.createAdmin({ label: flags.label ?? rest[0], ownerPubkey: flags.owner });
      const pairingUrl = buildInviteUrl(await publicUrl(), token);
      if (flags.json) {
        json({ token, pairingUrl, inviteUrl: pairingUrl, record });
      } else {
        out(`Created ADMIN token ${record.id} for "${record.label}"`);
        out("Full access to this host (all agents, desktops, guest tokens). Keep it like a password.");
        if (record.ownerPubkey) out(`Owner: ${record.ownerPubkey}`);
        out(`\nToken (shown once):      ${token}`);
        out(`1-paste pairing URL:     ${pairingUrl}`);
        out(`Revoke with:             ${prog} revoke ${record.id}`);
      }
    } else if (cmd === "create") {
      const withDirect = flags["with-direct"] === true;
      // --with-direct only changes the routes, which only --json prints.
      if (withDirect && !flags.json) throw new Error("--with-direct changes only the routes in --json output; add --json");
      // A stray positional (`--label Robin --with-direct false`) is a mistake,
      // not a switch value: refuse it rather than mint with the IPs.
      const extra = flags.label === undefined ? rest.slice(1) : rest;
      if (extra.length) throw new Error(`Unexpected argument${extra.length > 1 ? "s" : ""}: ${extra.join(" ")} (--with-direct takes no value)`);
      const allowedRuntimes =
        typeof flags.runtimes === "string"
          ? flags.runtimes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const allowHostDesktop = Boolean(flags["allow-host-desktop"] || flags.trusted);
      // A desktop in the agent's own container (on by default); nothing runs on the host as you.
      const allowSandboxDesktop = !flags["no-sandbox-desktop"];
      const { token, record } = await store.create({
        label: flags.label ?? rest[0],
        ownerPubkey: flags.owner,
        maxAgents: flags["max-agents"],
        maxConcurrency: flags["max-concurrency"],
        allowedRuntimes,
        allowHostDesktop,
        allowSandboxDesktop,
      });
      const inviteUrl = buildInviteUrl(await publicUrl(), token);
      // With an iroh address, the routes a `buzz-host-invite` should carry:
      // node id + home relay only, unless --with-direct.
      const routes = inviteRoutes(await readRoutes(runDirPath, { publicGuestUrl: await publicUrl() }), { direct: withDirect });
      const iroh = routes.some((route) => route.type === "iroh");
      if (flags.json) {
        json({ token, inviteUrl, record, ...(iroh ? { routes } : {}) });
      } else {
        out(`Created guest token ${record.id} for "${record.label}"`);
        out(
          `Limits: maxAgents=${record.maxAgents}, maxConcurrency=${record.maxConcurrency}, runtimes=${record.allowedRuntimes.join(",")}, hostDesktop=${record.allowHostDesktop ? "yes (trusted)" : "no"}, sandboxDesktop=${record.allowSandboxDesktop !== false ? "yes" : "no"}`,
        );
        if (record.ownerPubkey) out(`Bound owner: ${record.ownerPubkey}`);
        else out("Bound owner: (will bind automatically on first agent activation)");
        out(`\nToken (shown once):      ${token}`);
        out(`1-paste invite URL:      ${inviteUrl}`);
      }
    } else if (cmd === "list") {
      const tokens = await store.list();
      if (flags.json) {
        json({ tokens });
      } else if (!tokens.length) {
        out("No access tokens.");
      } else {
        for (const t of tokens) {
          const status = t.revokedAt
            ? `REVOKED (${t.revokedAt})`
            : isTokenExpired(t)
              ? `EXPIRED (${t.expiresAt})`
              : "active";
          const owner = t.ownerPubkey ? t.ownerPubkey.slice(0, 12) + "…" : t.role === "admin" ? "-" : "unbound";
          const detail =
            t.role === "admin"
              ? "full access"
              : t.role === "delegate"
                ? `access=${t.access}  maxConc=${t.maxConcurrency}  agents=${t.agents === "all" ? "all" : t.agents.length}  runtimes=${t.allowedRuntimes.join(",")}  expires=${t.expiresAt}`
                : `caps=${t.maxAgents}a/${t.maxConcurrency}c  runtimes=${t.allowedRuntimes.join(",")}${t.allowHostDesktop ? "  hostDesktop=yes" : ""}${t.allowSandboxDesktop !== false ? "  sandboxDesktop=yes" : "  sandboxDesktop=no"}`;
          out(`${t.id}  ${t.role.padEnd(5)}  ${t.label}  [${status}]  owner=${owner}  ${detail}`);
        }
      }
    } else if (cmd === "revoke") {
      const id = rest[0] || flags.id;
      const record = await store.revoke(id);
      if (flags.json) json({ record });
      else {
        out(`Revoked ${record.role} token ${record.id} (${record.label}) at ${record.revokedAt}`);
        out("buzz-host closes connections still using it within about 15 seconds.");
      }
    } else if (cmd === "auto-pair") {
      await autoPairCommand({
        sub: rest[0] || "status",
        arg: rest[1],
        store,
        configFile,
        machineKeyFile: overrides.machineKeyFile ?? defaults.machineKeyFile,
        prog,
        flags,
        out,
        json,
      });
    } else {
      err(`Usage: ${prog} <create|create-admin|create-delegate|list|revoke|auto-pair> [options]`);
      return 2;
    }
    return 0;
  } catch (error) {
    err(`Error: ${error.message}`);
    return 1;
  }
}

/** Write config.json with `autoPair` replaced (0600, atomic). */
async function writeAutoPair(configFile, autoPair) {
  let raw = {};
  try {
    raw = JSON.parse(await fs.readFile(configFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`${configFile}: ${error.message}`);
  }
  const next = { ...raw, autoPair };
  await fs.mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
  const tmp = `${configFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, configFile);
}

/**
 * `tokens auto-pair`: whether this machine accepts automatic pairing from
 * the owner's other machines (pairing.mjs), and which may get host access.
 * buzz-host reads config.json on every pairing request: no restart needed.
 */
async function autoPairCommand({ sub, arg, store, configFile, machineKeyFile, prog, flags, out, json }) {
  const cfg = await readConfig(configFile);
  const raw = cfg.autoPair && typeof cfg.autoPair === "object" ? { ...cfg.autoPair } : {};
  const hosts = new Set(autoPairPolicy(cfg).hostMachines);
  if (sub === "on" || sub === "off") {
    raw.enabled = sub === "on";
    await writeAutoPair(configFile, raw);
  } else if (sub === "allow-host" || sub === "deny-host") {
    if (!arg) throw new Error(`Usage: ${prog} auto-pair ${sub} <machine pubkey (npub or hex)>`);
    const pk = parsePubkey(arg);
    if (sub === "allow-host") hosts.add(pk);
    else hosts.delete(pk);
    raw.hostMachines = [...hosts];
    await writeAutoPair(configFile, raw);
  } else if (sub === "unblock") {
    if (!arg) throw new Error(`Usage: ${prog} auto-pair unblock <machine pubkey (npub or hex)>`);
    const n = await store.clearPairBlock(parsePubkey(arg));
    if (!flags.json) out(n ? `That machine may pair again (${n} revoked token${n === 1 ? "" : "s"} cleared).` : "That machine was not blocked.");
  } else if (sub !== "status") {
    throw new Error(`Usage: ${prog} auto-pair [status|on|off|allow-host <pubkey>|deny-host <pubkey>|unblock <pubkey>]`);
  }
  const now = await readConfig(configFile);
  const policy = autoPairPolicy(now);
  const machineKey = await loadMachineKey({ file: machineKeyFile, create: false }).catch(() => null);
  const identity = machineIdentity(now, machineKey);
  const tokens = await store.list();
  const issued = tokens.filter((t) => t.role === "delegate" && t.pairedMachinePubkey && !t.supersededBy);
  if (flags.json) {
    json({ ...policy, machinePubkey: machineKey?.pubkey ?? null, ready: !identity.error, reason: identity.error ?? null, issued });
    return;
  }
  if (sub === "unblock") return;
  out(`Automatic pairing: ${policy.enabled ? "on" : "off"}${policy.enabled && identity.error ? ` (not usable: ${identity.error})` : ""}`);
  out(`This machine's key: ${machineKey?.pubkey ?? "none yet (buzz-host makes one at start)"}`);
  out(`Host access for: ${policy.hostMachines.length ? policy.hostMachines.join(", ") : "no machine (paired machines get sandboxed access)"}`);
  out(`New tokens last ${policy.expiresDays} days; the other machine renews them.`);
  for (const t of issued) {
    const blocked = t.revokedAt && pairBlocked(tokens, t.pairedMachinePubkey) ? "  BLOCKED (revoked by hand)" : "";
    const state = t.revokedAt ? `revoked ${t.revokedAt}` : isTokenExpired(t) ? "expired" : `until ${t.expiresAt}`;
    out(`  ${t.id}  ${t.label}  access=${t.access}  machine=${t.pairedMachinePubkey.slice(0, 12)}…  ${state}${blocked}`);
  }
}
