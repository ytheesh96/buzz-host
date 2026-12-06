// TMPDIR=/tmp node --test server/quota-recovery.test.mjs
// buzz-host's quota-recovery settings (meta.json → runtime.env / sandbox env),
// guest limits, and the recovery.* RPCs (live runner, else the state file).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createRecoveryRpc,
  enforceGuestQuotaRecovery,
  hostRecoveryDir,
  normalizeQuotaRecovery,
  quotaRecoveryEnv,
  storedQuotaRecovery,
} from "./quota-recovery.mjs";
import { ADMIN_ONLY_METHODS, assertMethodAllowed, enforceGuestSettings } from "./auth.mjs";
import { readRecoveryState, updateRecoveryState } from "./runner/recovery/state.mjs";
import { loadConfig } from "./runner/config.mjs";
import { writeSandboxEnv } from "./sandbox/docker.mjs";

const CHANNEL = "77777777-7777-4777-8777-777777777777";

test("normalizeQuotaRecovery: auto-resume on by default (explicit false is off); validates runtime, model, profile and the native driver", () => {
  assert.deepEqual(normalizeQuotaRecovery(undefined, undefined, { runtime: "claude" }), { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  assert.equal(normalizeQuotaRecovery({}, undefined, { runtime: "claude" }).autoResume, true, "unset → on");
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "hermes" }, {}, { runtime: "claude" }).autoResume, true, "a stored value without autoResume → on");
  assert.equal(normalizeQuotaRecovery({ autoResume: false }, undefined, { runtime: "claude" }).autoResume, false, "explicit false → off");
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "hermes" }, { autoResume: false }, { runtime: "claude" }).autoResume, false, "a saved opt-out is kept");
  assert.equal(normalizeQuotaRecovery(undefined, { autoResume: false }, { runtime: "claude" }).autoResume, false);
  assert.deepEqual(
    normalizeQuotaRecovery({ autoResume: true, backupRuntime: "antigravity", backupModel: " gemini-3-pro " }, undefined, { runtime: "claude" }),
    { autoResume: true, backupRuntime: "antigravity", backupModel: "gemini-3-pro", backupProfile: "" },
  );
  assert.throws(() => normalizeQuotaRecovery({ backupRuntime: "claude" }, undefined, { runtime: "claude" }), /must be different from the primary/);
  assert.throws(() => normalizeQuotaRecovery({ backupRuntime: "gpt" }, undefined, { runtime: "claude" }), /Unknown backup runtime/);
  assert.throws(() => normalizeQuotaRecovery({ backupRuntime: "hermes", backupModel: "bad model!" }, undefined, { runtime: "claude" }), /Invalid backup model/);
  assert.throws(() => normalizeQuotaRecovery({ backupRuntime: "hermes", backupProfile: "../x" }, undefined, { runtime: "claude" }), /Invalid backup Hermes profile/);
  assert.throws(() => normalizeQuotaRecovery({ autoResume: "yes" }, undefined, { runtime: "claude" }), /true or false/);
  assert.throws(() => normalizeQuotaRecovery("on", undefined, { runtime: "claude" }), /must be an object/);
  // A backup profile only for a host Hermes backup; a model only with a backup.
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "hermes", backupProfile: "work" }, undefined, { runtime: "claude" }).backupProfile, "work");
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "hermes", backupProfile: "work" }, undefined, { runtime: "claude", runner: "docker" }).backupProfile, "");
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "antigravity", backupProfile: "work" }, undefined, { runtime: "claude" }).backupProfile, "");
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "", backupModel: "x" }, undefined, { runtime: "claude" }).backupModel, "");
  // Codex is never a backup, whatever the harness (it stays a valid primary).
  for (const harness of ["native", "acp"]) {
    assert.throws(() => normalizeQuotaRecovery({ backupRuntime: "codex" }, undefined, { runtime: "claude", harness, env: {} }), /codex can't be a backup runtime/);
  }
  assert.equal(normalizeQuotaRecovery({ backupRuntime: "claude" }, undefined, { runtime: "codex", harness: "acp", env: {} }).backupRuntime, "claude", "a Codex primary can have a backup");
});

test("a stored Codex backup (saved before backups excluded it) loads as no backup", () => {
  const saved = { autoResume: true, backupRuntime: "codex", backupModel: "gpt-5", backupProfile: "" };
  const none = { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" };
  assert.deepEqual(storedQuotaRecovery(saved), none);
  for (const harness of ["native", "acp"]) {
    assert.deepEqual(normalizeQuotaRecovery(undefined, saved, { runtime: "claude", harness, env: {} }), none);
    assert.deepEqual(normalizeQuotaRecovery({ autoResume: false }, saved, { runtime: "claude", harness, env: {} }), { ...none, autoResume: false });
  }
  assert.deepEqual(Object.values(quotaRecoveryEnv(saved)).filter((v) => v !== undefined), ["1"], "only auto-resume reaches runtime.env");
});

test("normalizeQuotaRecovery: an omitted value keeps the saved one; a primary that became the backup clears it", () => {
  const saved = { autoResume: true, backupRuntime: "hermes", backupModel: "opencode-go:x", backupProfile: "" };
  assert.deepEqual(normalizeQuotaRecovery(undefined, saved, { runtime: "claude" }), saved);
  assert.deepEqual(normalizeQuotaRecovery({ autoResume: false }, saved, { runtime: "claude" }), { ...saved, autoResume: false });
  assert.deepEqual(normalizeQuotaRecovery(undefined, saved, { runtime: "hermes" }), { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
});

test("runtime.env lines: auto-resume always explicit; backup lines only when set; the runner reads them back", () => {
  assert.deepEqual(quotaRecoveryEnv(undefined), { BUZZ_HOST_QUOTA_AUTO_RESUME: "1", BUZZ_HOST_QUOTA_BACKUP_RUNTIME: undefined, BUZZ_HOST_QUOTA_BACKUP_MODEL: undefined, BUZZ_HOST_QUOTA_BACKUP_PROFILE: undefined }, "unset → on");
  assert.equal(quotaRecoveryEnv({ autoResume: false }).BUZZ_HOST_QUOTA_AUTO_RESUME, "0", "the opt-out is written");
  assert.equal(loadConfig({ BUZZ_HOST_QUOTA_AUTO_RESUME: "0" }).quotaRecovery.autoResume, false);
  assert.equal(loadConfig({ BUZZ_HOST_QUOTA_AUTO_RESUME: "1" }).quotaRecovery.autoResume, true);
  const env = quotaRecoveryEnv({ autoResume: true, backupRuntime: "hermes", backupModel: "opencode-go:x", backupProfile: "work" });
  assert.deepEqual(env, { BUZZ_HOST_QUOTA_AUTO_RESUME: "1", BUZZ_HOST_QUOTA_BACKUP_RUNTIME: "hermes", BUZZ_HOST_QUOTA_BACKUP_MODEL: "opencode-go:x", BUZZ_HOST_QUOTA_BACKUP_PROFILE: "work" });
  const config = loadConfig({ BUZZ_HOST_RUNTIME: "claude", ...env });
  assert.deepEqual(config.quotaRecovery, { autoResume: true, backupRuntime: "hermes", backupModel: "opencode-go:x", backupProfile: "work", graceSecs: 30 });
  assert.equal(loadConfig({ BUZZ_HOST_RUNTIME: "hermes", BUZZ_HOST_QUOTA_BACKUP_RUNTIME: "hermes" }).quotaRecovery.backupRuntime, "", "the runner drops a backup equal to its primary");
  assert.deepEqual(loadConfig({}).quotaRecovery, { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "", graceSecs: 30 }, "a runtime.env with no line (written before the default) → on");
  assert.equal(loadConfig({ BUZZ_HOST_QUOTA_GRACE_SECS: "2" }).quotaRecovery.graceSecs, 30, "below the 5s minimum");
});

test("guest tokens: a backup only among the token's runtimes; never a host Hermes profile", () => {
  const session = { role: "guest", limits: { maxAgents: 2, maxConcurrency: 2, allowedRuntimes: ["claude", "hermes"], allowHostDesktop: false } };
  const base = { runtime: "claude", runner: "docker", concurrency: 2, respondTo: "owner-only", profile: "" };
  assert.throws(() => enforceGuestSettings(session, { ...base, quotaRecovery: { autoResume: true, backupRuntime: "antigravity", backupModel: "", backupProfile: "" } }), /Backup runtime "antigravity" is not enabled/);
  const ok = enforceGuestSettings(session, { ...base, quotaRecovery: { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "work" } });
  assert.deepEqual(ok.quotaRecovery, { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "" });
  assert.deepEqual(enforceGuestQuotaRecovery(undefined, session.limits), { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  // The recovery RPCs are owner methods (ownership is checked per agent), not admin-only.
  for (const method of ["recovery.status", "recovery.cancel", "recovery.releaseHold"]) {
    assert.equal(ADMIN_ONLY_METHODS.has(method), false, method);
    assert.doesNotThrow(() => assertMethodAllowed({ authenticated: true, role: "guest", limits: session.limits }, method));
    assert.throws(() => assertMethodAllowed({ authenticated: true, role: "delegate" }, method));
  }
});

test("buzz-host registers the recovery RPCs and persists quotaRecovery through settings", async () => {
  const source = await fs.readFile(new URL("./buzz-host.mjs", import.meta.url), "utf8");
  for (const method of ['"recovery.status"', '"recovery.cancel"', '"recovery.releaseHold"']) assert.ok(source.includes(`async ${method}(`), method);
  assert.match(source, /quotaRecovery: storedQuotaRecovery\(m\.quotaRecovery\)/, "settings.get returns it");
  assert.match(source, /respondTo, respondToAllowlist, quotaRecovery(?:, allowRuntimeSchedulers)? \},\s*session,/, "settings.set accepts it");
  assert.match(source, /\.\.\.quotaRecoveryEnv\(/, "runtime.env carries it");
  const deploy = await fs.readFile(new URL("../deploy.sh", import.meta.url), "utf8");
  assert.match(deploy, /^\s+quota-recovery\.mjs$/m, "deployed with the server");
});

test("sandbox env: the native runner in a container gets the settings (no host profile); acp gets none", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-sbx-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "key"), `${"1".repeat(64)}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", "a".repeat(64), "", "b".repeat(128)]));
  const pubkey = "c".repeat(64);
  const quotaRecovery = { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "work" };
  const read = async (meta) => {
    await writeSandboxEnv({ agentDir: dir, sandboxRunDir: path.join(dir, "run"), pubkey, meta, proxyToken: "t" });
    return fs.readFile(path.join(dir, "sandbox.env"), "utf8");
  };
  const native = await read({ runtime: "claude", harness: "native", community: "wss://r", owner: "a".repeat(64), quotaRecovery });
  assert.match(native, /^BUZZ_HOST_QUOTA_AUTO_RESUME=1$/m);
  assert.match(native, /^BUZZ_HOST_QUOTA_BACKUP_RUNTIME=hermes$/m);
  assert.doesNotMatch(native, /BUZZ_HOST_QUOTA_BACKUP_PROFILE/);
  const acp = await read({ runtime: "claude", harness: "acp", community: "wss://r", owner: "a".repeat(64), quotaRecovery });
  assert.doesNotMatch(acp, /BUZZ_HOST_QUOTA_/);
  assert.match(await read({ runtime: "claude", harness: "native", community: "wss://r", owner: "a".repeat(64) }), /^BUZZ_HOST_QUOTA_AUTO_RESUME=1$/m, "unset → on");
  assert.match(await read({ runtime: "claude", harness: "native", community: "wss://r", owner: "a".repeat(64), quotaRecovery: { autoResume: false } }), /^BUZZ_HOST_QUOTA_AUTO_RESUME=0$/m, "explicit false → off");
});

test("recovery RPCs: the live runner answers; a stopped (or acp) runner falls back to the state file", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rec-rpc-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const requests = [];
  const live = createRecoveryRpc({
    agentDir: dir,
    proxy: async (request) => {
      requests.push(request);
      if (request.op === "recovery_status") return { live: true, holds: [{ holdKey: "claude:engine" }], pendingResumes: [], failovers: [], checkedAtMs: 5 };
      if (request.op === "recovery_cancel") return { cancelledCount: 2 };
      return { releasedKeys: ["claude:engine"] };
    },
  });
  const status = await live.status({ harness: "native", settings: { autoResume: true } });
  assert.equal(status.live, true);
  assert.deepEqual(status.holds, [{ holdKey: "claude:engine" }]);
  assert.equal(status.settings.autoResume, true);
  assert.deepEqual(await live.cancel({ all: true }), { cancelledCount: 2 });
  assert.deepEqual(await live.cancel({ channelId: CHANNEL }), { cancelledCount: 2 });
  assert.deepEqual(await live.releaseHold({ runtime: "claude" }), { releasedKeys: ["claude:engine"] });
  assert.deepEqual(requests.map((r) => r.op), ["recovery_status", "recovery_cancel", "recovery_cancel", "recovery_release_hold"]);
  await assert.rejects(live.cancel({ channelId: "nope" }), /Invalid channel id/);
  await assert.rejects(live.releaseHold({}), /Name a hold, a runtime, or all/);
  await assert.rejects(live.releaseHold({ holdKey: "bad key" }), /Invalid hold key/);

  // Stopped runner: the file. An acp-proxy runner ("unknown op") reads the same way.
  await updateRecoveryState(dir, (state) => {
    state.holds["claude:engine"] = { holdKey: "claude:engine", target: "claude", runtime: "claude", scope: "engine", untilMs: Date.now() + 60_000, heldAtMs: 1 };
    state.pendingResumes[CHANNEL] = { scopeKey: CHANNEL, channelId: CHANNEL, holdKey: "claude:engine", resumeAtMs: Date.now() + 60_000, failedAtMs: 1, mode: "replay", replayEvents: [{ id: "e", content: "secret" }] };
  });
  for (const proxy of [async (_r, notRunning) => notRunning, async () => ({ error: "unknown op" })]) {
    const stopped = createRecoveryRpc({ agentDir: dir, proxy });
    const s = await stopped.status({ harness: "native" });
    assert.equal(s.live, false);
    assert.deepEqual(s.holds.map((h) => [h.holdKey, h.active]), [["claude:engine", true]]);
    assert.equal(s.pendingResumes[0].replayEvents, 1, "a count, not message bodies");
  }
  const stopped = createRecoveryRpc({ agentDir: dir, proxy: async (_r, notRunning) => notRunning });
  assert.deepEqual(await stopped.releaseHold({ holdKey: "claude:engine" }), { releasedKeys: ["claude:engine"] });
  assert.deepEqual(await stopped.cancel({ channelId: CHANNEL }), { cancelledCount: 1 });
  const state = await readRecoveryState(dir);
  assert.deepEqual([state.holds, state.pendingResumes], [{}, {}]);

  // A sandboxed agent's state lives in its container: nothing to read on the host.
  assert.equal(hostRecoveryDir(dir, { runner: "docker" }), "");
  const sandboxed = createRecoveryRpc({ agentDir: "", proxy: async (_r, notRunning) => notRunning });
  assert.deepEqual((await sandboxed.status()).holds, []);
  assert.deepEqual(await sandboxed.cancel({ all: true }), { cancelledCount: 0 });
  assert.deepEqual(storedQuotaRecovery(null), { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  assert.equal(storedQuotaRecovery({ autoResume: false }).autoResume, false);
});
