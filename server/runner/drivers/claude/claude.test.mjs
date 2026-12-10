import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { createClaudeDriver, claudeSessionExists } from "./driver.mjs";
import { ClaudeSession } from "./session.mjs";
import { probeClaudeCatalog } from "./probe.mjs";
import { toModelList, toModels } from "../../../catalog.mjs";
import { SessionPool } from "../../session/pool.mjs";
import { cliFeatures, launchArgs, launchEnv, mcpConfigFor } from "./spawn.mjs";
import { LineFramer, catalogModels, detectLimit, isAuthFailure, isLimitRefusal, normalizeEffort, toolTitle, turnEventsOf, usageOfResult } from "./protocol.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude.mjs");
const quiet = { warn() {}, debug() {}, log() {}, error() {} };
const SECRET = "ab".repeat(32);

async function harness(t, { env = {}, ...options } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-drv-"));
  const sessions = path.join(dir, "sessions");
  await fs.mkdir(sessions);
  const logFile = path.join(dir, "fake.jsonl");
  const warnings = [];
  // Hermetic: no CLAUDE_CODE_OAUTH_TOKEN from the test's own env, and no stored token unless a test writes one.
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const driver = createClaudeDriver({
    command: FAKE,
    env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: path.join(dir, "claude-oauth-token"), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_SESSIONS: sessions, FAKE_CLAUDE_TOOL_MS: "150", ...env },
    version: "2.1.332 (Claude Code)",
    sessionExists: async (id) => existsSync(path.join(sessions, id)),
    killGraceMs: 300,
    log: { ...quiet, warn: (line) => warnings.push(line) },
    ...options,
  });
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await driver.close(handle).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  const readLog = async () => {
    const text = await fs.readFile(logFile, "utf8").catch(() => "");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const open = async (opts = {}) => {
    const handle = await driver.open({ cwd: dir, ...opts });
    handles.push(handle);
    return handle;
  };
  const track = (handle) => { handles.push(handle); return handle; };
  const controls = async (subtype) => (await readLog()).filter((entry) => entry.in?.type === "control_request" && (!subtype || entry.in.request.subtype === subtype));
  return { driver, dir, sessions, readLog, open, track, controls, warnings };
}

function collector() {
  const events = [];
  return { events, onEvent: (event) => events.push(event) };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (predicate, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await predicate()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

// --- long-lived auth (`claude setup-token`) --------------------------------

const FAKE_TOKEN = "sk-ant-oat01-FAKE-test-token-not-real-0000000000";

test("launch: a stored setup-token reaches each new claude as CLAUDE_CODE_OAUTH_TOKEN, re-read per spawn", async (t) => {
  const h = await harness(t);
  const tokenFile = path.join(h.dir, "claude-oauth-token");
  await h.open();
  await fs.writeFile(tokenFile, `${FAKE_TOKEN}\n`, { mode: 0o600 });
  await h.open();
  await fs.writeFile(tokenFile, `${FAKE_TOKEN}-rotated\n`, { mode: 0o600 });
  await h.open();
  const launches = (await h.readLog()).filter((entry) => entry.argv);
  assert.equal(launches.length, 3);
  assert.equal(launches[0].env.CLAUDE_CODE_OAUTH_TOKEN, undefined, "nothing stored: Claude uses its own login");
  assert.equal(launches[1].env.CLAUDE_CODE_OAUTH_TOKEN, FAKE_TOKEN);
  assert.equal(launches[2].env.CLAUDE_CODE_OAUTH_TOKEN, `${FAKE_TOKEN}-rotated`, "a new token needs no runner restart");
  for (const launch of launches) assert.ok(!launch.argv.join(" ").includes(FAKE_TOKEN), "never in argv");
});

test("launch: an explicit CLAUDE_CODE_OAUTH_TOKEN in the runner env wins over the stored one (sandbox proxy token)", async (t) => {
  const h = await harness(t, { env: { CLAUDE_CODE_OAUTH_TOKEN: "bhs_explicit" } });
  await fs.writeFile(path.join(h.dir, "claude-oauth-token"), `${FAKE_TOKEN}\n`, { mode: 0o600 });
  await h.open();
  const [launch] = (await h.readLog()).filter((entry) => entry.argv);
  assert.equal(launch.env.CLAUDE_CODE_OAUTH_TOKEN, "bhs_explicit");
});

test("launch: the stored token never reaches the buzz MCP server's env", () => {
  const config = mcpConfigFor({ command: "/x", env: { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, A: "1" } });
  assert.deepEqual(config.mcpServers.buzz.env, { A: "1" });
});

// --- launch contract ------------------------------------------------------

test("launch: argv/env contract (stream-json pair with --print, cron guard, folders, model/effort, MCP config without secrets, system prompt off argv)", async (t) => {
  const h = await harness(t);
  const extra = path.join(h.dir, "extra");
  const handle = await h.open({
    additionalDirectories: [extra, extra],
    model: "sonnet",
    effort: "max",
    systemPrompt: "<base>\nyou are an agent\n</base>",
    mcp: { name: "buzz", command: "/agents/x/mcp/buzz", env: [{ name: "BUZZHOST_CHAT", value: "chan_root" }, { name: "BUZZ_PRIVATE_KEY", value: SECRET }] },
  });
  const [launch] = (await h.readLog()).filter((entry) => entry.argv);
  const argv = launch.argv;
  const pair = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(pair("--output-format"), "stream-json");
  assert.equal(pair("--input-format"), "stream-json");
  for (const flag of ["--verbose", "--replay-user-messages"]) assert.ok(argv.includes(flag), flag);
  assert.ok(argv.includes("--print"), "--input-format stream-json requires --print");
  assert.ok(!argv.includes("-p"), "one print flag only");
  assert.equal(pair("--system-prompt-snapshot"), "off");
  assert.equal(pair("--thinking-display"), "summarized");
  assert.equal(pair("--permission-mode"), "bypassPermissions");
  assert.equal(pair("--disallowed-tools"), "CronCreate,CronDelete,CronList,ScheduleWakeup,RemoteTrigger");
  assert.deepEqual(argv.filter((arg, i) => argv[i - 1] === "--add-dir"), [extra], "deduplicated --add-dir");
  assert.equal(pair("--model"), "sonnet");
  assert.equal(pair("--effort"), "xhigh", "max runs as xhigh in stream-json");
  assert.equal(pair("--session-id"), handle.sessionId);
  assert.ok(!argv.includes("--resume"));
  const mcp = JSON.parse(pair("--mcp-config"));
  assert.deepEqual(mcp, { mcpServers: { buzz: { type: "stdio", command: "/agents/x/mcp/buzz", args: [], env: { BUZZHOST_CHAT: "chan_root" } } } });
  assert.ok(!argv.join(" ").includes(SECRET), "no secret anywhere in argv");
  assert.ok(!argv.join(" ").includes("you are an agent"), "system prompt is not in argv");
  assert.equal(launch.cwd, h.dir);
  assert.equal(launch.env.CLAUDECODE, undefined, "parent-Claude markers stripped");
  assert.equal(launch.env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(launch.env.CLAUDE_CODE_DISABLE_CRON, "1");
  assert.equal(launch.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, "1");
  assert.equal(launch.env.DISABLE_AUTOUPDATER, "1");
  const [init] = await h.controls("initialize");
  assert.equal(init.in.request.appendSystemPrompt, "<base>\nyou are an agent\n</base>", "system prompt goes over stdin");
});

test("launch: an agent whose owner allowed runtime schedulers launches without the cron guard (#1); others keep it", async (t) => {
  const allowed = await harness(t, { env: { BUZZ_HOST_ALLOW_RUNTIME_SCHEDULERS: "1", CLAUDE_CODE_DISABLE_CRON: "1" } });
  await allowed.open();
  const [launch] = (await allowed.readLog()).filter((entry) => entry.argv);
  assert.ok(!launch.argv.includes("--disallowed-tools"), "no scheduler tools denied");
  assert.equal(launch.env.CLAUDE_CODE_DISABLE_CRON, undefined, "cron not disabled, even when inherited");
  const denied = await harness(t, { env: { BUZZ_HOST_ALLOW_RUNTIME_SCHEDULERS: "0" } });
  await denied.open();
  const [deniedLaunch] = (await denied.readLog()).filter((entry) => entry.argv);
  assert.equal(deniedLaunch.argv[deniedLaunch.argv.indexOf("--disallowed-tools") + 1], "CronCreate,CronDelete,CronList,ScheduleWakeup,RemoteTrigger");
  assert.equal(deniedLaunch.env.CLAUDE_CODE_DISABLE_CRON, "1");
});

test("launch: pure helpers (old CLI drops gated flags, resume XOR session-id, env extras, mcp secrets)", () => {
  assert.deepEqual(cliFeatures("2.1.100 (Claude Code)"), { systemPromptSnapshot: false, thinkingDisplay: false });
  assert.deepEqual(cliFeatures("2.1.332"), { systemPromptSnapshot: true, thinkingDisplay: true });
  const old = launchArgs({ features: cliFeatures("2.0.1"), resume: "r-1", sessionId: "s-1" });
  assert.ok(!old.includes("--system-prompt-snapshot") && !old.includes("--thinking-display"));
  assert.ok(old.includes("--resume") && !old.includes("--session-id"));
  assert.ok(!launchArgs({ model: "default" }).includes("--model"), "\"default\" never pinned at launch");
  assert.equal(mcpConfigFor(null), null);
  assert.deepEqual(mcpConfigFor({ command: "/x", env: { ANTHROPIC_API_KEY: "k", A: "1" } }).mcpServers.buzz.env, { A: "1" });
  const env = launchEnv({ PATH: "/bin", CLAUDECODE: "1", KEEP: "x" }, { GIT_CONFIG_COUNT: 2, DROP: null, KEEP: undefined });
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, "2");
  assert.equal(env.KEEP, undefined);
  assert.equal(env.PATH, "/bin");
});

// --- turn lifecycle + activity synthesis ------------------------------------

test("turn: thinking/text/tool_use/tool_result stream as TurnEvents; result carries final text, usage, per-turn cost and the resolved model", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const c = collector();
  const result = await h.driver.prompt(handle, ["[thinking][tool] check the repo"], { onEvent: c.onEvent });
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(c.events.map((event) => event.type), ["thought", "message", "tool_start", "tool_result", "message"]);
  assert.equal(c.events[0].text, "considering the request");
  const tool = c.events[2];
  assert.equal(tool.title, "Bash: git status");
  assert.equal(tool.kind, "execute");
  assert.equal(c.events[3].id, tool.id);
  assert.equal(c.events[3].is_error, false);
  assert.equal(result.text, "done", "reply text is what came after the last tool call");
  assert.deepEqual(result.usage, { inputTokens: 130, outputTokens: 7, totalTokens: 137, cacheReadTokens: 100, cacheWriteTokens: 20, costUsd: 0.01 });
  assert.equal(result.model, "claude-opus-5-5");
  assert.equal(result.sessionId, handle.sessionId);
  const second = await h.driver.prompt(handle, ["hello"], {});
  assert.equal(second.text, "echo: hello");
  assert.equal(second.usage.costUsd, 0.01, "total_cost_usd is cumulative per process: the turn gets the difference");
  const users = (await h.readLog()).filter((entry) => entry.in?.type === "user");
  assert.equal(users.length, 2);
  assert.equal(users[0].in.parent_tool_use_id, null);
  assert.equal(users[0].in.session_id, "");
  assert.match(users[0].in.uuid, /^[0-9a-f-]{36}$/);
});

test("turn: settles on result for a CLI without session-state events; max_tokens maps through", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_NO_STATE: "1" } });
  const handle = await h.open();
  assert.equal((await h.driver.prompt(handle, ["hi"])).stopReason, "end_turn");
  assert.equal((await h.driver.prompt(handle, ["[max] long"])).stopReason, "max_tokens");
});

test("turn: non-JSON stdout lines are dropped and lines split across chunks reassemble; CLI requests are always answered", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const c = collector();
  const result = await h.driver.prompt(handle, ["[junk][host-request] go"], { onEvent: c.onEvent });
  assert.equal(result.stopReason, "end_turn");
  assert.ok(c.events.some((event) => event.text === "split line ok"));
  const answered = (await h.readLog()).find((entry) => entry.hostAnswer);
  assert.deepEqual(answered.hostAnswer.response, { behavior: "allow", updatedInput: { command: "ls" } });
  const framer = [];
  const lines = new LineFramer((message) => framer.push(message));
  lines.push('{"a":1}\n{"b"');
  lines.push(':2}\nnot json\n[1,2]\n');
  assert.deepEqual(framer, [{ a: 1 }, { b: 2 }]);
});

test("turn: a 10 MB tool result never reaches activity unbounded", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const c = collector();
  const result = await h.driver.prompt(handle, ["[big] dump"], { onEvent: c.onEvent });
  assert.equal(result.stopReason, "end_turn");
  const preview = c.events.find((event) => event.type === "tool_result").preview;
  assert.ok(preview.length < 2_200, `preview is ${preview.length} chars`);
});

// --- steering ---------------------------------------------------------------

test("steer: a mid-turn message is folded (second user line, replay ack) and the turn settles once with both answered", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  assert.equal(await h.driver.steer(handle, "nothing running"), false, "idle: the runner queues instead");
  let steered;
  const c = { events: [] };
  const turn = h.driver.prompt(handle, ["[slow] build it"], {
    onEvent: (event) => {
      c.events.push(event);
      if (event.type === "tool_start" && !steered) steered = h.driver.steer(handle, "also update the docs");
    },
  });
  const result = await turn;
  assert.equal(await steered, true);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.steers, 1);
  assert.match(result.text, /folded: also update the docs/);
  const users = (await h.readLog()).filter((entry) => entry.in?.type === "user").map((entry) => entry.in.message.content);
  assert.deepEqual(users, ["[slow] build it", "also update the docs"]);
});

test("steer: settlement without a UUID-correlated acknowledgement is not delivery", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_NO_STEER_ACK: "1", FAKE_CLAUDE_TOOL_MS: "50" } });
  const handle = await h.open();
  let steered;
  const turn = h.driver.prompt(handle, ["[slow] build it"], {
    onEvent: (event) => { if (event.type === "tool_start" && !steered) steered = h.driver.steer(handle, "do not lose this"); },
  });
  const result = await turn;
  assert.equal(result.stopReason, "end_turn");
  assert.equal(await steered, false, "the runner must leave the queued copy for the next turn");
  assert.equal(result.steers, 0, "an unacknowledged steer is not counted");
  assert.equal(handle.process.receipts.size, 0, "no receipt left behind");
});

test("steer: an acknowledged steer clears its ack timer and its receipt", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  let steered;
  const result = await h.driver.prompt(handle, ["[slow] build it"], {
    onEvent: (event) => { if (event.type === "tool_start" && !steered) steered = h.driver.steer(handle, "and this"); },
  });
  assert.equal(await steered, true);
  assert.equal(result.steers, 1);
  assert.equal(handle.process.receipts.size, 0);
});

// --- interrupt --------------------------------------------------------------

test("interrupt: one control request for concurrent Stops; the stopped turn is cancelled, not failed", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  let stops;
  const result = await h.driver.prompt(handle, ["[slow] long job"], {
    onEvent: (event) => {
      if (event.type === "tool_start" && !stops) stops = Promise.all([h.driver.interrupt(handle), h.driver.interrupt(handle)]);
    },
  });
  await stops;
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.error, undefined);
  assert.equal((await h.controls("interrupt")).length, 1);
  assert.equal((await h.driver.prompt(handle, ["after stop"])).stopReason, "end_turn", "the session keeps working");
  await h.driver.interrupt(handle); // idle: no-op
  assert.equal((await h.controls("interrupt")).length, 1);
});

test("interrupt: a refused interrupt fails loudly and the turn carries on", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_INTERRUPT_ERROR: "1" } });
  const handle = await h.open();
  let stop;
  const result = await h.driver.prompt(handle, ["[slow] job"], {
    onEvent: (event) => { if (event.type === "tool_start" && !stop) stop = h.driver.interrupt(handle).then(() => "ok", (error) => error.message); },
  });
  assert.match(await stop, /Claude did not stop: cannot interrupt now/);
  assert.equal(result.stopReason, "end_turn");
});

// --- compact ----------------------------------------------------------------

test("compact: /compact is a user message on the session; failures surface from system/status", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  assert.deepEqual(await h.driver.compact(handle), { compacted: false, stopReason: "error", error: "Nothing to compact yet" });
  await h.driver.prompt(handle, ["hi"]);
  assert.deepEqual(await h.driver.compact(handle), { compacted: true, stopReason: "end_turn" });
  const users = (await h.readLog()).filter((entry) => entry.in?.type === "user").map((entry) => entry.in.message.content);
  assert.deepEqual(users, ["hi", "/compact"]);
  assert.equal((await h.controls()).filter((entry) => /compact/.test(entry.in.request.subtype)).length, 0, "never a control request");

  const failing = await harness(t, { env: { FAKE_CLAUDE_COMPACT_FAIL: "1" } });
  const other = await failing.open();
  await failing.driver.prompt(other, ["hi"]);
  assert.deepEqual(await failing.driver.compact(other), { compacted: false, stopReason: "error", error: "Not enough messages to compact." });
});

// --- model & effort ---------------------------------------------------------

test("model: restoring the session's own model sends it explicitly (never Claude's default → Opus)", async (t) => {
  const h = await harness(t);
  const pinned = await h.open({ model: "sonnet" });
  assert.equal(await h.driver.setModel(pinned, "haiku"), true);
  assert.equal(await h.driver.setModel(pinned, "default"), true);
  const models = (await h.controls("set_model")).map((entry) => entry.in.request.model);
  assert.deepEqual(models, ["haiku", "sonnet"]);
  assert.equal((await h.driver.prompt(pinned, ["hi"])).model, "claude-sonnet-5-5");

  const h2 = await harness(t);
  const unpinned = await h2.open();
  assert.equal(await h2.driver.setModel(unpinned, "haiku"), true);
  assert.equal(await h2.driver.setModel(unpinned, ""), true);
  assert.deepEqual((await h2.controls("set_model")).map((entry) => entry.in.request.model), ["haiku", "claude-opus-5-5"], "own model read via get_settings before the first change");
  assert.equal(await h2.driver.currentModel(unpinned), "claude-opus-5-5");
});

test("model: an unknown own model fails closed, never sends an empty set_model, and retries get_settings", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_SETTINGS_FAILURES: "1" } });
  const handle = await h.open();
  assert.equal(await h.driver.setModel(handle, "default"), false);
  assert.equal((await h.controls("set_model")).length, 0, "never fall through to Claude's default → Opus");
  assert.equal(await h.driver.setModel(handle, "haiku"), true, "a later get_settings retry succeeds");
  assert.equal(await h.driver.setModel(handle, "default"), true);
  assert.deepEqual((await h.controls("set_model")).map((entry) => entry.in.request.model), ["haiku", "claude-opus-5-5"]);
  assert.equal((await h.controls("get_settings")).length, 2);
});

test("effort: apply_flag_settings per level, max→xhigh, default restores the session's own; get_settings read once", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  assert.equal(await h.driver.currentEffort(handle), "medium");
  assert.equal(await h.driver.setEffort(handle, "max"), true);
  assert.equal(await h.driver.setEffort(handle, "low"), true);
  assert.equal(await h.driver.setEffort(handle, "default"), true);
  assert.deepEqual((await h.controls("apply_flag_settings")).map((entry) => entry.in.request.settings.effortLevel), ["xhigh", "low", "medium"]);
  assert.equal((await h.controls("get_settings")).length, 1);
  assert.equal(normalizeEffort("MAX"), "xhigh");
  assert.equal(normalizeEffort("default"), "");
});

test("catalog: initialize models surface alias resolutions and per-model efforts (no max)", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const [model, effort] = await h.driver.configOptions(handle);
  assert.equal(model.currentValue, "default");
  assert.deepEqual(model.options.map((option) => option.name), ["Default (Opus 5.5)", "Sonnet 5.5", "Haiku 5.5"]);
  assert.equal(model.options[0].resolvedModel, "claude-opus-5-5");
  assert.deepEqual(effort.options.map((option) => option.value), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(catalogModels([{ value: "haiku", supportsEffort: false }, { value: "haiku" }, {}]).map((m) => [m.id, m.efforts]), [["haiku", []]]);
});

// --- usage / quota limits ---------------------------------------------------

test("usage limits: rejected rate_limit_event + limit text → structured limit with reset time; weekly/rate/auth/plain errors distinguished", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const five = await h.driver.prompt(handle, ["[limit] go"]);
  assert.equal(five.stopReason, "error");
  assert.equal(five.usageLimited, true);
  assert.equal(five.errorCode, -32001);
  assert.equal(five.error, "You've hit your limit · resets 3pm (UTC)");
  assert.deepEqual(five.limit, {
    errorKind: "usage_limit",
    window: "five_hour",
    resetsAt: new Date(1796025000 * 1000).toISOString(),
    resetsAtEpoch: 1796025000,
    resetsAtText: "3pm (UTC)",
    utilization: 1,
    message: "You've hit your limit · resets 3pm (UTC)",
  });
  const weekly = await h.driver.prompt(handle, ["[weekly] go"]);
  assert.equal(weekly.limit.errorKind, "usage_limit");
  assert.equal(weekly.limit.resetsAtEpoch, 1796094000);
  const rate = await h.driver.prompt(handle, ["[rate] go"]);
  assert.equal(rate.limit.errorKind, "rate_limit");
  const auth = await h.driver.prompt(handle, ["[auth] go"]);
  assert.equal(auth.usageLimited, undefined);
  assert.equal(auth.authFailed, true);
  assert.equal(auth.errorCode, -32002);
  const expired = await h.driver.prompt(handle, ["[auth-expired] go"]);
  assert.equal(expired.stopReason, "error");
  assert.equal(expired.authFailed, true);
  assert.equal(expired.errorCode, -32002);
  // What to do comes first; Claude's notice is never the reply text.
  assert.match(expired.error, /^Claude isn't signed in on \S+: run `claude auth login` there/);
  // The long-lived option is named too.
  assert.match(expired.error, /`claude setup-token`.*`buzz-host claude-token set`/);
  assert.match(expired.error, /Claude said: Failed to authenticate: this login reached its time limit/);
  assert.equal(expired.text, "");
  const plain = await h.driver.prompt(handle, ["[error] go"]);
  assert.equal(plain.stopReason, "error");
  assert.equal(plain.error, "API Error: 500 internal");
  assert.equal(plain.limit, undefined);
  assert.equal(plain.errorCode, undefined);
});

test("usage limits: an assistant-only refusal becomes a structured limit even with a successful result", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const result = await h.driver.prompt(handle, ["[limit-text] go"]);
  assert.equal(result.stopReason, "error");
  assert.equal(result.usageLimited, true);
  assert.equal(result.errorCode, -32001);
  assert.equal(result.limit.errorKind, "usage_limit");
  assert.equal(result.limit.resetsAtEpoch, 1796025000);
});

test("usage limits: a normal text-only reply about HTTP 429 / usage limits is a successful turn", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const result = await h.driver.prompt(handle, ["[limit-chat] what does 429 mean?"]);
  assert.equal(result.stopReason, "end_turn", JSON.stringify(result));
  assert.equal(result.usageLimited ?? false, false);
  assert.equal(result.errorCode, undefined);
  assert.equal(result.error, undefined);
  assert.match(result.text, /HTTP 429/);
});

test("usage limits: isLimitRefusal matches only a whole-reply Claude refusal", () => {
  for (const refusal of ["Claude AI usage limit reached|1796025000", "You've hit your limit · resets 3pm (UTC)", "You’ve hit your weekly limit · resets Mon", "Out of extra usage · resets 4pm"]) {
    assert.equal(isLimitRefusal(refusal), true, refusal);
  }
  for (const normal of [
    "HTTP 429 means you hit a rate limit.",
    "The usage limit reached path lives in protocol.mjs.",
    "Rate limit handling: Claude AI usage limit reached|1796025000 is the CLI form.",
    "Claude AI usage limit reached|1796025000\n\nBut here is the rest of my answer.",
    "",
  ]) assert.equal(isLimitRefusal(normal), false, normal);
});

test("usage limits: a rejected structured event becomes a limit even with a successful result", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const result = await h.driver.prompt(handle, ["[limit-event-success] go"]);
  assert.equal(result.stopReason, "error");
  assert.equal(result.usageLimited, true);
  assert.equal(result.errorCode, -32001);
  assert.equal(result.limit.window, "five_hour");
  assert.match(result.error, /usage limit/i);
});

test("usage limits: detectLimit unit cases", () => {
  assert.equal(detectLimit({ text: "API Error: 500" }), null);
  assert.equal(detectLimit({ text: "" }), null);
  assert.deepEqual(detectLimit({ text: "Weekly limit reached ∙ resets Mon 9am" }), { errorKind: "usage_limit", window: "seven_day", resetsAt: "", resetsAtEpoch: null, resetsAtText: "Mon 9am", message: "Weekly limit reached ∙ resets Mon 9am" });
  assert.equal(detectLimit({ text: "5-hour limit reached ∙ resets 3pm" }).window, "five_hour");
  assert.equal(detectLimit({ text: "Opus limit reached" }).window, "seven_day_opus");
  assert.equal(detectLimit({ text: "Claude AI usage limit reached|1796094000123" }).resetsAtEpoch, 1796094000, "ms epochs normalize");
  assert.equal(detectLimit({ text: "overloaded", apiErrorStatus: 429 }).errorKind, "rate_limit");
  const fromWindows = detectLimit({ text: "limit", rateLimitInfo: { status: "allowed_warning", unifiedWindows: { seven_day: { status: "rejected", resetsAt: 1796094000 } } } });
  assert.equal(fromWindows.window, "seven_day");
  assert.equal(fromWindows.resetsAtEpoch, 1796094000);
  assert.equal(detectLimit({ text: "something else", rateLimitInfo: { status: "allowed_warning", resetsAt: 1 } }), null, "a warning is not a stop");
  assert.equal(isAuthFailure("Invalid API key · Please run /login"), true);
  assert.equal(isAuthFailure("all fine"), false);
  assert.equal(isAuthFailure("Failed to authenticate: this login reached its time limit and cannot be renewed."), true);
  assert.equal(isAuthFailure("Failed to authenticate. API Error: 401 OAuth access token is invalid."), true);
});

test("turn: pre-tool narration never becomes the reply text after a tool call (no fallback post)", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const result = await h.driver.prompt(handle, ["[tool][silent] post it"]);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "", "result.result repeats pre-tool narration; it is not the reply");

  const fallbacks = [];
  const pool = new SessionPool({ driverFactory: async () => h.driver, sessionOptions: async () => ({ cwd: h.dir }), replyFallback: async (info) => { fallbacks.push(info.result.text); return true; } });
  t.after(() => pool.close());
  const pooled = await pool.runTurn({ kind: "channel", channelId: "chan", key: "chan" }, { prompt: "[tool][silent] post it" });
  h.track(pool.scopes.get("chan").session);
  assert.equal(pooled.text, "");
  assert.equal(pooled.fallbackPosted, false);
  assert.deepEqual(fallbacks, []);
  // A tool-free turn still falls back to result.result.
  assert.equal((await h.driver.prompt(handle, ["plain"])).text, "echo: plain");
});

// --- crash / restart / resume --------------------------------------------------

test("crash: a mid-turn exit fails the turn with stderr; the next turn restarts the process with --resume of the same session", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  await h.driver.prompt(handle, ["first"]);
  const firstPid = handle.process.child.pid;
  const crashed = await h.driver.prompt(handle, ["[crash] now"]);
  assert.equal(crashed.stopReason, "error");
  assert.match(crashed.error, /boom: fake claude crashed/);
  assert.ok(await waitFor(() => !alive(firstPid)), "crashed child reaped");
  const recovered = await h.driver.prompt(handle, ["again"]);
  assert.equal(recovered.stopReason, "end_turn");
  assert.equal(handle.restarts, 1);
  const launches = (await h.readLog()).filter((entry) => entry.argv);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].argv[launches[1].argv.indexOf("--resume") + 1], handle.sessionId);
  assert.ok(!launches[1].argv.includes("--session-id"));
  assert.ok(h.warnings.some((line) => /restarting with --resume/.test(line)));
});

test("crash: a first turn that dies before Claude saved anything restarts in a new session, not a --resume", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const sid = handle.sessionId;
  const crashed = await h.driver.prompt(handle, ["[crash-early] go"]);
  assert.equal(crashed.stopReason, "error");
  assert.equal(handle.started, false, "not established");
  assert.equal((await h.driver.prompt(handle, ["again"])).stopReason, "end_turn");
  const launches = (await h.readLog()).filter((entry) => entry.argv);
  assert.equal(launches.length, 2);
  assert.ok(!launches[1].argv.includes("--resume"));
  assert.equal(launches[1].argv[launches[1].argv.indexOf("--session-id") + 1], sid);
  assert.ok(h.warnings.some((line) => /restarting in a new session/.test(line)));
  assert.equal(handle.started, true);
});

test("crash: model/effort picks in force are re-applied to the restarted process", async (t) => {
  const h = await harness(t);
  const handle = await h.open({ model: "sonnet" });
  await h.driver.prompt(handle, ["first"]);
  assert.equal(await h.driver.setModel(handle, "haiku"), true);
  assert.equal(await h.driver.setEffort(handle, "high"), true);
  await h.driver.prompt(handle, ["[crash] now"]);
  assert.equal((await h.driver.prompt(handle, ["again"])).model, "claude-haiku-5-5", "the restarted session runs the pick");
  const pids = [...new Set((await h.readLog()).filter((entry) => entry.argv).map((entry) => entry.pid))];
  assert.equal(pids.length, 2);
  const second = (await h.controls()).filter((entry) => entry.pid === pids[1]).map((entry) => [entry.in.request.subtype, entry.in.request.model ?? entry.in.request.settings?.effortLevel]);
  assert.deepEqual(second.filter(([subtype]) => subtype !== "initialize" && subtype !== "get_settings"), [["set_model", "haiku"], ["apply_flag_settings", "high"]]);
});

test("resume: a saved session resumes with --resume; a missing one (or one that never answers initialize) falls back to a new session", async (t) => {
  const h = await harness(t);
  const first = await h.open();
  await h.driver.prompt(first, ["remember x"]);
  const sid = first.sessionId;
  await h.driver.close(first);
  const resumed = await h.open({ resumeSessionId: sid });
  assert.equal(resumed.sessionId, sid);
  const argvs = (await h.readLog()).filter((entry) => entry.argv).map((entry) => entry.argv);
  assert.equal(argvs[1][argvs[1].indexOf("--resume") + 1], sid);
  assert.equal((await h.driver.prompt(resumed, ["what was x"])).stopReason, "end_turn");

  const missing = await h.open({ resumeSessionId: "0b1c2d3e-0000-4000-8000-000000000000" });
  assert.notEqual(missing.sessionId, "0b1c2d3e-0000-4000-8000-000000000000");
  const result = await h.driver.prompt(missing, ["hi"]);
  assert.equal(result.resumeMiss, "0b1c2d3e-0000-4000-8000-000000000000");
  assert.equal(result.sessionId, missing.sessionId);
  assert.ok(h.warnings.some((line) => /resume-miss/.test(line)));
  assert.equal((await h.driver.prompt(missing, ["and again"])).resumeMiss, undefined, "a resume-miss is reported once");

  // The session store says it exists, but Claude cannot load it: initialize never answers.
  const lying = await harness(t, { sessionExists: async () => true, initTimeoutMs: 400 });
  const handle = await lying.open({ resumeSessionId: "0b1c2d3e-0000-4000-8000-00000000ffff" });
  assert.notEqual(handle.sessionId, "0b1c2d3e-0000-4000-8000-00000000ffff");
  assert.equal((await lying.driver.prompt(handle, ["hi"])).stopReason, "end_turn");
});

test("resume: claudeSessionExists looks for <sid>.jsonl under CLAUDE_CONFIG_DIR/projects/*", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-home-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, "projects", "-home-x-buzz-agents"), { recursive: true });
  await fs.writeFile(path.join(dir, "projects", "-home-x-buzz-agents", "5a1b2c3d-1111-4222-8333-444455556666.jsonl"), "{}\n");
  assert.equal(await claudeSessionExists("5a1b2c3d-1111-4222-8333-444455556666", { CLAUDE_CONFIG_DIR: dir }), true);
  assert.equal(await claudeSessionExists("00000000-1111-4222-8333-444455556666", { CLAUDE_CONFIG_DIR: dir }), false);
  assert.equal(await claudeSessionExists("../../etc/passwd", { CLAUDE_CONFIG_DIR: dir }), false);
});

test("background: non-ambient work stays active and a foreground prompt can start during autonomous work", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  assert.equal((await h.driver.prompt(handle, ["[background]"])).stopReason, "end_turn");
  assert.equal(handle.process.tasks, 1, "ambient watchers do not count");
  assert.equal(handle.process.active, true, "task completion continuations keep the session active");

  handle.process.handle({ type: "system", subtype: "session_state_changed", state: "running" });
  const next = await h.driver.prompt(handle, ["[background-clear]"]);
  assert.equal(next.stopReason, "end_turn", "background working state does not reject a new foreground turn");
  assert.equal(handle.process.active, false);
});

test("background: pool idle release does not kill active background work", async (t) => {
  const h = await harness(t);
  const pool = new SessionPool({ driverFactory: async () => h.driver, sessionOptions: async () => ({ cwd: h.dir }), idlePoolSleepMs: 100 });
  t.after(() => pool.close());
  const scope = { kind: "channel", channelId: "chan", key: "chan" };
  await pool.runTurn(scope, { prompt: "[background]" });
  const handle = h.track(pool.scopes.get("chan").session);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(handle.process.alive, true, "the background child survives the idle window");

  await pool.runTurn(scope, { prompt: "[background-clear]" });
  assert.ok(await waitFor(() => !pool.scopes.get("chan").session), "once quiet, normal idle release closes the child");
});

/** A scripted stand-in child for ClaudeSession unit tests: answers `initialize`, records stdin. */
function stubChild() {
  const child = new EventEmitter();
  child.pid = 999_999_999;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.lines = [];
  child.signals = [];
  child.kill = (sig) => { child.signals.push(["child", sig]); return true; };
  let buffer = "";
  child.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      child.lines.push(message);
      if (message.type === "control_request" && message.request.subtype === "initialize") {
        child.emitLine({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { models: [] } } });
      }
    }
  });
  child.emitLine = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  return child;
}

test("background: an autonomous continuation's idle does not settle a foreground prompt queued behind it", async (t) => {
  const child = stubChild();
  const session = new ClaudeSession({ spawnImpl: () => child, log: quiet, idleTimeoutMs: 0, hardTimeoutMs: 0 });
  await session.start();
  t.after(() => { session.alive = false; });
  // Autonomous background continuation running (no foreground turn).
  session.handle({ type: "system", subtype: "session_state_changed", state: "running" });
  let settled = null;
  const turn = session.send("foreground question").then((result) => { settled = result; return result; });
  await waitFor(() => child.lines.some((line) => line.type === "user"));
  const uuid = child.lines.find((line) => line.type === "user").uuid;
  // The background work finishes: its text, result and idle are not this turn's.
  session.handle({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "background summary" }] }, parent_tool_use_id: null });
  session.handle({ type: "result", subtype: "success", is_error: false, result: "background summary", total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 } });
  session.handle({ type: "system", subtype: "session_state_changed", state: "idle" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, null, "the queued foreground prompt has not even started");
  assert.equal(session.busy, true);
  // Now Claude starts the foreground prompt and answers it.
  session.handle({ type: "system", subtype: "session_state_changed", state: "running" });
  session.handle({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
  session.handle({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "foreground answer" }] }, parent_tool_use_id: null });
  session.handle({ type: "result", subtype: "success", is_error: false, result: "foreground answer", total_cost_usd: 0.75, usage: { input_tokens: 2, output_tokens: 3 } });
  session.handle({ type: "system", subtype: "session_state_changed", state: "idle" });
  const result = await turn;
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "foreground answer");
  assert.equal(result.usage.inputTokens, 2, "only the foreground result's usage");
  assert.equal(result.usage.costUsd, 0.25, "cost delta from the background result's baseline");
});

/** A started ClaudeSession on a stub child, with the messages Claude sends around a background agent. */
async function backgroundSession(t) {
  const child = stubChild();
  const session = new ClaudeSession({ spawnImpl: () => child, log: quiet, idleTimeoutMs: 0, hardTimeoutMs: 0 });
  await session.start();
  t.after(() => { session.alive = false; });
  const uuids = () => child.lines.filter((line) => line.type === "user").map((line) => line.uuid);
  const claude = {
    sent: async (count) => { await waitFor(() => uuids().length >= count); return uuids()[count - 1]; },
    state: (state) => session.handle({ type: "system", subtype: "session_state_changed", state }),
    lifecycle: (uuid, state) => session.handle({ type: "command_lifecycle", command_uuid: uuid, state }),
    tasks: (...ids) => session.handle({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id })) }),
    says: (text, parent = null) => session.handle({ type: "assistant", message: { model: "m", content: [{ type: "text", text }] }, parent_tool_use_id: parent }),
    result: (text, cost, extra = {}) => session.handle({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: cost, usage: { input_tokens: 1, output_tokens: 1 }, ...extra }),
  };
  return { session, claude };
}

test("background: a turn only a background agent holds open ends when something waits for it, and not before", async (t) => {
  const { session, claude } = await backgroundSession(t);
  let waiting = false;
  let settled = null;
  const turn = session.send("start an agent", { shouldYield: () => waiting }).then((result) => { settled = result; return result; });
  const first = await claude.sent(1);
  claude.state("running");
  claude.lifecycle(first, "started");
  claude.tasks("agent-1");
  assert.equal(session.yieldTurn(), false, "Claude has not answered yet");
  claude.says("Started.");
  claude.result("Started.", 0.1);
  assert.equal(session.yieldTurn(), false, "the message is not completed yet");
  claude.lifecycle(first, "completed");
  claude.says("sub-agent chatter", "toolu_agent");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, null, "nothing waits: the turn stays open, so Stop and activity keep working");
  assert.equal(session.busy, true);

  waiting = true;
  assert.equal(session.yieldTurn(), true);
  const result = await turn;
  assert.deepEqual([result.ok, result.stopReason, result.text], [true, "end_turn", "Started."]);
  assert.equal(session.busy, false, "a new turn may start");
  assert.equal(session.active, true, "the agent still keeps the process alive");

  // The next turn: what the background agent leads to before it starts isn't its own.
  const next = session.send("status?");
  const second = await claude.sent(2);
  claude.says("Agent finished.");
  claude.result("Agent finished.", 0.3, { origin: { kind: "task-notification" } });
  claude.tasks();
  claude.lifecycle(second, "started");
  claude.says("All good.");
  claude.result("All good.", 0.35);
  claude.lifecycle(second, "completed");
  claude.state("idle");
  const answer = await next;
  assert.equal(answer.text, "All good.");
  assert.equal(answer.usage.costUsd, 0.05);
});

test("background: a turn ends by itself as soon as only background work is left, if something already waits", async (t) => {
  const { session, claude } = await backgroundSession(t);
  let settled = null;
  const turn = session.send("start an agent", { shouldYield: () => true }).then((result) => { settled = result; return result; });
  const uuid = await claude.sent(1);
  claude.state("running");
  claude.lifecycle(uuid, "started");
  claude.tasks("agent-1");
  claude.says("Started.");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, null, "never cut off mid-answer");
  claude.result("Started.", 0.1);
  claude.lifecycle(uuid, "completed");
  assert.equal((await turn).stopReason, "end_turn");
});

test("background: no early end without background work, after a Stop, for a message still unanswered, or while Claude follows up", async (t) => {
  const { session, claude } = await backgroundSession(t);
  void session.send("start an agent", { shouldYield: () => true });
  const uuid = await claude.sent(1);
  claude.state("running");
  claude.lifecycle(uuid, "started");
  claude.result("Started.", 0.1);
  claude.lifecycle(uuid, "completed");
  assert.equal(session.busy, true, "no background work: only `idle` ends the turn");

  session.work.shouldYield = () => false;
  claude.tasks("agent-1", "agent-2");
  void session.steer("one more thing");
  await claude.sent(2);
  assert.equal(session.yieldTurn(), false, "a steered message is still unanswered");
  const steered = await claude.sent(2);
  claude.lifecycle(steered, "started");
  claude.result("Sure.", 0.2);
  claude.lifecycle(steered, "completed");
  assert.equal(session.onlyBackground, true);

  claude.says("Agent 1 is back; looking at its report.");
  assert.equal(session.yieldTurn(), false, "Claude is following up on a finished agent");
  claude.result("Done with agent 1.", 0.3);
  assert.equal(session.onlyBackground, true, "agent 2 still runs");

  session.work.stopping = true;
  assert.equal(session.yieldTurn(), false, "a stopped turn ends as stopped");
});

test("kill: SIGTERM goes to the whole process group (grandchildren too)", async (t) => {
  const child = stubChild();
  const session = new ClaudeSession({ spawnImpl: () => child, log: quiet, killGraceMs: 20 });
  await session.start();
  const signals = [];
  session.signal = (sig) => { signals.push(sig); if (sig === "SIGKILL") child.emit("exit", null, "SIGKILL"); };
  await session.kill();
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(child.signals, [], "never only the direct child");
});

// --- process supervision ----------------------------------------------------

test("shutdown: close() ends stdin gracefully; a child ignoring SIGTERM is SIGKILLed; no zombies, the hung turn settles", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const pid = handle.process.child.pid;
  await h.driver.close(handle);
  assert.equal(alive(pid), false);
  assert.ok((await h.readLog()).some((entry) => entry.stdin === "end"), "graceful EOF first");
  await h.driver.close(handle); // idempotent

  const stubborn = await harness(t, { env: { FAKE_CLAUDE_IGNORE_TERM: "1" } });
  const hung = await stubborn.open();
  const hungPid = hung.process.child.pid;
  const turn = stubborn.driver.prompt(hung, ["[hang]"]);
  await waitFor(async () => (await stubborn.readLog()).some((entry) => entry.in?.type === "user"));
  const started = Date.now();
  await stubborn.driver.close(hung);
  assert.equal(alive(hungPid), false, "SIGKILL fallback reaped the child");
  assert.ok(Date.now() - started < 5_000);
  assert.ok((await stubborn.readLog()).some((entry) => entry.signal === "SIGTERM-ignored"));
  const settled = await turn;
  assert.equal(settled.stopReason, "cancelled", "closing a busy session stops its turn");
  assert.equal((await stubborn.driver.prompt(hung, ["late"])).error, "Claude session is closed");
});

test("shutdown: pool closes Claude before awaiting a wedged turn", async (t) => {
  const h = await harness(t);
  const pool = new SessionPool({ driverFactory: async () => h.driver, sessionOptions: async () => ({ cwd: h.dir }) });
  const scope = { kind: "channel", channelId: "chan", key: "chan" };
  const turn = pool.runTurn(scope, { prompt: "[hang]" });
  assert.ok(await waitFor(async () => (await h.readLog()).some((entry) => entry.in?.type === "user")));
  const handle = h.track(pool.scopes.get("chan").session);
  t.after(async () => {
    if (handle.process?.alive) await handle.process.kill();
    await turn.catch(() => {});
  });
  const outcome = await Promise.race([
    pool.close().then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000)),
  ]);
  assert.equal(outcome, "closed");
  assert.equal((await turn).stopReason, "cancelled");
});

test("timeouts: an idle turn is interrupted, then killed; the outcome says it timed out", async (t) => {
  const h = await harness(t, { idleTimeoutMs: 300 });
  const handle = await h.open();
  const pid = handle.process.child.pid;
  const result = await h.driver.prompt(handle, ["[hang]"]);
  assert.equal(result.stopReason, "error");
  assert.match(result.error, /timed out \(idle 0s\)|timed out/);
  assert.equal(result.timedOut, true);
  assert.ok(await waitFor(() => !alive(pid)));
  assert.equal((await h.driver.prompt(handle, ["recovered"])).stopReason, "end_turn", "the next turn resumes in a new process");
});

test("spawn failure: a missing binary fails open() with a clear error", async (t) => {
  const h = await harness(t, { command: path.join(os.tmpdir(), "no-such-claude-binary") });
  await assert.rejects(h.open(), /Claude could not start|ENOENT/);
});

// --- protocol mapping units -------------------------------------------------

test("protocol: event mapping skips sub-agent traffic and replays; tool titles; usage of a result", () => {
  assert.deepEqual(turnEventsOf({ type: "assistant", parent_tool_use_id: "toolu_x", message: { content: [{ type: "text", text: "sub" }] } }), []);
  assert.deepEqual(turnEventsOf({ type: "user", isReplay: true, message: { content: [{ type: "tool_result" }] } }), []);
  assert.equal(toolTitle("mcp__buzz__mem_get", { query: "core" }), "buzz mem_get: core");
  assert.equal(toolTitle("Read", { file_path: "/a/b.mjs" }), "Read: /a/b.mjs");
  assert.equal(toolTitle("TodoWrite", {}), "TodoWrite");
  assert.equal(usageOfResult({}), null);
  assert.equal(usageOfResult({ usage: {} }), null, "a result without tokens is not a zero-usage row");
  assert.deepEqual(usageOfResult({ usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 9446, cache_creation_input_tokens: 11638 } }), { inputTokens: 21086, outputTokens: 4, totalTokens: 21090, cacheReadTokens: 9446, cacheWriteTokens: 11638 });
});

test("catalog probe: stream-json initialize lists the models and their efforts, never prompts, and exits", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-probe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, "fake.jsonl");
  const tokenFile = path.join(dir, "claude-oauth-token");
  await fs.writeFile(tokenFile, `${FAKE_TOKEN}\n`, { mode: 0o600 });
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const probed = await probeClaudeCatalog({ command: FAKE, env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: tokenFile, CLAUDECODE: "1", FAKE_CLAUDE_LOG: logFile }, cwd: dir });
  assert.deepEqual(probed.model.options.map((o) => o.value), ["default", "sonnet", "haiku"]);
  assert.equal(probed.model.options[0].name, "Default (Opus 5.5)", "the default alias names what it resolves to");
  assert.deepEqual(probed.efforts.haiku.options.map((o) => o.value), ["low", "medium", "high"]);
  assert.ok(!probed.efforts.sonnet.options.some((o) => o.value === "max"), "max runs as xhigh");
  // Buzz's picker and the `models` RPC take it as an ACP probe.
  assert.deepEqual(toModels(probed, "sonnet").models.map((m) => m.id), ["sonnet", "haiku"]);
  assert.deepEqual(toModelList(probed).models.map((m) => m.id), ["default", "sonnet", "haiku"]);
  const log = (await fs.readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const launch = log.find((entry) => entry.argv && entry.argv.includes("--input-format"));
  assert.ok(launch.argv.includes("--print"));
  assert.equal(launch.env.CLAUDECODE, undefined, "a parent Claude session's markers are dropped");
  assert.equal(launch.env.CLAUDE_CODE_OAUTH_TOKEN, FAKE_TOKEN, "the catalog probe signs in with the stored token too");
  assert.ok(log.some((entry) => entry.in?.request?.subtype === "initialize"), "initialize is sent");
  assert.ok(!log.some((entry) => entry.in?.type === "user"), "no prompt is sent");
});
