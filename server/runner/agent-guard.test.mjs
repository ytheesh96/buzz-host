import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createAgentGuard, DEFAULT_HOP_CAP, HOP_TAG, MAX_HOP_CAP, normalizeHopCap, taggedHop } from "./intake/agent-guard.mjs";
import { formatPrompt, formatSteerMessage } from "./prompt/format.mjs";
import { recordTurnAuthor } from "./session/chat-settings.mjs";
import { acpRespondTo, agentRecordFields, agentWorkspaceDir, normalizeRespondTo } from "../sandbox/index.mjs";
import { loadConfig } from "./config.mjs";

const OWNER = "b".repeat(64);
const ME = "a".repeat(64);
const A = "1".repeat(64);
const B = "2".repeat(64);
const HUMAN = "9".repeat(64);
const CH = "11111111-1111-4111-8111-111111111111";
const OTHER_CH = "22222222-2222-4222-8222-222222222222";

let seq = 0;
function msg(pubkey, mentions = [], extraTags = []) {
  seq += 1;
  return { id: seq.toString(16).padStart(64, "0"), pubkey, kind: 9, content: "hi", created_at: 1_700_000_000 + seq, tags: [["h", CH], ...mentions.map((pk) => ["p", pk]), ...extraTags] };
}

/** One guard plus the role map a runner would give it. */
function harness(options = {}) {
  const clock = { ms: 1_000_000 };
  const guard = createAgentGuard({ now: () => clock.ms, ...options });
  const role = (pk) => (pk === OWNER ? "owner" : [ME, A, B].includes(pk) ? "agent" : "other");
  // What the runner does for each chat event: check (siblings only), then observe, then admit.
  const see = (event, channelId = CH) => {
    const verdict = event.pubkey !== OWNER && event.pubkey !== ME && role(event.pubkey) === "agent" && event.tags.some((t) => t[0] === "p" && t[1] === ME)
      ? guard.check(event, { channelId, agentPubkey: ME })
      : null;
    guard.observe(event, { channelId, role: role(event.pubkey) });
    if (verdict?.ok) guard.admit(event, { channelId });
    return verdict;
  };
  return { guard, clock, see };
}

test("agent guard: hop cap defaults to 1 and never exceeds 2", () => {
  assert.equal(DEFAULT_HOP_CAP, 1);
  assert.equal(MAX_HOP_CAP, 2);
  assert.equal(normalizeHopCap(undefined), 1);
  assert.equal(normalizeHopCap("0"), 1);
  assert.equal(normalizeHopCap("2"), 2);
  assert.equal(normalizeHopCap("9"), 2);
  assert.equal(taggedHop({ tags: [[HOP_TAG, "2"]] }), 2);
  assert.equal(taggedHop({ tags: [[HOP_TAG, "x"]] }), 0);
});

test("agent guard: A -> B is one hop; B -> C on A's behalf is two and is refused at the default cap", () => {
  const { see } = harness();
  see(msg(OWNER, [A])); // the owner asks A
  assert.deepEqual(see(msg(A, [ME])), { ok: true, hop: 1 }, "A (asked by the owner) may ask me");

  const chain = harness();
  chain.see(msg(OWNER, [A]));
  chain.see(msg(A, [B])); // A asks B (hop 1)
  assert.deepEqual(chain.see(msg(B, [ME])), { ok: false, reason: "agent-hop-cap", hop: 2 }, "B passing A's request on to me is hop 2");

  const capTwo = harness({ hopCap: 2 });
  capTwo.see(msg(OWNER, [A]));
  capTwo.see(msg(A, [B]));
  assert.equal(capTwo.see(msg(B, [ME])).ok, true, "a cap of 2 allows it");
  capTwo.see(msg(OWNER, [A]));
  capTwo.see(msg(A, [B]));
  capTwo.clock.ms += 60_000;
  capTwo.see(msg(B, [HUMAN, A].slice(1))); // B -> A at hop 2
  assert.equal(capTwo.guard.hopOf(msg(A, [ME]), CH, "agent"), 3, "A acting for B is hop 3, past even the max cap");
});

test("agent guard: a reply that mentions the asking agent back is past the hop cap, so no loop forms", () => {
  const { see } = harness();
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).ok, true);
  see(msg(ME, [A])); // my reply mentions A: hop 2, A's runner refuses it
  assert.equal(see(msg(A, [ME])).reason, "agent-hop-cap", "and A's answer to that never reaches me either");
});

test("agent guard: a buzz.hop tag can raise the hop, never lower it", () => {
  const { see } = harness();
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME], [[HOP_TAG, "2"]])).reason, "agent-hop-cap");
  const low = harness();
  low.see(msg(OWNER, [A]));
  low.see(msg(A, [B]));
  assert.equal(low.see(msg(B, [ME], [[HOP_TAG, "1"]])).reason, "agent-hop-cap");
});

test("agent guard: ping-pong breaker stops after 2 agent turns between a pair, until the owner speaks", () => {
  const { see, clock } = harness({ hopCap: 2, cooldownMs: 0 });
  // Each owner message resets the hop, but only the owner resets the pair count too; so use a
  // human (not the owner) to keep hops low and isolate the pair count.
  see(msg(HUMAN, [A]));
  assert.equal(see(msg(A, [ME])).ok, true, "1st");
  see(msg(HUMAN, [A]));
  clock.ms += 1;
  assert.equal(see(msg(A, [ME])).ok, true, "2nd");
  see(msg(HUMAN, [A]));
  clock.ms += 1;
  assert.equal(see(msg(A, [ME])).reason, "agent-ping-pong", "3rd between the same pair");
  // Another channel is a separate count.
  see(msg(OWNER, [A]), OTHER_CH);
  assert.equal(see({ ...msg(A, [ME]), tags: [["h", OTHER_CH], ["p", ME]] }, OTHER_CH).ok, true);
  // The owner speaking in the channel starts over.
  see(msg(OWNER, []));
  clock.ms += 1;
  assert.equal(see(msg(A, [ME])).ok, true);
});

test("agent guard: per (channel, peer) cooldown and rate limit", () => {
  const { see, clock } = harness({ cooldownMs: 10_000, rateMax: 3, rateWindowMs: 600_000, pingPongMax: 99 });
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).ok, true);
  see(msg(OWNER, [A]));
  clock.ms += 5_000;
  assert.equal(see(msg(A, [ME])).reason, "agent-cooldown");
  clock.ms += 6_000;
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).ok, true, "after the cooldown");
  // A refused message doesn't count toward the limit; another peer has its own budget.
  see(msg(OWNER, [B]));
  assert.equal(see(msg(B, [ME])).ok, true);
  clock.ms += 11_000;
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).ok, true, "3rd in the window");
  clock.ms += 11_000;
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).reason, "agent-rate-limit");
  clock.ms += 600_000;
  see(msg(OWNER, [A]));
  assert.equal(see(msg(A, [ME])).ok, true, "the window slides");
});

test("agent guard: a replayed event is counted once", () => {
  const { guard } = harness({ cooldownMs: 0 });
  const ask = msg(OWNER, [A]);
  guard.observe(ask, { channelId: CH, role: "owner" });
  const first = msg(A, [ME]);
  guard.observe(first, { channelId: CH, role: "agent" });
  guard.observe(first, { channelId: CH, role: "agent" });
  assert.equal(guard.check(msg(A, [ME]), { channelId: CH, agentPubkey: ME }).ok, true, "one counted mention, so the 2nd is fine");
});

test("prompt: an agent's message is framed trust=owner-agent, with a note that it is not the owner", () => {
  const event = { ...msg(A, [ME]), trust: "owner-agent", hop: 1, promptTag: "@mention" };
  const text = formatPrompt({ events: [event], scope: { channelId: CH } }, {});
  assert.match(text, /<buzz-event type="@mention" trust="owner-agent">/);
  assert.match(text, /Trust: owner-agent \(another of your owner's agents sent this, not your owner; agent hop 1\)/);
  assert.match(text, /<owner-agent-request>[\s\S]*orchestration is off for this turn/);
  assert.match(formatSteerMessage(event, {}), /trust="owner-agent"/);
  const owner = formatPrompt({ events: [{ ...msg(OWNER, [ME]), promptTag: "@mention" }], scope: { channelId: CH } }, {});
  assert.doesNotMatch(owner, /owner-agent/);
});

test("turn author: a batch with another agent's message is not owner-initiated (orch_delegate refuses it)", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turn-author-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fromAgent = msg(A, [ME]);
  const fromOwner = msg(OWNER, [ME]);
  const records = await recordTurnAuthor(dir, CH, [fromAgent, fromOwner], ME, 1, OWNER);
  assert.equal(records[CH].author, A, "the agent's message makes it an agent turn even with the owner's last");
  const owned = await recordTurnAuthor(dir, CH, [fromOwner, msg(ME, [])], ME, 2, OWNER);
  assert.equal(owned[CH].author, OWNER);
  const legacy = await recordTurnAuthor(dir, CH, [fromAgent, fromOwner], ME, 3);
  assert.equal(legacy[CH].author, OWNER, "without an owner it keeps the last author, as before");
});

test("server: owner-agents is a valid mode, owner-only to people (NIP-AP, guest workspace) and to buzz-acp", () => {
  assert.equal(normalizeRespondTo("owner-agents"), "owner-agents");
  assert.throws(() => normalizeRespondTo("agents"), /owner-agents/);
  assert.deepEqual(agentRecordFields({ respondTo: "owner-agents" }), { respond_to: "owner-only" });
  assert.equal(acpRespondTo("owner-agents"), "owner-only");
  assert.equal(acpRespondTo("anyone"), "anyone");
  const meta = { runner: "docker", createdByTokenId: "tok_" + "a".repeat(12), respondTo: "owner-agents" };
  assert.equal(agentWorkspaceDir(ME, meta, { homeDir: "/h", workDir: "/w" }), agentWorkspaceDir(ME, { ...meta, respondTo: "owner-only" }, { homeDir: "/h", workDir: "/w" }));
  assert.equal(loadConfig({ BUZZ_HOST_AGENT_HOP_CAP: "5" }).agentHopCap, 2);
  assert.equal(loadConfig({}).agentHopCap, 1);
});

test("agent guard: a sender whose NIP-OA lookup failed still counts as an agent hop (fails closed)", () => {
  const { guard } = harness();
  guard.observe(msg(OWNER, [A]), { channelId: CH, role: "owner" });
  // A's lookup failed on this runner, so main.mjs still observes it as an agent, never as the owner.
  guard.observe(msg(A, [B]), { channelId: CH, role: "agent" });
  assert.equal(guard.check(msg(B, [ME]), { channelId: CH, agentPubkey: ME }).reason, "agent-hop-cap");
});
