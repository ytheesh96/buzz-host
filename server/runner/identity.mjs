import { signEvent as signNostrEvent } from "../attention-relay.mjs";
import { bech32Npub } from "./prompt/format.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_GIT_USER_NAME_CHARS = 80;
const AUTHOR_COMMITTER_KEYS = ["author.name", "author.email", "committer.name", "committer.email"];
const MANAGED_IDENTITY_KEYS = [
  "user.name",
  "user.email",
  "gpg.format",
  "gpg.x509.program",
  "commit.gpgSign",
  "tag.gpgSign",
  "user.signingkey",
  "nostr.keyfile",
];

function splitConfigKey(key) {
  const first = key.indexOf(".");
  if (first < 0) return null;
  const section = key.slice(0, first);
  const rest = key.slice(first + 1);
  const last = rest.lastIndexOf(".");
  if (last < 0) return { section, subsection: null, variable: rest };
  return { section, subsection: rest.slice(0, last), variable: rest.slice(last + 1) };
}

function sameConfigKey(a, b) {
  const pa = splitConfigKey(a);
  const pb = splitConfigKey(b);
  if (!pa || !pb) return false;
  return (
    pa.section.toLowerCase() === pb.section.toLowerCase() &&
    pa.subsection === pb.subsection &&
    pa.variable.toLowerCase() === pb.variable.toLowerCase()
  );
}

function isConfigInclude(key) {
  const parsed = splitConfigKey(key);
  if (!parsed) return false;
  const sec = parsed.section.toLowerCase();
  const variable = parsed.variable.toLowerCase();
  if (parsed.subsection === null) return sec === "include" && variable === "path";
  return sec === "includeif" && variable === "path";
}

function isControlChar(cp) {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

/** Exact 21 Unicode general category Cf ranges matching upstream git.rs. */
function isUnicodeFormat(cp) {
  return (
    cp === 0x00ad ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    (cp >= 0x0890 && cp <= 0x0891) ||
    cp === 0x08e2 ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

function isGitCrud(ch) {
  const cp = ch.codePointAt(0);
  if (cp <= 0x20) return true;
  return ch === '"' || ch === "'" || ch === "," || ch === ":" || ch === ";" || ch === "<" || ch === ">" || ch === "\\";
}

function configEntries(env = process.env) {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  if (!Number.isInteger(count) || count < 0 || count > 1024) throw new Error("invalid GIT_CONFIG_COUNT");
  const entries = [];
  for (let i = 0; i < count; i++) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (typeof key !== "string" || typeof value !== "string") throw new Error(`missing GIT_CONFIG_KEY/VALUE_${i}`);
    entries.push([key, value]);
  }
  return entries;
}

function gitKeyPairs(entries) {
  const env = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

function sanitizeGitUserName(raw) {
  const words = String(raw ?? "")
    .split(/\s+/)
    .map((word) =>
      [...word]
        .filter((ch) => {
          const cp = ch.codePointAt(0);
          return !isControlChar(cp) && !isUnicodeFormat(cp) && ch !== "<" && ch !== ">";
        })
        .join(""),
    )
    .filter(Boolean);
  const collapsed = words.join(" ");
  const truncated = [...collapsed].slice(0, MAX_GIT_USER_NAME_CHARS).join("").trimEnd();
  return [...truncated].some((ch) => !isGitCrud(ch)) ? truncated : null;
}

function safeName(raw, fallback) {
  return sanitizeGitUserName(raw) ?? fallback;
}

function relayGitUrl(relayUrl) {
  let url;
  try { url = new URL(relayUrl); } catch { throw new Error("invalid relay URL for git identity"); }
  if (!["wss:", "https:", "ws:", "http:"].includes(url.protocol)) throw new Error("unsupported Git relay URL scheme");
  url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function parseGitIdentityMode(raw) {
  if (raw === undefined || raw === null) return "agent";
  if (raw === "agent" || raw === "user") return raw;
  throw new Error(`BUZZ_GIT_IDENTITY must be \`agent\` or \`user\`, got ${JSON.stringify(raw)}`);
}

export function gitEnv(profile = {}, env = process.env) {
  const mode = parseGitIdentityMode(profile.identityMode ?? env.BUZZ_GIT_IDENTITY);
  const pubkey = String(profile.pubkey ?? profile.publicKey ?? env.BUZZ_HOST_AGENT ?? "").toLowerCase();
  const relayUrl = profile.relayUrl ?? profile.relay ?? env.BUZZ_RELAY_URL ?? "";
  const keyfile = profile.keyfile ?? profile.keyfilePath ?? "";
  if (!HEX64.test(pubkey)) throw new Error("git identity requires a 64-hex agent public key");
  if (!keyfile) throw new Error("git identity requires a private keyfile path");
  const relay = relayGitUrl(relayUrl);
  const relayHost = new URL(relay).hostname;
  const host = !relayHost || relayHost.startsWith("localhost") || relayHost.startsWith("127.") ? "buzz" : relayHost;
  const npub = profile.npub ?? bech32Npub(pubkey);
  const managed = mode === "agent"
    ? [
        ["user.name", safeName(profile.displayName ?? profile.name ?? env.BUZZ_ACP_DISPLAY_NAME, npub)],
        ["user.email", `${pubkey}@${host}`],
        ["gpg.format", "x509"],
        ["gpg.x509.program", "git-sign-nostr"],
        ["commit.gpgSign", "true"],
        ["tag.gpgSign", "true"],
        ["user.signingkey", pubkey],
        ["nostr.keyfile", keyfile],
      ]
    : [["nostr.keyfile", keyfile]];
  const scope = `credential.${relay}/git`;
  let entries = configEntries(env);
  if (mode === "user") {
    entries = entries.filter(
      ([key]) =>
        !isConfigInclude(key) &&
        !AUTHOR_COMMITTER_KEYS.some((k) => sameConfigKey(k, key)) &&
        !MANAGED_IDENTITY_KEYS.some((k) => sameConfigKey(k, key)),
    );
  } else {
    entries = entries.filter(([key]) => !MANAGED_IDENTITY_KEYS.some((k) => sameConfigKey(k, key)));
  }
  entries.push([`${scope}.helper`, ""], [`${scope}.helper`, "nostr"], [`${scope}.useHttpPath`, "true"], ...managed);
  const privateKey = profile.privateKey ?? env.BUZZ_PRIVATE_KEY ?? "";
  return {
    ...gitKeyPairs(entries),
    GIT_TERMINAL_PROMPT: "0",
    BUZZ_GIT_IDENTITY: mode,
    ...(privateKey ? { BUZZ_PRIVATE_KEY: privateKey } : {}),
    BUZZ_RELAY_URL: relayUrl,
  };
}

export function signEvent(secretKey, event) {
  return signNostrEvent(secretKey, event);
}

export function loadIdentity(config = {}) {
  const privateKey = config.privateKey ?? process.env.BUZZ_PRIVATE_KEY ?? "";
  const ownerPubkey = config.ownerPubkey ?? process.env.BUZZ_ACP_AGENT_OWNER ?? "";
  const agentPubkey = config.agentPubkey ?? process.env.BUZZ_HOST_AGENT ?? "";
  const relayUrl = config.relayUrl ?? process.env.BUZZ_RELAY_URL ?? "";
  if (!/^[0-9a-f]{64}$/i.test(privateKey.trim())) throw new Error("BUZZ_PRIVATE_KEY must be 64-char hex");
  if (!HEX64.test(String(agentPubkey).toLowerCase())) throw new Error("BUZZ_HOST_AGENT must be a 64-hex pubkey");
  if (!HEX64.test(String(ownerPubkey).toLowerCase())) throw new Error("BUZZ_ACP_AGENT_OWNER must be a 64-hex pubkey");
  return { privateKey: privateKey.trim().toLowerCase(), agentPubkey: agentPubkey.toLowerCase(), ownerPubkey: ownerPubkey.toLowerCase(), relayUrl };
}

export { relayGitUrl, safeName, sanitizeGitUserName, isUnicodeFormat, isGitCrud, sameConfigKey };
