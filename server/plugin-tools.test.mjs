// node --test server/plugin-tools.test.mjs — Buzz's plugins' own tools in their
// process, against a fake relay HTTP API that signs its channel records as Buzz's does.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAttention } from "./attention.mjs";
import { ATTENTION_TOOLS } from "./attention-core.mjs";
import { signEvent } from "./attention-relay.mjs";
import { createMcpServer } from "./mcp-server.mjs";
import { MEMORY_TOOLS, readSessionFile } from "./memory.mjs";
import { ORCHESTRATOR_TOOLS } from "./orchestrator.mjs";
import { createPluginSwitches } from "./plugin-switches.mjs";
import { listed } from "../plugin-tools/bundle.mjs";
import { offer } from "../plugin-tools/offer.mjs";
import { communityOrigin, createPluginTools, GUEST_PLUGINS } from "./plugin-tools.mjs";
import { BUILT_FROM, PLUGINS, PLUGIN_TOOLS } from "./plugin-tools-list.mjs";
import { PLUGINS_ON, sessionPlugins } from "./plugin-tools-on.mjs";
import { WORKSPACE_TOOLS } from "./sidebar-workspaces.mjs";
import { addAgent, fakeGh, fakeRelay, person, soloChat, tag } from "./testing/plugin-relay.mjs";
import { createTurnNotes } from "./runner/prompt/notes.mjs";
import { createSandboxMcpBridge, isAllowedSandboxTool } from "./sandbox/mcp-bridge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.join(here, "plugin-tools-core.mjs");
const DOC_TOOLS = PLUGINS.find((plugin) => plugin.id === "buzz.docs").tools.length;
/** This computer's user has no Claude settings, unless a test makes them. */
const HOME = mkdtempSync(path.join(os.tmpdir(), "buzz-host-home-"));
process.env.HOME = HOME;
after(() => rmSync(HOME, { recursive: true, force: true }));
/** A session of an agent that may run commands, as its bridge describes it. */
const CLAUDE = { runtime: "claude", cwd: HOME };
const quiet = { log() {}, warn() {}, error() {} };
const until = async (what, ms = 5_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (what()) return;
  assert.fail(`never happened: ${what}`);
};

async function setup(t, { relay = fakeRelay(), ...options } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-plugins-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const start = (more = {}) => {
    const tools = createPluginTools({ dataDir, fetch: relay.fetch, log: quiet, ...options, ...more });
    t.after(() => tools.stop());
    return tools;
  };
  const join = (owner, meta) => addAgent(dataDir, owner, meta);
  const tools = start();
  const as = (agent, on = tools) => async (name, args = {}, call) => {
    const text = await on.call(agent.pubkey, name, args, call);
    return name === "doc_help" ? text : JSON.parse(text);
  };
  const owner = person();
  const agent = await join(owner);
  return { relay, tools, start, join, as, owner, agent, dataDir, call: as(agent) };
}

test("the bundle matches its record, and the list matches the bundle", async () => {
  const sha256 = async (file) => createHash("sha256").update(await fs.readFile(file)).digest("hex");
  const renew = "run plugin-tools/build.mjs (see its top)";
  assert.equal(await sha256(CORE), BUILT_FROM.core, `plugin-tools-core.mjs was changed by hand: ${renew}`);
  for (const [name, hash] of Object.entries(BUILT_FROM.parts))
    assert.equal(await sha256(path.join(here, "../plugin-tools", name)), hash, `${name} changed since the build: ${renew}`);
  assert.match(await fs.readFile(CORE, "utf8"), new RegExp(`^// GENERATED .* from buzz-app ${BUILT_FROM.buzzApp}\\.`));
  // Those with nothing that works here have no code in it.
  assert.deepEqual(offer(listed(CORE)), PLUGINS.filter((p) => p.tools.length), `plugin-tools-list.mjs was changed by hand: ${renew}`);
  assert.deepEqual(Object.fromEntries(PLUGINS.map((p) => [p.id, p.tools.map((tool) => tool.name).join(" ")])), {
    "buzz.agents": "",
    "buzz.docs": "doc_help doc_get doc_set doc_history doc_delete",
    "buzz.github": "github_link_pr github_pr_state github_watch_pr",
    "buzz.reminders": "",
  });
  assert.ok(JSON.stringify(PLUGIN_TOOLS).length < 7_500, "agents read this in every turn");
  assert.ok(PLUGIN_TOOLS.find((tool) => tool.name === "doc_history").inputSchema.properties.cursor);
});

test("sandboxed agents get every plugin tool, and every turn carries the plugin's note", async (t) => {
  for (const { name } of PLUGIN_TOOLS) assert.ok(isAllowedSandboxTool(name), name);
  const { tools, agent } = await setup(t);
  const notes = createTurnNotes({ pluginNotes: async () => (await tools.call(agent.pubkey, PLUGINS_ON)).notes });
  const of = (all) => all.filter((note) => note.startsWith("<plugin-instructions plugin="));
  for (let turn = 0; turn < 2; turn += 1) {
    const given = of(await notes({ sessionId: "s" }));
    assert.equal(given.length, 1);
    assert.match(given[0], /^<plugin-instructions plugin="buzz\.docs">\n.*doc_help[^]*\n<\/plugin-instructions>$/);
  }
});

test("creating a doc hands its storage to the owner before any content is written", async (t) => {
  const { relay, call, owner, agent } = await setup(t);
  const id = randomUUID();
  const doc = await call("doc_set", { id, title: "Plan [v1]", text: "# Plan\n\nShip **it** at [home](https://example.org)." });
  assert.deepEqual(relay.sent.map((e) => e.kind), [9007, 9000, 9000, 45010]);
  const { roles, tags } = relay.channels.get(doc.channel);
  assert.deepEqual([...roles], [[agent.pubkey, "member"], [owner.pubkey, "owner"]]);
  assert.deepEqual(tags, [["t", "system"], ["t", "buzz.docs"], ["t", `buzz.docs.${id}`]]);
  assert.deepEqual(relay.sent[3].tags, [
    ["ar", "1"], ["d", id], ["h", doc.channel], ["type", "buzz.doc"], ["op", "create"],
    ["title", "Plan [v1]"], ["doc", "1"], ["preview", "Plan Ship it at home.", ""],
  ]);
  assert.match(doc.link, /^buzz:\/\/plugin\?id=buzz\.docs&page=docs&/);
  assert.equal(new URL(doc.link).searchParams.get("route.community"), "https://relay.test:8446");
  assert.equal(doc.message, `[Plan \\[v1\\]](<${doc.link}>)`);
  assert.deepEqual(await call("doc_get", { url: doc.link }), doc);
  assert.match(await call("doc_help"), /^# Docs: agent guide/);
  await assert.rejects(call("doc_get", { url: doc.link.replace("relay.test", "other.test") }), /belongs to https:\/\/other\.test:8446/);
  assert.equal(communityOrigin("wss://Relay.test/"), "https://relay.test");
});

test("a repeated create gives the same doc, also after buzz-host restarted halfway", async (t) => {
  const { relay, tools, start, as, agent, call } = await setup(t);
  const draft = { id: randomUUID(), title: "T", text: "one" };
  const doc = await call("doc_set", draft);
  assert.deepEqual(await call("doc_set", draft), doc);
  await assert.rejects(call("doc_set", { ...draft, title: "Other" }), /did not confirm your content/);

  // buzz-host goes away after each kind of post in turn, whose answer it never sees.
  for (const kind of [9007, 9000, 45010]) {
    const next = { id: randomUUID(), title: "T", text: `after ${kind}` };
    const first = start();
    const post = relay.fetch;
    relay.before = async (url, event) => {
      if (event.kind !== kind || relay.sent.some((e) => e.id === event.id)) return;
      relay.before = async () => {};
      await post(url, { headers: { authorization: `Nostr ${Buffer.from(JSON.stringify({ pubkey: event.pubkey })).toString("base64")}` }, body: JSON.stringify(event) });
      first.stop();
    };
    await assert.rejects(as(agent, first)("doc_set", next), /buzz-host is stopping/);
    const again = await as(agent, start())("doc_set", next);
    assert.equal(again.markdown, next.text);
    assert.deepEqual([...relay.channels.values()].filter((c) => c.tags.some(([, v]) => v === `buzz.docs.${next.id}`)).length, 1, `after ${kind}`);
    assert.equal(relay.revisions.filter((e) => tag(e, "d") === next.id).length, 1);
  }

  // The first try is still running when the second starts.
  const twice = { id: randomUUID(), title: "T", text: "twice" };
  const [one, two] = await Promise.all([call("doc_set", twice), call("doc_set", twice)]);
  assert.deepEqual(one, two);
  assert.equal((await call("doc_get")).docs.filter((d) => d.id === twice.id).length, 1);
  assert.equal(tools.pids().size, 1);
});

test("a creation that stopped halfway is picked up, and nothing is written until access is right", async (t) => {
  const { relay, call, owner } = await setup(t);
  const draft = { id: randomUUID(), title: "T", text: "private" };
  relay.refuse = (e) => (e.kind === 9000 ? [403, { error: "no" }] : undefined);
  await assert.rejects(call("doc_set", draft), /403/);
  assert.equal(relay.revisions.length, 0);
  relay.refuse = () => undefined;
  const doc = await call("doc_set", draft);
  assert.equal(relay.channels.size, 1);
  assert.equal(relay.channels.get(doc.channel).roles.get(owner.pubkey), "owner");
});

test("a bad draft makes no channel", async (t) => {
  const { relay, call } = await setup(t);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: " ", text: "x" }), /title/);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: "T", text: "é".repeat(131_073) }), /256 KiB/);
  await assert.rejects(call("doc_set", { id: "nope", title: "T", text: "x" }), /UUID/);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: "T" }), /exactly one of text or path/);
  assert.equal(relay.sent.length, 0);
});

test("a doc made by the earlier hand-written tools opens, is edited, and is not made again", async (t) => {
  const { relay, call, agent, owner } = await setup(t);
  // What those tools left behind: a channel with a random id and a first revision.
  const [id, channel] = [randomUUID(), randomUUID()];
  relay.channels.set(channel, {
    name: `Doc ${id.slice(0, 8)}`, creator: agent.pubkey, at: 1, roles: new Map([[agent.pubkey, "member"], [owner.pubkey, "owner"]]),
    tags: [["t", "system"], ["t", "buzz.docs"], ["t", `buzz.docs.${id}`]],
  });
  relay.revisions.push(signEvent(agent.secret, {
    kind: 45010, content: "old", created_at: 1,
    tags: [["ar", "1"], ["d", id], ["h", channel], ["type", "buzz.doc"], ["op", "create"], ["title", "T"], ["doc", "1"], ["icon", "🗒"], ["preview", "old", ""]],
  }));
  const doc = await call("doc_get", { id, channel });
  assert.equal(doc.markdown, "old");
  assert.deepEqual((await call("doc_get", { q: "t" })).docs.map((d) => d.id), [id]);
  assert.deepEqual(await call("doc_set", { id, title: "T", text: "old" }), doc);
  const edited = await call("doc_set", { id, channel, revision: doc.revision, title: "T", text: "new" });
  assert.equal(edited.markdown, "new");
  assert.ok(relay.revisions.at(-1).tags.some(([k, v]) => k === "icon" && v === "🗒"), "tags it does not know are kept");
  assert.equal(relay.channels.size, 1);
});

test("an edit needs the current revision, and a conflict returns the latest content", async (t) => {
  const { relay, call } = await setup(t);
  const v1 = await call("doc_set", { id: randomUUID(), title: "T", text: "one" });
  const at = { id: v1.id, channel: v1.channel, title: "T" };
  const v2 = await call("doc_set", { ...at, revision: v1.revision, text: "two" });
  await assert.rejects(call("doc_set", { ...at, revision: v1.revision, text: "late" }), /"markdown":"two"/);
  await assert.rejects(call("doc_set", { ...at, text: "x" }), /revision is required/);
  // Someone saved between the read and the write.
  relay.before = async (url, event) => {
    if (event.kind !== 45010) return;
    relay.before = async () => {};
    await call("doc_set", { ...at, revision: v2.revision, text: "three" });
  };
  await assert.rejects(call("doc_set", { ...at, revision: v2.revision, text: "race" }), /Keep your proposed text.*"markdown":"three"/);
});

test("history with its cursor, trash and restore", async (t) => {
  for (const summaries of [false, true]) {
    const { relay, call } = await setup(t, { relay: fakeRelay({ summaries }) });
    const v1 = await call("doc_set", { id: randomUUID(), title: "T", text: "one" });
    const at = { id: v1.id, channel: v1.channel };
    await assert.rejects(call("doc_delete", { ...at, revision: v1.revision, restore: true, title: "T", text: "one" }), /./);
    const gone = await call("doc_delete", { ...at, revision: v1.revision });
    assert.equal(gone.deleted, true);
    assert.deepEqual((await call("doc_get")).docs, []);
    await assert.rejects(call("doc_set", { ...at, revision: gone.revision, title: "T", text: "x" }), /restore:true/);
    const history = await call("doc_history", { ...at, metadataOnly: true });
    assert.deepEqual(history.revisions.map((r) => r.revision), [gone.revision, v1.revision]);
    assert.equal(relay.reads.some((f) => f.artifact === "summary"), summaries);
    assert.equal((await call("doc_history", { ...at, revision: v1.revision })).markdown, "one");
    const cursor = `1:${gone.revision}`;
    if (summaries) assert.deepEqual((await call("doc_history", { ...at, metadataOnly: true, cursor })).revisions.map((r) => r.revision), [v1.revision]);
    else await assert.rejects(call("doc_history", { ...at, metadataOnly: true, cursor }), /cursor only for compact history/);
    assert.equal((await call("doc_delete", { ...at, revision: gone.revision, restore: true, title: "T", text: "one" })).deleted, false);
  }
});

test("two owners, one of them a guest, never share a process or a doc", async (t) => {
  const { tools, join, as, call, owner } = await setup(t);
  const guest = person();
  const guests = await join(guest);
  const doc = await call("doc_set", { id: randomUUID(), title: "Mine", text: "x" });
  const theirs = await as(guests)("doc_set", { id: randomUUID(), title: "Theirs", text: "y" });
  const pids = tools.pids();
  assert.deepEqual(new Set(pids.keys()), new Set([owner.pubkey, guest.pubkey]));
  assert.notEqual(pids.get(owner.pubkey), pids.get(guest.pubkey));
  await assert.rejects(as(guests)("doc_get", { url: doc.link }), /unavailable or you no longer have access/);
  assert.deepEqual((await as(guests)("doc_get")).docs.map((d) => d.title), ["Theirs"]);
  assert.deepEqual((await call("doc_get")).docs.map((d) => d.title), ["Mine"]);
  // Even with the same doc id each owner's agent has a channel of its own.
  const same = await as(guests)("doc_set", { id: doc.id, title: "Mine", text: "x" });
  assert.notEqual(same.channel, doc.channel);
  assert.notEqual(theirs.channel, doc.channel);
  // Another agent of the same owner uses the same process, and sees only its own docs.
  assert.deepEqual((await as(await join(owner))("doc_get")).docs, []);
  assert.equal(tools.pids().get(owner.pubkey), pids.get(owner.pubkey));
});

test("a killed process fails its call in plain words, and the next call works", async (t) => {
  const { relay, tools, call, owner } = await setup(t);
  const draft = { id: randomUUID(), title: "T", text: "x" };
  let release;
  relay.before = () => new Promise((resolve) => (release = resolve));
  const running = call("doc_set", draft);
  await until(() => release);
  const pid = tools.pids().get(owner.pubkey);
  process.kill(pid, "SIGKILL");
  await assert.rejects(running, /stopped and are started again on the next call/);
  relay.before = async () => {};
  release();
  assert.equal((await call("doc_set", draft)).markdown, "x");
  assert.notEqual(tools.pids().get(owner.pubkey), pid);
});

test("an idle process ends, and a stop ends the running call at once", async (t) => {
  const { relay, tools, call } = await setup(t, { idleMs: 50 });
  let asked = 0;
  relay.before = () => new Promise(() => (asked += 1));
  const stop = new AbortController();
  const running = call("doc_set", { id: randomUUID(), title: "T", text: "x" }, { signal: stop.signal });
  await until(() => asked);
  const at = performance.now();
  stop.abort();
  await assert.rejects(running, /The call was stopped/);
  assert.ok(performance.now() - at < 100);
  assert.equal(relay.sent.length, 0);
  await until(() => tools.pids().size === 0);
  relay.before = async () => {};
  assert.deepEqual((await call("doc_get")).docs, []);
});

test("nothing is posted once a call was stopped, and a retry finishes the doc", async (t) => {
  const { relay, call } = await setup(t);
  let steps = 0;
  relay.before = async () => void (steps += 1);
  await call("doc_set", { id: randomUUID(), title: "T", text: "x" });
  for (let step = 1; step <= steps; step += 1) {
    const draft = { id: randomUUID(), title: "T", text: "x" };
    const stop = new AbortController();
    let [asked, release, posting] = [0, null, 0];
    relay.before = (url) => (++asked === step ? new Promise((resolve) => ((release = resolve), (posting = url.endsWith("/events") ? 1 : 0))) : undefined);
    const running = call("doc_set", draft, { signal: stop.signal });
    await until(() => release);
    const posts = relay.sent.length;
    stop.abort();
    await assert.rejects(running, /The call was stopped/);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(relay.sent.length, posts + posting, `after request ${step}: only a post already on its way`);
    relay.before = async () => {};
    assert.equal((await call("doc_set", draft)).markdown, "x");
    assert.equal(relay.revisions.filter((e) => tag(e, "d") === draft.id).length, 1);
  }
});

test("a process that can't start fails the call, not buzz-host, and the next call tries again", { skip: process.platform === "win32" }, async (t) => {
  const missing = await setup(t, { node: "/nonexistent/node" });
  for (let i = 0; i < 2; i += 1) await assert.rejects(missing.call("doc_get"), /could not be started on this host/);
  // Without free file descriptors spawn gives a child without pipes.
  const script = `
    import fs from "node:fs";
    import { createPluginTools } from ${JSON.stringify(new URL("./plugin-tools.mjs", import.meta.url).href)};
    const [dataDir, pubkey, self] = process.argv.slice(1);
    const fetch = async (url, init) => new Response(JSON.stringify(init.headers.accept ? { self } : []));
    const tools = createPluginTools({ dataDir, fetch, log: { warn() {} } });
    const open = [];
    try { for (;;) open.push(fs.openSync("/dev/null")); } catch {}
    for (const fd of open.splice(-5)) fs.closeSync(fd);
    const first = await tools.call(pubkey, "doc_help").catch((e) => e.message);
    for (const fd of open) fs.closeSync(fd);
    console.log(JSON.stringify([first, (await tools.call(pubkey, "doc_help")).slice(0, 6)]));
    tools.stop();`;
  const { agent, relay, dataDir } = await setup(t);
  const { stdout, stderr } = spawnSync("sh", ["-c", 'ulimit -n 120; exec "$0" --input-type=module -e "$@"', process.execPath, script, dataDir, agent.pubkey, relay.self.pubkey], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(stdout || JSON.stringify(stderr)), ["The plugin's tools could not be started on this host.", "# Docs"]);
});

test("a call the agent was told is over does not go on", async (t) => {
  const { call } = await setup(t);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: "T", text: "x".repeat(5 << 20) }), /too much for one call/);
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-run-"));
  t.after(() => fs.rm(runDir, { recursive: true, force: true }));
  let signal;
  const mcp = createMcpServer({ runDir, log: quiet, callTool: async (_pubkey, _name, _args, given) => ((signal = given.signal), "ok") });
  t.after(() => mcp.stop());
  const socket = createConnection(await mcp.start());
  t.after(() => socket.destroy());
  socket.write(`${JSON.stringify({ _buzzMcpInit: true, pubkey: person().pubkey, cwd: runDir })}\n`);
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "doc_get", arguments: {} } })}\n`);
  await until(() => signal?.aborted);
});

test("a tool's path must be a plain file of a sane size", { skip: process.platform === "win32" }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-files-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  spawnSync("mkfifo", [path.join(dir, "pipe")]);
  await fs.writeFile(path.join(dir, "big"), "x".repeat(3 << 20));
  await fs.symlink("/etc/passwd", path.join(dir, "out"));
  await fs.writeFile(path.join(dir, "ok"), "\uFEFFhi");
  await assert.rejects(readSessionFile(dir, "pipe"), /is not a file/);
  await assert.rejects(readSessionFile(dir, "big"), /too large/);
  await assert.rejects(readSessionFile(dir, "out"), /is outside/);
  assert.equal(await readSessionFile(dir, "ok"), "hi");
});

/** Every way an agent session reaches buzz-host: its input and output streams. */
async function ways(t, { tools, agent }) {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-run-"));
  t.after(() => fs.rm(runDir, { recursive: true, force: true }));
  const callTool = (...args) => tools.call(...args);

  const mcp = createMcpServer({ runDir: path.join(runDir, "mcp"), callTool, log: quiet });
  t.after(() => mcp.stop());
  const attention = createAttention({ dataDir: path.join(runDir, "none"), runDir: path.join(runDir, "buzz-host"), extra: [tools] });
  t.after(() => attention.stop?.());
  const sandbox = createSandboxMcpBridge({ runDir, callTool, log: quiet });
  t.after(() => sandbox.close());
  await attention.start();
  const { sockPath } = await sandbox.ensureAgent(agent.pubkey);
  const script = (file, args, env) => {
    const child = spawn(process.execPath, [path.join(here, file), ...args], { cwd: runDir, env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => child.kill());
    return [child.stdin, child.stdout];
  };
  const socket = createConnection(await mcp.start());
  t.after(() => socket.destroy());
  socket.write(`${JSON.stringify({ _buzzMcpInit: true, pubkey: agent.pubkey, runtime: "claude", cwd: runDir })}\n`);
  return {
    "the host's own session server": [socket, socket],
    "the fallback without the compiled bridge": script("buzz-mcp.mjs", [agent.pubkey], { XDG_RUNTIME_DIR: runDir, BUZZHOST_RUNTIME: "claude" }),
    "a sandboxed agent's box": script("sandbox/container-mcp.mjs", [], { BUZZ_HOST_MCP_SOCK: sockPath }),
  };
}
function session([input, output]) {
  const answers = new Map();
  const heard = []; // notifications
  readline.createInterface({ input: output }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) heard.push(message.method);
    else answers.set(message.id, message.result);
  });
  return { answers, heard, send: (message) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`) };
}

test("a doc and a stop both get through every way an agent session reaches buzz-host", { skip: process.platform === "win32" }, async (t) => {
  await programs(t);
  const { relay, tools, agent } = await setup(t);
  for (const [way, streams] of Object.entries(await ways(t, { tools, agent }))) {
    const { answers, send } = session(streams);
    const docSet = (id, text) => send({ id, method: "tools/call", params: { name: "doc_set", arguments: { id: randomUUID(), title: way, text } } });
    send({ id: 1, method: "tools/list" });
    docSet(2, "x");
    await until(() => answers.has(2));
    // A box doesn't say that its agent may run commands here.
    const expected = PLUGIN_TOOLS.filter(({ name }) => name.startsWith("doc_") || !way.includes("box"));
    assert.deepEqual(answers.get(1).tools.filter((tool) => PLUGIN_TOOLS.some(({ name }) => name === tool.name)), expected, way);
    assert.equal(JSON.parse(answers.get(2).content[0].text).title, way);

    let asked = false;
    relay.before = () => new Promise(() => (asked = true));
    const posts = relay.sent.length;
    docSet(3, "stopped");
    await until(() => asked);
    send({ method: "notifications/cancelled", params: { requestId: 3 } });
    await until(() => answers.has(3));
    assert.match(answers.get(3).content[0].text, /The call was stopped/, way);
    relay.before = async () => {};
    assert.equal(relay.sent.length, posts);
  }
});

test("a host whose Node can't lock the process offers no plugin tools and no note", async (t) => {
  const { tools, agent, call } = await setup(t, { canLock: false });
  assert.deepEqual(await tools.call(agent.pubkey, PLUGINS_ON), { key: "", tools: [], notes: [] });
  for (const [way, streams] of Object.entries(await ways(t, { tools, agent }))) {
    const { answers, send } = session(streams);
    send({ id: 1, method: "tools/list" });
    await until(() => answers.has(1));
    const names = answers.get(1).tools.map((tool) => tool.name);
    assert.ok(names.includes("mem_get") && !names.some((name) => name.startsWith("doc_") || name === PLUGINS_ON), way);
  }
  await assert.rejects(call("doc_get"), /need Node 25\.3 or newer/);
});

test("switching a plugin off reaches running sessions everywhere, and only that owner's", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-switches-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const switches = createPluginSwitches({ file: path.join(dir, "s.json"), plugins: ["buzz.docs"] });
  const { relay, tools, agent, owner, join, call, as } = await setup(t, { switches });
  let at = 0;
  const flip = (who, on) =>
    switches.report(signEvent(who.secret, { kind: 45010, created_at: 1, tags: [["type", "buzz-host.plugins"]], content: JSON.stringify({ plugins: { "buzz.docs": { on, at: ++at } } }) }), { role: "admin" });
  const guest = person();
  const guests = await join(guest);
  const notes = createTurnNotes({ pluginNotes: async () => (await tools.call(agent.pubkey, PLUGINS_ON)).notes });
  const noted = async () => (await notes({ sessionId: "s" })).some((note) => note.includes("doc_help"));
  const sessions = Object.entries(await ways(t, { tools, agent })).map(([way, streams]) => ({ way, ...session(streams) }));
  const theirs = Object.values(await ways(t, { tools, agent: guests })).map(session);
  let id = 0;
  const rpc = async ({ answers, send }, method, params) => {
    const mine = ++id;
    send({ id: mine, method, params });
    await until(() => answers.has(mine));
    return answers.get(mine);
  };
  const docs = async (one) => (await rpc(one, "tools/list")).tools.filter((tool) => tool.name.startsWith("doc_")).length;
  for (const one of sessions) {
    assert.equal((await rpc(one, "initialize", {})).capabilities.tools.listChanged, true, one.way);
    assert.equal(await docs(one), DOC_TOOLS, one.way);
  }
  for (const one of theirs) {
    await rpc(one, "initialize", {});
    await docs(one);
  }
  assert.equal(await noted(), true);

  // Off, also in the middle of a call.
  let asked = false;
  relay.before = () => new Promise(() => (asked = true));
  const ended = assert.rejects(call("doc_set", { id: randomUUID(), title: "T", text: "x" }), /^Error: Docs is switched off in your owner's Buzz\./);
  await until(() => asked);
  await flip(owner, false);
  await ended;
  relay.before = async () => {};
  assert.equal(relay.sent.length, 0);
  assert.equal(await noted(), false);
  for (const one of sessions) {
    await until(() => one.heard.length === 1);
    assert.equal(one.heard[0], "notifications/tools/list_changed", one.way);
    assert.equal(await docs(one), 0, one.way);
    const refused = await rpc(one, "tools/call", { name: "doc_get", arguments: {} });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^Docs is switched off in your owner's Buzz\./, one.way);
  }
  // The other owner's agents noticed nothing.
  assert.ok(theirs.every((one) => one.heard.length === 0));
  for (const one of theirs) assert.equal(await docs(one), DOC_TOOLS);
  assert.deepEqual((await as(guests)("doc_get")).docs, []);

  // On again. Those that wait to hear of it don't keep buzz-host from stopping.
  await flip(owner, true);
  assert.equal(await noted(), true);
  for (const one of sessions) {
    await until(() => one.heard.length === 2);
    assert.equal(await docs(one), DOC_TOOLS, one.way);
  }
  assert.deepEqual((await call("doc_get")).docs, []);
  const { key } = await tools.call(agent.pubkey, PLUGINS_ON);
  const question = assert.rejects(tools.call(agent.pubkey, PLUGINS_ON, { known: key }), /stopping/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  tools.stop();
  await question;
});

test("a session lists its tools again after buzz-host restarted", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-run-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { tools, agent } = await setup(t);
  const mcp = createMcpServer({ runDir: dir, callTool: tools.call, log: quiet });
  t.after(() => mcp.stop());
  const socket = createConnection(await mcp.start());
  t.after(() => socket.destroy());
  const { heard, answers, send } = session([socket, socket]);
  // The bridge says who it is again, but the agent's runtime does not start over.
  socket.write(`${JSON.stringify({ _buzzMcpInit: true, pubkey: agent.pubkey, cwd: dir })}\n`);
  send({ id: 1, method: "ping" });
  send({ id: 2, method: "ping" });
  await until(() => answers.has(2));
  assert.deepEqual(heard, ["notifications/tools/list_changed"]);
});

test("a connection has one question about its plugins waiting at most: a new one answers the old", { skip: process.platform === "win32" }, async (t) => {
  const on = new Set(["buzz.docs"]);
  let changed;
  const { tools, agent, owner } = await setup(t, { switches: { isOn: (_, id) => on.has(id), onChange: (listener) => (changed = listener) } });
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-run-"));
  t.after(() => fs.rm(runDir, { recursive: true, force: true }));
  const sockets = []; // closed first: their servers wait for them
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  const sandbox = createSandboxMcpBridge({ runDir, callTool: tools.call, log: quiet });
  t.after(() => sandbox.close());
  const attention = createAttention({ dataDir: path.join(runDir, "none"), runDir: path.join(runDir, "buzz-host"), extra: [tools] });
  t.after(() => attention.stop?.());
  await attention.start();
  const connect = (file) => {
    const socket = createConnection(file);
    sockets.push(socket);
    const keys = [];
    readline.createInterface({ input: socket }).on("line", (line) => keys.push(JSON.parse(line).result.key));
    return { keys, ask: () => socket.write(`${JSON.stringify({ pubkey: agent.pubkey, name: PLUGINS_ON, args: { known: "buzz.docs" } })}\n`) };
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
  const boxed = (await sandbox.ensureAgent(agent.pubkey)).sockPath;
  const all = [boxed, boxed, path.join(runDir, "buzz-host", "attention.sock")].map(connect);
  for (const one of all) one.ask();
  await pause();
  assert.deepEqual(all.map((one) => one.keys), [[], [], []], "each connection has its own");
  for (let n = 1; n <= 3; n += 1) {
    for (const one of [all[0], all[2]]) one.ask();
    await until(() => all[0].keys.length === n && all[2].keys.length === n);
  }
  await pause();
  assert.deepEqual(all.map((one) => one.keys.length), [3, 0, 3], "the last one waits, and other connections' too");
  on.clear();
  changed(owner.pubkey);
  await until(() => all.every((one) => one.keys.at(-1) === ""));
  assert.deepEqual(all.map((one) => one.keys.length), [4, 1, 4]);

  // Nothing of an answered question stays with its connection.
  const { signal } = new AbortController();
  const asked = [1, 2, 3].map(() => tools.call(agent.pubkey, PLUGINS_ON, { known: "" }, { signal }));
  await until(() => getEventListeners(signal, "abort").length === 1);
  await Promise.any(asked);
  on.add("buzz.docs");
  changed(owner.pubkey);
  assert.equal((await Promise.all(asked)).filter(({ key }) => key === "buzz.docs").length, 1);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("an agent has 8 questions about its plugins waiting at most: more answer the oldest", async (t) => {
  let changed;
  const on = new Set(["buzz.docs"]);
  const { tools, agent, owner, join } = await setup(t, { switches: { isOn: (_, id) => on.has(id), onChange: (listener) => (changed = listener) } });
  const other = await join(owner);
  const answered = [];
  const ask = (who, name) => tools.call(who.pubkey, PLUGINS_ON, { known: "buzz.docs" }, { signal: new AbortController().signal }).then(({ key }) => answered.push([name, key]));
  const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
  const all = [ask(other, "another agent's")];
  for (let n = 1; n <= 8; n += 1) {
    all.push(ask(agent, n));
    await pause();
  }
  assert.deepEqual(answered, []);
  for (const n of [9, 10]) {
    all.push(ask(agent, n));
    await until(() => answered.length === n - 8);
  }
  await pause();
  assert.deepEqual(answered, [[1, "buzz.docs"], [2, "buzz.docs"]]);
  // Those that wait hear of a change as before.
  on.clear();
  changed(owner.pubkey);
  await Promise.all(all);
  assert.deepEqual(answered.slice(2).map(([name, key]) => [name, key]).sort(), [[10, ""], [3, ""], [4, ""], [5, ""], [6, ""], [7, ""], [8, ""], [9, ""], ["another agent's", ""]]);
});

test("a session whose question was answered without news asks again after a pause, and still hears of a change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const asked = [];
  let changes = 0;
  const stop = new AbortController();
  t.after(() => stop.abort());
  sessionPlugins({ ask: (_, { known }) => new Promise((resolve) => asked.push({ known, answer: (key) => resolve({ key }) })), changed: () => (changes += 1), signal: stop.signal });
  asked[0].answer("a");
  await settle();
  assert.deepEqual(asked.map(({ known }) => known), [undefined, "a"], "the first answer is news");
  asked[1].answer("a");
  await settle();
  assert.equal(asked.length, 2);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(asked.length, 3);
  asked[2].answer("b");
  await settle();
  assert.deepEqual([asked.length, asked[3].known, changes], [4, "b", 1], "after news it asks at once");
});

/** Runs `body` in place of the plugins' code, in the same kind of process. `ask` is its way to buzz-host. */
async function stranger(t, body) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-core-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const core = path.join(dir, "core.mjs");
  await fs.writeFile(core, `${await fs.readFile(path.join(here, "../plugin-tools/lock.mjs"), "utf8")}
import readline from "node:readline";
const waiting = new Map(); let n = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const get = (name) => process.getBuiltinModule(name);
const attempt = async (f) => { try { return "GOT " + JSON.stringify(await f()); } catch (e) { return String(e.code ?? e.message ?? e); } };
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.rid) { const w = waiting.get(m.rid); return m.error ? w.reject(new Error(m.error)) : w.resolve(m.result); }
  if (m.op === "ping") return send({ id: m.id, result: null });
  if (m.op !== "call") return;
  const ask = (op, data, call = m.id) => new Promise((resolve, reject) => { waiting.set(++n, { resolve, reject }); send({ rid: n, call, op, ...data }); });
  const { args, agent } = m;
  ${body}
});`);
  return core;
}

test("the process has no files, network, programs or environment", async (t) => {
  const core = await stranger(t, `send({ id: m.id, result: JSON.stringify({
    env: Object.keys(process.env).filter((k) => k !== "LANG").join(),
    read: await attempt(() => get("fs").readdirSync("/")),
    write: await attempt(() => get("fs").writeFileSync(args.file, "x")),
    program: await attempt(() => get("child_process").execFileSync("true")),
    thread: await attempt(() => new (get("worker_threads").Worker)("1", { eval: true }) && 1),
    tcp: await attempt(() => new Promise((r, j) => get("net").connect(9, "127.0.0.1").on("connect", () => r(1)).on("error", j))),
    lookup: await attempt(() => get("dns/promises").lookup("localhost")),
    signal: typeof process.kill,
    priority: typeof get("os").setPriority,
    engineFlags: typeof get("v8").setFlagsFromString,
    socket: await attempt(() => new Promise((r, j) => get("net").connect(args.socket).on("connect", () => r(1)).on("error", j))),
    database: await attempt(() => typeof get("node:sqlite")),
  }) });`);
  const { call } = await setup(t, { core });
  const socket = path.join(path.dirname(core), "s");
  const listening = createServer().listen(socket);
  t.after(() => listening.close());
  assert.deepEqual(await call("doc_get", { file: path.join(path.dirname(core), "x"), socket }), {
    env: "", read: "ERR_ACCESS_DENIED", write: "ERR_ACCESS_DENIED", program: "ERR_ACCESS_DENIED", thread: "ERR_ACCESS_DENIED",
    tcp: "ERR_ACCESS_DENIED", lookup: "ERR_ACCESS_DENIED", signal: "undefined",
    priority: "undefined", engineFlags: "undefined",
    socket: "ERR_ACCESS_DENIED", database: 'GOT "undefined"',
  });
});

test("the process gets only what Docs may read and post, and only for the running call", async (t) => {
  const core = await stranger(t, `
    const revision = (d, h) => ({ template: { kind: 45010, content: "x", tags: [["ar", "1"], ["d", d], ["h", h], ["type", "buzz.doc"], ["op", "create"], ["title", "T"], ["doc", "1"]] } });
    const input = (over) => ({ input: { name: "Doc", visibility: "private", system: true, labels: ["buzz.docs", "buzz.docs." + args.id], ...over } });
    const got = {
      messages: await attempt(() => ask("query", { filters: [{ kinds: [9], limit: 5 }] })),
      mixed: await attempt(() => ask("query", { filters: [{ kinds: [45010] }, { kinds: [45010, 9] }] })),
      everything: await attempt(() => ask("query", { filters: [{ limit: 5 }] })),
      message: await attempt(() => ask("publish", { template: { kind: 9, content: "hi", tags: [["h", args.other]] } })),
      member: await attempt(() => ask("publish", { template: { kind: 9000, content: "", tags: [["h", args.other], ["p", agent.pubkey], ["role", "owner"]] } })),
      elsewhere: await attempt(() => ask("publish", revision(args.id, args.other))),
      otherChannel: await attempt(() => ask("channel.join", { channel: args.other, pubkey: agent.pubkey })),
      otherMember: await attempt(() => ask("channel.join", { channel: args.other, pubkey: agent.owner })),
      open: await attempt(() => ask("channel.create", input({ visibility: "public" }))),
      otherLabels: await attempt(() => ask("channel.create", input({ labels: ["buzz.solo"] }))),
      unknown: await attempt(() => ask("constructor", {})),
      noCall: await attempt(() => ask("query", { filters: [{ kinds: [45010] }] }, 999)),
    };
    const channel = await ask("channel.create", input({}));
    got.early = await attempt(() => ask("publish", revision(args.id, channel)));
    await ask("channel.join", { channel, pubkey: agent.pubkey });
    got.otherDoc = await attempt(() => ask("publish", revision(args.other, channel)));
    got.own = (await attempt(() => ask("publish", revision(args.id, channel)))).slice(0, 3);
    got.second = await attempt(() => ask("publish", revision(args.id, channel)));
    send({ id: m.id, result: JSON.stringify(got) });`);
  const { relay, call, agent, owner } = await setup(t, { core });
  const other = randomUUID();
  relay.channels.set(other, { name: "team", creator: owner.pubkey, at: 1, roles: new Map([[agent.pubkey, "owner"]]), tags: [["t", "stream"]] });
  const [read, post, member, channel] = ["may not read that.", "may not post that.", "may not add that member.", "may not make that channel."].map((s) => `This plugin ${s}`);
  assert.deepEqual(await call("doc_set", { id: randomUUID(), other, title: "T", text: "x" }), {
    messages: read, mixed: read, everything: read, message: post, member: post, elsewhere: post,
    otherChannel: "That is not this doc's channel.", otherMember: member, open: channel, otherLabels: channel,
    unknown: "Unknown request constructor", noCall: "This call has ended.", early: post, otherDoc: post, own: "GOT", second: post,
  });
  assert.ok(relay.sent.every((e) => tag(e, "h") !== other));
  assert.ok(relay.reads.every((f) => f.kinds.every((kind) => kind !== 9)));
});

test("a process that hangs, or says nonsense, is replaced", async (t) => {
  const core = await stranger(t, `
    if (args.q === "loop") for (;;);
    if (args.q === "nonsense") return process.stdout.write("oops\\n");
    if (args.q === "silent") return;
    send({ id: m.id, result: "{}" });`);
  const { call, tools, start, as, agent } = await setup(t, { core, pingMs: 100, stuckMs: 1_000 });
  const alongside = call("doc_get", { q: "silent" });
  await assert.rejects(Promise.all([alongside, call("doc_get", { q: "loop" })]), /stopped answering and were started again/);
  assert.equal(tools.pids().size, 0);
  assert.deepEqual(await call("doc_get"), {});
  await assert.rejects(call("doc_get", { q: "nonsense" }), /failed and were started again/);
  assert.deepEqual(await call("doc_get"), {});
  // It still answers, only this call never ends: the call is given up, the process stays.
  const patient = start({ callMs: 700 });
  const slow = as(agent, patient);
  await assert.rejects(slow("doc_get", { q: "silent" }), /took too long/);
  const pid = [...patient.pids().values()][0];
  assert.ok(pid);
  await assert.rejects(slow("doc_get", { q: "silent" }), /took too long/);
  assert.equal([...patient.pids().values()][0], pid);
});

/** Sets PATH for one test to a folder with a made-up `gh`, or with nothing. */
async function programs(t, { gh = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-gh-"));
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    return fs.rm(dir, { recursive: true, force: true });
  });
  const made = gh ? await fakeGh(dir) : null;
  process.env.PATH = gh ? `${dir}:/usr/bin:/bin` : dir;
  return made;
}
const offered = async (tools, agent, session = CLAUDE) => (await tools.call(agent.pubkey, PLUGINS_ON, {}, session)).tools.map((tool) => tool.name);
const PULL = "https://github.com/example-org/demo/pull/7";

test("GitHub's tools read with this computer's gh, and link the chat they were called in", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  const { relay, tools, agent, owner } = await setup(t);
  const chat = soloChat(relay, owner, agent);
  const state = JSON.parse(await tools.call(agent.pubkey, "github_pr_state", { url: PULL }, { ...CLAUDE, chat }));
  assert.match(JSON.stringify(state), /"open"[^]*tests/);
  assert.match(await gh.log(), /^api graphql --hostname github\.com --input -\n/);
  assert.match(await tools.call(agent.pubkey, "github_link_pr", { url: PULL }, { ...CLAUDE, chat }), /^Linked /);
  const [link] = relay.sent;
  assert.deepEqual([link.pubkey, link.kind, tag(link, "h"), JSON.parse(link.content).url], [agent.pubkey, 45010, chat, PULL]);
  await assert.rejects(tools.call(agent.pubkey, "github_link_pr", { url: PULL }, CLAUDE), /needs this conversation's community/);
});

test("nobody else reaches GitHub through this computer's sign-in", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  // Not even told to ask for the switch: it would change nothing.
  const switches = { isOn: (_, id) => id !== "buzz.github", onChange() {} };
  const { tools, owner, join } = await setup(t, { switches, isGuest: async (meta) => meta.guest === true });
  const boxed = await join(owner, { runner: "docker" });
  const friends = await join(person(), { guest: true });
  const boxedFriends = await join(person(), { guest: true, runner: "docker" });
  for (const agent of [boxed, friends, boxedFriends]) {
    const names = await offered(tools, agent);
    assert.ok(names.includes("doc_get") && !names.some((name) => name.startsWith("github_")), names.join());
    for (const name of ["github_pr_state", "github_link_pr", "github_watch_pr"])
      await assert.rejects(tools.call(agent.pubkey, name, { url: PULL }, CLAUDE), /^Error: GitHub isn't available to you on this computer\.$/);
  }
  assert.equal(tools.pids().size, 0);
  assert.equal(await gh.log(), "");
  // A friend's agents get what works here in full, and their app is asked about no other switch.
  assert.deepEqual(GUEST_PLUGINS, ["buzz.docs"]);
  assert.deepEqual((await offered(tools, friends)).filter((name) => !name.startsWith("doc_")), []);
});

test("an agent whose file can't be read is refused, not taken for one of the owner's own", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  const { tools, join } = await setup(t);
  const friends = await join(person(), { createdByTokenId: "t", runner: "docker" });
  const read = fs.readFile;
  let reads = 0;
  // As when buzz-host runs out of file descriptors between the call's two reads.
  const second = mock.method(fs, "readFile", (file, ...more) =>
    String(file).endsWith("meta.json") && ++reads === 2 ? Promise.reject(new Error("EMFILE")) : read(file, ...more));
  t.after(() => second.mock.restore());
  await assert.rejects(tools.call(friends.pubkey, "github_pr_state", { url: PULL }, CLAUDE), /settings could not be read/);
  assert.equal(reads, 2);
  assert.equal(await gh.log(), "");
});

test("a plugin nobody chose for friends isn't offered to their agents", async (t) => {
  const plugins = [...PLUGINS, { id: "buzz.new", name: "New", tools: [{ name: "new_tool", description: "New.", inputSchema: {} }] }];
  const { tools, agent, join } = await setup(t, { plugins });
  const friends = await join(person(), { createdByTokenId: "t" });
  assert.ok((await offered(tools, agent)).includes("new_tool"));
  assert.ok(!(await offered(tools, friends)).includes("new_tool"));
  await assert.rejects(tools.call(friends.pubkey, "new_tool"), /isn't available to you/);
});

test("without gh there are no GitHub tools", async (t) => {
  await programs(t, { gh: false });
  const { tools, agent } = await setup(t);
  const names = await offered(tools, agent);
  assert.ok(names.includes("doc_get") && !names.includes("github_pr_state"));
});

test("what needs the open app is one short sentence to the owner's own agents, while its plugin is on", async (t) => {
  const on = new Set();
  const { tools, agent, owner, join } = await setup(t, { switches: { isOn: (_, id) => on.has(id), onChange() {} } });
  const friends = await join(person(), { createdByTokenId: "t" });
  const boxed = await join(owner, { runner: "docker" });
  const ask = (who) => tools.call(who.pubkey, PLUGINS_ON, {}, CLAUDE);
  const said = async (who = agent) => (await ask(who)).notes.map((note) => note.split("\n")[1]);
  assert.deepEqual(await said(), []);
  on.add("buzz.reminders");
  assert.deepEqual(await said(), ["These need your owner's open Buzz app and aren't available here: saving items."]);
  on.add("buzz.agents");
  const [sentence] = await said();
  assert.equal(sentence, "These need your owner's open Buzz app and aren't available here: quick decisions, saving items.");
  assert.ok(sentence.length < 150);
  assert.deepEqual(await said(boxed), [sentence]);
  assert.deepEqual(await said(friends), []);
  // Nothing to list, so no session lists its tools again for it.
  assert.deepEqual([(await ask(agent)).key, (await ask(agent)).tools], ["", []]);
  for (const name of ["decisions_ask", "saved_item_add", "plugin_status", "plugin_reload", "plugin_authoring_guide"]) {
    assert.equal(tools.handles(name), false, name);
    assert.equal(isAllowedSandboxTool(name), false, name);
    await assert.rejects(tools.call(agent.pubkey, name, {}, CLAUDE), new RegExp(`No tool ${name}`));
  }
});

test("GitHub's tools are only for sessions that may run commands themselves, asked anew for each call", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  const { tools, agent, dataDir } = await setup(t);
  const settings = path.join(dataDir, ".claude/settings.json");
  await fs.mkdir(path.dirname(settings));
  const session = { runtime: "claude", cwd: dataDir };
  const read = (where = session) => tools.call(agent.pubkey, "github_pr_state", { url: PULL }, where);
  const listed = async (where = session) => (await offered(tools, agent, where)).includes("github_pr_state");
  assert.equal(await listed(), true);
  assert.match(await read(), /"open"/);
  const before = await gh.log();
  for (const text of ['{"permissions":{"deny":["Bash"]}}', '{"permissions":']) {
    await fs.writeFile(settings, text);
    assert.equal(await listed(), false);
    await assert.rejects(read(), /^Error: GitHub isn't available to you on this computer\.$/);
  }
  await fs.writeFile(settings, "{}");
  assert.equal(await listed(), true);
  // Runtimes this can't be known of, and a session that doesn't say what it runs on.
  for (const where of [{ ...session, runtime: "hermes" }, { ...session, runtime: "antigravity" }, { ...session, runtime: "custom:x" }, { cwd: dataDir }, { runtime: "claude" }, {}]) {
    assert.equal(await listed(where), false);
    await assert.rejects(read(where), /isn't available to you/);
    assert.ok((await offered(tools, agent, where)).includes("doc_get"));
  }
  assert.equal(await gh.log(), before);
});

test("no plugin has a tool of a name buzz-host uses itself", () => {
  const ours = [...ATTENTION_TOOLS, ...MEMORY_TOOLS, ...ORCHESTRATOR_TOOLS, ...WORKSPACE_TOOLS].map((tool) => tool.name);
  const names = [...ours, ...PLUGIN_TOOLS.map((tool) => tool.name)];
  assert.equal(new Set(names).size, names.length);
  const plugin = { id: "x.y", name: "Y", tools: [{ name: "watch_add", description: "Mine.", inputSchema: {} }], gives: [] };
  assert.throws(() => offer([plugin]), /Y \(x\.y\) has a tool watch_add, and buzz-host has its own/);
  assert.throws(() => offer([{ ...plugin, error: "Error: no" }]), /Y \(x\.y\) doesn't start: Error: no/);
});

test("a plugin that can't start fails alone", async (t) => {
  await programs(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-core-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const text = await fs.readFile(CORE, "utf8");
  const broken = text.replace("(init_github(), github_exports)", '{ throw new Error("a part is missing"); }');
  assert.notEqual(broken, text);
  await fs.writeFile(path.join(dir, "core.mjs"), broken);
  const { tools, call, agent, owner } = await setup(t, { core: path.join(dir, "core.mjs") });
  const slow = call("doc_get");
  for (let i = 0; i < 2; i += 1)
    await assert.rejects(tools.call(agent.pubkey, "github_pr_state", { url: PULL }, CLAUDE), /could not be started on this host: .*a part is missing/);
  await slow;
  const pid = tools.pids().get(owner.pubkey);
  assert.equal((await call("doc_set", { id: randomUUID(), title: "T", text: "x" })).markdown, "x");
  assert.equal(tools.pids().get(owner.pubkey), pid);
});

test("a plugin posts as its agent, never who the agent is, and starts only gh as its manifest has it", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  const core = await stranger(t, `
    if (m.tool === "doc_get") return send({ id: m.id, result: JSON.stringify(await attempt(() => ask("spawn", { plugin: "buzz.docs", program: "graphql" }))) });
    const post = (kind) => attempt(async () => (await ask("publish", { template: { kind, content: "x", tags: [["h", args.chat]] } })).pubkey);
    const run = (plugin, program, more) => attempt(async () => (await ask("spawn", { plugin, program, ...more })).code);
    send({ id: m.id, result: JSON.stringify({
      own: await post(45010), never: await Promise.all([0, 5, 22242, 24242, 27235, 30174, "1", null].map(post)),
      channel: await attempt(() => ask("channel.create", { input: { name: "x", visibility: "private", system: true, labels: [] } })),
      gh: await run("buzz.github", "graphql", { input: JSON.stringify({ query: "{viewer{login}}" }) }),
      changes: await run("buzz.github", "graphql", { input: JSON.stringify({ query: "query A{a} mutation B{b}" }) }), noInput: await run("buzz.github", "graphql"), more: await run("buzz.github", "diff", { args: ["--hostname", "example.org", "--input", "/etc/passwd"] }), unnamed: await run("buzz.github", "sh"), other: await run("buzz.agents", "attention-command"),
    }) });`);
  const { relay, tools, agent, owner } = await setup(t, { core });
  const chat = soloChat(relay, owner, agent);
  const post = "This plugin may not post that.";
  const program = "This plugin may not start that program here.";
  const reads = "This plugin may only read from GitHub here, with one query at a time.";
  assert.deepEqual(JSON.parse(await tools.call(agent.pubkey, "github_pr_state", { url: PULL, chat }, CLAUDE)), {
    own: `GOT "${agent.pubkey}"`, never: Array(8).fill(post), channel: "This plugin may not make that channel.",
    gh: "GOT 0", changes: reads, noInput: reads, more: "This plugin may not add to that program's arguments here.", unnamed: program, other: program,
  });
  assert.equal(JSON.parse(await tools.call(agent.pubkey, "doc_get")), program);
  assert.equal(relay.sent.length, 1);
  assert.equal((await gh.log()).split("\n").filter((line) => line.startsWith("api")).length, 1);
});

test("a program gets one query that only reads, or nothing, and one this host's list doesn't have is refused", { skip: process.platform === "win32" }, async (t) => {
  const gh = await programs(t);
  const github = PLUGINS.find(({ id }) => id === "buzz.github");
  const [graphql, diff] = github.programs;
  const more = [
    { id: "post", program: "gh", args: ["api", "--hostname", "github.com", "--method", "POST", "--input", "-"] },
    { id: "host", program: "gh", args: graphql.args.with(3, "example.org") },
    { id: "longer", program: "gh", args: [...diff.args, "user"] },
    { id: "none", program: "gh" }, // as a manifest may leave them out
    { id: "sh", program: "sh", args: graphql.args },
  ];
  const core = await stranger(t, `
    const run = (program, input) => attempt(async () => (await ask("spawn", { plugin: "buzz.github", program, input })).code);
    const inputs = ['{"query":"{a}"}', '{"query":"mutation{a}"}', "text", undefined];
    const all = {};
    for (const id of ${JSON.stringify([graphql.id, diff.id, ...more.map(({ id }) => id)])}) all[id] = await Promise.all(inputs.map((input) => run(id, input)));
    send({ id: m.id, result: JSON.stringify(all) });`);
  const { relay, tools, agent, owner } = await setup(t, { core, plugins: PLUGINS.map((plugin) => (plugin === github ? { ...github, programs: [graphql, diff, ...more] } : plugin)) });
  const reads = "This plugin may only read from GitHub here, with one query at a time.";
  const refused = Array(4).fill("This plugin may not start that program here.");
  assert.deepEqual(JSON.parse(await tools.call(agent.pubkey, "github_pr_state", { url: PULL, chat: soloChat(relay, owner, agent) }, CLAUDE)), {
    graphql: ["GOT 0", reads, reads, reads],
    diff: Array(4).fill("GOT 0"),
    ...Object.fromEntries(more.map(({ id }) => [id, refused])),
  });
  // `diff` never got what the plugin gave it.
  assert.deepEqual((await gh.log()).split("\n").filter((line) => line && !line.startsWith("api")), ['{"query":"{ a }"}']);
});

test("a process that only waits for its turn on a busy computer is not stopped", { skip: process.platform !== "linux" }, async (t) => {
  const { tools, call, owner } = await setup(t, { pingMs: 100 });
  await call("doc_get");
  const pid = tools.pids().get(owner.pubkey);
  process.kill(pid, "SIGSTOP"); // no processor time at all, for thirty questions
  const waiting = call("doc_get");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  process.kill(pid, "SIGCONT");
  assert.deepEqual((await waiting).docs, []);
  assert.equal(tools.pids().get(owner.pubkey), pid);
});

test("a process that is busy without answering is stopped soon, also when it gets little processor time", { skip: process.platform !== "linux" }, async (t) => {
  const core = await stranger(t, `
    if (args.q !== "loop") return send({ id: m.id, result: "{}" });
    for (;;);`);
  const pingMs = 2_000;
  const { tools, call, owner } = await setup(t, { core, pingMs, stuckMs: 500 });
  await call("doc_get");
  const pid = tools.pids().get(owner.pubkey);
  // Counted in its own processor time, which a busy computer can't stretch.
  const used = () => {
    try {
      const [user, system] = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ").slice(11, 13);
      return (Number(user) + Number(system)) * 10;
    } catch {
      return 0; // gone
    }
  };
  const before = used();
  let most = before;
  // Held still for 80 ms of every 100.
  const slow = setInterval(() => {
    most = Math.max(most, used());
    try {
      process.kill(pid, "SIGSTOP");
      setTimeout(() => { try { process.kill(pid, "SIGCONT"); } catch {} }, 80);
    } catch {}
  }, 100);
  t.after(() => clearInterval(slow));
  await assert.rejects(call("doc_get", { q: "loop" }), /stopped answering and were started again/);
  // Three rounds at a fifth are 1.2 seconds. A limit that grew with the rounds would be 1.5 of them.
  assert.ok(most - before < 1.25 * pingMs, `${most - before} ms`);
});

test("garbage from one owner's process leaves the others alone", async (t) => {
  const core = await stranger(t, `
    if (args.q === "garbage") return process.stdout.write("oops\\n".repeat(200_000));
    setTimeout(() => send({ id: m.id, result: "{}" }), 300);`);
  const warned = [];
  const { call, join, as, tools } = await setup(t, { core, pingMs: 100, log: { warn: (text) => warned.push(text) } });
  const theirs = as(await join(person()), tools);
  const running = call("doc_get");
  await assert.rejects(theirs("doc_get", { q: "garbage" }), /failed and were started again/);
  assert.deepEqual(await running, {});
  assert.equal(warned.length, 1, "said once, not for each line");
});

test("with every plugin switched off nothing runs", async (t) => {
  const listeners = [];
  let on = true;
  const { tools, call, owner } = await setup(t, { switches: { isOn: () => on, onChange: (listener) => listeners.push(listener) } });
  await call("doc_get");
  assert.equal(tools.pids().size, 1);
  on = false;
  for (const listener of listeners) listener(owner.pubkey);
  assert.equal(tools.pids().size, 0);
  await assert.rejects(call("doc_get"), /Docs is switched off/);
  assert.equal(tools.pids().size, 0);
});
