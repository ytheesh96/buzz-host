import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DENIALS_FILE, LOG_INTERVAL_MS, createSchedulerDenials, readDenialSummary, summarizeArgs } from "./scheduler-denials.mjs";

const AGENT = "a".repeat(64);
const DAY = Date.parse("2026-12-06T10:00:00Z");

async function harness(t, { start = DAY } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sched-denials-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let now = start;
  const lines = [];
  const notices = [];
  const denials = createSchedulerDenials({
    agentPubkey: AGENT,
    agentDir: dir,
    clock: () => now,
    log: { warn: (line) => lines.push(line) },
    notify: async (scope, text) => notices.push({ scope, text }),
  });
  const parsed = () => lines.filter((line) => line.startsWith("scheduler-denied ")).map((line) => JSON.parse(line.slice("scheduler-denied ".length)));
  return { dir, denials, lines, parsed, notices, advance: (ms) => { now += ms; }, now: () => now };
}

const scope = { channelId: "chan-1", key: "chan-1", replyTo: "evt-1" };

test("a blocked attempt is one structured journal line: agent, runtime, tool, timestamp, capped args", async (t) => {
  const h = await harness(t);
  await h.denials.observe(
    { type: "tool_start", id: "tc1", name: "RemoteTrigger", input: { action: "create", prompt: `check the build and ping me ${"x".repeat(200)}`, recurring: true, token: "sk-secretsecretsecret" } },
    { scope, runtime: "claude", ownerTurn: true },
  );
  const [line] = h.parsed();
  assert.equal(h.parsed().length, 1);
  assert.equal(line.event, "runtime_scheduler_denied");
  assert.equal(line.agent, AGENT);
  assert.equal(line.runtime, "claude");
  assert.equal(line.tool, "RemoteTrigger");
  assert.equal(line.ts, new Date(DAY).toISOString());
  assert.equal(line.args.action, "create");
  assert.equal(line.args.recurring, "true");
  assert.ok(line.args.prompt.length <= 41, "the prompt is cut to a short summary");
  assert.ok(!JSON.stringify(line).includes("sk-secret"), "unlisted keys (secrets) never logged");
});

test("args: token-like strings are redacted even in logged fields", () => {
  const args = summarizeArgs({ prompt: "use sk-abcdefghijklmnop now", name: "nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqq" });
  assert.ok(!args.prompt.includes("sk-abcdefghijklmnop"));
  assert.match(args.name, /\[redacted\]/);
  assert.deepEqual(summarizeArgs(null), {});
  assert.deepEqual(summarizeArgs("string"), {});
});

test("a retry loop can't flood the log: one line per tool per minute, suppressed attempts counted on the next", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 20; i++) {
    await h.denials.observe({ type: "tool_start", id: `tc${i}`, title: "schedule" }, { scope, runtime: "antigravity" });
    h.advance(1_000);
  }
  assert.equal(h.parsed().length, 1, "20 attempts in 20 s: one line");
  h.advance(LOG_INTERVAL_MS);
  await h.denials.observe({ type: "tool_start", id: "tc-late", title: "schedule" }, { scope, runtime: "antigravity" });
  const lines = h.parsed();
  assert.equal(lines.length, 2);
  assert.equal(lines[1].suppressed, 19);
  const summary = await readDenialSummary(h.dir, h.now());
  assert.equal(summary.tools.schedule.count, 21, "every attempt is counted");
});

test("the same tool call (start + updates) is one attempt", async (t) => {
  const h = await harness(t);
  await h.denials.observe({ type: "tool_start", id: "same", title: "cronjob" }, { scope, runtime: "hermes" });
  await h.denials.observe({ type: "tool_update", id: "same", title: "cronjob", status: "failed", text: "Runtime scheduling (cronjob) is disabled for Buzz agents" }, { scope, runtime: "hermes" });
  assert.equal((await readDenialSummary(h.dir, h.now())).tools.cronjob.count, 1);
});

test("owner notice: at most once per agent/tool/day, only in a turn the owner started", async (t) => {
  const h = await harness(t);
  // A turn someone else started: counted and logged, but no notice to other people.
  await h.denials.observe({ type: "tool_start", id: "g1", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: false });
  assert.equal(h.notices.length, 0);
  await h.denials.observe({ type: "tool_start", id: "o1", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: true });
  await h.denials.observe({ type: "tool_start", id: "o2", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: true });
  assert.equal(h.notices.length, 1, "repeated attempts are counted, not re-notified");
  assert.equal(h.notices[0].scope, scope);
  assert.match(h.notices[0].text, /Blocked a runtime scheduler call \(`RemoteTrigger` on claude\)/);
  assert.match(h.notices[0].text, /Buzz can't show it to you/);
  // Another tool the same day gets its own notice.
  await h.denials.observe({ type: "tool_start", id: "o3", title: "cronjob" }, { scope, runtime: "hermes", ownerTurn: true });
  assert.equal(h.notices.length, 2);
  // The next day starts over.
  h.advance(24 * 3600 * 1000);
  await h.denials.observe({ type: "tool_start", id: "o4", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: true });
  assert.equal(h.notices.length, 3);
  const summary = await readDenialSummary(h.dir, h.now());
  assert.deepEqual(Object.keys(summary.tools), ["RemoteTrigger"], "yesterday's counts are not today's");
  assert.equal(summary.tools.RemoteTrigger.count, 1);
});

test("the once-a-day notice survives a runner restart (persisted)", async (t) => {
  const h = await harness(t);
  await h.denials.observe({ type: "tool_start", id: "a", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: true });
  const notices = [];
  const again = createSchedulerDenials({ agentPubkey: AGENT, agentDir: h.dir, clock: () => DAY + 1000, log: { warn() {} }, notify: async (_s, text) => notices.push(text) });
  await again.observe({ type: "tool_start", id: "b", name: "RemoteTrigger" }, { scope, runtime: "claude", ownerTurn: true });
  assert.equal(notices.length, 0);
  const saved = JSON.parse(await fs.readFile(path.join(h.dir, DENIALS_FILE), "utf8"));
  assert.equal(saved.tools.RemoteTrigger.count, 2);
});

test("no telemetry for Claude's own timers (allowed and mirrored) or ordinary tools", async (t) => {
  const h = await harness(t);
  assert.equal(await h.denials.observe({ type: "tool_start", id: "x", name: "Bash", title: "Bash: ls" }, { scope, ownerTurn: true }), false);
  assert.equal(await h.denials.observe({ type: "message", text: "Runtime scheduling (schedule) is disabled for Buzz agents" }, { scope }), false);
  for (const name of ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]) {
    assert.equal(await h.denials.observe({ type: "tool_start", id: `own-${name}`, name, title: name }, { scope, runtime: "claude", ownerTurn: true }), false, name);
  }
  assert.equal(h.lines.length, 0);
  assert.equal(h.notices.length, 0);
  assert.deepEqual((await readDenialSummary(h.dir, h.now())).tools, {});
});

test("an ACP tool call blocked by a guard (failed, block message) counts; its runtime decides which names are schedulers", async (t) => {
  const h = await harness(t);
  await h.denials.observe({ type: "tool_start", id: "a1", title: "Run shell", kind: "execute" }, { scope, runtime: "antigravity", ownerTurn: true });
  await h.denials.observe({ type: "tool_update", id: "a1", status: "failed", text: "Runtime scheduling (schedule) is disabled for Buzz agents because it wakes invisibly outside Buzz." }, { scope, runtime: "antigravity", ownerTurn: true });
  assert.equal((await readDenialSummary(h.dir, h.now())).tools.schedule.count, 1);
  assert.equal(h.notices.length, 1);
});
