import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  legacyHarnessMissing,
  migrateAgents,
  migrationDisabled,
  needsMigration,
  pinLegacyAgents,
  rollbackAgents,
  withHarnessChoice,
} from "./harness-migration.mjs";

const pk = (n) => n.toString(16).padStart(64, "0");
const NOW = new Date("2026-12-03T10:00:00.000Z");

async function dataDir(t, agents) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-migration-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const meta of agents) {
    await fs.mkdir(path.join(dir, meta.pubkey), { recursive: true });
    await fs.writeFile(path.join(dir, meta.pubkey, "meta.json"), JSON.stringify(meta));
  }
  await fs.mkdir(path.join(dir, "not-an-agent"), { recursive: true });
  return dir;
}
const read = async (dir, pubkey) => JSON.parse(await fs.readFile(path.join(dir, pubkey, "meta.json"), "utf8"));

test("needsMigration: native-driver runtimes on (or defaulting to) acp, once", () => {
  for (const runtime of ["claude", "hermes", "antigravity"]) {
    assert.equal(needsMigration({ runtime }), true, `${runtime} unset`);
    assert.equal(needsMigration({ runtime, harness: "acp" }), true, `${runtime} acp`);
    assert.equal(needsMigration({ runtime, harness: "native" }), false, `${runtime} native`);
    assert.equal(needsMigration({ runtime, harness: "acp", harnessMigration: { from: "acp", to: "native", at: "x", rolledBackAt: "y" } }), false, `${runtime} rolled back`);
  }
  for (const runtime of ["codex", "pi", "goose", "", undefined]) assert.equal(needsMigration({ runtime }), false, `${runtime} has no native driver`);
  assert.equal(needsMigration(null), false);
});

test("migrateAgents moves Claude/Hermes/Antigravity to native with a record, logs each, and leaves Codex alone", async (t) => {
  const agents = [
    { pubkey: pk(1), name: "Claudia", runtime: "claude", activated: true },
    { pubkey: pk(2), name: "Hermia", runtime: "hermes", harness: "acp", profile: "career", activated: true },
    { pubkey: pk(3), name: "Agy", runtime: "antigravity", runner: "docker", activated: false },
    { pubkey: pk(4), name: "Cody", runtime: "codex", activated: true },
    { pubkey: pk(5), name: "Nat", runtime: "claude", harness: "native", activated: true },
  ];
  const dir = await dataDir(t, agents);
  const lines = [];
  const moved = await migrateAgents({ fs, dataDir: dir, now: NOW, log: (line) => lines.push(line) });
  assert.deepEqual(moved.map((m) => [m.name, m.from, m.activated, m.sandboxed]), [
    ["Claudia", "unset", true, false],
    ["Hermia", "acp", true, false],
    ["Agy", "unset", false, true],
  ]);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /harness migration: agent 00000000 \(Hermia, hermes\) acp -> native; roll back with `buzz-host harness set 000000000000 acp`/);
  const claudia = await read(dir, pk(1));
  assert.equal(claudia.harness, "native");
  assert.deepEqual(claudia.harnessMigration, { from: "unset", to: "native", at: NOW.toISOString() });
  assert.equal((await read(dir, pk(2))).profile, "career", "other settings are kept");
  assert.equal((await read(dir, pk(4))).harness, undefined, "Codex keeps the legacy harness");
  assert.equal((await read(dir, pk(5))).harnessMigration, undefined, "an already-native agent gets no record");
  const mode = (await fs.stat(path.join(dir, pk(1), "meta.json"))).mode & 0o777;
  assert.equal(mode, 0o600);
  // Idempotent: a second start moves nothing.
  assert.deepEqual(await migrateAgents({ fs, dataDir: dir, now: NOW }), []);
});

test("migrateAgents dryRun reports without writing", async (t) => {
  const dir = await dataDir(t, [{ pubkey: pk(1), name: "Claudia", runtime: "claude" }]);
  const moved = await migrateAgents({ fs, dataDir: dir, dryRun: true, log: () => {} });
  assert.equal(moved.length, 1);
  assert.equal((await read(dir, pk(1))).harness, undefined);
});

test("rollbackAgents returns migrated agents to acp, and the next start leaves them there", async (t) => {
  const dir = await dataDir(t, [
    { pubkey: pk(1), name: "Claudia", runtime: "claude", activated: true },
    { pubkey: pk(2), name: "Hermia", runtime: "hermes", activated: true },
    { pubkey: pk(3), name: "Nat", runtime: "claude", harness: "native" },
    { pubkey: pk(4), name: "Cody", runtime: "codex" },
  ]);
  await migrateAgents({ fs, dataDir: dir, now: NOW });
  const later = new Date("2026-12-03T11:00:00.000Z");
  const one = await rollbackAgents({ fs, dataDir: dir, pubkeys: [pk(2)], now: later });
  assert.deepEqual(one.map((r) => r.name), ["Hermia"]);
  const hermia = await read(dir, pk(2));
  assert.equal(hermia.harness, "acp");
  assert.equal(hermia.harnessMigration.rolledBackAt, later.toISOString());
  assert.equal(hermia.harnessMigration.from, "unset");
  // All: only agents the migration moved (not Nat, who was native already, nor Codex).
  const rest = await rollbackAgents({ fs, dataDir: dir, now: later });
  assert.deepEqual(rest.map((r) => r.name), ["Claudia"]);
  assert.equal((await read(dir, pk(3))).harness, "native");
  assert.equal((await read(dir, pk(4))).harness, undefined);
  assert.deepEqual(await migrateAgents({ fs, dataDir: dir, now: later }), [], "a rolled-back agent is not moved again");
});

test("withHarnessChoice: acp on a native runtime is a rollback; native clears it; Codex is plain", () => {
  const rolled = withHarnessChoice({ runtime: "claude", harness: "native" }, "acp", NOW);
  assert.equal(rolled.harness, "acp");
  assert.equal(rolled.harnessMigration.rolledBackAt, NOW.toISOString());
  assert.equal(needsMigration(rolled), false);
  const back = withHarnessChoice(rolled, "native", NOW);
  assert.equal(back.harness, "native");
  assert.equal(back.harnessMigration.rolledBackAt, undefined);
  assert.deepEqual(withHarnessChoice({ runtime: "codex" }, "acp", NOW), { runtime: "codex", harness: "acp" });
});

test("migrationDisabled: env BUZZ_HOST_HARNESS_MIGRATION=off or config harnessMigration: false", () => {
  assert.equal(migrationDisabled({}, {}), false);
  for (const value of ["off", "0", "false", "no", "OFF"]) assert.equal(migrationDisabled({ BUZZ_HOST_HARNESS_MIGRATION: value }, {}), true, value);
  assert.equal(migrationDisabled({ BUZZ_HOST_HARNESS_MIGRATION: "on" }, {}), false);
  assert.equal(migrationDisabled({}, { harnessMigration: false }), true);
  assert.equal(migrationDisabled({}, { harnessMigration: true }), false);
});

test("legacyHarnessMissing names what a legacy-harness agent would lack on this host", async (t) => {
  const lib = await fs.mkdtemp(path.join(os.tmpdir(), "harness-legacy-"));
  t.after(() => fs.rm(lib, { recursive: true, force: true }));
  const missing = await legacyHarnessMissing({ fs, lib, runtime: "claude" });
  assert.deepEqual(missing.map((f) => path.relative(lib, f)), [
    "bin/buzz-acp",
    "bin/acp-proxy",
    "shims/claude-agent-acp",
    "npm/node_modules/.bin/claude-agent-acp",
  ]);
  for (const rel of ["bin/buzz-acp", "bin/acp-proxy", "shims/hermes-acp"]) {
    await fs.mkdir(path.dirname(path.join(lib, rel)), { recursive: true });
    await fs.writeFile(path.join(lib, rel), "");
  }
  assert.deepEqual(await legacyHarnessMissing({ fs, lib, runtime: "hermes" }), []);
  assert.deepEqual((await legacyHarnessMissing({ fs, lib, runtime: "codex" })).map((f) => path.relative(lib, f)), ["shims/codex-acp", "npm/node_modules/.bin/codex-acp"]);
});

test("pinLegacyAgents (opt-out) pins unset Claude/Hermes/Antigravity agents to acp, without a record", async (t) => {
  const dir = await dataDir(t, [
    { pubkey: pk(1), name: "Claudia", runtime: "claude" },
    { pubkey: pk(2), name: "Hermia", runtime: "hermes", harness: "acp" },
    { pubkey: pk(3), name: "Cody", runtime: "codex" },
    { pubkey: pk(4), name: "Nat", runtime: "antigravity", harness: "native" },
  ]);
  const lines = [];
  const pinned = await pinLegacyAgents({ fs, dataDir: dir, log: (line) => lines.push(line) });
  assert.deepEqual(pinned.map((r) => r.name), ["Claudia"]);
  assert.match(lines[0], /harness migration off: agent 00000000 \(Claudia, claude\) kept on acp/);
  assert.equal((await read(dir, pk(1))).harness, "acp");
  assert.equal((await read(dir, pk(1))).harnessMigration, undefined);
  assert.equal((await read(dir, pk(3))).harness, undefined, "Codex untouched");
  assert.equal((await read(dir, pk(4))).harness, "native", "native untouched");
  // Lifting the opt-out later migrates both pinned and explicit-acp agents.
  assert.deepEqual((await migrateAgents({ fs, dataDir: dir, now: NOW })).map((r) => [r.name, r.from]), [["Claudia", "acp"], ["Hermia", "acp"]]);
});

// ---------- buzz-host start, end to end ----------

async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Boot server/buzz-host.mjs in a throwaway HOME (no systemd reachable), wait until it listens, stop it. */
async function bootOnce(home, run, port) {
  const { spawn } = await import("node:child_process");
  const here = path.dirname(new URL(import.meta.url).pathname);
  const child = spawn(process.execPath, [path.join(here, "buzz-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const deadline = Date.now() + 20_000;
  while (!output.includes(`admin listening on 127.0.0.1:${port}`) && child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
  child.kill("SIGTERM");
  await exited;
  return output;
}

test("buzz-host start migrates Claude/Hermes/Antigravity agents once and logs it; the opt-out pins them to acp", { timeout: 90_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "harness-boot-"));
  const run = await fs.mkdtemp(path.join(os.tmpdir(), "harness-run-"));
  await fs.chmod(run, 0o700);
  t.after(() => Promise.all([home, run].map((d) => fs.rm(d, { recursive: true, force: true }))));
  const port = await freePort();
  const configFile = path.join(home, ".config/buzz-host/config.json");
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  const config = { port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false };
  await fs.writeFile(configFile, JSON.stringify(config));
  const data = path.join(home, ".local/share/buzz-host/agents");
  const agents = [
    { pubkey: pk(1), name: "Claudia", runtime: "claude", runner: "host", activated: false },
    { pubkey: pk(2), name: "Hermia", runtime: "hermes", harness: "acp", runner: "host", activated: false },
    { pubkey: pk(3), name: "Cody", runtime: "codex", runner: "host", activated: false },
  ];
  for (const meta of agents) {
    await fs.mkdir(path.join(data, meta.pubkey), { recursive: true });
    await fs.writeFile(path.join(data, meta.pubkey, "meta.json"), JSON.stringify(meta));
  }

  // Opt-out first: unset Claudia is pinned to acp, explicit-acp Hermia and Codex stay as they are.
  await fs.writeFile(configFile, JSON.stringify({ ...config, harnessMigration: false }));
  let out = await bootOnce(home, run, port);
  assert.match(out, /harness migration: off/);
  assert.match(out, /harness migration off: agent 00000000 \(Claudia, claude\) kept on acp/);
  assert.equal((await read(data, pk(1))).harness, "acp");
  assert.equal((await read(data, pk(2))).harnessMigration, undefined);

  // Lift it: both move, once, with a log line each; Codex stays.
  await fs.writeFile(configFile, JSON.stringify(config));
  out = await bootOnce(home, run, port);
  assert.match(out, /harness migration: agent 00000000 \(Claudia, claude\) acp -> native/);
  assert.match(out, /harness migration: agent 00000000 \(Hermia, hermes\) acp -> native/);
  assert.doesNotMatch(out, /Cody/);
  assert.equal((await read(data, pk(1))).harness, "native");
  assert.equal((await read(data, pk(2))).harnessMigration.to, "native");
  assert.equal((await read(data, pk(3))).harness, undefined);

  out = await bootOnce(home, run, port);
  assert.doesNotMatch(out, /acp -> native/, "the next start moves nothing");
});
