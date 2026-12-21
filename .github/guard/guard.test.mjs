// Self-test for guard.mjs: feeds known-bad samples through real git
// repositories and asserts each one fails (and known-good ones pass).
//
//   node --test .github/guard/guard.test.mjs
//
// Every sample is assembled from pieces at runtime, so this file never contains
// a value the guard would flag in its own PR.

import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_EMAIL,
  classifyIPv4,
  compileDenylist,
  scanLeaks,
  scanProtoKeys,
} from "./guard.mjs";

const GUARD = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "guard.mjs",
);
const OK = { name: "Owner", email: DEFAULT_EMAIL };

// Samples, joined from pieces (see the header).
const join = (...parts) => parts.join("");
const TS_NET = join(".ts", ".net");
const S = {
  tailnetHost: join("wss://laptop.tail0000", TS_NET, "/relay"),
  gmail: join("real.person", "@gmail", ".com"),
  tailnetIp: join("100.", "95.12.34"),
  publicIp: join("8.", "34.5.6"),
  nsec: join("nsec1", "q".repeat(58)),
  github: join("ghp", "_", "a1B2".repeat(9)),
  anthropic: join("sk-", "ant-", "api03-", "Zz9".repeat(8)),
  pem: join("-----BEGIN ", "OPENSSH PRIVATE KEY-----"),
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
    assert.match(out, /author email is <abc@buzz>/);
    assert.match(out, /committer email is <abc@buzz>/);
  });

  test("fails a Buzz co-author trailer", () => {
    const r = repo();
    r.commit({ "a.txt": "x\n" }, `change\n\n${S.npubTrailer}`);
    const { code, out } = pr(r);
    assert.equal(code, 1);
    assert.match(out, /trailer names a Buzz identity/);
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
    assert.match(without.out, /contributor@example\.org/);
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

  test("fails in JS/TS sources, but not in tests or other files", () => {
    const r = repo();
    r.commit({
      "src/a.ts": "export const f = (name: string) => MAP[name] ?? 0;\n",
    });
    const { code, out } = pr(r);
    assert.equal(code, 1);
    assert.match(out, /src\/a\.ts:1.*MAP\[name\] \?\?/);
    const ok = repo();
    ok.commit({
      "src/a.test.ts": "const x = MAP[k] ?? 0;\n",
      "notes.md": "MAP[k] ?? 0\n",
    });
    assert.equal(pr(ok).code, 0);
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
