import test from "node:test";
import assert from "node:assert/strict";
import { TOOL_DESCRIPTION_MAX, toolDescription, toolDescriptionMeta } from "./frames.mjs";
import { SessionPool } from "../session/pool.mjs";
import { createMockDriver } from "../drivers/mock/driver.mjs";
import { turnEventsOf } from "../drivers/claude/protocol.mjs";

const CHANNEL = "11111111-1111-4111-8111-111111111111";

test("toolDescription: only the description field, for execute/think tools", () => {
  assert.equal(toolDescription("execute", { command: "rm -rf /tmp/x", description: "Run focused tests" }), "Run focused tests");
  assert.equal(toolDescription("think", { description: "Review the diff", prompt: "secret brief" }), "Review the diff");
  assert.equal(toolDescription("execute", { command: "git status" }), "", "never falls back to the command");
  assert.equal(toolDescription("other", { description: "Issue body text" }), "", "MCP/other tools may use description for content");
  assert.equal(toolDescription("read", { file_path: "/a", description: "x" }), "");
  assert.equal(toolDescription("execute", { description: 42 }), "");
  assert.equal(toolDescription("execute", undefined), "");
  assert.equal(toolDescription(undefined, { description: "x" }), "");
});

test("toolDescription: strips control and bidi characters, collapses whitespace, caps length", () => {
  assert.equal(toolDescription("execute", { description: "  Run\n\ttests\u0007 now‮⁦ ok​ " }), "Run tests now ok");
  assert.equal(toolDescription("execute", { description: "‮\n " }), "");
  const long = toolDescription("execute", { description: "word ".repeat(40) });
  assert.equal([...long].length <= TOOL_DESCRIPTION_MAX, true);
  assert.ok(long.endsWith("…"));
  const emoji = toolDescription("execute", { description: "🐝".repeat(100) });
  assert.equal([...emoji].length, TOOL_DESCRIPTION_MAX, "caps by code point, never splitting a surrogate pair");
});

test("toolDescriptionMeta: ACP _meta shape, or nothing", () => {
  assert.deepEqual(toolDescriptionMeta("execute", { description: "Build" }), { _meta: { buzz: { description: "Build" } } });
  assert.deepEqual(toolDescriptionMeta("execute", { command: "make" }), {});
});

async function framesOf(events) {
  const updates = [];
  const driver = createMockDriver({ script: [{ text: "done", onStart: (opts) => { for (const event of events) opts.onEvent?.(event); } }] });
  const pool = new SessionPool({ driverFactory: async () => driver, activity: { async update(update) { updates.push(update); } } });
  try {
    await pool.runTurn({ kind: "channel", channelId: CHANNEL, key: CHANNEL }, { prompt: "go" });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally { pool.close(); }
  return updates.filter((update) => update.sessionUpdate.startsWith("tool_call"));
}

test("pool: a Claude Bash tool_call frame carries its description, never the command", async () => {
  const [start] = turnEventsOf({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "TMPDIR=/tmp node --test server/", description: "Run the full test suite" } }] } });
  const [frame] = await framesOf([start]);
  assert.equal(frame.sessionUpdate, "tool_call");
  assert.deepEqual(frame._meta, { buzz: { description: "Run the full test suite" } });
  assert.equal(JSON.stringify(frame._meta).includes("node --test"), false);
  assert.equal("rawInput" in frame, false, "the input itself is not forwarded");
});

test("pool: no description keeps today's frame shape", async () => {
  const [start] = turnEventsOf({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "/x/y.mjs" } }] } });
  const [frame] = await framesOf([start]);
  assert.equal("_meta" in frame, false);
});

test("pool: an ACP update's rawInput description is carried, checked against the call's kind", async () => {
  const frames = await framesOf([
    { type: "tool_start", id: "a1", title: "Terminal", kind: "execute", status: "pending" },
    { type: "tool_update", id: "a1", status: "in_progress", input: { command: "ls", description: "List files" } },
    { type: "tool_start", id: "a2", title: "mcp tool", kind: "other" },
    { type: "tool_update", id: "a2", input: { description: "Issue body" } },
  ]);
  assert.equal(frames.length, 4);
  assert.equal("_meta" in frames[0], false);
  assert.deepEqual(frames[1]._meta, { buzz: { description: "List files" } });
  assert.equal("_meta" in frames[3], false, "kind=other never carries a description");
});
