// node --test plugin/
// The owner's kind:30177 agent records following buzz-host's respondTo.
import { test } from "node:test";
import assert from "node:assert/strict";

import { communityOrigin, createAgentRecordSync, newestByD, nextAgentRecord } from "./src/agent-records.js";

const OWNER = "b".repeat(64);
const PO = "1".repeat(64);
const BUZZY = "2".repeat(64);
const GUEST_AGENT = "3".repeat(64);
const GUEST = "4".repeat(64);
const FRIEND = "c".repeat(64);
const RELAY = "wss://relay.example";

const record = (d, content, created_at = 100, extra = {}) => ({
  id: extra.id ?? `${d.slice(0, 4)}${created_at}`.padEnd(64, "0"),
  kind: 30177,
  pubkey: OWNER,
  created_at,
  content: JSON.stringify(content),
  tags: [["d", d], ["runtime", "local.buzz-host/omarchy"], ["client-id", "old"]],
  ...extra,
});

test("communityOrigin compares relay URLs by scheme and host", () => {
  assert.equal(communityOrigin("wss://Relay.Example/"), RELAY);
  assert.equal(communityOrigin("https://relay.example"), RELAY);
  assert.equal(communityOrigin("ws://localhost:3000/x"), "ws://localhost:3000");
  assert.equal(communityOrigin("not a url"), "");
  assert.equal(communityOrigin(undefined), "");
});

test("newestByD keeps the newest record per d (lower id on a tie)", () => {
  const a = record(PO, {}, 100, { id: "b".repeat(64) });
  const b = record(PO, {}, 100, { id: "a".repeat(64) });
  const c = record(BUZZY, {}, 50);
  const heads = newestByD([a, b, c, record(BUZZY, {}, 40)]);
  assert.equal(heads.get(PO), b);
  assert.equal(heads.get(BUZZY), c);
});

test("nextAgentRecord changes respond_to only, keeping every other field and tag", () => {
  const head = record(PO, { parallelism: 1, respond_to: "owner-only", name: "Po", picture: "p.png", extra: { x: 1 } });
  const next = nextAgentRecord(head, { respond_to: "anyone" });
  assert.deepEqual(JSON.parse(next.content), { parallelism: 1, respond_to: "anyone", name: "Po", picture: "p.png", extra: { x: 1 } });
  assert.deepEqual(next.tags, [["d", PO], ["runtime", "local.buzz-host/omarchy"]], "the outbox adds a new client-id");
  assert.equal(next.kind, 30177);
  assert.equal(next.supersedes, 100);

  const listed = nextAgentRecord(head, { respond_to: "allowlist", respond_to_allowlist: [FRIEND] });
  assert.deepEqual(JSON.parse(listed.content).respond_to_allowlist, [FRIEND]);

  // Back to owner-only drops the allowlist.
  const back = nextAgentRecord(record(PO, { respond_to: "allowlist", respond_to_allowlist: [FRIEND], name: "Po" }), {
    respond_to: "owner-only",
  });
  assert.deepEqual(JSON.parse(back.content), { name: "Po", respond_to: "owner-only" });

  // Already right (allowlist order ignored): nothing to publish.
  assert.equal(nextAgentRecord(head, { respond_to: "owner-only" }), null);
  assert.equal(
    nextAgentRecord(record(PO, { respond_to: "allowlist", respond_to_allowlist: [FRIEND, GUEST] }), {
      respond_to: "allowlist",
      respond_to_allowlist: [GUEST, FRIEND],
    }),
    null,
  );
  assert.notEqual(
    nextAgentRecord(record(PO, { respond_to: "allowlist", respond_to_allowlist: [FRIEND] }), {
      respond_to: "allowlist",
      respond_to_allowlist: [FRIEND, GUEST],
    }),
    null,
  );
  // Nothing to build on.
  assert.equal(nextAgentRecord(undefined, { respond_to: "anyone" }), null);
  assert.equal(nextAgentRecord({ ...head, content: "nope" }, { respond_to: "anyone" }), null);
  assert.equal(nextAgentRecord(head, null), null);
});

function fakes({ agents, events, status = "ready", origin = RELAY, supports = true }) {
  const sent = [];
  const reads = [];
  const listeners = new Set();
  const outbox = {
    items: [],
    supports: (kind) => supports && kind === 30177,
    ready: async () => {},
    send(input, _recovery, active) {
      assert.equal(active(), true);
      const id = `ev${sent.length}`;
      sent.push(input);
      this.items.push({ event: { id }, delivery: "accepted" });
      return id;
    },
    snapshot() {
      return this.items;
    },
    subscribe: () => () => {},
    async dismiss(id) {
      this.items = this.items.filter((item) => item.event.id !== id);
    },
  };
  const session = {
    outbox,
    async read(filters, options) {
      reads.push({ filters, options });
      return events;
    },
  };
  let snap = { status, generation: 1, origin, viewer: OWNER, session };
  const relay = {
    snapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      snap = { ...snap, ...next };
      for (const listener of listeners) listener();
    },
  };
  const calls = [];
  const client = {
    listMachines: () => [{ id: "m" }],
    async call(method, params, options) {
      calls.push({ method, params, options });
      if (method === "list") return { agents };
      return { ok: true };
    },
  };
  return { sent, reads, relay, client, calls };
}

const quiet = { info() {}, warn() {} };

test("a pass republishes the owner's records whose respond_to differs from buzz-host's", async () => {
  const f = fakes({
    agents: [
      { pubkey: PO, owner: OWNER, community: `${RELAY}/`, record: { respond_to: "anyone" } },
      { pubkey: BUZZY, owner: OWNER, community: RELAY, record: { respond_to: "owner-only" } },
      // A guest's agent on the same machine: not the owner's to sign.
      { pubkey: GUEST_AGENT, owner: GUEST, community: RELAY, record: { respond_to: "anyone" } },
      // Another community, or a record buzz-host could not read: skipped.
      { pubkey: "5".repeat(64), owner: OWNER, community: "wss://other.example", record: { respond_to: "anyone" } },
      { pubkey: "6".repeat(64), owner: OWNER, community: RELAY, record: null },
      // No record yet (Buzz writes the first one): nothing published.
      { pubkey: "7".repeat(64), owner: OWNER, community: RELAY, record: { respond_to: "anyone" } },
    ],
    events: [
      record(PO, { parallelism: 1, respond_to: "owner-only", name: "Po" }, 100),
      record(PO, { parallelism: 1, respond_to: "anyone", name: "Po (old)" }, 90),
      record(BUZZY, { parallelism: 1, respond_to: "owner-only", name: "buzzy" }, 100),
      { ...record(GUEST_AGENT, { respond_to: "owner-only", name: "x" }), pubkey: GUEST },
    ],
  });
  const sync = createAgentRecordSync({ client: f.client, relay: f.relay, log: quiet });
  await sync.run();
  sync.stop();

  assert.deepEqual(f.calls[0], { method: "list", params: {}, options: { allMachines: true, timeoutMs: 30000 } });
  assert.deepEqual(f.reads[0].filters, [
    { kinds: [30177], authors: [OWNER], "#d": [PO, BUZZY, "7".repeat(64)], limit: 12 },
  ]);
  assert.equal(f.sent.length, 1, "only Po's record is wrong");
  assert.deepEqual(JSON.parse(f.sent[0].content), { parallelism: 1, respond_to: "anyone", name: "Po" });
  assert.equal(f.sent[0].supersedes, 100);
});

test("no pass without a ready, live community session that can publish 30177", async () => {
  for (const opts of [{ status: "connecting" }, { supports: false }, { origin: "" }]) {
    const f = fakes({
      agents: [{ pubkey: PO, owner: OWNER, community: RELAY, record: { respond_to: "anyone" } }],
      events: [record(PO, { respond_to: "owner-only" })],
      ...opts,
    });
    const sync = createAgentRecordSync({ client: f.client, relay: f.relay, log: quiet });
    await sync.run();
    sync.stop();
    assert.equal(f.calls.length, 0, JSON.stringify(opts));
    assert.equal(f.sent.length, 0);
  }
});

test("saves through the observed client, and the relay becoming ready, request a pass", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const f = fakes({
    status: "connecting",
    agents: [{ pubkey: PO, owner: OWNER, community: RELAY, record: { respond_to: "anyone" } }],
    events: [record(PO, { respond_to: "owner-only" })],
  });
  const sync = createAgentRecordSync({ client: f.client, relay: f.relay, log: quiet });
  sync.start();
  t.mock.timers.tick(5_000);
  assert.equal(f.calls.length, 0, "not ready yet");

  f.relay.set({ status: "ready" }); // the start-up backfill
  t.mock.timers.tick(2_000);
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(f.calls.filter((c) => c.method === "list").length, 1);

  const observed = sync.observe(f.client);
  await observed.call("settings.get", { pubkey: PO });
  await observed.call("settings.set", { pubkey: PO, respondTo: "anyone" });
  assert.equal(f.calls.filter((c) => c.method === "list").length, 1, "debounced");
  t.mock.timers.tick(2_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.filter((c) => c.method === "list").length, 2);
  sync.stop();
});
