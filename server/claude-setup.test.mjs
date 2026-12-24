// This computer's Claude (claude-rpc.mjs and the modules under it) with a
// stand-in for `claude`: status, install, sign-in, API key and on/off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_ONLY_METHODS, assertMethodAllowed } from "./auth.mjs";
import { claudePlatform, createClaudeInstaller } from "./claude-install.mjs";
import { createClaudeRpc, createClaudeSwitch } from "./claude-rpc.mjs";
import { signInAddress } from "./claude-signin.mjs";
import { createClaudeStatus } from "./claude-status.mjs";
import { claudeCredentials, claudeKeyPath, normalizeClaudeKey } from "./runner/claude-key.mjs";
import { claudeState, claudeSwitchPath, readClaudeSwitch, stoppedWithServer, writeClaudeSwitch } from "./runner/claude-switch.mjs";
import { writeClaudeToken } from "./runner/claude-token.mjs";
import { createClaudeDriver } from "./runner/drivers/claude/driver.mjs";
import { createHostCredentialLoaders } from "./sandbox/proxy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "testing/fake-claude.sh");
// Shaped like a key, but not one.
const KEY = ["sk", "ant", "api03", "x".repeat(40)].join("-");
const OWNER = { authenticated: true, role: "admin" };
const pk = (n) => n.toString(16).padStart(64, "0");

async function until(check, what) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const exists = (file) => fs.access(file).then(() => true, () => false);

/** A throwaway home with (or without) the stand-in, and everything wired to it. */
async function setup(t, { installed = true, metas = [], states = {}, signIn = {}, installer = {}, pasteCode, onSwitched } = {}) {
  const home = await fs.mkdtemp(path.join("/tmp", "bh-claude-"));
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  await fs.mkdir(path.join(home, "fake"));
  const bin = path.join(home, ".local/bin/claude");
  if (installed) {
    await fs.mkdir(path.dirname(bin), { recursive: true });
    await fs.copyFile(FAKE, bin);
  }
  const vars = { HOME: home, PATH: process.env.PATH };
  const env = () => vars;
  const status = { ...states };
  const calls = [];
  const failing = new Set();
  const services = {
    status: async (pubkey) => status[pubkey] ?? "inactive",
    async enableAndStart(pubkey) {
      calls.push(["start", pubkey]);
      if (failing.has(pubkey)) throw new Error("no");
      status[pubkey] = "active";
    },
    async disableAndStop(pubkey) {
      calls.push(["stop", pubkey]);
      if (failing.has(pubkey)) throw new Error("no");
      status[pubkey] = "inactive";
    },
  };
  const lines = [];
  const log = { log: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const claudeSwitch = createClaudeSwitch({ env, services, listMetas: async () => metas, onSwitched, log });
  const seen = { signInChanged: 0, changed: 0 };
  const dataDir = path.join(home, "data");
  const rpc = createClaudeRpc({
    command: () => (existsSync(bin) ? bin : ""),
    env,
    dataDir,
    claudeSwitch,
    onSignInChanged: async () => void seen.signInChanged++,
    onChange: () => void seen.changed++,
    log,
    signIn: { graceMs: 300, ...signIn },
    installer,
    ...(pasteCode ? { pasteCode } : {}),
  });
  t.after(() => rpc.close());
  const answers = [];
  const call = async (method, params = {}, session = OWNER) => {
    const result = await rpc.methods[method]({}, params, session);
    answers.push(JSON.stringify(result));
    return result;
  };
  return { home, bin, vars, env, status, calls, failing, lines, claudeSwitch, seen, dataDir, rpc, call, answers };
}

test("every claude.* method is the owner's: guests, delegates and unauthenticated sockets are refused twice", async (t) => {
  const { rpc, home } = await setup(t);
  const names = Object.keys(rpc.methods);
  assert.deepEqual([...names].sort(), [...ADMIN_ONLY_METHODS].filter((name) => name.startsWith("claude.")).sort());
  const others = [
    { authenticated: true, role: "guest", tokenId: "tok_111111111111", ownerPubkey: pk(5), limits: { allowHostDesktop: true, allowedRuntimes: ["claude"] } },
    { authenticated: true, role: "delegate", tokenId: "tok_222222222222", ownerPubkey: pk(9) },
    { authenticated: false, role: "admin" },
    { authenticated: false, role: "guest" },
    undefined,
  ];
  for (const name of names) {
    for (const session of others) {
      assert.throws(() => assertMethodAllowed(session, name), /not permitted|Authentication required/, `${name}: the gate`);
      await assert.rejects(rpc.methods[name]({}, { enabled: false, key: KEY }, session), /only for this machine's owner/, `${name}: the method itself`);
    }
    assert.doesNotThrow(() => assertMethodAllowed(OWNER, name));
  }
  assert.equal(await exists(claudeSwitchPath({ HOME: home })), false, "nothing was changed");
  assert.equal(await exists(claudeKeyPath({ HOME: home })), false);
});

test("claude.status: not installed, signed out, subscription, key, token and environment", async (t) => {
  const s = await setup(t, { installed: false });
  let st = await s.call("claude.status");
  assert.deepEqual(st.claude, { installed: false });
  assert.equal(st.signIn.signedIn, null);
  assert.deepEqual([st.on, st.agents], [false, []]);

  await fs.mkdir(path.dirname(s.bin), { recursive: true });
  await fs.writeFile(s.bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.deepEqual((await s.call("claude.status")).claude, { installed: false, broken: true });
  await fs.rm(s.bin);
  await fs.copyFile(FAKE, s.bin);
  const signIn = async () => (await s.call("claude.status", { refresh: true })).signIn;
  assert.deepEqual((await s.call("claude.status")).claude, { installed: true, version: "9.9.9" });
  assert.deepEqual(await signIn(), { signedIn: false, method: null, subscription: false, key: { set: false } });

  await fs.mkdir(path.join(s.home, ".claude"));
  await fs.writeFile(path.join(s.home, ".claude/.credentials.json"), "LOGIN-SECRET");
  assert.deepEqual(await signIn(), { signedIn: true, method: "subscription", subscription: true, plan: "max", key: { set: false } });
  await writeClaudeToken(["sk", "ant", "oat01", "y".repeat(40)].join("-"), { env: s.vars });
  assert.equal((await signIn()).method, "setup-token");
  // The key wins over both; the login is still reported.
  await s.call("claude.key.set", { key: KEY });
  const both = await signIn();
  assert.deepEqual([both.method, both.source, both.subscription, both.key.set], ["api-key", "buzz", true, true]);
  s.vars.ANTHROPIC_API_KEY = "from-the-environment";
  assert.deepEqual([(await signIn()).method, (await signIn()).source], ["api-key", "environment"]);

  const said = s.answers.join() + s.lines.join();
  for (const secret of [KEY, "LOGIN-SECRET", "someone@example.com", "Private Org", "y".repeat(40)]) assert.equal(said.includes(secret), false, secret);
});

test("the API key: a 0600 file, handed to Claude only as a helper command, first for sandboxed agents too, gone when removed", async (t) => {
  const s = await setup(t);
  for (const bad of ["", "  ", "two words", 7, null, "hello-this-is-not-a-key-at-all-really", ["sk", "ant", "oat01", "z".repeat(40)].join("-"), "sk-ant-api03-short"])
    await assert.rejects(s.call("claude.key.set", { key: bad }), (error) => !String(bad ?? "").trim() || !error.message.includes(String(bad)));
  assert.throws(() => normalizeClaudeKey(["sk", "ant", "oat01", "z".repeat(40)].join("-")), /sign-in token/);
  const file = claudeKeyPath(s.vars);
  assert.equal(await exists(file), false);

  const set = await s.call("claude.key.set", { key: `  ${KEY}\n` });
  assert.equal(set.key.set, true);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.readFile(file, "utf8")).trim(), KEY);
  assert.equal(s.seen.signInChanged, 1, "running agents take it up");

  await writeClaudeToken(["sk", "ant", "oat01", "y".repeat(40)].join("-"), { env: s.vars });
  const handed = await claudeCredentials(s.vars);
  assert.deepEqual(handed.env, {}, "no key and no token in the environment");
  assert.equal(handed.args[0], "--settings");
  assert.equal(handed.args[1].includes(KEY), false, "nor in argv");
  const helper = JSON.parse(handed.args[1]).apiKeyHelper;
  assert.equal(spawnSync("sh", ["-c", helper], { encoding: "utf8" }).stdout.trim(), KEY);

  const loaders = createHostCredentialLoaders({ homeDir: s.home, env: {} });
  assert.deepEqual(await loaders.anthropic(), { mode: "api-key", value: KEY });
  assert.equal((await createHostCredentialLoaders({ homeDir: s.home, env: { ANTHROPIC_API_KEY: "env" } }).anthropic()).value, "env");

  const next = `${KEY}2`;
  await s.call("claude.key.set", { key: next });
  assert.equal((await fs.readFile(file, "utf8")).trim(), next, "replaced");
  assert.deepEqual(await s.call("claude.key.remove"), { removed: true, key: { set: false } });
  assert.equal(await exists(file), false);
  assert.deepEqual(await s.call("claude.key.remove"), { removed: false, key: { set: false } });
  assert.equal(s.seen.signInChanged, 3);
  assert.equal(Object.keys((await claudeCredentials(s.vars)).env).join(), "CLAUDE_CODE_OAUTH_TOKEN", "back to the token");
  assert.equal((s.answers.join() + s.lines.join()).includes(KEY), false);
});

test("a home folder with a quote in its name can't break out of the key helper command", async (t) => {
  const s = await setup(t);
  const home = path.join(s.home, "o'dd $(touch pwned) home");
  await fs.mkdir(home);
  const { writeClaudeKey } = await import("./runner/claude-key.mjs");
  await writeClaudeKey(KEY, { env: { HOME: home } });
  const helper = JSON.parse((await claudeCredentials({ HOME: home })).args[1]).apiKeyHelper;
  const ran = spawnSync("sh", ["-c", helper], { cwd: s.home, encoding: "utf8" });
  assert.equal(ran.stdout.trim(), KEY);
  assert.equal(await exists(path.join(s.home, "pwned")), false);
});

test("sign-in: the browser's address is passed on, one at a time, and success is what claude says afterwards", async (t) => {
  const s = await setup(t);
  Object.assign(s.vars, { ANTHROPIC_API_KEY: "env-key", CLAUDE_CODE_OAUTH_TOKEN: "env-token" });
  const started = await s.call("claude.signin.start");
  assert.equal(started.state, "starting");
  await assert.rejects(s.call("claude.signin.start"), /already waiting/);
  const waiting = await until(async () => ((await s.call("claude.progress")).attempt.state === "waiting" ? s.rpc.methods["claude.progress"]({}, {}, OWNER) : null), "the address");
  assert.match(waiting.attempt.url, /^https:\/\/claude\.com\/.*localhost/);
  assert.ok(Date.parse(waiting.attempt.expiresAt) > Date.now());
  const env = await fs.readFile(path.join(s.home, "fake/login-env"), "utf8");
  assert.doesNotMatch(env, /env-key|env-token/, "Claude signs in without another credential in the way");
  assert.equal((await fs.stat(path.join(s.dataDir, "claude-signin"))).mode & 0o777, 0o700);

  delete s.vars.ANTHROPIC_API_KEY;
  delete s.vars.CLAUDE_CODE_OAUTH_TOKEN;
  await fs.writeFile(path.join(s.home, "fake/answer"), "ok");
  const done = await until(async () => (await s.call("claude.progress")).attempt.state === "done" && s.call("claude.status"), "the sign-in");
  assert.deepEqual(done.attempt, { state: "done" }, "the address is gone");
  assert.equal(done.signIn.method, "subscription");
  await until(() => s.seen.signInChanged === 1, "agents to be told");
  assert.equal(await exists(path.join(s.dataDir, "claude-signin")), false);
  assert.doesNotMatch(s.lines.join("\n"), /SECRET|https?:/, "no address and no login in the log");
  assert.doesNotMatch(s.answers.join("\n"), /LOGIN-SECRET/);
});

test("sign-in: a refusal, cancelling, the time limit and a missing browser call each end cleanly", async (t) => {
  const s = await setup(t);
  const login = path.join(s.home, ".claude/.credentials.json");
  await fs.mkdir(path.dirname(login));
  await fs.writeFile(login, "EARLIER");
  const ended = (state) => until(async () => ((await s.call("claude.progress")).attempt.state === state ? (await s.call("claude.progress")).attempt : null), state);
  const gone = async () => {
    const pid = Number(await fs.readFile(path.join(s.home, "fake/login-pid"), "utf8"));
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "claude to be gone");
    assert.equal(await exists(path.join(s.dataDir, "claude-signin")), false);
  };

  await fs.writeFile(path.join(s.home, "fake/answer"), "wrong");
  await s.call("claude.signin.start");
  const refused = await ended("failed");
  assert.match(refused.error, /^That code wasn't accepted/);
  assert.doesNotMatch(refused.error, /SECRET|:\/\//);
  await fs.rm(path.join(s.home, "fake/answer"));

  await s.call("claude.signin.start");
  await ended("waiting");
  assert.deepEqual(await s.call("claude.signin.cancel"), { state: "cancelled" });
  await gone();
  assert.deepEqual(await s.call("claude.signin.cancel"), { state: "cancelled" }, "nothing to cancel is fine");
  // Before it has even started.
  const starting = s.call("claude.signin.start");
  await s.call("claude.signin.cancel");
  await starting;
  assert.equal((await s.call("claude.progress")).attempt.state, "cancelled");

  await fs.writeFile(path.join(s.home, "fake/no-browser"), "");
  await s.call("claude.signin.start");
  assert.match((await ended("waiting")).url, /^https:\/\/claude\.ai\/oauth/, "the printed address instead");
  await s.rpc.close();
  await gone();
  assert.equal(await fs.readFile(login, "utf8"), "EARLIER", "none of this touched the login that was there");
  assert.equal(s.seen.signInChanged, 0);

  const slow = await setup(t, { signIn: { timeLimitMs: 400 } });
  await slow.call("claude.signin.start");
  await until(async () => (await slow.call("claude.progress")).attempt.state === "timed-out", "the time limit");
  await until(async () => !(await exists(path.join(slow.dataDir, "claude-signin"))), "the folder to go");

  const none = await setup(t, { installed: false });
  await assert.rejects(none.call("claude.signin.start"), /isn't installed/);
});

test("a pasted code: refused while the setting is off, handed to Claude and nowhere else when it is on", async (t) => {
  const attempt = (s, state) => until(async () => ((await s.call("claude.progress")).attempt.state === state ? (await s.call("claude.progress")).attempt : null), state);
  const off = await setup(t);
  await off.call("claude.signin.start");
  const waiting = await attempt(off, "waiting");
  assert.equal("codeUrl" in waiting, false);
  assert.equal((await off.call("claude.status")).pasteCode, false);
  await assert.rejects(off.call("claude.signin.code", { code: "good#code" }), /turned off/);
  assert.equal((await attempt(off, "waiting")).state, "waiting");

  const s = await setup(t, { pasteCode: () => true });
  await assert.rejects(s.call("claude.signin.code", { code: "good#code" }), /No sign-in is waiting/);
  await s.call("claude.signin.start");
  assert.match((await attempt(s, "waiting")).codeUrl, /^https:\/\/claude\.ai\//);
  for (const bad of ["", "two words", "two\nlines", 7]) await assert.rejects(s.call("claude.signin.code", { code: bad }), /single line/);
  assert.equal((await s.call("claude.signin.code", { code: "PASTED-CUT-OFF" })).state, "checking");
  const again = await until(async () => ((await s.call("claude.progress")).attempt.codeError ? (await s.call("claude.progress")).attempt : null), "Claude to ask again");
  assert.equal(again.state, "waiting");
  await s.call("claude.signin.code", { code: "good#code" });
  await attempt(s, "done");
  assert.equal((await s.call("claude.status")).signIn.method, "subscription");

  await fs.rm(path.join(s.home, "fake/answer"));
  await s.call("claude.signin.start");
  await attempt(s, "waiting");
  await s.call("claude.signin.code", { code: "PASTED#WRONG" });
  assert.match((await attempt(s, "failed")).error, /wasn't accepted/);
  assert.doesNotMatch(s.answers.join() + s.lines.join(), /PASTED|good#code/);
});

test("only Anthropic's own https addresses are passed on to be opened", () => {
  assert.ok(signInAddress("https://claude.ai/oauth/authorize?x=1"));
  assert.ok(signInAddress(" https://platform.claude.com/oauth\n"));
  for (const bad of ["", "javascript:alert(1)", "http://claude.ai/", "https://claude.ai.example.com/", "https://notclaude.ai/", "https://user@claude.ai/", "https://claude.ai:8443/", "file:///etc/passwd"])
    assert.equal(signInAddress(bad), "", bad);
});

/** Anthropic's download server, with the stand-in as the program. */
function downloads({ program, checksum, hold = false, version = "9.9.9" }) {
  const asked = [];
  const sum = checksum ?? createHash("sha256").update(program).digest("hex");
  const fetchImpl = async (url, { signal }) => {
    asked.push(new URL(url).pathname.replace("/claude-code-releases", ""));
    if (url.endsWith("/latest")) return new Response(version);
    if (url.endsWith("/manifest.json")) return Response.json({ platforms: { "linux-x64": { checksum: sum, size: program.length } } });
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(program.subarray(0, 100));
          signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
          if (hold) return;
          controller.enqueue(program.subarray(100));
          controller.close();
        },
      }),
    );
  };
  return { fetchImpl, asked };
}

test("install: checked, with progress, cancellable, and skipped when Claude is there", async (t) => {
  const program = await fs.readFile(FAKE);
  const there = await setup(t, { installer: { fetchImpl: () => assert.fail("nothing to download") } });
  assert.deepEqual(await there.call("claude.install.start"), { state: "done", version: "9.9.9", already: true });

  const good = downloads({ program });
  const s = await setup(t, { installed: false, installer: { fetchImpl: good.fetchImpl, platform: "linux-x64" } });
  assert.equal((await s.call("claude.install.start")).state, "downloading");
  await until(async () => (await s.call("claude.progress")).install.state === "done", "the install");
  assert.deepEqual(good.asked, ["/latest", "/9.9.9/manifest.json", "/9.9.9/linux-x64/claude"]);
  assert.deepEqual((await s.call("claude.status")).claude, { installed: true, version: "9.9.9" });
  assert.equal((await fs.readFile(path.join(s.home, "fake/installed"), "utf8")).trim(), "9.9.9");
  assert.equal(await exists(path.join(s.dataDir, "claude-install")), false);

  const fails = async (options, pattern) => {
    const f = await setup(t, { installed: false, installer: { platform: "linux-x64", ...options } });
    await f.call("claude.install.start");
    const { install } = await until(async () => ((await f.call("claude.progress")).install.state === "failed" ? f.call("claude.progress") : null), "the failure");
    assert.match(install.error, pattern);
    assert.equal(await exists(f.bin), false, "nothing was installed or run");
    assert.equal(await exists(path.join(f.dataDir, "claude-install")), false);
  };
  await Promise.all([
    fails({ fetchImpl: downloads({ program, checksum: "0".repeat(64) }).fetchImpl }, /doesn't match Anthropic's checksum/),
    fails({ fetchImpl: downloads({ program, checksum: "nonsense" }).fetchImpl }, /checksum is missing/),
    fails({ fetchImpl: downloads({ program, version: "<html>" }).fetchImpl }, /didn't answer with a version/),
    fails({ fetchImpl: downloads({ program }).fetchImpl, platform: "linux-riscv" }, /no Claude for this computer/),
    fails({ fetchImpl: async () => new Response("", { status: 503 }) }, /answered 503/),
    fails({ fetchImpl: async () => Promise.reject(new TypeError("fetch failed")) }, /Can't reach/),
    fails({ fetchImpl: downloads({ program, hold: true }).fetchImpl, stallMs: 200 }, /The download stopped/),
  ]);

  const held = await setup(t, { installed: false, installer: { fetchImpl: downloads({ program, hold: true }).fetchImpl, platform: "linux-x64" } });
  await held.call("claude.install.start");
  await assert.rejects(held.call("claude.install.start"), /already being installed/);
  const half = await until(async () => ((await held.call("claude.progress")).install.received > 0 ? (await held.call("claude.progress")).install : null), "some progress");
  assert.deepEqual([half.state, half.received, half.total], ["downloading", 100, program.length]);
  assert.deepEqual(await held.call("claude.install.cancel"), { state: "cancelled" });
  assert.equal(await exists(path.join(held.dataDir, "claude-install")), false);
  assert.equal(await exists(held.bin), false);
});

test("claudePlatform names Anthropic's builds", () => {
  assert.equal(claudePlatform({ platform: "darwin", arch: "arm64" }), "darwin-arm64");
  assert.equal(claudePlatform({ platform: "linux", arch: "x64", musl: false }), "linux-x64");
  assert.equal(claudePlatform({ platform: "linux", arch: "arm64", musl: true }), "linux-arm64-musl");
  assert.equal(claudePlatform({ platform: "win32", arch: "x64" }), "");
  assert.equal(typeof createClaudeInstaller, "function");
});

const agents = () => [
  { pubkey: pk(1), name: "Ada", runtime: "claude", runner: "host", activated: true },
  { pubkey: pk(2), name: "Boxed", runtime: "claude", runner: "docker", activated: true },
  { pubkey: pk(3), name: "Hera", runtime: "hermes", runner: "host", activated: true },
  { pubkey: pk(4), name: "Resting", runtime: "claude", runner: "host", activated: true },
  { pubkey: pk(5), name: "Half made", runtime: "claude", runner: "host", activated: false },
];
const running = () => ({ [pk(1)]: "active", [pk(2)]: "active", [pk(3)]: "active", [pk(4)]: "inactive" });

test("off stops only this computer's Claude agents and names them; on starts those again", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  const before = await s.call("claude.status");
  assert.equal(before.on, true, "never chosen, with Claude agents: on");
  assert.deepEqual(before.agents.map((a) => [a.name, a.running]), [["Ada", true], ["Boxed", true], ["Resting", false]]);

  await assert.rejects(s.call("claude.set", { enabled: "false" }), /true or false/);
  const off = await s.call("claude.set", { enabled: false });
  assert.equal(off.on, false);
  assert.deepEqual(off.stopped.map((a) => a.name).sort(), ["Ada", "Boxed"]);
  assert.deepEqual(off.failed, []);
  assert.deepEqual(s.calls.map(([what, p]) => [what, p]).sort(), [["stop", pk(1)], ["stop", pk(2)]]);
  const { on: isOn, agents: down } = await s.call("claude.status");
  assert.equal(isOn, false);
  assert.deepEqual(down.map((a) => [a.name, a.leftStopped]), [["Ada", undefined], ["Boxed", undefined], ["Resting", true]]);
  assert.equal(await s.claudeSwitch.holds({ runtime: "claude" }), true);
  assert.equal(await s.claudeSwitch.holds({ runtime: "hermes" }), false);
  await assert.rejects(s.rpc.assertOn("claude"), /turned off/);
  await s.rpc.assertOn("hermes");

  s.calls.length = 0;
  const on = await s.call("claude.set", { enabled: true });
  assert.deepEqual(on.started.map((a) => a.name).sort(), ["Ada", "Boxed"], "not the one that was stopped by hand");
  assert.equal((await s.call("claude.status")).on, true);
  s.calls.length = 0;
  assert.deepEqual(await s.call("claude.set", { enabled: true }), { on: true, started: [], failed: [] });
  assert.deepEqual(s.calls, []);
});

test("off says who couldn't be stopped, and asking again tries them again", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  s.failing.add(pk(2));
  assert.deepEqual((await s.call("claude.set", { enabled: false })).failed, [{ pubkey: pk(2), name: "Boxed" }]);
  s.failing.clear();
  s.calls.length = 0;
  await s.call("claude.set", { enabled: false });
  assert.ok(s.calls.some(([, p]) => p === pk(2)));
  assert.deepEqual((await readClaudeSwitch({ env: s.vars })).leftStopped, [pk(4)], "still knows which one was stopped before");
});

test("an agent that didn't start when Claude was turned on is tried again, and never taken for one stopped by hand", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  const boxed = { pubkey: pk(2), name: "Boxed" };
  const failsToStart = async () => {
    await s.call("claude.set", { enabled: false });
    s.failing.add(pk(2));
    assert.deepEqual((await s.call("claude.set", { enabled: true })).failed, [boxed]);
  };
  await failsToStart();
  assert.deepEqual((await s.call("claude.status")).agents.map((a) => [a.name, a.running, a.startFailed]), [["Ada", true, undefined], ["Boxed", false, true], ["Resting", false, undefined]]);
  await failsToStart(); // off and on again
  assert.deepEqual((await readClaudeSwitch({ env: s.vars })).retry, [pk(2)]);
  s.failing.clear();
  s.calls.length = 0;
  assert.deepEqual(await s.call("claude.set", { enabled: true }), { on: true, started: [boxed], failed: [] });
  assert.deepEqual(await s.call("claude.set", { enabled: true }), { on: true, started: [], failed: [] });
  assert.deepEqual(s.calls, [["start", pk(2)]], "only that one, once");
  await failsToStart();
  s.failing.clear();
  await s.rpc.start();
  assert.equal(s.status[pk(2)], "active", "also when buzz-host starts");
  assert.equal(s.status[pk(4)], "inactive", "the one stopped by hand stays down");

  await writeClaudeSwitch({ enabled: true, starting: true, leftStopped: [pk(4)] }, { env: s.vars });
  s.status[pk(1)] = "inactive"; // cut short before Ada was started
  await s.call("claude.set", { enabled: false });
  assert.deepEqual((await readClaudeSwitch({ env: s.vars })).leftStopped, [pk(4)]);
});

test("an agent that failed to start, ran later and was stopped by hand stays down", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  await s.call("claude.set", { enabled: false });
  s.failing.add(pk(2));
  await s.call("claude.set", { enabled: true });
  s.failing.clear();
  s.status[pk(2)] = "active"; // started after all
  await s.call("claude.status");
  s.status[pk(2)] = "inactive"; // stopped by hand
  s.calls.length = 0;
  await s.rpc.start();
  assert.deepEqual(await s.call("claude.set", { enabled: true }), { on: true, started: [], failed: [] });
  assert.deepEqual(s.calls, []);
  assert.equal((await readClaudeSwitch({ env: s.vars })).enabled, true);
});

test("agents that stopped with buzz-host start with it, or with the next on; one stopped by hand before doesn't", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  const down = async () => {
    for (const p of [pk(1), pk(2)]) s.status[p] = "inactive";
    await stoppedWithServer([pk(1), pk(2)], { env: s.vars });
    s.calls.length = 0;
  };
  await down();
  await s.rpc.start();
  assert.deepEqual(s.calls.map(([w, p]) => [w, p]).sort(), [["start", pk(1)], ["start", pk(2)]]);
  await down();
  await s.call("claude.set", { enabled: false });
  assert.deepEqual((await readClaudeSwitch({ env: s.vars })).leftStopped, [pk(4)]);
  await s.call("claude.set", { enabled: true });
  assert.deepEqual([s.status[pk(1)], s.status[pk(4)]], ["active", "inactive"]);
});

test("starting buzz-host starts an agent once, also when the app turns Claude on right after, and none while Claude is off", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  const down = async () => {
    for (const p of [pk(1), pk(2)]) s.status[p] = "inactive";
    await stoppedWithServer([pk(1), pk(2)], { env: s.vars });
    s.calls.length = 0;
  };
  const once = [["start", pk(1)], ["start", pk(2)]];
  const calls = () => s.calls.map(([w, p]) => [w, p]).sort();
  await down();
  await Promise.all([s.rpc.start(), s.call("claude.set", { enabled: true }), s.call("claude.set", { enabled: true })]);
  assert.deepEqual(calls(), once);
  await s.rpc.start(); // buzz-host restarts, its agents still run
  assert.deepEqual(calls(), once);

  // Off, then buzz-host stops and starts: also with agents noted before.
  await down();
  await s.call("claude.set", { enabled: false });
  await stoppedWithServer([pk(1), pk(2)], { env: s.vars });
  s.calls.length = 0;
  await s.rpc.start();
  assert.deepEqual(calls(), []);
  await writeClaudeSwitch({ enabled: false, down: true, retry: [pk(1)], leftStopped: [] }, { env: s.vars });
  await s.rpc.start();
  assert.deepEqual([calls(), s.status[pk(1)]], [[], "inactive"]);
});

test("a choice that can't be saved: buzz-host starts, nobody goes silent, and a new Claude agent can be made", async (t) => {
  const s = await setup(t, { metas: agents(), states: running() });
  await fs.writeFile(path.join(s.home, ".config"), "not a folder");
  await s.rpc.start();
  assert.ok(s.lines.some((line) => /start-up/.test(line)), "logged");
  await s.claudeSwitch.used();
  await assert.rejects(s.call("claude.set", { enabled: false }));
  assert.deepEqual(s.calls, []);
  assert.equal((await s.call("claude.status")).on, true);
  await s.rpc.assertOn("claude");
});

test("when Claude was off is remembered for the timers that came due then, and the other agents' runners are told", async (t) => {
  let told = 0;
  const s = await setup(t, { metas: agents(), states: running(), onSwitched: async () => void told++ });
  assert.deepEqual(await claudeState({ env: s.vars }), { off: false, offPeriods: [] });
  const start = Date.now();
  await s.call("claude.set", { enabled: false });
  const [[from, to]] = (await claudeState({ env: s.vars })).offPeriods;
  assert.ok(from >= start && to === null);
  await s.call("claude.set", { enabled: false });
  await s.call("claude.set", { enabled: true });
  const { off, offPeriods } = await claudeState({ env: s.vars });
  assert.equal(off, false);
  assert.equal(offPeriods.length, 1);
  assert.equal(offPeriods[0][0], from);
  assert.ok(offPeriods[0][1] >= from);
  assert.equal(told, 3);
  for (let i = 0; i < 12; i++) for (const enabled of [false, true]) await s.call("claude.set", { enabled });
  assert.equal((await claudeState({ env: s.vars })).offPeriods.length, 10);
});

for (const [what, prepare, uses] of [
  ["a key helper in Claude's settings", (s) => fs.writeFile(path.join(s.home, ".claude/settings.json"), '{"apiKeyHelper":"echo x"}'), { method: "api-key", source: "claude-settings", subscription: true }],
  ["Bedrock in Claude's settings", (s) => fs.writeFile(path.join(s.home, ".claude/settings.json"), '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}'), { method: "other", provider: "bedrock", subscription: true }],
  ["Bedrock in the environment", (s) => void (s.vars.CLAUDE_CODE_USE_BEDROCK = "1"), { method: "other", provider: "bedrock", subscription: true }],
  ["Bedrock set by an administrator, which can't be left out", (s) => fs.writeFile(path.join(s.home, "fake/managed-bedrock"), ""), { method: "other", provider: "bedrock", subscription: null }],
])
  test(`a sign-in that worked is done with ${what}; the login and what Claude uses are separate facts`, async (t) => {
    const s = await setup(t);
    await fs.mkdir(path.join(s.home, ".claude"));
    await prepare(s);
    await s.call("claude.signin.start");
    await until(async () => (await s.call("claude.progress")).attempt.state === "waiting", "the address");
    await fs.writeFile(path.join(s.home, "fake/answer"), "ok");
    await until(async () => !["waiting", "starting"].includes((await s.call("claude.progress")).attempt.state), "the end");
    assert.deepEqual((await s.call("claude.progress")).attempt, { state: "done" });
    const { signIn } = await s.call("claude.status", { refresh: true });
    for (const [name, value] of Object.entries(uses)) assert.equal(signIn[name], value, name);
    assert.equal(signIn.signedIn, true);
  });

test("start-up: an existing setup is recorded as on, a new one stays undecided, a cut-short switch is finished", async (t) => {
  const old = await setup(t, { metas: agents(), states: running() });
  await old.rpc.start();
  assert.equal((await readClaudeSwitch({ env: old.vars })).enabled, true);
  assert.deepEqual(old.calls, [], "and no agent was touched");

  const fresh = await setup(t);
  await fresh.rpc.start();
  assert.equal((await readClaudeSwitch({ env: fresh.vars })).enabled, null);
  assert.equal((await fresh.call("claude.status")).on, false);
  await fresh.rpc.assertOn("claude"); // an app older than claude.* can still make a Claude agent
  await fresh.claudeSwitch.used();
  assert.equal((await fresh.call("claude.status")).on, true);

  const cutOff = await setup(t, { metas: agents(), states: running() });
  await writeClaudeSwitch({ enabled: false, leftStopped: [pk(4)] }, { env: cutOff.vars });
  await cutOff.rpc.start();
  assert.deepEqual(cutOff.calls.map(([w, p]) => [w, p]).sort(), [["stop", pk(1)], ["stop", pk(2)]]);

  const cutOn = await setup(t, { metas: agents() });
  await writeClaudeSwitch({ enabled: true, starting: true, leftStopped: [pk(4)] }, { env: cutOn.vars });
  await cutOn.rpc.start();
  assert.deepEqual(cutOn.calls.map(([w, p]) => [w, p]).sort(), [["start", pk(1)], ["start", pk(2)]]);
  assert.equal((await readClaudeSwitch({ env: cutOn.vars })).starting, false);

  await fs.writeFile(claudeSwitchPath(old.vars), "{ broken");
  assert.equal((await readClaudeSwitch({ env: old.vars })).enabled, null, "a damaged file silences nobody");
});

test("agent-run keeps a Claude agent down while Claude is off, and only a Claude agent", async (t) => {
  const s = await setup(t);
  const start = async (n, runtime) => {
    const dir = path.join(s.home, ".local/share/buzz-host/agents", pk(n));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "key"), "x");
    await fs.writeFile(path.join(dir, "auth.json"), "[]");
    // The docker branch: its missing docker-run (127) shows agent-run got past the check.
    await fs.writeFile(path.join(dir, "runtime.env"), `export BUZZ_HOST_RUNTIME='${runtime}'\nexport BUZZ_HOST_RUNNER='docker'\n`);
    return spawnSync("bash", [path.join(HERE, "agent-run"), pk(n)], { env: { HOME: s.home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  };
  assert.match((await start(1, "claude")).stderr, /docker-run/, "never chosen");
  await writeClaudeSwitch({ enabled: true }, { env: s.vars });
  assert.match((await start(1, "claude")).stderr, /docker-run/, "on");
  await writeClaudeSwitch({ enabled: false }, { env: s.vars });
  const held = await start(1, "claude");
  assert.match(held.stderr, /turned off/);
  assert.equal(held.status, process.platform === "darwin" ? 0 : 78);
  assert.match((await start(3, "hermes")).stderr, /docker-run/, "another runtime isn't held");
});

test("the Claude driver starts nothing while Claude is off (another agent's Claude chat, a worker)", async (t) => {
  const s = await setup(t);
  const spawned = [];
  const driver = createClaudeDriver({ env: s.vars, command: "claude", version: "9.9.9", spawnImpl: (...args) => (spawned.push(args), assert.fail("started claude")) });
  await writeClaudeSwitch({ enabled: false }, { env: s.vars });
  await assert.rejects(driver.open({ cwd: s.home }), /Claude is turned off on this computer/);
  assert.equal(spawned.length, 0);
});

test("createClaudeStatus asks claude once for several readers", async () => {
  let runs = 0;
  const status = createClaudeStatus({ command: () => FAKE, env: () => ({ HOME: "/nonexistent" }), run: async () => (runs++, '{"loggedIn":true,"authMethod":"claude.ai"}') });
  await Promise.all([status.signIn(), status.signIn(), status.signIn()]);
  assert.equal(runs, 1);
  status.changed();
  await status.signIn();
  assert.equal(runs, 2);
});
