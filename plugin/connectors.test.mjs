// node --test plugin/connectors.test.mjs
// Connectors plugin: form <-> server conversion (write-only secrets), display
// helpers, registration, and the rendered page and agent tab against a stub
// buzzHostClient.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { ui } from "./src/ui.js";
import { createConnectors } from "../plugins/connectors/src/connectors.js";
import * as connectorsSrc from "../plugins/connectors/src/index.js";
import * as connectorsBuilt from "../plugins/connectors/plugin.js";
import {
  PAGE_ID,
  PLUGIN_ID,
  budgetWarnings,
  connectorCalls,
  emptyForm,
  errorText,
  formToServer,
  formatAge,
  formatBytes,
  ownedMachines,
  parseToolList,
  policyText,
  probeSummary,
  serverToForm,
  unpinnedHint,
  validateRoute,
} from "../plugins/connectors/src/model.js";

const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));
const HEX = (c) => c.repeat(64);
const SECRET = "ghp_plugin_secret_should_never_render";

// ---------- model ----------

test("formToServer: secret rows go to inlineSecrets (env:/header:), never into the server; saved untouched secrets keep their id", () => {
  const form = { ...emptyForm(), id: "github", name: "GitHub", command: "npx", args: "-y\n@modelcontextprotocol/server-github@1.2.0\n", rows: [{ key: "GITHUB_TOKEN", value: SECRET, secret: true }, { key: "ORG", value: "acme", secret: false }] };
  const { server, inlineSecrets, problems } = formToServer(form);
  assert.deepEqual(problems, []);
  assert.deepEqual(server.transport, { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github@1.2.0"], env: { GITHUB_TOKEN: { kind: "secret" }, ORG: { kind: "plain", value: "acme" } } });
  assert.deepEqual(inlineSecrets, { "env:GITHUB_TOKEN": SECRET });
  assert.ok(!JSON.stringify(server).includes(SECRET));
  assert.equal(server.toolPolicy, null);
  assert.equal(server.timeouts, null);

  const saved = { id: "web", name: "Web", updatedAt: "t1", transport: { type: "http", url: "https://x/mcp", headers: { Authorization: { kind: "secret", secretId: "sec_0123456789abcdef", template: "Bearer ${secret}" } } }, toolPolicy: { mode: "allow", tools: ["search"] }, timeouts: { startupMs: 9000 } };
  const edit = serverToForm(saved, [{ id: "sec_0123456789abcdef", fingerprint: "sha256:abcd1234" }]);
  assert.equal(edit.rows[0].value, "", "a saved secret never comes back as a value");
  assert.equal(edit.rows[0].fingerprint, "sha256:abcd1234");
  const again = formToServer(edit);
  assert.deepEqual(again.inlineSecrets, {});
  assert.deepEqual(again.server.transport.headers.Authorization, { kind: "secret", secretId: "sec_0123456789abcdef", template: "Bearer ${secret}" });
  assert.deepEqual(again.server.toolPolicy, { mode: "allow", tools: ["search"] });
  assert.deepEqual(again.server.timeouts, { startupMs: 9000 });
  const rotated = formToServer({ ...edit, rows: [{ ...edit.rows[0], value: "new-token-123456" }] });
  assert.deepEqual(rotated.inlineSecrets, { "header:Authorization": "new-token-123456" });
});

test("formToServer: problems for bad ids, reserved buzz, missing command/url/secret, empty allow list, bad timeout", () => {
  const p = (form) => formToServer({ ...emptyForm(), ...form }).problems.join(" ");
  assert.match(p({ id: "Bad Id", command: "x" }), /Id:/);
  assert.match(p({ id: "buzz", command: "x" }), /reserved/);
  assert.match(p({ id: "a" }), /Command is required/);
  assert.match(p({ id: "a", type: "http" }), /URL is required/);
  assert.match(p({ id: "a", command: "x", rows: [{ key: "T", secret: true, value: "" }] }), /T: enter the secret value/);
  assert.match(p({ id: "a", command: "x", policyMode: "allow", policyTools: " " }), /at least one tool/);
  assert.match(p({ id: "a", command: "x", startupMs: "50" }), /1000–60000/);
  assert.match(p({ id: "a", command: "x", rows: [{ key: "A", value: "1" }, { key: "A", value: "2" }] }), /listed twice/);
});

test("display helpers: bytes, ages, probe summaries, budget warnings, policies, pin hints, route validation", () => {
  assert.equal(formatBytes(900), "900 B");
  assert.equal(formatBytes(11_674), "11.4 KB");
  assert.equal(formatAge(new Date(1000).toISOString(), 1000 + 125_000), "2m ago");
  assert.equal(formatAge("nope"), "");
  assert.equal(probeSummary(null), "Not tested yet");
  assert.equal(probeSummary({ status: "ready", toolCount: 8, rawToolCount: 24, totalSchemaBytes: 4096, latencyMs: 180 }), "8 / 24 tools · ~4.0 KB schema · 180 ms");
  assert.equal(probeSummary({ status: "auth_expired", error: "HTTP 401" }), "HTTP 401");
  assert.match(budgetWarnings(33, 1000, "hermes")[0], /33 tools/);
  assert.match(budgetWarnings(3, 40_000, "antigravity")[0], /Antigravity/);
  assert.deepEqual(budgetWarnings(3, 1000), []);
  assert.deepEqual(parseToolList("a, b\nc  a"), ["a", "b", "c"]);
  assert.equal(policyText({ mode: "allow", tools: ["a", "b"] }), "Only a, b");
  assert.equal(policyText({ mode: "deny", tools: ["x"] }), "All except x");
  assert.equal(policyText(undefined), "All tools");
  assert.match(unpinnedHint({ type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] }), /Pin a version/);
  assert.equal(unpinnedHint({ type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github@1.0.0"] }), "");
  assert.equal(unpinnedHint({ type: "stdio", command: "/usr/bin/my-mcp", args: [] }), "");
  assert.equal(validateRoute({ machineId: "m1", serverId: "github" }), true);
  assert.equal(validateRoute({ other: "x" }), false);
  assert.equal(validateRoute(undefined), true);
  assert.match(errorText(new Error("Unknown method connectors.list")), /too old for Connectors/);
  assert.deepEqual(ownedMachines({ listMachines: () => [{ id: "a", role: "admin" }, { id: "b", role: "guest" }, { id: "c" }] }).map((m) => m.id), ["a", "c"]);
});

test("connectorCalls: machine-wide calls name the machine; per-agent calls route by pubkey", async () => {
  const seen = [];
  const calls = connectorCalls({ call: async (method, params, options) => (seen.push({ method, params, options }), {}) });
  await calls.list("m1");
  await calls.assign("", HEX("a"), "github", { apply: "next-session" });
  assert.equal(seen[0].options.machineId, "m1");
  assert.equal(seen[1].options.machineId, undefined);
  assert.deepEqual(seen[1].params, { pubkey: HEX("a"), serverId: "github", apply: "next-session" });
});

test("registration: a sidebar Connectors page (workspace, route, icon, badge) and a Connectors tab on self-hosted agents; built bundle matches", () => {
  for (const mod of [connectorsSrc, connectorsBuilt]) {
    assert.deepEqual(mod.inject, ["react", "agents", "navigation", "pages"]);
    const pages = [];
    const tabs = [];
    const scope = { buzzHostClient: { call: async () => ({}), listMachines: () => [] }, pages: { register: (p) => pages.push(p) }, agents: { registerTab: (t) => tabs.push(t) } };
    mod.apply({ react: { createElement: () => null, useState: () => [], useEffect: () => {}, useCallback: (f) => f, useRef: () => ({}) }, inject: (_names, fn) => fn(scope) });
    assert.equal(pages.length, 1);
    assert.equal(pages[0].id, PAGE_ID);
    assert.equal(pages[0].title, "Connectors");
    assert.equal(pages[0].placement, "sidebar");
    assert.equal(pages[0].primary, true);
    assert.equal(pages[0].layout, "workspace");
    assert.match(pages[0].icon, /^data:image\/svg\+xml/);
    assert.equal(typeof pages[0].badge, "function");
    assert.equal(pages[0].route.validate({ machineId: "x" }), true);
    assert.equal(tabs[0].id, "connectors");
    assert.equal(tabs[0].when({ type: "local.buzz-host/omarchy" }), true);
    assert.equal(tabs[0].when({ type: "buzz.claude-code" }), false);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "plugins", "connectors", "manifest.json"), "utf8"));
  assert.equal(manifest.id, PLUGIN_ID);
});

// ---------- rendered ----------

async function renderer(t) {
  const require = createRequire(path.join(app, "package.json"));
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "https://buzz.test/" });
  const saved = {};
  for (const key of ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"]) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true, writable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // After the DOM globals: react-dom decides at load time whether `input` events exist (typing needs them).
  const React = require("react");
  const { act } = React;
  const { createRoot } = require("react-dom/client");
  const container = dom.window.document.getElementById("root");
  const reactRoot = createRoot(container);
  t.after(() => {
    act(() => reactRoot.unmount());
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    });
  const find = (selector, pred = () => true) => [...container.querySelectorAll(selector)].find(pred);
  return {
    React,
    container,
    flush,
    async render(element) {
      await act(async () => reactRoot.render(element));
      await flush();
    },
    text: () => container.textContent,
    find,
    async click(label) {
      const el = find("button, input[type=checkbox]", (b) => b.textContent === label || b.getAttribute("aria-label") === label);
      assert.ok(el, `no control ${label}; have ${JSON.stringify([...container.querySelectorAll("button, input[type=checkbox]")].map((b) => b.getAttribute("aria-label") || b.textContent))}`);
      await act(async () => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
      await flush();
    },
    async select(selector, value) {
      const el = find(selector);
      assert.ok(el, `no select ${selector}`);
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set.call(el, value);
      await act(async () => el.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
      await flush();
    },
    async type(label, value, nth = 0) {
      const inputs = [...container.querySelectorAll("input, textarea")].filter((el) => el.getAttribute("aria-label") === label);
      const el = inputs[nth];
      assert.ok(el, `no input ${label}`);
      const proto = el.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      await act(async () => el.dispatchEvent(new dom.window.Event("input", { bubbles: true })));
      await flush();
    },
  };
}

function stubClient(answers, machines = [{ id: "omarchy", name: "omarchy", role: "admin" }, { id: "shared", name: "Anu's box", role: "guest" }]) {
  const calls = [];
  return {
    calls,
    listMachines: () => machines,
    machineFor: () => machines[0],
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params, options) : answer;
    },
  };
}

const AGENT_A = { pubkey: HEX("a"), name: "Octopus", runtime: "claude", harness: "native", sandboxed: false, eligible: true };
const AGENT_B = { pubkey: HEX("b"), name: "Giraffe", runtime: "hermes", harness: "native", sandboxed: false, eligible: true };
const AGENT_X = { pubkey: HEX("e"), name: "Boxed", runtime: "claude", harness: "native", sandboxed: true, eligible: false, reason: "Sandboxed agents can't use host connectors yet" };
const PROBE = {
  serverId: "github",
  status: "ready",
  probedAt: new Date().toISOString(),
  latencyMs: 180,
  toolCount: 3,
  rawToolCount: 3,
  totalSchemaBytes: 2048,
  tools: [
    { name: "get_issue", description: "Get an issue", schemaBytes: 700, allowed: true },
    { name: "create_issue", description: "Create an issue", schemaBytes: 700, allowed: true },
    { name: "delete_repo", description: "Delete a repo", schemaBytes: 648, allowed: true },
  ],
  warnings: [],
};
const LIST = {
  version: 1,
  servers: [
    { id: "github", name: "GitHub", enabled: true, updatedAt: "t1", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: { kind: "secret", secretId: "sec_0123456789abcdef" }, ORG: { kind: "plain", value: "acme" } } } },
    { id: "linear", name: "Linear", enabled: true, updatedAt: "t1", transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: {} } },
  ],
  assignments: { [HEX("a")]: { github: { enabled: true, updatedAt: "t" } } },
  probes: { github: PROBE, linear: { serverId: "linear", status: "auth_expired", error: "HTTP 401", tools: [], toolCount: 0, totalSchemaBytes: 0 } },
  secrets: [{ id: "sec_0123456789abcdef", label: "github GITHUB_TOKEN", fingerprint: "sha256:1a2b3c4d", usedBy: ["github"], usedByCount: 1 }],
  agents: [AGENT_A, AGENT_B, AGENT_X],
  capabilities: {},
};

test("rendered page: machine selector (owned machines only), server list with health, detail with fingerprint not secret, tools, assign checkboxes", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const client = stubClient({ "connectors.list": LIST, "connectors.assign": { assignment: {} } });
  const { ConnectorsPage } = createConnectors({ React: r.React, client, uiKit: ui(r.React) });
  await r.render(r.React.createElement(ConnectorsPage));
  const machineOptions = [...r.container.querySelectorAll("select option")].map((o) => o.textContent);
  assert.deepEqual(machineOptions, ["omarchy"], "a guest share isn't offered");
  assert.equal(client.calls[0].method, "connectors.list");
  assert.equal(client.calls[0].options.machineId, "omarchy");
  assert.ok(r.find("[data-connector-server=github]"));
  assert.match(r.find("[data-connector-server=linear]").textContent, /HTTP 401/);
  assert.equal(r.find("[data-connector-server=linear] [data-connector-status]").getAttribute("data-connector-status"), "auth_expired");
  const detail = r.find("[data-connector-detail=github]");
  assert.match(detail.textContent, /sha256:1a2b3c4d/);
  assert.match(detail.textContent, /get_issue/);
  assert.match(detail.textContent, /Assigned agents \(1 of 2\)/);
  assert.match(r.text(), /Pin a version/, "unpinned npx warning");
  assert.ok(!r.text().includes(SECRET));
  const boxed = r.find("input[aria-label='Assign to Boxed']");
  assert.equal(boxed.disabled, true, "ineligible agents can't be ticked");
  assert.match(r.text(), /Sandboxed agents can't use host connectors yet/);
  await r.click("Assign to Giraffe");
  const assign = client.calls.find((c) => c.method === "connectors.assign");
  assert.deepEqual(assign.params, { pubkey: HEX("b"), serverId: "github" });
  assert.equal(assign.options.machineId, "omarchy");
  await r.click("Assign to Octopus");
  assert.deepEqual(client.calls.find((c) => c.method === "connectors.unassign").params, { pubkey: HEX("a"), serverId: "github" });
});

test("rendered page: Add → Test (draft + typed secret) → Save sends the secret only in inlineSecrets", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const client = stubClient({
    "connectors.list": { ...LIST, servers: [], assignments: {}, probes: {} },
    "connectors.test": { probe: { ...PROBE, serverId: "draft" } },
    "connectors.add": { server: {} },
  });
  const { ConnectorsPage } = createConnectors({ React: r.React, client, uiKit: ui(r.React) });
  await r.render(r.React.createElement(ConnectorsPage));
  assert.match(r.text(), /No MCP servers on this machine yet/);
  await r.click("+ Add MCP server");
  assert.ok(r.find("[data-connector-form=add]"));
  await r.type("Id", "files");
  await r.type("Name", "Files");
  await r.type("Command", "/usr/local/bin/files-mcp");
  await r.type("Arguments", "--root\n/srv");
  await r.click("+ Environment variable");
  await r.type("env name", "API_KEY");
  await r.click("API_KEY is secret");
  await r.type("env value", SECRET);
  assert.equal(r.find("input[aria-label='env value']").type, "password");
  await r.click("Test connection");
  const tested = client.calls.find((c) => c.method === "connectors.test");
  assert.equal(tested.params.draft.id, "files");
  assert.deepEqual(tested.params.draft.transport.env, { API_KEY: { kind: "secret" } });
  assert.deepEqual(tested.params.inlineSecrets, { "env:API_KEY": SECRET });
  assert.match(r.find("[data-connector-probe]").textContent, /Ready · 3 tools · ~2\.0 KB schema · 180 ms/);
  assert.match(r.text(), /get_issue/);
  await r.click("Save");
  const added = client.calls.find((c) => c.method === "connectors.add");
  assert.deepEqual(added.params.server.transport, { type: "stdio", command: "/usr/local/bin/files-mcp", args: ["--root", "/srv"], env: { API_KEY: { kind: "secret" } } });
  assert.ok(!JSON.stringify(added.params.server).includes(SECRET));
  assert.deepEqual(added.params.inlineSecrets, { "env:API_KEY": SECRET });
  assert.equal(added.options.machineId, "omarchy");
});

test("rendered page: Edit keeps an untouched secret by id; Remove asks first", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const client = stubClient({ "connectors.list": LIST, "connectors.update": { server: {} }, "connectors.remove": { removed: true } });
  const { ConnectorsPage } = createConnectors({ React: r.React, client, uiKit: ui(r.React) });
  await r.render(r.React.createElement(ConnectorsPage));
  await r.click("Edit");
  assert.match(r.find("input[aria-label='env value']").placeholder, /Saved \(sha256:1a2b3c4d\)/);
  await r.type("Name", "GitHub (work)");
  await r.click("Save");
  const update = client.calls.find((c) => c.method === "connectors.update");
  assert.equal(update.params.id, "github");
  assert.equal(update.params.expectedUpdatedAt, "t1");
  assert.deepEqual(update.params.patch.transport.env.GITHUB_TOKEN, { kind: "secret", secretId: "sec_0123456789abcdef" });
  assert.deepEqual(update.params.inlineSecrets, {});
  await r.click("Remove…");
  assert.equal(client.calls.some((c) => c.method === "connectors.remove"), false);
  await r.click("Remove from 1 agent and delete");
  assert.equal(client.calls.find((c) => c.method === "connectors.remove").params.id, "github");
});

test("rendered page: an old host says to update buzz-host; no machines says to add one", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const { ConnectorsPage } = createConnectors({ React: r.React, client: stubClient({ "connectors.list": new Error("Unknown method connectors.list") }), uiKit: ui(r.React) });
  await r.render(r.React.createElement(ConnectorsPage));
  assert.match(r.text(), /too old for Connectors/);
  const none = createConnectors({ React: r.React, client: stubClient({}, []), uiKit: ui(r.React) });
  await r.render(r.React.createElement(none.ConnectorsPage));
  assert.match(r.text(), /Add a machine in Settings/);
});

const STATUS = {
  servers: {},
  perAgent: {
    [HEX("a")]: {
      effectiveServers: [{ serverId: "github", name: "GitHub", status: "ready", probedAt: new Date().toISOString(), latencyMs: 150, toolCount: 2, rawToolCount: 3, totalSchemaBytes: 1400, tools: ["get_issue", "create_issue"], overridden: true }],
      totalTools: 2,
      totalSchemaBytes: 1400,
      resolvedAt: "t",
    },
  },
};

test("rendered tab: built-in buzz row, per-server switches and health, tool budget, own tool list, apply to active chats; calls route by pubkey", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const client = stubClient({
    "connectors.list": { ...LIST, assignments: { [HEX("a")]: { github: { enabled: true, overrides: { toolPolicy: { mode: "deny", tools: ["delete_*"] } } } } } },
    "connectors.status": STATUS,
    "connectors.assign": { assignment: {} },
    "connectors.unassign": { removed: true },
    "connectors.apply": { applyResult: { state: "queued-idle" } },
    "connectors.test": { probe: PROBE },
  });
  const opened = [];
  const { ConnectorsTab } = createConnectors({ React: r.React, client, uiKit: ui(r.React), navigate: (target) => opened.push(target) });
  await r.render(r.React.createElement(ConnectorsTab, { agent: { pubkey: HEX("a"), name: "Octopus", type: "local.buzz-host/omarchy" } }));
  assert.match(r.text(), /buzz \(built-in\)/);
  assert.match(r.text(), /Tool budget: 2 tools from connectors/);
  const gh = r.find("[data-connector-agent-row=github]");
  assert.match(gh.textContent, /2 \/ 3 tools · ~1\.4 KB · own tool list/);
  assert.equal(r.find("button[aria-label='GitHub for Octopus']").getAttribute("aria-checked"), "true");
  assert.equal(r.find("button[aria-label='Linear for Octopus']").getAttribute("aria-checked"), "false");
  for (const c of client.calls) assert.equal(c.options.machineId, undefined, `${c.method} routes by pubkey`);
  // Tools drawer: allowed first-class, others struck through.
  await r.click("Tools");
  const struck = [...r.container.querySelectorAll("[data-connector-tools] li")].filter((li) => li.style.textDecoration === "line-through").map((li) => li.querySelector("code").textContent);
  assert.deepEqual(struck, ["delete_repo"]);
  // Own tool list.
  await r.click("Tool list");
  await r.type("Tools for this agent", "get_*, search");
  await r.select("[data-connector-policy=github] select", "allow");
  await r.click("Save");
  const policy = client.calls.find((c) => c.method === "connectors.assign");
  assert.equal(policy.params.pubkey, HEX("a"));
  assert.deepEqual(policy.params.overrides.toolPolicy.tools, ["get_*", "search"]);
  // Switch Linear on; GitHub off.
  await r.click("Linear for Octopus");
  assert.ok(client.calls.some((c) => c.method === "connectors.assign" && c.params.serverId === "linear"));
  assert.match(r.text(), /Added Linear: applies to Octopus's new chats/);
  await r.click("GitHub for Octopus");
  assert.ok(client.calls.some((c) => c.method === "connectors.unassign" && c.params.serverId === "github"));
  // Apply to active chats.
  await r.click("Apply to active chats");
  assert.deepEqual(client.calls.find((c) => c.method === "connectors.apply").params, { pubkey: HEX("a"), mode: "restart-idle" });
  assert.match(r.text(), /restarts as soon as its current turns finish/);
  // Manage all opens the page on this machine.
  await r.click("Manage all ↗");
  assert.deepEqual(opened[0], { version: 1, kind: "page", pluginId: PLUGIN_ID, pageId: PAGE_ID, route: { version: 1, params: { machineId: "omarchy" } } });
});

test("rendered tab: an ineligible agent sees why; an old host says to update", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const client = stubClient({ "connectors.list": LIST, "connectors.status": { servers: {}, perAgent: {} } });
  const { ConnectorsTab } = createConnectors({ React: r.React, client, uiKit: ui(r.React) });
  await r.render(r.React.createElement(ConnectorsTab, { agent: { pubkey: HEX("e"), name: "Boxed", type: "local.buzz-host/omarchy" } }));
  assert.match(r.text(), /Sandboxed agents can't use host connectors yet/);
  assert.equal(r.find("button[role=switch]"), undefined);
  const old = createConnectors({ React: r.React, client: stubClient({ "connectors.list": new Error("Unknown method connectors.list"), "connectors.status": {} }), uiKit: ui(r.React) });
  await r.render(r.React.createElement(old.ConnectorsTab, { agent: { pubkey: HEX("a"), name: "Octopus" } }));
  assert.match(r.text(), /too old for Connectors/);
});
