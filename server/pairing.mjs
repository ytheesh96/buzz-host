// Same-owner automatic machine pairing (issue #49): two machines whose keys
// the same owner attested mint a scoped `bhd_` delegate token for each other
// with no copy-paste. The delegate token stays the authorization (scope,
// expiry, per-link revoke); only how it is minted and delivered changes.
//
// Protocol (A = the machine that wants a link, B = the machine that grants it),
// over B's token listener (wss or iroh), with no access token:
//
//   1. A → B `pair.challenge` {}
//      B answers { v, nonce, machineId, machinePubkey, ownerAuth } when the
//      owner turned automatic pairing on there (`autoPair.enabled`). The nonce
//      is fresh, single-use, tied to this socket, and lives 60 s.
//   2. A checks that B's ownerAuth is a machine attestation (NIP-OA,
//      condition `kind=30003`) of B's machine key by A's own owner. Another
//      owner's machine is refused here, before A signs anything.
//   3. A → B `pair.request` { event }: a Nostr event (kind PAIR_KIND, never
//      published) signed by A's machine key, with tags challenge = nonce,
//      p = B's machine key, machine = A's machine id, name, access, and A's
//      own machine attestation (the `auth` tag).
//   4. B verifies the signature, the nonce, the target, the clock, and that
//      the attestation is a machine attestation of A's key by B's own owner;
//      then mints a delegate token bound to that owner and to A's machine
//      key, and returns it NIP-44 encrypted to A's machine key together with
//      B's routes. A relaying middleman only ever sees ciphertext, and the
//      routes A will later send the token to are inside it.
//
// Security rules:
//   - Only machine attestations (`kind=30003`) pair. Agent keys carry
//     unconditional attestations, so a leaked agent key can never pair.
//   - B is opt-in (`autoPair.enabled`, off by default) and grants sandboxed
//     access. Host access needs the owner to name A's machine key on B
//     (`autoPair.hostMachines`); an attestation alone never grants it.
//   - Re-pairing replaces the machine's previous auto-pair token. A token the
//     owner revoked by hand blocks that machine key from pairing again until
//     the owner clears it (`buzz-host tokens auto-pair unblock <pubkey>`).

import { randomBytes } from "node:crypto";
import { schnorr, sha256, bytesToHex, hexToBytes } from "./noble.mjs";
import { decrypt, encrypt, getConversationKey } from "./nip44.mjs";
import { signEvent } from "./attention-relay.mjs";
import { DISCOVERY_AUTH_CONDITION, configuredOwner, validAuthTag } from "./discovery.mjs";
import { DEFAULT_DELEGATE_RUNTIMES, MAX_DELEGATE_EXPIRES_DAYS } from "./auth.mjs";
import { validateRoutes } from "./links.mjs";

/** The pairing request's event kind (ephemeral range; never published). */
export const PAIR_KIND = 27491;
/** The NIP-OA condition that marks a machine key (see discovery.mjs). */
export const MACHINE_AUTH_CONDITION = DISCOVERY_AUTH_CONDITION;
export const DEFAULT_AUTO_PAIR_DAYS = 90;
/** A link renews its auto-paired token once it has less than this left. */
export const RENEW_BEFORE_MS = 14 * 86_400_000;

const CHALLENGE_TTL_MS = 60_000;
const CLOCK_SKEW_S = 300;
const HEX64 = /^[0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DELEGATE_TOKEN = /^bhd_[0-9a-f]{48}$/;

const tag = (event, name) => event.tags.find((t) => Array.isArray(t) && t[0] === name);

/** True when `authTag` is `owner`'s machine attestation of `pubkey`. */
export function isMachineAttestation(pubkey, authTag, owner) {
  return (
    Array.isArray(authTag) &&
    authTag[1] === owner &&
    authTag[2] === MACHINE_AUTH_CONDITION &&
    validAuthTag(pubkey, authTag, { allowDiscoveryScope: true })
  );
}

/** This machine's pairing identity from config.json, or a reason it has none. */
export function machineIdentity(config, machineKey) {
  if (!machineKey?.key || !machineKey?.pubkey) return { error: "this machine has no machine key" };
  const owner = configuredOwner(config, machineKey.pubkey);
  if (!owner) return { error: "this machine has no owner (ownerPubkey in config.json)" };
  if (!owner.attested) return { error: "the owner has not attested this machine's key (buzz-host up --owner-proof)" };
  if (owner.authTag[2] !== MACHINE_AUTH_CONDITION)
    return {
      error: `this machine's owner attestation is unconditional; automatic pairing needs a machine attestation ("${MACHINE_AUTH_CONDITION}")`,
    };
  return { ownerPubkey: owner.ownerPubkey, authTag: owner.authTag, ...machineKey };
}

/** The `autoPair` section of config.json, cleaned. Off unless `enabled: true`. */
export function autoPairPolicy(config) {
  const raw = config?.autoPair && typeof config.autoPair === "object" ? config.autoPair : {};
  const hostMachines = Array.isArray(raw.hostMachines)
    ? [...new Set(raw.hostMachines.map((p) => String(p).trim().toLowerCase()).filter((p) => HEX64.test(p)))]
    : [];
  const days = Number(raw.expiresDays);
  const runtimes = Array.isArray(raw.runtimes) ? raw.runtimes.map((r) => String(r).trim().toLowerCase()) : null;
  return {
    enabled: raw.enabled === true,
    hostMachines,
    expiresDays: Number.isInteger(days) && days >= 1 && days <= MAX_DELEGATE_EXPIRES_DAYS ? days : DEFAULT_AUTO_PAIR_DAYS,
    runtimes,
  };
}

function eventId(event) {
  return bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
      ),
    ),
  );
}

/** A's signed pairing request for the challenge B sent. */
export function buildPairRequest({ identity, challenge, machineId, name, access = "sandboxed", now = Date.now() }) {
  return signEvent(identity.key, {
    kind: PAIR_KIND,
    tags: [
      ["challenge", challenge.nonce],
      ["p", challenge.machinePubkey],
      ["machine", machineId],
      ["name", String(name ?? "").slice(0, 100)],
      ["access", access === "host" ? "host" : "sandboxed"],
      identity.authTag,
    ],
    content: "",
    created_at: Math.floor(now / 1000),
  });
}

/**
 * B's check of a pairing request. Returns { machinePubkey, machineId, name,
 * access } or throws with the reason.
 */
export function verifyPairRequest(event, { nonce, selfPubkey, selfMachineId, ownerPubkey, now = Date.now() }) {
  if (
    !event ||
    typeof event !== "object" ||
    event.kind !== PAIR_KIND ||
    !HEX64.test(event.pubkey ?? "") ||
    !HEX64.test(event.id ?? "") ||
    !SIG.test(event.sig ?? "") ||
    !Number.isInteger(event.created_at) ||
    !Array.isArray(event.tags) ||
    event.tags.length > 16 ||
    !event.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string" && v.length <= 1024)) ||
    typeof event.content !== "string"
  )
    throw new Error("Malformed pairing request");
  if (eventId(event) !== event.id) throw new Error("Pairing request id does not match its contents");
  let signed = false;
  try {
    signed = schnorr.verify(hexToBytes(event.sig), hexToBytes(event.id), hexToBytes(event.pubkey));
  } catch {}
  if (!signed) throw new Error("Pairing request signature is invalid");
  if (Math.abs(event.created_at - Math.floor(now / 1000)) > CLOCK_SKEW_S)
    throw new Error("Pairing request is too old or from the future (check both clocks)");
  if (!nonce || tag(event, "challenge")?.[1] !== nonce) throw new Error("Pairing challenge missing, expired or already used");
  if (tag(event, "p")?.[1] !== selfPubkey) throw new Error("Pairing request is for another machine");
  if (event.pubkey === selfPubkey) throw new Error("A machine cannot pair with itself");
  if (!isMachineAttestation(event.pubkey, tag(event, "auth"), ownerPubkey))
    throw new Error("Pairing refused: the request is not from a machine this machine's owner attested");
  const machineId = String(tag(event, "machine")?.[1] ?? "").toLowerCase();
  if (!UUID.test(machineId)) throw new Error("Pairing request has no valid machine id");
  if (machineId === selfMachineId) throw new Error("A machine cannot pair with itself");
  const access = tag(event, "access")?.[1] ?? "sandboxed";
  if (access !== "sandboxed" && access !== "host") throw new Error(`Unknown access "${access}"`);
  const name = String(tag(event, "name")?.[1] ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  return { machinePubkey: event.pubkey, machineId, name: name || machineId.slice(0, 8), access };
}

/** An auto-pair token the owner revoked by hand (not one a re-pair replaced). */
export function pairBlocked(tokens, machinePubkey) {
  return (Array.isArray(tokens) ? tokens : []).some(
    (t) =>
      t?.role === "delegate" &&
      t.pairedMachinePubkey === machinePubkey &&
      t.revokedAt &&
      !t.supersededBy &&
      !t.pairBlockCleared,
  );
}

/**
 * B's side: the two public RPCs. `readConfig` is read on every call, so
 * turning automatic pairing on or off in config.json needs no restart.
 */
export function createPairingService({
  tokenStore,
  machineKey,
  machineId,
  readConfig,
  machineName = () => "",
  routes = async () => [],
  runtimes = async () => [],
  rateLimiter = null,
  onSuperseded = () => {},
  now = () => Date.now(),
  log = console,
}) {
  async function ready() {
    const config = (await readConfig()) ?? {};
    const policy = autoPairPolicy(config);
    if (!policy.enabled)
      throw new Error("Automatic pairing is off on this machine (its owner turns it on with `buzz-host tokens auto-pair on`)");
    const identity = machineIdentity(config, machineKey);
    if (identity.error) throw new Error(`Automatic pairing is unavailable: ${identity.error}`);
    return { config, policy, identity };
  }

  async function challenge(session) {
    const key = session?.remoteAddress || "unknown";
    if (rateLimiter?.isLimited(key)) throw new Error("Too many failed attempts; try again in a minute");
    const { identity } = await ready();
    const nonce = randomBytes(32).toString("hex");
    session.pairChallenge = { nonce, expires: now() + CHALLENGE_TTL_MS };
    return { v: 1, nonce, machineId, machinePubkey: identity.pubkey, ownerAuth: [...identity.authTag] };
  }

  async function request(session, { event } = {}) {
    const key = session?.remoteAddress || "unknown";
    if (rateLimiter?.isLimited(key)) throw new Error("Too many failed attempts; try again in a minute");
    // Single use: the challenge is gone whatever happens next.
    const issued = session?.pairChallenge;
    if (session) session.pairChallenge = null;
    try {
      const { policy, identity } = await ready();
      const nonce = issued && issued.expires > now() ? issued.nonce : null;
      const peer = verifyPairRequest(event, {
        nonce,
        selfPubkey: identity.pubkey,
        selfMachineId: machineId,
        ownerPubkey: identity.ownerPubkey,
        now: now(),
      });
      if (peer.access === "host" && !policy.hostMachines.includes(peer.machinePubkey))
        throw new Error(
          `Host access needs the owner's approval on this machine: \`buzz-host tokens auto-pair allow-host ${peer.machinePubkey}\``,
        );
      if (pairBlocked(await tokenStore.list(), peer.machinePubkey))
        throw new Error(
          `The owner revoked ${peer.name}'s link on this machine; it can pair again after \`buzz-host tokens auto-pair unblock ${peer.machinePubkey}\``,
        );
      const installed = new Set(await Promise.resolve().then(runtimes).catch(() => []));
      const allowedRuntimes = (policy.runtimes ?? DEFAULT_DELEGATE_RUNTIMES).filter((r) => installed.has(r));
      if (!allowedRuntimes.length) throw new Error("This machine has no runtimes to share");
      const { token, record } = await tokenStore.createDelegate({
        label: `auto-pair: ${peer.name}`.slice(0, 80),
        ownerPubkey: identity.ownerPubkey,
        peerMachineId: peer.machineId,
        pairedMachinePubkey: peer.machinePubkey,
        agents: "all",
        allowedRuntimes,
        access: peer.access,
        expiresAt: `${policy.expiresDays}d`,
        now: now(),
      });
      const replaced = await tokenStore.supersedePaired(peer.machinePubkey, record.id);
      if (replaced.length) {
        try {
          onSuperseded(replaced);
        } catch {}
      }
      rateLimiter?.clear(key);
      log.log?.(
        `auto-pair: issued ${record.access} delegate token ${record.id} to ${peer.name} (machine ${peer.machinePubkey.slice(0, 8)}, ${record.expiresAt})` +
          (replaced.length ? `; replaced ${replaced.map((r) => r.id).join(", ")}` : ""),
      );
      const payload = {
        v: 1,
        request: event.id,
        token,
        tokenId: record.id,
        machineId,
        name: machineName(),
        routes: await routes(),
        access: record.access,
        allowedRuntimes: record.allowedRuntimes,
        expiresAt: record.expiresAt,
      };
      const sealed = encrypt(JSON.stringify(payload), getConversationKey(hexToBytes(identity.key), peer.machinePubkey));
      return { v: 1, machinePubkey: identity.pubkey, sealed };
    } catch (error) {
      rateLimiter?.recordFailure(key);
      log.warn?.(`auto-pair refused (remote=${key}): ${error.message}`);
      throw error;
    }
  }

  return { challenge, request };
}

/**
 * A's side over an open connection: `rpc(method, params)` calls B. Checks B
 * is the same owner's machine (and, on renewal, the pinned one), then
 * returns the link fields and the token B sealed for this machine.
 */
export async function requestPairing({ rpc, identity, machineId, name, access = "sandboxed", expectPeerPubkey = null, now = Date.now }) {
  const challenge = await rpc("pair.challenge", {});
  if (!challenge || !HEX64.test(challenge.machinePubkey ?? "") || !HEX64.test(challenge.nonce ?? ""))
    throw new Error("The peer did not answer the pairing challenge");
  if (challenge.machinePubkey === identity.pubkey) throw new Error("That address is this machine");
  if (!isMachineAttestation(challenge.machinePubkey, challenge.ownerAuth, identity.ownerPubkey))
    throw new Error("Pairing refused: the peer is not a machine of this machine's owner");
  if (expectPeerPubkey && challenge.machinePubkey !== expectPeerPubkey)
    throw new Error("The peer's machine key changed; pair again by hand (--replace)");
  const event = buildPairRequest({ identity, challenge, machineId, name, access, now: now() });
  const reply = await rpc("pair.request", { event });
  if (reply?.machinePubkey !== challenge.machinePubkey || typeof reply.sealed !== "string")
    throw new Error("The peer's pairing reply is malformed");
  let payload;
  try {
    payload = JSON.parse(decrypt(reply.sealed, getConversationKey(hexToBytes(identity.key), challenge.machinePubkey)));
  } catch {
    throw new Error("The peer's pairing reply could not be decrypted");
  }
  if (payload?.request !== event.id) throw new Error("The peer's pairing reply is for another request");
  if (!DELEGATE_TOKEN.test(payload.token ?? "")) throw new Error("The peer returned no delegate token");
  const peerMachineId = String(payload.machineId ?? "").toLowerCase();
  if (!UUID.test(peerMachineId)) throw new Error("The peer returned no machine id");
  const routes = validateRoutes(payload.routes);
  return {
    machineId: peerMachineId,
    name: String(payload.name ?? "").trim().slice(0, 100) || peerMachineId.slice(0, 8),
    routes,
    irohNodeId: routes.find((r) => r.type === "iroh")?.nodeId ?? null,
    token: payload.token,
    autoPair: {
      peerMachinePubkey: challenge.machinePubkey,
      tokenId: String(payload.tokenId ?? ""),
      access: payload.access === "host" ? "host" : "sandboxed",
      allowedRuntimes: Array.isArray(payload.allowedRuntimes) ? payload.allowedRuntimes.map(String) : [],
      expiresAt: String(payload.expiresAt ?? ""),
      pairedAt: new Date(now()).toISOString(),
    },
  };
}

/**
 * Pair this machine (A) with the peer at `url`, or renew the link `link`
 * names, and save the result in the link store. `manager` is a link manager
 * (links.mjs). A link made by hand for the same machine is only replaced
 * with `replace: true`.
 */
export async function pairAndSave({ manager, identity, machineId, name, url, link: selector, access, replace = false, linkName }) {
  if (identity?.error) throw new Error(`Automatic pairing is unavailable: ${identity.error}`);
  let existing = null;
  let routes;
  if (selector) {
    existing = await manager.store.getRaw(selector);
    if (!existing) throw new Error(`Link "${selector}" not found`);
    if (!existing.autoPair && !replace)
      throw new Error(`${existing.name} was linked by hand; pass --replace to switch it to automatic pairing`);
    routes = existing.routes;
  } else {
    if (!url) throw new Error("A peer URL (wss://…) or a link to renew is required");
    routes = validateRoutes([{ type: "wss", url }]);
  }
  const wantAccess = access ?? existing?.autoPair?.access ?? "sandboxed";
  const result = await manager.withPeer(
    { routes, irohNodeId: existing?.irohNodeId ?? null, name: existing?.name ?? url },
    (rpc) =>
      requestPairing({
        rpc,
        identity,
        machineId,
        name,
        access: wantAccess,
        expectPeerPubkey: existing?.autoPair?.peerMachinePubkey ?? null,
      }),
  );
  if (result.machineId === machineId) throw new Error("That address is this machine");
  const current = existing ?? (await manager.store.getRaw(result.machineId));
  if (current && current.machineId !== result.machineId)
    throw new Error(`${current.name} answered as another machine (${result.machineId}); pair again by hand`);
  if (current && !current.autoPair && !replace)
    throw new Error(
      `A link for ${current.name} (${current.id}) was made by hand; pass --replace to replace its token with an automatic one`,
    );
  if (current?.autoPair && current.autoPair.peerMachinePubkey !== result.autoPair.peerMachinePubkey && !replace)
    throw new Error(`${current.name}'s machine key changed; pass --replace to accept the new one`);
  if (current) {
    const { link } = await manager.update({
      linkId: current.id,
      token: result.token,
      routes: result.routes,
      irohNodeId: result.irohNodeId,
      autoPair: result.autoPair,
      ...(linkName ? { name: linkName } : {}),
    });
    return { link, renewed: true };
  }
  const { link } = await manager.add({ ...result, ...(linkName ? { name: linkName } : {}) });
  return { link, renewed: false };
}

/** Auto-paired links that should renew now: under RENEW_BEFORE_MS left, still live. */
export function linksDueForRenewal(links, now = Date.now()) {
  return (Array.isArray(links) ? links : []).filter((l) => {
    if (!l?.autoPair || l.status === "revoked" || l.status === "identity_mismatch") return false;
    const expires = Date.parse(l.autoPair.expiresAt);
    return !Number.isFinite(expires) || expires - now < RENEW_BEFORE_MS;
  });
}
