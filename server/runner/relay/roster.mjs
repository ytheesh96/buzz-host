// Community admins for the "admins" respond-to mode: the agent answers its
// owner plus every pubkey whose role on the agent's relay is "owner" or
// "admin" (plain "member"s are not admitted).
//
// Source: the relay's NIP-43 membership snapshot, kind:13534. Buzz relays
// write it themselves on every membership change (`buzz-admin add-member`,
// `remove-member`, role changes from Buzz's Members settings, invites) and
// push it to live subscribers; clients cannot publish this kind (the relay
// rejects it as relay-only), so whatever the relay serves is its own roster.
// Each member is a tag `["member", <pubkey>, <role>]`; Buzz desktop's
// relayMembersFromEvent also reads `["p", <pubkey>, <relay>, <role>]`.
//
// Fail closed: with no roster read yet, or none read for `staleMs`, the admin
// list is empty and only the owner gets through.

export const KIND_MEMBERSHIP_LIST = 13534;
const ADMIN_ROLES = new Set(["owner", "admin"]);
const HEX64 = /^[0-9a-f]{64}$/;
export const ROSTER_INTERVAL_MS = 60_000;
export const ROSTER_STALE_MS = 10 * 60_000;
const QUERY_TIMEOUT_MS = 10_000;

/** Sorted, unique pubkeys holding an owner/admin role in a kind:13534 roster. */
export function rosterAdmins(event) {
  if (!event || Number(event.kind) !== KIND_MEMBERSHIP_LIST || !Array.isArray(event.tags)) return [];
  const roles = new Map();
  for (const tag of event.tags) {
    if (!Array.isArray(tag)) continue;
    const [name, rawPubkey] = tag;
    if (name !== "member" && name !== "p") continue;
    const pubkey = String(rawPubkey ?? "").trim().toLowerCase();
    if (!HEX64.test(pubkey) || roles.has(pubkey)) continue;
    roles.set(pubkey, String((name === "member" ? tag[2] : tag[3]) ?? "member").trim().toLowerCase());
  }
  return [...roles].filter(([, role]) => ADMIN_ROLES.has(role)).map(([pubkey]) => pubkey).sort();
}

/** The newest kind:13534 roster in `events`, or null. */
export function newestRoster(events) {
  let best = null;
  for (const event of events ?? []) {
    if (Number(event?.kind) !== KIND_MEMBERSHIP_LIST) continue;
    if (!best || Number(event.created_at) > Number(best.created_at)) best = event;
  }
  return best;
}

/** The env buzz-acp needs to admit the owner plus `admins` (it knows no
 *  "admins" mode: it gets an allowlist, owner implied). Owner-only when the
 *  list is empty, since buzz-acp refuses an empty allowlist. */
export function adminsAcpEnv(admins, ownerPubkey = "") {
  const owner = String(ownerPubkey ?? "").toLowerCase();
  const list = [...new Set((admins ?? []).map((p) => String(p).toLowerCase()))].filter((p) => HEX64.test(p) && p !== owner).sort();
  return list.length
    ? { BUZZ_ACP_RESPOND_TO: "allowlist", BUZZ_ACP_RESPOND_TO_ALLOWLIST: list.join(",") }
    : { BUZZ_ACP_RESPOND_TO: "owner-only", BUZZ_ACP_RESPOND_TO_ALLOWLIST: "" };
}

/**
 * The live admin list of one relay, read through `relay` (a RelayClient, or
 * anything with `query(filter, timeoutMs)`). `refresh()` reads the roster
 * now; `start()` reads it and then every `intervalMs`; `handleEvent(event)`
 * takes a roster pushed by a subscription. `onChange(admins)` fires when the
 * effective list changes after start (not for the first read, nor for calls
 * to `refresh()` made by the owner of this object).
 */
export function createAdminRoster({
  relay,
  intervalMs = ROSTER_INTERVAL_MS,
  staleMs = ROSTER_STALE_MS,
  now = Date.now,
  onChange = () => {},
  log = console,
  label = "",
} = {}) {
  let list = [];
  let createdAt = -1;
  let lastOk = 0;
  let timer = null;
  let reported = null;
  const prefix = label ? `${label}: ` : "";

  const fresh = () => lastOk > 0 && now() - lastOk <= staleMs;
  const admins = () => (fresh() ? [...list] : []);

  function apply(event) {
    if (!event || Number(event.kind) !== KIND_MEMBERSHIP_LIST) return false;
    lastOk = now();
    if (Number(event.created_at) < createdAt) return false;
    createdAt = Number(event.created_at);
    list = rosterAdmins(event);
    return true;
  }

  async function read() {
    try {
      const event = newestRoster(await relay.query({ kinds: [KIND_MEMBERSHIP_LIST], limit: 1 }, QUERY_TIMEOUT_MS));
      if (!event) throw new Error("relay has no kind:13534 membership roster");
      apply(event);
    } catch (error) {
      log.warn?.(`${prefix}community roster unreadable (${error.message}); ${fresh() ? "keeping the last roster" : "admitting only the owner"}`);
    }
    return admins();
  }

  function notify() {
    const current = admins();
    const key = current.join(",");
    if (reported === null) {
      reported = key;
      return;
    }
    if (key === reported) return;
    reported = key;
    try {
      onChange(current);
    } catch (error) {
      log.warn?.(`${prefix}roster change handler: ${error.message}`);
    }
  }

  return {
    admins,
    /** Read the roster now; returns the effective admin list. Does not fire onChange. */
    async refresh() {
      const current = await read();
      reported = current.join(",");
      return current;
    },
    /** A roster pushed by a subscription. */
    handleEvent(event) {
      if (apply(event)) notify();
    },
    async start() {
      if (timer) return admins();
      const current = await read();
      if (reported === null) reported = current.join(",");
      else notify();
      timer = setInterval(() => {
        void read().then(notify);
      }, intervalMs);
      timer.unref?.();
      return current;
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
