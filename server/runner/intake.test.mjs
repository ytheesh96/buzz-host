import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { classify } from "./intake/admission.mjs";
import { createSiblingResolver, ownerAttests } from "./intake/siblings.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "../noble.mjs";
import { consumeFreshMarker, scopeFor, threadRoot, isValidConversation } from "./intake/scope.mjs";
import { EventQueue } from "./intake/queue.mjs";
import { ChannelDirectory } from "./relay/channels.mjs";
import { bech32Npub } from "./prompt/format.mjs";

const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const GUEST = "9".repeat(64);
const STRANGER = "e".repeat(64);
const CHANNEL = "11111111-1111-4111-8111-111111111111";
const ROOT = "c".repeat(64);

function ev(overrides = {}) {
  return {
    id: "d".repeat(64),
    pubkey: OWNER,
    kind: 9,
    created_at: 1_700_000_000,
    content: "hello",
    tags: [["h", CHANNEL], ["p", AGENT]],
    ...overrides,
  };
}

test("admission matrix: owner-only, allowlist, anyone, self, edits, mentions, DM, Solo, wake/steer", () => {
  const base = { agentPubkey: AGENT, agentNpub: bech32Npub(AGENT), ownerPubkey: OWNER, respondTo: "owner-only" };
  assert.equal(classify(ev(), base).type, "answer");
  assert.equal(classify(ev({ pubkey: AGENT }), base).reason, "self");
  assert.equal(classify(ev({ pubkey: STRANGER }), base).reason, "owner-only");
  assert.equal(classify({ id: "bad", pubkey: OWNER, kind: 9 }, base).reason, "invalid-event");
  assert.equal(classify(ev({ kind: 5 }), base).reason, "deletion");
  // Upstream buzz-acp mention kinds: 9, 40003 (edit), 40007 (reminder), 46010 (workflow approval).
  assert.equal(classify(ev({ kind: 40003 }), base).type, "answer", "a p-tagged edit is admitted, not dropped");
  assert.equal(classify(ev({ kind: 40007 }), base).type, "answer", "reminders are admitted");
  assert.equal(classify(ev({ kind: 46010 }), base).type, "answer", "workflow approvals are admitted");
  assert.equal(classify(ev({ kind: 7, content: "+" }), base).reason, "kind", "a p-tagged reaction is not a mention");
  assert.equal(classify(ev({ kind: 1 }), base).reason, "kind");
  // Fail closed without a configured owner, whatever the policy.
  assert.equal(classify(ev(), { ...base, ownerPubkey: "" }).reason, "no-owner");
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, ownerPubkey: "", respondTo: "anyone" }).reason, "no-owner");
  assert.equal(classify(ev({ kind: 30023 }), base).reason, "kind");

  // Allowlist & anyone
  assert.equal(classify(ev({ pubkey: GUEST }), { ...base, respondTo: "allowlist", respondToAllowlist: [GUEST] }).type, "answer");
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, respondTo: "allowlist", respondToAllowlist: [GUEST] }).reason, "not-allowlisted");
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, respondTo: "anyone" }).type, "answer");

  // Mention rules: p-tag, text npub, reply-to-agent, DM, Solo
  const noP = ev({ tags: [["h", CHANNEL]], content: "plain message" });
  assert.equal(classify(noP, base).reason, "not-addressed");
  assert.equal(classify(ev({ tags: [["h", CHANNEL]], content: `hey ${bech32Npub(AGENT)}` }), base).type, "answer");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"]] }), { ...base, replyToPubkey: AGENT }).type, "answer");
  assert.equal(classify(noP, { ...base, channelInfo: { type: "dm" } }).type, "answer");
  assert.equal(classify(noP, { ...base, channelInfo: { labels: ["buzz.solo"] } }).type, "answer");

  // Never steer into a running wake; steer only same-route in-flight turns
  assert.equal(classify(ev(), { ...base, inFlight: true, wakeInFlight: true }).type, "wait");
  assert.equal(classify(ev(), { ...base, inFlight: true, wakeInFlight: true }).reason, "wake-in-flight");
  const threaded = ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["p", AGENT]] });
  assert.equal(classify(threaded, { ...base, inFlight: true, inFlightRoute: ROOT, steerable: true }).type, "steer");
  assert.equal(classify(threaded, { ...base, inFlight: true, inFlightRoute: "other", steerable: true }).type, "wait");
});

test("scope: thread vs channel, mention-marked e-tag ignored, Solo/DM conversation-scoped, fresh markers", async (t) => {
  const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-scope-"));
  t.after(() => fs.rm(freshDir, { recursive: true, force: true }));

  assert.equal(threadRoot(ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "mention"]] })), "");
  assert.equal(threadRoot(ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"]] })), ROOT);
  assert.equal(isValidConversation(CHANNEL, ROOT), true);
  assert.equal(isValidConversation("not-a-uuid", ROOT), false);

  const solo = await scopeFor(ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["p", AGENT]] }), {
    sessionPolicy: "thread",
    channelInfo: { labels: ["buzz.solo"] },
  });
  assert.equal(solo.kind, "channel");
  assert.equal(solo.key, CHANNEL);
  assert.equal(solo.replyTo, ROOT);

  // Scope resolution never touches the marker; turn start consumes it once atomically.
  await fs.writeFile(path.join(freshDir, CHANNEL), "");
  const s1 = await scopeFor(ev(), { sessionPolicy: "channel", freshDir });
  assert.equal(s1.fresh, undefined);
  assert.equal(await consumeFreshMarker(s1, freshDir), true);
  assert.equal(await consumeFreshMarker(s1, freshDir), false);
});

test("queue: batching window, steer-delivery dedup, cancelled carry-over, wake non-steer, and slot pumping", async () => {
  const queue = new EventQueue({ batchWindowMs: 20, maxConcurrent: 1 });
  const batches = [];
  let releaseFirst;
  const firstStarted = new Promise((r) => {
    // captured in handler
    batches.signal = r;
  });
  const steeredTexts = [];

  const handlerA = async (batch) => {
    batches.push(batch);
    if (batches.length === 1) {
      batches.signal();
      await new Promise((r) => { releaseFirst = r; });
    }
    return "ok";
  };
  handlerA.capabilities = { steer: true };
  handlerA.steer = async (event) => {
    steeredTexts.push(event.content);
    return true;
  };

  // Batch 2 events together before window fires
  await queue.enqueue("scope-a", { id: "1".repeat(64), content: "first" }, { handler: handlerA, route: "r1", scope: { key: "scope-a", fresh: true } });
  await queue.enqueue("scope-a", { id: "2".repeat(64), content: "second" }, { handler: handlerA, route: "r1", scope: { key: "scope-a" } });
  await firstStarted;
  assert.equal(batches[0].events.length, 2);
  assert.equal(batches[0].fresh, true, "a fresh flag on any batched message must survive");

  // Steer while active on same route -> delivered & never replayed on next flush
  const steerStatus = await queue.enqueue("scope-a", { id: "3".repeat(64), content: "mid-turn steer" }, { handler: handlerA, route: "r1", steer: true });
  assert.equal(steerStatus, "steered");
  assert.deepEqual(steeredTexts, ["mid-turn steer"]);

  // Queue work on scope-b while maxConcurrent=1 is full; must pump automatically when scope-a frees
  const scopeBDone = new Promise((resolve) => {
    const handlerB = async (batch) => { resolve(batch); return "b-ok"; };
    void queue.enqueue("scope-b", { id: "4".repeat(64), content: "other scope" }, { handler: handlerB, route: "r2" });
  });

  // Queue a wake behind scope-a's active turn -> runs after active turn without being steered
  let wakeRan = false;
  const wakePromise = queue.beginWake("scope-a", "wake prompt", async (batch) => {
    wakeRan = true;
    assert.equal(batch.wake, true);
    // Message arriving during wake must NOT steer into wake
    const duringWake = await queue.enqueue("scope-a", { id: "5".repeat(64), content: "after wake" }, { handler: handlerA, route: "wake", steer: true });
    assert.equal(duringWake, "queued");
    return "wake-ok";
  });

  releaseFirst();
  assert.equal(await wakePromise, "wake-ok");
  assert.equal(wakeRan, true);
  const bBatch = await scopeBDone;
  assert.equal(bBatch.events[0].content, "other scope");

  // Wait for queued "after wake" event to flush and ensure steered event "3..." was NEVER replayed
  await new Promise((r) => setTimeout(r, 60));
  const seenIds = batches.flatMap((b) => b.events.map((e) => e.id));
  assert.ok(!seenIds.includes("3".repeat(64)));
  assert.ok(seenIds.includes("5".repeat(64)));
});

test("channel directory: buzz.solo labels update dynamically and kind:39002 replays 60s earlier (patch 0002)", async () => {
  const subs = [];
  const fakeRelay = {
    async connect() {},
    subscribeChannel(channelId, since) {
      subs.push({ channelId, since });
      return `sub-${subs.length}`;
    },
    subscribeDirectMessages() { return "dm-1"; },
    subscribeChannelMetadata() { return "meta-1"; },
    subscribeMemberships() { return "mem-1"; },
    closeSubscription() {},
  };
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT });
  await dir.start({ channelIds: [] });

  // Patch 0001: solo label recorded and can be cleared when converted back
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "Solo"], ["t", "buzz.solo"]] });
  assert.equal(dir.channelInfo(CHANNEL).solo, true);
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "Regular"]] });
  assert.equal(dir.channelInfo(CHANNEL).solo, false);

  // Patch 0002: membership notification subscribes from created_at - 60
  await dir.handleEvent({ kind: 39002, created_at: 1_700_000_100, tags: [["d", CHANNEL], ["p", AGENT]] });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].channelId, CHANNEL);
  assert.equal(subs[0].since, 1_700_000_040);
});

test("admission: same-owner sibling agents count as the owner; DMs admit only the owner side (buzz-acp author gate)", () => {
  const SIBLING = "5".repeat(64);
  const base = { agentPubkey: AGENT, ownerPubkey: OWNER, respondTo: "owner-only" };
  assert.equal(classify(ev({ pubkey: SIBLING }), base).reason, "owner-only");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true }).type, "answer");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, respondTo: "allowlist", respondToAllowlist: [GUEST], senderIsOwnerSibling: true }).type, "answer");
  const dm = { channelInfo: { type: "dm" } };
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, ...dm, respondTo: "anyone" }).reason, "dm-not-owner");
  assert.equal(classify(ev({ pubkey: GUEST }), { ...base, ...dm, respondTo: "allowlist", respondToAllowlist: [GUEST] }).reason, "dm-not-owner");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, ...dm, respondTo: "anyone", senderIsOwnerSibling: true }).type, "answer");
  assert.equal(classify(ev(), { ...base, ...dm, respondTo: "anyone" }).type, "answer");
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, respondTo: "anyone" }).type, "answer", "anyone still applies outside DMs");
});

test("sibling resolver: verifies the owner's NIP-OA tag on the author's kind:0, caches, fails closed", async () => {
  const ownerKey = schnorr.utils.randomSecretKey();
  const owner = bytesToHex(schnorr.getPublicKey(ownerKey));
  const sibling = bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  const other = bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  const attest = (agent) => ["auth", owner, "", bytesToHex(schnorr.sign(sha256(new TextEncoder().encode(`nostr:agent-auth:${agent}:`)), ownerKey))];
  assert.equal(ownerAttests(sibling, attest(sibling), owner), true);
  assert.equal(ownerAttests(other, attest(sibling), owner), false, "an attestation is bound to its agent");
  assert.equal(ownerAttests(sibling, attest(sibling), STRANGER), false, "and to our owner");
  const profiles = { [sibling]: [{ pubkey: sibling, kind: 0, tags: [attest(sibling)] }], [other]: [{ pubkey: other, kind: 0, tags: [attest(sibling)] }] };
  let queries = 0;
  let failing = false;
  const relay = { async query(filter) { queries += 1; if (failing) throw new Error("relay read timed out"); return profiles[filter.authors[0]] ?? []; } };
  const isSibling = createSiblingResolver({ relay, ownerPubkey: owner, log: {} });
  assert.equal(await isSibling(sibling), true);
  assert.equal(await isSibling(sibling), true);
  assert.equal(queries, 1, "cached per author");
  assert.equal(await isSibling(other), false, "a copied tag doesn't make another key a sibling");
  failing = true;
  const fresh = bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  assert.equal(await isSibling(fresh), false, "fails closed");
  failing = false;
  profiles[fresh] = [{ pubkey: fresh, kind: 0, tags: [attest(fresh)] }];
  assert.equal(await isSibling(fresh), true, "a failed lookup isn't cached");
  assert.equal(await createSiblingResolver({ relay, ownerPubkey: "" })(sibling), false, "no owner, no siblings");
});
