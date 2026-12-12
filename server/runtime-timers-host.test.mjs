import test from "node:test";
import assert from "node:assert/strict";
import { RUNTIME_TIMERS_NOTICE, cleanTimer, createRuntimeTimersHost } from "./runtime-timers-host.mjs";
import { isAllowedSandboxTool } from "./sandbox/mcp-bridge.mjs";

const AGENT = "a".repeat(64);

test("runtime timers on the host: the latest waiting list per agent, reduced to known fields", async () => {
  const host = createRuntimeTimersHost({ clock: () => 42 });
  assert.equal(host.handles(RUNTIME_TIMERS_NOTICE), true);
  assert.equal(host.handles("_acp_turn_done"), false);
  assert.deepEqual(host.list(AGENT), [], "nothing reported yet");
  const reply = await host.call(AGENT, RUNTIME_TIMERS_NOTICE, {
    timers: [
      { id: "f5d2d30d", kind: "cron", scopeKey: "chan", sessionId: "s1", channelId: "chan", prompt: "check CI", cron: "37 6 12 12 *", recurring: false, createdAt: 1, nextFireAt: 2, secret: "x" },
      { id: "wakeup", kind: "wakeup", scopeKey: "chan", sessionId: "s1", prompt: "p".repeat(5_000), createdAt: 1, nextFireAt: 3, lost: true },
      { id: "x", kind: "RemoteTrigger", scopeKey: "chan", sessionId: "s1" },
      null,
    ],
  });
  assert.deepEqual(reply, { ok: true, count: 2 });
  const [cron, wake] = host.list(AGENT);
  assert.equal(cron.tool, "CronCreate");
  assert.equal(cron.secret, undefined, "unknown fields dropped");
  assert.equal(wake.tool, "ScheduleWakeup");
  assert.equal(wake.prompt.length, 600, "capped");
  assert.equal(wake.lost, true);
  assert.equal(host.reportedAt(AGENT), 42);
  // A later report replaces the list.
  await host.call(AGENT, RUNTIME_TIMERS_NOTICE, { timers: [] });
  assert.deepEqual(host.list(AGENT), []);
  await assert.rejects(host.call("nope", RUNTIME_TIMERS_NOTICE, { timers: [] }), /Invalid agent pubkey/);
  assert.equal(cleanTimer({ kind: "cron" }), null);
});

test("runtime timers: a sandboxed agent's runner may report them through the MCP bridge", () => {
  assert.equal(isAllowedSandboxTool(RUNTIME_TIMERS_NOTICE), true);
});
