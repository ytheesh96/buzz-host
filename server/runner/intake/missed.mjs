// Messages sent while no runner was there to hear them, or whose turn a crash cut short, are
// answered at the next start (catch-up.mjs asks for them and runs this plan). The rule behind it:
// when in doubt, an old request isn't run; whoever sent it is told, and can send it again.
//  - at most 12 hours back (inbox.mjs), and never from before the agent had an inbox;
//  - only messages that would have started a turn, and only people's: another agent's are left out;
//  - only ones that are neither dealt with (inbox.mjs) nor answered by a post that belongs to them;
//  - not after something newer in the same conversation was worked on, and not if another runner
//    (an older version, another computer) may have done it: those are told;
//  - commands are not run late; /stop, /new and Stop take back what was asked before them;
//  - at most MAX_PER_CHAT per chat (the newest) and MAX_TOTAL in all, the chat that waited longest
//    first; whoever wrote more is told;
//  - what one conversation is owed is one turn, together with what is new there;
//  - a message whose turn crashed gets one new try. If that crashes too, the person is told.
import { isOrchNudge, isOrchPrompt } from "./admission.mjs";
import { inChannelScope, threadRoot } from "./scope.mjs";

export const MAX_PER_CHAT = 10;
export const MAX_TOTAL = 50;
/** Turns that may crash on one message. */
export const MAX_TRIES = 2;
/** Notices per start; one per chat, or per thread for what was written in a thread. */
export const MAX_NOTICES = 10;
const PAGE = 500;
const MAX_PAGES = 4;
const CHANNELS_PER_READ = 40;
const READ_TIMEOUT_MS = 15_000;
const MAX_LATER = 5;
const LATER_CHARS = 300;

export const OFF_NOTE = "Messages marked \"Late\" below came while you were off, so they may be some hours old (see their times). Read everything below before you act. Newer messages count more: if a later one takes back or changes an earlier one, follow the later one and don't start on the earlier. Before a late request with lasting effects (deploy, merge, delete, send), check that it wasn't done already. If one is no longer needed, say so briefly.";
export const RESTART_NOTE = "You were stopped partway through your previous turn in this conversation. Check first what you already did for this (messages you posted here, files you changed), finish what is missing and don't repeat completed steps. If it was already answered, end without replying again.";

/** What a turn that waited over a restart is told about `lines`: what the owner wrote in its chat since (CatchUp.saidSince). */
export function interruptedNote(lines = []) {
  return lines.length ? `The owner wrote this here since the work below came in (each a JSON string). It counts more: if it takes the work back or changes it, follow it.\n${lines.join("\n")}` : "";
}

/** What a turn is told about late messages among `events`; "" when there are none. */
export function missedNote(events = []) {
  const notes = [];
  if (events.some((event) => event?.missed === "restart")) notes.push(RESTART_NOTE);
  if (events.some((event) => event?.missed && event.missed !== "restart") || (notes.length && events.some((event) => !event?.missed))) notes.push(OFF_NOTE);
  const later = events.flatMap((event) => event?.laterHere ?? []);
  if (later.length) notes.push(`Also written in this chat since, not addressed to you (each a JSON string):\n${later.join("\n")}`);
  return notes.join("\n\n");
}

/** What the people of a turn (and the owner) wrote in its chat after its first late message: they may have taken it back there. */
export function laterHere(turn, events, { owner = "" } = {}) {
  const first = turn.find((item) => !item.live);
  if (!first) return [];
  const own = new Set(turn.map((item) => item.event.id));
  const people = new Set([owner, ...turn.map((item) => item.event.pubkey)].map((pubkey) => String(pubkey).toLowerCase()));
  return events
    .filter((event) => Number(event.kind) !== 7 && !own.has(event.id) && people.has(String(event.pubkey).toLowerCase()) && Number(event.created_at) >= Number(first.event.created_at))
    .slice(-MAX_LATER)
    .map((event) => `[${new Date(Number(event.created_at) * 1000).toISOString()}] ${JSON.stringify(String(event.content ?? "").slice(0, LATER_CHARS))}`);
}

/**
 * Every event of `filters` in `channelIds` since `since`, plus `ids`. What was read is kept over a
 * refusal: `read()` asks only for the rest. A rate limit ends the attempt, any other failure only
 * its own part of it.
 */
export class LookBack {
  constructor(relay, { channelIds, since, filters, ids = [] }) {
    this.relay = relay;
    this.ids = ids;
    this.found = new Map();
    this.parts = [];
    for (let i = 0; i < channelIds.length; i += CHANNELS_PER_READ) {
      for (const filter of filters) this.parts.push({ filter: { ...filter, "#h": channelIds.slice(i, i + CHANNELS_PER_READ), since, limit: PAGE }, pages: 0 });
    }
  }

  async readPart(part) {
    while (part.pages < MAX_PAGES) {
      const events = await this.relay.query({ ...part.filter, ...(part.until ? { until: part.until } : {}) }, READ_TIMEOUT_MS);
      this.add(events);
      part.pages++;
      if (events.length < PAGE) break;
      part.until = Math.min(...events.map((event) => Number(event.created_at)));
    }
  }

  add(events) {
    for (const event of events ?? []) if (event?.id) this.found.set(event.id, event);
  }

  /** Oldest first, each once. */
  async read() {
    let failed = null;
    for (const part of [...this.parts]) {
      try {
        await this.readPart(part);
        this.parts.splice(this.parts.indexOf(part), 1);
      } catch (error) {
        failed ??= error;
        if (/rate-limited/.test(error.message)) break;
      }
    }
    if (failed) throw failed;
    for (;;) {
      const some = this.ids.filter((id) => !this.found.has(id)).slice(0, PAGE);
      if (!some.length) break;
      this.add(await this.relay.query({ ids: some, limit: PAGE }, READ_TIMEOUT_MS));
      const asked = new Set(some);
      this.ids = this.ids.filter((id) => !asked.has(id));
    }
    return [...this.found.values()].sort(inOrder);
  }
}

export const inOrder = (a, b) => Number(a.created_at) - Number(b.created_at) || (a.id < b.id ? -1 : 1);

/**
 * Do the agent's own `posts` ([{ key, event }]) answer this message? One that names it, or a later
 * one in its thread. Anything else (an hourly check's post in the same chat) says nothing about it.
 */
export function answeredBy(posts, item) {
  const id = item.event.id;
  const root = threadRoot(item.event);
  return posts.some(({ event }) => !isOrchPrompt(event) && !isOrchNudge(event) && (
    (event.tags ?? []).some((tag) => tag?.[0] === "e" && tag[1] === id && tag[3] !== "mention")
    || (Boolean(root) && threadRoot(event) === root && Number(event.created_at) > Number(item.event.created_at))));
}

/** The agent did something in this conversation after the message. */
const activeAfter = (posts, item) => posts.some(({ key, event }) => key === item.scope.key && Number(event.created_at) >= Number(item.event.created_at));

/**
 * What to do with `items` ({ event, scope, channelId, settingsKey, command, tries, open, live },
 * oldest first; `open`: the inbox had taken it; `live`: heard by this runner, so always answered).
 * `newer`: conversation key → when (seconds) the newest message worked on there was sent.
 * `stopOver(key, at)`: the stop that covers a message, or null. `unsureBefore`: see inbox.mjs.
 *
 * `turns` in order, each one conversation's items; `gaveUp` crashed too often; `left` are not run
 * and told (`why` on each); `drop` needs nothing.
 */
export function planMissed(items, { posts = [], newer = new Map(), stopOver = () => null, unsureBefore = 0, maxPerChat = MAX_PER_CHAT, maxTotal = MAX_TOTAL } = {}) {
  const drop = [];
  const gaveUp = [];
  const left = [];
  const leave = (item, why) => left.push({ ...item, why });
  const kept = [];
  const isStop = (item) => item.command === "stop" || item.command === "new";
  const takenBack = (item, i) => items.some((later, j) => j > i && isStop(later) && (item.scope.key === later.settingsKey || inChannelScope(item.scope.key, later.settingsKey)));
  for (const [i, item] of items.entries()) {
    const at = Number(item.event.created_at);
    if (item.command || takenBack(item, i)) { drop.push(item); continue; }
    if (item.live) { kept.push(item); continue; }
    if (!item.open && answeredBy(posts, item)) { drop.push(item); continue; }
    const stop = stopOver(item.scope.key, at);
    if (stop) {
      // Whoever sent a command was answered. One that waited behind the stopped turn wasn't meant, maybe.
      if (stop.told && !item.open) drop.push(item); else leave(item, "stopped");
      continue;
    }
    if (item.tries >= MAX_TRIES) { gaveUp.push(item); continue; }
    if (at <= unsureBefore) {
      if (activeAfter(posts, item)) drop.push(item); else leave(item, "unsure");
      continue;
    }
    if (at <= (newer.get(item.scope.key) ?? -1)) { leave(item, "newer"); continue; }
    kept.push(item);
  }
  const perChat = new Map();
  const byKey = new Map();
  for (const item of kept.reverse()) {
    if (!item.live) {
      const count = (perChat.get(item.channelId) ?? 0) + 1;
      perChat.set(item.channelId, count);
      if (count > maxPerChat) { leave(item, "many"); continue; }
    }
    if (!byKey.has(item.scope.key)) byKey.set(item.scope.key, []);
    byKey.get(item.scope.key).unshift(item);
  }
  const turns = [];
  let total = 0;
  for (const turn of [...byKey.values()].sort((a, b) => Number(a[0].event.created_at) - Number(b[0].event.created_at))) {
    const late = turn.filter((item) => !item.live).length;
    if (total + late > maxTotal) {
      for (const item of turn) if (!item.live) leave(item, "many");
      if (late < turn.length) turns.push(turn.filter((item) => item.live));
      continue;
    }
    total += late;
    turns.push(turn);
  }
  left.sort((a, b) => inOrder(a.event, b.event));
  return { turns, gaveUp, left, drop };
}

/**
 * The notices for what isn't run: one per chat, or per thread for what was written in a thread,
 * the owner's and the newest first, at most `max`. `[{ channelId, replyTo, scope, text }]`.
 */
export function noticesFor(items, { owner = "", max = MAX_NOTICES } = {}) {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.channelId}_${threadRoot(item.event)}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const rank = (group) => [group.some((item) => String(item.event.pubkey).toLowerCase() === owner) ? 1 : 0, Math.max(...group.map((item) => Number(item.event.created_at)))];
  const sorted = [...groups].map(([key, group]) => ({ key, group, rank: rank(group) })).sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1]);
  return sorted.map(({ key, group }) => {
    const crashed = group.filter((item) => item.why === "crashed").length;
    const others = group.length - crashed;
    const text = [];
    if (crashed) text.push(`I stopped twice while working on ${crashed === 1 ? "your last message" : `${crashed} messages`} here, so I'm not trying a third time.`);
    if (others) {
      const why = new Set(group.map((item) => item.why).filter((reason) => reason !== "crashed"));
      const because = why.size === 1 && why.has("newer") ? ", because there was already a newer one" : why.size === 1 && why.has("many") ? ", because more was waiting than I answer afterwards" : "";
      text.push(`I was off, and I haven't started on ${others === 1 ? "one message" : `${others} messages`} sent here before${because}.`);
    }
    text.push(`Send again what you still need.`);
    const one = group.length === 1 ? group[0] : null;
    return { key, channelId: group[0].channelId, scope: group[0].scope, replyTo: threadRoot(group[0].event) || (one?.scope?.replyTo ?? ""), text: text.join(" ") };
  }).slice(0, max);
}
