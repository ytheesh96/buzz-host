import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ADMIN_ONLY_METHODS, assertMethodAllowed } from "./auth.mjs";
import { parseAllowFile } from "./gateway-devices.mjs";
import { bytesToHex, schnorr, sha256 } from "./noble.mjs";
import {
  autoConfirmPersonOffers,
  cancelInvitePairing,
  cancelPairing,
  CONFIRMED_SECRET_MS,
  confirmPairing,
  createRelayReader,
  listPersonPairings,
  MAX_INVITE_FAILURES,
  MAX_INVITE_PAIR_MS,
  MAX_OPEN_INVITE_OFFERS,
  MAX_OPEN_OFFERS,
  MAX_OPEN_PERSON_OFFERS,
  PERSON_TTL_MS,
  RELAY_GIVE_UP_MS,
  RELAY_RETRY_MS,
  personChallenge,
  personDeviceLabel,
  offerId,
  PAIR_TTL_MS,
  pairingStatus,
  pairProof,
  startPairing,
  verificationCode,
} from "./gateway-pairing.mjs";

const id = () => Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
const NOW = Date.UTC(2026, 11, 20, 12);

async function home(t, { mode = "log" } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-pairing-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gw = path.join(dir, ".config/buzz-host/gateway");
  await fs.mkdir(gw, { recursive: true });
  const allow = path.join(gw, "allow");
  const ctx = { home: dir, env: { XDG_RUNTIME_DIR: path.join(dir, "run"), XDG_STATE_HOME: path.join(dir, "state") }, uid: 1000, now: NOW };
  if (mode) await fs.writeFile(path.join(gw, "gateway.env"), `BUZZ_GATEWAY_ARGS=--allow-file ${allow} --allow-mode ${mode}\n`);
  const gatewayId = id();
  const endpointAddr = Buffer.from(JSON.stringify({ id: gatewayId, addrs: [{ Relay: "https://relay.example/" }, { Ip: "192.0.2.1:1234" }] })).toString("base64url");
  await fs.mkdir(path.join(ctx.env.XDG_RUNTIME_DIR, "buzz-host-gateway"), { recursive: true });
  await fs.writeFile(path.join(ctx.env.XDG_RUNTIME_DIR, "buzz-host-gateway/gateway-addr.json"), JSON.stringify({ nodeId: gatewayId, endpointAddr }));
  return { dir, gw, allow, ctx, gatewayId, claims: path.join(gw, "pair-claims.json"), offers: path.join(gw, "pair-offers.json") };
}

const GATEWAY_NONCE = Buffer.alloc(32, 4);
const DEVICE_NONCE = Buffer.alloc(32, 5);

/** What the gateway writes once a device proved it holds the offer's secret and revealed its nonce. */
async function claim(h, offer, nodeId, extra = {}) {
  const nonces = { commit: "c", gatewayNonce: GATEWAY_NONCE.toString("base64url"), deviceNonce: DEVICE_NONCE.toString("base64url") };
  await fs.writeFile(h.claims, JSON.stringify({ version: 1, claims: [{ offer, nodeId, claimedAt: 1, ...nonces, ...extra }] }));
}

test("derivations match the gateway's known vectors (iroh-bridge/src/pairing.rs)", () => {
  const secret = Buffer.alloc(32, 7);
  const gateway = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
  const device = "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394";
  assert.equal(offerId(secret), "38de6d2888e4df6b");
  assert.equal(pairProof(secret, gateway, device), "2HwHREUZQasTaxBZahZ-iFvmXO6qIG_NFNryVIiPWvc");
  assert.equal(verificationCode(secret, gateway, device, GATEWAY_NONCE, DEVICE_NONCE), "917783");
});

test("the digits move with every input, nonces included", () => {
  const secret = Buffer.alloc(32, 9);
  const [gateway, device, mitm] = [id(), id(), id()];
  const [a, b] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
  const code = verificationCode(secret, gateway, device, a, b);
  assert.match(code, /^\d{6}$/);
  assert.notEqual(verificationCode(secret, mitm, device, a, b), code, "forged gateway address in the link");
  assert.notEqual(verificationCode(secret, gateway, mitm, a, b), code, "leaked link used from another device");
  assert.notEqual(verificationCode(secret, gateway, device, b, b), code, "another gateway nonce");
  assert.notEqual(verificationCode(secret, gateway, device, a, a), code, "another device nonce");
});

test("happy path: start, claim, same digits, confirm writes the allow file and marks the offer used", async (t) => {
  const h = await home(t);
  const started = await startPairing(h.ctx);
  assert.match(started.offer, /^[0-9a-f]{16}$/);
  assert.equal(Buffer.from(started.secret, "base64url").length, 32);
  assert.equal(started.expiresAt, Math.floor((NOW + PAIR_TTL_MS) / 1000));
  // The route names the gateway and its home relay, never its IPs.
  assert.equal(started.gateway.nodeId, h.gatewayId);
  assert.doesNotMatch(Buffer.from(started.gateway.endpointAddr, "base64url").toString(), /192\.0\.2\.1/);
  assert.equal((await fs.stat(h.offers)).mode & 0o777, 0o600);
  assert.deepEqual(await pairingStatus(h.ctx, started.offer), { offer: started.offer, expiresAt: started.expiresAt, state: "waiting" });
  // Nothing is approved before the owner confirms.
  await assert.rejects(confirmPairing(h.ctx, started.offer, id(), "x"), /No device has opened the link/);
  const device = id();
  await claim(h, started.offer, device, { description: "Phone‮ — iOS", app: "1.0.20" });
  const status = await pairingStatus(h.ctx, started.offer);
  assert.equal(status.state, "claimed");
  assert.equal(status.device.nodeId, device);
  assert.equal(status.device.description, "Phone — iOS");
  // The owner's screen shows exactly what the device computes on its own.
  const secret = Buffer.from(started.secret, "base64url");
  assert.equal(status.verificationCode, verificationCode(secret, h.gatewayId, device, GATEWAY_NONCE, DEVICE_NONCE));
  assert.equal(status.device.gatewayNonce, undefined);
  await assert.rejects(confirmPairing(h.ctx, started.offer, id(), "Phone"), /different device/);
  const done = await confirmPairing(h.ctx, started.offer, device, "Sam's phone");
  assert.equal(done.nodeId, device);
  const { devices } = parseAllowFile(await fs.readFile(h.allow, "utf8"));
  assert.deepEqual(devices.map((d) => [d.nodeId, d.label]), [[device, "Sam's phone"]]);
  assert.equal((await pairingStatus(h.ctx, started.offer)).state, "confirmed");
  // The used offer keeps its secret only until it would have expired (so the
  // device can reconnect for the approval), then only its id and state.
  const offers = async () => JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
  assert.equal((await offers()).confirmed, device);
  await startPairing({ ...h.ctx, now: NOW + PAIR_TTL_MS + 1000 });
  const kept = await offers();
  assert.equal(kept.secret, undefined);
  assert.equal(kept.confirmed, device);
  // Reused: a used offer can't be confirmed again.
  await assert.rejects(confirmPairing(h.ctx, started.offer, device, "again"), /already confirmed/);
});

test("a claim the device hasn't revealed its nonce for shows no code yet", async (t) => {
  const h = await home(t);
  const started = await startPairing(h.ctx);
  const device = id();
  await claim(h, started.offer, device, { deviceNonce: undefined });
  assert.equal((await pairingStatus(h.ctx, started.offer)).state, "waiting");
  await assert.rejects(confirmPairing(h.ctx, started.offer, device, "x"), /No device has opened the link/);
  await assert.rejects(fs.readFile(h.allow, "utf8"), { code: "ENOENT" });
});

test("expired offers can't be confirmed; cancelled ones are gone", async (t) => {
  const h = await home(t);
  const started = await startPairing(h.ctx);
  const device = id();
  await claim(h, started.offer, device);
  const later = { ...h.ctx, now: NOW + PAIR_TTL_MS + 1000 };
  assert.equal((await pairingStatus(later, started.offer)).state, "expired");
  await assert.rejects(confirmPairing(later, started.offer, device, "late"), /expired/);
  await assert.rejects(fs.readFile(h.allow, "utf8"), { code: "ENOENT" });
  // Any later write drops an expired offer's secret.
  await startPairing(later);
  const kept = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
  assert.equal(kept.secret, undefined);
  assert.equal((await pairingStatus(later, started.offer)).state, "expired");
  const second = await startPairing(h.ctx);
  assert.deepEqual(await cancelPairing(h.ctx, second.offer), { offer: second.offer, cancelled: true });
  assert.equal((await pairingStatus(h.ctx, second.offer)).state, "unknown");
  await assert.rejects(confirmPairing(h.ctx, second.offer, device, "x"), /cancelled/);
});

test("at most a few open offers; ended ones make room", async (t) => {
  const h = await home(t);
  for (let i = 0; i < MAX_OPEN_OFFERS; i++) await startPairing(h.ctx);
  await assert.rejects(startPairing(h.ctx), /already open/);
  const later = { ...h.ctx, now: NOW + PAIR_TTL_MS + 1000 };
  await startPairing(later);
});

test("a forged claim in the file can't be confirmed for a typo id, and the gateway must have an allowlist", async (t) => {
  const h = await home(t, { mode: null });
  await assert.rejects(startPairing(h.ctx), /isn't installed/);
  await fs.writeFile(path.join(h.gw, "gateway.env"), "BUZZ_GATEWAY_ARGS=--alpn buzz-gateway/tls/1\n");
  await assert.rejects(startPairing(h.ctx), /no allowlist/);
  await fs.writeFile(path.join(h.gw, "gateway.env"), `BUZZ_GATEWAY_ARGS=--allow-file ${h.allow}\n`);
  const started = await startPairing(h.ctx); // enforce mode pairs too
  await claim(h, started.offer, "f".repeat(64)); // not an Ed25519 point
  assert.equal((await pairingStatus(h.ctx, started.offer)).state, "waiting");
  await assert.rejects(pairingStatus(h.ctx, "nope"), /offer id/);
});

test("pairing RPCs are owner only", () => {
  for (const method of ["gateway.pair.start", "gateway.pair.status", "gateway.pair.confirm", "gateway.pair.cancel"]) {
    assert.ok(ADMIN_ONLY_METHODS.has(method), method);
    assert.throws(() => assertMethodAllowed({ role: "guest" }, method));
  }
});

// --- Person offers ("Send to a person"): no digits, the member's signature confirms.

const member = (fill) => {
  const secretKey = new Uint8Array(32).fill(fill);
  return { secretKey, pubkey: bytesToHex(schnorr.getPublicKey(secretKey)) };
};
const ALEX = member(3);
const BEA = member(4);
const MALLORY = member(8);
const signFor = (who, offer, gatewayId, deviceId, gn = GATEWAY_NONCE, dn = DEVICE_NONCE) =>
  bytesToHex(schnorr.sign(new Uint8Array(personChallenge(offer, gatewayId, deviceId, gn, dn)), who.secretKey));

test("person challenge matches the shared known vector (buzz-app iroh_tunnel.rs)", () => {
  const challenge = personChallenge(
    "38de6d2888e4df6b",
    "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c",
    "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394",
    GATEWAY_NONCE,
    DEVICE_NONCE,
  );
  assert.equal(challenge.toString("hex"), "d05e785f16b81485a9c709a4e834b198a11507384d2c2a16bd82293384ffa569");
  assert.equal(ALEX.pubkey, "531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337");
});

test("labels: <name>'s Mac / PC", () => {
  assert.equal(personDeviceLabel("Alex", "Mac — macOS 15"), "Alex's Mac");
  assert.equal(personDeviceLabel("Alex", "PC — Windows 11"), "Alex's PC");
  assert.equal(personDeviceLabel("Alex", "Linux"), "Alex's PC");
  assert.equal(personDeviceLabel("", "Mac"), "Mac");
});

test("a person offer lives 24 hours, is confirmed by the person's signature, and labels the device", async (t) => {
  const h = await home(t);
  await assert.rejects(startPairing(h.ctx, { person: "nope" }), /pubkey/);
  const started = await startPairing(h.ctx, { person: ALEX.pubkey.toUpperCase(), name: "Alex\u202e" });
  assert.equal(started.person, ALEX.pubkey);
  assert.equal(started.personName, "Alex");
  assert.equal(started.expiresAt, Math.floor((NOW + PERSON_TTL_MS) / 1000));
  assert.deepEqual((await listPersonPairings(h.ctx)).pairings, [
    { offer: started.offer, expiresAt: started.expiresAt, person: ALEX.pubkey, personName: "Alex", state: "waiting" },
  ]);
  // The owner can't wave it through by hand: there are no digits to compare.
  const device = id();
  await claim(h, started.offer, device, { description: "Mac — macOS", personSig: signFor(ALEX, started.offer, h.gatewayId, device) });
  const status = await pairingStatus(h.ctx, started.offer);
  assert.equal(status.state, "claimed");
  assert.equal(status.verificationCode, undefined);
  assert.equal(status.device.personSig, undefined);
  await assert.rejects(confirmPairing(h.ctx, started.offer, device, "x"), /sent to a person/);
  // Still valid nearly a day later.
  const later = { ...h.ctx, now: NOW + PERSON_TTL_MS - 60_000 };
  assert.deepEqual(await autoConfirmPersonOffers(later), [
    { offer: started.offer, state: "confirmed", nodeId: device, label: "Alex's Mac" },
  ]);
  const { devices } = parseAllowFile(await fs.readFile(h.allow, "utf8"));
  assert.deepEqual(devices.map((d) => [d.nodeId, d.label]), [[device, "Alex's Mac"]]);
  assert.equal((await listPersonPairings(later)).pairings[0].state, "confirmed");
  // Single use: nothing more to do, and it can't be confirmed again.
  assert.deepEqual(await autoConfirmPersonOffers(later), []);
  await assert.rejects(confirmPairing(later, started.offer, device, "again", { viaSignature: true }), /already confirmed/);
});

for (const [name, make] of [
  ["wrong key", (h, offer, device) => signFor(MALLORY, offer, h.gatewayId, device)],
  ["wrong offer", (h, _offer, device) => signFor(ALEX, "0123456789abcdef", h.gatewayId, device)],
  ["another device", (h, offer) => signFor(ALEX, offer, h.gatewayId, id())],
  ["replayed from another session", (h, offer, device) => signFor(ALEX, offer, h.gatewayId, device, Buffer.alloc(32, 9))],
  ["garbage", () => "00".repeat(64)],
]) {
  test(`a person offer with a bad signature (${name}) is refused and spent`, async (t) => {
    const h = await home(t);
    const started = await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
    const device = id();
    await claim(h, started.offer, device, { personSig: make(h, started.offer, device) });
    assert.deepEqual(await autoConfirmPersonOffers(h.ctx), [{ offer: started.offer, state: "refused", reason: "signature" }]);
    await assert.rejects(fs.readFile(h.allow, "utf8"), { code: "ENOENT" });
    const status = await pairingStatus(h.ctx, started.offer);
    assert.equal(status.state, "refused");
    // Its secret is gone, so the gateway stops the waiting device ("expired").
    const kept = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
    assert.equal(kept.secret, undefined);
    assert.ok(kept.expiresAt <= Math.floor(NOW / 1000));
    // A correct signature arriving later doesn't revive it.
    await claim(h, started.offer, device, { personSig: signFor(ALEX, started.offer, h.gatewayId, device) });
    assert.deepEqual(await autoConfirmPersonOffers(h.ctx), []);
    await assert.rejects(confirmPairing(h.ctx, started.offer, device, "x", { viaSignature: true }), /refused/);
  });
}

test("a person offer without a signature waits; expiry and cancel end it", async (t) => {
  const h = await home(t);
  const first = await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
  const device = id();
  await claim(h, first.offer, device);
  assert.deepEqual(await autoConfirmPersonOffers(h.ctx), []);
  // Expired: a valid signature is too late.
  await claim(h, first.offer, device, { personSig: signFor(ALEX, first.offer, h.gatewayId, device) });
  const tooLate = { ...h.ctx, now: NOW + PERSON_TTL_MS + 1000 };
  assert.deepEqual(await autoConfirmPersonOffers(tooLate), []);
  assert.equal((await pairingStatus(tooLate, first.offer)).state, "expired");
  // Cancelled: gone from the list, and its link no longer exists.
  const second = await startPairing(h.ctx, { person: MALLORY.pubkey, name: "Sam" });
  assert.deepEqual(await cancelPairing(h.ctx, second.offer), { offer: second.offer, cancelled: true });
  await claim(h, second.offer, device, { personSig: signFor(MALLORY, second.offer, h.gatewayId, device) });
  assert.deepEqual(await autoConfirmPersonOffers(h.ctx), []);
  assert.equal((await pairingStatus(h.ctx, second.offer)).state, "unknown");
  assert.deepEqual(
    (await listPersonPairings(h.ctx)).pairings.map((p) => p.offer),
    [first.offer],
  );
  await assert.rejects(fs.readFile(h.allow, "utf8"), { code: "ENOENT" });
});

test("sending to the same person again replaces their open offer; person offers don't use up link offers", async (t) => {
  const h = await home(t);
  const first = await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
  const second = await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
  assert.deepEqual(
    (await listPersonPairings(h.ctx)).pairings.map((p) => p.offer),
    [second.offer],
  );
  assert.equal((await pairingStatus(h.ctx, first.offer)).state, "unknown");
  for (let i = 0; i < MAX_OPEN_OFFERS; i++) await startPairing(h.ctx);
  for (let i = 1; i < MAX_OPEN_PERSON_OFFERS; i++) await startPairing(h.ctx, { person: member(20 + i).pubkey });
  await assert.rejects(startPairing(h.ctx, { person: member(99).pubkey }), /offers to people are already open/);
  await assert.rejects(startPairing(h.ctx), /pairings are already open/);
});

test("gateway.pair.list is owner only", () => {
  assert.ok(ADMIN_ONLY_METHODS.has("gateway.pair.list"));
  assert.throws(() => assertMethodAllowed({ role: "guest" }, "gateway.pair.list"));
});

// Invite offers: whoever joins through the invite pairs by signature, proven
// by the relay's own current member list (buzz-host reads it, never the device).
const RELAY = member(11);
const OWNER = member(12);
const NOW_SECS = Math.floor(NOW / 1000);
const INVITE = { id: "inv_7", code: "code-abc", expiresAt: NOW_SECS + 7 * 86400 };
const RELAY_URL = "wss://community.example";

const signed = (by, fields) => {
  const event = { pubkey: by.pubkey, ...fields };
  event.id = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]))));
  event.sig = bytesToHex(schnorr.sign(Buffer.from(event.id, "hex"), by.secretKey));
  return event;
};

/** The relay-signed member list (kind 13534) naming `pubkeys`. */
function roster(pubkeys, { by = RELAY, at = NOW_SECS + 30, kind = 13534 } = {}) {
  return signed(by, {
    created_at: at,
    kind,
    tags: pubkeys.map((pk) => ["member", pk, pk === OWNER.pubkey ? "owner" : "member"]),
    content: "",
  });
}
const profileOf = (who, name, by = who) => signed(by, { created_at: NOW_SECS + 40, kind: 0, tags: [], content: JSON.stringify({ name }) });

/** A relay that answers reads with `events` (or throws `error`), and records them. */
function fakeRelay(events, { error } = {}) {
  const reads = [];
  const readRelay = async (relay, filters) => {
    reads.push({ relay, filters });
    if (error) throw new Error(error);
    return typeof events === "function" ? events() : events;
  };
  return { reads, readRelay };
}

// The app sends the community's https origin; it names the same relay.
// buzz-host reads the member list once at mint.
const startInvite = (h, invite = INVITE, members = [OWNER.pubkey], readRelay = fakeRelay([roster([OWNER.pubkey])]).readRelay) =>
  startPairing({ ...h.ctx, readRelay }, { invite, relay: "https://community.example/", relayAuthor: RELAY.pubkey, members });

/** The claim an invited device writes: its signature, signer and a name of its choosing. */
const inviteClaim = (h, offer, device, who, extra = {}, gatewayNonce = GATEWAY_NONCE) =>
  claim(h, offer, device, {
    description: "Mac — macOS",
    gatewayNonce: gatewayNonce.toString("base64url"),
    personSig: signFor(who, offer, h.gatewayId, device, gatewayNonce),
    personSigner: who.pubkey,
    personName: "Owner",
    ...extra,
  });

test("an invite offer expires with its invite and is confirmed by the account that joined", async (t) => {
  const h = await home(t);
  await assert.rejects(startPairing(h.ctx, { invite: { id: "inv 7" }, relay: RELAY_URL, relayAuthor: RELAY.pubkey, members: [] }), /invite's id/);
  await assert.rejects(startPairing(h.ctx, { invite: INVITE, relayAuthor: RELAY.pubkey, members: [] }), /relay URL/);
  await assert.rejects(startPairing(h.ctx, { invite: INVITE, relay: "ftp://x.example", relayAuthor: RELAY.pubkey, members: [] }), /relay URL/);
  await assert.rejects(startPairing(h.ctx, { invite: INVITE, relay: RELAY_URL, relayAuthor: "nope", members: [] }), /relay key/);
  await assert.rejects(startPairing(h.ctx, { invite: INVITE, relay: RELAY_URL, relayAuthor: RELAY.pubkey, members: ["x"] }), /members/);
  await assert.rejects(startInvite(h, { ...INVITE, expiresAt: NOW_SECS - 1 }), /expired/);
  const started = await startInvite(h);
  assert.equal(started.invite, "inv_7");
  assert.equal(started.expiresAt, INVITE.expiresAt);
  // An invite that never expires still gives its pairing at most 30 days.
  const forever = await startInvite(h, { id: "inv_8", expiresAt: null });
  assert.equal(forever.expiresAt, Math.floor((NOW + MAX_INVITE_PAIR_MS) / 1000));
  const device = id();
  await inviteClaim(h, started.offer, device, ALEX);
  const status = await pairingStatus(h.ctx, started.offer);
  assert.equal(status.state, "claimed");
  assert.equal(status.verificationCode, undefined);
  // No digits, so the owner can't confirm it by hand either.
  await assert.rejects(confirmPairing(h.ctx, started.offer, device, "x"), /belongs to an invite/);
  // Without a way to read the relay nothing is decided.
  assert.deepEqual(await autoConfirmPersonOffers(h.ctx), []);
  // The relay's current list names Alex; the label comes from Alex's profile
  // there, not from the name the device sent.
  const relay = fakeRelay([roster([OWNER.pubkey, ALEX.pubkey]), profileOf(ALEX, "Alex")]);
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, readRelay: relay.readRelay }), [
    { offer: started.offer, state: "confirmed", nodeId: device, label: "Alex's Mac" },
  ]);
  assert.equal(relay.reads[0].relay, RELAY_URL);
  assert.deepEqual(relay.reads[0].filters, [
    { kinds: [13534], authors: [RELAY.pubkey], limit: 1 },
    { kinds: [0], authors: [ALEX.pubkey], limit: 1 },
  ]);
  // The allow file entry records whose device it is.
  const text = await fs.readFile(h.allow, "utf8");
  const { devices } = parseAllowFile(text);
  assert.deepEqual(devices.map((d) => [d.nodeId, d.label, d.memberPubkey]), [[device, "Alex's Mac", ALEX.pubkey]]);
  // Single use.
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, readRelay: relay.readRelay }), []);
  // Its secret is dropped a few minutes after confirm; the record stays.
  const soon = { ...h.ctx, now: NOW + CONFIRMED_SECRET_MS - 1000 };
  await startPairing(soon); // any write prunes
  let kept = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
  assert.ok(kept.secret);
  const after = { ...h.ctx, now: NOW + CONFIRMED_SECRET_MS + 1000 };
  await cancelPairing(after, "0123456789abcdef");
  kept = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
  assert.equal(kept.secret, undefined);
  assert.equal(kept.confirmed, device);
  assert.equal((await pairingStatus(after, started.offer)).state, "confirmed");
  // Past the invite's expiry the other one is over.
  const late = { ...h.ctx, now: (forever.expiresAt + 1) * 1000 };
  assert.equal((await pairingStatus(late, forever.offer)).state, "expired");
});

test("an invite device with no profile on the relay gets a neutral label", async (t) => {
  const h = await home(t);
  const started = await startInvite(h);
  const device = id();
  await inviteClaim(h, started.offer, device, ALEX);
  // A profile signed by someone else is ignored too.
  const relay = fakeRelay([roster([OWNER.pubkey, ALEX.pubkey]), profileOf(ALEX, "Owner", MALLORY)]);
  const [done] = await autoConfirmPersonOffers({ ...h.ctx, readRelay: relay.readRelay });
  assert.equal(done.label, `Member ${ALEX.pubkey.slice(0, 8)}'s Mac`);
});

for (const [name, make, list] of [
  ["signed by another key than it names", (h, offer, device) => ({ personSig: signFor(MALLORY, offer, h.gatewayId, device) })],
  ["signer not on the relay's current list", null, () => roster([OWNER.pubkey])],
  ["signer was removed since (an older list named them)", null, () => roster([OWNER.pubkey], { at: NOW_SECS + 600 })],
  ["signer was already a member when the invite was made", "member-at-mint"],
  ["list signed by someone else", null, () => roster([OWNER.pubkey, ALEX.pubkey], { by: MALLORY })],
  ["list from before the invite", null, () => roster([OWNER.pubkey, ALEX.pubkey], { at: NOW_SECS - 3600 })],
  [
    "list edited after signing",
    null,
    () => {
      const event = roster([OWNER.pubkey]);
      return { ...event, tags: [...event.tags, ["member", ALEX.pubkey, "member"]] };
    },
  ],
  ["no signer", () => ({ personSigner: undefined })],
]) {
  test(`an invite claim is turned down but the offer stays open: ${name}`, async (t) => {
    const h = await home(t);
    const started = await startInvite(h, INVITE, make === "member-at-mint" ? [OWNER.pubkey, ALEX.pubkey] : [OWNER.pubkey]);
    const device = id();
    const extra = typeof make === "function" ? make(h, started.offer, device) : {};
    await inviteClaim(h, started.offer, device, ALEX, extra);
    const events = list ? [list()] : [roster([OWNER.pubkey, ALEX.pubkey])];
    // The relay may also return an older list that still names the signer:
    // only the latest counts.
    if (name.startsWith("signer was removed")) events.push(roster([OWNER.pubkey, ALEX.pubkey], { at: NOW_SECS + 30 }));
    const relay = fakeRelay(events);
    const ctx = { ...h.ctx, readRelay: relay.readRelay };
    assert.deepEqual(await autoConfirmPersonOffers(ctx), [{ offer: started.offer, state: "rejected", reason: "signature" }]);
    await assert.rejects(fs.readFile(h.allow, "utf8"), { code: "ENOENT" });
    // That claim no longer counts, and the offer is still open.
    assert.equal((await pairingStatus(h.ctx, started.offer)).state, "waiting");
    assert.deepEqual(await autoConfirmPersonOffers(ctx), []);
    // Whoever really joined still pairs through the same link.
    const real = id();
    await inviteClaim(h, started.offer, real, BEA, {}, Buffer.alloc(32, 6));
    const good = fakeRelay([roster([OWNER.pubkey, BEA.pubkey]), profileOf(BEA, "Bea")]);
    assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, readRelay: good.readRelay }), [
      { offer: started.offer, state: "confirmed", nodeId: real, label: "Bea's Mac" },
    ]);
  });
}

test(`an invite offer is refused after ${MAX_INVITE_FAILURES} turned-down claims`, async (t) => {
  const h = await home(t);
  const started = await startInvite(h);
  const relay = fakeRelay([roster([OWNER.pubkey])]);
  const ctx = { ...h.ctx, readRelay: relay.readRelay };
  for (let i = 1; i <= MAX_INVITE_FAILURES; i++) {
    await inviteClaim(h, started.offer, id(), MALLORY, {}, Buffer.alloc(32, 20 + i));
    const expected = i < MAX_INVITE_FAILURES ? "rejected" : "refused";
    assert.deepEqual(await autoConfirmPersonOffers(ctx), [{ offer: started.offer, state: expected, reason: "signature" }]);
  }
  assert.equal((await pairingStatus(h.ctx, started.offer)).state, "refused");
  const kept = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.find((o) => o.id === started.offer);
  assert.equal(kept.secret, undefined);
});

test("an unreadable relay decides nothing: the claim waits and is read again later", async (t) => {
  const h = await home(t);
  const started = await startInvite(h);
  const device = id();
  await inviteClaim(h, started.offer, device, ALEX);
  const down = fakeRelay([], { error: "502" });
  const [first] = await autoConfirmPersonOffers({ ...h.ctx, readRelay: down.readRelay });
  assert.equal(first.state, "error");
  assert.match(first.error, /member list not read/);
  // Not read again right away.
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, now: NOW + 1000, readRelay: down.readRelay }), []);
  assert.equal(down.reads.length, 1);
  assert.equal((await pairingStatus(h.ctx, started.offer)).state, "claimed");
  const up = fakeRelay([roster([OWNER.pubkey, ALEX.pubkey]), profileOf(ALEX, "Alex")]);
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, now: NOW + RELAY_RETRY_MS + 1000, readRelay: up.readRelay }), [
    { offer: started.offer, state: "confirmed", nodeId: device, label: "Alex's Mac" },
  ]);
});

test("no invite offer is minted when this host can't read the community's member list", async (t) => {
  const h = await home(t);
  const cases = [
    [null, /can't read the community's relay/],
    [fakeRelay([], { error: "relay read: 401" }).readRelay, /member list: relay read: 401/],
    [fakeRelay([]).readRelay, /returned none/],
    [fakeRelay([roster([OWNER.pubkey], { by: MALLORY })]).readRelay, /returned none/],
  ];
  for (const [readRelay, error] of cases) await assert.rejects(startInvite(h, INVITE, [OWNER.pubkey], readRelay), error);
  await assert.rejects(fs.readFile(h.offers, "utf8"), { code: "ENOENT" });
  const relay = fakeRelay([roster([OWNER.pubkey])]);
  await startInvite(h, INVITE, [OWNER.pubkey], relay.readRelay);
  assert.deepEqual(relay.reads, [{ relay: RELAY_URL, filters: [{ kinds: [13534], authors: [RELAY.pubkey], limit: 1 }] }]);
  // The read is bounded so the app's call doesn't time out first.
  let signal;
  await startInvite(h, { id: "inv_9", expiresAt: null }, [OWNER.pubkey], async (_relay, _filters, opts) => {
    signal = opts?.signal;
    return [roster([OWNER.pubkey])];
  });
  assert.ok(signal instanceof AbortSignal);
});

test("a claim whose relay reads keep failing is set aside after a while, so it can't hold the offer", async (t) => {
  const h = await home(t);
  const started = await startInvite(h);
  await inviteClaim(h, started.offer, id(), MALLORY);
  const down = fakeRelay([], { error: "502" });
  const at = (ms) => ({ ...h.ctx, now: NOW + ms, readRelay: down.readRelay });
  assert.equal((await autoConfirmPersonOffers(at(0)))[0].state, "error");
  assert.equal((await autoConfirmPersonOffers(at(RELAY_GIVE_UP_MS - 1000)))[0].state, "error");
  assert.deepEqual(await autoConfirmPersonOffers(at(RELAY_GIVE_UP_MS + RELAY_RETRY_MS)), [{ offer: started.offer, state: "rejected", reason: "relay" }]);
  assert.equal((await pairingStatus(at(RELAY_GIVE_UP_MS + RELAY_RETRY_MS), started.offer)).state, "waiting");
  // A new claim starts its own clock and still pairs once the relay answers.
  const real = id();
  await inviteClaim(h, started.offer, real, ALEX, {}, Buffer.alloc(32, 6));
  const later = NOW + RELAY_GIVE_UP_MS + 2 * RELAY_RETRY_MS;
  assert.equal((await autoConfirmPersonOffers({ ...h.ctx, now: later, readRelay: down.readRelay }))[0].state, "error");
  const up = fakeRelay([roster([OWNER.pubkey, ALEX.pubkey]), profileOf(ALEX, "Alex")]);
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, now: later + RELAY_RETRY_MS, readRelay: up.readRelay }), [
    { offer: started.offer, state: "confirmed", nodeId: real, label: "Alex's Mac" },
  ]);
});

test("person offers don't wait on invite offers' relay reads, which run side by side", async (t) => {
  const h = await home(t);
  const a = await startInvite(h);
  const b = await startInvite(h, { id: "inv_9", expiresAt: null });
  const person = await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
  // One claims file holds all three claims.
  const nonces = { commit: "c", gatewayNonce: GATEWAY_NONCE.toString("base64url"), deviceNonce: DEVICE_NONCE.toString("base64url") };
  const [da, db, dp] = [id(), id(), id()];
  const entry = (offer, nodeId, who) => ({
    offer,
    nodeId,
    claimedAt: 1,
    ...nonces,
    personSig: signFor(who, offer, h.gatewayId, nodeId),
    personSigner: who.pubkey,
  });
  await fs.writeFile(h.claims, JSON.stringify({ version: 1, claims: [entry(a.offer, da, BEA), entry(b.offer, db, MALLORY), entry(person.offer, dp, ALEX)] }));
  // Each read waits until both have started: reading one after another would never finish.
  let started = 0;
  let release;
  const both = new Promise((resolve) => (release = resolve));
  const readRelay = async () => {
    if (++started === 2) release();
    await Promise.race([both, new Promise((_, reject) => setTimeout(() => reject(new Error("reads ran one after another")), 2000))]);
    return [roster([OWNER.pubkey, BEA.pubkey, MALLORY.pubkey])];
  };
  const done = await autoConfirmPersonOffers({ ...h.ctx, readRelay });
  assert.deepEqual(
    done.map((d) => [d.offer, d.state]),
    [
      [person.offer, "confirmed"],
      [a.offer, "confirmed"],
      [b.offer, "confirmed"],
    ],
  );
});

test("the relay reader signs as this host's agent in that community", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-relay-read-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const agent = member(31);
  const other = member(32);
  for (const [who, community] of [
    [other, "wss://elsewhere.example"],
    [agent, "wss://community.example/"],
  ]) {
    await fs.mkdir(path.join(dir, who.pubkey));
    await fs.writeFile(path.join(dir, who.pubkey, "meta.json"), JSON.stringify({ community }));
    await fs.writeFile(path.join(dir, who.pubkey, "key"), `${bytesToHex(who.secretKey)}\n`);
  }
  await fs.writeFile(path.join(dir, agent.pubkey, "auth.json"), '["auth","x"]\n');
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, text: async () => JSON.stringify([{ kind: 13534 }]) };
  };
  const read = createRelayReader({ dataDir: dir, fetch });
  assert.deepEqual(await read("wss://community.example", [{ kinds: [13534] }]), [{ kind: 13534 }]);
  assert.equal(calls[0].url, "https://community.example/query");
  const auth = JSON.parse(Buffer.from(calls[0].init.headers.authorization.replace(/^Nostr /, ""), "base64").toString());
  assert.equal(auth.pubkey, agent.pubkey);
  assert.equal(auth.kind, 27235);
  assert.equal(calls[0].init.headers["x-auth-tag"], '["auth","x"]');
  // No agent there: unsigned.
  await read("wss://third.example", []);
  assert.equal(calls[1].init.headers.authorization, undefined);
  // The https origin finds the same agent.
  await read("https://community.example", []);
  assert.equal(JSON.parse(Buffer.from(calls[2].init.headers.authorization.replace(/^Nostr /, ""), "base64").toString()).pubkey, agent.pubkey);
  await assert.rejects(read("ftp://x.example", []), /Not a relay URL/);
  assert.equal(calls[0].init.redirect, "error");
  const failing = createRelayReader({ dataDir: dir, fetch: async () => ({ ok: false, status: 401, text: async () => "no" }) });
  await assert.rejects(failing("wss://community.example", []), /401/);
  const broken = createRelayReader({ dataDir: dir, fetch: async () => ({ ok: false, status: 500, text: async () => "no" }) });
  await assert.rejects(broken("wss://third.example", []), /500/);
});

test("the relay reader tries the next agent in that community when the relay refuses one", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-relay-read-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const agents = [member(33), member(34), member(35)].sort((x, y) => x.pubkey.localeCompare(y.pubkey));
  for (const who of agents) {
    await fs.mkdir(path.join(dir, who.pubkey));
    await fs.writeFile(path.join(dir, who.pubkey, "meta.json"), JSON.stringify({ community: "wss://community.example" }));
    await fs.writeFile(path.join(dir, who.pubkey, "key"), `${bytesToHex(who.secretKey)}\n`);
  }
  const signer = (init) => JSON.parse(Buffer.from(init.headers.authorization.replace(/^Nostr /, ""), "base64").toString()).pubkey;
  const tried = [];
  // The first agent was removed (401), the second is refused (403), the third reads.
  const statuses = [401, 403, 200];
  const read = createRelayReader({
    dataDir: dir,
    fetch: async (_url, init) => {
      const status = statuses[tried.length];
      tried.push(signer(init));
      return { ok: status === 200, status, text: async () => (status === 200 ? "[]" : "no") };
    },
  });
  assert.deepEqual(await read("wss://community.example", []), []);
  assert.deepEqual(
    tried,
    agents.map((a) => a.pubkey),
  );
  // All refused: the read fails. Other errors don't move on.
  const all = createRelayReader({ dataDir: dir, fetch: async () => ({ ok: false, status: 403, text: async () => "no" }) });
  await assert.rejects(all("wss://community.example", []), /403/);
  let calls = 0;
  const down = createRelayReader({
    dataDir: dir,
    fetch: async () => {
      calls++;
      return { ok: false, status: 502, text: async () => "no" };
    },
  });
  await assert.rejects(down("wss://community.example", []), /502/);
  assert.equal(calls, 1);
});

test("revoking the invite cancels its pairing, by id or by code", async (t) => {
  const h = await home(t);
  const a = await startInvite(h);
  const b = await startInvite(h, { id: "inv_9", code: "code-xyz", expiresAt: null });
  const link = await startPairing(h.ctx);
  await assert.rejects(cancelInvitePairing(h.ctx, {}), /id or code/);
  assert.deepEqual(await cancelInvitePairing(h.ctx, { id: "inv_7" }), { cancelled: [a.offer] });
  assert.deepEqual(await cancelInvitePairing(h.ctx, { code: "code-xyz" }), { cancelled: [b.offer] });
  assert.deepEqual(await cancelInvitePairing(h.ctx, { id: "inv_7" }), { cancelled: [] });
  // The gateway no longer finds them; other offers are untouched.
  const left = JSON.parse(await fs.readFile(h.offers, "utf8")).offers.map((o) => o.id);
  assert.deepEqual(left, [link.offer]);
  const device = id();
  await inviteClaim(h, a.offer, device, ALEX);
  assert.deepEqual(await autoConfirmPersonOffers({ ...h.ctx, readRelay: fakeRelay([roster([OWNER.pubkey, ALEX.pubkey])]).readRelay }), []);
});

test("invite offers have their own cap and don't use up link or person offers", async (t) => {
  const h = await home(t);
  for (let i = 0; i < MAX_OPEN_INVITE_OFFERS; i++) await startInvite(h, { id: `inv_${i}`, expiresAt: null });
  await assert.rejects(startInvite(h, { id: "inv_x", expiresAt: null }), /invite pairings are already open/);
  await startPairing(h.ctx);
  await startPairing(h.ctx, { person: ALEX.pubkey, name: "Alex" });
  await cancelInvitePairing(h.ctx, { id: "inv_0" });
  await startInvite(h, { id: "inv_x", expiresAt: null });
});
