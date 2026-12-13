import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CUA_RELEASES,
  cuaAssetUrl,
  cuaDriverDir,
  cuaRelease,
  defaultCuaDriver,
  DESKTOP_PROGRAMS,
  installCommand,
  installHint,
  missingDesktopPrograms,
  packageManager,
} from "./requirements.mjs";
import { preflight, which } from "./desktop.mjs";

test("cua-driver: one pinned release per Linux CPU, at a per-arch path", () => {
  assert.deepEqual(Object.keys(CUA_RELEASES).sort(), ["arm64", "x64"]);
  for (const r of Object.values(CUA_RELEASES)) assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.match(CUA_RELEASES.arm64.asset, /-linux-arm64\.tar\.gz$/);
  assert.match(CUA_RELEASES.x64.asset, /-linux-x86_64\.tar\.gz$/);
  assert.equal(cuaRelease("ia32"), null);
  assert.equal(cuaRelease("__proto__"), null);
  // x64 keeps the folder name existing installs already use.
  assert.equal(defaultCuaDriver("/h", "x64"), "/h/.local/share/buzz-host/tools/cua-driver-0.55.0-linux-x64/cua-driver");
  assert.equal(cuaDriverDir("/h", "arm64"), "/h/.local/share/buzz-host/tools/cua-driver-0.55.0-linux-arm64");
  assert.equal(
    cuaAssetUrl(CUA_RELEASES.arm64.asset),
    "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.55.0/cua-driver-rs-0.55.0-linux-arm64.tar.gz",
  );
});

test("missing programs map to one pacman or apt command, deduplicated", () => {
  const have = new Set(["xauth", "xprop", "setxkbmap", "xsetroot", "dbus-run-session", "bwrap", "pacman"]);
  const w = (n) => have.has(n);
  const missing = missingDesktopPrograms(w);
  assert.deepEqual(missing.map((p) => p.cmd), ["Xvnc", "xdpyinfo", "xset", "xfsettingsd", "xfwm4", "xfdesktop", "xfce4-panel", "chromium"]);
  assert.equal(packageManager(w), "pacman");
  assert.equal(
    installCommand("pacman", missing),
    "sudo pacman -S --needed tigervnc xorg-xdpyinfo xorg-xset xfce4-settings xfwm4 xfdesktop xfce4-panel chromium",
  );
  assert.equal(
    installCommand("apt", missing),
    "sudo apt-get install -y tigervnc-standalone-server x11-utils x11-xserver-utils xfce4-settings xfwm4 xfdesktop4 xfce4-panel chromium",
  );
  assert.match(installHint(null, missing), /^install the packages that provide: Xvnc, xdpyinfo/);
  assert.equal(installCommand("pacman", []), null);
  // Any supported browser satisfies the browser requirement, under any distro's name.
  for (const b of ["firefox", "brave-browser", "chromium-browser", "google-chrome"])
    assert.ok(!missingDesktopPrograms((n) => n === b).some((p) => p.cmd === "chromium"), b);
  // For a start, the browser is left out (doctor still lists it).
  assert.ok(!missingDesktopPrograms(() => false, { browser: false }).some((p) => p.cmd === "chromium"));
  assert.equal(packageManager((n) => n === "apt-get"), "apt");
  assert.equal(packageManager(() => false), null);
});

test("preflight: names what's missing with the install command, then the driver", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-desk-pre-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const stub = (name) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  stub("pacman");
  stub("bwrap");
  fs.writeFileSync(path.join(bin, "xauth"), ""); // not executable: doesn't count
  const driver = path.join(dir, "cua-driver");
  const first = preflight({ searchPath: bin, driver });
  assert.match(first, /^desktop: missing Xvnc, xauth, /);
  assert.match(first, /run `sudo pacman -S --needed tigervnc xorg-xauth .* xfce4-panel`$/);
  assert.ok(!first.includes("bubblewrap"));
  assert.ok(!first.includes("chromium"), "no browser does not block a start (doctor warns)");

  for (const p of DESKTOP_PROGRAMS) stub(p.cmd);
  fs.chmodSync(path.join(bin, "xauth"), 0o755); // writeFileSync keeps an existing file's mode
  assert.equal(which("Xvnc", `/nonexistent:${bin}`), path.join(bin, "Xvnc"));
  assert.match(preflight({ searchPath: bin, driver }), /cua-driver is not installed .*buzz-host desktop install-driver/);
  fs.writeFileSync(driver, "", { mode: 0o755 });
  // No browser on this PATH at all: it still starts.
  assert.equal(preflight({ searchPath: bin, driver }), null);
});
