// Community admins for respondTo "admins": the relay's kind:13534 roster,
// buzz-acp's env for it, the live roster (fail closed), the native runner's
// mode, and its admission through the runner.
import test from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import {
  KIND_MEMBERSHIP_LIST,
  adminsAcpEnv,
  createAdminRoster,
  newestRoster,
  rosterAdmins,
} from "./relay/roster.mjs";

const OWNER = "b".repeat(64);
const ADMIN = "c".repeat(64);
const MEMBER = "d".repeat(64);
const ADMIN2 = "e".repeat(64);
const RELAY = "f".repeat(64);

const roster = (members, created_at = 1_800_000_000) => ({
  id: "1".repeat(64),
  pubkey: RELAY,
  kind: KIND_MEMBERSHIP_LIST,
  created_at,
  content: "",
  tags: [["-"], ...members],
});

test("rosterAdmins keeps owner/admin roles only, as Buzz desktop reads the roster", () => {
  const event = roster([
    ["member", OWNER, "owner"],
    ["member", ADMIN.toUpperCase(), "admin"],
    ["member", MEMBER, "member"],
    ["member", "not-a-pubkey", "admin"],
    ["member", ADMIN2],
    ["p", ADMIN2, "wss://relay", "admin"],
  ]);
  // ADMIN2's first tag has no role (a member); duplicates keep the first, like relayMembersFromEvent.
  assert.deepEqual(rosterAdmins(event), [OWNER, ADMIN]);
  assert.deepEqual(rosterAdmins(roster([["p", ADMIN2, "", "admin"]])), [ADMIN2]);
  assert.deepEqual(rosterAdmins({ ...event, kind: 39002 }), [], "only kind:13534 counts");
  assert.deepEqual(rosterAdmins(null), []);
  assert.equal(newestRoster([roster([], 5), roster([], 9), { kind: 1, created_at: 99 }]).created_at, 9);
  assert.equal(newestRoster([]), null);
});

test("adminsAcpEnv gives buzz-acp an allowlist without the owner, or owner-only with none", () => {
  assert.deepEqual(adminsAcpEnv([ADMIN2, OWNER, ADMIN, ADMIN], OWNER), {
    BUZZ_ACP_RESPOND_TO: "allowlist",
    BUZZ_ACP_RESPOND_TO_ALLOWLIST: `${ADMIN},${ADMIN2}`,
  });
  assert.deepEqual(adminsAcpEnv([OWNER], OWNER), { BUZZ_ACP_RESPOND_TO: "owner-only", BUZZ_ACP_RESPOND_TO_ALLOWLIST: "" });
  assert.deepEqual(adminsAcpEnv([], OWNER), { BUZZ_ACP_RESPOND_TO: "owner-only", BUZZ_ACP_RESPOND_TO_ALLOWLIST: "" });
});

function fakeRelay(responses) {
  const calls = [];
  return {
    calls,
    async query(filter) {
      calls.push(filter);
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const quiet = { warn() {} };

test("admin roster: reads the relay, fails closed, keeps the last roster only while fresh", async () => {
  let clock = 1_000_000;
  const relay = fakeRelay([new Error("offline")]);
  const changes = [];
  const r = createAdminRoster({ relay, now: () => clock, staleMs: 60_000, log: quiet, onChange: (a) => changes.push(a) });
  assert.deepEqual(await r.refresh(), [], "unreadable roster: the owner only");
  assert.deepEqual(relay.calls[0], { kinds: [KIND_MEMBERSHIP_LIST], limit: 1 });

  relay.query = async () => [roster([["member", OWNER, "owner"], ["member", ADMIN, "admin"], ["member", MEMBER, "member"]])];
  assert.deepEqual(await r.refresh(), [OWNER, ADMIN]);

  // A transient failure keeps the last roster while it is fresh...
  relay.query = async () => { throw new Error("timeout"); };
  clock += 30_000;
  assert.deepEqual(await r.refresh(), [OWNER, ADMIN]);
  // ...and drops to the owner only once it is stale.
  clock += 31_000;
  assert.deepEqual(r.admins(), []);

  // An empty answer (no roster on this relay) also admits only the owner.
  const none = createAdminRoster({ relay: fakeRelay([[]]), log: quiet });
  assert.deepEqual(await none.refresh(), []);
  assert.deepEqual(changes, [], "refresh() itself never fires onChange");
});

test("admin roster: pushed rosters fire onChange on a real change only, and older rosters are ignored", async () => {
  const relay = fakeRelay([[roster([["member", OWNER, "owner"], ["member", ADMIN, "admin"]], 100)]]);
  const changes = [];
  const r = createAdminRoster({ relay, intervalMs: 3_600_000, log: quiet, onChange: (a) => changes.push(a) });
  assert.deepEqual(await r.start(), [OWNER, ADMIN]);
  // Same admins, a member added: no change.
  r.handleEvent(roster([["member", OWNER, "owner"], ["member", ADMIN, "admin"], ["member", MEMBER, "member"]], 101));
  assert.deepEqual(changes, []);
  // Demoted to member: a change.
  r.handleEvent(roster([["member", OWNER, "owner"], ["member", ADMIN, "member"]], 102));
  assert.deepEqual(changes, [[OWNER]]);
  // A stale (older) roster does not undo it.
  r.handleEvent(roster([["member", OWNER, "owner"], ["member", ADMIN, "admin"]], 101));
  assert.deepEqual(r.admins(), [OWNER]);
  // Promoted: a change.
  r.handleEvent(roster([["member", OWNER, "owner"], ["member", ADMIN2, "admin"]], 103));
  assert.deepEqual(changes, [[OWNER], [OWNER, ADMIN2]]);
  r.handleEvent({ kind: 1, created_at: 200, tags: [] });
  assert.equal(changes.length, 2);
  r.stop();
});

test("runner config: admins from BUZZ_HOST_RESPOND_TO; the host cap fails closed to owner-only", () => {
  assert.equal(loadConfig({}).respondTo, "owner-only");
  assert.equal(loadConfig({ BUZZ_HOST_RESPOND_TO: "admins", BUZZ_ACP_RESPOND_TO: "owner-only", BUZZ_ACP_ALLOWED_RESPOND_TO: "owner-only" }).respondTo, "admins");
  assert.equal(loadConfig({ BUZZ_ACP_RESPOND_TO: "anyone", BUZZ_ACP_ALLOWED_RESPOND_TO: "owner-only" }).respondTo, "owner-only");
  assert.equal(loadConfig({ BUZZ_ACP_RESPOND_TO: "allowlist", BUZZ_ACP_ALLOWED_RESPOND_TO: "owner-only" }).respondTo, "owner-only");
  assert.equal(loadConfig({ BUZZ_ACP_RESPOND_TO: "anyone" }).respondTo, "anyone", "sandboxed agents have no cap");
  assert.equal(loadConfig({ BUZZ_ACP_RESPOND_TO: "allowlist", BUZZ_ACP_ALLOWED_RESPOND_TO: "owner-only,allowlist" }).respondTo, "allowlist");
});
