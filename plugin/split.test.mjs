// node --test plugin/
// The plugin split: Self-hosted Agents owns the one buzz-host client and
// provides it as `buzzHostClient`; Host Sharing, Orchestrator, Viewport and
// Hive Watch consume it through a deferred inject. Lifecycle tests run the
// real plugin modules (source and generated bundles) in buzz-app's Cordis;
// render tests use buzz-app's React and jsdom (BUZZ_APP or ~/Work/buzz-app).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CLIENT_FACADE_METHODS, CLIENT_SERVICE, createClientService } from "./src/service.js";
import { SELF_HOSTED_SETUP_TARGET, createSelfHostedCard } from "./src/self-hosted-card.js";
import { parseInviteMessage } from "./src/invite.js";
import * as inviteCore from "./src/invite.js";
import { ui } from "./src/ui.js";
import * as coreSrc from "./src/index.js";
import * as coreBuilt from "./plugin.js";
import * as sharingSrc from "../plugins/sharing/src/index.js";
import * as sharingBuilt from "../plugins/sharing/plugin.js";
import { createGuestInvite, createSharingCard, sharingAccess } from "../plugins/sharing/src/server-card.js";
import * as orchestratorSrc from "../plugins/orchestrator/src/index.js";
import * as orchestratorBuilt from "../plugins/orchestrator/plugin.js";
import {
  createOrchestrator,
  orchestratorCalls,
  taskSubtitle,
  unavailableReason,
} from "../plugins/orchestrator/src/orchestrator.js";
import * as viewportSrc from "../plugins/viewport/src/index.js";
import * as viewportBuilt from "../plugins/viewport/plugin.js";
import * as hiveWatchSrc from "../plugins/hive-watch/src/index.js";
import * as hiveWatchBuilt from "../plugins/hive-watch/plugin.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const pnpmDir = path.join(app, "node_modules/.pnpm");
const cordisDir = fs.existsSync(pnpmDir)
  ? fs.readdirSync(pnpmDir).find((n) => /^@deepseek-ai\+cordis@4/.test(n))
  : undefined;
const cordisEntry = cordisDir && path.join(pnpmDir, cordisDir, "node_modules/@deepseek-ai/cordis/lib/index.js");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));

const HEX = (c) => c.repeat(64);

function installStorage(t, entries = []) {
  const mem = new Map(entries);
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  t.after(() => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  });
  return mem;
}

/** A client stub that records calls and must never be closed by consumers. */
function stubClient(answers = {}) {
  const calls = [];
  const snap = { status: "ready", url: "wss://a.example", routeType: "wss", machineId: "a", error: "", session: null, epoch: 0 };
  return {
    calls,
    closed: 0,
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params, options) : answer;
    },
    snapshot: () => snap,
    sessionFor: () => null,
    machineFor: () => undefined,
    urlForAgent: () => "",
    resolveUrlsForAgent: async () => [],
    listMachines: () => [],
    subscribe: () => () => {},
    reconnect: async () => {},
    close() {
      this.closed++;
    },
  };
}

// ---------------------------------------------------------------------------
// Service facade

test("buzzHostClient facade exposes the client API without close, closes once, and rejects after close", async () => {
  const client = stubClient({ hello: { role: "admin" } });
  const owner = createClientService(client);
  const svc = owner.service;
  assert.equal(CLIENT_SERVICE, "buzzHostClient");
  assert.deepEqual(Object.keys(svc).sort(), [...CLIENT_FACADE_METHODS].sort());
  assert.equal("close" in svc, false, "consumers cannot close the shared client");
  assert.ok(Object.isFrozen(svc));
  assert.deepEqual(await svc.call("hello", { pubkey: HEX("a") }, { machineId: "m1" }), { role: "admin" });
  assert.deepEqual(client.calls[0], { method: "hello", params: { pubkey: HEX("a") }, options: { machineId: "m1" } });
  assert.equal(svc.snapshot().machineId, "a");

  owner.close();
  owner.close();
  assert.equal(client.closed, 1, "the private client is closed exactly once");
  assert.equal(owner.closed, true);
  await assert.rejects(() => svc.call("hello"), /Self-hosted Agents is disabled/);
  await assert.rejects(() => svc.reconnect(), /Self-hosted Agents is disabled/);
  await assert.rejects(() => svc.resolveUrlsForAgent(HEX("a")), /Self-hosted Agents is disabled/);
  assert.equal(client.calls.length, 1, "no call reaches the client after close");
});

test("only Self-hosted Agents constructs a client; consumer sources and bundles never do", () => {
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  assert.match(read("plugin/src/index.js"), /createClientService\(createClient\(\)\)/);
  for (const p of [
    "plugins/sharing/src/index.js",
    "plugins/sharing/src/server-card.js",
    "plugins/orchestrator/src/index.js",
    "plugins/orchestrator/src/orchestrator.js",
    "plugins/viewport/src/index.js",
    "plugins/hive-watch/src/index.js",
  ]) {
    const src = read(p);
    assert.doesNotMatch(src, /createClient\b/, `${p} must not construct a client`);
    assert.doesNotMatch(src, /\.close\(\)/, `${p} must not close the client`);
    if (p.endsWith("/index.js")) assert.match(src, /withBuzzHostClient\(ctx,/, `${p} defers on the service`);
  }
  for (const p of ["plugins/sharing/plugin.js", "plugins/orchestrator/plugin.js", "plugins/viewport/plugin.js", "plugins/hive-watch/plugin.js"]) {
    const bundle = read(p);
    assert.doesNotMatch(bundle, /function createClient\(/, `${p} bundles no client`);
    assert.doesNotMatch(bundle, /function createMachineSocket\(/, `${p} bundles no socket pool`);
    assert.match(bundle, /"buzzHostClient"/);
  }
  const core = read("plugin/plugin.js");
  assert.equal(core.match(/function createClient\(/g)?.length, 1);
  // Host Sharing's admin calls and the old status card are gone from core.
  for (const gone of ["tokens.create", "tokens.list", "tokens.revoke", "orchestrator.set", "orchestrator.cancel", "Connection details", "StatusPill"]) {
    assert.equal(core.includes(gone), false, `core bundle must not contain ${gone}`);
  }
  // The core card is a link: no hello/list polling.
  const card = read("plugin/src/self-hosted-card.js");
  assert.doesNotMatch(card, /client|"hello"|"list"/);
});

// ---------------------------------------------------------------------------
// Module surfaces with a mock ctx (always runs)

function mockCtx({ provideTo, withService } = {}) {
  const registered = { types: [], tabs: [], cards: [], messages: [], overlays: [], pages: [], accessories: [], provided: [] };
  const cleanups = [];
  const services = {
    agents: { register: (t) => registered.types.push(t), registerTab: (t) => registered.tabs.push(t) },
    settingsCards: { register: (c) => registered.cards.push(c) },
    navigation: { open: async () => ({ status: "opened" }) },
    conversation: {
      registerMessage: (m) => registered.messages.push(m),
      registerAccessory: (a) => registered.accessories.push(a),
    },
    pages: { register: (p) => registered.pages.push(p), registerOverlay: (o) => registered.overlays.push(o) },
    panels: { resolve: () => undefined, snapshot: () => [], subscribe: () => () => {} },
  };
  const ctx = {
    react: { createElement: () => null },
    effect: (fn) => cleanups.push(fn()),
    ...services,
    provide: (name, value) => {
      registered.provided.push({ name, value });
      provideTo?.(name, value);
    },
    inject: (deps, cb) => {
      const scope = { ...services, effect: ctx.effect };
      for (const dep of deps) {
        if (dep === CLIENT_SERVICE) {
          if (!withService) return;
          scope[dep] = withService;
        }
      }
      cb(scope);
    },
  };
  return { ctx, registered, dispose: () => cleanups.splice(0).forEach((fn) => fn?.()) };
}

test("Self-hosted Agents: provides buzzHostClient, a link-only card, passive invite UI, and no Orchestrator", async () => {
  for (const mod of [coreSrc, coreBuilt]) {
    assert.deepEqual(mod.inject, ["react", "agents", "settingsCards", "navigation"]);
    const { ctx, registered, dispose } = mockCtx();
    try {
      mod.apply(ctx);
      assert.deepEqual(registered.provided.map((p) => p.name), ["buzzHostClient"]);
      const svc = registered.provided[0].value;
      assert.deepEqual(Object.keys(svc).sort(), [...CLIENT_FACADE_METHODS].sort());
      assert.equal("close" in svc, false);
      assert.deepEqual(registered.types.map((t) => t.id), ["omarchy"]);
      assert.deepEqual(registered.types[0].tabs.map((t) => t.id), ["activity", "settings"]);
      assert.deepEqual(registered.tabs.map((t) => t.id), ["catalog-sync"], "no Orchestrator tab in core");
      assert.deepEqual(registered.cards.map((c) => [c.id, c.title]), [["server", "Self-hosted Agents"]]);
      assert.deepEqual(registered.messages.map((m) => [m.id, m.title]), [["guest-invite", "Self-hosted Agents invite"]]);
      assert.deepEqual(registered.overlays.map((o) => o.id), ["guest-invite"]);
    } finally {
      dispose();
    }
    // Disabling closes the shared client: the facade now refuses calls.
    await assert.rejects(() => registered.provided[0].value.call("hello"), /Self-hosted Agents is disabled/);
  }
  // Core no longer exports the sender-side helpers.
  assert.equal("formatInviteMessage" in inviteCore, false);
  assert.equal("sendInviteDm" in inviteCore, false);
});

const CONSUMERS = [
  ["Host Sharing", sharingSrc, sharingBuilt, ["react", "settingsCards", "navigation"], (r) => r.cards.map((c) => [c.id, c.title]), [["sharing", "Host Sharing"]]],
  ["Orchestrator", orchestratorSrc, orchestratorBuilt, ["react", "agents"], (r) => r.tabs.map((t) => [t.id, t.title]), [["orchestrator", "Orchestrator"]]],
  ["Viewport", viewportSrc, viewportBuilt, ["react", "agents", "conversation", "pages", "navigation", "panels"], (r) => [...r.pages.map((p) => p.id), ...r.tabs.map((t) => t.id), ...r.accessories.map((a) => a.id)], ["desktops", "desktop", "desktop-preview"]],
  ["Hive Watch", hiveWatchSrc, hiveWatchBuilt, ["react", "agents"], (r) => r.tabs.map((t) => [t.id, t.title]), [["attention", "Attention"]]],
];

for (const [name, src, built, inject, contributions, expected] of CONSUMERS) {
  test(`${name}: no required buzzHostClient injection; contributes only once the service exists; never closes it`, () => {
    for (const mod of [src, built]) {
      assert.deepEqual(mod.inject, inject);
      assert.equal(mod.inject.includes(CLIENT_SERVICE), false, "must not be a required top-level injection");

      // Self-hosted Agents disabled: the module still applies, with no contributions.
      const off = mockCtx();
      try {
        mod.apply(off.ctx);
        assert.deepEqual(contributions(off.registered), []);
      } finally {
        off.dispose();
      }

      const client = stubClient();
      const on = mockCtx({ withService: client });
      try {
        mod.apply(on.ctx);
        assert.deepEqual(contributions(on.registered), expected);
        for (const tab of on.registered.tabs) {
          assert.equal(tab.when({ type: "omarchy" }), true);
          assert.equal(tab.when({ type: "local.buzz-host/omarchy" }), true);
          assert.equal(tab.when({ type: "claude-code" }), false);
        }
      } finally {
        on.dispose();
      }
      assert.equal(client.closed, 0, `${name} must not close the shared client`);
      assert.deepEqual(client.calls, [], `${name} makes no calls just by loading`);
    }
  });
}

// ---------------------------------------------------------------------------
// Real Cordis lifecycle (buzz-app's runtime)

test("Cordis: one provider, deferred consumers; disable tears down consumers and closes once; re-enable restores", { skip: !cordisEntry && "no buzz-app cordis" }, async (t) => {
  installStorage(t);
  const { Context, Service } = await import(pathToFileURL(cordisEntry).href);
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const live = new Map();
  const makeService = (serviceName, methods) =>
    class extends Service {
      constructor(ctx) {
        super(ctx, serviceName);
        for (const [method, keyOf] of Object.entries(methods)) {
          this[method] = function (item) {
            const key = `${serviceName}.${method}:${keyOf(item)}`;
            return this.ctx.effect(() => {
              live.set(key, item);
              return () => live.delete(key);
            });
          };
        }
      }
    };
  const id = (x) => x.id;
  const rootCtx = new Context();
  rootCtx.provide("react", { createElement: () => null });
  rootCtx.provide("navigation", { open: async () => ({ status: "opened" }) });
  rootCtx.provide("panels", { resolve: () => undefined, snapshot: () => [], subscribe: () => () => {} });
  rootCtx.plugin(makeService("agents", { register: id, registerTab: id }));
  rootCtx.plugin(makeService("settingsCards", { register: id }));
  rootCtx.plugin(makeService("conversation", { registerMessage: id, registerAccessory: id }));
  rootCtx.plugin(makeService("pages", { register: id, registerOverlay: id }));
  await tick();

  // As PluginRuntime does: each plugin runs in its own scope with its owner.
  const plugin = (name, mod) =>
    rootCtx.extend({ pluginOwner: { id: name } }).plugin({ name, inject: mod.inject, apply: (ctx) => mod.apply(ctx) });
  const consumerKeys = [
    "settingsCards.register:sharing",
    "agents.registerTab:orchestrator",
    "pages.register:desktops",
    "agents.registerTab:desktop",
    "conversation.registerAccessory:desktop-preview",
    "agents.registerTab:attention",
  ];
  const coreKeys = [
    "agents.register:omarchy",
    "agents.registerTab:catalog-sync",
    "settingsCards.register:server",
    "conversation.registerMessage:guest-invite",
    "pages.registerOverlay:guest-invite",
  ];

  for (const [core, sharing, orchestrator, viewport, hiveWatch] of [
    [coreSrc, sharingSrc, orchestratorSrc, viewportSrc, hiveWatchSrc],
    [coreBuilt, sharingBuilt, orchestratorBuilt, viewportBuilt, hiveWatchBuilt],
  ]) {
    live.clear();
    // Consumers first: they load and stay active without the provider.
    const consumers = [
      plugin("local.buzz-host.sharing", sharing),
      plugin("local.buzz-host.orchestrator", orchestrator),
      plugin("local.buzz-host.viewport", viewport),
      plugin("local.buzz-host.hive-watch", hiveWatch),
    ];
    await tick();
    assert.deepEqual([...live.keys()], [], "no consumer contributions without Self-hosted Agents");
    for (const fiber of consumers) assert.equal(fiber.state, 2, "consumer stays active (not failed or waiting)");

    // Passive invite acceptance needs only the core plugin (Host Sharing may be off).
    let provider = plugin("local.buzz-host", core);
    await tick();
    for (const key of [...coreKeys, ...consumerKeys]) assert.ok(live.has(key), `missing ${key}`);
    const first = rootCtx.get(CLIENT_SERVICE);
    assert.ok(first && !("close" in first));
    const invite = live.get("conversation.registerMessage:guest-invite");
    assert.equal(invite.matches({ content: `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url: "wss://h.example", token: `bhg_${"1".repeat(32)}` })}\n\`\`\`` }), true);

    // Disable Self-hosted Agents: every contribution goes, consumers stay loaded, client is closed.
    provider.dispose();
    await tick();
    assert.deepEqual([...live.keys()], []);
    for (const fiber of consumers) assert.equal(fiber.state, 2);
    assert.equal(rootCtx.get(CLIENT_SERVICE), undefined);
    await assert.rejects(() => first.call("hello"), /Self-hosted Agents is disabled/);

    // Re-enable: one fresh service, all contributions back.
    provider = plugin("local.buzz-host", core);
    await tick();
    for (const key of [...coreKeys, ...consumerKeys]) assert.ok(live.has(key), `missing ${key} after re-enable`);
    const second = rootCtx.get(CLIENT_SERVICE);
    assert.ok(second && second !== first);

    // Disabling a consumer removes only its own contributions.
    consumers[0].dispose();
    await tick();
    assert.equal(live.has("settingsCards.register:sharing"), false);
    assert.ok(live.has("agents.registerTab:orchestrator"));
    assert.ok(live.has("conversation.registerMessage:guest-invite"), "invites still accepted with Host Sharing off");

    provider.dispose();
    for (const fiber of consumers.slice(1)) fiber.dispose();
    await tick();
    assert.deepEqual([...live.keys()], []);
  }
});

// ---------------------------------------------------------------------------
// Orchestrator routing (real client, two machines)

test("Orchestrator calls route by the worker's pubkey to its own machine (omarchy → m1 shape)", async (t) => {
  const { createClient } = await import("./src/client.js");
  const { MACHINES_KEY, AGENT_HOSTS_KEY, ACTIVE_MACHINE_KEY } = await import("./src/config.js");
  installStorage(t);
  const prevWs = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = prevWs;
  });
  const sent = [];
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      this.url = url;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method !== "auth") sent.push({ url: this.url, method: msg.method, params: msg.params });
      const result =
        msg.method === "orchestrator.tasks"
          ? { enabled: true, tasks: [{ taskId: "t1", status: "running" }, { taskId: "t2", status: "done" }, { taskId: "t3", status: "queued" }] }
          : msg.method === "orchestrator.set"
            ? { enabled: msg.params.enabled }
            : { ok: true, role: "admin" };
      this.onmessage?.({ data: JSON.stringify({ id: msg.id, result }) });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  globalThis.WebSocket = MockWebSocket;
  const omarchyAgent = HEX("1");
  const m1Agent = HEX("2");
  localStorage.setItem(
    MACHINES_KEY,
    JSON.stringify([
      { id: "omarchy", name: "omarchy", url: "wss://one.example:8447", token: "bha_1", routes: [{ type: "wss", url: "wss://one.example:8447" }] },
      { id: "m1", name: "m1", url: "wss://two.example:8447", token: "bha_2", routes: [{ type: "wss", url: "wss://two.example:8447" }] },
    ]),
  );
  localStorage.setItem(ACTIVE_MACHINE_KEY, "omarchy");
  localStorage.setItem(AGENT_HOSTS_KEY, JSON.stringify({ [omarchyAgent]: "omarchy", [m1Agent]: "m1" }));

  const owner = createClientService(createClient());
  try {
    const worker = orchestratorCalls(owner.service, m1Agent);
    const info = await worker.tasks();
    await worker.set(true);
    await worker.stopAll(info.tasks);
    await orchestratorCalls(owner.service, omarchyAgent).tasks();
    assert.deepEqual(
      sent.map((s) => [s.url, s.method, s.params.taskId ?? s.params.enabled ?? null]),
      [
        ["wss://two.example:8447", "orchestrator.tasks", null],
        ["wss://two.example:8447", "orchestrator.set", true],
        ["wss://two.example:8447", "orchestrator.cancel", "t1"],
        ["wss://two.example:8447", "orchestrator.cancel", "t3"],
        ["wss://one.example:8447", "orchestrator.tasks", null],
      ],
      "a worker on m1 is reached on m1 even though omarchy is the active machine; finished tasks are not cancelled",
    );
    for (const s of sent) assert.ok(s.params.pubkey, "every Orchestrator call carries the agent pubkey");
  } finally {
    owner.close();
  }

  assert.equal(unavailableReason({ serverInfo: { role: "guest" }, settings: { runner: "host" } }), "Orchestrator is available only to this machine's admin.");
  assert.match(unavailableReason({ serverInfo: { role: "admin" }, settings: { runner: "docker" }, name: "Po" }), /Po runs in a sandbox/);
  assert.equal(unavailableReason({ serverInfo: { role: "admin" }, settings: { runner: "host" } }), "");
  assert.equal(taskSubtitle({ status: "failed", runtime: "codex", model: "", error: "boom" }), "failed · codex · boom");
});

// ---------------------------------------------------------------------------
// Host Sharing helpers

test("Host Sharing: admin-only access, token create + DM send, and copy-link fallback when the DM fails", async () => {
  assert.equal(sharingAccess({ configured: false, hello: { role: "admin" } }), "unconfigured");
  assert.equal(sharingAccess({ configured: true }), "unknown");
  assert.equal(sharingAccess({ configured: true, hello: { role: "guest" } }), "guest");
  assert.equal(sharingAccess({ configured: true, hello: {} }), "guest", "a missing role never grants admin controls");
  assert.equal(sharingAccess({ configured: true, hello: { role: "admin" } }), "admin");

  const friend = HEX("c");
  const token = `bhg_${"7".repeat(48)}`;
  const client = stubClient({ "tokens.create": (p) => ({ token, inviteUrl: `wss://g.example/_buzz-host#token=${token}`, record: { label: p.label } }) });

  // Link only: no DM.
  const linkOnly = await createGuestInvite({ client, label: "Alex", limits: { maxAgents: "3", allowSandboxDesktop: false } });
  assert.equal(linkOnly.created.token, token);
  assert.deepEqual(client.calls[0].params, { label: "Alex", maxAgents: 3, maxConcurrency: 2, allowHostDesktop: false, allowSandboxDesktop: false });

  // DM delivered: the payload is the v1 fence the core plugin parses.
  const dms = [];
  const session = {
    directMessages: { open: async (keys) => (dms.push(["open", keys]), "dm-1") },
    messages: { send: (ch, text) => (dms.push(["send", ch, text]), "evt-1") },
  };
  const sent = await createGuestInvite({
    client,
    session,
    label: "Alex",
    recipient: { pubkey: friend, name: "Alex" },
    publicGuestUrl: "wss://g.example/_buzz-host",
  });
  assert.equal(sent.dmSentTo, "Alex");
  assert.equal(client.calls[1].params.ownerPubkey, friend);
  assert.deepEqual(parseInviteMessage(dms[1][2]), { v: 1, url: "wss://g.example/_buzz-host", token, host: "g.example", label: "Alex", ownerPubkey: friend });

  // DM fails: the created invite is kept, with the copy-link fallback message.
  const failing = {
    directMessages: { open: async () => { throw new Error("relay offline"); } },
    messages: { send: () => "x" },
  };
  const fallback = await createGuestInvite({ client, session: failing, label: "Alex", recipient: { pubkey: friend, name: "Alex" }, publicGuestUrl: "wss://g.example/_buzz-host" });
  assert.equal(fallback.created.token, token);
  assert.equal(fallback.dmSentTo, undefined);
  assert.match(fallback.dmError, /invite was created, but sending it failed \(relay offline\)\. Copy the link below/);

  // No relay session at all also falls back instead of hiding the secret.
  const noSession = await createGuestInvite({ client, label: "Alex", recipient: { pubkey: friend, name: "Alex" }, publicGuestUrl: "wss://g.example/_buzz-host" });
  assert.equal(noSession.created.token, token);
  assert.match(noSession.dmError, /Direct messages are unavailable/);
});

// ---------------------------------------------------------------------------
// Rendered cards (buzz-app React + jsdom)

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
    await new Promise((r) => setTimeout(r, 0));
  });
  return {
    React,
    container,
    async render(element) {
      await act(async () => reactRoot.render(element));
      await flush();
    },
    flush,
    text: () => container.textContent,
    buttons: () => [...container.querySelectorAll("button")].map((b) => b.textContent),
    async click(label) {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
      assert.ok(button, `no button ${label}; have ${JSON.stringify([...container.querySelectorAll("button")].map((b) => b.textContent))}`);
      await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
      await flush();
    },
  };
}

test("rendered: Self-hosted Agents card is a single link to Agent setup", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const opened = [];
  const Card = createSelfHostedCard({ React: r.React, uiKit: ui(r.React), navigation: { open: async (target) => opened.push(target) } });
  await r.render(r.React.createElement(Card));
  assert.deepEqual(r.buttons(), ["Manage machines"]);
  assert.doesNotMatch(r.text(), /Online|Offline|Shared access|Invite/);
  await r.click("Manage machines");
  assert.deepEqual(opened, [SELF_HOSTED_SETUP_TARGET]);
  assert.deepEqual(SELF_HOSTED_SETUP_TARGET, { version: 1, kind: "settings", section: "agents", provider: "local.buzz-host/omarchy" });
});

test("rendered: Host Sharing shows token controls to admins only, lists/revokes guest invites, and links to setup when unconfigured", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const storage = installStorage(t);
  const r = await renderer(t);
  const uiKit = ui(r.React);
  const opened = [];
  const navigation = { open: async (target) => opened.push(target) };

  // Unconfigured: no calls, link to Self-hosted setup.
  const none = stubClient();
  await r.render(r.React.createElement(createSharingCard({ React: r.React, client: none, uiKit, navigation })));
  assert.match(r.text(), /No machine connected/);
  assert.deepEqual(none.calls, []);
  await r.click("Open Self-hosted setup");
  assert.deepEqual(opened, [SELF_HOSTED_SETUP_TARGET]);

  storage.set("local.buzz-host.url", "wss://host.example");

  // Guest: no admin controls and no token calls.
  const guest = stubClient({ hello: { role: "guest", host: "host.example", label: "Alex" } });
  await r.render(r.React.createElement(createSharingCard({ React: r.React, client: guest, uiKit, navigation })));
  assert.match(r.text(), /as a guest \(Alex\)\. Only the machine's admin can invite people\./);
  assert.equal(r.buttons().includes("+ Invite"), false);
  assert.deepEqual(guest.calls.map((c) => c.method), ["hello"]);

  // Admin: token list (admin connection tokens hidden), revoke, invite composer.
  const tokens = [
    { id: "adm", role: "admin", label: "Laptop", maxAgents: 0 },
    { id: "g1", role: "guest", label: "Sam", agentCount: 1, maxAgents: 2 },
    { id: "g2", role: "guest", label: "Old", agentCount: 0, maxAgents: 2, revokedAt: 1 },
  ];
  const admin = stubClient({
    hello: { role: "admin", host: "host.example", publicGuestUrl: "wss://g.example/_buzz-host" },
    "tokens.list": () => ({ tokens }),
    "tokens.revoke": ({ id }) => ({ id }),
  });
  await r.render(r.React.createElement(createSharingCard({ React: r.React, client: admin, uiKit, navigation })));
  assert.match(r.text(), /Shared access/);
  assert.match(r.text(), /Sam1\/2 agents · Sandboxed · In use/);
  assert.doesNotMatch(r.text(), /Laptop/);
  assert.ok(r.buttons().includes("+ Invite"));
  assert.ok(r.buttons().includes("Show revoked invites (1)"));
  await r.click("Revoke Sam");
  assert.deepEqual(admin.calls.filter((c) => c.method === "tokens.revoke").map((c) => c.params), [{ id: "g1" }]);
  await r.click("+ Invite");
  assert.match(r.text(), /Limits & permissions/);
  assert.ok(r.buttons().includes("Create link"), "without relay DMs the composer offers a shareable link");
  assert.equal(admin.closed + guest.closed + none.closed, 0);
});

test("rendered: Orchestrator tab shows the per-agent switch (off by default), live task cancel, and the sandbox gate", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const uiKit = ui(r.React);
  const pubkey = HEX("2");
  let enabled = false;
  const client = stubClient({
    hello: { role: "admin" },
    "settings.get": { runner: "host" },
    "orchestrator.tasks": () => ({ enabled, tasks: [{ taskId: "t1", label: "Fix tests", status: "running", runtime: "codex" }] }),
    "orchestrator.set": (p) => ((enabled = p.enabled), { enabled }),
    "orchestrator.cancel": () => ({ ok: true }),
  });
  const { OrchestratorTab } = createOrchestrator({ React: r.React, client, uiKit, agentUi: () => undefined });
  await r.render(r.React.createElement(OrchestratorTab, { agent: { pubkey, name: "Po" } }));
  const sw = r.container.querySelector('[role="switch"]');
  assert.equal(sw.getAttribute("aria-checked"), "false");
  assert.match(r.text(), /Off: Po has no orchestration tools/);
  assert.match(r.text(), /Fix testsrunning · codex/);
  await r.click("Orchestrator for Po");
  assert.equal(r.container.querySelector('[role="switch"]').getAttribute("aria-checked"), "true");
  await r.click("Cancel");
  assert.deepEqual(
    client.calls.filter((c) => c.method.startsWith("orchestrator.") && c.method !== "orchestrator.tasks").map((c) => [c.method, c.params]),
    [
      ["orchestrator.set", { pubkey, enabled: true }],
      ["orchestrator.cancel", { pubkey, taskId: "t1" }],
    ],
  );

  const sandboxed = stubClient({ hello: { role: "admin" }, "settings.get": { runner: "docker" } });
  const gated = createOrchestrator({ React: r.React, client: sandboxed, uiKit, agentUi: () => undefined });
  await r.render(r.React.createElement(gated.OrchestratorTab, { agent: { pubkey, name: "Box" } }));
  assert.match(r.text(), /Orchestrator runs only for agents on the host runner; Box runs in a sandbox\./);
  assert.equal(sandboxed.calls.some((c) => c.method.startsWith("orchestrator.")), false);
});
