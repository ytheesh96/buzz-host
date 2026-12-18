// install-iroh-gateway.sh against a stand-in HOME, a stand-in systemctl that
// logs its calls, and a stand-in buzz-host-iroh. No real unit is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const here = path.dirname(new URL(import.meta.url).pathname);
const installer = path.join(here, "install-iroh-gateway.sh");
const UNIT = "buzz-host-iroh-gateway.service";

async function sandbox({ gatewayMode = true, perPeerFlag = true, connsFlag = true, allowModeFlag = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gw-install-"));
  const home = path.join(root, "home");
  const run = path.join(root, "run");
  const fakeBin = path.join(root, "fakebin");
  const log = path.join(root, "systemctl.log");
  const active = path.join(root, "active");
  await fs.mkdir(path.join(home, ".local/lib/buzz-host/bin"), { recursive: true });
  await fs.mkdir(run, { recursive: true });
  await fs.mkdir(fakeBin);
  // buzz-host-iroh: just enough of the usage text.
  const perPeer =
    (perPeerFlag ? " [--max-streams-per-peer <n>]" : "") +
    (connsFlag ? " [--max-conns-per-peer <n>]" : "") +
    (allowModeFlag ? " [--allow-file <path> [--allow-mode log|enforce]]" : "");
  const usage = gatewayMode
    ? `usage:\n  buzz-host-iroh --target x\n  buzz-host-iroh gateway --target x --key-file y --addr-file z${perPeer}\n`
    : "usage:\n  buzz-host-iroh --target x\n";
  await fs.writeFile(
    path.join(home, ".local/lib/buzz-host/bin/buzz-host-iroh"),
    `#!/bin/sh\nprintf '%s' '${usage}'\n`,
    { mode: 0o755 },
  );
  // systemctl: logs every call; restart "starts" the unit and writes its address.
  await fs.writeFile(
    path.join(fakeBin, "systemctl"),
    `#!/bin/bash
echo "$*" >>"${log}"
case "$*" in
  *"is-active"*) [[ -f "${active}" ]] ;;
  *"restart ${UNIT}"*) touch "${active}"; mkdir -p "${run}/buzz-host-gateway"
    echo '{"nodeId":"n0de","endpointAddr":"ADDR","updatedAt":1}' >"${run}/buzz-host-gateway/gateway-addr.json" ;;
  *"disable --now ${UNIT}"*) rm -f "${active}"; rm -rf "${run}/buzz-host-gateway" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  const env = {
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: home,
    XDG_RUNTIME_DIR: run,
    XDG_STATE_HOME: path.join(home, ".local/state"),
    BUZZ_GATEWAY_INSTALL_WAIT: "1",
  };
  const exec = (...args) =>
    promisify(execFile)("bash", [installer, ...args], { env }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err) => ({ code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }),
    );
  const calls = async () => (await fs.readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  return { root, home, run, exec, calls, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

const cfg = (home, ...p) => path.join(home, ".config/buzz-host/gateway", ...p);
const mode = async (p) => (await fs.stat(p)).mode & 0o777;

test("print-env: loopback target, gateway ALPN by default, options in order", async () => {
  const s = await sandbox();
  try {
    const r = await s.exec("--print-env", "--target", "127.0.0.1:8450");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^BUZZ_GATEWAY_TARGET=127\.0\.0\.1:8450$/m);
    assert.match(r.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1$/m);
    const r2 = await s.exec(
      "--print-env", "--target", "[::1]:9", "--alpn", "buzz-host/ws/1", "--allow-file", "/h/allow", "--max-streams", "64",
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.match(r2.stdout, /^BUZZ_GATEWAY_TARGET=\[::1\]:9$/m);
    assert.match(r2.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-host\/ws\/1 --allow-file \/h\/allow --max-streams 64$/m);
    const r3 = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--max-streams", "64", "--max-streams-per-peer", "16");
    assert.equal(r3.code, 0, r3.stderr);
    assert.match(r3.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --max-streams 64 --max-streams-per-peer 16$/m);
    // Without --max-streams the per-peer cap is checked against the default 128.
    const r4 = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--max-streams-per-peer", "128");
    assert.equal(r4.code, 0, r4.stderr);
    assert.match(r4.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --max-streams-per-peer 128$/m);
    const r5 = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--max-streams-per-peer", "16", "--max-conns-per-peer", "2");
    assert.equal(r5.code, 0, r5.stderr);
    assert.match(r5.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --max-streams-per-peer 16 --max-conns-per-peer 2$/m);
    assert.deepEqual(await s.calls(), [], "print-env changes nothing");
    await assert.rejects(fs.access(cfg(s.home)));
  } finally {
    await s.cleanup();
  }
});

test("argument checks: non-loopback target, bad port, relative or spaced allow file, bad numbers", async () => {
  const s = await sandbox();
  try {
    for (const args of [
      [],
      ["--target", "10.0.0.1:8450"],
      ["--target", "0.0.0.0:8450"],
      ["--target", "localhost:8450"],
      ["--target", "127.0.0.1:0"],
      ["--target", "127.0.0.1:70000"],
      ["--target", "127.0.0.1:8450", "--allow-file", "allow"],
      ["--target", "127.0.0.1:8450", "--allow-file", "/a b"],
      ["--target", "127.0.0.1:8450", "--alpn", "a b"],
      ["--target", "127.0.0.1:8450", "--max-streams", "0"],
      ["--target", "127.0.0.1:8450", "--max-streams-per-peer", "0"],
      ["--target", "127.0.0.1:8450", "--max-streams-per-peer", "x"],
      ["--target", "127.0.0.1:8450", "--max-streams-per-peer", "129"],
      ["--target", "127.0.0.1:8450", "--max-streams", "8", "--max-streams-per-peer", "9"],
      ["--target", "127.0.0.1:8450", "--max-conns-per-peer", "0"],
      ["--target", "127.0.0.1:8450", "--max-conns-per-peer", "x"],
      ["--target", "127.0.0.1:8450", "--max-conns-per-peer", "129"],
      ["--target", "127.0.0.1:8450", "--max-streams", "8", "--max-conns-per-peer", "9"],
      ["--target", "127.0.0.1:8450", "--allow-mode", "off"],
      ["--target", "127.0.0.1:8450", "--purge"],
      ["--bogus"],
    ]) {
      const r = await s.exec(...args);
      assert.notEqual(r.code, 0, args.join(" "));
    }
    assert.deepEqual(await s.calls(), [], "nothing reached systemctl");
  } finally {
    await s.cleanup();
  }
});

test("refuses a buzz-host-iroh without gateway mode", async () => {
  const s = await sandbox({ gatewayMode: false });
  try {
    const r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no gateway mode/);
    assert.deepEqual(await s.calls(), []);
  } finally {
    await s.cleanup();
  }
});

test("refuses --allow-mode on a buzz-host-iroh that lacks it, before changing anything", async () => {
  const s = await sandbox({ allowModeFlag: false });
  try {
    const r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "log");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no --allow-mode/);
    assert.deepEqual(await s.calls(), []);
    await assert.rejects(fs.access(path.join(s.home, ".config/buzz-host/gateway")), "nothing written");
  } finally {
    await s.cleanup();
  }
});

test("refuses --max-streams-per-peer on a buzz-host-iroh that lacks it", async () => {
  const s = await sandbox({ perPeerFlag: false });
  try {
    const r = await s.exec("--target", "127.0.0.1:8450", "--max-streams-per-peer", "8");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no --max-streams-per-peer/);
    assert.deepEqual(await s.calls(), []);
    // Without the flag, an older binary is still fine.
    const ok = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(ok.code, 0, ok.stderr);
  } finally {
    await s.cleanup();
  }
});

test("refuses --max-conns-per-peer on a buzz-host-iroh that lacks it", async () => {
  const s = await sandbox({ connsFlag: false });
  try {
    const r = await s.exec("--target", "127.0.0.1:8450", "--max-conns-per-peer", "2");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no --max-conns-per-peer/);
    assert.deepEqual(await s.calls(), []);
    const ok = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(ok.code, 0, ok.stderr);
  } finally {
    await s.cleanup();
  }
});

test("install, re-run, change, remove, purge", async () => {
  const s = await sandbox();
  try {
    // Install: unit copied, env 0600 in a 0700 dir, unit enabled and started, address copied.
    let r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 0, r.stderr);
    const unitDst = path.join(s.home, ".config/systemd/user", UNIT);
    assert.equal(await fs.readFile(unitDst, "utf8"), await fs.readFile(path.join(here, UNIT), "utf8"));
    assert.equal(await mode(cfg(s.home)), 0o700);
    assert.equal(await mode(cfg(s.home, "gateway.env")), 0o600);
    const envText = await fs.readFile(cfg(s.home, "gateway.env"), "utf8");
    assert.match(envText, /^BUZZ_GATEWAY_TARGET=127\.0\.0\.1:8450$/m);
    assert.match(envText, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1$/m);
    const stateAddr = path.join(s.home, ".local/state/buzz-host/gateway-addr.json");
    assert.equal(JSON.parse(await fs.readFile(stateAddr, "utf8")).endpointAddr, "ADDR");
    assert.equal(await mode(stateAddr), 0o600);
    assert.match(r.stdout, /gateway address: .*gateway-addr\.json/);
    let calls = await s.calls();
    assert.ok(calls.includes("--user daemon-reload"));
    assert.ok(calls.includes(`--user enable ${UNIT}`));
    assert.ok(calls.includes(`--user restart ${UNIT}`));
    assert.ok(calls.every((c) => c.startsWith("--user ")), "user units only");
    assert.ok(!calls.some((c) => /buzz-host\.service|buzz-host-iroh\.service|iroh\.key/.test(c)), "never touches buzz-host");

    // Re-run with the same settings: no restart.
    const before = calls.length;
    r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /not restarted/);
    calls = await s.calls();
    assert.ok(!calls.slice(before).some((c) => c.includes("restart")), calls.slice(before).join("|"));

    // A hand-set relay policy survives; a changed setting restarts once.
    await fs.appendFile(cfg(s.home, "gateway.env"), "BUZZ_MESH_IROH_RELAYS=0\n");
    await fs.writeFile(cfg(s.home, "iroh-gateway.key"), "k", { mode: 0o600 });
    const before2 = (await s.calls()).length;
    r = await s.exec("--target", "127.0.0.1:8450", "--max-streams", "64");
    assert.equal(r.code, 0, r.stderr);
    const env2 = await fs.readFile(cfg(s.home, "gateway.env"), "utf8");
    assert.match(env2, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --max-streams 64$/m);
    assert.match(env2, /^BUZZ_MESH_IROH_RELAYS=0$/m);
    assert.equal((await s.calls()).slice(before2).filter((c) => c === `--user restart ${UNIT}`).length, 1);

    // Remove: unit, env and address copy gone; key kept.
    r = await s.exec("--remove");
    assert.equal(r.code, 0, r.stderr);
    assert.ok((await s.calls()).includes(`--user disable --now ${UNIT}`));
    await assert.rejects(fs.access(unitDst));
    await assert.rejects(fs.access(cfg(s.home, "gateway.env")));
    await assert.rejects(fs.access(stateAddr));
    await fs.access(cfg(s.home, "iroh-gateway.key"));
    assert.match(r.stdout, /kept .*iroh-gateway\.key/);

    // Purge: the gateway config dir goes too. Removing twice is fine.
    r = await s.exec("--remove", "--purge");
    assert.equal(r.code, 0, r.stderr);
    await assert.rejects(fs.access(cfg(s.home)));
  } finally {
    await s.cleanup();
  }
});

test("fails clearly when the gateway never writes its address", async () => {
  const s = await sandbox();
  try {
    // A systemctl whose restart starts nothing.
    await fs.writeFile(path.join(s.root, "fakebin/systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no address .* journalctl --user -u buzz-host-iroh-gateway/);
  } finally {
    await s.cleanup();
  }
});

test("a flag with no value says so instead of exiting silently", async () => {
  const s = await sandbox();
  try {
    for (const flag of ["--target", "--alpn", "--allow-file", "--allow-mode", "--max-streams", "--max-streams-per-peer"]) {
      const args = flag === "--target" ? [flag] : ["--target", "127.0.0.1:8450", flag];
      const r = await s.exec(...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.stderr, new RegExp(`${flag} needs a value`));
    }
    assert.deepEqual(await s.calls(), []);
  } finally {
    await s.cleanup();
  }
});

test("refuses an allow file under /tmp or /var/tmp (PrivateTmp hides it from the unit)", async () => {
  const s = await sandbox();
  try {
    for (const p of ["/tmp/allow", "/tmp", "/var/tmp/gw/allow", "/home/x/../../tmp/allow"]) {
      const r = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-file", p);
      assert.equal(r.code, 1, p);
      assert.match(r.stderr, /PrivateTmp/, p);
    }
    const ok = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-file", "/tmpfiles/allow");
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(await s.calls(), []);
  } finally {
    await s.cleanup();
  }
});

test("warns about a group- or other-writable allow file", async () => {
  const s = await sandbox();
  // Outside /tmp, which the installer refuses.
  const dir = await fs.mkdtemp(path.join(os.homedir(), ".gw-allow-test-"));
  try {
    const allow = path.join(dir, "allow");
    await fs.writeFile(allow, `# one device\n${"a".repeat(64)}  # phone\n`);
    for (const [m, warn] of [[0o600, false], [0o644, false], [0o664, true], [0o602, true]]) {
      await fs.chmod(allow, m);
      const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(/group- or other-writable/.test(r.stderr), warn, `mode ${m.toString(8)}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, /isn't owned by/);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await s.cleanup();
  }
});

test("an empty custom allow file is refused in enforce mode (its default with --allow-file)", async () => {
  const s = await sandbox();
  const dir = await fs.mkdtemp(path.join(os.homedir(), ".gw-allow-test-"));
  try {
    const allow = path.join(dir, "allow");
    for (const text of ["", "\n", "# only comments\n   # indented\n\n"]) {
      await fs.writeFile(allow, text);
      const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(r.code, 1, JSON.stringify(text));
      assert.match(r.stderr, /no approved devices/);
    }
    assert.deepEqual(await s.calls(), []);
    // Log mode accepts it (that's how a list is started).
    const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow, "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await s.cleanup();
  }
});

test("enforce mode needs at least one entry the gateway accepts, and no invalid ones", async () => {
  const s = await sandbox();
  const dir = await fs.mkdtemp(path.join(os.homedir(), ".gw-allow-test-"));
  const hex = "ab".repeat(32);
  const b32 = "a".repeat(51) + "q";
  try {
    const allow = path.join(dir, "allow");
    const refused = [
      // Any non-comment text used to pass; the gateway would refuse everyone.
      ["not-a-node-id\n", /line 1 isn't a node id/],
      [`# header\n${hex.slice(1)}  # one short\n`, /line 2 isn't a node id/],
      [`${hex.toUpperCase()}\n`, /line 1 isn't a node id/],
      [`${hex}\nlaptop\n`, /line 2 isn't a node id/],
      // A byte order mark: Rust's trim keeps it, so the gateway can't parse the line.
      [`\uFEFF${hex}\n`, /line 1 isn't a node id/],
      ["# only comments\n\n", /no approved devices/],
    ];
    for (const [text, why] of refused) {
      await fs.writeFile(allow, text);
      const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(r.code, 1, JSON.stringify(text));
      assert.match(r.stderr, why, JSON.stringify(text));
    }
    assert.deepEqual(await s.calls(), []);
    for (const text of [`${hex}\n`, `  ${hex}\t# phone\r\n# old\n`, `${b32} # base32\n`, hex]) {
      await fs.writeFile(allow, text);
      const r = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(r.code, 0, r.stderr);
      const i = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(i.code, 0, `${JSON.stringify(text)}: ${i.stderr}`);
    }
    // Unreadable: refused in enforce mode.
    if (process.getuid?.() !== 0) {
      await fs.writeFile(allow, `${hex}\n`);
      await fs.chmod(allow, 0o000);
      const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /isn't a readable file/);
      await fs.chmod(allow, 0o600);
    }
    // A directory in its place too.
    const sub = path.join(dir, "sub");
    await fs.mkdir(sub);
    const r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", sub);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /isn't a readable file/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await s.cleanup();
  }
});

test("log mode creates a missing custom allow file without re-moding an existing directory", async () => {
  const s = await sandbox();
  const dir = await fs.mkdtemp(path.join(os.homedir(), ".gw-allow-test-"));
  try {
    await fs.chmod(dir, 0o755);
    const allow = path.join(dir, "allow");
    let r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", allow, "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await mode(dir), 0o755, "the existing directory keeps its mode");
    assert.equal(await mode(allow), 0o600);
    // A missing directory is created private.
    const nested = path.join(dir, "new", "allow");
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-file", nested, "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await mode(path.dirname(nested)), 0o700);
    assert.equal(await mode(dir), 0o755);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await s.cleanup();
  }
});

test("leaves buzz-host's own config dir mode alone", async () => {
  const s = await sandbox();
  try {
    const parent = path.join(s.home, ".config/buzz-host");
    await fs.mkdir(parent, { recursive: true, mode: 0o755 });
    await fs.chmod(parent, 0o755);
    const r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await mode(parent), 0o755);
    assert.equal(await mode(cfg(s.home)), 0o700);
  } finally {
    await s.cleanup();
  }
});

test("no user bus: install and remove stop before changing anything", async () => {
  const s = await sandbox();
  try {
    let r = await s.exec("--target", "127.0.0.1:8450");
    assert.equal(r.code, 0, r.stderr);
    const unitDst = path.join(s.home, ".config/systemd/user", UNIT);
    const stateAddr = path.join(s.home, ".local/state/buzz-host/gateway-addr.json");
    const envBefore = await fs.readFile(cfg(s.home, "gateway.env"), "utf8");
    // Every systemctl --user call fails, as over ssh without a session.
    await fs.writeFile(
      path.join(s.root, "fakebin/systemctl"),
      `#!/bin/sh\necho "$*" >>"${path.join(s.root, "systemctl.log")}"\necho "Failed to connect to bus" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const before = (await s.calls()).length;
    for (const args of [["--remove"], ["--remove", "--purge"], ["--target", "127.0.0.1:8450", "--max-streams", "8"]]) {
      r = await s.exec(...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.stderr, /can't reach the systemd user manager.*Nothing was changed/, args.join(" "));
    }
    await fs.access(unitDst);
    await fs.access(stateAddr);
    assert.equal(await fs.readFile(cfg(s.home, "gateway.env"), "utf8"), envBefore);
    assert.ok((await s.calls()).slice(before).every((c) => c === "--user show-environment"));
  } finally {
    await s.cleanup();
  }
});

test("--allow-mode: log or enforce, default allow file, log mode starts an empty list", async () => {
  const s = await sandbox();
  try {
    let r = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-file", "/h/allow", "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --allow-file \/h\/allow --allow-mode log$/m);
    // Without --allow-file, the mode uses the default list in the gateway's config dir.
    r = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-mode", "enforce");
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`--allow-file ${cfg(s.home, "allow")} --allow-mode enforce`), r.stdout);
    // An --allow-file alone keeps today's behaviour (enforce) and today's args.
    r = await s.exec("--print-env", "--target", "127.0.0.1:8450", "--allow-file", "/h/allow");
    assert.match(r.stdout, /^BUZZ_GATEWAY_ARGS=--alpn buzz-gateway\/tls\/1 --allow-file \/h\/allow$/m);

    // Enforce with no list yet would lock everyone out: refused, nothing changed.
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "enforce");
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /admit nobody/);
    assert.deepEqual(await s.calls(), []);

    // Install in log mode: the empty list is created (0600), with no "admits nobody" warning.
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /admits nobody/);
    const allow = cfg(s.home, "allow");
    assert.equal(await mode(allow), 0o600);
    assert.match(await fs.readFile(allow, "utf8"), /^# Devices approved/);
    // A re-run keeps an existing list as it is.
    await fs.writeFile(allow, "# mine\n");
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "log");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /not restarted/);
    assert.equal(await fs.readFile(allow, "utf8"), "# mine\n");
    // Enforce with a list that exists but has no entries would admit nobody too.
    const before = (await s.calls()).length;
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "enforce");
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /no approved devices: enforcing it would admit nobody/);
    assert.equal((await s.calls()).length, before, "nothing reached systemctl");
    assert.doesNotMatch(await fs.readFile(cfg(s.home, "gateway.env"), "utf8"), /enforce/);
    // Switching to enforce with a device listed restarts once with the new args.
    await fs.writeFile(allow, `# mine\n${"a".repeat(64)}  # phone\n`);
    r = await s.exec("--target", "127.0.0.1:8450", "--allow-mode", "enforce");
    assert.equal(r.code, 0, r.stderr);
    assert.match(await fs.readFile(cfg(s.home, "gateway.env"), "utf8"), /--allow-mode enforce$/m);
  } finally {
    await s.cleanup();
  }
});
