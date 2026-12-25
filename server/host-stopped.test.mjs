// A buzz-host that was stopped on purpose stays stopped at the next login and
// starts normally again afterwards: `buzz-host down`/`restart` against a small
// systemd and launchd that know the difference between running and enabled.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHost } from "../cli/host.mjs";
import { runDown, runRestart, runStatus } from "../cli/lifecycle.mjs";
import { startedAgain, stoppedOnPurpose } from "./host-stopped.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";
import { freePort } from "./testing/rpc-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADA = "a".repeat(64);
const BO = "b".repeat(64);
const CY = "c".repeat(64);
const io = { out() {}, err() {} };
const quiet = { log() {}, error() {} };
const fails = (code, stdout = "") => Object.assign(new Error("Could not find service"), { code, stdout });

/** systemd's and launchd's idea of running and starting at login. */
async function machine(t, platform) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bh-stopped-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const linux = platform === "linux";
  const server = linux ? "buzz-host.service" : "com.buzz-host.server";
  const agent = (p) => (linux ? `buzz-agent@${p}.service` : `com.buzz-host.agent.${p}`);
  const plists = path.join(home, "Library/LaunchAgents");
  const running = new Set();
  const enabled = new Set(); // linux
  const disabled = new Set(); // launchd's overrides; else a plist in the folder is what counts
  const run = async (cmd, args) => {
    if (cmd === "systemctl") {
      const [, verb, ...rest] = args;
      const unit = rest.at(-1);
      if (verb === "is-active" && !running.has(unit)) throw fails(3, "inactive\n");
      if (verb === "is-active") return { stdout: "active\n" };
      if (verb === "is-enabled" && !enabled.has(unit)) throw fails(1, "disabled\n");
      if (verb === "is-enabled") return { stdout: "enabled\n" };
      if (verb === "enable") enabled.add(unit);
      if (verb === "disable") enabled.delete(unit);
      if (verb === "start" || verb === "restart") running.add(unit);
      if (verb === "stop") running.delete(unit);
      return { stdout: "" };
    }
    assert.equal(cmd, "launchctl");
    const label = args[1].split("/").pop();
    if (args[0] === "print" && !running.has(label)) throw fails(113);
    if (args[0] === "print") return { stdout: "state = running\n" };
    if (args[0] === "disable") disabled.add(label);
    if (args[0] === "enable") disabled.delete(label);
    if (args[0] === "bootout") running.delete(label);
    if (args[0] === "bootstrap") {
      const name = path.basename(args[2], ".plist");
      await fs.access(args[2]);
      if (disabled.has(name)) throw fails(5);
      running.add(name);
    }
    return { stdout: "" };
  };
  const host = createHost({ home, platform, uid: 501, env: { HOME: home }, run, fetchImpl: async () => ({ ok: true }) });
  await fs.mkdir(plists, { recursive: true });
  if (linux) enabled.add(server);
  else await fs.writeFile(path.join(plists, `${server}.plist`), "<plist/>");
  running.add(server);
  for (const pubkey of [ADA, BO, CY]) {
    const dir = path.join(home, ".local/share/buzz-host/agents", pubkey);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ pubkey, name: pubkey[0], runtime: "hermes", activated: true }));
    if (pubkey === CY) continue; // never started here
    await host.services.enable(pubkey);
    running.add(agent(pubkey));
  }
  const state = (set) => [server, ...[ADA, BO, CY].map(agent)].map((u) => (set.has(u) ? "1" : "0")).join("");
  return {
    home,
    host,
    /** buzz-host, Ada, Bo, Cy: running now, as 1 or 0. */
    running: () => state(running),
    /** What runs after a reboot and a new login. */
    async login() {
      running.clear();
      if (linux) for (const unit of enabled) running.add(unit);
      else for (const file of await fs.readdir(plists)) if (!disabled.has(path.basename(file, ".plist"))) running.add(path.basename(file, ".plist"));
      return state(running);
    },
    /** What buzz-host does when it starts. */
    boot: () => startedAgain({ home, services: host.services, activated: [ADA, BO, CY], log: quiet }),
    stopped: () => stoppedOnPurpose({ home, services: host.services }),
  };
}

for (const platform of ["linux", "darwin"]) {
  test(`${platform}: after \`down\`, nothing starts at login until buzz-host is started again`, async (t) => {
    const m = await machine(t, platform);
    assert.equal(await m.login(), "1110");
    assert.equal(await m.stopped(), false);
    await runDown([], m.host, io);
    assert.equal(m.running(), "0000");
    assert.equal(await m.stopped(), true);
    assert.equal(await m.login(), "0000");
    await runDown([], m.host, io); // once more: it still knows who started at login

    await runRestart([], m.host, io, { healthTimeoutMs: 500 });
    await m.boot();
    assert.equal(m.running(), "1000", "starting buzz-host starts no agent by itself");
    assert.equal(await m.stopped(), false);
    assert.equal(await m.login(), "1110", "as before `down`: Cy didn't start at login then either");
  });

  test(`${platform}: a crash isn't "stopped on purpose", and --keep-agents leaves the agents as they are`, async (t) => {
    const m = await machine(t, platform);
    await m.host.services.server.stop(); // no `down`
    assert.equal(await m.stopped(), false);
    assert.equal(await m.login(), "1110");
    await runDown(["--keep-agents"], m.host, io);
    assert.equal(m.running(), "0110");
    assert.equal(await m.login(), "0110");
    await runDown(["a"], m.host, io);
    assert.equal(await m.login(), "0110", "naming an agent stops it until the next login");
  });
}

test("a `down` that is cut short is known, and keeps everything from starting at login", async (t) => {
  const m = await machine(t, "linux");
  m.host.services.stop = async () => {
    throw new Error("timed out");
  };
  await assert.rejects(runDown([], m.host, io), /timed out/);
  assert.equal(await m.stopped(), true);
  assert.equal(await m.login(), "0000");
});

test("`down` stops everything even when it can't turn off starting at login, and says so", async (t) => {
  const m = await machine(t, "linux");
  m.host.services.server.disable = async () => {
    throw new Error("read-only file system");
  };
  const lines = [];
  await runDown([], m.host, { out: (l) => lines.push(l), err: (l) => lines.push(l) });
  assert.equal(m.running(), "0000");
  assert.match(lines[0], /may start again at the next login: read-only file system/);
  assert.doesNotMatch(lines.join("\n"), /stays stopped/);
});

test("an unreadable note still means stopped on purpose", async (t) => {
  const m = await machine(t, "linux");
  await runDown([], m.host, io);
  await fs.writeFile(path.join(m.home, ".local/share/buzz-host/stopped.json"), "{");
  assert.equal(await m.stopped(), true);
  await m.host.services.server.start();
  assert.equal(await m.stopped(), false, "running, whatever the note says");
  await m.boot();
  assert.equal(await m.login(), "1111", "nobody knows who started at login: all of them do");
  await m.host.services.server.stop();
  assert.equal(await m.stopped(), false, "the note is gone");
});

test("what can't be turned on again at login is tried again: the note stays until then", async (t) => {
  const m = await machine(t, "linux");
  await runDown([], m.host, io);
  const { enable } = m.host.services;
  m.host.services.enable = async () => {
    throw new Error("timed out");
  };
  assert.equal(await m.boot(), false);
  m.host.services.enable = enable;
  assert.equal(await m.boot(), true);
  assert.equal(await m.login(), "1110");
});

test("status says that it was stopped on purpose, and only then", async (t) => {
  const m = await machine(t, "linux");
  const status = async () => {
    const lines = [];
    await runStatus([], m.host, { out: (l) => lines.push(l), err() {} });
    return lines.join("\n");
  };
  await m.host.services.server.stop();
  assert.doesNotMatch(await status(), /on purpose/);
  await runDown([], m.host, io);
  assert.match(await status(), /stopped on purpose: .* gets no updates/);
});

test("buzz-host itself, however it is started: it and its agents start at login again", { timeout: 60_000 }, async (t) => {
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join("/tmp", "bh-st-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const bin = path.join(tmp, "bin");
  const run = path.join(tmp, "run");
  const data = path.join(home, ".local/share/buzz-host");
  for (const d of [bin, run, path.join(home, ".config/buzz-host"), path.join(data, "agents", ADA)]) await fs.mkdir(d, { recursive: true, mode: 0o700 });
  const calls = path.join(tmp, "calls");
  for (const name of ["systemctl", "launchctl"]) await fs.writeFile(path.join(bin, name), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
  const guestPort = await freePort();
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ guestPort, discovery: false, iroh: false }));
  await fs.writeFile(path.join(data, "agents", ADA, "meta.json"), JSON.stringify({ pubkey: ADA, name: "Ada", owner: BO, runtime: "hermes", runner: "host", activated: true }));
  const note = path.join(data, "stopped.json");
  await fs.writeFile(note, JSON.stringify({ agents: [ADA, CY] })); // Cy was deleted since
  let output = "";
  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  defer(() => stopChild(child));
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 400 && !output.includes("guest listening") && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(output, /guest listening/);
  await assert.rejects(fs.access(note), "the note is gone");
  if (process.platform !== "linux") return;
  const enables = (await fs.readFile(calls, "utf8")).split("\n").filter((l) => l.startsWith("--user enable"));
  assert.deepEqual(enables, ["--user enable buzz-host.service", `--user enable buzz-agent@${ADA}.service`]);
});
