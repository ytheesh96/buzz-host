// node --test server/docs.test.mjs — the Docs tools against a fake relay HTTP API.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDocs, DOC_TOOLS, docTemplate, parseDoc, parseDocUrl, communityOrigin } from "./docs.mjs";
import { schnorr, bytesToHex, hexToBytes } from "./noble.mjs";
import { isAllowedSandboxTool } from "./sandbox/mcp-bridge.mjs";

const secret = bytesToHex(randomBytes(32));
const agent = bytesToHex(schnorr.getPublicKey(hexToBytes(secret)));
const owner = "0a".repeat(32);

/** The relay's channels, roles and artifact chains, as far as Docs uses them. */
function fakeRelay() {
  const channels = new Map(); // id -> { meta, roles }
  const revisions = [];
  const sent = [];
  const state = { channels, revisions, sent, refuse: () => undefined };
  const headOf = (h, d) => revisions.filter((e) => tag(e, "h") === h && tag(e, "d") === d).at(-1);
  const tag = (e, name) => e.tags.find(([k]) => k === name)?.[1];
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  const ok = () => reply(200, { accepted: true, message: "" });
  state.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/events")) {
      const refused = state.refuse(body);
      if (refused) return reply(...refused);
      sent.push(body);
      const h = tag(body, "h");
      if (body.kind === 9007) {
        const type = tag(body, "channel_type");
        const labels = body.tags.filter(([k]) => k === "t");
        channels.set(h, {
          meta: { id: randomBytes(32).toString("hex"), kind: 39000, created_at: body.created_at, content: "", tags: [["d", h], ["private"], ["t", type], ...labels, ["P", body.pubkey]] },
          roles: new Map([[body.pubkey, "owner"]]),
        });
      } else if (body.kind === 9000) channels.get(h).roles.set(tag(body, "p"), tag(body, "role"));
      else {
        if (!channels.get(h)?.roles.has(body.pubkey)) return reply(403, { error: "restricted" });
        if (headOf(h, tag(body, "d"))?.id !== tag(body, "prev")) return reply(409, { error: "conflict: artifact head changed" });
        revisions.push(body);
      }
      return ok();
    }
    const [f] = body;
    if (f.kinds[0] === 39000)
      return reply(200, [...channels.values()].map((c) => c.meta).filter((e) => (!f["#P"] || f["#P"].includes(tag(e, "P"))) && f["#t"].every((v) => e.tags.some(([k, x]) => k === "t" && x === v))));
    if (f.kinds[0] === 39002) {
      const c = channels.get(f["#d"][0]);
      return reply(200, c ? [{ kind: 39002, tags: [...c.roles].map(([p, role]) => ["p", p, "", role]) }] : []);
    }
    if (f.ids) return reply(200, revisions.filter((e) => f.ids.includes(e.id) && f["#h"].includes(tag(e, "h"))));
    if (f.artifact === "history")
      return reply(200, revisions.filter((e) => f["#d"].includes(tag(e, "d"))).reverse().slice(f.offset, f.offset + f.limit));
    return reply(200, f["#h"].flatMap((h, i) => headOf(h, f["#d"][i]) ?? []));
  };
  return state;
}

async function setup(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-host-docs-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dataDir, agent));
  await fs.writeFile(path.join(dataDir, agent, "meta.json"), JSON.stringify({ owner, community: "wss://relay.test:8446" }));
  await fs.writeFile(path.join(dataDir, agent, "key"), secret);
  const relay = fakeRelay();
  const docs = createDocs({ dataDir, fetch: relay.fetch });
  const call = async (name, args = {}) => JSON.parse(await docs.call(agent, name, args));
  return { relay, docs, call };
}

test("creating a doc hands its storage to the owner before any content is written", async (t) => {
  const { relay, call } = await setup(t);
  const id = randomUUID();
  const doc = await call("doc_set", { id, title: "Plan [v1]", text: "# Plan\n\nShip **it** at [home](https://example.org)." });
  assert.deepEqual(relay.sent.map((e) => e.kind), [9007, 9000, 9000, 45010]);
  const { roles, meta } = relay.channels.get(doc.channel);
  assert.deepEqual([...roles], [[agent, "member"], [owner, "owner"]]);
  assert.deepEqual(meta.tags.slice(1, 5), [["private"], ["t", "system"], ["t", "buzz.docs"], ["t", `buzz.docs.${id}`]]);
  assert.deepEqual(relay.sent[3].tags, [
    ["ar", "1"], ["d", id], ["h", doc.channel], ["type", "buzz.doc"], ["op", "create"],
    ["title", "Plan [v1]"], ["doc", "1"], ["preview", "Plan Ship it at home.", ""],
  ]);
  assert.deepEqual(parseDocUrl(doc.link), { id, channel: doc.channel, community: "https://relay.test:8446" });
  assert.equal(doc.message, `[Plan \\[v1\\]](<${doc.link}>)`);
  assert.deepEqual(await call("doc_get", { url: doc.link }), doc);
  // A retry with the same id and content is the same doc.
  assert.deepEqual(await call("doc_set", { id, title: "Plan [v1]", text: doc.markdown }), doc);
  assert.equal(relay.channels.size, 1);
  await assert.rejects(call("doc_set", { id, title: "Other", text: "x" }), /did not confirm your content/);
});

test("a creation that stopped halfway is picked up, and nothing is written until access is right", async (t) => {
  const { relay, call } = await setup(t);
  const id = randomUUID();
  relay.refuse = (e) => (e.kind === 9000 ? [403, { error: "no" }] : undefined);
  await assert.rejects(call("doc_set", { id, title: "T", text: "secret" }), new RegExp(`reuse id ${id}`));
  assert.equal(relay.revisions.length, 0);
  relay.refuse = () => undefined;
  const doc = await call("doc_set", { id, title: "T", text: "secret" });
  assert.equal(relay.channels.size, 1);
  assert.equal(relay.channels.get(doc.channel).roles.get(owner), "owner");
});

test("a bad draft makes no channel", async (t) => {
  const { relay, call } = await setup(t);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: " ", text: "x" }), /title/);
  await assert.rejects(call("doc_set", { id: randomUUID(), title: "T", text: "é".repeat(131_073) }), /256 KiB/);
  await assert.rejects(call("doc_set", { id: "nope", title: "T", text: "x" }), /UUID/);
  assert.equal(relay.sent.length, 0);
});

test("edits need the current revision, and conflicts return the latest content", async (t) => {
  const { relay, call } = await setup(t);
  const v1 = await call("doc_set", { id: randomUUID(), title: "T", text: "one" });
  const at = { id: v1.id, channel: v1.channel };
  const v2 = await call("doc_set", { ...at, revision: v1.revision, title: "T", text: "two" });
  assert.deepEqual(relay.revisions[1].tags.filter(([k]) => k === "prev" || k === "op"), [["op", "update"], ["prev", v1.revision]]);
  await assert.rejects(call("doc_set", { ...at, revision: v1.revision, title: "T", text: "late" }), /"markdown":"two"/);
  await assert.rejects(call("doc_set", { ...at, title: "T", text: "x" }), /revision is required/);
  // The relay refuses it because someone saved between the read and the write.
  relay.refuse = (e) => (e.kind === 45010 ? [409, { error: "conflict: artifact head changed" }] : undefined);
  await assert.rejects(call("doc_set", { ...at, revision: v2.revision, title: "T", text: "race" }), /Keep your proposed text/);
});

test("history, trash and restore", async (t) => {
  const { call } = await setup(t);
  const v1 = await call("doc_set", { id: randomUUID(), title: "T", text: "one" });
  const at = { id: v1.id, channel: v1.channel };
  await assert.rejects(call("doc_delete", { ...at, revision: v1.revision, restore: true, title: "T", text: "one" }), /not deleted/);
  const gone = await call("doc_delete", { ...at, revision: v1.revision });
  assert.equal(gone.deleted, true);
  assert.deepEqual((await call("doc_get")).docs, []);
  await assert.rejects(call("doc_set", { ...at, revision: gone.revision, title: "T", text: "x" }), /restore:true/);
  const history = await call("doc_history", { ...at, metadataOnly: true });
  assert.deepEqual(history.revisions.map((r) => [r.revision, r.markdown]), [[gone.revision, undefined], [v1.revision, undefined]]);
  assert.equal((await call("doc_history", { ...at, revision: v1.revision })).markdown, "one");
  const back = await call("doc_delete", { ...at, revision: gone.revision, restore: true, title: "T", text: "one" });
  assert.equal(back.deleted, false);
});

test("lists and searches by title, and ignores channels that aren't a doc's own", async (t) => {
  const { relay, call } = await setup(t);
  for (const title of ["Alpha plan", "Beta"]) await call("doc_set", { id: randomUUID(), title, text: "x" });
  const shared = randomUUID();
  relay.channels.set(shared, { roles: new Map(), meta: { id: "f".repeat(64), kind: 39000, created_at: 1, tags: [["d", shared], ["private"], ["t", "system"], ["t", "buzz.other"]] } });
  assert.deepEqual((await call("doc_get")).docs.map((d) => d.title).sort(), ["Alpha plan", "Beta"]);
  const found = await call("doc_get", { q: "ALPHA" });
  assert.deepEqual([found.docs.length, found.more], [1, false]);
  await assert.rejects(call("doc_get", { q: "x", id: shared }), /not both/);
});

test("links from another community or another page are refused", async (t) => {
  const { call } = await setup(t);
  const { link } = await call("doc_set", { id: randomUUID(), title: "T", text: "x" });
  await assert.rejects(call("doc_get", { url: link.replace("relay.test", "other.test") }), /belongs to https:\/\/other\.test:8446/);
  await assert.rejects(call("doc_get", { url: link.replace("page=docs", "page=x") }), /valid doc URL/);
  assert.equal(communityOrigin("wss://Relay.test/"), "https://relay.test");
});

test("only well-formed doc events count, and unknown tags survive an edit", () => {
  const at = { id: randomUUID(), channel: randomUUID() };
  const event = { id: "1".repeat(64), ...docTemplate(at, { title: "T", markdown: "x" }) };
  event.tags.push(["icon", "🗒"]);
  const doc = parseDoc(event);
  assert.ok(docTemplate(at, { title: "T", markdown: "y" }, doc).tags.some(([k, v]) => k === "icon" && v === "🗒"));
  assert.equal(parseDoc({ ...event, tags: [...event.tags, ["d", randomUUID()]] }), undefined);
  assert.equal(parseDoc({ ...event, kind: 1 }), undefined);
});

test("sandboxed agents get every Docs tool", () => {
  for (const { name } of DOC_TOOLS) assert.ok(isAllowedSandboxTool(name), name);
});
