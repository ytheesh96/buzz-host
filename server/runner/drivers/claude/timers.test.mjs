// Claude's own timers on the native driver: turns Claude starts by itself are
// adopted (not dropped), crons come back on --resume, and the guest-cap hook
// answers in-process. Scripted with testing/fake-claude.mjs (CLI 2.1.337 shapes).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeDriver } from "./driver.mjs";
import { removeClaudeKey, writeClaudeKey } from "../../claude-key.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude.mjs");
const quiet = { warn() {}, debug() {}, log() {}, error() {} };

async function harness(t, { env = {}, ...options } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-timers-"));
  const sessions = path.join(dir, "sessions");
  await fs.mkdir(sessions);
  const logFile = path.join(dir, "fake.jsonl");
  const { CLAUDE_CODE_OAUTH_TOKEN: _ignored, ...baseEnv } = process.env;
  const driver = createClaudeDriver({
    command: FAKE,
    env: { ...baseEnv, BUZZ_HOST_CLAUDE_TOKEN_FILE: path.join(dir, "claude-oauth-token"), FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_SESSIONS: sessions, FAKE_CLAUDE_TOOL_MS: "100", ...env },
    version: "2.1.337 (Claude Code)",
    sessionExists: async (id) => existsSync(path.join(sessions, id)),
    killGraceMs: 300,
    log: quiet,
    ...options,
  });
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await driver.close(handle).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  const autos = [];
  const lifecycle = [];
  const open = async (opts = {}) => {
    const handle = await driver.open({
      cwd: dir,
      onAutonomousTurn: (auto) => autos.push(auto),
      onProcessStart: (info) => lifecycle.push(["start", info]),
      onProcessExit: (info) => lifecycle.push(["exit", info]),
      ...opts,
    });
    handles.push(handle);
    return handle;
  };
  const readLog = async () => (await fs.readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { driver, dir, sessions, open, autos, lifecycle, readLog };
}

const waitFor = async (predicate, ms = 4_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await predicate()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

function collector() {
  const events = [];
  return { events, onEvent: (event) => events.push(event) };
}

test("autonomous: a CronCreate fire with no turn running is adopted with its wakeup_source, its events replayed on attach", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const set = collector();
  const first = await h.driver.prompt(handle, ["[cron-once:300]"], { onEvent: set.onEvent });
  assert.equal(first.stopReason, "end_turn");
  const created = set.events.find((event) => event.type === "tool_start" && event.name === "CronCreate");
  assert.ok(created, "the CronCreate call streams as a tool event (the ledger reads it)");
  assert.equal(created.input.recurring, false);
  assert.match(set.events.find((event) => event.type === "tool_result" && event.id === created.id).preview, /Scheduled one-shot task [0-9a-f]{8}/);

  assert.ok(await waitFor(() => h.autos.length === 1), "the fire reached the session's owner");
  const [auto] = h.autos;
  assert.equal(auto.source, "schedule_wakeup");
  assert.equal(auto.sessionId, handle.sessionId);
  // Attaching late still gets everything the turn said.
  await new Promise((r) => setTimeout(r, 100));
  const fired = collector();
  const result = await auto.attach({ onEvent: fired.onEvent });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "fired: CRON-ONCE");
  assert.ok(result.usage?.totalTokens > 0, "usage is kept for the chat");
  assert.deepEqual(fired.events.filter((event) => event.type === "message").map((event) => event.text), ["fired: CRON-ONCE"]);
  assert.equal(handle.process.busy, false, "settled");
});

test("autonomous: a ScheduleWakeup fire is a loop_wakeup with its scheduled time", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  const before = Date.now();
  await h.driver.prompt(handle, ["[wakeup:250]"]);
  assert.ok(await waitFor(() => h.autos.length === 1));
  const [auto] = h.autos;
  assert.equal(auto.source, "loop_wakeup");
  assert.ok(auto.scheduledFor >= before + 250 && auto.scheduledFor < before + 2_000);
  assert.equal((await auto.attach({})).text, "fired: WAKE-FIRE");
});

test("autonomous: a message arriving mid-fire waits for the fired turn, then gets its own answer; neither takes the other's text", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_FIRE_MS: "400" } });
  const handle = await h.open();
  await h.driver.prompt(handle, ["[cron-once:200]"]);
  assert.ok(await waitFor(() => h.autos.length === 1));
  const [auto] = h.autos;
  const fired = auto.attach({});
  // The owner writes while the fire is running.
  const answer = await h.driver.prompt(handle, ["hello there"]);
  assert.equal(answer.stopReason, "end_turn");
  assert.equal(answer.text, "echo: hello there");
  const firedResult = await fired;
  assert.equal(firedResult.text, "fired: CRON-ONCE");
  assert.equal(h.autos.length, 1, "the owner's turn is not adopted");
});

test("autonomous: a yielded turn whose background agent finishes while idle comes back as an adopted turn and posts", async (t) => {
  const h = await harness(t, { env: { FAKE_CLAUDE_BG_MS: "300" } });
  const handle = await h.open();
  const turn = await h.driver.prompt(handle, ["[bg-agent]"], { shouldYield: () => true });
  assert.equal(turn.stopReason, "end_turn");
  assert.equal(turn.text, "agent started", "the turn ended once only the agent was left");
  assert.ok(await waitFor(() => h.autos.length === 1), "the agent's follow-up is adopted, not dropped");
  const [auto] = h.autos;
  assert.equal(auto.source, "background", "not a timer");
  const result = await auto.attach({});
  assert.equal(result.text, "agent finished");
  assert.equal(handle.process.busy, false);
});

test("resume: a released session's CronCreate job comes back with --resume and fires in the new process (exit/start reported)", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  await h.driver.prompt(handle, ["[cron-once:900]"]);
  const sessionId = handle.sessionId;
  await h.driver.close(handle);
  assert.ok(await waitFor(() => h.lifecycle.some(([kind, info]) => kind === "exit" && info.sessionId === sessionId)));
  assert.equal(h.autos.length, 0, "the closed process fired nothing");
  const reopened = await h.open({ resumeSessionId: sessionId });
  assert.equal(reopened.sessionId, sessionId);
  assert.ok(h.lifecycle.some(([kind, info]) => kind === "start" && info.resumed === true && info.sessionId === sessionId));
  assert.ok(await waitFor(() => h.autos.length === 1), "Claude's own restore fired it");
  assert.equal(h.autos[0].source, "schedule_wakeup");
  assert.equal((await h.autos[0].attach({})).text, "fired: CRON-ONCE");
  const restored = (await h.readLog()).find((entry) => entry.restoredCrons);
  assert.equal(restored.restoredCrons.length, 1);
});

test("resume: a ScheduleWakeup does not survive its process", async (t) => {
  const h = await harness(t);
  const handle = await h.open();
  await h.driver.prompt(handle, ["[wakeup:500]"]);
  await h.driver.close(handle);
  await h.open({ resumeSessionId: handle.sessionId });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(h.autos.length, 0);
});

test("guard: with a timerGuard, initialize registers a PreToolUse hook and a denied call never schedules anything", async (t) => {
  const h = await harness(t);
  const asked = [];
  const handle = await h.open({ timerGuard: (tool, input, info) => { asked.push({ tool, input, info }); return tool === "CronCreate" ? "A shared agent may have at most 5 timers." : ""; } });
  const init = (await h.readLog()).find((entry) => entry.in?.request?.subtype === "initialize");
  assert.deepEqual(init.in.request.hooks, { PreToolUse: [{ matcher: "CronCreate|ScheduleWakeup", hookCallbackIds: ["bh_timer_guard"] }] });
  const events = collector();
  await h.driver.prompt(handle, ["[cron-once:200] [wakeup:200]"], { onEvent: events.onEvent });
  assert.deepEqual(asked.map((entry) => entry.tool), ["CronCreate", "ScheduleWakeup"]);
  assert.equal(asked[0].info.sessionId, handle.sessionId);
  assert.equal(asked[0].input.recurring, false);
  const results = events.events.filter((event) => event.type === "tool_result");
  assert.equal(results[0].is_error, true);
  assert.match(results[0].preview, /hook error: A shared agent may have at most 5 timers/);
  assert.equal(results[1].is_error, false, "the allowed one ran");
  assert.ok(await waitFor(() => h.autos.length === 1));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.autos.length, 1, "only the allowed wakeup fired");
  assert.equal(h.autos[0].source, "loop_wakeup");
});

test("a removed or replaced API key: the next message runs on a new process without it, in the same session, whatever still runs in the background", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-key-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const key = ["sk", "ant", "api03", "k".repeat(40)].join("-");
  await writeClaudeKey(key, { env });
  const h = await harness(t, { env });
  const handle = await h.open();
  const { sessionId } = await h.driver.prompt(handle, ["one"], {});
  await h.driver.prompt(handle, ["two"], {});
  await writeClaudeKey(`${key}2`, { env });
  await h.driver.prompt(handle, ["[background]"], {});
  await removeClaudeKey({ env });
  assert.equal((await h.driver.prompt(handle, ["three"], {})).sessionId, sessionId);
  const starts = (await h.readLog()).filter((entry) => entry.argv);
  assert.deepEqual(starts.map((entry) => entry.argv.includes("--settings")), [true, true, false]);
  assert.equal(starts[2].argv[starts[2].argv.indexOf("--resume") + 1], sessionId);
});

test("a message that comes while a timer's turn runs on a removed key waits for its end, then runs without the key", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-key-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, FAKE_CLAUDE_FIRE_MS: "400" };
  await writeClaudeKey(["sk", "ant", "api03", "k".repeat(40)].join("-"), { env });
  const h = await harness(t, { env });
  const handle = await h.open();
  await h.driver.prompt(handle, ["[wakeup:100]"], {});
  assert.ok(await waitFor(() => h.autos.length === 1));
  await removeClaudeKey({ env });
  assert.equal((await h.driver.prompt(handle, ["hello"], {})).text, "echo: hello");
  const log = await h.readLog();
  const starts = log.filter((entry) => entry.argv);
  assert.deepEqual(starts.map((entry) => entry.argv.includes("--settings")), [true, false]);
  assert.equal(log.find((entry) => entry.in?.message?.content === "hello").pid, starts[1].pid);
});
