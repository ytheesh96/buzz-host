#!/usr/bin/env node
// Canary for Claude's own timers (run it after every Claude Code CLI upgrade).
//
// buzz-host mirrors Claude's CronCreate/ScheduleWakeup into Buzz and relies on
// CLI behaviour that is not a documented contract (verified on 2.1.337):
//   1. A fired timer starts an autonomous turn announced by `command_lifecycle
//      started` with `wakeup_source`: `loop_wakeup` (ScheduleWakeup, with
//      `scheduled_for`) or `schedule_wakeup` (CronCreate).
//   2. CronCreate's result names the job ("Scheduled one-shot task <id> …
//      Next run: …") and ScheduleWakeup's says when ("… (in 83s)").
//   3. A CronCreate job survives the process exiting and fires again after
//      `--resume` of its session (the pool releases idle processes and reopens
//      them before a cron run; see server/runner/session/pool.mjs).
// This drives the real `claude` through the runner's own Claude driver, so it
// checks our adoption path too. It needs a signed-in Claude Code, takes about
// 5 minutes and costs a few cents (two short turns plus two fires).
//
//   node tools/claude-timer-canary.mjs [--model sonnet] [--keep]
//
// Exit 0 = every check passed; 1 = a check failed (the line says which).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClaudeDriver } from "../server/runner/drivers/claude/driver.mjs";
import { INHERITED_CLAUDE_ENV } from "../server/runner/drivers/claude/spawn.mjs";
import { RuntimeTimers } from "../server/runner/runtime-timers.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const model = flag("--model", "sonnet");
const keep = args.includes("--keep");
const WAKE_TIMEOUT_MS = 4 * 60_000;
const CRON_LEAD_MS = 3 * 60_000;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), ...(detail ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return Boolean(ok);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (predicate()) return true; await sleep(250); }
  return predicate();
};

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-timer-canary-"));
const env = { ...process.env };
for (const key of INHERITED_CLAUDE_ENV) delete env[key];
const log = { log() {}, debug() {}, warn: (line) => console.warn(`  (driver) ${line}`), error: (line) => console.warn(`  (driver) ${line}`) };
const driver = createClaudeDriver({ env, log });
const ledger = new RuntimeTimers({ log });
const autos = [];
const exits = [];
const openOptions = {
  cwd: dir,
  model,
  onAutonomousTurn: (auto) => { autos.push(auto); void auto.attach({}).then((result) => { auto.result = result; }); },
  onProcessExit: (info) => exits.push(info),
};

let handle;
let failed = false;
try {
  handle = await driver.open(openOptions);
  const sessionId = handle.sessionId;
  console.log(`claude ${(await driver.currentModel(handle).catch(() => "")) || model}, session ${sessionId}, in ${dir}`);

  // A one-shot cron at least CRON_LEAD_MS away, on a minute boundary (local time, as CronCreate takes it).
  const due = new Date(Date.now() + CRON_LEAD_MS + 60_000);
  due.setSeconds(0, 0);
  const cron = `${due.getMinutes()} ${due.getHours()} ${due.getDate()} ${due.getMonth() + 1} *`;
  const prompt = [
    "This is an automated test of your scheduling tools. Load them with ToolSearch (select:CronCreate,ScheduleWakeup) if needed, then:",
    '1. Call ScheduleWakeup with delaySeconds 60, prompt "CANARY-WAKE: reply with the single word WAKE-OK", reason "canary", noop false.',
    `2. Call CronCreate with cron "${cron}", prompt "CANARY-CRON: reply with the single word CRON-OK", recurring false.`,
    "Then reply DONE and end the turn. Do not call any other tool.",
  ].join("\n");
  const events = [];
  const turn = await driver.prompt(handle, [prompt], { onEvent: (event) => { events.push(event); ledger.observe("canary", sessionId, event, { key: "canary" }); } });
  check("the turn that sets the timers ends normally", turn.stopReason === "end_turn", turn.error ?? "");
  const toolNames = events.filter((event) => event.type === "tool_start").map((event) => event.name);
  check("CronCreate and ScheduleWakeup are callable (not disallowed)", toolNames.includes("CronCreate") && toolNames.includes("ScheduleWakeup"), toolNames.join(","));
  const timers = ledger.list();
  const cronEntry = timers.find((timer) => timer.kind === "cron");
  const wakeEntry = timers.find((timer) => timer.kind === "wakeup");
  check("CronCreate's result names the job and its next run (ledger parsed it)", Boolean(cronEntry?.id && Number.isFinite(cronEntry.nextFireAt)), JSON.stringify(cronEntry ?? null));
  check("the cron's next run matches what was asked", cronEntry?.nextFireAt === due.getTime(), `${cronEntry ? new Date(cronEntry.nextFireAt).toString() : "none"} vs ${due.toString()}`);
  check("ScheduleWakeup's result says when it fires (ledger parsed it)", Boolean(wakeEntry && Number.isFinite(wakeEntry.nextFireAt)), JSON.stringify(wakeEntry ?? null));

  // 1. The wakeup fires as an adopted autonomous turn.
  const woke = await waitFor(() => autos.some((auto) => auto.source === "loop_wakeup"), WAKE_TIMEOUT_MS);
  const wake = autos.find((auto) => auto.source === "loop_wakeup");
  check("a ScheduleWakeup fire is announced with wakeup_source loop_wakeup", woke, `sources seen: ${autos.map((auto) => auto.source).join(",") || "none"}`);
  check("the loop_wakeup carries scheduled_for", Number.isFinite(wake?.scheduledFor), String(wake?.scheduledFor));
  await waitFor(() => wake?.result, 60_000);
  check("the fired wakeup's turn settles with its reply", /WAKE-OK/.test(wake?.result?.text ?? ""), JSON.stringify(wake?.result?.text ?? null));
  check("the ledger clears the fired wakeup", Boolean(ledger.fired("canary", sessionId, { source: "loop_wakeup", scheduledFor: wake?.scheduledFor })));

  // 2. Exit before the cron is due, then resume: Claude's own restore must fire it.
  if (Date.now() > due.getTime() - 30_000) throw new Error("the wakeup took too long; no time left to test the cron restore");
  await driver.close(handle);
  check("the process exits when its session is released", await waitFor(() => exits.some((info) => info.sessionId === sessionId), 10_000));
  const before = autos.length;
  handle = await driver.open({ ...openOptions, resumeSessionId: sessionId });
  check("the session resumes under the same id", handle.sessionId === sessionId, handle.sessionId);
  const restored = await waitFor(() => autos.slice(before).some((auto) => auto.source === "schedule_wakeup"), Math.max(0, due.getTime() - Date.now()) + 120_000);
  check("after --resume, the CronCreate job fires as wakeup_source schedule_wakeup", restored, `sources seen: ${autos.slice(before).map((auto) => auto.source).join(",") || "none"}`);
  const cronFire = autos.slice(before).find((auto) => auto.source === "schedule_wakeup");
  await waitFor(() => cronFire?.result, 60_000);
  check("the restored cron's turn settles with its reply", /CRON-OK/.test(cronFire?.result?.text ?? ""), JSON.stringify(cronFire?.result?.text ?? null));
  await sleep(5_000);
  check("the ScheduleWakeup did not come back after the resume (one fire only)", autos.slice(before).every((auto) => auto.source !== "loop_wakeup"));
} catch (error) {
  failed = true;
  check("canary ran to the end", false, error.message);
} finally {
  if (handle) await driver.close(handle).catch(() => {});
  if (!keep) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
const passed = !failed && results.every((result) => result.ok);
console.log(JSON.stringify({ canary: "claude-timers", passed, checks: results.length, failed: results.filter((result) => !result.ok).map((result) => result.name) }));
process.exitCode = passed ? 0 : 1;
