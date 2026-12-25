// TMPDIR=/tmp node --test server/runner/session/wake.test.mjs
// The wake directory is watched, with a slow read behind it: every wake file
// runs once, whenever it was written and whether or not the watch saw it.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { TAKEOVER_MAX_AGE_MS, WakeScanner } from "./wake.mjs";

async function until(check, what, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wake-"));
  const dir = path.join(root, "wake");
  if (options.mkdir !== false) await fs.mkdir(dir);
  const ran = [];
  const errors = [];
  const make = (extra) => {
    const scanner = new WakeScanner({
      wakeDir: dir,
      intervalMs: 60_000,
      unwatchedMs: 60_000,
      log: { error: (text) => errors.push(text) },
      runWake: async (request) => void ran.push(request.id),
      ...options.scanner,
      ...extra,
    });
    t.after(() => scanner.stop());
    return scanner;
  };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // As buzz-host writes them: a dot file, then a rename.
  const drop = async (id) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `.${id}.tmp`), JSON.stringify({ id, prompt: "go" }));
    await fs.rename(path.join(dir, `.${id}.tmp`), path.join(dir, `${id}.json`));
  };
  return { dir, ran, errors, make, drop };
}

/** A watch that reports only what the test tells it to. */
function quietWatch() {
  const watchers = [];
  const watch = (_dir, _options, onEvent) => {
    const watcher = Object.assign(new EventEmitter(), { onEvent, close() { this.closed = true; } });
    watchers.push(watcher);
    return watcher;
  };
  return { watch, watchers };
}

test("a wake file runs as it lands, long before the next read", async (t) => {
  const { ran, drop, make } = await setup(t);
  make().start();
  await pause(50);
  await drop("w1");
  await until(() => ran.length === 1, "the watch to see it");
  assert.deepEqual(ran, ["w1"]);
});

test("files written while the runner was down run at start", async (t) => {
  const { ran, drop, make } = await setup(t);
  await drop("w1");
  await drop("w2");
  make().start();
  await until(() => ran.length === 2, "the first read");
  assert.deepEqual(ran, ["w1", "w2"]);
});

test("a missing directory is made, so the first file in it is seen", async (t) => {
  const { ran, drop, make } = await setup(t, { mkdir: false });
  make().start();
  await drop("w1");
  await until(() => ran.length === 1, "the watch");
});

test("a file the watch missed runs at the next read, once", async (t) => {
  const { watch, watchers } = quietWatch();
  const { ran, drop, make } = await setup(t, { scanner: { watch, intervalMs: 30 } });
  make().start();
  await pause(10);
  await drop("w1");
  await until(() => ran.length === 1, "the slow read");
  watchers[0].onEvent("rename", "w1.json"); // and the event, late
  await pause(80);
  assert.deepEqual(ran, ["w1"]);
  assert.equal(watchers.length, 1);
});

test("a directory that can't be watched is read often, and watched again", async (t) => {
  const { watch, watchers } = quietWatch();
  let failures = 2;
  const { ran, errors, drop, make } = await setup(t, {
    scanner: {
      unwatchedMs: 20,
      watch: (...args) => {
        if (failures-- > 0) throw new Error("ENOSPC");
        return watch(...args);
      },
    },
  });
  make().start();
  await drop("w1");
  await until(() => ran.length === 1, "the read without a watch");
  await until(() => watchers.length === 1, "the watch to come back");
  assert.deepEqual(errors, ["wake watch: ENOSPC"], "said once");
});

test("a watch that fails later is replaced", async (t) => {
  const { watch, watchers } = quietWatch();
  const { make } = await setup(t, { scanner: { watch, intervalMs: 30 } });
  make().start();
  watchers[0].emit("error", new Error("gone"));
  assert.equal(watchers[0].closed, true);
  await until(() => watchers.length === 2, "a new watch");
});

test("a scan asked for mid-scan reads the directory again", async (t) => {
  const { dir, ran, drop, make } = await setup(t);
  const scanner = make();
  await drop("w1");
  let late = false;
  const read = scanner.readClaim.bind(scanner);
  scanner.readClaim = async (...args) => {
    if (!late) {
      late = true; // the directory has been read; this file isn't in that reading
      await drop("w2");
      void scanner.scanOnce();
    }
    return read(...args);
  };
  await scanner.scanOnce();
  await until(() => ran.length === 2, "both");
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith(".json")), []);
});

test("a burst while turns run: each once, none left behind", async (t) => {
  const { dir, ran, drop, make } = await setup(t, { scanner: { intervalMs: 15 } });
  const a = make();
  const b = make(); // another reader of the same directory, as orch's claim-back is
  a.start();
  b.start();
  const ids = Array.from({ length: 60 }, (_, i) => `w${i}`);
  await Promise.all(ids.map(async (id, i) => {
    await pause(i % 20);
    await drop(id);
  }));
  await until(() => ran.length >= ids.length, "all of them");
  await pause(60);
  assert.deepEqual([...ran].sort(), [...ids].sort());
  await Promise.all([a.stop(), b.stop()]);
  assert.deepEqual((await fs.readdir(dir)).filter((name) => !["results", "accepted"].includes(name)), []);
});

test("stop: nothing starts after it, and the file waits for the next start", async (t) => {
  const { dir, ran, drop, make } = await setup(t);
  const scanner = make();
  scanner.start();
  await scanner.stop();
  await drop("w1");
  await pause(60);
  assert.deepEqual(ran, []);
  assert.ok((await fs.readdir(dir)).includes("w1.json"));
  make().start();
  await until(() => ran.length === 1, "the next start");
});

// A runner that is killed mid-wake: a real process, so its pid is gone and nothing was tidied up.
async function killedRunner(dir, submit = null) {
  const code = `
    import { WakeScanner } from ${JSON.stringify(new URL("./wake.mjs", import.meta.url).href)};
    const scanner = new WakeScanner({ wakeDir: ${JSON.stringify(dir)}, runWake: () => new Promise(() => {}), log: { error() {}, warn() {} } });
    setInterval(() => {}, 1000);
    await scanner.scanOnce();
    ${submit ? `await scanner.submit(${JSON.stringify(submit)});` : ""}
    console.log("running");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
}
const claimedIn = async (dir) => (await fs.readdir(dir)).filter((name) => name.endsWith(".claimed"));
const resultOf = async (dir, id) => JSON.parse(await fs.readFile(path.join(dir, "results", `${id}.json`), "utf8"));

test("a wake running when the runner was killed runs once more after the start, and not a third time", async (t) => {
  const { dir, ran, drop, make } = await setup(t, { scanner: { log: { error() {}, warn() {} } } });
  await drop("att-1");
  await killedRunner(dir);
  assert.equal((await claimedIn(dir)).length, 1, "left behind");
  const second = make();
  await second.scanOnce();
  await until(() => ran.length === 1, "the second try");
  await second.scanOnce();
  await second.stop();
  assert.deepEqual(ran, ["att-1"]);
  assert.equal((await resultOf(dir, "att-1")).outcome, "ok");
  assert.deepEqual(await claimedIn(dir), []);
  // Nothing is left for a later start.
  const third = make();
  await third.scanOnce();
  await third.stop();
  assert.deepEqual(ran, ["att-1"]);

  // Killed on the first and on the second try: recorded as lost at once, so it can't crash the agent in a loop.
  await drop("att-2");
  await killedRunner(dir);
  await killedRunner(dir);
  const last = make();
  await last.scanOnce();
  await last.stop();
  assert.deepEqual(ran, ["att-1"]);
  assert.equal((await resultOf(dir, "att-2")).outcome, "lost");
  assert.deepEqual(await claimedIn(dir), []);
});

test("left-behind wakes that aren't run again: old ones, ended ones, delegated turns, and those of a live scanner", async (t) => {
  const { dir, ran, drop, make } = await setup(t, { scanner: { log: { error() {}, warn() {} } } });
  for (const id of ["old", "ended", "orch-task-1-1", "orch-done-task-2"]) await drop(id);
  await killedRunner(dir);
  const claims = await claimedIn(dir);
  const long = (Date.now() - TAKEOVER_MAX_AGE_MS - 60_000) / 1000;
  await fs.utimes(path.join(dir, claims.find((name) => name.startsWith(".old."))), long, long);
  await fs.mkdir(path.join(dir, "results"), { recursive: true });
  await fs.writeFile(path.join(dir, "results", "ended.json"), JSON.stringify({ id: "ended", outcome: "ok" }));
  const next = make();
  await next.scanOnce();
  await until(() => ran.length === 1, "the finished task's wake");
  await next.stop();
  assert.deepEqual(ran, ["orch-done-task-2"], "a finished task is reported; the delegated turn is the orchestrator's to handle");
  assert.equal((await resultOf(dir, "old")).outcome, "lost");
  assert.equal((await resultOf(dir, "ended")).outcome, "ok");
  await assert.rejects(resultOf(dir, "orch-task-1-1"), "the orchestrator says how its worker ended");
  assert.deepEqual(await claimedIn(dir), []);

  // Another scanner of this process still has it.
  let release;
  const holder = make({ runWake: () => new Promise((resolve) => { release = resolve; }) });
  await drop("held");
  await holder.scanOnce();
  await until(() => release, "the holder");
  const other = make();
  await other.scanOnce();
  await other.stop();
  release({ outcome: "ok" });
  await holder.stop();
  assert.deepEqual(ran, ["orch-done-task-2"]);
});

const CHAT = "11111111-1111-4111-8111-111111111111";

test("a wake handed over the control socket survives a crash too", async (t) => {
  const { dir, ran, make } = await setup(t, { scanner: { log: { error() {}, warn() {} } } });
  await killedRunner(dir, { id: "orch-done-task-7", channel: CHAT, prompt: "the task ended" });
  const next = make();
  await next.scanOnce();
  await until(() => ran.length === 1, "run after the start");
  await next.stop();
  assert.deepEqual(ran, ["orch-done-task-7"]);
  assert.deepEqual(await claimedIn(dir), []);
});

test("a wake refused at the usage limit waits, also over a restart, and runs once after it; repeats don't pile up", async (t) => {
  let now = 1_000_000;
  let limited = true;
  const seen = [];
  const { dir, make, drop } = await setup(t, { scanner: { log: { error() {}, warn() {} }, clock: () => now } });
  const runWake = async (request, { began }) => {
    seen.push([request.id, began === true]);
    return limited ? { outcome: "held", until: 2_000_000, began: request.id === "done-1" } : { outcome: "ok" };
  };
  const first = make({ runWake });
  for (const [id, prompt] of [["done-1", "task 1 ended"], ["done-2", "task 2 ended"], ["tick-1", "look around"], ["tick-2", "look around"]]) {
    await first.submit({ id, channel: CHAT, prompt });
  }
  await until(() => seen.length === 4, "each asked once");
  await first.stop();
  assert.equal((await resultOf(dir, "tick-1")).outcome, "cancelled", "the newer one stands for it");
  await assert.rejects(resultOf(dir, "done-1"), "not reported as done");
  assert.deepEqual(await claimedIn(dir), []);

  seen.length = 0;
  const second = make({ runWake });
  await second.scanOnce();
  await pause(50);
  assert.deepEqual(seen, [], "not before the reset");
  now = 2_000_001;
  limited = false;
  await second.scanOnce();
  await until(() => seen.length === 3, "after the reset");
  await second.scanOnce();
  await second.stop();
  assert.deepEqual(seen, [["done-1", true], ["done-2", false], ["tick-2", false]]);
  assert.equal((await resultOf(dir, "done-1")).outcome, "ok");
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.startsWith(".")), []);

  // /stop in the chat drops what waits there; elsewhere it stays.
  limited = true;
  const third = make({ runWake: async () => ({ outcome: "held", until: 9_000_000 }) });
  await third.submit({ id: "done-3", channel: CHAT, prompt: "task 3 ended" });
  await until(() => third.held.size === 1, "it waits");
  assert.equal(await third.dropHeld("22222222-2222-4222-8222-222222222222"), 0);
  assert.equal(await third.dropHeld(CHAT), 1);
  await third.stop();
  assert.equal((await resultOf(dir, "done-3")).outcome, "cancelled");
});

test("a wake cut short because the runner stops is left for the next one, and that is no crash", async (t) => {
  const { dir, make, ran } = await setup(t, { scanner: { log: { error() {}, warn() {} } } });
  for (let i = 0; i < 3; i++) {
    const scanner = make({ runWake: async () => ({ outcome: "error", restarted: true }) });
    if (!i) await scanner.submit({ id: "done-1", channel: CHAT, prompt: "ended" });
    else await scanner.scanOnce();
    await scanner.stop();
    assert.equal((await claimedIn(dir)).length, 1);
  }
  const last = make();
  await last.scanOnce();
  await last.stop();
  assert.deepEqual(ran, ["done-1"]);
});

test("a stopping runner starts nothing that waits behind the running turn: it stays for the next one, as not begun", async (t) => {
  const { dir, make } = await setup(t, { scanner: { log: { error() {}, warn() {} } } });
  let stopping = false;
  let end;
  const ran = [];
  const first = make({ isStopping: () => stopping, runWake: async (request) => { ran.push(request.id); await new Promise((resolve) => { end = resolve; }); return { outcome: "error", restarted: true }; } });
  for (const id of ["orch-done-a", "orch-done-b", "orch-done-c", "orch-task-1"]) await first.submit({ id, channel: CHAT, prompt: `${id} ended` });
  await until(() => end, "the first runs");
  stopping = true;
  end();
  await first.stop();
  assert.deepEqual(ran, ["orch-done-a"]);
  assert.equal((await claimedIn(dir)).length, 4);
  const seen = [];
  const second = make({ runWake: async (request, { began }) => { seen.push([request.prompt.match(/orch-done-./g), began === true]); return { outcome: "ok" }; } });
  await second.scanOnce();
  await until(() => seen.length === 2, "the next one does");
  await second.stop();
  assert.deepEqual(seen, [[["orch-done-a"], true], [["orch-done-b", "orch-done-c"], false]]);
  assert.deepEqual(await claimedIn(dir), []);
});

test("joined results whose turn crashes: tried one by one after it, and only the one that crashes again is given up and told", async (t) => {
  const lost = [];
  const { dir, make } = await setup(t, { scanner: { log: { error() {}, warn() {} }, onLost: (items) => { lost.push(...items); } } });
  for (let i = 0; i < 5; i++) await fs.writeFile(path.join(dir, `.held-orch-done-${i}.json`), JSON.stringify({ request: { id: `orch-done-${i}`, channel: CHAT, prompt: i === 2 ? "POISON" : `result ${i}` }, until: 0, firstAt: Date.now() + i }));
  const turns = [];
  for (let run = 0; run < 3; run++) {
    // Not stopped: a turn that never ends is the crash.
    const scanner = new WakeScanner({ wakeDir: dir, log: { error() {}, warn() {} }, onLost: (items) => { lost.push(...items); }, runWake: async ({ prompt }) => { turns.push(prompt); return prompt.includes("POISON") ? new Promise(() => {}) : { outcome: "ok" }; } });
    await scanner.scanOnce();
    await pause(80);
    for (const name of await claimedIn(dir)) await fs.rename(path.join(dir, name), path.join(dir, name.replace(`.json.${process.pid}.`, ".json.4194999.")));
  }
  assert.match(turns.shift(), /5 delegated tasks/);
  assert.deepEqual(turns, ["result 0", "result 1", "POISON", "result 3", "result 4"]);
  assert.deepEqual(lost.map(({ id, twice }) => [id, twice]), [["orch-done-2", true]]);
  for (const i of [0, 1, 3, 4]) assert.equal((await resultOf(dir, `orch-done-${i}`)).outcome, "ok");
  assert.equal((await resultOf(dir, "orch-done-2")).outcome, "lost");
  await make().stop();
});

test("many tasks that ended while a chat waited come back in a few turns, each with its own result", async (t) => {
  let now = 1_000_000;
  const { dir, make } = await setup(t, { scanner: { log: { error() {}, warn() {} }, clock: () => now } });
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const ran = [];
  let limited = true;
  let restarted = false;
  const runWake = async (request) => {
    if (limited) return { outcome: "held", until: 2_000_000 };
    if (restarted) return { outcome: "error", restarted: true };
    ran.push(request);
    return { outcome: "ok", turnId: `turn-${ran.length}` };
  };
  const first = make({ runWake });
  for (let i = 0; i < 60; i++) await first.submit({ id: `orch-done-${i}`, channel: CHAT, prompt: `task ${i} ended` });
  await first.submit({ id: "orch-done-other", channel: OTHER, prompt: "elsewhere" });
  await first.submit({ id: "watch-1", channel: CHAT, prompt: "a watch" });
  await until(() => first.held.size === 62, "all wait");
  // Cut short by a restart of the agent: none is lost.
  now = 2_000_001;
  limited = false;
  restarted = true;
  await first.scanOnce();
  await first.stop();
  assert.equal((await claimedIn(dir)).length, 62);
  restarted = false;
  const second = make({ runWake });
  await second.scanOnce();
  await until(() => ran.length === 5, "60 results in 3 turns, and two others");
  await second.stop();
  assert.equal(ran.length, 5);
  const joined = ran.filter((request) => request.channel === CHAT && request.id !== "watch-1");
  const seen = joined.flatMap((request) => [...request.prompt.matchAll(/^task (\d+) ended$/gm)].map((match) => Number(match[1])));
  assert.deepEqual([...seen].sort((a, b) => a - b), Array.from({ length: 60 }, (_, i) => i), "each once");
  assert.ok(ran.some((request) => request.prompt === "a watch") && ran.some((request) => request.prompt === "elsewhere"));
  for (let i = 0; i < 60; i++) assert.equal((await resultOf(dir, `orch-done-${i}`)).outcome, "ok");
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.startsWith(".")), []);
});
