// Custom runtimes ("bring your own harness"): definitions + secrets files,
// their safety checks, target parsing/resolution, and the ACP driver running
// a registered CLI (the scripted fake adapter behind an executable wrapper).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseTarget as catalogParseTarget } from "../../catalog.mjs";
import { applyCustomRuntimeOptIn, createDriverSet } from "../main.mjs";
import { chatTarget, effectiveTarget } from "../session/runtimes.mjs";
import { createAcpDriver } from "./acp/driver.mjs";
import { AcpProcess, STDERR_LIMIT } from "./acp/process.mjs";
import { AUTH_ERROR_CODE } from "./acp/session.mjs";
import { isUnusableCustom, nativeRuntimeStatus, parseTarget, resolveTarget, runnableRuntimes, runtimeTitle } from "./acp/targets.mjs";
import {
  clearCustomRuntimeCache,
  commandProblem,
  customFingerprint,
  normalizeDefinition,
  publicView,
  readDefinitions,
  readSecrets,
  resolveCustom,
} from "./custom-runtimes.mjs";
import { isSupportedRuntime, runtimeList, runtimeProblem } from "./registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "acp", "testing", "fake-acp.mjs");
const quiet = { warn() {}, error() {}, log() {}, debug() {}, info() {} };
const SECRET = "sk-test-very-secret-value-123456";

async function home(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "custom-rt-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, ".config", "buzz-host"), { recursive: true, mode: 0o700 });
  clearCustomRuntimeCache();
  return dir;
}

/** An executable wrapper around the fake adapter (a custom runtime's command must be an executable file). */
async function fakeCli(dir) {
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin, { recursive: true, mode: 0o700 });
  const file = path.join(bin, "fake-cli");
  await fs.writeFile(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
  return file;
}

async function writeDefs(dir, runtimes, { mode = 0o600 } = {}) {
  const file = path.join(dir, ".config", "buzz-host", "runtimes.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, runtimes }), { mode });
  await fs.chmod(file, mode);
  clearCustomRuntimeCache();
  return file;
}

async function writeSecrets(dir, runtimes, { mode = 0o600 } = {}) {
  const file = path.join(dir, ".config", "buzz-host", "runtime-secrets.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, runtimes }), { mode });
  await fs.chmod(file, mode);
  clearCustomRuntimeCache();
  return file;
}

async function readLog(file) {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function setup(t, { def = {}, secrets = { FAKE_SECRET: SECRET }, script = {} } = {}) {
  const dir = await home(t);
  const cli = await fakeCli(dir);
  const log = path.join(dir, "fake.jsonl");
  await writeDefs(dir, { fake: { title: "Fake CLI", command: cli, args: ["acp"], env: { FAKE_PLAIN: "plain" }, ...def } });
  if (secrets) await writeSecrets(dir, { fake: secrets });
  const env = { ...process.env, HOME: dir, FAKE_ACP_LOG: log, FAKE_ACP_SCRIPT: JSON.stringify(script), BUZZ_HOST_SANDBOX: "", BUZZ_HOST_NO_CUSTOM_RUNTIMES: "", BUZZ_HOST_RUNTIMES_FILE: "", BUZZ_HOST_RUNTIME_SECRETS_FILE: "" };
  return { dir, cli, log, env };
}

// ---------- parsing ----------

test("custom:<slug> parses by shape; bad, reserved and built-in-looking slugs don't", () => {
  assert.deepEqual(parseTarget("custom:opencode"), { runtime: "custom:opencode", profile: "", target: "custom:opencode", custom: "opencode" });
  assert.deepEqual(parseTarget(" Custom:OpenCode "), { runtime: "custom:opencode", profile: "", target: "custom:opencode", custom: "opencode" });
  for (const bad of ["custom:", "custom:-x", "custom:a_b", "custom:a b", `custom:${"x".repeat(33)}`, "custom:claude", "custom:hermes", "custom:default"]) {
    assert.equal(parseTarget(bad), null, bad);
  }
  // The catalog's parser agrees, and honours the known-runtime set.
  assert.deepEqual(catalogParseTarget("custom:opencode"), { runtime: "custom:opencode", profile: "", target: "custom:opencode" });
  assert.equal(catalogParseTarget("custom:opencode", new Set(["claude"])), null);
  assert.deepEqual(catalogParseTarget("custom:opencode", new Set(["custom:opencode"])).target, "custom:opencode");
  assert.equal(catalogParseTarget("custom:Bad_Slug"), null);
});

test("titles, availability and the runtime list come from the definitions file", async (t) => {
  const { env, dir, cli } = await setup(t);
  process.env.HOME = dir; // runtimeTitle reads the process env
  t.after(() => { process.env.HOME = os.homedir(); clearCustomRuntimeCache(); });
  assert.equal(runtimeTitle("custom:fake"), "Fake CLI");
  assert.equal(runtimeTitle("custom:nope"), "nope");
  const spec = resolveTarget("custom:fake", { env });
  assert.equal(spec.available, true);
  assert.equal(spec.protocol, "acp");
  assert.equal(spec.command, cli);
  assert.deepEqual(spec.args, ["acp"]);
  assert.equal(spec.env.FAKE_PLAIN, "plain");
  assert.equal(spec.env.FAKE_SECRET, SECRET);
  assert.equal(spec.compactDefault, "");
  assert.deepEqual(nativeRuntimeStatus("custom:fake", { env }), { id: "custom:fake", title: "Fake CLI", available: true });
  assert.deepEqual(runnableRuntimes(env), ["claude", "hermes", "antigravity", "custom:fake"]);
  assert.deepEqual(runtimeList(env).at(-1), { id: "custom:fake", title: "Fake CLI", custom: true });
  assert.equal(isSupportedRuntime("custom:fake", env), true);
  assert.equal(isSupportedRuntime("custom:nope", env), false);
  assert.match(runtimeProblem("custom:nope", env), /no custom runtime "nope"/);

  const missing = resolveTarget("custom:nope", { env });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /isn't set up/);

  await writeDefs(dir, { fake: { title: "Fake CLI", command: cli, enabled: false } });
  assert.match(resolveTarget("custom:fake", { env }).reason, /disabled/);
  assert.equal(isSupportedRuntime("custom:fake", env), false);
  assert.match(runtimeProblem("custom:fake", env), /disabled/);
  assert.deepEqual(runnableRuntimes(env), ["claude", "hermes", "antigravity"]);

  await writeDefs(dir, { fake: { title: "Fake CLI", command: path.join(dir, "bin", "gone") } });
  assert.match(resolveTarget("custom:fake", { env }).reason, /isn't installed/);
});

test("custom runtimes never resolve in the Docker sandbox or for a guest's agent, and ignore adapter overrides", async (t) => {
  const { env } = await setup(t);
  assert.match(resolveTarget("custom:fake", { env: { ...env, BUZZ_HOST_SANDBOX: "1" } }).reason, /Docker sandbox/);
  assert.match(resolveTarget("custom:fake", { env: { ...env, BUZZ_HOST_NO_CUSTOM_RUNTIMES: "1" } }).reason, /owner's own agents/);
  // The sandbox/test override vector can't point a custom id at another command.
  const overridden = resolveTarget("custom:fake", { env: { ...env, BUZZ_HOST_ADAPTERS_JSON: JSON.stringify({ "custom:fake": ["/bin/false"] }) } });
  assert.notEqual(overridden.command, "/bin/false");
});

test("a runner opts in to custom runtimes only with BUZZ_HOST_CUSTOM_RUNTIMES=1; a blocked one doesn't list them", async (t) => {
  const { env } = await setup(t);
  assert.equal(applyCustomRuntimeOptIn({}).BUZZ_HOST_NO_CUSTOM_RUNTIMES, "1");
  assert.equal(applyCustomRuntimeOptIn({ BUZZ_HOST_CUSTOM_RUNTIMES: "0" }).BUZZ_HOST_NO_CUSTOM_RUNTIMES, "1");
  assert.equal(applyCustomRuntimeOptIn({ BUZZ_HOST_CUSTOM_RUNTIMES: "1" }).BUZZ_HOST_NO_CUSTOM_RUNTIMES, undefined);
  assert.ok(runnableRuntimes(env).includes("custom:fake"));
  assert.ok(!runnableRuntimes({ ...env, BUZZ_HOST_NO_CUSTOM_RUNTIMES: "1" }).some((id) => id.startsWith("custom:")));
  assert.ok(!runnableRuntimes({ ...env, BUZZ_HOST_SANDBOX: "1" }).some((id) => id.startsWith("custom:")));
});

test("a symlinked command: its written path's folders are checked too, and the checked real file is what starts", async (t) => {
  const { dir, cli, env } = await setup(t);
  // A link in a folder only the owner can change: fine, and resolveCustom hands back the real file.
  const safe = path.join(dir, "links");
  await fs.mkdir(safe, { mode: 0o700 });
  await fs.symlink(cli, path.join(safe, "fake-link"));
  assert.equal(commandProblem(path.join(safe, "fake-link")), "");
  await writeDefs(dir, { fake: { title: "Fake CLI", command: path.join(safe, "fake-link") } });
  assert.equal(resolveCustom("fake", { env }).command, await fs.realpath(cli));
  // The same link in a folder anyone can write (not sticky): someone could swap it, so it's refused.
  const open = path.join(dir, "open");
  await fs.mkdir(open);
  await fs.chmod(open, 0o777);
  await fs.symlink(cli, path.join(open, "fake-link"));
  assert.match(commandProblem(path.join(open, "fake-link")), /can be changed by other users/);
});

test("an over-long stderr line is redacted whole and the rest of it dropped (no secret split across pieces)", () => {
  const lines = [];
  const proc = new AcpProcess({ command: "/bin/true", redact: (text) => text.split(SECRET).join("***"), onStderrLine: (line) => lines.push(line), log: quiet });
  const pad = "x".repeat(STDERR_LIMIT - 10);
  proc.onStderr(pad);
  proc.onStderr(`${SECRET.slice(0, 12)}`);
  proc.onStderr(`${SECRET.slice(12)} tail\nnext line ${SECRET}\n`);
  const all = lines.join("\n");
  assert.ok(!all.includes(SECRET.slice(12)), "the second half of the secret never shows");
  assert.ok(lines.some((line) => line === "next line ***"));
});

// ---------- file safety ----------

test("a definitions or secrets file other users could change (or read) is refused", async (t) => {
  const { env, dir } = await setup(t);
  const defs = path.join(dir, ".config", "buzz-host", "runtimes.json");
  await fs.chmod(defs, 0o620);
  clearCustomRuntimeCache();
  assert.match(readDefinitions(env).error, /writable by other users/);
  assert.match(resolveTarget("custom:fake", { env }).reason, /custom runtimes are off/);
  await fs.chmod(defs, 0o644); // world-readable definitions are fine (no secrets in it)
  clearCustomRuntimeCache();
  assert.equal(readDefinitions(env).error, undefined);

  const secrets = path.join(dir, ".config", "buzz-host", "runtime-secrets.json");
  await fs.chmod(secrets, 0o640);
  clearCustomRuntimeCache();
  assert.match(readSecrets(env).error, /readable by other users/);
  const spec = resolveTarget("custom:fake", { env });
  assert.equal(spec.available, false);
  assert.match(spec.reason, /secrets can't be used/);

  await fs.chmod(secrets, 0o600);
  await fs.chmod(path.join(dir, ".config", "buzz-host"), 0o777);
  clearCustomRuntimeCache();
  assert.match(readDefinitions(env).error, /folder other users can change/);
  // Fixing the folder (as doctor says) is seen without touching the file or a restart…
  await fs.chmod(path.join(dir, ".config", "buzz-host"), 0o700);
  assert.equal(readDefinitions(env).error, undefined);
  assert.equal(readSecrets(env).error, undefined);
  // …and so is loosening it again after a good read.
  await fs.chmod(path.join(dir, ".config"), 0o777);
  assert.match(readDefinitions(env).error, /can be changed by other users/);
  await fs.chmod(path.join(dir, ".config"), 0o700);
  assert.equal(readDefinitions(env).error, undefined);

  // A symlinked file is refused (it could point anywhere).
  await fs.rename(defs, `${defs}.real`);
  await fs.symlink(`${defs}.real`, defs);
  clearCustomRuntimeCache();
  assert.match(readDefinitions(env).error, /symlink/);
});

test("definitions: bad names, reserved env, relative or unsafe commands are refused", async (t) => {
  const dir = await home(t);
  const cli = await fakeCli(dir);
  const ok = (input) => normalizeDefinition("x", { command: cli, ...input }, { checkCommand: true });
  assert.equal(ok({}).title, "x");
  assert.equal(ok({}).cwd, "folder");
  assert.throws(() => normalizeDefinition("Bad", { command: cli }), /isn't a usable name/);
  assert.throws(() => normalizeDefinition("claude", { command: cli }), /isn't a usable name/);
  assert.throws(() => ok({ command: "opencode" }), /absolute path/);
  assert.throws(() => ok({ env: { "bad-name": "1" } }), /must match/);
  for (const name of ["BUZZ_PRIVATE_KEY", "BUZZHOST_AGENT", "HOME", "PATH", "XDG_RUNTIME_DIR", "HERMES_ACP_SKIP_CONFIGURED_MCP", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0"]) {
    assert.throws(() => ok({ env: { [name]: "1" } }), /reserved/, name);
  }
  assert.throws(() => ok({ args: ["a", 1] }), /list of strings/);
  assert.throws(() => ok({ cwd: "/tmp" }), /cwd must be/);
  assert.throws(() => ok({ pathPrepend: ["relative"] }), /pathPrepend/);
  assert.throws(() => ok({ icon: "data:image/svg+xml;base64,PHN2Zz4=" }), /icon must be/);
  assert.throws(() => ok({ title: "two\nlines" }), /one line/);
  assert.equal(ok({ icon: "data:image/png;base64,iVBORw0KGgo=" }).icon, "data:image/png;base64,iVBORw0KGgo=");

  // Not executable, group-writable, or in a folder others can write.
  const plain = path.join(dir, "bin", "plain");
  await fs.writeFile(plain, "#!/bin/sh\n", { mode: 0o600 });
  assert.match(commandProblem(plain), /isn't executable/);
  await fs.chmod(plain, 0o770);
  assert.match(commandProblem(plain), /changed by other users/);
  await fs.chmod(plain, 0o700);
  assert.equal(commandProblem(plain), "");
  await fs.chmod(path.join(dir, "bin"), 0o777);
  assert.match(commandProblem(plain), /can be changed by other users/);
  await fs.chmod(path.join(dir, "bin"), 0o700);
  assert.match(commandProblem(path.join(dir, "bin", "none")), /doesn't exist/);
  assert.match(commandProblem("relative/x"), /absolute/);
});

test("secrets: never in the public view; a removed or disabled runtime's chats fall back to the agent's own runtime", async (t) => {
  const { env, dir, cli } = await setup(t);
  const view = publicView("fake", readDefinitions(env).runtimes.fake, { env });
  assert.deepEqual(view.secretNames, ["FAKE_SECRET"]);
  assert.deepEqual(view.envNames, ["FAKE_PLAIN"]);
  assert.equal(JSON.stringify(view).includes(SECRET), false);
  assert.equal(JSON.stringify(view).includes("plain\""), false);

  const fp = customFingerprint("fake", env);
  assert.equal(fp.length, 16);
  assert.equal(fp.includes(SECRET), false);
  await writeSecrets(dir, { fake: { FAKE_SECRET: "another-secret-value" } });
  assert.notEqual(customFingerprint("fake", env), fp);

  const settings = { chan: { runtime: "custom:fake" } };
  process.env.HOME = dir;
  t.after(() => { process.env.HOME = os.homedir(); clearCustomRuntimeCache(); });
  assert.equal(effectiveTarget(settings, "chan", "claude"), "custom:fake");
  await writeDefs(dir, { fake: { title: "Fake CLI", command: cli, enabled: false } });
  assert.equal(isUnusableCustom("custom:fake"), true);
  assert.equal(chatTarget(settings, "chan", "claude"), "custom:fake");
  assert.equal(effectiveTarget(settings, "chan", "claude"), "claude");
});

// ---------- the driver ----------

test("driver: a custom runtime runs a turn with its env + secrets, MCP servers, and no Hermes/agy quirks", async (t) => {
  const { env, log } = await setup(t);
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  assert.equal(driver.runtime, "custom:fake");
  assert.equal(driver.compactCommand, "");
  const session = await driver.open({
    cwd: "/tmp",
    agentWorkspace: "/tmp",
    additionalDirectories: ["/var"],
    mcp: { name: "buzz", command: "/bin/true", env: { BUZZ_PRIVATE_KEY: "nsec-secret", OTHER: "1" } },
  });
  const result = await driver.prompt(session, ["hi"]);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.text, "hello world");
  const entries = await readLog(log);
  const launch = entries.find((e) => e.type === "launch");
  assert.deepEqual(launch.argv, ["acp"]);
  assert.equal(launch.env.FAKE_PLAIN, "plain");
  assert.equal(launch.env.FAKE_SECRET, SECRET);
  // Secrets only in the env: never argv.
  assert.equal(launch.argv.join(" ").includes(SECRET), false);
  // No Hermes marker for a custom runtime.
  assert.equal(launch.env.HERMES_ACP_SKIP_CONFIGURED_MCP, process.env.HERMES_ACP_SKIP_CONFIGURED_MCP ?? null);
  const opened = entries.find((e) => e.type === "session/new");
  assert.equal(opened.mcpServers[0].name, "buzz");
  assert.deepEqual(opened.mcpServers[0].env, [{ name: "OTHER", value: "1" }]);
  // The fake doesn't advertise extra folders: none are sent.
  assert.equal(opened.additionalDirectories, null);
});

test("driver: extra folders go to a CLI that advertises them; cwd 'workspace' pins the agent folder", async (t) => {
  const { env, log } = await setup(t, { def: { cwd: "workspace" }, script: { agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } } } });
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  await driver.open({ cwd: "/var", agentWorkspace: "/tmp", additionalDirectories: ["/usr"] });
  const opened = (await readLog(log)).find((e) => e.type === "session/new");
  assert.equal(opened.cwd, "/tmp");
  assert.deepEqual(opened.additionalDirectories, ["/usr"]);
});

test("driver: the CLI's own secret is redacted from stderr and error text", async (t) => {
  const { env } = await setup(t, { script: { echoSecret: true, newErrorSecret: true } });
  const lines = [];
  const log = { ...quiet, warn: (line) => lines.push(String(line)) };
  const driver = createAcpDriver({ target: "custom:fake", env, log });
  t.after(() => driver.shutdown());
  await assert.rejects(driver.open({ cwd: "/tmp", agentWorkspace: "/tmp" }), (error) => {
    assert.equal(error.message.includes(SECRET), false);
    assert.match(error.message, /\[REDACTED\]/);
    return true;
  });
  const child = driver.process;
  assert.ok(child, "the adapter process is still up");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(child.stderr.includes(SECRET), false);
  assert.match(child.stderr, /\[REDACTED\]/);
  assert.equal(lines.join("\n").includes(SECRET), false);
});

test("driver: an auth-shaped session/new refusal reads as not signed in, with the runtime's hint", async (t) => {
  const { env } = await setup(t, { def: { signInHint: "Run `fake login` on the host" }, script: { newError: "not logged in", authMethods: [{ id: "login", name: "Login", description: "Run fake login" }] } });
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  await assert.rejects(driver.open({ cwd: "/tmp", agentWorkspace: "/tmp" }), (error) => {
    assert.equal(error.code, AUTH_ERROR_CODE);
    assert.equal(error.data?.authRequired, true);
    assert.match(error.message, /Fake CLI is not signed in on this server \(Run `fake login` on the host\)/);
    return true;
  });
});

test("driver: a usage-limit error is a usageLimited turn with no reset time (no blind auto-resume)", async (t) => {
  const { env } = await setup(t);
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  const session = await driver.open({ cwd: "/tmp", agentWorkspace: "/tmp" });
  const result = await driver.prompt(session, ["[[rpc-error]]"]);
  assert.equal(result.usageLimited, true);
  assert.equal(result.limit?.resetsAtMs ?? null, null);
});

test("driver: a definition change restarts the idle CLI with the new env, and the session loads back", async (t) => {
  const { env, log, dir, cli } = await setup(t);
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  const session = await driver.open({ cwd: "/tmp", agentWorkspace: "/tmp" });
  assert.equal((await driver.prompt(session, ["one"])).stopReason, "end_turn");
  const first = driver.process;
  // Same definition: same process.
  assert.equal((await driver.prompt(session, ["two"])).stopReason, "end_turn");
  assert.equal(driver.process, first);
  await writeDefs(dir, { fake: { title: "Fake CLI", command: cli, args: ["acp"], env: { FAKE_PLAIN: "changed" } } });
  const result = await driver.prompt(session, ["three"]);
  assert.equal(result.stopReason, "end_turn");
  assert.notEqual(driver.process, first);
  const launches = (await readLog(log)).filter((e) => e.type === "launch");
  assert.equal(launches.length, 2);
  assert.equal(launches[1].env.FAKE_PLAIN, "changed");
  // It loaded the same session back rather than starting over.
  assert.ok((await readLog(log)).some((e) => e.type === "in" && e.message.method === "session/load"));
});

test("driver: defaultModel is applied to a new session, and 'default' returns to it", async (t) => {
  const configOptions = [{ id: "model", category: "model", type: "select", currentValue: "m-a", options: [{ value: "m-a", name: "A" }, { value: "m-free", name: "Free" }] }];
  const { env } = await setup(t, { def: { defaultModel: "m-free" }, script: { configOptions } });
  const driver = createAcpDriver({ target: "custom:fake", env, log: quiet });
  t.after(() => driver.shutdown());
  const session = await driver.open({ cwd: "/tmp", agentWorkspace: "/tmp" });
  assert.equal(await driver.currentModel(session), "m-free");
  assert.equal(await driver.setModel(session, "m-a"), true);
  assert.equal(await driver.currentModel(session), "m-a");
  assert.equal(await driver.setModel(session, "default"), true);
  assert.equal(await driver.currentModel(session), "m-free");
});

test("createDriverSet routes custom targets to the ACP driver; an unusable one still answers why", async (t) => {
  const { env } = await setup(t);
  const set = createDriverSet({ agentDir: "" }, env, { log: quiet });
  t.after(() => set.shutdown());
  const driver = set.get("custom:fake");
  assert.equal(driver.runtime, "custom:fake");
  assert.equal(driver.capabilities.protocol, "acp");
  const gone = set.get("custom:nope");
  const session = await gone.open({ cwd: "/tmp", agentWorkspace: "/tmp" }).catch((error) => error);
  assert.match(String(session?.message ?? ""), /isn't set up/);
});

test("resolveCustom never throws and names why it can't run", async (t) => {
  const dir = await home(t);
  const env = { HOME: dir, PATH: process.env.PATH };
  assert.match(resolveCustom("x", { env }).reason, /isn't set up/);
  await fs.writeFile(path.join(dir, ".config", "buzz-host", "runtimes.json"), "{not json", { mode: 0o600 });
  clearCustomRuntimeCache();
  assert.match(resolveCustom("x", { env }).reason, /isn't valid JSON/);
  await writeDefs(dir, { x: { command: "relative" } });
  assert.match(resolveCustom("x", { env }).reason, /invalid/);
});
