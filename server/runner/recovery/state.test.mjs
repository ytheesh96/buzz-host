// TMPDIR=/tmp node --test server/runner/recovery/state.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_FAILOVERS,
  MAX_HOLDS,
  MAX_PENDING_RESUMES,
  MAX_REPLAY_BYTES,
  compactReplayEvents,
  deliveryIdFor,
  normalizeState,
  readRecoveryState,
  statePath,
  updateRecoveryState,
} from "./state.mjs";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "rec-state-"));
const quiet = { warn() {} };
const hold = (key, at = 1) => ({ holdKey: key, target: "claude", runtime: "claude", scope: "engine", untilMs: at + 1000, heldAtMs: at });
const resume = (key, at = 1) => ({ scopeKey: key, channelId: key.split("_")[0], resumeAtMs: at + 100, failedAtMs: at, holdKey: "claude:engine" });
const failover = (key, at = 1) => ({ scopeKey: key, primary: { target: "claude", runtime: "claude" }, backup: { target: "antigravity", runtime: "antigravity" }, startedAtMs: at });

test("state file: created 0600, persisted, and reloaded across a restart", async () => {
  const dir = await tmp();
  await updateRecoveryState(dir, (state) => {
    state.holds["claude:engine"] = hold("claude:engine");
    state.pendingResumes.c1 = { ...resume("c1"), mode: "replay", replayEvents: [{ id: "e1", content: "hi", pubkey: "p", extra: "dropped" }] };
    state.failovers.c2 = failover("c2");
  }, { now: 5 });
  const stat = await fs.stat(statePath(dir));
  assert.equal(stat.mode & 0o777, 0o600);
  const loaded = await readRecoveryState(dir, { now: 10 });
  assert.equal(loaded.schemaVersion, 1);
  assert.equal(loaded.updatedAtMs, 5);
  assert.equal(loaded.holds["claude:engine"].nextProbeAtMs, 1001, "nextProbeAtMs defaults to untilMs");
  assert.deepEqual(loaded.pendingResumes.c1.replayEvents, [{ id: "e1", pubkey: "p", content: "hi" }]);
  assert.equal(loaded.pendingResumes.c1.mode, "replay");
  assert.equal(loaded.failovers.c2.backup.target, "antigravity");
});

test("state file: missing, corrupt or truncated JSON reads as a clean empty state", async () => {
  const dir = await tmp();
  assert.deepEqual((await readRecoveryState(dir, { now: 1, log: quiet })).holds, {});
  await fs.writeFile(statePath(dir), '{"schemaVersion":1,"holds":{"a"');
  const state = await readRecoveryState(dir, { now: 1, log: quiet });
  assert.deepEqual([state.holds, state.pendingResumes, state.failovers], [{}, {}, {}]);
  // A write over a corrupt file starts clean rather than throwing.
  await updateRecoveryState(dir, (s) => { s.holds["claude:engine"] = hold("claude:engine"); }, { now: 2 });
  assert.ok((await readRecoveryState(dir)).holds["claude:engine"]);
  // Another schema version is not read as v1.
  await fs.writeFile(statePath(dir), JSON.stringify({ schemaVersion: 9, holds: { x: hold("x") } }));
  assert.deepEqual((await readRecoveryState(dir)).holds, {});
});

test("normalizeState: drops garbled entries (mismatched keys, no times, no targets)", () => {
  const state = normalizeState({
    schemaVersion: 1,
    holds: { a: hold("b"), c: { holdKey: "c", target: "claude" }, ok: hold("ok") },
    pendingResumes: { x: resume("y"), z: { scopeKey: "z", channelId: "z" }, good: resume("good") },
    failovers: { f: { scopeKey: "f", primary: {}, backup: { target: "hermes" } }, g: failover("g") },
  }, 1);
  assert.deepEqual(Object.keys(state.holds), ["ok"]);
  assert.deepEqual(Object.keys(state.pendingResumes), ["good"]);
  assert.deepEqual(Object.keys(state.failovers), ["g"]);
});

test("caps evict the oldest holds, resumes and failovers", async () => {
  const dir = await tmp();
  await updateRecoveryState(dir, (state) => {
    for (let i = 0; i < MAX_HOLDS + 5; i++) state.holds[`h${i}`] = hold(`h${i}`, i);
    for (let i = 0; i < MAX_PENDING_RESUMES + 5; i++) state.pendingResumes[`r${i}`] = resume(`r${i}`, i);
    for (let i = 0; i < MAX_FAILOVERS + 5; i++) state.failovers[`f${i}`] = failover(`f${i}`, i);
  });
  const state = await readRecoveryState(dir);
  assert.equal(Object.keys(state.holds).length, MAX_HOLDS);
  assert.equal(Object.keys(state.pendingResumes).length, MAX_PENDING_RESUMES);
  assert.equal(Object.keys(state.failovers).length, MAX_FAILOVERS);
  assert.ok(!state.holds.h0 && state.holds[`h${MAX_HOLDS + 4}`], "oldest hold evicted, newest kept");
  assert.ok(!state.pendingResumes.r0 && !state.failovers.f0);
});

test("replay batches: compact fields only, capped at 32 KiB (larger falls back to continue)", () => {
  assert.deepEqual(compactReplayEvents([{ id: "1", content: "x", tags: [["p", "a"]], sig: "s", seen: true }]), [{ id: "1", content: "x", tags: [["p", "a"]] }]);
  assert.equal(compactReplayEvents([{ id: "1", content: "y".repeat(MAX_REPLAY_BYTES) }]), null);
  const state = normalizeState({ schemaVersion: 1, pendingResumes: { k: { ...resume("k"), mode: "replay", replayEvents: [{ id: "1", content: "y".repeat(MAX_REPLAY_BYTES) }] } } }, 1);
  assert.equal(state.pendingResumes.k.mode, "continue");
  assert.deepEqual(state.pendingResumes.k.replayEvents, []);
});

test("deliveryIdFor is deterministic: scope:turn:reset:attempt", () => {
  const id = deliveryIdFor({ scopeKey: "c_r", failedTurnId: "turn-1", resetsAtMs: 99, attempt: 2 });
  assert.equal(id, "c_r:turn-1:99:2");
  assert.equal(deliveryIdFor({ scopeKey: "c_r", failedTurnId: "turn-1", resetsAtMs: 99, attempt: 2 }), id);
  assert.equal(deliveryIdFor({ scopeKey: "c", resetsAtMs: null }), "c:turn:unknown:0");
});
