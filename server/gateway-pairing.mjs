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
//
// Person offers ("Send to a person"): the owner binds an offer to one
// community member's Nostr pubkey (`person`) and the owner's app sends the
// secret to that member in an encrypted message. They live 24 hours. There
// are no digits to compare: the member's device signs `personChallenge` (offer
// id, both node ids, both nonces) with the member's key and sends it with its
// reveal; the gateway stores it in the claim (`personSig`), and
// `autoConfirmPersonOffers` checks it against `person` and confirms. A bad
// signature ends the offer (single use).
//
// Invite offers: the owner's app mints a community invite and an offer tied to
// it (`invite`: the relay's invite id and a hash of its code). It lives as
// long as the invite (at most 30 days), is single use, and revoking the invite
// cancels it. Whoever joins through the link pairs on their own: the device
// signs the challenge with the key that joined (`personSigner`). buzz-host
// then reads the community's current member list (kind 13534) from the relay
// recorded at mint (`relay`) itself, never from the device, and confirms only
// if that list is signed by the relay key recorded at mint (`relayAuthor`),
// names the signer now, and the signer wasn't a member then (`membersAtMint`,
// hashed). The signer's pubkey goes on the allow file entry (`memberPubkey`)
// and the label comes from their profile on that relay. A claim that fails
// these checks is set aside (`rejected`, by its gateway nonce) instead of
// ending the offer, so someone holding the link without joining can't spend
// it; after `MAX_INVITE_FAILURES` the offer is refused.
//
// A person or invite offer's secret is dropped `CONFIRMED_SECRET_MS` after it
// is confirmed (the device has its approval by then).

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gatewayAddrFiles, readGatewayAddr, relayOnlyEndpointAddr } from "./discovery.mjs";
import { readJsonObjectSafe, withFileLock } from "./file-lock.mjs";
import { signEvent } from "./attention-relay.mjs";
import { approveDevice, deviceCode, displayLabel, isNodeId, readGatewaySettings } from "./gateway-devices.mjs";
import { bytesToHex, schnorr, sha256 } from "./noble.mjs";

/** How long an offer can be used. */
export const PAIR_TTL_MS = 10 * 60 * 1000;
/** Unconfirmed, unexpired offers at once. */
export const MAX_OPEN_OFFERS = 4;
/** How long an offer sent to a person can be used. */
export const PERSON_TTL_MS = 24 * 60 * 60 * 1000;
/** Unconfirmed, unexpired person offers at once (one per person; counted apart from link offers). */
export const MAX_OPEN_PERSON_OFFERS = 16;
const PUBKEY = /^[0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const MAX_PERSON_NAME = 48;
/** An invite that never expires still gives its pairing at most this long. */
export const MAX_INVITE_PAIR_MS = 30 * 24 * 60 * 60 * 1000;
/** Unconfirmed, unexpired invite offers at once (counted apart from the others). */
export const MAX_OPEN_INVITE_OFFERS = 32;
/** Members recorded per invite offer (larger communities record none and refuse). */
const MAX_MEMBERS_AT_MINT = 20_000;
export const MEMBERSHIP_KIND = 13534;
const INVITE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Failed claims an invite offer takes before it is refused. */
export const MAX_INVITE_FAILURES = 5;
/** How long a confirmed person or invite offer keeps its secret (for the device's approval). */
export const CONFIRMED_SECRET_MS = 5 * 60 * 1000;
/** After a relay read fails, how long an invite offer waits before reading again. */
export const RELAY_RETRY_MS = 10 * 1000;
/** The read at mint gives up after this long (the app waits 8 s for gateway.pair.start). */
const MINT_READ_TIMEOUT_MS = 4000;
/** How long a claim may wait on an unreadable relay before it is set aside (counted as a failed claim). */
export const RELAY_GIVE_UP_MS = 3 * 60 * 1000;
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
const PERSON_LABEL = "buzz-gateway/pair/1 person\0";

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

/**
 * What a person offer's device signs (BIP-340, with the member's Nostr key):
 * SHA-256 of the label, the offer id (16 ASCII hex characters), both node ids
 * (32 bytes each) and both nonces. The gateway's nonce is fresh for each
 * claim, so a signature can't be replayed for another offer, device, gateway
 * or session.
 */
export function personChallenge(id, gatewayId, deviceId, gatewayNonce, deviceNonce) {
  return createHash("sha256")
    .update(PERSON_LABEL)
    .update(String(id), "ascii")
    .update(Buffer.from(gatewayId, "hex"))
    .update(Buffer.from(deviceId, "hex"))
    .update(gatewayNonce)
    .update(deviceNonce)
    .digest();
}

/** Whether `sig` (hex) is `person`'s signature over the challenge. */
export function verifyPersonSig(sig, person, challenge) {
  if (!SIG.test(String(sig ?? "")) || !PUBKEY.test(String(person ?? ""))) return false;
  try {
    return schnorr.verify(Buffer.from(sig, "hex"), new Uint8Array(challenge), Buffer.from(person, "hex"));
  } catch {
    return false;
  }
}

/** "Alex's Mac": the allow-list label for a person's device, from what the device says it is. */
export function personDeviceLabel(name, description = "") {
  const d = String(description ?? "");
  const word = /\bmac/i.test(d) ? "Mac" : /iphone/i.test(d) ? "iPhone" : /ipad/i.test(d) ? "iPad" : /android|phone/i.test(d) ? "phone" : "PC";
  // Allow file labels can't hold "#".
  const who = displayLabel(name).replace(/#/g, "").trim();
  return who ? `${who}'s ${word}` : word;
}

/** How a member is recorded at mint: 16 hex characters of SHA-256 of the pubkey. */
export const memberMark = (pubkey) => bytesToHex(sha256(new TextEncoder().encode(String(pubkey).toLowerCase()))).slice(0, 16);
export const inviteCodeHash = (code) => bytesToHex(sha256(new TextEncoder().encode(String(code)))).slice(0, 32);

function eventId(event) {
  return bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]))),
  );
}

/**
 * Whether `event` is the relay-signed member list (signed by `relayAuthor`),
 * made at or after `sinceSecs`, that names `member`. buzz-host reads the list
 * from the relay itself (`currentMemberList`).
 */
export function provesMembership(event, relayAuthor, member, sinceSecs) {
  if (!isMemberList(event, relayAuthor) || event.created_at < sinceSecs) return false;
  return event.tags.some((t) => Array.isArray(t) && t[0] === "member" && t[1] === member);
}

/** Whether `event` is a member list (kind 13534) signed by `relayAuthor`, with a valid id and signature. */
export function isMemberList(event, relayAuthor) {
  try {
    if (!event || typeof event !== "object" || event.kind !== MEMBERSHIP_KIND) return false;
    if (event.pubkey !== relayAuthor || !PUBKEY.test(relayAuthor ?? "")) return false;
    if (!Number.isInteger(event.created_at)) return false;
    if (!Array.isArray(event.tags) || typeof event.content !== "string" || !SIG.test(event.sig ?? "")) return false;
    if (event.id !== eventId(event)) return false;
    return schnorr.verify(Buffer.from(event.sig, "hex"), Buffer.from(event.id, "hex"), Buffer.from(relayAuthor, "hex"));
  } catch {
    return false;
  }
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
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function validOffer(o) {
  if (!o || !Number.isFinite(o.expiresAt) || !OFFER_ID.test(o.id ?? "")) return false;
  // An ended offer keeps only its id and state.
  if (o.secret === undefined) return true;
  return typeof o.secret === "string" && Buffer.from(o.secret, "base64url").length === 32 && o.id === offerId(Buffer.from(o.secret, "base64url"));
}

/** Expired, or a person or invite offer confirmed a while ago: its secret has no more use. */
const ended = (o, nowSecs) =>
  o.expiresAt <= nowSecs ||
  ((o.person || o.invite) && o.confirmed && Number.isFinite(o.confirmedAt) && o.confirmedAt + CONFIRMED_SECRET_MS / 1000 <= nowSecs);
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

/** The device holding offer `id`, once it revealed its nonce. A claim the
 * offer set aside (`rejected`, by gateway nonce) counts as none. */
async function readClaim(claimsFile, id, rejected = []) {
  const book = await readJsonObjectSafe(claimsFile, {});
  const claim = (Array.isArray(book.claims) ? book.claims : []).find((c) => c?.offer === id);
  if (!claim || !isNodeId(claim.nodeId)) return null;
  if (Array.isArray(rejected) && rejected.includes(claim.gatewayNonce)) return null;
  // Held but not revealed yet: no code to show.
  const gatewayNonce = nonce(claim.gatewayNonce);
  const deviceNonce = nonce(claim.deviceNonce);
  if (!gatewayNonce || !deviceNonce) return null;
  const text = (value, max) => (typeof value === "string" ? [...displayLabel(value.slice(0, max * 4))].slice(0, max).join("").trim() : "");
  const description = text(claim.description, MAX_DESCRIPTION);
  const app = text(claim.app, MAX_APP);
  const personSig = typeof claim.personSig === "string" && SIG.test(claim.personSig) ? claim.personSig : null;
  const personSigner = typeof claim.personSigner === "string" && PUBKEY.test(claim.personSigner) ? claim.personSigner : null;
  const personName = text(claim.personName, MAX_PERSON_NAME);
  return {
    nodeId: claim.nodeId,
    code: deviceCode(claim.nodeId),
    ...(description ? { description } : {}),
    ...(app ? { app } : {}),
    claimedAt: Number.isFinite(claim.claimedAt) ? claim.claimedAt : null,
    gatewayNonce,
    deviceNonce,
    personSig,
    personSigner,
    personName,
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
export async function startPairing(
  { home, env = process.env, uid = process.getuid?.(), now = Date.now(), readRelay },
  { person, name, invite, relay, relayAuthor, members } = {},
) {
  if (invite !== undefined && invite !== null) return startInvitePairing({ home, env, uid, now, readRelay }, { invite, relay, relayAuthor, members });
  const who = person === undefined || person === null || person === "" ? null : String(person).toLowerCase();
  if (who !== null && !PUBKEY.test(who)) throw new Error("Give the person's pubkey (64 hex characters)");
  const personName = who ? [...displayLabel(String(name ?? "").slice(0, MAX_PERSON_NAME * 4))].slice(0, MAX_PERSON_NAME).join("").trim() : "";
  const { offersFile, gateway } = await gatewaySetup({ home, env, uid });
  const endpointAddr = relayOnlyEndpointAddr(gateway.endpointAddr);
  if (!endpointAddr) throw new Error("The gateway's address names no home relay, so a new device can't reach it");
  const secret = randomBytes(32);
  const id = offerId(secret);
  const expiresAt = Math.floor((now + (who ? PERSON_TTL_MS : PAIR_TTL_MS)) / 1000);
  await updateOffers(offersFile, now, (offers, nowSecs) => {
    const isOpen = (o) => !o.confirmed && !o.refused && o.expiresAt > nowSecs;
    // Sending to the same person again replaces their open offer.
    const kept = who ? offers.filter((o) => !(o.person === who && isOpen(o))) : offers;
    const open = kept.filter((o) => isOpen(o) && !o.invite && Boolean(o.person) === Boolean(who));
    const max = who ? MAX_OPEN_PERSON_OFFERS : MAX_OPEN_OFFERS;
    if (open.length >= max)
      throw new Error(`${open.length} ${who ? "offers to people" : "pairings"} are already open: finish or cancel one, or wait for it to expire`);
    const offer = { id, secret: secret.toString("base64url"), createdAt: Math.floor(now / 1000), expiresAt };
    if (who) Object.assign(offer, { person: who, ...(personName ? { personName } : {}) });
    return { offers: [...kept, offer], result: null };
  });
  return {
    offer: id,
    secret: secret.toString("base64url"),
    expiresAt,
    gateway: { nodeId: gateway.nodeId, endpointAddr },
    ...(who ? { person: who, ...(personName ? { personName } : {}) } : {}),
  };
}

/**
 * Mint an offer tied to a community invite: `invite = {id, code?, expiresAt}`
 * (the relay's invite id, its code to cancel by, and its expiry in Unix
 * seconds or null), `relay` (the community's relay URL, read at confirm),
 * `relayAuthor` (the community's relay signing key) and `members` (who is a
 * member now). Returns the secret once, for the link.
 *
 * The relay's member list is read once here with `readRelay`: when this host
 * can't read it, no joiner's device could ever be confirmed, so no offer is
 * minted (the app then shares the plain invite).
 */
async function startInvitePairing({ home, env, uid, now, readRelay }, { invite, relay, relayAuthor, members }) {
  const inviteId = String(invite?.id ?? "");
  if (!INVITE_ID.test(inviteId)) throw new Error("Give the invite's id");
  const relayUrl = relayOrigin(relay);
  if (!relayUrl) throw new Error("Give the community's relay URL (wss:// or https://)");
  const author = String(relayAuthor ?? "").toLowerCase();
  if (!PUBKEY.test(author)) throw new Error("Give the community's relay key (64 hex characters)");
  if (!Array.isArray(members) || members.length > MAX_MEMBERS_AT_MINT || !members.every((m) => PUBKEY.test(String(m))))
    throw new Error("Give the community's current members (pubkeys)");
  const nowSecs = Math.floor(now / 1000);
  const cap = Math.floor((now + MAX_INVITE_PAIR_MS) / 1000);
  const inviteExpiry = invite.expiresAt === null || invite.expiresAt === undefined ? cap : Number(invite.expiresAt);
  if (!Number.isFinite(inviteExpiry) || inviteExpiry <= nowSecs) throw new Error("This invite already expired");
  const expiresAt = Math.min(Math.floor(inviteExpiry), cap);
  const { offersFile, gateway } = await gatewaySetup({ home, env, uid });
  const endpointAddr = relayOnlyEndpointAddr(gateway.endpointAddr);
  if (!endpointAddr) throw new Error("The gateway's address names no home relay, so a new device can't reach it");
  await assertMemberListReadable(readRelay, relayUrl, author);
  const secret = randomBytes(32);
  const id = offerId(secret);
  await updateOffers(offersFile, now, (offers) => {
    const open = offers.filter((o) => o.invite && !o.confirmed && !o.refused && o.expiresAt > nowSecs);
    if (open.length >= MAX_OPEN_INVITE_OFFERS)
      throw new Error(`${open.length} invite pairings are already open: revoke an invite or wait for one to expire`);
    const offer = {
      id,
      secret: secret.toString("base64url"),
      createdAt: nowSecs,
      expiresAt,
      invite: inviteId,
      ...(typeof invite.code === "string" && invite.code ? { inviteCode: inviteCodeHash(invite.code) } : {}),
      relay: relayUrl,
      relayAuthor: author,
      membersAtMint: [...new Set(members.map(memberMark))],
    };
    return { offers: [...offers, offer], result: null };
  });
  return { offer: id, secret: secret.toString("base64url"), expiresAt, gateway: { nodeId: gateway.nodeId, endpointAddr }, invite: inviteId };
}

/** Throws unless `readRelay` returns the community's member list from `relay`. */
async function assertMemberListReadable(readRelay, relay, relayAuthor) {
  if (typeof readRelay !== "function") throw new Error("This host can't read the community's relay");
  let events;
  try {
    // Well inside the app's call timeout, so the app never gives up on an offer that is minted after all.
    events = await readRelay(relay, [{ kinds: [MEMBERSHIP_KIND], authors: [relayAuthor], limit: 1 }], { signal: AbortSignal.timeout(MINT_READ_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`This host can't read the community's member list: ${String(error?.message ?? error)}`);
  }
  if (!(Array.isArray(events) ? events : []).some((e) => isMemberList(e, relayAuthor)))
    throw new Error("This host can't read the community's member list: the relay returned none");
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
  return offerState(offer, claimsFile, { env, home, uid, now });
}

async function offerState(offer, claimsFile, { env, home, uid, now }) {
  const ref = offer.id;
  const base = {
    offer: ref,
    expiresAt: offer.expiresAt,
    ...(offer.person ? { person: offer.person, ...(offer.personName ? { personName: offer.personName } : {}) } : {}),
    ...(offer.invite ? { invite: offer.invite } : {}),
  };
  if (offer.confirmed) return { ...base, state: "confirmed", device: { nodeId: offer.confirmed, code: deviceCode(offer.confirmed) } };
  if (offer.refused) return { ...base, state: "refused", reason: offer.refused };
  if (offer.expiresAt <= Math.floor(now / 1000) || !offer.secret) return { ...base, state: "expired" };
  const claim = await readClaim(claimsFile, ref, offer.rejected);
  if (!claim) return { ...base, state: "waiting" };
  // A person's or invitee's device is confirmed by its signature (autoConfirmPersonOffers), never by digits.
  if (offer.person || offer.invite) {
    const { gatewayNonce: _g, deviceNonce: _d, personSig: _s, ...device } = claim;
    return { ...base, state: "claimed", device };
  }
  const addr = await readGatewayAddr(gatewayAddrFiles({ env, home, uid })).catch(() => null);
  if (!addr) return { ...base, state: "waiting" };
  const secret = Buffer.from(offer.secret, "base64url");
  const { gatewayNonce, deviceNonce, personSig: _s, personSigner: _p, personName: _n, ...device } = claim;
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
export async function confirmPairing({ home, now = Date.now() }, id, nodeId, label = "", { viaSignature = false, memberPubkey } = {}) {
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
    if (offer.refused) throw new Error("This pairing was refused: start a new one");
    if (offer.expiresAt <= nowSecs || !offer.secret) throw new Error("This pairing expired: start a new one");
    // Without digits on a person's screen, only their signature confirms (autoConfirmPersonOffers).
    if ((offer.person || offer.invite) && !viaSignature)
      throw new Error(offer.invite ? "This pairing belongs to an invite: the device that joins confirms it" : "This pairing was sent to a person: their device confirms it");
    const claim = await readClaim(claimsFile, ref, offer.rejected);
    if (!claim) throw new Error("No device has opened the link yet");
    if (String(nodeId ?? "").toLowerCase() !== claim.nodeId) throw new Error("A different device holds this pairing now: start a new one");
    let approved;
    try {
      approved = await approveDevice({ home, now }, claim.nodeId, label, viaSignature && memberPubkey ? { memberPubkey } : {});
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

/**
 * The invite was revoked (by its id, or by its code when only the link was
 * pasted): cancel the pairing tied to it, so its link no longer pairs.
 */
export async function cancelInvitePairing({ home, now = Date.now() }, { id, code } = {}) {
  const inviteId = id === undefined || id === null ? null : String(id);
  const codeHash = typeof code === "string" && code ? inviteCodeHash(code) : null;
  if ((inviteId === null || !INVITE_ID.test(inviteId)) && !codeHash) throw new Error("Give the invite's id or code");
  const settings = await readGatewaySettings({ home });
  const { offersFile } = pairingFiles(settings.allowFile);
  const matches = (o) => o.invite && !o.confirmed && ((inviteId !== null && o.invite === inviteId) || (codeHash !== null && o.inviteCode === codeHash));
  return updateOffers(offersFile, now, (offers) => ({
    offers: offers.filter((o) => !matches(o)),
    result: { cancelled: offers.filter(matches).map((o) => o.id) },
  }));
}

/**
 * The owner's list of offers sent to people: open, claimed, confirmed,
 * refused or expired (until ended offers are dropped an hour later).
 */
export async function listPersonPairings({ home, env = process.env, uid = process.getuid?.(), now = Date.now() }) {
  const settings = await readGatewaySettings({ home });
  if (settings.mode === "not-installed" || settings.mode === "off") return { pairings: [] };
  const { offersFile, claimsFile } = pairingFiles(settings.allowFile);
  const offers = (await readOffers(offersFile)).filter((o) => PUBKEY.test(o.person ?? ""));
  const pairings = [];
  for (const offer of offers) pairings.push(await offerState(offer, claimsFile, { env, home, uid, now }));
  return { pairings };
}

/**
 * The relay's latest member list (kind 13534 by `relayAuthor`) and `member`'s
 * profile name there, read from `relay` with `readRelay(relay, filters)`.
 * Throws when the relay can't be read.
 */
export async function currentMemberList(readRelay, relay, relayAuthor, member) {
  const events = await readRelay(relay, [
    { kinds: [MEMBERSHIP_KIND], authors: [relayAuthor], limit: 1 },
    { kinds: [0], authors: [member], limit: 1 },
  ]);
  const latest = (kind, author) =>
    (Array.isArray(events) ? events : [])
      .filter((e) => e && e.kind === kind && e.pubkey === author && Number.isInteger(e.created_at))
      .sort((a, b) => b.created_at - a.created_at)[0] ?? null;
  const list = latest(MEMBERSHIP_KIND, relayAuthor);
  let name = "";
  const profile = latest(0, member);
  if (profile && typeof profile.content === "string" && profile.id === eventId(profile)) {
    try {
      if (schnorr.verify(Buffer.from(profile.sig, "hex"), Buffer.from(profile.id, "hex"), Buffer.from(member, "hex"))) {
        const meta = JSON.parse(profile.content);
        const pick = [meta?.display_name, meta?.name].find((v) => typeof v === "string" && v.trim());
        if (pick) name = [...displayLabel(pick.slice(0, MAX_PERSON_NAME * 4))].slice(0, MAX_PERSON_NAME).join("").trim();
      }
    } catch {}
  }
  return { list, name };
}

/** Offer id → when its next relay read may run (after a failed one). */
const relayRetryAt = new Map();
/** Offer id → `{ nonce, since }`: the claim whose relay reads keep failing, and since when. */
const relayFailingSince = new Map();

/** Set a failed invite claim aside (by its gateway nonce); the offer is refused after `MAX_INVITE_FAILURES`. */
async function rejectInviteClaim(offersFile, now, offerRef, gatewayNonce) {
  return updateOffers(offersFile, now, (offers, nowSecs) => {
    let refused = false;
    const next = offers.map((o) => {
      if (o.id !== offerRef || o.confirmed || o.refused) return o;
      const rejected = [...new Set([...(Array.isArray(o.rejected) ? o.rejected : []), gatewayNonce])].slice(-MAX_INVITE_FAILURES);
      if (rejected.length < MAX_INVITE_FAILURES) return { ...o, rejected };
      refused = true;
      return { ...o, rejected, refused: "signature", expiresAt: Math.min(o.expiresAt, nowSecs) };
    });
    return { offers: next, result: refused };
  });
}

/**
 * Confirm every person offer whose device sent a valid signature by the
 * offer's pubkey over this session's challenge; end any whose signature is
 * wrong. An invite offer confirms when the signer is on the relay's current
 * member list (read with `readRelay`) and wasn't a member at mint; a claim
 * that fails is set aside, and the offer ends only after
 * `MAX_INVITE_FAILURES`. A claim whose relay reads keep failing for
 * `RELAY_GIVE_UP_MS` is set aside the same way, so it can't hold the offer.
 * Person offers are decided first and invite offers' relay reads run side by
 * side, so a slow relay doesn't hold up the rest. Cheap when nothing waits
 * (one read of the offers file), so buzz-host runs it every second. Returns
 * what it did.
 */
export async function autoConfirmPersonOffers({ home, env = process.env, uid = process.getuid?.(), now = Date.now(), readRelay }) {
  const settings = await readGatewaySettings({ home });
  if (settings.mode === "not-installed" || settings.mode === "off") return [];
  const { offersFile, claimsFile } = pairingFiles(settings.allowFile);
  const nowSecs = Math.floor(now / 1000);
  const waiting = (await readOffers(offersFile)).filter(
    (o) => (PUBKEY.test(o.person ?? "") || o.invite) && o.secret && !o.confirmed && !o.refused && o.expiresAt > nowSecs,
  );
  const open = new Set(waiting.map((o) => o.id));
  for (const map of [relayRetryAt, relayFailingSince]) for (const key of map.keys()) if (!open.has(key)) map.delete(key);
  const done = [];
  if (!waiting.length) return done;
  const addr = await readGatewayAddr(gatewayAddrFiles({ env, home, uid })).catch(() => null);
  if (!addr) return done;
  const gatewayId = addr.nodeId.toLowerCase();
  for (const offer of waiting.filter((o) => !o.invite)) {
    const claim = await readClaim(claimsFile, offer.id, offer.rejected);
    if (!claim?.personSig) continue;
    const challenge = personChallenge(offer.id, gatewayId, claim.nodeId, claim.gatewayNonce, claim.deviceNonce);
    if (verifyPersonSig(claim.personSig, offer.person, challenge)) {
      const label = personDeviceLabel(offer.personName ?? claim.personName ?? "", claim.description);
      done.push(await confirmBySignature({ home, now }, offer.id, claim.nodeId, label, offer.person));
      continue;
    }
    // Wrong key, wrong offer or a replayed signature: the offer is spent.
    await updateOffers(offersFile, now, (offers) => ({
      offers: offers.map((o) => (o.id === offer.id && !o.confirmed ? { ...o, refused: "signature", expiresAt: Math.min(o.expiresAt, nowSecs) } : o)),
      result: null,
    }));
    done.push({ offer: offer.id, state: "refused", reason: "signature" });
  }
  const decisions = await Promise.all(waiting.filter((o) => o.invite).map((offer) => decideInviteClaim(offer, { claimsFile, gatewayId, now, readRelay })));
  for (const d of decisions) {
    if (!d) continue;
    if (d.state === "error") done.push({ offer: d.offer, state: "error", error: d.error });
    else if (d.state === "confirm") done.push(await confirmBySignature({ home, now }, d.offer, d.nodeId, d.label, d.signer));
    else {
      // Not the key that joined through this invite (or not a member now), or
      // its relay reads kept failing: set this claim aside so the link still
      // pairs whoever really joins.
      const refused = await rejectInviteClaim(offersFile, now, d.offer, d.nonce);
      done.push({ offer: d.offer, state: refused ? "refused" : "rejected", reason: d.reason });
    }
  }
  return done;
}

/** What to do with an invite offer's claim: nothing (null), `confirm`, `reject` or `error` (relay not read). */
async function decideInviteClaim(offer, { claimsFile, gatewayId, now, readRelay }) {
  const claim = await readClaim(claimsFile, offer.id, offer.rejected);
  if (!claim?.personSig) return null;
  const nonce = Buffer.from(claim.gatewayNonce).toString("base64url");
  // An invite offer takes the key that joined, proven by the relay's own
  // current member list (never one the device sends).
  const signer = claim.personSigner;
  const challenge = personChallenge(offer.id, gatewayId, claim.nodeId, claim.gatewayNonce, claim.deviceNonce);
  const ok = !!signer && verifyPersonSig(claim.personSig, signer, challenge) && Array.isArray(offer.membersAtMint) && !offer.membersAtMint.includes(memberMark(signer));
  if (!ok) return { offer: offer.id, state: "reject", nonce, reason: "signature" };
  if (!readRelay || !relayOrigin(offer.relay)) return null;
  if ((relayRetryAt.get(offer.id) ?? 0) > now) return null;
  let read;
  try {
    read = await currentMemberList(readRelay, offer.relay, offer.relayAuthor, signer);
    relayRetryAt.delete(offer.id);
    relayFailingSince.delete(offer.id);
  } catch (error) {
    // The relay can't be read now: try again later. The claim holds the offer
    // only for so long, then it is set aside like a failed one.
    const failing = relayFailingSince.get(offer.id);
    const since = failing?.nonce === nonce ? failing.since : now;
    if (now - since >= RELAY_GIVE_UP_MS) {
      relayRetryAt.delete(offer.id);
      relayFailingSince.delete(offer.id);
      return { offer: offer.id, state: "reject", nonce, reason: "relay" };
    }
    relayFailingSince.set(offer.id, { nonce, since });
    relayRetryAt.set(offer.id, now + RELAY_RETRY_MS);
    return { offer: offer.id, state: "error", error: `member list not read: ${String(error?.message ?? error)}` };
  }
  if (!provesMembership(read.list, offer.relayAuthor, signer, (offer.createdAt ?? 0) - 60)) return { offer: offer.id, state: "reject", nonce, reason: "signature" };
  return { offer: offer.id, state: "confirm", nodeId: claim.nodeId, signer, label: personDeviceLabel(read.name || `Member ${signer.slice(0, 8)}`, claim.description) };
}

async function confirmBySignature(ctx, offerRef, nodeId, label, memberPubkey) {
  try {
    const result = await confirmPairing(ctx, offerRef, nodeId, label, { viaSignature: true, memberPubkey });
    return { offer: offerRef, state: "confirmed", nodeId: result.nodeId, label: result.label };
  } catch (error) {
    return { offer: offerRef, state: "error", error: String(error?.message ?? error) };
  }
}

// One read from a community relay's HTTP API (POST /query), so invite
// pairing checks the relay's own current member list instead of one a device
// sends. Signed (NIP-98, with the NIP-OA tag) as one of this host's agents in
// that community, as Buzz's memory tools do (memory.mjs); unsigned when no
// agent of this host is there.

const HEX64 = /^[0-9a-f]{64}$/;
const RELAY_READ_TIMEOUT_MS = 10_000;

const RELAY_SCHEMES = { "wss:": ["wss:", "https:"], "https:": ["wss:", "https:"], "ws:": ["ws:", "http:"], "http:": ["ws:", "http:"] };

/** `wss://host[:port]` (or https) → `https://host[:port]`; null for anything else. */
export function relayHttpBase(relay) {
  try {
    const url = new URL(String(relay));
    const scheme = RELAY_SCHEMES[url.protocol];
    return scheme ? `${scheme[1]}//${url.host}` : null;
  } catch {
    return null;
  }
}

/** The origin of a relay URL as `wss://host[:port]` (https and wss name the same relay); null when it isn't one. */
export function relayOrigin(relay) {
  try {
    const url = new URL(String(relay));
    const scheme = RELAY_SCHEMES[url.protocol];
    return scheme ? `${scheme[0]}//${url.host}` : null;
  } catch {
    return null;
  }
}

/** The keys and NIP-OA tags of this host's agents whose community is `relay` (sorted by pubkey). */
async function agentsFor(dataDir, relay) {
  const want = relayOrigin(relay);
  let names;
  try {
    names = await fs.readdir(dataDir);
  } catch {
    return [];
  }
  const agents = [];
  for (const name of names.filter((n) => HEX64.test(n)).sort()) {
    try {
      const dir = path.join(dataDir, name);
      const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
      if (!meta?.community || relayOrigin(meta.community) !== want) continue;
      const secret = (await fs.readFile(path.join(dir, "key"), "utf8")).trim();
      if (!HEX64.test(secret)) continue;
      let authTag;
      try {
        authTag = (await fs.readFile(path.join(dir, "auth.json"), "utf8")).trim();
      } catch {}
      agents.push({ secret, authTag });
    } catch {}
  }
  return agents;
}

/**
 * `readRelay(relay, filters, {signal}?)` → the events the relay returns. Throws when it
 * can't be read. Tries each of this host's agents in that community in turn
 * while the relay refuses them (401/403: say, one was removed), unsigned when
 * there is none.
 */
export function createRelayReader({ dataDir, fetch = globalThis.fetch, timeoutMs = RELAY_READ_TIMEOUT_MS }) {
  return async function readRelay(relay, filters, { signal } = {}) {
    const base = relayHttpBase(relay);
    if (!base) throw new Error("Not a relay URL");
    const url = `${base}/query`;
    const body = JSON.stringify(filters);
    const agents = await agentsFor(dataDir, relay);
    const signers = agents.length ? agents : [null];
    let status = 0;
    for (const agent of signers) {
      const headers = { "content-type": "application/json" };
      if (agent) {
        const nip98 = signEvent(agent.secret, {
          kind: 27235,
          content: "",
          tags: [
            ["u", url],
            ["method", "POST"],
            ["payload", createHash("sha256").update(body).digest("hex")],
            ["nonce", randomUUID()],
          ],
        });
        headers.authorization = `Nostr ${Buffer.from(JSON.stringify(nip98)).toString("base64")}`;
        if (agent.authTag) headers["x-auth-tag"] = agent.authTag;
      }
      // Never follow a redirect: the auth headers are for this relay only.
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const reply = await response.text();
      status = response.status;
      if (status === 401 || status === 403) continue;
      if (!response.ok) throw new Error(`relay read: ${status}`);
      const events = JSON.parse(reply);
      if (!Array.isArray(events)) throw new Error("relay read: not a list of events");
      return events;
    }
    throw new Error(`relay read: ${status}`);
  };
}
