// status, down, restart, pair, tokens, logs and doctor against a temporary
// HOME with fake systemctl/journalctl/launchctl/loginctl/qrencode.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTokenStore } from "../server/auth.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "../server/noble.mjs";
import { runClaudeToken } from "./claude-token.mjs";
import { runDoctor } from "./doctor.mjs";
import { createHost, parseArgs, UsageError } from "./host.mjs";
import { readClaudeSwitch, writeClaudeSwitch } from "../server/runner/claude-switch.mjs";
import { runDown, runRestart, runStatus } from "./lifecycle.mjs";
import { runLogs } from "./logs.mjs";
import { COMMANDS, usage } from "./main.mjs";
import { buildPairDeepLink, runPair } from "./pair.mjs";
import { runTokensCommand } from "./tokens.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realRun = promisify(execFile);
const hex = () => randomBytes(32).toString("hex");
const keypair = () => {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
};
const HEALTH_PORTS = (state) => state.health ?? new Set([8467]);

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A temporary HOME with `agents`, a config and fake service tools.
 * `state.units` maps a unit name (systemd) or launchd label to its state.
 */
async function setup(t, { platform = "linux", config = { port: 8457, guestPort: 8467, publicGuestUrl: "" }, agents = ["Alice:claude", "Bob:hermes"], units = {}, extra = {} } = {}) {
  const home = await tmp(t);
  const state = { units: { ...units }, calls: [], health: new Set([8467]), linger: "yes", ...extra };
  if (config) {
    await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
    await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify(config));
  }
  const keys = [];
  for (const spec of agents) {
    const [name, runtime] = spec.split(":");
    const pubkey = hex();
    keys.push({ name, pubkey });
    const dir = path.join(home, ".local/share/buzz-host/agents", pubkey);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ pubkey, name, runtime, runner: "host", activated: true }));
  }
  const unitName = (pubkey) => (platform === "linux" ? `buzz-agent@${pubkey}.service` : `com.buzz-host.agent.${pubkey}`);
  const serverUnit = platform === "linux" ? "buzz-host.service" : "com.buzz-host.server";
  const run = async (cmd, args, options = {}) => {
    state.calls.push([cmd, ...args]);
    if (cmd === "systemctl") {
      // System units (no --user): the sandbox relay forwarder, not installed unless a test says so.
      if (args[0] === "show" && args.at(-1) === "buzz-sandbox-relay.service") return { stdout: state.system.show ?? "\n" };
      if (args[0] !== "--user") {
        const s = state.system?.[args[0]] ?? (args[0] === "is-enabled" ? "not-found" : "inactive");
        if (s === "enabled" || s === "active") return { stdout: `${s}\n` };
        throw Object.assign(new Error(s), { stdout: `${s}\n`, code: 3 });
      }
      const [, sub, unit] = args;
      if (sub === "show-environment") return { stdout: "PATH=/usr/bin\n" };
      if (sub === "show" && unit === "buzz-host-iroh-gateway.service") return { stdout: state.gatewayShow ?? "MainPID=0\nActiveState=inactive\n" };
      if (sub === "is-active") {
        const s = state.units[unit] ?? "inactive";
        if (s === "active") return { stdout: "active\n" };
        throw Object.assign(new Error(s), { stdout: `${s}\n`, code: 3 });
      }
      if (sub === "is-enabled") {
        const s = state.enabled?.[unit] ?? "enabled";
        if (s === "enabled") return { stdout: "enabled\n" };
        throw Object.assign(new Error(s), { stdout: `${s}\n`, code: 1 });
      }
      if (sub === "stop") state.units[unit] = "inactive";
      if (sub === "restart" || sub === "start") state.units[unit] = "active";
      return { stdout: "" };
    }
    if (cmd === "launchctl") {
      const [sub, target] = args;
      const label = target?.split("/").pop();
      if (sub === "print") {
        if (target === `gui/${process.getuid()}`) return { stdout: "" };
        const s = state.units[label];
        if (!s) throw Object.assign(new Error("Could not find service"), { code: 113 });
        return { stdout: `state = ${s === "active" ? "running" : "waiting"}\n` };
      }
      if (sub === "bootout") delete state.units[label];
      if (sub === "bootstrap") state.units[path.basename(args[2], ".plist")] = "active";
      if (sub === "kickstart") state.units[label] = "active";
      return { stdout: "" };
    }
    if (cmd === "docker" && args[0] === "ps") return { stdout: Object.keys(state.boxes ?? {}).map((name) => `${name}\n`).join("") };
    if (cmd === "docker" && args[0] === "exec") {
      const code = state.boxes[args[1]];
      if (code) throw Object.assign(new Error("exec"), { code });
      return { stdout: "" };
    }
    if (cmd === "journalctl") return { stdout: `line one for ${args[args.indexOf("-u") + 1]}\nline two\n` };
    if (cmd === "loginctl") return { stdout: `Linger=${state.linger}\n` };
    if (cmd === "qrencode") {
      if (state.noQr) throw Object.assign(new Error("spawn qrencode ENOENT"), { code: "ENOENT" });
      return { stdout: `QR[${args.at(-1)}]\n` };
    }
    throw new Error(`unexpected command ${cmd}`);
  };
  const fetchImpl = async (url) => {
    const port = Number(new URL(url).port);
    if (!HEALTH_PORTS(state).has(port)) throw new Error("ECONNREFUSED");
    return { ok: true, status: 200 };
  };
  const host = createHost({
    root: REPO,
    platform,
    home,
    uid: process.getuid(),
    user: "tester",
    hostname: "box.local",
    env: { PATH: path.join(home, "bin"), HOME: home, XDG_RUNTIME_DIR: path.join(home, "run") },
    // Never the real /usr/bin etc.: doctor must not see this machine's installed runtimes.
    systemBinDirs: [path.join(home, "sys/bin")],
    procRoot: path.join(home, "proc"),
    run,
    fetchImpl,
  });
  // Never this machine's own forwarder.
  host.connectsToOwn = async (...to) => { state.calls.push(["connectsToOwn", ...to]); return state.unfiltered === true; };
  const io = { lines: [], errs: [], out: (s = "") => io.lines.push(s), err: (s = "") => io.errs.push(s) };
  io.text = () => io.lines.join("\n");
  io.json = () => JSON.parse(io.text());
  return { home, host, io, state, keys, unitName, serverUnit };
}

const callsTo = (state, cmd, sub) => state.calls.filter((c) => c[0] === cmd && (!sub || c[2] === sub || c[1] === sub));

// ---------- argument parsing and the command table ----------

test("parseArgs: flags, values, short options and mistakes", () => {
  assert.deepEqual(parseArgs(["a", "--json", "-n", "5"], { flags: ["json"], values: ["lines"], short: { n: "lines" } }), {
    opts: { json: true, lines: "5" },
    positional: ["a"],
  });
  assert.equal(parseArgs(["-h"]).opts.help, true);
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(() => parseArgs(["-x"]), /unknown option -x/);
  assert.throws(() => parseArgs(["--lines"], { values: ["lines"] }), /needs a value/);
});

test("the command table lists every management subcommand", () => {
  for (const name of ["up", "down", "restart", "status", "pair", "tokens", "links", "logs", "desktop", "doctor", "claude-token", "version"]) {
    assert.ok(COMMANDS[name], name);
    assert.match(usage(), new RegExp(`^ {2}${name} {2}`, "m"));
  }
});

test("every management subcommand has --help", async (t) => {
  const { host, io } = await setup(t);
  for (const name of ["down", "restart", "status", "pair", "tokens", "links", "logs", "desktop", "doctor", "claude-token"]) {
    io.lines.length = 0;
    assert.equal(await COMMANDS[name].run(["--help"], { host, io }), 0, name);
    assert.match(io.text(), new RegExp(`Usage: buzz-host ${name}`), name);
  }
});

// ---------- status ----------

test("status (systemd): server and agent states, version, url, exit 0 when running", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  assert.equal(await runStatus([], host, io), 0);
  const text = io.text();
  assert.match(text, /^buzz-host dev on linux/);
  assert.match(text, /server {2}active +buzz-host\.service/);
  assert.match(text, /token listener :8467 answers \/health/);
  assert.match(text, /url {5}ws:\/\/127\.0\.0\.1:8467/);
  assert.match(text, /agents \(1\/2 running\)/);
  assert.match(text, /Alice +active +claude/);
  assert.match(text, /Bob +inactive +hermes/);
});

test("status --json: the documented shape; exit 3 when buzz-host is down", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  await fs.mkdir(host.runDir, { recursive: true });
  await fs.writeFile(path.join(host.runDir, "iroh-addr.json"), JSON.stringify({ nodeId: "node1", endpointAddr: "addr1" }));
  state.units[unitName(keys[1].pubkey)] = "failed";
  assert.equal(await runStatus(["--json"], host, io), 0);
  const j = io.json();
  assert.deepEqual(Object.keys(j).sort(), ["agents", "bundleId", "discovery", "gateway", "iroh", "platform", "server", "url", "version"]);
  assert.equal(j.gateway, null, "no gateway unit running");
  assert.deepEqual(j.discovery, { enabled: true, relays: [], machinePubkey: null, owner: null });
  assert.deepEqual(j.server, { unit: "buzz-host.service", state: "active", listeners: [{ role: "token", port: 8467, healthy: true }] });
  assert.deepEqual(j.iroh, { nodeId: "node1" });
  assert.equal(j.url, "ws://127.0.0.1:8467");
  assert.deepEqual(j.agents.map((a) => [a.name, a.state]), [["Alice", "inactive"], ["Bob", "failed"]]);
  assert.equal("config" in j, false);

  state.units["buzz-host.service"] = "inactive";
  io.lines.length = 0;
  assert.equal(await runStatus(["--json"], host, io), 3);
  assert.equal(io.json().server.state, "inactive");
  assert.equal(io.json().server.listeners[0].healthy, false);
});

test("status: says when the iroh gateway unit runs an old buzz-host-iroh", async (t) => {
  const { home, host, io, state } = await setup(t, { units: { "buzz-host.service": "active" } });
  const bin = path.join(host.paths.bin, "buzz-host-iroh");
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.writeFile(bin, "new\n");
  await fs.writeFile(path.join(home, "old-iroh"), "old\n");
  await fs.mkdir(path.join(home, "proc/777"), { recursive: true });
  await fs.symlink(path.join(home, "old-iroh"), path.join(home, "proc/777/exe"));
  state.gatewayShow = "ActiveState=active\nMainPID=777\n";
  assert.equal(await runStatus([], host, io), 0);
  assert.match(io.text(), /^gateway running an old binary — restart when convenient: systemctl --user restart buzz-host-iroh-gateway$/m);
  assert.equal(callsTo(state, "systemctl", "restart").length, 0, "status never restarts it");

  io.lines.length = 0;
  assert.equal(await runStatus(["--json"], host, io), 0);
  assert.deepEqual(io.json().gateway, { state: "stale", pid: 777 });

  // After a restart it runs the installed file.
  await fs.rm(path.join(home, "proc/777/exe"));
  await fs.symlink(bin, path.join(home, "proc/777/exe"));
  io.lines.length = 0;
  await runStatus([], host, io);
  assert.match(io.text(), /^gateway running \(pid 777\)$/m);
});

test("status (launchd): uses launchctl and reports the same shape", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { platform: "darwin", units: { "com.buzz-host.server": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  assert.equal(await runStatus(["--json"], host, io), 0);
  const j = io.json();
  assert.equal(j.platform, "darwin");
  assert.deepEqual(j.server.unit, "com.buzz-host.server");
  assert.deepEqual(j.agents.map((a) => [a.name, a.state]), [["Alice", "active"], ["Bob", "inactive"]]);
  assert.ok(callsTo(state, "launchctl", "print").length >= 3);
});

// ---------- down / restart ----------

test("down stops buzz-host and running agents, leaves stopped ones alone", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  assert.equal(await runDown(["--json"], host, io), 0);
  const j = io.json();
  assert.deepEqual(j.server, { unit: "buzz-host.service", before: "active", after: "inactive" });
  assert.deepEqual(j.agents.map((a) => [a.name, a.before, a.after]), [["Alice", "active", "inactive"], ["Bob", "inactive", "inactive"]]);
  const stops = state.calls.filter((c) => c[0] === "systemctl" && c[2] === "stop").map((c) => c[3]);
  assert.deepEqual(stops, ["buzz-host.service", unitName(keys[0].pubkey)]);
  // None of them starts at the next login either (server/host-stopped.test.mjs).
  assert.deepEqual(state.calls.filter((c) => c[0] === "systemctl" && c[2] === "disable").map((c) => c[3]).sort(), ["buzz-host.service", ...keys.map((k) => unitName(k.pubkey))].sort());
});

test("down <agent>: buzz-host won't start it for having failed to start when Claude was turned on", async (t) => {
  const { host, home, io, keys } = await setup(t);
  const env = { HOME: home };
  const offPeriods = [["2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z"]];
  await writeClaudeSwitch({ enabled: true, offPeriods, retry: [keys[0].pubkey, keys[1].pubkey] }, { env });
  assert.equal(await runDown(["alice"], host, io), 0);
  const saved = await readClaudeSwitch({ env });
  assert.deepEqual([saved.enabled, saved.retry, saved.offPeriods], [true, [keys[1].pubkey], offPeriods]);
});

test("down notes which Claude agents stopped with buzz-host: one stopped by hand before isn't started again", async (t) => {
  const { host, home, io, state, keys, unitName } = await setup(t, { agents: ["Harbor:claude", "Scout:claude", "Bob:hermes"], units: { "buzz-host.service": "active" } });
  const [harbor, scout, bob] = keys.map((k) => k.pubkey);
  for (const p of [harbor, scout, bob]) state.units[unitName(p)] = "active";
  const left = async () => {
    io.lines.length = 0;
    await runStatus(["--json"], host, io);
    return io.json().agents.map((a) => [a.name, a.leftStopped]).sort();
  };
  await runDown(["harbor"], host, io);
  assert.deepEqual(await left(), [["Bob", undefined], ["Harbor", undefined], ["Scout", undefined]], "nothing noted yet");
  await runDown([], host, io);
  await runDown([], host, io); // again changes nothing
  assert.deepEqual(await left(), [["Bob", undefined], ["Harbor", true], ["Scout", false]]);
  const saved = await readClaudeSwitch({ env: { HOME: home } });
  assert.deepEqual([saved.enabled, saved.retry], [true, [scout]], "buzz-host starts these when it starts");
  await runDown(["scout"], host, io);
  assert.deepEqual(await left(), [["Bob", undefined], ["Harbor", true], ["Scout", true]]);
});

test("down cut short: the agents it had stopped still count as stopped with buzz-host", async (t) => {
  const { host, home, io, state, keys, unitName } = await setup(t, { agents: ["Harbor:claude", "Scout:claude", "Bob:hermes"], units: { "buzz-host.service": "active" } });
  const [harbor, scout, bob] = keys.map((k) => k.pubkey);
  for (const p of [harbor, scout, bob]) state.units[unitName(p)] = "active";
  const stop = host.services.stop;
  let stopped = 0;
  host.services.stop = async (pubkey) => {
    if (stopped++) throw new Error("timed out");
    await stop(pubkey);
  };
  await assert.rejects(runDown([], host, io), /timed out/);
  host.services.stop = stop;
  assert.deepEqual((await readClaudeSwitch({ env: { HOME: home } })).retry.sort(), [harbor, scout].sort(), "after the one cut short");
  await runDown([], host, io);
  assert.deepEqual((await readClaudeSwitch({ env: { HOME: home } })).retry.sort(), [harbor, scout].sort(), "after a second one");
});

test("down: a Claude agent that had refused to start isn't one that stopped with buzz-host", async (t) => {
  const { host, home, io, state, keys, unitName } = await setup(t, { agents: ["Harbor:claude", "Scout:claude"], units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "failed";
  state.units[unitName(keys[1].pubkey)] = "active";
  await runDown([], host, io);
  assert.deepEqual((await readClaudeSwitch({ env: { HOME: home } })).retry, [keys[1].pubkey]);
});

test("down while Claude is off keeps who was stopped by hand", async (t) => {
  const { host, home, io, keys } = await setup(t, { agents: ["Harbor:claude", "Scout:claude"], units: { "buzz-host.service": "active" } });
  await writeClaudeSwitch({ enabled: false, leftStopped: [keys[0].pubkey] }, { env: { HOME: home } });
  await runDown([], host, io);
  assert.equal((await readClaudeSwitch({ env: { HOME: home } })).enabled, false);
  io.lines.length = 0;
  await runStatus(["--json"], host, io);
  assert.deepEqual(io.json().agents.map((a) => [a.name, a.leftStopped]).sort(), [["Harbor", true], ["Scout", false]]);
});

test("down --keep-agents and down <agent>", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  assert.equal(await runDown(["--keep-agents"], host, io), 0);
  assert.equal(state.units["buzz-host.service"], "inactive");
  assert.equal(state.units[unitName(keys[0].pubkey)], "active");

  state.units["buzz-host.service"] = "active";
  io.lines.length = 0;
  assert.equal(await runDown(["alice"], host, io), 0);
  assert.equal(state.units["buzz-host.service"], "active", "naming an agent leaves buzz-host up");
  assert.equal(state.units[unitName(keys[0].pubkey)], "inactive");
  assert.match(io.text(), /^stopped Alice/);
  await assert.rejects(runDown(["nobody"], host, io), /no agent matches "nobody"/);
  await assert.rejects(runDown(["alice", "--keep-agents"], host, io), /doesn't apply/);
});

test("down (launchd): bootout keeps buzz-host's plist installed", async (t) => {
  const { host, io, state, keys, unitName, home } = await setup(t, { platform: "darwin", units: { "com.buzz-host.server": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  const plist = path.join(home, "Library/LaunchAgents/com.buzz-host.server.plist");
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await fs.writeFile(plist, "<plist/>");
  assert.equal(await runDown([], host, io), 0);
  assert.deepEqual(state.units, {});
  assert.deepEqual(state.calls.filter((c) => c[1] === "bootout").map((c) => c[2].split("/").pop()), ["com.buzz-host.server", unitName(keys[0].pubkey)]);
  await fs.access(plist);
});

test("restart restarts only buzz-host, then waits for /health", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  assert.equal(await runRestart(["--json"], host, io, { healthTimeoutMs: 500 }), 0);
  const j = io.json();
  assert.equal(j.server.healthy, true);
  assert.deepEqual(j.agents, []);
  assert.deepEqual(state.calls.filter((c) => c[2] === "restart").map((c) => c[3]), ["buzz-host.service"]);
});

test("restart fails loudly when buzz-host doesn't come back", async (t) => {
  const { host, io, state } = await setup(t);
  state.health = new Set();
  await assert.rejects(runRestart([], host, io, { healthTimeoutMs: 300 }), /did not answer on 127\.0\.0\.1:8467/);
});

test("restart --agents restarts every activated agent; restart <agent> only that one", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  assert.equal(await runRestart(["--agents", "--json"], host, io, { healthTimeoutMs: 500 }), 0);
  assert.deepEqual(io.json().agents.map((a) => [a.name, a.before, a.after]), [["Alice", "inactive", "active"], ["Bob", "inactive", "active"]]);

  state.calls.length = 0;
  io.lines.length = 0;
  assert.equal(await runRestart([keys[1].pubkey.slice(0, 8)], host, io), 0);
  assert.deepEqual(state.calls.filter((c) => c[2] === "restart").map((c) => c[3]), [unitName(keys[1].pubkey)]);
  assert.match(io.text(), /^restarted Bob/);
});

test("restart --when-idle restarts only running agents, each once its turn is over; buzz-host is left alone", async (t) => {
  const { host, io, state, keys, unitName } = await setup(t, { units: { "buzz-host.service": "active" } });
  state.units[unitName(keys[0].pubkey)] = "active";
  state.units[unitName(keys[1].pubkey)] = "active";
  const answers = { [keys[0].pubkey]: ["busy", "idle"], [keys[1].pubkey]: ["idle"] };
  const probe = async (pk) => ({ state: answers[pk].shift(), turns: 1 });
  assert.equal(await runRestart(["--when-idle", "--json"], host, io, { probe, sleep: async () => {} }), 0);
  const j = io.json();
  assert.equal(j.server, null);
  assert.deepEqual(j.agents.map((a) => [a.name, a.result]), [["Alice", "restarted"], ["Bob", "restarted"]]);
  // Bob (idle) first, Alice after her turn; buzz-host.service never.
  assert.deepEqual(state.calls.filter((c) => c[2] === "restart").map((c) => c[3]), [unitName(keys[1].pubkey), unitName(keys[0].pubkey)]);

  // One agent, still busy past --max-wait: not restarted, exit 1.
  state.calls.length = 0;
  io.lines.length = 0;
  const busy = async () => ({ state: "busy", turns: 1 });
  assert.equal(await runRestart(["Alice", "--when-idle", "--max-wait", "0"], host, io, { probe: busy, sleep: async () => {} }), 1);
  assert.match(io.text(), /Alice [0-9a-f]{8}: timeout/);
  assert.deepEqual(state.calls.filter((c) => c[2] === "restart"), []);
  await assert.rejects(runRestart(["--when-idle", "--agents"], host, io), /agents only/);
  await assert.rejects(runRestart(["--max-wait", "5"], host, io), /only applies with --when-idle/);
});

test("restart (launchd) bootstraps what isn't loaded and kickstarts what is", async (t) => {
  const { host, io, state, home } = await setup(t, { platform: "darwin", units: {} });
  await fs.mkdir(path.join(home, "Library/LaunchAgents"), { recursive: true });
  assert.equal(await runRestart([], host, io, { healthTimeoutMs: 500 }), 0);
  assert.ok(state.calls.some((c) => c[1] === "bootstrap" && c[3].endsWith("com.buzz-host.server.plist")));
  assert.equal(state.units["com.buzz-host.server"], "active");
  state.calls.length = 0;
  assert.equal(await runRestart([], host, io, { healthTimeoutMs: 500 }), 0);
  assert.ok(state.calls.some((c) => c[1] === "kickstart" && c[3] === `gui/${process.getuid()}/com.buzz-host.server`));
});

// ---------- tokens ----------

test("tokens create-admin / create / list / revoke, with and without --json", async (t) => {
  const { host, io, home } = await setup(t, { config: { guestPort: 8467, publicGuestUrl: "wss://box.example/_buzz-host" } });
  assert.equal(await runTokensCommand(["create-admin", "--label", "Laptop", "--json"], host, io), 0);
  const admin = io.json();
  assert.match(admin.token, /^bha_[0-9a-f]{48}$/);
  assert.equal(admin.pairingUrl, `wss://box.example/_buzz-host#token=${admin.token}`);
  assert.equal(admin.record.role, "admin");

  io.lines.length = 0;
  assert.equal(await runTokensCommand(["create", "--label", "Friend", "--max-agents", "1", "--json"], host, io), 0);
  const guest = io.json();
  assert.match(guest.token, /^bhg_/);
  assert.equal(guest.record.maxAgents, 1);

  io.lines.length = 0;
  assert.equal(await runTokensCommand(["list", "--json"], host, io), 0);
  assert.deepEqual(io.json().tokens.map((x) => [x.label, x.role, x.revokedAt]), [["Laptop", "admin", null], ["Friend", "guest", null]]);
  assert.ok(!JSON.stringify(io.json()).includes(admin.token), "list never prints a secret");

  io.lines.length = 0;
  assert.equal(await runTokensCommand(["revoke", guest.record.id], host, io), 0);
  assert.match(io.text(), /^Revoked guest token tok_\w+ \(Friend\)/);
  assert.match(io.text(), /within about 15 seconds/);

  io.lines.length = 0;
  assert.equal(await runTokensCommand(["list"], host, io), 0);
  assert.match(io.text(), /Laptop {2}\[active]/);
  assert.match(io.text(), /Friend {2}\[REVOKED/);
  const stored = JSON.parse(await fs.readFile(path.join(home, ".local/share/buzz-host/tokens.json"), "utf8"));
  assert.equal(stored.tokens.length, 2);
});

test("tokens: usage, errors, and the local fallback URL for a host with no public URL", async (t) => {
  const { host, io } = await setup(t);
  assert.equal(await runTokensCommand([], host, io), 2);
  assert.match(io.text(), /Usage: buzz-host tokens/);
  assert.equal(await runTokensCommand(["bogus"], host, io), 2);
  assert.match(io.errs.at(-1), /Usage: buzz-host tokens <create\|create-admin\|create-delegate\|list\|revoke\|auto-pair>/);
  assert.equal(await runTokensCommand(["revoke", "tok_000000000000"], host, io), 1);
  assert.match(io.errs.at(-1), /^Error: /);
  assert.equal(await runTokensCommand(["create-admin", "--label", "x", "--max-agents", "3"], host, io), 1);
  assert.match(io.errs.at(-1), /Admin tokens have no guest caps/);
  io.lines.length = 0;
  assert.equal(await runTokensCommand(["create-admin", "--label", "x"], host, io), 0);
  assert.match(io.text(), /1-paste pairing URL: +ws:\/\/127\.0\.0\.1:8467#token=bha_/);
  assert.match(io.text(), /Revoke with: +buzz-host tokens revoke tok_/);
});

test("server/buzz-host-tokens still works (shim) and shares the token file with `tokens`", async (t) => {
  const { home, host, io } = await setup(t, { config: { guestPort: 8467, publicGuestUrl: "wss://x.example/_buzz-host" } });
  const shim = path.join(REPO, "server/buzz-host-tokens");
  const env = { PATH: process.env.PATH, HOME: home };
  const created = JSON.parse((await realRun(shim, ["create-admin", "--label", "via shim", "--json"], { env })).stdout);
  assert.match(created.pairingUrl, /^wss:\/\/x\.example\/_buzz-host#token=bha_/);
  assert.equal(await runTokensCommand(["list", "--json"], host, io), 0);
  assert.equal(io.json().tokens[0].label, "via shim");
  const text = (await realRun(shim, ["create-admin", "--label", "again"], { env })).stdout;
  assert.match(text, /Revoke with: +buzz-host-tokens revoke tok_/);
  await assert.rejects(realRun(shim, ["nope"], { env }), (e) => e.code === 2 && /Usage: buzz-host-tokens/.test(e.stderr));
});

// ---------- pair ----------

test("pair prints URL, the token `up` uses, pairing URL and routes; --json is stable", async (t) => {
  const { host, io, home } = await setup(t, { config: { guestPort: 8467, publicGuestUrl: "wss://box.example/_buzz-host", machineName: "Box" } });
  await fs.mkdir(host.runDir, { recursive: true });
  await fs.writeFile(path.join(host.runDir, "iroh-addr.json"), JSON.stringify({ nodeId: "nodeabc", endpointAddr: "addrabc" }));
  await fs.writeFile(host.paths.machineId, "11111111-2222-4333-8444-555555555555\n");
  // An owner-authorized agent gives discovery a relay.
  const owner = keypair();
  const agent = keypair();
  const dir = path.join(host.paths.agents, agent.pubkey);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), agent.secret);
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ name: "Authz", community: "wss://relay.example", owner: owner.pubkey, activated: true }));
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${agent.pubkey}:`));
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", owner.pubkey, "", bytesToHex(schnorr.sign(digest, hexToBytes(owner.secret)))]));

  assert.equal(await runPair(["--json"], host, io, { log() {} }), 0);
  const j = io.json();
  assert.equal(j.url, "wss://box.example/_buzz-host");
  assert.match(j.token, /^bha_/);
  assert.equal(j.pairingUrl, `${j.url}#token=${j.token}`);
  assert.equal(j.new, false);
  assert.deepEqual(j.machine, { id: "11111111-2222-4333-8444-555555555555", name: "Box" });
  assert.deepEqual(j.iroh, { nodeId: "nodeabc", endpointAddr: "addrabc" });
  assert.deepEqual(j.routes.map((r) => r.type), ["iroh", "wss"]);
  const machineKey = (await fs.readFile(path.join(home, ".local/share/buzz-host/machine-key"), "utf8")).trim();
  assert.deepEqual(j.discovery, {
    enabled: true,
    relays: ["wss://relay.example"],
    machinePubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(machineKey))),
    owner: null,
  });
  assert.equal(j.deepLink, `buzz://pair?url=wss%3A%2F%2Fbox.example%2F_buzz-host&name=Box#token=${j.token}`);

  // The same admin token as `buzz-host up` keeps printing.
  io.lines.length = 0;
  await runPair(["--json"], host, io, { log() {} });
  assert.equal(io.json().token, j.token);
  const saved = JSON.parse(await fs.readFile(path.join(home, ".config/buzz-host/up-token.json"), "utf8"));
  assert.equal(saved.token, j.token);
  assert.equal(j.tokenId, saved.id);

  io.lines.length = 0;
  await runPair([], host, io, { log() {} });
  assert.match(io.text(), /Pair a device with Box \(11111111/);
  assert.match(io.text(), /Pairing URL: +wss:\/\/box\.example\/_buzz-host#token=bha_/);
  assert.match(io.text(), /Open in Buzz: +buzz:\/\/pair\?url=wss%3A%2F%2Fbox\.example%2F_buzz-host&name=Box#token=bha_/);
  assert.doesNotMatch(io.text(), /ws:\/\/127\.0\.0\.1 URL directly/);
  assert.match(io.text(), /Iroh node: +nodeabc/);
  assert.match(io.text(), /Discovery: +publishing to wss:\/\/relay\.example/);
});

test("pair --new mints a separate admin token; --qr uses qrencode and degrades without it", async (t) => {
  const { host, io, state } = await setup(t);
  await runPair(["--json"], host, io, { log() {} });
  const first = io.json();
  io.lines.length = 0;
  await runPair(["--new", "--label", "tablet", "--json", "--url", "wss://z.example/x", "--qr"], host, io, { log() {} });
  const second = io.json();
  assert.notEqual(second.token, first.token);
  assert.equal(second.new, true);
  assert.equal(second.url, "wss://z.example/x");
  assert.equal(second.qr, `QR[${second.pairingUrl}]\n`);
  const tokens = await createTokenStore({ filePath: host.paths.tokens }).list();
  assert.deepEqual(tokens.map((x) => x.label), [`buzz-host up (box.local)`, "tablet"]);

  state.noQr = true;
  const warnings = [];
  io.lines.length = 0;
  assert.equal(await runPair(["--qr", "--json"], host, io, { log: (m) => warnings.push(m) }), 0);
  assert.equal("qr" in io.json(), false);
  assert.match(warnings[0], /qrencode is not installed/);
  await assert.rejects(runPair(["--label", "x"], host, io), /only applies with --new/);
  await assert.rejects(runPair(["--url", "https://x"], host, io), /ws:\/\/ or wss:\/\//);
});

test("pair: deep link encoding, the loopback hint, and zero-agent discovery reporting", async (t) => {
  const owner = keypair();
  const { host, io } = await setup(t, {
    agents: [],
    config: { guestPort: 8467, publicGuestUrl: "", machineName: "My Box & Co", ownerPubkey: owner.pubkey, discoveryRelays: ["wss://relay.example"] },
  });
  assert.equal(buildPairDeepLink("ws://127.0.0.1:8467#old", "bha_x", "A b"), "buzz://pair?url=ws%3A%2F%2F127.0.0.1%3A8467&name=A%20b#token=bha_x");
  assert.equal(buildPairDeepLink("wss://h.example", "bha_y"), "buzz://pair?url=wss%3A%2F%2Fh.example#token=bha_y");

  await runPair(["--json"], host, io, { log() {} });
  const j = io.json();
  assert.equal(j.deepLink, `buzz://pair?url=ws%3A%2F%2F127.0.0.1%3A8467&name=My%20Box%20%26%20Co#token=${j.token}`);
  assert.deepEqual(j.discovery.owner, { pubkey: owner.pubkey, relays: ["wss://relay.example"], attested: false });
  assert.deepEqual(j.discovery.relays, []);
  io.lines.length = 0;
  await runPair([], host, io, { log() {} });
  assert.match(io.text(), /accepts this ws:\/\/127\.0\.0\.1 URL directly/);
  assert.match(io.text(), /buzz-host up --tailscale-serve/);
  assert.match(io.text(), new RegExp(`waiting for the owner to attest machine key ${j.discovery.machinePubkey}`));

  // With the owner's proof, the configured relay is published to with no agents.
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${j.discovery.machinePubkey}:`));
  const ownerAuth = ["auth", owner.pubkey, "", bytesToHex(schnorr.sign(digest, hexToBytes(owner.secret)))];
  const config = JSON.parse(await fs.readFile(host.paths.config, "utf8"));
  await fs.writeFile(host.paths.config, JSON.stringify({ ...config, ownerAuth }));
  io.lines.length = 0;
  await runPair(["--json"], host, io, { log() {} });
  assert.deepEqual(io.json().discovery.relays, ["wss://relay.example"]);
  assert.equal(io.json().discovery.owner.attested, true);
  io.lines.length = 0;
  await runStatus([], host, io);
  assert.match(io.text(), /discovery publishing to wss:\/\/relay\.example/);
});

// ---------- logs ----------

test("logs: server by default, one agent by name or pubkey prefix; --json", async (t) => {
  const { host, io, keys, unitName } = await setup(t);
  assert.equal(await runLogs([], host, io), 0);
  assert.match(io.text(), /^line one for buzz-host\.service/);
  io.lines.length = 0;
  assert.equal(await runLogs(["bob", "-n", "20", "--json"], host, io), 0);
  const j = io.json();
  assert.deepEqual(j.target, { pubkey: keys[1].pubkey, name: "Bob" });
  assert.equal(j.unit, unitName(keys[1].pubkey));
  assert.deepEqual(j.lines, [`line one for ${unitName(keys[1].pubkey)}`, "line two"]);
  await assert.rejects(runLogs(["--lines", "0"], host, io), /--lines must be/);
  await assert.rejects(runLogs(["a", "b"], host, io), /at most one agent/);
  await assert.rejects(runLogs(["-f", "--json"], host, io), /can't be combined/);
  await assert.rejects(runLogs(["zzzz"], host, io), /no agent matches/);
});

test("logs -f follows with journalctl on Linux and tail -F on macOS", async (t) => {
  const linux = await setup(t);
  const seen = [];
  assert.equal(await runLogs(["-f", "alice"], linux.host, linux.io, { followFn: async (c, a) => (seen.push([c, ...a]), 0) }), 0);
  assert.deepEqual(seen[0], ["journalctl", "--user", "-u", linux.unitName(linux.keys[0].pubkey), "-n", "80", "-f", "-o", "short-iso"]);

  const mac = await setup(t, { platform: "darwin" });
  assert.equal(await runLogs(["-f"], mac.host, mac.io, { followFn: async (c, a) => (seen.push([c, ...a]), 0) }), 0);
  assert.deepEqual(seen[1], ["tail", "-n", "80", "-F", path.join(mac.home, "Library/Logs/buzz-host/server.log")]);
});

test("logs (launchd) reads the log files", async (t) => {
  const { host, io, home, keys } = await setup(t, { platform: "darwin" });
  const logs = path.join(home, "Library/Logs/buzz-host");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "server.log"), "s1\ns2\ns3\n");
  await fs.writeFile(path.join(logs, `agent-${keys[0].pubkey}.log`), "a1\na2\n");
  assert.equal(await runLogs(["-n", "2"], host, io), 0);
  assert.equal(io.text(), "s2\ns3");
  io.lines.length = 0;
  assert.equal(await runLogs(["alice"], host, io), 0);
  assert.equal(io.text(), "a1\na2");
  io.lines.length = 0;
  assert.equal(await runLogs(["bob"], host, io), 0);
  assert.match(io.errs.at(-1), /no log lines/);
});

// ---------- doctor ----------

async function installFake(host, { bins = ["buzz"], runtimes = [] } = {}) {
  const { paths, home } = host;
  await fs.mkdir(paths.bin, { recursive: true });
  await fs.mkdir(path.dirname(paths.serviceFile), { recursive: true });
  await fs.writeFile(path.join(paths.lib, "buzz-host.mjs"), "");
  await fs.writeFile(paths.serviceFile, "");
  for (const b of bins) await fs.writeFile(path.join(paths.bin, b), "", { mode: 0o755 });
  for (const rel of runtimes) {
    const file = path.join(home, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "", { mode: 0o755 });
  }
}

const byId = (j) => Object.fromEntries(j.checks.map((c) => [c.id, c]));

test("doctor on a healthy machine: all ok, exit 0", async (t) => {
  const { host, io } = await setup(t, { units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".local/bin/claude", ".claude/.credentials.json"] });
  assert.equal(await runDoctor(["--json"], host, io), 0);
  const j = io.json();
  assert.equal(j.ok, true);
  assert.equal(j.summary.fail, 0);
  const c = byId(j);
  assert.equal(c["service-manager"].status, "ok");
  assert.equal(c.linger.status, "ok");
  assert.equal(c.install.status, "ok");
  assert.equal(c.config.status, "ok");
  assert.equal(c.server.status, "ok");
  assert.equal(c["port-token"].status, "ok");
  assert.equal(c["runtime-claude"].status, "ok");
  assert.match(c["runtime-claude"].message, /signed in/);
  assert.equal(c["agent-runtime"], undefined);
  assert.equal(c["public-url"].status, "info");
  assert.ok(!("hint" in c.linger));
});

test("doctor: version, daily updates, last check and last update; never a failure", async (t) => {
  const { host, io, state } = await setup(t, { units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".local/bin/claude", ".claude/.credentials.json"] });
  const share = path.join(host.home, ".local/share/buzz-host");
  const updateIds = ["version", "auto-update", "update-check", "last-update"];
  const doctor = async () => {
    io.lines.length = 0;
    const code = await runDoctor(["--json"], host, io);
    const c = byId(io.json());
    for (const id of updateIds) assert.notEqual(c[id]?.status, "fail", id);
    return { code, c };
  };

  // A git deploy: points at the migration.
  await fs.writeFile(path.join(host.paths.lib, ".git-deploy"), "git 0123abc\n");
  let { code, c } = await doctor();
  assert.equal(code, 0);
  assert.equal(c.version.status, "info");
  assert.match(c.version.message, /git checkout \(git 0123abc\)/);
  assert.match(c.version.hint, /--migrate-from-git/);
  assert.equal(c["auto-update"], undefined);
  await fs.rm(path.join(host.paths.lib, ".git-deploy"));

  // A release install, 1.1.0 out, last checked 5 days ago, last update rolled back.
  const v = path.join(share, "runtime/1.0.0");
  await fs.mkdir(v, { recursive: true });
  for (const [f, text] of [["VERSION", "1.0.0"], ["BUNDLE_ID", "1.0.0 linux-x64 a"], ["TARGET", "linux-x64"]]) await fs.writeFile(path.join(v, f), `${text}\n`);
  await fs.symlink("1.0.0", path.join(share, "runtime/current"));
  await fs.writeFile(path.join(host.paths.lib, ".bundle-id"), "1.0.0 linux-x64 a\n");
  await fs.mkdir(path.join(share, "update"), { recursive: true });
  const checkedAt = new Date(Date.now() - 5 * 24 * 3600_000).toISOString();
  await fs.writeFile(path.join(share, "update/check.json"), JSON.stringify({ checkedAt, channel: "stable", current: "1.0.0", latest: { version: "1.1.0", hasBundle: true } }));
  await fs.writeFile(path.join(share, "update/status.json"), JSON.stringify({ state: "rolled-back", failedVersion: "1.1.0", error: "doctor: server: down" }));
  ({ code, c } = await doctor());
  assert.equal(code, 0);
  assert.match(c.version.message, /^buzz-host 1\.0\.0 \(release install\); 1\.1\.0 is available$/);
  assert.equal(c["auto-update"].status, "ok");
  assert.equal(c["update-check"].status, "warn");
  assert.match(c["update-check"].message, /last release check 5 days ago/);
  assert.equal(c["last-update"].status, "warn");
  assert.match(c["last-update"].message, /rolled back \(1\.1\.0\): doctor: server: down/);

  // Timer missing while auto-update is on: warn. autoUpdate off: info, and a stale check is fine.
  state.enabled = { "buzz-host-update.timer": "not-found" };
  ({ c } = await doctor());
  assert.equal(c["auto-update"].status, "warn");
  assert.match(c["auto-update"].hint, /--enable-auto/);
  await fs.writeFile(host.paths.config, JSON.stringify({ port: 8457, guestPort: 8467, publicGuestUrl: "", autoUpdate: false }));
  ({ c } = await doctor());
  assert.equal(c["auto-update"].status, "info");
  assert.match(c["auto-update"].message, /off/);
  assert.equal(c["update-check"].status, "info");
});

async function selfSigned(t) {
  const cwd = await tmp(t);
  await realRun("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=relay.example.org", "-keyout", "key", "-out", "cert"], { cwd });
  return { key: await fs.readFile(path.join(cwd, "key")), cert: await fs.readFile(path.join(cwd, "cert")) };
}

test("doctor: the sandbox relay forwarder: silent when not installed, a warning when installed but off", async (t) => {
  const check = async (system, platform = "linux") => {
    const { host, io, state } = await setup(t, { platform, extra: { system } });
    await runDoctor(["--json"], host, io);
    return { c: byId(io.json())["relay-forwarder"], state };
  };
  const none = await check(undefined);
  assert.equal(none.c, undefined);
  assert.deepEqual(none.state.calls.filter((c) => c.includes("buzz-sandbox-relay.socket")), [["systemctl", "is-enabled", "buzz-sandbox-relay.socket"]]);
  assert.equal((await check({ "is-enabled": "disabled" })).c, undefined);

  // On, but only as good as the front door behind it: a real one, one that is gone, one that hangs, and others.
  const { key, cert } = await selfSigned(t);
  const listen = async (server, host = "127.0.0.1") => {
    const open = new Set();
    server.on("connection", (socket) => { socket.on("error", () => {}); open.add(socket); }).on("tlsClientError", () => {});
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
    t.after(() => { for (const socket of open) socket.destroy(); server.close(); });
    return `${server.address().port}`;
  };
  const on = async (upstream, more = "") => (await check({ "is-enabled": "enabled", "is-active": "active", show: `${more}BUZZ_SANDBOX_RELAY_UPSTREAM=${upstream}\n` })).c;
  const door = await listen(tls.createServer({ key, cert }));
  assert.equal((await on(`127.0.0.1:${door}`)).status, "ok");
  assert.equal((await on(`127.0.0.1:${door}`, "OTHER=1 ")).status, "ok");
  // Caddy has no certificate for a connection that gives no name, and says so: an answer too.
  assert.equal((await on(`127.0.0.1:${await listen(tls.createServer())}`)).status, "ok");
  const six = await listen(tls.createServer({ key, cert }), "::1").catch(() => null);
  if (six) assert.equal((await on(`[::1]:${six}`)).status, "ok");
  const gone = net.createServer();
  const free = await listen(gone);
  await new Promise((resolve) => gone.close(resolve));
  for (const port of [free, await listen(net.createServer(() => {})), await listen(net.createServer((socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")))]) {
    const c = await on(`127.0.0.1:${port}`);
    assert.equal(c.status, "warn");
    assert.match(c.message, new RegExp(`is on, but .*front door .*doesn't answer \\(port ${port}\\)`));
    assert.match(c.hint, /sudo systemctl restart buzz-relay-front-door/);
  }
  const unknown = (await check({ "is-enabled": "enabled", "is-active": "active" })).c;
  assert.deepEqual([unknown.status, /isn't known/.test(unknown.message)], ["warn", true]);

  for (const s of ["inactive", "failed"]) {
    const { c } = await check({ "is-enabled": "enabled", "is-active": s });
    assert.equal(c.status, "warn");
    assert.match(c.message, new RegExp(`installed but ${s}: .*public name`));
    assert.match(c.hint, /sudo systemctl start buzz-sandbox-relay\.socket/);
  }
  assert.equal((await check({ "is-enabled": "enabled" }, "darwin")).c, undefined);
});

test("doctor: the sandbox relay forwarder is on, but a flushed firewall lost its opening or the whole filter", async (t) => {
  const { key, cert } = await selfSigned(t);
  const door = tls.createServer({ key, cert }).on("tlsClientError", () => {});
  await new Promise((resolve) => door.listen(0, "127.0.0.1", resolve));
  t.after(() => door.close());
  const upstream = `127.0.0.1:${door.address().port}`;
  const system = { "is-enabled": "enabled", "is-active": "active", show: `BUZZ_SANDBOX_RELAY_UPSTREAM=${upstream}\n` };
  const check = async (extra) => {
    const { host, io, state } = await setup(t, { extra: { system, ...extra } });
    await runDoctor(["--json"], host, io);
    return { c: byId(io.json()), state };
  };
  // Gets through, no agent runs, or nothing can be told (stopped meanwhile, no bash): no warning.
  for (const boxes of [{ "buzz-agent-a": 0 }, {}, { "buzz-agent-a": 1, "buzz-agent-b": 127 }, { "buzz-agent-a": 126, "buzz-agent-b": 0 }]) {
    const { c } = await check({ boxes });
    assert.deepEqual([c["relay-forwarder"].status, c["sandbox-filter"]], ["ok", undefined], JSON.stringify(boxes));
  }
  const closed = await check({ boxes: { "buzz-agent-a": 1, "buzz-agent-b": 124 } });
  assert.equal(closed.c["relay-forwarder"].status, "warn");
  assert.match(closed.c["relay-forwarder"].message, /drops sandboxed agents' connections/);
  assert.ok(closed.c["relay-forwarder"].hint.includes(`\`sudo server/sandbox/install-relay-forwarder.sh ${upstream}\``));
  assert.equal(closed.c["sandbox-filter"], undefined);
  const lost = await check({ unfiltered: true, boxes: { "buzz-agent-a": 0 } });
  assert.equal(lost.c["sandbox-filter"].status, "warn");
  assert.match(lost.c["sandbox-filter"].hint, /`sudo server\/sandbox\/install-firewall\.sh`/);
  // Nothing is asked where the forwarder isn't on.
  for (const off of [undefined, { "is-enabled": "enabled", "is-active": "inactive" }]) {
    const { c, state } = await check({ system: off, unfiltered: true, boxes: { "buzz-agent-a": 124 } });
    assert.equal(c["sandbox-filter"], undefined);
    assert.deepEqual(state.calls.filter(([cmd]) => cmd === "docker" || cmd === "connectsToOwn"), []);
  }
});

test("connectsToOwn: only a port open on this computer's own address", async (t) => {
  const { connectsToOwn } = createHost({ home: await tmp(t) });
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await connectsToOwn("127.0.0.1", port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await connectsToOwn("127.0.0.1", port), false);
  assert.equal(await connectsToOwn("192.0.2.1", port), false, "not this computer's address");
});

test("doctor: warns about an agent still on Codex", async (t) => {
  const { host, io } = await setup(t, { agents: ["Cody:codex", "Alice:claude"], units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".local/bin/claude", ".claude/.credentials.json"] });
  assert.equal(await runDoctor(["--json"], host, io), 0);
  const warned = io.json().checks.filter((c) => c.id === "agent-runtime");
  assert.deepEqual(warned.map((c) => c.status), ["warn"]);
  assert.match(warned[0].message, /^Cody: Codex isn't supported/);
});

test("doctor: a stopped, half-installed machine fails with hints", async (t) => {
  const { host, io, state } = await setup(t, { config: null });
  state.linger = "no";
  await fs.mkdir(path.join(host.home, "bin"), { recursive: true });
  assert.equal(await runDoctor(["--json"], host, io), 1);
  const j = io.json();
  assert.equal(j.ok, false);
  const c = byId(j);
  assert.equal(c.linger.status, "warn");
  assert.match(c.linger.hint, /enable-linger tester/);
  for (const id of ["install", "config", "server", "binaries"]) assert.equal(c[id].status, "fail", id);
  assert.match(c.install.hint, /buzz-host up/);
  assert.equal(c.runtimes.status, "warn");
  assert.equal(c["port-token"], undefined, "no port check while buzz-host is down");
  assert.equal(c["runtime-claude"].status, "info");
  assert.match(c["runtime-claude"].message, /not installed/);

  io.lines.length = 0;
  await runDoctor([], host, io);
  assert.match(io.text(), /^\[warn\] lingering is off for tester/m);
  assert.match(io.text(), /^ {8}-> run `sudo loginctl enable-linger tester`/m);
  assert.match(io.text(), /\d+ failure\(s\)$/m);
});

test("doctor: finds a system-wide claude outside HOME and PATH", async (t) => {
  const { host, io, home } = await setup(t, { units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".claude/.credentials.json"] });
  await fs.mkdir(path.join(home, "sys/bin"), { recursive: true });
  await fs.writeFile(path.join(home, "sys/bin/claude"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(await runDoctor(["--json"], host, io), 0);
  const c = byId(io.json());
  assert.equal(c["runtime-claude"].status, "ok");
  assert.match(c["runtime-claude"].message, /signed in/);
  assert.equal(c.runtimes, undefined);
});

test("doctor: sign-in, port and config problems", async (t) => {
  const { host, io, state } = await setup(t, {
    config: { port: 8457, guestPort: 8467, allowLogins: ["me@example.com"], publicGuestUrl: "wss://box.example/x" },
    units: { "buzz-host.service": "active" },
  });
  await installFake(host, { runtimes: [".local/bin/claude"] });
  state.health = new Set([8457]); // the token listener is dead
  assert.equal(await runDoctor(["--json"], host, io), 1);
  let c = byId(io.json());
  assert.equal(c["port-token"].status, "fail");
  assert.equal(c["port-tailnet"].status, "ok");
  assert.equal(c["runtime-claude"].status, "warn");
  assert.match(c["runtime-claude"].hint, /run `claude` once and sign in/);
  assert.match(c["public-url"].message, /wss:\/\/box\.example\/x/);

  // ANTHROPIC_API_KEY counts as a sign-in; a bad config is a failure.
  host.env.ANTHROPIC_API_KEY = "sk-test";
  await fs.writeFile(host.paths.config, JSON.stringify({ allowLogins: "me" }));
  io.lines.length = 0;
  assert.equal(await runDoctor(["--json"], host, io), 1);
  c = byId(io.json());
  assert.equal(c["runtime-claude"].status, "ok");
  assert.match(c["runtime-claude"].message, /ANTHROPIC_API_KEY/);
  assert.equal(c.config.status, "fail");
  assert.match(c.config.message, /allowLogins must list Tailscale logins/);
});

test("doctor (launchd): checks the gui domain and doesn't look at systemd or linger", async (t) => {
  const { host, io, state } = await setup(t, { platform: "darwin", units: { "com.buzz-host.server": "active" } });
  assert.equal(await runDoctor(["--json"], host, io), 1);
  const c = byId(io.json());
  assert.equal(c["service-manager"].status, "ok");
  assert.match(c["service-manager"].message, /launchd gui\//);
  assert.equal(c.linger, undefined);
  assert.ok(!state.calls.some((call) => call[0] === "systemctl" || call[0] === "loginctl"));
});

// ---------- the real entrypoint, in a throwaway HOME ----------

test("bin/buzz-host runs status/tokens/doctor with real subprocesses and a fake systemctl", async (t) => {
  const home = await tmp(t);
  const bin = path.join(home, "fakebin");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "systemctl"),
    '#!/bin/sh\ncase "$2" in is-active) echo inactive; exit 3;; esac\nexit 0\n',
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(bin, "loginctl"), "#!/bin/sh\necho Linger=yes\n", { mode: 0o755 });
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_RUNTIME_DIR: path.join(home, "run") };
  const cli = path.join(REPO, "bin/buzz-host");
  const exec = (args) => realRun(cli, args, { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));

  const status = await exec(["status", "--json"]);
  assert.equal(status.code, 3);
  assert.equal(JSON.parse(status.stdout).server.state, "inactive");

  const made = await exec(["tokens", "create-admin", "--label", "e2e", "--json"]);
  assert.equal(made.code, 0);
  const { record } = JSON.parse(made.stdout);
  const list = JSON.parse((await exec(["tokens", "list", "--json"])).stdout);
  assert.deepEqual(list.tokens.map((x) => x.id), [record.id]);
  assert.equal((await exec(["tokens", "revoke", record.id])).code, 0);

  const doctor = await exec(["doctor", "--json"]);
  assert.equal(doctor.code, 1);
  assert.equal(JSON.parse(doctor.stdout).checks.find((c) => c.id === "server").status, "fail");

  const bad = await exec(["logs", "--bogus"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown option --bogus/);
  assert.equal((await exec(["down", "nobody"])).code, 1);
});

// ---------- claude-token ----------

const FAKE_SETUP_TOKEN = "sk-ant-oat01-FAKE-cli-test-token-not-real-00000";

test("claude-token: set from stdin (0600, never echoed), status, clear", async (t) => {
  const { host, io, home } = await setup(t);
  const file = path.join(home, ".config/buzz-host/claude-oauth-token");
  assert.equal(await runClaudeToken(["status"], host, io), 0);
  assert.match(io.text(), /not set/);

  io.lines.length = 0;
  io.readSecret = async () => `${FAKE_SETUP_TOKEN}\n`;
  assert.equal(await runClaudeToken(["set"], host, io), 0);
  assert.equal((await fs.readFile(file, "utf8")).trim(), FAKE_SETUP_TOKEN);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.match(io.text(), /stored in .*claude-oauth-token \(mode 0600\)/);
  assert.deepEqual(io.errs, [], "no shape warning for an sk-ant-oat token");

  io.lines.length = 0;
  assert.equal(await runClaudeToken(["status", "--json"], host, io), 0);
  const status = io.json();
  assert.equal(status.set, true);
  assert.equal(status.mode, "0600");

  io.lines.length = 0;
  assert.equal(await runClaudeToken(["clear"], host, io), 0);
  assert.match(io.text(), /cleared/);
  await assert.rejects(fs.access(file));
  for (const line of [...io.lines, ...io.errs]) assert.ok(!line.includes(FAKE_SETUP_TOKEN), "the token is never printed");
});

test("claude-token: refuses a token in argv and an empty paste; warns on an unexpected shape", async (t) => {
  const { host, io } = await setup(t);
  await assert.rejects(runClaudeToken(["set", FAKE_SETUP_TOKEN], host, io), (error) => error instanceof UsageError && /stdin, not argv/.test(error.message));
  io.readSecret = async () => "\n";
  await assert.rejects(runClaudeToken(["set"], host, io), (error) => error instanceof UsageError && /empty/.test(error.message));
  io.readSecret = async () => "some-other-long-credential-value";
  assert.equal(await runClaudeToken(["set"], host, io), 0);
  assert.match(io.errs.join("\n"), /doesn't look like a `claude setup-token` token/);
  await assert.rejects(runClaudeToken(["bogus"], host, io), UsageError);
});

test("doctor: a stored claude-token counts as signed in, even without a login file", async (t) => {
  const { host, io, home } = await setup(t, { units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".local/bin/claude"] });
  assert.equal(await runDoctor(["--json"], host, io), 0);
  assert.equal(byId(io.json())["runtime-claude"].status, "warn");
  assert.match(byId(io.json())["runtime-claude"].hint, /buzz-host claude-token set/);
  await fs.writeFile(path.join(home, ".config/buzz-host/claude-oauth-token"), `${FAKE_SETUP_TOKEN}\n`, { mode: 0o600 });
  io.lines.length = 0;
  assert.equal(await runDoctor(["--json"], host, io), 0);
  const c = byId(io.json())["runtime-claude"];
  assert.equal(c.status, "ok");
  assert.match(c.message, /signed in \(buzz-host claude-token\)/);
});

test("doctor: agent desktops: the pacman command for what's missing, then the per-arch cua-driver", async (t) => {
  const { host, io, home, keys } = await setup(t, { units: { "buzz-host.service": "active" } });
  await installFake(host, { runtimes: [".local/bin/claude", ".claude/.credentials.json"] });
  const bin = path.join(home, "bin");
  await fs.mkdir(bin, { recursive: true });
  for (const b of ["pacman", "bwrap", "xauth", "xprop", "setxkbmap", "xsetroot", "dbus-run-session"])
    await fs.writeFile(path.join(bin, b), "", { mode: 0o755 });

  // No agent has a desktop: info only.
  assert.equal(await runDoctor(["--json"], host, io), 0);
  let c = byId(io.json());
  assert.equal(c["desktop-packages"].status, "info");
  assert.equal(c["desktop-driver"].status, "info");

  // Alice turns hers on: warnings that name her, with the one command to run.
  const meta = path.join(home, ".local/share/buzz-host/agents", keys[0].pubkey, "meta.json");
  await fs.writeFile(meta, JSON.stringify({ ...JSON.parse(await fs.readFile(meta, "utf8")), desktop: true }));
  io.lines.length = 0;
  assert.equal(await runDoctor(["--json"], host, io), 0, "warnings don't fail doctor");
  c = byId(io.json());
  assert.equal(c["desktop-packages"].status, "warn");
  assert.match(c["desktop-packages"].message, /^Alice has a desktop, but agent desktops need Xvnc, xdpyinfo, xset, xfsettingsd, xfwm4, xfdesktop, xfce4-panel, chromium, which are not on PATH$/);
  assert.equal(c["desktop-packages"].hint, "run `sudo pacman -S --needed tigervnc xorg-xdpyinfo xorg-xset xfce4-settings xfwm4 xfdesktop xfce4-panel chromium`");
  const arm = createHost({ ...host, arch: "arm64", run: host.run, fetchImpl: host.fetchImpl, services: host.services });
  io.lines.length = 0;
  await runDoctor(["--json"], arm, io);
  c = byId(io.json());
  assert.equal(c["desktop-driver"].status, "warn");
  assert.match(c["desktop-driver"].message, /cua-driver is not installed \(.*\/tools\/cua-driver-0\.55\.0-linux-arm64\/cua-driver\)/);
  assert.equal(c["desktop-driver"].hint, "run `buzz-host desktop install-driver`");

  // Everything there: ok.
  for (const b of ["Xvnc", "xdpyinfo", "xset", "xfsettingsd", "xfwm4", "xfdesktop", "xfce4-panel", "firefox"])
    await fs.writeFile(path.join(bin, b), "", { mode: 0o755 });
  const driver = path.join(home, ".local/share/buzz-host/tools/cua-driver-0.55.0-linux-arm64/cua-driver");
  await fs.mkdir(path.dirname(driver), { recursive: true });
  await fs.writeFile(driver, "", { mode: 0o755 });
  io.lines.length = 0;
  await runDoctor(["--json"], arm, io);
  c = byId(io.json());
  assert.equal(c["desktop-packages"].status, "ok");
  assert.equal(c["desktop-driver"].status, "ok");

  // A CPU cua-driver has no build for.
  const ppc = createHost({ ...host, arch: "ppc64", run: host.run, fetchImpl: host.fetchImpl, services: host.services });
  io.lines.length = 0;
  await runDoctor(["--json"], ppc, io);
  assert.match(byId(io.json())["desktop-driver"].message, /no Linux build for this CPU \(ppc64\)/);
});

test("doctor (launchd): no desktop checks on macOS", async (t) => {
  const { host, io } = await setup(t, { platform: "darwin", units: { "com.buzz-host.server": "active" } });
  await runDoctor(["--json"], host, io);
  assert.equal(byId(io.json())["desktop-packages"], undefined);
});
