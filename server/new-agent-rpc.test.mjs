// The "Hand out tasks" switch of an agent made through a running buzz-host: on for the machine
// owner's new agents, as before for a guest's and for one that was there already.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenStore } from "./auth.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";
import { connect, freePort } from "./testing/rpc-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pk = (n) => n.toString(16).padStart(64, "0");
const COMMUNITY = "ws://127.0.0.1:9";

test("buzz-host: a new agent of the owner may hand out tasks; a guest's and an existing one stay as they are", { timeout: 60_000 }, async (t) => {
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join("/tmp", "bh-na-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const bin = path.join(home, ".local/lib/buzz-host/bin");
  const agents = path.join(home, ".local/share/buzz-host/agents");
  await Promise.all([bin, agents, path.join(tmp, "run"), path.join(home, ".config/buzz-host")].map((d) => fs.mkdir(d, { recursive: true, mode: 0o700 })));
  for (const name of ["systemctl", "buzz"]) await fs.writeFile(path.join(bin, name), "#!/bin/sh\n[ \"$2\" = is-active ] && echo active\nexit 0\n", { mode: 0o755 });
  await fs.copyFile(path.join(HERE, "testing/fake-claude.sh"), path.join(bin, "claude"));
  const [port, guestPort] = [await freePort(), await freePort()];
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false, iroh: false }));
  const add = async (n, more) => {
    await fs.mkdir(path.join(agents, pk(n)));
    await fs.writeFile(path.join(agents, pk(n), "key"), `${String(n).repeat(64)}\n`);
    await fs.writeFile(path.join(agents, pk(n), "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
    await fs.writeFile(path.join(agents, pk(n), "meta.json"), JSON.stringify({ pubkey: pk(n), name: `Old ${n}`, owner: pk(9), community: COMMUNITY, runner: "host", runtime: "claude", harness: "native", activated: true, ...more }));
  };
  await add(1, {});
  await add(2, { orchestrate: true });
  // Set up by a release that didn't tell the runner about the switch.
  await fs.writeFile(path.join(agents, pk(2), "runtime.env"), `export BUZZ_HOST_HARNESS='native'\nexport BUZZ_ACP_MCP_COMMAND='${path.join(agents, pk(2), "mcp", "buzz")}'\nexport BUZZ_HOST_CUSTOM_RUNTIMES='1'\n`);
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const { token } = await tokens.create({ label: "friend", ownerPubkey: pk(8), allowedRuntimes: ["claude"], allowHostDesktop: true });

  let output = "";
  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, BUZZ_HOST_CLAUDE_BIN: path.join(bin, "claude"), HOME: home, XDG_RUNTIME_DIR: path.join(tmp, "run"), TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  defer(() => stopChild(child));
  const deadline = Date.now() + 20_000;
  while (!(output.includes(`admin listening on 127.0.0.1:${port}`) && output.includes(`guest listening on 127.0.0.1:${guestPort}`)) && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
  const owner = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
  defer(() => owner.close());
  const guest = await connect(guestPort);
  defer(() => guest.close());
  await guest.call("auth", { token });

  const read = (pubkey, file) => fs.readFile(path.join(agents, pubkey, file), "utf8");
  /** [meta.json, the agent's tools, the runner's environment] */
  const handsOut = async (pubkey) => [
    JSON.parse(await read(pubkey, "meta.json")).orchestrate,
    (await read(pubkey, "mcp/buzz")).includes("--orchestrate"),
    (await read(pubkey, "runtime.env")).includes("BUZZ_HOST_ORCHESTRATE='1'"),
  ];
  const make = async (who, ownerPubkey) => {
    const { pubkey } = await who.call("provision", { name: "New", community: COMMUNITY, config: { runtime: "claude", runner: "host" } });
    await who.call("activate", { pubkey, community: COMMUNITY, auth: ["auth", ownerPubkey, "", "c".repeat(128)] });
    return pubkey;
  };
  const mine = await make(owner, pk(9));
  assert.deepEqual(await handsOut(mine), [true, true, true]);
  // Turned off, it stays off when the agent is set up again.
  await owner.call("orchestrator.set", { pubkey: mine, enabled: false });
  await owner.call("activate", { pubkey: mine, community: COMMUNITY, auth: ["auth", pk(9), "", "c".repeat(128)] });
  assert.deepEqual(await handsOut(mine), [false, false, false]);

  assert.deepEqual(await handsOut(await make(guest, pk(8))), [undefined, false, false], "a guest's");
  assert.deepEqual(await handsOut(await make(owner, pk(8))), [undefined, false, false], "made by the owner for a guest");
  await owner.call("activate", { pubkey: pk(1), community: COMMUNITY, auth: ["auth", pk(9), "", "b".repeat(128)] });
  assert.deepEqual(await handsOut(pk(1)), [undefined, false, false], "one from before");
  assert.deepEqual(await handsOut(pk(2)).catch((e) => e.message), [true, true, true], "one from before with the switch on");
});
