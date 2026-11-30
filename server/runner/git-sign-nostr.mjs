#!/usr/bin/env node
// git-sign-nostr — NIP-GS git object signing & verification with Nostr keys.
//
// Standalone Node/ESM port of upstream block/buzz crates/git-sign-nostr.
// Compatible with git's `gpg.x509.program` interface:
//   - Sign:   git-sign-nostr --status-fd=2 -bsau <keyid>
//   - Verify: git-sign-nostr --status-fd=1 --verify <sigfile> -

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "../noble.mjs";

export const DOMAIN_SEPARATOR = "nostr:git:v1:";
export const ARMOR_BEGIN = "-----BEGIN SIGNED MESSAGE-----";
export const ARMOR_END = "-----END SIGNED MESSAGE-----";
const MAX_PAYLOAD = 100 * 1024 * 1024;
const MAX_SIG_FILE = 8 * 1024;
const MAX_JSON_DECODED = 2048;
const MAX_BASE64_LINE = 4096;
const MAX_KEYFILE = 1024;
const MAX_AUTH_TAG = 1024;
const GNUPG_PREFIX = "[GNUPG:] ";
const HEX64_LOWER = /^[0-9a-f]{64}$/;
const HEX128_LOWER = /^[0-9a-f]{128}$/;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_MAP = new Map([...BECH32_CHARSET].map((c, i) => [c, i]));
const textEncoder = new TextEncoder();

function bech32Polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3][i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data, from, to, pad = true) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >>> from) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    return null;
  }
  return out;
}

export function bech32Decode(str) {
  if (typeof str !== "string" || str.length < 8 || str.length > 256) return null;
  const hasLower = /[a-z]/.test(str);
  const hasUpper = /[A-Z]/.test(str);
  if (hasLower && hasUpper) return null;
  const lower = str.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) return null;
  const hrp = lower.slice(0, sep);
  const dataPart = lower.slice(sep + 1);
  const words = [];
  for (const ch of dataPart) {
    const val = BECH32_MAP.get(ch);
    if (val === undefined) return null;
    words.push(val);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...words]) !== 1) return null;
  const payload = convertBits(words.slice(0, -6), 5, 8, false);
  if (!payload) return null;
  return { hrp, bytes: new Uint8Array(payload) };
}

export function normalizeKeyId(keyId) {
  const trimmed = String(keyId ?? "").trim();
  if (trimmed.toLowerCase().startsWith("npub1")) {
    const decoded = bech32Decode(trimmed);
    if (decoded && decoded.hrp === "npub" && decoded.bytes.length === 32) {
      return bytesToHex(decoded.bytes);
    }
    return null;
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

export function parseSecretKey(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.toLowerCase().startsWith("nsec1")) {
    const decoded = bech32Decode(trimmed);
    if (!decoded || decoded.hrp !== "nsec" || decoded.bytes.length !== 32) {
      throw new Error("invalid nostr private key: malformed nsec");
    }
    return decoded.bytes;
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return hexToBytes(trimmed.toLowerCase());
  throw new Error("invalid nostr private key: expected 64-char hex or nsec1...");
}

function parseDecimalU32(s) {
  if (!s || s.startsWith("+") || s.startsWith("-")) return null;
  if (s.length > 1 && s.startsWith("0")) return null;
  if (!/^[0-9]+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
  return n;
}

export function validateConditions(conditions) {
  if (typeof conditions !== "string") return false;
  if (conditions === "") return true;
  for (const clause of conditions.split("&")) {
    if (!clause) return false;
    let ok = false;
    if (clause.startsWith("kind=")) {
      const n = parseDecimalU32(clause.slice(5));
      ok = n !== null && n <= 65535;
    } else if (clause.startsWith("created_at<")) {
      ok = parseDecimalU32(clause.slice(11)) !== null;
    } else if (clause.startsWith("created_at>")) {
      ok = parseDecimalU32(clause.slice(11)) !== null;
    }
    if (!ok) return false;
  }
  return true;
}

export function enforceConditions(conditions, t) {
  if (!conditions) return null;
  for (const clause of conditions.split("&")) {
    if (clause.startsWith("created_at<")) {
      const limit = parseDecimalU32(clause.slice(11));
      if (limit !== null && t >= limit) return `timestamp ${t} violates auth tag constraint created_at<${limit}`;
    } else if (clause.startsWith("created_at>")) {
      const limit = parseDecimalU32(clause.slice(11));
      if (limit !== null && t <= limit) return `timestamp ${t} violates auth tag constraint created_at>${limit}`;
    }
  }
  return null;
}

function hasKindClause(conditions) {
  return Boolean(conditions) && conditions.split("&").some((c) => c.startsWith("kind="));
}

export function verifyOa(agentPkHex, oa) {
  const [ownerPkHex, conditions, ownerSigHex] = oa;
  if (!HEX64_LOWER.test(ownerPkHex) || !HEX128_LOWER.test(ownerSigHex)) return false;
  try {
    const preimage = textEncoder.encode(`nostr:agent-auth:${agentPkHex}:${conditions}`);
    const digest = sha256(preimage);
    return schnorr.verify(hexToBytes(ownerSigHex), digest, hexToBytes(ownerPkHex));
  } catch {
    return false;
  }
}

/**
 * Compute NIP-GS signing hash:
 * SHA-256("nostr:git:v1:" || decimal(t) || ":" || oa_binding || payload)
 */
export function computeSigningHash(timestamp, oa, payload) {
  const payloadBytes = payload instanceof Uint8Array ? payload : Buffer.from(payload);
  const prefixParts = [`${DOMAIN_SEPARATOR}${timestamp}:`];
  if (oa) prefixParts.push(`${oa[0]}:${oa[1]}:${oa[2]}:`);
  const prefix = textEncoder.encode(prefixParts.join(""));
  const combined = new Uint8Array(prefix.length + payloadBytes.length);
  combined.set(prefix, 0);
  combined.set(payloadBytes, prefix.length);
  return sha256(combined);
}

/** Canonical compact JSON envelope with deterministic field order: v, pk, sig, t[, oa]. */
export function buildEnvelope(pk, sig, t, oa = null) {
  if (oa) {
    return `{"v":1,"pk":"${pk}","sig":"${sig}","t":${t},"oa":["${oa[0]}","${oa[1]}","${oa[2]}"]}`;
  }
  return `{"v":1,"pk":"${pk}","sig":"${sig}","t":${t}}`;
}

export function armor(jsonBytes) {
  const buf = Buffer.isBuffer(jsonBytes) ? jsonBytes : Buffer.from(jsonBytes);
  return `${ARMOR_BEGIN}\n${buf.toString("base64")}\n${ARMOR_END}\n`;
}

export function parseArmor(content) {
  if (typeof content !== "string" || !content.endsWith("\n")) {
    throw new Error("armor must end with a newline");
  }
  const lines = content.slice(0, -1).split("\n");
  if (lines.length !== 3) {
    throw new Error(`armor must have exactly 3 lines (BEGIN, base64, END), got ${lines.length}`);
  }
  if (lines[0] !== ARMOR_BEGIN) throw new Error("missing or malformed BEGIN marker");
  if (lines[2] !== ARMOR_END) throw new Error("missing or malformed END marker");
  for (let i = 0; i < lines.length; i++) {
    if (/[ \t\r]$/.test(lines[i])) throw new Error(`trailing whitespace on line ${i + 1}`);
  }
  return lines[1];
}

function hasNonStringWhitespace(str) {
  let inString = false;
  let escape = false;
  for (const ch of str) {
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      return true;
    }
  }
  return false;
}

function extractPkBestEffort(jsonStr) {
  const marker = '"pk":"';
  const idx = jsonStr.indexOf(marker);
  if (idx < 0) return null;
  const candidate = jsonStr.slice(idx + marker.length, idx + marker.length + 64);
  return HEX64_LOWER.test(candidate) ? candidate : null;
}

export function parseEnvelope(jsonStr) {
  let obj;
  try {
    obj = JSON.parse(jsonStr);
  } catch (error) {
    throw new Error(`invalid JSON: ${error.message}`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("JSON must be an object");
  const allowed = new Set(["v", "pk", "sig", "t", "oa"]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`unknown key in v=1 envelope: ${JSON.stringify(key)}`);
  }
  if (!Number.isInteger(obj.v)) throw new Error("v must be an integer");
  if (obj.v !== 1) throw new Error(`unsupported version: ${obj.v}`);
  if (typeof obj.pk !== "string" || !HEX64_LOWER.test(obj.pk)) throw new Error("pk must be 64 lowercase hex chars");
  if (typeof obj.sig !== "string" || !HEX128_LOWER.test(obj.sig)) throw new Error("sig must be 128 lowercase hex chars");
  if (!Number.isInteger(obj.t) || obj.t < 0 || obj.t > 0xffffffff) throw new Error("t out of range");

  let oa = null;
  if (Object.hasOwn(obj, "oa")) {
    if (!Array.isArray(obj.oa) || obj.oa.length !== 3) throw new Error("oa must be an array of 3 strings");
    const [owner, conditions, ownerSig] = obj.oa;
    if (typeof owner !== "string" || !HEX64_LOWER.test(owner)) throw new Error("oa[0] must be 64 lowercase hex chars");
    if (typeof conditions !== "string" || !validateConditions(conditions)) {
      throw new Error("oa[1] conditions contain invalid characters");
    }
    if (typeof ownerSig !== "string" || !HEX128_LOWER.test(ownerSig)) throw new Error("oa[2] must be 128 lowercase hex chars");
    if (owner === obj.pk) throw new Error("oa[0] (owner) must not equal pk (self-attestation)");
    oa = [owner, conditions, ownerSig];
  }
  return { pk: obj.pk, sig: obj.sig, t: obj.t, oa };
}

export function signPayload({ secretKey, payload, timestamp = Math.floor(Date.now() / 1000), oa = null, keyId = "" }) {
  const skBytes = secretKey instanceof Uint8Array ? secretKey : parseSecretKey(secretKey);
  const pkHex = bytesToHex(schnorr.getPublicKey(skBytes));
  if (keyId) {
    const expectedHex = normalizeKeyId(keyId);
    if (!expectedHex) {
      throw new Error(`signing key argument (${keyId}) is not a recognized key format (expected 64-char hex or npub1...)`);
    }
    if (expectedHex !== pkHex) {
      throw new Error(`signing key argument (${keyId}) does not match loaded key (${pkHex})`);
    }
  }
  if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) {
    throw new Error(`timestamp ${timestamp} exceeds NIP-GS u32 range`);
  }
  if (oa) {
    if (oa[0] === pkHex) throw new Error("auth tag owner (oa[0]) must not equal signing key (self-attestation)");
    if (!verifyOa(pkHex, oa)) throw new Error("auth tag owner signature (oa[2]) verification failed");
    const violation = enforceConditions(oa[1], timestamp);
    if (violation) throw new Error(`auth tag conditions not satisfied: ${violation}`);
  }
  const hash = computeSigningHash(timestamp, oa, payload);
  const sigHex = bytesToHex(schnorr.sign(hash, skBytes));
  const json = buildEnvelope(pkHex, sigHex, timestamp, oa);
  return { pk: pkHex, sig: sigHex, t: timestamp, oa, json, armored: armor(json) };
}

export function verifySignature({ sigContent, payload }) {
  const b64 = parseArmor(sigContent);
  if (b64.length > MAX_BASE64_LINE) throw Object.assign(new Error(`base64 line exceeds ${MAX_BASE64_LINE} bytes`), { kind: "errsig" });
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw Object.assign(new Error("invalid base64"), { kind: "errsig" });
  }
  const decoded = Buffer.from(b64, "base64");
  if (decoded.length > MAX_JSON_DECODED) throw Object.assign(new Error(`decoded JSON exceeds ${MAX_JSON_DECODED} bytes`), { kind: "errsig" });
  const jsonStr = decoded.toString("utf8");
  const earlyPk = extractPkBestEffort(jsonStr);
  if (hasNonStringWhitespace(jsonStr)) {
    throw Object.assign(new Error("JSON contains whitespace outside string values"), { kind: "errsig", pk: earlyPk });
  }
  let envelope;
  try {
    envelope = parseEnvelope(jsonStr);
  } catch (error) {
    throw Object.assign(error, { kind: "errsig", pk: earlyPk });
  }
  const reconstructed = buildEnvelope(envelope.pk, envelope.sig, envelope.t, envelope.oa);
  if (reconstructed !== jsonStr) {
    throw Object.assign(new Error("JSON is not in canonical form"), { kind: "errsig", pk: envelope.pk });
  }
  const hash = computeSigningHash(envelope.t, envelope.oa, payload);
  let validSig = false;
  try {
    validSig = schnorr.verify(hexToBytes(envelope.sig), hash, hexToBytes(envelope.pk));
  } catch {
    validSig = false;
  }
  if (!validSig) {
    throw Object.assign(new Error("BIP-340 signature verification failed"), { kind: "badsig", pk: envelope.pk });
  }
  let oaStatus = "none";
  if (envelope.oa) {
    if (!verifyOa(envelope.pk, envelope.oa)) oaStatus = "invalid_signature";
    else if (enforceConditions(envelope.oa[1], envelope.t)) oaStatus = "expired";
    else oaStatus = "valid";
  }
  return { valid: true, envelope, oaStatus };
}

function gitConfig(key, { strict = false, env = process.env } = {}) {
  const cleanEnv = { ...env };
  delete cleanEnv.NOSTR_PRIVATE_KEY;
  delete cleanEnv.BUZZ_PRIVATE_KEY;
  try {
    const stdout = execFileSync("git", ["config", "--get", key], {
      env: cleanEnv,
      encoding: "utf8",
      maxBuffer: MAX_SIG_FILE + 1,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch (error) {
    if (error?.status === 1) return null;
    if (strict) throw new Error(`git config --get ${key} failed: ${error.message}`);
    return null;
  }
}

function readKeyfileSecure(filePath) {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) throw new Error(`keyfile ${filePath} is a symlink (not allowed)`);
  if (!lstat.isFile()) throw new Error(`keyfile ${filePath} is not a regular file`);
  if (process.platform !== "win32") {
    const mode = lstat.mode & 0o777;
    if (mode & 0o177) {
      throw new Error(`keyfile ${filePath} has insecure permissions ${mode.toString(8).padStart(4, "0")} (expected 0600 or 0400)`);
    }
    if (typeof process.getuid === "function" && lstat.uid !== process.getuid()) {
      throw new Error(`keyfile ${filePath} is owned by uid ${lstat.uid} but current uid is ${process.getuid()}`);
    }
  }
  if (lstat.size > MAX_KEYFILE) throw new Error(`keyfile ${filePath} exceeds ${MAX_KEYFILE} byte limit`);
  return fs.readFileSync(filePath, "utf8").trim();
}

function loadKey(env = process.env) {
  for (const name of ["NOSTR_PRIVATE_KEY", "BUZZ_PRIVATE_KEY"]) {
    const val = env[name];
    if (typeof val === "string" && val.length > 0) {
      if (Buffer.byteLength(val) > 128) throw new Error(`${name} exceeds 128-byte size limit`);
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  const keyfile = gitConfig("nostr.keyfile", { env });
  if (!keyfile) throw new Error("no key available: set NOSTR_PRIVATE_KEY, BUZZ_PRIVATE_KEY, or git config nostr.keyfile");
  return readKeyfileSecure(keyfile);
}

function loadAuthTag(env = process.env) {
  const jsonStr = (env.BUZZ_AUTH_TAG && env.BUZZ_AUTH_TAG.length > 0)
    ? env.BUZZ_AUTH_TAG
    : gitConfig("nostr.authtag", { strict: true, env });
  if (!jsonStr) return null;
  if (Buffer.byteLength(jsonStr) > MAX_AUTH_TAG) throw new Error(`auth tag exceeds ${MAX_AUTH_TAG}-byte size limit`);
  let arr;
  try { arr = JSON.parse(jsonStr); }
  catch (error) { throw new Error(`BUZZ_AUTH_TAG is not valid JSON: ${error.message}`); }
  if (!Array.isArray(arr) || arr.length !== 4) throw new Error("BUZZ_AUTH_TAG must be a 4-element JSON array");
  if (arr[0] !== "auth") throw new Error('BUZZ_AUTH_TAG[0] must be "auth"');
  const [, owner, conditions, sig] = arr;
  if (typeof owner !== "string" || !HEX64_LOWER.test(owner)) throw new Error("BUZZ_AUTH_TAG owner must be 64 lowercase hex chars");
  if (typeof conditions !== "string" || !validateConditions(conditions)) throw new Error("BUZZ_AUTH_TAG conditions contain invalid characters");
  if (typeof sig !== "string" || !HEX128_LOWER.test(sig)) throw new Error("BUZZ_AUTH_TAG signature must be 128 lowercase hex chars");
  return [owner, conditions, sig];
}

function parseCliArgs(argv) {
  let statusFd = null;
  let verifyFile = null;
  let signKey = null;
  let sawStdinDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--status-fd=")) {
      const fd = Number.parseInt(arg.slice(12), 10);
      if (!Number.isInteger(fd) || fd < 1) throw new Error(`invalid --status-fd value: ${arg.slice(12)}`);
      statusFd = fd;
    } else if (arg === "--status-fd") {
      if (i + 1 >= argv.length) throw new Error("--status-fd requires a value");
      const fd = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(fd) || fd < 1) throw new Error(`invalid --status-fd value: ${argv[i]}`);
      statusFd = fd;
    } else if (arg === "--verify") {
      if (verifyFile !== null) throw new Error("--verify specified more than once");
      if (signKey !== null) throw new Error("cannot specify both -bsau and --verify");
      if (i + 1 >= argv.length) throw new Error("--verify requires a file argument");
      verifyFile = argv[++i];
    } else if (arg === "-bsau") {
      if (signKey !== null) throw new Error("-bsau specified more than once");
      if (verifyFile !== null) throw new Error("cannot specify both -bsau and --verify");
      if (i + 1 >= argv.length) throw new Error("-bsau requires a key argument");
      signKey = argv[++i];
    } else if (arg === "-") {
      sawStdinDash = true;
    }
  }
  if (verifyFile !== null) {
    if (!sawStdinDash) throw new Error("--verify requires a trailing `-` argument (stdin marker)");
    return { mode: "verify", sigFile: verifyFile, statusFd };
  }
  if (signKey !== null) {
    return { mode: "sign", keyId: signKey, statusFd };
  }
  throw new Error("must specify either -bsau <key> (sign) or --verify <file> (verify)");
}

function writeStatus(fd, line, { critical = false } = {}) {
  const target = fd ?? 2;
  const text = `${GNUPG_PREFIX}${line}\n`;
  try {
    fs.writeSync(target, text);
  } catch (error) {
    if (critical) throw new Error(`failed to write status line: ${error.message}`);
  }
}

function readStdinBounded() {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(65536);
  while (true) {
    let n = 0;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (error) {
      if (error?.code === "EAGAIN") continue;
      if (error?.code === "EOF") break;
      throw error;
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_PAYLOAD) throw new Error(`payload exceeds ${MAX_PAYLOAD / (1024 * 1024)} MB limit`);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

function timestampToDate(t) {
  return new Date(t * 1000).toISOString().slice(0, 10);
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }

  const effectiveFd = args.mode === "sign" && args.statusFd === 1 ? 2 : args.statusFd;

  if (args.mode === "sign") {
    try {
      const rawKey = loadKey(env);
      const oa = loadAuthTag(env);
      if (oa && hasKindClause(oa[1])) {
        process.stderr.write("warning: auth tag contains kind= constraints which are not enforced in git signing context\n");
      }
      const payload = readStdinBounded();
      const signed = signPayload({ secretKey: rawKey, payload, oa, keyId: args.keyId });
      fs.writeSync(1, signed.armored);
      writeStatus(effectiveFd, "BEGIN_SIGNING");
      writeStatus(effectiveFd, `SIG_CREATED D 8 1 00 ${signed.t} ${signed.pk}`);
      return 0;
    } catch (error) {
      process.stderr.write(`error: ${error.message}\n`);
      return 1;
    }
  }

  // Verify mode
  try {
    const stat = fs.statSync(args.sigFile);
    if (!stat.isFile()) throw new Error(`signature file ${args.sigFile} is not a regular file`);
    if (stat.size > MAX_SIG_FILE) throw new Error(`signature file ${args.sigFile} exceeds ${MAX_SIG_FILE} byte limit`);
    const sigContent = fs.readFileSync(args.sigFile, "utf8");
    const payload = readStdinBounded();
    const { envelope, oaStatus } = verifySignature({ sigContent, payload });
    const configuredKey = gitConfig("user.signingkey", { env });
    const trust = configuredKey && normalizeKeyId(configuredKey) === envelope.pk ? "TRUST_FULLY" : "TRUST_UNDEFINED";
    const dateStr = timestampToDate(envelope.t);
    writeStatus(effectiveFd, "NEWSIG", { critical: true });
    writeStatus(effectiveFd, `GOODSIG ${envelope.pk} ${envelope.pk}`, { critical: true });
    writeStatus(effectiveFd, `VALIDSIG ${envelope.pk} ${dateStr} ${envelope.t} 0 - - - - - ${envelope.pk}`, { critical: true });
    writeStatus(effectiveFd, `${trust} 0 shell`, { critical: true });
    writeStatus(effectiveFd, "NOTATION_NAME nostr-trust-model", { critical: true });
    writeStatus(effectiveFd, "NOTATION_DATA advisory-config-match-only", { critical: true });
    writeStatus(effectiveFd, "NOTATION_NAME nostr-oa-status", { critical: true });
    writeStatus(effectiveFd, `NOTATION_DATA ${oaStatus}`, { critical: true });
    if (envelope.oa) {
      writeStatus(effectiveFd, "NOTATION_NAME nostr-oa-owner", { critical: true });
      writeStatus(effectiveFd, `NOTATION_DATA ${envelope.oa[0]}`, { critical: true });
    }
    return 0;
  } catch (error) {
    if (error?.kind === "badsig" && error.pk) {
      writeStatus(effectiveFd, "NEWSIG");
      writeStatus(effectiveFd, `BADSIG ${error.pk} ${error.pk}`);
    } else {
      writeStatus(effectiveFd, `ERRSIG ${error?.pk || "0000000000000000"} 0 0 00 0 9`);
    }
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  process.exit(runCli());
}
