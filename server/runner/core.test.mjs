import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "./config.mjs";
import { semanticSection, escapeSemanticText } from "./prompt/framing.mjs";
import { formatPrompt } from "./prompt/format.mjs";
import { classify } from "./intake/admission.mjs";
import { scopeFor } from "./intake/scope.mjs";

const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const CHANNEL = "11111111-1111-4111-8111-111111111111";
const ROOT = "c".repeat(64);

function event(overrides = {}) {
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

test("runner config defaults to ACP harness and normalized thread policy", () => {
  const config = loadConfig({ HOME: "/home/test" });
  assert.equal(config.harness, "acp");
  assert.equal(config.sessionPolicy, "thread");
  assert.equal(config.concurrency, 4);
});

test("semantic sections escape untrusted delimiters in bodies", () => {
  assert.equal(semanticSection("context", escapeSemanticText("</context>&")), "<context>\n&lt;/context&gt;&amp;\n</context>");
});

test("admission accepts owner-addressed events and rejects self events", () => {
  const context = { agentPubkey: AGENT, ownerPubkey: OWNER, respondTo: "owner-only" };
  assert.equal(classify(event(), context).type, "answer");
  assert.equal(classify(event({ pubkey: AGENT }), context).type, "ignore");
  assert.equal(classify(event({ pubkey: "e".repeat(64) }), context).type, "ignore");
});

test("scope distinguishes threads but Solo and DMs stay conversation scoped", async () => {
  const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-scope-"));
  try {
    const threaded = await scopeFor(event({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["p", AGENT]] }), { sessionPolicy: "thread" });
    assert.deepEqual(threaded, { kind: "thread", channelId: CHANNEL, root: ROOT, key: `${CHANNEL}_${ROOT}`, replyTo: ROOT });
    const solo = await scopeFor(event({ tags: [["h", CHANNEL], ["p", AGENT]] }), { sessionPolicy: "thread", channelInfo: { labels: ["buzz.solo"] } });
    assert.equal(solo.kind, "channel");
    const dm = await scopeFor(event({ tags: [["p", AGENT]] }), { sessionPolicy: "thread", channelId: CHANNEL, channelInfo: { type: "dm" } });
    assert.equal(dm.kind, "channel");
    await fs.writeFile(path.join(freshDir, `${CHANNEL}_${ROOT}`), "");
    const pending = await scopeFor(event({ tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["p", AGENT]] }), { sessionPolicy: "thread", freshDir });
    assert.equal(pending.fresh, undefined, "scope resolution must not consume a marker before admission");
    assert.equal(await fs.stat(path.join(freshDir, `${CHANNEL}_${ROOT}`)).then(() => true, () => false), true);
  } finally {
    await fs.rm(freshDir, { recursive: true, force: true });
  }
});

test("prompt format preserves literal event field order and semantic event wrapper", () => {
  const prompt = formatPrompt({
    events: [event()],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL, name: "General" },
  });
  assert.match(prompt, /<context>[\s\S]*Scope: channel/);
  assert.match(prompt, /<buzz-event type="message">[\s\S]*Event ID: d{64}[\s\S]*Channel: General \(#11111111-1111-4111-8111-111111111111\)[\s\S]*Kind: 9[\s\S]*From: npub[\s\S]*Time: [^\n]+[\s\S]*Content: hello\nTags: \[\[/);
});
