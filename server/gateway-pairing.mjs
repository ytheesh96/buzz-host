// Pairing a device with the iroh gateway (docs/iroh-gateway.md "Pairing a
// device"): the owner's app asks for an offer, shows it as a link / QR code,
// the new device proves it holds the offer's secret to the gateway over the
// `buzz-gateway/pair/1` ALPN, both screens show the same 6-digit code, and
// the owner confirms. Only then is the device added to the allow file.
//
// Files, next to the allow file:
// - pair-offers.json: written here only. `{version, offers: [{id, secret?,
//   createdAt, expiresAt, confirmed?, confirmedAt?}]}`, mode 0600. The secret
//   is the 32 random bytes (base64url); the gateway reads it to check proofs.
//   Once an offer expires its secret is dropped and only the id and state are
//   kept (so the gateway can still say "used" or "expired"). A confirmed offer
//   keeps it until then, so the confirmed device can reconnect and still get
//   the gateway's approval MAC.
// - pair-claims.json: written by the gateway only. `{claims: [{offer, nodeId,
//   commit, gatewayNonce, deviceNonce?, description?, app?, claimedAt}]}`:
//   which device proved it holds an offer. The code exists only once the
//   device revealed its nonce (`deviceNonce`).
//
// The verification code and offer id are derived exactly as the gateway
// derives them (iroh-bridge/src/pairing.rs; known vectors in the tests).

import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gatewayAddrFiles, readGatewayAddr, relayOnlyEndpointAddr } from "./discovery.mjs";
import { readJsonObjectSafe, withFileLock } from "./file-lock.mjs";
import { approveDevice, deviceCode, displayLabel, isNodeId, readGatewaySettings } from "./gateway-devices.mjs";

/** How long an offer can be used. */
export const PAIR_TTL_MS = 10 * 60 * 1000;
/** Unconfirmed, unexpired offers at once. */
export const MAX_OPEN_OFFERS = 4;
/** Expired or used offers are kept this long (so the gateway can say "expired" or "used"), then dropped. */
const KEEP_ENDED_MS = 60 * 60 * 1000;
export const OFFERS_FILE_NAME = "pair-offers.json";
export const CLAIMS_FILE_NAME = "pair-claims.json";
const OFFER_ID = /^[0-9a-f]{16}$/;
const MAX_DESCRIPTION = 64;
const MAX_APP = 32;

const PROOF_LABEL = "buzz-gateway/pair/1 proof\0";
const CODE_LABEL = "buzz-gateway/pair/1 code\0";
const OFFER_ID_LABEL = "buzz-gateway/pair/1 offer\0";

/** The offer's public id: 16 hex characters of a hash of the secret. */
export function offerId(secret) {
  return createHash("sha256").update(OFFER_ID_LABEL).update(secret).digest().subarray(0, 8).toString("hex");
}

const mac = (secret, label, gatewayId, deviceId, ...nonces) => {
  const h = createHmac("sha256", secret).update(label).update(Buffer.from(gatewayId, "hex")).update(Buffer.from(deviceId, "hex"));
  for (const nonce of nonces) h.update(nonce);
  return h.digest();
};

/** What a device sends to prove it holds `secret` (base64url), bound to both node ids. */
export function pairProof(secret, gatewayId, deviceId) {
  return mac(secret, PROOF_LABEL, gatewayId, deviceId).toString("base64url");
}

/**
 * The 6 digits both screens show, from the secret, both node ids and both
 * nonces (32 bytes each). The device commits to its nonce before it sees the
 * gateway's, so nobody in the middle can steer the digits.
 */
export function verificationCode(secret, gatewayId, deviceId, gatewayNonce, deviceNonce) {
  const n = mac(secret, CODE_LABEL, gatewayId, deviceId, gatewayNonce, deviceNonce).readBigUInt64BE(0) % 1_000_000n;
  return n.toString().padStart(6, "0");
}

const nonce = (value) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 ? bytes : null;
};

function pairingFiles(allowFile) {
  const dir = path.dirname(allowFile);
  return { offersFile: path.join(dir, OFFERS_FILE_NAME), claimsFile: path.join(dir, CLAIMS_FILE_NAME) };
}

async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

function validOffer(o) {
  if (!o || !Number.isFinite(o.expiresAt) || !OFFER_ID.test(o.id ?? "")) return false;
  // An ended offer keeps only its id and state.
  if (o.secret === undefined) return true;
  return typeof o.secret === "string" && Buffer.from(o.secret, "base64url").length === 32 && o.id === offerId(Buffer.from(o.secret, "base64url"));
}

/** Expired: its secret has no more use. */
const ended = (o, nowSecs) => o.expiresAt <= nowSecs;
const withoutSecret = ({ secret: _secret, ...rest }) => rest;

async function readOffers(offersFile) {
  const book = await readJsonObjectSafe(offersFile, {});
  return Array.isArray(book.offers) ? book.offers.filter(validOffer) : [];
}

/** Read-modify-write the offers under their lock; `change(offers, nowSecs)` returns `{offers, result}`. */
async function updateOffers(offersFile, now, change) {
  return withFileLock(offersFile, async () => {
    const nowSecs = Math.floor(now / 1000);
    const keep = Math.floor(KEEP_ENDED_MS / 1000);
    const offers = (await readOffers(offersFile)).filter((o) => o.expiresAt + keep > nowSecs);
    const { offers: next, result } = await change(offers, nowSecs);
    const kept = next.map((o) => (ended(o, nowSecs) ? withoutSecret(o) : o));
    await writeAtomic(offersFile, `${JSON.stringify({ version: 1, offers: kept }, null, 2)}\n`);
    return result;
  });
}

async function readClaim(claimsFile, id) {
  const book = await readJsonObjectSafe(claimsFile, {});
  const claim = (Array.isArray(book.claims) ? book.claims : []).find((c) => c?.offer === id);
  if (!claim || !isNodeId(claim.nodeId)) return null;
  // Held but not revealed yet: no code to show.
  const gatewayNonce = nonce(claim.gatewayNonce);
  const deviceNonce = nonce(claim.deviceNonce);
  if (!gatewayNonce || !deviceNonce) return null;
  const text = (value, max) => (typeof value === "string" ? [...displayLabel(value.slice(0, max * 4))].slice(0, max).join("").trim() : "");
  const description = text(claim.description, MAX_DESCRIPTION);
  const app = text(claim.app, MAX_APP);
  return {
    nodeId: claim.nodeId,
    code: deviceCode(claim.nodeId),
    ...(description ? { description } : {}),
    ...(app ? { app } : {}),
    claimedAt: Number.isFinite(claim.claimedAt) ? claim.claimedAt : null,
    gatewayNonce,
    deviceNonce,
  };
}

async function gatewaySetup({ home, env, uid }) {
  const settings = await readGatewaySettings({ home });
  if (settings.mode === "not-installed") throw new Error("The iroh gateway isn't installed on this machine");
  if (settings.mode === "off") throw new Error("The iroh gateway has no allowlist: turn on approved devices first (install it with --allow-mode log)");
  const addr = await readGatewayAddr(gatewayAddrFiles({ env, home, uid })).catch(() => null);
  if (!addr) throw new Error("The iroh gateway isn't running (no gateway address)");
  return { settings, ...pairingFiles(settings.allowFile), gateway: addr };
}

/**
 * Mint a one-time pairing offer. Returns the secret once (it goes into the
 * link / QR code and is never shown again), the offer id for status calls, and
 * the gateway's route (node id and home relay only, like invite-link).
 */
export async function startPairing({ home, env = process.env, uid = process.getuid?.(), now = Date.now() }) {
  const { offersFile, gateway } = await gatewaySetup({ home, env, uid });
  const endpointAddr = relayOnlyEndpointAddr(gateway.endpointAddr);
  if (!endpointAddr) throw new Error("The gateway's address names no home relay, so a new device can't reach it");
  const secret = randomBytes(32);
  const id = offerId(secret);
  const expiresAt = Math.floor((now + PAIR_TTL_MS) / 1000);
  await updateOffers(offersFile, now, (offers, nowSecs) => {
    const open = offers.filter((o) => !o.confirmed && o.expiresAt > nowSecs);
    if (open.length >= MAX_OPEN_OFFERS)
      throw new Error(`${open.length} pairings are already open: finish or cancel one, or wait for it to expire`);
    return {
      offers: [...offers, { id, secret: secret.toString("base64url"), createdAt: Math.floor(now / 1000), expiresAt }],
      result: null,
    };
  });
  return { offer: id, secret: secret.toString("base64url"), expiresAt, gateway: { nodeId: gateway.nodeId, endpointAddr } };
}

/**
 * Where an offer stands: `waiting` (no device yet), `claimed` (a device proved
 * it holds the secret: compare `verificationCode` with the device's screen),
 * `confirmed`, `expired` or `unknown` (cancelled, or long gone).
 */
export async function pairingStatus({ home, env = process.env, uid = process.getuid?.(), now = Date.now() }, id) {
  const ref = String(id ?? "");
  if (!OFFER_ID.test(ref)) throw new Error("Give the pairing's offer id");
  const settings = await readGatewaySettings({ home });
  const { offersFile, claimsFile } = pairingFiles(settings.allowFile);
  const offer = (await readOffers(offersFile)).find((o) => o.id === ref);
  if (!offer) return { offer: ref, state: "unknown" };
  const base = { offer: ref, expiresAt: offer.expiresAt };
  if (offer.confirmed) return { ...base, state: "confirmed", device: { nodeId: offer.confirmed, code: deviceCode(offer.confirmed) } };
  if (offer.expiresAt <= Math.floor(now / 1000) || !offer.secret) return { ...base, state: "expired" };
  const claim = await readClaim(claimsFile, ref);
  if (!claim) return { ...base, state: "waiting" };
  const addr = await readGatewayAddr(gatewayAddrFiles({ env, home, uid })).catch(() => null);
  if (!addr) return { ...base, state: "waiting" };
  const secret = Buffer.from(offer.secret, "base64url");
  const { gatewayNonce, deviceNonce, ...device } = claim;
  return {
    ...base,
    state: "claimed",
    device,
    verificationCode: verificationCode(secret, addr.nodeId.toLowerCase(), claim.nodeId, gatewayNonce, deviceNonce),
  };
}

/**
 * The owner saw the same code on both screens: add the claimed device to the
 * allow file under `label`, then mark the offer used (the gateway tells the
 * device it's in once it sees the allow file entry). `nodeId` must be the
 * device the status showed, so a claim can't change between look and tap.
 */
export async function confirmPairing({ home, now = Date.now() }, id, nodeId, label = "") {
  const ref = String(id ?? "");
  if (!OFFER_ID.test(ref)) throw new Error("Give the pairing's offer id");
  const settings = await readGatewaySettings({ home });
  const { offersFile, claimsFile } = pairingFiles(settings.allowFile);
  // The state check, the approval and the mark happen under the offers lock,
  // so a cancel or expiry can't slip in between.
  return updateOffers(offersFile, now, async (offers, nowSecs) => {
    const offer = offers.find((o) => o.id === ref);
    if (!offer) throw new Error("This pairing was cancelled");
    if (offer.confirmed) throw new Error("This pairing was already confirmed");
    if (offer.expiresAt <= nowSecs || !offer.secret) throw new Error("This pairing expired: start a new one");
    const claim = await readClaim(claimsFile, ref);
    if (!claim) throw new Error("No device has opened the link yet");
    if (String(nodeId ?? "").toLowerCase() !== claim.nodeId) throw new Error("A different device holds this pairing now: start a new one");
    let approved;
    try {
      approved = await approveDevice({ home, now }, claim.nodeId, label);
    } catch (error) {
      // Paired before (the owner re-adds a device that's already listed): still finish the offer.
      if (!/already approved/.test(String(error?.message))) throw error;
      approved = { nodeId: claim.nodeId, code: claim.code, label: displayLabel(label), mode: settings.mode, already: true };
    }
    return {
      offers: offers.map((o) => (o.id === ref ? { ...o, confirmed: claim.nodeId, confirmedAt: nowSecs } : o)),
      result: { ...approved, offer: ref },
    };
  });
}

/** Withdraw an offer: its link stops working, and a waiting device is told so. */
export async function cancelPairing({ home, now = Date.now() }, id) {
  const ref = String(id ?? "");
  if (!OFFER_ID.test(ref)) throw new Error("Give the pairing's offer id");
  const settings = await readGatewaySettings({ home });
  const { offersFile } = pairingFiles(settings.allowFile);
  return updateOffers(offersFile, now, (offers) => ({
    offers: offers.filter((o) => o.id !== ref || o.confirmed),
    result: { offer: ref, cancelled: offers.some((o) => o.id === ref && !o.confirmed) },
  }));
}
