import test from "node:test";
import assert from "node:assert/strict";
import { CLAUDE_TIMERS_NOTE, CLAUDE_TIMERS_OFF_NOTE, RUNTIME_SCHEDULER_TOOLS, schedulerPolicyLine, schedulerToolOf } from "./runtime-schedulers.mjs";
import * as policy from "./runtime-schedulers.mjs";
import { enforceGuestSettings } from "./auth.mjs";

test("no per-agent switch (owner decision 2026-12-12): Claude's own timers are not blocked; RemoteTrigger, Hermes and Antigravity are", () => {
  assert.deepEqual([...RUNTIME_SCHEDULER_TOOLS.claude], ["RemoteTrigger"]);
  for (const name of ["ALLOW_RUNTIME_SCHEDULERS_ENV", "allowRuntimeSchedulersEnv", "runtimeSchedulersAllowed", "normalizeAllowRuntimeSchedulers", "storedAllowRuntimeSchedulers"]) {
    assert.equal(policy[name], undefined, `${name} is gone`);
  }
  // An old app may still send it: guests and admins alike, it is not carried through.
  const guest = { role: "guest", limits: { maxAgents: 2, maxConcurrency: 2, allowedRuntimes: ["claude"], allowHostDesktop: true } };
  const clamped = enforceGuestSettings(guest, { runtime: "claude", runner: "docker", concurrency: 1, respondTo: "owner-only" });
  assert.equal("allowRuntimeSchedulers" in clamped, false);
});

test("schedulerPolicyLine: Claude may use its timers (with the reply and Attention notes); other runtimes keep the deny line", () => {
  assert.equal(schedulerPolicyLine({ runtime: "claude", attentionEnabled: true, denyLine: "DENY" }), CLAUDE_TIMERS_NOTE);
  assert.equal(schedulerPolicyLine({ runtime: "claude", attentionEnabled: false, denyLine: "DENY" }), CLAUDE_TIMERS_OFF_NOTE);
  assert.equal(schedulerPolicyLine({ runtime: "hermes", denyLine: "DENY" }), "DENY");
  assert.equal(schedulerPolicyLine({ runtime: "antigravity", denyLine: "DENY" }), "DENY");
  assert.equal(schedulerPolicyLine({ denyLine: "DENY" }), "DENY", "unknown runtime: deny");
  assert.match(CLAUDE_TIMERS_NOTE, /You may use CronCreate and ScheduleWakeup/);
  assert.match(CLAUDE_TIMERS_NOTE, /your owner sees them in Buzz as waiting items/);
  assert.match(CLAUDE_TIMERS_NOTE, /runs in the chat that set it/);
  assert.match(CLAUDE_TIMERS_NOTE, /Use Buzz Attention .* another channel or outlive a day/);
  assert.match(CLAUDE_TIMERS_NOTE, /RemoteTrigger is blocked/);
});

test("schedulerToolOf: blocked names, ACP titles, a guard's block message; Claude's own timers and ordinary tools are not counted", () => {
  assert.equal(schedulerToolOf({ name: "CronCreate" }), "", "allowed and mirrored, never a denial");
  assert.equal(schedulerToolOf({ name: "ScheduleWakeup", title: "ScheduleWakeup" }), "");
  assert.equal(schedulerToolOf({ name: "CronCreate" }, "claude"), "");
  assert.equal(schedulerToolOf({ title: "schedule" }), "schedule");
  assert.equal(schedulerToolOf({ title: "cronjob: create every 5m" }), "cronjob");
  assert.equal(schedulerToolOf({ title: "tool", status: "failed", text: "Runtime scheduling (cronjob_manage) is disabled for Buzz agents because …" }), "cronjob_manage");
  assert.equal(schedulerToolOf({ title: "tool", status: "failed", text: "Runtime scheduling (whatever) is disabled for Buzz agents" }), "");
  assert.equal(schedulerToolOf({ name: "RemoteTrigger" }, "claude"), "RemoteTrigger", "claude.ai cloud scheduled agents");
  assert.equal(schedulerToolOf({ name: "Bash", title: "Bash: crontab -l" }), "");
  assert.equal(schedulerToolOf({ title: "scheduled report" }), "", "a word that merely starts with schedule");
  assert.equal(schedulerToolOf({ title: "terminal: sleep 5" }), "");
  assert.equal(schedulerToolOf({}), "");
});

test("schedulerToolOf: tool output that merely contains a guard's message is not a denial (review)", () => {
  const grep = { title: "terminal: grep -rn 'disabled for Buzz'", status: "completed", text: "deny-schedule.sh: Runtime scheduling (schedule) is disabled for Buzz agents" };
  assert.equal(schedulerToolOf(grep, "hermes"), "");
  assert.equal(schedulerToolOf({ ...grep, status: "in_progress" }, "hermes"), "");
  assert.equal(schedulerToolOf({ title: "schedule.sh --dry-run" }, "codex"), "", "a shell script named like a tool");
  assert.equal(schedulerToolOf({ title: "cronjob" }, "antigravity"), "", "another runtime's tool name");
  assert.equal(schedulerToolOf({ title: "schedule" }, "antigravity"), "schedule");
  assert.equal(schedulerToolOf({ title: "cronjob: every 5m" }, "hermes"), "cronjob");
});
