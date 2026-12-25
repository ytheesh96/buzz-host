// Which of Buzz's plugins each owner has on, for the plugin tools of their agents
// here (plugin-tools.mjs). The owner's app says it, when it connects and when they
// flip a switch, and it is kept, so it also holds with the app closed. The app tells
// what each switch shows, so a plugin that starts on or off in Buzz does here too.
// While nobody has said anything of a plugin for an owner, all is as it was before
// there were switches: Docs is on, the others are off.
//
// The report is an event signed with the owner's key and never published, so who
// sent it doesn't matter: nobody can set what is on for someone else. Contract:
//   kind 45010, tags [["type", "buzz-host.plugins"]], content
//   {"plugins": {"<plugin id>": {"on": true, "at": <ms>}}}
// `at` is when the switch was last flipped on that computer, 0 for never seen.
//
// Several computers: the switch flipped last counts, on whichever computer. Opening
// Buzz on another one changes nothing. Between switches never flipped, on wins. So
// the order in which computers connect makes no difference.
import fs from "node:fs";
import { replaceFile } from "./atomic-write.mjs";
import { verifySignedEvent } from "./delegate-executor.mjs";
import { ON_UNTOLD } from "./plugin-tools-on.mjs";

const KIND = 45010; // what Buzz's app lets its owner's key sign for a plugin: an artifact
const TYPE = "buzz-host.plugins";
const MAX_CONTENT = 16_384;
const HEX64 = /^[0-9a-f]{64}$/;
/** Flips dated later than this host's clock that are remembered for a switch. */
const MAX_AHEAD = 16;

/** What the file says of one owner, without what this version can't read. */
function readOwner(entry) {
  const plugins = Object.entries(entry?.plugins ?? {}).flatMap(([id, one]) => {
    if (typeof one?.on !== "boolean" || !Number.isSafeInteger(one.at)) return [];
    const ahead = Array.isArray(one.ahead) ? one.ahead.filter(Number.isSafeInteger) : [];
    return [[id, { on: one.on, at: one.at, ...(ahead.length ? { ahead } : {}) }]];
  });
  return { plugins: Object.fromEntries(plugins), ...(typeof entry?.token === "string" ? { token: entry.token } : {}) };
}

export function createPluginSwitches({ file, plugins, now = Date.now, log = console }) {
  /** owner -> { plugins: {id -> {on, at, ahead?}}, token? } `ahead`: the times of flips from a clock
   * that was ahead, each counted once, when it came. `token`: the guest token of someone not known here yet. */
  let owners = new Map();
  try {
    const read = Object.entries(JSON.parse(fs.readFileSync(file, "utf8")));
    owners = new Map(read.filter(([owner]) => HEX64.test(owner)).map(([owner, entry]) => [owner, readOwner(entry)]));
  } catch (error) {
    if (error.code !== "ENOENT") log.warn?.(`plugin switches not read: ${error.message}`);
  }
  let saved = JSON.stringify(Object.fromEntries(owners));
  const listeners = new Set();
  const isOn = (owner, id) => owners.get(owner)?.plugins[id]?.on ?? ON_UNTOLD.has(id);
  let saving = Promise.resolve();
  const save = () => {
    const next = saving.then(async () => {
      const text = JSON.stringify(Object.fromEntries(owners));
      if (text === saved) return;
      await replaceFile(file, text);
      saved = text;
    });
    saving = next.catch(() => {});
    return next;
  };

  function read(event) {
    const type = event?.tags?.filter?.((tag) => tag?.[0] === "type");
    if (event?.kind !== KIND || type?.length !== 1 || type[0][1] !== TYPE || !(event.content?.length <= MAX_CONTENT) || !verifySignedEvent(event))
      throw new Error("This isn't a plugin report signed by its owner.");
    const told = JSON.parse(event.content)?.plugins;
    return plugins.flatMap((id) => {
      if (!told || !Object.hasOwn(told, id)) return [];
      const { on, at } = told[id] ?? {}; // proto-safe: an own key, checked above
      if (typeof on !== "boolean" || !Number.isSafeInteger(at) || at < 0) throw new Error("This plugin report can't be read.");
      return [[id, { on, at }]];
    });
  }

  return {
    plugins,
    isOn,
    /** Takes an owner's report over `session`. -> what is on for them now */
    async report(event, session) {
      const told = read(event);
      const owner = event.pubkey;
      if (session?.ownerPubkey && session.ownerPubkey !== owner) throw new Error("This access token is bound to another user");
      const before = owners.get(owner);
      // A guest who has no agent yet can be anyone: one at a time for each token.
      const token = session?.role === "guest" && !session.ownerPubkey && (!before || before.token) ? session.tokenId : undefined;
      if (token) for (const [other, entry] of owners) if (other !== owner && entry.token === token) owners.delete(other);
      const kept = { ...before?.plugins };
      const flipped = [];
      for (const [id, said] of told) {
        const had = kept[id];
        // A clock that is ahead must not win for ever, nor again each time its app
        // connects: its flip counts once, as made now.
        if (had?.ahead?.includes(said.at)) continue;
        const next = { on: said.on, at: Math.min(said.at, now()) };
        const ahead = [...(had?.ahead ?? []), ...(said.at > next.at ? [said.at] : [])].slice(-MAX_AHEAD);
        if (ahead.length) next.ahead = ahead;
        if (had && !(next.at > had.at || (next.at === had.at && next.on && !had.on))) continue;
        if (isOn(owner, id) !== next.on) flipped.push(id);
        kept[id] = next;
      }
      owners.set(owner, { plugins: kept, ...(token ? { token } : {}) });
      if (flipped.length) for (const listener of listeners) listener(owner);
      await save();
      return { plugins: Object.fromEntries(plugins.map((id) => [id, isOn(owner, id)])) };
    },
    /** `listener(owner)` when what is on for them changed. */
    onChange: (listener) => void listeners.add(listener),
  };
}
