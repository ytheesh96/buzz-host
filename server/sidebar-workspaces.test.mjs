// node --test server/sidebar-workspaces.test.mjs
// The owner's sidebar Workspaces: whose turn may ask, what the request the
// owner's app gets proves, one app at a time, and requests that outlive a
// closed app or a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ADMIN_ONLY_METHODS, assertMethodAllowed } from "./auth.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "./noble.mjs";
import { FIXED_TEXT, OUTSIDE, recordTurnAuthor } from "./runner/session/chat-settings.mjs";
import { createSidebarWorkspaces } from "./sidebar-workspaces.mjs";

const CHAT = "123e4567-e89b-42d3-a456-426614174000";
const THREAD = `${CHAT}_${"f".repeat(64)}`;
const OTHERS = "123e4567-e89b-42d3-a456-426614174111";
const COMMUNITY = "wss://relay.example.com";

function keypair() {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
}
const hash = (text) => sha256(new TextEncoder().encode(text));

async function host(t, { limits = {} } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-sidebar-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, "agents");
  const owner = keypair();
  const friend = keypair();
  async function addAgent(by, meta = {}) {
    const agent = keypair();
    const dir = path.join(dataDir, agent.pubkey);
    await fs.mkdir(dir, { recursive: true });
    const seal = bytesToHex(schnorr.sign(hash(`nostr:agent-auth:${agent.pubkey}:`), hexToBytes(by.secret)));
    await fs.writeFile(path.join(dir, "key"), `${agent.secret}\n`);
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", by.pubkey, "", seal]));
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ pubkey: agent.pubkey, owner: by.pubkey, community: COMMUNITY, ...meta }));
    await fs.writeFile(
      path.join(dir, "turn-authors.json"),
      JSON.stringify({ [THREAD]: { author: owner.pubkey, eventId: "e".repeat(64) }, [OTHERS]: { author: friend.pubkey, eventId: "e".repeat(64) } }),
    );
    return agent;
  }
  const start = () =>
    createSidebarWorkspaces({ dataDir, file: path.join(tmp, "requests.json"), limits: { waitOpenMs: 2_000, waitClosedMs: 30, ...limits } });
  const workspaces = start();
  const call = async (agent, name, args = {}, chat = THREAD, on = workspaces) =>
    JSON.parse(await on.call(agent.pubkey, name, { ...args, chat }));
  const next = (by = owner, waitMs = 0, on = workspaces) => on.next({ owner: by.pubkey, community: "https://relay.example.com/", waitMs });
  return { tmp, owner, friend, addAgent, workspaces, start, call, next };
}

test("only a turn the owner started may ask; a sandboxed agent never", async (t) => {
  const h = await host(t);
  const agent = await h.addAgent(h.owner);
  for (const chat of [OTHERS, CHAT, "", "constructor"])
    await assert.rejects(h.call(agent, "workspace_create", { name: "Work" }, chat), /turn they started/);
  const friends = await h.addAgent(h.friend);
  await assert.rejects(h.call(friends, "workspace_list"), /turn they started/);
  const sandboxed = await h.addAgent(h.owner, { runner: "docker" });
  await assert.rejects(h.call(sandboxed, "workspace_list"), /sandboxed/);
  await assert.rejects(h.workspaces.check(sandboxed.pubkey), /sandboxed/);
  assert.deepEqual(await h.next(), { request: null });
});

test("a plugin's wake may not ask; the timer after one without outside text may", async (t) => {
  const h = await host(t);
  const agent = await h.addAgent(h.owner);
  const wake = (observed) => recordTurnAuthor(path.join(h.tmp, "agents", agent.pubkey), THREAD, [], agent.pubkey, Date.now(), h.owner.pubkey, { observed });
  await wake([{ id: "7".repeat(64), pubkey: OUTSIDE, kind: FIXED_TEXT }]);
  await assert.rejects(h.call(agent, "workspace_create", { name: "Work" }), /turn they started/);
  await wake([]);
  await assert.doesNotReject(h.call(agent, "workspace_create", { name: "Work" }));
  await wake([{ id: "8".repeat(64), pubkey: OUTSIDE, kind: 9 }]);
  await wake([]);
  await assert.rejects(h.call(agent, "workspace_create", { name: "More" }), /turn they started/);
});

test("a machine's guests and linked machines can't take or answer requests", () => {
  for (const method of ["workspaces.next", "workspaces.answer"]) {
    assert.ok(ADMIN_ONLY_METHODS.has(method));
    for (const role of ["guest", "delegate"]) assert.throws(() => assertMethodAllowed({ authenticated: true, role }, method), /not permitted/);
    assert.throws(() => assertMethodAllowed({}, method), /Authentication/);
  }
});

test("the owner's app gets a request it can verify, and its answer is the tool's result", async (t) => {
  const h = await host(t, { limits: { waitClosedMs: 5_000 } });
  const agent = await h.addAgent(h.owner);
  const call = h.call(agent, "workspace_create", { name: " Work ", folders: ["/srv/code"], instructions: "Be brief." });
  // Someone else's app, on this machine or in this community, gets nothing.
  assert.deepEqual(await h.next(h.friend), { request: null });
  const { request } = await h.next(h.owner, 1_000);
  const { event } = request;
  const signed = [0, event.pubkey, event.created_at, event.kind, event.tags, event.content];
  assert.equal(event.id, bytesToHex(hash(JSON.stringify(signed))));
  assert.ok(schnorr.verify(hexToBytes(event.sig), hexToBytes(event.id), hexToBytes(event.pubkey)));
  assert.equal(event.pubkey, agent.pubkey);
  const auth = event.tags.find(([name]) => name === "auth");
  assert.equal(auth[1], h.owner.pubkey);
  assert.deepEqual(JSON.parse(event.content), { op: "create", name: "Work", icon: "", folders: ["/srv/code"], instructions: "Be brief." });

  const result = { status: "created", workspace: { id: "w1", name: "Work" } };
  const answer = (by, lease) => h.workspaces.answer({ owner: by.pubkey, id: request.id, lease, result });
  assert.deepEqual(await answer(h.friend, request.lease), { accepted: false });
  assert.deepEqual(await answer(h.owner, "guess"), { accepted: false });
  assert.deepEqual(await answer(h.owner, request.lease), { accepted: true });
  assert.deepEqual(await call, { requestId: request.id, ...result });
  assert.deepEqual(await h.next(), { request: null });
});

test("with the app closed a request waits, over a restart, and is done once when an app opens", async (t) => {
  const h = await host(t, { limits: { leaseMs: 150 } });
  const agent = await h.addAgent(h.owner);
  const waiting = await h.call(agent, "channel_move", { workspace: "Work" });
  assert.equal(waiting.status, "waiting");
  assert.match(waiting.note, /until your owner's Buzz app is open/);

  const reopened = h.start();
  const first = (await h.next(h.owner, 0, reopened)).request;
  assert.deepEqual(JSON.parse(first.event.content), { op: "file", channel: CHAT, workspace: "Work" });
  // The owner's other open app doesn't do it too,
  assert.deepEqual(await h.next(h.owner, 0, reopened), { request: null });
  // unless the first one never answers; then the late answer doesn't count.
  const second = (await h.next(h.owner, 2_500, reopened)).request;
  assert.equal(second.id, first.id);
  const answer = (lease) =>
    reopened.answer({ owner: h.owner.pubkey, id: first.id, lease, result: { status: "filed", workspace: { id: "w1", name: "Work" } } });
  assert.deepEqual(await answer(first.lease), { accepted: false });
  assert.deepEqual(await answer(second.lease), { accepted: true });
  assert.deepEqual(reopened.status(first.id), { status: "filed", name: "Work" });
});

test("a chat others can read isn't told any Workspace's name", async (t) => {
  const h = await host(t);
  const agent = await h.addAgent(h.owner);
  await h.call(agent, "workspace_create", { name: "Secret plan" });
  const create = (await h.next()).request;
  await h.workspaces.answer({ owner: h.owner.pubkey, ...create, result: { error: "No Workspace is called “Secret plan”." } });

  const answerList = async (result) => {
    const call = h.call(agent, "workspace_list");
    const { request } = await h.next(h.owner, 1_000);
    await h.workspaces.answer({ owner: h.owner.pubkey, ...request, result });
    return call;
  };
  const refused = await answerList({ error: "Other people can read this chat." });
  assert.equal(refused.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(refused), /Secret plan/);
  const listed = await answerList({ status: "listed", workspaces: [{ id: "w1", name: "Work" }] });
  assert.deepEqual(listed.workspaces, [{ id: "w1", name: "Work" }]);
  assert.equal(listed.recent[0].about, "Secret plan");
  // The list itself is never kept.
  assert.doesNotMatch(await fs.readFile(path.join(h.tmp, "requests.json"), "utf8"), /"w1"/);
});

test("an agent renames, orders and removes only the Workspaces it created, proving each", async (t) => {
  const h = await host(t, { limits: { waitClosedMs: 5_000 } });
  const agent = await h.addAgent(h.owner);
  const other = await h.addAgent(h.owner);
  /** Has the owner's app answer the next request with `result(request, content)`. */
  async function app(result) {
    const { request } = await h.next(h.owner, 1_000);
    const content = JSON.parse(request.event.content);
    await h.workspaces.answer({ owner: h.owner.pubkey, id: request.id, lease: request.lease, result: result(request, content) });
    return content;
  }
  const uuid = (id) => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
  async function create(by, name) {
    const call = h.call(by, "workspace_create", { name });
    let event;
    await app((request) => ((event = request.event), { status: "created", workspace: { id: uuid(request.id), name } }));
    return { ...(await call).workspace, event };
  }
  const work = await create(agent, "Work");
  const theirs = await create(other, "Theirs");

  // Not its own: the owner's, another agent's, or one only said to exist.
  for (const workspace of ["mine", theirs.id, "Theirs"])
    await assert.rejects(h.call(agent, "workspace_rename", { workspace, name: "X" }), /isn't a Workspace you created/);
  await assert.rejects(h.call(agent, "workspace_order", { workspaces: [work.id, theirs.id] }), /isn't a Workspace you created/);

  const renaming = h.call(agent, "workspace_rename", { workspace: "work", name: "Jobs" });
  const asked = await app((_, content) => ({ status: "renamed", workspace: { id: content.workspace, name: content.name } }));
  // The app checks that this is the agent's own request that made it.
  assert.deepEqual(asked, { op: "rename", workspace: work.id, name: "Jobs", proof: work.event });
  assert.deepEqual(await renaming, { workspace: { id: work.id, name: "Jobs" }, requestId: (await renaming).requestId, status: "renamed" });

  // After a restart it still knows them, by their new name.
  const reopened = h.start();
  const ordering = h.call(agent, "workspace_order", { workspaces: ["Jobs"], at: "bottom" }, THREAD, reopened);
  const { request } = await h.next(h.owner, 1_000, reopened);
  assert.deepEqual(JSON.parse(request.event.content), { op: "order", workspaces: [work.id], proofs: [work.event], at: "bottom" });
  await reopened.answer({ owner: h.owner.pubkey, id: request.id, lease: request.lease, result: { status: "ordered" } });
  assert.equal((await ordering).status, "ordered");

  const removing = h.call(agent, "workspace_remove", { workspace: work.id }, THREAD, reopened);
  const removal = (await h.next(h.owner, 1_000, reopened)).request;
  assert.deepEqual(JSON.parse(removal.event.content), { op: "remove", workspace: work.id, proof: work.event });
  await reopened.answer({ owner: h.owner.pubkey, id: removal.id, lease: removal.lease, result: { status: "removed" } });
  const removed = await removing;
  assert.deepEqual(removed.workspace, { id: work.id });
  assert.match(removed.note, /went back/);
  await assert.rejects(h.call(agent, "workspace_remove", { workspace: work.id }, THREAD, reopened), /isn't a Workspace you created/);
});
