// Native ACP driver (Hermes + Antigravity) and multi-runtime switchover:
// the acp-proxy quirk matrix that applies to ACP runtimes, against a
// scripted fake adapter (testing/fake-acp.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decrypt, getConversationKey } from "../../../nip44.mjs";
import { bytesToHex, hexToBytes, schnorr } from "../../../noble.mjs";
import { signEvent } from "../../../attention-relay.mjs";
import { buildTurns } from "../../build-turns.test.mjs";
import { probe } from "../../../catalog.mjs";
import { writeSandboxEnv } from "../../../sandbox/docker.mjs";
import { createRunner } from "../../main.mjs";
import { CODEX_UNSUPPORTED } from "../registry.mjs";
import { createMockDriver } from "../mock/driver.mjs";
import { SessionPool } from "../../session/pool.mjs";
import { applyModelEffortToSession } from "../../session/picks.mjs";
import { forgetSessionChats, latestSessionFor, readChatSettings, readModelRestore, readSessionChats, setChatSetting, touchSessionChat, writeSessionChat } from "../../session/chat-settings.mjs";
import { chatTarget, effectiveTarget, historyLines, switchChatRuntime, takeChatHandoff } from "../../session/runtimes.mjs";
import { createAcpDriver, mcpServersFor } from "./driver.mjs";
import { answerAdapterRequest, maskSecrets } from "./process.mjs";
import { detectAcpLimit, isHermesReasoningReplay, LIMIT_ERROR_CODE, AUTH_ERROR_CODE } from "./session.mjs";
import {
  DEFERRED_REASON,
  defaultHermesProfile,
  ensureHermesProfile,
  hermesProfiles,
  nativeRuntimeStatus,
  parseTarget,
  resolveTarget,
  runtimeTitle,
} from "./targets.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "testing", "fake-acp.mjs");
const AGENT_SK = "11".repeat(32);
const AGENT_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(AGENT_SK)));
const OWNER_SK = "22".repeat(32);
const OWNER_PK = bytesToHex(schnorr.getPublicKey(hexToBytes(OWNER_SK)));
const SOLO = "55555555-5555-4555-8555-555555555555";
const SOLO_INFO = { id: SOLO, name: "Solo", labels: ["buzz.solo"] };
const quiet = { warn() {}, error() {}, log() {}, debug() {} };

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, { timeoutMs = 5_000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(stepMs);
  }
  return false;
}

async function tmpdir(t, prefix = "acp-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** The fake's log so far. It may be writing right now: a long line can be there in part, and isn't read yet. */
async function readLog(file) {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("readLog leaves out a line that is still being written", async (t) => {
  const file = path.join(await tmpdir(t, "acp-log-"), "fake.jsonl");
  await fs.writeFile(file, '{"n":1}\n{"n":2,"te');
  assert.deepEqual(await readLog(file), [{ n: 1 }]);
});

/** Env that points every ACP target at the fake adapter (the sandbox/test override vector). */
function fakeEnv(dir, { script = {}, targets = ["hermes", "antigravity"], extra = {} } = {}) {
  const log = path.join(dir, "fake.jsonl");
  return {
    log,
    env: {
      ...process.env,
      HOME: dir,
      XDG_RUNTIME_DIR: path.join(dir, "run"),
      BUZZ_HOST_AGENT: AGENT_PK,
      BUZZ_HOST_ADAPTERS_JSON: JSON.stringify(Object.fromEntries(targets.map((target) => [target, [process.execPath, FAKE]]))),
      FAKE_ACP_LOG: log,
      FAKE_ACP_SCRIPT: JSON.stringify(script),
      ...extra,
    },
  };
}

function driverFor(t, target, env, options = {}) {
  const driver = createAcpDriver({ target, env, ensureProfile: async () => ({ ok: true }), log: quiet, cancelGraceMs: 200, killGraceMs: 200, ...options });
  t.after(() => driver.shutdown());
  return driver;
}

const AGY_OPTIONS = [
  { id: "model", category: "model", currentValue: "gemini-flash", options: [{ value: "gemini-flash", name: "Flash" }, { value: "gemini-pro", name: "Pro" }] },
  { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];

// ---------- targets ----------

test("targets: parse/format, deferred runtimes, Hermes profiles, binary resolution and agent markers", async (t) => {
  const home = await tmpdir(t);
  assert.deepEqual(parseTarget("hermes:career-lead"), { runtime: "hermes", profile: "career-lead", target: "hermes:career-lead" });
  assert.deepEqual(parseTarget("Hermes:default"), { runtime: "hermes", profile: "", target: "hermes" });
  assert.equal(parseTarget("claude:x"), null);
  assert.equal(parseTarget("nope"), null);
  assert.equal(runtimeTitle("hermes:career-lead"), "Hermes (career-lead)");

  // Deferred: parses (a legacy chat-settings entry never crashes) but is never available.
  for (const runtime of ["codex", "pi", "goose"]) {
    const spec = resolveTarget(runtime, { env: { HOME: home } });
    assert.equal(spec.available, false);
    assert.equal(spec.deferred, true);
    assert.equal(spec.reason, DEFERRED_REASON);
  }
  assert.deepEqual(nativeRuntimeStatus("codex", { env: { HOME: home } }), { id: "codex", title: "Codex", available: false, reason: DEFERRED_REASON });

  // Not installed → unavailable with a reason; installed → hermes-acp + env.
  assert.equal(resolveTarget("hermes", { env: { HOME: home, PATH: "" } }).available, false);
  const bin = path.join(home, ".local", "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "hermes-acp"), "#!/bin/sh\n", { mode: 0o755 });
  const hermes = resolveTarget("hermes", { env: { HOME: home, PATH: "" } });
  assert.equal(hermes.available, true);
  assert.equal(hermes.command, path.join(bin, "hermes-acp"));
  assert.equal(hermes.env.HERMES_ACP_SKIP_CONFIGURED_MCP, "1");
  assert.equal(hermes.startsInFolder, false, "Hermes keeps the agent's cwd");
  assert.equal(hermes.compactDefault, "compress");

  // Profiles: ~/.hermes/profiles/<name>/{profile,config}.yaml; HERMES_HOME per profile.
  assert.equal(resolveTarget("hermes:career-lead", { env: { HOME: home, PATH: "" } }).available, false);
  const profileDir = path.join(home, ".hermes", "profiles", "career-lead");
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, "config.yaml"), "model: x\n");
  const profiled = resolveTarget("hermes:career-lead", { env: { HOME: home, PATH: "" } });
  assert.equal(profiled.available, true);
  assert.equal(profiled.env.HERMES_HOME, profileDir);
  assert.deepEqual(hermesProfiles({ HOME: home }), ["career-lead"]);
  // An agent running on a profile that moves a chat to the default profile drops the inherited home.
  const onProfile = { HOME: home, PATH: "", BUZZ_HOST_HERMES_PROFILE: "career-lead", HERMES_HOME: profileDir };
  assert.equal(defaultHermesProfile(onProfile), "career-lead");
  assert.equal(resolveTarget("hermes", { env: onProfile }).env.HERMES_HOME, null);

  // Antigravity: mise install path → `agy acp --dangerously-skip-permissions`, starts in folder + extra dirs.
  const mise = path.join(home, ".local", "share", "mise", "installs", "antigravity-cli", "latest");
  await fs.mkdir(mise, { recursive: true });
  await fs.writeFile(path.join(mise, "agy"), "#!/bin/sh\n", { mode: 0o755 });
  const agy = resolveTarget("antigravity", { env: { HOME: home, PATH: "" } });
  assert.equal(agy.command, path.join(mise, "agy"));
  assert.deepEqual(agy.args, ["acp", "--dangerously-skip-permissions"]);
  assert.equal(agy.startsInFolder, true);
  assert.equal(agy.extraDirs, true);
  assert.equal(agy.compactDefault, "compact");
});

test("targets: ensure_hermes_profile asks buzz-host over attention.sock; tolerates a missing handler; skipped in a sandbox", async (t) => {
  const dir = await tmpdir(t, "acp-sock-");
  const sock = path.join(dir, "a.sock");
  const seen = [];
  let answer = { result: { ok: true } };
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      seen.push(JSON.parse(chunk.trim()));
      socket.write(`${JSON.stringify(answer)}\n`);
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  t.after(() => server.close());
  const env = { BUZZ_HOST_AGENT: AGENT_PK };
  assert.deepEqual(await ensureHermesProfile("career-lead", { env, sock, log: quiet }), { ok: true });
  assert.deepEqual(seen[0], { pubkey: AGENT_PK, name: "_ensure_hermes_profile", args: { profile: "career-lead" } });
  answer = { error: "No tool _ensure_hermes_profile" };
  assert.deepEqual(await ensureHermesProfile("x", { env, sock, log: quiet }), { skipped: true });
  answer = { error: "plugin install failed" };
  await assert.rejects(ensureHermesProfile("x", { env, sock, log: quiet }), /plugin install failed/);
  assert.deepEqual(await ensureHermesProfile("x", { env: { ...env, BUZZ_HOST_SANDBOX: "1" }, sock, log: quiet }), { skipped: true });
  assert.deepEqual(await ensureHermesProfile("x", { env, sock: path.join(dir, "missing.sock"), log: quiet }), { skipped: true });
});

// ---------- driver protocol ----------

test("ACP driver: v1 handshake, Hermes cwd pinning + env, MCP secret scrubbing, ensure-profile once per target", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir, { targets: ["hermes:career-lead"] });
  const profileDir = path.join(dir, ".hermes", "profiles", "career-lead");
  const ensured = [];
  const driver = driverFor(t, "hermes:career-lead", env, { ensureProfile: async (profile) => { ensured.push(profile); return {}; } });
  assert.equal(driver.capabilities.steer, false, "mid-turn messages are queued, never folded");
  assert.equal(driver.capabilities.systemPrompt, false);
  const workspace = path.join(dir, "agent-ws");
  const chatFolder = path.join(dir, "chat");
  await fs.mkdir(workspace);
  await fs.mkdir(chatFolder);
  const mcp = { name: "buzz", command: "/opt/mcp/buzz", env: [{ name: "BUZZ_PRIVATE_KEY", value: AGENT_SK }, { name: "BUZZHOST_CHAT", value: SOLO }] };
  const a = await driver.open({ cwd: chatFolder, agentWorkspace: workspace, additionalDirectories: [chatFolder], mcp });
  const b = await driver.open({ cwd: chatFolder, agentWorkspace: workspace, mcp });
  assert.notEqual(a.sessionId, b.sessionId);
  assert.deepEqual(ensured, ["career-lead"], "the profile is prepared once, before the first spawn");
  const entries = await readLog(log);
  const launches = entries.filter((e) => e.type === "launch");
  assert.equal(launches.length, 1, "one adapter process per target");
  assert.equal(launches[0].env.HERMES_HOME, profileDir);
  assert.equal(launches[0].env.HERMES_ACP_SKIP_CONFIGURED_MCP, "1");
  assert.equal(launches[0].env.BUZZ_MANAGED_AGENT, AGENT_PK, "agent markers reach the adapter (guards key on them)");
  assert.equal(launches[0].cwd, workspace);
  const init = entries.find((e) => e.message?.method === "initialize").message.params;
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.clientInfo, { name: "buzz-host", version: "1" });
  const news = entries.filter((e) => e.type === "session/new");
  assert.equal(news[0].cwd, workspace, "Hermes keeps the agent's own cwd (the gateway keys identity on it)");
  assert.equal(news[0].additionalDirectories, null, "no additionalDirectories for Hermes");
  assert.deepEqual(news[0].mcpServers, [{ name: "buzz", command: "/opt/mcp/buzz", args: [], env: [{ name: "BUZZHOST_CHAT", value: SOLO }] }]);
  assert.ok(!JSON.stringify(entries).includes(AGENT_SK), "BUZZ_PRIVATE_KEY never reaches the adapter's MCP config");
  assert.deepEqual(mcpServersFor({ command: "x", env: { BUZZ_PRIVATE_KEY: "s", A: "1" } })[0].env, [{ name: "A", value: "1" }]);
  // The adapter exits once no scope uses it (lazy pool).
  await driver.close(a);
  assert.ok(driver.process?.alive);
  await driver.close(b);
  assert.ok(await until(() => !driver.process));
});

test("ACP driver: Antigravity starts in the chat folder with additionalDirectories; turns stream TurnEvents and the text after the last tool", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir, { script: { configOptions: AGY_OPTIONS } });
  const driver = driverFor(t, "antigravity", env);
  const ws = path.join(dir, "ws");
  const folder = path.join(dir, "repo");
  const other = path.join(dir, "other");
  for (const d of [ws, folder, other]) await fs.mkdir(d);
  const session = await driver.open({ cwd: folder, agentWorkspace: ws, additionalDirectories: [other, ws] });
  const news = (await readLog(log)).filter((e) => e.type === "session/new");
  assert.equal(news[0].cwd, folder);
  assert.deepEqual(news[0].additionalDirectories, [other, ws]);
  const events = [];
  const result = await driver.prompt(session, ["[[tool]]"], { onEvent: (e) => events.push(e) });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "All done.", "only the text after the last tool call (reply fallback)");
  assert.deepEqual(events.map((e) => e.type), ["message", "tool_start", "tool_update", "message"]);
  assert.equal(events[1].title, "Run ls");
  const plain = await driver.prompt(session, ["hi"], {});
  assert.equal(plain.text, "hello world", "a tool-free turn's whole reply");
  // Per-turn usage from the prompt result.
  const counted = await driver.prompt(session, ["[[usage]]"], {});
  assert.deepEqual(counted.usage, { inputTokens: 120, outputTokens: 30, totalTokens: 150, cacheReadTokens: 100 });
  // A late update after the turn settled is never a turn's text.
  const late = await driver.prompt(session, ["[[late-update]]"], {});
  assert.equal(late.text, "first");
  await tick(30);
  const next = await driver.prompt(session, ["hi"], {});
  assert.equal(next.text, "hello world");
});

test("ACP driver: adapter requests answered with their own id (permission → allow; unknown → -32601)", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir);
  const driver = driverFor(t, "hermes", env);
  const session = await driver.open({ cwd: dir });
  assert.equal((await driver.prompt(session, ["[[permission]]"], {})).text, "permission:allow");
  assert.equal((await driver.prompt(session, ["[[unknown-request]]"], {})).text, "unknown:-32601");
  const entries = await readLog(log);
  const permission = entries.find((e) => e.type === "permission-answer").answer;
  assert.match(permission.id, /^fake-/, "the adapter's original id comes back");
  assert.deepEqual(permission.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.deepEqual(answerAdapterRequest({ method: "session/request_permission", params: { options: [{ optionId: "no", kind: "reject_once" }] } }), { result: { outcome: { outcome: "cancelled" } } });
});

test("ACP driver: compaction uses /compress for Hermes, the advertised command when listed, and refuses when neither is offered", async (t) => {
  const dir = await tmpdir(t);
  const plain = fakeEnv(path.join(dir), {});
  await fs.mkdir(path.join(dir, "b"));
  await fs.mkdir(path.join(dir, "c"));
  const hermes = driverFor(t, "hermes", plain.env);
  const h = await hermes.open({ cwd: dir });
  assert.equal(hermes.compactCommandFor(h), "compress");
  assert.deepEqual(await hermes.compact(h), { compacted: true, stopReason: "end_turn", command: "compress" });
  const events = [];
  assert.equal((await hermes.prompt(h, ["hi"], { onEvent: (e) => events.push(e) })).text, "hello world", "compaction output never leaks into a turn");
  assert.equal((await readLog(plain.log)).find((e) => e.type === "command").command, "compress");

  const advertised = fakeEnv(path.join(dir, "b"), { script: { commands: ["compact", "steer"] } });
  const hermes2 = driverFor(t, "hermes", advertised.env);
  const h2 = await hermes2.open({ cwd: dir });
  assert.ok(await until(() => Array.isArray(h2.availableCommands)), "available_commands_update tracked");
  assert.deepEqual(await hermes2.compact(h2), { compacted: true, stopReason: "end_turn", command: "compact" });

  // A list without compact/compress: no default, since an unadvertised `/compact` would run as a model prompt.
  const neither = fakeEnv(path.join(dir, "c"), { script: { commands: ["steer"] } });
  const agy = driverFor(t, "antigravity", neither.env);
  const a = await agy.open({ cwd: dir });
  assert.ok(await until(() => Array.isArray(a.availableCommands)));
  assert.match((await agy.compact(a)).error, /can't compact/);
});

test("ACP driver: model/effort via set_config_option with restore points; Hermes' unstable set_model; unoffered values refused", async (t) => {
  const dir = await tmpdir(t);
  const agentDir = path.join(dir, "agent");
  await fs.mkdir(agentDir);
  const { env, log } = fakeEnv(dir, { script: { configOptions: AGY_OPTIONS } });
  const agy = driverFor(t, "antigravity", env);
  const s = await agy.open({ cwd: dir });
  assert.equal(await agy.currentModel(s), "gemini-flash");
  const applied = await applyModelEffortToSession({
    driver: agy, session: s, sessionId: s.sessionId, agentDir,
    picks: { accepted: true, model: "gemini-pro", effort: "high", picked: { model: "gemini-pro", effort: "high" } },
  });
  assert.equal(applied.modelApplied, true);
  assert.equal(applied.effortApplied, true);
  assert.deepEqual(applied.missed, []);
  assert.equal(await agy.currentModel(s), "gemini-pro");
  assert.equal(await agy.currentEffort(s), "high");
  assert.deepEqual((await readModelRestore(agentDir))[s.sessionId], { model: "gemini-flash", effort: "low" }, "restore point = what the session ran before");
  const setCalls = (await readLog(log)).filter((e) => e.message?.method === "session/set_config_option").map((e) => e.message.params);
  assert.deepEqual(setCalls.map((p) => [p.configId, p.value]), [["model", "gemini-pro"], ["thought_level", "high"]], "model before effort");
  // Clearing the pick puts the session back on its own values.
  assert.equal(await agy.setModel(s, "default"), true);
  assert.equal(await agy.currentModel(s), "gemini-flash");
  const refused = await applyModelEffortToSession({ driver: agy, session: s, sessionId: s.sessionId, agentDir, picks: { accepted: true, model: "gpt-9", picked: { model: "gpt-9" } } });
  assert.deepEqual(refused.missed, [{ kind: "model", value: "gpt-9", source: "pick" }]);

  const hermesEnv = fakeEnv(path.join(dir, "agent"), { script: { models: { currentModelId: "nous:a", availableModels: [{ modelId: "nous:a" }, { modelId: "nous:b" }] } } });
  const hermes = driverFor(t, "hermes", hermesEnv.env);
  const h = await hermes.open({ cwd: dir });
  assert.equal(await hermes.setModel(h, "nous:b"), true);
  assert.equal(await hermes.currentModel(h), "nous:b");
  assert.equal(await hermes.setModel(h, "nous:zzz"), false);
  assert.equal(await hermes.setEffort(h, "high"), false, "Hermes offers no effort option here");
  assert.equal((await hermes.configOptions(h))[0].id, "model", "unstable models surface as a model option");
  assert.ok((await readLog(hermesEnv.log)).some((e) => e.message?.method === "session/set_model" && e.message.params.modelId === "nous:b"));
});

test("ACP driver: Stop cancels the turn; a crash fails it (-32000) and the next turn reloads the session without replayed history", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir);
  const driver = driverFor(t, "hermes", env);
  const session = await driver.open({ cwd: dir });
  const running = driver.prompt(session, ["[[slow]]"], {});
  assert.ok(await until(() => driver.isActive(session)));
  await driver.interrupt(session);
  assert.equal((await running).stopReason, "cancelled");
  assert.ok((await readLog(log)).some((e) => e.message?.method === "session/cancel"));

  const crashed = await driver.prompt(session, ["[[crash]]"], {});
  assert.equal(crashed.stopReason, "error");
  assert.equal(crashed.errorCode, -32000);
  assert.match(crashed.error, /Hermes adapter exited unexpectedly \(3\)/);
  const sid = session.sessionId;
  const after = await driver.prompt(session, ["hi"], {});
  assert.equal(after.stopReason, "end_turn");
  assert.equal(after.text, "hello world", "the load's history replay is not this turn's reply");
  assert.equal(after.sessionId, sid, "session/load kept the conversation");
  const entries = await readLog(log);
  assert.equal(entries.filter((e) => e.type === "launch").length, 2);
  assert.ok(entries.some((e) => e.message?.method === "session/load" && e.message.params.sessionId === sid));
});

test("ACP driver: a Stop while the adapter restarts ends the turn before its prompt is sent", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir);
  const driver = driverFor(t, "hermes", env);
  const session = await driver.open({ cwd: dir });
  await driver.prompt(session, ["[[crash]]"], {});
  const stop = new AbortController();
  const running = driver.prompt(session, ["never sent"], { signal: stop.signal });
  stop.abort();
  await driver.interrupt(session);
  const result = await running;
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.undelivered, true);
  assert.equal((await driver.prompt(session, ["hi"], {})).stopReason, "end_turn");
  assert.ok(!JSON.stringify(await readLog(log)).includes("never sent"));
});

test("ACP driver: a crash through SessionPool settles the turn and _acp_turn_done carries the adapter error", async (t) => {
  const dir = await tmpdir(t);
  const { env } = fakeEnv(dir);
  const driver = driverFor(t, "hermes", env);
  const host = [];
  const pool = new SessionPool({
    driverFactory: async () => ({ driver, target: "hermes" }),
    sessionOptions: async () => ({ cwd: dir }),
    promptBuilder: async (batch) => batch.prompt,
    notifyHost: async (name, args) => host.push({ name, args }),
    log: quiet,
  });
  t.after(() => pool.close());
  const scope = { kind: "channel", channelId: SOLO, key: SOLO };
  const result = await pool.runTurn(scope, { prompt: "[[crash]]" });
  assert.equal(result.stopReason, "error");
  const done = host.find((e) => e.name === "_acp_turn_done").args;
  assert.equal(done.errorCode, -32000);
  assert.equal(done.runtime, "hermes");
  assert.equal(done.stopReason, "error");
  assert.equal((await pool.runTurn(scope, { prompt: "again" })).stopReason, "end_turn", "the next turn recovers");
});

test("ACP driver: usage limits (-32001) for Antigravity refusal, quota stderr, quota RPC errors and Hermes failure replies; ordinary 429 talk is fine", async (t) => {
  const dir = await tmpdir(t);
  const { env } = fakeEnv(dir);
  const agy = driverFor(t, "antigravity", env);
  const a = await agy.open({ cwd: dir });
  const refusal = await agy.prompt(a, ["[[refusal]]"], {});
  assert.equal(refusal.stopReason, "error");
  assert.equal(refusal.usageLimited, true);
  assert.equal(refusal.errorCode, LIMIT_ERROR_CODE);
  const stderr = await agy.prompt(a, ["[[quota-stderr]]"], {});
  assert.equal(stderr.usageLimited, true);
  assert.equal(stderr.text, "", "a limited turn posts no reply");
  const resetIn = Date.parse(stderr.limit.resetsAt) - Date.now();
  assert.ok(resetIn > 2 * 3_600_000 && resetIn <= 2.5 * 3_600_000 + 5_000, `quotaResetDelay parsed (${resetIn}ms)`);
  const rpc = await agy.prompt(a, ["[[rpc-error]]"], {});
  assert.equal(rpc.usageLimited, true);
  assert.match(rpc.error, /Quota exceeded/);
  const fine = await agy.prompt(a, ["[[talks-about-429]]"], {});
  assert.equal(fine.stopReason, "end_turn");
  assert.equal(fine.usageLimited, undefined);

  const hermes = driverFor(t, "hermes", env);
  const h = await hermes.open({ cwd: dir });
  const limited = await hermes.prompt(h, ["[[hermes-limit]]"], {});
  assert.equal(limited.usageLimited, true);
  assert.equal(limited.limit.errorKind, "rate_limit");
  assert.equal((await hermes.prompt(h, ["[[refusal]]"], {})).usageLimited, undefined, "Hermes' refusal (missing session) is not a quota");
  assert.equal(detectAcpLimit({ runtime: "hermes", replyText: "API call failed after 3 retries: HTTP 429: x", hadTool: true }), null, "a reply after tool work is not a failure notice");
});

test("ACP driver: an Antigravity sign-in request fails the turn (-32002) without logging the link, and the next turn restarts the adapter", async (t) => {
  const dir = await tmpdir(t);
  const { env, log } = fakeEnv(dir);
  const warnings = [];
  const driver = driverFor(t, "antigravity", env, { log: { ...quiet, warn: (line) => warnings.push(line) } });
  const session = await driver.open({ cwd: dir });
  const result = await driver.prompt(session, ["[[auth]]"], {});
  assert.equal(result.stopReason, "error");
  assert.equal(result.authFailed, true);
  assert.equal(result.errorCode, AUTH_ERROR_CODE);
  assert.ok(!JSON.stringify(result).includes("SECRET123"));
  assert.ok(!warnings.join("\n").includes("SECRET123"));
  assert.ok(!maskSecrets("go to https://accounts.google.com/o/oauth2/v2/auth?code=SECRET123").includes("SECRET123"));
  assert.equal((await driver.prompt(session, ["hi"], {})).text, "hello world", "auth blip recovers on the next turn");
  assert.equal((await readLog(log)).filter((e) => e.type === "launch").length, 2);
});

test("ACP driver: Hermes reasoning replays are dropped from the reply", async (t) => {
  const dir = await tmpdir(t);
  const { env } = fakeEnv(dir);
  const driver = driverFor(t, "hermes", env);
  const session = await driver.open({ cwd: dir });
  const events = [];
  const result = await driver.prompt(session, ["[[replay]]"], { onEvent: (e) => events.push(e) });
  assert.equal(result.text, "The answer is 42.");
  assert.equal(events.length, 1);
  assert.equal(isHermesReasoningReplay("> 💭 x\n\nok", "ok"), true);
  assert.equal(isHermesReasoningReplay("plain ok", "ok"), false);
});

test("catalog: the native target spec drives catalog.mjs's probe (models + per-model efforts)", async (t) => {
  const dir = await tmpdir(t);
  const { env } = fakeEnv(dir, { script: { configOptions: AGY_OPTIONS } });
  const spec = resolveTarget("antigravity", { env });
  const probed = await probe({ command: spec.command, args: spec.args, env, cwd: dir, perModel: true });
  assert.deepEqual(probed.model.options.map((o) => o.value), ["gemini-flash", "gemini-pro"]);
  assert.deepEqual(Object.keys(probed.efforts).sort(), ["gemini-flash", "gemini-pro"]);
});

test("sandbox: a native agent's container env resolves hermes/antigravity to the image's adapters", async (t) => {
  const dir = await tmpdir(t, "acp-sbx-");
  const agentDir = path.join(dir, "agent");
  const runDir = path.join(dir, "run");
  await fs.mkdir(agentDir);
  await fs.mkdir(runDir);
  await fs.writeFile(path.join(agentDir, "key"), `${AGENT_SK}\n`);
  await fs.writeFile(path.join(agentDir, "auth.json"), "[]\n");
  const envFile = await writeSandboxEnv({
    agentDir, sandboxRunDir: runDir, pubkey: AGENT_PK, proxyToken: "tok",
    meta: { community: "wss://relay.local", owner: OWNER_PK, runtime: "hermes", harness: "native", respondTo: "owner-only" },
  });
  const env = Object.fromEntries((await fs.readFile(envFile, "utf8")).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  assert.equal(env.BUZZ_HOST_HARNESS, "native");
  assert.equal(env.BUZZ_HOST_RUNTIME, "hermes");
  assert.equal(env.BUZZ_HOST_WORKSPACE, "/workspace");
  const hermes = resolveTarget("hermes", { env });
  assert.equal(hermes.available, true);
  assert.equal(hermes.command, "/usr/local/bin/hermes-acp");
  assert.equal(hermes.env.HERMES_HOME, undefined, "the container's own HERMES_HOME stays");
  const agy = resolveTarget("antigravity", { env });
  assert.equal(agy.command, "/opt/antigravity/agy");
  assert.ok(agy.args.includes("--disable-telemetry") && agy.args.includes("--cloud_code_endpoint"));
  assert.deepEqual(await ensureHermesProfile("x", { env, log: quiet }), { skipped: true }, "no host plugin install from inside a sandbox");
});

// ---------- runtime switching (session/runtimes.mjs) ----------

test("runtimes: chat targets (thread inherits channel), switch + handoff + model drop, deferred entries keep the agent's runtime", async (t) => {
  const dir = await tmpdir(t);
  const settings = { [SOLO]: { runtime: "hermes", profile: "career-lead" }, [`${SOLO}_${"a".repeat(64)}`]: { runtime: "antigravity" } };
  assert.equal(chatTarget(settings, SOLO, "claude"), "hermes:career-lead");
  assert.equal(chatTarget(settings, `${SOLO}_${"b".repeat(64)}`, "claude"), "hermes:career-lead");
  assert.equal(chatTarget(settings, `${SOLO}_${"a".repeat(64)}`, "claude"), "antigravity");
  assert.equal(chatTarget({ [SOLO]: { profile: "x" } }, SOLO, "hermes"), "hermes:x", "a profile-only entry moves within Hermes");
  assert.equal(effectiveTarget({ [SOLO]: { runtime: "codex" } }, SOLO, "claude"), "claude", "legacy codex entry → agent's own runtime");

  await setChatSetting(dir, SOLO, { model: "opus", effort: "high" });
  const dropped = await switchChatRuntime(dir, SOLO, "hermes:career-lead", { from: "claude", defaultTarget: "claude", freshDir: path.join(dir, "fresh") });
  assert.deepEqual(dropped, { model: "opus", effort: "high" });
  const entry = (await readChatSettings(dir))[SOLO];
  assert.equal(entry.runtime, "hermes");
  assert.equal(entry.profile, "career-lead");
  assert.equal(entry.model, undefined);
  assert.equal(entry.handoff.from, "claude");
  assert.ok(!(await fs.stat(path.join(dir, "fresh", SOLO)).then(() => true, () => false)), "no fresh marker: the new runtime's saved session may resume");
  // Saved sessions: newest per runtime; a reopen keeps its last-turn time; `/new` forgets every runtime's.
  await writeSessionChat(dir, "s-claude", { key: SOLO, runtime: "claude", at: 1 });
  await writeSessionChat(dir, "s-hermes", { key: SOLO, runtime: "hermes:career-lead", at: 2 });
  await touchSessionChat(dir, "s-claude", 5_000);
  await writeSessionChat(dir, "s-claude", { key: SOLO, runtime: "claude", at: 3 });
  assert.equal((await readSessionChats(dir))["s-claude"].lastTurnAt, 5_000);
  assert.equal(await latestSessionFor(dir, SOLO, "claude"), "s-claude");
  assert.equal(await latestSessionFor(dir, SOLO, "hermes:career-lead"), "s-hermes");
  await forgetSessionChats(dir, SOLO);
  assert.equal(await latestSessionFor(dir, SOLO, "hermes:career-lead"), "");
  // A thread's handoff is found on its channel's entry, once.
  const handoff = await takeChatHandoff(dir, `${SOLO}_${"c".repeat(64)}`);
  assert.equal(handoff.from, "claude");
  assert.equal(await takeChatHandoff(dir, SOLO), null);

  const lines = historyLines([
    { id: "1", kind: 9, pubkey: OWNER_PK, created_at: 1_796_000_000, content: "please refactor the parser" },
    { id: "2", kind: 9, pubkey: AGENT_PK, created_at: 1_796_000_010, content: "On it — working on parser.mjs" },
    { id: "3", kind: 9, pubkey: OWNER_PK, created_at: 1_796_000_020, content: "@agent /runtime hermes" },
    { id: "4", kind: 9, pubkey: AGENT_PK, created_at: 1_796_000_021, content: "Runtime for this chat: Hermes." },
    { id: "5", kind: 7, pubkey: OWNER_PK, created_at: 1_796_000_022, content: "+" },
  ], { ownerPubkey: OWNER_PK, agentPubkey: AGENT_PK });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /owner: please refactor the parser$/);
  assert.match(lines[1], /you: On it/);
  const long = historyLines([{ id: "9", kind: 9, pubkey: OWNER_PK, created_at: 1, content: "é".repeat(5_000) }], { ownerPubkey: OWNER_PK });
  assert.ok(Buffer.byteLength(long.join("\n")) <= 2_000);
  assert.ok(long[0].endsWith("…"));
});

// ---------- runner end-to-end over real ACP drivers ----------

function stubRelay() {
  return {
    published: [],
    async connect() {},
    async query() { return []; },
    subscribeChannel(id) { return `ch-${id}`; },
    subscribeDirectMessages() { return "dm"; },
    subscribeChannelMetadata() { return "meta"; },
    subscribeMemberships() { return "mem"; },
    subscribeObserverControl() { return "obs"; },
    closeSubscription() {},
    async publish(event) { this.published.push(event); return { accepted: true }; },
    async publishTyping() {},
    startPresence() {},
    async close() {},
  };
}

function ownerMessage(content, { tags = [] } = {}) {
  return signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO], ["p", AGENT_PK], ...tags], content });
}

async function makeRunner(t, { runtime = "claude", script = {}, settings = {}, extraEnv = {}, claudeScript = [] } = {}) {
  const dir = await tmpdir(t, "acp-runner-");
  const { env, log } = fakeEnv(dir, { script, extra: {
    BUZZ_HOST_HARNESS: "native",
    BUZZ_HOST_RUNTIME: runtime,
    BUZZ_ACP_AGENT_OWNER: OWNER_PK,
    BUZZ_PRIVATE_KEY: AGENT_SK,
    BUZZ_RELAY_URL: "wss://relay.local",
    BUZZ_HOST_AGENT_DIR: dir,
    BUZZ_ACP_FRESH_SESSION_DIR: path.join(dir, "fresh"),
    BUZZ_ACP_NO_PRESENCE: "true",
    BUZZ_ACP_MCP_COMMAND: "/opt/mcp/buzz",
    ...extraEnv,
  } });
  for (const [key, value] of Object.entries(settings)) await setChatSetting(dir, key, value);
  const claude = createMockDriver({ id: "claude", script: claudeScript });
  const relay = stubRelay();
  const done = [];
  const replies = [];
  const runner = await createRunner({
    env,
    relayClient: relay,
    drivers: { claude },
    notifyHost: async (name, args) => { if (name === "_acp_turn_done") done.push(args); },
    sendReply: async (text) => { replies.push(text); },
    replyFallback: async () => false,
    control: false,
    wakes: false,
    batchWindowMs: 5,
    log: quiet,
  });
  t.after(() => runner.stop());
  return { dir, log, runner, relay, done, replies, claude };
}

test("runner: /runtime claude → hermes opens a Hermes session with the standing context and a <conversation-history> note, once", async (t) => {
  const { runner, done, replies, log, dir, claude } = await makeRunner(t);
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].runtime, "claude");
  assert.equal(claude.calls.filter((c) => c.method === "prompt").length, 1);

  await runner.handleEvent(ownerMessage("/runtime hermes"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /Runtime for this chat: Hermes\. The next message starts a fresh Hermes session/);
  assert.equal((await readChatSettings(dir))[SOLO].runtime, "hermes");

  await runner.handleEvent(ownerMessage("[[tool]] carry on"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  assert.equal(done[1].runtime, "hermes");
  assert.equal(done[1].stopReason, "end_turn");
  assert.equal(done[1].finalText, "All done.");
  const prompts = (await readLog(log)).filter((e) => e.message?.method === "session/prompt").map((e) => e.message.params.prompt[0].text);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /<conversation-history>\nThis chat moved from Claude Code to Hermes, so this session is new\./);
  assert.match(prompts[0], /^<base>/m, "standing context: Hermes takes no system prompt");
  assert.ok(claude.calls.some((c) => c.method === "close"), "the Claude session for this chat is dropped");

  await runner.handleEvent(ownerMessage("next"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 3));
  const second = (await readLog(log)).filter((e) => e.message?.method === "session/prompt").map((e) => e.message.params.prompt[0].text)[1];
  assert.ok(!second.includes("<conversation-history>"), "the history note is given once");
  assert.ok(!second.includes("<base>"), "the standing context only opens a session");
});

test("runner: switching back (claude → hermes → claude) resumes the chat's Claude session with only the messages it missed", async (t) => {
  const { runner, done, replies, relay, claude } = await makeRunner(t);
  const filters = [];
  const hermesReply = signEvent(AGENT_SK, { kind: 9, tags: [["h", SOLO]], content: "Hermes did the parser part" });
  const older = signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO]], content: "an older message the Claude session already saw" });
  relay.query = async (filter) => { filters.push(filter); return filter.since ? [hermesReply] : [older]; };
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  const first = claude.calls.find((c) => c.method === "open");

  await runner.handleEvent(ownerMessage("/runtime hermes"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /starts a fresh Hermes session/);
  await runner.handleEvent(ownerMessage("[[tool]] carry on"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  assert.equal(done[1].runtime, "hermes");

  await runner.handleEvent(ownerMessage("/runtime claude"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /resumes this chat's earlier Claude Code session, given only the messages it missed/);
  filters.length = 0;
  await runner.handleEvent(ownerMessage("back to you"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 3));
  assert.equal(done[2].runtime, "claude");
  const opens = claude.calls.filter((c) => c.method === "open");
  assert.equal(opens.length, 2);
  assert.equal(opens[1].options.resumeSessionId, first.sessionId, "Claude's own saved session for this chat is resumed");
  const prompt = claude.calls.filter((c) => c.method === "prompt").at(-1).blocks.join("\n");
  assert.match(prompt, /This chat is back on Claude Code after Hermes; this is your earlier Claude Code session for it, resumed\./);
  assert.match(prompt, /Hermes did the parser part/, "the other runtime's part of the chat is included");
  assert.ok(!prompt.includes("an older message the Claude session already saw"), "nothing the session already holds is sent again");
  assert.ok(filters.some((f) => f.since > 0), "the context query asks only for messages since the session's last turn");
});

test("runner: a switch back whose saved session is gone at the first message gets a new session's full prompt", async (t) => {
  const { runner, done, relay, claude } = await makeRunner(t, { claudeScript: [{ text: "hi" }, { resumeMiss: true, text: "fresh" }] });
  const older = signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO]], content: "an older message the lost session had" });
  relay.query = async (filter) => (filter.since ? [] : [older]);
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  await runner.handleEvent(ownerMessage("/runtime hermes"), { channelId: SOLO, channelInfo: SOLO_INFO });
  await runner.handleEvent(ownerMessage("[[tool]] carry on"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  await runner.handleEvent(ownerMessage("/runtime claude"), { channelId: SOLO, channelInfo: SOLO_INFO });
  await runner.handleEvent(ownerMessage("back to you"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 3));
  const prompt = claude.calls.filter((c) => c.method === "prompt").at(-1).blocks.join("\n");
  assert.match(prompt, /an older message the lost session had/);
  assert.match(prompt, /This chat moved from Hermes to Claude Code, so this session is new\./);
});

test("runner: a first visit to a runtime gets the recent context once, not again in the handoff note", async (t) => {
  const { runner, done, relay, log } = await makeRunner(t);
  const older = signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO]], content: "please refactor the parser" });
  relay.query = async () => [older];
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  await runner.handleEvent(ownerMessage("/runtime hermes"), { channelId: SOLO, channelInfo: SOLO_INFO });
  await runner.handleEvent(ownerMessage("[[tool]] carry on"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  const prompt = (await readLog(log)).filter((e) => e.message?.method === "session/prompt").map((e) => e.message.params.prompt[0].text)[0];
  assert.match(prompt, /This chat moved from Claude Code to Hermes, so this session is new\.\nThe recent conversation is in the context section above/);
  assert.equal(prompt.split("please refactor the parser").length - 1, 1, "the recent messages appear once");
  assert.ok(!prompt.includes("--limit 20"), "no request to fetch the same messages again");
});

test("runner: a composer pick on another runtime moves the chat (hermes → antigravity) and applies its model", async (t) => {
  const { runner, done, dir, log } = await makeRunner(t, { runtime: "hermes", script: { configOptions: AGY_OPTIONS } });
  await runner.handleEvent(ownerMessage("hi"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].runtime, "hermes");
  await runner.handleEvent(ownerMessage("switch please", { tags: [["model", AGENT_PK, "antigravity::gemini-pro"]] }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  assert.equal(done[1].runtime, "antigravity");
  assert.equal(done[1].model, "gemini-pro");
  const entry = (await readChatSettings(dir))[SOLO];
  assert.equal(entry.runtime, "antigravity");
  assert.equal(entry.model, "gemini-pro");
  const entries = await readLog(log);
  assert.equal(entries.filter((e) => e.type === "launch").length, 2, "one process per target");
  assert.ok(entries.some((e) => e.message?.method === "session/set_config_option" && e.message.params.value === "gemini-pro"));
});

test("runner: a switch to a runtime that can't start a session rolls back, says so, and the turn runs where the chat was", async (t) => {
  const { runner, done, replies, dir, claude } = await makeRunner(t, { script: { newError: "not signed in" }, claudeScript: [{ text: "first" }, { text: "still claude" }] });
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  await runner.handleEvent(ownerMessage("/runtime antigravity"), { channelId: SOLO, channelInfo: SOLO_INFO });
  await runner.handleEvent(ownerMessage("go"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  assert.equal(done[1].runtime, "claude");
  assert.equal(done[1].stopReason, "end_turn");
  assert.ok(replies.some((text) => /^Couldn't start a Antigravity session \(not signed in\), so this chat stays on Claude Code\.$/.test(text)), replies.join(" | "));
  assert.equal((await readChatSettings(dir))[SOLO]?.runtime, undefined, "the chat's entry is back on the agent default");
  const prompt = claude.calls.filter((c) => c.method === "prompt").at(-1).blocks[0];
  assert.ok(!prompt.includes("<conversation-history>"), "no handoff note after a rollback");
});

test("runner: worker chats refuse runtime moves (command and pick); deferred codex entries keep turns on the agent's runtime", async (t) => {
  const { runner, done, replies, dir } = await makeRunner(t, { runtime: "hermes", settings: { [SOLO]: { noOrchestrate: true } } });
  await runner.handleEvent(ownerMessage("/runtime antigravity"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /Worker chats cannot switch runtimes/);
  await runner.handleEvent(ownerMessage("go", { tags: [["runtime", AGENT_PK, "antigravity"]] }), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].runtime, "hermes");
  assert.equal((await readChatSettings(dir))[SOLO].runtime, undefined);

  const other = await makeRunner(t, { runtime: "hermes", settings: { [SOLO]: { runtime: "codex" } } });
  await other.runner.handleEvent(ownerMessage("hi"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => other.done.length === 1));
  assert.equal(other.done[0].runtime, "hermes");
  assert.equal(other.done[0].stopReason, "end_turn");
  await other.runner.handleEvent(ownerMessage("/status"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(other.replies.at(-1), /runtime Codex \(not supported on hosts; running on Hermes\)/);
  await other.runner.handleEvent(ownerMessage("/runtime codex"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(other.replies.at(-1), /Codex is not available on this runner \(not supported on hosts\)/);
  await other.runner.handleEvent(ownerMessage("/runtime"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(other.replies.at(-1), /isn't supported on hosts, so turns run on Hermes/);
});

test("runner: an agent still on Codex answers that hosts don't run it, until its chat picks another runtime", async (t) => {
  const { runner, done, replies } = await makeRunner(t, { runtime: "codex" });
  await runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].stopReason, "end_turn");
  assert.equal(done[0].finalText, CODEX_UNSUPPORTED);

  await runner.handleEvent(ownerMessage("/runtime claude"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /Runtime for this chat: Claude Code/);
  await runner.handleEvent(ownerMessage("hello again"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 2));
  assert.equal(done[1].runtime, "claude");
  assert.equal(done[1].stopReason, "end_turn");
});

test("runner: in a Solo chat with two agents only the addressed one handles /runtime (#43)", async (t) => {
  const OTHER_PK = "c".repeat(64);
  const untagged = (content, tags = []) => signEvent(OWNER_SK, { kind: 9, tags: [["h", SOLO], ...tags], content });
  // The orchestrator created this worker chat (`P` = itself) for another agent: an owner
  // message with no mention is the worker's, command or not.
  const hostInfo = { ...SOLO_INFO, tags: [["d", SOLO], ["t", "buzz.solo"], ["P", AGENT_PK]] };
  const host = await makeRunner(t);
  const ignored = await host.runner.handleEvent(untagged("/runtime hermes"), { channelId: SOLO, channelInfo: hostInfo });
  assert.equal(ignored.reason, "not-addressed");
  await host.runner.handleEvent(untagged("hello worker"), { channelId: SOLO, channelInfo: hostInfo });
  await tick(30);
  assert.deepEqual(host.replies, []);
  assert.equal(host.done.length, 0);
  assert.equal((await readChatSettings(host.dir))[SOLO]?.runtime, undefined, "the host's own chat settings are untouched");
  // Mentioning the host still reaches it.
  await host.runner.handleEvent(ownerMessage("/status"), { channelId: SOLO, channelInfo: hostInfo });
  assert.match(host.replies.at(-1), /^Session status:/);

  // A chat the agent delegated to itself (its settings mark it a worker chat) stays its own.
  const self = await makeRunner(t, { settings: { [SOLO]: { noOrchestrate: true } } });
  await self.runner.handleEvent(untagged("/runtime hermes"), { channelId: SOLO, channelInfo: hostInfo });
  assert.match(self.replies.at(-1), /Worker chats cannot switch runtimes/);

  // The worker (the chat was created by another agent) answers an unaddressed command...
  const workerInfo = { ...SOLO_INFO, tags: [["d", SOLO], ["t", "buzz.solo"], ["P", OTHER_PK]] };
  const worker = await makeRunner(t);
  await worker.runner.handleEvent(untagged("/runtime"), { channelId: SOLO, channelInfo: workerInfo });
  assert.match(worker.replies.at(-1), /^Runtime for this chat:/);
  // ...but not one addressed to the other agent, and that command never becomes a turn.
  const count = worker.replies.length;
  const forOther = await worker.runner.handleEvent(untagged("@buzzy /runtime hermes", [["p", OTHER_PK]]), { channelId: SOLO, channelInfo: workerInfo });
  // The agent picker's p-tag already keeps it from this agent at admission (not a turn, not a command).
  assert.equal(forOther.reason, "not-addressed");
  await tick(30);
  assert.equal(worker.replies.length, count);
  assert.equal(worker.done.length, 0);
  assert.equal((await readChatSettings(worker.dir))[SOLO]?.runtime, undefined);
});

test("runner: a message during a running ACP turn is queued (not lost) and answered as the next turn", async (t) => {
  const { runner, done, log } = await makeRunner(t, { runtime: "hermes", script: { sleepMs: 300 } });
  await runner.handleEvent(ownerMessage("[[sleep]] first"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(async () => (await readLog(log)).some((e) => e.message?.method === "session/prompt")));
  const second = await runner.handleEvent(ownerMessage("second message"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.equal(second.queue, "queued");
  assert.ok(await until(() => done.length === 2));
  const prompts = (await readLog(log)).filter((e) => e.message?.method === "session/prompt").map((e) => e.message.params.prompt[0].text);
  assert.equal(prompts.length, 2, "never two prompts in flight on one session");
  assert.match(prompts[1], /second message/);
});

test("runner: kind:24200 frames of an ACP turn rebuild into Buzz's turns", async (t) => {
  const { runner, done, relay } = await makeRunner(t, { runtime: "antigravity" });
  await runner.handleEvent(ownerMessage("[[tool]] list the files"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  await tick(30);
  const key = getConversationKey(hexToBytes(OWNER_SK), AGENT_PK);
  const frames = relay.published.filter((e) => e.kind === 24200);
  assert.ok(frames.length >= 4);
  const turns = buildTurns(frames.map((e) => ({ agent: AGENT_PK, createdAt: e.created_at, plaintext: decrypt(e.content, key) })), AGENT_PK);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, "[[tool]] list the files");
  assert.equal(turns[0].reply, "Let me check.All done.");
  assert.equal(turns[0].outcome, "end_turn");
  assert.equal(turns[0].ended, true);
  assert.deepEqual([...turns[0].tools.values()].map((tool) => [tool.title, tool.status]), [["Run ls", "completed"]]);
});

// ---------- custom runtimes (`buzz-host runtimes add`) through the runner ----------

/** Registers the fake adapter as `custom:fake` in `dir` (the runner's HOME). Titles are read through
 *  process.env (one process per agent in production), so point it at the same file for the test. */
async function registerFakeCustom(t, dir, def = {}) {
  const previous = process.env.BUZZ_HOST_RUNTIMES_FILE;
  process.env.BUZZ_HOST_RUNTIMES_FILE = path.join(dir, ".config", "buzz-host", "runtimes.json");
  t.after(() => { if (previous === undefined) delete process.env.BUZZ_HOST_RUNTIMES_FILE; else process.env.BUZZ_HOST_RUNTIMES_FILE = previous; });
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin, { recursive: true, mode: 0o700 });
  const cli = path.join(bin, "fake-cli");
  await fs.writeFile(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
  const cfg = path.join(dir, ".config", "buzz-host");
  await fs.mkdir(cfg, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(cfg, "runtimes.json"), JSON.stringify({ version: 1, runtimes: { fake: { title: "Fake CLI", command: cli, args: ["acp"], ...def } } }), { mode: 0o600 });
}

test("runner: /runtime lists a custom runtime and moves a chat to it; its turn runs on the CLI with the Buzz MCP server", async (t) => {
  const { runner, done, replies, log, dir } = await makeRunner(t);
  await registerFakeCustom(t, dir);
  await runner.handleEvent(ownerMessage("/runtime"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /`custom:fake`/);
  await runner.handleEvent(ownerMessage("/runtime custom:fake"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /Runtime for this chat: Fake CLI\. The next message starts a fresh Fake CLI session/);
  assert.equal((await readChatSettings(dir))[SOLO].runtime, "custom:fake");
  await runner.handleEvent(ownerMessage("[[tool]] go"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].runtime, "custom:fake");
  assert.equal(done[0].stopReason, "end_turn");
  const entries = await readLog(log);
  const opened = entries.find((e) => e.type === "session/new");
  assert.equal(opened.mcpServers[0].command, "/opt/mcp/buzz");
  assert.equal(opened.mcpServers[0].env.some((e) => e.name === "BUZZ_PRIVATE_KEY"), false);
  const prompt = entries.find((e) => e.message?.method === "session/prompt").message.params.prompt[0].text;
  assert.match(prompt, /^<base>/m, "the standing context opens the session");
  await runner.handleEvent(ownerMessage("/runtime claude"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(replies.at(-1), /Runtime for this chat: Claude Code/);
});

test("runner: a custom runtime that isn't signed in rolls the move back with its sign-in hint", async (t) => {
  const { runner, done, replies, dir } = await makeRunner(t, { script: { newError: "not logged in" }, claudeScript: [{ text: "still claude" }] });
  await registerFakeCustom(t, dir, { signInHint: "Run `fake login` on the host" });
  await runner.handleEvent(ownerMessage("/runtime custom:fake"), { channelId: SOLO, channelInfo: SOLO_INFO });
  await runner.handleEvent(ownerMessage("go"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => done.length === 1));
  assert.equal(done[0].runtime, "claude");
  assert.ok(replies.some((text) => /Couldn't start a Fake CLI session \(Fake CLI is not signed in on this server \(Run `fake login` on the host\)\), so this chat stays on Claude Code\./.test(text)), replies.join(" | "));
  assert.equal((await readChatSettings(dir))[SOLO]?.runtime, undefined);
});

test("runner: an agent whose own runtime is a custom one runs its turns there; a guest's agent can't move to one", async (t) => {
  const first = await makeRunner(t, { runtime: "custom:fake" });
  await registerFakeCustom(t, first.dir);
  await first.runner.handleEvent(ownerMessage("hello"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.ok(await until(() => first.done.length === 1));
  assert.equal(first.done[0].runtime, "custom:fake");
  assert.equal(first.done[0].finalText, "hello world");

  const guest = await makeRunner(t, { extraEnv: { BUZZ_HOST_NO_CUSTOM_RUNTIMES: "1" } });
  await registerFakeCustom(t, guest.dir);
  await guest.runner.handleEvent(ownerMessage("/runtime custom:fake"), { channelId: SOLO, channelInfo: SOLO_INFO });
  assert.match(guest.replies.at(-1), /not available on this runner \(custom runtimes are only for the host owner's own agents; one set up before them gets them after a restart\)\. Nothing changed\./);
});
