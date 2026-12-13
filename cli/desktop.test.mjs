// `buzz-host desktop install-driver`: checksum-pinned download into the
// per-arch tools folder, against a local tarball served by a fake fetch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { installDriver, runDesktop } from "./desktop.mjs";

async function fixture(t, arch = "arm64") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-cua-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, "src", `cua-driver-rs-0.55.0-linux-${arch}`);
  await fs.mkdir(path.join(src, "wayland-helper"), { recursive: true });
  await fs.writeFile(path.join(src, "cua-driver"), "#!/bin/sh\necho cua\n", { mode: 0o755 });
  await fs.writeFile(path.join(src, "libcua_driver_sdk.so"), "so");
  const tarball = path.join(dir, "asset.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", path.dirname(src), path.basename(src)]);
  const bytes = await fs.readFile(tarball);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const home = path.join(dir, "home");
  await fs.mkdir(home);
  const fetched = [];
  const host = {
    platform: "linux",
    arch,
    home,
    fs,
    run: promisify(execFile),
    fetchImpl: async (url) => {
      fetched.push(url);
      return new Response(bytes, { status: 200 });
    },
  };
  const release = { asset: `cua-driver-rs-0.55.0-linux-${arch}.tar.gz`, sha256 };
  return { host, home, release, fetched, sha256 };
}

const io = () => {
  const o = { lines: [], out: (s = "") => o.lines.push(s), err: () => {} };
  return o;
};

test("install-driver: checks the sha256 and unpacks into the arch's folder", async (t) => {
  const { host, home, release, fetched } = await fixture(t, "arm64");
  const out = await installDriver(host, { releases: { arm64: release } });
  const dest = path.join(home, ".local/share/buzz-host/tools/cua-driver-0.55.0-linux-arm64");
  assert.deepEqual(out, { path: path.join(dest, "cua-driver"), version: "0.55.0", arch: "arm64", alreadyInstalled: false });
  assert.deepEqual(fetched, ["https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.55.0/cua-driver-rs-0.55.0-linux-arm64.tar.gz"]);
  assert.equal((await fs.stat(out.path)).mode & 0o777, 0o700);
  assert.equal(await fs.readFile(path.join(dest, "libcua_driver_sdk.so"), "utf8"), "so");
  // No temp folder left behind.
  assert.deepEqual(await fs.readdir(path.dirname(dest)), ["cua-driver-0.55.0-linux-arm64"]);

  // Second run: nothing to do, no download.
  const again = await installDriver(host, { releases: { arm64: release } });
  assert.equal(again.alreadyInstalled, true);
  assert.equal(fetched.length, 1);
  // --force replaces it.
  await fs.writeFile(path.join(dest, "stale"), "x");
  assert.equal((await installDriver(host, { force: true, releases: { arm64: release } })).alreadyInstalled, false);
  await assert.rejects(fs.access(path.join(dest, "stale")));
});

test("install-driver: a checksum mismatch installs nothing", async (t) => {
  const { host, home, release } = await fixture(t, "x64");
  await assert.rejects(
    installDriver(host, { releases: { x64: { ...release, sha256: "0".repeat(64) } } }),
    /checksum mismatch for cua-driver-rs-0\.55\.0-linux-x64\.tar\.gz: expected 0{64}, got [0-9a-f]{64}; nothing installed/,
  );
  assert.deepEqual(await fs.readdir(path.join(home, ".local/share/buzz-host/tools")), []);
});

test("install-driver: refuses other CPUs, other OSes and failed downloads", async (t) => {
  const { host } = await fixture(t);
  await assert.rejects(installDriver({ ...host, arch: "ppc64" }), /no Linux build for this CPU \(ppc64\); only x64 and arm64/);
  await assert.rejects(installDriver({ ...host, platform: "darwin" }), /Linux hosts only/);
  await assert.rejects(
    installDriver({ ...host, fetchImpl: async () => new Response("nope", { status: 404 }) }),
    /download failed: .* answered 404/,
  );
});

test("buzz-host desktop: usage, unknown subcommand, human output", async (t) => {
  const { host, release } = await fixture(t, "arm64");
  const o = io();
  assert.equal(await runDesktop([], host, o), 2);
  assert.match(o.lines[0], /^Usage: buzz-host desktop install-driver/);
  await assert.rejects(runDesktop(["nope"], host, io()), /unknown desktop command "nope"/);
  // The real pinned hash won't match the fixture: the CLI surfaces the mismatch.
  await assert.rejects(runDesktop(["install-driver"], host, io()), /checksum mismatch/);
  await installDriver(host, { releases: { arm64: release } });
  const o2 = io();
  assert.equal(await runDesktop(["install-driver", "--json"], host, o2), 0);
  assert.equal(JSON.parse(o2.lines.join("\n")).alreadyInstalled, true);
});
