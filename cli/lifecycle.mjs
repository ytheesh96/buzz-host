// `buzz-host status | down | restart`: the server unit and every agent's unit,
// on systemd (--user) or launchd through server/service-manager.mjs.

import path from "node:path";
import { GATEWAY_RESTART_COMMAND, gatewayBinaryState } from "../server/gateway-binary.mjs";
import { loadMachineKey, readAuthorizedAgents, readIrohAddr } from "../server/discovery.mjs";
import { resolvePublicUrl } from "../server/tokens-cli.mjs";
import { listenerPorts, parseArgs, printJson } from "./host.mjs";
import { describeDiscovery, discoveryReport } from "./pair.mjs";
import { waitForHealth } from "./up.mjs";
import { forgetFailedStart, readClaudeSwitch, stoppedWithServer, wasLeftStopped } from "../server/runner/claude-switch.mjs";
import { restartAgentsWhenIdle } from "../server/agent-restart.mjs";
import { keepStopped, stoppedOnPurpose } from "../server/host-stopped.mjs";

export const STATUS_USAGE = `Usage: buzz-host status [--json]

Show whether buzz-host and each agent's unit are running, the connection URL
and this bundle's version. Exits 0 when buzz-host is running, 3 when it isn't.

Options:
  --json   Print one JSON object: {version, bundleId, platform, server, url,
           iroh, gateway, discovery, agents[]} (server.state is systemd's is-active word: active,
           activating, inactive, failed, unknown; server.stopped is true after "buzz-host down"; gateway is null unless the optional
           iroh gateway unit runs, else {state: current | stale | unknown})
  -h, --help`;

export const DOWN_USAGE = `Usage: buzz-host down [agent] [--keep-agents] [--json]

Stop buzz-host and all of its agents. They stay stopped, also after an update or
a new login, until buzz-host is started again: \`buzz-host up\` starts it and the
Claude agents that stopped with it, \`buzz-host restart --agents\` starts it and
every agent. With an agent (name, or a pubkey prefix), stop only that agent; it
starts again at the next login.

Options:
  --keep-agents   Stop only buzz-host; agents keep running
  --json          Print {server, agents[]} with each unit's state before and after
  -h, --help`;

export const RESTART_USAGE = `Usage: buzz-host restart [agent] [--agents] [--when-idle [--max-wait <min>]] [--json]

Restart buzz-host and wait for it to answer. Agents keep running. With an agent
(name, or a pubkey prefix), restart only that agent. Also starts what was stopped.

Options:
  --agents      Also restart every agent
  --when-idle   Restart only agents (every running one, or the named one), each as
                soon as it has no turn in progress; buzz-host itself is left alone.
                Stopped agents stay stopped.
  --max-wait <min>  With --when-idle: give up on an agent still mid-turn after this
                long (default 360)
  --json        Print {server, agents[]} with each unit's state before and after
                (--when-idle: agents[] rows carry result: restarted | not-running |
                unsupported | timeout | failed)
  -h, --help`;

/** Server and per-agent unit states, plus the URL/iroh facts `status` and `pair` show. */
export async function collectStatus(host) {
  const [bundle, config, agents] = await Promise.all([host.bundle(), host.config(), host.agents()]);
  const stamp = (await host.fs.readFile(host.paths.stamp, "utf8").catch(() => "")).trim();
  const ports = listenerPorts(config);
  const [state, ...states] = await Promise.all([
    host.services.server.status(),
    ...agents.map((a) => host.services.status(a.pubkey)),
  ]);
  const running = state === "active";
  const claude = await readClaudeSwitch({ env: { HOME: host.home } });
  const leftStopped = (a, i) => (a.runtime === "claude" && states[i] === "inactive" ? wasLeftStopped(claude, a.pubkey) : undefined);
  const [guestOk, tailnetOk, iroh, authorized, machineKey, gw] = await Promise.all([
    running ? host.healthy(ports.guest) : false,
    running && ports.tailnet ? host.healthy(ports.tailnet) : false,
    readIrohAddr(host.runDir),
    readAuthorizedAgents(host.paths.agents, { warn() {} }),
    loadMachineKey({ file: host.paths.machineKey, create: false }).catch(() => null),
    gatewayBinaryState({ platform: host.platform, run: host.run, fs: host.fs, binPath: path.join(host.paths.bin, "buzz-host-iroh"), procRoot: host.procRoot }),
  ]);
  const listeners = [{ role: "token", port: ports.guest, healthy: guestOk }];
  if (ports.tailnet) listeners.push({ role: "tailnet", port: ports.tailnet, healthy: tailnetOk });
  return {
    version: bundle.version,
    bundleId: stamp || null,
    platform: host.platform,
    server: { unit: host.services.server.unit, state, listeners, ...(!running && (await stoppedOnPurpose({ home: host.home, services: host.services, fs: host.fs })) ? { stopped: true } : {}) },
    iroh: iroh ? { nodeId: iroh.nodeId } : null,
    gateway: gw.state === "none" ? null : gw,
    discovery: discoveryReport(config, authorized, machineKey?.pubkey),
    config,
    agents: agents.map((a, i) => ({ pubkey: a.pubkey, name: a.name, runtime: a.runtime, runner: a.runner, unit: host.services.unit(a.pubkey), state: states[i], ...(leftStopped(a, i) === undefined ? {} : { leftStopped: leftStopped(a, i) }) })),
  };
}

export async function runStatus(argv, host, io) {
  const { opts } = parseArgs(argv, { flags: ["json"] });
  if (opts.help) {
    io.out(STATUS_USAGE);
    return 0;
  }
  const s = await collectStatus(host);
  const url = resolvePublicUrl(s.config);
  const running = s.server.state === "active";
  if (opts.json) {
    const { config, ...rest } = s;
    printJson(io, { ...rest, url });
  } else {
    io.out(`buzz-host ${s.version}${s.bundleId ? ` (${s.bundleId})` : ""} on ${s.platform}`);
    io.out(`server  ${s.server.state.padEnd(10)} ${s.server.unit}`);
    if (s.server.stopped) io.out("        stopped on purpose: it doesn't start at login and gets no updates. Start it with `buzz-host up`");
    for (const l of s.server.listeners) io.out(`        ${l.role} listener :${l.port} ${running ? (l.healthy ? "answers /health" : "NOT answering /health") : ""}`.trimEnd());
    io.out(`url     ${url}`);
    if (s.iroh) io.out(`iroh    ${s.iroh.nodeId}`);
    if (s.gateway?.state === "stale") io.out(`gateway running an old binary — restart when convenient: ${GATEWAY_RESTART_COMMAND}`);
    else if (s.gateway?.state === "current") io.out(`gateway running (pid ${s.gateway.pid})`);
    else if (s.gateway) io.out(`gateway running; can't tell which binary (${s.gateway.error})`);
    io.out(`discovery ${describeDiscovery(s.discovery)}`);
    io.out("");
    if (!s.agents.length) io.out("No agents.");
    else {
      const w = Math.max(...s.agents.map((a) => a.name.length));
      io.out(`agents (${s.agents.filter((a) => a.state === "active").length}/${s.agents.length} running)`);
      for (const a of s.agents) io.out(`  ${a.name.padEnd(w)}  ${a.state.padEnd(10)} ${a.runtime || "-"}${a.runner !== "host" ? `/${a.runner}` : ""}  ${a.pubkey.slice(0, 8)}`);
    }
  }
  return running ? 0 : 3;
}

/** Apply `action` to the server and/or agents; report each unit's state before and after. */
async function change(host, { server, agents, action }) {
  const out = { server: null, agents: [] };
  const sm = host.services;
  if (server) {
    const before = await sm.server.status();
    await sm.server[action]();
    out.server = { unit: sm.server.unit, before, after: await sm.server.status() };
  }
  for (const a of agents) {
    const before = await sm.status(a.pubkey);
    // `down` leaves units that aren't running alone; restart starts them.
    if (action === "stop" && before === "inactive") {
      out.agents.push({ pubkey: a.pubkey, name: a.name, before, after: before });
      continue;
    }
    await sm[action === "stop" ? "stop" : "restart"](a.pubkey);
    out.agents.push({ pubkey: a.pubkey, name: a.name, before, after: await sm.status(a.pubkey) });
  }
  return out;
}

function printChange(io, result, verb) {
  if (result.server) io.out(`${verb} buzz-host (${result.server.before} -> ${result.server.after})`);
  for (const a of result.agents) io.out(`${verb} ${a.name} ${a.pubkey.slice(0, 8)} (${a.before} -> ${a.after})`);
}

export async function runDown(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "keep-agents"] });
  if (opts.help) {
    io.out(DOWN_USAGE);
    return 0;
  }
  if (positional.length > 1) throw new Error("down takes at most one agent");
  let agents = [];
  let server = true;
  if (positional.length) {
    if (opts["keep-agents"]) throw new Error("--keep-agents doesn't apply when naming an agent");
    agents = [await host.findAgent(positional[0])];
    server = false;
  } else if (!opts["keep-agents"]) agents = await host.agents();
  let stays = server;
  if (server)
    await keepStopped({ home: host.home, services: host.services, agents: agents.map((a) => a.pubkey), fs: host.fs }).catch((error) => {
      stays = false; // stop them anyway
      io.err(`buzz-host may start again at the next login: ${error.stderr || error.message}`);
    });
  // Server first: nothing is left to react to the agents going away.
  const result = await change(host, { server, agents: [], action: "stop" });
  // The Claude agents that run now start with buzz-host again. One named here is stopped by hand: it doesn't.
  // Noted before they stop: a `down` that is cut short (the app ends one after a minute) mustn't leave them
  // looking stopped by hand. "failed": it refused to start, so it wasn't running either.
  try {
    const env = { HOME: host.home };
    const claude = agents.filter((a) => a.runtime === "claude" && a.activated).map((a) => a.pubkey);
    if (!server) await forgetFailedStart(claude, { env });
    else if (claude.length) {
      const states = await Promise.all(claude.map((pubkey) => host.services.status(pubkey)));
      await stoppedWithServer(claude.filter((_p, i) => states[i] !== "inactive" && states[i] !== "failed"), { env });
    }
  } catch (error) {
    io.err(`claude.json: ${error.message}`);
  }
  result.agents = (await change(host, { server: false, agents, action: "stop" })).agents;
  if (opts.json) printJson(io, result);
  else {
    printChange(io, result, "stopped");
    if (stays) io.out("It stays stopped, also after an update or a new login. Start it with `buzz-host up`.");
  }
  return 0;
}

export async function runRestart(argv, host, io, { healthTimeoutMs = 30_000, ...restartDeps } = {}) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "agents", "when-idle"], values: ["max-wait"] });
  if (opts.help) {
    io.out(RESTART_USAGE);
    return 0;
  }
  if (positional.length > 1) throw new Error("restart takes at most one agent");
  if (opts["max-wait"] !== undefined && !opts["when-idle"]) throw new Error("--max-wait only applies with --when-idle");
  if (opts["when-idle"]) {
    if (opts.agents) throw new Error("--when-idle already means agents only; drop --agents");
    const minutes = opts["max-wait"] === undefined ? undefined : Number(opts["max-wait"]);
    if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 0)) throw new Error("--max-wait must be minutes (0 or more)");
    const agents = positional.length ? [await host.findAgent(positional[0])] : (await host.agents()).filter((a) => a.activated);
    const rows = await restartAgentsWhenIdle({
      agents,
      services: host.services,
      runDir: host.runDir,
      ...(minutes !== undefined ? { maxWaitMs: minutes * 60_000 } : {}),
      ...(restartDeps.probe ? { probe: restartDeps.probe } : {}),
      ...(restartDeps.sleep ? { sleep: restartDeps.sleep } : {}),
      log: opts.json ? () => {} : (line) => io.err(line),
    });
    if (opts.json) printJson(io, { server: null, agents: rows });
    else for (const r of rows) io.out(`${r.name} ${r.pubkey.slice(0, 8)}: ${r.result}${r.error ? ` (${r.error})` : ""}`);
    return rows.some((r) => r.result === "failed" || r.result === "timeout") ? 1 : 0;
  }
  let agents = [];
  let server = true;
  if (positional.length) {
    if (opts.agents) throw new Error("--agents doesn't apply when naming an agent");
    agents = [await host.findAgent(positional[0])];
    server = false;
  } else if (opts.agents) agents = (await host.agents()).filter((a) => a.activated);
  const result = await change(host, { server, agents, action: "restart" });
  if (server) {
    const { guest } = listenerPorts(await host.config());
    await waitForHealth(guest, { fetchImpl: host.fetchImpl, timeoutMs: healthTimeoutMs });
    result.server.healthy = true;
  }
  if (opts.json) printJson(io, result);
  else printChange(io, result, "restarted");
  return 0;
}
