// node --test plugin/
// The "Share access" view (Agents page → Shared tab): whom a self-hosted agent answers (buzz-host respondTo).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { HOST_NOTE, KIND_MEMBERSHIP, createShareAccess, profilesFrom, rosterMembers, shareParams, shareSummary } from "./src/share.js";

const app = process.env.BUZZ_APP ?? path.join(os.homedir(), "Work/buzz-app");
const hasReact = fs.existsSync(path.join(app, "node_modules/react-dom")) && fs.existsSync(path.join(app, "node_modules/jsdom"));

const RELAY = "f".repeat(64);
const OWNER = "a".repeat(64);
const AGENT = "e".repeat(64);
const ALEX = "1".repeat(64);
const BEA = "2".repeat(64);
const CY = "3".repeat(64);

const roster = (tags, created_at = 10, pubkey = RELAY) => ({ kind: KIND_MEMBERSHIP, pubkey, created_at, tags, content: "" });
const profile = (pubkey, content, created_at = 1) => ({ kind: 0, pubkey, created_at, content: JSON.stringify(content), tags: [] });

test("rosterMembers reads the newest relay-signed member list", () => {
  const members = rosterMembers(
    [
      roster([["member", ALEX, "member"]], 5),
      roster([["member", OWNER, "owner"], ["member", ALEX, "admin"], ["member", BEA], ["member", "nope"], ["p", CY], ["member", ALEX, "member"]], 9),
      roster([["member", CY, "member"]], 50, "9".repeat(64)), // not signed by the relay
    ],
    RELAY,
  );
  assert.deepEqual(members, [
    { pubkey: OWNER, role: "owner" },
    { pubkey: ALEX, role: "admin" },
    { pubkey: BEA, role: "member" },
  ]);
  assert.deepEqual(rosterMembers([], RELAY), []);
});

test("profilesFrom keeps the newest profile's name and an http(s) picture", () => {
  const p = profilesFrom([
    profile(ALEX, { name: "alex", display_name: "Alex A", picture: "https://x.example/a.png" }, 5),
    profile(ALEX, { name: "old" }, 1),
    profile(BEA, { name: "bea", picture: "javascript:alert(1)" }),
    { kind: 0, pubkey: CY, created_at: 1, content: "{not json" },
  ]);
  assert.deepEqual(p.get(ALEX), { name: "Alex A", picture: "https://x.example/a.png" });
  assert.deepEqual(p.get(BEA), { name: "bea", picture: "" });
  assert.equal(p.has(CY), false);
});

test("shareSummary and shareParams", () => {
  const names = new Map([[ALEX, { name: "Alex" }], [BEA, { name: "Bea" }]]);
  assert.equal(shareSummary("owner-only"), "Only you");
  assert.equal(shareSummary("anyone"), "Everyone in this community");
  assert.equal(shareSummary("allowlist", []), "Only you");
  assert.equal(shareSummary("allowlist", [ALEX], names), "You and Alex");
  assert.equal(shareSummary("allowlist", [ALEX, BEA], names), "You and Alex and Bea");
  assert.equal(shareSummary("allowlist", [ALEX, BEA, CY, OWNER], names), "You, Alex, Bea and 2 more");

  assert.deepEqual(shareParams(AGENT, "anyone", [ALEX]), { pubkey: AGENT, respondTo: "anyone", respondToAllowlist: [] });
  assert.deepEqual(shareParams(AGENT, "allowlist", [ALEX, ALEX.toUpperCase(), OWNER, AGENT, "bad"], { owner: OWNER, agent: AGENT }), {
    pubkey: AGENT,
    respondTo: "allowlist",
    respondToAllowlist: [ALEX],
  });
  // Nobody picked: owner-only.
  assert.deepEqual(shareParams(AGENT, "allowlist", [OWNER], { owner: OWNER, agent: AGENT }), {
    pubkey: AGENT,
    respondTo: "owner-only",
    respondToAllowlist: [],
  });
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
    await new Promise((r) => setTimeout(r, 0));
  });
  const fire = async (el, type) => {
    await act(async () => el.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true })));
    await flush();
  };
  return {
    React,
    container,
    async render(element) {
      await act(async () => reactRoot.render(element));
      await flush();
      await flush();
    },
    text: () => container.textContent,
    async click(label) {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
      assert.ok(button, `no button ${label}`);
      await fire(button, "click");
    },
    async choose(labelText) {
      const label = [...container.querySelectorAll("label")].find((l) => l.textContent.startsWith(labelText));
      assert.ok(label, `no option ${labelText}`);
      await fire(label.querySelector("input"), "click");
    },
    button: (label) => [...container.querySelectorAll("button")].find((b) => b.textContent === label),
  };
}

function fakes({ settings }) {
  const calls = [];
  const client = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "settings.get") return settings;
      if (method === "settings.set") return { status: "active" };
      throw new Error(`unexpected ${method}`);
    },
  };
  const session = {
    relayAuthor: RELAY,
    async read(filters) {
      if (filters[0].kinds[0] === KIND_MEMBERSHIP)
        return [roster([["member", OWNER, "owner"], ["member", ALEX, "member"], ["member", BEA, "admin"], ["member", AGENT, "member"]])];
      return [profile(ALEX, { name: "Alex", picture: "https://x.example/a.png" }), profile(BEA, { name: "Bea" })];
    },
  };
  const relay = { snapshot: () => ({ status: "ready", viewer: OWNER, session }), subscribe: () => () => {} };
  return { client, relay, calls };
}

test("rendered: Share access picks specific people from the member list and saves respondTo", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const f = fakes({ settings: { respondTo: "owner-only", respondToAllowlist: [], runner: "host" } });
  const { ShareAccess } = createShareAccess({ React: r.React, client: f.client, relay: f.relay });
  await r.render(r.React.createElement(ShareAccess, { agent: { pubkey: AGENT, owner: OWNER } }));

  assert.match(r.text(), /Shared withOnly you/);
  assert.match(r.text(), new RegExp(HOST_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "host agents carry the note");
  assert.equal(r.button("Save access").disabled, true, "nothing changed yet");

  await r.choose("Specific people");
  // The owner and the agent itself are not offered (Bea has no picture: her initial shows).
  const people = [...r.container.querySelectorAll('ul[aria-label="Community members"] li')].map((li) => li.textContent);
  assert.deepEqual(people, ["Alex", "BBeaAdmin"]);
  assert.equal(r.container.querySelector('ul img').getAttribute("src"), "https://x.example/a.png");

  await r.choose("Alex");
  await r.click("Save access");
  assert.deepEqual(f.calls.at(-1), {
    method: "settings.set",
    params: { pubkey: AGENT, respondTo: "allowlist", respondToAllowlist: [ALEX] },
  });
  assert.match(r.text(), /Shared withYou and Alex/);
  assert.match(r.text(), /Saved\./);

  await r.choose("Everyone in this community");
  await r.click("Save access");
  assert.deepEqual(f.calls.at(-1).params, { pubkey: AGENT, respondTo: "anyone", respondToAllowlist: [] });
  assert.match(r.text(), /Shared withEveryone in this community/);
});

test("rendered: a sandboxed agent shows no host note; a saved allowlist is preselected", { skip: !hasReact && "no buzz-app react/jsdom" }, async (t) => {
  const r = await renderer(t);
  const f = fakes({ settings: { respondTo: "allowlist", respondToAllowlist: [BEA, CY], runner: "docker" } });
  const { ShareAccess } = createShareAccess({ React: r.React, client: f.client, relay: f.relay });
  await r.render(r.React.createElement(ShareAccess, { agent: { pubkey: AGENT, owner: OWNER } }));
  assert.doesNotMatch(r.text(), /run commands on this computer/);
  assert.match(r.text(), /Shared withB3You and Bea and 33333333…/, "avatars, then the names");
  const checked = [...r.container.querySelectorAll('ul input[type="checkbox"]')].map((i) => [i.closest("label").textContent, i.checked]);
  // Cy left the community but stays listed (and removable) while on the allowlist.
  assert.deepEqual(checked, [["Alex", false], ["BBeaAdmin", true], ["333333333…Not in the member list", true]]);

  await r.choose("Only me");
  await r.click("Save access");
  assert.deepEqual(f.calls.at(-1).params, { pubkey: AGENT, respondTo: "owner-only", respondToAllowlist: [] });
});
