// Share access for self-hosted agents: whom the agent answers.
//
// Buzz draws the Share access dialog (the share button right of an agent
// profile's "..." menu, laid out like a chat's Share access) and calls the
// type's `shareAccess` to read and write the choice. Here that choice is
// buzz-host's respondTo (+ respondToAllowlist), saved with `settings.set` into
// the agent's meta.json on its server; that save also asks agent-records.js to
// republish the owner's kind:30177 record so the people it is shared with see
// the agent in their Buzz.
//
// Buzz's General access "Private" with people added is `allowlist`, with no
// one added `owner-only`; "Community" is `anyone`.
//
// Not Buzz's Marketplace share, which publishes an agent's definition
// (instructions, settings) for others to copy. This shares the running agent
// itself and changes nobody's copy.

import { HOST_SHARED_NOTE } from "./config.js";

const HEX64 = /^[0-9a-f]{64}$/;

export const HOST_NOTE = HOST_SHARED_NOTE;
export const SAVE_NOTE = "Saving restarts the agent.";

/** The settings.set params for a picked mode and people (owner and agent left out). */
export function shareParams(pubkey, respondTo, picked, { owner = "", agent = "", previous = "" } = {}) {
  const drop = new Set([String(owner).toLowerCase(), String(agent).toLowerCase()]);
  const list = respondTo === "allowlist" ? [...new Set(picked.map((pk) => String(pk).toLowerCase()))].filter((pk) => HEX64.test(pk) && !drop.has(pk)) : [];
  // An allowlist of no one is owner-only (buzz-acp always admits the owner), or stays
  // owner-agents ("Me and my agents"), which this dialog has no word for.
  if (respondTo === "allowlist" && !list.length) return { pubkey, respondTo: previous === "owner-agents" ? "owner-agents" : "owner-only", respondToAllowlist: [] };
  return { pubkey, respondTo, respondToAllowlist: list };
}

/** Buzz's view of saved settings: `access` and `people` as its dialog shows them. */
export function accessFromSettings(s) {
  const respondTo = s?.respondTo || "owner-only";
  return {
    access: respondTo === "anyone" ? "anyone" : "people",
    people:
      respondTo === "allowlist" && Array.isArray(s?.respondToAllowlist)
        ? s.respondToAllowlist.map((k) => String(k).toLowerCase())
        : [],
    ...(String(s?.runner || "host") === "host" ? { notice: HOST_NOTE } : {}),
  };
}

/**
 * The type's `shareAccess`: read and write through buzz-host settings.
 * `onShared(listener)` reports each save's settings.set params, so an open
 * Settings tab can follow; it returns the unsubscribe.
 */
export function createShareAccess({ client }) {
  const listeners = new Set();
  const onShared = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const shareAccess = {
    saveNote: SAVE_NOTE,
    async read(agent, signal) {
      return accessFromSettings(await client.call("settings.get", { pubkey: agent.pubkey }, { signal }));
    },
    async write(agent, next) {
      const respondTo = next.access === "anyone" ? "anyone" : "allowlist";
      const previous = respondTo === "allowlist" && !(next.people ?? []).length
        ? (await client.call("settings.get", { pubkey: agent.pubkey }).catch(() => null))?.respondTo ?? ""
        : "";
      const params = shareParams(agent.pubkey, respondTo, next.people ?? [], { owner: agent.owner, agent: agent.pubkey, previous });
      await client.call("settings.set", params);
      for (const listener of listeners) listener(params);
    },
  };
  return { shareAccess, onShared };
}
