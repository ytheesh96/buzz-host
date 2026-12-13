// Agents saved while hosts still had the acp harness: buzz-host's start moves
// them to the native runner; a Codex one is left as it is.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createTokenStore } from "./auth.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const pk = (n) => n.toString(16).padStart(64, "0");

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("buzz-host start moves acp agents to the native runner once, and leaves Codex ones alone", { timeout: 90_000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "acp-agents-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  await Promise.all([home, run, bin].map((d) => fs.mkdir(d, { mode: 0o700 })));
  // Never the real systemd: every unit is "active", and calls are recorded.
  const calls = path.join(tmp, "systemctl.log");
  for (const name of ["systemctl", "launchctl"])
    await fs.writeFile(path.join(bin, name), `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$*" in *is-active*) echo active ;; esac\n`, { mode: 0o755 });
  const port = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false }));
  const agents = path.join(home, ".local/share/buzz-host/agents");
  const oldEnv = (pubkey) => `export BUZZ_HOST_RUNNER='host'\nexport BUZZ_ACP_MCP_COMMAND='${path.join(agents, pubkey, "mcp", "buzz")}'\n`;
  const add = async (n, meta) => {
    const pubkey = pk(n);
    await fs.mkdir(path.join(agents, pubkey), { recursive: true });
    await fs.writeFile(path.join(agents, pubkey, "key"), `${"1".repeat(64)}\n`);
    await fs.writeFile(path.join(agents, pubkey, "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
    await fs.writeFile(path.join(agents, pubkey, "meta.json"), JSON.stringify({ pubkey, owner: pk(9), community: "ws://127.0.0.1:9", runner: "host", activated: true, ...meta }));
    await fs.writeFile(path.join(agents, pubkey, "runtime.env"), oldEnv(pubkey));
  };
  await add(1, { name: "Claudia", runtime: "claude", harness: "acp" });
  await add(2, { name: "Agnes", runtime: "antigravity" });
  await add(3, { name: "Cody", runtime: "codex" });
  // Custom runtimes are opt-in: the owner's agent gets the line (no restart, it waits for the next one); an agent
  // given to a guest (its owner is bound to a guest token) that has it loses it, and restarts.
  const native = (pubkey, extra = "") => `export BUZZ_HOST_RUNNER='host'\nexport BUZZ_HOST_HARNESS='native'\n${extra}export BUZZ_ACP_MCP_COMMAND='${path.join(agents, pubkey, "mcp", "buzz")}'\n`;
  await add(4, { name: "Olive", runtime: "claude", harness: "native" });
  await fs.writeFile(path.join(agents, pk(4), "runtime.env"), native(pk(4)));
  await add(5, { name: "Gus", runtime: "claude", harness: "native", owner: pk(8) });
  await fs.writeFile(path.join(agents, pk(5), "runtime.env"), native(pk(5), "export BUZZ_HOST_CUSTOM_RUNTIMES='1'\n"));
  await createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") }).create({ label: "guest", ownerPubkey: pk(8), allowedRuntimes: ["claude"] });

  const boot = async () => {
    await fs.writeFile(calls, "");
    const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const exited = new Promise((resolve) => child.on("exit", resolve));
    const deadline = Date.now() + 20_000;
    while (!output.includes(`admin listening on 127.0.0.1:${port}`) && child.exitCode === null && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
    child.kill("SIGTERM");
    await exited;
    return (await fs.readFile(calls, "utf8")).split("\n").filter((line) => /restart/.test(line));
  };
  const env = (n) => fs.readFile(path.join(agents, pk(n), "runtime.env"), "utf8");
  const meta = async (n) => JSON.parse(await fs.readFile(path.join(agents, pk(n), "meta.json"), "utf8"));

  const restarted = await boot();
  for (const n of [1, 2]) {
    assert.match(await env(n), /^export BUZZ_HOST_HARNESS='native'$/m);
    assert.equal((await meta(n)).harness, "native", "so an older release, rolled back to, keeps it native");
    assert.equal(restarted.filter((line) => line.includes(pk(n))).length, 1);
  }
  assert.equal(await env(3), oldEnv(pk(3)));
  assert.equal((await meta(3)).harness, undefined);
  assert.deepEqual(restarted.filter((line) => line.includes(pk(3))), []);
  for (const n of [1, 2, 4]) assert.match(await env(n), /^export BUZZ_HOST_CUSTOM_RUNTIMES='1'$/m);
  assert.deepEqual(restarted.filter((line) => line.includes(pk(4))), []);
  assert.doesNotMatch(await env(5), /CUSTOM_RUNTIMES/);
  assert.equal(restarted.filter((line) => line.includes(pk(5))).length, 1);

  assert.deepEqual(await boot(), [], "the next start restarts nothing");
});
