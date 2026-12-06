// TMPDIR=/tmp node --test plugin/schedulers.test.mjs
// Self-hosted Agents: the owner-only "Allow runtime schedulers" switch (#1) and today's blocked attempts (#2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDenials, schedulersOffered, SCHEDULERS_WARNING } from "./src/schedulers.js";

test("the switch is offered to the owner for host agents only", () => {
  assert.equal(schedulersOffered({ runner: "host" }, { role: "admin" }), true);
  assert.equal(schedulersOffered({}, null), true, "host is the default runner");
  assert.equal(schedulersOffered({ runner: "docker" }, { role: "admin" }), false, "sandboxed agents always block");
  assert.equal(schedulersOffered({ runner: "host" }, { role: "guest" }), false, "guests never");
});

test("the warning says what turning it on costs", () => {
  assert.match(SCHEDULERS_WARNING, /Off by default/);
  assert.match(SCHEDULERS_WARNING, /invisible in Buzz/);
  assert.match(SCHEDULERS_WARNING, /restarts the agent/);
});

test("today's blocked attempts read as one line", () => {
  assert.equal(formatDenials(null), "");
  assert.equal(formatDenials({ tools: {} }), "");
  assert.equal(formatDenials({ tools: { CronCreate: { count: 3 }, schedule: { count: 1 }, x: { count: 0 } } }), "Blocked today: CronCreate ×3, schedule ×1.");
});
