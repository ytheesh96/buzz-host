import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  describeGatewayBinary,
  GATEWAY_RESTART_COMMAND,
  GATEWAY_UNIT,
  gatewayAfterInstall,
  gatewayBinaryState,
  restartGatewayFromEnv,
} from "./gateway-binary.mjs";

/** A lib/bin/buzz-host-iroh, an older copy, and a fake /proc whose <pid>/exe links where we say. */
async function setup(t, { active = true, pid = 4242, exe = "installed" } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-gwbin-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const binPath = path.join(dir, "lib/bin/buzz-host-iroh");
  await fs.mkdir(path.dirname(binPath), { recursive: true });
  await fs.writeFile(binPath, "new\n", { mode: 0o755 });
  const old = path.join(dir, "old-buzz-host-iroh");
  await fs.writeFile(old, "old\n", { mode: 0o755 });
  const procRoot = path.join(dir, "proc");
  await fs.mkdir(path.join(procRoot, String(pid)), { recursive: true });
  const target = exe === "installed" ? binPath : exe === "old" ? old : exe;
  await fs.symlink(target, path.join(procRoot, String(pid), "exe"));
  const calls = [];
  const state = { restartFails: false, help: () => ({ stdout: "usage: buzz-host-iroh gateway --target <t> [--max-streams <n>]\n" }) };
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === binPath) return state.help();
    if (cmd !== "systemctl") throw new Error(`unexpected ${cmd}`);
    if (args[1] === "show") return { stdout: active ? `MainPID=${pid}\nActiveState=active\n` : "MainPID=0\nActiveState=inactive\n" };
    if (args[1] === "restart") {
      if (state.restartFails) throw Object.assign(new Error("exit 1"), { stderr: "Job failed\n" });
      return { stdout: "" };
    }
    throw new Error(`unexpected systemctl ${args.join(" ")}`);
  };
  return { binPath, procRoot, run, calls, state, platform: "linux", fs };
}

test("gatewayBinaryState: current when the unit runs the installed file", async (t) => {
  const h = await setup(t);
  assert.deepEqual(await gatewayBinaryState(h), { state: "current", pid: 4242 });
  assert.deepEqual(h.calls[0], ["systemctl", "--user", "show", GATEWAY_UNIT, "-p", "ActiveState", "-p", "MainPID"]);
});

test("gatewayBinaryState: stale after the file was replaced (different inode)", async (t) => {
  const h = await setup(t, { exe: "old" });
  assert.deepEqual(await gatewayBinaryState(h), { state: "stale", pid: 4242 });
});

test("gatewayBinaryState: stale from the '(deleted)' link text when /proc/<pid>/exe can't be followed", async (t) => {
  const h = await setup(t, { exe: "/home/u/.local/lib/buzz-host/bin/buzz-host-iroh (deleted)" });
  assert.equal((await gatewayBinaryState(h)).state, "stale");
});

test("gatewayBinaryState: none when the unit isn't running, not on Linux or systemd can't be asked; unknown when the binary is missing", async (t) => {
  const off = await setup(t, { active: false });
  assert.deepEqual(await gatewayBinaryState(off), { state: "none" });
  const mac = await setup(t);
  assert.deepEqual(await gatewayBinaryState({ ...mac, platform: "darwin" }), { state: "none" });
  assert.equal(mac.calls.length, 0, "no systemctl on macOS");
  const gone = await setup(t);
  await fs.rm(gone.binPath);
  assert.equal((await gatewayBinaryState(gone)).state, "unknown");
  const broken = await setup(t);
  assert.equal((await gatewayBinaryState({ ...broken, run: async () => { throw new Error("no bus"); } })).state, "none");
});

test("gatewayBinaryState: another copy of the same bytes is current; another size or content is stale", async (t) => {
  const h = await setup(t, { exe: "old" });
  await fs.writeFile(h.binPath, "old\n");
  assert.equal((await gatewayBinaryState(h)).state, "current");
  await fs.writeFile(h.binPath, "older\n");
  assert.equal((await gatewayBinaryState(h)).state, "stale");
});

test("gatewayAfterInstall: restart: false only reports", async (t) => {
  const h = await setup(t, { exe: "old" });
  const g = await gatewayAfterInstall({ ...h, restart: false });
  assert.equal(g.state, "stale");
  assert.equal(h.calls.filter((c) => c[2] === "restart").length, 0);
  assert.match(describeGatewayBinary(g), /old binary — restart when convenient/);
  assert.ok(describeGatewayBinary(g).includes(GATEWAY_RESTART_COMMAND));
});

test("gatewayAfterInstall: restarts a stale gateway once and leaves a current one alone", async (t) => {
  const h = await setup(t, { exe: "old" });
  const g = await gatewayAfterInstall({ ...h, sleep: async () => {} });
  assert.deepEqual(g, { state: "restarted", previousPid: 4242 });
  assert.deepEqual(h.calls.filter((c) => c[2] === "restart"), [["systemctl", "--user", "restart", GATEWAY_UNIT]]);

  const cur = await setup(t);
  assert.equal((await gatewayAfterInstall(cur)).state, "current");
  assert.equal(cur.calls.filter((c) => c[2] === "restart").length, 0);

  const fail = await setup(t, { exe: "old" });
  fail.state.restartFails = true;
  const f = await gatewayAfterInstall(fail);
  assert.equal(f.state, "restart-failed");
  assert.equal(f.error, "Job failed");
  assert.match(describeGatewayBinary(f), /still runs the old binary/);
});

test("gatewayAfterInstall: a binary that can't take over leaves the running gateway alone", async (t) => {
  const h = await setup(t, { exe: "old" });
  const cmdline = (...args) => fs.writeFile(path.join(h.procRoot, "4242/cmdline"), [h.binPath, ...args, ""].join("\0"));
  const go = () => gatewayAfterInstall({ ...h, sleep: async () => {} });
  const restarts = () => h.calls.filter((c) => c[2] === "restart").length;

  // Rolled back to a version from before an option gateway.env uses. "--max-streams" must not pass for it.
  await cmdline("gateway", "--target", "127.0.0.1:9", "--max-streams-per-peer", "4");
  let g = await go();
  assert.deepEqual(g, { state: "stale", pid: 4242, blocked: "the new one doesn't know --max-streams-per-peer" });
  assert.match(describeGatewayBinary(g), /not restarted: .*--max-streams-per-peer, so the old one keeps running/);

  await cmdline("gateway", "--target", "127.0.0.1:9");
  h.state.help = () => { throw Object.assign(new Error("exit 1"), { stderr: "version `GLIBC_9.9' not found\n" }); };
  g = await go();
  assert.match(g.blocked, /doesn't start \(version `GLIBC_9\.9' not found\)/);
  assert.equal(restarts(), 0);

  // An exit code with the usage text is still an answer.
  h.state.help = () => { throw Object.assign(new Error("exit 2"), { stderr: "usage: x gateway --target <t>\n" }); };
  assert.equal((await go()).state, "restarted");
  assert.equal(restarts(), 1);
});

test("restartGatewayFromEnv: only an explicit no turns it off", () => {
  for (const v of ["0", "false", "NO", "off"]) assert.equal(restartGatewayFromEnv({ BUZZ_HOST_RESTART_GATEWAY: v }), false, v);
  for (const v of [undefined, "", "1", "true", "yes"]) assert.equal(restartGatewayFromEnv({ BUZZ_HOST_RESTART_GATEWAY: v }), true, String(v));
});
