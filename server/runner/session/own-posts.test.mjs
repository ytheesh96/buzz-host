import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Inbox } from "../intake/inbox.mjs";
import { createReplyFallback } from "./fallback.mjs";
import { OwnPosts } from "./own-posts.mjs";

const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const CHANNEL = "22222222-2222-4222-8222-222222222222";
const START = 1_796_000_000;
const quiet = { warn() {}, log() {} };
let count = 0;
const id = () => (++count).toString(16).padStart(64, "0");
const question = (at) => ({ id: id(), pubkey: OWNER, kind: 9, created_at: at, tags: [["h", CHANNEL], ["p", AGENT]], content: "?" });
const answer = (at, tags = []) => ({ id: id(), pubkey: AGENT, kind: 9, created_at: at, tags: [["h", CHANNEL], ...tags], content: "!" });

/** One runner in one chat. `turn(events)` runs a turn that only writes its answer; resolves to whether that was posted. */
function chat({ inbox, relay = [], startedAt = START } = {}) {
  const clock = { now: startedAt * 1000 };
  const ownPosts = new OwnPosts({ agentPubkey: AGENT, clock: () => clock.now, ...(inbox ? { answeredFrom: (event) => inbox.answeredFrom(event) } : {}) });
  const failures = [];
  const fallback = createReplyFallback({
    relay: { async query(filter) { if (failures.length) throw failures.shift(); return relay.filter((event) => event.created_at >= filter.since); } },
    agentPubkey: AGENT,
    ownPosts,
    post: (channelId) => ownPosts.byRunner(channelId, (async () => {
      const event = answer(Math.floor(clock.now / 1000));
      relay.push(event);
      return event.id;
    })()),
    log: quiet,
    sleep: async () => {},
  });
  return {
    clock, ownPosts, relay, failures,
    hear(event) { relay.push(event); ownPosts.saw(event); },
    async turn(events, during = () => {}) {
      const mark = ownPosts.begin(CHANNEL, events);
      await during();
      const posted = await fallback({ scope: { key: CHANNEL, channelId: CHANNEL }, batch: { events }, result: { text: "text" }, mark });
      ownPosts.end(CHANNEL);
      return posted;
    },
  };
}

test("a turn tried again counts what its first try posted; the next question's turn doesn't", async () => {
  const { turn, hear, clock } = chat();
  const first = question(START);
  hear(answer(START));
  assert.equal(await turn([first], () => hear(answer(START))), false);
  clock.now += 3_600_000; // the usage limit is over
  assert.equal(await turn([first]), false, "answered in its first try");
  assert.equal(await turn([first, question(START)]), true, "a new question that came along isn't");
});

test("a post the relay tells of late: one from an earlier second isn't this turn's", async () => {
  const { turn, relay, clock, ownPosts } = chat();
  const late = answer(START + 5);
  relay.push(late);
  clock.now += 6_000;
  assert.equal(await turn([question(START + 5)], () => { ownPosts.saw(late); }), true);
});

test("while the runner is saying something itself, the check waits for its id", async () => {
  const { turn, hear, ownPosts } = chat();
  const notice = answer(START);
  let sent;
  const sending = new Promise((resolve) => { sent = resolve; });
  assert.equal(await turn([question(START)], () => {
    void ownPosts.byRunner(CHANNEL, sending);
    hear(notice);
    setTimeout(() => sent(notice.id), 20);
  }), true);
});

test("rate-limited to the end, a post heard live still counts", async () => {
  const { turn, hear, failures } = chat();
  failures.push(...Array.from({ length: 50 }, () => new Error("rate-limited: quota exceeded; retry in 3s")));
  assert.equal(await turn([question(START)], () => hear(answer(START))), false);
});

test("after a restart, a post from before counts only for a message whose turn had begun by then", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "own-posts-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const clock = { now: START * 1000 };
  const begun = question(START - 60);
  const waiting = question(START - 60);
  const before = await new Inbox({ agentDir: dir, clock: () => clock.now, log: quiet }).load();
  before.since -= 3_600;
  before.accept(begun);
  before.accept(waiting);
  await before.begin([begun.id]);
  await before.close();

  clock.now += 20_000;
  const inbox = await new Inbox({ agentDir: dir, clock: () => clock.now, log: quiet }).load();
  for (const event of [begun, waiting]) { inbox.accept(event); await inbox.begin([event.id]); }
  // One post from before the turn of `begun` began, though after it was sent.
  const old = chat({ inbox, relay: [answer(START - 30)], startedAt: START + 20 });
  assert.equal(await old.turn([begun]), true, "an answer to something else");
  const during = chat({ inbox, relay: [answer(START + 5)], startedAt: START + 20 });
  assert.equal(await during.turn([begun]), false, "posted in the turn that was cut short");
  assert.equal(await during.turn([waiting]), true, "never begun, so not answered");
  await inbox.close();
});
