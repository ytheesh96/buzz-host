#!/usr/bin/env node
// Guardrails for this public repository. Each check turns a rule that used to
// live only in agent briefs into something CI (and an optional pre-push hook)
// enforces. Zero dependencies: Node and git only. The same file lives in
// buzz-app and buzz-host; keep the copies identical.
//
//   node .github/guard/guard.mjs --base <rev> --head <rev> [options]
//
// Options:
//   --upstream <ref>    Commits reachable from <ref> are someone else's history
//                       (upstream syncs) and are never checked.
//   --hot-files         Warn when the range deletes or moves most of a file that
//                       <upstream> changed in the last 90 days.
//   --email <address>   Required author and committer email.
//   --name <name>       Required author and committer name.
//   --denylist <path>   Extra literals to refuse, one per line (default
//                       ~/.config/buzz-guard/denylist). BUZZ_GUARD_DENYLIST, if
//                       set, adds more (newline separated).
//   --web-flow-names    Don't apply the private denylist to the author and
//                       committer NAME of web-flow commits (squash merges and
//                       web edits carry the account's GitHub display name).
//                       Every other rule still applies to them.
//   --verify-exempt     Accept the GitHub web-flow committer and the Actions
//                       bot only when GitHub reports the commit as verified
//                       (needs GITHUB_TOKEN and GITHUB_REPOSITORY; CI only).
//   --cwd <dir>         Repository to check (default: the current directory).
//
// PR_TITLE, PR_BODY and PR_BRANCH, when set, are scanned for leaks too.
//
// Output never repeats a leaked value: CI logs of a public repo are public.
// That includes the identity of a rejected commit: the most likely wrong
// identity is a machine's default, which names the machine.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_EMAIL = "220277619+ytheesh96@users.noreply.github.com";
export const DEFAULT_NAME = "ytheesh96";

// Commits GitHub itself makes (web edits, squash merges, "Update branch") and
// workflow bots. Both are free-text fields, so CI also asks GitHub whether the
// commit is verified (--verify-exempt).
const WEB_FLOW_COMMITTER = "noreply@github.com";
const ALLOWED_BOTS = new Set([
  "41898282+github-actions[bot]@users.noreply.github.com",
]);

const inActions = process.env.GITHUB_ACTIONS === "true";

// ---------------------------------------------------------------------------
// Leak rules

const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const SECRET_RULES = [
  { id: "nostr-secret-key", re: /\bnsec1[02-9ac-hj-np-z]{58}\b/g },
  {
    id: "github-token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  { id: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  {
    id: "openai-key",
    re: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/g,
  },
  {
    id: "tailscale-key",
    re: /\btskey-[a-z]+-[A-Za-z0-9]{6,}(?:-[A-Za-z0-9]+)*/g,
  },
  { id: "private-key-block", re: PRIVATE_KEY_RE },
];
// A raw 64-hex Nostr secret key looks like any event id or pubkey, so it only
// counts on a line that talks about a secret or private key.
const HEX_KEY_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi;
const SECRET_CONTEXT_RE =
  /nsec|secret|priv(?:ate)?[_ -]?key|seckey|\bsk\b|PRIVATE_KEY/i;

const TAILNET_RE =
  /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
// Tailnet labels that are obviously made up: tail, tailnet, tail0000, tail1234.
const PLACEHOLDER_TAILNET_RE =
  /^(?:tail|tailnet|tailx+|tail(\d)\1{3,}|tail1234(?:5|56)?|your-.*|.*example.*)$/i;
// Made-up single-label names (box.ts.net). Any other single label is the
// tailnet's own MagicDNS suffix, so only these pass.
const PLACEHOLDER_TAILNET_HOSTS = new Set([
  "box",
  "host",
  "hostname",
  "machine",
  "my-host",
  "myhost",
  "server",
]);
const GMAIL_RE = /\b[a-z0-9._%+-]+@(?:gmail|googlemail)\.com\b/gi;
// Not part of a longer dotted run. A CIDR suffix (group 5) is captured, so a
// range (`8.34.0.0/16`) can pass while a tailnet host in AllowedIPs can't.
// `http://203.0.113.9/1/x` is a path, not a range, so it is still checked.
const IPV4_RE =
  /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2}(?![\w/.]))?(?!\w|\.\d)/g;
// Candidates only; classifyIPv6 decides. The CIDR rule matches IPV4_RE's.
const IPV6_RE =
  /(?<![\w:.])([0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})(\/\d{1,3}(?![\w/.]))?(?![\w:])/gi;
// Dotted numbers that are section or version numbers: RFC 6749 4.1.2.1,
// version="6.0.0.0", a user agent's Chrome/120.0.0.0. Never applied to a
// tailnet address: no version number lands in 100.64.0.0/10.
const NOT_AN_IP_BEFORE_RE =
  /(?:§|\bRFC\s*\d+|\bsection|\bsec\.|\bversion|\bver\.)[\s"'=:]*$|\b(?:Chrome|Chromium|CriOS|Firefox|FxiOS|Safari|AppleWebKit|Mozilla|Gecko|Edg(?:A|iOS)?|OPR|Electron|Version)\/$/i;
const PLACEHOLDER_GMAIL = new Set(["example", "someone", "user", "you"]);
const WELL_KNOWN_IPS = new Set([
  "1.1.1.1",
  "1.0.0.1",
  "8.8.8.8",
  "8.8.4.4",
  "9.9.9.9",
  "1.2.3.4", // the classic dummy
  "100.100.100.100", // Tailscale MagicDNS, the same on every tailnet
]);
const WELL_KNOWN_IPV6 = new Set([
  "2001:4860:4860:0:0:0:0:8888",
  "2001:4860:4860:0:0:0:0:8844",
  "2606:4700:4700:0:0:0:0:1111",
  "2606:4700:4700:0:0:0:0:1001",
  "2620:fe:0:0:0:0:0:fe",
  "2620:fe:0:0:0:0:0:9",
  "fd7a:115c:a1e0:0:0:0:0:53", // Tailscale MagicDNS over IPv6
]);
// Fake-looking secrets in tests: sk-ant-oat01-FAKE-…, ghp_test…
const FAKE_SECRET_RE = /fake|dummy|example|not-real|test/i;
// `guard-allow: <reason>` on an added file line exempts it from the rules in
// ALLOWABLE_RULES, never from secret rules or the private denylist. For
// known-fake fixtures; the reason is for reviewers, and CI warns about each
// line it let through. It means nothing in messages, PR text or identities.
const ALLOW_RE = /guard-allow:\s*\S/;
const ALLOWABLE_RULES = new Set([
  "tailnet-host",
  "gmail-address",
  "ip-address",
]);

/** Why an IPv4 address must not be committed, or null when it's fine. */
export function classifyIPv4(a, b, c, d) {
  const o = [a, b, c, d].map(Number);
  if (o.some((n) => n > 255)) return null;
  const [p, q, r] = o;
  const ip = o.join(".");
  if (WELL_KNOWN_IPS.has(ip)) return null;
  // 5.6.7.8, 4.1.2.1: section numbers and test dummies, not hosts.
  if (o.every((n) => n < 10)) return null;
  if (p === 0 || p === 127 || p === 10 || p >= 224) return null; // this host, loopback, RFC 1918, multicast/reserved
  if (p === 172 && q >= 16 && q <= 31) return null; // RFC 1918
  if (p === 192 && q === 168) return null; // RFC 1918
  if (p === 169 && q === 254) return null; // link-local
  if (p === 192 && q === 0 && (r === 0 || r === 2)) return null; // IETF, RFC 5737
  if (p === 198 && q === 51 && r === 100) return null; // RFC 5737
  if (p === 203 && q === 0 && r === 113) return null; // RFC 5737
  if (p === 198 && (q === 18 || q === 19)) return null; // benchmarking
  // 100.64.0.0/24 stays usable as a fake tailnet address in tests: Tailscale
  // assigns from the whole /10 at random.
  if (p === 100 && q === 64 && r === 0) return null;
  if (p === 100 && q >= 64 && q <= 127)
    return "tailnet (100.64.0.0/10) address";
  return "public IP address";
}

/** Why an IPv6 address must not be committed, or null (also for non-IPs). */
export function classifyIPv6(text) {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = [...head, ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  if (halves.length === 1 ? groups.length !== 8 : groups.length > 7)
    return null;
  if (groups.length < 3) return null; // 2001::1, a::b: too short to tell
  const full = [...head, ...Array(8 - groups.length).fill("0"), ...tail].map(
    (g) => parseInt(g, 16),
  );
  if (WELL_KNOWN_IPV6.has(full.map((n) => n.toString(16)).join(":")))
    return null;
  const [p, q, r] = full;
  if (p === 0xfd7a && q === 0x115c && r === 0xa1e0) {
    // The prefix itself, and short made-up hosts (fd7a:115c:a1e0::1). Real
    // node addresses fill the low 80 bits at random.
    if (full.slice(3, 7).every((n) => n === 0)) return null;
    return "tailnet (fd7a:115c:a1e0::/48) IPv6 address";
  }
  if (p === 0x2001 && q === 0xdb8) return null; // RFC 3849 documentation
  if (p === 0x3fff && q < 0x1000) return null; // RFC 9637 documentation
  if (p >= 0x2000 && p <= 0x3fff) return "public IPv6 address";
  return null; // loopback, link-local, ULA, multicast
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Denylist literals → matchers. Word-like literals match whole words only. */
export function compileDenylist(lines) {
  return lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((term) => {
      const body = escapeRe(term);
      const pre = /^\w/.test(term) ? "(?<![A-Za-z0-9])" : "";
      const post = /\w$/.test(term) ? "(?![A-Za-z0-9])" : "";
      return new RegExp(pre + body + post, "i");
    });
}

function isPlaceholderTailnetHost(host) {
  const named = host.toLowerCase().split(".").slice(0, -2);
  // MagicDNS names are <machine>.<tailnet>.ts.net: the tailnet label decides.
  // A single label is the tailnet suffix itself unless it is an obvious fake.
  const tailnet = named[named.length - 1];
  if (named.length === 1 && PLACEHOLDER_TAILNET_HOSTS.has(tailnet)) return true;
  return PLACEHOLDER_TAILNET_RE.test(tailnet);
}

function isFakeHexKey(hex) {
  const h = hex.toLowerCase();
  return new Set(h).size < 10 || /^(.{1,16})\1+$/.test(h);
}

/**
 * Leak findings in one line of text: [{ rule, detail, allowed? }]. Never the
 * value. `denylistIndex: false` leaves out which denylist term matched (CI
 * does, so public logs can't be used to narrow a private term down across
 * PRs). `allowMarker: true` (added file lines only) marks findings a
 * `guard-allow:` comment suppresses as `allowed`. `binary: true` (a file with
 * NUL bytes) skips the rules a random byte string can satisfy by chance.
 * `seen` is text the parent already had (the lines this commit removed): a
 * value found there was not added here, so an edit to a line that already
 * held it doesn't count. It was checked when it was added.
 */
export function scanLeaks(
  text,
  denylist = [],
  { denylistIndex = true, allowMarker = false, binary = false, seen = "" } = {},
) {
  const out = [];
  const old = (value) => seen !== "" && seen.includes(value);
  for (const { id, re } of SECRET_RULES) {
    for (const m of text.matchAll(re)) {
      if (old(m[0])) continue;
      if (id !== "private-key-block" && FAKE_SECRET_RE.test(m[0])) continue;
      out.push({ rule: id, detail: "secret material" });
    }
  }
  if (!binary && SECRET_CONTEXT_RE.test(text)) {
    for (const m of text.matchAll(HEX_KEY_RE)) {
      if (isFakeHexKey(m[0]) || old(m[0])) continue;
      out.push({
        rule: "hex-secret-key",
        detail: "64-hex key next to a secret/private-key name",
      });
    }
  }
  for (const m of text.matchAll(TAILNET_RE)) {
    if (isPlaceholderTailnetHost(m[0]) || old(m[0])) continue;
    out.push({ rule: "tailnet-host", detail: "*.ts.net hostname" });
  }
  for (const m of text.matchAll(GMAIL_RE)) {
    const local = m[0].split("@")[0].toLowerCase();
    if (PLACEHOLDER_GMAIL.has(local) || old(m[0])) continue;
    out.push({ rule: "gmail-address", detail: "Gmail address" });
  }
  for (const m of binary ? [] : text.matchAll(IPV4_RE)) {
    const why = classifyIPv4(m[1], m[2], m[3], m[4]);
    if (!why || old(m[0])) continue;
    // A tailnet address is a host even inside a range or after "version".
    // A /32 is one host too.
    if (!why.startsWith("tailnet")) {
      if (m[5] && m[5] !== "/32") continue;
      if (NOT_AN_IP_BEFORE_RE.test(text.slice(0, m.index))) continue;
    }
    out.push({ rule: "ip-address", detail: why });
  }
  for (const m of binary ? [] : text.matchAll(IPV6_RE)) {
    const why = classifyIPv6(m[1]);
    if (!why || old(m[1])) continue;
    if (m[2] && m[2] !== "/128" && !why.startsWith("tailnet")) continue;
    out.push({ rule: "ip-address", detail: why });
  }
  if (allowMarker && ALLOW_RE.test(text)) {
    for (const f of out) if (ALLOWABLE_RULES.has(f.rule)) f.allowed = true;
  }
  denylist.forEach((re, i) => {
    if (re.test(text) && !(seen !== "" && re.test(seen))) {
      out.push({
        rule: "denylist",
        detail: denylistIndex ? `denylisted term #${i + 1}` : "denylisted term",
      });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Prototype-key rule (warning)
//
// `obj[key] ?? fallback` and `key in obj` on a plain `{}` give the wrong answer
// when `key` is untrusted: "constructor", "toString" and "__proto__" are found
// on Object.prototype. Use a Map, Object.hasOwn(obj, key) or
// Object.create(null). When the key is known to be safe, say why in a
// `// proto-safe: <reason>` comment on that line.
//
// The pattern can't see types, so most hits are typed keys into constant
// tables. It warns instead of failing, and skips merge commits, generated
// files and lines a commit only moved.

const CODE_FILE_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:__tests__|tests?)\/)/;
// Keys that look like positions in an array or string, not property names.
const INDEX_KEY_RE =
  /^(?:\d+|.*(?:^|\.)(?:[ijkn]|idx|index|\w*Index|start|end|pos|offset)|.*\.length\b.*|.*[-+*/%]\s*\w+|.*(?:\+\+|--))$/;
// Built bundles (synced plugin.js, minified files) aren't reviewed line by line.
const BUNDLE_FILE_RE = /(?:^|\/)plugin\.js$|\.min\.js$|(?:^|\/)dist\//;
// A generated file says so in its first lines.
const GENERATED_RE = /@generated|\bGENERATED\b|\bdo not edit\b/i;
const LOOKUP_RE = /([\w$)\]]+)\[([^[\]]+)\]\s*\?\?/g;
const IN_RE =
  /(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s+in\s+([A-Za-z_$][\w$]*(?:\.[\w$]+)*)/g;

export function isProtoCheckedFile(file) {
  return (
    CODE_FILE_RE.test(file) &&
    !TEST_FILE_RE.test(file) &&
    !BUNDLE_FILE_RE.test(file)
  );
}

/** The line with string literals emptied and comments removed. */
function codeOnly(line) {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
  return line
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""')
    .replace(/\/\/.*$/, "")
    .replace(/\/\*.*?\*\//g, "");
}

/** Prototype-key findings in one added line of JS/TS: list of messages. */
export function scanProtoKeys(line) {
  if (/proto-safe/.test(line) || /\bhasOwn(?:Property)?\b/.test(line))
    return [];
  const code = codeOnly(line);
  const out = [];
  for (const m of code.matchAll(LOOKUP_RE)) {
    const key = m[2].trim();
    if (key === '""' || INDEX_KEY_RE.test(key)) continue;
    out.push(`\`${m[1]}[${key}] ??\``);
  }
  for (const m of code.matchAll(IN_RE)) {
    const before = code.slice(0, m.index);
    const after = code.slice(m.index + m[0].length);
    if (/for\s*\(\s*(?:const|let|var)?\s*$/.test(before)) continue; // for…in
    if (/\[\s*$/.test(before) || m[2] === "keyof") continue; // mapped type
    if (m[2] === "Object.prototype") continue; // the guard against this bug
    // Only expression positions, so prose in JSX text doesn't count.
    if (!/(?:[(!&|?=,:{]|\breturn)\s*$/.test(before)) continue;
    if (!/^\s*(?:$|[)&|?;,}:])/.test(after)) continue;
    out.push(`\`${m[1]} in ${m[2]}\``);
  }
  return out;
}

// ---------------------------------------------------------------------------
// git helpers

function git(args, opts = {}) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", opts.quiet ? "ignore" : "inherit"],
    cwd: opts.cwd,
  });
}

function revExists(rev, cwd) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
      quiet: true,
      cwd,
    });
    return true;
  } catch {
    return false;
  }
}

/** Revisions that bound "our" commits: base, plus upstream when present. */
function exclusions(o) {
  return o.upstream ? [o.base, o.upstream] : [o.base];
}

/**
 * Our commits in the range:
 * [{ sha, authorName, authorEmail, committerName, committerEmail, message }].
 */
export function listCommits(o) {
  const raw = git(
    [
      "log",
      "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e",
      o.head,
      "--not",
      ...exclusions(o),
    ],
    { cwd: o.cwd },
  );
  return raw
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter(Boolean)
    .map((r) => {
      const [
        sha,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
        message,
      ] = r.split("\x1f");
      return {
        sha,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
        message: message ?? "",
      };
    });
}

const C_ESCAPES = new Map([
  ["n", 10],
  ["t", 9],
  ["r", 13],
  ['"', 34],
  ["\\", 92],
  ["a", 7],
  ["b", 8],
  ["f", 12],
  ["v", 11],
]);

/** A `+++ ` path as git prints it, including C-quoted names. */
function diffPath(raw) {
  let p = raw;
  if (p.startsWith('"') && p.endsWith('"')) {
    const bytes = [];
    const body = p.slice(1, -1);

    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (ch !== "\\") {
        bytes.push(...Buffer.from(ch, "utf8"));
      } else if (/[0-7]{3}/.test(body.slice(i + 1, i + 4))) {
        bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
        i += 3;
      } else {
        const next = body[i + 1];
        bytes.push(C_ESCAPES.get(next) ?? next.charCodeAt(0));
        i += 1;
      }
    }
    p = Buffer.from(bytes).toString("utf8");
  }
  return p.replace(/^b\//, "");
}

/**
 * Parse a unified diff by its hunk headers, so an added line that starts with
 * `++ ` or `+++ ` is content, not a file header.
 * → { added: [{ file, line, text }], removed: Map<file, Set<trimmed line>> }
 */
export function parsePatch(patch) {
  const added = [];
  const removed = new Map();
  let file = null;
  let lineNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const l of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (l.startsWith("+")) {
        if (file) added.push({ file, line: lineNo, text: l.slice(1) });
        lineNo += 1;
        newLeft -= 1;
        continue;
      }
      if (l.startsWith("-")) {
        const key = file ?? ""; // "" holds the lines of deleted files
        if (!removed.has(key)) removed.set(key, new Set());
        removed.get(key).add(l.slice(1).trim());
        oldLeft -= 1;
        continue;
      }
      if (l.startsWith(" ")) {
        lineNo += 1;
        newLeft -= 1;
        oldLeft -= 1;
        continue;
      }
      if (l.startsWith("\\")) continue; // "\ No newline at end of file"
      oldLeft = 0;
      newLeft = 0;
    }
    if (l.startsWith("diff ")) {
      file = null;
    } else if (l.startsWith("+++ ")) {
      file = l === "+++ /dev/null" ? null : diffPath(l.slice(4));
    } else if (l.startsWith("@@")) {
      const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
      if (!m) throw new Error(`unparsable hunk header: ${l.slice(0, 40)}`);
      oldLeft = m[1] === undefined ? 1 : Number(m[1]);
      lineNo = Number(m[2]);
      newLeft = m[3] === undefined ? 1 : Number(m[3]);
    }
  }
  return { added, removed };
}

/** Added lines of a unified diff: [{ file, line, text }]. */
export function addedLines(patch) {
  return parsePatch(patch).added;
}

// Binary files and .gitattributes `-diff`/textconv drivers would otherwise hide
// content from the scan.
const DIFF_FLAGS = [
  "--unified=0",
  "--no-renames",
  "--no-color",
  "--text",
  "--no-ext-diff",
  "--no-textconv",
  "--format=",
];

function commitPatch(sha, isMerge, cwd) {
  // A merge's own changes are its conflict resolutions; a clean merge has none.
  // A failure here fails the run: an unscanned merge must not pass.
  const merge = isMerge ? ["--remerge-diff"] : [];
  return git(["show", ...merge, ...DIFF_FLAGS, sha], { cwd });
}

/** Paths a commit adds or changes (also empty files, which have no hunks). */
function commitPaths(sha, isMerge, cwd) {
  const merge = isMerge ? ["--remerge-diff"] : [];
  return git(
    [
      "show",
      ...merge,
      "--no-renames",
      "--diff-filter=d",
      "--name-only",
      "-z",
      "--format=",
      sha,
    ],
    { cwd },
  )
    .split("\0")
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Checks

/** Is this commit one of the GitHub/bot identities we let through? */
export function isExemptIdentity(c) {
  return (
    ALLOWED_BOTS.has(c.authorEmail) || c.committerEmail === WEB_FLOW_COMMITTER
  );
}

/**
 * Commit identity and co-author trailers. Messages never repeat the commit's
 * actual name or email.
 */
export function checkIdentity(
  commits,
  { email = DEFAULT_EMAIL, name = DEFAULT_NAME } = {},
) {
  const findings = [];
  for (const c of commits) {
    const short = c.sha.slice(0, 10);
    const bot = ALLOWED_BOTS.has(c.authorEmail);
    const webFlow = c.committerEmail === WEB_FLOW_COMMITTER;
    const bad = (what) =>
      findings.push({ sha: c.sha, msg: `commit ${short}: ${what}` });
    if (c.authorEmail !== email && !bot) {
      bad(`author email is not the required <${email}>`);
    }
    // GitHub's own commits carry the account's display name; bots their own.
    if (!bot && !webFlow && c.authorName !== name) {
      bad(`author name is not the required "${name}"`);
    }
    const committerOk =
      c.committerEmail === email ||
      webFlow ||
      (bot && ALLOWED_BOTS.has(c.committerEmail));
    if (!committerOk) {
      bad(`committer email is not the required <${email}>`);
    } else if (c.committerEmail === email && c.committerName !== name) {
      bad(`committer name is not the required "${name}"`);
    }
    for (const raw of c.message.split("\n")) {
      const line = raw.trimStart();
      if (/^[A-Za-z-]+-by:/i.test(line) && /npub1|@buzz\b/i.test(line)) {
        bad(
          `trailer names a Buzz identity (npub or @buzz address): "${line.split(":")[0]}: …"`,
        );
      }
    }
  }
  return findings;
}

/**
 * Asks GitHub whether exempt-identity commits are verified (signed by GitHub
 * for web-flow commits). Fails closed when the API can't answer.
 */
export async function checkExemptVerified(commits, env = process.env) {
  const exempt = commits.filter(isExemptIdentity);
  if (exempt.length === 0) return [];
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const findings = [];
  for (const c of exempt) {
    const short = c.sha.slice(0, 10);
    let verified = false;
    let why = "GitHub does not report it as verified";
    if (!repo || !token) {
      why =
        "GITHUB_REPOSITORY/GITHUB_TOKEN are not set, so it can't be verified";
    } else {
      try {
        const res = await fetch(`${api}/repos/${repo}/commits/${c.sha}`, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
        if (!res.ok) why = `the GitHub API answered ${res.status}`;
        else
          verified =
            (await res.json())?.commit?.verification?.verified === true;
      } catch (err) {
        why = `the GitHub API call failed (${err.name})`;
      }
    }
    if (!verified) {
      findings.push({
        sha: c.sha,
        msg: `commit ${short}: uses a GitHub or bot identity, but ${why}`,
      });
    }
  }
  return findings;
}

function leakFindings(where, text, denylist, opts = {}) {
  return scanLeaks(text, denylist, { ...opts, denylistIndex: !inActions })
    .filter((f) => !f.allowed)
    .map((f) => ({ ...where, msg: `${f.rule}: ${f.detail}` }));
}

/**
 * Leaks and prototype-key lookups in our commits' added lines and messages.
 * → { leaks, proto, allowed } (allowed: lines guard-allow let through).
 */
export function checkContent(o, commits, denylist) {
  const leaks = [];
  const proto = [];
  const allowed = [];
  // A lookup fixed by a later commit in the range doesn't count: only lines
  // still present at head are reported. (Leaks count in every commit, since
  // history is public.)
  const headFiles = new Map();
  const headFile = (file) => {
    if (!headFiles.has(file)) {
      let lines = [];
      try {
        lines = git(["show", `${o.head}:${file}`], {
          cwd: o.cwd,
          quiet: true,
        }).split("\n");
      } catch {}
      headFiles.set(file, {
        lines: new Set(lines),
        generated: GENERATED_RE.test(lines.slice(0, 5).join("\n")),
      });
    }
    return headFiles.get(file);
  };
  const parentsOf = new Map(
    git(["log", "--format=%H %P", o.head, "--not", ...exclusions(o)], {
      cwd: o.cwd,
    })
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [sha, ...parents] = l.split(" ");
        return [sha, parents];
      }),
  );
  for (const c of commits) {
    const short = c.sha.slice(0, 10);
    // Squash merges and web edits carry the account's GitHub display name,
    // which the owner may also have denylisted (--web-flow-names).
    const skipNameDenylist =
      o.webFlowNames && c.committerEmail === WEB_FLOW_COMMITTER;
    for (const [label, value, isName] of [
      ["author name", c.authorName, true],
      ["author email", c.authorEmail, false],
      ["committer name", c.committerName, true],
      ["committer email", c.committerEmail, false],
    ]) {
      leaks.push(
        ...leakFindings(
          { sha: c.sha, where: `commit ${short} ${label}` },
          value ?? "",
          isName && skipNameDenylist ? [] : denylist,
        ),
      );
    }
    c.message.split("\n").forEach((text, i) => {
      leaks.push(
        ...leakFindings(
          { sha: c.sha, where: `commit ${short} message line ${i + 1}` },
          text,
          denylist,
        ),
      );
    });
    const isMerge = (parentsOf.get(c.sha) ?? []).length > 1;
    const leakyPaths = new Set();
    for (const file of commitPaths(c.sha, isMerge, o.cwd)) {
      // The path is the leak, so the finding can't name it.
      const found = leakFindings(
        { sha: c.sha, where: `a file path in commit ${short}` },
        file,
        denylist,
      );
      if (found.length > 0) leakyPaths.add(file);
      leaks.push(...found);
    }
    const { added, removed } = parsePatch(commitPatch(c.sha, isMerge, o.cwd));
    // Binary content (shown by --text) is full of dotted digit runs by chance.
    // A file counts as binary when it has a NUL byte, as git decides; a stray
    // U+FFFD (Latin-1 text) doesn't make it binary.
    const binaryFiles = new Set(
      added.filter((a) => a.text.includes("\0")).map((a) => a.file),
    );
    const seen = [...removed.values()].flatMap((set) => [...set]).join("\n");
    for (const a of added) {
      // Never print a path that is itself a leak, not even in a line finding.
      const where = leakyPaths.has(a.file)
        ? {
            sha: c.sha,
            where: `line ${a.line} of a file with a leaking path (commit ${short})`,
          }
        : {
            sha: c.sha,
            file: a.file,
            line: a.line,
            where: `${a.file}:${a.line} (commit ${short})`,
          };
      const found = scanLeaks(a.text, denylist, {
        denylistIndex: !inActions,
        allowMarker: true,
        binary: binaryFiles.has(a.file),
        seen,
      });
      for (const f of found) {
        if (!f.allowed) leaks.push({ ...where, msg: `${f.rule}: ${f.detail}` });
      }
      const passed = found.filter((f) => f.allowed).map((f) => f.rule);
      if (passed.length > 0) {
        allowed.push({
          ...where,
          msg: `guard-allow let ${passed.length} finding(s) through (${[...new Set(passed)].join(", ")}); check the value is fake.`,
        });
      }
      if (
        !isMerge &&
        isProtoCheckedFile(a.file) &&
        !removedAnywhere(removed, a.text) &&
        headFile(a.file).lines.has(a.text) &&
        !headFile(a.file).generated
      ) {
        for (const hit of scanProtoKeys(a.text)) {
          proto.push({
            ...where,
            msg: `${hit} can match Object.prototype keys (constructor, __proto__). Use a Map, Object.hasOwn() or Object.create(null), or add "// proto-safe: <why>" when the key can't be untrusted.`,
          });
        }
      }
    }
  }
  for (const [name, value] of [
    ["PR title", process.env.PR_TITLE],
    ["PR body", process.env.PR_BODY],
    ["PR branch name", process.env.PR_BRANCH],
  ]) {
    if (!value) continue;
    value.split("\n").forEach((text, i) => {
      leaks.push(
        ...leakFindings({ where: `${name} line ${i + 1}` }, text, denylist),
      );
    });
  }
  return { leaks, proto, allowed };
}

/** A line the same commit removed somewhere: moved code, not new code. */
function removedAnywhere(removed, text) {
  const t = text.trim();
  for (const lines of removed.values()) if (lines.has(t)) return true;
  return false;
}

/** Files the range mostly deletes that upstream changed in the last 90 days. */
export function checkHotFiles(o) {
  if (!o.upstream) return { skipped: "no upstream ref", warnings: [] };
  const count = (...not) =>
    Number(
      git(["rev-list", "--count", o.head, "--not", ...not], {
        cwd: o.cwd,
      }).trim(),
    );
  if (count(o.base) > count(o.base, o.upstream)) {
    return {
      skipped: "the range merges upstream commits (an upstream sync)",
      warnings: [],
    };
  }
  const mergeBase = git(["merge-base", o.base, o.head], { cwd: o.cwd }).trim();
  const numstat = git(
    ["diff", "--numstat", "--no-renames", mergeBase, o.head],
    { cwd: o.cwd },
  );
  const warnings = [];
  for (const row of numstat.split("\n").filter(Boolean)) {
    const [, del, file] = row.split("\t");
    if (del === "-") continue; // binary
    const deleted = Number(del);
    if (deleted < 10) continue;
    let total;
    try {
      const text = git(["show", `${mergeBase}:${file}`], {
        cwd: o.cwd,
        quiet: true,
      });
      total = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    } catch {
      continue; // new file
    }
    if (total < 20 || deleted / total <= 0.5) continue;
    const recent = Number(
      git(["rev-list", "--count", "--since=90.days", o.upstream, "--", file], {
        cwd: o.cwd,
      }).trim(),
    );
    if (recent === 0) continue;
    warnings.push({
      file,
      msg: `${file}: this PR deletes or moves ${deleted} of ${total} lines (${Math.round((100 * deleted) / total)}%), and upstream changed the file in ${recent} commit(s) in the last 90 days. Restructuring upstream-hot files raises sync conflicts; prefer additive changes.`,
    });
  }
  return { warnings };
}

const GUARD_PATHS = [".github/guard", ".github/workflows/guardrails.yml"];

/** Changes to the guardrails themselves: reviewers should read them closely. */
export function checkGuardChanges(o) {
  const mergeBase = git(["merge-base", o.base, o.head], { cwd: o.cwd }).trim();
  return git(["diff", "--name-only", mergeBase, o.head, "--", ...GUARD_PATHS], {
    cwd: o.cwd,
  })
    .split("\n")
    .filter(Boolean)
    .map((file) => ({
      file,
      msg: `${file}: this range changes the guardrails. CI checks it with the base branch's guard.mjs; review the change itself by hand.`,
    }));
}

// ---------------------------------------------------------------------------
// CLI

const VALUE_OPTIONS = [
  "--base",
  "--head",
  "--upstream",
  "--email",
  "--name",
  "--denylist",
  "--cwd",
];

function parseArgs(argv) {
  const o = {
    email: DEFAULT_EMAIL,
    name: DEFAULT_NAME,
    denylist: path.join(homedir(), ".config", "buzz-guard", "denylist"),
    hotFiles: false,
    verifyExempt: false,
    webFlowNames: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--hot-files") o.hotFiles = true;
    else if (a === "--verify-exempt") o.verifyExempt = true;
    else if (a === "--web-flow-names") o.webFlowNames = true;
    else if (VALUE_OPTIONS.includes(a)) o[a.slice(2)] = argv[++i];
    else if (a.startsWith("--")) {
      // CI runs the base branch's copy with the PR's workflow arguments, so a
      // newer option must not break an older checker. Skip it, loudly.
      console.log(`guard: ignoring unknown option ${a}`);
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) i += 1;
    } else throw new Error(`unexpected argument: ${a}`);
  }
  if (!o.base || !o.head) throw new Error("--base and --head are required");
  return o;
}

function loadDenylist(file) {
  const lines = [];
  if (file && existsSync(file))
    lines.push(...readFileSync(file, "utf8").split("\n"));
  if (process.env.BUZZ_GUARD_DENYLIST) {
    lines.push(...process.env.BUZZ_GUARD_DENYLIST.split("\n"));
  }
  return compileDenylist(lines);
}

// Workflow command escaping: properties also escape `:` and `,`.
const escapeData = (s) =>
  s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s) =>
  escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

function annotate(level, f) {
  const text = f.where ? `${f.where}: ${f.msg}` : f.msg;
  if (inActions) {
    const loc = f.file
      ? ` file=${escapeProperty(f.file)}${f.line ? `,line=${f.line}` : ""}`
      : "";
    console.log(`::${level}${loc}::${escapeData(text)}`);
  } else {
    console.log(`  ${level === "error" ? "✗" : "!"} ${text}`);
  }
}

export async function run(argv) {
  const o = parseArgs(argv);
  for (const rev of [o.base, o.head]) {
    if (!revExists(rev, o.cwd)) throw new Error(`unknown revision: ${rev}`);
  }
  if (o.upstream && !revExists(o.upstream, o.cwd)) {
    throw new Error(
      `upstream ref ${o.upstream} is missing; fetch it first (upstream commits would otherwise be checked as ours)`,
    );
  }
  const commits = listCommits(o);
  const denylist = loadDenylist(o.denylist);
  console.log(
    `guard: ${commits.length} commit(s) in ${o.base}..${o.head}${o.upstream ? ` not in ${o.upstream}` : ""}; denylist: ${denylist.length} term(s)`,
  );
  if (denylist.length === 0 && process.env.GUARD_EXPECT_DENYLIST === "true") {
    console.log(
      inActions
        ? "::warning::The private denylist is empty: set the BUZZ_GUARD_DENYLIST secret so names and private hostnames are checked."
        : "! the private denylist is empty",
    );
  }

  let failed = false;
  const section = (title, findings, level, hint) => {
    if (findings.length === 0) {
      console.log(`✓ ${title}`);
      return;
    }
    console.log(
      `${level === "error" ? "✗" : "!"} ${title}: ${findings.length} finding(s)`,
    );
    for (const f of findings) annotate(level, f);
    if (hint) console.log(`  → ${hint}`);
    if (level === "error") failed = true;
  };

  const identity = checkIdentity(commits, o);
  if (o.verifyExempt) identity.push(...(await checkExemptVerified(commits)));
  section(
    "commit identity",
    identity,
    "error",
    `Commit as ${o.name} <${o.email}> (author and committer) and drop Buzz co-author trailers, then rewrite the commits: git rebase -i, or git commit --amend --reset-author.`,
  );
  const { leaks, proto, allowed } = checkContent(o, commits, denylist);
  section(
    "leak scan (identities, file paths, added lines, commit messages, PR text)",
    leaks,
    "error",
    'Public repo: use example values (example.org, example-host.ts.net, 203.0.113.7), or mark a known-fake address or hostname on an added file line with "guard-allow: <why>" (secrets and denylisted terms cannot be allowed). A leak in any commit stays in history: rewrite the commit that added it, not just the tip. If it is already on GitHub, assume it is public: rotate any secret, delete the PR body/comment revision that showed it, and ask GitHub Support to purge the dangling commit (a force-pushed commit stays fetchable by SHA).',
  );
  section("guard-allow exemptions", allowed, "warning");
  section("prototype-key lookups (added JS/TS lines)", proto, "warning");
  section("guardrail changes", checkGuardChanges(o), "warning");
  if (o.hotFiles) {
    const hot = checkHotFiles(o);
    if (hot.skipped)
      console.log(`- upstream-hot files: skipped (${hot.skipped})`);
    else section("upstream-hot files", hot.warnings, "warning");
  }
  return failed ? 1 : 0;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (err) {
    console.error(`guard: ${err.message}`);
    process.exitCode = 2;
  }
}
