// TMPDIR=/tmp node --test plugin/recovery.test.mjs
// Self-hosted Agents: quota-recovery settings (draft, guest limits, dirty
// check), the live status summary, and the rendered rows / status card.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { EMPTY, applyGuestConstraints, asConfig } from "./src/config.js";
import {
  QuotaRecoveryRows,
  RecoveryStatusCard,
  backupOptions,
  formatResetRelative,
  normalizeRecoveryDraft,
  recoveryActions,
  recoveryChanged,
  summarizeRecoveryStatus,
  useRecoveryStatus,
} from "./src/recovery.js";
import { ui as uiKitOf } from "./src/ui.js";
import * as coreBuilt from "./plugin.js";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));

test("config: auto-resume defaults on (only an explicit false is off); asConfig normalizes; a backup equal to the primary is dropped", () => {
  assert.deepEqual(EMPTY.quotaRecovery, { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  assert.deepEqual(asConfig({ runtime: "claude", quotaRecovery: { autoResume: true, backupRuntime: "claude", backupModel: "x" } }).quotaRecovery, { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  assert.deepEqual(normalizeRecoveryDraft({ backupRuntime: "antigravity", backupProfile: "work", backupModel: "g" }, "claude"), { autoResume: true, backupRuntime: "antigravity", backupModel: "g", backupProfile: "" });
  assert.deepEqual(normalizeRecoveryDraft({ backupRuntime: "hermes", backupProfile: "work" }, "claude").backupProfile, "work");
  assert.equal(normalizeRecoveryDraft(undefined).autoResume, true, "unset → on");
  assert.equal(normalizeRecoveryDraft({ autoResume: false }).autoResume, false, "explicit false → off");
  assert.equal(asConfig({ runtime: "claude", quotaRecovery: { autoResume: false } }).quotaRecovery.autoResume, false);
  assert.equal(asConfig({ runtime: "claude" }).quotaRecovery.autoResume, true);
  assert.equal(recoveryChanged({ autoResume: true }, { autoResume: false }), true);
  assert.equal(recoveryChanged({}, { autoResume: true }), false, "unset and on are the same setting");
  assert.equal(recoveryChanged({ backupRuntime: "hermes", backupModel: " m " }, { backupRuntime: "hermes", backupModel: "m" }), false);
  assert.equal(recoveryChanged(undefined, EMPTY.quotaRecovery), false);
});

test("guest constraints: the backup must be one of the token's runtimes; no host profile", () => {
  const guest = { role: "guest", limits: { allowedRuntimes: ["claude", "hermes"], maxConcurrency: 2 } };
  const draft = { ...EMPTY, runtime: "claude", quotaRecovery: { autoResume: true, backupRuntime: "antigravity", backupModel: "g", backupProfile: "" } };
  assert.deepEqual(applyGuestConstraints(draft, guest).quotaRecovery, { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" });
  const hermes = applyGuestConstraints({ ...draft, quotaRecovery: { backupRuntime: "hermes", backupProfile: "work" } }, guest);
  assert.deepEqual(hermes.quotaRecovery, { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "" });
  assert.deepEqual(backupOptions({ primary: "claude", serverInfo: guest }).map((o) => o.value), ["", "hermes"]);
  assert.deepEqual(backupOptions({ primary: "claude" }).map((o) => o.value), ["", "hermes", "antigravity"], "never Codex");
  assert.deepEqual(backupOptions({ primary: "hermes", harness: "acp" }).map((o) => o.value), ["", "claude", "antigravity"], "no Codex under the ACP harness either");
  assert.deepEqual(backupOptions({ primary: "codex" }).map((o) => o.value), ["", "claude", "hermes", "antigravity"], "a Codex primary still gets backups");
});

test("summarizeRecoveryStatus: Off / Ready / On hold / Failed over / Auto-resume queued", () => {
  assert.equal(summarizeRecoveryStatus({ settings: { autoResume: false }, holds: [], pendingResumes: [], failovers: [] }, NOW).label, "Off");
  assert.equal(summarizeRecoveryStatus({ settings: {}, holds: [], pendingResumes: [], failovers: [] }, NOW).label, "Ready", "unset auto-resume is on");
  assert.equal(summarizeRecoveryStatus({ settings: { autoResume: true }, holds: [], pendingResumes: [], failovers: [] }, NOW).label, "Ready");
  const reset = NOW + 2 * 3_600_000 + 15 * 60_000;
  const hold = { holdKey: "claude:engine", runtime: "claude", resetsAtMs: reset, nextProbeAtMs: reset + 30_000, active: true };
  const held = summarizeRecoveryStatus({ settings: { autoResume: true }, holds: [hold], pendingResumes: [], failovers: [] }, NOW);
  assert.equal(held.tone, "warning");
  assert.match(held.label, /^On hold · resets /);
  assert.match(held.lines[0], /^Claude Code at its usage limit · resets .* \(in 2h 15m\)$/);
  const failed = summarizeRecoveryStatus({ settings: { backupRuntime: "antigravity" }, holds: [hold], pendingResumes: [], failovers: [{ channelId: "c", primary: { runtime: "claude" }, backup: { runtime: "antigravity" } }] }, NOW);
  assert.match(failed.label, /^Failed over → Antigravity · back ~/);
  const queued = summarizeRecoveryStatus({ settings: { autoResume: true }, holds: [{ ...hold, nextProbeAtMs: NOW - 1 }], pendingResumes: [{ resumeAtMs: NOW + 45_000 }, { resumeAtMs: NOW + 90_000 }], failovers: [] }, NOW);
  assert.equal(queued.tone, "info");
  assert.equal(queued.label, "Auto-resume queued (2)");
  assert.match(queued.lines.at(-1), /^2 conversations will resume in 45s/);
  const family = summarizeRecoveryStatus({ holds: [{ ...hold, holdKey: "antigravity:family:gemini", runtime: "antigravity", resetsAtMs: null }] }, NOW);
  assert.equal(family.lines[0], "Antigravity (gemini) at its usage limit · no reset time given");
  assert.equal(formatResetRelative(NOW - 1, NOW), "now");
  assert.equal(formatResetRelative(NOW + 26 * 3_600_000, NOW), "in 1d 2h");
});

test("the Self-hosted Agents bundle carries the quota-recovery UI", () => {
  const source = fs.readFileSync(new URL("./plugin.js", import.meta.url), "utf8");
  for (const text of ["Auto-resume after quota reset", "Backup runtime on quota hold", "Try primary now", "Cancel auto-resume", "recovery.status", "recovery.releaseHold", "recovery.cancel"]) {
    assert.ok(source.includes(text), text);
  }
  assert.ok(coreBuilt.default ?? Object.keys(coreBuilt).length, "the built bundle imports");
});

/** Minimal agentUi stand-ins (Buzz's real ones render the same props). */
function fakeAgentUi(React) {
  const h = React.createElement;
  return {
    SettingsGroup: ({ children }) => h("section", null, children),
    PreferenceRow: ({ title, subtitle, trailing }) => h("div", { "data-row": title }, h("b", null, title), subtitle && h("i", null, subtitle), trailing),
    Select: ({ label, value, groups, onValueChange, disabled }) =>
      h("label", null, label, h("select", { "aria-label": label, value, disabled, onChange: (e) => onValueChange(e.target.value) }, groups.flatMap((g) => g.options).map((o) => h("option", { key: o.value, value: o.value }, o.label)))),
    ModelPicker: ({ label, value }) => h("div", { "data-picker": label }, `${label}: ${value || "default"}`),
    Button: ({ children, size: _size, ...props }) => h("button", { type: "button", ...props }, children),
  };
}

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
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return {
    React,
    container,
    async render(element) { await act(async () => root.render(element)); await flush(); },
    text: () => container.textContent,
    async click(label) {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
      assert.ok(button, `no button ${label}`);
      await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
      await flush();
    },
    async select(label, value) {
      const el = container.querySelector(`select[aria-label="${label}"]`);
      assert.ok(el, `no select ${label}`);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
        setter.call(el, value);
        el.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await flush();
    },
  };
}

function stubClient(answers = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params = {}) {
      calls.push({ method, params });
      const answer = answers[method];
      return typeof answer === "function" ? answer(params) : answer;
    },
  };
}

test("rendered: Quota recovery rows toggle auto-resume, pick a backup (not the primary), and show its model", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const ui = fakeAgentUi(r.React);
  const client = stubClient({ models: { models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }] } });
  let draft = { ...EMPTY, runtime: "claude" };
  const changes = [];
  function Host() {
    const [value, setValue] = r.React.useState(draft);
    draft = value;
    return r.React.createElement(QuotaRecoveryRows, { React: r.React, ui, client, draft: value, harness: "native", onChange: (quotaRecovery) => { changes.push(quotaRecovery); setValue({ ...value, quotaRecovery }); } });
  }
  await r.render(r.React.createElement(Host));
  const sw = r.container.querySelector('[role="switch"]');
  assert.equal(sw.getAttribute("aria-checked"), "true", "on by default");
  assert.doesNotMatch(r.text(), /Backup model/);
  assert.equal(client.calls.length, 0, "no model list until a backup is chosen");
  await r.click("Auto-resume after quota reset");
  assert.equal(r.container.querySelector('[role="switch"]').getAttribute("aria-checked"), "false");
  assert.deepEqual(changes.at(-1), { autoResume: false, backupRuntime: "", backupModel: "", backupProfile: "" }, "the opt-out is an explicit false");
  await r.click("Auto-resume after quota reset");
  assert.equal(r.container.querySelector('[role="switch"]').getAttribute("aria-checked"), "true");
  const options = [...r.container.querySelectorAll('select[aria-label="Backup runtime on quota hold"] option')].map((o) => o.value);
  assert.deepEqual(options, ["", "hermes", "antigravity"]);
  await r.select("Backup runtime on quota hold", "antigravity");
  assert.match(r.text(), /Backup model: default/);
  assert.deepEqual(client.calls.map((c) => [c.method, c.params.runtime]), [["models", "antigravity"]]);
  assert.deepEqual(changes.at(-1), { autoResume: true, backupRuntime: "antigravity", backupModel: "", backupProfile: "" });
  assert.doesNotMatch(r.text(), /native harness/, "no hint on the native harness");
});

test("rendered: an agent off the native harness is told recovery needs it", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const own = await renderer(t);
  await own.render(own.React.createElement(QuotaRecoveryRows, { React: own.React, ui: fakeAgentUi(own.React), client: stubClient(), draft: { ...EMPTY, runtime: "claude" }, harness: "acp", onChange() {} }));
  assert.match(own.text(), /Quota recovery runs on the native harness/);
});

test("rendered: status card shows the hold and runs Try primary now / Cancel auto-resume", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const ui = fakeAgentUi(r.React);
  const reset = Date.now() + 3_600_000;
  const status = { live: true, settings: { autoResume: true }, holds: [{ holdKey: "claude:engine", runtime: "claude", resetsAtMs: reset, nextProbeAtMs: reset + 30_000, active: true }], pendingResumes: [{ scopeKey: "c", resumeAtMs: reset + 30_000 }], failovers: [] };
  const client = stubClient({ "recovery.releaseHold": { releasedKeys: ["claude:engine"] }, "recovery.cancel": { cancelledCount: 1 } });
  let refreshed = 0;
  const recovery = { refresh: () => refreshed++ };
  const actions = recoveryActions({ client, pubkey: "p", recovery, setBusy() {}, setError() {} });
  await r.render(r.React.createElement(RecoveryStatusCard, { React: r.React, ui, status, ...actions }));
  assert.match(r.text(), /On hold · resets/);
  assert.match(r.text(), /Claude Code at its usage limit/);
  await r.click("Try primary now");
  await r.click("Cancel auto-resume");
  assert.deepEqual(client.calls.map((c) => [c.method, c.params]), [["recovery.releaseHold", { pubkey: "p", all: true }], ["recovery.cancel", { pubkey: "p", all: true }]]);
  assert.equal(refreshed, 2);
  // Compact (Identity banner): nothing while idle.
  await r.render(r.React.createElement(RecoveryStatusCard, { React: r.React, ui, status: { settings: {}, holds: [], pendingResumes: [], failovers: [] }, compact: true }));
  assert.equal(r.text(), "");
});

test("rendered: a status read again redraws only when it changed", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  let status = { live: true, settings: {}, holds: [], pendingResumes: [], failovers: [] };
  const client = stubClient({ "recovery.status": () => structuredClone(status) });
  let draws = 0;
  let recovery;
  function Host() {
    draws++;
    recovery = useRecoveryStatus(r.React, client, "p");
    return null;
  }
  await r.render(r.React.createElement(Host));
  const refresh = () => r.React.act(async () => {
    recovery.refresh();
    await new Promise((done) => setTimeout(done, 5));
  });
  await refresh(); // React may draw once more before it skips
  const before = draws;
  await refresh();
  await refresh();
  assert.equal(client.calls.length, 4);
  assert.equal(draws, before, "nothing new");
  status = { ...status, pendingResumes: [{ scopeKey: "c", resumeAtMs: Date.now() + 60_000 }] };
  await refresh();
  assert.ok(draws > before);
  assert.equal(recovery.status.pendingResumes.length, 1);
});

test("rendered: Identity (agentUi) keeps Harness/Model/Instructions + hold banner; Settings owns access, sessions and quota recovery, each saving only its own fields", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const { createType } = await import("./src/type.js");
  const r = await renderer(t);
  const h = r.React.createElement;
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: ({ value }) => h("textarea", { "aria-label": "Instructions", value, readOnly: true }),
    AgentSaveButton: ({ form, dirty }) => h("button", { type: "submit", form, "aria-label": "Save", disabled: !dirty }, "Save"),
  };
  const reset = Date.now() + 3_600_000;
  let saved;
  const answers = {
    hello: { role: "admin" },
    "settings.get": { runtime: "claude", model: "", profile: "", concurrency: 4, runner: "host", harness: "native", respondTo: "owner-only", respondToAllowlist: [], quotaRecovery: { autoResume: false, backupRuntime: "", backupModel: "", backupProfile: "" }, status: "active" },
    "instructions.get": { instructions: "be nice" },
    "recovery.status": { live: true, settings: { autoResume: false }, holds: [{ holdKey: "claude:engine", runtime: "claude", resetsAtMs: reset, nextProbeAtMs: reset + 30_000, active: true }], pendingResumes: [], failovers: [] },
    models: { models: [] },
    "hermes.profiles": { profiles: [{ name: "default", model: "" }, { name: "work", model: "" }] },
    "settings.set": (params) => ((saved = params), { status: "active" }),
  };
  const snap = { status: "ready", url: "wss://host.example", session: { role: "admin" }, epoch: 0 };
  const client = {
    calls: [],
    async call(method, params = {}) { this.calls.push({ method, params }); const a = answers[method]; return typeof a === "function" ? a(params) : a; },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = { reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) }, agents: { register() {} } };
  const { SettingsTab } = createType({ React: r.React, client, ctx, uiKit: uiKitOf(r.React), invalidateCatalog() {}, ActivityTab: () => null, hostedModels: {}, hostedSessions: {} });
  const submit = async () => {
    const form = r.container.querySelector("form");
    await r.React.act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  // Identity: who the agent is, plus the hold banner while a hold is active.
  await r.render(h(SettingsTab, { agent: { pubkey: "d".repeat(64), name: "Po" } }));
  assert.match(r.text(), /On hold · resets/, "the Identity banner while a hold is active");
  assert.match(r.text(), /Harness/);
  assert.match(r.text(), /Model: default/);
  for (const moved of [/Auto-resume after quota reset/, /Backup runtime on quota hold/, /Parallel conversations/, /Who can talk to this agent/, /Sandbox runner/])
    assert.doesNotMatch(r.text(), moved, `${moved} moved to the Settings tab`);
  await r.select("Harness", "hermes");
  await submit();
  assert.deepEqual(saved, { pubkey: "d".repeat(64), runtime: "hermes", model: "", effort: "", profile: "" }, "Identity saves only harness/model/effort/profile");

  // Settings: access, sessions, the full recovery card and its rows.
  saved = undefined;
  await r.render(h(SettingsTab, { key: "runtime", agent: { pubkey: "d".repeat(64), name: "Po" }, settingsSection: "runtime" }));
  assert.match(r.text(), /Quota recovery/);
  assert.match(r.text(), /Try primary now/);
  assert.match(r.text(), /Parallel conversations/);
  assert.match(r.text(), /Who can talk to this agent/);
  assert.doesNotMatch(r.text(), /Sandbox runner|Allow runtime schedulers/, "Advanced starts collapsed");
  assert.match(r.text(), /Runs on host · Runtime schedulers blocked/, "and names what it holds");
  await r.click("Show");
  assert.match(r.text(), /Sandbox runner/);
  assert.match(r.text(), /Allow runtime schedulers/);
  assert.doesNotMatch(r.text(), /Isolation & access/, "no read-only duplicate of the editable rows");
  assert.equal(r.container.querySelector('select[aria-label="Harness"]'), null, "Harness stays on Identity");
  await r.click("Auto-resume after quota reset");
  await r.select("Backup runtime on quota hold", "hermes");
  await r.select("Parallel conversations", "2");
  await submit();
  assert.deepEqual(saved?.quotaRecovery, { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "" });
  assert.equal(saved.concurrency, 2);
  assert.equal("respondTo" in saved || "respondToAllowlist" in saved, false, "unchanged access is not sent");
  for (const key of ["runtime", "model", "effort", "profile"]) assert.equal(key in saved, false, `Settings never sends ${key}`);
});

test("rendered: Identity offers the harness's effort levels and saves the pick; a harness without levels shows no Effort row", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const { createType } = await import("./src/type.js");
  const r = await renderer(t);
  const h = r.React.createElement;
  const agentUi = { version: 1, ...fakeAgentUi(r.React), AgentInstructions: () => null, AgentSaveButton: () => null };
  let saved;
  const efforts = { claude: [{ value: "low", name: "Low" }, { value: "high", name: "High" }], hermes: [] };
  const answers = {
    hello: { role: "admin" },
    "settings.get": { runtime: "claude", model: "", effort: "", profile: "", concurrency: 4, runner: "host", harness: "native", respondTo: "owner-only", respondToAllowlist: [], quotaRecovery: { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" }, status: "active" },
    "instructions.get": { instructions: "" },
    "recovery.status": { live: true, settings: {}, holds: [], pendingResumes: [], failovers: [] },
    models: (p) => ({ models: [], efforts: efforts[p.runtime] ?? [] }),
    "hermes.profiles": { profiles: [{ name: "default", model: "" }] },
    "settings.set": (params) => ((saved = params), { status: "active" }),
  };
  const snap = { status: "ready", url: "wss://host.example", session: { role: "admin" }, epoch: 0 };
  const client = {
    async call(method, params = {}) { const a = answers[method]; return typeof a === "function" ? a(params) : a; },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = { reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) }, agents: { register() {} } };
  const { SettingsTab } = createType({ React: r.React, client, ctx, uiKit: uiKitOf(r.React), invalidateCatalog() {}, ActivityTab: () => null, hostedModels: {}, hostedSessions: {} });
  await r.render(h(SettingsTab, { agent: { pubkey: "d".repeat(64), name: "Po" } }));
  const effortSelect = () => r.container.querySelector('select[aria-label="Effort"]');
  assert.ok(effortSelect(), "Claude lists effort levels");
  assert.deepEqual([...effortSelect().options].map((o) => o.value), ["", "low", "high"]);
  await r.select("Effort", "high");
  const form = r.container.querySelector("form");
  await r.React.act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(saved, { pubkey: "d".repeat(64), runtime: "claude", model: "", effort: "high", profile: "" });

  // A runtime change drops the level; Hermes here lists none, so the row goes away.
  await r.select("Harness", "hermes");
  assert.equal(effortSelect(), null, "no Effort row without levels");
});

test("rendered: an agent's Identity and Settings tabs ask the agent's own machine for models, Hermes profiles and hello, not the active one", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const { MACHINES_KEY, AGENT_HOSTS_KEY } = await import("./src/config.js");
  const pubkey = "e".repeat(64);
  const mem = new Map([
    [MACHINES_KEY, JSON.stringify([
      { id: "m-m1", name: "m1", url: "wss://m1.example" },
      { id: "m-omarchy", name: "omarchy", url: "wss://omarchy.example" },
    ])],
    [AGENT_HOSTS_KEY, JSON.stringify({ [pubkey]: "m-omarchy" })],
  ]);
  const prev = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  t.after(() => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  });
  const { createType } = await import("./src/type.js");
  const r = await renderer(t);
  const h = r.React.createElement;
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: () => null,
    AgentSaveButton: () => null,
  };
  const answers = {
    hello: { role: "admin" },
    "settings.get": { runtime: "hermes", model: "", profile: "", concurrency: 4, runner: "host", harness: "native", respondTo: "owner-only", respondToAllowlist: [], quotaRecovery: { autoResume: true, backupRuntime: "hermes", backupModel: "", backupProfile: "" }, status: "active" },
    "instructions.get": { instructions: "" },
    "recovery.status": { live: true, settings: {}, holds: [], pendingResumes: [], failovers: [] },
    models: { models: [] },
    "hermes.profiles": { profiles: [{ name: "default", model: "" }] },
  };
  const snap = { status: "ready", url: "wss://m1.example", machineId: "m-m1", session: { role: "admin" }, epoch: 0 };
  const client = {
    calls: [],
    async call(method, params = {}, options = {}) { this.calls.push({ method, params, machineId: options.machineId }); return answers[method]; },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = { reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) }, agents: { register() {} } };
  const { SettingsTab } = createType({ React: r.React, client, ctx, uiKit: uiKitOf(r.React), invalidateCatalog() {}, ActivityTab: () => null, hostedModels: {}, hostedSessions: {} });
  const agentless = () => client.calls.filter((c) => ["models", "hermes.profiles", "hello"].includes(c.method));

  await r.render(h(SettingsTab, { agent: { pubkey, name: "Giraffe" } }));
  assert.ok(agentless().some((c) => c.method === "hermes.profiles"), "Identity lists Hermes profiles");
  assert.ok(agentless().some((c) => c.method === "models"), "Identity lists models");
  assert.deepEqual(agentless().filter((c) => c.machineId !== "m-omarchy"), [], "Identity: every list call goes to the agent's machine");

  client.calls.length = 0;
  answers["settings.get"] = { ...answers["settings.get"], runtime: "claude" };
  await r.render(h(SettingsTab, { key: "runtime", agent: { pubkey, name: "Giraffe" }, settingsSection: "runtime" }));
  assert.ok(agentless().some((c) => c.method === "hermes.profiles"), "Settings lists the backup's Hermes profiles");
  assert.deepEqual(agentless().filter((c) => c.machineId !== "m-omarchy"), [], "Settings: every list call goes to the agent's machine");
});

test("remote.attention: the app's hosted check-ins read and save the agent's record through Buzz's Attention RPCs", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const { createType } = await import("./src/type.js");
  const r = await renderer(t);
  const attention = { "interest/x": { slug: "interest/x", value: { type: "interest", instructions: "x" }, modifiedAt: 1 } };
  const calls = [];
  const answers = { "attention.view": { enabled: true, record: { attention, skipped: {}, timers: {} } }, "attention.change": {} };
  const client = {
    async call(method, params = {}, options = {}) { calls.push({ method, params, options }); return answers[method]; },
    snapshot: () => ({ status: "ready", session: { role: "admin" } }),
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  let registered;
  const ctx = { reflect: { get: () => undefined }, agents: { register(type) { registered ??= type; } } };
  createType({ React: r.React, client, ctx, uiKit: uiKitOf(r.React), invalidateCatalog() {}, ActivityTab: () => null, hostedModels: {}, hostedSessions: {} });
  const remote = registered.remote;
  const signal = new AbortController().signal;
  const pubkey = "d".repeat(64);
  assert.deepEqual(await remote.attention.get({ pubkey, community: "wss://r", signal }), { attention, enabled: true });
  assert.equal(calls[0].method, "attention.view");
  assert.equal(calls[0].options.signal, signal);
  const change = { "interest/x": null };
  await remote.attention.set({ pubkey, community: "wss://r", attention: change, expected: attention, signal });
  assert.deepEqual(calls[1].params, { pubkey, change: { attention: change, attentionExpected: attention } });
  assert.equal(calls[1].method, "attention.change");
});
