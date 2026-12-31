// People and a relay for the tests of plugin tools and for plugin-tools/check.mjs:
// Buzz's HTTP API in memory, signing its channel records as the real one does.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { signEvent } from "../attention-relay.mjs";
import { schnorr, bytesToHex, hexToBytes } from "../noble.mjs";

export const tag = (e, name) => e.tags.find(([k]) => k === name)?.[1];

export function person() {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
}
/** NIP-OA: the owner's signature that `agent` is theirs. */
export const attest = (owner, agent) => {
  const digest = createHash("sha256").update(`nostr:agent-auth:${agent}:`).digest();
  return ["auth", owner.pubkey, "", bytesToHex(schnorr.sign(new Uint8Array(digest), hexToBytes(owner.secret)))];
};

/** The relay's channels, roles and artifact chains, as far as Docs uses them. */
export function fakeRelay({ summaries = false } = {}) {
  const self = person();
  const channels = new Map(); // id -> { creator, tags, roles, at }
  const revisions = [];
  const sent = [];
  const state = { self, channels, revisions, sent, reads: [], refuse: () => undefined, before: async () => {}, summaries };
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  const headOf = (h, d) => revisions.filter((e) => tag(e, "h") === h && tag(e, "d") === d).at(-1);
  const record = (kind, id, tags, at) => signEvent(self.secret, { kind, content: "", tags: [["d", id], ...tags], created_at: at });
  const meta = (id, c) => record(39000, id, [["name", c.name], ["private"], ...c.tags, ["P", c.creator]], c.at);
  const roster = (id, c) => record(39002, id, [...c.roles].map(([p, role]) => ["p", p, "", role]), c.at);
  const admins = (id, c) => record(39001, id, [...c.roles].filter(([, role]) => role === "owner").map(([p, role]) => ["p", p, role]), c.at);

  function post(event) {
    const h = tag(event, "h");
    const c = channels.get(h);
    if (event.kind === 9007) {
      if (c) return [409, { error: "duplicate: channel already exists" }];
      channels.set(h, {
        name: tag(event, "name"), creator: event.pubkey, at: event.created_at, roles: new Map([[event.pubkey, "owner"]]),
        tags: [["t", tag(event, "channel_type")], ...event.tags.filter(([k]) => k === "t")],
      });
    } else if (event.kind === 9000) {
      if (c?.roles.get(event.pubkey) !== "owner") return [403, { error: "restricted" }];
      c.roles.set(tag(event, "p"), tag(event, "role"));
    } else {
      if (!c?.roles.has(event.pubkey)) return [403, { error: "restricted" }];
      if (headOf(h, tag(event, "d"))?.id !== tag(event, "prev")) return [409, { error: "conflict: artifact head changed" }];
      revisions.push(event);
    }
    sent.push(event);
    return [200, { accepted: true, message: "" }];
  }
  function find(f, reader) {
    const mine = [...channels].filter(([, c]) => c.roles.has(reader));
    const wanted = (id, c) =>
      (!f["#d"] || f["#d"].includes(id)) && (!f["#P"] || f["#P"].includes(c.creator)) &&
      (!f["#t"] || f["#t"].every((v) => c.tags.some(([, t]) => t === v)));
    const lists = { 39000: meta, 39001: admins, 39002: roster };
    if (Object.hasOwn(lists, f.kinds[0])) return mine.filter(([id, c]) => wanted(id, c)).map(([id, c]) => lists[f.kinds[0]](id, c));
    const open = revisions.filter((e) => mine.some(([id]) => id === tag(e, "h")) && (!f["#h"] || f["#h"].includes(tag(e, "h"))));
    if (f.ids) return open.filter((e) => f.ids.includes(e.id));
    const chain = open.filter((e) => !f["#d"] || f["#d"].includes(tag(e, "d")));
    if (f.artifact === "history") return chain.reverse().slice(f.offset, f.offset + f.limit);
    return chain.filter((e) => headOf(tag(e, "h"), tag(e, "d")) === e);
  }
  /** The compact history, with its opaque cursor. */
  function summarize({ query, cursor }, reader) {
    let rows = find({ ...query, artifact: "history", offset: 0, limit: Infinity }, reader);
    if (cursor) rows = rows.slice(rows.findIndex((e) => cursor.endsWith(e.id)) + 1);
    return rows.slice(0, query.limit).map((e) => ({
      artifactId: tag(e, "d"), channelId: tag(e, "h"), artifactType: "buzz.doc", revision: e.id, editor: e.pubkey, createdAt: e.created_at,
      deleted: tag(e, "op") === "delete", title: tag(e, "title") ?? null, preview: null, previousRevision: tag(e, "prev") ?? null, cursor: `${e.created_at}:${e.id}`,
    }));
  }
  state.fetch = async (url, init) => {
    if (init.headers.accept) return reply(200, { self: self.pubkey, ...(summaries ? { artifacts: { summary: { version: 1 } } } : {}) });
    const reader = JSON.parse(Buffer.from(init.headers.authorization.slice(6), "base64")).pubkey;
    const body = JSON.parse(init.body);
    await state.before(url, body);
    if (url.endsWith("/events")) return reply(...(state.refuse(body) ?? post(body)));
    state.reads.push(...body);
    if (body[0].artifact === "summary") return reply(200, { summaries: summarize(body[0], reader) });
    return reply(200, body.flatMap((f) => find(f, reader)));
  };
  return state;
}

/** Puts an agent of `owner` in `dataDir`, as buzz-host keeps them. */
export async function addAgent(dataDir, owner, meta = {}) {
  const agent = person();
  await fs.mkdir(path.join(dataDir, agent.pubkey));
  const write = (name, text) => fs.writeFile(path.join(dataDir, agent.pubkey, name), text);
  await write("meta.json", JSON.stringify({ owner: owner.pubkey, community: "wss://relay.test:8446", ...meta }));
  await write("key", agent.secret);
  await write("auth.json", JSON.stringify(attest(owner, agent.pubkey)));
  return agent;
}

/** A Solo chat of `owner` with `agent` in `relay`. -> its id */
export function soloChat(relay, owner, agent) {
  const id = crypto.randomUUID();
  relay.channels.set(id, { name: "Chat", creator: owner.pubkey, at: 1, roles: new Map([[owner.pubkey, "owner"], [agent.pubkey, "member"]]), tags: [["t", "stream"], ["t", "buzz.solo"]] });
  return id;
}

/** A made-up `gh` in `dir`: keeps what it was asked in gh.log, and answers for one pull request. */
export async function fakeGh(dir) {
  const checks = [["build", "SUCCESS"], ["tests", "FAILURE"]].map(([name, conclusion]) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion }));
  const none = { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, hasPreviousPage: false } };
  const pullRequest = {
    id: "PR_1", number: 7, state: "OPEN", isDraft: false, title: "Add a kettle", body: "", bodyHTML: "", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
    mergeStateStatus: "BLOCKED", headRefOid: "a".repeat(40), author: { login: "example" }, baseRefName: "main", headRefName: "kettle", additions: 3, deletions: 1, changedFiles: 1,
    files: none, reviewDecision: "REVIEW_REQUIRED", latestOpinionatedReviews: none, reviewRequests: none, reviews: none, comments: none, reviewThreads: none,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { totalCount: 2, nodes: checks } } } }] },
  };
  const answer = { data: { viewer: { login: "example" }, r0: { viewerDefaultMergeMethod: "SQUASH", squashMergeAllowed: true, pullRequest } } };
  const log = path.join(dir, "gh.log");
  await fs.writeFile(path.join(dir, "answer.json"), JSON.stringify(answer));
  await fs.writeFile(path.join(dir, "gh"), `#!/bin/sh\n{ echo "$@"; cat; echo; } >> "${log}"\ncat "${dir}/answer.json"\n`, { mode: 0o755 });
  return { log: () => fs.readFile(log, "utf8").catch(() => "") };
}

/** A made-up `gh` in `dir` for watches: any pull request there is, as `set` says it is now. */
export async function fakePulls(dir) {
  const file = path.join(dir, "pulls.json");
  const now = { login: "example", id: "U_example", signedOut: false, down: false, ownerDown: false, pulls: {} };
  const save = async () => {
    await fs.writeFile(`${file}.new`, JSON.stringify(now));
    await fs.rename(`${file}.new`, file);
  };
  await save();
  await fs.writeFile(path.join(dir, "gh"), `#!${process.execPath}
import("node:fs").then(({ appendFileSync, readFileSync, writeFileSync }) => {
  const { query, variables = {} } = JSON.parse(readFileSync(0, "utf8"));
  appendFileSync(${JSON.stringify(path.join(dir, "queries.log"))}, JSON.stringify(query) + "\\n");
  appendFileSync(${JSON.stringify(path.join(dir, "gh.log"))}, (variables.ids ? "text" : "pulls " + Object.keys(variables).filter((key) => key[0] === "p").map((key) => variables[key])) + "\\n");
  const now = JSON.parse(readFileSync(${JSON.stringify(file)}, "utf8"));
  if (now.signedOut) { console.error("To get started with GitHub CLI, please run:  gh auth login"); process.exit(4); }
  if (now.down) { console.error("error connecting to api.github.com"); process.exit(1); }
  const comments = Object.values(now.pulls).flatMap((pull) => pull.said ?? []);
  if (variables.ids)
    return console.log(JSON.stringify({ data: { nodes: variables.ids.map((id) => {
      const { by, text } = comments.find((one) => one.id === id);
      return { __typename: "IssueComment", id, author: { __typename: "User", login: by }, body: text, url: "https://github.com/example-org/demo/pull/7#" + id };
    }) } }));
  // The question whose a pull request is (plugin-tools.mjs ownPulls) can go wrong by itself.
  const asksOwner = query.includes("headRepository{owner{id}}");
  const fails = asksOwner && now.ownerFails?.shift();
  if (fails) writeFileSync(${JSON.stringify(file)}, JSON.stringify(now));
  if (fails === "hangs") return void setTimeout(() => {}, 60_000);
  if (fails === "half") return console.log('{"data":{"viewer":');
  if (asksOwner && (now.ownerDown || fails)) { console.error("error connecting to api.github.com"); process.exit(1); }
  const owner = (id) => (id === null ? null : { owner: { id } });
  const data = { viewer: { login: now.login, id: now.id } };
  const errors = [];
  for (const [key, number] of Object.entries(variables).filter(([key]) => key[0] === "p")) {
    const pull = now.pulls[number] ?? {}; // proto-safe: a number
    const alias = "r" + key.slice(1);
    if (pull.gone) { data[alias] = { pullRequest: null }; errors.push({ type: "NOT_FOUND", path: [alias], message: "Could not resolve to a PullRequest with the number of " + number + "." }); continue; }
    const checks = Object.entries(pull.checks ?? { tests: "SUCCESS" }).map(([name, conclusion]) => ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion }));
    data[alias] = { ...owner(pull.base ?? "U_example"), pullRequest: { ...(asksOwner ? { author: pull.by === null ? {} : { id: pull.by ?? "U_example" } } : {}), headRepository: owner(pull.from === undefined ? "U_example" : pull.from),
      state: pull.state ?? "OPEN", title: "Add a kettle", isDraft: false, mergeStateStatus: pull.merge ?? "BLOCKED", headRefOid: (pull.head ?? "a").repeat(40), reviewDecision: pull.decision ?? "REVIEW_REQUIRED",
      latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: false } }, reviews: { nodes: [] }, comments: { nodes: (pull.said ?? []).map(({ id }) => ({ id })) },
      isInMergeQueue: false, autoMergeRequest: null, reviewThreads: { totalCount: 0, nodes: [] }, ...pull.more,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: checks.some((one) => !one.conclusion) ? "PENDING" : checks.every((one) => one.conclusion === "SUCCESS") ? "SUCCESS" : "FAILURE", contexts: { totalCount: checks.length, nodes: checks } } } }] },
    } };
  }
  console.log(JSON.stringify({ data, ...(errors.length ? { errors } : {}) }));
  if (errors.length) { console.error("gh: " + errors[0].message); process.exitCode = 1; }
});
`, { mode: 0o755 });
  return {
    /** `change`: signedOut, down, ownerDown, id. ownerFails: how the next questions go wrong, one
     * each: "down", "hangs", "half". */
    all: (change) => (Object.assign(now, change), save()),
    /** `base`, `from`: ids of the accounts its repository and its branch's belong to. `by`: of who
     * opened it; null: an app. */
    set: (number, change) => ((now.pulls[number] = { ...now.pulls[number], ...change }), save()), // proto-safe: a number
    /** What it was asked, a line for each start. */
    log: async () => (await fs.readFile(path.join(dir, "gh.log"), "utf8").catch(() => "")).split("\n").filter(Boolean),
    /** The queries themselves. */
    queries: async () => (await fs.readFile(path.join(dir, "queries.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}
