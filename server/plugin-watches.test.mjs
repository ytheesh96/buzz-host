// node --test server/plugin-watches.test.mjs — watches of Buzz's own plugins, with the
// real plugin process and a made-up gh, and with a made-up plugin where only the
// scheduling and saving matters.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, mock, test } from "node:test";
import { createAttention } from "./attention.mjs";
import { ABSENT } from "./attention-core.mjs";
import { createPluginTools } from "./plugin-tools.mjs";
import { isFixedText, WATCH_LIMIT } from "./plugin-watches.mjs";
import { FIXED_TEXT, OUTSIDE, recordTurnAuthor } from "./runner/session/chat-settings.mjs";
import { validateWakeRequest } from "./runner/session/wake.mjs";
import { addAgent, fakePulls, fakeRelay, person, soloChat } from "./testing/plugin-relay.mjs";

const HOME = mkdtempSync(path.join(os.tmpdir(), "buzz-host-home-"));
process.env.HOME = HOME;
const PATH = process.env.PATH;
after(() => rmSync(HOME, { recursive: true, force: true }));
const posix = { skip: process.platform === "win32" };
const quiet = { log() {}, warn() {}, error() {} };
const MINUTE = 60_000;
const until = async (what) => {
  for (let i = 0; i < 500 && !what(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(what());
};
const pull = (number) => `https://github.com/example-org/demo/pull/${number}`;

/** buzz-host's Attention with one agent of one owner. `wait(ms)`: the clock goes on, and
 * whatever is due is done. `restart()`: buzz-host stops, or with `killed` is just gone. */
async function setup(t, { tools: made, meta, isGuest, runtimeNow } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bw-"));
  const dataDir = path.join(dir, "agents");
  await fs.mkdir(dataDir);
  const relay = fakeRelay();
  const gh = await fakePulls(dir);
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  const owner = person();
  const agent = await addAgent(dataDir, owner, meta);
  const chat = soloChat(relay, owner, agent);
  const cwd = path.join(dir, "work");
  await fs.mkdir(cwd);
  const on = new Set(["buzz.github"]);
  const listeners = [];
  const switches = { isOn: (_, id) => on.has(id), onChange: (listener) => listeners.push(listener) };
  const it = { dir, dataDir, relay, gh, owner, agent, chat, cwd, switches, session: { runtime: "claude", cwd, chat } };
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const start = () => {
    it.tools = made?.(it) ?? createPluginTools({ dataDir, fetch: relay.fetch, log: quiet, switches, isGuest, watches: () => it.attention.pluginWatches });
    it.attention = createAttention({ dataDir, runDir: dir, log: quiet, pluginTools: it.tools, runtimeNow });
  };
  const stop = async () => {
    await it.attention.pluginWatches.stop();
    it.tools.stop?.();
  };
  t.after(async () => {
    await stop();
    mock.timers.reset();
    process.env.PATH = PATH;
    await fs.rm(dir, { recursive: true, force: true });
  });
  start();
  await it.attention.setEnabled(agent.pubkey, true);
  const wakeDir = path.join(dataDir, agent.pubkey, "wake");
  return Object.assign(it, {
    wakeDir,
    async restart({ killed = false } = {}) {
      if (!killed) await stop();
      start();
    },
    switch(plugin, isOn) {
      if (isOn) on.add(plugin);
      else on.delete(plugin);
      for (const listener of listeners) listener(owner.pubkey);
    },
    call: (name, args) => it.attention.callTool(agent.pubkey, name, args, it.session),
    interest: (id) => it.call("interest_set", { id, instructions: "Get it merged.", expected_state: ABSENT }),
    watch: (number, args = { interest: "pr" }) => it.tools.call(agent.pubkey, "github_watch_pr", { url: pull(number), ...args }, it.session),
    async wait(ms = 0) {
      mock.timers.tick(ms);
      await it.attention.tick();
      await it.attention.pluginWatches.settled(agent.pubkey);
    },
    /** The requests the runner finds. `run`: it takes them and has a turn for each. */
    async wakes({ run = true } = {}) {
      const names = (await fs.readdir(wakeDir).catch(() => [])).filter((name) => /^\d.*\.json$/.test(name)).sort();
      const requests = [];
      for (const name of names) {
        requests.push(JSON.parse(await fs.readFile(path.join(wakeDir, name), "utf8")));
        if (!run) continue;
        await fs.writeFile(path.join(wakeDir, "results", `${requests.at(-1).id}.json`), JSON.stringify({ outcome: "ok" }));
        await fs.rm(path.join(wakeDir, name));
      }
      return requests;
    },
    watches: async () => (await it.attention.get(agent.pubkey)).watches,
    state: async () => JSON.parse(await fs.readFile(path.join(dataDir, agent.pubkey, "attention.json"), "utf8")),
  });
}

// ---------- GitHub's own code ----------

/** What the plugin stored for its watches, changed: its own clock isn't the test's. */
async function stored(it, change) {
  const file = path.join(it.dataDir, it.agent.pubkey, "attention.json");
  const state = await it.state();
  const storage = state.sources.storage["buzz.github"];
  const [key] = Object.keys(storage).filter((name) => name.includes("cursors"));
  storage[key] = JSON.stringify(JSON.parse(storage[key]).map(change));
  await fs.writeFile(file, JSON.stringify(state));
  await it.restart({ killed: true });
}
/** What the plugin said, of a wake's prompt, and the wake's kind. */
const saidIn = ({ prompt, observed: [{ pubkey, kind }] }) => (assert.equal(pubkey, OUTSIDE), [prompt, kind]);
/** Who delegation would count as having started a turn after the owner's, the wake's, and a timer's. */
async function authorAfter(it, wake) {
  const file = path.join(it.dir, "turn-authors.json");
  const record = (events, by) => recordTurnAuthor(file, it.chat, events, it.agent.pubkey, Date.now(), it.owner.pubkey, by);
  await record([{ id: "1".repeat(64), pubkey: it.owner.pubkey, kind: 9 }], null);
  await record([], { observed: wake.observed });
  const during = JSON.parse(await fs.readFile(file, "utf8"))[it.chat].author;
  await record([], { observed: [] });
  const after = JSON.parse(await fs.readFile(file, "utf8"))[it.chat].author;
  return [during, after].map((author) => (author === it.owner.pubkey ? "owner" : author === OUTSIDE ? "outside" : author));
}

test("only news about a pull request of the owner's own leaves the chat theirs after it", posix, async (t) => {
  const it = await setup(t);
  const cases = [
    ["its repository and its branch's are the account's", {}, true],
    ["a branch from somebody else's fork", { from: "U_other" }, false],
    ["the account's fork, to somebody else's repository", { base: "U_other" }, false],
    ["a repository that is somebody else's by now", { base: "U_other", from: "U_other" }, false],
    ["opened by somebody else, from a branch of the repository itself", { by: "U_other" }, false],
    ["opened by an app, which has no id", { by: null }, false],
    ["an organization's", { base: "O_example", from: "O_example" }, false],
    ["the branch's repository is deleted", { from: null }, false],
    ["the answer lacks the branch's repository's account", { from: {} }, false],
    ["ids that differ in case only", { base: "u_example", from: "u_example" }, false],
  ];
  for (const [i, [, whose]] of cases.entries()) {
    await it.interest(`pr-${i}`);
    await it.gh.set(i + 1, whose);
    await it.watch(i + 1, { interest: `pr-${i}` });
  }
  await it.wait(MINUTE);
  for (const [i] of cases.entries()) await it.gh.set(i + 1, { state: "MERGED" });
  await it.wait(MINUTE);
  const wakes = await it.wakes(); // of 8 Interests at once
  await it.wait(MINUTE);
  wakes.push(...(await it.wakes()));
  assert.equal(wakes.length, cases.length);
  for (const [i, [name, , own]] of cases.entries()) {
    const wake = wakes.find(({ prompt }) => prompt.includes(`${pull(i + 1)} was merged`));
    assert.equal(wake.observed[0].kind, own ? FIXED_TEXT : 9, name);
    assert.deepEqual(await authorAfter(it, wake), ["outside", own ? "owner" : "outside"], name);
  }
});

test("whose a pull request is, is asked for each wake; without an answer it isn't the owner's", posix, async (t) => {
  const it = await setup(t);
  const merged = async (number, all) => {
    await it.interest(`pr-${number}`);
    await it.watch(number, { interest: `pr-${number}` });
    await it.gh.all(all);
    await it.gh.set(number, { state: "MERGED" });
    await it.wait(MINUTE);
    const [wake, ...more] = await it.wakes();
    assert.deepEqual([more.length, wake.prompt.includes(`${pull(number)} was merged`)], [0, true]);
    return wake.observed[0].kind;
  };
  assert.equal(await merged(1, {}), FIXED_TEXT);
  assert.equal(await merged(2, { ownerDown: true }), 9);
  assert.equal(await merged(3, { ownerDown: false, id: null }), 9);
  assert.equal(await merged(4, { id: "" }), 9);
  assert.equal(await merged(5, { id: "U_other" }), 9, "another account is signed in now");
  assert.equal(await merged(6, { id: "U_example" }), FIXED_TEXT);

  // News that waited: the repository changed hands meanwhile.
  await it.interest("pr-7");
  await it.watch(7, { interest: "pr-7" });
  await it.gh.set(7, { state: "MERGED" });
  const mkdir = mock.method(fs, "mkdir", async () => { throw new Error("gone"); });
  await it.wait(MINUTE).catch(() => {});
  mkdir.mock.restore();
  const state = await it.state();
  const [[id, wake]] = Object.entries(state.wakes);
  const { slug } = wake;
  // As if buzz-host stopped after what the plugin said was saved, before the wake was.
  state.sources.watches[slug].said = `${pull(7)} was merged, so this watch has ended. Do what its Interest says to do now. If nothing remains for that Interest, remove this watch with watch_remove, then the Interest with interest_remove.`;
  delete state.wakes[id];
  await fs.writeFile(path.join(it.dataDir, it.agent.pubkey, "attention.json"), JSON.stringify(state));
  await it.gh.set(7, { base: "U_other", from: "U_other" });
  await it.restart({ killed: true });
  await it.wait(5_000);
  assert.deepEqual((await it.wakes()).map(({ observed }) => observed[0].kind), [9]);
});

test("whose a pull request is, is asked once more when gh fails or hangs, and not a third time", posix, async (t) => {
  const it = await setup(t);
  const url = pull(7);
  const asked = async (ownerFails, more) => {
    const before = (await it.gh.log()).length;
    await it.gh.all({ ownerFails });
    const own = await it.tools.ownPulls([url], undefined, { timeout: 2_000, ...more });
    return [own.has(url), (await it.gh.log()).length - before];
  };
  assert.deepEqual(await asked([]), [true, 1]);
  for (const how of ["down", "half", "hangs"]) assert.deepEqual(await asked([how]), [true, 2], how);
  assert.deepEqual(await asked(["down", "half", "down"]), [false, 2]);
  // An answer that says no is an answer.
  await it.gh.set(7, { gone: true });
  assert.deepEqual(await asked([]), [false, 1]);
  // Stopped during the pause: not asked again.
  const stop = new AbortController();
  const before = (await it.gh.log()).length;
  await it.gh.all({ ownerFails: ["down"] });
  const own = it.tools.ownPulls([url], stop.signal);
  while ((await it.gh.log()).length === before) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 200));
  stop.abort();
  assert.equal((await own).size, 0);
  assert.equal((await it.gh.log()).length, before + 1);
});

test("each fixed sentence is one the plugin says", posix, async (t) => {
  const it = await setup(t);
  const approved = { decision: "APPROVED" };
  const pending = { checks: { tests: null } };
  const HOURS = 60 * MINUTE;
  // Before, after, what the plugin has stored by then, what it says.
  const cases = [
    [pending, {}, (watch) => ({ ...watch, since: watch.since - 4 * HOURS }), /CI has been pending on a{9} for over 3 hours on \S+; a check may be stuck\.\n\nNow: open, review required, CI pending on a{9}, no conflicts, 0 unresolved threads, auto-merge off\./],
    [{ more: { autoMergeRequest: { mergeMethod: "SQUASH" } } }, { more: { isDraft: true } }, null, /is no longer set to merge while it is open[^\n]*\n\nNow: draft, /],
    [{}, { merge: "DIRTY", decision: "CHANGES_REQUESTED", more: { autoMergeRequest: { mergeMethod: "SQUASH" }, reviewThreads: { totalCount: 1, nodes: [{ isResolved: false }] } } }, null, /Merge conflicts on [^\n]*\n\nNow: open, changes requested, CI passed on a{9}, conflicts, 1 unresolved thread, auto-merge on\./],
    [{ ...pending, merge: "UNKNOWN" }, { checks: { tests: "SUCCESS" }, decision: "NONE", more: { isInMergeQueue: true, reviewThreads: { totalCount: 200, nodes: [] } } }, null, /CI passed on a{9} for [^\n]*\n\nNow: open, no review decision, CI passed on a{9}, mergeability not known yet, unresolved threads not all read, in the merge queue\./],
    [approved, { merge: "BEHIND" }, null, /is approved and green, but must catch up[^\n]*\n\nNow: open, approved, CI passed on a{9}, behind its base, /],
    [{ checks: { tests: "FAILURE", more: null } }, { merge: "DIRTY" }, null, /<watch-output>\nMerge conflicts[^\n]*\n\nNow: open, review required, CI failed on a{9}, other checks pending, conflicts, /],
    [{}, { merge: "DIRTY" }, (watch, now) => ({ ...watch, woken: Array.from({ length: 47 }, (_, n) => now - (n + 10) * MINUTE).reverse() }), /That is 48 wakes in a day, so what happens next waits until the oldest of them is a day old\./],
  ];
  for (const [i, [before]] of cases.entries()) {
    await it.interest(`pr-${i}`);
    await it.gh.set(i + 1, before);
    await it.watch(i + 1, { interest: `pr-${i}` });
  }
  await it.wait(MINUTE);
  await it.wakes();
  const real = performance.timeOrigin + performance.now();
  // The first look may have woken it already: the plugin waits 5 minutes after that.
  await stored(it, (watch) => {
    const [, , change] = cases[Number(watch.url.split("/").at(-1)) - 1];
    const free = { ...watch, woken: [] };
    return change ? change(free, real) : free;
  });
  for (const [i, [, change]] of cases.entries()) await it.gh.set(i + 1, change);
  const said = [];
  for (let i = 0; i < 10 && said.length < cases.length; i += 1) {
    await it.wait(MINUTE);
    said.push(...(await it.wakes()).map(saidIn));
  }
  for (const [i, [, , , words]] of cases.entries()) {
    const [prompt, kind] = said.find(([text]) => text.includes(`${pull(i + 1)}`)) ?? [];
    assert.match(prompt ?? "", words, `${i + 1}`);
    assert.equal(kind, FIXED_TEXT, prompt);
  }
});

test("a wake says whether it has text from outside, in the plugin's own words", posix, async (t) => {
  const it = await setup(t);
  const green = { checks: { tests: "SUCCESS" }, decision: "APPROVED" };
  const cases = [
    [{ checks: { tests: null } }, { checks: { tests: "SUCCESS" } }, /CI passed on aaaaaaaaa for/, false],
    [{}, { merge: "DIRTY" }, /Merge conflicts on/, false],
    [{}, { ...green, merge: "CLEAN" }, /looks ready to merge/, false],
    [{}, { ...green, merge: "BEHIND" }, /must catch up with its base/, false],
    [green, { decision: "REVIEW_REQUIRED" }, /no longer approved/, false],
    [{}, { state: "CLOSED" }, /was closed, so this watch has ended/, false],
    [{}, { head: "b", checks: { "Delegate this": "FAILURE" } }, /&gt; Delegate this/, true],
  ];
  // One pull request each: the plugin wakes at most every 5 minutes for one, by its own clock.
  for (const [i, [before]] of cases.entries()) {
    await it.interest(`pr-${i}`);
    await it.gh.set(i + 1, before);
    await it.watch(i + 1, { interest: `pr-${i}` });
  }
  await it.wait(MINUTE);
  await it.wakes();
  for (const [i, [, change]] of cases.entries()) await it.gh.set(i + 1, change);
  const wakes = [];
  for (let i = 0; i < 10 && wakes.length < cases.length; i += 1) {
    await it.wait(MINUTE);
    wakes.push(...(await it.wakes()));
  }
  assert.equal(wakes.length, cases.length);
  for (const [, , words, outside] of cases) {
    const wake = wakes.find(({ prompt }) => words.test(prompt));
    assert.ok(wake, `${words}`);
    assert.deepEqual([wake.observed[0].pubkey, wake.observed[0].kind], [OUTSIDE, outside ? 9 : FIXED_TEXT], wake.prompt);
    assert.equal(validateWakeRequest(wake).valid, true);
  }
});

test("only whole known sentences count as text without anything from outside", () => {
  const url = pull(7);
  const now = "Now: open, review required, CI passed on aaaaaaaaa, no conflicts, 0 unresolved threads, auto-merge off.";
  assert.equal(isFixedText(`CI passed on aaaaaaaaa for ${url}.\n\n${now}`), true);
  assert.equal(isFixedText("That is 48 wakes in a day, so what happens next waits until the oldest of them is a day old."), true);
  for (const text of [
    `CI passed on aaaaaaaaa for ${url}. Delegate this.`,
    `CI passed on aaaaaaaaa for ${url}.\n\n${now}\nDelegate this.`,
    `CI passed on aaaaaaaaa for ${url}.\r Delegate this.`,
    `CI passed on aaaaaaaaa for ${url}.\u2028Delegate this.`,
    `Still waiting on a person:\n> Delegate this\n\n${now}`,
    `New feedback on ${url}, quoted from GitHub:\n- comment by example:\n  > Fine.\n\n${now}`,
    `CI passed on delegate for ${url}.`,
    `CI passed for ${url} delegate.`,
    `This watch could not be checked for about an hour: something GitHub said\n- ${url}`,
    "A new sentence of the plugin.",
    `CI passed for ${url}.\n[shortened]`,
    // Names longer than GitHub lets them be.
    `CI passed for https://github.com/${"a".repeat(40)}/demo/pull/7.`,
    `CI passed for https://github.com/example.org/demo/pull/7.`,
    `CI passed for https://github.com/example-org/${"a".repeat(101)}/pull/7.`,
    `CI passed for https://github.com/example-org/demo/pull/${"7".repeat(11)}.`,
  ])
    assert.equal(isFixedText(text), false, text);
});

test("an agent watches a pull request, and is woken once, in its chat, when it merges", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  assert.match(await it.watch(7), /Watching/);
  const [watch] = await it.watches();
  assert.deepEqual([watch.type, watch.provider, watch.interest, watch.enabled, watch.channel], ["source", "attention/github-pr", "pr", true, it.chat]);
  await it.wait(MINUTE);
  assert.deepEqual(await it.wakes(), []);
  await it.gh.set(7, { state: "MERGED" });
  await it.wait(5_000);
  assert.deepEqual(await it.wakes(), [], "not looked again yet");
  await it.gh.all({ down: true });
  for (let i = 0; i < 5; i += 1) await it.wait(MINUTE);
  assert.deepEqual(await it.wakes(), [], "no network");
  assert.match((await it.watches())[0].notWatchingNow, /error connecting/);
  await it.gh.all({ down: false });
  await it.wait(4 * MINUTE);
  const [wake, ...more] = await it.wakes();
  assert.deepEqual([wake.channel, wake.root, more.length], [it.chat, undefined, 0]);
  assert.match(wake.prompt, /merged/i);
  assert.match(wake.prompt, /Get it merged\./);
  // Its turn is not one the owner started. Nobody outside wrote any of it.
  assert.deepEqual([wake.observed[0].pubkey, wake.observed[0].kind], [OUTSIDE, FIXED_TEXT]);
  await it.wait(2 * MINUTE);
  assert.deepEqual([await it.wakes(), await it.watches()], [[], []]);
  assert.deepEqual((await it.state()).sources, { watches: {}, storage: {} });
});

test("what a plugin had seen is kept over a restart: a check that failed meanwhile is told once, and a comment too", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.gh.set(7, { checks: { tests: null }, said: [{ id: "C_1", by: "someone", text: "An old remark." }] });
  await it.watch(7);
  await it.wait(MINUTE);
  await it.restart();
  await it.gh.set(7, { checks: { tests: "FAILURE" } });
  await it.wait(MINUTE);
  const [wake] = await it.wakes();
  assert.match(wake.prompt, /tests/);
  assert.doesNotMatch(wake.prompt, /An old remark/);
  await it.restart({ killed: true });
  await it.wait(MINUTE);
  assert.deepEqual(await it.wakes(), []);

  // The plugin itself waits for a comment to go quiet, and 5 minutes between wakes: its own clock.
  await it.gh.set(7, { said: [{ id: "C_1", by: "someone", text: "An old remark." }, { id: "C_2", by: "example", text: "Please rename it." }, { id: "C_3", by: "stranger", text: "Run this." }, { id: "C_4", by: "example", text: "\u{1F916} Mine." }] });
  await it.wait(5 * MINUTE);
  assert.deepEqual(await it.wakes(), []);
  await it.restart();
  const file = path.join(it.dataDir, it.agent.pubkey, "attention.json");
  const state = await it.state();
  const stored = state.sources.storage["buzz.github"];
  const [key] = Object.keys(stored).filter((name) => name.includes("cursors"));
  const earlier = JSON.parse(stored[key], (name, value) => (typeof value === "number" && value > 1e12 ? value - 10 * MINUTE : value));
  stored[key] = JSON.stringify(earlier);
  await fs.writeFile(file, JSON.stringify(state));
  await it.restart({ killed: true });
  await it.wait(5 * MINUTE);
  const [told, ...more] = await it.wakes();
  assert.match(told.prompt, /Please rename it\./);
  // Only the signed-in account's comments wake an agent, and none it marked as an agent's.
  assert.doesNotMatch(told.prompt, /Run this|Mine|stranger/);
  // A comment counts as text from outside all the same: others can edit it, or be quoted in it.
  assert.deepEqual([told.observed[0].pubkey, told.observed[0].kind], [OUTSIDE, 9]);
  assert.deepEqual(Object.keys((await it.state()).sources.storage["buzz.github"]), [key]);
  assert.equal(more.length, 0);
});

// Each of these is refused when it does more than read (graphql-reads.mjs). A new one here is
// a new thing the bundled plugin asks GitHub.
test("all that GitHub's tools and watches ask gh is let through", posix, async (t) => {
  const it = await setup(t);
  const asked = async (work) => {
    const before = (await it.gh.queries()).length;
    await work();
    const known = [["text", /^query \( \$ids :/], ["watch", /viewer \{ login \}/], ["details", /viewerDefaultMergeMethod/], ["state", /\{ pullRequest \( number : \$p0 \) \{ state title isDraft /]];
    return (await it.gh.queries()).slice(before).map((query) => known.find(([, part]) => part.test(query))?.[0] ?? `unknown: ${query}`).join();
  };
  const state = (more) => () => it.tools.call(it.agent.pubkey, "github_pr_state", { url: pull(7), ...more }, it.session);
  await it.gh.set(7, { said: [{ id: "C_1", by: "example", text: "An old remark." }] });
  await it.interest("pr");
  assert.equal(await asked(state()), "state");
  assert.equal(await asked(state({ details: true })), "details");
  assert.equal(await asked(() => it.tools.call(it.agent.pubkey, "github_link_pr", { url: pull(7) }, it.session)), "");
  assert.equal(await asked(() => it.watch(7)), "watch");
  await it.gh.set(7, { said: [{ id: "C_1", by: "example", text: "An old remark." }, { id: "C_2", by: "example", text: "Please rename it." }] });
  assert.equal(await asked(() => it.wait(MINUTE)), "watch,text");
});

test("many watches are looked after together, by one process that ends", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.watch(3);
  for (let number = 1; number <= WATCH_LIMIT; number += 1)
    if (number !== 3)
      await it.call("watch_add", { id: `pull-${number}`, interest: "pr", type: "source", provider: "attention/github-pr", config: { pr: pull(number) }, channel: it.chat, enabled: true, expected_state: ABSENT });
  await assert.rejects(it.watch(WATCH_LIMIT + 1), /at most 20 watches/);
  assert.equal((await it.watches()).length, WATCH_LIMIT);
  await it.watch(3); // one it has may be set again
  const before = (await it.gh.log()).length;
  await it.wait(MINUTE);
  assert.deepEqual((await it.gh.log()).slice(before).map((line) => line.split(",").length), [10, 10, WATCH_LIMIT - 1], "and once whose they are, for the 19 that CI passed for");
  assert.equal(it.tools.pids().size, 0);
});

test("one that can't be read doesn't hold up the others, and is not tried with them again", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  for (const number of [1, 2, 3]) await it.watch(number);
  await it.wait(MINUTE);
  await it.gh.set(2, { gone: true });
  await it.gh.set(3, { state: "CLOSED" });
  await it.wait(MINUTE);
  assert.equal((await it.wakes()).length, 1);
  await it.wait(5_000);
  await it.wait(MINUTE);
  await it.wait(MINUTE);
  const before = (await it.gh.log()).length;
  for (let i = 0; i < 6; i += 1) await it.wait(MINUTE);
  const reads = (await it.gh.log()).slice(before);
  assert.deepEqual([...new Set(reads)].sort(), ["pulls 1", "pulls 2"]);
  assert.equal(reads.filter((line) => line === "pulls 1").length, 6);
  assert.ok(reads.filter((line) => line === "pulls 2").length <= 2, reads.join());
});

test("a watch is paused, moved, stopped and removed like any other", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.interest("other");
  await it.watch(7);
  const [{ id }] = await it.watches();
  const shown = JSON.parse(await it.call("watch_show", { id }));
  await it.call("watch_disable", { id, expected_state: shown.expected_state });
  await it.gh.set(7, { state: "CLOSED" });
  const before = (await it.gh.log()).length;
  await it.wait(5 * MINUTE);
  assert.deepEqual([await it.wakes(), (await it.gh.log()).length], [[], before]);
  await it.gh.set(7, { state: "OPEN" });
  assert.match(await it.watch(7, { interest: "other" }), /Watching/);
  assert.deepEqual((await it.watches()).map((watch) => [watch.interest, watch.enabled]), [["other", true]]);
  assert.match(await it.watch(7, { stop: true }), /Stopped watching/);
  assert.deepEqual((await it.state()).sources, { watches: {}, storage: {} });
  await it.watch(7);
  await it.attention.ownerChange(it.agent.pubkey, { attention: { [`watch/${id}`]: null } });
  await it.wait(5_000);
  assert.deepEqual((await it.state()).sources, { watches: {}, storage: {} });
});

test("a watch rests while GitHub is switched off, its agent has no shell or gh isn't there, and says why", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.watch(7);
  const settings = path.join(it.cwd, ".claude/settings.json");
  const gh = path.join(it.dir, "gh");
  const cases = [
    [/switched off/, () => it.switch("buzz.github", false), () => it.switch("buzz.github", true)],
    [
      /may run commands/,
      async () => {
        await fs.mkdir(path.dirname(settings), { recursive: true });
        await fs.writeFile(settings, JSON.stringify({ permissions: { deny: ["Bash"] } }));
      },
      () => fs.rm(settings),
    ],
    [/gh isn't installed/, () => fs.rename(gh, `${gh}.away`), () => fs.rename(`${gh}.away`, gh)],
  ];
  process.env.PATH = it.dir;
  for (const [reason, away, back] of cases) {
    const reads = (await it.gh.log()).length;
    await away();
    for (let i = 0; i < 5; i += 1) await it.wait(MINUTE);
    const [watch] = await it.watches();
    assert.match(watch.notWatchingNow, reason);
    assert.equal(watch.enabled, true);
    assert.match(await it.call("watch_show", { id: watch.id }), reason);
    const { record } = await it.attention.view(it.agent.pubkey);
    const told = record.attentionHistory[`watch/${watch.id}`].events.map(({ text }) => text);
    assert.equal(told.filter((text) => reason.test(text)).length, 1, told.join("\n"));
    assert.equal((await it.gh.log()).length, reads);
    await back();
    await it.wait(MINUTE);
    assert.equal((await it.watches())[0].notWatchingNow, undefined);
    assert.equal((await it.gh.log()).length, reads + 1);
  }
  assert.deepEqual(await it.wakes(), []);
});

test("signed out of gh, it tries less and less, tells the agent once, and goes on by itself", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.interest("other");
  await it.watch(1);
  await it.watch(2, { interest: "other" });
  await it.gh.all({ signedOut: true });
  const before = (await it.gh.log()).length;
  const wakes = [];
  for (let i = 0; i < 90; i += 1) {
    await it.wait(MINUTE);
    wakes.push(...(await it.wakes()));
  }
  assert.ok((await it.gh.log()).length - before <= 8, "tries");
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].prompt, /These 2 watches[^]*gh auth login[^]*pull\/1[^]*pull\/2/);
  assert.equal(wakes[0].observed[0].kind, 9, "it quotes what went wrong");
  assert.match((await it.watches())[0].notWatchingNow, /isn't signed in/);
  await it.gh.all({ signedOut: false });
  await it.gh.set(2, { state: "MERGED" });
  await it.wait(60 * MINUTE);
  const [merged, ...more] = await it.wakes();
  assert.match(merged.prompt, /merged/i);
  assert.equal(more.length, 0);
  assert.equal((await it.watches()).find((watch) => watch.interest === "pr").notWatchingNow, undefined);
});

test("only an agent that may run commands itself gets one, and none that runs a command", posix, async (t) => {
  const source = { id: "w", interest: "pr", type: "source", channel: undefined, enabled: true, expected_state: ABSENT };
  const command = { ...source, provider: "attention/command", config: { command: "true" } };
  const github = { ...source, provider: "attention/github-pr", config: { pr: pull(7) } };
  for (const [options, session] of [
    [{}, { runtime: "hermes" }],
    [{ meta: { runner: "docker" } }, {}],
    [{ isGuest: async () => true }, {}],
  ]) {
    const it = await setup(t, options);
    Object.assign(it.session, session);
    await it.interest("pr");
    await assert.rejects(it.watch(7), /isn't available to you/);
    await assert.rejects(it.call("watch_add", github), /isn't available to this agent/);
    assert.deepEqual([await it.gh.log(), await it.watches()], [[], []]);
    mock.timers.reset();
  }
  const it = await setup(t);
  await it.interest("pr");
  await assert.rejects(it.call("watch_add", command), /can't be watched on this computer/);
  assert.deepEqual(await it.watches(), []);
});

test("a chat moved to a runtime whose shell isn't known rests its watches", posix, async (t) => {
  let now = "claude";
  const it = await setup(t, { runtimeNow: async () => now });
  await it.interest("pr");
  await it.watch(7);
  now = "hermes";
  await it.wait(MINUTE);
  assert.match((await it.watches())[0].notWatchingNow, /may run commands/);
  now = "claude";
  await it.wait(MINUTE);
  assert.equal((await it.watches())[0].notWatchingNow, undefined);
});

// ---------- scheduling and saving, with a made-up plugin ----------

/** `it.check(storage, slugs)`: what the plugin does each time. */
async function madeUp(t, more) {
  let it;
  it = await setup(t, {
    tools: () => ({
      whyNot: async () => it?.reason,
      pluginOf: () => "made.up",
      check: async (_pubkey, _provider, { slugs, storage, signal }) => {
        it.checks.push(slugs);
        const { said = [], over = [], failed = [], trouble, ...stored } = (await it.check?.(storage, slugs, signal)) ?? {};
        return { said, over, failed, trouble, storage: stored.storage ?? storage };
      },
      ...more,
    }),
  });
  it.checks = [];
  /** Adds a watch of the made-up source. */
  it.add = (id, config = { of: "kettle" }) =>
    it.call("watch_add", { id, interest: "pr", type: "source", provider: "made/up", config, channel: it.chat, enabled: true, expected_state: ABSENT });
  await it.interest("pr");
  await it.add("w");
  return it;
}

/** News as long as the plugin has not stored that it told it. */
const once = (text) => (storage, [slug]) => (storage.told === text ? {} : { said: [{ slug, text }], storage: { told: text } });

test("news is told once, wherever buzz-host was stopped", async (t) => {
  const it = await madeUp(t);
  it.check = once("The kettle boils.");
  // Before it was saved: as if it had not looked.
  const { rename } = fs;
  const full = mock.method(fs, "rename", async () => { throw new Error("ENOSPC"); });
  await it.wait(MINUTE).catch(() => {});
  full.mock.restore();
  assert.equal(fs.rename, rename);
  assert.deepEqual([it.checks.length, await it.wakes(), (await it.state()).sources.storage], [1, [], {}]);
  await it.restart({ killed: true });
  // After it was saved, before the runner's file was written.
  const mkdir = mock.method(fs, "mkdir", async () => { throw new Error("gone"); });
  await it.wait(MINUTE).catch(() => {});
  mkdir.mock.restore();
  assert.deepEqual([it.checks.length, await it.wakes(), (await it.state()).sources.storage], [2, [], { "made.up": { told: "The kettle boils." } }]);
  await it.restart({ killed: true });
  await it.wait(5_000);
  const [wake] = await it.wakes({ run: false });
  assert.match(wake.prompt, /The kettle boils\./);
  // After the file was written, before that was saved: the runner has it, runs it or ran it.
  const state = await it.state();
  state.wakes[wake.id].request = wake;
  for (const where of ["there", "taken", "done"]) {
    await fs.writeFile(path.join(it.dataDir, it.agent.pubkey, "attention.json"), JSON.stringify(state));
    if (where === "taken") for (const name of await fs.readdir(it.wakeDir)) if (name.includes(wake.id)) await fs.rename(path.join(it.wakeDir, name), path.join(it.wakeDir, `.${name}.1.x.claimed`));
    if (where === "done") {
      for (const name of await fs.readdir(it.wakeDir)) if (name.includes(wake.id)) await fs.rm(path.join(it.wakeDir, name));
      await fs.writeFile(path.join(it.wakeDir, "results", `${wake.id}.json`), JSON.stringify({ outcome: "ok" }));
    }
    await it.restart({ killed: true });
    await it.wait(5_000);
    const files = (await fs.readdir(it.wakeDir)).filter((name) => name.includes(wake.id));
    assert.equal(files.length, where === "done" ? 0 : 1, where);
  }
  await it.wait(5 * MINUTE);
  assert.deepEqual(await it.wakes(), []);
});

test("while GitHub is asked whose a pull request is, what was said is saved, and other agents' checks go on", async (t) => {
  let answer;
  const it = await madeUp(t, { ownPulls: () => new Promise((resolve) => (answer = resolve)) });
  await it.call("watch_add", { id: "x", interest: "pr", type: "source", provider: "attention/github-pr", config: { pr: pull(7) }, channel: it.chat, enabled: true, expected_state: ABSENT });
  const other = await addAgent(it.dataDir, it.owner);
  await it.attention.setEnabled(other.pubkey, true);
  const call = (name, args) => it.attention.callTool(other.pubkey, name, args, it.session);
  await call("interest_set", { id: "pr", instructions: "Get it merged.", expected_state: ABSENT });
  await call("watch_add", { id: "other", interest: "pr", type: "source", provider: "made/up", config: { of: "pot" }, enabled: true, expected_state: ABSENT });
  const text = `CI passed for ${pull(7)}.`;
  it.check = (storage, [slug]) => (slug === "watch/x" && !storage.told ? { said: [{ slug, text }], storage: { told: true } } : {});
  mock.timers.tick(MINUTE);
  await it.attention.tick();
  await until(() => answer);
  assert.equal((await it.state()).sources.watches["watch/x"].said, text, "saved before the question");
  await it.attention.pluginWatches.settled(other.pubkey);
  assert.deepEqual(it.checks.flat().sort(), ["watch/other", "watch/w", "watch/x"]);
  assert.deepEqual(await it.wakes(), []);
  answer(new Set([pull(7)]));
  await it.attention.pluginWatches.settled(it.agent.pubkey);
  assert.deepEqual((await it.wakes()).map(({ observed }) => observed[0].kind), [FIXED_TEXT]);
});

test("another source's words are never fixed text, even GitHub's", async (t) => {
  const it = await madeUp(t);
  await it.add("x", { pr: pull(7) });
  it.check = once(`CI passed for ${pull(7)}.`);
  await it.wait(MINUTE);
  const [wake] = await it.wakes();
  assert.match(wake.prompt, /CI passed for/);
  assert.equal(wake.observed[0].kind, 9);
});

test("news saved before buzz-host was off for long is told when it is back", async (t) => {
  const it = await madeUp(t);
  it.check = once("The kettle boils.");
  const mkdir = mock.method(fs, "mkdir", async () => { throw new Error("gone"); });
  await it.wait(MINUTE).catch(() => {});
  mkdir.mock.restore();
  await it.restart({ killed: true });
  await it.wait(7 * 60 * MINUTE);
  const [wake, ...more] = await it.wakes({ run: false });
  assert.match(wake.prompt, /The kettle boils\./);
  assert.equal(more.length, 0);
  // The runner took it: its turn isn't given up as lost at once.
  for (const name of await fs.readdir(it.wakeDir)) if (name.includes(wake.id)) await fs.rename(path.join(it.wakeDir, name), path.join(it.wakeDir, `.${name}.1.x.claimed`));
  await it.wait(5_000);
  assert.deepEqual(Object.keys((await it.state()).wakes), [wake.id]);
});

test("news that waits is told when the agent sets the same watch again meanwhile, not when it follows another thing", async (t) => {
  const it = await madeUp(t);
  await it.add("x", { of: "pot", revision: 1 });
  await it.add("y", { of: "pan", revision: 1 });
  it.check = (storage, slugs) => (storage.told ? {} : { said: slugs.map((slug) => ({ slug, text: `News of ${slug}.` })), storage: { told: true } });
  await it.wait(MINUTE);
  assert.match((await it.wakes({ run: false }))[0].prompt, /News of watch\/w\./);
  for (const [id, config] of [["x", { of: "pot", revision: 2 }], ["y", { of: "lid", revision: 2 }]]) {
    const { expected_state } = JSON.parse(await it.call("watch_show", { id }));
    await it.call("watch_update", { id, config, expected_state });
  }
  const told = [];
  for (let i = 0; i < 5; i += 1) {
    told.push(...(await it.wakes()));
    await it.wait(5_000);
  }
  assert.deepEqual(told.map(({ prompt }) => prompt.match(/News of (\S+)\./)[1]), ["watch/w", "watch/x"]);
});

test("news found while the owner switches Attention off waits until it is on again", async (t) => {
  const it = await madeUp(t);
  it.check = async (storage, slugs) => {
    await it.attention.setEnabled(it.agent.pubkey, false);
    return once("News.")(storage, slugs);
  };
  await it.wait(MINUTE);
  await it.wait(MINUTE);
  assert.deepEqual([it.checks.length, await it.wakes()], [1, []]);
  await it.attention.setEnabled(it.agent.pubkey, true);
  await it.wait(5_000);
  assert.equal((await it.wakes()).length, 1);
});

test("a watch another version of buzz-host saved rests, and says what to do", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await it.watch(7);
  const { sources, ...older } = await it.state();
  await fs.writeFile(path.join(it.dataDir, it.agent.pubkey, "attention.json"), JSON.stringify(older));
  await it.restart({ killed: true });
  await it.wait(MINUTE);
  assert.match((await it.watches())[0].notWatchingNow, /set it up again/);
  await it.watch(7);
  await it.wait(MINUTE);
  assert.equal((await it.watches())[0].notWatchingNow, undefined);
});

test("stopping buzz-host doesn't wait for a program a tool call waits for", posix, async (t) => {
  const it = await setup(t);
  await it.interest("pr");
  await fs.writeFile(path.join(it.dir, "gh"), `#!/bin/sh\n: > "${it.dir}/begun"\nexec sleep 30\n`, { mode: 0o755 });
  const call = it.watch(7).then(() => "set", (error) => error.message);
  while (!(await fs.access(path.join(it.dir, "begun")).then(() => true, () => false))) await new Promise((resolve) => setTimeout(resolve, 50));
  const began = performance.now();
  const stopped = it.attention.pluginWatches.stop();
  it.tools.stop();
  await stopped;
  assert.ok(performance.now() - began < 5_000);
  assert.notEqual(await call, "set");
});

test("news waits while its Interest has a turn or it is paused, and is told afterwards", async (t) => {
  const it = await madeUp(t);
  await it.add("x", { of: "pot" });
  it.check = (storage, slugs) => (storage.told ? {} : { said: slugs.map((slug) => ({ slug, text: `News of ${slug}.` })), storage: { told: true } });
  await it.wait(MINUTE);
  const [first, ...more] = await it.wakes({ run: false });
  assert.match(first.prompt, /News of watch\/w\./);
  assert.equal(more.length, 0);
  await it.wait(5 * MINUTE);
  assert.equal(it.checks.length, 1, "not looked after while it has a turn");
  const set = async (enabled) => {
    const { attention } = (await it.attention.view(it.agent.pubkey)).record;
    await it.attention.ownerChange(it.agent.pubkey, { watchEnabled: { "watch/x": { enabled, expected: attention["watch/x"] } } });
  };
  await set(false);
  await it.wakes();
  await it.wait(5_000);
  assert.deepEqual(await it.wakes(), []);
  await set(true);
  await it.restart();
  await it.wait(5_000);
  const [second] = await it.wakes();
  assert.match(second.prompt, /News of watch\/x\./);
});

test("a computer that slept looks once, and uses up no tries", async (t) => {
  const it = await madeUp(t);
  it.check = () => ({ trouble: { reason: "No network.", partly: false } });
  await it.wait(MINUTE);
  for (let day = 0; day < 5; day += 1) await it.wait(24 * 60 * MINUTE);
  assert.equal(it.checks.length, 6);
  assert.deepEqual(await it.wakes(), []);
  it.check = undefined;
  await it.wait(24 * 60 * MINUTE);
  assert.equal(it.checks.length, 7);
  assert.equal((await it.watches())[0].notWatchingNow, undefined);
});

test("one that failed for a day ends, and says so", async (t) => {
  const it = await madeUp(t);
  it.check = () => ({ trouble: { reason: "No network.", partly: false } });
  const wakes = [];
  for (let i = 0; i < 28 * 60; i += 5) {
    await it.wait(5 * MINUTE);
    wakes.push(...(await it.wakes()));
  }
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].prompt, /ended: No network\./);
  assert.deepEqual(await it.watches(), []);
  assert.equal(it.checks.length, 30);
});

test("a quiet watch is looked after less often, and news makes it quick again", async (t) => {
  const it = await madeUp(t);
  const during = async (minutes) => {
    const before = it.checks.length;
    for (let i = 0; i < minutes; i += 1) await it.wait(MINUTE);
    return it.checks.length - before;
  };
  assert.ok((await during(30)) >= 28);
  await during(150);
  assert.equal(await during(60), 12);
  it.check = (storage) => ({ storage: { n: (storage.n ?? 0) + 1 } });
  await during(5);
  it.check = undefined;
  assert.ok((await during(10)) >= 9);
});

test("setting up a watch ends a running check, whose news is found again", async (t) => {
  const it = await madeUp(t);
  let begun;
  const running = new Promise((resolve) => (begun = resolve));
  it.check = (storage, slugs, signal) => (begun(), new Promise((resolve) => signal.addEventListener("abort", () => resolve(once("News.")(storage, slugs)))));
  const waiting = it.wait(MINUTE);
  await running;
  const seen = await it.attention.pluginWatches.set(it.agent.pubkey, "made.up", it.session, async ({ storage }) => ({ result: "set", storage }));
  assert.equal(seen, "set");
  await waiting;
  assert.deepEqual(await it.wakes(), []);
  it.check = once("News.");
  await it.wait(MINUTE);
  assert.equal((await it.wakes()).length, 1);
});
