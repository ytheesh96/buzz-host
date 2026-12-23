// node --test server/desktop/
// A desktop stopped under a live computer client (Stop, or the idle sweep) is
// started again by the next computer tool call: the client notices its driver
// is gone, drops its old cua-driver MCP process and connects to a new one.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const bwrapWorks = spawnSync("bwrap", ["--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "true"]).status === 0;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-computer-restart-"));
const killed = [];
after(() => {
  for (const pid of killed) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  fs.rmSync(root, { recursive: true, force: true });
});
// A stand-in cua-driver: `serve --socket S` makes S and waits; `mcp` answers
// initialize and every tools/call with its own pid.
const fake = path.join(root, "fake-cua.mjs");
fs.writeFileSync(
  fake,
  `import fs from "node:fs";
import readline from "node:readline";
const [cmd, , sock] = process.argv.slice(2);
if (cmd === "serve") {
  fs.writeFileSync(sock, "");
  setInterval(() => {}, 1 << 30);
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.id === undefined) return;
    // Closes its input but lives on, as a client that is just going away: the next write to it fails.
    if (m.params?.name === "deaf") { fs.closeSync(0); setInterval(() => {}, 1 << 30); }
    const result = m.method === "tools/call" ? { content: [{ type: "text", text: String(process.pid) }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  });
}
`,
);
const driver = path.join(root, "cua-driver");
fs.writeFileSync(driver, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
process.env.BUZZHOST_DESKTOP_ROOT = root;
process.env.BUZZHOST_DESKTOP_RUN = path.join(root, "run");
process.env.BUZZHOST_CUA_DRIVER = driver;
const desktop = await import("./desktop.mjs");
const { createComputer } = await import("./computer.mjs");

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

test("a computer tool call after the desktop stopped starts its driver again", { skip: !bwrapWorks && "needs bwrap", timeout: 30_000 }, async () => {
  const pubkey = "d".repeat(64);
  const dir = desktop.desktopDir(pubkey);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(desktop.socketDir(pubkey), { recursive: true });
  // A running desktop (as status() sees one), so start() only starts the driver.
  const launcher = spawn("sleep", ["1000"], { detached: true, stdio: "ignore" });
  killed.push(launcher.pid);
  fs.writeFileSync(path.join(dir, "launcher.pid"), String(launcher.pid));
  fs.writeFileSync(path.join(dir, "env"), "DISPLAY=:99");
  fs.writeFileSync(path.join(desktop.socketDir(pubkey), "rfb.sock"), "");

  const computer = createComputer(pubkey);
  const pidOf = (r) => Number(r.content[0].text);
  const first = await computer.call("click", {});
  assert.ok(!first.isError, JSON.stringify(first));
  killed.push(pidOf(first));
  const serve1 = Number(fs.readFileSync(path.join(dir, "cua.pid"), "utf8").split(" ")[0]);
  killed.push(serve1);
  assert.equal(desktop.status(pubkey).driver, true);

  // The driver goes, as a stop takes it; the client's MCP process does not.
  process.kill(-serve1, "SIGKILL");
  while (alive(serve1)) await new Promise((r) => setTimeout(r, 20));
  assert.equal(desktop.status(pubkey).driver, false);
  assert.ok(alive(pidOf(first)), "the old client is still up");

  const second = await computer.call("click", {});
  assert.ok(!second.isError, JSON.stringify(second));
  killed.push(pidOf(second));
  const serve2 = Number(fs.readFileSync(path.join(dir, "cua.pid"), "utf8").split(" ")[0]);
  killed.push(serve2);
  assert.notEqual(pidOf(second), pidOf(first), "a new driver client answered");
  assert.notEqual(serve2, serve1, "a new driver was started");
  assert.equal(desktop.status(pubkey).driver, true);
  for (let i = 0; i < 50 && alive(pidOf(first)); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(pidOf(first)), false, "the old client was stopped");

  // A client that no longer reads: the call fails, buzz-host lives, and the next call gets a new one.
  const third = await computer.call("deaf", {});
  assert.ok(!third.isError, JSON.stringify(third));
  const failed = await computer.call("click", {});
  assert.match(failed.content[0].text, /driver stopped/);
  const fourth = await computer.call("click", {});
  assert.ok(!fourth.isError, JSON.stringify(fourth));
  killed.push(pidOf(fourth));
  assert.notEqual(pidOf(fourth), pidOf(third));
  computer.close();
});
