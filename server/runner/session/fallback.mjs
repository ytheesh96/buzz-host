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
    const text = String(result?.text ?? "").trim();
    const channelId = scope?.channelId;
    if (!text || !channelId || typeof post !== "function" || typeof relay?.query !== "function") return false;
    // A quota-recovery continuation answers an earlier addressed message.
    const asked = Boolean(batch?.recoveryPrompt) || (batch?.events ?? []).some((event) => addressesAgent(event, agentPubkey));
    if (!asked && !(await isWorkerChat(scope).catch(() => false))) return false;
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
