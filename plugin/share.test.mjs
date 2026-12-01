// node --test plugin/
// Share access (Buzz's dialog on the agent profile): whom a self-hosted agent answers (buzz-host respondTo).
import { test } from "node:test";
import assert from "node:assert/strict";

import { HOST_NOTE, SAVE_NOTE, accessFromSettings, createShareAccess, shareParams } from "./src/share.js";

const OWNER = "a".repeat(64);
const AGENT = "e".repeat(64);
const ALEX = "1".repeat(64);
const BEA = "2".repeat(64);

test("shareParams", () => {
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


test("accessFromSettings maps respondTo to Buzz's access and people", () => {
  assert.deepEqual(accessFromSettings({ respondTo: "owner-only", runner: "docker" }), { access: "people", people: [] });
  assert.deepEqual(accessFromSettings({ respondTo: "allowlist", respondToAllowlist: [ALEX.toUpperCase(), BEA], runner: "docker" }), {
    access: "people",
    people: [ALEX, BEA],
  });
  // A host agent carries the note; an allowlist left over under anyone is not shown.
  assert.deepEqual(accessFromSettings({ respondTo: "anyone", respondToAllowlist: [ALEX] }), { access: "anyone", people: [], notice: HOST_NOTE });
});

test("shareAccess reads and writes through buzz-host settings", async () => {
  const calls = [];
  let settings = { respondTo: "owner-only", respondToAllowlist: [], runner: "host" };
  const client = {
    async call(method, params, options) {
      calls.push({ method, params, signal: options?.signal });
      if (method === "settings.get") return settings;
      settings = { ...settings, ...params };
      return {};
    },
  };
  const { shareAccess } = createShareAccess({ client });
  const agent = { pubkey: AGENT, owner: OWNER };
  assert.equal(shareAccess.saveNote, SAVE_NOTE);
  const signal = new AbortController().signal;
  assert.deepEqual(await shareAccess.read(agent, signal), { access: "people", people: [], notice: HOST_NOTE });
  assert.equal(calls[0].signal, signal);

  await shareAccess.write(agent, { access: "people", people: [ALEX, OWNER] });
  assert.deepEqual(calls.at(-1), { method: "settings.set", params: { pubkey: AGENT, respondTo: "allowlist", respondToAllowlist: [ALEX] }, signal: undefined });
  assert.deepEqual((await shareAccess.read(agent, signal)).people, [ALEX]);

  // Private with no one added is owner-only; Community is anyone.
  await shareAccess.write(agent, { access: "people", people: [] });
  assert.equal(calls.at(-1).params.respondTo, "owner-only");
  await shareAccess.write(agent, { access: "anyone", people: [ALEX] });
  assert.deepEqual(calls.at(-1).params, { pubkey: AGENT, respondTo: "anyone", respondToAllowlist: [] });
});
