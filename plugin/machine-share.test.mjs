// node --test plugin/
// Sharing a machine (Buzz's Machines page Share dialog): guest tokens as people.
import { test } from "node:test";
import assert from "node:assert/strict";

import { createMachineSharing, machineShares } from "./src/machine-share.js";

const OWNER = "a".repeat(64);
const ANU = "1".repeat(64);
const MACHINE = { id: "m1" };

test("people are live guest tokens only; admin, delegate and revoked tokens are not shares", () => {
  const people = machineShares([
    { id: "a", role: "admin", label: "My laptop" },
    { id: "d", role: "delegate", label: "from omarchy" },
    { id: "r", role: "guest", label: "Old", ownerPubkey: ANU, revokedAt: "2026-12-01T00:00:00Z" },
    { id: "p", role: "guest", label: "Anu", ownerPubkey: ANU, maxAgents: 3 },
    { id: "u", role: "guest", label: "Bea", ownerPubkey: ANU, agentCount: 1, maxConcurrency: 4 },
    { id: "l", role: "guest", label: "Invite link" },
  ]);
  assert.deepEqual(
    people.map((p) => [p.id, p.state, p.label, p.agentCount]),
    [
      ["p", "pending", "Anu", 0],
      ["u", "active", "Bea", 1],
      ["l", "link", "Invite link", 0],
    ],
  );
  assert.equal(people[0].limits.maxAgents, 3);
  assert.equal(people[1].limits.maxConcurrency, 4);
});

function stubClient({ role = "admin", publicGuestUrl = "https://h.example/_buzz-host" } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "hello") return { role, publicGuestUrl, sharedBy: OWNER, runtimes: [{ id: "claude", title: "Claude" }] };
      if (method === "tokens.list") return { tokens: [] };
      if (method === "tokens.create") return { token: "bht_x", record: { id: "t1", label: params.label }, inviteUrl: "https://h/#x" };
      return {};
    },
  };
}

test("invites and limit changes never ask for host access or a role, and record the inviter", async () => {
  const client = stubClient();
  const sharing = createMachineSharing({ client, relay: { snapshot: () => ({ status: "disconnected" }) } });
  const result = await sharing.invite(MACHINE, {
    pubkey: ANU,
    name: "Anu",
    invitedBy: OWNER,
    limits: { maxAgents: 1, allowHostDesktop: true, role: "admin" },
  });
  // The relay is down, so the DM fails but the invite stays, with its link to copy.
  assert.equal(result.sent, false);
  assert.equal(result.inviteUrl, "https://h/#x");
  await sharing.update(MACHINE, "t1", { maxConcurrency: 2, allowHostDesktop: true });
  const writes = client.calls.filter((c) => c.method.startsWith("tokens."));
  assert.deepEqual(writes[0].params, {
    label: "Anu",
    ownerPubkey: ANU,
    invitedBy: OWNER,
    maxAgents: 1,
    maxConcurrency: 2,
    allowSandboxDesktop: true,
  });
  assert.deepEqual(writes[1].params, { id: "t1", maxConcurrency: 2 });
});

test("a guest reads only who shared the machine", async () => {
  const client = stubClient({ role: "guest" });
  const state = await createMachineSharing({ client }).read(MACHINE);
  assert.deepEqual([state.role, state.sharedBy, state.people], ["guest", OWNER, []]);
  assert.ok(!client.calls.some((c) => c.method === "tokens.list"));
});
