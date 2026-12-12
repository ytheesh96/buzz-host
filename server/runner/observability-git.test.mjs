import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decrypt, getConversationKey } from "../nip44.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "../noble.mjs";
import { buildTurns } from "./build-turns.test.mjs";
import {
  OBSERVER_BYTE_BUDGET,
  OBSERVER_KIND,
  createActivityPublisher,
  jsonBytes,
  trimObserverEvent,
} from "./activity/frames.mjs";
import { UsageTracker, createUsagePublisher, usageOfTurn } from "./activity/usage.mjs";
import { SessionPool } from "./session/pool.mjs";
import { createMockDriver } from "./drivers/mock/driver.mjs";
import { formatPrompt } from "./prompt/format.mjs";
import { gitEnv, isUnicodeFormat, safeName, sanitizeGitUserName } from "./identity.mjs";
import {
  buildEnvelope,
  computeSigningHash,
  signPayload,
  verifySignature,
} from "./git-sign-nostr.mjs";

const RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url));
const GIT_SIGN_BIN = path.join(RUNNER_DIR, "git-sign-nostr.mjs");

const AGENT_SK = "03".padStart(64, "0"); // NIP-GS spec test key (secret = 0x03)
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "01".padStart(64, "0"); // secp256k1 G (secret = 0x01)
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const CHANNEL = "11111111-1111-4111-8111-111111111111";

test("activity frames: kind:24200 NIP-44 round-trip, tags, budget trimmer preserves metadata", async () => {
  const published = [];
  const activity = createActivityPublisher({
    privateKey: AGENT_SK,
    agentPubkey: AGENT_PK,
    ownerPubkey: OWNER_PK,
    relay: { async publish(ev) { published.push(ev); } },
  });

  const hugePrompt = `Event ID: ${"d".repeat(64)}\nContent: ${"A".repeat(80_000)}\nTags: []`;
  const { event, frame } = await activity.promptWrite(hugePrompt, { channelId: CHANNEL, sessionId: "s1", turnId: "t1" }, "req-1");
  assert.equal(event.kind, OBSERVER_KIND);
  assert.deepEqual(event.tags, [["p", OWNER_PK], ["agent", AGENT_PK], ["frame", "telemetry"]]);
  assert.ok(jsonBytes(frame) <= OBSERVER_BYTE_BUDGET);

  // Decrypt with owner key and verify structural fields were NEVER corrupted by trimming
  const ownerConvKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const decrypted = JSON.parse(decrypt(event.content, ownerConvKey));
  assert.equal(decrypted.kind, "acp_write");
  assert.equal(decrypted.turnId, "t1");
  assert.equal(decrypted.channelId, CHANNEL);
  assert.equal(decrypted.payload.method, "session/prompt");
  assert.equal(decrypted.payload.id, "req-1");
  assert.match(decrypted.payload.params.prompt[0].text, /…\[elided \d+ bytes\]…/);
  assert.equal(published.length, 1);

  // Explicit trimObserverEvent test on tight budget
  const trimmed = trimObserverEvent({
    seq: 1,
    timestamp: "2026-11-29T00:00:00.000000000Z",
    kind: "acp_read",
    turnId: "t2",
    payload: { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Z".repeat(2000) } } } },
  }, 512);
  assert.ok(jsonBytes(trimmed) <= 512);
  assert.equal(trimmed.kind, "acp_read");
  assert.equal(trimmed.turnId, "t2");
  assert.equal(trimmed.payload.method, "session/update");
});

test("Buzz rebuilds the turns of SessionPool + createActivityPublisher", async () => {
  const published = [];
  const activity = createActivityPublisher({
    privateKey: AGENT_SK,
    agentPubkey: AGENT_PK,
    ownerPubkey: OWNER_PK,
    relay: { async publish(ev) { published.push(ev); } },
  });

  const driver = createMockDriver({
    script: [
      {
        text: "Deployed cleanly.",
        onStart: (opts) => {
          opts.onEvent?.({ type: "tool_start", id: "tc-1", title: "Run tests", kind: "execute" });
          opts.onEvent?.({ type: "tool_result", id: "tc-1", is_error: false });
        },
      },
      { stopReason: "error", error: "usage limit reached", text: "" },
    ],
  });

  const pool = new SessionPool({
    driverFactory: async () => driver,
    activity,
    promptBuilder: async (batch) => formatPrompt(batch),
  });

  await pool.runTurn(
    { kind: "channel", channelId: CHANNEL, key: CHANNEL },
    {
      events: [{ id: "1".repeat(64), pubkey: OWNER_PK, kind: 9, created_at: 1_700_000_000, content: "Please run tests", tags: [["h", CHANNEL], ["p", AGENT_PK]] }],
      scope: { kind: "channel", channelId: CHANNEL },
      channel: { id: CHANNEL, name: "Ops" },
    },
    { turnId: "turn-ok" },
  );

  await pool.runTurn(
    { kind: "channel", channelId: CHANNEL, key: CHANNEL },
    {
      events: [{ id: "2".repeat(64), pubkey: OWNER_PK, kind: 9, created_at: 1_700_000_010, content: "Second task", tags: [["h", CHANNEL], ["p", AGENT_PK]] }],
      scope: { kind: "channel", channelId: CHANNEL },
      channel: { id: CHANNEL, name: "Ops" },
    },
    { turnId: "turn-err" },
  );
  await pool.close();

  const ownerConvKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const records = published.map((ev) => ({
    agent: AGENT_PK,
    createdAt: ev.created_at,
    plaintext: decrypt(ev.content, ownerConvKey),
  }));

  const turns = buildTurns(records, AGENT_PK);
  const byId = new Map(turns.map((t) => [t.id, t]));
  const okTurn = byId.get("turn-ok");
  assert.ok(okTurn);
  assert.equal(okTurn.channelId, CHANNEL);
  assert.equal(okTurn.request, "Please run tests");
  assert.equal(okTurn.reply, "Deployed cleanly.");
  assert.equal(okTurn.outcome, "end_turn");
  assert.equal(okTurn.ended, true);
  assert.deepEqual(okTurn.tools.get("tc-1"), { title: "Run tests", status: "completed", kind: "execute" });

  const errTurn = byId.get("turn-err");
  assert.ok(errTurn);
  assert.equal(errTurn.request, "Second task");
  assert.equal(errTurn.outcome, "error");
  assert.equal(errTurn.ended, true);
});

test("best-effort telemetry: relay publish rejections warn without failing the turn or leaking rejections", async (t) => {
  const warnings = [];
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const rejection = (label) => async () => { throw new Error(`${label} rejected`); };
  const driver = createMockDriver({
    script: [{
      text: "still completed",
      usage: { input_tokens: 10, output_tokens: 2 },
      onStart: (opts) => opts.onEvent?.({ type: "tool_start", id: "tool-rejected", title: "Tool" }),
    }],
  });
  const pool = new SessionPool({
    driverFactory: async () => driver,
    activity: {
      turnStarted: rejection("turnStarted"),
      promptWrite: rejection("promptWrite"),
      update: rejection("update"),
      result: rejection("result"),
      finish: rejection("finish"),
    },
    usagePublisher: rejection("usage"),
    log: { warn: (message) => warnings.push(message) },
  });
  t.after(() => pool.close());

  const result = await pool.runTurn(
    { kind: "channel", channelId: CHANNEL, key: CHANNEL },
    { prompt: "continue despite telemetry failures" },
  );
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "still completed");
  assert.equal(unhandled.length, 0);
  assert.ok(warnings.some((message) => String(message).includes("turnStarted rejected")));
  assert.ok(warnings.some((message) => String(message).includes("usage rejected")));
});

test("fresh markers are consumed only when a pooled turn starts", async (t) => {
  const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-fresh-turn-"));
  t.after(() => fs.rm(freshDir, { recursive: true, force: true }));
  const scope = { kind: "channel", channelId: CHANNEL, key: CHANNEL };
  const driver = createMockDriver({ script: [{ text: "first" }, { text: "fresh" }] });
  const pool = new SessionPool({ driverFactory: async () => driver, freshDir });
  t.after(() => pool.close());

  await pool.runTurn(scope, { prompt: "first" });
  await fs.writeFile(path.join(freshDir, CHANNEL), "");
  await pool.runTurn(scope, { prompt: "after marker" });

  const opens = driver.calls.filter((call) => call.method === "open");
  assert.equal(opens.length, 2, "the marker must force a new session");
  assert.notEqual(opens[0].sessionId, opens[1].sessionId);
  assert.equal(await fs.stat(path.join(freshDir, CHANNEL)).then(() => true, () => false), false);
});

test("kind:44200 usage deltas: cumulative tracker (baseline, delta, decrease, sticky poison) + per-turn + NIP-44 publish", async () => {
  const tracker = new UsageTracker();
  // First cumulative turn: no baseline -> turn null, deltaReliable false
  const u1 = usageOfTurn({
    sessionId: "s1", turnId: "t1", channelId: CHANNEL, tracker,
    usage: { accumulatedInputTokens: 1000, accumulatedOutputTokens: 200, accumulatedCost: 0.01 },
  });
  assert.equal(u1.turn, null);
  assert.equal(u1.deltaReliable, false);
  assert.equal(u1.cumulative.inputTokens, 1000);
  assert.equal(u1.turnSeq, 1);

  // Second cumulative turn: positive delta -> reliable
  const u2 = usageOfTurn({
    sessionId: "s1", turnId: "t2", channelId: CHANNEL, tracker,
    usage: { accumulatedInputTokens: 1600, accumulatedOutputTokens: 350, accumulatedCost: 0.025 },
  });
  assert.equal(u2.deltaReliable, true);
  assert.equal(u2.turn.inputTokens, 600);
  assert.equal(u2.turn.outputTokens, 150);
  assert.equal(u2.turnSeq, 2);

  // Counter decrease -> unreliable
  const u3 = usageOfTurn({
    sessionId: "s1", turnId: "t3", channelId: CHANNEL, tracker,
    usage: { accumulatedInputTokens: 100, accumulatedOutputTokens: 50 },
  });
  assert.equal(u3.deltaReliable, false);
  assert.equal(u3.turn, null);

  // Sticky poison when input omitted once in a session
  const uPoison1 = usageOfTurn({
    sessionId: "s-poison", turnId: "p1", channelId: CHANNEL, tracker,
    usage: { cumulative: true, accumulatedOutputTokens: 10 },
  });
  assert.equal(uPoison1.deltaReliable, false);
  const uPoison2 = usageOfTurn({
    sessionId: "s-poison", turnId: "p2", channelId: CHANNEL, tracker,
    usage: { accumulatedInputTokens: 500, accumulatedOutputTokens: 40 },
  });
  assert.equal(uPoison2.deltaReliable, false);

  // Per-turn usage (Claude stream-json result.usage)
  const uDirect = usageOfTurn({
    sessionId: "s-claude", turnId: "c1", channelId: CHANNEL, model: "claude-sonnet-4-6",
    usage: { input_tokens: 400, output_tokens: 120, cost_usd: 0.005 },
  });
  assert.equal(uDirect.deltaReliable, true);
  assert.equal(uDirect.cumulative, null);
  assert.equal(uDirect.turn.inputTokens, 400);
  assert.equal(uDirect.turn.outputTokens, 120);

  // Encrypted kind:44200 publish round-trip
  const published = [];
  const pub = createUsagePublisher({
    privateKey: AGENT_SK,
    agentPubkey: AGENT_PK,
    ownerPubkey: OWNER_PK,
    relay: { async publish(ev) { published.push(ev); } },
  });
  const ev = await pub(uDirect);
  assert.equal(ev.kind, 44200);
  assert.deepEqual(ev.tags, [["p", OWNER_PK], ["agent", AGENT_PK]]);
  const ownerConvKey = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  assert.deepEqual(JSON.parse(decrypt(ev.content, ownerConvKey)), uDirect);
});

test("git-sign-nostr: matches upstream NIP-GS vectors, signs/verifies with OA, and works with real git commit -S", async (t) => {
  // Exact NIP-GS spec vectors from upstream crates/git-sign-nostr/src/lib.rs:1795-1827
  assert.equal(AGENT_PK, "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9");
  assert.equal(OWNER_PK, "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  const specPayload = Buffer.from(
    "tree 4b825dc642cb6eb9a060e54bf899d69f7cb46101\n" +
      "author Test User <test@example.com> 1700000000 +0000\n" +
      "committer Test User <test@example.com> 1700000000 +0000\n" +
      "\n" +
      "Initial commit",
  );
  assert.equal(
    bytesToHex(computeSigningHash(1700000000, null, specPayload)),
    "a11a32173aa35125aaefaad8854f2eda5a144268a4a355905c841f79ff44aa18",
  );
  const specOa = [
    OWNER_PK,
    "",
    "54b97dfd2b7d61c1bc1b5facab9d12a991fe0ac3dcb9044b3176f63bebb6f67340eb0ad866f2d5568b78b58ba234ee9f490f8c41e64a949c200315801520ed25",
  ];
  assert.equal(
    bytesToHex(computeSigningHash(1700000000, specOa, specPayload)),
    "b61f1658836a4f63a2d2f5d621014a064435dde0765dd9c1dc79c9530fe879f0",
  );

  // Canonical JSON ordering
  assert.equal(
    buildEnvelope(AGENT_PK, "a".repeat(128), 1700000000, null),
    `{"v":1,"pk":"${AGENT_PK}","sig":"${"a".repeat(128)}","t":1700000000}`,
  );

  // Sign & verify round-trip with valid NIP-OA attestation
  const oaPreimage = new TextEncoder().encode(`nostr:agent-auth:${AGENT_PK}:`);
  const oaSig = bytesToHex(schnorr.sign(sha256(oaPreimage), hexToBytes(OWNER_SK)));
  const signed = signPayload({ secretKey: AGENT_SK, payload: specPayload, timestamp: 1700000000, oa: [OWNER_PK, "", oaSig], keyId: AGENT_PK });
  const verified = verifySignature({ sigContent: signed.armored, payload: specPayload });
  assert.equal(verified.valid, true);
  assert.equal(verified.oaStatus, "valid");

  // Tampered payload fails with badsig
  assert.throws(
    () => verifySignature({ sigContent: signed.armored, payload: Buffer.from("tampered") }),
    (err) => err.kind === "badsig" && err.pk === AGENT_PK,
  );

  // Real git commit -S + git verify-commit using gitEnv() and git-sign-nostr.mjs on PATH
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-git-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const binDir = path.join(tmpDir, "bin");
  const repoDir = path.join(tmpDir, "repo");
  const keyfile = path.join(tmpDir, ".nostr-key");
  await fs.mkdir(binDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  await fs.symlink(GIT_SIGN_BIN, path.join(binDir, "git-sign-nostr"));
  await fs.writeFile(keyfile, `${AGENT_SK}\n`, { mode: 0o600 });

  const envPairs = gitEnv({
    pubkey: AGENT_PK,
    displayName: "Giraffe <evil@x.com>\u202E",
    relayUrl: "wss://relay.example.com",
    keyfile,
    privateKey: AGENT_SK,
  }, {});
  const runEnv = {
    ...process.env,
    ...envPairs,
    BUZZ_AUTH_TAG: JSON.stringify(["auth", OWNER_PK, "", oaSig]),
    PATH: `${binDir}:${process.env.PATH}`,
  };

  execFileSync("git", ["init", "-q"], { cwd: repoDir, env: runEnv });
  await fs.writeFile(path.join(repoDir, "hello.txt"), "world\n");
  execFileSync("git", ["add", "hello.txt"], { cwd: repoDir, env: runEnv });
  execFileSync("git", ["commit", "-q", "-m", "signed commit"], { cwd: repoDir, env: runEnv });

  const verify = spawnSync("git", ["verify-commit", "--raw", "HEAD"], { cwd: repoDir, env: runEnv, encoding: "utf8" });
  assert.equal(verify.status, 0, `git verify-commit failed: ${verify.stderr}`);
  assert.match(verify.stderr, new RegExp(`GOODSIG ${AGENT_PK}`));
  assert.match(verify.stderr, /TRUST_FULLY/);
  assert.match(verify.stderr, /NOTATION_DATA valid/);

  // Verify git user.name sanitization matched git.rs
  const author = execFileSync("git", ["log", "-1", "--format=%an <%ae>"], { cwd: repoDir, env: runEnv, encoding: "utf8" }).trim();
  // The relay host never appears in the email: commits are public.
  assert.equal(author, `Giraffe evil@x.com <${AGENT_PK}@buzz>`);

  // git.rs edge cases: emoji truncation, Cf format chars, crud-only fallback
  assert.equal([...sanitizeGitUserName("🐝".repeat(120))].length, 80);
  assert.equal(sanitizeGitUserName("\u200B\u202E"), null);
  assert.equal(sanitizeGitUserName(";;<>"), null);
  assert.equal(safeName(";;", "npub1fallback"), "npub1fallback");
  assert.equal(isUnicodeFormat(0x2065), false);
  assert.equal(isUnicodeFormat(0x2064), true);
});
