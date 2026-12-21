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
//   --denylist <path>   Extra literals to refuse, one per line (default
//                       ~/.config/buzz-guard/denylist). BUZZ_GUARD_DENYLIST, if
//                       set, adds more (newline separated).
//
// PR_TITLE and PR_BODY, when set, are scanned for leaks too.
//
// Output never repeats a leaked value: CI logs of a public repo are public.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_EMAIL = "220277619+ytheesh96@users.noreply.github.com";

// Commits GitHub itself makes (web edits, "Update branch") and workflow bots.
const ALLOWED_COMMITTERS = new Set(["noreply@github.com"]);
const ALLOWED_BOTS = new Set([
  "41898282+github-actions[bot]@users.noreply.github.com",
]);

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
  { id: "private-key-block", re: PRIVATE_KEY_RE },
];

const TAILNET_RE =
  /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
const GMAIL_RE = /\b[a-z0-9._%+-]+@gmail\.com\b/gi;
// Not part of a longer dotted run, and not a CIDR range (`100.64.0.0/10`).
const IPV4_RE =
  /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d|\/\d)/g;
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
// Fake-looking secrets in tests: sk-ant-oat01-FAKE-…, ghp_test…
const FAKE_SECRET_RE = /fake|dummy|example|not-real|test/i;

/** Why an IPv4 address must not be committed, or null when it's fine. */
export function classifyIPv4(a, b, c, d) {
  const o = [a, b, c, d].map(Number);
  if (o.some((n) => n > 255)) return null;
  const [p, q, r] = o;
  const ip = o.join(".");
  if (WELL_KNOWN_IPS.has(ip)) return null;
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

/** Leak findings in one line of text: [{ rule, detail }]. Never the value. */
export function scanLeaks(text, denylist = []) {
  const out = [];
  for (const { id, re } of SECRET_RULES) {
    for (const m of text.matchAll(re)) {
      if (id !== "private-key-block" && FAKE_SECRET_RE.test(m[0])) continue;
      out.push({ rule: id, detail: "secret material" });
    }
  }
  for (const m of text.matchAll(TAILNET_RE)) {
    // Placeholders: box.example.ts.net, your-host.your-tailnet.ts.net
    if (/example|(?:^|\.)your-/i.test(m[0])) continue;
    out.push({ rule: "tailnet-host", detail: "*.ts.net hostname" });
  }
  for (const m of text.matchAll(GMAIL_RE)) {
    const local = m[0].split("@")[0].toLowerCase();
    if (PLACEHOLDER_GMAIL.has(local)) continue;
    out.push({ rule: "gmail-address", detail: "@gmail.com address" });
  }
  for (const m of text.matchAll(IPV4_RE)) {
    const why = classifyIPv4(m[1], m[2], m[3], m[4]);
    if (why) out.push({ rule: "ip-address", detail: why });
  }
  denylist.forEach((re, i) => {
    if (re.test(text)) {
      out.push({ rule: "denylist", detail: `denylisted term #${i + 1}` });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Prototype-key rule
//
// `obj[key] ?? fallback` and `key in obj` on a plain `{}` give the wrong answer
// when `key` is untrusted: "constructor", "toString" and "__proto__" are found
// on Object.prototype. Use a Map, Object.hasOwn(obj, key) or
// Object.create(null). When the key is known to be safe, say why in a
// `// proto-safe: <reason>` comment on that line.

const CODE_FILE_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const TEST_FILE_RE = /(?:\.test\.|\.spec\.|(?:^|\/)(?:__tests__|tests?)\/)/;
// Keys that look like positions in an array or string, not property names.
const INDEX_KEY_RE =
  /^(?:\d+|.*(?:^|\.)(?:[ijkn]|idx|index|\w*Index|start|end|pos|offset)|.*\.length\b.*|.*[-+*/%]\s*\w+|.*(?:\+\+|--))$/;
// Built bundles (synced plugin.js, minified files) aren't reviewed line by line.
const BUNDLE_FILE_RE = /(?:^|\/)plugin\.js$|\.min\.js$|(?:^|\/)dist\//;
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

/** Our commits in the range: [{ sha, authorEmail, committerEmail, message }]. */
export function listCommits(o) {
  const raw = git(
    [
      "log",
      "--format=%H%x1f%ae%x1f%ce%x1f%B%x1e",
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
      const [sha, authorEmail, committerEmail, message] = r.split("\x1f");
      return { sha, authorEmail, committerEmail, message: message ?? "" };
    });
}

/** Added lines of a unified=0 patch: [{ file, line, text }]. */
export function addedLines(patch) {
  const out = [];
  let file = null;
  let lineNo = 0;
  for (const l of patch.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l === "+++ /dev/null" ? null : l.slice(4).replace(/^b\//, "");
    } else if (l.startsWith("@@")) {
      const m = /\+(\d+)/.exec(l);
      lineNo = m ? Number(m[1]) : 0;
    } else if (l.startsWith("+") && file) {
      out.push({ file, line: lineNo, text: l.slice(1) });
      lineNo += 1;
    }
  }
  return out;
}

function commitPatch(sha, isMerge, cwd) {
  const common = ["--unified=0", "--no-renames", "--no-color", "--format="];
  if (!isMerge) return git(["show", ...common, sha], { cwd });
  // A merge's own changes are its conflict resolutions; a clean merge has none.
  try {
    return git(["show", "--remerge-diff", ...common, sha], {
      cwd,
      quiet: true,
    });
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Checks

/** Commit identity and co-author trailers. */
export function checkIdentity(commits, email) {
  const findings = [];
  for (const c of commits) {
    const short = c.sha.slice(0, 10);
    const bot = ALLOWED_BOTS.has(c.authorEmail);
    if (c.authorEmail !== email && !bot) {
      findings.push({
        sha: c.sha,
        msg: `commit ${short}: author email is <${c.authorEmail}>, expected <${email}>`,
      });
    }
    const committerOk =
      c.committerEmail === email ||
      ALLOWED_COMMITTERS.has(c.committerEmail) ||
      (bot && ALLOWED_BOTS.has(c.committerEmail));
    if (!committerOk) {
      findings.push({
        sha: c.sha,
        msg: `commit ${short}: committer email is <${c.committerEmail}>, expected <${email}>`,
      });
    }
    for (const line of c.message.split("\n")) {
      if (/^[A-Za-z-]+-by:/i.test(line) && /npub1|@buzz\b/i.test(line)) {
        findings.push({
          sha: c.sha,
          msg: `commit ${short}: trailer names a Buzz identity (npub or @buzz address): "${line.split(":")[0]}: …"`,
        });
      }
    }
  }
  return findings;
}

function leakFindings(where, text, denylist) {
  return scanLeaks(text, denylist).map((f) => ({
    ...where,
    msg: `${f.rule}: ${f.detail}`,
  }));
}

/** Leaks and prototype-key lookups in our commits' added lines and messages. */
export function checkContent(o, commits, denylist) {
  const leaks = [];
  const proto = [];
  // A lookup fixed by a later commit in the range doesn't count: only lines
  // still present at head are reported. (Leaks count in every commit, since
  // history is public.)
  const headLines = new Map();
  const atHead = (file, text) => {
    if (!headLines.has(file)) {
      let lines = new Set();
      try {
        lines = new Set(
          git(["show", `${o.head}:${file}`], { cwd: o.cwd, quiet: true }).split(
            "\n",
          ),
        );
      } catch {}
      headLines.set(file, lines);
    }
    return headLines.get(file).has(text);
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
    for (const a of addedLines(commitPatch(c.sha, isMerge, o.cwd))) {
      const where = { sha: c.sha, file: a.file, line: a.line };
      where.where = `${a.file}:${a.line} (commit ${short})`;
      leaks.push(...leakFindings(where, a.text, denylist));
      if (isProtoCheckedFile(a.file) && atHead(a.file, a.text)) {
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
  ]) {
    if (!value) continue;
    value.split("\n").forEach((text, i) => {
      leaks.push(
        ...leakFindings({ where: `${name} line ${i + 1}` }, text, denylist),
      );
    });
  }
  return { leaks, proto };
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

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const o = {
    email: DEFAULT_EMAIL,
    denylist: path.join(homedir(), ".config", "buzz-guard", "denylist"),
    hotFiles: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--hot-files") o.hotFiles = true;
    else if (
      [
        "--base",
        "--head",
        "--upstream",
        "--email",
        "--denylist",
        "--cwd",
      ].includes(a)
    ) {
      o[a.slice(2)] = argv[++i];
    } else throw new Error(`unknown argument: ${a}`);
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

const inActions = process.env.GITHUB_ACTIONS === "true";

function annotate(level, f) {
  const text = f.where ? `${f.where}: ${f.msg}` : f.msg;
  if (inActions) {
    const loc = f.file ? ` file=${f.file},line=${f.line}` : "";
    console.log(`::${level}${loc}::${text.replace(/\n/g, " ")}`);
  } else {
    console.log(`  ${level === "error" ? "✗" : "!"} ${text}`);
  }
}

export function run(argv) {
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

  section(
    "commit identity",
    checkIdentity(commits, o.email),
    "error",
    `Commit as <${o.email}> (author and committer) and drop Buzz co-author trailers, then rewrite the commits: git rebase -i, or git commit --amend --reset-author.`,
  );
  const { leaks, proto } = checkContent(o, commits, denylist);
  section(
    "leak scan (added lines, commit messages, PR text)",
    leaks,
    "error",
    "Public repo: use example values (example.org, example-host.ts.net, 203.0.113.7). A leak in any commit stays in history, so rewrite the commit that added it, not just the tip.",
  );
  section("prototype-key lookups (added JS/TS lines)", proto, "error");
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
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    console.error(`guard: ${err.message}`);
    process.exitCode = 2;
  }
}
