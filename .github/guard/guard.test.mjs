// Self-test for guard.mjs: feeds known-bad samples through real git
// repositories and asserts each one fails (and known-good ones pass).
//
//   node --test .github/guard/guard.test.mjs
//
// Every sample is assembled from pieces at runtime, so this file never contains
// a value the guard would flag in its own PR.

import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "node:http";

import {
  DEFAULT_EMAIL,
  DEFAULT_NAME,
  addedLines,
  checkExemptVerified,
  classifyIPv4,
  classifyIPv6,
  compileDenylist,
  scanLeaks,
  scanProtoKeys,
} from "./guard.mjs";

const GUARD = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "guard.mjs",
);
const OK = { name: DEFAULT_NAME, email: DEFAULT_EMAIL };

// Samples, joined from pieces (see the header).
const join = (...parts) => parts.join("");
const TS_NET = join(".ts", ".net");
const S = {
  tailnetHost: join("wss://laptop.tail4f7e2b", TS_NET, "/relay"),
  gmail: join("real.person", "@gmail", ".com"),
  tailnetIp: join("100.", "95.12.34"),
  publicIp: join("8.", "34.5.6"),
  nsec: join("nsec1", "q".repeat(58)),
  github: join("ghp", "_", "a1B2".repeat(9)),
  anthropic: join("sk-", "ant-", "api03-", "Zz9".repeat(8)),
  pem: join("-----BEGIN ", "OPENSSH PRIVATE KEY-----"),
  tskey: join("tskey-", "auth-", "kQ7xR2", "CNTRL-", "f3Lm9Pq2Ws8Xz4Yv6Bn1"),
  hexKey: join(
    "BUZZ_PRIVATE_KEY=",
    "3f9a1c7e5b2d8046",
    "a1b2c3d4e5f60718",
    "293a4b5c6d7e8f90",
    "fedcba9876543210",
  ),
  tailnetIp6: join("fd7a:115c", ":a1e0:", "ab12:4843:cd96:6258:b240"),
  publicIp6: join("2a01", ":4f8:c0c:", "1234::2"),
  npubTrailer: join("Co-authored-by: Bot <npub1", "x".repeat(20), "@buzz>"),
};

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "guard-test-"));
  roots.push(dir);
  const g = (args, who = OK, committer = who) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: who.name,
        GIT_AUTHOR_EMAIL: who.email,
        GIT_COMMITTER_NAME: committer.name,
        GIT_COMMITTER_EMAIL: committer.email,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  g(["init", "-q", "-b", "main"]);
  const commit = (files, message = "change", who = OK, committer = who) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    }
    g(["add", "-A"]);
    g(["commit", "-q", "--allow-empty", "-m", message], who, committer);
    return g(["rev-parse", "HEAD"]);
  };
  const base = commit({ "README.md": "base\n" }, "base");
  return { dir, g, commit, base };
}

function guard(r, args, env = {}) {
  const res = spawnSync(
    process.execPath,
    [GUARD, "--cwd", r.dir, "--denylist", "", ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "",
        PR_TITLE: "",
        PR_BODY: "",
        BUZZ_GUARD_DENYLIST: "",
        ...env,
      },
    },
  );
  return { code: res.status, out: res.stdout + res.stderr };
}

const pr = (r, extra = [], env) =>
  guard(r, ["--base", r.base, "--head", "HEAD", ...extra], env);

describe("commit identity", () => {
  test("passes the expected author and committer", () => {
    const r = repo();
    r.commit({ "a.txt": "hello\n" });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
  });

  test("fails another author email", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, "change", {
      name: "Agent",
      email: "abc@buzz",
    });
    const { code, out } = pr(r);
    assert.equal(code, 1);
    assert.match(out, /author email is not the required/);
    assert.match(out, /committer email is not the required/);
    assert.match(out, /author name is not the required/);
    assert.ok(
      !out.includes("abc@buzz"),
      "the wrong identity must not be printed",
    );
    assert.ok(!out.includes("Agent"), "the wrong name must not be printed");
  });

  test("fails another name on the noreply address, without printing it", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, "change", {
      name: "Zorblax Person",
      email: DEFAULT_EMAIL,
    });
    const { code, out } = pr(r);
    assert.equal(code, 1);
    assert.match(out, /author name is not the required/);
    assert.match(out, /committer name is not the required/);
    assert.ok(!out.includes("Zorblax"), out);
  });

  test("scans identities for leaks, also on GitHub's own commits", () => {
    const r = repo();
    r.commit(
      { "a.txt": "x\n" },
      "web edit",
      { name: "zorblax-box", email: DEFAULT_EMAIL },
      {
        name: "GitHub",
        email: "noreply@github.com",
      },
    );
    const { code, out } = pr(r, [], { BUZZ_GUARD_DENYLIST: "zorblax-box" });
    assert.equal(code, 1, out);
    assert.match(out, /author name: denylist/);
    assert.ok(!out.includes("zorblax"), out);
  });

  test("fails an indented Buzz co-author trailer", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, `change\n\n   ${S.npubTrailer}`);
    assert.match(pr(r).out, /trailer names a Buzz identity/);
  });

  test("fails a Buzz co-author trailer", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, `change\n\n${S.npubTrailer}`);
    const { code, out } = pr(r);
    assert.equal(code, 1);
    assert.match(out, /trailer names a Buzz identity/);
  });

  test("--web-flow-names skips the denylist on a web-flow commit's names only", () => {
    const r = repo();
    const web = { name: "GitHub", email: "noreply@github.com" };
    r.commit(
      { "a.txt": "x\n" },
      "squash merge",
      { name: "Zorblax Person", email: DEFAULT_EMAIL },
      web,
    );
    const env = { BUZZ_GUARD_DENYLIST: "Zorblax" };
    assert.equal(pr(r, [], env).code, 1);
    const { code, out } = pr(r, ["--web-flow-names"], env);
    assert.equal(code, 0, out);
    // Still applies to the message and the content of the same commit.
    r.commit({ "b.txt": "zorblax\n" }, "edit", OK, web);
    assert.match(pr(r, ["--web-flow-names"], env).out, /b\.txt:1 .*denylist/);
    // And to the names of our own commits.
    const own = repo();
    own.commit({ "a.txt": "x\n" }, "change", {
      name: "Zorblax Person",
      email: DEFAULT_EMAIL,
    });
    assert.match(
      pr(own, ["--web-flow-names"], env).out,
      /author name: denylist/,
    );
  });

  test("allows GitHub's web-flow committer and the Actions bot", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, "web edit", OK, {
      name: "GitHub",
      email: "noreply@github.com",
    });
    const bot = {
      name: "bot",
      email: "41898282+github-actions[bot]@users.noreply.github.com",
    };
    r.commit({ "b.txt": "x\n" }, "sync", bot);
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
  });

  test("skips commits that came from upstream", () => {
    const r = repo();
    r.g(["checkout", "-q", "-b", "up"]);
    r.commit({ "up.txt": `contact ${S.gmail}\n` }, "upstream work", {
      name: "Contributor",
      email: "contributor@example.org",
    });
    r.g(["checkout", "-q", "main"]);
    r.commit({ "ours.txt": "x\n" });
    r.g(["merge", "-q", "--no-ff", "-m", "sync upstream", "up"]);
    assert.equal(pr(r, ["--upstream", "up"]).code, 0);
    const without = pr(r);
    assert.equal(without.code, 1);
    assert.match(without.out, /author email is not the required/);
    assert.ok(!without.out.includes("contributor@"), without.out);
  });
});

describe("leak scan", () => {
  const cases = [
    ["tailnet hostname", S.tailnetHost, /tailnet-host/],
    ["gmail address", S.gmail, /gmail-address/],
    ["tailnet IP", S.tailnetIp, /tailnet \(100\.64\.0\.0\/10\) address/],
    ["public IP", S.publicIp, /public IP address/],
    ["nsec", S.nsec, /nostr-secret-key/],
    ["GitHub token", S.github, /github-token/],
    ["Anthropic key", S.anthropic, /anthropic-key/],
    ["private key block", S.pem, /private-key-block/],
    ["Tailscale key", S.tskey, /tailscale-key/],
    ["hex secret key", S.hexKey, /hex-secret-key/],
    ["tailnet IPv6", S.tailnetIp6, /tailnet \(fd7a:115c:a1e0::\/48\) IPv6/],
    ["public IPv6", S.publicIp6, /public IPv6 address/],
  ];
  for (const [label, sample, rule] of cases) {
    test(`fails an added ${label} without printing it`, () => {
      const r = repo();
      r.commit({ "src/config.txt": `value = ${sample}\n` });
      const { code, out } = pr(r);
      assert.equal(code, 1, out);
      assert.match(out, rule);
      assert.match(out, /src\/config\.txt:1/);
      assert.ok(!out.includes(sample), "the leaked value must not be printed");
    });
  }

  test("fails a leak in a binary file or one .gitattributes hides", () => {
    const r = repo();
    r.commit({
      ".gitattributes": "*.dat -diff\n*.cfg diff=hide\n",
      "blob.bin": `\0\0${S.tailnetHost}\0`,
      "data.dat": `${S.tailnetIp}\n`,
      "x.cfg": `${S.tailnetIp}\n`,
    });
    r.g(["config", "diff.hide.textconv", "true"]);
    const { code, out } = pr(r);
    assert.equal(code, 1, out);
    for (const f of ["blob.bin", "data.dat", "x.cfg"])
      assert.match(out, new RegExp(`${f.replace(".", "\\.")}:1`));
  });

  test("doesn't read dotted digits in binary content as IPs", () => {
    const r = repo();
    r.commit({ "a.m4a": `\0\x01${S.publicIp}\0` });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
  });

  test("fails a leak in a file path without printing the path", () => {
    const r = repo();
    const name = join("laptop.tail4f7e2b", TS_NET, ".conf");
    r.commit({ [name]: "" });
    const { code, out } = pr(r);
    assert.equal(code, 1, out);
    assert.match(out, /a file path in commit \w+: tailnet-host/);
    assert.ok(!out.includes("tail4f7e2b"), out);
  });

  test("reads hunks by their headers: added lines starting with ++ are content", () => {
    const r = repo();
    r.commit({
      "a.txt": `++ /dev/null\n${S.gmail}\n`,
      "b.txt": `++ ok\n${S.gmail}\n`,
    });
    const { code, out } = pr(r);
    assert.equal(code, 1, out);
    assert.match(out, /a\.txt:2/);
    assert.match(out, /b\.txt:2/);
    const patch = [
      "diff --git a/c b/c",
      "--- a/c",
      "+++ b/c",
      "@@ -1,0 +1,3 @@",
      "+++ b/fake",
      "+-- a/fake",
      "+x",
      "\\ No newline at end of file",
    ].join("\n");
    assert.deepEqual(
      addedLines(patch).map((a) => [a.file, a.line, a.text]),
      [
        ["c", 1, "++ b/fake"],
        ["c", 2, "-- a/fake"],
        ["c", 3, "x"],
      ],
    );
  });

  test("lets an address through with guard-allow, with a warning, but never the denylist", () => {
    const r = repo();
    r.commit({
      "a.test.mjs": `const fixture = "${S.gmail} ${S.tailnetIp}"; // guard-allow: fake fixture\n`,
    });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
    assert.match(out, /guard-allow exemptions: 1 finding/);
    assert.match(
      out,
      /a\.test\.mjs:1 .*guard-allow let 2 finding\(s\) through \(gmail-address, ip-address\)/,
    );
    assert.ok(!out.includes(S.gmail) && !out.includes(S.tailnetIp), out);
    const d = repo();
    d.commit({ "a.txt": "zorblax-box // guard-allow: nope\n" });
    assert.equal(pr(d, [], { BUZZ_GUARD_DENYLIST: "zorblax-box" }).code, 1);
  });

  test("never lets a secret through with guard-allow", () => {
    for (const sample of [
      S.nsec,
      S.tskey,
      S.github,
      S.anthropic,
      S.pem,
      S.hexKey,
    ]) {
      const r = repo();
      r.commit({ "a.txt": `${sample} // guard-allow: fake\n` });
      const { code, out } = pr(r);
      assert.equal(code, 1, out);
      assert.ok(!out.includes(sample), out);
    }
  });

  test("honours guard-allow only on added file lines", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, `fix ${S.gmail} guard-allow: fake`);
    assert.match(pr(r).out, /message line 1: gmail-address/);
    const b = repo();
    b.commit({ "a.txt": "x\n" });
    const body = pr(b, [], { PR_BODY: `${S.tailnetIp} guard-allow: fake` });
    assert.equal(body.code, 1);
    assert.match(body.out, /PR body line 1: ip-address/);
    const branch = pr(b, [], { PR_BRANCH: `${S.gmail}-guard-allow:-x` });
    assert.equal(branch.code, 1);
    assert.match(branch.out, /PR branch name line 1/);
  });

  test("flags a bare tailnet suffix, also behind a wildcard or a placeholder machine", () => {
    const suffix = join("tail9f3a1", TS_NET);
    for (const text of [
      suffix,
      `*.${suffix}`,
      `https://${suffix}/x`,
      join("cat-dog", TS_NET),
      `example.${suffix}`,
      `your-host.${suffix}`,
    ]) {
      assert.deepEqual(
        scanLeaks(text).map((f) => f.rule),
        ["tailnet-host"],
        text,
      );
    }
    for (const text of [
      "box",
      "host",
      "example-host",
      "my-host",
      "tail",
      "tail0000",
    ]) {
      assert.deepEqual(scanLeaks(join(text, TS_NET)), [], text);
    }
  });

  test("flags a tailnet address in a CIDR, version or section context", () => {
    const ip = S.tailnetIp;
    for (const text of [
      `AllowedIPs = ${ip}/32`,
      `AllowedIPs = ${ip}/24`,
      `server version: ${ip}`,
      `section ${ip}`,
      `RFC 1918 ${ip}`,
      `Chrome/${ip}`,
    ]) {
      assert.deepEqual(
        scanLeaks(text).map((f) => f.detail),
        ["tailnet (100.64.0.0/10) address"],
        text,
      );
    }
    assert.deepEqual(scanLeaks("100.64.0.0/10"), []);
    assert.deepEqual(scanLeaks(`${join("8.", "34.0.0")}/16`), []);
    assert.equal(scanLeaks(`${S.publicIp}/32`).length, 1);
    assert.equal(scanLeaks(`fd7a:115c:a1e0::/48`).length, 0);
  });

  test("allows browser user-agent versions", () => {
    const ua =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.2210.91";
    assert.deepEqual(scanLeaks(ua), []);
    assert.equal(scanLeaks(`ips/${S.publicIp}`).length, 1);
  });

  test("covers googlemail addresses and OpenAI keys", () => {
    assert.deepEqual(
      scanLeaks(join("real.person", "@googlemail", ".com")).map((f) => f.rule),
      ["gmail-address"],
    );
    const proj = join("sk-", "proj-", "Ab3dE9".repeat(8));
    assert.deepEqual(
      scanLeaks(proj).map((f) => f.rule),
      ["openai-key"],
    );
    const legacy = join(
      "sk-",
      "a1B2c".repeat(4),
      "T3Blbk",
      "FJ",
      "z9Y8x".repeat(4),
    );
    assert.deepEqual(
      scanLeaks(legacy).map((f) => f.rule),
      ["openai-key"],
    );
  });

  test("a stray U+FFFD or NUL-free Latin-1 byte doesn't switch off IP rules", () => {
    assert.equal(scanLeaks(`caf\uFFFD ${S.tailnetIp}`).length, 1);
    const r = repo();
    r.commit({
      "notes.txt": Buffer.concat([
        Buffer.from("caf"),
        Buffer.from([0xe9]),
        Buffer.from(` ${S.tailnetIp}\n`),
      ]),
    });
    const { code, out } = pr(r);
    assert.equal(code, 1, out);
    assert.match(out, /notes\.txt:1 .*tailnet/);
  });

  test("doesn't print a leaking path in the findings for its lines", () => {
    const r = repo();
    const name = join("laptop.tail4f7e2b", TS_NET, ".conf");
    r.commit({ [name]: `${S.gmail}\n` });
    const { code, out } = pr(r, [], { GITHUB_ACTIONS: "true" });
    assert.equal(code, 1, out);
    assert.match(out, /line 1 of a file with a leaking path .*gmail-address/);
    assert.ok(!out.includes("tail4f7e2b"), out);
  });

  test("doesn't fail an edit to a line that already held the value", () => {
    const r = repo();
    const before = r.commit({ "a.txt": `k = ${S.nsec}\nip ${S.tailnetIp}\n` });
    r.commit({ "a.txt": `k = ${S.nsec} // edited\nip ${S.tailnetIp} x\n` });
    const ok = guard(r, ["--base", before, "--head", "HEAD"]);
    assert.equal(ok.code, 0, ok.out);
    // A new copy elsewhere, or the commit that first added it, still fails.
    r.commit({ "b.txt": `${S.nsec}\n` });
    assert.equal(guard(r, ["--base", before, "--head", "HEAD"]).code, 1);
    assert.equal(pr(r).code, 1);
  });

  test("fails a leak added and removed again within the PR", () => {
    const r = repo();
    r.commit({ "a.txt": `${S.gmail}\n` });
    r.commit({ "a.txt": "clean\n" });
    assert.equal(pr(r).code, 1);
  });

  test("fails a leak in a commit message or the PR text", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, `fix login on ${S.tailnetHost}`);
    assert.match(pr(r).out, /message line 1: tailnet-host/);
    const clean = repo();
    clean.commit({ "a.txt": "x\n" });
    const { code, out } = pr(clean, [], {
      PR_BODY: `tested from ${S.tailnetIp}`,
    });
    assert.equal(code, 1);
    assert.match(out, /PR body line 1/);
  });

  test("passes example and reserved values", () => {
    const r = repo();
    r.commit({
      "a.txt": [
        "127.0.0.1 0.0.0.0 10.1.2.3 192.168.1.20 172.20.0.1 169.254.1.1",
        "192.0.2.10 198.51.100.4 203.0.113.7 255.255.255.0 100.64.0.0/10 100.64.0.5",
        `wss://example-host${TS_NET} https://box.example${TS_NET} wss://your-host.your-tailnet${TS_NET}`,
        `someone@gmail${".com"} version 1.2.3 build 10.0.19041.1`,
        join("sk-", "ant-", "oat01-FAKE-unit-test-token-0000"),
        // Section and version numbers, all-small-octet dummies.
        'RFC 6749 4.1.2.1, § 3.14.15.92, version="6.0.0.0", 5.6.7.8, 7.7.7.7',
        // Made-up MagicDNS names.
        `box${TS_NET} wss://box.tail1234${TS_NET} host.tail${TS_NET} pc.tail0000${TS_NET}`,
        // IPv6 that isn't a host: documentation, loopback, ULA, the Tailscale range itself, times, MACs.
        "2001:db8::1 ::1 fe80::1 fd00::1:2 fd7a:115c:a1e0::/48 12:34:56 aa:bb:cc:dd:ee:ff std::io::Read",
        // Hex ids without secret context.
        `event id ${"3f9a1c7e5b2d8046".repeat(4)}`,
      ].join("\n"),
    });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
  });

  test("refuses denylisted terms from BUZZ_GUARD_DENYLIST, whole words only", () => {
    const r = repo();
    r.commit({ "a.txt": "ssh zorblax-box\n" });
    const { code, out } = pr(r, [], {
      BUZZ_GUARD_DENYLIST: "# private\nzorblax-box\n",
    });
    assert.equal(code, 1);
    assert.match(out, /denylisted term #1/);
    assert.ok(!out.includes("zorblax"), "denylisted terms must not be printed");
    const word = repo();
    word.commit({ "a.txt": "manual\n" });
    assert.equal(pr(word, [], { BUZZ_GUARD_DENYLIST: "anu" }).code, 0);
  });

  test("checks an IP followed by a path, but not a CIDR range", () => {
    const r = repo();
    r.commit({ "a.txt": `http://${S.publicIp}/1/x\n` });
    assert.equal(pr(r).code, 1);
    const ok = repo();
    ok.commit({ "a.txt": `${join("8.", "34.0.0")}/16 is a range\n` });
    assert.equal(pr(ok).code, 0);
  });

  test("in Actions: escapes annotation paths and hides the denylist index", () => {
    const r = repo();
    r.commit({ "dir,x/a:b%.txt": "zorblax-box\n" });
    const { code, out } = pr(r, [], {
      GITHUB_ACTIONS: "true",
      BUZZ_GUARD_DENYLIST: "zorblax-box",
    });
    assert.equal(code, 1, out);
    assert.match(out, /::error file=dir%2Cx\/a%3Ab%25\.txt,line=1::/);
    assert.match(out, /denylisted term(?! #)/);
  });

  test("warns when the denylist is expected but empty", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" });
    const { code, out } = pr(r, [], { GUARD_EXPECT_DENYLIST: "true" });
    assert.equal(code, 0);
    assert.match(out, /denylist is empty/);
  });

  test("ignores an unknown option, so an older checker runs newer workflows", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" });
    const { code, out } = pr(r, ["--future-flag", "value", "--other"]);
    assert.equal(code, 0, out);
    assert.match(out, /ignoring unknown option --future-flag/);
  });

  test("unit: IPv6 classification", () => {
    assert.match(classifyIPv6(S.tailnetIp6), /tailnet/);
    assert.match(classifyIPv6(S.publicIp6), /public/);
    assert.equal(classifyIPv6("fd7a:115c:a1e0::53"), null);
    assert.equal(classifyIPv6("fd7a:115c:a1e0::1"), null);
    assert.equal(classifyIPv6("2001:db8:85a3::8a2e:370:7334"), null);
    assert.equal(classifyIPv6("2024:12:01"), null);
    assert.equal(classifyIPv6("1:2:3:4:5:6:7:8:9"), null);
  });

  test("unit: IPv4 classification", () => {
    assert.equal(classifyIPv4(127, 0, 0, 1), null);
    assert.equal(classifyIPv4(203, 0, 113, 7), null);
    assert.equal(classifyIPv4(300, 1, 1, 1), null);
    assert.match(classifyIPv4(100, 100, 1, 2), /tailnet/);
    assert.match(classifyIPv4(52, 1, 2, 3), /public/);
  });

  test("unit: denylist and scanLeaks never echo values", () => {
    const found = scanLeaks(`x ${S.github} y`, compileDenylist(["y"]));
    assert.deepEqual(
      found.map((f) => f.rule),
      ["github-token", "denylist"],
    );
    assert.ok(!JSON.stringify(found).includes(S.github));
  });
});

describe("prototype-key lookups", () => {
  test("flags plain-object lookups keyed by a variable", () => {
    for (const line of [
      "const label = LABELS[kind] ?? kind;",
      'return fields[name] ?? "";',
      "if (key in seen) return;",
      "const known = !(name in registry);",
      "return opts.key in table ? 1 : 0;",
    ]) {
      assert.equal(scanProtoKeys(line).length, 1, line);
    }
  });

  test("leaves safe shapes alone", () => {
    for (const line of [
      'const v = LABELS["fixed"] ?? 0;',
      "const v = items[0] ?? null;",
      "const v = items[i] ?? null;",
      'const c = text[tag.end] ?? "";',
      "const v = rows[rows.length - 1] ?? null;",
      "for (const key in obj) {}",
      "type M = { [K in keyof T]: string };",
      'if ("constructor" in obj) {}',
      "// a comment: name in registry",
      " * a doc comment saying key in obj",
      "<p>Sign in to continue</p>",
      "const v = Object.hasOwn(MAP, k) ? MAP[k] ?? 0 : 0;",
      "const v = MAP[k] ?? 0; // proto-safe: k is one of three literals",
      "if (name in Object.prototype) return false;",
    ]) {
      assert.deepEqual(scanProtoKeys(line), [], line);
    }
  });

  test("warns, without failing, in JS/TS sources but not in tests or other files", () => {
    const r = repo();
    r.commit({
      "src/a.ts": "export const f = (name: string) => MAP[name] ?? 0;\n",
    });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
    assert.match(out, /! prototype-key lookups/);
    assert.match(out, /src\/a\.ts:1.*MAP\[name\] \?\?/);
    const ok = repo();
    ok.commit({
      "src/a.test.ts": "const x = MAP[k] ?? 0;\n",
      "notes.md": "MAP[k] ?? 0\n",
    });
    assert.match(pr(ok).out, /✓ prototype-key lookups/);
  });

  test("skips generated files, moved lines and merge commits", () => {
    const r = repo();
    r.commit({
      "gen/core.mjs":
        "// GENERATED by build.mjs. Do not edit.\nconst v = r[c] ?? 0;\n",
      "src/old.ts": "const v = MAP[name] ?? 0;\n",
    });
    r.base = r.g(["rev-parse", "HEAD"]);
    r.g(["mv", "src/old.ts", "src/new.ts"]);
    r.commit(
      {
        "gen/core.mjs":
          "// GENERATED by build.mjs. Do not edit.\nconst w = r[c] ?? 1;\n",
      },
      "move and regenerate",
    );
    r.g(["checkout", "-q", "-b", "side", r.base]);
    r.commit({ "src/b.ts": "one\n" }, "side");
    r.g(["checkout", "-q", "main"]);
    r.commit({ "src/b.ts": "two\n" }, "main");
    try {
      r.g(["merge", "-q", "side"]);
    } catch {}
    writeFileSync(path.join(r.dir, "src/b.ts"), "const v = MAP[name] ?? 2;\n");
    r.g(["add", "-A"]);
    r.g(["commit", "-q", "--no-edit"]);
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
    assert.match(out, /✓ prototype-key lookups/);
  });

  test("ignores a lookup a later commit in the PR fixed", () => {
    const r = repo();
    r.commit({ "src/a.ts": "const v = MAP[name] ?? 0;\n" });
    r.commit({ "src/a.ts": "const v = MAP.get(name) ?? 0;\n" });
    const { code, out } = pr(r);
    assert.equal(code, 0, out);
  });
});

describe("upstream-hot files", () => {
  const big = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");

  function forkWithHotFile() {
    const r = repo();
    r.commit({ "src/hot.ts": big }, "seed");
    r.g(["branch", "up"]);
    r.commit({ "src/cold.ts": big }, "fork-only file");
    r.g(["checkout", "-q", "up"]);
    r.commit({ "src/hot.ts": `${big}upstream edit\n` }, "upstream edit");
    r.g(["checkout", "-q", "main"]);
    r.g(["merge", "-q", "--no-edit", "up"]);
    r.base = r.g(["rev-parse", "HEAD"]);
    return r;
  }

  test("warns, without failing, when a PR deletes most of an upstream-hot file", () => {
    const r = forkWithHotFile();
    r.commit({ "src/hot.ts": "line 0\n", "src/cold.ts": "line 0\n" }, "split");
    const { code, out } = pr(r, ["--upstream", "up", "--hot-files"]);
    assert.equal(code, 0, out);
    assert.match(out, /src\/hot\.ts: this PR deletes or moves 40 of 41 lines/);
    assert.ok(!out.includes("src/cold.ts:"), out);
  });

  test("treats a moved file as deleted", () => {
    const r = forkWithHotFile();
    r.g(["mv", "src/hot.ts", "src/moved.ts"]);
    r.commit({}, "move");
    assert.match(
      pr(r, ["--upstream", "up", "--hot-files"]).out,
      /src\/hot\.ts: this PR deletes or moves/,
    );
  });

  test("skips upstream syncs", () => {
    const r = forkWithHotFile();
    r.g(["checkout", "-q", "up"]);
    r.g(["rm", "-q", "src/hot.ts"]);
    r.commit({}, "upstream deletes it");
    r.g(["checkout", "-q", "main"]);
    r.g(["merge", "-q", "--no-edit", "up"]);
    const { code, out } = pr(r, ["--upstream", "up", "--hot-files"]);
    assert.equal(code, 0, out);
    assert.match(out, /upstream-hot files: skipped/);
  });
});

describe("exempt identities in CI", () => {
  const sha = "a".repeat(40);
  const webFlow = {
    sha,
    authorName: "Display Name",
    authorEmail: DEFAULT_EMAIL,
    committerName: "GitHub",
    committerEmail: "noreply@github.com",
    message: "",
  };

  async function withApi(verified, fn) {
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ commit: { verification: { verified } } }));
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      return await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.close();
    }
  }

  test("accepts a web-flow commit GitHub reports as verified", async () => {
    const found = await withApi(true, (api) =>
      checkExemptVerified([webFlow], {
        GITHUB_API_URL: api,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_TOKEN: "t",
      }),
    );
    assert.deepEqual(found, []);
  });

  test("fails a forged web-flow or bot commit", async () => {
    const found = await withApi(false, (api) =>
      checkExemptVerified([webFlow], {
        GITHUB_API_URL: api,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_TOKEN: "t",
      }),
    );
    assert.equal(found.length, 1);
    assert.match(found[0].msg, /not report it as verified/);
  });

  test("fails closed without a token, and ignores our own commits", async () => {
    const found = await checkExemptVerified([webFlow], {});
    assert.match(found[0].msg, /can't be verified/);
    const own = { ...webFlow, committerEmail: DEFAULT_EMAIL };
    assert.deepEqual(await checkExemptVerified([own], {}), []);
  });
});

describe("workflow", () => {
  test("no PR code runs in the job that holds the denylist secret", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const wf = readFileSync(
      path.join(here, "..", "workflows", "guardrails.yml"),
      "utf8",
    );
    const jobs = wf.split(/\n(?= {2}[\w-]+:\n)/).slice(1);
    const secretJobs = jobs.filter((j) =>
      j.includes("secrets.BUZZ_GUARD_DENYLIST"),
    );
    assert.equal(secretJobs.length, 1, "one job holds the secret");
    assert.doesNotMatch(secretJobs[0], /node --test|guard\.test\.mjs/);
    assert.match(secretJobs[0], /--web-flow-names/);
    assert.ok(
      jobs.some((j) => /node --test \.github\/guard\/guard\.test\.mjs/.test(j)),
      "the self-test still runs in another job",
    );
  });
});
