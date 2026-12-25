// `buzz-host update` end to end in a temporary HOME: install.sh installs
// fixture bundle 1.0.0, its `buzz-host up` installs it, then `update` installs
// 1.1.0 from a fake GitHub release server on 127.0.0.1. systemctl, loginctl
// and launchctl are fake scripts on PATH; buzz-host's /health is a server in
// this process. No network, no real services.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hostTarget, updatePaths } from "../server/host-update.mjs";
import { installedState } from "../server/host-update.mjs";
import { migrateFromGit, restoreScript } from "./migrate.mjs";
import {
  describeError,
  doctorGate,
  formatUpdate,
  newDoctorFailures,
  isNetworkError,
  NETWORK_RETRY_DELAYS_MS,
  parseUpdateArgs,
  runUpdate,
  update,
  withNetworkRetry,
} from "./update.mjs";

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = hostTarget();
const ASSET = `buzz-host-${TARGET}.tar.gz`;
const linuxOnly = { skip: process.platform !== "linux" || !TARGET ? "systemd fakes: linux only" : false };

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-update-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A bundle tarball laid out like make-bundle.sh's (no bundled Node: bin/buzz-host uses PATH's). */
async function makeTarball(dir, version, { build = "a", patch } = {}) {
  const top = `buzz-host-${version}-${TARGET}`;
  const stage = path.join(dir, `stage-${version}-${build}`, top);
  await fs.mkdir(path.join(stage, "bin"), { recursive: true });
  for (const item of ["deploy.sh", "server", "hermes-plugin", "agy-plugin", "cli"])
    await fs.cp(path.join(REPO, item), path.join(stage, item), {
      recursive: true,
      filter: (src) => !/\.test\.mjs$|test_.*\.py$|__pycache__/.test(src),
    });
  await fs.copyFile(path.join(REPO, "bin/buzz-host"), path.join(stage, "bin/buzz-host"));
  await fs.chmod(path.join(stage, "bin/buzz-host"), 0o755);
  await fs.writeFile(path.join(stage, "VERSION"), `${version}\n`);
  await fs.writeFile(path.join(stage, "TARGET"), `${TARGET}\n`);
  await fs.writeFile(path.join(stage, "BUNDLE_ID"), `${version} ${TARGET} ${build}\n`);
  if (patch) await patch(stage);
  const out = path.join(dir, `out-${version}-${build}`);
  await fs.mkdir(out, { recursive: true });
  const file = path.join(out, ASSET);
  await run("tar", ["-czf", file, "-C", path.dirname(stage), top]);
  const sha = createHash("sha256").update(await fs.readFile(file)).digest("hex");
  return { file, sha, version, bundleId: `${version} ${TARGET} ${build}` };
}

/** A fake GitHub: /repos/<repo>/releases plus asset downloads. `releases` is mutable. */
async function releaseServer(t) {
  const releases = [];
  const files = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/repos/ytheesh96/buzz-host/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(releases.map((r) => r.json)));
      return;
    }
    const tagged = url.pathname.match(/^\/repos\/ytheesh96\/buzz-host\/releases\/tags\/(.+)$/);
    if (tagged) {
      const hit = releases.find((r) => r.json.tag_name === decodeURIComponent(tagged[1]));
      res.writeHead(hit ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(hit?.json ?? { message: "Not Found" }));
      return;
    }
    const body = files.get(url.pathname);
    if (body === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(typeof body === "function" ? await body() : body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    /** Publish `bundle` as release v<version>; `sums` overrides SHA256SUMS. */
    async publish(bundle, { prerelease = false, sums } = {}) {
      const tag = `v${bundle.version}`;
      files.set(`/dl/${tag}/${ASSET}`, await fs.readFile(bundle.file));
      files.set(`/dl/${tag}/SHA256SUMS`, sums ?? `${bundle.sha}  ${ASSET}\n${"0".repeat(64)}  buzz-host-other.tar.gz\n`);
      releases.unshift({
        json: {
          tag_name: tag,
          draft: false,
          prerelease,
          published_at: new Date().toISOString(),
          html_url: `${base}/releases/${tag}`,
          assets: [
            { name: ASSET, browser_download_url: `${base}/dl/${tag}/${ASSET}` },
            { name: "SHA256SUMS", browser_download_url: `${base}/dl/${tag}/SHA256SUMS` },
          ],
        },
      });
    },
  };
}

/** Fake systemctl/loginctl/launchctl that log their arguments to $FAKE_LOG. */
async function fakeBin(dir) {
  const bin = path.join(dir, "fakebin");
  await fs.mkdir(bin, { recursive: true });
  for (const name of ["systemctl", "loginctl", "launchctl"]) {
    await fs.writeFile(
      path.join(bin, name),
      `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "$FAKE_LOG"\ncase "$*" in *show*buzz-host-iroh-gateway*) [ -e "$HOME/gwctl" ] && sh "$HOME/gwctl" show || printf 'ActiveState=inactive\\nMainPID=0\\n' ;; *restart*buzz-host-iroh-gateway*) exec sh "$HOME/gwctl" restart ;; *is-active*buzz-host-deploy*) echo inactive; exit 3 ;; *is-active*buzz-host.service*) [ -e "$HOME/server-down" ] && { echo inactive; exit 3; }; echo active ;; *restart*buzz-host.service*) rm -f "$HOME/server-down" ;; *is-active*) echo active ;; *is-enabled*) echo enabled ;; *show-user*) echo Linger=yes ;; esac\nexit 0\n`,
      { mode: 0o755 },
    );
  }
  return bin;
}

/** /health on a free port: answers 200 when `healthy()` says so. */
async function healthServer(t, healthy) {
  const server = createServer(async (req, res) => {
    const ok = req.url === "/health" && (await healthy());
    res.writeHead(ok ? 200 : 503);
    res.end(ok ? "ok\n" : "down\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

/** A temp HOME with 1.0.0 installed by install.sh and `buzz-host up`. */
async function setup(t, { service = false, patch } = {}) {
  const dir = await tmp(t);
  const home = path.join(dir, "home");
  await fs.mkdir(home);
  const bin = await fakeBin(dir);
  const releases = await releaseServer(t);
  const paths = updatePaths(home, {});
  const state = { healthy: async () => true };
  const guestPort = await healthServer(t, () => state.healthy());
  const env = {
    HOME: home,
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_RUNTIME_DIR: path.join(home, "run"),
    FAKE_LOG: path.join(dir, "fake.log"),
    BUZZ_HOST_RELEASE_API: releases.base,
    BUZZ_HOST_HEALTH_TIMEOUT_MS: "1500",
    CC: "false",
  };
  const v1 = await makeTarball(dir, "1.0.0", { patch });
  await run("sh", [path.join(REPO, "install.sh"), "--bundle", v1.file, "--sha256", v1.sha], { env });
  const bh = path.join(home, ".local/bin/buzz-host");
  const up = await run(bh, ["up", "--json", "--no-adapters", "--guest-port", String(guestPort), ...(service ? [] : ["--no-service"])], { env });
  assert.equal(JSON.parse(up.stdout).version, "1.0.0");
  await releases.publish(v1);
  const cli = async (args) => {
    try {
      const { stdout } = await run(bh, args, { env, timeout: 120_000 });
      return { code: 0, json: args.includes("--json") ? JSON.parse(stdout) : stdout };
    } catch (error) {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, json: args.includes("--json") ? JSON.parse(error.stdout) : error.stdout, stderr: error.stderr };
    }
  };
  const log = async () => (await fs.readFile(env.FAKE_LOG, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { dir, home, env, paths, releases, cli, log, state, v1, guestPort };
}

/** Everything `update --check` must leave alone. */
async function snapshot(paths) {
  const lib = await fs.readdir(paths.lib);
  return {
    runtime: (await fs.readdir(paths.runtime)).sort(),
    current: await fs.readlink(paths.current),
    stamp: await fs.readFile(paths.stamp, "utf8"),
    libMtime: (await fs.stat(path.join(paths.lib, "buzz-host.mjs"))).mtimeMs,
    lib: lib.sort(),
    status: await fs.readFile(paths.status, "utf8").catch(() => null),
  };
}

test("update argument parsing", () => {
  assert.deepEqual(parseUpdateArgs(["--check", "--json"]), { check: true, json: true, agents: true, service: true, adapters: true, scheduled: false });
  assert.equal(parseUpdateArgs(["--version", "0.2.0"]).tag, "v0.2.0");
  assert.equal(parseUpdateArgs(["--channel", "prerelease"]).channel, "prerelease");
  assert.equal(parseUpdateArgs(["--agent-wait", "5"]).agentWaitMs, 300_000);
  assert.throws(() => parseUpdateArgs(["--channel", "nightly"]), /stable or prerelease/);
  assert.throws(() => parseUpdateArgs(["--version", "latest"]), /release tag/);
  assert.throws(() => parseUpdateArgs(["--check", "--scheduled"]), /don't go together/);
  assert.throws(() => parseUpdateArgs(["--nope"]), /unknown option/);
  assert.equal(parseUpdateArgs(["--rollback"]).action, "rollback");
  assert.equal(parseUpdateArgs(["--enable-auto"]).action, "enable-auto");
  assert.equal(parseUpdateArgs(["--disable-auto"]).action, "disable-auto");
  assert.equal(parseUpdateArgs(["--migrate-from-git", "--check", "--version", "v1.2.3"]).action, "migrate");
  assert.equal(parseUpdateArgs(["--no-doctor"]).doctor, false);
  assert.equal(parseUpdateArgs(["--restart-gateway"]).restartGateway, true);
  assert.equal(parseUpdateArgs([]).restartGateway, undefined);
  assert.match(
    formatUpdate({ action: "updated", previous: "1.0.0", version: "1.1.0", agents: [], gateway: { state: "stale", pid: 9 } }),
    /running an old binary — restart when convenient: systemctl --user restart buzz-host-iroh-gateway/,
  );
  assert.doesNotMatch(formatUpdate({ action: "updated", previous: "1.0.0", version: "1.1.0", agents: [] }), /gateway/);
  assert.throws(() => parseUpdateArgs(["--rollback", "--disable-auto"]), /don't go together/);
  assert.throws(() => parseUpdateArgs(["--rollback", "--scheduled"]), /don't go together/);
  assert.throws(() => parseUpdateArgs(["--rollback", "--version", "1.0.0"]), /takes no --check/);
  assert.match(formatUpdate({ action: "rolled-back", latest: "1.1.0", version: "1.0.0", error: "x" }), /rolled back to 1\.0\.0/);
});

test("e2e: --check changes nothing; update switches runtime/current, keeps the previous version and prunes older ones", { skip: !TARGET }, async (t) => {
  const h = await setup(t);
  // Release install: the git-deploy marker is gone, the updater units are written (not enabled: --no-service).
  await assert.rejects(fs.access(h.paths.gitDeploy));
  if (process.platform === "linux") {
    const unit = await fs.readFile(path.join(h.home, ".config/systemd/user/buzz-host-update.service"), "utf8");
    assert.match(unit, new RegExp(`ExecStart=${h.paths.current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/bin/buzz-host update --scheduled`));
  }

  let r = await h.cli(["update", "--check", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, { installed: "1.0.0", latest: "1.0.0", available: false, channel: "stable", action: "check" });
  r = await h.cli(["update", "--json", "--no-service"]);
  assert.deepEqual(r.json, { installed: "1.0.0", latest: "1.0.0", available: false, channel: "stable", action: "up-to-date", version: "1.0.0" });

  const v11 = await makeTarball(h.dir, "1.1.0");
  await h.releases.publish(v11);
  // A newer prerelease is ignored on the stable channel.
  await h.releases.publish(await makeTarball(h.dir, "1.2.0-rc.1"), { prerelease: true });
  const before = await snapshot(h.paths);
  r = await h.cli(["update", "--check", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, { installed: "1.0.0", latest: "1.1.0", available: true, channel: "stable", action: "check" });
  assert.deepEqual(await snapshot(h.paths), before, "--check must not change the install");
  const human = await h.cli(["update", "--check"]);
  assert.match(human.json, /An update is available/);
  r = await h.cli(["update", "--check", "--json", "--channel", "prerelease"]);
  assert.equal(r.json.latest, "1.2.0-rc.1");
  assert.deepEqual(await snapshot(h.paths), before);

  r = await h.cli(["update", "--json", "--no-service", "--no-adapters"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { installed: "1.0.0", latest: "1.1.0", available: true, channel: "stable", action: "updated", version: "1.1.0", previous: "1.0.0", agents: [] });
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
  assert.equal((await fs.readFile(h.paths.stamp, "utf8")).trim(), v11.bundleId);
  assert.deepEqual((await fs.readdir(h.paths.runtime)).filter((n) => !n.startsWith(".")).sort(), ["1.0.0", "1.1.0", "current"]);
  const status = JSON.parse(await fs.readFile(h.paths.status, "utf8"));
  assert.equal(status.state, "done");
  assert.equal(status.from, "1.0.0");
  assert.equal(status.to, "1.1.0");
  await assert.rejects(fs.access(h.paths.lock), "the lock is released");
  // `version` now runs the new bundle.
  assert.equal((await h.cli(["version"])).json.trim(), "1.1.0");

  // 1.2.0: 1.0.0 is pruned; the previous (1.1.0) stays for rollback.
  await h.releases.publish(await makeTarball(h.dir, "1.2.0"));
  r = await h.cli(["update", "--json", "--no-service", "--no-adapters"]);
  assert.equal(r.json.error, undefined);
  assert.equal(r.json.action, "updated");
  assert.deepEqual((await fs.readdir(h.paths.runtime)).filter((n) => !n.startsWith(".")).sort(), ["1.1.0", "1.2.0", "current"]);

  // An explicit --version goes back down.
  r = await h.cli(["update", "--json", "--no-service", "--no-adapters", "--version", "v1.1.0"]);
  assert.equal(r.json.error, undefined);
  assert.equal(r.json.action, "updated");
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
});

test("e2e: a checksum mismatch or a git-deployed host changes nothing", { skip: !TARGET }, async (t) => {
  const h = await setup(t);
  const v11 = await makeTarball(h.dir, "1.1.0");
  await h.releases.publish(v11, { sums: `${"f".repeat(64)}  ${ASSET}\n` });
  const before = await snapshot(h.paths);
  let r = await h.cli(["update", "--json", "--no-service", "--no-adapters"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.action, "failed");
  assert.match(r.json.error, /checksum mismatch/);
  const after = await snapshot(h.paths);
  assert.deepEqual({ ...after, status: null }, { ...before, status: null });
  assert.equal(JSON.parse(after.status).state, "failed");
  assert.deepEqual((await fs.readdir(h.paths.runtime)).filter((n) => n.startsWith(".update")), [], "the download dir is cleaned up");

  await fs.writeFile(h.paths.gitDeploy, "git 0123\n");
  r = await h.cli(["update", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /git checkout/);
  r = await h.cli(["update", "--json", "--scheduled"]);
  assert.equal(r.code, 0);
  assert.equal(r.json.action, "skipped");
});

/**
 * The iroh gateway unit, with a real process behind it: `gwctl` stands in for
 * systemd. The binary is `sleep` with a version tacked on, so the bytes (and
 * /proc/<pid>/exe) are what an update really replaces. $HOME/gw-mode makes a
 * restart fail: "refused" (systemctl says no) or "dies" (it ends right away).
 */
async function gatewayHost(t) {
  const sleepBin = await fs.realpath((await run("sh", ["-c", "command -v sleep"])).stdout.trim());
  const iroh = (tag) => async (stage) => {
    const file = path.join(stage, "bin/buzz-host-iroh");
    await fs.copyFile(sleepBin, file);
    await fs.appendFile(file, tag);
    await fs.chmod(file, 0o755);
  };
  const h = await setup(t, { service: true, patch: iroh("one") });
  const bin = path.join(h.paths.lib, "bin/buzz-host-iroh");
  const pidFile = path.join(h.home, "gw.pid");
  await fs.writeFile(
    path.join(h.home, "gwctl"),
    `case "$1" in
show) pid=$(cat "$HOME/gw.pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then printf 'ActiveState=active\\nMainPID=%s\\n' "$pid"
  else printf 'ActiveState=%s\\nMainPID=0\\n' "$(cat "$HOME/gw.down" 2>/dev/null || echo inactive)"; fi ;;
restart) mode=$(cat "$HOME/gw-mode" 2>/dev/null)
  [ "$mode" = refused ] && { echo "Job for the gateway failed." >&2; exit 1; }
  kill "$(cat "$HOME/gw.pid")" 2>/dev/null; rm -f "$HOME/gw.pid"
  [ "$mode" = dies ] && { echo activating > "$HOME/gw.down"; exit 0; }
  "${bin}" 300 >/dev/null 2>&1 & echo $! > "$HOME/gw.pid" ;;
esac
`,
  );
  const pid = async () => Number(await fs.readFile(pidFile, "utf8").catch(() => 0));
  const stop = async () => {
    const p = await pid();
    if (p) process.kill(p);
    await fs.rm(pidFile, { force: true });
  };
  return {
    ...h,
    iroh,
    pid,
    stop,
    start: () => run("sh", [path.join(h.home, "gwctl"), "restart"], { env: h.env }),
    mode: (m) => fs.writeFile(path.join(h.home, "gw-mode"), m),
    restarts: async () => (await h.log()).filter((l) => l.startsWith("systemctl --user restart buzz-host-iroh-gateway")).length,
    doctor: async () => (await h.cli(["doctor", "--json"])).json.checks.find((c) => c.id === "gateway"),
  };
}

test("e2e: update restarts the gateway once when its binary changed, and --rollback does too", linuxOnly, async (t) => {
  const h = await gatewayHost(t);
  try {
    await h.start();
    const first = await h.pid();
    assert.equal((await h.doctor()).status, "ok");

    await h.releases.publish(await makeTarball(h.dir, "1.1.0", { patch: h.iroh("two") }));
    let r = await h.cli(["update", "--json", "--no-agents"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.json.action, r.json.gateway], ["updated", { state: "restarted", previousPid: first }]);
    const second = await h.pid();
    assert.notEqual(second, first);
    assert.equal(await h.restarts(), 1);
    const log = await h.log();
    assert.ok(
      log.findIndex((l) => /restart buzz-host-iroh-gateway/.test(l)) > log.findLastIndex((l) => /restart buzz-host\.service/.test(l)),
      "after buzz-host itself is back",
    );

    // The same binary in a newer release: open connections are left alone.
    await h.releases.publish(await makeTarball(h.dir, "1.2.0", { patch: h.iroh("two") }));
    r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual([r.json.action, r.json.gateway], ["updated", undefined], r.stderr);
    assert.deepEqual([await h.pid(), await h.restarts()], [second, 1]);

    await h.releases.publish(await makeTarball(h.dir, "1.3.0", { patch: h.iroh("three") }));
    r = await h.cli(["update", "--json", "--no-agents"]);
    assert.equal(r.json.gateway?.state, "restarted", r.stderr);
    r = await h.cli(["update", "--rollback", "--json", "--no-agents"]);
    assert.deepEqual([r.json.action, r.json.version, r.json.gateway?.state], ["rolled-back", "1.2.0", "restarted"], r.stderr);
    assert.equal(await h.restarts(), 3);
    assert.equal((await h.doctor()).status, "ok");

    // Not running (or not installed): never started.
    await h.stop();
    r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual([r.json.action, r.json.gateway], ["updated", undefined], r.stderr);
    assert.equal(await h.restarts(), 3);
    assert.equal(await h.doctor(), undefined);
  } finally {
    await h.stop();
  }
});

test("e2e: an update that is rolled back leaves the gateway and its connections alone", linuxOnly, async (t) => {
  const h = await gatewayHost(t);
  try {
    await h.start();
    const pid = await h.pid();
    h.state.healthy = async () => (await fs.readlink(h.paths.current).catch(() => "")) === "1.0.0";
    await h.releases.publish(await makeTarball(h.dir, "1.1.0", { patch: h.iroh("two") }));
    const r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual([r.code, r.json.action, r.json.gateway], [1, "rolled-back", undefined], r.stderr);
    assert.deepEqual([await h.pid(), await h.restarts()], [pid, 0]);
    assert.equal((await h.doctor()).status, "ok", "the old binary is back, as another copy of the file");
  } finally {
    await h.stop();
  }
});

test("e2e: a gateway that can't be restarted doesn't fail or undo the update; the output and doctor say so", linuxOnly, async (t) => {
  const h = await gatewayHost(t);
  try {
    await h.start();
    const pid = await h.pid();
    await h.mode("refused");
    await h.releases.publish(await makeTarball(h.dir, "1.1.0", { patch: h.iroh("two") }));
    let r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual([r.code, r.json.action, r.json.version], [0, "updated", "1.1.0"], r.stderr);
    assert.deepEqual(r.json.gateway, { state: "restart-failed", pid, running: true, error: "Job for the gateway failed." });
    assert.match(formatUpdate(r.json), /updated buzz-host 1\.0\.0 -> 1\.1\.0\n.*gateway restart failed \(Job for the gateway failed\.\).*still runs the old binary/);
    let c = await h.doctor();
    assert.equal(c.status, "warn");
    assert.match(`${c.message} ${c.hint}`, /still runs an old buzz-host-iroh.*systemctl --user restart buzz-host-iroh-gateway/);

    // systemctl is happy, but the new program ends right away.
    await h.mode("dies");
    await h.releases.publish(await makeTarball(h.dir, "1.2.0", { patch: h.iroh("three") }));
    r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual([r.code, r.json.action, r.json.version], [0, "updated", "1.2.0"], r.stderr);
    assert.deepEqual([r.json.gateway.state, r.json.gateway.running], ["restart-failed", false]);
    assert.match(r.json.gateway.error, /doesn't stay up: activating/);
    assert.match(formatUpdate(r.json), /the gateway isn't running/);
    c = await h.doctor();
    assert.equal(c.status, "warn");
    assert.match(c.message, /isn't running \(activating\)/);
  } finally {
    await h.stop();
  }
});

test("e2e: a rollback to a binary that can't start leaves the running gateway up, and doctor says why", linuxOnly, async (t) => {
  const h = await gatewayHost(t);
  try {
    // 1.1.0's binary can't be run at all; 1.2.0 is fine and the gateway runs it.
    const broken = async (stage) => {
      const file = path.join(stage, "bin/buzz-host-iroh");
      await fs.writeFile(file, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    };
    await h.releases.publish(await makeTarball(h.dir, "1.1.0", { patch: broken }));
    assert.equal((await h.cli(["update", "--json", "--no-agents"])).json.action, "updated");
    await h.releases.publish(await makeTarball(h.dir, "1.2.0", { patch: h.iroh("two") }));
    assert.equal((await h.cli(["update", "--json", "--no-agents"])).json.action, "updated");
    await h.start();
    const pid = await h.pid();
    const r = await h.cli(["update", "--rollback", "--json", "--no-agents"]);
    assert.deepEqual([r.json.action, r.json.version, r.json.gateway?.state], ["rolled-back", "1.1.0", "stale"], r.stderr);
    assert.match(r.json.gateway.blocked, /doesn't start/);
    assert.deepEqual([await h.pid(), await h.restarts()], [pid, 0]);
    const c = await h.doctor();
    assert.equal(c.status, "warn");
    assert.match(`${c.message} ${c.hint}`, /doesn't start.*don't restart it yet/);
  } finally {
    await h.stop();
  }
});

test("e2e: BUZZ_HOST_RESTART_GATEWAY=0 leaves the restart to the owner, --restart-gateway overrides it", linuxOnly, async (t) => {
  const h = await gatewayHost(t);
  try {
    await h.start();
    const pid = await h.pid();
    h.env.BUZZ_HOST_RESTART_GATEWAY = "0";
    await h.releases.publish(await makeTarball(h.dir, "1.1.0", { patch: h.iroh("two") }));
    let r = await h.cli(["update", "--json", "--no-agents"]);
    assert.deepEqual(r.json.gateway, { state: "stale", pid }, r.stderr);
    assert.deepEqual([await h.pid(), await h.restarts()], [pid, 0]);
    await h.releases.publish(await makeTarball(h.dir, "1.2.0", { patch: h.iroh("two") }));
    r = await h.cli(["update", "--json", "--no-agents", "--restart-gateway"]);
    assert.equal(r.json.gateway?.state, "restarted", r.stderr);
  } finally {
    await h.stop();
  }
});

test("e2e: a release that fails its health check is rolled back, and the daily job doesn't retry it", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  // buzz-host answers /health only while runtime/current is 1.0.0: 1.1.0 is "broken".
  h.state.healthy = async () => (await fs.readlink(h.paths.current).catch(() => "")) === "1.0.0";
  await fs.writeFile(h.env.FAKE_LOG, "");
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  let r = await h.cli(["update", "--json", "--no-adapters"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.action, "rolled-back");
  assert.equal(r.json.version, "1.0.0");
  assert.match(r.json.error, /did not answer on 127\.0\.0\.1:\d+\/health/);
  assert.equal(await fs.readlink(h.paths.current), "1.0.0");
  assert.equal((await fs.readFile(h.paths.stamp, "utf8")).trim(), h.v1.bundleId, "1.0.0's files are back");
  await assert.rejects(fs.access(path.join(h.paths.runtime, "1.1.0")), "the broken version is removed");
  const status = JSON.parse(await fs.readFile(h.paths.status, "utf8"));
  assert.equal(status.state, "rolled-back");
  assert.equal(status.failedVersion, "1.1.0");
  const restarts = (await h.log()).filter((l) => l === "systemctl --user restart buzz-host.service");
  assert.equal(restarts.length, 2, "restarted for 1.1.0, then again for the rollback");

  // The daily job skips a version that already failed here; `update` retries it.
  r = await h.cli(["update", "--json", "--scheduled", "--no-adapters"]);
  assert.equal(r.code, 0);
  assert.equal(r.json.action, "skipped");
  assert.match(r.json.reason, /failed to start here before/);

  // autoUpdate off: the daily job only checks…
  h.state.healthy = async () => true;
  await h.releases.publish(await makeTarball(h.dir, "1.1.1"));
  const config = JSON.parse(await fs.readFile(h.paths.config, "utf8"));
  await fs.writeFile(h.paths.config, JSON.stringify({ ...config, autoUpdate: false }));
  r = await h.cli(["update", "--json", "--scheduled", "--no-adapters"]);
  assert.equal(r.json.action, "skipped");
  assert.match(r.json.reason, /autoUpdate is off/);
  assert.equal(JSON.parse(await fs.readFile(h.paths.check, "utf8")).latest.version, "1.1.1");
  // …unless the app asked for the update (host.update.start's request file).
  await fs.writeFile(h.paths.request, JSON.stringify({ by: "test", at: new Date().toISOString() }));
  r = await h.cli(["update", "--json", "--scheduled", "--no-adapters"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.action, "updated");
  assert.equal(r.json.version, "1.1.1");
  await assert.rejects(fs.access(h.paths.request), "the request is consumed");
  // up kept autoUpdate off: the timer was disabled, not enabled.
  assert.ok((await h.log()).includes("systemctl --user disable --now buzz-host-update.timer"));
});

test("e2e: after a healthy upgrade each running agent restarts once it is idle", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const states = { [A]: "active", [B]: "active" };
  const events = [];
  const host = {
    agents: async () => [
      { pubkey: A, name: "alpha", activated: true },
      { pubkey: B, name: "beta", activated: true },
      { pubkey: "c".repeat(64), name: "draft", activated: false },
    ],
    services: {
      status: async (pk) => states[pk] ?? "inactive",
      restart: async (pk) => {
        events.push(`restart ${pk[0]}`);
      },
    },
    runDir: path.join(h.home, "run/buzz-host"),
  };
  const busy = { [A]: ["busy", "busy", "idle"], [B]: ["idle"] };
  const logs = [];
  const { code, result } = await update(
    { adapters: false },
    {
      home: h.home,
      env: h.env,
      host,
      probe: async (pk) => {
        events.push(`probe ${pk[0]}`);
        return { state: busy[pk].shift(), turns: 1 };
      },
      sleep: async () => {
        events.push("tick");
      },
      log: (l) => logs.push(l),
    },
  );
  assert.equal(code, 0, logs.join("\n"));
  assert.equal(result.action, "updated");
  assert.deepEqual(result.agents.map((a) => [a.name, a.result]), [["alpha", "restarted"], ["beta", "restarted"]]);
  // beta (idle) restarts at once; alpha only after its turn ended; the inactive draft is never touched.
  assert.deepEqual(events, ["probe a", "probe b", "restart b", "tick", "probe a", "tick", "probe a", "restart a"]);
  assert.ok(logs.some((l) => /alpha: mid-turn/.test(l)));
  // The new version was healthy before any agent restarted.
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
  assert.ok((await h.log()).includes("systemctl --user enable --now buzz-host-update.timer"));
  assert.equal(JSON.parse(await fs.readFile(h.paths.status, "utf8")).state, "done");
});

// ---------- network retry (scheduled runs after a laptop wakes) ----------

/** What Node's fetch throws when the network is down: the reason hides in err.cause. */
function fetchFailed(code = "ENOTFOUND") {
  const cause = Object.assign(new Error(`getaddrinfo ${code} api.github.com`), { code });
  return new TypeError("fetch failed", { cause });
}

/** A fake clock whose sleep advances it, so retries take no real time. */
function fakeClock() {
  let t = 0;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

/** A managed 1.0.0 release install in a temporary HOME, enough for update() to reach the release check. */
async function fakeInstall(t) {
  const home = await tmp(t);
  const env = { BUZZ_HOST_RELEASE_API: "http://releases.invalid" };
  const paths = updatePaths(home, env);
  const dir = path.join(paths.runtime, "1.0.0");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "VERSION"), "1.0.0\n");
  await fs.writeFile(path.join(dir, "TARGET"), "linux-x64\n");
  await fs.writeFile(path.join(dir, "BUNDLE_ID"), "1.0.0 linux-x64 a\n");
  await fs.symlink("1.0.0", paths.current);
  await fs.mkdir(paths.lib, { recursive: true });
  await fs.writeFile(paths.stamp, "1.0.0 linux-x64 a\n");
  return { home, env, paths };
}

const releaseList = () => ({ ok: true, status: 200, json: async () => [{ tag_name: "v1.0.0", draft: false, prerelease: false, assets: [{ name: "buzz-host-linux-x64.tar.gz", browser_download_url: "http://releases.invalid/a" }] }] });

test("isNetworkError / describeError: fetch's hidden cause, but not HTTP or checksum errors", () => {
  assert.equal(isNetworkError(fetchFailed()), true);
  assert.equal(isNetworkError(Object.assign(new Error("connect"), { code: "ECONNREFUSED" })), true);
  assert.equal(isNetworkError(new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error("x"), { code: "ENETUNREACH" })]) })), true);
  assert.equal(isNetworkError(new DOMException("timed out", "TimeoutError")), true);
  assert.equal(isNetworkError(new Error("could not list releases of ytheesh96/buzz-host: HTTP 404")), false);
  assert.equal(isNetworkError(new Error("checksum mismatch for x: expected a, got b")), false);
  assert.equal(isNetworkError(new TypeError("Failed to parse URL from nope")), false);
  assert.equal(describeError(fetchFailed("EAI_AGAIN")), "fetch failed (EAI_AGAIN: getaddrinfo EAI_AGAIN api.github.com)");
  assert.equal(describeError(new Error("plain")), "plain");
});

test("withNetworkRetry: retries network errors with backoff, then succeeds", async () => {
  const clock = fakeClock();
  const lines = [];
  let calls = 0;
  const value = await withNetworkRetry("release check", async () => {
    if (++calls < 3) throw fetchFailed();
    return "ok";
  }, { ...clock, log: (l) => lines.push(l) });
  assert.equal(value, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [5_000, 10_000]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^release check failed \(attempt 1\): fetch failed \(ENOTFOUND: getaddrinfo ENOTFOUND api\.github\.com\); retrying in 5s$/);
});

test("withNetworkRetry: gives up after the ~2 minute budget", async () => {
  const clock = fakeClock();
  const lines = [];
  let calls = 0;
  await assert.rejects(
    withNetworkRetry("release check", async () => { calls++; throw fetchFailed(); }, { ...clock, log: (l) => lines.push(l) }),
    /fetch failed/,
  );
  assert.deepEqual(clock.sleeps, NETWORK_RETRY_DELAYS_MS);
  assert.equal(calls, NETWORK_RETRY_DELAYS_MS.length + 1);
  assert.ok(clock.now() <= 150_000, `waited ${clock.now()} ms`);
  assert.match(lines.at(-1), /giving up after 7 attempts: fetch failed \(ENOTFOUND/);
});

test("withNetworkRetry: stops early when slow attempts use up the budget", async () => {
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(withNetworkRetry("download", async () => {
    calls++;
    await clock.sleep(60_000); // each attempt times out after a minute
    throw new DOMException("timed out", "TimeoutError");
  }, { ...clock, sleep: clock.sleep }));
  assert.equal(calls, 3); // 60s, 5s wait, 60s, 10s wait, 60s = 195s: past the 150s budget, so no third wait
});

test("withNetworkRetry: no retry on a non-network error", async () => {
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(
    withNetworkRetry("release check", async () => { calls++; throw new Error("release v9.9.9 of ytheesh96/buzz-host not found"); }, clock),
    /not found/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(clock.sleeps, []);
});

test("update --scheduled: the release check waits out a network that isn't up yet", async (t) => {
  const { home, env } = await fakeInstall(t);
  const clock = fakeClock();
  const lines = [];
  let calls = 0;
  const fetchImpl = async () => {
    if (++calls <= 2) throw fetchFailed("EAI_AGAIN");
    return releaseList();
  };
  const { code, result } = await update({ scheduled: true }, { home, env, fetchImpl, ...clock, log: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.equal(result.action, "up-to-date");
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [5_000, 10_000]);
  assert.match(lines.join("\n"), /release check failed \(attempt 2\): fetch failed \(EAI_AGAIN/);
});

test("update --scheduled: gives up after the budget and reports the real cause", async (t) => {
  const { home, env } = await fakeInstall(t);
  const clock = fakeClock();
  let calls = 0;
  let printed = "";
  const code = await runUpdate(["--scheduled"], {
    home, env, ...clock, log: () => {},
    fetchImpl: async () => { calls++; throw fetchFailed(); },
    out: (text) => { printed += text; },
  });
  assert.equal(code, 1);
  assert.equal(calls, NETWORK_RETRY_DELAYS_MS.length + 1);
  assert.equal(printed, "update failed: fetch failed (ENOTFOUND: getaddrinfo ENOTFOUND api.github.com)\n");
});

test("update: a manual run doesn't retry, and a scheduled run doesn't retry an HTTP error", async (t) => {
  const { home, env } = await fakeInstall(t);
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(update({}, { home, env, ...clock, log: () => {}, fetchImpl: async () => { calls++; throw fetchFailed(); } }), /fetch failed/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    update({ scheduled: true, tag: "v9.9.9" }, { home, env, ...clock, log: () => {}, fetchImpl: async () => { calls++; return { ok: false, status: 404 }; } }),
    /release v9\.9\.9 of ytheesh96\/buzz-host not found/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(clock.sleeps, []);
});

// ---------- doctor after an update ----------

test("newDoctorFailures: only checks that fail now and didn't before; a doctor that didn't run counts", () => {
  const ok = { ran: true, fails: [] };
  const before = { ran: true, fails: [{ id: "linger", message: "off" }] };
  assert.deepEqual(newDoctorFailures(before, { ran: true, fails: [{ id: "linger", message: "off" }] }), []);
  assert.deepEqual(newDoctorFailures(before, { ran: true, fails: [{ id: "server", message: "down" }, { id: "linger", message: "off" }] }).map((c) => c.id), ["server"]);
  assert.deepEqual(newDoctorFailures(ok, ok), []);
  assert.deepEqual(newDoctorFailures(null, { ran: true, fails: [{ id: "x", message: "y" }] }).map((c) => c.id), ["x"], "no baseline: every failure counts");
  assert.deepEqual(newDoctorFailures({ ran: false }, { ran: true, fails: [{ id: "x", message: "y" }] }).map((c) => c.id), ["x"]);
  assert.deepEqual(newDoctorFailures(ok, { ran: false, error: "boom" }), [{ id: "doctor", message: "boom" }]);
});

test("doctorGate: a check that is only slow to come up gets one more look; a real failure stays", async () => {
  const report = (fails) => ({ stdout: JSON.stringify({ ok: !fails.length, checks: fails.map((id) => ({ id, status: "fail", message: id })) }) });
  const baseline = { ran: true, fails: [{ id: "linger", message: "off" }] };
  let calls = 0;
  const slept = [];
  const sleep = async (ms) => slept.push(ms);
  const flaky = async () => (++calls === 1 ? report(["port-tailnet", "linger"]) : report(["linger"]));
  assert.deepEqual(await doctorGate("/b", baseline, { run: flaky, env: {}, sleep }), []);
  assert.deepEqual([calls, slept], [2, [5000]]);
  const broken = async () => {
    throw Object.assign(new Error("exit 1"), { stdout: report(["server"]).stdout });
  };
  assert.deepEqual((await doctorGate("/b", baseline, { run: broken, env: {}, sleep, retryMs: 1 })).map((c) => c.id), ["server"]);
  calls = 0;
  const clean = async () => (calls++, report([]));
  assert.deepEqual(await doctorGate("/b", baseline, { run: clean, env: {}, sleep }), []);
  assert.equal(calls, 1, "no retry when nothing is new");
});

/** A 1.1.0 whose doctor fails once its own files are installed (lib/.bundle-id says "baddoctor"). */
const badDoctor = (dir, version) =>
  makeTarball(dir, version, {
    build: "baddoctor",
    async patch(stage) {
      const file = path.join(stage, "cli/doctor.mjs");
      const text = await fs.readFile(file, "utf8");
      const hook = "  // --- version and updates";
      assert.ok(text.includes(hook));
      await fs.writeFile(
        file,
        text.replace(hook, `  if ((await fs.readFile(path.join(paths.lib, ".bundle-id"), "utf8").catch(() => "")).includes("baddoctor")) add("broken", "fail", "injected failure");\n${hook}`),
      );
    },
  });

test("e2e: a release that is up but fails doctor is rolled back; failures the host already had don't count", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await fs.writeFile(h.env.FAKE_LOG, "");
  await h.releases.publish(await badDoctor(h.dir, "1.1.0"));
  let r = await h.cli(["update", "--json", "--no-adapters"]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.json.action, "rolled-back");
  assert.equal(r.json.version, "1.0.0");
  assert.match(r.json.error, /^doctor: broken: injected failure/);
  assert.equal(await fs.readlink(h.paths.current), "1.0.0");
  assert.equal((await fs.readFile(h.paths.stamp, "utf8")).trim(), h.v1.bundleId, "1.0.0's files are back");
  await assert.rejects(fs.access(path.join(h.paths.runtime, "1.1.0")));
  const status = JSON.parse(await fs.readFile(h.paths.status, "utf8"));
  assert.equal(status.state, "rolled-back");
  assert.equal(status.failedVersion, "1.1.0");

  // --no-doctor skips the gate.
  r = await h.cli(["update", "--json", "--no-adapters", "--no-doctor"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.action, "updated");
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
});

/** `buzz-host down`, as the fake systemctl sees it. */
async function stopOnPurpose(h) {
  await h.cli(["down", "--json"]);
  await fs.writeFile(path.join(h.home, "server-down"), "");
}
const serverStarts = async (h) => (await h.log()).filter((l) => /^systemctl --user (re)?start buzz-host\.service$|^systemctl --user enable buzz-host\.service$/.test(l)).length;

test("e2e: a host stopped on purpose stays stopped: the daily job leaves it, by hand it installs and says so", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  await stopOnPurpose(h);
  h.state.healthy = async () => false;
  const starts = await serverStarts(h);

  let r = await h.cli(["update", "--scheduled", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual([r.json.action, r.json.stopped, r.json.latest], ["skipped", true, "1.1.0"]);
  assert.equal(await fs.readlink(h.paths.current), "1.0.0");

  r = await h.cli(["update"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json, /updated buzz-host 1\.0\.0 -> 1\.1\.0\n[\s\S]*is stopped and stays stopped\. Start it with `buzz-host up`/);
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
  r = await h.cli(["update"]);
  assert.match(r.json, /up to date\.\n.*stays stopped/);
  r = await h.cli(["update", "--rollback", "--json"]);
  assert.deepEqual([r.code, r.json.action, r.json.version, r.json.stopped], [0, "rolled-back", "1.0.0", true]);
  assert.equal(await serverStarts(h), starts, "nothing started it");

  // Started again (buzz-host takes the note away itself): the daily updates are back.
  h.state.healthy = async () => true;
  assert.equal((await h.cli(["up", "--json"])).code, 0);
  assert.ok((await serverStarts(h)) > starts);
  await fs.rm(path.join(h.home, ".local/share/buzz-host/stopped.json"));
  await h.releases.publish(await makeTarball(h.dir, "1.2.0"));
  r = await h.cli(["update", "--scheduled", "--json"]);
  assert.deepEqual([r.json.action, r.json.version, r.json.stopped], ["updated", "1.2.0", undefined], r.stderr);
});

test("e2e: rolling a stopped host back to a release that doesn't know the note turns starting at login on again", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  assert.equal((await h.cli(["update", "--json"])).json.action, "updated");
  // 1.0.0 as from before the note: without server/host-stopped.mjs.
  const old = path.join(h.paths.runtime, "1.0.0");
  await fs.rename(path.join(old, "server/host-stopped.mjs"), path.join(old, "server/other.mjs"));
  await run("sh", ["-c", `grep -rl 'host-stopped\\.mjs' '${old}' | xargs sed -i 's/host-stopped\\.mjs/other.mjs/g'`]);
  await stopOnPurpose(h);
  assert.match((await h.cli(["doctor"])).json, /stopped on purpose .* gets no updates/);
  const starts = await serverStarts(h);
  const r = await h.cli(["update", "--rollback", "--json"]);
  assert.deepEqual([r.code, r.json.version, r.json.stopped], [0, "1.0.0", undefined], r.stderr);
  assert.equal(await serverStarts(h), starts + 1, "enabled, not started");
  assert.equal((await h.log()).filter((l) => /restart buzz-host\.service/.test(l)).length, 2, "up and the update, not the rollback");
  await assert.rejects(fs.access(path.join(h.home, ".local/share/buzz-host/stopped.json")));
});

test("e2e: a host that is only down (a crash) still comes back with the daily update", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  await fs.writeFile(path.join(h.home, "server-down"), "");
  const starts = await serverStarts(h);
  const r = await h.cli(["update", "--scheduled", "--json"]);
  assert.deepEqual([r.json.action, r.json.stopped], ["updated", undefined], r.stderr);
  assert.ok((await serverStarts(h)) > starts);
});

test("e2e: stopped while the new version comes up: it stays stopped, and the version isn't marked as failed", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  let stopping = null;
  h.state.healthy = async () => {
    if ((await fs.readlink(h.paths.current)) !== "1.1.0") return true;
    stopping ??= stopOnPurpose(h);
    return false;
  };
  const r = await h.cli(["update", "--scheduled", "--json"]);
  await stopping;
  assert.deepEqual([r.code, r.json.action, r.json.version, r.json.stopped], [0, "updated", "1.1.0", true], r.stderr);
  assert.equal(JSON.parse(await fs.readFile(h.paths.status, "utf8")).failedVersion, undefined);
  await fs.access(path.join(h.home, "server-down"));
});

test("e2e: --rollback goes back to the kept version, and the daily job then skips the one it left", { skip: !TARGET }, async (t) => {
  const h = await setup(t);
  let r = await h.cli(["update", "--rollback", "--json", "--no-service"]);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /no previous version is kept/);

  await h.releases.publish(await makeTarball(h.dir, "1.1.0"));
  r = await h.cli(["update", "--json", "--no-service", "--no-adapters"]);
  assert.equal(r.json.action, "updated", r.stderr);
  r = await h.cli(["update", "--rollback", "--json", "--no-service"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.action, r.json.version, r.json.previous], ["rolled-back", "1.0.0", "1.1.0"]);
  assert.equal(await fs.readlink(h.paths.current), "1.0.0");
  assert.equal((await fs.readFile(h.paths.stamp, "utf8")).trim(), h.v1.bundleId);
  assert.ok((await fs.readdir(h.paths.runtime)).includes("1.1.0"), "both versions stay");
  const status = JSON.parse(await fs.readFile(h.paths.status, "utf8"));
  assert.equal(status.failedVersion, "1.1.0");
  assert.match(formatUpdate(r.json), /rolled back buzz-host 1\.1\.0 -> 1\.0\.0/);

  r = await h.cli(["update", "--json", "--scheduled", "--no-service"]);
  assert.equal(r.json.action, "skipped");
  assert.match(r.json.reason, /1\.1\.0 failed to start here before/);
  // A manual update installs it again.
  r = await h.cli(["update", "--json", "--no-service", "--no-adapters"]);
  assert.equal(r.json.action, "updated");
  assert.equal(await fs.readlink(h.paths.current), "1.1.0");
});

test("e2e: --disable-auto / --enable-auto save autoUpdate and switch the timer, without restarting buzz-host", linuxOnly, async (t) => {
  const h = await setup(t, { service: true });
  await fs.writeFile(h.env.FAKE_LOG, "");
  let r = await h.cli(["update", "--disable-auto", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.action, r.json.autoUpdate, r.json.timer], ["auto-off", false, "off"]);
  assert.equal(JSON.parse(await fs.readFile(h.paths.config, "utf8")).autoUpdate, false);
  assert.ok((await h.log()).includes("systemctl --user disable --now buzz-host-update.timer"));
  r = await h.cli(["update", "--enable-auto", "--json"]);
  assert.deepEqual([r.json.action, r.json.autoUpdate, r.json.timer], ["auto-on", true, "on"]);
  assert.equal(JSON.parse(await fs.readFile(h.paths.config, "utf8")).autoUpdate, undefined);
  assert.ok((await h.log()).includes("systemctl --user enable --now buzz-host-update.timer"));
  assert.ok(!(await h.log()).some((l) => /restart buzz-host/.test(l)), "buzz-host keeps running");
  // The timer the CLI wrote: daily, spread out, catches up after downtime.
  const timer = await fs.readFile(path.join(h.home, ".config/systemd/user/buzz-host-update.timer"), "utf8");
  assert.match(timer, /^OnCalendar=daily$/m);
  assert.match(timer, /^RandomizedDelaySec=\S+$/m);
  assert.match(timer, /^Persistent=true$/m);
  const unit = await fs.readFile(path.join(h.home, ".config/systemd/user/buzz-host-update.service"), "utf8");
  assert.match(unit, new RegExp(`^ExecStart=${h.paths.current}/bin/buzz-host update --scheduled$`, "m"));
  assert.ok(!unit.includes("__"));
});

// ---------- --migrate-from-git ----------

/**
 * A temp HOME laid out like a git deploy with auto-deploy: <lib> installed by
 * deploy.sh with .git-deploy, buzz-host-deploy.{service,timer}, no release
 * runtime, ~/.local/bin/buzz-host pointing into a checkout, and some agent state.
 */
async function gitHost(t) {
  const h = await setup(t, { service: true });
  const units = path.join(h.home, ".config/systemd/user");
  await fs.writeFile(h.paths.gitDeploy, "git 0123abc\n");
  await fs.rm(h.paths.stamp);
  for (const f of ["buzz-host-deploy.service", "buzz-host-deploy.timer"]) await fs.copyFile(path.join(REPO, "server", f), path.join(units, f));
  for (const f of ["buzz-host-update.service", "buzz-host-update.timer"]) await fs.rm(path.join(units, f), { force: true });
  await fs.rm(h.paths.runtime, { recursive: true });
  await fs.rm(path.join(h.paths.binDir, "buzz-host"));
  await fs.symlink("/checkout/bin/buzz-host", path.join(h.paths.binDir, "buzz-host"));
  const agentFile = path.join(h.home, ".local/share/buzz-host/agents/abc/meta.json");
  await fs.mkdir(path.dirname(agentFile), { recursive: true });
  await fs.writeFile(agentFile, '{"name":"Keep me"}\n');
  await fs.rm(h.paths.status, { force: true });
  const cgroupFile = path.join(h.dir, "cgroup");
  await fs.writeFile(cgroupFile, "0::/user.slice/user-1000.slice/session-2.scope\n");
  const logs = [];
  const deps = {
    home: h.home,
    env: h.env,
    run: (cmd, args, opts = {}) => run(cmd, args, { env: h.env, ...opts }),
    log: (l) => logs.push(l),
    cgroupFile,
    sleep: async () => {},
  };
  const libFiles = async () => (await fs.readdir(h.paths.lib, { recursive: true })).sort();
  const before = {
    config: await fs.readFile(h.paths.config, "utf8"),
    lib: await libFiles(),
    main: await fs.readFile(path.join(h.paths.lib, "buzz-host.mjs"), "utf8"),
  };
  await fs.writeFile(h.env.FAKE_LOG, "");
  return { ...h, units, agentFile, cgroupFile, logs, deps, libFiles, before };
}

test("migrate --check: the plan, and nothing changes", linuxOnly, async (t) => {
  const g = await gitHost(t);
  await g.releases.publish(await makeTarball(g.dir, "1.1.0"));
  const r = await migrateFromGit({ check: true }, g.deps);
  assert.equal(r.code, 0);
  assert.equal(r.result.action, "migrate-plan");
  assert.equal(r.result.latest, "1.1.0");
  assert.ok(r.result.steps.some((s) => s.includes("buzz-host-deploy.timer")));
  assert.match(formatUpdate(r.result), /nothing changed/);
  assert.equal(await fs.readFile(g.paths.gitDeploy, "utf8"), "git 0123abc\n");
  await assert.rejects(fs.access(g.paths.runtime));
  assert.deepEqual(await g.log(), []);
});

test("migrate: a git deploy becomes a release install that keeps config and agents; restore.sh puts it back", linuxOnly, async (t) => {
  const g = await gitHost(t);
  await g.releases.publish(await makeTarball(g.dir, "1.1.0"));
  const r = await migrateFromGit({}, g.deps);
  assert.equal(r.code, 0, `${r.result.error}\n${g.logs.join("\n")}`);
  assert.equal(r.result.action, "migrated");
  assert.equal(r.result.version, "1.1.0");
  assert.equal(r.result.autoUpdate, true);

  // Release install now: managed, current -> 1.1.0, bin link, daily updater on, auto-deploy gone.
  assert.equal((await installedState(g.paths)).managed, true);
  assert.equal(await fs.readlink(g.paths.current), "1.1.0");
  assert.equal(await fs.readlink(path.join(g.paths.binDir, "buzz-host")), path.join(g.paths.current, "bin/buzz-host"));
  await assert.rejects(fs.access(g.paths.gitDeploy));
  for (const f of ["buzz-host-deploy.service", "buzz-host-deploy.timer"]) await assert.rejects(fs.access(path.join(g.units, f)));
  await fs.access(path.join(g.units, "buzz-host-update.timer"));
  const log = await g.log();
  assert.ok(log.includes("systemctl --user stop buzz-host-deploy.timer"));
  assert.ok(log.includes("systemctl --user disable buzz-host-deploy.timer"));
  assert.ok(log.includes("systemctl --user enable --now buzz-host-update.timer"));
  assert.ok(log.includes("systemctl --user restart buzz-host.service"));
  // Config and agent state are untouched.
  assert.equal(await fs.readFile(g.paths.config, "utf8"), g.before.config);
  assert.equal(await fs.readFile(g.agentFile, "utf8"), '{"name":"Keep me"}\n');
  // Backup: the old lib, the units, config, a manifest and restore.sh.
  const b = r.result.backup;
  assert.equal(await fs.readFile(path.join(b, "lib/.git-deploy"), "utf8"), "git 0123abc\n");
  assert.deepEqual((await fs.readdir(path.join(b, "units"))).sort(), ["buzz-agent@.service", "buzz-host-deploy.service", "buzz-host-deploy.timer", "buzz-host.service"]);
  assert.equal((await fs.stat(b)).mode & 0o777, 0o700);
  assert.equal(await fs.readFile(path.join(g.paths.state, "migrated-from-git"), "utf8"), `${b}\n`);
  assert.match(formatUpdate(r.result), /to undo: sh .*restore\.sh/);
  // A second run has nothing to do.
  assert.match((await migrateFromGit({}, g.deps)).result.error, /already a release install/);
  // --rollback has no older release to go to, and says how to get back to git.
  const rb = await g.cli(["update", "--rollback", "--json", "--no-service"]);
  assert.match(rb.json.error, /restore\.sh/);

  // ---- the reverse path ----
  await fs.writeFile(g.env.FAKE_LOG, "");
  await run("sh", [path.join(b, "restore.sh")], { env: g.env });
  assert.equal(await fs.readFile(g.paths.gitDeploy, "utf8"), "git 0123abc\n");
  assert.deepEqual(await g.libFiles(), g.before.lib);
  assert.equal(await fs.readFile(path.join(g.paths.lib, "buzz-host.mjs"), "utf8"), g.before.main);
  for (const f of ["buzz-host-deploy.service", "buzz-host-deploy.timer"]) await fs.access(path.join(g.units, f));
  for (const f of ["buzz-host-update.service", "buzz-host-update.timer"]) await assert.rejects(fs.access(path.join(g.units, f)));
  assert.equal(await fs.readlink(path.join(g.paths.binDir, "buzz-host")), "/checkout/bin/buzz-host");
  await assert.rejects(fs.lstat(g.paths.current));
  await assert.rejects(fs.access(path.join(g.paths.state, "migrated-from-git")));
  assert.equal((await installedState(g.paths)).managed, false);
  const after = await g.log();
  assert.ok(after.includes("systemctl --user disable --now buzz-host-update.timer"));
  assert.ok(after.includes("systemctl --user enable --now buzz-host-deploy.timer"));
  assert.ok(after.includes("systemctl --user restart buzz-host"));
  assert.equal(await fs.readFile(g.paths.config, "utf8"), g.before.config);
});

test("migrate: when the release doesn't come up, restore.sh runs and the git deploy is back", linuxOnly, async (t) => {
  const g = await gitHost(t);
  g.state.healthy = async () => (await fs.readlink(g.paths.current).catch(() => "")) !== "1.1.0";
  await g.releases.publish(await makeTarball(g.dir, "1.1.0"));
  const r = await migrateFromGit({}, g.deps);
  assert.equal(r.code, 1);
  assert.equal(r.result.restored, true, r.result.error);
  assert.match(r.result.error, /did not answer.*the git deploy is back as it was/);
  assert.equal(await fs.readFile(g.paths.gitDeploy, "utf8"), "git 0123abc\n");
  assert.deepEqual(await g.libFiles(), g.before.lib);
  assert.equal(await fs.readFile(path.join(g.paths.lib, "buzz-host.mjs"), "utf8"), g.before.main);
  await fs.access(path.join(g.units, "buzz-host-deploy.timer"));
  await assert.rejects(fs.access(path.join(g.units, "buzz-host-update.timer")));
  assert.ok((await g.log()).includes("systemctl --user enable --now buzz-host-deploy.timer"));
  assert.equal(JSON.parse(await fs.readFile(g.paths.status, "utf8")).state, "failed");
});

test("migrate: a new doctor failure also restores the git deploy", linuxOnly, async (t) => {
  const g = await gitHost(t);
  await g.releases.publish(await badDoctor(g.dir, "1.1.0"));
  const r = await migrateFromGit({}, g.deps);
  assert.equal(r.code, 1);
  assert.equal(r.result.restored, true);
  assert.match(r.result.error, /doctor: broken: injected failure/);
  assert.equal(await fs.readFile(g.paths.gitDeploy, "utf8"), "git 0123abc\n");
  assert.equal((await installedState(g.paths)).managed, false);
});

test("migrate refuses: checksum mismatch (before touching anything), inside buzz-host, not a git deploy", linuxOnly, async (t) => {
  const g = await gitHost(t);
  const v11 = await makeTarball(g.dir, "1.1.0");
  await g.releases.publish(v11, { sums: `${"e".repeat(64)}  ${ASSET}\n` });
  let r = await migrateFromGit({}, g.deps);
  assert.equal(r.code, 1);
  assert.match(r.result.error, /stopped before changing anything: checksum mismatch/);
  assert.equal(await fs.readFile(g.paths.gitDeploy, "utf8"), "git 0123abc\n");
  await fs.access(path.join(g.units, "buzz-host-deploy.timer"));
  assert.ok(!(await g.log()).some((l) => /buzz-host-deploy\.timer|restart/.test(l)), "auto-deploy was never stopped");
  assert.deepEqual((await fs.readdir(path.dirname(g.paths.state))).filter((n) => n.startsWith("migrate-backup")), []);
  await assert.rejects(fs.access(path.join(g.paths.state, "migrated-from-git")));

  await fs.writeFile(g.cgroupFile, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/buzz-agent@abc.service\n");
  r = await migrateFromGit({}, g.deps);
  assert.match(r.result.error, /inside buzz-host or one of its agents.*systemd-run/);

  await fs.rm(g.paths.gitDeploy);
  await fs.rm(path.join(g.units, "buzz-host-deploy.timer"));
  r = await migrateFromGit({}, { ...g.deps, cgroupFile: "/nonexistent" });
  assert.match(r.result.error, /no git deploy here/);
  assert.match((await migrateFromGit({}, { ...g.deps, platform: "darwin" })).result.error, /Linux hosts/);
});

test("restoreScript quotes paths and only re-enables auto-deploy when it was on", () => {
  const m = {
    at: "now", backup: "/b/it's", lib: "/l", units: "/u", unitFiles: ["buzz-host.service"], deployTimerEnabled: false,
    binLink: "/bin/bh", bin: { kind: "none" }, runtimeCurrent: "/r/current", currentWas: "1.0.0", marker: "/m",
  };
  const text = restoreScript(m);
  assert.match(text, /^BACKUP='\/b\/it'\\''s'$/m);
  assert.ok(!text.includes("enable --now buzz-host-deploy.timer"));
  assert.match(text, /^ln -sfn '1\.0\.0' '\/r\/current'$/m);
  assert.match(text, /^rm -f '\/bin\/bh'$/m);
  assert.match(restoreScript({ ...m, deployTimerEnabled: true }), /^systemctl --user enable --now buzz-host-deploy\.timer$/m);
});
