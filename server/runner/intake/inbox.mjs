// Which messages this agent has taken and finished, kept in <agentDir>/inbox.json, so that the
// next runner can answer what was sent while none was running (or was cut short by a crash):
// see missed.mjs. Ids and times only, never what a message says.
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../../atomic-write.mjs";

export const INBOX_FILE = "inbox.json";
/** Messages older than this are never answered late. */
export const LOOK_BACK_MS = 12 * 60 * 60_000;
/** Read this much further back than the last sign of the relay: clocks differ, and the relay stores late. */
export const LOOK_BACK_SLACK_MS = 10 * 60_000;
/** How often the last sign of the relay is noted. */
export const BEAT_MS = 2 * 60_000;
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
    /** id → { at, tries, began }: taken, its turn not ended. `tries`: turns that never ended. */
    this.open = new Map();
    /** id → created_at of messages that are dealt with. */
    this.done = new Map();
    /** Ids this runner took. */
    this.taken = new Set();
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
        if (HEX64.test(id)) this.open.set(id, { at: seconds(entry?.at), tries: seconds(entry?.tries), began: entry?.began === true });
      }
      for (const [id, at] of Object.entries(raw.done ?? {})) if (HEX64.test(id)) this.done.set(id, seconds(at));
    } else {
      await this.save();
    }
    return this;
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
      if (entry) { entry.tries++; entry.began = true; }
    }
    return this.save();
  }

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
    await this.save();
    this.closed = true;
    await this.writing;
  }

  async write() {
    const oldest = seconds((this.clock() - LOOK_BACK_MS - 60 * 60_000) / 1000);
    for (const [id, at] of this.done) if (at < oldest) this.done.delete(id);
    for (const id of [...this.done.keys()].slice(0, Math.max(0, this.done.size - MAX_DONE))) this.done.delete(id);
    await replaceFile(this.file, JSON.stringify({ version: VERSION, since: this.since, heardAt: this.heardAt, open: Object.fromEntries(this.open), done: Object.fromEntries(this.done) }));
  }
}
