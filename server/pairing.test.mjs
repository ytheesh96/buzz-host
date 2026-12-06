// Same-owner automatic machine pairing (pairing.mjs, issue #49).

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { assertMethodAllowed, createAuthRateLimiter, createTokenStore } from "./auth.mjs";
import { createLinkManager } from "./links.mjs";
import { runLinks } from "./links-cli.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "./noble.mjs";
import {
  autoPairPolicy,
  buildPairRequest,
  createPairingService,
  linksDueForRenewal,
  machineIdentity,
  pairAndSave,
  pairBlocked,
  requestPairing,
  verifyPairRequest,
  PAIR_KIND,
} from "./pairing.mjs";
import { runTokens } from "./tokens-cli.mjs";

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function keypair() {
  const key = bytesToHex(randomBytes(32));
  return { key, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(key))) };
}

/** `owner`'s NIP-OA attestation of `pubkey`; "kind=30003" marks a machine key. */
function attest(owner, pubkey, condition = "kind=30003") {
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${pubkey}:${condition}`));
  return ["auth", owner.pubkey, condition, bytesToHex(schnorr.sign(digest, hexToBytes(owner.key)))];
}

/** A machine: its key, id, and the config.json an attested owner gives it. */
function machine(owner, { condition = "kind=30003", autoPair } = {}) {
  const key = keypair();
  return {
    key,
    machineId: randomUUID(),
    config: {
      ownerPubkey: owner.pubkey,
      ownerAuth: attest(owner, key.pubkey, condition),
      ...(autoPair ? { autoPair } : {}),
    },
  };
}

async function tmpDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-pair-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** B's pairing service plus a direct `rpc` for A (one socket session). */
async function setupB(t, owner, { autoPair = { enabled: true }, runtimes = ["claude", "hermes"], ...opts } = {}) {
  const dir = await tmpDir(t);
  const b = machine(owner, { autoPair, ...opts });
  const tokenStore = createTokenStore({ filePath: path.join(dir, "tokens.json") });
  const superseded = [];
  const service = createPairingService({
    tokenStore,
    machineKey: b.key,
    machineId: b.machineId,
    readConfig: async () => b.config,
    machineName: () => "machine-b",
    routes: async () => [{ type: "wss", url: "wss://b.example/_buzz-host" }],
    runtimes: async () => runtimes,
    rateLimiter: createAuthRateLimiter({ maxFailures: 50 }),
    onSuperseded: (records) => superseded.push(...records),
    log: quiet,
  });
  const connect = () => {
    const session = { authenticated: false, role: "guest", remoteAddress: "10.0.0.2" };
    return (method, params) =>
      method === "pair.challenge" ? service.challenge(session) : service.request(session, params);
  };
  return { b, dir, tokenStore, service, connect, superseded };
}

function identityOf(m) {
  const id = machineIdentity(m.config, m.key);
  assert.equal(id.error, undefined, id.error);
  return id;
}

test("A pairs with B: a sandboxed delegate token bound to the owner and A's machine key", async (t) => {
  const owner = keypair();
  const { b, tokenStore, connect } = await setupB(t, owner);
  const a = machine(owner);
  const result = await requestPairing({ rpc: connect(), identity: identityOf(a), machineId: a.machineId, name: "machine-a" });

  assert.equal(result.machineId, b.machineId);
  assert.equal(result.name, "machine-b");
  assert.deepEqual(result.routes, [{ type: "wss", url: "wss://b.example/_buzz-host" }]);
  assert.match(result.token, /^bhd_[0-9a-f]{48}$/);
  assert.equal(result.autoPair.peerMachinePubkey, b.key.pubkey);
  assert.equal(result.autoPair.access, "sandboxed");
  assert.deepEqual(result.autoPair.allowedRuntimes, ["claude", "hermes"]);

  const record = await tokenStore.verify(result.token);
  assert.equal(record.role, "delegate");
  assert.equal(record.access, "sandboxed");
  assert.equal(record.ownerPubkey, owner.pubkey);
  assert.equal(record.peerMachineId, a.machineId);
  assert.equal(record.pairedMachinePubkey, a.key.pubkey);
  const days = (Date.parse(record.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 89.9 && days <= 90, `expires in ${days} days`);

  // A long machine name still fits the token label limit.
  const long = await requestPairing({ rpc: connect(), identity: identityOf(a), machineId: a.machineId, name: "x".repeat(100) });
  assert.equal((await tokenStore.verify(long.token)).label.length, 80);
});

test("pairing is off unless the owner turned it on, and needs B's own machine attestation", async (t) => {
  const owner = keypair();
  const a = machine(owner);
  for (const autoPair of [null, { enabled: false }, { enabled: "yes" }]) {
    const { connect } = await setupB(t, owner, { autoPair });
    await assert.rejects(
      requestPairing({ rpc: connect(), identity: identityOf(a), machineId: a.machineId, name: "a" }),
      /Automatic pairing is off/,
    );
  }
  // B whose attestation is unconditional (an agent-style proof) does not pair.
  const { connect } = await setupB(t, owner, { condition: "" });
  await assert.rejects(
    requestPairing({ rpc: connect(), identity: identityOf(a), machineId: a.machineId, name: "a" }),
    /unconditional/,
  );
  assert.equal(autoPairPolicy({}).enabled, false);
});

test("another owner's machine never pairs, in either direction", async (t) => {
  const owner = keypair();
  const stranger = keypair();
  const { connect, tokenStore } = await setupB(t, owner);
  // A belongs to someone else: B refuses it.
  const a = machine(stranger);
  await assert.rejects(
    requestPairing({ rpc: connect(), identity: identityOf(a), machineId: a.machineId, name: "a" }),
    /not a machine of this machine's owner/,
  );
  // A forged attestation naming the right owner, signed by someone else.
  const forged = machine(owner);
  forged.config.ownerAuth = attest(stranger, forged.key.pubkey);
  forged.config.ownerAuth[1] = owner.pubkey;
  assert.match(machineIdentity(forged.config, forged.key).error, /not attested/);
  // B belongs to someone else: A refuses before it signs anything.
  const other = await setupB(t, stranger);
  const mine = machine(owner);
  let requested = false;
  const rpc = other.connect();
  await assert.rejects(
    requestPairing({
      rpc: (method, params) => {
        if (method === "pair.request") requested = true;
        return rpc(method, params);
      },
      identity: identityOf(mine),
      machineId: mine.machineId,
      name: "a",
    }),
    /not a machine of this machine's owner/,
  );
  assert.equal(requested, false);
  assert.equal((await tokenStore.list()).length, 0);
});

test("an agent key (unconditional attestation) cannot pair as a machine", async (t) => {
  const owner = keypair();
  const { b, connect } = await setupB(t, owner);
  const agent = keypair();
  const rpc = connect();
  const challenge = await rpc("pair.challenge", {});
  const event = buildPairRequest({
    identity: { ...agent, ownerPubkey: owner.pubkey, authTag: attest(owner, agent.pubkey, "") },
    challenge,
    machineId: randomUUID(),
    name: "agent",
  });
  await assert.rejects(rpc("pair.request", { event }), /not from a machine this machine's owner attested/);
  assert.equal(challenge.machinePubkey, b.key.pubkey);
});

test("B checks the nonce (single use, this socket), the target, the clock and the signature", async (t) => {
  const owner = keypair();
  const { b, connect } = await setupB(t, owner);
  const a = machine(owner);
  const identity = identityOf(a);
  const rpc = connect();
  const challenge = await rpc("pair.challenge", {});
  const good = buildPairRequest({ identity, challenge, machineId: a.machineId, name: "a" });

  // Another socket has no challenge.
  await assert.rejects(connect()("pair.request", { event: good }), /challenge missing/);
  // A request without a fresh challenge on this socket.
  const rpc2 = connect();
  await rpc2("pair.challenge", {});
  await assert.rejects(rpc2("pair.request", { event: good }), /challenge missing/);

  const now = Date.now();
  const check = (event, extra = {}) =>
    verifyPairRequest(event, {
      nonce: challenge.nonce,
      selfPubkey: b.key.pubkey,
      selfMachineId: b.machineId,
      ownerPubkey: owner.pubkey,
      now,
      ...extra,
    });
  assert.equal(check(good).machinePubkey, a.key.pubkey);
  assert.throws(() => check({ ...good, content: "x" }), /id does not match/);
  assert.throws(() => check({ ...good, sig: good.sig.replace(/^./, (c) => (c === "0" ? "1" : "0")) }), /signature|id/);
  assert.throws(() => check(good, { now: now + 10 * 60_000 }), /too old/);
  assert.throws(() => check(good, { nonce: "f".repeat(64) }), /challenge/);
  assert.throws(() => check(good, { selfPubkey: keypair().pubkey }), /another machine/);
  assert.throws(() => check(good, { selfMachineId: a.machineId }), /itself/);
  assert.throws(() => check({ ...good, kind: PAIR_KIND + 1 }), /Malformed/);
  const other = buildPairRequest({
    identity,
    challenge: { ...challenge, machinePubkey: keypair().pubkey },
    machineId: a.machineId,
    name: "a",
  });
  assert.throws(() => check(other), /another machine/);

  // The real request works once, then the nonce is spent.
  assert.ok((await rpc("pair.request", { event: good })).sealed);
  await assert.rejects(rpc("pair.request", { event: good }), /challenge missing/);
});

test("host access needs the owner to name A's machine key on B", async (t) => {
  const owner = keypair();
  const a = machine(owner);
  const identity = identityOf(a);
  const { connect, b } = await setupB(t, owner);
  await assert.rejects(
    requestPairing({ rpc: connect(), identity, machineId: a.machineId, name: "a", access: "host" }),
    /Host access needs the owner's approval/,
  );
  b.config.autoPair = { enabled: true, hostMachines: [a.key.pubkey] };
  const result = await requestPairing({ rpc: connect(), identity, machineId: a.machineId, name: "a", access: "host" });
  assert.equal(result.autoPair.access, "host");
  // Approval for one machine does not cover another.
  const c = machine(owner);
  await assert.rejects(
    requestPairing({ rpc: connect(), identity: identityOf(c), machineId: c.machineId, name: "c", access: "host" }),
    /Host access needs/,
  );
});

test("re-pairing replaces the old token; a hand revoke blocks re-pairing until unblocked", async (t) => {
  const owner = keypair();
  const { connect, tokenStore, superseded } = await setupB(t, owner);
  const a = machine(owner);
  const identity = identityOf(a);
  const pair = () => requestPairing({ rpc: connect(), identity, machineId: a.machineId, name: "a" });

  const first = await pair();
  const second = await pair();
  assert.equal(await tokenStore.verify(first.token), null, "the replaced token stops working");
  assert.ok(await tokenStore.verify(second.token));
  assert.deepEqual(
    superseded.map((r) => r.id),
    [first.autoPair.tokenId],
  );
  assert.equal(pairBlocked(await tokenStore.list(), a.key.pubkey), false);

  await tokenStore.revoke(second.autoPair.tokenId);
  assert.equal(pairBlocked(await tokenStore.list(), a.key.pubkey), true);
  await assert.rejects(pair(), /owner revoked/);

  assert.equal(await tokenStore.clearPairBlock(a.key.pubkey), 1);
  const third = await pair();
  assert.ok(await tokenStore.verify(third.token));
});

test("the token is sealed to A's machine key: a relaying middleman cannot read or redirect it", async (t) => {
  const owner = keypair();
  const { connect } = await setupB(t, owner);
  const a = machine(owner);
  const rpc = connect();
  let seen;
  const result = await requestPairing({
    rpc: async (method, params) => {
      const reply = await rpc(method, params);
      if (method === "pair.request") seen = JSON.stringify(reply);
      return reply;
    },
    identity: identityOf(a),
    machineId: a.machineId,
    name: "a",
  });
  assert.ok(!seen.includes(result.token), "the token never crosses in the clear");
  assert.ok(!seen.includes("b.example"), "routes are sealed too");

  // A middleman that rewrites the sealed reply is caught.
  const rpc2 = connect();
  await assert.rejects(
    requestPairing({
      rpc: async (method, params) => {
        const reply = await rpc2(method, params);
        if (method !== "pair.request") return reply;
        const evil = keypair();
        return { ...reply, sealed: reply.sealed.slice(0, -8) + evil.pubkey.slice(0, 8) };
      },
      identity: identityOf(a),
      machineId: a.machineId,
      name: "a",
    }),
    /could not be decrypted/,
  );
});

test("pairAndSave stores an auto link, renews it, and leaves hand-made links alone", async (t) => {
  const owner = keypair();
  const { b, connect } = await setupB(t, owner);
  const a = machine(owner);
  const dir = await tmpDir(t);
  const base = createLinkManager({ filePath: path.join(dir, "links.json"), log: quiet });
  t.after(() => base.close());
  const peers = [];
  const manager = {
    ...base,
    withPeer: async (peer, fn) => {
      peers.push(peer);
      return fn(connect());
    },
  };
  const identity = identityOf(a);
  const args = { manager, identity, machineId: a.machineId, name: "machine-a" };

  const { link, renewed } = await pairAndSave({ ...args, url: "wss://b.example/_buzz-host" });
  assert.equal(renewed, false);
  assert.equal(link.machineId, b.machineId);
  assert.equal(link.autoPair.peerMachinePubkey, b.key.pubkey);
  assert.equal(link.token, undefined, "public view has no secret");
  const raw1 = await base.store.getRaw(link.id);

  const again = await pairAndSave({ ...args, link: link.id });
  assert.equal(again.renewed, true);
  assert.equal(again.link.id, link.id);
  const raw2 = await base.store.getRaw(link.id);
  assert.notEqual(raw2.token, raw1.token);
  assert.deepEqual(peers[1].routes, raw1.routes, "renewal uses the saved routes");

  // A hand-pasted token turns the link manual; pairing then needs --replace.
  await base.update({ linkId: link.id, token: `bhd_${"a".repeat(48)}` });
  assert.equal((await base.store.get(link.id)).autoPair, null);
  await assert.rejects(pairAndSave({ ...args, url: "wss://b.example/_buzz-host" }), /made by hand; pass --replace/);
  await assert.rejects(pairAndSave({ ...args, link: link.id }), /linked by hand/);
  const replaced = await pairAndSave({ ...args, url: "wss://b.example/_buzz-host", replace: true });
  assert.equal(replaced.link.autoPair.peerMachinePubkey, b.key.pubkey);

  // Unattested A can't start.
  await assert.rejects(
    pairAndSave({ ...args, identity: machineIdentity({}, a.key), url: "wss://b.example" }),
    /no owner/,
  );
});

test("linksDueForRenewal: auto links with under 14 days left, never revoked ones", () => {
  const now = Date.parse("2026-12-06T00:00:00Z");
  const at = (days) => new Date(now + days * 86_400_000).toISOString();
  const links = [
    { id: "manual", status: "ok" },
    { id: "fresh", status: "ok", autoPair: { expiresAt: at(60) } },
    { id: "soon", status: "ok", autoPair: { expiresAt: at(10) } },
    { id: "expired", status: "expired", autoPair: { expiresAt: at(-1) } },
    { id: "revoked", status: "revoked", autoPair: { expiresAt: at(5) } },
  ];
  assert.deepEqual(
    linksDueForRenewal(links, now).map((l) => l.id),
    ["soon", "expired"],
  );
});

test("pair.* are the only methods an unauthenticated socket may call; links.pair is admin-only", () => {
  const anon = { authenticated: false, role: "guest" };
  assert.doesNotThrow(() => assertMethodAllowed(anon, "pair.challenge"));
  assert.doesNotThrow(() => assertMethodAllowed(anon, "pair.request"));
  assert.throws(() => assertMethodAllowed(anon, "links.pair"), /Authentication required/);
  const guest = { authenticated: true, role: "guest" };
  for (const m of ["links.pair", "pairing.status", "pairing.set"])
    assert.throws(() => assertMethodAllowed(guest, m), /not permitted/);
  const delegate = { authenticated: true, role: "delegate" };
  assert.throws(() => assertMethodAllowed(delegate, "pairing.set"), /not permitted/);
});

// ---------- end to end over a real WebSocket, with the CLIs ----------

function wsFrame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : Buffer.from([0x80 | opcode, 126, len >> 8, len & 255]);
  return Buffer.concat([head, payload]);
}

function attachWs(socket, onText) {
  let buf = Buffer.alloc(0);
  const send = (text) => socket.write(wsFrame(1, Buffer.from(text)));
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      }
      if (buf.length < offset + 4 + len) return;
      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(offset + 4 + len);
      if (opcode === 8) return void socket.end(wsFrame(8, Buffer.alloc(0)));
      if (opcode === 1) onText(payload.toString("utf8"), send);
    }
  });
  socket.on("error", () => {});
}

test("CLI: `tokens auto-pair on` on B, `links pair <url>` on A, then the link signs in", async (t) => {
  const owner = keypair();
  const bDir = await tmpDir(t);
  const aDir = await tmpDir(t);
  const b = machine(owner);
  const a = machine(owner);
  const bConfig = path.join(bDir, "config.json");
  const bTokens = path.join(bDir, "tokens.json");
  await fs.writeFile(bConfig, JSON.stringify(b.config));
  const lines = [];
  const io = { out: (l) => lines.push(l), err: (l) => lines.push(l) };
  const tokensB = (argv) =>
    runTokens(argv, {
      ...io,
      tokensFile: bTokens,
      configFile: bConfig,
      machineKeyFile: path.join(bDir, "machine-key"),
    });
  await fs.writeFile(path.join(bDir, "machine-key"), `${b.key.key}\n`);

  const tokenStore = createTokenStore({ filePath: bTokens });
  const service = createPairingService({
    tokenStore,
    machineKey: b.key,
    machineId: b.machineId,
    readConfig: async () => JSON.parse(await fs.readFile(bConfig, "utf8")),
    machineName: () => "machine-b",
    routes: async () => routes,
    runtimes: async () => ["claude"],
    log: quiet,
  });
  const server = createServer((_req, res) => res.end());
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const session = { authenticated: false, role: "guest", remoteAddress: "127.0.0.1" };
    attachWs(socket, async (text, send) => {
      const { id, method, params } = JSON.parse(text);
      try {
        let result;
        if (method === "auth") {
          const rec = await tokenStore.verify(params.token);
          if (!rec) throw new Error("Invalid or revoked access token");
          Object.assign(session, { authenticated: true, role: rec.role, tokenId: rec.id });
          result = { role: rec.role };
        } else {
          assertMethodAllowed(session, method);
          if (method === "pair.challenge") result = await service.challenge(session);
          else if (method === "pair.request") result = await service.request(session, params);
          else if (method === "delegate.hello") result = { machineId: b.machineId, agents: [], runtimes: [], routes };
          else throw new Error(`Unknown method ${method}`);
        }
        send(JSON.stringify({ id, result }));
      } catch (error) {
        send(JSON.stringify({ id, error: error.message }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const url = `ws://127.0.0.1:${server.address().port}`;
  const routes = [{ type: "wss", url }];

  await fs.writeFile(path.join(aDir, "config.json"), JSON.stringify({ ...a.config, machineName: "machine-a" }));
  await fs.writeFile(path.join(aDir, "machine-key"), `${a.key.key}\n`);
  await fs.writeFile(path.join(aDir, "machine-id"), `${a.machineId}\n`);
  const linksA = (argv) =>
    runLinks(argv, {
      ...io,
      linksFile: path.join(aDir, "links.json"),
      configFile: path.join(aDir, "config.json"),
      machineKeyFile: path.join(aDir, "machine-key"),
      machineIdFile: path.join(aDir, "machine-id"),
    });

  // Off by default.
  assert.equal(await linksA(["pair", url]), 1);
  assert.match(lines.at(-1), /Automatic pairing is off/);

  assert.equal(await tokensB(["auto-pair", "on"]), 0);
  assert.equal(JSON.parse(await fs.readFile(bConfig, "utf8")).autoPair.enabled, true);
  assert.equal(JSON.parse(await fs.readFile(bConfig, "utf8")).ownerPubkey, owner.pubkey, "other keys kept");
  assert.equal((await fs.stat(bConfig)).mode & 0o777, 0o600);

  // Host access is refused until B allows A's machine key.
  assert.equal(await linksA(["pair", url, "--access", "host"]), 1);
  assert.match(lines.at(-1), /Host access needs the owner's approval/);

  lines.length = 0;
  assert.equal(await linksA(["pair", url]), 0, lines.join("\n"));
  assert.match(lines[0], /^Paired link lnk_[0-9a-f]{12} with "machine-b"/);
  assert.ok(!lines.join("\n").includes("bhd_"), "the secret is never printed");
  assert.equal(await linksA(["test", "machine-b"]), 0, lines.join("\n"));

  assert.equal(await tokensB(["auto-pair", "allow-host", a.key.pubkey]), 0);
  lines.length = 0;
  assert.equal(await linksA(["pair", "machine-b", "--access", "host"]), 0, lines.join("\n"));
  assert.match(lines[0], /^Renewed link/);
  assert.match(lines[1], /^Access: host/);

  lines.length = 0;
  assert.equal(await tokensB(["auto-pair", "status"]), 0);
  assert.match(lines.join("\n"), /Automatic pairing: on/);
  assert.match(lines.join("\n"), new RegExp(`Host access for: ${a.key.pubkey}`));

  assert.equal(await tokensB(["auto-pair", "off"]), 0);
  assert.equal(await linksA(["pair", "machine-b"]), 1);
  assert.match(lines.at(-1), /Automatic pairing is off/);
});
