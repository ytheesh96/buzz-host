// Invites that carry iroh routes: the relay gateway's address on community
// links (`buzz-host invite-link`) and this machine's own iroh route on guest
// machine invites (`tokens create`). Without the address files, invites are
// minted exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { communityInviteLink, decodeEndpointAddr, gatewayAddrFiles, inviteRoutes, parseRelayInvite, readGatewayAddr, relayOnlyEndpointAddr } from "./discovery.mjs";
import { runTokens } from "./tokens-cli.mjs";
import { runInviteLink } from "../cli/invite-link.mjs";

// Placeholders, not real endpoint addresses.
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const RELAY = { Relay: "https://iroh-relay.example./" };
const DIRECT = [{ Ip: "192.0.2.1:4433" }, { Ip: "[2001:db8::1]:4433" }];
const gatewayAddr = (id, addrs = [RELAY, ...DIRECT]) => ({ nodeId: id, endpointAddr: encode({ id, addrs }), updatedAt: 1 });
const GATEWAY = gatewayAddr("ab".repeat(32));
const MACHINE = gatewayAddr("cd".repeat(32));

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
  await write(saved, gatewayAddr("ef".repeat(32)));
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
  assert.deepEqual(await run(), { link: "buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.code", relay: "wss://relay.example", iroh: false, direct: false });
  await write(path.join(home, "run/buzz-host-gateway/gateway-addr.json"), GATEWAY);
  const routed = await run();
  assert.equal(routed.iroh, true);
  assert.equal(new URL(routed.link).searchParams.get("iroh"), relayOnlyEndpointAddr(GATEWAY.endpointAddr));
});

test("a guest token's JSON carries the machine's iroh route only when it has one", async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, "run");
  await fs.mkdir(runDir);
  const create = async (...flags) => {
    const lines = [];
    const code = await runTokens(["create", "--label", "Robin", "--url", "wss://machine.example/_buzz-host", "--json", ...flags], {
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
  // Node id + home relay only: no IP address leaves in the invite.
  assert.deepEqual(routed.routes, [
    { type: "iroh", nodeId: MACHINE.nodeId, endpointAddr: relayOnlyEndpointAddr(MACHINE.endpointAddr) },
    { type: "wss", url: "wss://machine.example/_buzz-host" },
  ]);
  assert.deepEqual(decodeEndpointAddr(routed.routes[0].endpointAddr), { id: MACHINE.nodeId, addrs: [RELAY] });
  assert.equal(/192\.0\.2\.1|2001:db8/.test(JSON.stringify(routed)), false);
  assert.equal(routed.inviteUrl, `wss://machine.example/_buzz-host#token=${routed.token}`);

  // --with-direct: the full address, IPs included.
  const direct = await create("--with-direct");
  assert.deepEqual(direct.routes[0], { type: "iroh", nodeId: MACHINE.nodeId, endpointAddr: MACHINE.endpointAddr });

  // No home relay: no iroh route by default (wss only), the IPs only on request.
  await write(path.join(runDir, "iroh-addr.json"), gatewayAddr("cd".repeat(32), DIRECT));
  assert.deepEqual(Object.keys(await create()).sort(), ["inviteUrl", "record", "token"]);
  assert.equal((await create("--with-direct")).routes[0].type, "iroh");
});

test("tokens create --with-direct is a switch: it never takes a value, and needs --json", async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, "run");
  await write(path.join(runDir, "iroh-addr.json"), MACHINE);
  const create = async (args) => {
    const lines = [];
    const errors = [];
    const code = await runTokens(["create", "--url", "wss://machine.example/_buzz-host", ...args], {
      out: (l) => lines.push(l),
      err: (l) => errors.push(l),
      tokensFile: path.join(dir, "tokens.json"),
      configFile: path.join(dir, "config.json"),
      runDir,
    });
    return { code, lines, errors: errors.join("\n") };
  };
  // `--with-direct Alice`: Alice stays the positional label.
  const named = await create(["--json", "--with-direct", "Alice"]);
  assert.equal(named.code, 0);
  const alice = JSON.parse(named.lines.join("\n"));
  assert.equal(alice.record.label, "Alice");
  assert.equal(alice.routes[0].endpointAddr, MACHINE.endpointAddr);

  // `--with-direct false|0|no` is not a way to turn it off: refused, no token minted.
  for (const value of ["false", "0", "no"]) {
    const refused = await create(["--label", "Robin", "--json", "--with-direct", value]);
    assert.equal(refused.code, 1, value);
    assert.match(refused.errors, new RegExp(`Unexpected argument: ${value} `));
  }
  // Without --json no routes are printed, so the switch would silently do nothing.
  const plain = await create(["--label", "Robin", "--with-direct"]);
  assert.equal(plain.code, 1);
  assert.match(plain.errors, /add --json/);
  const tokens = JSON.parse(await fs.readFile(path.join(dir, "tokens.json"), "utf8"));
  assert.deepEqual((tokens.tokens ?? tokens).map((r) => r.label), ["Alice"]);
});

test("inviteRoutes: relay-only iroh routes, wss routes untouched, full addresses only on request", () => {
  const wss = { type: "wss", url: "wss://machine.example/_buzz-host" };
  const iroh = { type: "iroh", nodeId: GATEWAY.nodeId, endpointAddr: GATEWAY.endpointAddr };
  assert.deepEqual(inviteRoutes([iroh, wss]), [{ ...iroh, endpointAddr: relayOnlyEndpointAddr(GATEWAY.endpointAddr) }, wss]);
  assert.deepEqual(inviteRoutes([iroh, wss], { direct: true }), [iroh, wss]);
  assert.deepEqual(inviteRoutes([{ type: "iroh", nodeId: "n0de", endpointAddr: "garbage" }, wss]), [wss]);
  assert.deepEqual(inviteRoutes([]), []);
});

test("a gateway address whose endpointAddr isn't a base64url EndpointAddr counts as missing, with a warning", async (t) => {
  const home = await tmp(t);
  const [live, saved] = gatewayAddrFiles({ env: { XDG_RUNTIME_DIR: path.join(home, "run") }, home });
  await write(saved, GATEWAY);
  for (const endpointAddr of ["not base64url!", Buffer.from("not json").toString("base64url"), encode({ id: "ab", addrs: [RELAY] }), encode({ id: "ab".repeat(32), addrs: [] }), encode({ id: "cd".repeat(32), addrs: [RELAY] })]) {
    await write(live, { nodeId: GATEWAY.nodeId, endpointAddr });
    const warnings = [];
    assert.deepEqual(await readGatewayAddr([live, saved], { warn: (line) => warnings.push(line) }), { nodeId: GATEWAY.nodeId, endpointAddr: GATEWAY.endpointAddr }, endpointAddr);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not a base64url iroh EndpointAddr/);
  }
  await fs.rm(saved);
  assert.equal(await readGatewayAddr([live, saved]), null);
});

test("a malformed %-escape in a relay invite is not an invite (no URIError)", () => {
  assert.equal(parseRelayInvite("https://relay.example/invite/%E0%A4%A"), null);
  assert.deepEqual(parseRelayInvite("https://relay.example/invite/v2%2Ecode"), { relay: "wss://relay.example", code: "v2.code" });
});

test("buzz-host invite-link: a malformed invite is a usage error", async (t) => {
  const home = await tmp(t);
  await assert.rejects(runInviteLink(["https://relay.example/invite/%zz"], { env: {}, home, uid: 1000 }, { out() {}, err() {} }), (error) => error.name === "UsageError" || error.constructor.name === "UsageError");
});

test("relay-only endpoint addresses keep the node id and home relay, never an IP", () => {
  const only = decodeEndpointAddr(relayOnlyEndpointAddr(GATEWAY.endpointAddr));
  assert.deepEqual(only, { id: GATEWAY.nodeId, addrs: [RELAY] });
  assert.equal(relayOnlyEndpointAddr(gatewayAddr("ab".repeat(32), DIRECT).endpointAddr), null);
  assert.equal(relayOnlyEndpointAddr("garbage"), null);
  // An entry with both Relay and Ip keeps only the Relay; extra top-level fields are dropped.
  const mixed = encode({ id: GATEWAY.nodeId, addrs: [{ Relay: RELAY.Relay, Ip: "192.0.2.1:4433" }, ...DIRECT], extra: "203.0.113.9" });
  assert.deepEqual(decodeEndpointAddr(relayOnlyEndpointAddr(mixed)), { id: GATEWAY.nodeId, addrs: [RELAY] });
});

test("buzz-host invite-link: iroh= carries no direct addresses unless --with-direct", async (t) => {
  const home = await tmp(t);
  const host = { env: { XDG_RUNTIME_DIR: path.join(home, "run") }, home, uid: 1000 };
  const run = async (...flags) => {
    const lines = [];
    const errors = [];
    const code = await runInviteLink(["https://relay.example/invite/v2.code", "--json", ...flags], host, { out: (l) => lines.push(l), err: (l) => errors.push(l) });
    assert.equal(code, 0);
    return { ...JSON.parse(lines.join("\n")), errors };
  };
  const file = path.join(home, "run/buzz-host-gateway/gateway-addr.json");
  await write(file, GATEWAY);
  const plain = await run();
  assert.equal(plain.iroh, true);
  assert.equal(plain.direct, false);
  const iroh = new URL(plain.link).searchParams.get("iroh");
  assert.deepEqual(decodeEndpointAddr(iroh), { id: GATEWAY.nodeId, addrs: [RELAY] });
  assert.equal(/192\.0\.2\.1|2001:db8/.test(Buffer.from(iroh, "base64url").toString()), false);

  const direct = await run("--with-direct");
  assert.equal(direct.direct, true);
  assert.equal(new URL(direct.link).searchParams.get("iroh"), GATEWAY.endpointAddr);

  // No home relay: no route by default (with a hint), the IPs only on request.
  await write(file, gatewayAddr("ab".repeat(32), DIRECT));
  const bare = await run();
  assert.equal(bare.iroh, false);
  assert.equal(new URL(bare.link).searchParams.has("iroh"), false);
  assert.match(bare.errors.join("\n"), /--with-direct/);
  assert.equal((await run("--with-direct")).iroh, true);
});
