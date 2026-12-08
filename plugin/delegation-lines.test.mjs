// node --test plugin/delegation-lines.test.mjs
// Delegation lines in a chat's timeline: their words, where they sit, what the
// names open, and that they read tasks only for chats on screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  LINES_POLL_IDLE_MS,
  LINES_POLL_LIVE_MS,
  chatOrchestrators,
  createDelegationLines,
  delegationItems,
  lineParts,
} from "../plugins/orchestrator/src/timeline.js";

const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));
const HEX = (c) => c.repeat(64);
const NOW = 1_800_000_000_000;
const GIRAFFE = { pubkey: HEX("9"), name: "Giraffe" };
const ORIGIN = HEX("e");

const task = (over = {}) => ({
  taskId: "t1",
  label: "Fix flaky tests",
  workerName: "Po",
  workerPubkey: HEX("5"),
  status: "running",
  channelId: "dm",
  originEventId: ORIGIN,
  createdAt: NOW - 241_000,
  startedAt: NOW - 240_000,
  workerChannelId: "w1",
  link: "buzz://message?channel=w1&id=p1",
  ...over,
});
const text = (parts) => parts.map((p) => (typeof p === "string" ? p : p.text)).join("");

test("line words: running start, finish, and each way a task can end", () => {
  assert.equal(text(lineParts({ line: "start", task: task(), agent: GIRAFFE }, NOW)), "Giraffe started Po on “Fix flaky tests” · running 4m");
  assert.equal(text(lineParts({ line: "start", task: task({ status: "queued" }), agent: GIRAFFE }, NOW)), "Giraffe started Po on “Fix flaky tests” · waiting for a free worker");
  const done = task({ status: "completed", endedAt: NOW - 240_000 + 900_000 });
  assert.equal(text(lineParts({ line: "start", task: done, agent: GIRAFFE }, NOW)), "Giraffe started Po on “Fix flaky tests”", "a finished start line drops the clock");
  assert.equal(text(lineParts({ line: "end", task: done, agent: GIRAFFE }, NOW)), "Po finished “Fix flaky tests” · 15m 00s");

  const failed = lineParts({ line: "end", task: task({ status: "failed", endedAt: NOW - 237_000 }), agent: GIRAFFE }, NOW);
  assert.equal(text(failed), "Po failed on “Fix flaky tests” · 3s");
  assert.deepEqual(failed.find((p) => p.text === "failed"), { text: "failed", tone: "danger" });
  assert.equal(text(lineParts({ line: "end", task: task({ status: "timed_out", endedAt: NOW }), agent: GIRAFFE }, NOW)), "Po timed out on “Fix flaky tests” · 4m 00s");
  const cancelled = lineParts({ line: "end", task: task({ status: "cancelled", endedAt: NOW }), agent: GIRAFFE }, NOW);
  assert.equal(text(cancelled), "Po was cancelled on “Fix flaky tests” · 4m 00s");
  assert.equal(cancelled.some((p) => p.tone === "danger"), false, "cancelling isn't an error");
});

test("anchoring: start after the delegating message, finish at endedAt; older records fall back to creation time", () => {
  const live = delegationItems([{ task: task(), agent: GIRAFFE }]);
  assert.deepEqual(
    live.get("t1").items.map(({ id, at, after }) => ({ id, at, after })),
    [{ id: "t1:start", at: NOW - 241_000, after: ORIGIN }],
  );
  const ended = delegationItems([{ task: task({ status: "failed", endedAt: NOW }), agent: GIRAFFE }], live);
  assert.deepEqual(
    ended.get("t1").items.map(({ id, at, after }) => ({ id, at, after })),
    [
      { id: "t1:start", at: NOW - 241_000, after: ORIGIN },
      { id: "t1:end", at: NOW, after: undefined },
    ],
  );
  const old = delegationItems([{ task: task({ originEventId: undefined }), agent: GIRAFFE }]);
  assert.equal("after" in old.get("t1").items[0], false, "no originEventId: placed by createdAt alone");

  // Unchanged fields keep the same items, so the timeline doesn't redraw on every read.
  const again = delegationItems([{ task: { ...task(), latestStep: { title: "new step" } }, agent: GIRAFFE }], live);
  assert.equal(again.get("t1"), live.get("t1"));
});

test("chatOrchestrators: members of the chat with Orchestrator on", () => {
  const session = {
    channels: { list: () => ({ channels: [{ id: "dm", members: [HEX("a"), GIRAFFE.pubkey.toUpperCase()] }] }) },
  };
  const agents = new Map([[GIRAFFE.pubkey, { name: "Giraffe" }], [HEX("7"), { name: "Elsewhere" }]]);
  assert.deepEqual(chatOrchestrators(session, "dm", agents), [GIRAFFE]);
  assert.deepEqual(chatOrchestrators(session, "other", agents), []);
});

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  const add = (fn, ms, every) => (pending.set(++id, { fn, ms, every }), id);
  return {
    pending,
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearTimeout: (t) => pending.delete(t),
    setInterval: (fn, ms) => add(fn, ms, true),
    clearInterval: (t) => pending.delete(t),
    timeouts: () => [...pending.values()].filter((t) => !t.every).map((t) => t.ms),
    fireTimeouts() {
      for (const [t, entry] of [...pending]) if (!entry.every) (pending.delete(t), entry.fn());
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function stubClient(state) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "list") return { agents: [{ pubkey: GIRAFFE.pubkey, name: "Giraffe", orchestrate: true }, { pubkey: HEX("8"), name: "Plain" }] };
      if (method === "orchestrator.tasks") return { enabled: true, tasks: state.tasks.filter((t) => t.channelId === params.channelId) };
      throw new Error(`unexpected ${method}`);
    },
  };
}
const sessionWith = (channels) => ({ viewer: HEX("a"), channels: { list: () => ({ channels }) } });

test("source: reads tasks only for chats on screen with an orchestrator, live faster than idle, and stops when the chat leaves", async () => {
  const timers = fakeTimers();
  const state = { tasks: [task()] };
  const client = stubClient(state);
  const lines = createDelegationLines({ React: { createElement: () => null }, client, openChat: () => false, canOpenChat: () => false, notice: () => null, timers });
  const session = sessionWith([
    { id: "dm", members: [HEX("a"), GIRAFFE.pubkey] },
    { id: "plain", members: [HEX("a"), HEX("8")] },
  ]);
  const dm = { session, channelId: "dm" };
  const plain = { session, channelId: "plain" };

  let notified = 0;
  const offDm = lines.source.subscribe(dm, () => notified++);
  const offPlain = lines.source.subscribe(plain, () => {});
  await settle();
  const reads = () => client.calls.filter((c) => c.method === "orchestrator.tasks").map((c) => c.params);
  assert.deepEqual(reads(), [{ pubkey: GIRAFFE.pubkey, channelId: "dm" }], "only the chat with an orchestrator is read");
  assert.ok(notified >= 1);
  assert.deepEqual(lines.source.items(dm).map((i) => i.id), ["t1:start"]);
  assert.deepEqual(lines.source.items(plain), []);
  assert.deepEqual(timers.timeouts(), [LINES_POLL_LIVE_MS], "a live task polls at the live pace");

  // It ends: the next read adds the finish line, then polling slows down.
  state.tasks = [task({ status: "completed", endedAt: NOW })];
  timers.fireTimeouts();
  await settle();
  assert.deepEqual(lines.source.items(dm).map((i) => i.id), ["t1:start", "t1:end"]);
  assert.deepEqual(timers.timeouts(), [LINES_POLL_IDLE_MS]);

  offDm();
  offPlain();
  assert.equal(timers.pending.size, 0, "no timers once no chat is on screen");
  const before = client.calls.length;
  await settle();
  assert.equal(client.calls.length, before);
  assert.deepEqual(lines.source.items(dm), [], "a chat off screen has no items");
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
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  return {
    React,
    container,
    async render(element) {
      await act(async () => root.render(element));
    },
    async click(label) {
      const button = [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label);
      assert.ok(button, `no button ${label}`);
      await act(async () => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    },
    labels: () => [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
  };
}

// The host's TimelineNotice, reduced to what the lines hand it.
const Notice = (React) =>
  function Notice({ avatars, parts }) {
    const h = React.createElement;
    return h(
      "p",
      { "data-avatars": avatars.map((a) => a.name).join(",") },
      ...avatars.filter((a) => a.onClick).map((a, i) => h("button", { key: `a${i}`, type: "button", "data-avatar": "", "aria-label": a.label, onClick: a.onClick })),
      ...parts.map((p, i) =>
        typeof p === "string"
          ? p
          : p.onClick
            ? h("button", { key: i, type: "button", "aria-label": p.label, onClick: p.onClick, "data-truncate": p.truncate ? "" : undefined }, p.text)
            : h("span", { key: i, "data-tone": p.tone ?? "", "data-truncate": p.truncate ? "" : undefined }, p.text),
      ),
    );
  };

test("rendered: names and avatars open each agent's profile, the task the worker's chat; no Open button; app navigation when the link can't open", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const navigated = [];
  const lines = createDelegationLines({
    React: r.React,
    client: stubClient({ tasks: [] }),
    openChat: (t) => (navigated.push(t.workerChannelId), true),
    canOpenChat: (t) => Boolean(t.workerChannelId),
    notice: () => Notice(r.React),
  });
  const Line = lines.source.component;
  const [start, end] = delegationItems([{ task: task({ status: "failed", endedAt: NOW }), agent: GIRAFFE }]).get("t1").items;
  const opened = [];
  const props = (item, openable) => ({
    item,
    session: {},
    channelId: "dm",
    canOpen: (target) => openable(target),
    open: (target) => (opened.push(target), true),
  });

  await r.render(r.React.createElement(Line, props(start, () => true)));
  assert.equal(r.container.textContent, "Giraffe started Po on “Fix flaky tests”");
  // Avatars first, then the parts: both agents' names and avatars open their
  // profiles; only the task label opens the worker's chat.
  assert.deepEqual(r.labels(), ["View Giraffe profile", "View Po profile", "View Giraffe profile", "View Po profile", "Open Po's chat"]);
  // The orchestrating agent and its worker.
  assert.equal(r.container.querySelector("p").dataset.avatars, "Giraffe,Po");
  // Only the task label may shorten: names, verb and time stay whole.
  assert.deepEqual([...r.container.querySelectorAll("[data-truncate]")].map((e) => e.textContent), ["“Fix flaky tests”"]);
  const buttons = () => [...r.container.querySelectorAll("button")];
  const press = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  const worker = `buzz:agent-profile:${HEX("5")}`;
  press(buttons()[1]); // the worker's avatar
  press(buttons()[3]); // the worker's name
  press(buttons()[2]); // the agent's name
  press(buttons()[4]); // the task label
  assert.deepEqual(opened, [worker, worker, `buzz:agent-profile:${GIRAFFE.pubkey}`, "buzz://message?channel=w1&id=p1"]);

  // The finish line: the worker's avatar, "failed" in the danger tone, and
  // app navigation when the timeline can't open the buzz:// link itself.
  await r.render(r.React.createElement(Line, props(end, () => false)));
  assert.equal(r.container.textContent, "Po failed on “Fix flaky tests” · 4m 00s");
  assert.equal(r.container.querySelector("[data-tone=danger]").textContent, "failed");
  assert.equal(r.container.querySelector("p").dataset.avatars, "Po");
  assert.deepEqual([...r.container.querySelectorAll("[data-truncate]")].map((e) => e.textContent), ["“Fix flaky tests”"]);
  assert.equal(r.labels().includes("Open"), false);
  r.container.querySelector("button").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.deepEqual(navigated, ["w1"]);
});
