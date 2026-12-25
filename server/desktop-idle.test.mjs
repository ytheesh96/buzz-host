// buzz-host stops the owner's agent desktops after `desktopIdleMs` with no
// viewer, no take-over and no computer tool use (guests' desktops already had
// `guestDesktopIdleMs`); one in use is left running, also when its use starts
// after the sweep picked it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./file-lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The digits first: a desktop's sockets are in a folder named after the first 16.
const pk = (n) => n.toString(16).padEnd(64, "0");

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const options = { skip: process.platform !== "linux", timeout: 60_000 };

/** A home for a buzz-host with `desktopIdleMs` 1500, stand-in desktops in it, and that buzz-host. */
async function setup(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-idle-"));
  const launchers = [];
  let child;
  let exited;
  // One hook, the folder last: a hook that throws skips the ones after it, and
  // removing a folder that is still written to can throw.
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    for (const p of launchers)
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {}
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  await Promise.all([home, run, bin].map((d) => fs.mkdir(d, { mode: 0o700 })));
  for (const name of ["systemctl", "launchctl"])
    await fs.writeFile(path.join(bin, name), `#!/bin/sh\ncase "$*" in *is-active*) echo active ;; esac\n`, { mode: 0o755 });
  const port = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    JSON.stringify({ port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false, desktopIdleMs: 1500 }),
  );
  const agents = path.join(home, ".local/share/buzz-host/agents");
  const stopped = path.join(tmp, "stopped.log");
  // A stand-in running desktop (as desktop.status() sees one) whose launcher logs its SIGTERM.
  const addDesktop = async (n) => {
    const pubkey = pk(n);
    const dir = path.join(agents, pubkey);
    await fs.mkdir(path.join(dir, "desktop"), { recursive: true });
    await fs.writeFile(path.join(dir, "key"), `${"1".repeat(64)}\n`);
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
    await fs.writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({ pubkey, name: `D${n}`, owner: pk(9), community: "ws://127.0.0.1:9", runner: "host", runtime: "claude", desktop: true }),
    );
    const launcher = spawn("bash", ["-c", `trap 'echo ${pubkey} >> "${stopped}"; exit 0' TERM; sleep 1000 & wait $!`], {
      detached: true,
      stdio: "ignore",
    });
    launcher.unref();
    launchers.push(launcher);
    await fs.writeFile(path.join(dir, "desktop", "launcher.pid"), String(launcher.pid));
    await fs.writeFile(path.join(dir, "desktop", "env"), "DISPLAY=:99\n");
    const sockets = path.join(run, "buzz-host", "desktop", pubkey.slice(0, 16));
    await fs.mkdir(sockets, { recursive: true });
    await fs.writeFile(path.join(sockets, "rfb.sock"), "");
    return { pubkey, dir };
  };
  let output = "";
  const start = () => {
    child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp, BUZZHOST_DESKTOP_SWEEP_MS: "200" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    exited = new Promise((resolve) => child.on("exit", resolve));
  };
  const until = async (what, check) => {
    const deadline = Date.now() + 20_000;
    while (!(await check())) {
      assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
      assert.ok(Date.now() < deadline, `${what}:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return {
    addDesktop,
    start,
    until,
    output: () => output,
    stopped: () => fs.readFile(stopped, "utf8").catch(() => ""),
  };
}

const exists = (file) => fs.access(file).then(() => true, () => false);

/** The agent uses its computer (activity.json, as recordUse() writes it: put in
 *  place whole, so buzz-host never reads half of it). Dated an hour ahead: in
 *  use for the whole test, however slow the computer is. */
async function use({ dir }) {
  const file = path.join(dir, "desktop", "activity.json");
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ at: Date.now() + 3600_000, tool: "click" }));
  await fs.rename(`${file}.tmp`, file);
}

test("buzz-host stops an owner's idle desktop and leaves one in use", options, async (t) => {
  const { addDesktop, start, until, output, stopped } = await setup(t);
  const idle = await addDesktop(1);
  const busy = await addDesktop(2);
  await use(busy);
  start();
  await until("the idle desktop was stopped", async () => !(await exists(path.join(idle.dir, "desktop", "launcher.pid"))));
  assert.ok((await stopped()).includes(idle.pubkey));
  assert.match(output(), new RegExp(`desktop idle stop: agent=${idle.pubkey.slice(0, 8)}`));
  // A few more sweeps: the one in use stays up.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.ok(!(await stopped()).includes(busy.pubkey), `the desktop in use kept running:\n${output()}`);
  assert.ok(await exists(path.join(busy.dir, "desktop", "launcher.pid")));
});

test("a desktop that comes into use while its idle stop waits is left running", options, async (t) => {
  const { addDesktop, start, until, output, stopped } = await setup(t);
  const desk = await addDesktop(3);
  // Its stop has to wait, as behind a start: this test holds the desktop's lock.
  await withFileLock(path.join(desk.dir, "desktop", "lifecycle"), async () => {
    start();
    await until("the sweep picked it", () => output().includes("desktop idle stop: agent="));
    await use(desk);
  });
  await until("the stop's turn came", async () => output().includes("in use again") || (await stopped()).includes(desk.pubkey));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.ok(!(await stopped()).includes(desk.pubkey), `the desktop in use kept running:\n${output()}`);
  assert.ok(await exists(path.join(desk.dir, "desktop", "launcher.pid")));
});
