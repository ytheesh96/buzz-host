import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  escapeAttribute,
  escapeSemanticText,
  normalizeSemanticSection,
  semanticSection,
  semanticSectionWithAttributes,
} from "./prompt/framing.mjs";
import { bech32Npub, formatEventBlock, formatPrompt, formatSteerMessage, formatTimestamp } from "./prompt/format.mjs";
import { MINI_APPS_GUIDE, MINI_APPS_NOTE, SESSION_MODEL_FILES, appendReplyFallbackNote, appendSessionModel, framedSystemPrompt, loadBasePrompt } from "./prompt/system.mjs";
import { REPLY_FALLBACK_NOTE } from "./session/fallback.mjs";
import { runnerBasePrompt, standingContextFor } from "./main.mjs";
import {
  NO_SCHEDULER_OFF,
  NO_SCHEDULER_ON,
  OWNER_REVIEW_DRAFTS_NOTE,
  attentionNote,
  buildHandoffHistory,
  createTurnNotes,
  mapLaptopPath,
  workspaceNote,
} from "./prompt/notes.mjs";

const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const CHANNEL = "11111111-1111-4111-8111-111111111111";
const ROOT = "c".repeat(64);
const EV1 = "1".repeat(64);
const EV2 = "2".repeat(64);
const EV3 = "3".repeat(64);

function makeEvent(overrides = {}) {
  return {
    id: EV1,
    pubkey: OWNER,
    kind: 9,
    created_at: 1_700_000_000,
    name: "Vaitheesh",
    content: "Ship PR 3a",
    tags: [["h", CHANNEL], ["p", AGENT]],
    ...overrides,
  };
}

test("framing: semantic sections, attribute escaping, and legacy normalization", () => {
  assert.equal(semanticSection("context", "hello"), "<context>\nhello\n</context>");
  assert.equal(
    semanticSectionWithAttributes("buzz-event", { type: 'msg "1" <x>' }, "body"),
    '<buzz-event type="msg &quot;1&quot; &lt;x&gt;">\nbody\n</buzz-event>',
  );
  assert.equal(escapeSemanticText("<tag>&</tag>"), "&lt;tag&gt;&amp;&lt;/tag&gt;");
  assert.equal(escapeAttribute('a"b'), "a&quot;b");
  assert.equal(normalizeSemanticSection("base", "Base", "[Base]\nhi"), "<base>\nhi\n</base>");
  assert.equal(normalizeSemanticSection("base", "Base", "<base>\nhi\n</base>"), "<base>\nhi\n</base>");
  assert.throws(() => semanticSection("bad tag!", "x"), TypeError);
});

test("golden prompt: top-level channel mention preserves exact Appendix A field order", () => {
  const prompt = formatPrompt(
    {
      events: [makeEvent()],
      scope: { kind: "thread", channelId: CHANNEL, root: EV1, key: `${CHANNEL}_${EV1}` },
      channel: { id: CHANNEL, name: "Engineering" },
    },
    { firstTurn: true, basePrompt: "Base instructions", systemPrompt: "Agent instructions" },
  );

  const npubOwner = bech32Npub(OWNER);
  const npubAgent = bech32Npub(AGENT);
  const expectedEventBlock = [
    `Event ID: ${EV1}`,
    `Channel: Engineering (#${CHANNEL})`,
    `Kind: 9`,
    `From: Vaitheesh (npub: ${npubOwner}, hex: ${OWNER})`,
    `Time: 2023-11-14T22:13:20+00:00`,
    `Content: Ship PR 3a`,
    `Tags: [["h","${CHANNEL}"],["p","${AGENT}"]]`,
    `Parsed: mentions=[${npubAgent} (${AGENT})]`,
  ].join("\n");

  assert.equal(formatEventBlock(makeEvent(), { id: CHANNEL, name: "Engineering" }), expectedEventBlock);
  assert.ok(prompt.includes(`<buzz-event type="message">\n${expectedEventBlock}\n</buzz-event>`));
  assert.match(prompt, /<context>\nScope: thread\nSession scope: thread\nChannel: Engineering \(#11111111-1111-4111-8111-111111111111\)\nThread root: 1{64}/);
  assert.match(prompt, /--reply-to 1{64}/);
  assert.ok(prompt.includes("<base>\nBase instructions\n</base>"));
  assert.ok(prompt.includes("<agent-instructions>\nAgent instructions\n</agent-instructions>"));
});

test("golden prompt: buzz-acp parity for timestamps, named mentions, @mention tag, and steer framing", () => {
  assert.equal(formatTimestamp(1_700_000_000), "2023-11-14T22:13:20+00:00");
  const mention = makeEvent({ promptTag: "@mention", mentionNames: { [AGENT]: "Giraffe" } });
  const prompt = formatPrompt({
    events: [mention],
    scope: { kind: "thread", channelId: CHANNEL, root: EV1, key: `${CHANNEL}_${EV1}` },
    channel: { id: CHANNEL, name: "Engineering" },
  });
  assert.ok(prompt.includes('<buzz-event type="@mention">\nEvent ID: '));
  assert.ok(prompt.includes(`Parsed: mentions=[Giraffe (${AGENT})]`));
  assert.ok(!prompt.includes("Z\nContent:"), "no Z-suffixed timestamps");

  const steer = formatSteerMessage(makeEvent({ id: EV3, content: "also check CI", promptTag: "@mention" }), { id: CHANNEL, name: "Engineering" });
  assert.ok(steer.startsWith('<buzz-event type="@mention">\n'));
  assert.ok(steer.includes(`Event ID: ${EV3}`));
  assert.ok(steer.includes(`From: Vaitheesh (npub: ${bech32Npub(OWNER)}, hex: ${OWNER})`));
  assert.ok(steer.includes("Content: also check CI"));
  assert.ok(steer.endsWith("</buzz-event>"));
});

test("golden prompt: thread reply, thread context, and firstTurn=false omits base/system", () => {
  const ev = makeEvent({
    id: EV2,
    tags: [["h", CHANNEL], ["e", ROOT, "", "root"], ["e", EV1, "", "reply"], ["p", AGENT]],
    content: "Check line 42",
  });
  const prompt = formatPrompt(
    {
      events: [ev],
      scope: { kind: "thread", channelId: CHANNEL, root: ROOT, key: `${CHANNEL}_${ROOT}` },
      channel: { id: CHANNEL, name: "Dev" },
      conversationContext: { type: "thread", included: 2, total: 5, truncated: true, text: "earlier messages" },
    },
    { firstTurn: false, basePrompt: "SHOULD_NOT_APPEAR", systemPrompt: "SHOULD_NOT_APPEAR" },
  );
  assert.ok(prompt.includes('<thread-context included="2" total="5" truncated="true">\nearlier messages\n</thread-context>'));
  assert.ok(prompt.includes(`Thread root: ${ROOT}`));
  assert.ok(prompt.includes(`--reply-to ${ROOT}`));
  assert.ok(prompt.includes(`Parsed: parent=${EV1}, root=${ROOT},`));
  assert.ok(!prompt.includes("SHOULD_NOT_APPEAR"));
});

test("golden prompt: DM conversation scope and top-level vs threaded DM hints", () => {
  const dmTop = formatPrompt({
    events: [makeEvent({ name: "", tags: [["p", AGENT]] })],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL, type: "dm" },
  });
  assert.match(dmTop, /Scope: dm\nSession scope: dm conversation/);
  assert.ok(dmTop.includes("Use `buzz messages get --channel <UUID>` for conversation context."));
  assert.ok(dmTop.includes(`From: ${bech32Npub(OWNER)} (hex: ${OWNER})`));

  const dmThread = formatPrompt({
    events: [makeEvent({ tags: [["e", ROOT, "", "root"], ["p", AGENT]] })],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL, type: "dm" },
  });
  assert.ok(dmThread.includes(`Thread root: ${ROOT}`));
  assert.ok(dmThread.includes(`--reply-to ${ROOT}`));
});

test("golden prompt: Solo chat emits top-level reply WITHOUT --reply-to instruction", () => {
  const solo = formatPrompt({
    events: [makeEvent()],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL, name: "Solo worker", labels: ["buzz.solo"] },
  });
  assert.match(solo, /Scope: channel\nSession scope: channel/);
  assert.ok(solo.includes("This channel is a Solo chat: one top-level conversation."));
  assert.ok(solo.includes("send `buzz messages send` WITHOUT `--reply-to`"));
});

test("golden prompt: wake (channel, thread, independent) and heartbeat turns", () => {
  const chWake = formatPrompt({
    events: [],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL },
    wake: { id: "w1", channel: CHANNEL, prompt: "Check CI status" },
  });
  assert.ok(chWake.includes("This turn was started by your Attention, not by a message."));
  assert.ok(chWake.includes(`Use \`buzz messages get --channel ${CHANNEL}\``));
  assert.ok(chWake.includes("<wake>\nCheck CI status\n</wake>"));

  const thWake = formatPrompt({
    events: [],
    scope: { kind: "thread", channelId: CHANNEL, root: ROOT },
    channel: { id: CHANNEL },
    wake: { id: "w2", channel: CHANNEL, root: ROOT, prompt: "Follow up on thread" },
  });
  assert.ok(thWake.includes(`Thread root: ${ROOT}`));
  assert.ok(thWake.includes(`--reply-to ${ROOT}`));

  const hb = formatPrompt({
    events: [],
    scope: { kind: "heartbeat" },
    heartbeat: true,
    wake: { id: "hb1", prompt: "Periodic check" },
  });
  assert.ok(hb.includes("This is a heartbeat turn, not a reply to a new message."));
});

test("golden prompt: edit events and cancelled interrupt/steer batches", () => {
  const edited = formatPrompt({
    events: [makeEvent({ id: EV2, editOf: EV1, content: "Updated text" })],
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL },
  });
  assert.ok(edited.includes(`Edit of: ${EV1}. Content replaces the original; reply and react to the original, not this edit event.`));

  const editMissing = formatEventBlock(makeEvent({ id: EV2, editOf: EV1, editOriginalMissing: true }), { id: CHANNEL });
  assert.ok(editMissing.includes("(original could not be fetched)"));

  const interrupted = formatPrompt({
    events: [makeEvent({ id: EV2, content: "Actually stop and do B" }), makeEvent({ id: EV3, content: "Also C" })],
    cancelledEvents: [makeEvent({ id: EV1, content: "Do A" })],
    cancelReason: "interrupt",
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL },
  });
  assert.ok(interrupted.includes("<previous-request-interrupted-before-completion>"));
  assert.ok(interrupted.includes("<new-request-supersedes-previous>"));
  assert.ok(interrupted.includes("--- Event 2 (message) ---"));

  const steered = formatPrompt({
    events: [makeEvent({ id: EV2, content: "Add unit tests too" })],
    cancelledEvents: [makeEvent({ id: EV1, content: "Build feature" })],
    cancelReason: "steer",
    scope: { kind: "channel", channelId: CHANNEL },
    channel: { id: CHANNEL },
  });
  assert.ok(steered.includes("<what-you-were-working-on>"));
  assert.ok(steered.includes("<new-message-arrived-while-you-were-working>"));
});

test("golden prompt: runtime switch handoff history skips switch noise and bounds bytes", () => {
  const history = buildHandoffHistory(
    [
      { name: "Alice", content: "Earlier context 1" },
      { name: "Alice", content: "@bot /runtime claude" },
      { name: "Bot", content: "Runtime set to claude; the next turn starts a fresh session." },
      { name: "Alice", content: "Latest real question" },
    ],
    { channelId: CHANNEL, root: ROOT },
  );
  assert.ok(history.includes("Alice: Earlier context 1"));
  assert.ok(history.includes("Alice: Latest real question"));
  assert.ok(!history.includes("/runtime claude"));
  assert.ok(!history.includes("Runtime set to claude"));
  assert.ok(history.includes(`buzz messages thread --channel ${CHANNEL} --event ${ROOT}`));

  const prompt = formatPrompt(
    { events: [makeEvent()], scope: { kind: "channel", channelId: CHANNEL }, channel: { id: CHANNEL } },
    { runtimeSwitch: true, historyNote: history },
  );
  assert.ok(prompt.includes("The conversation has switched runtime."));
  assert.ok(prompt.includes(`<conversation-history>\n${history}\n</conversation-history>`));
});

test("turn notes: core memory + drafts once per session, workspace & attention every turn", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-notes-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "attention-note.txt"), "You have 1 active Interest.");

  assert.equal(mapLaptopPath("/Users/alice/work/repo", "/home/bob"), "~/work/repo");
  const wsDisappeared = workspaceNote({ disappeared: true, missing: ["/home/alice/missing"] });
  assert.ok(wsDisappeared.includes("Disregard any earlier workspace instructions"));
  assert.ok(wsDisappeared.includes("Missing folders:"));

  const notesOn = createTurnNotes({
    agentDir: dir,
    memoryCore: async () => "Remember rule 1",
    workspace: async () => ({ folders: ["/home/dev/proj"], startedIn: "/home/dev/proj", home: "/home/dev" }),
    attentionEnabled: true,
  });
  const first = await notesOn({ sessionId: "s1" });
  assert.ok(first.some((n) => n.includes("<core-memory>\nRemember rule 1\n</core-memory>")));
  assert.ok(first.includes(OWNER_REVIEW_DRAFTS_NOTE));
  assert.ok(first.some((n) => n.includes("<workspace-canvas>") && n.includes("~/proj")));
  assert.ok(first.some((n) => n.includes(NO_SCHEDULER_ON)));

  const second = await notesOn({ sessionId: "s1" });
  assert.ok(!second.some((n) => n.includes("<core-memory>")));
  assert.ok(!second.includes(OWNER_REVIEW_DRAFTS_NOTE));
  assert.ok(second.some((n) => n.includes("<workspace-canvas>")));
  assert.ok(second.some((n) => n.includes(NO_SCHEDULER_ON)));

  const offNote = attentionNote("", false);
  assert.ok(offNote.includes(NO_SCHEDULER_OFF));

  // Claude sessions (owner decision 2026-12-12): its own timers are allowed and visible; no "do not use" line.
  const claudeOn = attentionNote("", true, { runtime: "claude" });
  assert.ok(!claudeOn.includes(NO_SCHEDULER_ON));
  assert.ok(claudeOn.includes("You may use CronCreate and ScheduleWakeup"));
  assert.ok(claudeOn.includes("your owner sees them in Buzz as waiting items"));
  const claudeOff = attentionNote("", false, { runtime: "claude" });
  assert.ok(!claudeOff.includes(NO_SCHEDULER_OFF));
  assert.ok(claudeOff.includes("Attention is off"));
  // Hermes and Antigravity keep the block.
  for (const runtime of ["hermes", "antigravity"]) assert.ok(attentionNote("", true, { runtime }).includes(NO_SCHEDULER_ON), runtime);
  const claudeNotes = await notesOn({ sessionId: "s2", runtime: "claude" });
  assert.ok(!claudeNotes.some((n) => n.includes(NO_SCHEDULER_ON)));
  assert.ok(claudeNotes.some((n) => n.includes("You may use CronCreate and ScheduleWakeup")));
  const hermesNotes = await notesOn({ sessionId: "s3", runtime: "hermes" });
  assert.ok(hermesNotes.some((n) => n.includes(NO_SCHEDULER_ON)));
});

test("system prompt: the session policy's ## Session Model follows the base, once (buzz-acp append_session_model)", async () => {
  const base = loadBasePrompt({});
  assert.ok(base.trim(), "bundled base prompt");
  assert.ok(!base.includes("## Session Model"), "the base itself has none");
  const thread = appendSessionModel(base, "thread");
  const channel = appendSessionModel(base, "channel");
  for (const prompt of [thread, channel]) {
    assert.ok(prompt.startsWith(base.trimEnd()));
    assert.equal(prompt.split("## Session Model").length - 1, 1);
    assert.ok(prompt.endsWith("assume the owning session has it handled."));
  }
  assert.match(thread, /each thread gets its own independent conversation context/);
  assert.match(channel, /Threads within a channel share that channel's session/);
  assert.equal(appendSessionModel(base, "anything-else"), thread, "thread is the default policy");
  assert.equal(appendSessionModel("", "thread"), "", "no base prompt (BUZZ_ACP_NO_BASE_PROMPT): nothing appended");
  assert.equal(appendSessionModel("Custom base.\n", "channel"), `Custom base.\n\n${(await fs.readFile(SESSION_MODEL_FILES.channel, "utf8")).trimEnd()}`, "custom base files get it too");
  const framed = framedSystemPrompt({ cwd: "/w", basePrompt: thread, instructions: "be brief" });
  assert.ok(framed.indexOf("## Session Model") < framed.indexOf("</base>"), "inside <base>");
  assert.ok(framed.indexOf("</base>") < framed.indexOf("<workspace>"));
});

test("base prompt: buzz-host appends its reply-fallback note ([no-reply]) for every runtime; an off base prompt stays off", () => {
  assert.equal(appendReplyFallbackNote(""), "");
  assert.equal(appendReplyFallbackNote("Custom base.\n"), `Custom base.\n\n## Replying\n\n${REPLY_FALLBACK_NOTE}`);
  const base = runnerBasePrompt({}, { sessionPolicy: "channel" });
  assert.ok(base.startsWith(appendSessionModel(loadBasePrompt({}), "channel").trimEnd()), "after the base prompt and its Session Model");
  assert.ok(base.endsWith(REPLY_FALLBACK_NOTE));
  assert.match(REPLY_FALLBACK_NOTE, /`\[no-reply\]`/);
  // Claude gets it in the system prompt; ACP runtimes (Hermes, Antigravity) in the standing context.
  assert.ok(framedSystemPrompt({ cwd: "/w", basePrompt: base }).includes(REPLY_FALLBACK_NOTE));
  const standing = standingContextFor({}, { sessionPolicy: "thread", systemPromptFile: "" });
  assert.ok(standing.find((part) => part.tag === "base").body.endsWith(REPLY_FALLBACK_NOTE));
  assert.equal(runnerBasePrompt({ BUZZ_ACP_NO_BASE_PROMPT: "1" }, { sessionPolicy: "thread" }), "");
});

test("mini apps: agents are told only when config.json says so, never a guest's or a sandboxed agent", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mini-apps-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, ".config/buzz-host/config.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const env = { HOME: home };
  const config = { sessionPolicy: "thread", systemPromptFile: "" };
  const off = runnerBasePrompt({}, config);
  assert.ok(!off.includes("mini app"));
  assert.equal(runnerBasePrompt(env, config), off, "no config.json");
  for (const text of ["{", "null", "{}", '{"miniApps":false}', '{"miniApps":"true"}']) {
    await fs.writeFile(file, text);
    assert.equal(runnerBasePrompt(env, config), off, text);
  }
  await fs.writeFile(file, '{"miniApps":true}');
  const on = runnerBasePrompt(env, config);
  assert.equal(on, off.replace("\n\n## Replying\n\n", () => `\n\n## Mini apps\n\n${MINI_APPS_NOTE}\n\n## Replying\n\n`));
  // Claude's system prompt and the ACP runtimes' standing context are both built from it.
  assert.ok(standingContextFor(env, config)[0].body.includes(MINI_APPS_NOTE));
  assert.equal(runnerBasePrompt(env, { ...config, guestTimerCaps: true }), off, "a guest's agent");
  assert.equal(runnerBasePrompt({ ...env, BUZZ_HOST_SANDBOX: "1" }, config), off, "sandboxed");
  assert.equal(runnerBasePrompt({ ...env, BUZZ_ACP_NO_BASE_PROMPT: "1" }, config), "");
});

test("mini apps guide: the note names it, and its example keeps to the format", async () => {
  assert.ok(path.isAbsolute(MINI_APPS_GUIDE) && MINI_APPS_NOTE.includes(MINI_APPS_GUIDE));
  const guide = await fs.readFile(MINI_APPS_GUIDE, "utf8");
  const message = /^````markdown\n([\s\S]*?)\n````$/m.exec(guide)?.[1];
  const [, words, page] = /^([\s\S]+?)\n\n```mini-app\n([\s\S]+)\n```$/.exec(message) ?? [];
  assert.ok(words?.includes("76 mg"), "the answer in words, above the app");
  assert.equal(Math.round(200 * 0.5 ** (7 / 5)), 76);
  assert.ok(Buffer.byteLength(message) < 64 * 1024);
  assert.match(page, /^<title>[^<]{1,80}<\/title>/);
  assert.doesNotMatch(page, /https?:|url\(|@import|\bsrc=|\beval\b|fetch\(|localStorage|```/);
});
