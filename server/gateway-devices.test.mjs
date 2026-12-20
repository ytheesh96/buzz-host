import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDevicesCommand } from "../cli/devices.mjs";
import { ADMIN_ONLY_METHODS, assertMethodAllowed, assertOwnerSession } from "./auth.mjs";
import {
  approveDevice,
  deviceCode,
  isNodeId,
  listDevices,
  parseAllowFile,
  readGatewaySettings,
  removeDevice,
  renameDevice,
  setDevicePerson,
} from "./gateway-devices.mjs";

// A real node id (an Ed25519 public key), like the gateway records.
const id = () => Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
/** A valid node id starting with `prefix`. */
function idWithPrefix(prefix) {
  for (;;) {
    const candidate = prefix + randomBytes(32).toString("hex").slice(prefix.length);
    if (isNodeId(candidate)) return candidate;
  }
}
const NOW = Date.UTC(2026, 11, 17, 12);

async function home(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-devices-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gw = path.join(dir, ".config/buzz-host/gateway");
  await fs.mkdir(gw, { recursive: true });
  const ctx = { home: dir, env: { XDG_RUNTIME_DIR: path.join(dir, "run"), XDG_STATE_HOME: path.join(dir, "state") }, uid: 1000 };
  return { dir, gw, ctx, allow: path.join(gw, "allow"), pending: path.join(gw, "pending.json") };
}

async function writeEnv(gw, args) {
  await fs.writeFile(path.join(gw, "gateway.env"), `# test\nBUZZ_GATEWAY_TARGET=127.0.0.1:1\nBUZZ_GATEWAY_ARGS=${args}\n`);
}

async function writePending(file, entries, seen = {}) {
  await fs.writeFile(file, JSON.stringify({ version: 1, mode: "log", pending: entries, seen }));
}

test("settings follow gateway.env: not installed, off, log, enforce, custom files", async (t) => {
  const h = await home(t);
  assert.deepEqual(await readGatewaySettings(h.ctx), { mode: "not-installed", allowFile: h.allow, pendingFile: h.pending });
  await writeEnv(h.gw, "--alpn buzz-gateway/tls/1");
  assert.equal((await readGatewaySettings(h.ctx)).mode, "off");
  await writeEnv(h.gw, `--alpn buzz-gateway/tls/1 --allow-file ${h.allow} --allow-mode log`);
  assert.equal((await readGatewaySettings(h.ctx)).mode, "log");
  await writeEnv(h.gw, `--allow-file=/srv/gw/friends`);
  assert.deepEqual(await readGatewaySettings(h.ctx), { mode: "enforce", allowFile: "/srv/gw/friends", pendingFile: "/srv/gw/pending.json" });
  await writeEnv(h.gw, `--allow-file /srv/gw/friends --pending-file /srv/state/p.json --allow-mode enforce`);
  assert.equal((await readGatewaySettings(h.ctx)).pendingFile, "/srv/state/p.json");
});

test("parseAllowFile keeps labels and dates and refuses a line that isn't a node id", () => {
  const a = id();
  const b = id();
  const text = `# header\n${a}  # Laptop · added 2026-12-01\n\n${b}\n${id()}  # hand comment\n`;
  const { lines, devices } = parseAllowFile(text);
  assert.equal(lines.length, 5);
  assert.deepEqual(devices[0], { nodeId: a, index: 1, label: "Laptop", added: "2026-12-01" });
  assert.deepEqual(devices[1], { nodeId: b, index: 3, label: "", added: null });
  assert.equal(devices[2].label, "hand comment");
  assert.throws(() => parseAllowFile(`${a}\nnot-an-id\n`), /line 2 isn't a node id/);
  assert.throws(() => parseAllowFile(a.toUpperCase()), /isn't a node id/);
});

test("approve by device code from the pending list, then list, rename and remove", async (t) => {
  const h = await home(t);
  await writeEnv(h.gw, `--allow-file ${h.allow} --allow-mode log`);
  const phone = id();
  const laptop = id();
  await writePending(h.pending, [
    { nodeId: phone, firstSeen: 100, lastSeen: 300, refused: 4 },
    { nodeId: laptop, firstSeen: 50, lastSeen: 400, refused: 1 },
    { nodeId: "junk", firstSeen: 1, lastSeen: 1, refused: 1 },
  ]);

  let view = await listDevices(h.ctx);
  assert.equal(view.gateway.mode, "log");
  assert.equal(view.gateway.nodeId, null);
  assert.deepEqual(view.devices, []);
  assert.deepEqual(
    view.pending.map((p) => [p.code, p.refused]),
    [
      [deviceCode(laptop), 1],
      [deviceCode(phone), 4],
    ],
    "newest first, junk dropped",
  );

  const approved = await approveDevice({ ...h.ctx, now: NOW }, deviceCode(phone).toUpperCase(), "  Phone\n");
  assert.deepEqual(approved, { nodeId: phone, code: deviceCode(phone), label: "Phone", added: "2026-12-17", mode: "log" });
  const text = await fs.readFile(h.allow, "utf8");
  assert.match(text, /^# Devices approved/);
  assert.ok(text.endsWith(`${phone}  # Phone · added 2026-12-17\n`), text);
  assert.equal((await fs.stat(h.allow)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(h.gw).then((n) => n.filter((f) => f.includes(".tmp") || f.endsWith(".lock"))), [], "no temp or lock left");

  view = await listDevices(h.ctx);
  assert.deepEqual(view.devices.map((d) => [d.code, d.label, d.added]), [[deviceCode(phone), "Phone", "2026-12-17"]]);
  assert.deepEqual(view.pending.map((p) => p.nodeId), [laptop], "approved ids leave the pending view");
  await assert.rejects(approveDevice(h.ctx, phone, "again"), /already approved/);
  await assert.rejects(approveDevice(h.ctx, deviceCode(phone)), /already approved/);

  await renameDevice({ ...h.ctx, now: NOW }, "phone", "Work phone");
  assert.ok((await fs.readFile(h.allow, "utf8")).includes(`${phone}  # Work phone · added 2026-12-17`));
  const removed = await removeDevice(h.ctx, "WORK PHONE");
  assert.equal(removed.nodeId, phone);
  assert.deepEqual((await listDevices(h.ctx)).devices, []);
  assert.match(await fs.readFile(h.allow, "utf8"), /^# Devices approved/, "the header survives");
});

test("approve: full ids pre-approve, codes must be unique and pending, names are checked", async (t) => {
  const h = await home(t);
  // No gateway installed yet: approvals still land in the default allow file.
  const own = id();
  const result = await approveDevice({ ...h.ctx, now: NOW }, own, "Desktop");
  assert.equal(result.mode, "not-installed");
  assert.equal((await listDevices(h.ctx)).devices[0].nodeId, own);

  const a = idWithPrefix("abcd00000000");
  const b = idWithPrefix("abcd00000000");
  await writePending(h.pending, [
    { nodeId: a, firstSeen: 1, lastSeen: 2, refused: 1 },
    { nodeId: b, firstSeen: 1, lastSeen: 3, refused: 1 },
  ]);
  await assert.rejects(approveDevice(h.ctx, "abcd-0000-0000"), /2 devices match abcd-0000-0000/);
  // A prefix shorter than the 12-character code is refused, even if unique.
  await assert.rejects(approveDevice(h.ctx, a.slice(0, 8)), /all 12 characters/);
  await assert.rejects(approveDevice(h.ctx, "abc"), /all 12 characters/);
  await assert.rejects(approveDevice(h.ctx, "ffff 0000 0000"), /No waiting device has code ffff-0000-0000/);
  await assert.rejects(approveDevice(h.ctx, a.slice(0, 20), "has # hash"), /can't contain #/);
  await assert.rejects(approveDevice(h.ctx, a.slice(0, 20), "x".repeat(61)), /at most 60/);
  await approveDevice(h.ctx, a.slice(0, 20));
  assert.deepEqual((await listDevices(h.ctx)).pending.map((p) => p.nodeId), [b]);
  await assert.rejects(removeDevice(h.ctx, "nobody"), /No approved device matches nobody/);
  // A short code says it's too short (as approve does), not that nothing matches.
  await assert.rejects(renameDevice(h.ctx, a.slice(0, 8), "Same"), /all 12 characters/);
  await assert.rejects(removeDevice(h.ctx, "abcd-0000"), /all 12 characters/);
  await assert.rejects(removeDevice(h.ctx, "ffff-0000-0000"), /No approved device matches ffff-0000-0000/);
  await renameDevice(h.ctx, a.slice(0, 20), "Same");
  await renameDevice(h.ctx, own, "Same");
  await assert.rejects(removeDevice(h.ctx, "same"), /2 devices are named "same"/i);
});

test("a broken allow file is never written to, and hand-written lines survive", async (t) => {
  const h = await home(t);
  const keep = id();
  await fs.writeFile(h.allow, `# mine\n${keep}  # by hand\n`, { mode: 0o600 });
  const added = id();
  await approveDevice({ ...h.ctx, now: NOW }, added, "New");
  assert.equal(await fs.readFile(h.allow, "utf8"), `# mine\n${keep}  # by hand\n${added}  # New · added 2026-12-17\n`);
  await fs.writeFile(h.allow, `${keep}\ntypo\n`);
  await assert.rejects(approveDevice(h.ctx, id()), /line 2 isn't a node id/);
  assert.equal(await fs.readFile(h.allow, "utf8"), `${keep}\ntypo\n`, "left untouched");
  await assert.rejects(listDevices(h.ctx), /line 2 isn't a node id/);
});

test("concurrent approvals all land (the lock serializes them)", async (t) => {
  const h = await home(t);
  const ids = Array.from({ length: 8 }, id);
  await Promise.all(ids.map((n, i) => approveDevice(h.ctx, n, `Device ${i}`)));
  const listed = (await listDevices(h.ctx)).devices.map((d) => d.nodeId).sort();
  assert.deepEqual(listed, [...ids].sort());
});

test("the gateway's own node id and last-seen times show in the list", async (t) => {
  const h = await home(t);
  const gwId = id();
  const endpointAddr = Buffer.from(JSON.stringify({ id: gwId, addrs: [{ Relay: "https://relay.example/" }] })).toString("base64url");
  await fs.mkdir(path.join(h.ctx.env.XDG_RUNTIME_DIR, "buzz-host-gateway"), { recursive: true });
  await fs.writeFile(path.join(h.ctx.env.XDG_RUNTIME_DIR, "buzz-host-gateway/gateway-addr.json"), JSON.stringify({ nodeId: gwId, endpointAddr }));
  const dev = id();
  await approveDevice(h.ctx, dev, "Laptop");
  await writePending(h.pending, [], { [dev]: 1234 });
  const view = await listDevices(h.ctx);
  assert.equal(view.gateway.nodeId, gwId);
  assert.equal(view.devices[0].lastSeen, 1234);
});

test("whose device it is: stored as a pubkey beside the allow file, listed, and forgotten on remove", async (t) => {
  const h = await home(t);
  await writeEnv(h.gw, `--allow-file ${h.allow} --allow-mode enforce`);
  const ANU = "ab".repeat(32);
  const mine = id();
  const hers = id();
  await approveDevice(h.ctx, mine, "Laptop");
  const approved = await approveDevice(h.ctx, hers, "Anu's phone", { person: ANU.toUpperCase() });
  assert.equal(approved.memberPubkey, ANU);
  await assert.rejects(approveDevice(h.ctx, id(), "x", { person: "nope" }), /pubkey/);
  // The gateway's file holds node ids and names only.
  assert.doesNotMatch(await fs.readFile(h.allow, "utf8"), new RegExp(ANU));
  const people = JSON.parse(await fs.readFile(path.join(h.gw, "device-people.json"), "utf8"));
  assert.deepEqual(people, { version: 1, people: { [hers]: ANU } });
  const listed = (await listDevices(h.ctx)).devices;
  assert.equal(listed.find((d) => d.nodeId === mine).memberPubkey, undefined);
  assert.equal(listed.find((d) => d.nodeId === hers).memberPubkey, ANU);
  // Removed, then added back by the owner: it's the owner's now.
  await removeDevice(h.ctx, hers);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(h.gw, "device-people.json"), "utf8")).people, {});
  await approveDevice(h.ctx, hers, "Spare");
  assert.equal((await listDevices(h.ctx)).devices.find((d) => d.nodeId === hers).memberPubkey, undefined);
  // A hand-edited people file with junk is ignored line by line.
  await fs.writeFile(path.join(h.gw, "device-people.json"), JSON.stringify({ people: { [mine]: "nope", [hers]: ANU, x: ANU } }));
  const again = (await listDevices(h.ctx)).devices;
  assert.equal(again.find((d) => d.nodeId === mine).memberPubkey, undefined);
  assert.equal(again.find((d) => d.nodeId === hers).memberPubkey, ANU);
  await setDevicePerson(h.ctx, hers, null);
  assert.equal((await listDevices(h.ctx)).devices.find((d) => d.nodeId === hers).memberPubkey, undefined);
  await assert.rejects(setDevicePerson(h.ctx, "x", ANU), /node id/);
});

test("buzz-host devices CLI", async (t) => {
  const h = await home(t);
  const out = [];
  const io = { out: (s = "") => out.push(s), err: (s = "") => out.push(`ERR ${s}`) };
  const host = { home: h.dir, env: h.ctx.env, uid: 1000 };
  const dev = id();
  await writeEnv(h.gw, `--allow-file ${h.allow} --allow-mode log`);
  await writePending(h.pending, [{ nodeId: dev, firstSeen: 1_797_000_000, lastSeen: 1_797_000_100, refused: 3 }]);

  assert.equal(await runDevicesCommand([], host, io), 2);
  assert.match(out.join("\n"), /Usage: buzz-host devices/);
  out.length = 0;
  assert.equal(await runDevicesCommand(["pending"], host, io), 0);
  assert.match(out.join("\n"), new RegExp(`${deviceCode(dev)}  first seen .* 3 attempts  node id ${dev}$`, "m"));
  out.length = 0;
  assert.equal(await runDevicesCommand(["approve", deviceCode(dev), "--label", "Laptop"], host, io), 0);
  assert.deepEqual(out, [`Approved ${deviceCode(dev)} (Laptop), node id ${dev}.`]);
  out.length = 0;
  assert.equal(await runDevicesCommand(["list", "--json"], host, io), 0);
  const view = JSON.parse(out.join("\n"));
  assert.equal(view.gateway.mode, "log");
  assert.equal(view.devices[0].label, "Laptop");
  assert.deepEqual(view.pending, []);
  out.length = 0;
  assert.equal(await runDevicesCommand(["list"], host, io), 0);
  assert.match(out.join("\n"), /Log-only mode/);
  assert.match(out.join("\n"), /No devices are waiting/);
  out.length = 0;
  assert.equal(await runDevicesCommand(["rename", "laptop", "Old laptop"], host, io), 0);
  assert.equal(await runDevicesCommand(["remove", deviceCode(dev)], host, io), 0);
  assert.deepEqual(out, [`Renamed ${deviceCode(dev)} to Old laptop.`, `Removed ${deviceCode(dev)} (Old laptop).`]);
  await assert.rejects(runDevicesCommand(["approve"], host, io), /give one device code/);
  await assert.rejects(runDevicesCommand(["frobnicate"], host, io), /unknown devices command/);
});

test("buzz-host devices CLI never prints control or bidi characters from a hand-edited allow file", async (t) => {
  const h = await home(t);
  const out = [];
  const io = { out: (s = "") => out.push(s), err: (s = "") => out.push(`ERR ${s}`) };
  const host = { home: h.dir, env: h.ctx.env, uid: 1000 };
  const dev = id();
  const other = id();
  await writeEnv(h.gw, `--allow-file ${h.allow} --allow-mode enforce`);
  const evil = "Lap\u001b[2Jtop\u0085buzz-host: approved\u0007\u202Eevil\u00AD\u061C\u180E\uFFF9x\u{E0041}";
  await fs.writeFile(h.allow, `${dev}  # ${evil} · added 2026-12-01\n${other}  # \u2028\u200B\r\n`);
  const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
  assert.equal(await runDevicesCommand(["list"], host, io), 0);
  for (const line of out) assert.doesNotMatch(line, unsafe, JSON.stringify(line));
  const text = out.join("\n");
  assert.match(text, new RegExp(`${deviceCode(dev)}  Lap \\[2Jtop buzz-host: approved evil x  added 2026-12-01`));
  assert.match(text, new RegExp(`${deviceCode(other)}  \\(no name\\)`));
  out.length = 0;
  assert.equal(await runDevicesCommand(["remove", deviceCode(dev)], host, io), 0);
  assert.equal(out.length, 1);
  assert.doesNotMatch(out[0], unsafe, JSON.stringify(out[0]));
  assert.match(out[0], /^Removed \S+ \(Lap \[2Jtop buzz-host: approved evil x\)\./);
});

test("gateway.devices.* are owner-only", () => {
  const admin = { authenticated: true, role: "admin" };
  const guest = { authenticated: true, role: "guest", tokenId: "tok_111111111111", ownerPubkey: "a".repeat(64) };
  const delegate = { authenticated: true, role: "delegate", tokenId: "tok_222222222222" };
  for (const method of ["gateway.devices.list", "gateway.devices.approve", "gateway.devices.remove", "gateway.devices.rename"]) {
    assert.ok(ADMIN_ONLY_METHODS.has(method), method);
    assert.doesNotThrow(() => assertMethodAllowed(admin, method));
    assert.throws(() => assertMethodAllowed(guest, method), /not permitted for guest/);
    assert.throws(() => assertMethodAllowed(delegate, method), /not permitted for delegate/);
    assert.throws(() => assertMethodAllowed({ authenticated: false }, method), /Authentication required/);
    assert.doesNotThrow(() => assertOwnerSession(admin, method));
    for (const session of [guest, delegate, { role: "admin" }, null])
      assert.throws(() => assertOwnerSession(session, method), /only for this machine's owner/);
  }
});

test("only real node ids are written: a mistyped one would make the gateway refuse everyone", async (t) => {
  const h = await home(t);
  // Cross-checked against the gateway's parser (iroh EndpointId::from_str).
  assert.equal(isNodeId("ab".repeat(32)), false);
  assert.equal(isNodeId("f".repeat(64)), false, "non-canonical");
  assert.equal(isNodeId(id()), true);
  assert.equal(isNodeId(id().toUpperCase()), false);
  await assert.rejects(approveDevice(h.ctx, "ab".repeat(32)), /isn't a valid node id/);
  await assert.rejects(fs.access(h.allow), "nothing written");
  await fs.writeFile(h.allow, `${"ab".repeat(32)}\n`);
  await assert.rejects(approveDevice(h.ctx, id()), /line 1 isn't a node id/);
  // A byte order mark: JS trims it, the gateway doesn't.
  await fs.writeFile(h.allow, `\uFEFF${id()}\n`);
  await assert.rejects(listDevices(h.ctx), /line 1 isn't a node id/);
});

test("remove drops every line of a duplicated id; a name and a code that point at two devices is ambiguous", async (t) => {
  const h = await home(t);
  const dup = id();
  const other = idWithPrefix("abcdabcdabcd");
  await fs.writeFile(h.allow, `${dup}  # One\n${other}  # Two\n${dup}  # Copy\n`);
  await removeDevice(h.ctx, dup);
  assert.equal(await fs.readFile(h.allow, "utf8"), `${other}  # Two\n`);
  const named = id();
  await approveDevice(h.ctx, named, "abcdabcdabcd");
  await assert.rejects(removeDevice(h.ctx, "abcdabcdabcd"), /2 devices match abcdabcdabcd/);
  await removeDevice(h.ctx, deviceCode(other));
  assert.equal((await removeDevice(h.ctx, "abcdabcdabcd")).nodeId, named);
});

test("device codes are 12 characters in groups of four; names lose control and bidi characters", async (t) => {
  const h = await home(t);
  const dev = id();
  assert.equal(deviceCode(dev), `${dev.slice(0, 4)}-${dev.slice(4, 8)}-${dev.slice(8, 12)}`);
  const result = await approveDevice(h.ctx, dev, "\u202Eevil\u0085name\u200B\u2066x\u2069");
  assert.equal(result.label, "evil name x");
});

test("names keep emoji made with zero-width joiners, variation selectors and flag tags", async (t) => {
  const h = await home(t);
  const keep = [
    "Family 👨\u200D👩\u200D👧 iPad", // ZWJ family
    "🏳\uFE0F\u200D🌈 phone", // rainbow flag: variation selector, then ZWJ
    "🧑🏽\u200D💻 laptop", // skin-tone modifier before the ZWJ
    "❤\uFE0F\u200D🔥",
    "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} tablet", // England
    "☺\uFE0E text style",
  ];
  for (const name of keep) assert.equal((await approveDevice(h.ctx, id(), name)).label, name, JSON.stringify(name));
  // A joiner that isn't between two emoji, and bidi/format characters next to emoji, still go.
  const strip = [
    ["a\u200Db", "a b"],
    ["👍\u200D x", "👍 x"],
    ["x\u200D👍", "x 👍"],
    ["👍\u202E👎", "👍 👎"],
    ["\u{E0067}stray tag", "stray tag"],
    ["👍\u200B\u200D👎", "👍 👎"],
    // Only tag digits and lowercase tag letters make a subdivision flag.
    ["🏴\u{E0047}\u{E0042}\u{E007F} x", "🏴 x"],
    ["🏴\u{E0020}\u{E007F} x", "🏴 x"],
    ["🏴\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E0037}\u{E007F} y", "🏴\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E0037}\u{E007F} y"],
  ];
  for (const [name, want] of strip) assert.equal((await approveDevice(h.ctx, id(), name)).label, want, JSON.stringify(name));
});

test("over-long raw names are refused before they are cleaned", async (t) => {
  const h = await home(t);
  // Whitespace that would collapse to a short name is still refused when the raw input is huge.
  await assert.rejects(approveDevice(h.ctx, id(), `a${" ".repeat(1000)}b`), /at most 60/);
  await assert.rejects(approveDevice(h.ctx, id(), "👍\u200D".repeat(5000)), /at most 60/);
  // Up to 240 raw characters are fine when the cleaned name fits.
  assert.equal((await approveDevice(h.ctx, id(), `a${" ".repeat(200)}b`)).label, "a b");
});

test("pending devices carry what their hello said, cleaned; older entries have none", async (t) => {
  const h = await home(t);
  await writeEnv(h.gw, `--allow-file ${h.allow} --allow-mode enforce`);
  const [plain, described, hostile, appOnly, quoted] = [id(), id(), id(), id(), id()];
  await writePending(h.pending, [
    { nodeId: plain, firstSeen: 1, lastSeen: 4, refused: 1 },
    { nodeId: described, firstSeen: 1, lastSeen: 3, refused: 0, description: "Work laptop — macOS", app: "1.0.18" },
    {
      nodeId: hostile,
      firstSeen: 1,
      lastSeen: 2,
      refused: 2,
      // A hand-edited or older file: cleaned and clamped again here.
      description: `Evil\u202e\nline${"x".repeat(200)}`,
      app: { not: "a string" },
    },
    { nodeId: appOnly, firstSeen: 1, lastSeen: 1, refused: 1, description: " \u200b ", app: "1.0" },
    { nodeId: quoted, firstSeen: 1, lastSeen: 1, refused: 1, description: 'Pc" (says the device)  first seen' },
  ]);
  const view = await listDevices(h.ctx);
  const byId = Object.fromEntries(view.pending.map((p) => [p.nodeId, p]));
  assert.equal("description" in byId[plain], false);
  assert.equal(byId[described].description, "Work laptop — macOS");
  assert.equal(byId[described].app, "1.0.18");
  assert.match(byId[hostile].description, /^Evil linex+$/);
  assert.equal(byId[hostile].description.length, 64);
  assert.equal("app" in byId[hostile], false);
  assert.equal("description" in byId[appOnly], false);
  assert.equal("app" in byId[appOnly], false, "an app version alone isn't shown");
  // Approving by its code still works and never uses the description.
  const out = [];
  const io = { out: (s = "") => out.push(s), err: (s = "") => out.push(`ERR ${s}`) };
  assert.equal(await runDevicesCommand(["pending"], { home: h.dir, env: h.ctx.env, uid: 1000 }, io), 0);
  assert.match(out.join("\n"), new RegExp(`${deviceCode(described)}  "Work laptop — macOS" \\(says the device, app 1\\.0\\.18\\)  first seen`));
  assert.match(out.join("\n"), new RegExp(`${deviceCode(plain)}  first seen`));
  // A quote in the description can't close the quoted text early.
  assert.ok(out.join("\n").includes(`${deviceCode(quoted)}  "Pc' (says the device) first seen" (says the device)`));
  // Approving by its code still works and never takes the description.
  const approved = await approveDevice({ ...h.ctx, now: NOW }, deviceCode(described), "");
  assert.equal(approved.label, "");
});
