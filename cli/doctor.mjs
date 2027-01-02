// `buzz-host doctor`: is this machine ready to run buzz-host and its agents?
// Every check is read-only. Each reports ok, warn (works, but look), fail
// (something won't work) or info (optional / for your information).

import { stoppedOnPurpose } from "../server/host-stopped.mjs";
import { constants } from "node:fs";
import path from "node:path";
import { parseListenerConfig } from "../server/auth.mjs";
import { runtimeProblem } from "../server/runner/drivers/registry.mjs";
import { readClaudeKey } from "../server/runner/claude-key.mjs";
import { claudeIsOff } from "../server/runner/claude-switch.mjs";
import { readClaudeToken } from "../server/runner/claude-token.mjs";
import { readDefinitions, resolveCustom } from "../server/runner/drivers/custom-runtimes.mjs";
import {
  BROWSERS,
  CUA_VERSION,
  cuaRelease,
  defaultCuaDriver,
  DESKTOP_PROGRAMS,
  installHint,
  missingDesktopPrograms,
  packageManager,
} from "../server/desktop/requirements.mjs";
import { SANDBOX_GATEWAY, SANDBOX_NETWORK, SANDBOX_RELAY_PORT, SANDBOX_RELAY_UNIT } from "../server/sandbox/docker.mjs";
import { resolvePublicUrl } from "../server/tokens-cli.mjs";
import { GATEWAY_RESTART_COMMAND, GATEWAY_UNIT, gatewayBinaryState, gatewayBlocked } from "../server/gateway-binary.mjs";
import { readStatus, UPDATE_TIMER, updatePaths, updateSummary } from "../server/host-update.mjs";
import { listenerPorts, parseArgs, printJson } from "./host.mjs";

export const DOCTOR_USAGE = `Usage: buzz-host doctor [--json]

Check this machine: user service manager, linger, installed files, config,
buzz-host and its ports, iroh and its gateway, agent runtimes (installed + signed in),
Docker, the sandbox relay forwarder, agent desktops (Linux) and tokens. Read-only; fixes are printed, never applied.
Exits 1 when a check fails, 0 otherwise (warnings don't fail it).

Options:
  --json   Print {ok, summary, checks[]}; each check is {id, status, message, hint?}
  -h, --help`;

const MARKS = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "info" };

async function exists(fs, file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function onPath(fs, name, env) {
  for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) {
    try {
      await fs.access(path.join(dir, name), constants.X_OK);
      return path.join(dir, name);
    } catch {}
  }
  return null;
}

/** What each runtime runs and where its sign-in lives (null when it can't be checked here). */
function runtimeSpecs(host) {
  const h = host.home;
  const mac = host.platform === "darwin";
  return [
    {
      id: "claude",
      // The native runner starts the `claude` CLI itself (stream-json), on the agent's PATH.
      adapter: [
        path.join(h, ".local/bin/claude"),
        path.join(h, ".local/share/mise/shims/claude"),
        ...(host.systemBinDirs ?? []).map((dir) => path.join(dir, "claude")),
      ],
      installHint: "install Claude Code (the `claude` CLI) for this user",
      signedIn: mac ? null : [path.join(h, ".claude/.credentials.json")],
      envKeys: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      // `buzz-host claude-token set` (a long-lived `claude setup-token` token): checkable on macOS too.
      storedToken: true,
      loginHint: "run `claude` once and sign in, or store a long-lived `claude setup-token` token with `buzz-host claude-token set`",
    },
    {
      id: "hermes",
      adapter: path.join(h, ".local/bin/hermes-acp"),
      installHint: "install Hermes (hermes-agent) for this user",
      signedIn: [path.join(h, ".hermes/auth.json")],
      envKeys: [],
      loginHint: "run `hermes login`",
    },
    {
      id: "antigravity",
      adapter: [
        path.join(h, ".local/share/mise/installs/antigravity-cli/latest/agy"),
        path.join(h, ".local/share/mise/shims/agy"),
      ],
      onPath: "agy",
      installHint: "install the Antigravity CLI (agy), with mise or a package",
      signedIn: [path.join(h, ".gemini/google_accounts.json")],
      envKeys: [],
      loginHint: "run `agy` once and sign in",
    },
  ];
}

export async function runChecks(host) {
  const { fs, env, run, paths } = host;
  const checks = [];
  const add = (id, status, message, hint) => checks.push({ id, status, message, ...(hint && status !== "ok" && { hint }) });
  const sm = host.services;
  const config = await host.config();

  // --- user service manager
  if (host.platform === "linux") {
    let ok = true;
    try {
      await run("systemctl", ["--user", "show-environment"], { timeout: 15_000 });
      add("service-manager", "ok", "systemd --user is available");
    } catch (error) {
      ok = false;
      add("service-manager", "fail", `systemctl --user is not usable (${(error.stderr || error.message || "").trim().split("\n")[0]})`,
        "log in through a session with a user systemd (a desktop login or `ssh` with pam_systemd), or set XDG_RUNTIME_DIR");
    }
    if (ok) {
      let linger = "";
      try {
        linger = (await run("loginctl", ["show-user", host.user, "-p", "Linger"], { timeout: 15_000 })).stdout.trim();
      } catch {}
      if (/Linger=yes/.test(linger)) add("linger", "ok", `lingering is on for ${host.user}`);
      else add("linger", "warn", `lingering is ${linger ? "off" : "unknown"} for ${host.user}: buzz-host and its agents stop when you log out`,
        `run \`sudo loginctl enable-linger ${host.user}\` (or \`buzz-host up\`)`);
    }
  } else {
    try {
      await run("launchctl", ["print", `gui/${host.uid}`], { timeout: 15_000 });
      add("service-manager", "ok", `launchd gui/${host.uid} domain is available`);
    } catch {
      add("service-manager", "fail", `no launchd gui/${host.uid} domain: nobody is logged in to the desktop`,
        "log in to the Mac (enable automatic login on a headless Mac)");
    }
  }

  // --- installed files and config
  const installed = (await exists(fs, path.join(paths.lib, "buzz-host.mjs"))) && (await exists(fs, paths.serviceFile));
  if (installed) add("install", "ok", `buzz-host is installed in ${paths.lib}`);
  else add("install", "fail", `buzz-host is not installed (missing ${paths.lib}/buzz-host.mjs or ${paths.serviceFile})`, "run `buzz-host up`");

  if (!(await exists(fs, paths.config))) {
    add("config", "fail", `${paths.config} is missing`, "run `buzz-host up`");
  } else {
    try {
      const raw = JSON.parse(await fs.readFile(paths.config, "utf8"));
      parseListenerConfig(raw, paths.config);
      add("config", "ok", `${paths.config} is valid`);
    } catch (error) {
      add("config", "fail", error.message, `fix ${paths.config}`);
    }
  }

  // --- version and updates (never "fail": `buzz-host update` runs doctor to decide on a rollback)
  await updateChecks(host, config, add);

  // --- buzz-host and its ports
  const state = await sm.server.status();
  const ports = listenerPorts(config);
  if (state === "active") {
    add("server", "ok", `${sm.server.unit} is running`);
    const tokenOk = await host.healthy(ports.guest);
    add("port-token", tokenOk ? "ok" : "fail", tokenOk ? `token listener answers on 127.0.0.1:${ports.guest}` : `nothing answers on 127.0.0.1:${ports.guest}/health`,
      "check `buzz-host logs`; another program may hold the port (change guestPort in config.json)");
    if (ports.tailnet) {
      const ok = await host.healthy(ports.tailnet);
      add("port-tailnet", ok ? "ok" : "fail", ok ? `tailnet listener answers on 127.0.0.1:${ports.tailnet}` : `nothing answers on 127.0.0.1:${ports.tailnet}/health`, "check `buzz-host logs`");
    }
  } else if (await stoppedOnPurpose({ home: host.home, services: sm, fs })) {
    add("server", "fail", `${sm.server.unit} was stopped on purpose (\`buzz-host down\`): it doesn't start at login and gets no updates, security fixes included`, "run `buzz-host up` to start it");
  } else {
    add("server", "fail", `${sm.server.unit} is ${state}`, "run `buzz-host restart` (or `buzz-host up`), then `buzz-host logs`");
  }
  const url = resolvePublicUrl(config);
  if (/^ws:\/\/127\.0\.0\.1[:/]/.test(url)) add("public-url", "info", `connections need an SSH tunnel: no public URL is set (${url})`, "expose it (e.g. `tailscale funnel`) and run `buzz-host up --url wss://…`");
  else add("public-url", "info", `clients connect to ${url}`);

  // --- iroh
  if (config.iroh === false) add("iroh", "info", "iroh is turned off in config.json");
  else if (!(await exists(fs, path.join(paths.bin, "buzz-host-iroh")))) add("iroh", "info", "buzz-host-iroh is not installed, so there's no iroh route (the bundle ships it)");
  else {
    const addr = (await host.fs.readFile(path.join(host.runDir, "iroh-addr.json"), "utf8").catch(() => "")).trim();
    if (addr) add("iroh", "ok", "the iroh endpoint is up");
    else add("iroh", state === "active" ? "warn" : "info", "the iroh endpoint is not up yet", "give it a few seconds after start; see `buzz-host logs`");
  }

  // --- the optional iroh gateway unit (never "fail", like updates: `buzz-host update` restarts it after its own doctor run)
  const gw = await gatewayBinaryState({ platform: host.platform, run, fs, binPath: path.join(paths.bin, "buzz-host-iroh"), procRoot: host.procRoot });
  if (gw.state === "current") add("gateway", "ok", "the iroh gateway (private link) is running");
  else if (gw.state === "stale") {
    const blocked = await gatewayBlocked({ run, fs, binPath: path.join(paths.bin, "buzz-host-iroh"), pid: gw.pid, procRoot: host.procRoot });
    add(
      "gateway",
      "warn",
      `the iroh gateway (private link) still runs an old buzz-host-iroh${blocked ? `: ${blocked}` : ""}`,
      blocked
        ? "don't restart it yet: it wouldn't come back. Fix ~/.config/buzz-host/gateway/gateway.env or update buzz-host first"
        : `restart it (open connections drop for a moment): \`${GATEWAY_RESTART_COMMAND}\``,
    );
  }
  else if (gw.state === "unknown") add("gateway", "info", `the iroh gateway (private link) is running; can't tell which binary (${gw.error})`);
  else if (gw.down) add("gateway", "warn", `the iroh gateway (private link) isn't running (${gw.down})`, `see \`journalctl --user -u ${GATEWAY_UNIT}\`, then \`${GATEWAY_RESTART_COMMAND}\``);

  // --- the binary every agent needs
  if (!(await exists(fs, path.join(paths.bin, "buzz")))) add("binaries", "fail", `missing from ${paths.bin}: buzz`, "run `buzz-host up` (bundle) or `./deploy.sh` (checkout)");
  else add("binaries", "ok", "buzz is installed");

  // --- agents on a runtime hosts don't run (Codex, since 2026-12)
  for (const agent of await host.agents().catch(() => [])) {
    const problem = agent.runtime ? runtimeProblem(agent.runtime, { ...env, HOME: host.home }) : "";
    if (problem) add("agent-runtime", "warn", `${agent.name}: ${problem}`, "change its runtime in the app (Settings → Agents)");
  }

  // --- runtimes: on PATH/installed, and signed in
  let anyRuntime = false;
  for (const spec of runtimeSpecs(host)) {
    const adapters = [spec.adapter].flat();
    let found = null;
    for (const file of adapters) if (!found && (await exists(fs, file))) found = file;
    if (!found && spec.onPath) found = await onPath(fs, spec.onPath, env);
    if (!found) {
      add(`runtime-${spec.id}`, "info", `${spec.id}: not installed`, spec.installHint);
      continue;
    }
    anyRuntime = true;
    let viaEnv = spec.envKeys.find((k) => env[k]);
    if (spec.id === "claude" && (await claudeIsOff({ env: { ...env, HOME: host.home }, fs }))) {
      add("runtime-claude", "info", "claude: installed, turned off on this computer (its agents are stopped)", "turn it on in Buzz");
      continue;
    }
    if (!viaEnv && spec.storedToken && (await readClaudeKey({ env: { ...env, HOME: host.home }, fs }))) viaEnv = "API key saved from Buzz";
    if (!viaEnv && spec.storedToken && (await readClaudeToken({ env: { ...env, HOME: host.home }, fs }))) viaEnv = "buzz-host claude-token";
    let signedIn = viaEnv ? true : null;
    if (signedIn === null && spec.signedIn) {
      signedIn = false;
      for (const file of spec.signedIn) if (await exists(fs, file)) signedIn = true;
    }
    if (signedIn === true) add(`runtime-${spec.id}`, "ok", `${spec.id}: installed and signed in${viaEnv ? ` (${viaEnv})` : ""}`);
    else if (signedIn === false) add(`runtime-${spec.id}`, "warn", `${spec.id}: installed, but no sign-in found`, spec.loginHint);
    else add(`runtime-${spec.id}`, "ok", `${spec.id}: installed (sign-in not checkable on ${host.platform})`);
  }
  // --- custom runtimes (`buzz-host runtimes`): installed and usable; sign-in needs `runtimes test` (it starts the CLI)
  const customEnv = { ...env, HOME: host.home };
  const defs = readDefinitions(customEnv);
  if (defs.error) add("custom-runtimes", "fail", `custom runtimes are off: ${defs.error}`, "fix the file's permissions (chmod 600, folder 700)");
  for (const [slug, reason] of Object.entries(defs.invalid)) add(`runtime-custom:${slug}`, "fail", `custom:${slug}: invalid definition (${reason})`, `redefine it with \`buzz-host runtimes add ${slug} --replace -- …\``);
  for (const [slug, def] of Object.entries(defs.runtimes)) {
    const id = `runtime-custom:${slug}`;
    if (!def.enabled) {
      add(id, "info", `custom:${slug} (${def.title}): disabled`, `\`buzz-host runtimes enable ${slug}\``);
      continue;
    }
    const status = resolveCustom(slug, { env: customEnv });
    if (status.available) {
      anyRuntime = true;
      add(id, "ok", `custom:${slug} (${def.title}): installed (check its sign-in with \`buzz-host runtimes test ${slug}\`)`);
    } else add(id, "warn", `custom:${slug} (${def.title}): ${status.reason}`, def.signInHint || `see \`buzz-host runtimes show ${slug}\``);
  }
  if (!anyRuntime) add("runtimes", "warn", "no agent runtime is installed, so agents can't answer", "install one (see the runtime-* lines)");

  // --- optional
  const docker = await onPath(fs, "docker", env);
  add("docker", "info", docker ? "docker is on PATH (sandboxed agents available)" : "docker is not on PATH (only host agents; sandboxed agents need it)");

  // --- the sandbox relay forwarder (optional system unit): say so when it's installed but off, or leads nowhere
  if (host.platform === "linux") await relayForwarderCheck(host, add);

  // --- agent desktops (Linux): warn only when an agent has one turned on
  if (host.platform === "linux") await desktopChecks(host, add);

  // --- tokens
  try {
    const tokens = JSON.parse(await fs.readFile(paths.tokens, "utf8")).tokens ?? [];
    const live = tokens.filter((t) => !t.revokedAt);
    add("tokens", "info", `${live.length} active access token(s) (${live.filter((t) => t.role === "admin").length} admin), ${tokens.length - live.length} revoked`);
  } catch (error) {
    if (error.code === "ENOENT") add("tokens", "info", "no access tokens yet", "`buzz-host pair` makes the first one");
    else add("tokens", "warn", `can't read ${paths.tokens} (${error.message})`);
  }
  return checks;
}

const ago = (ms) => {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(min, 0)} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

/** Installed version, release vs git deploy, daily updates on/off (+ timer), last check and last update. */
export async function updateChecks(host, config, add, { now = Date.now } = {}) {
  const { fs, env, run } = host;
  const up = updatePaths(host.home, env);
  let s;
  try {
    s = await updateSummary(up, { fs, config });
  } catch (error) {
    add("version", "warn", `can't read the update state (${error.message})`);
    return;
  }
  const git = (await fs.readFile(up.gitDeploy, "utf8").catch(() => "")).trim();
  if (git) {
    add("version", "info", `deployed from a git checkout (${git}); release updates are off here`,
      "`buzz-host update --migrate-from-git` turns it into a release install that updates itself (README \"Migrating from a git checkout\")");
    return;
  }
  if (!s.managed) {
    add("version", "info", `${s.installed ? `buzz-host ${s.installed}: ` : ""}not updated from releases (${s.reason})`);
    return;
  }
  if (s.available) add("version", "info", `buzz-host ${s.installed} (release install); ${s.latest} is available`, "run `buzz-host update`");
  else add("version", "ok", `buzz-host ${s.installed} (release install${s.latest ? `, latest ${s.latest}` : ""})`);

  let timer = null;
  if (host.platform === "linux")
    timer = await run("systemctl", ["--user", "is-enabled", UPDATE_TIMER], { timeout: 15_000 }).then((r) => String(r.stdout).trim(), (e) => String(e.stdout ?? "").trim() || "missing");
  if (!s.autoUpdate) add("auto-update", "info", "daily updates are off (config autoUpdate: false)", "`buzz-host update --enable-auto` turns them on");
  else if (timer !== null && timer !== "enabled")
    add("auto-update", "warn", `daily updates are on, but ${UPDATE_TIMER} is ${timer}`, "run `buzz-host update --enable-auto` (or `buzz-host up`)");
  else add("auto-update", "ok", `daily updates are on${s.channel === "prerelease" ? " (prerelease channel)" : ""}`);

  const checked = Date.parse(s.checkedAt ?? "");
  if (!Number.isFinite(checked)) add("update-check", s.autoUpdate ? "warn" : "info", "no release check yet", "run `buzz-host update --check`");
  else {
    const age = now() - checked;
    add("update-check", s.autoUpdate && age > 3 * 24 * 3600_000 ? "warn" : "info", `last release check ${ago(age)} (${s.checkedAt})`,
      "the daily update hasn't run lately: `journalctl --user -u buzz-host-update`");
  }
  const status = await readStatus(up, { fs }).catch(() => null);
  if (s.inProgress) add("last-update", "info", `an update is running (${s.state})`);
  else if (status?.state === "rolled-back")
    add("last-update", "warn", `the last update was rolled back${status.failedVersion ? ` (${status.failedVersion})` : ""}${status.error ? `: ${status.error}` : ""}`,
      "the daily update skips that version; `buzz-host update` retries it");
  else if (status?.state === "failed") add("last-update", "warn", `the last update failed: ${status.error ?? "unknown error"}`, "see `journalctl --user -u buzz-host-update`, then `buzz-host update`");
  else if (status?.state === "done" && status.finishedAt) add("last-update", "info", `last update ${status.from ?? "?"} -> ${status.to ?? "?"} ${ago(now() - Date.parse(status.finishedAt))}`);
}

/** Do connections from a running sandboxed agent's container to the forwarder time out? Only that counts:
 * false when none runs, or when it can't be told. */
async function forwarderDropped(run) {
  const names = await run("docker", ["ps", "--filter", `network=${SANDBOX_NETWORK}`, "--filter", "name=^buzz-agent-", "--format", "{{.Names}}"], { timeout: 15_000 }).then((r) => String(r.stdout).split("\n").filter(Boolean), () => []);
  for (const name of names) {
    const code = await run("docker", ["exec", name, "timeout", "5", "bash", "-c", `: </dev/tcp/${SANDBOX_GATEWAY}/${SANDBOX_RELAY_PORT}`], { timeout: 15_000 }).then(() => 0, (e) => e.code);
    if (code === 0 || code === 124) return code === 124; // 124: `timeout` ended it
  }
  return false;
}

/** Never "fail": sandboxed agents then use the relay's public name. Nothing when it isn't installed. */
async function relayForwarderCheck({ run, answersTls, connectsToOwn }, add) {
  const ask = (verb) => run("systemctl", [verb, SANDBOX_RELAY_UNIT], { timeout: 15_000 }).then((r) => String(r.stdout).trim(), (e) => String(e.stdout ?? "").trim());
  if ((await ask("is-enabled")) !== "enabled") return;
  const state = await ask("is-active");
  if (state === "active") {
    // Its own socket listens whatever is behind it. The installer keeps the address in the service's environment.
    const env = await run("systemctl", ["show", "-p", "Environment", "--value", SANDBOX_RELAY_UNIT.replace(".socket", ".service")], { timeout: 15_000 }).then((r) => String(r.stdout), () => "");
    const [, address, port] = env.match(/\bBUZZ_SANDBOX_RELAY_UPSTREAM=\[?([0-9a-f.:]+?)\]?:(\d+)(?:\s|$)/) ?? [];
    // The filter drops this computer's own connections to the forwarder, so one that gets through means its rules are gone.
    const [answers, unfiltered, dropped] = await Promise.all([address && answersTls(address, Number(port)), connectsToOwn(SANDBOX_GATEWAY, SANDBOX_RELAY_PORT), forwarderDropped(run)]);
    if (unfiltered)
      add("sandbox-filter", "warn", "the sandbox filter's rules are gone, though its unit is active (was the whole firewall flushed?): sandboxed agents run without it",
        "run `sudo server/sandbox/install-firewall.sh` again; it also opens the relay forwarder's port again");
    if (answers && dropped)
      add("relay-forwarder", "warn", "the sandbox relay forwarder is on, but the firewall drops sandboxed agents' connections to it (was the whole firewall flushed?): they can't reach the relay",
        `run \`sudo server/sandbox/install-relay-forwarder.sh ${address.includes(":") ? `[${address}]` : address}:${port}\` again; the agents reconnect by themselves (see docs/relay-front-door.md)`);
    else if (answers) add("relay-forwarder", "ok", "the sandbox relay forwarder is on (sandboxed agents reach the relay on this computer)");
    else
      add("relay-forwarder", "warn", `the sandbox relay forwarder is on, but ${address ? `the relay's front door behind it doesn't answer (port ${port})` : "the address of the relay's front door behind it isn't known"}: sandboxed agents started since it is on can't reach the relay`,
        address
          ? "see `systemctl status buzz-relay-front-door`, run `sudo systemctl restart buzz-relay-front-door`; the agents reconnect by themselves (see docs/relay-front-door.md)"
          : "re-run `sudo server/sandbox/install-relay-forwarder.sh 127.0.0.1:<port>` with the front door's port (see docs/relay-front-door.md)");
  } else
    add("relay-forwarder", "warn", `the sandbox relay forwarder is installed but ${state || "its state is unknown"}: sandboxed agents started now use the relay's public name, and ones started while it was on can't reach the relay`,
      `see \`systemctl status ${SANDBOX_RELAY_UNIT}\`, run \`sudo systemctl start ${SANDBOX_RELAY_UNIT}\`, then restart the sandboxed agents (if it is off after every reboot, re-run \`sudo server/sandbox/install-relay-forwarder.sh 127.0.0.1:<port>\` with the same port as before; see docs/relay-front-door.md)`);
}

/** Xvnc, Xfce, a browser and cua-driver for this CPU, with the one command that installs what's missing. */
async function desktopChecks(host, add) {
  const { fs, env } = host;
  const users = (await host.agents().catch(() => [])).filter((a) => a.desktop);
  const level = users.length ? "warn" : "info";
  const who = users.length ? `${users.map((a) => a.name).join(", ")} ${users.length === 1 ? "has" : "have"} a desktop, but ` : "";
  const found = new Set();
  for (const name of [...DESKTOP_PROGRAMS.map((p) => p.cmd), ...BROWSERS, "pacman", "apt-get"])
    if (await onPath(fs, name, env)) found.add(name);
  const which = (name) => found.has(name);
  const missing = missingDesktopPrograms(which);
  if (missing.length)
    add("desktop-packages", level, `${who}agent desktops need ${missing.map((p) => p.cmd).join(", ")}, which ${missing.length === 1 ? "is" : "are"} not on PATH`,
      installHint(packageManager(which), missing));
  else add("desktop-packages", "ok", "agent desktop programs are installed (Xvnc, Xfce, a browser, bwrap)");

  const driver = env.BUZZHOST_CUA_DRIVER || defaultCuaDriver(host.home, host.arch);
  if (!cuaRelease(host.arch) && !env.BUZZHOST_CUA_DRIVER)
    add("desktop-driver", level, `${who}cua-driver ${CUA_VERSION} has no Linux build for this CPU (${host.arch})`);
  else if (await exists(fs, driver)) add("desktop-driver", "ok", `cua-driver is installed (${driver})`);
  else
    add("desktop-driver", level, `${who}cua-driver is not installed (${driver})`,
      env.BUZZHOST_CUA_DRIVER ? "install it at BUZZHOST_CUA_DRIVER, or unset it" : "run `buzz-host desktop install-driver`");
}

export async function runDoctor(argv, host, io) {
  const { opts } = parseArgs(argv, { flags: ["json"] });
  if (opts.help) {
    io.out(DOCTOR_USAGE);
    return 0;
  }
  const checks = await runChecks(host);
  const count = (status) => checks.filter((c) => c.status === status).length;
  const summary = { ok: count("ok"), warn: count("warn"), fail: count("fail"), info: count("info") };
  const ok = summary.fail === 0;
  if (opts.json) printJson(io, { ok, summary, checks });
  else {
    for (const c of checks) {
      io.out(`[${MARKS[c.status]}] ${c.message}`);
      if (c.hint && c.status !== "ok") io.out(`        -> ${c.hint}`);
    }
    io.out("");
    io.out(`${summary.ok} ok, ${summary.warn} warning(s), ${summary.fail} failure(s)`);
  }
  return ok ? 0 : 1;
}
