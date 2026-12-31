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

/** A running buzz-host with the agents and tokens `before` made. Its `buzz` fails while `noRelay` exists. */
async function start(t, { config = {}, before = async () => {} } = {}) {
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join("/tmp", "bh-na-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const bin = path.join(home, ".local/lib/buzz-host/bin");
  const agents = path.join(home, ".local/share/buzz-host/agents");
  await Promise.all([bin, agents, path.join(tmp, "run"), path.join(home, ".config/buzz-host")].map((d) => fs.mkdir(d, { recursive: true, mode: 0o700 })));
  const calls = path.join(tmp, "systemctl.log");
  const noRelay = path.join(tmp, "no-relay");
  await fs.writeFile(path.join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> '${calls}'\n[ "$2" = is-active ] && echo active\nexit 0\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, "buzz"), `#!/bin/sh\n[ ! -e '${noRelay}' ]\n`, { mode: 0o755 });
  await fs.copyFile(path.join(HERE, "testing/fake-claude.sh"), path.join(bin, "claude"));
  const [port, guestPort] = [await freePort(), await freePort()];
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false, iroh: false, ...config }));
  const add = async (n, more) => {
    await fs.mkdir(path.join(agents, pk(n)));
    await fs.writeFile(path.join(agents, pk(n), "key"), `${String(n).repeat(64)}\n`);
    await fs.writeFile(path.join(agents, pk(n), "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
    await fs.writeFile(path.join(agents, pk(n), "meta.json"), JSON.stringify({ pubkey: pk(n), name: `Old ${n}`, owner: pk(9), community: COMMUNITY, runner: "host", runtime: "claude", harness: "native", activated: true, ...more }));
  };
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  await before({ add, agents, tokens });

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
  const signIn = async (token) => {
    const client = await connect(guestPort);
    defer(() => client.close());
    await client.call("auth", { token });
    return client;
  };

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
  const restarts = async (pubkey) => (await fs.readFile(calls, "utf8")).split("\n").filter((l) => /restart/.test(l) && l.includes(pubkey)).length;
  return { owner, signIn, make, handsOut, restarts, tokens, noRelay, read };
}

test("buzz-host: a new agent of the owner may hand out tasks; a guest's and an existing one stay as they are", { timeout: 60_000 }, async (t) => {
  let token;
  const { owner, signIn, make, handsOut } = await start(t, {
    before: async ({ add, agents, tokens }) => {
      await add(1, {});
      await add(2, { orchestrate: true });
      // Set up by a release that didn't tell the runner about the switch.
      await fs.writeFile(path.join(agents, pk(2), "runtime.env"), `export BUZZ_HOST_HARNESS='native'\nexport BUZZ_ACP_MCP_COMMAND='${path.join(agents, pk(2), "mcp", "buzz")}'\nexport BUZZ_HOST_CUSTOM_RUNTIMES='1'\n`);
      ({ token } = await tokens.create({ label: "friend", ownerPubkey: pk(8), allowedRuntimes: ["claude"], allowHostDesktop: true }));
    },
  });
  const guest = await signIn(token);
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

const ON = [true, true, true];
const OFF = [undefined, false, false];
const LOST = [false, false, false];

test("buzz-host: on a machine that knows its owner, only their new agents start with the switch on", { timeout: 60_000 }, async (t) => {
  const { owner, make, handsOut } = await start(t, { config: { ownerPubkey: pk(9) } });
  assert.deepEqual(await handsOut(await make(owner, pk(9))), ON);
  assert.deepEqual(await handsOut(await make(owner, pk(7))), OFF, "for someone else");
});

test("buzz-host: an admin token says whose machine it is when nothing else does", { timeout: 60_000 }, async (t) => {
  const { signIn, make, handsOut, tokens } = await start(t);
  const admin = await signIn((await tokens.createAdmin({ label: "phone", ownerPubkey: pk(9) })).token);
  assert.deepEqual(await handsOut(await make(admin, pk(9))), ON);
  assert.deepEqual(await handsOut(await make(admin, pk(7))), OFF, "for someone else");
});

test("buzz-host: an agent whose owner becomes a guest loses the switch, unless it was turned on by hand", { timeout: 60_000 }, async (t) => {
  const { owner, signIn, make, handsOut, restarts, tokens } = await start(t);
  const [byDefault, byHand, bound, mine] = [await make(owner, pk(7)), await make(owner, pk(7)), await make(owner, pk(6)), await make(owner, pk(9))];
  await owner.call("orchestrator.set", { pubkey: byHand, enabled: true });
  for (const pubkey of [byDefault, byHand, bound, mine]) assert.deepEqual(await handsOut(pubkey), ON);

  const [before, others] = [await restarts(byDefault), await restarts(mine)];
  await owner.call("tokens.create", { label: "friend", ownerPubkey: pk(7), allowedRuntimes: ["claude"] });
  assert.deepEqual(await handsOut(byDefault), LOST);
  assert.equal(await restarts(byDefault), before + 1);
  assert.deepEqual(await handsOut(byHand), ON);
  assert.deepEqual([await handsOut(mine), await restarts(mine)], [ON, others]);

  // A token without an owner belongs to whoever sets up the first agent with it.
  const guest = await signIn((await tokens.create({ label: "friend 2", allowedRuntimes: ["claude"], allowHostDesktop: true })).token);
  assert.deepEqual(await handsOut(bound), ON);
  assert.deepEqual(await handsOut(await make(guest, pk(6))), OFF);
  assert.deepEqual(await handsOut(bound), LOST);
});

test("buzz-host: an agent that couldn't be set up keeps no switch", { timeout: 60_000 }, async (t) => {
  const { owner, handsOut, noRelay, read } = await start(t);
  const { pubkey } = await owner.call("provision", { name: "New", community: COMMUNITY, config: { runtime: "claude", runner: "host" } });
  const activate = () => owner.call("activate", { pubkey, community: COMMUNITY, auth: ["auth", pk(7), "", "c".repeat(128)] });
  await fs.writeFile(noRelay, "");
  await assert.rejects(activate, /set-profile failed/);
  const saved = JSON.parse(await read(pubkey, "meta.json"));
  assert.deepEqual([saved.activated, saved.orchestrate, saved.orchestrateByDefault], [false, undefined, undefined]);
  // Its owner is a guest by the time it works: asked again, so off.
  await owner.call("tokens.create", { label: "friend", ownerPubkey: pk(7), allowedRuntimes: ["claude"] });
  await fs.rm(noRelay);
  await activate();
  assert.deepEqual(await handsOut(pubkey), OFF);
});
