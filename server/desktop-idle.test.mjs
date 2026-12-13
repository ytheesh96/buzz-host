// buzz-host stops the owner's agent desktops after `desktopIdleMs` with no
// viewer, no take-over and no computer tool use (guests' desktops already had
// `guestDesktopIdleMs`); one in use is left running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pk = (n) => n.toString(16).padStart(64, "0");

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("buzz-host stops an owner's idle desktop and leaves one in use", { skip: process.platform !== "linux", timeout: 60_000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-idle-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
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
  const launchers = [];
  t.after(() => {
    for (const p of launchers)
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {}
  });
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
  const idle = await addDesktop(1);
  const busy = await addDesktop(2);
  // The busy one keeps "using a computer tool" (activity.json, as computer.mjs writes it).
  const use = () => fs.writeFile(path.join(busy.dir, "desktop", "activity.json"), JSON.stringify({ at: Date.now(), tool: "click" }));
  await use();
  const using = setInterval(() => void use(), 200);
  t.after(() => clearInterval(using));

  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp, BUZZHOST_DESKTOP_SWEEP_MS: "200" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const read = () => fs.readFile(stopped, "utf8").catch(() => "");
  const deadline = Date.now() + 20_000;
  while (!(await read()).includes(idle.pubkey) && child.exitCode === null && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
  assert.ok((await read()).includes(idle.pubkey), `the idle desktop was stopped:\n${output}`);
  assert.match(output, new RegExp(`desktop idle stop: agent=${idle.pubkey.slice(0, 8)}`));
  // A few more sweeps: the one in use stays up.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.ok(!(await read()).includes(busy.pubkey), "the desktop in use kept running");
  await fs.access(path.join(busy.dir, "desktop", "launcher.pid"));
  await assert.rejects(fs.access(path.join(idle.dir, "desktop", "launcher.pid")));
});
