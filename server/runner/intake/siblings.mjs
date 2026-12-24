// Same-owner "sibling" agents, as buzz-acp's author gate admits them
// (block/buzz crates/buzz-acp/src/lib.rs is_owner_or_sibling /
// check_sibling_via_profile): an author whose kind:0 profile carries a NIP-OA
// `["auth", <owner>, "", <sig>]` tag that our owner signed for that author.
// Verified here (never trust the relay) and fail-closed. Only a definitive
// answer is cached (a profile that exists: attested or not). No profile, a
// relay error or a timeout is indeterminate: answered `false` and retried
// later, with per-author exponential backoff (5s doubling to 60s, as buzz-acp)
// so a chatty sender during an outage doesn't cost a relay query per event.
import { hexToBytes, schnorr, sha256 } from "../../noble.mjs";

const HEX64 = /^[0-9a-f]{64}$/i;
const SIG = /^[0-9a-f]{128}$/i;
const LOOKUP_TIMEOUT_MS = 2_000;
const CACHE_CAP = 256;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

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

/** Bounded insert: refreshes `key`'s position and evicts the oldest entry when full. */
function remember(map, key, value, cap) {
  map.delete(key);
  if (map.size >= cap) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function createSiblingResolver({ relay, ownerPubkey, timeoutMs = LOOKUP_TIMEOUT_MS, log = console, now = Date.now, cacheCap = CACHE_CAP } = {}) {
  const verdicts = new Map(); // author -> definitive boolean
  const backoff = new Map(); // author -> { failures, retryAtMs } after an indeterminate lookup
  const pending = new Map(); // author -> in-flight lookup, shared by concurrent events
  const unread = new Set(); // authors whose last lookup got no answer

  async function lookup(key) {
    let events;
    try {
      events = await relay.query({ kinds: [0], authors: [key], limit: 1 }, timeoutMs);
    } catch (error) {
      return { indeterminate: `lookup failed: ${error?.message || error}`, unread: true };
    }
    const profile = (Array.isArray(events) ? events : []).find((event) => event && Number(event.kind) === 0 && String(event.pubkey).toLowerCase() === key);
    if (!profile) return { indeterminate: "no profile found" };
    return { sibling: (profile.tags ?? []).some((tag) => ownerAttests(key, tag, ownerPubkey)) };
  }

  async function isOwnerSibling(author) {
    const key = String(author ?? "").toLowerCase();
    if (!HEX64.test(key) || !HEX64.test(String(ownerPubkey ?? "")) || typeof relay?.query !== "function") return false;
    if (verdicts.has(key)) return verdicts.get(key);
    const retry = backoff.get(key);
    if (retry && now() < retry.retryAtMs) return false;
    if (pending.has(key)) return pending.get(key);
    const run = lookup(key).then((outcome) => {
      if (outcome.indeterminate) {
        if (unread.size >= cacheCap) unread.clear();
        if (outcome.unread) unread.add(key); else unread.delete(key);
        const failures = (backoff.get(key)?.failures ?? 0) + 1;
        const delayMs = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
        remember(backoff, key, { failures, retryAtMs: now() + delayMs }, cacheCap);
        log.debug?.(`sibling lookup for ${key.slice(0, 8)}: ${outcome.indeterminate}; retry in ${delayMs / 1000}s`);
        return false;
      }
      backoff.delete(key);
      unread.delete(key);
      remember(verdicts, key, outcome.sibling, cacheCap);
      return outcome.sibling;
    }).finally(() => pending.delete(key));
    pending.set(key, run);
    return run;
  }
  /** The same, asked now whatever the backoff says; null: the relay didn't answer. One without a profile is a person. */
  isOwnerSibling.known = async (author) => {
    const key = String(author ?? "").toLowerCase();
    if (unread.has(key)) backoff.delete(key);
    const sibling = await isOwnerSibling(key);
    return !sibling && unread.has(key) ? null : sibling;
  };
  return isOwnerSibling;
}
