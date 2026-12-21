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

async function setup(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bh-cli-mounts-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agents = path.join(home, ".local/share/buzz-host/agents");
  for (const [pubkey, name, runner, extra] of [
    [BOXED, "Boxed", "docker", {}],
    [HOSTED, "Hosted", "host", {}],
    [GUEST, "Guesty", "docker", { createdByTokenId: "tok_0123456789ab" }],
  ]) {
    await fs.mkdir(path.join(agents, pubkey), { recursive: true });
    await fs.writeFile(path.join(agents, pubkey, "meta.json"), JSON.stringify({ pubkey, name, runtime: "claude", runner, activated: true, ...extra }));
  }
  for (const d of ["Notes", ".ssh"]) await fs.mkdir(path.join(home, d));
  const host = createHost({ home, env: { HOME: home }, platform: "linux", uid: 1000, services: {} });
  const out = [];
  const io = { out: (s = "") => out.push(s), err: (s = "") => out.push(s) };
  const run = (...argv) => runMounts(argv, host, io);
  const file = path.join(agents, BOXED, "sandbox-mounts");
  return { home, run, out, file };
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
  assert.deepEqual(JSON.parse(out.join("\n")).mounts, [{ path: `${home}/Notes`, canonical: `${home}/Notes`, ok: true }]);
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
