// Same-owner "sibling" agents, as buzz-acp's author gate admits them
// (block/buzz crates/buzz-acp/src/lib.rs is_owner_or_sibling /
// check_sibling_via_profile): an author whose kind:0 profile carries a NIP-OA
// `["auth", <owner>, "", <sig>]` tag that our owner signed for that author.
// Verified here (never trust the relay), cached per process (attestations are
// immutable), fail-closed on any error or timeout.
import { hexToBytes, schnorr, sha256 } from "../../noble.mjs";

const HEX64 = /^[0-9a-f]{64}$/i;
const SIG = /^[0-9a-f]{128}$/i;
const LOOKUP_TIMEOUT_MS = 2_000;
const CACHE_CAP = 256;

/** True when `tag` is our owner's unconditional NIP-OA attestation of `author`. */
export function ownerAttests(author, tag, ownerPubkey) {
  if (!Array.isArray(tag) || tag.length !== 4 || tag[0] !== "auth" || tag[2] !== "") return false;
  if (!HEX64.test(String(tag[1])) || String(tag[1]).toLowerCase() !== String(ownerPubkey).toLowerCase() || !SIG.test(String(tag[3]))) return false;
  try {
    const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${author.toLowerCase()}:`));
    return schnorr.verify(hexToBytes(tag[3]), digest, hexToBytes(tag[1]));
  } catch {
    return false;
  }
}

export function createSiblingResolver({ relay, ownerPubkey, timeoutMs = LOOKUP_TIMEOUT_MS, log = console } = {}) {
  const cache = new Map();
  return async function isOwnerSibling(author) {
    const key = String(author ?? "").toLowerCase();
    if (!HEX64.test(key) || !HEX64.test(String(ownerPubkey ?? "")) || typeof relay?.query !== "function") return false;
    if (cache.has(key)) return cache.get(key);
    let sibling = false;
    try {
      const [profile] = await relay.query({ kinds: [0], authors: [key], limit: 1 }, timeoutMs);
      sibling = Boolean(profile && String(profile.pubkey).toLowerCase() === key && (profile.tags ?? []).some((tag) => ownerAttests(key, tag, ownerPubkey)));
    } catch (error) {
      log.debug?.(`sibling lookup for ${key.slice(0, 8)} failed: ${error?.message || error}`);
      return false; // not cached: a later event retries
    }
    if (cache.size >= CACHE_CAP) cache.clear();
    cache.set(key, sibling);
    return sibling;
  };
}
