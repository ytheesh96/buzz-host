// Approved devices for the iroh gateway (docs/iroh-gateway.md): the allow file
// the gateway reads (`--allow-file`, one node id per line) and the pending
// file it writes (`--pending-file`, pending.json next to the allow file).
// `buzz-host devices` and the owner-only gateway.devices.* RPCs both use this
// module; the gateway itself is a separate Rust process and only reads the
// allow file.
//
// Allow file lines look like `<64-hex node id>  # <label> · added YYYY-MM-DD`.
// Every write is: take the lock, re-read, change, check that every entry is a
// node id, write a private temp file, fsync, rename. The gateway re-reads the
// file for every connection, so it must never see a half-written one (an
// invalid file admits nobody).

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gatewayAddrFiles, readGatewayAddr } from "./discovery.mjs";
import { readJsonObjectSafe, withFileLock } from "./file-lock.mjs";

const NODE_ID = /^[0-9a-f]{64}$/;
/** Characters of a node id a device shows as its code (the app shows the same). */
export const DEVICE_CODE_LENGTH = 12;
// A shorter prefix is cheap to collide with on purpose (node ids are free).
const HEX_PREFIX = new RegExp(`^[0-9a-f]{${DEVICE_CODE_LENGTH},64}$`);
const MAX_LABEL = 60;
// What a device said it is in its hello (the gateway keeps at most 64 / 32
// characters): display text only, cleaned again here.
const MAX_DESCRIPTION = 64;
const MAX_APP = 32;
// Longer raw input is refused before it is cleaned (cleaning looks around
// every joiner, so its cost grows with the input, not the result).
const MAX_RAW_LABEL = MAX_LABEL * 4;
// Whose device each approved node id is (a member's pubkey), for devices
// paired through a person or invite offer. Kept beside the allow file, never
// in it: the gateway reads only the allow file. No entry: the owner's own.
export const DEVICE_PEOPLE_FILE_NAME = "device-people.json";
const PUBKEY = /^[0-9a-f]{64}$/;
const ALLOW_HEADER = [
  "# Devices approved for this machine's iroh gateway: one node id per line.",
  "# Change it with `buzz-host devices` (or the Devices list in Buzz) so the gateway never reads a half-written file.",
];

/** `abcd-ef01-2345`: the first 12 characters of a node id in groups of four. */
export const deviceCode = (nodeId) =>
  String(nodeId)
    .slice(0, DEVICE_CODE_LENGTH)
    .replace(/(.{4})(?=.)/g, "$1-");

/** A typed code or id as hex: `ABCD-ef01 2345` → `abcdef012345`; null if it isn't one. */
function hexRef(ref) {
  const lower = String(ref ?? "").trim().toLowerCase();
  if (!/^[0-9a-f][0-9a-f\s-]*$/.test(lower)) return null;
  return lower.replace(/[\s-]/g, "");
}

// An iroh node id is an Ed25519 public key: 64 hex characters that also
// decode to a point on the curve (RFC 8032 5.1.3). About half of all 64-hex
// strings don't, and the gateway refuses everyone when one line of its list
// doesn't parse, so a mistyped id must never be written. This is at least as
// strict as the gateway's parser (it also rejects non-canonical encodings).
const P = 2n ** 255n - 19n;
const mod = (a) => ((a % P) + P) % P;
function pow(base, exp) {
  let result = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
  }
  return result;
}
const D = mod(-121665n * pow(121666n, P - 2n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

/** Whether `hex` is a node id the gateway accepts (64 lowercase hex, a valid Ed25519 point). */
export function isNodeId(hex) {
  if (typeof hex !== "string" || !NODE_ID.test(hex)) return false;
  const bytes = Buffer.from(hex, "hex");
  const sign = bytes[31] >> 7;
  bytes[31] &= 0x7f;
  const y = BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = (((v * v) % P) * v) % P;
  let x = (((u * v3) % P) * pow((u * ((((v3 * v3) % P) * v) % P)) % P, (P - 5n) / 8n)) % P;
  const vx2 = (((v * x) % P) * x) % P;
  if (vx2 === mod(-u)) x = (x * SQRT_M1) % P;
  else if (vx2 !== u) return false;
  return !(x === 0n && sign === 1);
}


/** Where the gateway's files live by default. */
export function gatewayPaths({ home }) {
  const dir = path.join(home, ".config/buzz-host/gateway");
  return { dir, envFile: path.join(dir, "gateway.env"), allowFile: path.join(dir, "allow") };
}

/** Split `BUZZ_GATEWAY_ARGS` the way systemd does for an unquoted `$VAR`: on whitespace. */
function gatewayArgs(envText) {
  const line = envText
    .split("\n")
    .reverse()
    .find((l) => /^\s*BUZZ_GATEWAY_ARGS=/.test(l));
  if (!line) return [];
  return line.replace(/^\s*BUZZ_GATEWAY_ARGS=/, "").trim().split(/\s+/).filter(Boolean);
}

function argValue(args, flag) {
  let value;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) value = args[i + 1];
    else if (args[i].startsWith(`${flag}=`)) value = args[i].slice(flag.length + 1);
  }
  return value;
}

/**
 * The gateway's settings as installed (gateway.env): `mode` is "not-installed",
 * "off" (no allowlist: anyone with the address gets in), "log" or "enforce".
 * Without an allowlist in use, approvals go to the default allow file, so the
 * owner can approve devices before turning it on.
 */
export async function readGatewaySettings({ home }) {
  const paths = gatewayPaths({ home });
  let envText = null;
  try {
    envText = await fs.readFile(paths.envFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const args = envText === null ? [] : gatewayArgs(envText);
  const configured = argValue(args, "--allow-file");
  const allowFile = configured || paths.allowFile;
  const mode = envText === null ? "not-installed" : configured ? (argValue(args, "--allow-mode") === "log" ? "log" : "enforce") : "off";
  const pendingFile = (configured && argValue(args, "--pending-file")) || path.join(path.dirname(allowFile), "pending.json");
  return { mode, allowFile, pendingFile };
}

function parseComment(comment) {
  const m = /^(.*?)\s*·\s*added (\d{4}-\d{2}-\d{2})\s*$/.exec(comment);
  return m ? { label: m[1].trim(), added: m[2] } : { label: comment.trim(), added: null };
}

/**
 * Parse an allow file the way the gateway does (blank lines and `#` comments
 * ignored) and keep every line, so a rewrite preserves what the owner wrote by
 * hand. Throws on a line that isn't a node id: the gateway would refuse
 * everyone with that file, and writing more to it would hide the problem.
 */
export function parseAllowFile(text, file = "allow file") {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const devices = [];
  lines.forEach((line, index) => {
    const hash = line.indexOf("#");
    const raw = hash === -1 ? line : line.slice(0, hash);
    const entry = raw.trim();
    if (!entry) return;
    // JS trim() drops a byte order mark; the gateway's (Rust) trim doesn't.
    if (raw.includes("\uFEFF") || !isNodeId(entry))
      throw new Error(`${file} line ${index + 1} isn't a node id; fix it by hand first`);
    devices.push({ nodeId: entry, index, ...parseComment(hash === -1 ? "" : line.slice(hash + 1)) });
  });
  return { lines, devices };
}

// An emoji, then optional variation selector / skin-tone modifier, at the end of a string.
const EMOJI_BEFORE = /\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}\u{1F3FB}-\u{1F3FF}]*$/u;
const EMOJI_AFTER = /^\p{Extended_Pictographic}/u;
// A subdivision flag (black flag + tag digits / lowercase tag letters + cancel
// tag), e.g. England's. Other tag characters are never part of a flag.
const TAG_FLAG = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]+\u{E007F}/gu;

/**
 * The format character `ch` at `offset` in `text` is part of an emoji: a
 * zero-width joiner between two emoji (family, rainbow flag, ...), or a tag
 * character inside a subdivision flag. Variation selectors (U+FE0E/U+FE0F)
 * aren't format characters, so they are never stripped.
 */
function emojiFormatChar(ch, offset, text, flagSpans) {
  if (ch === "\u200D") return EMOJI_BEFORE.test(text.slice(0, offset)) && EMOJI_AFTER.test(text.slice(offset + 1));
  return flagSpans.some(([from, to]) => offset >= from && offset < to);
}

/**
 * `label` with C0/C1 controls, line separators and bidi/format characters
 * (U+200B-U+200F, U+202A-U+202E, U+2060-U+206F, U+FEFF...), which could forge
 * a line or make one name look like another, turned into spaces (except the
 * joiners and tags inside an emoji, emojiFormatChar), and whitespace runs
 * collapsed. For names typed in and for names read back from a hand-edited
 * allow file before they are printed.
 */
export function displayLabel(label) {
  const text = String(label ?? "");
  const flagSpans = [...text.matchAll(TAG_FLAG)].map((m) => [m.index, m.index + m[0].length]);
  return text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (ch, offset) => (emojiFormatChar(ch, offset, text, flagSpans) ? ch : " "))
    .replace(/\s+/g, " ")
    .trim();
}

function cleanLabel(label) {
  const text = String(label ?? "");
  if (text.length > MAX_RAW_LABEL) throw new Error(`A device name can be at most ${MAX_LABEL} characters`);
  const clean = displayLabel(text);
  if (clean.includes("#")) throw new Error("A device name can't contain #");
  if (clean.length > MAX_LABEL) throw new Error(`A device name can be at most ${MAX_LABEL} characters`);
  return clean;
}

const today = (now) => new Date(now).toISOString().slice(0, 10);
const deviceLine = (nodeId, label, added) => `${nodeId}  # ${label ? `${label} · ` : ""}added ${added}`;

async function readText(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Read-modify-write the allow file under its lock; `change(parsed)` returns the new lines. */
async function updateAllowFile(file, change) {
  return withFileLock(file, async () => {
    const current = await readText(file);
    const parsed = parseAllowFile(current ?? "", file);
    const { lines, result } = await change(parsed, current === null);
    const text = `${lines.join("\n")}\n`;
    parseAllowFile(text, file); // the same check the gateway applies, before it can see the file
    await writeAtomic(file, text);
    return result;
  });
}

/** A clean, short single line of `value`, or "" (it came from the device, untrusted). */
function untrustedText(value, max) {
  if (typeof value !== "string") return "";
  return [...displayLabel(value.slice(0, max * 4))].slice(0, max).join("").trim();
}

/**
 * What the device said it is in its hello (`description`, such as "Work
 * laptop — macOS", and `app`, its app version), if it sent one. Display text
 * only: approving goes by node id, never by this.
 */
function helloText(p) {
  const description = untrustedText(p.description, MAX_DESCRIPTION);
  const app = untrustedText(p.app, MAX_APP);
  return { ...(description ? { description } : {}), ...(description && app ? { app } : {}) };
}

/** Unknown devices from the pending file, newest first, minus any already approved. */
async function readPending(pendingFile, approved) {
  const book = await readJsonObjectSafe(pendingFile, {});
  const list = Array.isArray(book.pending) ? book.pending : [];
  const seen = book.seen && typeof book.seen === "object" ? book.seen : {};
  const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const pending = list
    .filter((p) => p && NODE_ID.test(p.nodeId ?? "") && !approved.has(p.nodeId))
    .map((p) => ({
      nodeId: p.nodeId,
      code: deviceCode(p.nodeId),
      firstSeen: num(p.firstSeen),
      lastSeen: num(p.lastSeen),
      refused: num(p.refused),
      ...helloText(p),
    }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
  return { pending, seen };
}

const peopleFile = (allowFile) => path.join(path.dirname(allowFile), DEVICE_PEOPLE_FILE_NAME);

async function readPeople(file) {
  const book = await readJsonObjectSafe(file, {});
  const people = book.people && typeof book.people === "object" && !Array.isArray(book.people) ? book.people : {};
  return Object.fromEntries(Object.entries(people).filter(([nodeId, person]) => NODE_ID.test(nodeId) && PUBKEY.test(String(person))));
}

/** Read-modify-write the people file under its lock; `change(people)` edits it in place. */
async function updatePeople(file, change) {
  return withFileLock(file, async () => {
    const people = await readPeople(file);
    change(people);
    await writeAtomic(file, `${JSON.stringify({ version: 1, people }, null, 2)}\n`);
  });
}

/**
 * Record whose device `nodeId` is (`person`, a member's pubkey), or forget it
 * (`person` null: the owner's own). Only the pubkey is kept; the app shows
 * the person's current name from their profile.
 */
export async function setDevicePerson({ home }, nodeId, person) {
  const id = String(nodeId ?? "").toLowerCase();
  if (!NODE_ID.test(id)) throw new Error("Give the device's node id");
  const who = person === null || person === undefined ? null : String(person).toLowerCase();
  if (who !== null && !PUBKEY.test(who)) throw new Error("Give the person's pubkey (64 hex characters)");
  const settings = await readGatewaySettings({ home });
  const file = peopleFile(settings.allowFile);
  if (who === null && !(id in (await readPeople(file)))) return;
  await updatePeople(file, (people) => {
    if (who) people[id] = who;
    else delete people[id];
  });
}

/** Everything the Devices list shows. */
export async function listDevices({ home, env = process.env, uid = process.getuid?.() }) {
  const settings = await readGatewaySettings({ home });
  const text = await readText(settings.allowFile);
  const { devices } = parseAllowFile(text ?? "", settings.allowFile);
  const approvedIds = new Set(devices.map((d) => d.nodeId));
  const { pending, seen } = await readPending(settings.pendingFile, approvedIds);
  const people = await readPeople(peopleFile(settings.allowFile));
  const addr = await readGatewayAddr(gatewayAddrFiles({ env, home, uid })).catch(() => null);
  return {
    gateway: { mode: settings.mode, nodeId: addr?.nodeId ?? null, allowFile: settings.allowFile },
    devices: devices.map(({ nodeId, label, added }) => ({
      nodeId,
      code: deviceCode(nodeId),
      label,
      added,
      lastSeen: Number.isFinite(seen[nodeId]) ? seen[nodeId] : null,
      ...(people[nodeId] ? { memberPubkey: people[nodeId] } : {}),
    })),
    pending,
  };
}

function matchOne(candidates, ref, what) {
  const key = String(ref ?? "").trim();
  const lower = key.toLowerCase();
  const hex = hexRef(key);
  if (!key) throw new Error(`Give a ${what}: its node id, device code or name`);
  if (hex && NODE_ID.test(hex)) return candidates.find((c) => c.nodeId === hex) ?? null;
  const byLabel = candidates.filter((c) => c.label && c.label.toLowerCase() === lower);
  const byPrefix = hex && HEX_PREFIX.test(hex) ? candidates.filter((c) => c.nodeId.startsWith(hex)) : [];
  const ids = new Set([...byLabel, ...byPrefix].map((c) => c.nodeId));
  if (ids.size > 1) {
    if (!byPrefix.length) throw new Error(`${byLabel.length} devices are named "${key}": use the device code`);
    throw new Error(`${ids.size} devices match ${key}: give more of the code`);
  }
  return byLabel[0] ?? byPrefix[0] ?? null;
}

/**
 * Approve a device: a full node id (also for one that hasn't connected yet), or
 * the device code / unique prefix of a pending one.
 */
export async function approveDevice({ home, now = Date.now() }, ref, label = "", { person = null } = {}) {
  const settings = await readGatewaySettings({ home });
  const who = person === null || person === undefined ? null : String(person).toLowerCase();
  if (who !== null && !PUBKEY.test(who)) throw new Error("Give the person's pubkey (64 hex characters)");
  const name = cleanLabel(label);
  const lower = hexRef(ref) ?? "";
  if (NODE_ID.test(lower) && !isNodeId(lower)) throw new Error("That isn't a valid node id (check for a typo)");
  let nodeId = NODE_ID.test(lower) ? lower : null;
  if (!nodeId) {
    if (!HEX_PREFIX.test(lower))
      throw new Error(`Give the device's code (all ${DEVICE_CODE_LENGTH} characters, like abcd-ef01-2345) or its full node id`);
    const text = await readText(settings.allowFile);
    const approved = new Set(parseAllowFile(text ?? "", settings.allowFile).devices.map((d) => d.nodeId));
    const { pending } = await readPending(settings.pendingFile, approved);
    const hit = matchOne(pending, ref, "pending device");
    if (!hit) {
      const already = [...approved].filter((id) => id.startsWith(lower));
      if (already.length === 1) throw new Error(`Device ${deviceCode(already[0])} is already approved`);
      throw new Error(`No waiting device has code ${deviceCode(lower)}. It shows up here after it tries to connect.`);
    }
    nodeId = hit.nodeId;
  }
  const result = await updateAllowFile(settings.allowFile, ({ lines, devices }, created) => {
    if (devices.some((d) => d.nodeId === nodeId)) throw new Error(`Device ${deviceCode(nodeId)} is already approved`);
    const added = today(now);
    return {
      lines: [...(created || !lines.length ? ALLOW_HEADER : lines), deviceLine(nodeId, name, added)],
      result: { nodeId, code: deviceCode(nodeId), label: name, added, mode: settings.mode },
    };
  });
  // A device approved without a person is the owner's, even if it once was someone else's.
  await setDevicePerson({ home }, nodeId, who);
  return who ? { ...result, memberPubkey: who } : result;
}

/** No approved device matched `ref`: say why a short code can't (as approve does). */
function noApprovedMatch(ref) {
  const key = String(ref ?? "").trim();
  const hex = hexRef(key);
  if (hex && hex.length < DEVICE_CODE_LENGTH)
    return new Error(`Give the device's code (all ${DEVICE_CODE_LENGTH} characters, like abcd-ef01-2345), its full node id or its name`);
  return new Error(`No approved device matches ${key}`);
}

/** Remove an approved device (node id, code or name). Its open connection closes within ~5 s in enforce mode. */
export async function removeDevice({ home }, ref) {
  const settings = await readGatewaySettings({ home });
  const result = await updateAllowFile(settings.allowFile, ({ lines, devices }) => {
    const hit = matchOne(devices, ref, "device");
    if (!hit) throw noApprovedMatch(ref);
    // Every line with that id: the gateway admits it while any one is left.
    const drop = new Set(devices.filter((d) => d.nodeId === hit.nodeId).map((d) => d.index));
    return {
      lines: lines.filter((_, i) => !drop.has(i)),
      result: { nodeId: hit.nodeId, code: deviceCode(hit.nodeId), label: hit.label, mode: settings.mode },
    };
  });
  await setDevicePerson({ home }, result.nodeId, null);
  return result;
}

/** Rename an approved device (node id, code or name); keeps its approval date. */
export async function renameDevice({ home, now = Date.now() }, ref, label) {
  const settings = await readGatewaySettings({ home });
  const name = cleanLabel(label);
  return updateAllowFile(settings.allowFile, ({ lines, devices }) => {
    const hit = matchOne(devices, ref, "device");
    if (!hit) throw noApprovedMatch(ref);
    const next = [...lines];
    next[hit.index] = deviceLine(hit.nodeId, name, hit.added ?? today(now));
    return { lines: next, result: { nodeId: hit.nodeId, code: deviceCode(hit.nodeId), label: name } };
  });
}
