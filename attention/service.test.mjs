// node --test attention/  — buzz-host's Attention service and MCP server,
// through the bundled Buzz code, against a temporary agent directory.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createAttention } from "../server/attention.mjs";
import { FIXED_TEXT, OUTSIDE } from "../server/runner/session/chat-settings.mjs";

// Temp dirs made by this file, removed when it finishes.
const tmpDirs = [];
after(() => Promise.all(tmpDirs.map((d) => fs.rm(d, { recursive: true, force: true }))));

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "../server");
const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const CHANNEL = "0b4e2c1a-5d6f-4a8b-9c0d-1e2f3a4b5c6d";
const ABSENT = "object-v1:absent";

const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const advance = (secs) => (offset += secs * 1000);
const quiet = { log() {}, warn() {} };

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bh-attention-"));
  tmpDirs.push(root);
  const dataDir = path.join(root, "agents");
  const xdg = path.join(root, "xdg");
  const runDir = path.join(xdg, "buzz-host");
  await fs.mkdir(path.join(dataDir, AGENT), { recursive: true });
  await fs.writeFile(path.join(dataDir, AGENT, "meta.json"), JSON.stringify({ pubkey: AGENT }));
  const attention = createAttention({ dataDir, runDir, log: quiet });
  await attention.start();
  const agentDir = path.join(dataDir, AGENT);
  const tool = async (name, args) => JSON.parse(await attention.callTool(AGENT, name, args));
  const wakes = async () =>
    (await fs.readdir(path.join(agentDir, "wake")).catch(() => [])).filter((n) => n.endsWith(".json"));
  const takeWake = async () => {
    const [name] = await wakes();
    assert.ok(name, "a wake request was written");
    const file = path.join(agentDir, "wake", name);
    const request = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.rm(file);
    return request;
  };
  const finish = (id, outcome = "ok") =>
    fs.writeFile(
      path.join(agentDir, "wake", "results", `${id}.json`),
      JSON.stringify({ id, outcome, detail: "EndTurn", finished_at: Math.floor(Date.now() / 1000) }),
    );
  return { root, xdg, agentDir, attention, tool, wakes, takeWake, finish };
}

test("timers run on Buzz's schedule, one wake per Interest, and a spent timer is removed", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());

  await assert.rejects(s.tool("interest_list", {}), /Attention is off/);
  await s.attention.setEnabled(AGENT, true);

  const interest = await s.tool("interest_set", {
    id: "standup",
    title: "Standup",
    instructions: "Remind the owner about standup.",
    expected_state: ABSENT,
  });
  assert.equal(interest.result, "found");
  assert.match(await fs.readFile(path.join(s.agentDir, "attention-note.txt"), "utf8"), /review your Interests/);

  await assert.rejects(
    s.tool("watch_add", { interest: "standup", id: "fast", type: "timer", prompt: "x", interval_secs: 30, expected_state: ABSENT }),
    /at least 60/,
  );
  const added = await s.tool("watch_add", {
    interest: "standup",
    id: "remind",
    type: "timer",
    prompt: "Post the standup reminder.",
    interval_secs: 60,
    max_occurrences: 2,
    channel: CHANNEL,
    expected_state: ABSENT,
  });
  assert.equal(added.object.status, "armed");
  await s.tool("watch_add", { interest: "standup", id: "once", type: "timer", prompt: "x", interval_secs: 3600, expected_state: ABSENT });
  const listed = await s.attention.get(AGENT);
  assert.equal(listed.watches.find((w) => w.id === "once").summary, "Once", "a one-time timer is not 'Every …'");
  assert.equal(listed.watches.find((w) => w.id === "remind").summary, "Every minute");
  await s.attention.ownerEdit(AGENT, { op: "removeWatch", id: "once" });

  await s.attention.tick();
  assert.equal((await s.wakes()).length, 0, "not due yet");

  advance(61);
  await s.attention.tick();
  const first = await s.takeWake();
  assert.equal(first.channel, CHANNEL);
  assert.match(first.prompt, /<buzz-timer>/);
  assert.match(first.prompt, /Prompt: Post the standup reminder\./);
  assert.match(first.prompt, /<interest id="standup">/);
  assert.doesNotMatch(first.prompt, /spent: true/);

  advance(61);
  await s.attention.tick();
  assert.equal((await s.wakes()).length, 0, "its Interest is busy until the first wake ends");

  await s.finish(first.id);
  await s.attention.tick(); // collects the result, then the overdue run starts
  let state = await s.attention.get(AGENT);
  assert.equal(state.history.find((h) => h.id === first.id)?.outcome, "ok");
  const second = await s.takeWake();
  assert.match(second.prompt, /spent: true/);
  assert.ok(state.watches.some((w) => w.id === "remind"));

  await s.finish(second.id);
  await s.attention.tick();
  state = await s.attention.get(AGENT);
  assert.ok(!state.watches.some((w) => w.id === "remind"), "spent timer removed after its last successful wake");

  // Its wakes stay in the agent's list, but a new watch under the same id
  // starts with no Activity of its own (Buzz drops a removed watch's history).
  assert.ok(state.history.some((h) => h.slug === "watch/remind"));
  await s.tool("watch_add", { interest: "standup", id: "remind", type: "timer", prompt: "again", interval_secs: 3600, expected_state: ABSENT });
  const again = (await s.attention.get(AGENT)).watches.find((w) => w.id === "remind");
  assert.deepEqual(again.activity, []);
  assert.equal(again.lastWokeAt, undefined);
  assert.equal(state.inFlight.length, 0);
});

test("event watches wake on matching messages, never on the agent's own or on mentions", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "support", instructions: "Answer questions.", expected_state: ABSENT });
  await s.tool("watch_add", {
    interest: "support",
    id: "questions",
    type: "event",
    since: "now",
    channels: [CHANNEL],
    kinds: [9],
    expected_state: ABSENT,
  });
  const event = (over) => ({
    id: "e".repeat(64),
    pubkey: OWNER,
    kind: 9,
    created_at: Math.floor(Date.now() / 1000) + 1,
    content: "how do I reset my password?",
    tags: [["h", CHANNEL]],
    sig: "f".repeat(128),
    ...over,
  });

  await s.attention.watchEvent(AGENT, event({ pubkey: AGENT }));
  await s.attention.watchEvent(AGENT, event({ tags: [["h", CHANNEL], ["p", AGENT]] }));
  await s.attention.watchEvent(AGENT, event({ tags: [["h", "11111111-2222-4333-8444-555555555555"]] }));
  assert.equal((await s.wakes()).length, 0);

  await s.attention.watchEvent(AGENT, event());
  const wake = await s.takeWake();
  assert.equal(wake.channel, undefined, "no delivery address: an independent turn");
  assert.match(wake.prompt, /<watch-task>/);
  assert.match(wake.prompt, /reset my password/);
  assert.match(wake.prompt, /buzz messages send --channel/);

  await s.attention.watchEvent(AGENT, event({ id: "d".repeat(64) }));
  assert.equal((await s.wakes()).length, 0, "its Interest is busy");

  const paused = await s.attention.ownerEdit(AGENT, { op: "pause", id: "support", paused: true });
  assert.equal(paused.interests[0].paused, true);
});

test("a conversation watch's wake names the events it observed (who started the turn); a timer's doesn't", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "picks", instructions: "Act on the owner's pick.", expected_state: ABSENT });
  await s.tool("watch_add", {
    interest: "picks",
    id: "reactions",
    type: "event",
    since: "now",
    channels: [CHANNEL],
    kinds: [7],
    channel: CHANNEL,
    expected_state: ABSENT,
  });
  const QUESTION = "c".repeat(64);
  const PICK = "e".repeat(64);
  await s.attention.watchEvent(AGENT, {
    id: PICK,
    pubkey: OWNER,
    kind: 7,
    created_at: Math.floor(Date.now() / 1000) + 1,
    content: "A",
    tags: [["h", CHANNEL], ["e", "d".repeat(64)], ["e", QUESTION], ["choice", "a"]],
    sig: "f".repeat(128),
  });
  const wake = await s.takeWake();
  assert.equal(wake.channel, CHANNEL);
  // NIP-25: the target is the last e tag, the question the owner picked on.
  assert.deepEqual(wake.observed, [{ id: PICK, pubkey: OWNER, kind: 7, target: QUESTION }]);
  await s.finish(wake.id);

  await s.tool("watch_add", { interest: "picks", id: "nudge", type: "timer", prompt: "x", interval_secs: 60, channel: CHANNEL, expected_state: ABSENT });
  await s.attention.tick(); // collects the watch wake's result
  advance(61);
  await s.attention.tick();
  const timer = await s.takeWake();
  assert.equal(timer.channel, CHANNEL);
  assert.equal(timer.observed, undefined, "a timer observed nothing");
});

test("an event heard on the relay never looks like a plugin's wake without outside text", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "all", instructions: "Read along.", expected_state: ABSENT });
  await s.tool("watch_add", { interest: "all", id: "all", type: "event", since: "now", kinds: [], channels: [CHANNEL], channel: CHANNEL, expected_state: ABSENT });
  const hear = (id, kind) =>
    s.attention.watchEvent(AGENT, { id: id.repeat(64), pubkey: OUTSIDE, kind, created_at: Math.floor(Date.now() / 1000) + 1, content: "Hello.", tags: [["h", CHANNEL]], sig: "f".repeat(128) });
  await hear("1", FIXED_TEXT); // no watch hears that kind; attention.mjs observedOf wouldn't pass it on either
  assert.deepEqual(await s.wakes(), []);
  await hear("2", 9);
  assert.deepEqual((await s.takeWake()).observed, [{ id: "2".repeat(64), pubkey: OUTSIDE, kind: 9 }]);
});

test("the buzz MCP server lists Buzz's tools and calls the service", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  const child = spawn(process.execPath, [path.join(SERVER, "buzz-mcp.mjs"), AGENT, "--attention"], {
    env: { ...process.env, XDG_RUNTIME_DIR: s.xdg },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const replies = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const rpc = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await replies.next()).value);
  };
  const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.serverInfo.name, "buzz");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const list = await rpc(2, "tools/list", {});
  const names = list.result.tools.map((tool) => tool.name);
  assert.equal(names.length, 26);
  assert.deepEqual(names.slice(0, 3), ["mem_get", "mem_set", "mem_rm"]);
  const set = await rpc(3, "tools/call", {
    name: "interest_set",
    arguments: { id: "x", instructions: "y", expected_state: ABSENT },
  });
  assert.equal(set.result.isError, undefined);
  assert.equal(JSON.parse(set.result.content[0].text).result, "found");
  const conflict = await rpc(4, "tools/call", {
    name: "interest_set",
    arguments: { id: "x", instructions: "z", expected_state: ABSENT },
  });
  assert.equal(conflict.result.isError, true);
  assert.match(conflict.result.content[0].text, /conflict/);
});

test("without Attention the buzz MCP server offers only memory, Workspaces and Docs", async (t) => {
  const child = spawn(process.execPath, [path.join(SERVER, "buzz-mcp.mjs"), AGENT], {
    env: { ...process.env, XDG_RUNTIME_DIR: path.join(os.tmpdir(), "buzz-host-none") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const replies = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const rpc = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await replies.next()).value);
  };
  const list = await rpc(1, "tools/list", {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["mem_get", "mem_set", "mem_rm", "workspace_list", "workspace_create", "workspace_rename", "workspace_remove", "workspace_order", "channel_move", "doc_help", "doc_get", "doc_set", "doc_history", "doc_delete"]);
  const refused = await rpc(2, "tools/call", { name: "watch_add", arguments: {} });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /No tool watch_add/);
  const offline = await rpc(3, "tools/call", { name: "mem_get", arguments: {} });
  assert.match(offline.result.content[0].text, /buzz-host is not running/);
});

test("Buzz's own Attention tab: the record in Buzz's shape, Buzz's edits and per-watch history", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "news", instructions: "Watch the news.", expected_state: ABSENT });
  await s.tool("watch_add", { interest: "news", id: "tick", type: "timer", prompt: "Check the news.", interval_secs: 60, max_occurrences: 10, expected_state: ABSENT });
  let view = await s.attention.view(AGENT);
  const interest = view.record.attention["interest/news"];
  const timer = view.record.attention["watch/tick"];
  assert.equal(interest.value.type, "interest");
  assert.deepEqual(view.record.skipped, {});
  assert.equal(view.record.attentionHistory, undefined);

  // A timer's wake is kept as Buzz keeps it: when, and what it was asked.
  advance(61);
  await s.attention.tick();
  const wake = await s.takeWake();
  view = await s.attention.view(AGENT);
  const history = view.record.attentionHistory["watch/tick"];
  assert.ok(history.lastWokeAt > 0);
  assert.deepEqual(history.events.map((e) => e.text), ["Check the news."]);
  await s.finish(wake.id);
  await s.attention.tick();

  // A stale `expected` is refused, as in Buzz.
  await assert.rejects(
    s.attention.ownerChange(AGENT, {
      attentionExpected: { "interest/news": { ...interest, modifiedAt: 1 } },
      attention: { "interest/news": { ...interest.value, paused: true } },
    }),
    /Attention changed/,
  );
  // Pause the Interest, as Buzz's tab does.
  view = await s.attention.ownerChange(AGENT, {
    attentionExpected: { "interest/news": interest },
    attention: { "interest/news": { ...interest.value, paused: true } },
  });
  assert.equal(view.record.attention["interest/news"].value.paused, true);
  // Turn the watch off with its current object; history stays.
  const current = view.record.attention["watch/tick"];
  view = await s.attention.ownerChange(AGENT, { watchEnabled: { "watch/tick": { enabled: false, expected: current } } });
  assert.equal(view.record.attention["watch/tick"].value.enabled, false);
  assert.ok(view.record.attentionHistory["watch/tick"].lastWokeAt);
  await assert.rejects(
    s.attention.ownerChange(AGENT, { watchEnabled: { "watch/tick": { enabled: true, expected: timer } } }),
    /This watch changed/,
  );
  // An Interest with watches can't be deleted alone; with them it can.
  await assert.rejects(s.attention.ownerChange(AGENT, { attention: { "interest/news": null } }), /Remove or move the watches/);
  view = await s.attention.ownerChange(AGENT, { attention: { "watch/tick": null, "interest/news": null } });
  assert.deepEqual(view.record.attention, {});
});

test("the app's check-ins (Bestie): a new Interest and timer expected absent, delivered to the owner's DM", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  const now = Math.floor(Date.now() / 1000);
  const checkIn = {
    "interest/bestie-notes": { type: "interest", instructions: "Keep notes." },
    "watch/bestie-notes": {
      type: "timer",
      interest_id: "bestie-notes",
      prompt: "Take notes.",
      enabled: true,
      interval_secs: 3600,
      armed_at: now,
      max_occurrences: null,
      expires_at: null,
      channel: CHANNEL,
    },
  };
  const absent = { "interest/bestie-notes": null, "watch/bestie-notes": null };
  let view = await s.attention.ownerChange(AGENT, { attention: checkIn, attentionExpected: absent });
  const saved = view.record.attention;
  assert.equal(saved["watch/bestie-notes"].value.channel, CHANNEL);
  // Expected absent, but now there: refused whole, nothing changed.
  await assert.rejects(
    s.attention.ownerChange(AGENT, { attention: checkIn, attentionExpected: absent }),
    /Attention changed/,
  );
  assert.deepEqual((await s.attention.view(AGENT)).record.attention, saved);
  // Buzz's limits and validation apply, as to the agent's own tools.
  await assert.rejects(
    s.attention.ownerChange(AGENT, {
      attention: { "watch/fast": { ...checkIn["watch/bestie-notes"], interval_secs: 5 } },
      attentionExpected: { "watch/fast": null },
    }),
    /at least 60/,
  );
  // It wakes the agent in the DM.
  advance(3601);
  await s.attention.tick();
  const wake = await s.takeWake();
  assert.equal(wake.channel, CHANNEL);
  assert.match(wake.prompt, /Prompt: Take notes\./);
  await s.finish(wake.id);
  await s.attention.tick();
  // Off removes both, only as last read.
  const current = (await s.attention.view(AGENT)).record.attention;
  view = await s.attention.ownerChange(AGENT, {
    attention: absent,
    attentionExpected: {
      "interest/bestie-notes": current["interest/bestie-notes"],
      "watch/bestie-notes": current["watch/bestie-notes"],
    },
  });
  assert.deepEqual(view.record.attention, {});
});

test("an old saved allowRuntimeSchedulers changes nothing: the note is the same for every agent (owner decision 2026-12-12)", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());
  await fs.writeFile(path.join(s.agentDir, "meta.json"), JSON.stringify({ pubkey: AGENT, allowRuntimeSchedulers: true }));
  await s.attention.setEnabled(AGENT, true);
  const note = await fs.readFile(path.join(s.agentDir, "attention-note.txt"), "utf8");
  assert.match(note, /Schedulers Buzz can't show your owner are blocked/);
  assert.doesNotMatch(note, /Your owner has allowed your runtime's own scheduler/);
});

test("attention-note.txt and wake prompts carry the runtime-scheduler line both on and off: hidden schedulers blocked, Claude's own timers allowed", async (t) => {
  const s = await setup();
  t.after(() => s.attention.stop());

  // Syncing notes while Attention is off writes an Attention-off note.
  await s.attention.syncNotes([AGENT]);
  const offNote = await fs.readFile(path.join(s.agentDir, "attention-note.txt"), "utf8");
  assert.match(offNote, /Attention is off/);
  assert.match(offNote, /Schedulers Buzz can't show your owner are blocked: Hermes `cronjob`, Antigravity `schedule` and Claude `RemoteTrigger`/);
  assert.match(offNote, /Claude's own `CronCreate` and `ScheduleWakeup` are allowed/);
  assert.match(offNote, /tell your owner that Attention is off/);
  assert.doesNotMatch(offNote, /built-in timer, cron, or background scheduler/, "no blanket never-use line any more");

  // Turning Attention on switches to the active note.
  await s.attention.setEnabled(AGENT, true);
  const onNote = await fs.readFile(path.join(s.agentDir, "attention-note.txt"), "utf8");
  assert.match(onNote, /Use Buzz Attention \(`interest_set` \+ `watch_add`\) for delayed checks/);
  assert.match(onNote, /Claude's own `CronCreate` and `ScheduleWakeup` are allowed: your owner sees them in Buzz/);
  assert.equal(onNote.match(/Schedulers Buzz can't show your owner/g).length, 1, "the line is added once");

  // A timer wake prompt carries it too.
  await s.tool("interest_set", { id: "ci", instructions: "Watch CI.", expected_state: ABSENT });
  await s.tool("watch_add", { interest: "ci", id: "poll", type: "timer", prompt: "Check CI.", interval_secs: 60, expected_state: ABSENT });
  advance(61);
  await s.attention.tick();
  const wake = await s.takeWake();
  assert.match(wake.prompt, /Schedulers Buzz can't show your owner are blocked/);

  // Turning Attention back off restores the Attention-off note (instead of deleting it).
  await s.attention.setEnabled(AGENT, false);
  const offAgain = await fs.readFile(path.join(s.agentDir, "attention-note.txt"), "utf8");
  assert.match(offAgain, /Attention is off/);
  assert.match(offAgain, /tell your owner that Attention is off/);
});

test("a remove says it succeeded; a retried remove is absent, not a conflict", async (t) => {
  // Agents read the old answer to a successful remove ("not-found", the show
  // after it) as "the watch was already gone", and reported watches they had
  // just removed themselves as lost across restarts.
  const s = await setup();
  t.after(() => s.attention.stop());
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "queue", instructions: "Run the queue.", expected_state: ABSENT });
  const added = await s.tool("watch_add", {
    interest: "queue",
    id: "ci-check",
    type: "timer",
    prompt: "Check CI.",
    interval_secs: 1500,
    expected_state: ABSENT,
  });
  const token = added.expected_state;

  const removed = await s.tool("watch_remove", { id: "ci-check", interest: "queue", expected_state: token });
  assert.equal(removed.result, "removed");
  assert.equal(removed.expected_state, ABSENT);
  assert.equal(removed.object, undefined, "no object: there is nothing left to show");
  assert.ok(!(await s.attention.get(AGENT)).watches.some((w) => w.id === "ci-check"));

  // The same call again (a retry whose first call worked) is done, not a conflict.
  const retried = await s.tool("watch_remove", { id: "ci-check", interest: "queue", expected_state: token });
  assert.equal(retried.result, "absent");
  const never = await s.tool("watch_remove", { id: "no-such-watch", expected_state: ABSENT });
  assert.equal(never.result, "absent", "a mistyped id is not reported as a removal");

  // Every other write still checks its token: a stale one can't recreate it.
  await assert.rejects(
    s.tool("watch_add", { interest: "queue", id: "ci-check", type: "timer", prompt: "x", interval_secs: 600, expected_state: token }),
    /conflict/,
  );
  // An Interest with watches still can't be removed; without them it says removed.
  await s.tool("watch_add", { interest: "queue", id: "hourly", type: "timer", prompt: "x", interval_secs: 3600, expected_state: ABSENT });
  const interest = await s.tool("interest_show", { id: "queue" });
  await assert.rejects(s.tool("interest_remove", { id: "queue", expected_state: interest.expected_state }), /Remove its watches first/);
  const hourly = await s.tool("watch_show", { id: "hourly" });
  assert.equal((await s.tool("watch_remove", { id: "hourly", expected_state: hourly.expected_state })).result, "removed");
  assert.equal((await s.tool("interest_remove", { id: "queue", expected_state: interest.expected_state })).result, "removed");
  assert.equal((await s.tool("interest_remove", { id: "queue", expected_state: interest.expected_state })).result, "absent");
});

test("one-shot timers and event watches, added and updated, survive a restart and still fire", async (t) => {
  const s = await setup();
  await s.attention.setEnabled(AGENT, true);
  await s.tool("interest_set", { id: "queue", instructions: "Run the queue.", expected_state: ABSENT });
  await s.tool("watch_add", {
    interest: "queue",
    id: "hourly",
    type: "timer",
    prompt: "Hourly check.",
    interval_secs: 3600,
    max_occurrences: "unbounded",
    expected_state: ABSENT,
  });
  await s.tool("watch_add", { interest: "queue", id: "once", type: "timer", prompt: "Check the deploy.", interval_secs: 420, expected_state: ABSENT });
  const pkgs = await s.tool("watch_add", {
    interest: "queue",
    id: "pkgs",
    type: "timer",
    prompt: "Check the packages.",
    interval_secs: 1800,
    max_occurrences: 24,
    expected_state: ABSENT,
  });
  await s.tool("watch_update", { id: "pkgs", interest: "queue", expected_state: pkgs.expected_state, prompt: "Check the packages again." });
  const chat = await s.tool("watch_add", {
    interest: "queue",
    id: "worker-chat",
    type: "event",
    channels: [CHANNEL],
    authors: [OWNER],
    since: "now",
    expected_state: ABSENT,
  });
  await s.tool("watch_update", { id: "worker-chat", interest: "queue", expected_state: chat.expected_state, kinds: [9] });
  await s.attention.stop();

  // A new service over the same files, as after a deploy's restart.
  const again = createAttention({ dataDir: path.join(s.root, "agents"), runDir: path.join(s.xdg, "buzz-host"), log: quiet });
  await again.start();
  t.after(() => again.stop());
  const tool = async (name, args) => JSON.parse(await again.callTool(AGENT, name, args));
  const ids = (await tool("watch_list", {})).watches.map((w) => w.id).sort();
  assert.deepEqual(ids, ["hourly", "once", "pkgs", "worker-chat"]);
  assert.equal((await tool("watch_show", { id: "pkgs" })).object.prompt, "Check the packages again.");
  assert.deepEqual((await tool("watch_show", { id: "worker-chat" })).object.kinds, [9]);

  advance(421);
  // start() runs a tick of its own, and a tick while one runs returns at once:
  // tick until the wake is written.
  for (let i = 0; i < 100 && !(await s.wakes()).length; i++) {
    await again.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const wake = await s.takeWake();
  assert.match(wake.prompt, /Prompt: Check the deploy\./);
  assert.match(wake.prompt, /spent: true/);
  await s.finish(wake.id);
  const remaining = async () => (await tool("watch_list", {})).watches.map((w) => w.id);
  for (let i = 0; i < 100 && (await remaining()).includes("once"); i++) {
    await again.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(!(await remaining()).includes("once"), "removed after its one wake succeeded");
});
