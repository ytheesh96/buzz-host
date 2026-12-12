import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GUEST_TIMER_CAPS,
  RECURRING_TTL_MS,
  RuntimeTimers,
  STALE_AFTER_MS,
  TIMERS_FILE,
  cronJobIdOf,
  cronMinInterval,
  guestTimerDenial,
  nextCronRun,
  nextRunOf,
  parseCron,
  wakeupDelayOf,
} from "./runtime-timers.mjs";

const quiet = { log() {}, warn() {} };
const SCOPE = { key: "chan-1", kind: "channel", channelId: "chan-1" };
const SID = "11111111-2222-3333-4444-555555555555";
// Local-time anchor: Dec 12 2026 06:33:20 local.
const T0 = new Date(2026, 11, 12, 6, 33, 20).getTime();

// agentDir → every ledger opened on it. `t.after` hooks run in the order they
// were added, so the dir's owner must flush the later ledgers too before it
// removes the dir: otherwise a later ledger's save lands mid-`rm` (ENOTEMPTY).
const ledgersByDir = new Map();

async function ledger(t, { now = T0, dir = null } = {}) {
  const agentDir = dir ?? await fs.mkdtemp(path.join(os.tmpdir(), "rt-timers-"));
  let clock = now;
  const reports = [];
  const timers = new RuntimeTimers({ agentDir, clock: () => clock, log: quiet, onChange: (list) => reports.push(list) });
  if (!ledgersByDir.has(agentDir)) ledgersByDir.set(agentDir, new Set());
  ledgersByDir.get(agentDir).add(timers);
  t.after(async () => {
    await timers.flush();
    if (dir) return;
    for (const other of ledgersByDir.get(agentDir)) await other.flush();
    ledgersByDir.delete(agentDir);
    await fs.rm(agentDir, { recursive: true, force: true });
  });
  await timers.load();
  const call = (id, name, input, result, { error = false } = {}) => {
    timers.observe(SCOPE.key, SID, { type: "tool_start", id, name, input }, SCOPE);
    return timers.observe(SCOPE.key, SID, { type: "tool_result", id, tool_use_id: id, is_error: error, preview: result }, SCOPE);
  };
  return { timers, agentDir, reports, call, set: (ms) => { clock = ms; }, advance: (ms) => { clock += ms; }, now: () => clock };
}

// Result texts copied from CLI 2.1.337 (.scratch/cron-probe captures).
const ONE_SHOT = (id, cron) => `Scheduled one-shot task ${id} (${cron}). Next run: Dec 12 6:37am. Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete.`;
const RECURRING = (id) => `Scheduled recurring job ${id} (Every 5 minutes). Next run: Dec 12 6:35am. Session-only (not written to disk, dies when Claude exits). Auto-expires after 30 days. Use CronDelete to cancel sooner.`;
const WAKEUP = (s) => `Next wakeup scheduled for 06:35:00 (in ${s}s). If you owe the user a status update this tick, write it now as ordinary response text; then end the turn — the harness re-invokes you when the wakeup fires or a task-notification arrives.`;

test("cron: 5 fields in local time, steps/ranges/lists/names, Vixie day matching", () => {
  assert.equal(nextCronRun("37 6 12 12 *", T0), new Date(2026, 11, 12, 6, 37).getTime());
  assert.equal(nextCronRun("*/5 * * * *", T0), new Date(2026, 11, 12, 6, 35).getTime());
  assert.equal(nextCronRun("0 9 * * mon-fri", T0), new Date(2026, 11, 14, 9, 0).getTime(), "Dec 12 2026 is a Saturday");
  assert.equal(nextCronRun("0 0 1 jan *", T0), new Date(2027, 0, 1, 0, 0).getTime());
  assert.equal(nextCronRun("30 14 28 2 *", T0), new Date(2027, 1, 28, 14, 30).getTime());
  // Both day fields restricted: either matches (the 13th, or any Monday).
  assert.equal(nextCronRun("0 8 13 * 1", T0), new Date(2026, 11, 13, 8, 0).getTime());
  assert.equal(nextCronRun("0 0 * * 7", T0), new Date(2026, 11, 13, 0, 0).getTime(), "7 is Sunday too");
  assert.equal(nextCronRun("0 0 31 2 *", T0), null, "never");
  for (const bad of ["* * * *", "61 * * * *", "*/0 * * * *", "a b c d e", "5-1 * * * *"]) assert.throws(() => parseCron(bad), bad);
  assert.equal(cronMinInterval("*/5 * * * *", T0), 5 * 60_000);
  assert.equal(cronMinInterval("* * * * *", T0), 60_000);
  assert.equal(cronMinInterval("0,1 9 * * *", T0), 60_000, "two runs a minute apart");
  assert.equal(cronMinInterval("0 9 * * *", T0), 24 * 3600_000);
});

test("tool results: job ids and wakeup delays as Claude prints them", () => {
  assert.equal(cronJobIdOf(ONE_SHOT("f5d2d30d", "37 6 12 12 *")), "f5d2d30d");
  assert.equal(cronJobIdOf(RECURRING("5f3143fb")), "5f3143fb");
  assert.equal(cronJobIdOf("nothing here"), "");
  assert.equal(wakeupDelayOf(WAKEUP(83)), 83);
  assert.equal(nextRunOf(ONE_SHOT("f5d2d30d", "37 6 12 12 *"), T0), new Date(2026, 11, 12, 6, 37).getTime());
  assert.equal(nextRunOf("Next run: Dec 12 12:05pm.", T0), new Date(2026, 11, 12, 12, 5).getTime());
  assert.equal(nextRunOf("Next run: Dec 13 12:05am.", T0), new Date(2026, 11, 13, 0, 5).getTime());
  assert.equal(nextRunOf("Next run: Jan 1 9:00am.", T0), new Date(2027, 0, 1, 9, 0).getTime(), "December to January rolls the year");
  assert.equal(nextRunOf("Next run: soon.", T0), null);
  assert.equal(wakeupDelayOf("PreToolUse:ScheduleWakeup hook error: no"), null);
});

test("ledger: CronCreate one-shot and recurring, ScheduleWakeup (one per session), CronDelete, stop; errors change nothing", async (t) => {
  const h = await ledger(t);
  assert.equal(h.call("t1", "CronCreate", { cron: "37 6 12 12 *", prompt: "CRON-TEST", recurring: false }, ONE_SHOT("f5d2d30d", "37 6 12 12 *")), true);
  assert.equal(h.call("t2", "CronCreate", { cron: "*/5 * * * *", prompt: "RECUR", recurring: true }, RECURRING("5f3143fb")), true);
  assert.equal(h.call("t3", "ScheduleWakeup", { delaySeconds: 60, prompt: "WAKE", reason: "check CI", noop: false }, WAKEUP(83)), true);
  assert.equal(h.call("t4", "CronCreate", { cron: "* * * * *", prompt: "x" }, "PreToolUse:CronCreate hook error: no", { error: true }), false, "a denied call is not a timer");
  const list = h.timers.list();
  assert.deepEqual(list.map((timer) => [timer.kind, timer.id]), [["wakeup", "wakeup"], ["cron", "5f3143fb"], ["cron", "f5d2d30d"]], "soonest first");
  const [wake, recur, once] = list;
  assert.equal(wake.nextFireAt, T0 + 83_000, "the result's own delay, not delaySeconds");
  assert.equal(wake.reason, "check CI");
  assert.equal(wake.channelId, "chan-1");
  assert.equal(recur.recurring, true);
  assert.equal(recur.expiresAt, T0 + RECURRING_TTL_MS, "Claude's 30-day expiry");
  assert.equal(once.recurring, false);
  assert.equal(once.nextFireAt, new Date(2026, 11, 12, 6, 37).getTime());
  assert.equal(h.timers.count(), 3);
  assert.equal(h.timers.nextFire(SCOPE.key, SID), T0 + 83_000);
  assert.equal(h.timers.nextFire(SCOPE.key, SID, "cron"), new Date(2026, 11, 12, 6, 35).getTime());

  // A second ScheduleWakeup replaces the first; stop ends it.
  h.call("t5", "ScheduleWakeup", { delaySeconds: 600, prompt: "LATER" }, WAKEUP(600));
  assert.equal(h.timers.forSession(SCOPE.key, SID).filter((timer) => timer.kind === "wakeup").length, 1);
  assert.equal(h.timers.forSession(SCOPE.key, SID).find((timer) => timer.kind === "wakeup").prompt, "LATER");
  h.call("t6", "ScheduleWakeup", { stop: true }, "Stopped.");
  assert.equal(h.timers.forSession(SCOPE.key, SID).some((timer) => timer.kind === "wakeup"), false);
  // CronDelete removes the job; an unknown id changes nothing.
  assert.equal(h.call("t7", "CronDelete", { id: "f5d2d30d" }, "Cancelled."), true);
  assert.equal(h.call("t8", "CronDelete", { id: "nope" }, "No such job."), false);
  assert.deepEqual(h.timers.list().map((timer) => timer.id), ["5f3143fb"]);
  assert.ok(h.reports.length >= 5, "every change is reported");
  assert.deepEqual(h.reports.at(-1).map((timer) => timer.id), ["5f3143fb"]);
});

test("ledger: a fire clears a one-shot or the wakeup, moves a recurring job on; an unknown fire is null", async (t) => {
  const h = await ledger(t);
  h.call("a", "CronCreate", { cron: "37 6 12 12 *", prompt: "ONCE", recurring: false }, ONE_SHOT("aaaa1111", "37 6 12 12 *"));
  h.call("b", "CronCreate", { cron: "*/5 * * * *", prompt: "RECUR" }, RECURRING("bbbb2222"));
  h.call("c", "ScheduleWakeup", { delaySeconds: 60, prompt: "WAKE" }, WAKEUP(60));
  const at635 = new Date(2026, 11, 12, 6, 35, 0, 400).getTime();
  h.set(at635);
  const recur = h.timers.fired(SCOPE.key, SID, { source: "schedule_wakeup", at: at635 });
  assert.equal(recur.id, "bbbb2222");
  assert.equal(h.timers.forSession(SCOPE.key, SID).find((timer) => timer.id === "bbbb2222").nextFireAt, new Date(2026, 11, 12, 6, 40).getTime());
  const wake = h.timers.fired(SCOPE.key, SID, { source: "loop_wakeup", scheduledFor: T0 + 60_000 });
  assert.equal(wake.prompt, "WAKE");
  assert.equal(wake.scope.channelId, "chan-1");
  const at637 = new Date(2026, 11, 12, 6, 37, 1).getTime();
  const once = h.timers.fired(SCOPE.key, SID, { source: "schedule_wakeup", at: at637 });
  assert.equal(once.id, "aaaa1111");
  assert.deepEqual(h.timers.list().map((timer) => timer.id), ["bbbb2222"], "the one-shot is gone");
  assert.equal(h.timers.fired(SCOPE.key, SID, { source: "loop_wakeup" }), null, "nothing left to fire");
  assert.equal(h.timers.fired("other", SID, { source: "schedule_wakeup" }), null);
  assert.equal(h.timers.fired(SCOPE.key, SID, { source: "background" }), null, "background work coming back is not a timer");
});

test("ledger: recurring jobs expire after 30 days; long-past one-shots and stale live wakeups are pruned", async (t) => {
  const h = await ledger(t);
  h.call("b", "CronCreate", { cron: "*/5 * * * *", prompt: "RECUR" }, RECURRING("bbbb2222"));
  h.call("a", "CronCreate", { cron: "37 6 12 12 *", prompt: "ONCE", recurring: false }, ONE_SHOT("aaaa1111", "37 6 12 12 *"));
  h.call("c", "ScheduleWakeup", { delaySeconds: 60, prompt: "WAKE" }, WAKEUP(60));
  h.advance(3 * 3600_000);
  h.timers.prune();
  const left = h.timers.list();
  assert.deepEqual(left.map((timer) => timer.id), ["bbbb2222"], "the one-shot and the never-fired live wakeup are stale");
  assert.ok(left[0].nextFireAt > h.now(), "a recurring job whose run passed moves to its next");
  h.advance(RECURRING_TTL_MS);
  h.timers.prune();
  assert.equal(h.timers.count(), 0, "expired");
  assert.ok(STALE_AFTER_MS > 0);
});

test("ledger: persisted per scope and session; a new runner marks every wakeup lost and keeps them for delivery", async (t) => {
  const h = await ledger(t);
  h.call("a", "CronCreate", { cron: "*/5 * * * *", prompt: "RECUR" }, RECURRING("bbbb2222"));
  h.call("c", "ScheduleWakeup", { delaySeconds: 60, prompt: "WAKE" }, WAKEUP(60));
  await h.timers.flush();
  const saved = JSON.parse(await fs.readFile(path.join(h.agentDir, TIMERS_FILE), "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.scopes), ["chan-1"]);
  assert.deepEqual(Object.keys(saved.scopes["chan-1"]), [SID]);
  assert.equal(saved.scopes["chan-1"][SID].scope.channelId, "chan-1");
  const mode = (await fs.stat(path.join(h.agentDir, TIMERS_FILE))).mode & 0o777;
  assert.equal(mode, 0o600);

  // Hours later (past the wakeup), a new runner: the wakeup is lost, not stale.
  const again = await ledger(t, { dir: h.agentDir, now: T0 + 3 * 3600_000 });
  const wake = again.timers.forSession("chan-1", SID).find((timer) => timer.kind === "wakeup");
  assert.equal(wake.lost, true);
  assert.equal(again.timers.list().find((timer) => timer.kind === "wakeup").lost, true, "shown as lost");
  assert.equal(again.timers.sessions()[0].scope.channelId, "chan-1");
  assert.deepEqual(again.timers.dropSession("chan-1", SID, "test").map((timer) => timer.id).sort(), ["bbbb2222", "wakeup"]);
  assert.equal(again.timers.count(), 0);
});

test("ledger: an unreadable file starts empty, and timers of sub-agents or other tools are ignored", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rt-timers-bad-"));
  await fs.writeFile(path.join(dir, TIMERS_FILE), "{not json");
  const h = await ledger(t, { dir });
  t.after(() => fs.rm(dir, { recursive: true, force: true })); // after the ledger's own flush hook
  assert.equal(h.timers.count(), 0);
  h.timers.observe(SCOPE.key, SID, { type: "tool_start", id: "x", name: "Bash", input: {} });
  assert.equal(h.timers.observe(SCOPE.key, SID, { type: "tool_result", id: "x", tool_use_id: "x", preview: ONE_SHOT("abcd1234", "1 1 1 1 *") }), false);
  assert.equal(h.timers.observe(SCOPE.key, SID, { type: "tool_result", id: "nope", tool_use_id: "nope", preview: "x" }), false);
});

test("guest caps: at most 5 timers, recurring no more often than every 5 min, a wakeup at least 5 min away", () => {
  const minutes = GUEST_TIMER_CAPS.minIntervalMs / 60_000;
  assert.equal(minutes, 5);
  assert.equal(GUEST_TIMER_CAPS.maxTimers, 5);
  assert.equal(guestTimerDenial("CronCreate", { cron: "*/5 * * * *", recurring: true }, { count: 0, now: T0 }), "");
  assert.match(guestTimerDenial("CronCreate", { cron: "* * * * *" }, { count: 0, now: T0 }), /at most every 5 minutes/);
  assert.match(guestTimerDenial("CronCreate", { cron: "*/2 * * * *", recurring: true }, { count: 0, now: T0 }), /runs more often/);
  assert.equal(guestTimerDenial("CronCreate", { cron: "* * * * *", recurring: false }, { count: 0, now: T0 }), "", "a one-shot is not recurring");
  assert.match(guestTimerDenial("CronCreate", { cron: "0 9 * * *" }, { count: 5, now: T0 }), /already has 5 timers/);
  assert.equal(guestTimerDenial("ScheduleWakeup", { delaySeconds: 600 }, { count: 4 }), "");
  assert.match(guestTimerDenial("ScheduleWakeup", { delaySeconds: 120 }, { count: 0 }), /at least 5 minutes away/);
  assert.match(guestTimerDenial("ScheduleWakeup", { delaySeconds: 600 }, { count: 5 }), /already has 5 timers/);
  assert.equal(guestTimerDenial("ScheduleWakeup", { delaySeconds: 600 }, { count: 5, replacing: true }), "", "replacing its own wakeup adds none");
  assert.equal(guestTimerDenial("ScheduleWakeup", { stop: true }, { count: 9 }), "", "stopping is always fine");
  assert.equal(guestTimerDenial("CronDelete", { id: "x" }, { count: 9 }), "");
});
