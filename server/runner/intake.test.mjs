import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { choiceReaction, choiceTurnEvent, classify, hostsSoloChat, soloCreator, turnRoute } from "./intake/admission.mjs";
import { commandForOther } from "./session/commands.mjs";
import { createSiblingResolver, ownerAttests } from "./intake/siblings.mjs";
import { createDmRateLimiter, DM_RATE_WINDOWS } from "./intake/dm-rate.mjs";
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
const ROOT_CHANNEL = "22222222-2222-4222-8222-222222222222";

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

test("admission: a Solo chat or DM is one conversation, so a second top-level message steers the running turn", () => {
  const base = { agentPubkey: AGENT, agentNpub: bech32Npub(AGENT), ownerPubkey: OWNER, respondTo: "owner-only" };
  const first = ev({ id: "1".repeat(64), tags: [["h", CHANNEL]] });
  const second = ev({ id: "2".repeat(64), tags: [["h", CHANNEL]], content: "stop at the next number" });
  for (const channelInfo of [{ labels: ["buzz.solo"] }, { solo: true }, { type: "dm" }]) {
    const route = turnRoute(first, channelInfo);
    assert.equal(route, "conversation", JSON.stringify(channelInfo));
    assert.equal(turnRoute(second, channelInfo), route, "every top-level message shares the route");
    assert.equal(classify(second, { ...base, channelInfo, inFlight: true, inFlightRoute: route, steerable: true }).type, "steer", JSON.stringify(channelInfo));
  }
  // An ordinary channel: each top-level mention is its own turn; a thread reply follows its root.
  const mention = ev({ id: "3".repeat(64) });
  assert.equal(turnRoute(mention, {}), mention.id);
  assert.equal(classify(ev({ id: "4".repeat(64) }), { ...base, inFlight: true, inFlightRoute: mention.id, steerable: true }).type, "wait");
  assert.equal(turnRoute(ev({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"]] }), { labels: ["buzz.solo"] }), ROOT);
});

test("admission: the orchestrator's visible brief is ignored (the wake delivers it), even from a sibling in a Solo chat", () => {
  const base = { agentPubkey: AGENT, agentNpub: bech32Npub(AGENT), ownerPubkey: OWNER, respondTo: "owner-only", channelInfo: { labels: ["buzz.solo"] } };
  const brief = ev({ pubkey: GUEST, tags: [["h", CHANNEL], ["t", "buzz.orch.prompt"]], content: "Run hostname" });
  // owner-only ignores another agent outright; owner-agents still never answers the brief copy.
  assert.equal(classify(brief, { ...base, senderIsOwnerSibling: true }).type, "ignore");
  const agents = { ...base, respondTo: "owner-agents", senderIsOwnerSibling: true, agentGuard: { ok: true, hop: 1 } };
  assert.equal(classify(brief, agents).reason, "orch-prompt");
  assert.equal(classify(brief, { ...agents, inFlight: true, inFlightRoute: "conversation" }).reason, "orch-prompt");
  // orch's nudge mention in a delegated worker chat is orchestration: admitted as the owner side,
  // even under owner-only.
  const nudge = ev({ pubkey: GUEST, tags: [["h", CHANNEL], ["p", AGENT], ["t", "buzz.orch.nudge"]] });
  assert.equal(classify(nudge, { ...base, senderIsOwnerSibling: true, workerChat: true }).type, "answer");
  // The tag is easy to add, so a sibling can't use it to skip the agent rules anywhere else: not
  // outside a worker chat, not without a p-tag, not in a DM, and it never steers a running turn.
  assert.equal(classify(nudge, { ...base, senderIsOwnerSibling: true }).reason, "owner-only");
  assert.equal(classify(nudge, { ...base, respondTo: "owner-agents", senderIsOwnerSibling: true, agentGuard: { ok: false, reason: "agent-hop-cap" } }).reason, "agent-hop-cap");
  assert.equal(classify(ev({ pubkey: GUEST, tags: [["h", CHANNEL], ["t", "buzz.orch.nudge"]] }), { ...base, senderIsOwnerSibling: true, workerChat: true }).reason, "owner-only");
  assert.equal(classify(nudge, { ...base, senderIsOwnerSibling: true, workerChat: true, channelInfo: { type: "dm" } }).reason, "dm-agent");
  assert.equal(classify(nudge, { ...base, senderIsOwnerSibling: true, workerChat: true, inFlight: true, inFlightRoute: "conversation" }).type, "wait");
  // The same sibling's ordinary message is agent-to-agent: not under owner-only, and never Solo auto-wake.
  assert.equal(classify(ev({ pubkey: GUEST, tags: [["h", CHANNEL]] }), { ...base, senderIsOwnerSibling: true }).reason, "owner-only");
  assert.equal(classify(ev({ pubkey: GUEST, tags: [["h", CHANNEL]] }), { ...base, respondTo: "owner-agents", senderIsOwnerSibling: true, agentGuard: { ok: true, hop: 1 } }).reason, "agent-not-mentioned");
  // A nudge tag from a non-sibling is nothing special.
  assert.equal(classify(ev({ pubkey: GUEST, tags: [["h", CHANNEL], ["p", AGENT], ["t", "buzz.orch.nudge"]] }), base).reason, "owner-only");
});

test("admission: a Solo chat the agent created for another agent is the worker's; commands go to the addressed agent (#43)", () => {
  const base = { agentPubkey: AGENT, agentNpub: bech32Npub(AGENT), ownerPubkey: OWNER, respondTo: "owner-only" };
  const hosted = { labels: ["buzz.solo"], tags: [["d", CHANNEL], ["t", "buzz.solo"], ["P", AGENT]] };
  const appSolo = { labels: ["buzz.solo"], tags: [["d", CHANNEL], ["t", "buzz.solo"], ["P", OWNER]] };
  assert.equal(soloCreator(hosted), AGENT);
  assert.equal(soloCreator({ labels: ["buzz.solo"] }), "");
  assert.equal(hostsSoloChat(hosted, base), true);
  assert.equal(hostsSoloChat(hosted, { ...base, ownWorkerChat: true }), false, "a chat delegated to itself stays its own");
  assert.equal(hostsSoloChat(appSolo, base), false);
  assert.equal(hostsSoloChat({ tags: [["P", AGENT]] }, base), false, "only Solo chats");

  const plain = ev({ tags: [["h", CHANNEL]], content: "/runtime hermes" });
  assert.equal(classify(plain, { ...base, channelInfo: hosted }).reason, "not-addressed", "the orchestrator doesn't take the worker's messages");
  assert.equal(classify(plain, { ...base, channelInfo: hosted, ownWorkerChat: true }).type, "answer");
  assert.equal(classify(plain, { ...base, channelInfo: appSolo }).type, "answer");
  assert.equal(classify(plain, { ...base, channelInfo: { labels: ["buzz.solo"] } }).type, "answer", "no creator known: as before");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["p", AGENT]], content: "/status" }), { ...base, channelInfo: hosted }).type, "answer", "a mention still reaches the host");
  assert.equal(classify(ev({ tags: [["h", CHANNEL]], content: `${bech32Npub(AGENT)} /status` }), { ...base, channelInfo: hosted }).type, "answer");

  // The composer's agent picker p-tags the chosen agent: another agent in the same Solo chat stays out.
  const OTHER = "c".repeat(64);
  const picked = ev({ tags: [["h", CHANNEL], ["p", OTHER]], content: "for the other agent" });
  assert.equal(classify(picked, { ...base, channelInfo: appSolo }).reason, "not-addressed", "picker chose another agent");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["p", OTHER], ["p", AGENT]] }), { ...base, channelInfo: appSolo }).type, "answer", "both picked");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["p", AGENT]] }), { ...base, channelInfo: appSolo }).type, "answer", "this agent picked");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["p", OTHER]], content: `${bech32Npub(AGENT)} hi` }), { ...base, channelInfo: appSolo }).type, "answer", "npub text still addresses it");
  assert.equal(classify(ev({ tags: [["h", CHANNEL], ["p", OWNER]] }), { ...base, channelInfo: appSolo }).type, "answer", "tagging the owner is not picking an agent");

  // Another agent's command reply carries no p-tag: never a turn, in any respond-to mode.
  const reply = ev({ pubkey: GUEST, tags: [["h", CHANNEL]], content: "Runtime for this chat: Hermes." });
  for (const respondTo of ["owner-only", "owner-agents", "anyone"]) {
    const decision = classify(reply, { ...base, respondTo, senderIsOwnerSibling: true, agentGuard: { ok: true, hop: 1 }, channelInfo: appSolo });
    assert.equal(decision.type, "ignore", respondTo);
  }

  // A command is for this agent unless it p-tags someone else and not this agent.
  const opts = { ownerPubkey: OWNER, agentPubkey: AGENT };
  assert.equal(commandForOther({ tags: [["h", CHANNEL]] }, opts), false);
  assert.equal(commandForOther({ tags: [["p", AGENT]] }, opts), false);
  assert.equal(commandForOther({ tags: [["p", OWNER]] }, opts), false, "the owner's own p-tag (a thread reply) addresses no agent");
  assert.equal(commandForOther({ tags: [["p", GUEST]] }, opts), true);
  assert.equal(commandForOther({ tags: [["p", GUEST], ["p", AGENT.toUpperCase()]] }, opts), false, "both mentioned: both handle it");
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
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => 1_700_000_000_000 });
  await dir.start({ channelIds: [] });

  // Patch 0001: solo label recorded and can be cleared when converted back
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "Solo"], ["t", "buzz.solo"]] });
  assert.equal(dir.channelInfo(CHANNEL).solo, true);
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "Regular"]] });
  assert.equal(dir.channelInfo(CHANNEL).solo, false);
  // The relay gives a channel's type as a `t` tag; `t dm` makes it a DM (#44).
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "DM"], ["t", "dm"]] });
  assert.equal(dir.channelInfo(CHANNEL).type, "dm");
  await dir.handleEvent({ kind: 39000, tags: [["d", ROOT_CHANNEL], ["name", "Stream"], ["t", "stream"]] });
  assert.notEqual(dir.channelInfo(ROOT_CHANNEL).type, "dm");

  // Patch 0002: membership notification subscribes from created_at - 60
  await dir.handleEvent({ kind: 39002, created_at: 1_700_000_100, tags: [["d", CHANNEL], ["p", AGENT]] });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].channelId, CHANNEL);
  assert.equal(subs[0].since, 1_700_000_040);
});

test("channel directory: kind:44100/44101 notices re-check kind:39002; concurrent duplicates query once; failed reads retry; non-members change nothing", async () => {
  const subs = [];
  const closed = [];
  const queries = [];
  const refreshed = [];
  const lists = new Map();
  let failNext = 0;
  let release;
  let gate = null;
  const fakeRelay = {
    async connect() {},
    subscribeChannel(channelId, since) { subs.push({ channelId, since }); return `sub-${subs.length}`; },
    subscribeDirectMessages() { return "dm-1"; },
    subscribeChannelMetadata() { return "meta-1"; },
    subscribeMemberships() { return "mem-1"; },
    subscribeMembershipNotices(since) { subs.push({ notices: true, since }); return "notice-1"; },
    closeSubscription(id) { closed.push(id); },
    refreshSubscription(id) { refreshed.push(id); return true; },
    async query(filter) {
      queries.push(filter);
      if (gate) await gate;
      if (failNext > 0) { failNext--; throw new Error("relay read timed out"); }
      // Written after every notice below, so each read is current (stale lists: next test).
      if (filter.kinds?.includes(39002)) return (lists.get(filter["#d"]?.[0]) ? [{ kind: 39002, created_at: 1_700_000_200, tags: [["d", filter["#d"][0]], ...lists.get(filter["#d"][0]).map((p) => ["p", p])] }] : []);
      return [];
    },
  };
  const warnings = [];
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => 1_700_000_000_000, membershipRetryDelaysMs: [1, 1], log: { warn: (m) => warnings.push(m), log() {} } });
  await dir.start({ channelIds: [] });
  assert.deepEqual(subs[0], { notices: true, since: 1_700_000_000 - 60 });
  const notice = (kind, channel, created_at = 1_700_000_100) => ({ kind, created_at, tags: [["p", AGENT], ["h", channel], ["t", "stream"]] });
  const channelSubs = (id) => subs.filter((s) => s.channelId === id);

  // Not listed by kind:39002: ignored.
  lists.set(CHANNEL, [OWNER]);
  await dir.handleEvent(notice(44100, CHANNEL), { type: "membership-notice" });
  assert.equal(channelSubs(CHANNEL).length, 0);

  // kind:39002 reads that keep failing: one try plus the bounded retries, then nothing is subscribed.
  lists.set(CHANNEL, [OWNER, AGENT]);
  failNext = 3;
  const beforeFailures = queries.length;
  await dir.handleEvent(notice(44100, CHANNEL), { type: "membership-notice" });
  assert.equal(queries.length - beforeFailures, 3);
  assert.equal(channelSubs(CHANNEL).length, 0);
  assert.match(warnings.join("\n"), /channel membership 11111111: relay read timed out; retrying in 1ms/);
  assert.match(warnings.at(-1), /channel membership 11111111: relay read timed out$/);

  // Two notices racing: one kind:39002 read, one subscription from created_at - 60.
  const before = queries.length;
  gate = new Promise((resolve) => { release = resolve; });
  const first = dir.handleEvent(notice(44100, CHANNEL), { type: "membership-notice" });
  const second = dir.handleEvent(notice(44100, CHANNEL, 1_700_000_101), { type: "membership-notice" });
  release();
  gate = null;
  await Promise.all([first, second]);
  assert.equal(queries.length - before, 1);
  assert.deepEqual(channelSubs(CHANNEL), [{ channelId: CHANNEL, since: 1_700_000_040 }]);
  assert.equal(dir.memberships.has(CHANNEL), true);
  assert.deepEqual(refreshed, [dir.subscriptions.get(CHANNEL)], "the second notice found it subscribed and only refreshed the REQ");
  refreshed.length = 0;

  // 44101 while kind:39002 still lists the agent (removed then re-added): kept.
  await dir.handleEvent(notice(44101, CHANNEL), { type: "membership-notice" });
  assert.equal(dir.subscriptions.has(CHANNEL), true);
  // 44101 once it doesn't: unsubscribed.
  lists.set(CHANNEL, [OWNER]);
  await dir.handleEvent(notice(44101, CHANNEL), { type: "membership-notice" });
  assert.equal(dir.subscriptions.has(CHANNEL), false);
  assert.equal(dir.memberships.has(CHANNEL), false);
  // A 44101 for a channel not subscribed costs no query; one without a valid channel `h` tag is dropped.
  const afterRemoval = queries.length;
  await dir.handleEvent(notice(44101, CHANNEL), { type: "membership-notice" });
  await dir.handleEvent({ kind: 44100, created_at: 1, tags: [["p", AGENT]] }, { type: "membership-notice" });
  await dir.handleEvent(notice(44100, "not-a-channel"), { type: "membership-notice" });
  assert.equal(queries.length, afterRemoval);

  // One failed read, then the retry succeeds; the `h` tag is normalized to the lowercase channel id.
  const MIXED = "ABCDEF01-2345-4678-89AB-CDEF01234567";
  const mixed = MIXED.toLowerCase();
  lists.set(mixed, [AGENT]);
  failNext = 1;
  await dir.handleEvent(notice(44100, MIXED), { type: "membership-notice" });
  assert.deepEqual(channelSubs(mixed), [{ channelId: mixed, since: 1_700_000_040 }]);
  assert.equal(channelSubs(MIXED).length, 0);

  // A 44100 for an already-subscribed channel re-sends its REQ (a stale local
  // entry after a missed CLOSED) without a kind:39002 read.
  const beforeRefresh = queries.length;
  await dir.handleEvent(notice(44100, mixed), { type: "membership-notice" });
  assert.equal(queries.length, beforeRefresh);
  assert.deepEqual(refreshed, [dir.subscriptions.get(mixed)]);

  // Leaving forgets the channel's cached kind:39000 metadata and its negative cache.
  await dir.handleEvent({ kind: 39000, tags: [["d", mixed], ["name", "Old name"]] });
  dir.metaFailures.set(mixed, Number.MAX_SAFE_INTEGER);
  lists.set(mixed, []);
  await dir.handleEvent(notice(44101, mixed), { type: "membership-notice" });
  assert.equal(dir.subscriptions.has(mixed), false);
  assert.equal(dir.channelInfo(mixed), null);
  assert.equal(dir.metaFailures.has(mixed), false);
});

test("channel directory: a kind:39002 that disagrees with a notice and is not newer is re-read (the relay sends 44100/44101 before it rewrites 39002)", async () => {
  const subs = [];
  const reads = [];
  // Each read returns the next list; the last one repeats.
  let script = [];
  const fakeRelay = {
    async connect() {},
    subscribeChannel(channelId, since) { subs.push({ channelId, since }); return `ch-${subs.length}`; },
    subscribeChannelMetadata(ids) { return ids?.length ? `meta-${ids[0]}` : "meta-start"; },
    closeSubscription() {},
    async query(filter) {
      const next = script.length > 1 ? script.shift() : script[0];
      reads.push(next);
      return next ? [{ kind: 39002, created_at: next.created_at, tags: [["d", filter["#d"][0]], ...next.members.map((p) => ["p", p])] }] : [];
    },
  };
  const warnings = [];
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => 900_000, staleMemberListRetryDelaysMs: [1, 1, 1], log: { warn: (m) => warnings.push(m), log() {} } });
  await dir.start({ channelIds: [] });
  const notice = (kind, created_at) => ({ kind, created_at, tags: [["p", AGENT], ["h", CHANNEL]] });

  // Live order on the relay: 44100 at t=963, then the 39002 read still returns the t=958 list; it is updated a moment later.
  script = [{ created_at: 958, members: [OWNER] }, { created_at: 958, members: [OWNER] }, { created_at: 963, members: [OWNER, AGENT] }];
  await dir.handleEvent(notice(44100, 963), { type: "membership-notice" });
  assert.equal(reads.length, 3);
  assert.deepEqual(subs, [{ channelId: CHANNEL, since: 903 }]);

  // 44101 with an older list that still lists the agent: re-read until it doesn't.
  reads.length = 0;
  script = [{ created_at: 963, members: [OWNER, AGENT] }, { created_at: 970, members: [OWNER] }];
  await dir.handleEvent(notice(44101, 970), { type: "membership-notice" });
  assert.equal(reads.length, 2);
  assert.equal(dir.subscriptions.has(CHANNEL), false);

  // Same second (created_at has 1 s resolution; seen live on m1): still re-read.
  reads.length = 0;
  script = [{ created_at: 972, members: [OWNER] }, { created_at: 972, members: [OWNER, AGENT] }];
  await dir.handleEvent(notice(44100, 972), { type: "membership-notice" });
  assert.equal(reads.length, 2);
  assert.equal(dir.subscriptions.has(CHANNEL), true);
  script = [{ created_at: 973, members: [OWNER] }];
  await dir.handleEvent(notice(44101, 973), { type: "membership-notice" });
  assert.equal(dir.subscriptions.has(CHANNEL), false);

  // A list newer than the notice decides at once, even when it disagrees (removed again since).
  reads.length = 0;
  script = [{ created_at: 980, members: [OWNER] }];
  await dir.handleEvent(notice(44100, 975), { type: "membership-notice" });
  assert.equal(reads.length, 1);
  assert.equal(dir.subscriptions.has(CHANNEL), false);

  // A list that never catches up: bounded re-reads, a warning, and the notice is ignored.
  reads.length = 0;
  script = [{ created_at: 980, members: [OWNER] }];
  await dir.handleEvent(notice(44100, 990), { type: "membership-notice" });
  assert.equal(reads.length, 4);
  assert.equal(dir.subscriptions.has(CHANNEL), false);
  assert.match(warnings.at(-1), /channel 11111111: kind:39002 \(created_at 980\) still disagrees with the kind:44100 notice \(created_at 990\); ignoring the notice/);

  // No readable list (no 39002 yet) on a 44100 counts as stale too.
  reads.length = 0;
  script = [null, { created_at: 995, members: [AGENT] }];
  await dir.handleEvent(notice(44100, 995), { type: "membership-notice" });
  assert.equal(reads.length, 2);
  assert.equal(dir.subscriptions.has(CHANNEL), true);
});

test("channel directory: a relay CLOSED for lost access drops the channel without a CLOSE; the next 44100 re-admits it", async () => {
  const subs = [];
  const closed = [];
  const fakeRelay = {
    async connect() {},
    subscribeChannel(channelId, since) { subs.push({ channelId, since }); return `ch-${subs.length}`; },
    subscribeChannelMetadata(ids) { return ids?.length ? `meta-${ids[0]}` : "meta-start"; },
    closeSubscription(id) { closed.push(id); },
    async query(filter) { return [{ kind: 39002, created_at: 1, tags: [["d", filter["#d"][0]], ["p", AGENT]] }]; },
  };
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => 1_700_000_000_000, log: { warn() {}, log() {} } });
  await dir.start({ channelIds: [] });
  await dir.handleEvent({ kind: 44100, created_at: 1_700_000_100, tags: [["p", AGENT], ["h", CHANNEL]] }, { type: "membership-notice" });
  const subId = dir.subscriptions.get(CHANNEL);
  await dir.handleEvent({ kind: 39000, tags: [["d", CHANNEL], ["name", "Archived"]] });

  assert.equal(dir.handleSubscriptionClosed("ch-unknown", "restricted: channel access revoked"), false);
  assert.equal(dir.handleSubscriptionClosed(subId, "restricted: channel access revoked"), true);
  assert.equal(dir.subscriptions.has(CHANNEL), false);
  assert.equal(dir.memberships.has(CHANNEL), false);
  assert.equal(dir.channelInfo(CHANNEL), null);
  assert.deepEqual(closed, [`meta-${CHANNEL}`], "the relay already closed the channel sub; only the metadata sub is closed");

  await dir.handleEvent({ kind: 44100, created_at: 1_700_000_200, tags: [["p", AGENT], ["h", CHANNEL]] }, { type: "membership-notice" });
  assert.deepEqual(subs.map((s) => s.since), [1_700_000_040, 1_700_000_140]);
  assert.notEqual(dir.subscriptions.get(CHANNEL), subId);
});

test("admission: owner-agents admits the owner and same-owner agents only; agents need an explicit p-tag and pass the guard", () => {
  const SIBLING = "5".repeat(64);
  const ok = { ok: true, hop: 1 };
  const base = { agentPubkey: AGENT, agentNpub: bech32Npub(AGENT), ownerPubkey: OWNER, respondTo: "owner-agents" };
  // The owner as always; a sibling with a p-tag mention, framed as owner-agent.
  assert.equal(classify(ev(), base).type, "answer");
  const answered = classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true, agentGuard: ok });
  assert.equal(answered.type, "answer");
  assert.equal(answered.fromAgent, true);
  assert.equal(answered.trust, "owner-agent");
  assert.equal(answered.hop, 1);
  assert.equal(classify(ev(), base).fromAgent, undefined, "the owner is not an agent turn");
  // An unattested key (the resolver said no) is dropped, mention or not.
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, senderIsOwnerSibling: false, agentGuard: ok }).reason, "owner-agents");
  // Only an explicit p-tag: not the npub in the text, not a Solo chat, not the no-mention filter.
  const textOnly = ev({ pubkey: SIBLING, tags: [["h", CHANNEL]], content: `hey ${bech32Npub(AGENT)}` });
  assert.equal(classify(textOnly, { ...base, senderIsOwnerSibling: true, agentGuard: ok }).reason, "agent-not-mentioned");
  assert.equal(classify(ev({ pubkey: SIBLING, tags: [["h", CHANNEL]] }), { ...base, senderIsOwnerSibling: true, agentGuard: ok, channelInfo: { labels: ["buzz.solo"] } }).reason, "agent-not-mentioned");
  assert.equal(classify(ev({ pubkey: SIBLING, tags: [["h", CHANNEL]] }), { ...base, senderIsOwnerSibling: true, agentGuard: ok, noMentionFilter: true }).reason, "agent-not-mentioned");
  assert.equal(classify(ev({ pubkey: SIBLING, tags: [["h", CHANNEL], ["e", ROOT, "", "root"]] }), { ...base, senderIsOwnerSibling: true, agentGuard: ok, replyToPubkey: AGENT }).reason, "agent-not-mentioned", "no reply auto-wake");
  // Never in a DM.
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true, agentGuard: ok, channelInfo: { type: "dm" } }).reason, "dm-agent");
  // The guard's verdict decides, and a missing verdict fails closed.
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true, agentGuard: { ok: false, reason: "agent-hop-cap", hop: 2 } }).reason, "agent-hop-cap");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true }).reason, "agent-guard-missing");
  // An agent's message never steers a running turn (it may be the owner's); it waits.
  const busy = { ...base, senderIsOwnerSibling: true, agentGuard: ok, inFlight: true, inFlightRoute: "d".repeat(64), steerable: true };
  assert.equal(classify(ev({ pubkey: SIBLING }), busy).type, "wait");
  assert.equal(classify(ev(), { ...busy, senderIsOwnerSibling: false }).type, "steer", "the owner still steers");
  // The orchestrator's brief copy is still ignored.
  assert.equal(classify(ev({ pubkey: SIBLING, tags: [["h", CHANNEL], ["p", AGENT], ["t", "buzz.orch.prompt"]] }), { ...base, senderIsOwnerSibling: true, agentGuard: ok }).reason, "orch-prompt");
});

test("admission: owner-only no longer admits sibling agents; allowlist/anyone admit them with the agent rules; DMs stay owner-side", () => {
  const SIBLING = "5".repeat(64);
  const ok = { ok: true, hop: 1 };
  const base = { agentPubkey: AGENT, ownerPubkey: OWNER, respondTo: "owner-only" };
  assert.equal(classify(ev({ pubkey: SIBLING }), base).reason, "owner-only");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, senderIsOwnerSibling: true, agentGuard: ok }).reason, "owner-only");
  const listed = classify(ev({ pubkey: SIBLING }), { ...base, respondTo: "allowlist", respondToAllowlist: [GUEST], senderIsOwnerSibling: true, agentGuard: ok });
  assert.equal(listed.type, "answer");
  assert.equal(listed.trust, "owner-agent");
  assert.equal(classify(ev({ pubkey: SIBLING, tags: [["h", CHANNEL]] }), { ...base, respondTo: "anyone", senderIsOwnerSibling: true, agentGuard: ok, channelInfo: { labels: ["buzz.solo"] } }).reason, "agent-not-mentioned");
  const dm = { channelInfo: { type: "dm" } };
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, ...dm, respondTo: "anyone" }).reason, "dm-not-owner", "unknown DM members fail closed");
  assert.equal(classify(ev({ pubkey: GUEST }), { ...base, ...dm, respondTo: "allowlist", respondToAllowlist: [GUEST] }).reason, "dm-not-owner");
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, ...dm, respondTo: "anyone", senderIsOwnerSibling: true, agentGuard: ok }).reason, "dm-agent");
  assert.equal(classify(ev(), { ...base, ...dm, respondTo: "anyone" }).type, "answer");
  assert.equal(classify(ev({ pubkey: STRANGER }), { ...base, respondTo: "anyone" }).type, "answer", "anyone still applies outside DMs");
  assert.equal(classify(ev(), { ...base, respondTo: "everyone" }).reason, "invalid-policy");
});

test("admission: a person other than the owner is answered in a 1:1 DM when respondTo admits them; group DMs, agents and owner-only stay refused", () => {
  const SIBLING = "5".repeat(64);
  const ok = { ok: true, hop: 1 };
  const base = { agentPubkey: AGENT, ownerPubkey: OWNER };
  const dmWith = (...members) => ({ channelInfo: { type: "dm", tags: [["d", CHANNEL], ["t", "dm"], ...members.map((pk) => ["p", pk]), ["P", members[0]]] } });
  const stranger1to1 = dmWith(STRANGER, AGENT);
  const app = ev({ pubkey: STRANGER, content: "hi" }); // the app p-tags the other participant
  const cli = ev({ pubkey: STRANGER, content: "hi", tags: [["h", CHANNEL]] }); // the CLI sends only the h tag

  // anyone + 1:1 DM from a person: admitted, as a DM (no mention needed).
  const admitted = classify(app, { ...base, ...stranger1to1, respondTo: "anyone" });
  assert.equal(admitted.type, "answer");
  assert.equal(admitted.mentioned, true);
  assert.equal(classify(cli, { ...base, ...stranger1to1, respondTo: "anyone" }).type, "answer");

  // A group DM (a third member) stays refused.
  assert.equal(classify(app, { ...base, ...dmWith(STRANGER, AGENT, GUEST), respondTo: "anyone" }).reason, "dm-not-owner");
  // The member list decides: a 1:1 message that @mentions a third person is still answered.
  assert.equal(classify(ev({ pubkey: STRANGER, tags: [["h", CHANNEL], ["p", AGENT], ["p", GUEST]] }), { ...base, ...stranger1to1, respondTo: "anyone" }).type, "answer");
  // A DM the agent isn't in, or one between other people, is not this sender's 1:1 with us.
  assert.equal(classify(app, { ...base, ...dmWith(STRANGER, GUEST), respondTo: "anyone" }).reason, "dm-not-owner");
  assert.equal(classify(app, { ...base, ...dmWith(GUEST, AGENT), respondTo: "anyone" }).reason, "dm-not-owner");

  // An agent sender stays refused, even in a 1:1 DM.
  assert.equal(classify(ev({ pubkey: SIBLING }), { ...base, ...dmWith(SIBLING, AGENT), respondTo: "anyone", senderIsOwnerSibling: true, agentGuard: ok }).reason, "dm-agent");

  // owner-only and owner-agents are unchanged.
  assert.equal(classify(app, { ...base, ...stranger1to1, respondTo: "owner-only" }).reason, "dm-not-owner");
  assert.equal(classify(app, { ...base, ...stranger1to1, respondTo: "owner-agents" }).reason, "dm-not-owner");
  assert.equal(classify(ev(), { ...base, ...dmWith(OWNER, AGENT), respondTo: "owner-only" }).type, "answer", "the owner's DM still works");

  // allowlist: the listed sender is admitted; an unlisted one is not.
  const guest = ev({ pubkey: GUEST });
  assert.equal(classify(guest, { ...base, ...dmWith(GUEST, AGENT), respondTo: "allowlist", respondToAllowlist: [GUEST] }).type, "answer");
  assert.equal(classify(app, { ...base, ...stranger1to1, respondTo: "allowlist", respondToAllowlist: [GUEST] }).reason, "dm-not-owner");
});

test("admission: a non-owner DM is refused while the sender's sibling lookup is indeterminate, and when the caller's DM rate limit is full", () => {
  const base = { agentPubkey: AGENT, ownerPubkey: OWNER, respondTo: "anyone", channelInfo: { type: "dm", tags: [["p", STRANGER], ["p", AGENT]] } };
  const app = ev({ pubkey: STRANGER });
  const admitted = classify(app, { ...base, senderKnown: true, dmRate: { ok: true } });
  assert.equal(admitted.type, "answer");
  assert.equal(admitted.dmGuest, true, "the caller counts it against the DM rate limit");
  assert.equal(classify(app, { ...base, senderKnown: false }).reason, "dm-sender-unknown");
  assert.equal(classify(app, { ...base, dmRate: { ok: false } }).reason, "dm-rate-limited");
  // A refusal for another reason wins: an unadmitted sender isn't told it's unknown or limited.
  assert.equal(classify(app, { ...base, respondTo: "owner-only", senderKnown: false, dmRate: { ok: false } }).reason, "dm-not-owner");
  // The owner is never limited or looked up; outside a DM neither applies.
  const owner = classify(ev(), { ...base, channelInfo: { type: "dm", tags: [["p", OWNER], ["p", AGENT]] }, senderKnown: false, dmRate: { ok: false } });
  assert.equal(owner.type, "answer");
  assert.equal(owner.dmGuest, undefined);
  const channel = classify(app, { ...base, channelInfo: {}, senderKnown: false, dmRate: { ok: false } });
  assert.equal(channel.type, "answer");
  assert.equal(channel.dmGuest, undefined);
});

test("DM rate limit: 6 turns per 10 minutes and 30 per hour per (channel, sender)", () => {
  assert.deepEqual(DM_RATE_WINDOWS.map((w) => [w.ms, w.max]), [[600_000, 6], [3_600_000, 30]]);
  const clock = { ms: 1_000_000 };
  const limiter = createDmRateLimiter({ now: () => clock.ms });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(limiter.check(CHANNEL, STRANGER).ok, true);
    limiter.admit(CHANNEL, STRANGER);
    clock.ms += 1_000;
  }
  const full = limiter.check(CHANNEL, STRANGER);
  assert.equal(full.ok, false);
  assert.equal(full.windowMs, 600_000);
  assert.equal(full.until, 1_000_000 + 600_000, "allowed again when the oldest turn leaves the window");
  assert.equal(limiter.check(CHANNEL, GUEST).ok, true, "per sender");
  assert.equal(limiter.check(ROOT_CHANNEL, STRANGER).ok, true, "per channel");
  clock.ms = full.until;
  assert.equal(limiter.check(CHANNEL, STRANGER).ok, true);
  // Spread out to stay under the 10-minute cap, 30 an hour is the limit.
  const hourly = createDmRateLimiter({ now: () => clock.ms });
  for (let i = 0; i < 30; i += 1) {
    assert.equal(hourly.check(CHANNEL, STRANGER).ok, true, `turn ${i + 1}`);
    hourly.admit(CHANNEL, STRANGER);
    clock.ms += 110_000;
  }
  const hour = hourly.check(CHANNEL, STRANGER);
  assert.equal(hour.ok, false);
  assert.equal(hour.windowMs, 3_600_000);
});

test("DM rate limit: two \"anyone\" agents that can't recognise each other stop answering each other in a DM", () => {
  // Agents of two different owners: neither is the other's sibling, so each looks like a person,
  // no mention is needed in a DM, and the agent guards never run. Each reply wakes the other.
  const A = "1".repeat(64);
  const B = "2".repeat(64);
  const clock = { ms: 5_000_000 };
  const side = (self, peer) => ({ self, peer, owner: self === A ? OWNER : GUEST, limiter: createDmRateLimiter({ now: () => clock.ms }), turns: 0 });
  const agents = { [A]: side(A, B), [B]: side(B, A) };
  const channelInfo = { type: "dm", tags: [["p", A], ["p", B]] };
  const deliver = (to, from) => {
    const me = agents[to];
    const dmRate = me.limiter.check(CHANNEL, from);
    const decision = classify(ev({ pubkey: from, tags: [["h", CHANNEL], ["p", to]] }), { agentPubkey: to, ownerPubkey: me.owner, respondTo: "anyone", channelInfo, senderKnown: true, dmRate });
    if (decision.dmGuest) me.limiter.admit(CHANNEL, from);
    return decision;
  };
  let from = A;
  let to = B;
  let last;
  for (let hop = 0; hop < 1_000; hop += 1) {
    clock.ms += 3_000; // a quick reply
    last = deliver(to, from);
    if (last.type !== "answer") break;
    agents[to].turns += 1;
    [from, to] = [to, from];
  }
  assert.equal(last.reason, "dm-rate-limited", "the loop stops");
  assert.equal(agents[B].turns, 6);
  assert.equal(agents[A].turns, 6);
});

function siblingFixture() {
  const ownerKey = schnorr.utils.randomSecretKey();
  const owner = bytesToHex(schnorr.getPublicKey(ownerKey));
  const newKey = () => bytesToHex(schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  const attest = (agent) => ["auth", owner, "", bytesToHex(schnorr.sign(sha256(new TextEncoder().encode(`nostr:agent-auth:${agent}:`)), ownerKey))];
  const profiles = {};
  const relay = { queries: 0, failing: false, async query(filter) { relay.queries += 1; if (relay.failing) throw new Error("relay read timed out"); return profiles[filter.authors[0]] ?? []; } };
  const clock = { ms: 1_000_000 };
  const resolver = (extra = {}) => createSiblingResolver({ relay, ownerPubkey: owner, log: {}, now: () => clock.ms, ...extra });
  return { owner, newKey, attest, profiles, relay, clock, resolver };
}

test("sibling resolver: verifies the owner's NIP-OA tag on the author's kind:0, caches, fails closed", async () => {
  const { owner, newKey, attest, profiles, relay, clock, resolver } = siblingFixture();
  const sibling = newKey();
  const other = newKey();
  assert.equal(ownerAttests(sibling, attest(sibling), owner), true);
  assert.equal(ownerAttests(other, attest(sibling), owner), false, "an attestation is bound to its agent");
  assert.equal(ownerAttests(sibling, attest(sibling), STRANGER), false, "and to our owner");
  profiles[sibling] = [{ pubkey: sibling, kind: 0, tags: [attest(sibling)] }];
  profiles[other] = [{ pubkey: other, kind: 0, tags: [attest(sibling)] }];
  const isSibling = resolver();
  assert.equal(await isSibling(sibling), true);
  assert.equal(await isSibling(sibling), true);
  assert.equal(relay.queries, 1, "cached per author");
  assert.equal(await isSibling(other), false, "a copied tag doesn't make another key a sibling");
  relay.failing = true;
  const fresh = newKey();
  assert.equal(await isSibling(fresh), false, "fails closed");
  relay.failing = false;
  profiles[fresh] = [{ pubkey: fresh, kind: 0, tags: [attest(fresh)] }];
  clock.ms += 5_000;
  assert.equal(await isSibling(fresh), true, "a failed lookup isn't cached");
  assert.equal(await createSiblingResolver({ relay, ownerPubkey: "" })(sibling), false, "no owner, no siblings");
});

test("sibling resolver: known() tells a definitive answer from a failed, missing or pending lookup", async () => {
  const { newKey, attest, profiles, relay, clock, resolver } = siblingFixture();
  const isSibling = resolver();
  const person = newKey();
  const agent = newKey();
  profiles[person] = [{ pubkey: person, kind: 0, tags: [] }];
  profiles[agent] = [{ pubkey: agent, kind: 0, tags: [attest(agent)] }];
  assert.equal(isSibling.known(person), false, "not looked up yet");
  const pending = isSibling(person);
  assert.equal(isSibling.known(person), false, "still pending");
  assert.equal(await pending, false);
  assert.equal(isSibling.known(person), true, "a profile without our attestation: definitively not a sibling");
  assert.equal(await isSibling(agent), true);
  assert.equal(isSibling.known(agent), true);
  const missing = newKey();
  assert.equal(await isSibling(missing), false);
  assert.equal(isSibling.known(missing), false, "no profile: unknown");
  relay.failing = true;
  const failed = newKey();
  assert.equal(await isSibling(failed), false);
  assert.equal(isSibling.known(failed), false, "relay error: unknown");
  relay.failing = false;
  profiles[failed] = [{ pubkey: failed, kind: 0, tags: [] }];
  clock.ms += 5_000;
  assert.equal(await isSibling(failed), false);
  assert.equal(isSibling.known(failed.toUpperCase()), true, "known once the retry succeeds");
});

test("sibling resolver: no profile is indeterminate, so a profile published later is admitted without a restart", async () => {
  const { newKey, attest, profiles, relay, clock, resolver } = siblingFixture();
  const isSibling = resolver();
  const late = newKey();
  assert.equal(await isSibling(late), false, "no kind:0 yet: fail closed");
  assert.equal(relay.queries, 1);
  profiles[late] = [{ pubkey: late, kind: 0, tags: [attest(late)] }];
  clock.ms += 5_000;
  assert.equal(await isSibling(late), true, "the profile that shows up later is picked up");
  assert.equal(relay.queries, 2);
  clock.ms += 3_600_000;
  assert.equal(await isSibling(late), true);
  assert.equal(relay.queries, 2, "and the positive answer is cached");
  const spoofed = newKey();
  profiles[spoofed] = [{ pubkey: newKey(), kind: 0, tags: [attest(spoofed)] }];
  assert.equal(await isSibling(spoofed), false, "a relay answer for another author is no profile, not a verdict");
  clock.ms += 5_000;
  profiles[spoofed] = [{ pubkey: spoofed, kind: 0, tags: [attest(spoofed)] }];
  assert.equal(await isSibling(spoofed), true);
});

test("sibling resolver: indeterminate lookups back off per author (5s doubling to 60s); errors aren't cached for good", async () => {
  const { newKey, attest, profiles, relay, clock, resolver } = siblingFixture();
  const isSibling = resolver();
  const chatty = newKey();
  relay.failing = true;
  assert.equal(await isSibling(chatty), false);
  assert.equal(relay.queries, 1);
  for (let i = 0; i < 20; i += 1) assert.equal(await isSibling(chatty), false);
  assert.equal(relay.queries, 1, "inside the backoff window: answered false with no query");
  const bystander = newKey();
  assert.equal(await isSibling(bystander), false);
  assert.equal(relay.queries, 2, "backoff is per author");
  // The windows double: 5s, 10s, 20s, 40s, then stay at 60s.
  const windows = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000];
  for (const windowMs of windows) {
    const before = relay.queries;
    clock.ms += windowMs - 1;
    assert.equal(await isSibling(chatty), false);
    assert.equal(relay.queries, before, `still backing off ${windowMs - 1}ms into a ${windowMs}ms window`);
    clock.ms += 1;
    assert.equal(await isSibling(chatty), false);
    assert.equal(relay.queries, before + 1, `retried once the ${windowMs}ms window ends`);
  }
  relay.failing = false;
  profiles[chatty] = [{ pubkey: chatty, kind: 0, tags: [attest(chatty)] }];
  clock.ms += 60_000;
  assert.equal(await isSibling(chatty), true, "an error is never a permanent answer");
  const queries = relay.queries;
  assert.equal(await isSibling(chatty), true);
  assert.equal(relay.queries, queries, "the definitive answer is cached and the backoff is gone");
});

test("sibling resolver: a profile without our owner's attestation is a cached definitive no", async () => {
  const { newKey, attest, profiles, relay, clock, resolver } = siblingFixture();
  const isSibling = resolver();
  const stranger = newKey();
  profiles[stranger] = [{ pubkey: stranger, kind: 0, tags: [["auth", STRANGER, "", "0".repeat(128)], attest(newKey())] }];
  assert.equal(await isSibling(stranger), false);
  clock.ms += 3_600_000;
  profiles[stranger] = [{ pubkey: stranger, kind: 0, tags: [attest(stranger)] }];
  assert.equal(await isSibling(stranger), false, "cached: not re-queried");
  assert.equal(relay.queries, 1);
});

test("sibling resolver: concurrent events share one lookup, and both caches stay bounded", async () => {
  const { newKey, profiles, relay, clock, resolver } = siblingFixture();
  const isSibling = resolver({ cacheCap: 3 });
  const keys = Array.from({ length: 5 }, newKey);
  for (const key of keys) profiles[key] = [{ pubkey: key, kind: 0, tags: [] }];
  const burst = await Promise.all([isSibling(keys[0]), isSibling(keys[0]), isSibling(keys[0])]);
  assert.deepEqual(burst, [false, false, false]);
  assert.equal(relay.queries, 1, "one in-flight query per author");
  for (const key of keys) await isSibling(key);
  assert.equal(relay.queries, 5);
  await isSibling(keys[0]);
  assert.equal(relay.queries, 6, "the oldest verdict was evicted at the cap");
  await isSibling(keys[4]);
  assert.equal(relay.queries, 6, "a recent one wasn't");
  relay.failing = true;
  const flaky = Array.from({ length: 5 }, newKey);
  for (const key of flaky) await isSibling(key);
  const after = relay.queries;
  await isSibling(flaky[0]);
  assert.equal(relay.queries, after + 1, "the oldest backoff entry was evicted at the cap (worst case: one early retry)");
  await isSibling(flaky[4]);
  assert.equal(relay.queries, after + 1, "a recent one still backs off");
});

test("channel directory: after start, a stored kind:39002 never replays from before startup (60s back, or the replay floor)", async () => {
  const subs = [];
  const fakeRelay = {
    async connect() {},
    subscribeChannel(channelId, since) { subs.push({ channelId, since }); return `sub-${subs.length}`; },
    subscribeDirectMessages() { return "dm-1"; },
    subscribeChannelMetadata() { return "meta-1"; },
    subscribeMemberships() { return "mem-1"; },
    subscribeMembershipNotices() { return "notice-1"; },
    closeSubscription() {},
  };
  const nowMs = 1_796_000_000_000;
  const dir = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => nowMs });
  await dir.start({ channelIds: [] });
  // A member list written a month ago (startup's own query failed, so the subscription admits it).
  await dir.handleEvent({ kind: 39002, created_at: 1_796_000_000 - 30 * 86_400, tags: [["d", CHANNEL], ["p", AGENT]] });
  assert.equal(subs.at(-1).since, 1_796_000_000 - 60, "capped at startup - 60s");
  // A join after startup still replays from 60s before it.
  await dir.handleEvent({ kind: 39002, created_at: 1_796_000_500, tags: [["d", ROOT_CHANNEL], ["p", AGENT]] });
  assert.equal(subs.at(-1).since, 1_796_000_440);

  const resumed = new ChannelDirectory({ relay: fakeRelay, agentPubkey: AGENT, clock: () => nowMs });
  await resumed.start({ channelIds: [], replayFloor: 1_795_990_000 });
  await resumed.handleEvent({ kind: 39002, created_at: 1_700_000_000, tags: [["d", CHANNEL], ["p", AGENT]] });
  assert.equal(subs.at(-1).since, 1_795_990_000, "an explicit replay floor is the cap");
});

test("queue: cancel inChannel interrupts the channel and its threads, never another channel", async () => {
  const queue = new EventQueue({ batchWindowMs: 1, maxConcurrent: 4 });
  const OTHER_CHANNEL = "5fa25373-7b39-4832-ac20-3db0b965c180";
  const interrupted = [];
  const releases = [];
  const handlerFor = (key) => {
    const handler = () => new Promise((resolve) => releases.push(resolve));
    handler.driver = { interrupt: async () => { interrupted.push(key); } };
    return handler;
  };
  const keys = [CHANNEL, `${CHANNEL}_${"b".repeat(64)}`, OTHER_CHANNEL, `${CHANNEL}x`];
  for (const key of keys) await queue.enqueue(key, { id: key, content: "go" }, { handler: handlerFor(key) });
  for (let i = 0; i < 200 && keys.some((k) => queue.getState(k).state !== "active"); i++) await new Promise((r) => setTimeout(r, 5));

  assert.deepEqual(queue.cancel(CHANNEL, { inChannel: true }), { cancelled: true });
  assert.deepEqual(interrupted.sort(), [CHANNEL, `${CHANNEL}_${"b".repeat(64)}`].sort());
  assert.deepEqual(queue.cancel(`${CHANNEL}_${"c".repeat(64)}`), { cancelled: false });
  for (const release of releases) release({});
});

test("admission: a kind:7 with a choice tag naming the agent is a pick; it routes to the offer's conversation; other reactions are ignored", () => {
  const base = { agentPubkey: AGENT, ownerPubkey: OWNER, respondTo: "owner-only" };
  const OFFER = "f".repeat(64);
  const reaction = (tags, content = "Ship it") => ev({ kind: 7, content, tags: [["e", OFFER], ["p", AGENT], ["h", CHANNEL], ...tags] });
  const choice = choiceReaction(reaction([["choice", "ship"]]), AGENT);
  assert.deepEqual(choice, { optionId: "ship", messageId: OFFER, label: "Ship it" });
  assert.equal(choiceReaction(reaction([]), AGENT), null);
  assert.equal(choiceReaction(reaction([["choice", "no way"]]), AGENT), null);
  assert.equal(choiceReaction(reaction([["choice", "ship"]]), STRANGER), null);
  assert.equal(choiceReaction(ev({ tags: [["h", CHANNEL], ["p", AGENT], ["choice", "ship"]] }), AGENT), null);
  // A raw reaction never starts a turn; only the pick the runner builds from it does.
  assert.equal(classify(reaction([["choice", "ship"]]), base).reason, "kind");
  assert.equal(classify(reaction([]), base).reason, "kind");

  const solo = { id: CHANNEL, labels: ["buzz.solo"] };
  const topLevelOffer = ev({ id: OFFER, pubkey: AGENT, tags: [["h", CHANNEL]] });
  const inSolo = choiceTurnEvent(reaction([["choice", "ship"]]), choice, topLevelOffer, solo);
  assert.match(inSolo.content, /^Chose "Ship it" \(option ship\) on your message f{64}\./);
  assert.deepEqual(inSolo.tags, [["p", AGENT], ["h", CHANNEL]]);
  assert.deepEqual(inSolo.reactionTags, [["e", OFFER], ["p", AGENT], ["h", CHANNEL], ["choice", "ship"]]);
  assert.equal(threadRoot(inSolo), "");
  assert.equal(turnRoute(inSolo, solo), "conversation");
  assert.equal(classify(inSolo, { ...base, channelInfo: solo }).type, "answer");
  // Owner-only still holds: a stranger's pick is dropped.
  assert.equal(classify({ ...inSolo, pubkey: STRANGER }, { ...base, channelInfo: solo }).reason, "owner-only");

  // An offer in a thread: the pick joins that thread.
  const threaded = ev({ id: OFFER, pubkey: AGENT, tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["e", ROOT, "", "reply"]] });
  assert.equal(threadRoot(choiceTurnEvent(reaction([["choice", "ship"]]), choice, threaded, {})), ROOT);
  // A top-level offer in a channel: the offer's own thread. An unreadable offer routes the same way.
  assert.equal(threadRoot(choiceTurnEvent(reaction([["choice", "ship"]]), choice, topLevelOffer, {})), OFFER);
  assert.equal(threadRoot(choiceTurnEvent(reaction([["choice", "ship"]]), choice, null, {})), OFFER);
  assert.equal(threadRoot(choiceTurnEvent(reaction([["choice", "ship"]]), choice, null, solo)), "");
});
