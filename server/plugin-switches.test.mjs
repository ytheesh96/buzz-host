// node --test server/plugin-switches.test.mjs — whose report counts, and which of several computers'.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { signEvent } from "./attention-relay.mjs";
import { assertMethodAllowed } from "./auth.mjs";
import { bytesToHex, hexToBytes, schnorr } from "./noble.mjs";
import { createPluginSwitches } from "./plugin-switches.mjs";

const DOCS = "buzz.docs";
const admin = { role: "admin", authenticated: true };
function person() {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
}
const report = (who, on, at, { id = DOCS, ...over } = {}) =>
  signEvent(who.secret, { kind: 45010, created_at: 1, tags: [["type", "buzz-host.plugins"]], content: JSON.stringify({ plugins: { [id]: { on, at } } }), ...over });

async function setup(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-switches-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "plugin-switches.json");
  const start = () => createPluginSwitches({ file, plugins: [DOCS], log: { warn() {} }, ...options });
  return { file, start, switches: start() };
}

test("until an owner's app has said anything their plugins are on; then what it said holds, also after a restart", async (t) => {
  const { switches, start, file } = await setup(t);
  const [owner, other] = [person(), person()];
  assert.equal(switches.isOn(owner.pubkey, DOCS), true);
  assert.deepEqual(await switches.report(report(owner, false, 0), admin), { plugins: { [DOCS]: false } });
  assert.equal(switches.isOn(owner.pubkey, DOCS), false);
  assert.equal(switches.isOn(other.pubkey, DOCS), true);
  assert.equal(start().isOn(owner.pubkey, DOCS), false);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("each plugin follows its own switch; until the app has told one, only Docs is on", async (t) => {
  const GITHUB = "buzz.github";
  const { switches, start } = await setup(t, { plugins: [DOCS, GITHUB] });
  const owner = person();
  const now = (on = switches) => [DOCS, GITHUB].map((id) => on.isOn(owner.pubkey, id));
  assert.deepEqual(now(), [true, false]);
  // An app that knows only Docs, as before.
  await switches.report(report(owner, true, 0), admin);
  assert.deepEqual(now(), [true, false]);
  // Switches nobody touched, as Buzz starts them: Docs off, GitHub on.
  const untouched = JSON.stringify({ plugins: { [DOCS]: { on: false, at: 0 }, [GITHUB]: { on: true, at: 0 } } });
  const other = person();
  assert.deepEqual(await switches.report(report(other, true, 0, { content: untouched }), admin), { plugins: { [DOCS]: false, [GITHUB]: true } });
  await switches.report(report(owner, true, 5, { id: GITHUB }), admin);
  await switches.report(report(owner, false, 6), admin);
  assert.deepEqual(now(), [false, true]);
  assert.deepEqual(now(start()), [false, true]);
});

test("only the owner's own signature sets their switches", async (t) => {
  const { switches } = await setup(t);
  const [owner, guest] = [person(), person()];
  const good = report(owner, false, 5);
  const bad = {
    "someone else's key": { ...report(guest, false, 5), pubkey: owner.pubkey },
    "a changed report": { ...good, content: good.content.replace("5", "6") },
    "another kind": report(owner, false, 5, { kind: 1 }),
    "a doc": report(owner, false, 5, { tags: [["type", "buzz.doc"]] }),
    "two types": report(owner, false, 5, { tags: [["type", "buzz-host.plugins"], ["type", "buzz.doc"]] }),
    "no signature": { ...good, sig: undefined },
    "no time": report(owner, false, -1),
    nothing: undefined,
  };
  for (const [what, event] of Object.entries(bad)) await assert.rejects(switches.report(event, admin), Error, what);
  // A guest's token is one person's: it takes no other's report, even a real one.
  await assert.rejects(switches.report(good, { role: "guest", tokenId: "t1", ownerPubkey: guest.pubkey }), /bound to another user/);
  assert.equal(switches.isOn(owner.pubkey, DOCS), true);
  // A guest says it for their own agents, and only those follow.
  await switches.report(report(guest, false, 5), { role: "guest", tokenId: "t1", ownerPubkey: guest.pubkey });
  assert.equal(switches.isOn(guest.pubkey, DOCS), false);
  assert.equal(switches.isOn(owner.pubkey, DOCS), true);
  for (const role of ["guest", "admin"]) assertMethodAllowed({ role, authenticated: true }, "plugins.report");
  assert.throws(() => assertMethodAllowed({ role: "delegate", authenticated: true }, "plugins.report"), /not permitted/);
  assert.throws(() => assertMethodAllowed({ role: "guest" }, "plugins.report"), /Authentication required/);
});

test("several computers: the switch flipped last counts, however often and in whatever order they connect", async (t) => {
  // [on, when it was flipped there] for each computer; what must hold in the end.
  const cases = [
    [[[true, 0], [false, 0]], true], // never flipped anywhere since the update: on wins
    [[[false, 0], [false, 0]], false],
    [[[false, 100], [true, 0]], false], // flipped off here; another computer opens
    [[[true, 100], [false, 0], [false, 50]], true],
    [[[true, 100], [false, 200], [true, 0]], false],
  ];
  const orders = (list) => (list.length < 2 ? [list] : list.flatMap((one, i) => orders(list.toSpliced(i, 1)).map((rest) => [one, ...rest])));
  for (const [computers, expected] of cases)
    for (const order of orders(computers)) {
      const { switches } = await setup(t);
      const owner = person();
      for (const [on, at] of [...order, ...order]) await switches.report(report(owner, on, at), admin);
      assert.equal(switches.isOn(owner.pubkey, DOCS), expected, JSON.stringify(order));
    }
});

test("a computer whose clock is ahead does not win for ever", async (t) => {
  let now = 1_000;
  const { switches, start } = await setup(t, { now: () => now });
  const owner = person();
  await switches.report(report(owner, false, 999_999), admin);
  now = 2_000;
  await switches.report(report(owner, true, 1_500), admin);
  assert.equal(switches.isOn(owner.pubkey, DOCS), true);
  // Nor again when its app only connects: soon, after a restart, or once that time has come.
  for (const [later, host] of [[3_000, switches], [4_000, start()], [2_000_000, start()]]) {
    now = later;
    await host.report(report(owner, false, 999_999), admin);
    assert.equal(host.isOn(owner.pubkey, DOCS), true, String(later));
  }
  // A new flip there counts.
  await switches.report(report(owner, false, 2_500_000), admin);
  assert.equal(switches.isOn(owner.pubkey, DOCS), false);
});

test("a file it can't read, or only in part, leaves the plugins on and is made good by the next report", async (t) => {
  const { file, start } = await setup(t);
  const [owner, other] = [person(), person()];
  const good = { plugins: { [DOCS]: { on: false, at: 1 } } };
  const entries = [null, {}, { plugins: null }, { plugins: { [DOCS]: { on: "no" } } }].map((entry) => JSON.stringify({ [owner.pubkey]: entry, [other.pubkey]: good }));
  for (const text of ["", "{", "null", ...entries]) {
    await fs.writeFile(file, text);
    const switches = start();
    assert.equal(switches.isOn(owner.pubkey, DOCS), true, text);
    assert.equal(switches.isOn(other.pubkey, DOCS), !entries.includes(text), text);
    await switches.report(report(owner, false, 0), admin);
    assert.equal(start().isOn(owner.pubkey, DOCS), false, text);
  }
});

test("changes are told once each, and plugins this host doesn't run are ignored", async (t) => {
  const { switches, file } = await setup(t);
  const owner = person();
  const told = [];
  switches.onChange((who) => told.push([who, switches.isOn(who, DOCS)]));
  await switches.report(report(owner, true, 1), admin);
  await switches.report(report(owner, false, 2), admin);
  await switches.report(report(owner, false, 2), admin);
  await switches.report(report(owner, true, 9, { id: "constructor" }), admin);
  assert.deepEqual(told, [[owner.pubkey, false]]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { [owner.pubkey]: { plugins: { [DOCS]: { on: false, at: 2 } } } });
});

test("a guest without agents yet is remembered, one person for each token", async (t) => {
  const { switches, file } = await setup(t);
  const [first, second, owner] = [person(), person(), person()];
  const session = { role: "guest", tokenId: "t1", ownerPubkey: null };
  await switches.report(report(owner, false, 1), admin);
  await switches.report(report(first, false, 1), session);
  await switches.report(report(second, false, 1), session);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(file, "utf8"))).sort(), [owner.pubkey, second.pubkey].sort());
  // Their first agent binds the token; the entry is theirs from then on.
  await switches.report(report(second, false, 1), { ...session, ownerPubkey: second.pubkey });
  await switches.report(report(first, false, 1), session);
  assert.equal(switches.isOn(second.pubkey, DOCS), false);
});

test("a save that failed is made good by the next report", async (t) => {
  const { switches, file, start } = await setup(t);
  const owner = person();
  await fs.mkdir(file);
  await assert.rejects(switches.report(report(owner, false, 1), admin));
  assert.equal(switches.isOn(owner.pubkey, DOCS), false);
  await fs.rmdir(file);
  await switches.report(report(owner, false, 1), admin);
  assert.equal(start().isOn(owner.pubkey, DOCS), false);
});
