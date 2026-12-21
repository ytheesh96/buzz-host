// `buzz-host mounts` against a temporary HOME.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHost, UsageError } from "./host.mjs";
import { COMMANDS } from "./main.mjs";
import { runMounts } from "./mounts.mjs";

const BOXED = "b".repeat(64);
const HOSTED = "c".repeat(64);
const GUEST = "d".repeat(64);
const GIVEN = "e".repeat(64);
const OWNER = "1".repeat(64);
const GUEST_OWNER = "2".repeat(64);

async function setup(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bh-cli-mounts-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agents = path.join(home, ".local/share/buzz-host/agents");
  for (const [pubkey, name, runner, extra] of [
    [BOXED, "Boxed", "docker", { owner: OWNER }],
    [HOSTED, "Hosted", "host", {}],
    [GUEST, "Guesty", "docker", { createdByTokenId: "tok_0123456789ab" }],
    [GIVEN, "Given", "docker", { owner: GUEST_OWNER }],
  ]) {
    await fs.mkdir(path.join(agents, pubkey), { recursive: true });
    await fs.writeFile(path.join(agents, pubkey, "meta.json"), JSON.stringify({ pubkey, name, runtime: "claude", runner, activated: true, ...extra }));
  }
  for (const d of ["Notes", ".ssh"]) await fs.mkdir(path.join(home, d));
  // A guest token bound to GUEST_OWNER: the admin gave "Given" to a guest.
  await fs.writeFile(
    path.join(home, ".local/share/buzz-host/tokens.json"),
    JSON.stringify({ version: 1, tokens: [{ id: "tok_aaaaaaaaaaaa", role: "guest", label: "g", ownerPubkey: GUEST_OWNER, allowedRuntimes: ["claude"], createdAt: 1 }] }),
  );
  const states = new Map();
  const restarts = [];
  const services = {
    status: async (pk) => states.get(pk) ?? "inactive",
    restart: async (pk) => {
      restarts.push(pk);
      states.set(pk, "active");
    },
  };
  const host = createHost({ home, env: { HOME: home }, platform: "linux", uid: 1000, services });
  const out = [];
  const io = { out: (s = "") => out.push(s), err: (s = "") => out.push(s) };
  const run = (...argv) => runMounts(argv, host, io);
  const file = path.join(agents, BOXED, "sandbox-mounts");
  return { home, run, out, file, states, restarts };
}

test("mounts: registered as a buzz-host command", () => {
  assert.ok(Object.hasOwn(COMMANDS, "mounts"));
});

test("mounts: add, list and rm for a Docker-sandboxed agent", async (t) => {
  const { home, run, out, file } = await setup(t);
  assert.equal(await run("Boxed"), 0);
  assert.match(out.pop(), /no extra folders/);
  assert.equal(await run("Boxed", "add", `${home}/Notes/../Notes`), 0);
  assert.equal(await fs.readFile(file, "utf8"), `${home}/Notes\n`);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.match(out.join("\n"), /restart it to apply: buzz-host restart Boxed/);
  // Adding it again is a no-op.
  assert.equal(await run("bbbb", "add", `${home}/Notes`), 0);
  assert.equal(await fs.readFile(file, "utf8"), `${home}/Notes\n`);
  out.length = 0;
  assert.equal(await run("Boxed", "list", "--json"), 0);
  assert.deepEqual(JSON.parse(out.join("\n")).mounts, [{ path: `${home}/Notes`, readonly: false, canonical: `${home}/Notes`, ok: true }]);
  assert.equal(await run("Boxed", "rm", `${home}/Notes`), 0);
  assert.equal(await fs.readFile(file, "utf8"), "");
  await assert.rejects(run("Boxed", "rm", `${home}/Notes`), /no extra folder/);
});

test("mounts: refuses protected folders, HOME, host and guest agents", async (t) => {
  const { home, run } = await setup(t);
  await assert.rejects(run("Boxed", "add", `${home}/.ssh`), /refused: .*hidden folder/);
  await assert.rejects(run("Boxed", "add", home), /refused: .*HOME itself/);
  await assert.rejects(run("Boxed", "add", "/etc"), /refused: .*outside HOME/);
  await fs.symlink(path.join(home, ".ssh"), path.join(home, "Notes/keys"));
  await assert.rejects(run("Boxed", "add", `${home}/Notes/keys`), /refused: .*hidden folder/);
  // Nested in another agent's folder.
  await fs.mkdir(path.join(home, "Notes/sub"));
  await fs.writeFile(path.join(home, ".local/share/buzz-host/agents", GUEST, "sandbox-mounts"), `${home}/Notes\n`);
  await assert.rejects(run("Boxed", "add", `${home}/Notes/sub`), /refused: .*inside another agent's/);
  assert.equal(await run("Boxed", "add", `${home}/Notes`), 0);
  await assert.rejects(run("Hosted", "add", `${home}/Notes`), /only for Docker-sandboxed agents/);
  await assert.rejects(run("Guesty", "add", `${home}/Notes`), /belongs to a guest/);
  // Same rule as buzz-host's isGuestAgent: an owner bound to a guest token makes it a guest's.
  await assert.rejects(run("Given", "add", `${home}/Notes`), /belongs to a guest/);
  await assert.rejects(run("Boxed", "frob"), UsageError);
  await assert.rejects(run("Boxed", "add"), UsageError);
});

test("mounts: list flags a hand-edited path that docker-run would refuse", async (t) => {
  const { home, run, out, file } = await setup(t);
  await fs.writeFile(file, `# wiki\n${home}/Notes\n${home}/.ssh\n`);
  assert.equal(await run("Boxed"), 0);
  assert.equal(out[0], `${home}/Notes`);
  assert.match(out[1], /\.ssh {2}REFUSED: .*hidden folder/);
});

test("mounts: add --ro, nesting and mode changes", async (t) => {
  const { home, run, out, file } = await setup(t);
  await fs.mkdir(path.join(home, "Notes/Wiki/.obsidian"), { recursive: true });
  assert.equal(await run("Boxed", "add", `${home}/Notes`), 0);
  assert.equal(await run("Boxed", "add", "--ro", `${home}/Notes/Wiki/.obsidian`), 0);
  assert.equal(await fs.readFile(file, "utf8"), `${home}/Notes\nro ${home}/Notes/Wiki/.obsidian\n`);
  // A read-write folder inside another is refused (the agent could swap it for a symlink).
  await assert.rejects(run("Boxed", "add", `${home}/Notes/Wiki`), /refused: .*is inside .*only nesting allowed/);
  // No silent mode flip either way.
  await assert.rejects(run("Boxed", "add", `${home}/Notes/Wiki/.obsidian`), /already has .* read-only; remove it first/);
  await assert.rejects(run("Boxed", "add", "--ro", `${home}/Notes`), /already has .* read-write; remove it first/);
  assert.equal(await run("Boxed", "add", "--ro", `${home}/Notes/Wiki/.obsidian`), 0);
  assert.match(out.pop(), /already has .*\(read-only\)/);
  out.length = 0;
  assert.equal(await run("Boxed"), 0);
  assert.deepEqual(out, [`${home}/Notes`, `${home}/Notes/Wiki/.obsidian  (read-only)`]);
  await assert.rejects(run("Boxed", "rm", "--ro", `${home}/Notes`), UsageError);
  await assert.rejects(run("Boxed", "add", "--no-restart", `${home}/Notes`), UsageError);
});

test("mounts: add refuses '#' and newlines (the file is line-based, # starts a comment)", async (t) => {
  const { home, run, file } = await setup(t);
  await fs.mkdir(path.join(home, "Notes #2"));
  await assert.rejects(run("Boxed", "add", `${home}/Notes #2`), /refused: .*'#'/);
  await assert.rejects(run("Boxed", "add", `${home}/Notes\n${home}/.ssh`), /refused: .*control character/);
  await assert.rejects(fs.readFile(file, "utf8"), { code: "ENOENT" });
});

test("mounts: list flags a symlink swapped into a listed path, and a nesting docker-run refuses", async (t) => {
  const { home, run, out, file } = await setup(t);
  await fs.mkdir(path.join(home, "Notes/sub"));
  await fs.mkdir(path.join(home, "Documents"));
  await fs.writeFile(file, `${home}/Notes\n${home}/Notes/sub\n`);
  assert.equal(await run("Boxed"), 0);
  assert.match(out.pop(), /^REFUSED: .*is inside/);
  out.length = 0;
  await fs.rm(path.join(home, "Notes/sub"), { recursive: true });
  await fs.symlink(path.join(home, "Documents"), path.join(home, "Notes/sub"));
  await fs.writeFile(file, `${home}/Notes\nro ${home}/Notes/sub\n`);
  assert.equal(await run("Boxed"), 0);
  assert.match(out[1], /sub {2}\(read-only\) {2}REFUSED: .*now resolves to .*Documents/);
});

test("mounts: rm restarts a running agent, or warns with --no-restart", async (t) => {
  const { home, run, out, file, states, restarts } = await setup(t);
  await fs.mkdir(path.join(home, "Papers"));
  await fs.writeFile(file, `${home}/Notes\n${home}/Papers\n`);
  // Not running: nothing to restart.
  assert.equal(await run("Boxed", "rm", `${home}/Papers`), 0);
  assert.match(out.pop(), /isn't running/);
  assert.deepEqual(restarts, []);
  await fs.writeFile(file, `${home}/Notes\n${home}/Papers\n`);
  for (const state of ["active", "activating"]) {
    states.set(BOXED, state);
    restarts.length = 0;
    await fs.writeFile(file, `${home}/Notes\n${home}/Papers\n`);
    assert.equal(await run("Boxed", "rm", `${home}/Papers`), 0);
    assert.deepEqual(restarts, [BOXED]);
    assert.match(out.pop(), /restarted Boxed .*no longer has the folder/);
  }
  restarts.length = 0;
  assert.equal(await run("Boxed", "rm", "--no-restart", `${home}/Notes`), 0);
  assert.deepEqual(restarts, []);
  assert.match(out.pop(), /WARNING: Boxed is running and still has .*Notes mounted until it restarts/);
  assert.equal(await fs.readFile(file, "utf8"), "");
});
