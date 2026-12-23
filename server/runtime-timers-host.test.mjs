import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RUNTIME_TIMERS_NOTICE, cleanTimer, createRuntimeTimersHost, createRuntimeTimersRpc } from "./runtime-timers-host.mjs";
import { RuntimeTimers, TIMERS_FILE } from "./runner/runtime-timers.mjs";
import { canAccessAgent } from "./auth.mjs";
import { isAllowedSandboxTool } from "./sandbox/mcp-bridge.mjs";

const AGENT = "a".repeat(64);

test("runtime timers on the host: the latest waiting list per agent, reduced to known fields", async () => {
  const host = createRuntimeTimersHost({ clock: () => 42 });
  assert.equal(host.handles(RUNTIME_TIMERS_NOTICE), true);
  assert.equal(host.handles("_acp_turn_done"), false);
  assert.deepEqual(host.list(AGENT), [], "nothing reported yet");
  const reply = await host.call(AGENT, RUNTIME_TIMERS_NOTICE, {
    timers: [
      { id: "f5d2d30d", kind: "cron", scopeKey: "chan", sessionId: "s1", channelId: "chan", prompt: "check CI", cron: "37 6 12 12 *", recurring: false, createdAt: 1, nextFireAt: 2, secret: "x" },
      { id: "wakeup", kind: "wakeup", scopeKey: "chan", sessionId: "s1", prompt: "p".repeat(5_000), createdAt: 1, nextFireAt: 3, lost: true },
      { id: "x", kind: "RemoteTrigger", scopeKey: "chan", sessionId: "s1" },
      null,
    ],
  });
  assert.deepEqual(reply, { ok: true, count: 2 });
  const [cron, wake] = host.list(AGENT);
  assert.equal(cron.tool, "CronCreate");
  assert.equal(cron.secret, undefined, "unknown fields dropped");
  assert.equal(wake.tool, "ScheduleWakeup");
  assert.equal(wake.prompt.length, 600, "capped");
  assert.equal(wake.lost, true);
  assert.equal(host.reportedAt(AGENT), 42);
  // A later report replaces the list.
  await host.call(AGENT, RUNTIME_TIMERS_NOTICE, { timers: [] });
  assert.deepEqual(host.list(AGENT), []);
  await assert.rejects(host.call("nope", RUNTIME_TIMERS_NOTICE, { timers: [] }), /Invalid agent pubkey/);
  assert.equal(cleanTimer({ kind: "cron" }), null);
});

test("runtime timers: a sandboxed agent's runner may report them through the MCP bridge", () => {
  assert.equal(isAllowedSandboxTool(RUNTIME_TIMERS_NOTICE), true);
});

// ---------- timers.list / timers.cancel ----------

const OWNER = "o".repeat(64);
const MINE = "b".repeat(64); // a guest's own agent
const admin = { authenticated: true, role: "admin" };
const guest = { authenticated: true, role: "guest", ownerPubkey: "g".repeat(64), tokenId: "tok_guest" };
const stranger = { authenticated: true, role: "guest", ownerPubkey: "s".repeat(64), tokenId: "tok_other" };
const quiet = { log() {}, warn() {} };
const timer = (id, extra = {}) => ({ id, kind: "cron", scopeKey: "chan", sessionId: "s1", channelId: "chan", prompt: `p-${id}`, cron: "*/5 * * * *", recurring: true, createdAt: 1, nextFireAt: 2, ...extra });

async function rpcSetup(t, { running = true, reply = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rt-rpc-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const metas = {
    [AGENT]: { pubkey: AGENT, name: "Owner's", owner: OWNER, activated: true },
    [MINE]: { pubkey: MINE, name: "Guest's", owner: guest.ownerPubkey, activated: true },
  };
  const host = createRuntimeTimersHost({ clock: () => 7 });
  const proxied = [];
  const rpc = createRuntimeTimersRpc({
    host,
    readMeta: async (pk) => { if (!metas[pk]) throw new Error("Agent not found on this host"); return metas[pk]; },
    listMetas: async () => Object.values(metas),
    canAccessAgent,
    ledgerDir: (pk) => path.join(root, pk),
    proxy: async (pk, request, notRunning) => { proxied.push({ pk, request }); return running ? (reply ?? { cancelled: true, live: true, timer: timer(request.id) }) : notRunning; },
    log: quiet,
  });
  return { root, host, rpc, proxied };
}

test("timers.list: the owner/admin sees every agent's timers, a guest only its own agents'", async (t) => {
  const { rpc, host } = await rpcSetup(t);
  await host.call(AGENT, RUNTIME_TIMERS_NOTICE, { timers: [timer("aaaa1111")] });
  await host.call(MINE, RUNTIME_TIMERS_NOTICE, { timers: [timer("bbbb2222", { kind: "wakeup", id: "wakeup", reason: "poll CI" })] });
  const one = await rpc["timers.list"]({}, { pubkey: AGENT }, admin);
  assert.equal(one.source, "runner");
  assert.equal(one.reportedAt, 7);
  assert.deepEqual(one.timers.map((x) => [x.id, x.tool, x.prompt, x.cron, x.recurring, x.channelId]), [["aaaa1111", "CronCreate", "p-aaaa1111", "*/5 * * * *", true, "chan"]]);
  const all = await rpc["timers.list"]({}, {}, admin);
  assert.deepEqual(all.agents.map((a) => [a.pubkey, a.name, a.timers.length]), [[AGENT, "Owner's", 1], [MINE, "Guest's", 1]]);
  // A guest: only its own agent, in both shapes.
  assert.deepEqual((await rpc["timers.list"]({}, {}, guest)).agents.map((a) => a.pubkey), [MINE]);
  assert.equal((await rpc["timers.list"]({}, { pubkey: MINE }, guest)).timers[0].reason, "poll CI");
  await assert.rejects(rpc["timers.list"]({}, { pubkey: AGENT }, guest), /Agent not found on this host/);
  await assert.rejects(rpc["timers.list"]({}, { pubkey: MINE }, stranger), /Agent not found on this host/);
  assert.deepEqual((await rpc["timers.list"]({}, {}, stranger)).agents, []);
  await assert.rejects(rpc["timers.list"]({}, { pubkey: "nope" }, admin), /Invalid agent pubkey/);
  await assert.rejects(rpc["timers.list"]({}, { pubkey: AGENT }, { authenticated: false }), /Agent not found/);
});

test("timers.list: an agent that hasn't reported since buzz-host started is read from its ledger, never written", async (t) => {
  const { rpc, root } = await rpcSetup(t);
  const agentDir = path.join(root, AGENT);
  await fs.mkdir(agentDir);
  const ledger = new RuntimeTimers({ agentDir, log: quiet });
  ledger.slot("chan", "s1", { key: "chan", channelId: "chan" }).timers.c1 = { id: "c1", kind: "cron", tool: "CronCreate", cron: "0 9 * * *", prompt: "standup", createdAt: Date.now(), nextFireAt: Date.now() + 3_600_000, recurring: true, expiresAt: Date.now() + 86_400_000 };
  ledger.changed();
  await ledger.flush();
  const before = await fs.readFile(path.join(agentDir, TIMERS_FILE), "utf8");
  const view = await rpc["timers.list"]({}, { pubkey: AGENT }, admin);
  assert.equal(view.source, "ledger");
  assert.deepEqual(view.timers.map((x) => [x.id, x.prompt, x.channelId]), [["c1", "standup", "chan"]]);
  assert.equal(await fs.readFile(path.join(agentDir, TIMERS_FILE), "utf8"), before);
  assert.deepEqual((await rpc["timers.list"]({}, { pubkey: MINE }, admin)).timers, [], "no ledger, no timers");
});

test("timers.cancel: the live runner cancels it (control op timer_cancel); same access rules; bad ids refused", async (t) => {
  const { rpc, host, proxied } = await rpcSetup(t);
  await host.call(MINE, RUNTIME_TIMERS_NOTICE, { timers: [timer("aaaa1111"), timer("bbbb2222")] });
  const result = await rpc["timers.cancel"]({}, { pubkey: MINE, scopeKey: "chan", sessionId: "s1", id: "aaaa1111" }, guest);
  assert.equal(result.cancelled, true);
  assert.equal(result.runner, "running");
  assert.equal(result.heldByClaude, true);
  assert.equal(result.timer.id, "aaaa1111");
  assert.deepEqual(proxied, [{ pk: MINE, request: { op: "timer_cancel", scopeKey: "chan", sessionId: "s1", id: "aaaa1111" } }]);
  assert.deepEqual(host.list(MINE).map((x) => x.id), ["bbbb2222"], "gone from the list at once");
  await assert.rejects(rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "x" }, guest), /Agent not found on this host/);
  await assert.rejects(rpc["timers.cancel"]({}, { pubkey: MINE, scopeKey: "chan", sessionId: "s1", id: "bbbb2222" }, stranger), /Agent not found on this host/);
  assert.equal(proxied.length, 1, "refused before reaching the runner");
  await assert.rejects(rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "a b", sessionId: "s1", id: "x" }, admin), /Invalid timer scope/);
  await assert.rejects(rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "../s", id: "x" }, admin), /Invalid timer session/);
  await assert.rejects(rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1" }, admin), /Invalid timer id/);
});

test("timers.cancel: not found, an old runner, and no runner (the ledger file is edited, with a tombstone)", async (t) => {
  const gone = await rpcSetup(t, { reply: { cancelled: false } });
  assert.deepEqual(await gone.rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "x" }, admin), { cancelled: false, runner: "running", heldByClaude: false, reason: "not_found" });
  const old = await rpcSetup(t, { reply: { error: "unknown op" } });
  await assert.rejects(old.rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "x" }, admin), /too old to cancel timers/);

  const stopped = await rpcSetup(t, { running: false });
  const agentDir = path.join(stopped.root, AGENT);
  await fs.mkdir(agentDir);
  const ledger = new RuntimeTimers({ agentDir, log: quiet });
  const now = Date.now();
  ledger.slot("chan", "s1", { key: "chan", channelId: "chan" }).timers.c1 = { id: "c1", kind: "cron", tool: "CronCreate", cron: "0 9 * * *", prompt: "standup", createdAt: now, nextFireAt: now + 3_600_000, recurring: true, expiresAt: now + 86_400_000 };
  ledger.changed();
  await ledger.flush();
  const result = await stopped.rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "c1" }, admin);
  assert.equal(result.cancelled, true);
  assert.equal(result.runner, "stopped");
  assert.equal(result.timer.prompt, "standup");
  const saved = JSON.parse(await fs.readFile(path.join(agentDir, TIMERS_FILE), "utf8"));
  assert.deepEqual(saved.scopes, {}, "out of the ledger");
  assert.deepEqual(saved.cancelled.map((tomb) => tomb.id), ["c1"], "a resumed Claude's restored job will be stopped");
  assert.equal((await stopped.rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "c1" }, admin)).reason, "not_found");
});

test("a stopped agent's one-shot that came due while Claude was off is still listed, and cancelling another timer keeps it", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "timers-off-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const ledger = new RuntimeTimers({ agentDir: root, log: quiet });
  const timer = (id, nextFireAt) => ({ id, kind: "cron", tool: "CronCreate", cron: "0 9 * * *", prompt: id, createdAt: now, nextFireAt, recurring: false });
  ledger.slot("chan", "s1", { key: "chan", channelId: "chan" }).timers = { late: timer("late", now - 3_600_000), next: timer("next", now + 3_600_000) };
  ledger.changed();
  await ledger.flush();
  const rpc = createRuntimeTimersRpc({
    host: createRuntimeTimersHost(),
    readMeta: async () => ({ pubkey: AGENT }),
    listMetas: async () => [],
    canAccessAgent: () => true,
    ledgerDir: () => root,
    proxy: async () => ({ notRunning: true }),
    offPeriods: async () => [[now - 7_200_000, null]],
  });
  const ids = async () => (await rpc["timers.list"]({}, { pubkey: AGENT }, admin)).timers.map((one) => one.id);
  assert.deepEqual(await ids(), ["late", "next"]);
  await rpc["timers.cancel"]({}, { pubkey: AGENT, scopeKey: "chan", sessionId: "s1", id: "next" }, admin);
  assert.deepEqual(await ids(), ["late"]);
});
