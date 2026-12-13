// node --test server/desktop/
// start() and stop() of one agent's desktop are serialised across processes
// (buzz-host and the agent's MCP process both call them), and a stop only
// clears the records of the processes it stopped: before, a start that ran
// while a stop was waiting on Xfce left a desktop or cua-driver running with
// its pid file deleted, so nothing could ever stop it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-desktop-lock-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.BUZZHOST_DESKTOP_ROOT = root;
process.env.BUZZHOST_DESKTOP_RUN = path.join(root, "run");
const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), "desktop.mjs");
const { stop, clearStopped, desktopDir, socketDir, withDesktopLock } = await import("./desktop.mjs");

const exists = (f) => fs.existsSync(f);

test("stop() waits while another process holds the agent's desktop lock", { timeout: 30_000 }, async () => {
  const pubkey = "a".repeat(64);
  const ready = path.join(root, "held");
  // Another process (as computer.mjs would be, starting the desktop) holds it for 1.5 s.
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const d = await import(${JSON.stringify(DESKTOP)});
       await d.withDesktopLock(${JSON.stringify(pubkey)}, async () => {
         (await import("node:fs")).writeFileSync(${JSON.stringify(ready)}, "1");
         await new Promise((r) => setTimeout(r, 1500));
       });`,
    ],
    { env: { ...process.env }, stdio: "inherit" },
  );
  const exited = new Promise((r) => child.on("exit", r));
  while (!exists(ready)) await new Promise((r) => setTimeout(r, 20));
  const t0 = Date.now();
  await stop(pubkey);
  const waited = Date.now() - t0;
  assert.equal(await exited, 0);
  assert.ok(waited >= 1000, `stop ran while the lock was held (waited ${waited} ms)`);
  assert.equal(exists(path.join(desktopDir(pubkey), "lifecycle.lock")), false, "released");
});

test("a lock left by a process that died is taken over, not waited on", { timeout: 10_000 }, async () => {
  const pubkey = "b".repeat(64);
  const dir = desktopDir(pubkey);
  fs.mkdirSync(dir, { recursive: true });
  const dead = spawn("true");
  await new Promise((r) => dead.on("exit", r));
  fs.writeFileSync(path.join(dir, "lifecycle.lock"), `${dead.pid}\n`);
  const t0 = Date.now();
  await stop(pubkey);
  assert.ok(Date.now() - t0 < 3000);
  // And calls in one process queue behind each other.
  const order = [];
  await Promise.all([
    withDesktopLock(pubkey, async () => {
      order.push("a+");
      await new Promise((r) => setTimeout(r, 200));
      order.push("a-");
    }),
    withDesktopLock(pubkey, async () => order.push("b")),
  ]);
  assert.ok(["a+,a-,b", "b,a+,a-"].includes(order.join()), `overlapped: ${order}`);
});

test("clearStopped removes only the records of what the stop stopped", () => {
  const pubkey = "c".repeat(64);
  const dir = desktopDir(pubkey);
  const run = socketDir(pubkey);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(run, { recursive: true });
  const files = {
    launcher: path.join(dir, "launcher.pid"),
    env: path.join(dir, "env"),
    rfb: path.join(run, "rfb.sock"),
    cua: path.join(dir, "cua.pid"),
    cuaSock: path.join(run, "cua.sock"),
  };
  const write = (launcher, cua) => {
    fs.writeFileSync(files.launcher, launcher);
    fs.writeFileSync(files.env, "DISPLAY=:91");
    fs.writeFileSync(files.rfb, "");
    fs.writeFileSync(files.cua, cua);
    fs.writeFileSync(files.cuaSock, "");
  };

  // A new desktop came up meanwhile; the stopped cua-driver's record is unchanged.
  write("333 9", "222 8");
  clearStopped(pubkey, { launcher: "111 7", driver: "222 8" });
  assert.deepEqual([files.launcher, files.env, files.rfb].map(exists), [true, true, true]);
  assert.deepEqual([files.cua, files.cuaSock].map(exists), [false, false]);

  // A new cua-driver meanwhile: its record stays, the stopped desktop's goes.
  write("111 7", "444 6");
  clearStopped(pubkey, { launcher: "111 7", driver: "222 8" });
  assert.deepEqual([files.launcher, files.env, files.rfb].map(exists), [false, false, false]);
  assert.deepEqual([files.cua, files.cuaSock].map(exists), [true, true]);

  // Nothing was recorded and nothing new appeared: leftovers go.
  for (const f of Object.values(files)) fs.rmSync(f, { force: true });
  fs.writeFileSync(files.env, "x");
  fs.writeFileSync(files.cuaSock, "");
  clearStopped(pubkey, { launcher: null, driver: null });
  assert.deepEqual([files.env, files.cuaSock].map(exists), [false, false]);
});
