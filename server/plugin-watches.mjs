// Runs the watches that Buzz's own plugins look after, such as GitHub's on a pull
// request, so they wake agents with the Buzz app closed. The app runs these only for
// agents it runs itself, never for buzz-host's (their type has no `run`, runner.ts
// `runs`), so there is one runner.
//
// The plugin decides what is news and in which words. In the app its code runs for as
// long as the watch does. Here it runs for a moment for each check (plugin-tools.mjs
// `check`): a process starts, the plugin goes on from what it had stored, looks once and
// says what is new. All of an agent's watches that are due go together, so the plugin
// reads them together. Between checks there is no process.
//
// What a plugin stored and what it said are saved in one write of attention.json. Stopped
// before that, the next check finds the same news; after it, the news waits there until its
// wake is saved, with the text the runner gets (`request`). Then its file is written, again
// if need be: the runner takes a wake id only once. A watch isn't looked after while its
// Interest has a turn, or while something it said waits: the plugin tells more news in the
// next wake.
//
// When it looks: after a minute, slower when nothing changed for long, and slower still
// while it fails. After about an hour of failing the agent is told, once for all its
// watches, and after about a day such a watch ends. Tries are counted, not time, so a
// computer that slept, or was off, uses none up. A watch that may not run (its plugin is
// switched off, the agent lost its shell, `gh` isn't installed) starts nothing and rests.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "./atomic-write.mjs";
import * as core from "./attention-core.mjs";
import { FIXED_TEXT, OUTSIDE } from "./runner/session/chat-settings.mjs";
import { sourcePrompt } from "./source-prompt.mjs";

/** Watches of plugins one agent can have. */
export const WATCH_LIMIT = 20;
const CHECK_S = 60;
const SLOWEST_S = 5 * 60;
/** A watch that last changed this many times CHECK_S ago is looked after half as often. */
const SLOWER = 30;
/** Those due this soon go along with one that is due now. */
const NEAR_S = 20;
/** A failing watch is tried after 1, 2, 4… minutes, and then each hour. */
const RETRY_S = 60 * 60;
const NOTE_AT = 3;
const WARN_AT = 7; // about an hour
const STOP_AT = 30; // about a day
/** What a plugin may store for one agent. GitHub's takes up to 10 KB for a watch. */
const MAX_STORAGE = 1 << 20;
/** The runner takes requests up to 64 KB, with the Interest's instructions of up to 16. */
const MAX_TEXT = 24 * 1024;

/** What GitHub's plugin says in words of its own, line by line: only the watched address, a commit
 * and counts vary. Its other news quotes GitHub: names of failed checks (a pull request from a fork
 * brings its own), comments and the files they are on. */
/** As long as GitHub lets an account, a repository and a number be: no room for long texts in them. */
const PULL = String.raw`https://github\.com/[a-z0-9_-]{1,39}/[a-z0-9_.-]{1,100}/pull/\d{1,10}`;
const ON = String.raw`(?: on [0-9a-f]{1,9})?`;
const FIXED_LINES = [
  "",
  `${PULL} was (?:merged|closed), so this watch has ended\\. Do what its Interest says to do now\\. If nothing remains for that Interest, remove this watch with watch_remove, then the Interest with interest_remove\\.`,
  `CI passed${ON} for ${PULL}\\.`,
  `CI has been pending${ON} for over 3 hours on ${PULL}; a check may be stuck\\.`,
  `Merge conflicts on ${PULL}: it can't merge cleanly into its base\\.`,
  `${PULL} is no longer approved: GitHub wants a review again, as when an approval is dismissed or more are required\\.`,
  `${PULL} is approved and green, but must catch up with its base before it can merge\\.`,
  `${PULL} is no longer set to merge while it is open: it left the merge queue, or auto-merge was turned off or cancelled\\.`,
  `${PULL} looks ready to merge: approved, checks that block merging passed, no conflicts or unresolved threads\\. GitHub decides how many approvals it needs; check that before you turn on auto-merge\\.`,
  `Now: (?:draft|open), (?:approved|changes requested|review required|no review decision), CI (?:passed|failed|pending)${ON}(?:, other checks pending)?, (?:conflicts|behind its base|mergeability not known yet|no conflicts), (?:unresolved threads not all read|\\d+ unresolved threads?), (?:in the merge queue|auto-merge on|auto-merge off)\\.`,
  "That is \\d+ wakes in a day, so what happens next waits until the oldest of them is a day old\\.",
].map((line) => new RegExp(`^${line}$`));
/** Whether nobody outside wrote any of `text`. A sentence not listed, such as a new one of the
 * plugin, counts as theirs. */
export const isFixedText = (text) => text.split("\n").every((line) => FIXED_LINES.some((fixed) => fixed.test(line)));
const GITHUB = "attention/github-pr";
const ONE_PULL = new RegExp(`^${PULL}$`);
const PULLS = new RegExp(PULL, "g");
/** The pull request a watch follows, if it is GitHub's and `text` is only fixed sentences, about no
 * other. The wake's turn is never the owner's. After it the chat is what it was before
 * (chat-settings.mjs recordTurnAuthor), but only when that pull request is the owner's own
 * (plugin-tools.mjs ownPulls): in its turn the agent may well read it, and others write theirs. */
function fixedNewsOf({ provider, config }, text) {
  if (provider !== GITHUB || typeof config.pr !== "string") return undefined;
  const url = config.pr.toLowerCase();
  return ONE_PULL.test(url) && isFixedText(text) && (text.match(PULLS) ?? []).every((one) => one === url) ? url : undefined;
}

const seconds = () => Math.floor(Date.now() / 1000);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const watchesIn = (record) => Object.values(record.attention).filter(({ value }) => value.type === "source");
/** What a watch follows. Pausing or renaming it leaves this as it is. */
const followed = ({ provider, config }) => sha256(JSON.stringify([provider, config]));
/** What its news is about: `initial` and `revision` are new each time its tool sets it again. */
const about = ({ provider, config: { initial, revision, ...subject } }) => sha256(JSON.stringify([provider, subject]));
const UNKNOWN_SESSION = "It was saved by another version of buzz-host. Its agent has to set it up again.";
/** A watch in words: GitHub's has the address of its pull request. */
const nameOf = ({ slug, value }) => value.name ?? Object.values(value.config).find((one) => typeof one === "string") ?? core.parseSlug(slug).id;
const completed = (record, object) => core.objectAt(record, object.slug, seconds())?.status === "completed";
const isOn = ({ attention }, { value }) =>
  value.enabled && attention[core.interestSlug(value.interest_id)] !== undefined && !core.interestPaused(attention, value.interest_id);

/** `tools`: plugin-tools.mjs. `attention`: the parts of attention.mjs this works with.
 * `runtimeNow(pubkey, watch)`: the runtime of the chat a watch wakes its agent in. */
export function createPluginWatches({ tools, attention, runtimeNow, log = console }) {
  const { load, mutate, wakeDir, room, handle } = attention;
  /** pubkey -> { done, stop }: the check or tool call that has the agent's watches now. */
  const running = new Map();
  /** "<pubkey> <slug>" -> when it is looked after next. Lost with buzz-host: then at once. */
  const next = new Map();
  let turn = Promise.resolve();
  let stopped = false;

  /** What is kept of a watch, anew when it follows something else:
   *   of, at    what it follows, and when that was saved;  about: what its news is about
   *   session   the runtime and folder of the session that set it
   *   changed   when the plugin last had something new to store
   *   said      what the plugin said that has not woken the agent yet
   *   reason    why it rests or, with `tries`, fails;  noted: the owner's Activity says so
   *   alone     another one it was looked after with failed: which of them, shows alone */
  function entryOf(state, { slug, value, modifiedAt }) {
    const { watches } = state.sources;
    const of = followed(value);
    const had = watches[slug]; // proto-safe: always "watch/…"
    if (had?.of === of && had.at === modifiedAt) return had;
    const { session, said, noted, tries } = had ?? {};
    // Its plugin counts that news as told, so it is kept when the agent sets the same watch
    // again. That it failed (tries) is no news by then.
    const news = had && (had.of === of || (had.about === about(value) && !tries)) ? { said } : {};
    // Saved anew, as when its owner switches it on again, it has all its tries.
    const next = { of, about: about(value), at: modifiedAt, changed: seconds(), session, noted, ...news };
    return (watches[slug] = JSON.parse(JSON.stringify(next))); // without what is undefined. proto-safe: always "watch/…"
  }
  const kept = (state, slug) => state.sources.watches[slug] ?? {}; // proto-safe: always "watch/…"
  /** Forgets what is kept of watches that are gone. */
  function tidy(state, record) {
    const { watches, storage } = state.sources;
    for (const slug of Object.keys(watches)) if (record.attention[slug]?.value.type !== "source") delete watches[slug];
    const used = new Set(watchesIn(record).map(({ value }) => tools.pluginOf(value.provider)));
    for (const plugin of Object.keys(storage)) if (!used.has(plugin)) delete storage[plugin];
  }

  /** Runs `work(signal)` after what has the agent's watches now. */
  async function exclusive(pubkey, work) {
    while (running.has(pubkey)) await running.get(pubkey).done;
    const stop = new AbortController();
    const done = work(stop.signal);
    running.set(pubkey, { stop, done: done.then(() => {}, () => {}).finally(() => running.delete(pubkey)) });
    return done;
  }
  /** One check at a time on this computer. One that is stopped before its turn doesn't wait for it. */
  const inTurn = (signal, work) => {
    let begun = false;
    const mine = turn.then(() => {
      if (signal.aborted) return;
      begun = true;
      return work();
    });
    turn = mine.catch(() => {});
    return Promise.race([mine, new Promise((leave) => signal.addEventListener("abort", () => begun || leave(), { once: true }))]);
  };

  /** Why a watch may not run now; undefined: it may. */
  async function whyNot(pubkey, value, session = {}) {
    try {
      const now = await runtimeNow?.(pubkey, value);
      const same = !now || String(session.runtime).split(":")[0] === now;
      return await tools.whyNot(pubkey, value.provider, same ? session : { ...session, runtime: now });
    } catch (error) {
      return error.message;
    }
  }

  // ---------- wakes ----------

  /** Whether what a watch said can wake its agent now. `take`: it does. */
  function canWake(pubkey, state, record, slug, take) {
    const entry = kept(state, slug);
    const object = record.attention[slug];
    return Boolean(record.attentionEnabled && entry.said && object && isOn(record, object) && !(entry.reason && !entry.tries) && room(pubkey, state, object.value.interest_id, { take }));
  }

  /** Wakes the agent with what its watches said and was saved. Whose the pull requests are is asked
   * right before, and not kept: a repository can change hands. */
  async function wakeAgent(pubkey, signal) {
    const state = await load(pubkey);
    const { record } = state;
    const ready = Object.keys(state.sources.watches).filter((slug) => canWake(pubkey, state, record, slug, false));
    if (!ready.length) return;
    const urls = [];
    for (const slug of ready) {
      const { value } = record.attention[slug];
      const url = value.channel && fixedNewsOf(value, kept(state, slug).said);
      if (url && !(await whyNot(pubkey, value, kept(state, slug).session))) urls.push(url);
    }
    const own = urls.length ? await tools.ownPulls(urls, signal) : new Set();
    if (signal.aborted) return; // it waits
    await mutate(pubkey, (current) => deliver(pubkey, current, current.record, own));
    await send(pubkey);
  }

  /** Starts a turn for each watch that said something, as far as there is room. `own`: the
   * addresses of the owner's own pull requests. -> the record */
  function deliver(pubkey, state, record, own) {
    for (const [slug, entry] of Object.entries(state.sources.watches)) {
      if (!canWake(pubkey, state, record, slug, true)) continue; // such as switched off during a check: it waits
      const object = record.attention[slug];
      const { interest_id: interest, provider, channel, root } = object.value;
      const at = seconds();
      const id = `att-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
      const text = entry.said;
      delete entry.said;
      const prompt = sourcePrompt({
        id: core.parseSlug(slug).id, provider, text, interest,
        instructions: record.attention[core.interestSlug(interest)].value.instructions,
        conversation: !!channel,
      });
      const wake = { type: "source", slug, interest, channel, root, modifiedAt: object.modifiedAt, over: completed(record, object), text: text.slice(0, 280), at };
      state.wakes[id] = {
        ...wake,
        request: {
          id, prompt: attention.finishPrompt(prompt, channel, pubkey),
          ...(channel ? { channel, ...(root ? { root } : {}), observed: [{ id: sha256(id), pubkey: OUTSIDE, kind: own.has(fixedNewsOf(object.value, text)) ? FIXED_TEXT : 9 }] } : {}),
        },
      };
      attention.history(state, { id, ...wake });
      record = attention.woke(record, slug, [{ at, text }], at);
      log.log(`attention: ${pubkey.slice(0, 8)} source ${slug} → wake ${id}`);
    }
    return record;
  }

  /** Writes the files of wakes that were saved, and of those buzz-host stopped before. */
  async function send(pubkey) {
    const open = Object.values((await load(pubkey)).wakes).filter((wake) => wake.request);
    if (!open.length) return;
    const dir = wakeDir(pubkey);
    await fs.mkdir(path.join(dir, "results"), { recursive: true, mode: 0o700 });
    // The runner renames a file it took, and may be done with it.
    const there = [...(await fs.readdir(dir)), ...(await fs.readdir(path.join(dir, "results")))];
    for (const { at, request } of open)
      if (!there.some((name) => name.includes(request.id)))
        await replaceFile(path.join(dir, `${at * 1000}-${request.id}.json`), JSON.stringify(request), { tmp: path.join(dir, `.${request.id}.tmp`) });
    await mutate(pubkey, (state) => {
      for (const { request } of open) {
        const wake = state.wakes[request.id];
        if (!wake) continue;
        delete wake.request;
        wake.at = seconds(); // the runner has it from now on (attention.mjs LOST_AFTER_S)
      }
      return state.record;
    });
  }

  // ---------- checks ----------

  const later = (pubkey, slug, inSeconds) => next.set(`${pubkey} ${slug}`, seconds() + inSeconds);
  function dueAt(pubkey, { slug, modifiedAt }) {
    const at = next.get(`${pubkey} ${slug}`) ?? modifiedAt + CHECK_S;
    return at > seconds() + RETRY_S ? 0 : at; // the clock was set back
  }

  /** Notes why a watch rests or fails, or, without `reason`, that it goes on. -> the record */
  function setReason(record, object, entry, reason, note = true) {
    if (reason) entry.reason = reason;
    else delete entry.reason;
    if (entry.noted === entry.reason || (reason && !note)) return record;
    if (reason) entry.noted = reason;
    else delete entry.noted;
    return attention.noted(record, object.slug, reason ? `Not watching now: ${reason}` : "Watching again.", seconds());
  }

  /** Looks after those of an agent's watches that are due. */
  async function look(pubkey, signal) {
    await send(pubkey);
    const state = await load(pubkey);
    const { record } = state;
    // The owner removed a watch in the app.
    if (Object.keys(state.sources.watches).some((slug) => record.attention[slug]?.value.type !== "source"))
      await mutate(pubkey, (current) => (tidy(current, current.record), current.record));
    if (!record.attentionEnabled) return;
    const mine = watchesIn(record).filter((object) => isOn(record, object));
    if (mine.some(({ slug }) => kept(state, slug).said)) await wakeAgent(pubkey, signal);
    const idle = mine.filter(({ value }) => !attention.busy(state, value.interest_id));
    if (!idle.some((object) => dueAt(pubkey, object) <= seconds())) return;
    const due = idle.filter((object) => dueAt(pubkey, object) <= seconds() + NEAR_S);

    const answers = new Map(); // the same question for many watches
    const ready = [];
    const rests = [];
    for (const object of due) {
      const { session } = kept(state, object.slug);
      const { provider, channel, root } = object.value;
      const question = JSON.stringify([provider, channel, root, session]);
      if (!answers.has(question)) {
        const reason = await whyNot(pubkey, object.value, session);
        answers.set(question, reason && !session && tools.pluginOf(provider) ? UNKNOWN_SESSION : reason);
      }
      const reason = answers.get(question);
      if (reason) rests.push([object, reason]);
      else ready.push(object);
      later(pubkey, object.slug, CHECK_S);
    }
    const resting = ready.filter(({ slug }) => kept(state, slug).reason && !kept(state, slug).tries);
    if (rests.length || resting.length)
      await mutate(pubkey, (current) => {
        let after = current.record;
        for (const [object, reason] of [...rests, ...resting.map((object) => [object])])
          if (after.attention[object.slug]) {
            const entry = entryOf(current, object);
            delete entry.tries;
            after = setReason(after, object, entry, reason);
          }
        return after;
      });

    const groups = new Map();
    for (const object of ready) {
      const { said, alone } = kept(state, object.slug);
      if (said || completed(record, object)) continue;
      const key = alone ? object.slug : object.value.provider;
      groups.set(key, [...(groups.get(key) ?? []), object]);
    }
    for (const group of groups.values()) {
      const looked = await inTurn(signal, () => check(pubkey, group, signal));
      // After its turn: this may ask GitHub something, and other agents' checks need not wait for that.
      if (looked) await wakeAgent(pubkey, signal);
    }
  }

  /** One check of watches with the same source, and saving what it found. -> whether it did */
  async function check(pubkey, group, signal) {
    const { provider } = group[0].value;
    const plugin = tools.pluginOf(provider);
    const state = await load(pubkey);
    let result;
    try {
      const storage = state.sources.storage[plugin] ?? {}; // proto-safe: a plugin's id from this code's own list
      result = await tools.check(pubkey, provider, { slugs: group.map(({ slug }) => slug), attention: state.record.attention, storage, signal });
      if (JSON.stringify(result.storage).length > MAX_STORAGE) throw new Error("The plugin wants to store too much.");
    } catch (error) {
      result = { said: [], over: [], failed: [], trouble: { reason: error.message, partly: false } };
    }
    // Stopped, or switched off meanwhile: as if it had not looked.
    if (signal.aborted || (await whyNot(pubkey, group[0].value, kept(state, group[0].slug).session))) return;
    await mutate(pubkey, (current) => settle(pubkey, current, group, plugin, result));
    return true;
  }

  function settle(pubkey, state, group, plugin, { said, over, failed, storage, trouble }) {
    const { storage: stored } = state.sources;
    const changed = storage && JSON.stringify(storage) !== JSON.stringify(stored[plugin] ?? {}); // proto-safe: as above
    if (changed) stored[plugin] = storage;
    const now = seconds();
    let { record } = state;
    const told = [];
    const ended = [];
    for (const { slug, value } of group) {
      const object = record.attention[slug];
      if (object?.value.type !== "source" || followed(object.value) !== followed(value)) continue;
      const entry = entryOf(state, object);
      const text = said.filter((one) => one.slug === slug).map((one) => one.text).join("\n\n");
      const isOver = over.includes(slug);
      const reason = failed.find((one) => one.slug === slug)?.reason ?? (text || isOver ? undefined : trouble?.reason);
      if (text) entry.said = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[shortened]` : text;
      if (!reason) {
        delete entry.tries;
        delete entry.alone;
        record = setReason(record, object, entry);
        if (changed || text) entry.changed = now;
        later(pubkey, slug, Math.min(SLOWEST_S, Math.max(CHECK_S, Math.floor((now - entry.changed) / SLOWER))));
        if (isOver) ended.push(object);
        continue;
      }
      if (trouble?.partly && group.length > 1) {
        entry.alone = true;
        later(pubkey, slug, 0);
        continue;
      }
      entry.tries = (entry.tries ?? 0) + 1;
      record = setReason(record, object, entry, reason, entry.tries >= NOTE_AT);
      later(pubkey, slug, Math.min(RETRY_S, CHECK_S * 2 ** (entry.tries - 1)));
      if (entry.tries === WARN_AT || entry.tries === STOP_AT) told.push(object);
      if (entry.tries === STOP_AT) ended.push(object);
    }
    // One wake, however many of them fail.
    if (told.length) {
      const [first] = told;
      const entry = entryOf(state, first);
      const isEnd = entry.tries === STOP_AT;
      entry.said = [
        `${told.length === 1 ? "This watch" : `These ${told.length} watches`} could not be checked for about ${isEnd ? "a day, so it has ended" : "an hour"}: ${entry.reason}`,
        ...told.map((object) => `- ${nameOf(object)}`),
        isEnd ? "Set it up again once that is put right." : "It is tried again, about once an hour, for a day. Tell your owner if they have to put something right.",
      ].join("\n");
    }
    for (const object of ended)
      record = entryOf(state, object).said
        ? { ...record, sourceRuns: { ...record.sourceRuns, [object.slug]: JSON.stringify(record.attention[object.slug]) } } // as Buzz's sourceSignature
        : core.setAttention(record, object.slug, null);
    tidy(state, record);
    return record;
  }

  return {
    /** Called every few seconds. Goes on by itself. */
    pass(pubkey) {
      if (stopped || running.has(pubkey)) return;
      exclusive(pubkey, (signal) => look(pubkey, signal)).catch((error) => log.warn(`attention: ${pubkey.slice(0, 8)} plugin watches: ${error.message}`));
    },
    /** For tests: when a pass that was started is done. */
    settled: async (pubkey) => running.get(pubkey)?.done,
    /** A tool that sets up, changes or ends a watch: `work` gets the agent's Attention and
     * what the plugin stored, and gives back { result, storage }. */
    async set(pubkey, plugin, session, work) {
      running.get(pubkey)?.stop.abort();
      return exclusive(pubkey, async () => {
        const state = await load(pubkey);
        const { attentionEnabled, attention: objects } = state.record;
        const stored = state.sources.storage[plugin] ?? {}; // proto-safe: a plugin's id from this code's own list
        const { result, storage } = await work({ enabled: attentionEnabled === true, attention: objects, storage: stored, handle: handle(pubkey, state, session) });
        await mutate(pubkey, (current) => {
          current.sources.storage[plugin] = storage;
          tidy(current, current.record);
          return current.record;
        });
        return result;
      });
    },
    /** Refuses a new watch, or one of another source, that could not run here. */
    async admit(pubkey, prior, value, session) {
      if (value?.type !== "source" || prior?.provider === value.provider) return;
      const reason = await whyNot(pubkey, value, session);
      if (reason) throw new Error(`invalid-operation: ${reason}`);
    },
    /** An agent saved a watch: remembers from which session, inside the same change. */
    saved(state, record, slug, session) {
      const object = record.attention[slug];
      if (object?.value.type !== "source") return tidy(state, record);
      if (!state.record.attention[slug] && watchesIn(record).length > WATCH_LIMIT)
        throw new Error(`invalid: you can have at most ${WATCH_LIMIT} watches of this kind; remove one first`);
      const entry = entryOf(state, object);
      if (session?.runtime) entry.session = { runtime: session.runtime, cwd: session.cwd };
    },
    /** Why a watch isn't looked after now, for whoever reads it. */
    reasonOf: (state, slug) => kept(state, slug).reason,
    async stop() {
      stopped = true;
      for (const { stop } of running.values()) stop.abort();
      await Promise.all([...running.values()].map(({ done }) => done));
    },
    forget(pubkey) {
      running.get(pubkey)?.stop.abort();
      for (const key of [...next.keys()]) if (key.startsWith(pubkey)) next.delete(key);
    },
  };
}
