// `buzz-host runtimes`: add/list/show/secret/test/enable/disable/rm against a
// temporary HOME, with the scripted fake adapter as the registered CLI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "./main.mjs";
import { createHost } from "./host.mjs";
import { parseAddArgs, runRuntimesCommand } from "./runtimes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "..", "server", "runner", "drivers", "acp", "testing", "fake-acp.mjs");
const SECRET = "sk-cli-test-secret-value-424242";

async function setup(t, { script = {} } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "rt-cli-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  await fs.mkdir(bin, { mode: 0o700 });
  const cli = path.join(bin, "fake-cli");
  await fs.writeFile(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_ACP_SCRIPT: JSON.stringify(script) };
  const host = createHost({ home, env, platform: "linux", uid: process.getuid(), services: {} });
  const lines = [];
  const io = { out: (s = "") => lines.push(String(s)), err: (s = "") => lines.push(String(s)), readSecret: async () => `${SECRET}\n` };
  const run = (...argv) => runRuntimesCommand(argv, host, io);
  const json = async (...argv) => {
    lines.length = 0;
    const code = await run(...argv, "--json");
    return { code, value: JSON.parse(lines.join("\n")) };
  };
  return { home, cli, host, io, lines, run, json };
}

test("parseAddArgs: repeatable --env/--path-prepend, the command after --", () => {
  const parsed = parseAddArgs(["oc", "--title", "OpenCode", "--env", "A=1", "--env=B=x=y", "--path-prepend", "/opt/x", "--", "opencode", "acp", "--flag"]);
  assert.deepEqual(parsed.positional, ["oc"]);
  assert.deepEqual(parsed.command, ["opencode", "acp", "--flag"]);
  assert.deepEqual(parsed.opts.env, { A: "1", B: "x=y" });
  assert.deepEqual(parsed.opts.pathPrepend, ["/opt/x"]);
  assert.equal(parsed.opts.title, "OpenCode");
  assert.throws(() => parseAddArgs(["oc", "--env", "novalue"]), /NAME=VALUE/);
  assert.throws(() => parseAddArgs(["oc", "--bogus", "1"]), /unknown option/);
});

test("runtimes is a buzz-host command", () => {
  assert.ok(COMMANDS.runtimes);
  assert.match(COMMANDS.runtimes.summary, /ACP/);
});

test("add → list → show → secret → test → disable/enable → rm (refused while used, --force)", async (t) => {
  const s = await setup(t, { script: { agentInfo: { name: "fake-acp", version: "9.9" }, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [{ id: "login", name: "Login", description: "Run fake login" }], configOptions: [{ id: "model", category: "model", type: "select", currentValue: "m-a", options: [{ value: "m-a", name: "A" }, { value: "m-free", name: "Free" }] }] } });
  // A bare command name resolves on PATH to an absolute path; env names are checked.
  assert.equal(await s.run("add", "fake", "--title", "Fake CLI", "--env", "FAKE_PLAIN=1", "--", "fake-cli", "acp"), 0);
  const file = path.join(s.home, ".config", "buzz-host", "runtimes.json");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const stored = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(stored.runtimes.fake.command, s.cli);
  assert.deepEqual(stored.runtimes.fake.args, ["acp"]);
  await assert.rejects(s.run("add", "fake", "--", "fake-cli"), /already exists/);
  await assert.rejects(s.run("add", "bad", "--env", "BUZZ_PRIVATE_KEY=x", "--", "fake-cli"), /reserved/);
  await assert.rejects(s.run("add", "rel", "--", "missing-cli"), /isn't on PATH/);
  await assert.rejects(s.run("add", "Bad", "--", "fake-cli"), /isn't a runtime name/);
  await assert.rejects(s.run("add", "noc"), /give the command after --/);

  const list = await s.json("list");
  assert.equal(list.value.runtimes[0].id, "custom:fake");
  assert.equal(list.value.runtimes[0].available, true);

  // Secret from stdin, stored 0600, never printed.
  s.lines.length = 0;
  assert.equal(await s.run("secret", "set", "fake", "FAKE_SECRET"), 0);
  const secrets = path.join(s.home, ".config", "buzz-host", "runtime-secrets.json");
  assert.equal((await fs.stat(secrets)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await fs.readFile(secrets, "utf8")).runtimes.fake.FAKE_SECRET, SECRET);
  await assert.rejects(s.run("secret", "set", "fake", "FAKE_SECRET", SECRET), /read from stdin, not argv/);
  await assert.rejects(s.run("secret", "set", "fake", "HOME"), /reserved/);
  const show = await s.json("show", "fake");
  assert.deepEqual(show.value.secretNames, ["FAKE_SECRET"]);
  assert.deepEqual(show.value.envNames, ["FAKE_PLAIN"]);
  assert.deepEqual(show.value.users, []);

  // test: handshake + session/new, no prompt.
  const tested = await s.json("test", "fake");
  assert.equal(tested.code, 0);
  assert.equal(tested.value.ok, true);
  assert.equal(tested.value.agentInfo.name, "fake-acp");
  assert.deepEqual(tested.value.models, ["m-a", "m-free"]);
  assert.equal(tested.value.authMethods[0].description, "Run fake login");
  s.lines.length = 0;
  await s.run("test", "fake");
  assert.match(s.lines.join("\n"), /ok: it starts and opens a session/);
  assert.equal(s.lines.join("\n").includes(SECRET), false);

  // In use (an agent's default, a chat): disable and rm refuse without --force.
  const agentDir = path.join(s.host.paths.agents, "a".repeat(64));
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "meta.json"), JSON.stringify({ name: "Tester", runtime: "custom:fake" }));
  await fs.writeFile(path.join(agentDir, "chat-settings.json"), JSON.stringify({ c1: { runtime: "custom:fake" } }));
  await assert.rejects(s.run("rm", "fake"), /in use \(agent Tester \(its default runtime\); 1 chat of Tester\)/);
  await assert.rejects(s.run("disable", "fake"), /in use/);
  assert.equal(await s.run("disable", "fake", "--force"), 0);
  assert.equal((await s.json("list")).value.runtimes[0].enabled, false);
  assert.equal(await s.run("enable", "fake"), 0);
  assert.equal(await s.run("rm", "fake", "--force"), 0);
  assert.deepEqual((await s.json("list")).value.runtimes, []);
  assert.equal(JSON.parse(await fs.readFile(secrets, "utf8")).runtimes.fake, undefined, "its secrets go too");
});

test("test reports a CLI that isn't signed in, with secrets redacted", async (t) => {
  const s = await setup(t, { script: { newErrorSecret: true, echoSecret: true } });
  await s.run("add", "fake", "--", "fake-cli");
  await s.run("secret", "set", "fake", "FAKE_SECRET");
  const result = await s.json("test", "fake");
  assert.equal(result.code, 1);
  assert.equal(result.value.ok, false);
  assert.match(result.value.error, /session\/new failed/);
  assert.equal(JSON.stringify(result.value).includes(SECRET), false);
});

test("edits refuse a planted store: group-writable runtimes.json", async (t) => {
  const s = await setup(t);
  await s.run("add", "fake", "--", "fake-cli");
  const file = path.join(s.home, ".config", "buzz-host", "runtimes.json");
  await fs.chmod(file, 0o666);
  await assert.rejects(s.run("add", "other", "--", "fake-cli"), /writable by other users/);
  s.lines.length = 0;
  assert.equal(await s.run("list"), 1);
});
