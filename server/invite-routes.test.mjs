// Invites that carry iroh routes: the relay gateway's address on community
// links (`buzz-host invite-link`) and this machine's own iroh route on guest
// machine invites (`tokens create`). Without the address files, invites are
// minted exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { communityInviteLink, gatewayAddrFiles, parseRelayInvite, readGatewayAddr } from "./discovery.mjs";
import { runTokens } from "./tokens-cli.mjs";
import { runInviteLink } from "../cli/invite-link.mjs";

// Placeholders, not real endpoint addresses.
const GATEWAY = { nodeId: "ab".repeat(32), endpointAddr: "eyJpZCI6ImFiIn0", updatedAt: 1 };
const MACHINE = { nodeId: "cd".repeat(32), endpointAddr: "eyJpZCI6ImNkIn0", updatedAt: 1 };

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "invite-routes-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const write = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
};

test("the gateway address: the live file first, then the saved copy, else none", async (t) => {
  const home = await tmp(t);
  const env = { XDG_RUNTIME_DIR: path.join(home, "run") };
  const [live, saved] = gatewayAddrFiles({ env, home });
  assert.equal(live, path.join(home, "run/buzz-host-gateway/gateway-addr.json"));
  assert.equal(saved, path.join(home, ".local/state/buzz-host/gateway-addr.json"));
  assert.equal(gatewayAddrFiles({ env: { ...env, XDG_STATE_HOME: path.join(home, "st") }, home })[1], path.join(home, "st/buzz-host/gateway-addr.json"));

  assert.equal(await readGatewayAddr([live, saved]), null);
  await write(saved, { ...GATEWAY, nodeId: "ef".repeat(32) });
  assert.equal((await readGatewayAddr([live, saved])).nodeId, "ef".repeat(32));
  await write(live, GATEWAY);
  assert.deepEqual(await readGatewayAddr([live, saved]), { nodeId: GATEWAY.nodeId, endpointAddr: GATEWAY.endpointAddr });
  // A half-written live file falls back to the saved copy.
  await write(live, '{"nodeId":');
  assert.equal((await readGatewayAddr([live, saved])).nodeId, "ef".repeat(32));
});

test("community invite links: relay page or app link in, app link out", () => {
  const invite = { relay: "wss://relay.example", code: "v2.code" };
  assert.deepEqual(parseRelayInvite("https://relay.example/invite/v2.code"), invite);
  assert.deepEqual(parseRelayInvite("buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.code"), invite);
  for (const bad of ["", "nope", "https://relay.example/other/x", "https://relay.example/invite/x?y=1", "buzz://join?relay=http%3A%2F%2Fr.example&code=x", "buzz://join?relay=wss%3A%2F%2Fr.example"])
    assert.equal(parseRelayInvite(bad), null, bad);

  assert.equal(communityInviteLink(invite), "buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.code");
  const link = new URL(communityInviteLink(invite, GATEWAY));
  assert.equal(link.searchParams.get("relay"), "wss://relay.example");
  assert.equal(link.searchParams.get("code"), "v2.code");
  assert.equal(link.searchParams.get("iroh"), GATEWAY.endpointAddr);
});

test("buzz-host invite-link adds iroh= only when the gateway address exists", async (t) => {
  const home = await tmp(t);
  const host = { env: { XDG_RUNTIME_DIR: path.join(home, "run") }, home, uid: 1000 };
  const run = async () => {
    const lines = [];
    const code = await runInviteLink(["https://relay.example/invite/v2.code", "--json"], host, { out: (l) => lines.push(l), err() {} });
    assert.equal(code, 0);
    return JSON.parse(lines.join("\n"));
  };
  assert.deepEqual(await run(), { link: "buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.code", relay: "wss://relay.example", iroh: false });
  await write(path.join(home, "run/buzz-host-gateway/gateway-addr.json"), GATEWAY);
  const routed = await run();
  assert.equal(routed.iroh, true);
  assert.equal(new URL(routed.link).searchParams.get("iroh"), GATEWAY.endpointAddr);
});

test("a guest token's JSON carries the machine's iroh route only when it has one", async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, "run");
  await fs.mkdir(runDir);
  const create = async () => {
    const lines = [];
    const code = await runTokens(["create", "--label", "Robin", "--url", "wss://machine.example/_buzz-host", "--json"], {
      out: (l) => lines.push(l),
      err() {},
      tokensFile: path.join(dir, "tokens.json"),
      configFile: path.join(dir, "config.json"),
      runDir,
    });
    assert.equal(code, 0);
    return JSON.parse(lines.join("\n"));
  };
  const plain = await create();
  assert.deepEqual(Object.keys(plain).sort(), ["inviteUrl", "record", "token"]);

  await write(path.join(runDir, "iroh-addr.json"), MACHINE);
  const routed = await create();
  assert.deepEqual(routed.routes, [
    { type: "iroh", nodeId: MACHINE.nodeId, endpointAddr: MACHINE.endpointAddr },
    { type: "wss", url: "wss://machine.example/_buzz-host" },
  ]);
  assert.equal(routed.inviteUrl, `wss://machine.example/_buzz-host#token=${routed.token}`);
});
