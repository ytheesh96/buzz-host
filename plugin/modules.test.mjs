// node --test plugin/
// Direct unit tests for modular plugin/src/* modules, split plugins, and bundle sync verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONCURRENCY,
  DEFAULT_URL,
  EMPTY,
  applyGuestConstraints,
  applyRespondToChange,
  applyRunnerChange,
  asConfig,
  formatAllowlistText,
  accessOptions,
  accessPatch,
  isSelfHostedAgent,
  parseAllowlistText,
  parseInviteInput,
  ACTIVE_MACHINE_KEY,
  MACHINES_CHANGED_EVENT,
  MACHINES_KEY,
  TOKEN_KEY,
  URL_KEY,
  activeMachine,
  storedToken,
  storedUrl,
} from "./src/config.js";
import { groupByProvider, modelChoices, profileOptions, providerOf } from "./src/ui.js";
import { buildTurns, parseFrame, promptRequest } from "./src/activity.js";
import { createDesktop, previewKeys } from "./src/desktop.js";
import { attentionTabFactory } from "./src/attention.js";
import {
  INVITE_STATE_KEY,
  acceptInvite,
  extractHost,
  getInviteDecision,
  isAlreadyConfigured,
  isInviteForViewer,
  isOneToOneDm,
  parseInviteMessage,
  setInviteDecision,
  subscribeInviteDecisions,
} from "./src/invite.js";
import { formatInviteMessage, sendInviteDm } from "./src/invite-send.js";
import * as remoteAgentsSrc from "./src/index.js";
import * as remoteAgentsBuilt from "./plugin.js";
import * as sharingSrc from "../plugins/sharing/src/index.js";
import * as sharingBuilt from "../plugins/sharing/plugin.js";
import * as orchestratorSrc from "../plugins/orchestrator/src/index.js";
import * as orchestratorBuilt from "../plugins/orchestrator/plugin.js";
import * as viewportSrc from "../plugins/viewport/src/index.js";
import * as viewportBuilt from "../plugins/viewport/plugin.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasRolldown = fs.existsSync(path.join(app, "node_modules/.pnpm"));

/** Apply a consumer plugin with Self-hosted Agents' `buzzHostClient` service available. */
function applyWithSharedClient(mod, ctx) {
  const buzzHostClient = Object.freeze({
    call: async () => ({}),
    snapshot: () => ({ status: "idle", url: "", machineId: "default", epoch: 0, session: null }),
    sessionFor: () => null,
    machineFor: () => undefined,
    urlForAgent: () => "",
    resolveUrlsForAgent: async () => [],
    listMachines: () => [],
    subscribe: () => () => {},
    reconnect: async () => {},
  });
  mod.apply({ ...ctx, inject: (deps, cb) => cb({ ...ctx, buzzHostClient }) });
}

test("config helpers normalize drafts, recognize self-hosted agents, and fall back to default URL", () => {
  assert.deepEqual(asConfig(undefined), EMPTY);
  assert.deepEqual(asConfig({ runtime: "hermes", profile: "work" }), {
    ...EMPTY,
    runtime: "hermes",
    profile: "work",
    concurrency: DEFAULT_CONCURRENCY,
  });
  assert.equal(storedUrl(), DEFAULT_URL);

  assert.equal(isSelfHostedAgent({ type: "omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "local.buzz-host/omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "remote/omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "codex" }), false);
  assert.equal(isSelfHostedAgent({ type: "claude-code" }), false);
  assert.equal(isSelfHostedAgent(undefined), false);
  assert.equal(isSelfHostedAgent(null), false);

  // Runner and respondTo are independent: sharing keeps the host runner, and
  // moving to the host keeps whom the agent answers.
  const shared = applyRespondToChange({ ...EMPTY, runtime: "hermes", profile: "work" }, "anyone");
  assert.equal(shared.runner, "host");
  assert.equal(shared.profile, "work");
  assert.equal(shared.respondTo, "anyone");
  const listed = applyRespondToChange({ ...EMPTY, respondTo: "allowlist", respondToAllowlist: ["a".repeat(64)] }, "owner-only");
  assert.deepEqual(listed.respondToAllowlist, []);

  const sandboxed = applyRunnerChange(shared, "docker");
  assert.equal(sandboxed.runner, "docker");
  assert.equal(sandboxed.profile, "", "host Hermes profiles do not apply in the sandbox");
  assert.equal(sandboxed.respondTo, "anyone");
  const backToHost = applyRunnerChange(sandboxed, "host");
  assert.equal(backToHost.runner, "host");
  assert.equal(backToHost.respondTo, "anyone");
  assert.equal(asConfig({ respondTo: "anyone" }).runner, "host");

  const pk1 = "a".repeat(64);
  const pk2 = "b".repeat(64);
  assert.deepEqual(parseAllowlistText(`${pk1.toUpperCase()}, ${pk2}\n${pk1}`), [pk1, pk2]);
  assert.equal(formatAllowlistText([pk1, pk2]), `${pk1}\n${pk2}`);
  assert.equal(storedToken(), "");

  // 1-paste invite URL parsing
  assert.deepEqual(parseInviteInput("wss://buzz.example.ts.net:8447"), {
    url: "wss://buzz.example.ts.net:8447",
    token: undefined,
  });
  assert.deepEqual(parseInviteInput("wss://buzz.example.ts.net/_buzz-host#token=bhg_abc123"), {
    url: "wss://buzz.example.ts.net/_buzz-host",
    token: "bhg_abc123",
  });
  assert.deepEqual(parseInviteInput("wss://example.com/_buzz-host#foo=bar"), {
    url: "wss://example.com/_buzz-host#foo=bar",
    token: undefined,
  });
  // Admin pairing URL (bha_) for a token-only host behind any wss:// tunnel.
  const adminToken = `bha_${"c".repeat(48)}`;
  assert.deepEqual(parseInviteInput(`wss://my-host.share.zrok.io/#token=${adminToken}`), {
    url: "wss://my-host.share.zrok.io/",
    token: adminToken,
  });

  // Guest UI constraints enforce docker runner, runtime allowlist, and concurrency cap
  const guestInfo = {
    role: "guest",
    limits: { maxAgents: 2, maxConcurrency: 2, allowedRuntimes: ["hermes", "claude"] },
  };
  const constrained = applyGuestConstraints(
    { ...EMPTY, runtime: "codex", model: "o3", profile: "work", concurrency: 8, runner: "host", respondTo: "anyone" },
    guestInfo,
  );
  assert.equal(constrained.runner, "docker");
  assert.equal(constrained.profile, "");
  assert.equal(constrained.runtime, "hermes");
  assert.equal(constrained.model, "");
  assert.equal(constrained.concurrency, 2);
  assert.equal(constrained.respondTo, "anyone");

  // Trusted guest (allowHostDesktop) may use the host runner, shared or not
  const trustedGuestInfo = {
    role: "guest",
    limits: { maxAgents: 2, maxConcurrency: 2, allowedRuntimes: ["hermes", "claude"], allowHostDesktop: true },
  };
  const trustedOwnerOnly = applyGuestConstraints(
    { ...EMPTY, runtime: "claude", profile: "work", concurrency: 4, runner: "host", respondTo: "owner-only" },
    trustedGuestInfo,
  );
  assert.equal(trustedOwnerOnly.runner, "host");
  assert.equal(trustedOwnerOnly.profile, "");
  assert.equal(trustedOwnerOnly.concurrency, 2);

  const trustedShared = applyGuestConstraints(
    { ...EMPTY, runtime: "claude", concurrency: 2, runner: "host", respondTo: "anyone" },
    trustedGuestInfo,
  );
  assert.equal(trustedShared.runner, "host");
  assert.equal(trustedShared.respondTo, "anyone");

  // Admin draft is unchanged by applyGuestConstraints
  const adminDraft = { ...EMPTY, runtime: "codex", runner: "host", concurrency: 8 };
  assert.deepEqual(applyGuestConstraints(adminDraft, { role: "admin" }), adminDraft);
});

test("ui helpers parse Hermes providers, group models, and build profile options", () => {
  assert.equal(providerOf("nous:anthropic/claude-opus"), "nous");
  assert.equal(providerOf("custom:local:llama"), "custom:local");
  assert.equal(providerOf("opus"), undefined);

  const hermesModels = [
    { id: "nous:claude", name: "Nous · Claude" },
    { id: "go:flash", name: "OpenCode Go · Flash" },
    { id: "go:pro", name: "OpenCode Go · Pro" },
  ];
  const groups = groupByProvider(hermesModels);
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.models.length]),
    [
      ["nous", "Nous", 1],
      ["go", "OpenCode Go", 2],
    ],
  );
  const grouped = modelChoices(hermesModels);
  assert.equal(grouped.byFamily, true);
  assert.equal(grouped.models.length, 3);

  const flat = modelChoices([
    { id: "default", name: "Default" },
    { id: "opus", name: "Opus" },
  ]);
  assert.deepEqual(flat, { byFamily: false, models: [{ id: "opus", label: "Opus" }] });

  const opts = profileOptions(
    [
      { name: "default", model: "go:flash" },
      { name: "work", model: "nous:opus" },
    ],
    "missing",
  );
  assert.deepEqual(opts, [
    { value: "", label: "Default profile", description: "go:flash" },
    { value: "work", label: "work", description: "nous:opus" },
    { value: "missing", label: "missing", description: "Not on the server" },
  ]);
});

test("activity helpers parse observer frames and rebuild turns", () => {
  assert.equal(parseFrame({ plaintext: "not json" }), undefined);
  assert.equal(
    promptRequest("Content: first\nTags: []\nContent: second line\nTags: []"),
    "second line",
  );

  const agent = "a".repeat(64);
  const turns = buildTurns(
    [
      {
        agent,
        createdAt: 1000,
        plaintext: JSON.stringify({
          kind: "acp_write",
          turnId: "t1",
          channelId: "ch1",
          timestamp: "2026-11-22T10:00:00Z",
          payload: { id: 1, method: "session/prompt", params: { prompt: [{ text: "Content: hello\nTags: []" }] } },
        }),
      },
      {
        agent,
        createdAt: 1001,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: {
            method: "session/update",
            params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read file", status: "completed", kind: "read" } },
          },
        }),
      },
      {
        agent,
        createdAt: 1002,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: {
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi!" } } },
          },
        }),
      },
      {
        agent,
        createdAt: 1003,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: { id: 1, result: { stopReason: "end_turn" } },
        }),
      },
      {
        agent: "b".repeat(64),
        createdAt: 1004,
        plaintext: JSON.stringify({ kind: "turn_completed", turnId: "other", channelId: "ch1" }),
      },
    ],
    agent,
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, "hello");
  assert.equal(turns[0].reply, "hi!");
  assert.equal(turns[0].outcome, "end_turn");
  assert.equal(turns[0].tools.get("c1").title, "Read file");
});

test("desktop previewKeys picks latest turn per desktop agent for the triggering message", () => {
  const agents = new Set(["ag1"]);
  const snap = {
    turns: [
      { agent: "ag1", channelId: "c1", turnId: "t1", state: "done", timestamp: 10, triggeringEventIds: ["m1"] },
      { agent: "ag1", channelId: "c1", turnId: "t2", state: "working", timestamp: 20, triggeringEventIds: ["m1"], threadRootId: "r1" },
      { agent: "ag2", channelId: "c1", turnId: "t3", state: "working", timestamp: 30, triggeringEventIds: ["m1"] },
    ],
  };
  assert.equal(previewKeys(snap, "c1", "m1", agents), "ag1 t2 live r1");
  assert.equal(previewKeys(snap, "c1", "m2", agents), "");
});

test("attentionTabFactory takes only Buzz's version-1 attentionTab provider", () => {
  const factory = { version: 1, create: () => () => null };
  assert.equal(attentionTabFactory({ reflect: { get: (name) => (name === "attentionTab" ? factory : undefined) } }), factory);
  assert.equal(attentionTabFactory({ reflect: { get: () => ({ version: 2, create: () => null }) } }), undefined);
  assert.equal(attentionTabFactory({ reflect: { get: () => undefined } }), undefined);
  assert.equal(attentionTabFactory({}), undefined);
  assert.equal(
    attentionTabFactory({
      reflect: {
        get: () => {
          throw new Error("no such service");
        },
      },
    }),
    undefined,
  );
});

test("Self-hosted Agents: src and bundled plugin.js expose the same API surface", () => {
  assert.deepEqual(remoteAgentsBuilt.inject, remoteAgentsSrc.inject);
  assert.deepEqual(remoteAgentsBuilt.inject, ["react", "agents", "settingsCards", "navigation"]);
  assert.equal(typeof remoteAgentsBuilt.apply, "function");
  assert.equal(typeof remoteAgentsBuilt.catalogKey, "function");
  assert.equal(typeof remoteAgentsBuilt.catalogParams, "function");
  assert.equal(typeof remoteAgentsBuilt.composerModels, "function");

  for (const mod of [sharingSrc, sharingBuilt]) {
    // Host Sharing is retired: it loads and contributes nothing.
    assert.deepEqual(mod.inject, []);
    assert.equal(mod.apply({}), undefined);
  }
  assert.deepEqual(Object.keys(orchestratorBuilt).sort(), Object.keys(orchestratorSrc).sort());
  assert.deepEqual(Object.keys(sharingBuilt).sort(), Object.keys(sharingSrc).sort());

  for (const mod of [remoteAgentsSrc, remoteAgentsBuilt]) {
    const cleanups = [];
    const registered = { types: [], tabs: [], cards: [], messages: [], overlays: [], provided: [] };
    try {
      mod.apply({
        react: { createElement: () => null },
        effect: (fn) => cleanups.push(fn()),
        provide: (name, value) => registered.provided.push({ name, value }),
        agents: {
          register: (t) => registered.types.push(t),
          registerTab: (t) => registered.tabs.push(t),
        },
        settingsCards: { register: (c) => registered.cards.push(c) },
        navigation: { open: async () => ({ status: "opened" }) },
        inject: (deps, cb) => {
          if (deps.includes("conversation")) {
            cb({ conversation: { registerMessage: (m) => registered.messages.push(m) } });
          }
          if (deps.includes("pages")) {
            cb({ pages: { registerOverlay: (o) => registered.overlays.push(o) } });
          }
        },
      });
      assert.deepEqual(registered.types.map((t) => t.id), ["omarchy"]);
      assert.equal(registered.types[0].title, "Self-hosted");
      assert.deepEqual(registered.types[0].tabs.map((t) => t.id), ["activity", "settings"]);
      assert.equal(typeof registered.types[0].shareAccess?.read, "function");
      assert.deepEqual(registered.tabs.map((t) => t.id), ["catalog-sync", "attention"]);
      // Buzz's own Attention tab, only for self-hosted agents and only where
      // Buzz's Attention plugin offers it (patch 0005); this ctx has none.
      const attentionTab = registered.tabs[1];
      assert.equal(attentionTab.title, "Attention");
      assert.equal(attentionTab.when({ type: "omarchy" }), false);
      // Machines live on Buzz's Machines page; the type carries the sharing adapter.
      assert.deepEqual(registered.cards, []);
      assert.equal(typeof registered.types[0].machineSharing?.read, "function");
      assert.deepEqual(registered.provided.map((p) => p.name), ["buzzHostClient"]);
      assert.deepEqual(registered.messages.map((m) => m.id), ["guest-invite"]);
      assert.deepEqual(registered.overlays.map((o) => o.id), ["guest-invite"]);
    } finally {
      for (const fn of cleanups) fn?.();
    }
  }
});

test("DM guest invite helpers format, parse, validate, persist decisions, send DM, and roll back failed accept", async (t) => {
  const storage = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  t.after(() => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const owner = "a".repeat(64);
  const sender = "b".repeat(64);
  const token = `bhg_${"1".repeat(48)}`;
  const url = "wss://host.example/_buzz-host";

  // DM guest invites stay strictly bhg_: an admin token is never formatted
  // into, or accepted from, a guest invite message.
  const adminSecret = `bha_${"1".repeat(48)}`;
  assert.throws(() => formatInviteMessage({ url, token: adminSecret }), /valid access token/);
  assert.equal(
    parseInviteMessage(`\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token: adminSecret })}\n\`\`\``),
    null,
  );

  assert.equal(extractHost(url), "host.example");
  assert.equal(extractHost("http://insecure.example"), "");

  const msg = formatInviteMessage({ url: `${url}/#token=ignored`, token, label: "Alex", ownerPubkey: owner.toUpperCase() });
  assert.ok(msg.includes("```buzz-host-invite"));
  const parsed = parseInviteMessage(msg);
  assert.deepEqual(parsed, {
    v: 1,
    url,
    token,
    host: "host.example",
    label: "Alex",
    ownerPubkey: owner,
  });

  // Reject malformed, non-wss, bad token, wrong version, or invalid ownerPubkey
  assert.equal(parseInviteMessage("ordinary message"), null);
  assert.equal(parseInviteMessage("```buzz-host-invite\nnot-json\n```"), null);
  assert.equal(parseInviteMessage(`\`\`\`buzz-host-invite\n${JSON.stringify({ v: 2, url, token })}\n\`\`\``), null);
  assert.equal(
    parseInviteMessage(`\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url: "ws://host.example", token })}\n\`\`\``),
    null,
  );
  assert.equal(
    parseInviteMessage(`\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token: "bad" })}\n\`\`\``),
    null,
  );
  assert.equal(
    parseInviteMessage(`\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token, ownerPubkey: "short" })}\n\`\`\``),
    null,
  );

  // 1:1 DM gate & viewer matching
  assert.equal(isOneToOneDm({ channelType: "dm", participants: [sender] }), true);
  assert.equal(isOneToOneDm({ channelType: "dm", participants: [sender, "c".repeat(64)] }), false);
  assert.equal(isOneToOneDm({ channelType: "dm", archived: true, participants: [sender] }), false);
  assert.equal(isOneToOneDm({ channelType: "stream", participants: [sender] }), false);

  assert.equal(isInviteForViewer(parsed, owner, sender), true);
  assert.equal(isInviteForViewer(parsed, sender, sender), false);
  assert.equal(isInviteForViewer(parsed, "c".repeat(64), sender), false);
  const unbound = parseInviteMessage(formatInviteMessage({ url, token }));
  assert.equal(isInviteForViewer(unbound, "c".repeat(64), sender), true);

  const saved = (u, t) => [{ id: "other", url: "wss://mine.example", token: "", routes: [] }, { id: "m", url: u, token: t, routes: [{ type: "wss", url: u }] }];
  assert.equal(isAlreadyConfigured(parsed, saved(`${url}/`, token)), true, "any saved machine, not just the one in use");
  assert.equal(isAlreadyConfigured(parsed, saved(url, `bhg_${"2".repeat(48)}`)), false);

  // Decision persistence + listener
  let ticks = 0;
  const unsub = subscribeInviteDecisions(() => {
    ticks++;
  });
  assert.equal(getInviteDecision("m1"), undefined);
  setInviteDecision("m1", "declined");
  assert.equal(getInviteDecision("m1"), "declined");
  assert.equal(ticks, 1);
  assert.ok(storage.has(INVITE_STATE_KEY));
  unsub();

  // sendInviteDm opens 1:1 DM, sends message, and awaits delivery
  const sent = [];
  const dmRes = await sendInviteDm(
    {
      directMessages: {
        open: async (keys) => {
          sent.push(["open", keys]);
          return "dm-123";
        },
        delivered: async (id, ch) => {
          sent.push(["delivered", id, ch]);
        },
      },
      messages: {
        send: (ch, text) => {
          sent.push(["send", ch, text]);
          return "evt-999";
        },
      },
    },
    owner,
    msg,
  );
  assert.deepEqual(dmRes, { channelId: "dm-123", eventId: "evt-999" });
  assert.deepEqual(sent, [
    ["open", [owner]],
    ["send", "dm-123", msg],
    ["delivered", "evt-999", "dm-123"],
  ]);

  // ---- acceptInvite ----
  const read = () => JSON.parse(storage.get(MACHINES_KEY));
  const tried = [];
  const okClient = {
    tryMachine: async (m) => {
      tried.push([m.url, m.token]);
      return { role: "guest", label: "Alex", host: "box", machineId: "uuid-1", platform: "linux" };
    },
    reconnect: async (id) => tried.push(["reconnect", id]),
  };
  const failClient = { ...okClient, tryMachine: async () => { throw new Error("Invalid guest token"); } };
  const events = [];
  globalThis.window = { dispatchEvent: (e) => events.push(e.type) };
  try {
    // The user's own machine, saved and in use; Buzz keeps fields this plugin doesn't know.
    const own = { id: "m_own", name: "Mine", url: "wss://mine.example", token: `bha_${"7".repeat(48)}`, routes: [{ type: "wss", url: "wss://mine.example" }, { type: "ssh", target: "me@box", remotePort: 1, localPort: 2 }], source: "manual", lastSeen: 5 };
    const second = { ...own, id: "m_two", name: "Two", url: "wss://two.example", routes: [{ type: "wss", url: "wss://two.example" }] };
    const reset = () => {
      storage.clear();
      storage.set(MACHINES_KEY, JSON.stringify([own, second]));
      storage.set(ACTIVE_MACHINE_KEY, "m_two");
      storage.set(URL_KEY, second.url);
      storage.set(TOKEN_KEY, second.token);
      events.length = tried.length = 0;
    };
    reset();
    const before = [...storage];
    await assert.rejects(() => acceptInvite(failClient, parsed, "m3"), /Invalid guest token/);
    assert.deepEqual([...storage], before, "a failed accept leaves no trace");
    assert.deepEqual(events, []);
    assert.equal(getInviteDecision("m3"), undefined);

    const accepted = await acceptInvite(okClient, parsed, "m2");
    assert.equal(accepted.hello.label, "Alex");
    assert.deepEqual(tried, [[url, token]], "verified against the invited machine");
    const [a, b, added, ...rest] = read();
    assert.deepEqual([a, b, rest], [own, second, []], "the other machines are untouched");
    assert.match(added.id, /^m_/);
    assert.deepEqual({ ...added, id: "" }, { id: "", name: "Host", url, token, routes: [{ type: "wss", url }], source: "manual", role: "guest", machineId: "uuid-1", host: "box", platform: "linux" });
    assert.equal(activeMachine().id, "m_two");
    assert.deepEqual([storedUrl(), storedToken()], [second.url, second.token], "the legacy keys still name the machine in use");
    assert.deepEqual(events, [MACHINES_CHANGED_EVENT], "Buzz's store is told");
    assert.equal(getInviteDecision("m2"), "accepted");
    assert.equal(isAlreadyConfigured(parsed), true);

    // Reconnect: the same machine, not a second copy.
    await acceptInvite(okClient, parsed, "m2");
    assert.equal(read().length, 3);
    assert.deepEqual(tried.at(-1), ["reconnect", added.id]);

    // A newer invite to the same machine replaces the old guest access.
    const renewed = { ...parsed, token: `bhg_${"3".repeat(48)}` };
    await acceptInvite(okClient, renewed, "m4");
    assert.deepEqual(read().map((m) => [m.id, m.token]), [[own.id, own.token], [second.id, second.token], [added.id, renewed.token]]);

    // …but never the user's own access to a machine at that address.
    reset();
    await acceptInvite(okClient, { ...parsed, url: own.url }, "m5");
    assert.deepEqual(read().slice(0, 2), [own, second]);
    assert.equal(read().length, 3);

    // A first machine, with nothing saved; and one saved before Buzz had a registry.
    storage.clear();
    await acceptInvite(okClient, parsed, "m6");
    assert.deepEqual(read().map((m) => m.url), [url]);
    assert.deepEqual([storedUrl(), storedToken()], [url, token]);
    storage.clear();
    storage.set(URL_KEY, "wss://old-box.example");
    await acceptInvite(okClient, parsed, "m7");
    assert.deepEqual(read().map((m) => [m.id === "default", m.name, m.url]), [[true, "Old Box", "wss://old-box.example"], [false, "Host", url]]);
    assert.equal(storedUrl(), "wss://old-box.example");
  } finally {
    delete globalThis.window;
  }
});

test("Settings access: a save of anything else leaves Share access's people alone", () => {
  const people = ["a".repeat(64), "b".repeat(64)];
  const loaded = { respondTo: "allowlist", respondToAllowlist: people };
  assert.deepEqual(accessPatch({ ...loaded, concurrency: 8 }, loaded), {}, "nothing to send");
  assert.deepEqual(accessPatch({ respondTo: "owner-agents" }, { respondTo: "owner-agents" }), {}, "Me and my agents too");
  assert.deepEqual(accessPatch({ respondTo: "owner-agents", respondToAllowlist: people }, loaded), { respondTo: "owner-agents", respondToAllowlist: [] });
  const values = (...args) => accessOptions(...args).map((o) => o.value);
  assert.deepEqual(values([], "owner-only"), ["owner-only", "owner-agents", "anyone"], "people are picked in Share access");
  assert.deepEqual(values(people, "owner-only"), ["owner-only", "owner-agents", "allowlist", "anyone"], "saved people can be picked again");
  assert.equal(accessOptions(people).find((o) => o.value === "allowlist").label, "2 people you added");
  assert.ok(values([], "allowlist").includes("allowlist"), "what is saved always shows");
});

// A React stand-in that renders a component once and returns its element tree.
function shimReact() {
  return {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useMemo: (make) => make(),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    // One value per context, set by the test.
    createContext: (value) => ({ Provider: "Provider", value }),
    useContext: (context) => context.value,
  };
}
const paneContent = (aside) => {
  // The pane is wrapped in the "inside the popup" provider.
  assert.equal(aside.content.type, "Provider");
  assert.equal(aside.content.props.value, true);
  return aside.content.props.children[0];
};

function findElement(node, match) {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (match(node)) return node;
  for (const value of Object.values(node.props ?? {})) {
    const found = findElement(value, match);
    if (found) return found;
  }
  return undefined;
}

test("desktop popup: the side pane posts into the turn's own scope, or the owner's DM", (t) => {
  const pk = "a".repeat(64);
  const viewer = "b".repeat(64);
  const stub = { setAttribute() {}, style: {}, addEventListener() {}, remove() {} };
  const hadDocument = "document" in globalThis;
  globalThis.document ??= { createElement: () => ({ ...stub }) };
  t.after(() => {
    if (!hadDocument) delete globalThis.document;
  });
  const React = shimReact();
  const Chat = () => null;
  const ReviewViewer = () => null;
  const session = {
    viewer,
    channels: {
      list: () => ({
        channels: [
          // A DM's participants are its other members.
          { id: "group", channelType: "dm", participants: [pk, "c".repeat(64)] },
          { id: "dm", name: "Agent", channelType: "dm", participants: [pk] },
        ],
      }),
    },
  };
  const desktop = createDesktop({
    React,
    client: { call: async () => ({}) },
    ctx: {
      effect: () => {},
      conversation: { ui: { Chat, ReviewViewer } },
      reflect: { get: (name) => (name === "relay" ? { snapshot: () => ({ session, scope: "s" }) } : undefined) },
    },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  const render = () => {
    const popup = desktop.DesktopPopupHost();
    return popup && popup.type(popup.props);
  };
  desktop.setOverlayHost();
  assert.equal(desktop.DesktopPopupHost(), null);

  // From a turn in a thread: the pane is that thread, with Stop.
  desktop.openDesktop(pk.toUpperCase(), { turn: { channelId: "chan", threadRootId: "root" } });
  let shown = render();
  assert.equal(shown.type, ReviewViewer);
  const chat = paneContent(shown.props.aside);
  assert.deepEqual([chat.type, chat.props.channelId, chat.props.threadRootId], [Chat, "chan", "root"]);
  assert.ok(findElement(shown.props.actions, (n) => n.props?.["aria-label"] === "Stop the agent's turn"));

  // From a Solo chat's top-level turn: the pane posts at the top level.
  desktop.openDesktop(pk, { turn: { channelId: "solo", threadRootId: "" } });
  shown = render();
  assert.equal(paneContent(shown.props.aside).props.channelId, "solo");
  assert.equal(paneContent(shown.props.aside).props.threadRootId, undefined);

  // From the Desktop tab: no turn, so the owner's one-to-one DM and no Stop.
  desktop.openDesktop(pk);
  shown = render();
  assert.equal(paneContent(shown.props.aside).props.channelId, "dm");
  assert.equal(paneContent(shown.props.aside).props.threadRootId, undefined);
  assert.equal(findElement(shown.props.actions, (n) => n.props?.["aria-label"] === "Stop the agent's turn"), undefined);

  desktop.closeDesktop();
  assert.equal(desktop.DesktopPopupHost(), null);

  // Opens in the app's popup, never monitor-wide requestFullscreen.
  const desktopSrc = fs.readFileSync(path.join(here, "src/desktop.js"), "utf8");
  assert.equal(/requestFullscreen|exitFullscreen|fullscreenchange/.test(desktopSrc), false);
});

test("desktop: card dot, Open desktop action, old links and the preview inside the popup", async (t) => {
  const pk = "a".repeat(64);
  const other = "c".repeat(64);
  const React = shimReact();
  let calls = 0;
  const desktop = createDesktop({
    React,
    client: {
      call: async (method) => {
        assert.equal(method, "list");
        calls++;
        return {
          agents: [
            { pubkey: pk.toUpperCase(), name: "Desk", desktop: true, desktopRunning: true, desktopLease: { holder: "agent" } },
            { pubkey: other, name: "Idle", desktop: true, desktopRunning: false },
            { pubkey: "d".repeat(64), name: "None", desktop: false },
          ],
        };
      },
    },
    ctx: { effect: () => {} },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  // Before the list arrives nothing applies; subscribing loads it.
  assert.equal(desktop.hasDesktop({ pubkey: pk }), false);
  let changed = 0;
  const unsubscribe = desktop.subscribeDesktopAgents(() => changed++);
  await new Promise((r) => setImmediate(r));
  unsubscribe();
  assert.deepEqual([calls, changed], [1, 1]);
  assert.equal(desktop.hasDesktop({ pubkey: pk }), true);
  assert.equal(desktop.hasDesktop({ pubkey: other }), true);
  assert.equal(desktop.hasDesktop({ pubkey: "d".repeat(64) }), false);

  // The dot shows only while the desktop runs.
  const dot = desktop.DesktopStatusDot({ agent: { pubkey: pk } });
  assert.equal(dot.props["data-buzz-host-desktop-dot"], "live");
  assert.equal(dot.props["aria-label"], "Its desktop is running");
  assert.equal(desktop.DesktopStatusDot({ agent: { pubkey: other } }), null);

  // Inside the popup's own side pane the preview draws nothing.
  const contexts = [];
  const R = { ...React, createContext: (value) => contexts[contexts.push({ Provider: "Provider", value }) - 1] };
  const inPane = createDesktop({
    React: R,
    client: { call: async () => ({ agents: [] }) },
    ctx: { effect: () => {} },
    uiKit: { h: R.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  const props = { session: {}, channelId: "c", message: { id: "m" } };
  assert.notEqual(inPane.DesktopPreview(props), null);
  contexts[0].value = true;
  assert.equal(inPane.DesktopPreview(props), null);

  // An old Viewport link opens the popup for its agent and goes back.
  for (const [params, opens] of [
    [{ pubkey: pk.toUpperCase(), take: "1" }, { pubkey: pk, take: true }],
    [{}, null],
  ]) {
    const effects = [];
    const R = { ...React, useEffect: (fn) => effects.push(fn) };
    let backs = 0;
    const d = createDesktop({
      React: R,
      client: { call: async () => ({ agents: [] }) },
      ctx: { effect: () => {}, navigation: { back: () => backs++ } },
      uiKit: { h: R.createElement, Note: () => null },
      Btn: () => null,
      Icon: () => null,
    });
    d.setOverlayHost();
    d.ForwardPage({ navigation: { entryId: "e", target: { kind: "page", route: { version: 1, params } } } });
    for (const fn of effects) fn();
    const shown = d.DesktopPopupHost();
    assert.deepEqual(shown && { pubkey: shown.props.pubkey, take: shown.props.take }, opens);
    assert.equal(backs, 1);
  }
});

test("Viewport: src and bundled plugin.js expose the same API surface", () => {
  assert.deepEqual(viewportBuilt.inject, viewportSrc.inject);
  assert.deepEqual(viewportBuilt.inject, ["react", "agents", "conversation", "pages", "navigation"]);
  assert.equal(typeof viewportBuilt.apply, "function");
  assert.equal(typeof viewportBuilt.previewKeys, "function");

  for (const [bundled, cardHooks] of [[true, true], [true, false], [false, true]]) {
    for (const mod of [viewportSrc, viewportBuilt]) {
      const cleanups = [];
      const registered = { tabs: [], accessories: [], pages: [], overlays: [], actions: [], statuses: [] };
      try {
        applyWithSharedClient(mod, {
          react: { createElement: () => null },
          pluginOwner: { id: "local.buzz-host.viewport" },
          effect: (fn) => cleanups.push(fn()),
          navigation: { back() {} },
          agents: {
            registerTab: (t) => registered.tabs.push(t),
            ...(cardHooks && {
              registerAction: (a) => registered.actions.push(a),
              registerCardStatus: (c) => registered.statuses.push(c),
            }),
          },
          conversation: {
            registerAccessory: (a) => registered.accessories.push(a),
          },
          pages: {
            register: (p) => registered.pages.push(p),
            registerOverlay: (o) => {
              if (!bundled) throw new Error("App overlays are available only to bundled plugins");
              registered.overlays.push(o);
            },
          },
        });
        // No Viewport page: only a hidden page under its old id that forwards
        // old links to the popup.
        assert.deepEqual(
          registered.pages.map((p) => [p.id, p.hidden, p.primary, p.placement]),
          [["desktops", true, undefined, undefined]],
        );
        const route = registered.pages[0].route;
        assert.equal(route.version, 1);
        assert.equal(route.validate({ pubkey: "A".repeat(64), take: true }), true);
        assert.equal(route.validate({}), true);
        assert.equal(route.validate({ take: true }), false);
        assert.equal(route.validate({ pubkey: "nope" }), false);
        assert.equal(route.validate({ pubkey: "a".repeat(64), other: 1 }), false);
        assert.deepEqual(registered.overlays.map((o) => o.id), bundled ? ["desktop-popup"] : []);

        // The card action needs the overlay to draw the popup; the dot doesn't.
        assert.deepEqual(registered.actions.map((a) => [a.id, a.label]), bundled && cardHooks ? [["open-desktop", "Open desktop"]] : []);
        if (registered.actions[0]) {
          assert.equal(registered.actions[0].appliesTo({ pubkey: "f".repeat(64) }), false);
          assert.equal(typeof registered.actions[0].subscribe, "function");
        }
        assert.deepEqual(registered.statuses.map((c) => c.id), cardHooks ? ["desktop-live"] : []);

        assert.deepEqual(registered.tabs.map((t) => t.id), ["desktop"]);
        assert.equal(registered.tabs[0].title, "Desktop");
        assert.equal(registered.tabs[0].when({ type: "omarchy" }), true);
        assert.equal(registered.tabs[0].when({ type: "local.buzz-host/omarchy" }), true);
        assert.equal(registered.tabs[0].when({ type: "claude-code" }), false);

        assert.deepEqual(registered.accessories.map((a) => a.id), ["desktop-preview"]);
        assert.equal(registered.accessories[0].title, "Agent desktop preview");
        assert.equal(registered.accessories[0].placement, "response");
      } finally {
        for (const fn of cleanups) fn?.();
      }
    }
  }
});

test("Self-hosted Agents: Attention tab follows Buzz's attentionTab provider", () => {
  for (const mod of [remoteAgentsSrc, remoteAgentsBuilt]) {
    const cleanups = [];
    const tabs = [];
    let provider = { version: 1, create: () => () => null };
    try {
      mod.apply({
        react: { createElement: () => null },
        effect: (fn) => cleanups.push(fn()),
        provide: () => {},
        reflect: { get: (name) => (name === "attentionTab" ? provider : undefined) },
        agents: { register: () => {}, registerTab: (t) => tabs.push(t) },
        settingsCards: { register: () => {} },
        navigation: { open: async () => ({ status: "opened" }) },
      });
      const tab = tabs.find((t) => t.id === "attention");
      assert.ok(tab, "registers the Attention tab");
      assert.equal(tab.title, "Attention");
      assert.equal(tab.when({ type: "omarchy" }), true);
      assert.equal(tab.when({ type: "local.buzz-host/omarchy" }), true);
      assert.equal(tab.when({ type: "claude-code" }), false);
      // Buzz's Attention plugin turned off (or stock Buzz): no tab.
      provider = undefined;
      assert.equal(tab.when({ type: "omarchy" }), false);
    } finally {
      for (const fn of cleanups) fn?.();
    }
  }
});

test("all plugin bundles match their sources via plugin/build.mjs --check", { skip: !hasRolldown && "no buzz-app rolldown" }, () => {
  execFileSync(process.execPath, [path.join(here, "build.mjs"), "--check", app], { stdio: "pipe" });
});

test("public build emits Self-hosted Agents, Host Sharing, Orchestrator and Viewport only, private-free and self-contained", { skip: !hasRolldown && "no buzz-app rolldown" }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-public-plugins-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  execFileSync(process.execPath, [path.join(here, "build.mjs"), "--public", "--out-public", tmp, app], { stdio: "pipe" });
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["orchestrator", "remote-agents", "sharing", "viewport"]);
  const local = {
    "remote-agents": path.join(here, "plugin.js"),
    sharing: path.join(here, "..", "plugins", "sharing", "plugin.js"),
    orchestrator: path.join(here, "..", "plugins", "orchestrator", "plugin.js"),
    viewport: path.join(here, "..", "plugins", "viewport", "plugin.js"),
  };
  for (const dir of Object.keys(local)) {
    const bundle = fs.readFileSync(path.join(tmp, dir, "plugin.js"), "utf8");
    // Host Sharing is retired and empty; the others are full bundles.
    assert.ok(bundle.length > (dir === "sharing" ? 100 : 1000), `${dir} bundle should be non-empty`);
    assert.ok(!/\.ts\.net/i.test(bundle), `${dir} public bundle must not contain private tailnet hostname`);
    assert.doesNotMatch(bundle, /\bfrom\s*["']\.?\.\//, `${dir} public bundle must not keep relative imports`);
    if (bundle.includes("DEFAULT_URL")) {
      assert.ok(bundle.includes('const DEFAULT_URL = ""'), `${dir} public bundle should scrub DEFAULT_URL to empty string`);
    }
    // Parity: the public bundle is the local bundle under a different banner.
    const body = (code) => code.replace(/^(\/\/[^\n]*\n)+/, "");
    assert.equal(body(bundle), body(fs.readFileSync(local[dir], "utf8")), `${dir} public bundle matches the local bundle`);
  }
});

test("manifests: stable IDs, display names, categories and tags for every split plugin", () => {
  const read = (p) => JSON.parse(fs.readFileSync(path.join(here, "..", p), "utf8"));
  const expected = [
    ["plugin/manifest.json", "local.buzz-host", "Self-hosted Agents", "agents", ["self-hosted", "remote"]],
    ["plugins/sharing/manifest.json", "local.buzz-host.sharing", "Host Sharing", "agent-tools", ["sharing", "guests", "self-hosted"]],
    ["plugins/orchestrator/manifest.json", "local.buzz-host.orchestrator", "Orchestrator", "agent-tools", ["orchestration", "workers", "self-hosted"]],
    ["plugins/viewport/manifest.json", "local.buzz-host.viewport", "Viewport", "agent-tools", ["desktop", "vnc", "self-hosted"]],
  ];
  for (const [file, id, name, category, tags] of expected) {
    const m = read(file);
    assert.equal(m.id, id, file);
    assert.equal(m.name, name, file);
    assert.equal(m.apiVersion, 1, file);
    assert.equal(m.updates?.defaultEnabled, true, file);
    assert.equal(m.discovery?.category, category, file);
    assert.deepEqual(m.discovery?.tags, tags, file);
    const dir = path.dirname(path.join(here, "..", file));
    assert.ok(fs.statSync(path.join(dir, "icon.png")).size > 1000, `${file} has an icon`);
    const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
    assert.ok(readme.startsWith(`# ${name}\n`), `${file} README heading`);
    assert.doesNotMatch(readme, /Remote Agents/, `${file} README uses the new name`);
  }
  const sync = fs.readFileSync(path.join(here, "..", "tools", "sync-public-plugin.sh"), "utf8");
  for (const folder of ["remote-agents|plugin|", "sharing|plugins/sharing|", "orchestrator|plugins/orchestrator|", "viewport|plugins/viewport|"]) {
    assert.ok(sync.includes(`"${folder}`), `sync covers ${folder}`);
  }
});

test("multi-machine client routes RPCs by machineId and agent pubkey, and fans out allMachines list", async () => {
  const { createClient } = await import("./src/client.js");
  const { MACHINES_KEY, AGENT_HOSTS_KEY } = await import("./src/config.js");

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  const prevWs = globalThis.WebSocket;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const callsByUrl = new Map();
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      this.url = url;
      if (!callsByUrl.has(url)) callsByUrl.set(url, []);
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      callsByUrl.get(this.url).push(msg);
      if (msg.method === "auth") {
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { role: "admin" } }) });
      } else if (msg.method === "list") {
        const agents = this.url.includes("linux")
          ? [{ pubkey: "11".repeat(32), name: "LinuxBot", desktop: true }]
          : [{ pubkey: "22".repeat(32), name: "MacBot", desktop: false }];
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { agents } }) });
      } else if (msg.method === "settings.get") {
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { hostUrl: this.url } }) });
      } else if (msg.method === "provision") {
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { pubkey: "33".repeat(32) } }) });
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  globalThis.WebSocket = MockWebSocket;

  try {
    localStorage.setItem(
      MACHINES_KEY,
      JSON.stringify([
        {
          id: "linux-1",
          name: "Omarchy",
          url: "wss://linux.example.org:8447",
          token: "bha_linux",
          platform: "linux",
          capabilities: { desktop: true },
          routes: [{ type: "wss", url: "wss://linux.example.org:8447" }],
        },
        {
          id: "mac-1",
          name: "Mac Mini",
          url: "wss://mac.example.org/_buzz-host",
          token: "bha_mac",
          platform: "darwin",
          capabilities: { desktop: false },
          routes: [{ type: "wss", url: "wss://mac.example.org/_buzz-host" }],
        },
      ]),
    );

    const client = createClient();
    try {
      // Fan-out list populates agent-host mapping and tags desktopSupported per machine.
      const combined = await client.call("list", {}, { allMachines: true });
      assert.equal(combined.agents.length, 2);
      const linuxAgent = combined.agents.find((a) => a.name === "LinuxBot");
      const macAgent = combined.agents.find((a) => a.name === "MacBot");
      assert.equal(linuxAgent.desktopSupported, true);
      assert.equal(macAgent.desktopSupported, false);
      assert.equal(client.urlForAgent(macAgent.pubkey), "wss://mac.example.org/_buzz-host");
      assert.equal(client.urlForAgent(linuxAgent.pubkey), "wss://linux.example.org:8447");

      // Per-agent RPC automatically routes to the owning machine's WebSocket.
      const macSettings = await client.call("settings.get", { pubkey: macAgent.pubkey });
      assert.equal(macSettings.hostUrl, "wss://mac.example.org/_buzz-host");
      const linuxSettings = await client.call("settings.get", { pubkey: linuxAgent.pubkey });
      assert.equal(linuxSettings.hostUrl, "wss://linux.example.org:8447");

      // Explicit machineId on provision records the new agent's owning machine.
      const provisioned = await client.call("provision", { name: "NewMac" }, { machineId: "mac-1" });
      assert.equal(provisioned.pubkey, "33".repeat(32));
      const hostMap = JSON.parse(localStorage.getItem(AGENT_HOSTS_KEY));
      assert.equal(hostMap["33".repeat(32)], "mac-1");
    } finally {
      client.close();
    }
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.WebSocket = prevWs;
  }
});

test("Iroh -> WSS multi-route resolution and fallback for RPC and Viewport VNC", async () => {
  const { createClient } = await import("./src/client.js");
  const { MACHINES_KEY, AGENT_HOSTS_KEY, resolveMachineWsCandidates } = await import("./src/config.js");

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  const prevWs = globalThis.WebSocket;
  const prevTunnel = globalThis.__BUZZ_IROH_TUNNEL__;
  const prevTauri = globalThis.__TAURI_INTERNALS__;

  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  try {
    const dualMachine = {
      id: "m-dual",
      name: "Dual Machine",
      url: "wss://dual.example.org/_buzz-host",
      token: "bha_secret",
      routes: [
        { type: "iroh", nodeId: "node-1", endpointAddr: "ZW5kcG9pbnQx" },
        { type: "wss", url: "wss://dual.example.org/_buzz-host" },
      ],
    };
    const tokenlessMachine = {
      ...dualMachine,
      id: "m-tailnet",
      token: "",
    };

    // 1. No Tauri bridge -> wss only
    delete globalThis.__BUZZ_IROH_TUNNEL__;
    delete globalThis.__TAURI_INTERNALS__;
    assert.deepEqual(await resolveMachineWsCandidates(dualMachine), [
      { routeType: "wss", url: "wss://dual.example.org/_buzz-host" },
    ]);

    // 2. __BUZZ_IROH_TUNNEL__.resolveUrl used when token present; skipped when tokenless
    const bridgeCalls = [];
    globalThis.__BUZZ_IROH_TUNNEL__ = {
      async resolveUrl(machine, wsPath) {
        bridgeCalls.push([machine.id, wsPath ?? null]);
        return `ws://127.0.0.1:41234/t/sec/${machine.id}${wsPath ?? ""}`;
      },
    };
    assert.deepEqual(await resolveMachineWsCandidates(dualMachine), [
      { routeType: "iroh", url: "ws://127.0.0.1:41234/t/sec/m-dual" },
      { routeType: "wss", url: "wss://dual.example.org/_buzz-host" },
    ]);
    assert.deepEqual(
      await resolveMachineWsCandidates(dualMachine, { path: "/desktop?ticket=tok123" }),
      [
        { routeType: "iroh", url: "ws://127.0.0.1:41234/t/sec/m-dual/desktop?ticket=tok123" },
        { routeType: "wss", url: "wss://dual.example.org/_buzz-host/desktop?ticket=tok123" },
      ],
    );
    assert.deepEqual(await resolveMachineWsCandidates(tokenlessMachine), [
      { routeType: "wss", url: "wss://dual.example.org/_buzz-host" },
    ]);
    assert.deepEqual(bridgeCalls, [
      ["m-dual", null],
      ["m-dual", "/desktop?ticket=tok123"],
    ]);

    // 3. __TAURI_INTERNALS__.invoke fallback when __BUZZ_IROH_TUNNEL__ is absent
    delete globalThis.__BUZZ_IROH_TUNNEL__;
    const tauriCalls = [];
    globalThis.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        tauriCalls.push([cmd, args]);
        return `ws://127.0.0.1:45678/t/tok/${args.machineId}${args.path ?? ""}`;
      },
    };
    assert.deepEqual(
      await resolveMachineWsCandidates(dualMachine, { path: "/desktop?ticket=abc" }),
      [
        { routeType: "iroh", url: "ws://127.0.0.1:45678/t/tok/m-dual/desktop?ticket=abc" },
        { routeType: "wss", url: "wss://dual.example.org/_buzz-host/desktop?ticket=abc" },
      ],
    );
    assert.deepEqual(tauriCalls, [
      [
        "iroh_tunnel_endpoint",
        { machineId: "m-dual", endpointAddr: "ZW5kcG9pbnQx", path: "/desktop?ticket=abc" },
      ],
    ]);

    // 4. Client tries Iroh first; falls back to WSS on connect failure AND on auth failure
    localStorage.setItem(MACHINES_KEY, JSON.stringify([dualMachine]));
    localStorage.setItem(AGENT_HOSTS_KEY, JSON.stringify({ ["aa".repeat(32)]: "m-dual" }));

    let mode = "iroh-ok";
    const dialed = [];
    class FallbackMockWs {
      static OPEN = 1;
      readyState = 1;
      constructor(url) {
        this.url = url;
        dialed.push(url);
        queueMicrotask(() => {
          if (mode === "iroh-connect-fail" && url.startsWith("ws://127.0.0.1")) {
            this.readyState = 3;
            this.onclose?.();
            return;
          }
          this.onopen?.();
        });
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.method === "auth") {
          if (mode === "iroh-auth-fail" && this.url.startsWith("ws://127.0.0.1")) {
            this.onmessage?.({ data: JSON.stringify({ id: msg.id, error: "token rejected" }) });
          } else {
            this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { role: "admin" } }) });
          }
          return;
        }
        if (msg.method === "hello") {
          this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { role: "admin", via: this.url } }) });
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    globalThis.WebSocket = FallbackMockWs;

    // 4a. Iroh succeeds directly
    {
      dialed.length = 0;
      mode = "iroh-ok";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "ws://127.0.0.1:45678/t/tok/m-dual");
        assert.equal(client.snapshot().routeType, "iroh");
        assert.deepEqual(dialed, ["ws://127.0.0.1:45678/t/tok/m-dual"]);
        // Viewport VNC candidate resolution via client.resolveUrlsForAgent
        const vncUrls = await client.resolveUrlsForAgent("aa".repeat(32), "/desktop?ticket=t1");
        assert.deepEqual(vncUrls, [
          { routeType: "iroh", url: "ws://127.0.0.1:45678/t/tok/m-dual/desktop?ticket=t1" },
          { routeType: "wss", url: "wss://dual.example.org/_buzz-host/desktop?ticket=t1" },
        ]);
      } finally {
        client.close();
      }
    }

    // 4b. Iroh connect failure falls back to WSS
    {
      dialed.length = 0;
      mode = "iroh-connect-fail";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "wss://dual.example.org/_buzz-host");
        assert.equal(client.snapshot().routeType, "wss");
        assert.deepEqual(dialed, [
          "ws://127.0.0.1:45678/t/tok/m-dual",
          "wss://dual.example.org/_buzz-host",
        ]);
      } finally {
        client.close();
      }
    }

    // 4c. Iroh auth failure falls back to WSS
    {
      dialed.length = 0;
      mode = "iroh-auth-fail";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "wss://dual.example.org/_buzz-host");
        assert.equal(client.snapshot().routeType, "wss");
        assert.deepEqual(dialed, [
          "ws://127.0.0.1:45678/t/tok/m-dual",
          "wss://dual.example.org/_buzz-host",
        ]);
      } finally {
        client.close();
      }
    }
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.WebSocket = prevWs;
    if (prevTunnel === undefined) delete globalThis.__BUZZ_IROH_TUNNEL__;
    else globalThis.__BUZZ_IROH_TUNNEL__ = prevTunnel;
    if (prevTauri === undefined) delete globalThis.__TAURI_INTERNALS__;
    else globalThis.__TAURI_INTERNALS__ = prevTauri;
  }
});
