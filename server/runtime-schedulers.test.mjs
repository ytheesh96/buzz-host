import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOW_RUNTIME_SCHEDULERS_ENV,
  allowRuntimeSchedulersEnv,
  normalizeAllowRuntimeSchedulers,
  runtimeSchedulersAllowed,
  schedulerToolOf,
  storedAllowRuntimeSchedulers,
} from "./runtime-schedulers.mjs";
import { enforceGuestSettings } from "./auth.mjs";

test("allowRuntimeSchedulers: default deny, booleans only, absent keeps the stored value", () => {
  assert.equal(storedAllowRuntimeSchedulers(undefined), false);
  assert.equal(storedAllowRuntimeSchedulers("true"), false, "only a real boolean true allows");
  assert.equal(storedAllowRuntimeSchedulers(true), true);
  assert.equal(normalizeAllowRuntimeSchedulers(undefined), false);
  assert.equal(normalizeAllowRuntimeSchedulers(undefined, true), true, "an omitted field keeps the opt-in");
  assert.equal(normalizeAllowRuntimeSchedulers(null, true), true);
  assert.equal(normalizeAllowRuntimeSchedulers(true, false), true, "opt in");
  assert.equal(normalizeAllowRuntimeSchedulers(false, true), false, "opt back out");
  for (const bad of ["yes", 1, "1", {}, []]) {
    assert.throws(() => normalizeAllowRuntimeSchedulers(bad), /must be true or false/);
  }
});

test("allowRuntimeSchedulers: runtime.env line only when allowed, read back by every guard", () => {
  assert.deepEqual(allowRuntimeSchedulersEnv(false), {});
  assert.deepEqual(allowRuntimeSchedulersEnv(undefined), {});
  assert.deepEqual(allowRuntimeSchedulersEnv(true), { [ALLOW_RUNTIME_SCHEDULERS_ENV]: "1" });
  assert.equal(runtimeSchedulersAllowed({}), false);
  assert.equal(runtimeSchedulersAllowed({ [ALLOW_RUNTIME_SCHEDULERS_ENV]: "0" }), false);
  assert.equal(runtimeSchedulersAllowed({ [ALLOW_RUNTIME_SCHEDULERS_ENV]: "1" }), true);
});

test("allowRuntimeSchedulers: guests never get it (owner-only)", () => {
  const guest = { role: "guest", limits: { maxAgents: 2, maxConcurrency: 2, allowedRuntimes: ["claude"], allowHostDesktop: true } };
  const clamped = enforceGuestSettings(guest, { runtime: "claude", runner: "host", concurrency: 1, respondTo: "owner-only", allowRuntimeSchedulers: true });
  assert.equal(clamped.allowRuntimeSchedulers, false);
  const admin = { role: "admin" };
  const kept = enforceGuestSettings(admin, { runtime: "claude", runner: "host", concurrency: 1, respondTo: "owner-only", allowRuntimeSchedulers: true });
  assert.equal(kept.allowRuntimeSchedulers, true);
});

test("schedulerToolOf: Claude names, ACP titles, a guard's block message; ordinary tools are not schedulers", () => {
  assert.equal(schedulerToolOf({ name: "CronCreate" }), "CronCreate");
  assert.equal(schedulerToolOf({ name: "ScheduleWakeup", title: "ScheduleWakeup" }), "ScheduleWakeup");
  assert.equal(schedulerToolOf({ title: "schedule" }), "schedule");
  assert.equal(schedulerToolOf({ title: "cronjob: create every 5m" }), "cronjob");
  assert.equal(schedulerToolOf({ title: "tool", text: "Runtime scheduling (cronjob_manage) is disabled for Buzz agents because …" }), "cronjob_manage");
  assert.equal(schedulerToolOf({ title: "tool", text: "Runtime scheduling (whatever) is disabled for Buzz agents" }), "scheduler");
  assert.equal(schedulerToolOf({ name: "Bash", title: "Bash: crontab -l" }), "");
  assert.equal(schedulerToolOf({ title: "scheduled report" }), "", "a word that merely starts with schedule");
  assert.equal(schedulerToolOf({ title: "terminal: sleep 5" }), "");
  assert.equal(schedulerToolOf({}), "");
});
