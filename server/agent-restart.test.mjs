// Idle-safe agent restarts: the busy probe over real control sockets, and the
// restart loop against fake services.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createIdleRestarter, restartAgentsWhenIdle } from "./agent-restart.mjs";
import { agentBusy } from "./control.mjs";
import { EventQueue } from "./runner/intake/queue.mjs";
import { createControlHandler } from "./runner/session/control.mjs";

const PK = "a".repeat(64);
const PK2 = "b".repeat(64);

async function tmp(t) {
  // Short: Unix socket paths are limited to ~104 bytes.
  const dir = await fs.mkdtemp(path.join("/tmp", "bh-ar-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A worker control socket answering every request with `reply(request)`. */
async function worker(t, file, reply) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      const req = JSON.parse(buf.slice(0, i));
      const value = reply(req);
      if (value !== undefined) socket.write(`${JSON.stringify(value)}\n`);
    });
  });
  await new Promise((resolve) => server.listen(file, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

test("agentBusy: idle, busy on any worker, stopped, unsupported (old runner), unknown (no answer)", async (t) => {
  const run = await tmp(t);
  assert.deepEqual(await agentBusy(run, PK), { state: "stopped", turns: 0 });
  const d = path.join(run, `${PK.slice(0, 16)}.d`);
  let busyA = false;
  await worker(t, path.join(d, "1.sock"), (req) => (req.op === "busy" ? { busy: busyA, turns: busyA ? 1 : 0, wakes: 0 } : { error: "unknown op" }));
  await worker(t, path.join(d, "2.sock"), () => ({ busy: false, turns: 0, wakes: 0 }));
  assert.deepEqual(await agentBusy(run, PK), { state: "idle", turns: 0 });
  busyA = true;
  assert.deepEqual(await agentBusy(run, PK), { state: "busy", turns: 1 });

  const run2 = await tmp(t);
  await worker(t, path.join(run2, `${PK}.sock`), () => ({ error: "unknown op" }));
  assert.equal((await agentBusy(run2, PK)).state, "unsupported");

  const run3 = await tmp(t);
  await worker(t, path.join(run3, `${PK}.sock`), () => undefined); // never answers
  const hung = await agentBusy(run3, PK, { timeoutMs: 100 });
  assert.equal(hung.state, "unknown");
  assert.match(hung.error, /did not answer/);

  // A dead socket file (worker gone) counts as stopped.
  const run4 = await tmp(t);
  await fs.writeFile(path.join(run4, `${PK}.sock`), "");
  assert.equal((await agentBusy(run4, PK)).state, "stopped");
});

test("native control op busy: running, queued or batching turns and wakes all count", async () => {
  const keys = { pool: [], queue: [], wakes: 0 };
  const handler = createControlHandler({ pool: {}, busy: () => ({ keys: [...keys.pool, ...keys.queue], wakes: keys.wakes }) });
  assert.deepEqual(await handler({ op: "busy" }), { busy: false, turns: 0, wakes: 0 });
  keys.pool = ["c1"];
  keys.queue = ["c1", "c2"];
  assert.deepEqual(await handler({ op: "busy" }), { busy: true, turns: 2, wakes: 0 });
  keys.pool = [];
  keys.queue = [];
  keys.wakes = 1;
  assert.deepEqual(await handler({ op: "busy" }), { busy: true, turns: 0, wakes: 1 });
  // Without a busy provider it asks the pool.
  const poolOnly = createControlHandler({ pool: { busyKeys: () => ["x"] } });
  assert.deepEqual(await poolOnly({ op: "busy" }), { busy: true, turns: 1, wakes: 0 });

  // EventQueue.busyKeys: a batching (timer) or running scope is busy; an idle one isn't.
  const q = new EventQueue({ batchWindowMs: 10_000 });
  assert.deepEqual(q.busyKeys(), []);
  const st = q.state("k1");
  q.state("k2");
  st.pending.push({ id: "e" });
  assert.deepEqual(q.busyKeys(), ["k1"]);
  st.pending.length = 0;
  st.active = { route: "" };
  assert.deepEqual(q.busyKeys(), ["k1"]);
});

function fakeServices(states) {
  const restarts = [];
  return {
    restarts,
    async status(pk) {
      return states[pk] ?? "inactive";
    },
    async restart(pk) {
      if (states[pk] === "explode") throw new Error("boom");
      restarts.push(pk);
      states[pk] = "active";
    },
  };
}

test("restartAgentsWhenIdle: idle agents restart now, a busy one right after its turn, stopped ones are left alone", async () => {
  const states = { [PK]: "active", [PK2]: "active", ["c".repeat(64)]: "inactive" };
  const services = fakeServices(states);
  let clock = 0;
  const answers = { [PK]: ["busy", "busy", "idle"], [PK2]: ["idle"] };
  const probed = [];
  const rows = await restartAgentsWhenIdle({
    agents: [
      { pubkey: PK, name: "busy-one" },
      { pubkey: PK2, name: "idle-one" },
      { pubkey: "c".repeat(64), name: "stopped" },
    ],
    services,
    probe: async (pk) => {
      probed.push(pk);
      return { state: answers[pk].shift(), turns: 1 };
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 1000,
  });
  assert.deepEqual(services.restarts, [PK2, PK]);
  assert.deepEqual(rows.map((r) => [r.name, r.result, r.waitedMs]), [
    ["busy-one", "restarted", 2000],
    ["idle-one", "restarted", 0],
    ["stopped", "not-running", 0],
  ]);
  // The busy agent was never restarted while busy: its restart follows its idle probe.
  assert.deepEqual(probed, [PK, PK2, PK, PK]);
});

test("restartAgentsWhenIdle: an agent stopped while this waited for its turn stays stopped", async () => {
  const states = { [PK]: "active" };
  const services = fakeServices(states);
  const answers = ["busy", "stopped"];
  const rows = await restartAgentsWhenIdle({
    agents: [{ pubkey: PK, name: "one" }],
    services,
    probe: async () => ({ state: answers.shift(), turns: 1 }),
    sleep: async () => {
      states[PK] = "inactive"; // `buzz-host down`
    },
  });
  assert.deepEqual(services.restarts, []);
  assert.deepEqual(rows.map((r) => [r.name, r.result]), [["one", "not-running"]]);
});

test("restartAgentsWhenIdle: old runners are not restarted, a turn that never ends times out, failures are reported", async () => {
  const states = { [PK]: "active", [PK2]: "explode", ["d".repeat(64)]: "active" };
  // "explode": status reads explode (not running), so give it a running status for the first read.
  const services = fakeServices(states);
  services.status = async (pk) => (pk === PK2 ? "active" : states[pk]);
  services.restart = async (pk) => {
    if (pk === PK2) throw Object.assign(new Error("Command failed"), { stderr: "Job failed" });
    services.restarts.push(pk);
  };
  let clock = 0;
  const logs = [];
  const rows = await restartAgentsWhenIdle({
    agents: [
      { pubkey: PK, name: "old" },
      { pubkey: PK2, name: "broken" },
      { pubkey: "d".repeat(64), name: "forever" },
    ],
    services,
    probe: async (pk) => ({ state: pk === PK ? "unsupported" : pk === PK2 ? "idle" : "busy", turns: 1 }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 60_000,
    maxWaitMs: 180_000,
    log: (l) => logs.push(l),
  });
  assert.deepEqual(rows.map((r) => r.result), ["unsupported", "failed", "timeout"]);
  assert.equal(rows[1].error, "Job failed");
  assert.deepEqual(services.restarts, []);
  assert.ok(logs.some((l) => /buzz-host restart old/.test(l)));
  assert.ok(logs.some((l) => /forever: still busy after 3 min/.test(l)));
});

// ---------- createIdleRestarter (settings / instructions saves) ----------

/** Fake services + a scripted probe; `clock` advances only through `sleep`. */
function idleRig({ status = "active", states = [] } = {}) {
  const restarts = [];
  let clock = 0;
  const queue = [...states];
  let gate = null;
  const rig = {
    restarts,
    probes: 0,
    services: {
      status: async () => status,
      restart: async (pubkey) => {
        restarts.push(pubkey);
        if (gate) await gate;
      },
    },
    probe: async () => {
      rig.probes++;
      return { state: queue.length > 1 ? queue.shift() : (queue[0] ?? "idle") };
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    hold() {
      let open;
      gate = new Promise((r) => (open = r));
      return () => {
        gate = null;
        open();
      };
    },
  };
  return rig;
}

test("idle restarter: an idle or stopped agent restarts at once", async () => {
  for (const [status, states] of [["active", ["idle"]], ["inactive", []], ["active", ["unsupported"]], ["active", ["stopped"]]]) {
    const rig = idleRig({ status, states });
    const r = createIdleRestarter({ services: rig.services, probe: rig.probe, now: rig.now, sleep: rig.sleep });
    assert.equal(await r.request(PK), "now", `${status}/${states}`);
    assert.deepEqual(rig.restarts, [PK]);
  }
});

test("idle restarter: a busy agent restarts once its turn ends, and saves meanwhile share that restart", async () => {
  const rig = idleRig({ states: ["busy", "busy", "busy", "idle"] });
  const r = createIdleRestarter({ services: rig.services, probe: rig.probe, now: rig.now, sleep: rig.sleep, pollMs: 1000 });
  assert.equal(await r.request(PK), "when-idle");
  assert.equal(await r.request(PK), "when-idle", "a second save while waiting");
  assert.deepEqual(rig.restarts, [], "not mid-turn");
  await r.pending(PK);
  assert.deepEqual(rig.restarts, [PK], "one restart covers both saves");
  assert.equal(r.pending(PK), null);
});

test("idle restarter: a save during the restart itself gets one more", async () => {
  const rig = idleRig({ states: ["busy", "idle"] });
  const r = createIdleRestarter({ services: rig.services, probe: rig.probe, now: rig.now, sleep: rig.sleep, pollMs: 1000 });
  const open = rig.hold();
  assert.equal(await r.request(PK), "when-idle");
  while (!rig.restarts.length) await new Promise((r2) => setImmediate(r2));
  assert.equal(await r.request(PK), "when-idle"); // runtime.env may have been read already
  open();
  await r.pending(PK);
  assert.deepEqual(rig.restarts, [PK, PK]);
});

test("idle restarter: a save still applies when the runner never answers or never goes idle", async () => {
  const silent = idleRig({ states: ["unknown"] });
  const r1 = createIdleRestarter({ services: silent.services, probe: silent.probe, now: silent.now, sleep: silent.sleep, pollMs: 10_000, unknownGraceMs: 60_000 });
  assert.equal(await r1.request(PK), "when-idle");
  await r1.pending(PK);
  assert.deepEqual(silent.restarts, [PK]);
  assert.ok(silent.now() >= 60_000 && silent.now() < 120_000, `gave up after the grace: ${silent.now()}`);

  const stuck = idleRig({ states: ["busy"] });
  const r2 = createIdleRestarter({ services: stuck.services, probe: stuck.probe, now: stuck.now, sleep: stuck.sleep, pollMs: 60_000, maxWaitMs: 600_000 });
  assert.equal(await r2.request(PK), "when-idle");
  await r2.pending(PK);
  assert.deepEqual(stuck.restarts, [PK]);
  assert.ok(stuck.now() >= 600_000, "waited the maximum first");
});
