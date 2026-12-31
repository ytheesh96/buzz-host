// node --test server/orchestrator.test.mjs
// Covers Solo-chat worker orchestration: self-worker default and cross-agent
// delegation via operator wake files ($BUZZ_ACP_WAKE_DIR), chat-settings.json
// with per-chat noOrchestrate: true (MAX_DEPTH = 1), kind:9007 Solo chat,
// visible kind:9 prompt without double-trigger, _acp_turn_start/_acp_turn_done,
// relay reply capture + fallback query, concurrency cap + FIFO queue, steer
// queue, cancel + wake-file cleanup + control-socket routing, timeout,
// quota-banner refusal detection, restart persistence, guardrails, summary
// clipping, and spoofing protection.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOrchestrator, MAX_DEPTH, MAX_LIVE, ORCHESTRATOR_TOOLS, runtimeRefusal } from "./orchestrator.mjs";
import { serveControl } from "./runner/session/control.mjs";
import { SessionPool } from "./runner/session/pool.mjs";
import { FIXED_TEXT, OUTSIDE, recordTurnAuthor } from "./runner/session/chat-settings.mjs";
import { createMockDriver } from "./runner/drivers/mock/driver.mjs";

const OWNER = "1".repeat(64);
const OTHER = "2".repeat(64);
const CONDUCTOR = "a".repeat(64);
const GIRAFFE = "c".repeat(64);
const FOREIGN = "d".repeat(64);
const CHANNEL = "123e4567-e89b-42d3-a456-426614174000";
const ROOT = "f".repeat(64);
const CHAT = `${CHANNEL}_${ROOT}`;
const ORIGIN = "e".repeat(64);

function makeFakeRelay() {
  let seq = 1;
  const created = [];
  const posted = [];
  const messagesByChannel = new Map(); // channelId -> events[]
  const watches = new Map(); // channelId -> Set<fn>

  const nextId = () => (seq++).toString(16).padStart(64, "0");

  return {
    created,
    posted,
    messagesByChannel,
    deliver(channelId, authorPubkey, content, { id = nextId(), createdAt = Math.floor(Date.now() / 1000), tags = [] } = {}) {
      const ev = { id, pubkey: authorPubkey, created_at: createdAt, content, tags };
      let list = messagesByChannel.get(channelId);
      if (!list) messagesByChannel.set(channelId, (list = []));
      list.push(ev);
      for (const fn of watches.get(channelId) ?? []) fn(ev);
      return ev;
    },
    storeOnly(channelId, authorPubkey, content, { id = nextId(), createdAt = Math.floor(Date.now() / 1000), tags = [], kind } = {}) {
      const ev = { id, pubkey: authorPubkey, created_at: createdAt, content, tags, ...(kind !== undefined ? { kind } : {}) };
      let list = messagesByChannel.get(channelId);
      if (!list) messagesByChannel.set(channelId, (list = []));
      list.push(ev);
      return ev;
    },
    async createSoloChat(req) {
      const eventId = nextId();
      created.push({ ...req, eventId });
      return { channelId: req.channelId, eventId };
    },
    async postMessage(req) {
      const eventId = nextId();
      const createdAt = Math.floor(Date.now() / 1000);
      const tags = [["h", req.channelId], ...(req.mentionPubkey ? [["p", req.mentionPubkey]] : []), ...(req.extraTags ?? [])];
      const ev = { id: eventId, pubkey: req.pubkey, created_at: createdAt, content: req.content, tags };
      let list = messagesByChannel.get(req.channelId);
      if (!list) messagesByChannel.set(req.channelId, (list = []));
      list.push(ev);
      // Mirror a real relay echoing the posted event to active watches (e.g. on self-worker steer!).
      for (const fn of watches.get(req.channelId) ?? []) fn(ev);
      posted.push({ ...req, eventId, createdAt, tags });
      return { eventId, createdAt };
    },
    async getMessages({ channelId, authorPubkey, since, kinds = [9] }) {
      const list = messagesByChannel.get(channelId) ?? [];
      return list.filter(
        (e) =>
          kinds.includes(e.kind ?? 9) &&
          (!authorPubkey || e.pubkey === authorPubkey) &&
          (!Number.isFinite(since) || (e.created_at || 0) >= since),
      );
    },
    async watchChannel({ channelId, authorPubkey, onMessage: handle }) {
      const onMessage = (ev) => ev.pubkey === authorPubkey && handle(ev); // as the real one's filter
      let set = watches.get(channelId);
      if (!set) watches.set(channelId, (set = new Set()));
      set.add(onMessage);
      return () => {
        set.delete(onMessage);
        if (set.size === 0) watches.delete(channelId);
      };
    },
    async close() {
      watches.clear();
    },
  };
}

async function listWakes(dataDir, pubkey) {
  const dir = path.join(dataDir, pubkey, "wake");
  const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
  return Promise.all(
    files.map(async (f) => ({
      file: f,
      path: path.join(dir, f),
      data: JSON.parse(await fs.readFile(path.join(dir, f), "utf8")),
    })),
  );
}

async function setupHarness({ orchestrate = true, limits = {}, realCancel = false, sidebarWorkspaces = null, customRuntimes = undefined, customRuntimesFor = undefined, onChange = undefined } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-orch-solo-"));
  const dataDir = path.join(tmp, "agents");
  const stateDir = path.join(tmp, "orchestrator");
  const workDir = path.join(tmp, "work");
  await fs.mkdir(path.join(dataDir, CONDUCTOR), { recursive: true });
  await fs.mkdir(path.join(dataDir, GIRAFFE), { recursive: true });
  await fs.mkdir(path.join(dataDir, FOREIGN), { recursive: true });
  await fs.mkdir(workDir, { recursive: true });

  await fs.writeFile(
    path.join(dataDir, CONDUCTOR, "meta.json"),
    JSON.stringify({
      pubkey: CONDUCTOR,
      name: "Conductor",
      owner: OWNER,
      runtime: "claude",
      concurrency: 4,
      activated: true,
      orchestrate,
    }),
  );
  await fs.writeFile(
    path.join(dataDir, GIRAFFE, "meta.json"),
    JSON.stringify({
      pubkey: GIRAFFE,
      name: "Giraffe",
      owner: OWNER,
      runtime: "hermes",
      concurrency: 4,
      activated: true,
      orchestrate: false,
    }),
  );
  await fs.writeFile(
    path.join(dataDir, FOREIGN, "meta.json"),
    JSON.stringify({
      pubkey: FOREIGN,
      name: "Foreign",
      owner: OTHER,
      runtime: "claude",
      concurrency: 4,
      activated: true,
      orchestrate: false,
    }),
  );
  await fs.writeFile(
    path.join(dataDir, CONDUCTOR, "turn-authors.json"),
    JSON.stringify({
      [CHAT]: { author: OWNER, eventId: ORIGIN, at: Math.floor(Date.now() / 1000) },
      other_chat: { author: OTHER, eventId: "9".repeat(64), at: Math.floor(Date.now() / 1000) },
    }),
  );

  const relay = makeFakeRelay();
  const cancelled = [];
  const hermesEnsured = [];
  const orch = createOrchestrator({
    dataDir,
    stateDir,
    relay,
    sidebarWorkspaces,
    ensureHermes: async (profile) => {
      hermesEnsured.push(profile);
    },
    // Control sockets (wakes, and cancel with realCancel) live here, never in the real run dir.
    runDir: path.join(tmp, "run"),
    // realCancel: keep the default cancelWorker (proxyControl to the worker's control sockets under runDir).
    ...(realCancel
      ? {}
      : {
          cancelWorker: async (workerPk, chId) => {
            cancelled.push({ workerPk, chId });
            return { cancelled: true };
          },
        }),
    catalog: async (rt) => ({
      current: `${rt}-default`,
      models: [{ id: `${rt}-fast`, label: `${rt} Fast`, efforts: [{ id: "high", label: "High" }] }],
    }),
    ...(customRuntimes ? { customRuntimes } : {}),
    ...(customRuntimesFor ? { customRuntimesFor } : {}),
    limits,
    ...(onChange ? { onChange } : {}),
  });

  const call = async (name, args = {}, pubkey = CONDUCTOR) => JSON.parse(await orch.call(pubkey, name, args));
  const cleanup = async () => {
    await orch.close();
    await fs.rm(tmp, { recursive: true, force: true });
  };
  return { tmp, dataDir, stateDir, workDir, relay, cancelled, hermesEnsured, orch, call, cleanup };
}

test("self-worker default lifecycle: capabilities, delegate, chat-settings + noOrchestrate, wake file, wait, status, list", async () => {
  const h = await setupHarness();
  try {
    assert.equal(ORCHESTRATOR_TOOLS.length, 7);
    assert.equal(MAX_DEPTH, 1);
    assert.equal(MAX_LIVE, 6);

    const caps = await h.call("orch_capabilities");
    assert.equal(caps.mode, "solo");
    assert.equal(caps.defaultAgent.pubkey, CONDUCTOR);
    assert.equal(caps.defaultAgent.name, "Conductor");
    assert.equal(caps.defaultAgent.concurrency, 4);
    // Same-owner agents listed (self first), foreign-owner agent excluded.
    assert.deepEqual(
      caps.agents.map((a) => [a.name, a.self]),
      [
        ["Conductor", true],
        ["Giraffe", false],
      ],
    );
    assert.equal(caps.runtimes.length, 3);

    const task = await h.call("orch_delegate", {
      runtime: "hermes",
      model: "hermes-fast",
      effort: "high",
      prompt: "Summarize Nostr NIP-29",
      label: "nostr-facts",
      chat: CHAT,
      cwd: h.workDir,
    });
    assert.equal(task.mode, "solo");
    assert.equal(task.status, "starting");
    assert.equal(task.originEventId, ORIGIN);
    assert.equal(task.workerPubkey, CONDUCTOR);
    assert.equal(task.workerName, "Conductor");
    assert.ok(task.workerChannelId);
    assert.ok(task.promptEventId);
    assert.equal(task.link, `buzz://message?channel=${task.workerChannelId}&id=${task.promptEventId}`);
    assert.equal(h.hermesEnsured.length, 1);

    // Conductor's chat-settings.json was pre-populated with noOrchestrate: true for per-chat runtime dispatch.
    const cs = JSON.parse(await fs.readFile(path.join(h.dataDir, CONDUCTOR, "chat-settings.json"), "utf8"));
    assert.equal(cs[task.workerChannelId].runtime, "hermes");
    assert.equal(cs[task.workerChannelId].model, "hermes-fast");
    assert.equal(cs[task.workerChannelId].effort, "high");
    assert.equal(cs[task.workerChannelId].noOrchestrate, true);
    assert.deepEqual(cs[task.workerChannelId].workspace, [h.workDir]);
    assert.ok(cs[task.workerChannelId].expiresAt > Date.now());

    // Solo chat was created, visible prompt posted WITHOUT mentionPubkey (no double-trigger) and WITH buzz.orch.prompt tag.
    assert.equal(h.relay.created.length, 1);
    assert.equal(h.relay.created[0].name, "nostr-facts · Hermes");
    assert.equal(h.relay.created[0].ownerPubkey, OWNER);
    assert.equal(h.relay.posted.length, 1);
    assert.equal(h.relay.posted[0].mentionPubkey, undefined);
    // Brief + backlink to the owner's message in the parent chat (no parent history).
    assert.equal(
      h.relay.posted[0].content,
      `Summarize Nostr NIP-29\n\n↩ Delegated from: buzz://message?channel=${CHANNEL}&id=${ORIGIN}`,
    );
    assert.ok(h.relay.posted[0].tags.some((t) => t[0] === "t" && t[1] === "buzz.orch.prompt"));

    // Operator wake file was written atomically to Conductor's wake dir with exact Patch 0004 fields.
    const wakes = await listWakes(h.dataDir, CONDUCTOR);
    assert.equal(wakes.length, 1);
    assert.deepEqual(Object.keys(wakes[0].data).sort(), ["channel", "id", "prompt"]);
    assert.equal(wakes[0].data.channel, task.workerChannelId);
    assert.match(wakes[0].data.prompt, /<delegated-worker-task[\s\S]*Summarize Nostr NIP-29/);

    // Simulate turn start -> self-worker reply -> turn done.
    const waiting = h.call("orch_wait", { taskId: task.taskId, timeoutMs: 5000 });
    await h.call("_acp_turn_start", { channel: task.workerChannelId, runtime: "hermes", model: "hermes-fast" }, CONDUCTOR);
    const replyEv = h.relay.deliver(task.workerChannelId, CONDUCTOR, "NIP-29 defines relay-based groups.");
    await h.call(
      "_acp_turn_done",
      { channel: task.workerChannelId, runtime: "hermes", stopReason: "end_turn", finalText: "NIP-29 defines relay-based groups." },
      CONDUCTOR,
    );

    const waited = await waiting;
    assert.equal(waited.timedOut, false);
    assert.equal(waited.task.status, "completed");
    assert.equal(waited.task.result.text, "NIP-29 defines relay-based groups.");
    assert.equal(waited.task.replyEventId, replyEv.id);
    assert.equal(waited.task.link, `buzz://message?channel=${task.workerChannelId}&id=${replyEv.id}`);

    const st = await h.call("orch_status", { taskId: task.taskId });
    assert.ok(Array.isArray(st.task.transcript));
    assert.ok(st.task.transcript.some((e) => e.kind === "message" && e.text.includes("NIP-29")));

    const listed = await h.call("orch_list", { chat: CHAT });
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].taskId, task.taskId);
    assert.equal(listed.tasks[0].prompt, undefined);
  } finally {
    await h.cleanup();
  }
});

test("custom runtimes: listed in orch_capabilities, delegated locally on the owner's host agents, never across machines", async () => {
  const h = await setupHarness({ customRuntimes: () => [{ id: "custom:fake", title: "Fake CLI" }] });
  try {
    const caps = await h.call("orch_capabilities");
    assert.deepEqual(caps.runtimes.map((r) => r.id), ["claude", "hermes", "antigravity", "custom:fake"]);
    assert.equal(caps.runtimes.at(-1).title, "Fake CLI");
    const task = await h.call("orch_delegate", { runtime: "custom:fake", prompt: "Say hi", label: "custom", chat: CHAT, cwd: h.workDir });
    assert.equal(task.status, "starting");
    const settings = JSON.parse(await fs.readFile(path.join(h.dataDir, CONDUCTOR, "chat-settings.json"), "utf8"));
    assert.equal(settings[task.workerChannelId].runtime, "custom:fake");
    // The worker's Solo chat is named after the runtime's title.
    assert.match(JSON.stringify(await h.call("orch_status", { taskId: task.taskId })), /custom:fake/);
    await assert.rejects(() => h.call("orch_delegate", { runtime: "custom:nope", prompt: "x", chat: CHAT }), /no custom runtime "nope"|Unknown runtime/);
    await assert.rejects(() => h.call("orch_delegate", { runtime: "custom:fake", host: "m1", prompt: "x", chat: CHAT }), /can't be delegated to another machine/);
  } finally {
    await h.cleanup();
  }
});

test("custom runtimes: an agent the host says isn't the owner's own (e.g. given to a guest) neither sees nor delegates them", async () => {
  const h = await setupHarness({ customRuntimes: () => [{ id: "custom:fake", title: "Fake CLI" }], customRuntimesFor: async () => false });
  try {
    const caps = await h.call("orch_capabilities");
    assert.equal(caps.runtimes.some((r) => r.id.startsWith("custom:")), false);
    await assert.rejects(() => h.call("orch_delegate", { runtime: "custom:fake", prompt: "x", chat: CHAT, cwd: h.workDir }), /only the owner's own host agents/);
  } finally {
    await h.cleanup();
  }
});

test("cross-agent delegation by name, @name, or pubkey routes settings and wake file to target agent", async () => {
  const h = await setupHarness();
  try {
    const t1 = await h.call("orch_delegate", {
      runtime: "hermes",
      agent: "@giraffe",
      prompt: "Check repo",
      chat: CHAT,
      cwd: h.workDir,
    });
    assert.equal(t1.workerPubkey, GIRAFFE);
    assert.equal(t1.workerName, "Giraffe");

    const cs = JSON.parse(await fs.readFile(path.join(h.dataDir, GIRAFFE, "chat-settings.json"), "utf8"));
    assert.equal(cs[t1.workerChannelId].runtime, "hermes");
    assert.equal(cs[t1.workerChannelId].noOrchestrate, true);
    const wakes = await listWakes(h.dataDir, GIRAFFE);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].data.channel, t1.workerChannelId);

    // Unknown or foreign-owner agent is refused clearly.
    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", agent: "NoSuchAgent", prompt: "hi", chat: CHAT, cwd: h.workDir }),
      /Unknown target agent "NoSuchAgent"/,
    );
    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", agent: FOREIGN, prompt: "hi", chat: CHAT, cwd: h.workDir }),
      /not found, is not activated, or belongs to a different owner/,
    );

    // Complete Giraffe's turn.
    const waitP = h.call("orch_wait", { taskId: t1.taskId, timeoutMs: 5000 });
    h.relay.deliver(t1.workerChannelId, GIRAFFE, "Repo looks clean.");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    const res = await waitP;
    assert.equal(res.task.status, "completed");
    assert.equal(res.task.result.text, "Repo looks clean.");
  } finally {
    await h.cleanup();
  }
});

test("sleeping worker: unclaimed wake file is taken back and replaced by one mention; a claimed or started wake is left alone", async () => {
  const h = await setupHarness({ limits: { wakeNudgeMs: 40 } });
  try {
    // 1. Giraffe's pool is asleep: nobody claims the wake file.
    const t1 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "date -u", chat: CHAT, cwd: h.workDir });
    assert.equal((await listWakes(h.dataDir, GIRAFFE)).length, 1);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal((await listWakes(h.dataDir, GIRAFFE)).length, 0, "orch took the wake file back");
    const nudges = h.relay.posted.filter((m) => m.channelId === t1.workerChannelId && m.mentionPubkey === GIRAFFE);
    assert.equal(nudges.length, 1);
    assert.match(nudges[0].content, /^@Giraffe please do the task above\./);
    assert.match(nudges[0].content, /don't @mention anyone/);
    // The brief itself still carries no p-tag.
    assert.equal(h.relay.posted.find((m) => m.channelId === t1.workerChannelId).mentionPubkey, undefined);
    h.relay.deliver(t1.workerChannelId, GIRAFFE, "Tue Dec  1 04:00:00 UTC 2026");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    assert.equal((await h.call("orch_wait", { taskId: t1.taskId, timeoutMs: 2000 })).task.status, "completed");

    // 2. Giraffe is awake and claims (deletes) the wake file itself: no mention.
    const t2 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "again", chat: CHAT, cwd: h.workDir });
    for (const w of await listWakes(h.dataDir, GIRAFFE)) await fs.unlink(w.path);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.relay.posted.filter((m) => m.channelId === t2.workerChannelId && m.mentionPubkey).length, 0);
    await h.call("orch_cancel", { taskId: t2.taskId, chat: CHAT });

    // 3. Turn already started before the delay: no mention, wake file untouched by the nudge.
    const t3 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "third", chat: CHAT, cwd: h.workDir });
    await h.call("_acp_turn_start", { channel: t3.workerChannelId, runtime: "claude" }, GIRAFFE);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.relay.posted.filter((m) => m.channelId === t3.workerChannelId && m.mentionPubkey).length, 0);

    // 4. Self-delegation never nudges (this agent's own pool is awake).
    const t4 = await h.call("orch_delegate", { runtime: "claude", prompt: "self", chat: CHAT, cwd: h.workDir });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.relay.posted.filter((m) => m.channelId === t4.workerChannelId && m.mentionPubkey).length, 0);
    assert.equal((await listWakes(h.dataDir, CONDUCTOR)).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("socket wake: a worker runner that acks gets the task with its model and effort, no wake file, no mention", async () => {
  const h = await setupHarness({ limits: { wakeNudgeMs: 40 } });
  const net = await import("node:net");
  const sockDir = path.join(h.tmp, "run", `${GIRAFFE.slice(0, 16)}.d`);
  await fs.mkdir(sockDir, { recursive: true });
  const got = [];
  let reply = (request) => ({ accepted: true, id: request.request.id });
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      if (!buf.includes("\n")) return;
      const request = JSON.parse(buf.slice(0, buf.indexOf("\n")));
      got.push(request);
      socket.end(`${JSON.stringify(reply(request))}\n`);
    });
  });
  await new Promise((resolve) => server.listen(path.join(sockDir, "4242.sock"), resolve));
  try {
    const t1 = await h.call("orch_delegate", {
      runtime: "claude", agent: "Giraffe", prompt: "date -u", chat: CHAT, cwd: h.workDir, model: "claude-fast", effort: "high",
    });
    const wakes = got.filter((r) => r.op === "wake");
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].request.channel, t1.workerChannelId);
    assert.equal(wakes[0].request.model, "claude-fast");
    assert.equal(wakes[0].request.effort, "high");
    assert.match(wakes[0].request.prompt, /<delegated-worker-task/);
    assert.equal((await listWakes(h.dataDir, GIRAFFE)).length, 0, "no wake file");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.relay.posted.filter((m) => m.channelId === t1.workerChannelId && m.mentionPubkey).length, 0, "acked: no mention");

    // A follow-up carries what was asked for, not what the worker reported running on
    // (a failover or the owner's /model in the worker chat must not get pinned).
    await h.call("_acp_turn_start", { channel: t1.workerChannelId, runtime: "claude", model: "backup-model", effort: "low" }, GIRAFFE);
    await h.call("orch_steer", { taskId: t1.taskId, prompt: "step 2", chat: CHAT });
    h.relay.deliver(t1.workerChannelId, GIRAFFE, "answer 1");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    await new Promise((r) => setTimeout(r, 30));
    const followUp = got.filter((r) => r.op === "wake")[1];
    assert.match(followUp.request.prompt, /<delegated-worker-followup[\s\S]*step 2/);
    assert.equal(followUp.request.model, "claude-fast");
    assert.equal(followUp.request.effort, "high");
    await h.call("orch_cancel", { taskId: t1.taskId, chat: CHAT });

    // Nothing asked for: none sent, even after the worker reports one.
    const t0 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "plain", chat: CHAT, cwd: h.workDir });
    await h.call("_acp_turn_start", { channel: t0.workerChannelId, runtime: "claude", model: "seen-model", effort: "max" }, GIRAFFE);
    await h.call("orch_steer", { taskId: t0.taskId, prompt: "more", chat: CHAT });
    h.relay.deliver(t0.workerChannelId, GIRAFFE, "done");
    await h.call("_acp_turn_done", { channel: t0.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    await new Promise((r) => setTimeout(r, 30));
    const plain = got.filter((r) => r.op === "wake" && r.request.channel === t0.workerChannelId);
    assert.equal(plain.length, 2);
    for (const w of plain) assert.deepEqual([w.request.model, w.request.effort], [undefined, undefined]);
    await h.call("orch_cancel", { taskId: t0.taskId, chat: CHAT });

    // A runner from before the op: the wake file, and the mention fallback still applies.
    reply = () => ({ error: "unknown op" });
    const t2 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "again", chat: CHAT, cwd: h.workDir, model: "claude-fast" });
    const files = await listWakes(h.dataDir, GIRAFFE);
    assert.equal(files.length, 1);
    assert.equal(files[0].data.model, undefined, "old runners refuse unknown fields");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.relay.posted.filter((m) => m.channelId === t2.workerChannelId && m.mentionPubkey === GIRAFFE).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.cleanup();
  }
});

test("worker brief: optional context section, parent backlink in visible message + wake prompt, size cap, context hidden from list", async () => {
  const h = await setupHarness();
  try {
    const t = await h.call("orch_delegate", {
      runtime: "claude",
      agent: "Giraffe",
      prompt: "Review the migration plan.",
      context: "  Owner decided: keep Postgres 16; no downtime allowed.  ",
      label: "review",
      chat: CHAT,
      cwd: h.workDir,
    });
    assert.equal(t.context, "Owner decided: keep Postgres 16; no downtime allowed.");
    const backlink = `buzz://message?channel=${CHANNEL}&id=${ORIGIN}`;
    const expected =
      "Review the migration plan.\n\n**Context**\nOwner decided: keep Postgres 16; no downtime allowed." +
      `\n\n↩ Delegated from: ${backlink}`;
    assert.equal(h.relay.posted[0].content, expected);
    const wakes = await listWakes(h.dataDir, GIRAFFE);
    assert.equal(wakes.length, 1);
    assert.ok(wakes[0].data.prompt.endsWith(expected));
    assert.match(wakes[0].data.prompt, /brief below is self-contained/);
    // The worker's link still points at its own Solo chat prompt, not the parent.
    assert.equal(t.link, `buzz://message?channel=${t.workerChannelId}&id=${t.promptEventId}`);

    const listed = await h.call("orch_list", {});
    assert.equal(listed.tasks[0].context, undefined);

    await assert.rejects(
      () =>
        h.call("orch_delegate", {
          runtime: "claude",
          prompt: "x".repeat(40 * 1024),
          context: "y".repeat(30 * 1024),
          chat: CHAT,
          cwd: h.workDir,
        }),
      /prompt \+ context exceed 60 KiB limit/,
    );
  } finally {
    await h.cleanup();
  }
});

test("task origin: a reaction turn starts at the message it is on, a wake turn at none, a mixed turn is refused", async () => {
  const h = await setupHarness();
  const file = path.join(h.dataDir, CONDUCTOR, "turn-authors.json");
  const QUESTION = "5".repeat(64);
  const PICK = "6".repeat(64);
  const delegate = (label) => h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: `task ${label}`, label, chat: CHAT, cwd: h.workDir });
  const briefOf = (t) => h.relay.posted.find((p) => p.channelId === t.workerChannelId)?.content ?? "";
  try {
    // The owner's option pick on the agent's question: the line goes under the question, the backlink too.
    await recordTurnAuthor(file, CHAT, [{ id: PICK, pubkey: OWNER, kind: 7, tags: [["h", CHANNEL]], reactionTags: [["e", ROOT], ["e", QUESTION], ["choice", "a"]], choice: { optionId: "a", messageId: QUESTION, label: "A" } }], CONDUCTOR, Date.now(), OWNER);
    const picked = await delegate("picked");
    assert.equal(picked.originEventId, QUESTION);
    assert.match(briefOf(picked), new RegExp(`Delegated from: buzz://message\\?channel=${CHANNEL}&id=${QUESTION}$`));
    // A timer or result wake after it: still the owner's chat, but no origin message (the app uses createdAt).
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [] });
    const woke = await delegate("woke");
    assert.equal(woke.originEventId, "");
    assert.doesNotMatch(briefOf(woke), /Delegated from/);
    // A watch wake on the owner's reaction: as the pick.
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [{ id: PICK, pubkey: OWNER, kind: 7, target: QUESTION }] });
    assert.equal((await delegate("watched")).originEventId, QUESTION);
    // Another author with the owner (a batch, or a watch's catch-up): not owner-initiated.
    await recordTurnAuthor(file, CHAT, [{ id: ORIGIN, pubkey: OWNER, kind: 9 }, { id: PICK, pubkey: OTHER, kind: 7, tags: [["e", QUESTION]] }], CONDUCTOR, Date.now(), OWNER);
    await assert.rejects(() => delegate("mixed"), /only allowed in owner-initiated chats/);
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [{ id: ORIGIN, pubkey: OWNER, kind: 9 }, { id: PICK, pubkey: OTHER, kind: 9 }] });
    await assert.rejects(() => delegate("mixed-watch"), /only allowed in owner-initiated chats/);
    // ...and a wake after that keeps it refused.
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [] });
    await assert.rejects(() => delegate("mixed-then-timer"), /only allowed in owner-initiated chats/);
    // A plugin's wake without outside text: refused in its turn, allowed in the timer's after it.
    const plugin = (kind) => ({ observed: [{ id: PICK, pubkey: OUTSIDE, kind }] });
    await recordTurnAuthor(file, CHAT, [{ id: ORIGIN, pubkey: OWNER, kind: 9 }], CONDUCTOR, Date.now(), OWNER);
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, plugin(FIXED_TEXT));
    await assert.rejects(() => delegate("plugin"), /only allowed in owner-initiated chats/);
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [] });
    assert.equal((await delegate("plugin-then-timer")).originEventId, "");
    // One with outside text: refused in the timer's too.
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, plugin(9));
    await recordTurnAuthor(file, CHAT, [], CONDUCTOR, Date.now(), OWNER, { observed: [] });
    await assert.rejects(() => delegate("quoting-then-timer"), /only allowed in owner-initiated chats/);
  } finally {
    await h.cleanup();
  }
});

test("concurrency cap queues overflow FIFO, preserves target agent on promotion, and rejects beyond queue cap", async () => {
  const h = await setupHarness({ limits: { maxLive: 2, maxQueue: 2 } });
  try {
    const t1 = await h.call("orch_delegate", { runtime: "claude", prompt: "one", chat: CHAT, cwd: h.workDir });
    const t2 = await h.call("orch_delegate", { runtime: "hermes", prompt: "two", chat: CHAT, cwd: h.workDir });
    const t3 = await h.call("orch_delegate", { runtime: "hermes", agent: "Giraffe", prompt: "three", chat: CHAT, cwd: h.workDir });
    const t4 = await h.call("orch_delegate", { runtime: "antigravity", prompt: "four", chat: CHAT, cwd: h.workDir });
    assert.equal(t1.status, "starting");
    assert.equal(t2.status, "starting");
    assert.equal(t3.status, "queued");
    assert.equal(t3.workerPubkey, GIRAFFE);
    assert.equal(t4.status, "queued");
    assert.equal(h.relay.created.length, 2);

    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", prompt: "five", chat: CHAT, cwd: h.workDir }),
      /Worker queue is full/,
    );

    // Finish t1 -> t3 promotes and opens its Solo chat on Giraffe!
    h.relay.deliver(t1.workerChannelId, CONDUCTOR, "done-1");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    // The signal is answered before t1 is settled and saved; only then t3 starts, and its wake file comes last.
    const deadline = Date.now() + 10_000;
    while (!(await listWakes(h.dataDir, GIRAFFE)).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));

    const t3Status = await h.call("orch_status", { taskId: t3.taskId });
    assert.equal(t3Status.task.status, "starting");
    assert.equal(t3Status.task.workerPubkey, GIRAFFE);
    assert.ok(t3Status.task.workerChannelId);
    assert.equal(h.relay.created.length, 3);
    assert.equal((await listWakes(h.dataDir, GIRAFFE)).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("orch_steer queues follow-up, posts visible message + second wake file, and ignores prompt echo on self-worker", async () => {
  const h = await setupHarness();
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "step 1", chat: CHAT, cwd: h.workDir });
    const steered = await h.call("orch_steer", { taskId: t.taskId, prompt: "step 2", chat: CHAT });
    assert.equal(steered.steerQueued, 1);

    // Complete turn 1 -> orchestrator posts step 2 + writes wake #2 in the SAME workerChannelId!
    h.relay.deliver(t.workerChannelId, CONDUCTOR, "answer 1");
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    for (const end = Date.now() + 5_000; (await listWakes(h.dataDir, CONDUCTOR)).length < 2 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));

    assert.equal(h.relay.posted.length, 2);
    assert.equal(h.relay.posted[1].channelId, t.workerChannelId);
    assert.equal(h.relay.posted[1].content, "step 2");
    const wakes = await listWakes(h.dataDir, CONDUCTOR);
    assert.equal(wakes.length, 2);
    assert.match(wakes[1].data.prompt, /<delegated-worker-followup[\s\S]*step 2/);

    // Complete turn 2 -> result contains ONLY the worker's two answers, never the echoed prompt!
    const waitP = h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    h.relay.deliver(t.workerChannelId, CONDUCTOR, "answer 2");
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);

    const res = await waitP;
    assert.equal(res.task.status, "completed");
    assert.equal(res.task.result.text, "answer 1\n\nanswer 2");
  } finally {
    await h.cleanup();
  }
});

/** The relay refuses the next `times` sends of `name` for its rate limit. Returns every try's content or name. */
function refuse(relay, name, times) {
  const real = relay[name];
  const tries = [];
  relay[name] = async (req) => {
    tries.push(req.content ?? req.name);
    if (times-- > 0) throw new Error("rate-limited: quota exceeded; retry in 20ms");
    return real(req);
  };
  return tries;
}
const until = async (check) => {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(await check());
};

test("a relay that refuses twice: chat, first prompt, follow-ups and mention all get there, once each", async () => {
  const h = await setupHarness({ limits: { postRetryMs: 5, wakeNudgeMs: 40 } });
  try {
    const chats = refuse(h.relay, "createSoloChat", 2);
    const first = refuse(h.relay, "postMessage", 2);
    const t = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "step 1", chat: CHAT, cwd: h.workDir });
    assert.equal(chats.length, 3);
    assert.equal(first.length, 3);
    assert.equal(h.relay.created.length, 1);
    assert.equal(h.relay.posted.length, 1);

    refuse(h.relay, "postMessage", 2);
    await until(() => h.relay.posted.length === 2);
    assert.equal(h.relay.posted[1].mentionPubkey, GIRAFFE, "its pool is asleep: mentioned");

    await h.call("orch_steer", { taskId: t.taskId, prompt: "step 2", chat: CHAT });
    await h.call("orch_steer", { taskId: t.taskId, prompt: "step 3", chat: CHAT });
    for (const [answer, next] of [["answer 1", "step 2"], ["answer 2", "step 3"]]) {
      refuse(h.relay, "postMessage", 2);
      h.relay.deliver(t.workerChannelId, GIRAFFE, answer);
      await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
      await until(() => h.relay.posted.at(-2).content === next && h.relay.posted.at(-1).mentionPubkey);
      assert.equal(h.relay.posted.filter((m) => m.content === next).length, 1);
    }
    h.relay.deliver(t.workerChannelId, GIRAFFE, "answer 3");
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    const res = await h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    assert.equal(res.task.status, "completed");
    assert.equal(res.task.result.text, "answer 1\n\nanswer 2\n\nanswer 3");
  } finally {
    await h.cleanup();
  }
});

test("another turn that ends while a refused follow-up waits doesn't end the task", async () => {
  const h = await setupHarness({ limits: { postRetryMs: 100 } });
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "step 1", chat: CHAT, cwd: h.workDir });
    await h.call("orch_steer", { taskId: t.taskId, prompt: "step 2", chat: CHAT });
    const tries = refuse(h.relay, "postMessage", 1);
    const turnDone = () => h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    h.relay.deliver(t.workerChannelId, CONDUCTOR, "answer 1");
    const first = turnDone();
    await until(() => tries.length === 1);
    await turnDone();
    await first;
    await until(async () => (await listWakes(h.dataDir, CONDUCTOR)).length === 2);
    assert.equal((await h.call("orch_status", { taskId: t.taskId })).task.status, "starting");
    assert.deepEqual(tries, ["step 2", "step 2"]);
  } finally {
    await h.cleanup();
  }
});

test("a relay that keeps refusing: the task fails after a few tries and names the follow-ups not delivered", async () => {
  const h = await setupHarness({ limits: { postRetryMs: 5 } });
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "step 1", chat: CHAT, cwd: h.workDir });
    await h.call("orch_steer", { taskId: t.taskId, prompt: "step 2", chat: CHAT });
    await h.call("orch_steer", { taskId: t.taskId, prompt: "step 3", chat: CHAT });
    const tries = refuse(h.relay, "postMessage", Infinity);
    h.relay.deliver(t.workerChannelId, CONDUCTOR, "answer 1");
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    const { task } = await h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    assert.equal(task.status, "failed");
    assert.match(task.error, /rate-limited.*Not delivered: "step 2", "step 3"$/);
    assert.equal(task.result.text, "answer 1");
    assert.deepEqual(tries, Array(5).fill("step 2"));
  } finally {
    await h.cleanup();
  }
});

test("a post the relay may have kept (no answer in time) is not sent again", async () => {
  const h = await setupHarness({ limits: { postRetryMs: 5 } });
  try {
    let tries = 0;
    h.relay.postMessage = async () => {
      tries++;
      throw new Error("Timed out waiting for relay OK");
    };
    await assert.rejects(h.call("orch_delegate", { runtime: "claude", prompt: "step 1", chat: CHAT, cwd: h.workDir }), /Timed out/);
    assert.equal(tries, 1);
  } finally {
    await h.cleanup();
  }
});

test("cancelling a task while its first prompt waits for the relay: nothing is posted, no worker is woken", async () => {
  const h = await setupHarness({ limits: { postRetryMs: 100, cancelGraceMs: 2_000 } });
  try {
    const tries = refuse(h.relay, "postMessage", 1);
    const started = h.call("orch_delegate", { runtime: "claude", prompt: "step 1", chat: CHAT, cwd: h.workDir });
    await until(() => tries.length === 1);
    const [task] = (await h.call("orch_list", { chat: CHAT })).tasks;
    assert.equal((await h.call("orch_cancel", { taskId: task.taskId, chat: CHAT })).status, "cancelled");
    await started;
    assert.equal(tries.length, 1);
    assert.equal((await listWakes(h.dataDir, CONDUCTOR)).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("orch_cancel unlinks unclaimed wake file, routes cancel to worker control socket, and settles cleanly", async () => {
  const h = await setupHarness({ limits: { cancelGraceMs: 80 } });
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "long", chat: CHAT, cwd: h.workDir });
    assert.equal((await listWakes(h.dataDir, CONDUCTOR)).length, 1);
    const cancelledTask = await h.call("orch_cancel", { taskId: t.taskId, chat: CHAT });
    assert.equal(cancelledTask.status, "cancelled");
    assert.equal(h.cancelled.length, 1);
    assert.deepEqual(h.cancelled[0], { workerPk: CONDUCTOR, chId: t.workerChannelId });
    assert.equal((await listWakes(h.dataDir, CONDUCTOR)).length, 0, "unclaimed wake file removed on cancel");
  } finally {
    await h.cleanup();
  }
});

// 2026-12-08: cancelling one task ended the same worker's other tasks in the
// same second (the native runner read the cancel's `all` as agent-wide).
test("orch_cancel of one task leaves the same worker's other task running (real native control socket)", async () => {
  const h = await setupHarness({ limits: { cancelGraceMs: 80 }, realCancel: true });
  const pool = new SessionPool({
    maxConcurrent: 4,
    driverFactory: async () => createMockDriver({ script: [{ delayMs: 600 }] }),
    promptBuilder: async (b) => b.prompt,
  });
  const control = await serveControl({ pool, controlDir: path.join(h.tmp, "run", `${GIRAFFE.slice(0, 16)}.d`) });
  try {
    const t1 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "one", chat: CHAT, cwd: h.workDir });
    const t2 = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "two", chat: CHAT, cwd: h.workDir });
    assert.notEqual(t1.workerChannelId, t2.workerChannelId);
    const turns = {};
    for (const t of [t1, t2]) {
      const ch = t.workerChannelId;
      await h.call("_acp_turn_start", { channel: ch, runtime: "claude" }, GIRAFFE);
      turns[ch] = pool.runTurn({ kind: "channel", channelId: ch, key: ch }, { prompt: "go" });
    }
    for (let i = 0; i < 200 && [t1, t2].some((t) => pool.getState(t.workerChannelId).state !== "active"); i++) await new Promise((r) => setTimeout(r, 5));

    assert.equal((await h.call("orch_cancel", { taskId: t1.taskId, chat: CHAT })).status, "cancelled");
    assert.equal((await turns[t1.workerChannelId]).stopReason, "cancelled");
    assert.equal(pool.getState(t2.workerChannelId).state, "active", "the other task's turn keeps running");
    assert.equal((await h.call("orch_status", { taskId: t2.taskId })).task.status, "running");
    assert.notEqual((await turns[t2.workerChannelId]).stopReason, "cancelled", "the other task's turn was never interrupted");
  } finally {
    await control.close();
    await pool.close();
    await h.cleanup();
  }
});

test("retry starts a finished task again with the same brief, worker and chat; live or unknown tasks are refused", async () => {
  const h = await setupHarness({ limits: { cancelGraceMs: 80 } });
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "long", context: "ctx", label: "Fix it", chat: CHAT, cwd: h.workDir });
    await assert.rejects(h.orch.retry({ pubkey: CONDUCTOR, taskId: t.taskId }), /still running/);
    await h.call("orch_cancel", { taskId: t.taskId, chat: CHAT });
    const { task } = await h.orch.retry({ pubkey: CONDUCTOR, taskId: t.taskId });
    assert.notEqual(task.taskId, t.taskId);
    assert.equal(task.label, "Fix it");
    assert.equal(task.prompt, "long");
    assert.equal(task.context, "ctx");
    assert.equal(task.workerPubkey, t.workerPubkey);
    assert.equal(task.runtime, "claude");
    assert.equal(task.chat, t.chat);
    assert.equal(task.workspace, t.workspace);
    await assert.rejects(h.orch.retry({ pubkey: CONDUCTOR, taskId: "task-nope" }), /Unknown taskId/);
  } finally {
    await h.cleanup();
  }
});

test("per-task timeout unlinks unclaimed wake file, sends cancel to worker, and marks task timed_out", async () => {
  const h = await setupHarness({ limits: { minTimeoutMs: 50, cancelGraceMs: 50 } });
  try {
    const t = await h.call("orch_delegate", {
      runtime: "claude",
      prompt: "hang",
      timeoutMs: 60,
      chat: CHAT,
      cwd: h.workDir,
    });
    const waited = await h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.task.status, "timed_out");
    assert.match(waited.task.error, /timed out/i);
    assert.equal(h.cancelled.length, 1);
    assert.equal((await listWakes(h.dataDir, CONDUCTOR)).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("quota-banner reply and auth errors mark task failed (and auth error blacklists runtime)", async () => {
  const h = await setupHarness();
  try {
    assert.ok(runtimeRefusal("⚠ Individual quota reached. Resets in 48m."));
    assert.equal(runtimeRefusal("Normal answer"), "");

    // Quota banner -> failed (not completed), runtime not auth-blacklisted.
    const t1 = await h.call("orch_delegate", { runtime: "antigravity", prompt: "hi", chat: CHAT, cwd: h.workDir });
    const w1 = h.call("orch_wait", { taskId: t1.taskId, timeoutMs: 5000 });
    h.relay.deliver(t1.workerChannelId, CONDUCTOR, "⚠ Individual quota reached. Resets in 48m.");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    const r1 = await w1;
    assert.equal(r1.task.status, "failed");
    assert.match(r1.task.error, /Individual quota reached/);

    // Auth error from the runner -> failed + the runtime marked unavailable in capabilities.
    const t2 = await h.call("orch_delegate", { runtime: "hermes", prompt: "hi", chat: CHAT, cwd: h.workDir });
    const w2 = h.call("orch_wait", { taskId: t2.taskId, timeoutMs: 5000 });
    await h.call(
      "_acp_turn_done",
      { channel: t2.workerChannelId, error: "Authentication required", errorCode: -32000 },
      CONDUCTOR,
    );
    const r2 = await w2;
    assert.equal(r2.task.status, "failed");
    const caps = await h.call("orch_capabilities");
    const hermes = caps.runtimes.find((r) => r.id === "hermes");
    assert.equal(hermes.available, false);
    assert.match(hermes.reason, /Authentication required/);
  } finally {
    await h.cleanup();
  }
});

test("relay getMessages fallback captures self-worker reply and ignores Conductor's own prompt event", async () => {
  const h = await setupHarness();
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "hello prompt", chat: CHAT, cwd: h.workDir });
    const waitP = h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    // Store reply in relay WITHOUT firing watchChannel callback.
    const ev = h.relay.storeOnly(t.workerChannelId, CONDUCTOR, "fetched-via-query");
    await h.call(
      "_acp_turn_done",
      { channel: t.workerChannelId, stopReason: "end_turn", fallbackPosted: true },
      CONDUCTOR,
    );
    const res = await waitP;
    assert.equal(res.task.status, "completed");
    assert.equal(res.task.result.text, "fetched-via-query");
    assert.equal(res.task.replyEventId, ev.id);
  } finally {
    await h.cleanup();
  }
});

test("guardrails: opt-in, owner-initiated chat, per-chat MAX_DEPTH=1 even after owner steer, and spoofed turn-done ignored", async () => {
  // Orchestrator off is refused.
  const hOff = await setupHarness({ orchestrate: false });
  try {
    await assert.rejects(
      () => hOff.call("orch_capabilities"),
      /Orchestration is off/,
    );
  } finally {
    await hOff.cleanup();
  }

  const h = await setupHarness();
  try {
    // Non-owner chat is refused.
    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", prompt: "hi", chat: "other_chat", cwd: h.workDir }),
      /owner-initiated chats/,
    );

    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "hi", chat: CHAT, cwd: h.workDir });

    // Even if the owner later posts in the worker Solo chat (recording OWNER in turn-authors.json),
    // calling orch_delegate from inside that worker Solo chat MUST be refused (MAX_DEPTH = 1).
    const authors = JSON.parse(await fs.readFile(path.join(h.dataDir, CONDUCTOR, "turn-authors.json"), "utf8"));
    authors[t.workerChannelId] = { author: OWNER, eventId: ORIGIN, at: Math.floor(Date.now() / 1000) };
    await fs.writeFile(path.join(h.dataDir, CONDUCTOR, "turn-authors.json"), JSON.stringify(authors));

    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", prompt: "recurse!", chat: t.workerChannelId, cwd: h.workDir }),
      /MAX_DEPTH = 1/,
    );

    // Spoofed _acp_turn_done from another pubkey is ignored.
    const spoofed = await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, OTHER);
    assert.equal(spoofed.ok, false);
    const st = await h.call("orch_status", { taskId: t.taskId });
    assert.equal(st.task.status, "starting");

    // Finish task so it leaves soloByChannel, then verify chat-settings.json noOrchestrate STILL blocks recursion!
    h.relay.deliver(t.workerChannelId, CONDUCTOR, "done");
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    await h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });
    await assert.rejects(
      () => h.call("orch_delegate", { runtime: "claude", prompt: "recurse after finish!", chat: t.workerChannelId, cwd: h.workDir }),
      /MAX_DEPTH = 1/,
    );
  } finally {
    await h.cleanup();
  }
});

test("persistence across restart: a running worker's task goes on, others are interrupted, completed ones stay", async () => {
  const h = await setupHarness();
  try {
    const t1 = await h.call("orch_delegate", { runtime: "claude", prompt: "finish me", chat: CHAT, cwd: h.workDir });
    h.relay.deliver(t1.workerChannelId, CONDUCTOR, "finished-ok");
    await h.call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    await h.call("orch_wait", { taskId: t1.taskId, timeoutMs: 5000 });

    const t2 = await h.call("orch_delegate", { runtime: "claude", prompt: "leave running", chat: CHAT, cwd: h.workDir });
    const t3 = await h.call("orch_delegate", { runtime: "hermes", agent: "Giraffe", prompt: "also running", chat: CHAT, cwd: h.workDir, wakeOnDone: true });
    await h.orch.close();
    // t3 never got as far as waking its worker, so nothing says it is running.
    const file = path.join(h.stateDir, `${CONDUCTOR}.json`);
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    delete saved.tasks.find((t) => t.taskId === t3.taskId).wakeId;
    await fs.writeFile(file, JSON.stringify(saved));

    // Re-open orchestrator pointing at same stateDir.
    const orch2 = createOrchestrator({
      dataDir: h.dataDir,
      stateDir: h.stateDir,
      relay: makeFakeRelay(),
    });
    try {
      const view = await orch2.tasks({ pubkey: CONDUCTOR });
      const byId = new Map(view.tasks.map((t) => [t.taskId, t]));
      assert.equal(byId.get(t1.taskId).status, "completed");
      assert.equal(byId.get(t2.taskId).status, "starting");
      assert.equal(byId.get(t3.taskId).status, "interrupted");
      for (let i = 0; i < 100 && !(await listWakes(h.dataDir, CONDUCTOR)).some((w) => w.data.id === `orch-done-${t3.taskId}`); i++) await new Promise((r) => setTimeout(r, 10));
      const wake = (await listWakes(h.dataDir, CONDUCTOR)).find((w) => w.data.id === `orch-done-${t3.taskId}`);
      assert.match(wake.data.prompt, /interrupted[\s\S]*may still be running/);
      assert.ok((await listWakes(h.dataDir, CONDUCTOR)).some((w) => w.data.id.startsWith(`orch-${t2.taskId}`)), "the wake its worker hasn't picked up yet is still there");
    } finally {
      await orch2.close();
    }
  } finally {
    await h.cleanup();
  }
});

test("tasks: workerChannelId finds the one task whose Solo chat it is", async () => {
  const h = await setupHarness();
  try {
    const t1 = await h.call("orch_delegate", { runtime: "claude", prompt: "one", chat: CHAT, cwd: h.workDir });
    const t2 = await h.call("orch_delegate", { runtime: "claude", prompt: "two", chat: CHAT, cwd: h.workDir });
    assert.ok(t1.workerChannelId && t2.workerChannelId && t1.workerChannelId !== t2.workerChannelId);
    const view = await h.orch.tasks({ pubkey: CONDUCTOR, workerChannelId: t2.workerChannelId });
    assert.deepEqual(view.tasks.map((t) => t.taskId), [t2.taskId]);
    assert.equal(view.tasks[0].originEventId, t2.originEventId);
    assert.deepEqual((await h.orch.tasks({ pubkey: CONDUCTOR, workerChannelId: "00000000-0000-4000-8000-000000000000" })).tasks, []);
    assert.equal((await h.orch.tasks({ pubkey: CONDUCTOR })).tasks.length, 2, "no filter: every task");
  } finally {
    await h.cleanup();
  }
});

test("summary view clips long result text to 2000 chars with resultTruncated flag", async () => {
  const h = await setupHarness();
  try {
    const t = await h.call("orch_delegate", { runtime: "claude", prompt: "long output", chat: CHAT, cwd: h.workDir });
    const big = "x".repeat(3000);
    h.relay.deliver(t.workerChannelId, CONDUCTOR, big);
    await h.call("_acp_turn_done", { channel: t.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    await h.call("orch_wait", { taskId: t.taskId, timeoutMs: 5000 });

    const listed = await h.call("orch_list", { chat: CHAT });
    assert.equal(listed.tasks[0].result.text.length, 2000);
    assert.equal(listed.tasks[0].resultTruncated, true);
  } finally {
    await h.cleanup();
  }
});

test("review regressions: concurrent delegate respects maxLive, expired chat-settings pruned, turn-2 dedup, forget target fails tasks", async () => {
  const h = await setupHarness({ limits: { maxLive: 2, maxQueue: 4 } });
  try {
    // Seed an expired orchestrated entry and a user-owned entry (no expiresAt) in Conductor's chat-settings.json.
    await fs.writeFile(
      path.join(h.dataDir, CONDUCTOR, "chat-settings.json"),
      JSON.stringify({
        "expired-chat": { runtime: "claude", noOrchestrate: true, expiresAt: Date.now() - 10_000 },
        "user-chat": { runtime: "claude", model: "opus" },
      }),
    );

    // Take one live slot with a Giraffe task first, so the race below can't decide whether Giraffe starts
    // (which of several concurrent delegates wins a slot is nondeterministic).
    const tGiraffe = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "c2", chat: CHAT, cwd: h.workDir });
    assert.equal(tGiraffe.status, "starting");
    assert.equal(tGiraffe.workerPubkey, GIRAFFE);

    // Fire 3 concurrent orch_delegate calls for the 1 remaining slot -> exactly 1 "starting", 2 "queued".
    const results = await Promise.all([
      h.call("orch_delegate", { runtime: "claude", prompt: "c1", chat: CHAT, cwd: h.workDir }),
      h.call("orch_delegate", { runtime: "claude", prompt: "c3", chat: CHAT, cwd: h.workDir }),
      h.call("orch_delegate", { runtime: "claude", prompt: "c4", chat: CHAT, cwd: h.workDir }),
    ]);
    const starting = results.filter((t) => t.status === "starting");
    const queued = results.filter((t) => t.status === "queued");
    assert.equal(starting.length, 1, "concurrent delegates never overshoot maxLive");
    assert.equal(queued.length, 2);

    // Expired entry was pruned while user-owned entry survived.
    const cs = JSON.parse(await fs.readFile(path.join(h.dataDir, CONDUCTOR, "chat-settings.json"), "utf8"));
    assert.equal(cs["expired-chat"], undefined);
    assert.deepEqual(cs["user-chat"], { runtime: "claude", model: "opus" });

    // Turn-2 relay query fallback must NOT re-ingest Turn 1's already-seen message ID.
    const tSelf = starting[0];
    assert.equal(tSelf.workerPubkey, CONDUCTOR);
    await h.call("orch_steer", { taskId: tSelf.taskId, prompt: "follow-up", chat: CHAT });
    h.relay.deliver(tSelf.workerChannelId, CONDUCTOR, "turn-1-reply");
    await h.call("_acp_turn_done", { channel: tSelf.workerChannelId, stopReason: "end_turn" }, CONDUCTOR);
    await new Promise((r) => setTimeout(r, 20));
    // Turn 2 completes without delivering a new WS message -> falls back to finalText, not duplicated turn-1-reply.
    const waitT = h.call("orch_wait", { taskId: tSelf.taskId, timeoutMs: 5000 });
    await h.call("_acp_turn_done", { channel: tSelf.workerChannelId, stopReason: "end_turn", finalText: "turn-2-reply" }, CONDUCTOR);
    const doneT = await waitT;
    assert.equal(doneT.task.result.text, "turn-1-reply\n\nturn-2-reply");

    // Removing Giraffe fails active tasks delegated to Giraffe instead of orphaning them.
    const waitGiraffe = h.call("orch_wait", { taskId: tGiraffe.taskId, timeoutMs: 5000 });
    await h.orch.forget(GIRAFFE);
    const failedGiraffe = await waitGiraffe;
    assert.equal(failedGiraffe.task.status, "failed");
    assert.match(failedGiraffe.task.error, /Worker agent was removed/);
  } finally {
    await h.cleanup();
  }
});

test("sandboxed orchestrator: only its owner's sandboxed agents, sandbox runtimes within the token, /workspace, no remote hosts", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-orch-sandbox-"));
  const dataDir = path.join(tmp, "agents");
  const runDir = path.join(tmp, "run");
  const GUEST = "3".repeat(64);
  const COWBOY = "4".repeat(64); // guest's sandboxed orchestrator
  const HORSE = "5".repeat(64); // guest's other sandboxed agent
  const BARN = "6".repeat(64); // guest-owned agent on the host runner
  const UNOWNED = "7".repeat(64); // sandboxed, no owner
  const agents = {
    [COWBOY]: { name: "Cowboy", owner: GUEST, runner: "docker", runtime: "antigravity", orchestrate: true, createdByTokenId: "tok_0123456789ab" },
    [HORSE]: { name: "Horse", owner: GUEST, runner: "docker", runtime: "claude", createdByTokenId: "tok_0123456789ab" },
    [BARN]: { name: "Barn", owner: GUEST, runner: "host", runtime: "claude" },
    [UNOWNED]: { name: "Stray", runner: "docker", runtime: "claude" },
    [CONDUCTOR]: { name: "Conductor", owner: OWNER, runner: "host", runtime: "claude" },
    [GIRAFFE]: { name: "Giraffe", owner: OWNER, runner: "docker", runtime: "claude" },
  };
  for (const [pk, m] of Object.entries(agents)) {
    await fs.mkdir(path.join(dataDir, pk), { recursive: true });
    await fs.writeFile(path.join(dataDir, pk, "meta.json"), JSON.stringify({ pubkey: pk, concurrency: 2, activated: true, ...m }));
  }
  // A sandboxed runner keeps its turn authors and chat settings under the sandbox run dir.
  const sandboxState = (pk) => path.join(runDir, "sandbox", pk.slice(0, 16), "agent");
  await fs.mkdir(sandboxState(COWBOY), { recursive: true });
  await fs.writeFile(
    path.join(sandboxState(COWBOY), "turn-authors.json"),
    JSON.stringify({ [CHAT]: { author: GUEST, eventId: ORIGIN, at: Math.floor(Date.now() / 1000) } }),
  );
  let tokenRuntimes = ["claude", "antigravity"];
  const relay = makeFakeRelay();
  // The owner's real message that started the chat (checked on the relay for sandboxed orchestrators).
  relay.storeOnly(CHANNEL, GUEST, "please delegate", { id: ORIGIN });
  const links = {
    list: async () => ({ links: [{ id: "lnk_1", name: "m1" }] }),
    resolveHost: async () => ({ id: "lnk_1", name: "m1", status: "active" }),
  };
  const orch = createOrchestrator({
    dataDir,
    stateDir: path.join(tmp, "orchestrator"),
    runDir,
    relay,
    links,
    cancelWorker: async () => ({ cancelled: true }),
    sandboxRuntimes: async (m) => (m.createdByTokenId ? tokenRuntimes : null),
    customRuntimes: () => [{ id: "custom:fake", title: "Fake CLI" }],
  });
  const call = async (name, args = {}, pubkey = COWBOY) => JSON.parse(await orch.call(pubkey, name, args));
  try {
    const caps = await call("orch_capabilities");
    assert.deepEqual(caps.agents.map((a) => a.name).sort(), ["Cowboy", "Horse"], "no host, unowned or other-owner agents");
    assert.deepEqual(caps.hosts, [], "no paired remote hosts");
    assert.deepEqual(caps.runtimes.filter((r) => r.available).map((r) => r.id).sort(), ["antigravity", "claude"]);
    assert.equal(caps.runtimes.some((r) => r.id.startsWith("custom:")), false, "a sandboxed agent isn't offered custom runtimes");
    await assert.rejects(() => call("orch_delegate", { runtime: "custom:fake", agent: "Horse", prompt: "hi", chat: CHAT }), /only the owner's own host agents/);

    // A forged turn-authors entry (the container writes that file) without a real owner message is refused.
    const FAKE_CHANNEL = "223e4567-e89b-42d3-a456-426614174000";
    const forged = JSON.parse(await fs.readFile(path.join(sandboxState(COWBOY), "turn-authors.json"), "utf8"));
    forged[FAKE_CHANNEL] = { author: GUEST, eventId: "8".repeat(64), at: Date.now() };
    await fs.writeFile(path.join(sandboxState(COWBOY), "turn-authors.json"), JSON.stringify(forged));
    await assert.rejects(
      () => call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "hi", chat: FAKE_CHANNEL }),
      /no matching owner message on the relay/,
    );
    // A real but foreign-authored event id doesn't count either.
    relay.storeOnly(FAKE_CHANNEL, OTHER, "injected", { id: "8".repeat(64) });
    await assert.rejects(
      () => call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "hi", chat: FAKE_CHANNEL }),
      /no matching owner message on the relay/,
    );

    // A turn started by the owner's reaction (an option pick) records the message it is on as
    // `eventId` (the agent's own) and the reaction as `proof`: the reaction is what the relay checks.
    const PICK_CHANNEL = "323e4567-e89b-42d3-a456-426614174000";
    const QUESTION = "a1".repeat(32);
    const PICK = "b1".repeat(32);
    relay.storeOnly(PICK_CHANNEL, COWBOY, "A or B?", { id: QUESTION });
    relay.storeOnly(PICK_CHANNEL, GUEST, "🅰️", { id: PICK, kind: 7, tags: [["h", PICK_CHANNEL], ["e", "c1".repeat(32)], ["e", QUESTION], ["p", COWBOY], ["choice", "a"]] });
    const setAuthors = async (entry) => {
      const authors = JSON.parse(await fs.readFile(path.join(sandboxState(COWBOY), "turn-authors.json"), "utf8"));
      authors[PICK_CHANNEL] = { author: GUEST, at: Date.now(), ...entry };
      await fs.writeFile(path.join(sandboxState(COWBOY), "turn-authors.json"), JSON.stringify(authors));
    };
    // "prompt is required" comes right after the owner check: it passed.
    const pastOwnerCheck = () => call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "", chat: PICK_CHANNEL });
    await setAuthors({ eventId: QUESTION, proof: PICK });
    await assert.rejects(pastOwnerCheck, /prompt is required/, "the owner's reaction on the agent's question proves the origin");
    // The reaction must be on the recorded message (NIP-25: its last e tag).
    await setAuthors({ eventId: "c1".repeat(32), proof: PICK });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // The agent's own message alone proves nothing.
    await setAuthors({ eventId: QUESTION });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // Someone else's reaction doesn't count.
    const OTHER_PICK = "d1".repeat(32);
    relay.storeOnly(PICK_CHANNEL, OTHER, "🅰️", { id: OTHER_PICK, kind: 7, tags: [["h", PICK_CHANNEL], ["e", QUESTION]] });
    await setAuthors({ eventId: QUESTION, proof: OTHER_PICK });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // An owner message as proof must be the recorded message itself.
    const OWNER_MSG = "e1".repeat(32);
    relay.storeOnly(PICK_CHANNEL, GUEST, "earlier", { id: OWNER_MSG });
    await setAuthors({ eventId: QUESTION, proof: OWNER_MSG });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // A wake (timer, result) keeps the last turn's proof with no eventId: same check as before.
    await setAuthors({ proof: OWNER_MSG });
    await assert.rejects(pastOwnerCheck, /prompt is required/);
    await setAuthors({ proof: PICK });
    await assert.rejects(pastOwnerCheck, /prompt is required/);
    await setAuthors({});
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // After a plugin's wake the timer's turn has the same proof to show, and no more: of that age, by the owner.
    const OLD_MSG = "e2".repeat(32);
    relay.storeOnly(PICK_CHANNEL, GUEST, "long ago", { id: OLD_MSG, createdAt: Math.floor(Date.now() / 1000) - 12 * 3600 - 60 });
    const plugin = [{ id: "7".repeat(64), pubkey: OUTSIDE, kind: FIXED_TEXT }];
    const record = (events, observed) => recordTurnAuthor(sandboxState(COWBOY), PICK_CHANNEL, events, COWBOY, Date.now(), GUEST, observed && { observed });
    for (const [id, passes] of [[OWNER_MSG, true], [OLD_MSG, false], ["e3".repeat(32), false]]) {
      await record([{ id, pubkey: GUEST, kind: 9 }]);
      await record([], plugin);
      await assert.rejects(pastOwnerCheck, /only allowed in owner-initiated chats\.$/);
      await record([], []);
      await assert.rejects(pastOwnerCheck, passes ? /prompt is required/ : /no matching owner message on the relay/);
    }
    // Only an option pick counts as a reaction proof: an ordinary owner reaction (a 👍 on any
    // message) is refused, with or without eventId.
    const THUMBS = "f1".repeat(32);
    relay.storeOnly(PICK_CHANNEL, GUEST, "👍", { id: THUMBS, kind: 7, tags: [["h", PICK_CHANNEL], ["e", QUESTION], ["p", COWBOY]] });
    await setAuthors({ eventId: QUESTION, proof: THUMBS });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/, "a plain reaction is not a pick");
    await setAuthors({ proof: THUMBS });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/, "a wake can't keep a plain reaction as proof");
    // A pick with an empty option id isn't a pick either.
    const EMPTY_PICK = "f2".repeat(32);
    relay.storeOnly(PICK_CHANNEL, GUEST, "🅰️", { id: EMPTY_PICK, kind: 7, tags: [["h", PICK_CHANNEL], ["e", QUESTION], ["p", COWBOY], ["choice", ""]] });
    await setAuthors({ proof: EMPTY_PICK });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/);
    // The owner's pick of another agent's option (its p tag names that agent) is refused.
    const FOREIGN_PICK = "f3".repeat(32);
    relay.storeOnly(PICK_CHANNEL, GUEST, "🅰️", { id: FOREIGN_PICK, kind: 7, tags: [["h", PICK_CHANNEL], ["e", QUESTION], ["p", HORSE], ["choice", "a"]] });
    await setAuthors({ eventId: QUESTION, proof: FOREIGN_PICK });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/, "a pick for another agent");
    await setAuthors({ proof: FOREIGN_PICK });
    await assert.rejects(pastOwnerCheck, /no matching owner message on the relay/, "a wake keeping another agent's pick");

    // A symlink the worker planted where the host writes its chat settings is replaced, never read through.
    const secret = path.join(tmp, "host-secret.json");
    await fs.writeFile(secret, JSON.stringify({ token: "s3cret" }));
    await fs.mkdir(sandboxState(HORSE), { recursive: true });
    await fs.symlink(secret, path.join(sandboxState(HORSE), "chat-settings.json"));

    // Swapping the whole agent/ folder for a symlink (O_NOFOLLOW only guards the last
    // component) is refused, and the link's target folder is never touched.
    const victimDir = path.join(tmp, "victim-agent");
    await fs.mkdir(victimDir, { recursive: true });
    await fs.writeFile(path.join(victimDir, "chat-settings.json"), JSON.stringify({ keep: 1 }));
    await fs.rename(sandboxState(HORSE), `${sandboxState(HORSE)}.real`);
    await fs.symlink(victimDir, sandboxState(HORSE));
    await assert.rejects(
      () => call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "hi", chat: CHAT }),
      /not a plain directory/,
    );
    assert.deepEqual(await fs.readdir(victimDir), ["chat-settings.json"], "no lock or temp file in the link target");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(victimDir, "chat-settings.json"), "utf8")), { keep: 1 });
    await fs.unlink(sandboxState(HORSE));
    await fs.rename(`${sandboxState(HORSE)}.real`, sandboxState(HORSE));

    for (const agent of [BARN, UNOWNED, GIRAFFE, CONDUCTOR]) {
      await assert.rejects(
        () => call("orch_delegate", { runtime: "claude", agent, prompt: "hi", chat: CHAT }),
        /not found, is not activated, or belongs to a different owner/,
        agents[agent].name,
      );
    }
    await assert.rejects(
      () => call("orch_delegate", { runtime: "claude", host: "m1", prompt: "hi", chat: CHAT }),
      /only delegate to its owner's sandboxed agents on this machine/,
    );
    // Hermes is outside this token's runtimes.
    await assert.rejects(() => call("orch_delegate", { runtime: "hermes", agent: "Horse", prompt: "hi", chat: CHAT }), /not available to Horse/);
    tokenRuntimes = [];
    await assert.rejects(() => call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "hi", chat: CHAT }), /Use one of: none/);
    tokenRuntimes = ["claude", "antigravity"];

    // A host path (or none) still lands the worker in its own /workspace.
    const t1 = await call("orch_delegate", { runtime: "claude", agent: "Horse", prompt: "Check it", chat: CHAT, workspace: "/etc", cwd: "/workspace" });
    assert.equal(t1.workerPubkey, HORSE);
    const csPath = path.join(sandboxState(HORSE), "chat-settings.json");
    assert.equal((await fs.lstat(csPath)).isSymbolicLink(), false);
    const cs = JSON.parse(await fs.readFile(csPath, "utf8"));
    assert.equal(cs.token, undefined, "host file contents never copied into the container's folder");
    assert.deepEqual(JSON.parse(await fs.readFile(secret, "utf8")), { token: "s3cret" }, "link target untouched");
    assert.deepEqual(cs[t1.workerChannelId].workspace, ["/workspace"]);
    assert.equal(cs[t1.workerChannelId].noOrchestrate, true);
    await assert.rejects(fs.access(path.join(dataDir, HORSE, "chat-settings.json")));

    // The worker's turn notice (via its sandbox bridge, pinned to HORSE) finishes the task.
    const waitP = call("orch_wait", { taskId: t1.taskId, timeoutMs: 5000 });
    relay.deliver(t1.workerChannelId, HORSE, "Done.");
    await call("_acp_turn_done", { channel: t1.workerChannelId, stopReason: "end_turn" }, HORSE);
    const res = await waitP;
    assert.equal(res.task.status, "completed");
    assert.equal(res.task.result.text, "Done.");

    // MAX_DEPTH = 1 reads the sandboxed agent's own chat settings.
    await fs.writeFile(path.join(sandboxState(COWBOY), "chat-settings.json"), JSON.stringify({ [CHANNEL]: { noOrchestrate: true } }));
    await assert.rejects(() => call("orch_delegate", { runtime: "claude", prompt: "hi", chat: CHAT }), /MAX_DEPTH = 1/);
  } finally {
    await orch.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("sidebarWorkspace: the worker's chat is filed in the owner's Workspace, and the worker starts whatever comes of it", async () => {
  const filed = [];
  let answer = async () => ({ requestId: "r1", status: "waiting" });
  let later;
  const h = await setupHarness({
    sidebarWorkspaces: {
      check: async () => {},
      file: async (pubkey, req) => (filed.push({ pubkey, ...req }), answer()),
      status: () => later,
    },
  });
  const delegate = (args = {}) => h.call("orch_delegate", { runtime: "claude", prompt: "Build it", chat: CHAT, cwd: h.workDir, ...args });
  try {
    const task = await delegate({ sidebarWorkspace: " Work " });
    assert.equal(task.status, "starting");
    assert.deepEqual(task.sidebarWorkspace, { workspace: "Work", requestId: "r1", status: "waiting" });
    assert.deepEqual(filed, [{ pubkey: CONDUCTOR, channel: task.workerChannelId, workspace: "Work" }]);

    // The owner's app opens after orch_delegate returned.
    later = { status: "filed", name: "Work" };
    const { task: seen } = await h.call("orch_status", { taskId: task.taskId, chat: CHAT });
    assert.equal(seen.sidebarWorkspace.status, "filed");

    answer = async () => {
      throw new Error("no key");
    };
    const failed = await delegate({ sidebarWorkspace: "Work" });
    assert.equal(failed.status, "starting");
    assert.deepEqual(failed.sidebarWorkspace, { workspace: "Work", status: "failed", error: "no key" });

    assert.equal("sidebarWorkspace" in (await delegate()), false);
    assert.equal(filed.length, 2);
  } finally {
    await h.cleanup();
  }
});

test("sidebarWorkspace: refused before anything starts for an agent that can't file chats", async () => {
  const h = await setupHarness({
    sidebarWorkspaces: {
      check: async () => {
        throw new Error("Your owner's Workspaces aren't available to sandboxed agents.");
      },
    },
  });
  try {
    await assert.rejects(
      h.call("orch_delegate", { runtime: "claude", prompt: "Build it", chat: CHAT, cwd: h.workDir, sidebarWorkspace: "Work" }),
      /aren't available to sandboxed/,
    );
    assert.equal(h.relay.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("a worker's step: shown while it runs, in memory only, the newest of step and message", async () => {
  let notices = 0;
  const h = await setupHarness({ limits: { stepNoticeMs: 20 }, onChange: () => { notices++; } });
  try {
    const task = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "long job", chat: CHAT, cwd: h.workDir });
    const shown = async () => (await h.orch.tasks({ pubkey: CONDUCTOR })).tasks[0].latestStep;
    const step = (title, more = {}) => h.call("_acp_turn_step", { channel: task.workerChannelId, turnId: "t", title, at: 1, ...more }, GIRAFFE);
    assert.equal(await shown(), null, "not running yet");
    await h.call("_acp_turn_start", { channel: task.workerChannelId, runtime: "claude" }, GIRAFFE);
    assert.equal((await shown()).title, "Working", "running, and nothing known");

    await new Promise((r) => setTimeout(r, 400)); // the save of the start
    const file = path.join(h.stateDir, `${CONDUCTOR}.json`);
    const saved = await fs.stat(file);
    const before = notices;
    for (let i = 0; i < 50; i++) await step(`Step ${i}`, { at: i });
    assert.deepEqual([(await shown()).kind, (await shown()).title], ["tool", "Step 49"]);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(notices - before, 1, "one notice for the burst");
    assert.equal((await fs.stat(file)).ino, saved.ino, "steps never save the tasks file");
    await step("Step 49", { at: 49 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(notices - before, 1, "the same step sent again changes nothing");

    h.relay.deliver(task.workerChannelId, GIRAFFE, "Halfway there");
    assert.equal((await shown()).title, "Halfway there");
    await new Promise((r) => setTimeout(r, 5));
    await step(`Run\u202e tests\n${"x".repeat(200)}`, { at: 60 });
    assert.match((await shown()).title, /^Run tests x+…$/);
    assert.equal((await shown()).title.length, 80);
    assert.equal(JSON.parse(await h.orch.call(CONDUCTOR, "_acp_turn_step", { channel: task.workerChannelId, title: "Not mine" })).ok, false, "only the task's worker");

    await h.call("_acp_turn_done", { channel: task.workerChannelId, stopReason: "end_turn" }, GIRAFFE);
    await h.call("orch_wait", { taskId: task.taskId, timeoutMs: 2000 });
    assert.equal((await shown()).title, "Halfway there", "a finished task keeps what it said");
    assert.equal((await fs.readFile(file, "utf8")).includes("Step 49"), false);
  } finally {
    await h.cleanup();
  }
});

test("a follow-up turn never shows the last turn's step, and the list leaves the turns' full answers out", async () => {
  const h = await setupHarness();
  try {
    const task = await h.call("orch_delegate", { runtime: "claude", agent: "Giraffe", prompt: "long job", chat: CHAT, cwd: h.workDir });
    const signal = (name, args) => h.call(name, { channel: task.workerChannelId, ...args }, GIRAFFE);
    const step = (turnId, title) => signal("_acp_turn_step", { turnId, title, at: 1 });
    const shown = async () => (await h.orch.tasks({ pubkey: CONDUCTOR })).tasks[0].latestStep.title;
    // Without a turn id (an older linked host) the turn's steps still count.
    await signal("_acp_turn_start", {});
    await step("T1", "Read the notes");
    assert.equal(await shown(), "Read the notes");
    const answer = "x".repeat(30_000);
    h.relay.deliver(task.workerChannelId, GIRAFFE, answer);
    await new Promise((r) => setTimeout(r, 5));
    await step("T1", "Remove the worktree");
    assert.equal(await shown(), "Remove the worktree");
    await h.call("orch_steer", { taskId: task.taskId, chat: CHAT, prompt: "One more thing" });
    await signal("_acp_turn_done", { turnId: "T1", stopReason: "end_turn" });
    for (let i = 0; i < 80 && (await listWakes(h.dataDir, GIRAFFE)).length < 2; i++) await new Promise((r) => setTimeout(r, 25));

    assert.match(await shown(), /^x+…$/, "between the turns: what it said");
    await step("T1", "Late step of T1");
    assert.match(await shown(), /^x+…$/);
    await signal("_acp_turn_start", { turnId: "T2" });
    assert.match(await shown(), /^x+…$/, "the new turn has no step yet");
    await step("T2", "New step");
    await step("T1", "Late step of T1");
    assert.equal(await shown(), "New step");

    const [listed] = (await h.orch.tasks({ pubkey: CONDUCTOR })).tasks;
    assert.ok(JSON.stringify(listed).length < 5_000, "the app reads the list at every step");
    const full = (await h.call("orch_status", { taskId: task.taskId })).task;
    assert.ok(full.transcript.some((e) => e.kind === "message" && e.text.startsWith("xxx")));
    await signal("_acp_turn_done", { turnId: "T2", stopReason: "end_turn", finalText: "All done" });
    await h.call("orch_wait", { taskId: task.taskId, timeoutMs: 5000 });
    const [ended] = (await h.call("orch_list", {})).tasks;
    assert.equal(ended.result.text.length, 2_000, "agents still get the result text in orch_list");
    assert.equal(ended.result.bytes, answer.length + 2 + "All done".length);
    assert.deepEqual((await h.call("orch_status", { taskId: task.taskId })).task.turnOutputs, [answer, "All done"]);
  } finally {
    await h.cleanup();
  }
});
