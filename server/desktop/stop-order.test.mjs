// node --test server/desktop/
// stop() closes an agent desktop in order (browser, cua-driver, Xfce clients,
// panel, then the bus and Xvnc), so nothing outlives its X server: signalling
// the launcher's whole group at once made xfdesktop and xfce4-panel abort in
// libwnck (SIGABRT + core dump) when Xvnc went first.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-desktop-order-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.BUZZHOST_DESKTOP_ROOT = root;
process.env.BUZZHOST_DESKTOP_RUN = path.join(root, "run");
const { stop, stopPlan, processTable } = await import("./desktop.mjs");

const P = (pid, ppid, sid, comm) => ({ pid, ppid, sid, comm });

test("stopPlan: the panel's clients and xfsettingsd first, then the panel; plumbing is left to the group", () => {
  const L = 100;
  const procs = [
    P(L, 1, L, "bash"),
    P(101, L, L, "Xvnc"),
    P(102, 101, L, "grep"),
    P(103, L, L, "bash"), // idle watcher
    P(104, 103, L, "sleep"),
    P(105, L, L, "dbus-run-sessio"),
    P(106, 105, L, "dbus-daemon"),
    P(107, 105, L, "xfce4-panel"),
    P(108, 107, L, "xfwm4"),
    P(109, 107, L, "xfdesktop"),
    P(110, 109, L, "thunar"),
    P(111, 107, L, "wrapper-2.0"),
    P(112, 1, L, "xfsettingsd"),
    P(113, 1, L, "xfconfd"), // started by the bus
    P(114, 1, L, "gvfsd"),
    P(200, 1, 200, "xfdesktop"), // another desktop
  ];
  const plan = stopPlan(procs, L);
  assert.deepEqual(plan.clients.sort(), [108, 109, 110, 112]);
  assert.deepEqual(plan.panel, [107]);
  // A launcher whose session never got as far as the panel.
  assert.deepEqual(stopPlan(procs.filter((p) => p.pid < 105), L), { clients: [], panel: [] });
});

// gdk-pixbuf loads images in a sandboxed helper that is a child of the program.
// Killed under a running panel or xfdesktop, the icon it was loading comes back
// empty and libwnck aborts (default_icon_at_size: assertion failed: (base)).
test("stopPlan: image loaders are left to the program they belong to; a sandboxed app is closed", () => {
  const L = 100;
  const plan = stopPlan(
    [
      P(L, 1, L, "bash"),
      P(105, L, L, "dbus-run-sessio"),
      P(106, 105, L, "dbus-daemon"),
      P(107, 105, L, "xfce4-panel"),
      P(108, 107, L, "xfwm4"),
      P(120, 108, L, "bwrap"), // xfwm4's loader
      P(121, 120, L, "bwrap"),
      P(122, 121, L, "glycin-image-rs"),
      P(109, 107, L, "xfdesktop"),
      P(130, 109, L, "bwrap"), // xfdesktop's loader
      P(131, 130, L, "bwrap"),
      P(132, 131, L, "glycin-image-rs"),
      P(140, 107, L, "bwrap"), // the panel's own loader
      P(141, 140, L, "bwrap"),
      P(142, 141, L, "glycin-svg"),
      P(150, 107, L, "bwrap"), // one that is still starting
      P(160, 107, L, "bwrap"), // an app opened from the panel, in a sandbox
      P(161, 160, L, "bwrap"),
      P(162, 161, L, "someapp"),
    ],
    L,
  );
  assert.deepEqual(plan.clients.sort(), [108, 109, 160, 161, 162]);
  assert.deepEqual(plan.panel, [107]);
});

test("processTable reads pid, ppid, session and a comm with spaces or parens", () => {
  const proc = path.join(root, "proc");
  const stat = (pid, text) => {
    fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), "stat"), text);
  };
  stat(10, "10 (dbus-run-sessio) S 9 9 9 0 -1 4194560 0 0");
  stat(11, "11 (a (b) c) S 10 9 9 0 -1 0");
  stat(12, "12 (gone) Z 10 9 9 0 -1 0");
  fs.mkdirSync(path.join(proc, "self"), { recursive: true });
  assert.deepEqual(
    processTable(proc).sort((a, b) => a.pid - b.pid),
    [
      { pid: 10, ppid: 9, sid: 9, comm: "dbus-run-sessio" },
      { pid: 11, ppid: 10, sid: 9, comm: "a (b) c" },
    ],
  );
});

// A stand-in for launcher.sh's process tree, built from scripts whose names
// (their comm) match the real programs. Each logs the signal it gets.
test("stop() signals the Xfce clients, then the panel, and Xvnc last", { timeout: 30_000 }, async () => {
  const bin = path.join(root, "bin");
  const log = path.join(root, "order.log");
  fs.mkdirSync(bin, { recursive: true });
  const prog = (name, body = "") =>
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/bash\ntrap 'echo "${name}" >> "${log}"; exit 0' TERM\n${body}\nsleep 1000 & wait $!\nsleep 1000 & wait $!\n`,
      { mode: 0o755 },
    );
  prog("Xvnc");
  prog("xfwm4");
  prog("xfdesktop");
  prog("wrapper-2.0");
  prog("xfsettingsd");
  prog("dbus-daemon");
  // `exec xfce4-panel`, as the launcher's session script does.
  prog("xfce4-panel", `"${bin}/xfwm4" & "${bin}/xfdesktop" & "${bin}/wrapper-2.0" &`);
  fs.writeFileSync(
    path.join(bin, "dbus-run-session"),
    `#!/bin/bash\n"${bin}/dbus-daemon" & d=$!\n"${bin}/xfce4-panel"\nkill $d\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bin, "launcher"),
    `#!/bin/bash\n"${bin}/Xvnc" & x=$!\ntrap 'kill $x 2>/dev/null' EXIT\n` +
      `("${bin}/xfsettingsd" &)\n"${bin}/dbus-run-session"\n`,
    { mode: 0o755 },
  );
  const pubkey = "c".repeat(64);
  const dir = path.join(root, pubkey, "desktop");
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(path.join(bin, "launcher"), [], { detached: true, stdio: "ignore" });
  child.unref();
  fs.writeFileSync(path.join(dir, "launcher.pid"), String(child.pid));
  // Wait until the whole tree is up.
  const want = ["Xvnc", "xfwm4", "xfdesktop", "wrapper-2.0", "xfsettingsd", "dbus-daemon", "xfce4-panel"];
  for (let i = 0; i < 100; i++) {
    const comms = processTable().filter((p) => p.sid === child.pid).map((p) => p.comm);
    if (want.every((w) => comms.includes(w))) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await stop(pubkey);
  const order = fs.readFileSync(log, "utf8").trim().split("\n");
  const at = (n) => order.indexOf(n);
  for (const n of ["xfwm4", "xfdesktop", "xfsettingsd"]) {
    assert.ok(at(n) >= 0, `${n} got SIGTERM`);
    assert.ok(at(n) < at("xfce4-panel"), `${n} before the panel: ${order}`);
  }
  assert.ok(at("xfce4-panel") < at("Xvnc"), `the panel before Xvnc: ${order}`);
  // The real panel ends its own plugins; this stand-in leaves its to the group.
  assert.ok(at("wrapper-2.0") > at("xfce4-panel"), `plugin wrappers are left to the panel: ${order}`);
  const left = processTable().filter((p) => p.sid === child.pid);
  assert.equal(left.length, 0, `nothing left in the session: ${JSON.stringify(left)}`);
});
