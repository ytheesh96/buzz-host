import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ADMIN_ONLY_METHODS, assertMethodAllowed } from "./auth.mjs";
import { parseAllowFile } from "./gateway-devices.mjs";
import {
  cancelPairing,
  confirmPairing,
  MAX_OPEN_OFFERS,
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
