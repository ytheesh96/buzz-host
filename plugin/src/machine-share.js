// Sharing a machine: who may run their own sandboxed agents on it.
//
// Buzz draws the Machines page and its Share dialog (people search, limits,
// the people list) and calls the Self-hosted type's `machineSharing` to read
// and change it, the same split as an agent's `shareAccess` (share.js). Here
// each person is a buzz-host guest token on that machine: `tokens.create`
// (sandboxed only; the server refuses host access and admin), `tokens.update`
// for limits, `tokens.revoke` to remove. An invite to a Buzz member is sent as
// a 1:1 DM with the `buzz-host-invite` fence (invite-send.js); the recipient's
// Self-hosted Agents shows Accept & Connect (invite.js).
//
// Only guest tokens are people. Admin tokens (the owner's own devices) and
// delegate tokens (machine links such as "from omarchy") are not shares and
// never appear here.

import { formatInviteMessage, sendInviteDm } from "./invite-send.js";

const DEFAULT_LIMITS = Object.freeze({ maxAgents: 2, maxConcurrency: 2, allowSandboxDesktop: true });
const RELAY_DISCONNECTED = { status: "disconnected" };

/** The limits Buzz shows and edits for a guest token. */
export function shareLimits(t) {
  return {
    maxAgents: Number(t?.maxAgents) || DEFAULT_LIMITS.maxAgents,
    maxConcurrency: Number(t?.maxConcurrency) || DEFAULT_LIMITS.maxConcurrency,
    allowedRuntimes: Array.isArray(t?.allowedRuntimes) ? [...t.allowedRuntimes] : [],
    allowSandboxDesktop: t?.allowSandboxDesktop !== false,
  };
}

/**
 * Where a guest token stands: "link" (a copied invite link no one has used),
 * "pending" (sent to someone who hasn't connected yet) or "active".
 */
export function shareState(t) {
  if ((t?.agentCount ?? 0) > 0 || t?.lastUsedAt) return "active";
  return t?.ownerPubkey ? "pending" : "link";
}

/** The people a machine is shared with: live guest tokens only. */
export function machineShares(tokens) {
  return (Array.isArray(tokens) ? tokens : [])
    .filter((t) => t && t.role === "guest" && !t.revokedAt)
    .map((t) => ({
      id: t.id,
      pubkey: t.ownerPubkey || null,
      label: t.label,
      state: shareState(t),
      agentCount: t.agentCount ?? 0,
      limits: shareLimits(t),
    }));
}

/** tokens.create / tokens.update params from Buzz's limits (never host access). */
export function limitParams(limits = {}) {
  const out = {};
  if (limits.maxAgents !== undefined) out.maxAgents = Number(limits.maxAgents);
  if (limits.maxConcurrency !== undefined) out.maxConcurrency = Number(limits.maxConcurrency);
  if (Array.isArray(limits.allowedRuntimes) && limits.allowedRuntimes.length)
    out.allowedRuntimes = [...limits.allowedRuntimes];
  if (limits.allowSandboxDesktop !== undefined) out.allowSandboxDesktop = limits.allowSandboxDesktop !== false;
  return out;
}

const HEX64 = /^[0-9a-f]{64}$/;
const cleanKey = (k) => {
  const key = String(k ?? "").trim().toLowerCase();
  return HEX64.test(key) ? key : undefined;
};

/** The Self-hosted type's `machineSharing`. `machine` is Buzz's machine record (its `id`). */
export function createMachineSharing({ client, relay, timeoutMs = 20000 }) {
  const session = () => {
    const snap = relay?.snapshot?.() ?? RELAY_DISCONNECTED;
    return snap?.status === "ready" ? snap.session : undefined;
  };
  const on = (machine, signal) => ({ machineId: machine.id, ...(signal ? { signal } : {}), timeoutMs });

  async function hello(machine, signal) {
    return client.call("hello", {}, on(machine, signal));
  }

  return {
    /**
     * The machine's sharing state. For an admin: `people` (see machineShares),
     * `runtimes` it can offer, and whether invites can reach it from outside
     * (`invitable`: a public guest URL is configured). For a guest: only
     * `sharedBy`, the pubkey of whoever invited them, when the server knows it.
     */
    async read(machine, signal) {
      const info = await hello(machine, signal);
      const runtimes = (Array.isArray(info?.runtimes) ? info.runtimes : [])
        .filter((r) => r?.available !== false)
        .map((r) => ({ id: r.id, title: r.title || r.id }));
      if (info?.role !== "admin") {
        return { role: "guest", sharedBy: cleanKey(info?.sharedBy) ?? null, people: [], runtimes };
      }
      const listed = await client.call("tokens.list", {}, on(machine, signal));
      return {
        role: "admin",
        people: machineShares(listed?.tokens),
        runtimes,
        invitable: Boolean(info.publicGuestUrl),
      };
    },

    /**
     * Invite a Buzz member: a guest token bound to their pubkey, sent to them
     * as a DM. A failed DM keeps the invite and returns `dmError` with the
     * link to copy instead (the secret is shown only this once).
     */
    async invite(machine, { pubkey, name, limits, invitedBy }, signal) {
      const recipient = cleanKey(pubkey);
      if (!recipient) throw new Error("Choose a community member to invite.");
      const info = await hello(machine, signal);
      if (!info?.publicGuestUrl) {
        throw new Error("This machine has no public guest address (publicGuestUrl), so friends can't reach it yet.");
      }
      const created = await client.call(
        "tokens.create",
        {
          label: String(name || recipient.slice(0, 8)).slice(0, 80),
          ownerPubkey: recipient,
          ...(cleanKey(invitedBy) ? { invitedBy: cleanKey(invitedBy) } : {}),
          ...limitParams({ ...DEFAULT_LIMITS, ...limits }),
        },
        on(machine, signal),
      );
      try {
        const message = formatInviteMessage({
          url: info.publicGuestUrl,
          token: created.token,
          label: created.record?.label,
          ownerPubkey: recipient,
        });
        await sendInviteDm(session(), recipient, message, signal);
        return { id: created.record?.id, sent: true };
      } catch (error) {
        return {
          id: created.record?.id,
          sent: false,
          inviteUrl: created.inviteUrl || "",
          dmError: `The invite was created, but sending it failed (${String(error?.message ?? error)}). Copy the link to send it yourself.`,
        };
      }
    },

    /** A one-person invite link to send another way. Whoever connects first owns it. */
    async createLink(machine, { label = "Invite link", limits, invitedBy } = {}, signal) {
      const created = await client.call(
        "tokens.create",
        {
          label: String(label).slice(0, 80) || "Invite link",
          ...(cleanKey(invitedBy) ? { invitedBy: cleanKey(invitedBy) } : {}),
          ...limitParams({ ...DEFAULT_LIMITS, ...limits }),
        },
        on(machine, signal),
      );
      if (!created?.inviteUrl) {
        throw new Error("This machine has no public guest address (publicGuestUrl), so there is no link to copy.");
      }
      return { id: created.record?.id, inviteUrl: created.inviteUrl };
    },

    async update(machine, id, limits, signal) {
      await client.call("tokens.update", { id, ...limitParams(limits) }, on(machine, signal));
    },

    /** Remove someone: revoke their token (their connections close, their desktops stop). */
    async remove(machine, id, signal) {
      await client.call("tokens.revoke", { id }, on(machine, signal));
    },
  };
}
