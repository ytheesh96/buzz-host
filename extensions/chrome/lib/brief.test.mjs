import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContext,
  checkHostUrl,
  checkToken,
  clipText,
  isTerminal,
  MAX_CONTEXT_BYTES,
  MAX_PAGE_CHARS,
  summarizeTask,
  taskLabel,
} from "./brief.js";

test("clipText tidies whitespace and caps length", () => {
  assert.deepEqual(clipText("  a  \r\n\n\n\nb  "), { text: "a\n\nb", truncated: false, length: 4 });
  const long = clipText("x".repeat(MAX_PAGE_CHARS + 50));
  assert.equal(long.truncated, true);
  assert.equal(long.length, MAX_PAGE_CHARS + 50);
  assert.equal(long.text.length, MAX_PAGE_CHARS + 1);
});

test("buildContext: page section marked untrusted, selection label, history, byte cap", () => {
  assert.equal(buildContext({}), "");
  const page = { url: "https://example.com/a", title: "Example", kind: "selection", ...clipText("Chosen words") };
  const ctx = buildContext({ page });
  assert.match(ctx, /untrusted web content/);
  assert.match(ctx, /URL: https:\/\/example\.com\/a/);
  assert.match(ctx, /Title: Example/);
  assert.match(ctx, /Text the owner selected on the page:\n<page-text>\nChosen words\n<\/page-text>/);

  const history = [
    { role: "user", text: "first question" },
    { role: "agent", text: "first answer", status: "completed" },
    { role: "agent", status: "failed", error: "boom" }, // no text: skipped
  ];
  const withHistory = buildContext({ history });
  assert.match(withHistory, /Owner: first question\nYou: first answer/);
  assert.doesNotMatch(withHistory, /boom/);

  const huge = { url: "u", title: "t", kind: "page", text: "é".repeat(40_000), truncated: false, length: 40_000 };
  assert.ok(new TextEncoder().encode(buildContext({ page: huge })).length <= MAX_CONTEXT_BYTES);
});

test("taskLabel, summarizeTask and terminal statuses", () => {
  assert.equal(taskLabel("Summarize\nmore", { title: "Docs" }), "Summarize · Docs");
  assert.equal(taskLabel(""), "Chrome request");
  assert.equal(isTerminal("running"), false);
  assert.equal(isTerminal("timed_out"), true);
  assert.deepEqual(summarizeTask({ status: "timed_out", workerName: "buzzy", link: "buzz://x" }), {
    status: "timed_out",
    step: "",
    text: "",
    error: "The task timed out.",
    link: "buzz://x",
    worker: "buzzy",
    elapsedMs: 0,
  });
  assert.equal(summarizeTask(null).status, "failed");
});

test("host URL must be wss (ws only to loopback); token must be an admin token", () => {
  assert.equal(checkHostUrl("wss://omarchy.example.ts.net:8446"), "wss://omarchy.example.ts.net:8446/");
  assert.equal(checkHostUrl("ws://127.0.0.1:8467"), "ws://127.0.0.1:8467/");
  assert.throws(() => checkHostUrl("ws://omarchy.example.ts.net:8467"), /wss/);
  assert.throws(() => checkHostUrl("https://x"), /wss/);
  assert.throws(() => checkHostUrl("nope"), /wss/);
  assert.equal(checkToken(` bha_${"a".repeat(48)} `), `bha_${"a".repeat(48)}`);
  assert.throws(() => checkToken(`bhg_${"a".repeat(48)}`), /admin access token/);
});
