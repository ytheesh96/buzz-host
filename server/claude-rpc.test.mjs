// claude.* through a running buzz-host: who is refused, what hello says, and
// that no other call starts a Claude agent while Claude is off, also after a
// restart of buzz-host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenStore } from "./auth.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";
import { connect, freePort } from "./testing/rpc-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pk = (n) => n.toString(16).padStart(64, "0");
const KEY = ["sk", "ant", "api03", "k".repeat(40)].join("-");
const CHANNEL = "11111111-2222-4333-8444-555555555555";

test("buzz-host: claude.* is the owner's, and off holds every Claude agent down until on", { timeout: 90_000 }, async (t) => {
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join("/tmp", "bh-cr-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  const units = path.join(tmp, "units");
  await Promise.all([home, run, bin, units, path.join(home, "fake")].map((d) => fs.mkdir(d, { recursive: true, mode: 0o700 })));
  // A systemctl that keeps each unit's state in a file.
  const calls = path.join(tmp, "calls");
  await fs.writeFile(
    path.join(bin, "systemctl"),
    `#!/bin/sh
shift
echo "$*" >> '${calls}'
verb="$1"; shift; [ "$1" = "--now" ] && shift
case "$verb" in
  is-active) rc=0; for u; do s=$(cat "${units}/$u" 2>/dev/null || echo inactive); echo "$s"; [ "$s" = active ] || rc=3; done; exit $rc ;;
  enable|restart|start) echo active > "${units}/$1" ;;
  disable|stop) echo inactive > "${units}/$1" ;;
esac
`,
    { mode: 0o755 },
  );
  await fs.copyFile(path.join(HERE, "testing/fake-claude.sh"), path.join(bin, "claude"));
  const [port, guestPort] = [await freePort(), await freePort()];
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false, iroh: false }));
  const add = async (n, name, fields) => {
    const dir = path.join(home, ".local/share/buzz-host/agents", pk(n));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "key"), `${String(n).repeat(64)}\n`);
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ pubkey: pk(n), name, owner: pk(9), community: "ws://127.0.0.1:9", runner: "host", activated: true, ...fields }));
    await fs.writeFile(path.join(units, `buzz-agent@${pk(n)}.service`), "active\n");
  };
  await add(1, "Ada", { runtime: "claude" });
  await add(2, "Gravity", { runtime: "antigravity" });
  const state = async (n) => (await fs.readFile(path.join(units, `buzz-agent@${pk(n)}.service`), "utf8")).trim();
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const guestToken = (await tokens.create({ label: "friend", ownerPubkey: pk(9), allowedRuntimes: ["claude"] })).token;
  const delegateToken = (await tokens.createDelegate({ label: "other machine", ownerPubkey: pk(9), agents: "all", allowedRuntimes: ["claude"] })).token;

  let output = "";
  const boot = async () => {
    output = "";
    const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
      env: { PATH: `${bin}:/usr/bin:/bin`, BUZZ_HOST_CLAUDE_BIN: path.join(bin, "claude"), HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp, BUZZHOST_IDLE_POLL_MS: "100" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const deadline = Date.now() + 20_000;
    while (!(output.includes(`admin listening on 127.0.0.1:${port}`) && output.includes(`guest listening on 127.0.0.1:${guestPort}`)) && child.exitCode === null && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
    return child;
  };
  let child = await boot();
  defer(() => stopChild(child));
  const asOwner = async () => {
    const socket = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
    defer(() => socket.close());
    return socket;
  };
  let owner = await asOwner();
  const guest = await connect(guestPort);
  defer(() => guest.close());
  await guest.call("auth", { token: guestToken });
  const delegate = await connect(guestPort);
  defer(() => delegate.close());
  await delegate.call("auth", { token: delegateToken });

  // hello tells the owner's app that the methods are here; a guest's isn't told.
  assert.equal((await owner.call("hello")).capabilities.claude, 1);
  assert.equal("claude" in (await guest.call("hello")).capabilities, false);
  // Each app is asked about the switches of the plugins its agents can have here.
  assert.deepEqual((await owner.call("hello")).capabilities.plugins, ["buzz.agents", "buzz.docs", "buzz.github", "buzz.plugin-development", "buzz.reminders"]);
  assert.deepEqual((await guest.call("hello")).capabilities.plugins, ["buzz.docs"]);
  // The guest even owns these agents (same owner pubkey): still refused.
  const names = ["claude.status", "claude.progress", "claude.install.start", "claude.install.cancel", "claude.signin.start", "claude.signin.cancel", "claude.signin.code", "claude.key.set", "claude.key.remove", "claude.set"];
  for (const name of names) {
    await assert.rejects(guest.call(name, { enabled: false, key: KEY }), /not permitted for guest/, name);
    await assert.rejects(delegate.call(name, { enabled: false, key: KEY }), /not permitted for delegate/, name);
  }
  assert.deepEqual([await state(1), await state(2)], ["active", "active"]);
  await assert.rejects(owner.call("claude.signin.code", { code: "a#b" }), /turned off/, "off unless config.json says so");

  const st = await owner.call("claude.status");
  assert.deepEqual([st.on, st.claude.installed, st.signIn.signedIn], [true, true, false]);
  assert.deepEqual(st.agents, [{ pubkey: pk(1), name: "Ada", runner: "host", running: true }]);

  await owner.call("events.subscribe", { topics: ["claude"] });
  assert.equal((await owner.call("claude.key.set", { key: KEY })).key.set, true);
  assert.equal((await owner.call("claude.status")).signIn.method, "api-key");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(owner.events.some((e) => e.data?.topic === "claude"));

  assert.deepEqual(await owner.call("claude.set", { enabled: false }), { on: false, stopped: [{ pubkey: pk(1), name: "Ada" }], failed: [] });
  assert.deepEqual([await state(1), await state(2)], ["inactive", "active"]);
  const claude = (await owner.call("hello")).runtimes.find((r) => r.id === "claude");
  assert.deepEqual([claude.available, claude.off], [false, true]);

  // Saves keep working, and nothing starts it again.
  const holds = async () => {
    await owner.call("instructions.set", { pubkey: pk(1), instructions: "Be brief." });
    await owner.call("settings.set", { pubkey: pk(1), effort: "high" });
    await owner.call("orchestrator.set", { pubkey: pk(1), enabled: true });
    await owner.call("orchestrator.set", { pubkey: pk(1), enabled: false });
    await assert.rejects(owner.call("restart", { pubkey: pk(1) }), /Claude is turned off/);
    await assert.rejects(owner.call("settings.set", { pubkey: pk(2), runtime: "claude" }), /Claude is turned off/);
    await assert.rejects(owner.call("chat.settings.set", { pubkey: pk(2), channelId: CHANNEL, runtime: "claude" }), /Claude is turned off/);
    await assert.rejects(owner.call("provision", { name: "New", community: "ws://127.0.0.1:9", config: { runtime: "claude" } }), /Claude is turned off/);
    assert.equal(await state(1), "inactive");
  };
  await holds();
  assert.equal((await owner.call("instructions.get", { pubkey: pk(1) })).instructions, "Be brief.");

  // A runner from before the switch doesn't know it: it is restarted, once its turn has ended.
  let busy = true;
  const asked = [];
  const old = createServer((socket) => socket.on("error", () => {}).on("data", (line) => {
    const { op } = JSON.parse(line);
    asked.push(op);
    socket.end(`${JSON.stringify(op === "busy" ? { busy, turns: busy ? 1 : 0 } : { error: "unknown op" })}\n`);
  }));
  const sockets = path.join(run, "buzz-host", `${pk(2).slice(0, 16)}.d`);
  await fs.mkdir(sockets, { recursive: true, mode: 0o700 });
  await new Promise((resolve) => old.listen(path.join(sockets, "1.sock"), resolve));
  const restarts = async () => (await fs.readFile(calls, "utf8")).split("\n").filter((line) => line === `restart buzz-agent@${pk(2)}.service`).length;
  const restarted = await restarts();
  await owner.call("claude.set", { enabled: false });
  assert.ok(asked.includes("claude_changed"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await restarts(), restarted, "not in the middle of its turn");
  busy = false;
  for (let i = 0; i < 100 && (await restarts()) === restarted; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await restarts(), restarted + 1);
  await new Promise((resolve) => old.close(resolve));

  // It survives a restart of buzz-host.
  await stopChild(child);
  child = await boot();
  owner = await asOwner();
  assert.equal((await owner.call("claude.status")).on, false);
  assert.deepEqual([await state(1), await state(2)], ["inactive", "active"]);
  await holds();

  // An agent that leaves Claude starts right away.
  await owner.call("settings.set", { pubkey: pk(1), runtime: "antigravity" });
  assert.equal(await state(1), "active");
  await owner.call("claude.set", { enabled: true });
  await owner.call("settings.set", { pubkey: pk(1), runtime: "claude" });
  await owner.call("claude.set", { enabled: false });
  assert.equal(await state(1), "inactive");
  assert.deepEqual((await owner.call("claude.set", { enabled: true })).started, [{ pubkey: pk(1), name: "Ada" }]);
  assert.equal(await state(1), "active");
  assert.equal(output.includes(KEY), false, "the key isn't in the log");
});
