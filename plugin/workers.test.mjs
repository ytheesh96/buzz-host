// node --test plugin/workers.test.mjs
// The Orchestrator plugin's live Workers strip: which delegations a chat shows,
// how a row reads, and (rendered with buzz-app's React) that it polls
// orchestrator.tasks for the orchestrating agent in the chat, opens the
// worker's Solo chat, cancels, and hides a finished task.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { ui } from "./src/ui.js";
import {
  DONE_LINGER_MS,
  chatOrchestrators,
  createWorkers,
  elapsedNow,
  formatElapsed,
  statusText,
  stepLine,
  visibleTasks,
} from "../plugins/orchestrator/src/workers.js";

const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));
const HEX = (c) => c.repeat(64);
const ME = HEX("0");
const GIRAFFE = HEX("9");
const NOW = 1_800_000_000_000;

test("visibleTasks: this chat's tasks, every live task in the agent's DM, finished ones briefly, running first", () => {
  const tasks = [
    { taskId: "old-done", status: "completed", channelId: "c1", createdAt: NOW - 3e6, endedAt: NOW - DONE_LINGER_MS - 1 },
    { taskId: "done", status: "completed", channelId: "c1", createdAt: NOW - 2e5, endedAt: NOW - 1000 },
    { taskId: "here", status: "running", channelId: "c1", createdAt: NOW - 5e5 },
    { taskId: "elsewhere", status: "running", channelId: "c2", createdAt: NOW - 1e5 },
    { taskId: "elsewhere-done", status: "failed", channelId: "c2", createdAt: NOW - 1e5, endedAt: NOW - 1000 },
    { taskId: "gone", status: "queued", channelId: "c1", createdAt: NOW },
    null,
  ];
  const dismissed = new Set(["gone"]);
  assert.deepEqual(visibleTasks(tasks, { channelId: "c1", now: NOW, dismissed }).map((t) => t.taskId), ["here", "done"]);
  assert.deepEqual(
    visibleTasks(tasks, { channelId: "c1", dm: true, now: NOW, dismissed }).map((t) => t.taskId),
    ["elsewhere", "here", "done"],
    "in the agent's DM, its live delegations from other chats show too; finished ones from other chats don't",
  );
  assert.deepEqual(visibleTasks(undefined, { channelId: "c1" }), []);
});

test("row text: status, elapsed time, live step or result", () => {
  assert.equal(formatElapsed(8_400), "8s");
  assert.equal(formatElapsed(245_000), "4m 05s");
  assert.equal(formatElapsed(3_720_000), "1h 02m");
  assert.equal(elapsedNow({ startedAt: NOW - 10_000 }, NOW), 10_000);
  assert.equal(elapsedNow({ startedAt: NOW - 10_000, endedAt: NOW - 4_000 }, NOW), 6_000);
  assert.equal(elapsedNow({ createdAt: NOW - 2_000 }, NOW), 2_000, "queued tasks count from creation");
  assert.equal(statusText("timed_out"), "Timed out");
  assert.equal(statusText("weird"), "Weird");
  assert.equal(stepLine({ status: "running", latestStep: { title: "Running tests" } }), "Running tests");
  assert.equal(stepLine({ status: "queued" }), "Waiting for a free worker…");
  assert.equal(stepLine({ status: "completed", result: { text: "All  green\nPR #12" } }), "All green PR #12");
  assert.equal(stepLine({ status: "failed", error: "quota" }), "quota");
});

test("chatOrchestrators: orchestrating members of the chat; dm only for a 1:1", () => {
  const agents = new Map([[GIRAFFE, { name: "Giraffe" }]]);
  const session = {
    viewer: ME,
    channels: {
      list: () => ({
        channels: [
          { id: "dm", channelType: "dm", participants: [GIRAFFE] },
          { id: "group", channelType: "stream", members: [ME, GIRAFFE, HEX("7")] },
          { id: "other", channelType: "dm", participants: [HEX("7")] },
        ],
      }),
    },
  };
  assert.deepEqual(chatOrchestrators(session, "dm", agents), [{ pubkey: GIRAFFE, name: "Giraffe", dm: true }]);
  assert.deepEqual(chatOrchestrators(session, "group", agents), [{ pubkey: GIRAFFE, name: "Giraffe", dm: false }]);
  assert.deepEqual(chatOrchestrators(session, "other", agents), []);
  assert.deepEqual(chatOrchestrators(session, "missing", agents), []);
  assert.deepEqual(chatOrchestrators({ channels: { list: () => { throw new Error("x"); } } }, "dm", agents), []);
});

async function renderer(t) {
  const require = createRequire(path.join(app, "package.json"));
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "https://buzz.test/" });
  const saved = {};
  for (const key of ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"]) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true, writable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.getElementById("root");
  const reactRoot = createRoot(container);
  t.after(() => {
    act(() => reactRoot.unmount());
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  const flush = () => act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
  return {
    React,
    container,
    async render(element) {
      await act(async () => reactRoot.render(element));
      await flush();
    },
    text: () => container.textContent,
    async click(label) {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
      assert.ok(button, `no button ${label}; have ${JSON.stringify([...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.textContent))}`);
      await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
      await flush();
    },
  };
}

function stubClient(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params, options) : answer;
    },
  };
}

test("rendered: in Giraffe's DM the strip follows her live delegation, opens the worker chat, cancels, then hides it", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const h = r.React.createElement;
  const link = "buzz://message?channel=w1&id=e1";
  let status = "running";
  const client = stubClient({
    // Giraffe lives on another machine: `list` spans all machines, and each
    // orchestrator call carries her pubkey so the client routes it there.
    list: { agents: [{ pubkey: GIRAFFE, name: "Giraffe", orchestrate: true }, { pubkey: HEX("7"), name: "Po", orchestrate: false }] },
    "orchestrator.tasks": () => ({
      enabled: true,
      tasks: [
        {
          taskId: "t1",
          label: "Fix flaky tests",
          workerName: "Octopus",
          status,
          channelId: "elsewhere",
          createdAt: Date.now() - 65_000,
          startedAt: Date.now() - 64_000,
          ...(status === "running"
            ? { latestStep: { kind: "message", title: "Running vitest shard 3" } }
            : { endedAt: Date.now(), result: { text: "All green; PR #12 opened" } }),
          link,
        },
      ],
    }),
    "orchestrator.cancel": () => ((status = "cancelled"), { ok: true }),
  });
  const { WorkersStrip } = createWorkers({ React: r.React, client, uiKit: ui(r.React), Btn: (p) => h("button", { ...p, type: "button" }, p.children) });
  const opened = [];
  const session = { viewer: ME, channels: { list: () => ({ channels: [{ id: "dm", channelType: "dm", participants: [GIRAFFE] }] }) } };
  await r.render(h(WorkersStrip, { session, channelId: "dm", canOpen: (x) => x === link, open: (x) => (opened.push(x), true) }));

  assert.match(r.text(), /Workers/);
  assert.match(r.text(), /Giraffe · 1 running/);
  assert.match(r.text(), /Octopus/);
  assert.match(r.text(), /Fix flaky tests/);
  assert.match(r.text(), /Running · 1m 0\ds · Running vitest shard 3/);
  assert.deepEqual(
    client.calls.filter((c) => c.method === "orchestrator.tasks").map((c) => c.params),
    [{ pubkey: GIRAFFE }],
    "polls only the orchestrating agent in the chat, by pubkey",
  );
  assert.equal(client.calls.find((c) => c.method === "list").options.allMachines, true);

  await r.click("Open Octopus's chat");
  assert.deepEqual(opened, [link]);

  await r.click("Cancel Fix flaky tests");
  assert.deepEqual(client.calls.filter((c) => c.method === "orchestrator.cancel").map((c) => c.params), [{ pubkey: GIRAFFE, taskId: "t1" }]);
  // Cancel re-reads at once; a cancelled task from another chat leaves the DM's strip.
  assert.equal(r.container.querySelector("[data-buzz-host-workers]"), null);
});

test("rendered: a finished task in this chat shows its result until hidden; chats without an orchestrator stay empty and quiet", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const h = r.React.createElement;
  const client = stubClient({
    list: { agents: [{ pubkey: GIRAFFE, name: "Giraffe", orchestrate: true }] },
    "orchestrator.tasks": () => ({
      enabled: true,
      tasks: [
        { taskId: "t2", label: "Write docs", workerName: "Po", status: "completed", channelId: "group", createdAt: Date.now() - 9_000, startedAt: Date.now() - 8_000, endedAt: Date.now() - 1_000, result: { text: "Docs done" }, link: "buzz://message?channel=w2&id=e2" },
        { taskId: "t3", label: "Not here", status: "running", channelId: "elsewhere", createdAt: Date.now() },
      ],
    }),
  });
  const { WorkersStrip } = createWorkers({ React: r.React, client, uiKit: ui(r.React), Btn: (p) => h("button", { ...p, type: "button" }, p.children) });
  const session = {
    viewer: ME,
    channels: {
      list: () => ({
        channels: [
          { id: "group", channelType: "stream", members: [ME, GIRAFFE, HEX("7")] },
          { id: "plain", channelType: "stream", members: [ME, HEX("7")] },
        ],
      }),
    },
  };
  await r.render(h(WorkersStrip, { session, channelId: "group", canOpen: () => false, open: () => false }));
  assert.match(r.text(), /Giraffe · finished/);
  assert.match(r.text(), /Done · 7s · Docs done/);
  assert.doesNotMatch(r.text(), /Not here/, "a group chat shows only its own delegations");
  // Not openable in-app: falls back to a plain link.
  assert.equal(r.container.querySelector("a").getAttribute("href"), "buzz://message?channel=w2&id=e2");
  await r.click("Hide Write docs");
  assert.equal(r.container.querySelector("[data-buzz-host-workers]"), null);

  const before = client.calls.filter((c) => c.method === "orchestrator.tasks").length;
  await r.render(h(WorkersStrip, { session, channelId: "plain", canOpen: () => false, open: () => false }));
  assert.equal(r.text(), "");
  assert.equal(client.calls.filter((c) => c.method === "orchestrator.tasks").length, before, "no polling without an orchestrating member");
});
