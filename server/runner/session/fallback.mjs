// Reply fallback (acp-proxy rule 7, ported): an agent replies by running
// `buzz messages send`, so text it only writes as its answer never reaches
// the chat. When a turn someone asked the agent for (a person's event that
// tags it: a mention, a Solo chat or DM message), or a delegated worker
// chat's turn, ends normally with text after its last tool call, and the
// relay shows the agent posted nothing in that chat since the turn started,
// that text is posted for it where its reply would go. Turns nobody
// addressed, and turns the relay can't be asked about, are left alone; a
// rate-limited read is retried, then the text is posted anyway (#42).
// "Since the turn started" reaches back to the newest addressed message when
// that is older: a message the agent already answered (one replayed after a
// restart) is not a missed reply, so the agent's note that it is skipping it
// stays private.
//
// An agent that decides not to reply ends its turn with NO_REPLY_SENTINEL
// (the base prompt's REPLY_FALLBACK_NOTE tells it to): then nothing is posted
// and the sentinel is stripped from the turn's text. A model that forgets it
// but writes only a short note about not replying ("I didn't reply because
// there was nothing new") is held back too, unless the message it was asked
// is itself about replying.
import { rateLimitRetryHintMs } from "../relay/client.mjs";

const HEX64 = /^[0-9a-f]{64}$/i;
/** Characters of a fallback reply. */
export const REPLY_LIMIT = 30_000;
const POSTED_QUERY_TIMEOUT_MS = 10_000;
// A relay that refuses the "did it post?" read with `rate-limited: … retry in Ns` is asked
// again after its hint, for up to RATE_LIMIT_BUDGET_MS. The agent's own activity updates
// can use up the quota at the end of a turn, and skipping then lost the reply (#42).
const RATE_LIMIT_BUDGET_MS = 30_000;
const RATE_LIMIT_MIN_WAIT_MS = 500;
const RATE_LIMIT_DEFAULT_WAIT_MS = 3_000;
/** Final text that is, starts with or ends with this means "I'm not replying": nothing is posted. */
export const NO_REPLY_SENTINEL = "[no-reply]";
/** One line the runner appends to the base prompt (claude's system prompt, the ACP runtimes' standing context). */
export const REPLY_FALLBACK_NOTE = `- **Declining to reply:** text you only write as your final answer (not sent with \`buzz messages send\`) is posted to the chat for you when you posted nothing there this turn. If you decide not to reply, end your turn with the line \`${NO_REPLY_SENTINEL}\`: then nothing is posted, and the marker is never shown.`;
// The sentinel, optionally in backticks; also matched as [no_reply] / [no reply], any case.
const SENTINEL_TOKEN = String.raw`\x60?\[no[-_ ]reply\]\x60?`;
const SENTINEL_AT_EDGE = new RegExp(String.raw`^\s*${SENTINEL_TOKEN}|${SENTINEL_TOKEN}\s*$`, "i");
const SENTINEL_ANYWHERE = new RegExp(String.raw`(\S?)[ \t]*${SENTINEL_TOKEN}[ \t]*(\S?)`, "gi");

/**
 * `{ text, noReply, found }`: noReply when the text starts or ends with the sentinel; `found` when
 * it has one anywhere; `text` is the trimmed text with every sentinel removed.
 */
export function splitNoReply(value) {
  const raw = String(value ?? "");
  const noReply = SENTINEL_AT_EDGE.test(raw);
  const found = noReply || new RegExp(SENTINEL_TOKEN, "i").test(raw);
  if (!found) return { text: raw.trim(), noReply, found };
  const text = raw.replace(SENTINEL_ANYWHERE, (_, before, after) => (before && after ? `${before} ${after}` : before + after)).replace(/\n{3,}/g, "\n\n").trim();
  return { text, noReply, found };
}

// Conservative guard for a model that forgot the sentinel: a short final text whose opening
// sentence says the agent is not replying / did not reply (to this, here, in the DM…). A reply
// to someone else ("I didn't reply to Bob") does not match, and neither does any text when
// the addressed message itself asks about replying (that note may be the answer).
const SILENCE_NOTE_MAX_CHARS = 600;
const SILENCE_OPENERS = [
  // "I didn't reply in the DM because…", "I'm not replying.", "I chose not to respond here —"
  String.raw`i\s*(?:did\s*not|didn['’]t|will\s*not|won['’]t|am\s*not|['’]m\s*not|(?:chose|decided|opted)\s+not\s+to|(?:am|['’]m)\s+(?:not\s+going|choosing\s+not)\s+to)\s+(?:replying|reply|responding|respond)`
    + String.raw`(?:\s+(?:here|again|(?:in|to)\s+(?:the|this|that)\s+(?:dm|thread|chat|channel|conversation|message|ack(?:nowledg\w*)?|sign[- ]?off|one)))?`,
  // "No reply needed.", "No response is necessary —"
  String.raw`no\s+(?:reply|response|answer)\s+(?:is\s+)?(?:needed|necessary|required|warranted)`,
  // "Not replying.", "Staying silent."
  String.raw`(?:not\s+(?:replying|responding)|staying\s+(?:silent|quiet))`,
  // "Nothing to reply to here."
  String.raw`nothing\s+(?:new\s+)?to\s+(?:reply|respond)(?:\s+(?:to|here|to\s+(?:this|that|here)))?`,
];
const SILENCE_NOTE = new RegExp(String.raw`^\W{0,3}(?:${SILENCE_OPENERS.join("|")})\s*(?:$|[.,;:—–!-]|\s(?:because|since|as|so|—|–|-))`, "i");
const ASKS_ABOUT_REPLYING = /\b(?:repl|respon|answer|silen|quiet|ignor)/i;

/** Whether `text` reads as the agent's private note that it is not replying (and wasn't asked about replying). */
export function isSilenceNote(text, events = []) {
  const value = String(text ?? "").trim();
  if (!value || value.length > SILENCE_NOTE_MAX_CHARS || !SILENCE_NOTE.test(value)) return false;
  return !(events ?? []).some((event) => ASKS_ABOUT_REPLYING.test(String(event?.content ?? "")));
}

const isRateLimited = (error) => /^rate-limited:|rate-limited: /i.test(String(error?.message ?? ""));

/** A person's event that tags this agent (a mention, or a Solo chat / DM message). */
export function addressesAgent(event, agentPubkey) {
  const agent = String(agentPubkey ?? "").toLowerCase();
  const author = String(event?.pubkey ?? "").toLowerCase();
  if (!HEX64.test(agent) || !HEX64.test(author) || author === agent) return false;
  return (event.tags ?? []).some((tag) => Array.isArray(tag) && tag[0] === "p" && String(tag[1] ?? "").toLowerCase() === agent);
}

/** created_at of the newest event in `events` that addresses the agent; 0 when none has one. */
function newestAskedAt(events, agentPubkey) {
  let newest = 0;
  for (const event of events ?? []) {
    const at = Number(event?.created_at ?? 0);
    if (addressesAgent(event, agentPubkey) && Number.isFinite(at) && at > newest) newest = Math.floor(at);
  }
  return newest;
}

/** The orchestrator's own visible prompt in a worker chat is not the agent's reply. */
function isOrchPrompt(event) {
  return (event?.tags ?? []).some((tag) => Array.isArray(tag) && tag[0] === "t" && tag[1] === "buzz.orch.prompt");
}

/** Whether the agent posted in `channelId` at or after `sinceSec`. Throws when the relay can't be asked. */
export async function agentPosted(relay, { channelId, agentPubkey, sinceSec }) {
  const events = await relay.query({ kinds: [9], authors: [agentPubkey], "#h": [channelId], since: Math.max(0, sinceSec - 2), limit: 200 }, POSTED_QUERY_TIMEOUT_MS);
  return events.some((event) => String(event?.pubkey ?? "").toLowerCase() === agentPubkey.toLowerCase()
    && Number(event?.created_at ?? 0) >= sinceSec
    && !isOrchPrompt(event));
}

/**
 * The SessionPool `replyFallback`: resolves true when it posted.
 * `post(channelId, text, replyTo)` sends as the agent; `isWorkerChat(scope)`
 * marks delegated worker chats (their wake-driven turns still get a reply).
 */
export function createReplyFallback({ relay, agentPubkey, post, isWorkerChat = async () => false, log = console, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), rateLimitBudgetMs = RATE_LIMIT_BUDGET_MS } = {}) {
  /** true/false from the relay; "rate-limited" once the retry budget is spent. Other errors throw. */
  async function postedWithRetry(query) {
    let waited = 0;
    for (;;) {
      try {
        return await agentPosted(relay, query);
      } catch (error) {
        if (!isRateLimited(error)) throw error;
        const wait = Math.max(RATE_LIMIT_MIN_WAIT_MS, rateLimitRetryHintMs(error.message) ?? RATE_LIMIT_DEFAULT_WAIT_MS);
        if (waited + wait > rateLimitBudgetMs) return "rate-limited";
        await sleep(wait);
        waited += wait;
      }
    }
  }
  return async function replyFallback({ scope, batch, result, startedAtMs } = {}) {
    const { text, noReply } = splitNoReply(result?.text);
    const channelId = scope?.channelId;
    if (result?.noReply || noReply || !text || !channelId || typeof post !== "function" || typeof relay?.query !== "function") return false;
    // A quota-recovery continuation answers an earlier addressed message; a fired Claude timer answers whoever set it.
    const asked = Boolean(batch?.recoveryPrompt) || Boolean(batch?.timerFire) || (batch?.events ?? []).some((event) => addressesAgent(event, agentPubkey));
    if (!asked && !(await isWorkerChat(scope).catch(() => false))) return false;
    if (isSilenceNote(text, batch?.events)) {
      log.log?.(`${channelId}: the agent's final text reads as a note that it is not replying; not posting it (${text.length} chars)`);
      return false;
    }
    const turnStartSec = Math.floor(Number(startedAtMs ?? Date.now()) / 1000);
    const askedAtSec = newestAskedAt(batch?.events, agentPubkey);
    const sinceSec = askedAtSec > 0 ? Math.min(turnStartSec, askedAtSec) : turnStartSec;
    try {
      const posted = await postedWithRetry({ channelId, agentPubkey, sinceSec });
      if (posted === true) return false;
      // Still rate-limited: post anyway. A rare duplicate beats a reply nobody sees.
      if (posted === "rate-limited") log.warn?.(`${channelId}: relay still rate-limited after ${Math.round(rateLimitBudgetMs / 1000)}s; posting the final text without the replied check`);
    } catch (error) {
      log.warn?.(`${channelId}: reply fallback skipped, can't tell whether the agent replied: ${error.message}`);
      return false;
    }
    const body = text.length > REPLY_LIMIT ? `${text.slice(0, REPLY_LIMIT).trimEnd()}…` : text;
    log.log?.(`${channelId}: the agent ended its turn without replying; posting its final text (${body.length} chars)`);
    await post(channelId, body, scope.replyTo || "");
    return true;
  };
}
