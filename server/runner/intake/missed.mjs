// Messages sent while no runner was there to hear them, or whose turn a crash cut short, are
// answered at the next start. The limits:
//  - at most 12 hours back (inbox.mjs), and never from before the agent had an inbox;
//  - only messages that would have started a turn, and only people's: another agent's are left out;
//  - only ones that are neither dealt with (inbox.mjs) nor followed by the agent's own post there;
//  - commands are not run late; /stop and /new also drop what was asked before them;
//  - at most MAX_PER_CHAT per chat (the newest) and MAX_TOTAL in all, the chat that waited longest
//    first; whoever wrote more is told;
//  - what one conversation is owed is one turn;
//  - a message whose turn crashed gets one new try. If that crashes too, the person is told.
import { isOrchPrompt } from "./admission.mjs";
import { inChannelScope } from "./scope.mjs";

export const MAX_PER_CHAT = 10;
export const MAX_TOTAL = 50;
/** Turns that may crash on one message. */
export const MAX_TRIES = 2;
const PAGE = 500;
const MAX_PAGES = 4;
const CHANNELS_PER_READ = 40;
const READ_TIMEOUT_MS = 15_000;

export const OFF_NOTE = "The message(s) below came while you were off, so they may be some hours old (see their times). Answer them now, in order; if one is no longer needed, say so briefly.";
export const RESTART_NOTE = "You were stopped partway through your previous turn in this conversation. Check first what you already did for this (messages you posted here, files you changed), finish what is missing and don't repeat completed steps. If it was already answered, end without replying again.";

/** What a turn is told about late messages among `events`; "" when there are none. */
export function missedNote(events = []) {
  if (events.some((event) => event?.missed === "restart")) return RESTART_NOTE;
  return events.some((event) => event?.missed) ? OFF_NOTE : "";
}

/** Every event of `filters` in `channelIds` since `since`, plus `ids`, oldest first, each once. */
export async function readMissed(relay, { channelIds, since, filters, ids = [] }) {
  const found = new Map();
  const add = (events) => { for (const event of events ?? []) if (event?.id) found.set(event.id, event); };
  for (let i = 0; i < channelIds.length; i += CHANNELS_PER_READ) {
    for (const filter of filters) {
      let until;
      for (let page = 0; page < MAX_PAGES; page++) {
        const events = await relay.query({ ...filter, "#h": channelIds.slice(i, i + CHANNELS_PER_READ), since, limit: PAGE, ...(until ? { until } : {}) }, READ_TIMEOUT_MS);
        add(events);
        if (events.length < PAGE) break;
        until = Math.min(...events.map((event) => Number(event.created_at)));
      }
    }
  }
  const unread = ids.filter((id) => !found.has(id));
  for (let i = 0; i < unread.length; i += PAGE) add(await relay.query({ ids: unread.slice(i, i + PAGE), limit: PAGE }, READ_TIMEOUT_MS));
  return [...found.values()].sort((a, b) => Number(a.created_at) - Number(b.created_at) || (a.id < b.id ? -1 : 1));
}

/** Did the agent post in this message's conversation after it? `posts`: [{ key, event }] of its own. */
export function answeredBy(posts, item) {
  return posts.some(({ key, event }) => key === item.scope.key && !isOrchPrompt(event)
    && (Number(event.created_at) > Number(item.event.created_at) || (event.tags ?? []).some((tag) => tag?.[0] === "e" && tag[1] === item.event.id)));
}

/**
 * What to do with `items` ({ event, scope, channelId, settingsKey, command, tries, open }, oldest
 * first; `open`: the inbox had taken it): `turns` in order, each one conversation's items;
 * `gaveUp` crashed too often; `left` are over the limits; `drop` needs nothing.
 */
export function planMissed(items, { posts = [], maxPerChat = MAX_PER_CHAT, maxTotal = MAX_TOTAL } = {}) {
  const drop = [];
  const gaveUp = [];
  let kept = [];
  for (const item of items) {
    if (item.command) {
      drop.push(item);
      if (item.command === "stop" || item.command === "new") {
        const over = (other) => other.scope.key === item.settingsKey || inChannelScope(other.scope.key, item.settingsKey);
        drop.push(...kept.filter(over));
        kept = kept.filter((other) => !over(other));
      }
    } else if (!item.open && answeredBy(posts, item)) drop.push(item);
    else kept.push(item);
  }
  const left = [];
  const perChat = new Map();
  const byKey = new Map();
  for (const item of kept.reverse()) {
    if (item.tries >= MAX_TRIES) { gaveUp.unshift(item); continue; }
    const count = (perChat.get(item.channelId) ?? 0) + 1;
    perChat.set(item.channelId, count);
    if (count > maxPerChat) { left.unshift(item); continue; }
    if (!byKey.has(item.scope.key)) byKey.set(item.scope.key, []);
    byKey.get(item.scope.key).unshift(item);
  }
  const turns = [];
  let total = 0;
  for (const turn of [...byKey.values()].sort((a, b) => Number(a[0].event.created_at) - Number(b[0].event.created_at))) {
    if (total + turn.length > maxTotal) { left.push(...turn); continue; }
    total += turn.length;
    turns.push(turn);
  }
  return { turns, gaveUp, left, drop };
}
