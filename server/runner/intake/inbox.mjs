// Which messages this agent has taken and finished, kept in <agentDir>/inbox.json, so that the
// next runner can answer what was sent while none was running (or was cut short by a crash):
// see missed.mjs. Ids and times only, never what a message says.
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../../atomic-write.mjs";
import { readRecoveryState } from "../recovery/state.mjs";
import { readSessionChats } from "../session/chat-settings.mjs";
import { inChannelScope } from "./scope.mjs";

export const INBOX_FILE = "inbox.json";
/** Messages older than this are never answered late. */
export const LOOK_BACK_MS = 12 * 60 * 60_000;
/** Read this much further back than the last sign of the relay: clocks differ, and the relay stores late. */
export const LOOK_BACK_SLACK_MS = 10 * 60_000;
/** How often the last sign of the relay, and of this runner, is noted. */
export const BEAT_MS = 2 * 60_000;
/** Something the agent did this long after this file's runner was last seen (killed; or stopped politely) was another runner's. */
const GAP_AFTER_KILL_SECS = BEAT_MS / 1000 + 60;
const GAP_AFTER_STOP_SECS = 15;
const MAX_GAPS = 50;
/** Finished messages remembered. */
export const MAX_DONE = 5_000;
const VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const seconds = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);

export class Inbox {
  constructor({ agentDir = "", clock = Date.now, log = console } = {}) {
    this.file = agentDir ? path.join(agentDir, INBOX_FILE) : "";
    this.clock = clock;
    this.log = log;
    /** When this file began, and when the relay last said anything (seconds). */
    this.since = seconds(clock() / 1000);
    this.heardAt = 0;
    /** id → { at, tries, began, beganAt }: taken, its turn not ended. `tries`: turns that never ended; `beganAt`: when the first began (seconds). */
    this.open = new Map();
    /** id → created_at of messages that are dealt with. */
    this.done = new Map();
    /** Ids this runner took. */
    this.taken = new Set();
    /** No file, or an unusable one: there is nothing from before to answer. */
    this.fresh = true;
    /** Conversation key → { at, told }: nothing sent there up to then is answered late. `told`: whoever stopped it knows. */
    this.stops = new Map();
    /** [from, to] (seconds): when this file's runner was off, since the last finished look back. */
    this.gaps = [];
    /** Another runner (an older version, another computer) ran in a gap: what came before this may be done already. */
    this.unsureBefore = 0;
    this.writing = null;
    this.next = null;
    this.closed = false;
  }

  /** Without a file (first start, or it can't be read) nothing from before now is answered. */
  async load() {
    if (!this.file) return this;
    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(this.file, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") this.log.warn?.(`inbox: ${error.message}; starting clean`);
    }
    if (raw?.version === VERSION) {
      this.since = seconds(raw.since) || this.since;
      this.heardAt = seconds(raw.heardAt);
      for (const [id, entry] of Object.entries(raw.open ?? {})) {
        if (HEX64.test(id)) this.open.set(id, { at: seconds(entry?.at), tries: seconds(entry?.tries), began: entry?.began === true, ...(entry?.beganAt ? { beganAt: seconds(entry.beganAt) } : {}) });
      }
      for (const [id, at] of Object.entries(raw.done ?? {})) if (HEX64.test(id)) this.done.set(id, seconds(at));
      for (const [key, stop] of Object.entries(raw.stops ?? {})) this.stops.set(key, { at: seconds(stop?.at), told: stop?.told === true, ...(stop?.sent ? { sent: seconds(stop.sent) } : {}) });
      this.unsureBefore = seconds(raw.unsureBefore);
      this.fresh = false;
      const now = seconds(this.clock() / 1000);
      const from = (seconds(raw.ranAt) || this.heardAt || this.since) + (raw.stopped === true ? GAP_AFTER_STOP_SECS : GAP_AFTER_KILL_SECS);
      this.gaps = (Array.isArray(raw.gaps) ? raw.gaps : []).map(([a, b]) => [seconds(a), seconds(b)]);
      if (from < now) this.gaps = [...this.gaps, [from, now]].slice(-MAX_GAPS);
      for (const at of await otherRuns(path.dirname(this.file), this.log)) this.ranElsewhere(at);
    }
    await this.save();
    return this;
  }

  /** The agent was at work at `at`: in a gap, that was another runner, and nothing from before the gap's end is run. */
  ranElsewhere(at) {
    const until = Math.max(0, ...this.gaps.filter(([from, to]) => at >= from && at < to).map(([, to]) => to));
    if (until <= this.unsureBefore) return;
    this.log.warn?.("inbox: another version or computer ran this agent since; nothing sent before now is started");
    this.unsureBefore = until;
    void this.save();
  }

  /** The look back is finished: its gaps are dealt with. */
  settled() {
    this.gaps = [];
  }

  /**
   * Nothing sent in conversation `key` (a channel: all of its) up to `at` (seconds) is answered
   * late, also after a restart. `sent`: when the stop itself says it was sent, by a clock that is ahead.
   */
  stop(key, at, { told = true, sent = 0 } = {}) {
    this.stops.delete(key);
    this.stops.set(key, { at: seconds(at), told, ...(sent ? { sent: seconds(sent) } : {}) });
    return this.save();
  }

  /**
   * The stop that covers a message sent in conversation `key` at `at`, or null. One that says it
   * was sent later than now comes from a clock that is ahead, like the stop's own (`sent`).
   */
  stopOver(key, at) {
    const now = seconds(this.clock() / 1000);
    let found = null;
    for (const [over, stop] of this.stops) {
      if ((over === key || inChannelScope(key, over)) && (at <= stop.at || (at > now && at <= (stop.sent ?? 0))) && !found?.told) found = stop;
    }
    return found;
  }

  /** From when (seconds) messages may have been missed. */
  missedSince() {
    const heard = this.heardAt ? this.heardAt - LOOK_BACK_SLACK_MS / 1000 : 0;
    return Math.max(seconds((this.clock() - LOOK_BACK_MS) / 1000), this.since, heard);
  }

  /** Is this message still to be dealt with, by nobody yet? */
  wants(id) { return !this.done.has(id) && !this.taken.has(id); }

  /** Taken by an earlier runner that didn't finish it: main.mjs answerMissed knows what to do with it. */
  isLeft(id) { return this.open.has(id) && !this.taken.has(id); }

  /** Take `event` for a turn. False: it was dealt with, or this runner has it already. */
  accept(event) {
    const id = String(event?.id ?? "");
    if (!this.wants(id)) return false;
    this.taken.add(id);
    if (!this.open.has(id)) this.open.set(id, { at: seconds(event.created_at), tries: 0, began: false });
    void this.save();
    return true;
  }

  /** A turn with these messages starts: on disk before it does. */
  begin(ids) {
    for (const id of ids) {
      const entry = this.open.get(id);
      if (!entry) continue;
      // Begun by an older version, or perhaps before this file: then it is only known when it was sent.
      entry.beganAt ??= entry.began || (this.fresh && entry.at < this.since) ? entry.at : seconds(this.clock() / 1000);
      entry.tries++;
      entry.began = true;
    }
    return this.save();
  }

  /** From when (seconds) a post of an earlier runner may be the answer to this message: when it began on it. */
  answeredFrom(event) { return this.open.get(event?.id)?.beganAt ?? Infinity; }

  /** Their turn was stopped by a restart, which is no fault of theirs. */
  release(ids) {
    for (const id of ids) {
      const entry = this.open.get(id);
      if (entry) entry.tries = Math.max(0, entry.tries - 1);
    }
    return this.save();
  }

  finish(ids) {
    for (const id of ids) {
      if (!HEX64.test(id)) continue;
      this.done.set(id, this.open.get(id)?.at || seconds(this.clock() / 1000));
      this.open.delete(id);
      this.taken.delete(id);
    }
    return this.save();
  }

  /** The relay was last heard at `ms`: everything sent before that has reached this runner. */
  heard(ms) {
    if (seconds(ms / 1000) <= this.heardAt) return this.writing ?? Promise.resolve();
    this.heardAt = seconds(ms / 1000);
    return this.save();
  }

  /** Resolves once what is known now is on disk. Calls during a write share the next one. */
  save() {
    if (!this.file || this.closed) return Promise.resolve();
    if (this.writing) return (this.next ??= this.writing.then(() => { this.next = null; return this.save(); }));
    this.writing = this.write()
      .catch((error) => this.log.warn?.(`inbox: ${error.message}`))
      .finally(() => { this.writing = null; });
    return this.writing;
  }

  /** Write what is left, then nothing more. */
  async close() {
    this.stopped = true;
    await this.save();
    this.closed = true;
    await this.writing;
  }

  async write() {
    const oldest = seconds((this.clock() - LOOK_BACK_MS - 60 * 60_000) / 1000);
    for (const [id, at] of this.done) if (at < oldest) this.done.delete(id);
    for (const id of [...this.done.keys()].slice(0, Math.max(0, this.done.size - MAX_DONE))) this.done.delete(id);
    for (const [key, stop] of this.stops) if (stop.at < oldest) this.stops.delete(key);
    await replaceFile(this.file, JSON.stringify({ version: VERSION, since: this.since, heardAt: this.heardAt, ranAt: seconds(this.clock() / 1000), ...(this.stopped ? { stopped: true } : {}), ...(this.gaps.length ? { gaps: this.gaps } : {}), ...(this.unsureBefore ? { unsureBefore: this.unsureBefore } : {}), ...(this.stops.size ? { stops: Object.fromEntries(this.stops) } : {}), open: Object.fromEntries(this.open), done: Object.fromEntries(this.done) }));
  }
}

/**
 * When runners of any version were at work here (seconds), from files older ones write too: each
 * start writes recovery-state.json, each turn session-chats.json. Read before this start does.
 */
async function otherRuns(agentDir, log) {
  const chats = await readSessionChats(agentDir).catch(() => ({}));
  const recovery = await readRecoveryState(agentDir, { now: 0, log }).catch(() => null);
  return [recovery?.updatedAtMs, ...Object.values(chats ?? {}).flatMap((entry) => [entry?.at, entry?.lastTurnAt])]
    .filter((ms) => Number(ms) > 0).map((ms) => seconds(ms / 1000));
}
