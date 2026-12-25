// The agent tools of Buzz's own plugins (Docs so far), run from the plugins' own
// code with the Buzz app closed. The code is server/plugin-tools-core.mjs, built
// from buzz-app by plugin-tools/build.mjs (which says how to renew it).
//
// It runs in a process of its own, one per owner, started on the first call and
// ended when idle: no keys, files, network or programs (Node's --permission).
// This side keeps the keys. The process asks for each read and post, and gets it
// as the calling agent, only while that agent's call runs, and only what RULES
// lets the plugin have.
//
// A doc's channel is where this differs from the app. There the owner's key makes
// it and adds the agent. Here is only the agent's key, so the agent makes it,
// makes its owner the channel's owner and steps down to member before any content
// is written. Both end the same: the doc is among the owner's own Docs, they
// manage its sharing, and the agent can edit it.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentRelay } from "./memory.mjs";
import { PLUGINS } from "./plugin-tools-list.mjs";
import { PLUGINS_ON, WAIT_MS } from "./plugin-tools-on.mjs";

const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugin-tools-core.mjs");
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const IDLE_MS = 5 * 60_000;
/** Under the MCP server's own limit for a call, so the agent gets this side's reason. */
const CALL_MS = 55_000;
/** A process that leaves two of these unanswered while a call runs is hung. */
const PING_MS = 5_000;
const MEMORY_MB = 256;
/** One line from the process: a doc is at most 256 KiB, a page of ten 2.5 MiB. */
const MAX_LINE = 16 << 20;
const MAX_FILTERS = 50;
const COMMUNITY_INFO_MS = 60 * 60_000;

const DOC_LABEL = "buzz.docs";
/** What each plugin may read and post. */
const RULES = new Map([
  [
    "buzz.docs",
    {
      // Channels with their members and roles, and doc revisions: never messages.
      reads: new Set([39000, 39001, 39002, 45010]),
      /** One new revision of the doc the agent named, where the agent said it is or `channel.join` found it. */
      mayPost: ({ call, template, tag }) =>
        ["doc_set", "doc_delete"].includes(call.tool) &&
        template.kind === 45010 &&
        tag("type") === "buzz.doc" &&
        tag("d") === call.args.id &&
        tag("h") !== undefined &&
        tag("h") === call.channel,
      /** Calls that make the same doc take turns: a retry can come while the first try still runs. */
      turnOf: (tool, args) => (tool === "doc_set" && args.channel === undefined ? String(args.id) : undefined),
      channelLabels: (args) => [DOC_LABEL, `${DOC_LABEL}.${args.id}`],
    },
  ],
]);
/** More than any tool takes: one huge text would hold up the owner's other calls. */
const MAX_ARGS = 4 << 20;
const [MAJOR, MINOR] = process.versions.node.split(".").map(Number);
/** Node 25's --permission is the first that closes the network, and 25.3's the
 * first that closes unix sockets too: buzz-host's own, D-Bus, Docker. */
const CAN_LOCK = MAJOR > 25 || (MAJOR === 25 && MINOR >= 3);
const PLUGIN_OF = new Map(PLUGINS.flatMap(({ id, tools }) => tools.map((tool) => [tool.name, id])));

/** A tag that appears once with one value; anything else is not trusted. */
const tagOf = (event, name) => {
  const found = event.tags.filter((tag) => tag[0] === name);
  return found.length === 1 && found[0].length === 2 ? found[0][1] : undefined;
};
/** The relay's own answer that it will not take a post, as against no answer. */
const isRefusal = (error) => /^4(?!08|29)\d\d /.test(error.message);

/** A community's origin as links to its docs carry it: https, no path. */
export function communityOrigin(relay) {
  const url = new URL(relay.trim().replace(/^ws/i, "http"));
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("Use a community origin without credentials or a path.");
  url.protocol = "https:";
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
  return url.origin;
}

// ---------- what the process may ask for ----------

const roles = async (relay, channel) => {
  const [roster] = await relay.query({ kinds: [39002], "#d": [channel], limit: 1, consistency: "strong" });
  return new Map((roster?.tags ?? []).filter(([key]) => key === "p").map((tag) => [tag[1], tag[3]]));
};
const grant = (relay, channel, pubkey, role) =>
  relay.publish({ kind: 9000, content: "", tags: [["h", channel], ["p", pubkey], ["role", role]] });

/** The relay for one call: a request of several steps goes no further once the call has ended. */
const whileRunning = (relay, running) =>
  Object.fromEntries(
    Object.entries(relay).map(([key, value]) => [
      key,
      typeof value !== "function"
        ? value
        : (...args) => {
            if (!running()) throw new Error("This call has ended.");
            return value(...args);
          },
    ]),
  );

const requests = {
  async query({ relay, rules }, { filters }) {
    if (!Array.isArray(filters) || !filters.length || filters.length > MAX_FILTERS) throw new Error("Bad read.");
    for (const filter of filters)
      if (!filter?.kinds?.length || !filter.kinds.every((kind) => rules.reads.has(kind)))
        throw new Error("This plugin may not read that.");
    return relay.query(filters);
  },
  async summaries({ relay, rules }, { filter }) {
    const kinds = filter?.query?.kinds;
    if (filter?.artifact !== "summary" || !kinds?.length || !kinds.every((kind) => rules.reads.has(kind)))
      throw new Error("This plugin may not read that.");
    return relay.summaries(filter);
  },
  /** An event with the owner's signed statement that this agent is theirs. */
  async ownership({ relay }) {
    const own = relay.ownership();
    return own ? [own] : relay.query({ kinds: [0], authors: [relay.pubkey], limit: 1, consistency: "strong" });
  },
  async publish(call, { template }) {
    const { kind, content, tags } = template ?? {};
    if (typeof content !== "string" || !Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string")))
      throw new Error("Bad post.");
    if (call.posted || !call.rules.mayPost({ call, template, tag: (name) => tagOf(template, name) }))
      throw new Error("This plugin may not post that.");
    call.posted = true;
    return call.relay.publish({ kind, content, tags });
  },
  /** The private channel for a new doc, with the owner owning it. The same doc id
   * always gives the same channel, so a retry can't make a second one: not while
   * the first try still runs, and not after buzz-host or the relay went away. */
  async "channel.create"({ relay, rules, args }, { input }) {
    const labels = rules.channelLabels(args);
    if (!UUID.test(args.id ?? "") || input?.visibility !== "private" || input.system !== true || input.labels?.join() !== labels.join() || typeof input.name !== "string")
      throw new Error("This plugin may not make that channel.");
    const mine = { kinds: [39000], "#P": [relay.pubkey], limit: 1, consistency: "strong" };
    // By label first: docs made before channels had fixed ids.
    const [had] = await relay.query({ ...mine, "#t": [labels.at(-1)] });
    const channel = had ? tagOf(had, "d") : relay.uuidFor(labels.at(-1));
    if (!UUID.test(channel ?? "")) throw new Error("The doc's channel could not be read.");
    if (!had) {
      try {
        await relay.publish({
          kind: 9007,
          content: "",
          tags: [["h", channel], ["name", input.name.slice(0, 100)], ["visibility", "private"], ["channel_type", "system"], ...labels.map((label) => ["t", label])],
        });
      } catch (error) {
        const [made] = await relay.query({ ...mine, "#d": [channel] }).catch(() => []);
        if (!made) throw error;
      }
    }
    // The owner comes first: a channel keeps an owner throughout.
    if (relay.owner !== relay.pubkey && (await roles(relay, channel)).get(relay.owner) !== "owner")
      await grant(relay, channel, relay.owner, "owner");
    return channel;
  },
  /** Makes the calling agent a member of the doc's channel, and lets this call post there. */
  async "channel.join"(call, { channel, pubkey }) {
    const { relay, rules, args } = call;
    if (pubkey !== relay.pubkey || !UUID.test(channel ?? "")) throw new Error("This plugin may not add that member.");
    const [meta] = await relay.query({ kinds: [39000], "#d": [channel], limit: 1, consistency: "strong" });
    const [type, ...labels] = (meta?.tags ?? []).filter(([key]) => key === "t").map((tag) => tag[1]);
    if (type !== "system" || !meta.tags.some(([key]) => key === "private") || !rules.channelLabels(args).every((label) => labels.includes(label)))
      throw new Error("That is not this doc's channel.");
    if (relay.owner !== relay.pubkey) {
      if ((await roles(relay, channel)).get(relay.pubkey) !== "member") await grant(relay, channel, relay.pubkey, "member");
      const now = await roles(relay, channel);
      if (now.get(relay.owner) !== "owner" || now.get(relay.pubkey) !== "member")
        throw new Error("The doc's access could not be confirmed, so nothing was written.");
    }
    call.channel = channel;
  },
};

// ---------- the process ----------

/** One owner's plugin process. `onEnd` is called once, when it is gone. */
function startProcess({ core, node, pingMs, log, onEnd }) {
  const child = spawn(
    node,
    // node:sqlite opens and makes files whatever --permission says.
    ["--permission", `--allow-fs-read=${core}`, "--no-experimental-sqlite", `--max-old-space-size=${MEMORY_MB}`, core],
    { cwd: "/", env: { LANG: "C.UTF-8" }, stdio: ["pipe", "pipe", "pipe"] },
  );
  const calls = new Map(); // id -> running call
  let lastId = 0;
  let unanswered = 0;
  let ended = null; // why it is gone, in words for the agent

  const send = (message) => {
    if (!ended) child.stdin?.write(`${JSON.stringify(message)}\n`);
  };
  function end(reason) {
    if (ended) return;
    ended = reason;
    clearInterval(pinging);
    child.kill("SIGKILL");
    for (const call of [...calls.values()]) call.fail(new Error(reason));
    onEnd();
  }
  // First, as a start without free file descriptors has no pipes to listen to,
  // and an "error" nobody hears would end buzz-host.
  child.on("error", (error) => {
    log.warn?.(`plugin tools: could not start: ${error.message}`);
    end("The plugin's tools could not be started on this host.");
  });
  const pinging = setInterval(() => {
    if (!calls.size) return void (unanswered = 0);
    if (unanswered >= 2) {
      log.warn?.("plugin tools: the process stopped answering");
      return end("The plugin's tools stopped answering and were started again. Try this call again.");
    }
    unanswered += 1;
    send({ id: 0, op: "ping" });
  }, pingMs);
  pinging.unref();

  async function answer(message) {
    const { rid, op } = message;
    const call = calls.get(message.call);
    try {
      if (!call) throw new Error("This call has ended.");
      if (!Object.hasOwn(requests, op)) throw new Error(`Unknown request ${op}`);
      const result = await requests[op](call, message);
      send({ rid, result: result ?? null });
    } catch (error) {
      const text = String(error?.message ?? error);
      send({ rid, error: text, ...(op === "publish" && isRefusal({ message: text }) ? { refused: true } : {}) });
    }
  }
  function receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {}
    if (!message || typeof message !== "object") {
      log.warn?.("plugin tools: the process sent something that is not a message");
      return end("The plugin's tools failed and were started again. Try this call again.");
    }
    if (message.rid !== undefined) return void answer(message);
    if (message.id === 0) return void (unanswered = 0);
    const call = calls.get(message.id);
    if (message.error !== undefined) call?.fail(new Error(String(message.error)));
    else call?.done(message.result);
  }

  let buffered = [];
  let size = 0;
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    const lines = chunk.split("\n");
    const rest = lines.pop();
    for (const line of lines) {
      const whole = buffered.join("") + line;
      buffered = [];
      size = 0;
      if (whole.trim()) receive(whole);
    }
    if (rest) buffered.push(rest);
    size += rest.length;
    if (size > MAX_LINE) end("The plugin's tools sent too much and were stopped. Try a smaller read.");
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (text) => log.warn?.(`plugin tools: ${text.trim().slice(0, 2000)}`));
  child.stdin?.on("error", () => {});
  child.on("exit", (code, signal) => {
    if (!ended) log.warn?.(`plugin tools: the process ended (${signal ?? code})`);
    end("The plugin's tools stopped and are started again on the next call. Try this call again.");
  });

  return {
    pid: child.pid,
    busy: () => calls.size > 0,
    /** Ends the running calls of one plugin. */
    cut(plugin, reason) {
      for (const call of [...calls.values()]) if (call.plugin === plugin) call.cut(reason);
    },
    end: () => end("buzz-host is stopping; try again in a moment."),
    /** Runs one tool. Rejects at once when `signal` aborts; the process is told to stop too. */
    run(details, { agent, signal, callMs }) {
      const id = ++lastId;
      return new Promise((resolve, reject) => {
        if (ended) return reject(new Error(ended));
        if (signal?.aborted) return reject(new Error("The call was stopped."));
        const finish = (settle) => (value) => {
          if (!calls.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener("abort", stopped);
          settle(value);
        };
        const relay = whileRunning(details.relay, () => calls.has(id));
        const call = { ...details, relay, posted: false, done: finish(resolve), fail: finish(reject) };
        call.cut = (reason) => {
          call.fail(new Error(reason));
          send({ op: "stop", id });
        };
        const stopped = () => call.cut("The call was stopped.");
        const timer = setTimeout(() => call.cut("This took too long and was stopped. Try again; when making a doc, use the same id."), callMs);
        signal?.addEventListener("abort", stopped, { once: true });
        calls.set(id, call);
        send({ id, op: "call", tool: details.tool, args: details.args, agent });
      });
    },
  };
}

const switchedOff = (id) =>
  `${PLUGINS.find((plugin) => plugin.id === id).name} is switched off in your owner's Buzz. They can switch it on under Plugins.`;

/** The service buzz-host runs: each call as the agent, from its files.
 * `switches` (plugin-switches.mjs) says which plugins each owner has on; without it, all. */
export function createPluginTools({
  dataDir,
  switches = { isOn: () => true, onChange() {} },
  fetch = globalThis.fetch,
  core = CORE,
  node = process.execPath,
  canLock = CAN_LOCK,
  idleMs = IDLE_MS,
  callMs = CALL_MS,
  pingMs = PING_MS,
  log = console,
}) {
  const processes = new Map(); // owner -> { process, idle }
  const turns = new Map(); // agent and doc -> the last call that makes it
  const communities = new Map(); // relay url -> { at, info }

  /** The community's own key and what its relay can do (NIP-11). */
  async function communityInfo(url) {
    const known = communities.get(url);
    if (known && Date.now() - known.at < COMMUNITY_INFO_MS) return known.info;
    const response = await fetch(url.replace(/^ws/, "http"), {
      headers: { accept: "application/nostr+json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => null);
    if (!HEX64.test(body?.self ?? "")) throw new Error("The community's details could not be read; try again.");
    const info = { relayAuthor: body.self, summaries: body.artifacts?.summary?.version === 1 };
    communities.set(url, { at: Date.now(), info });
    return info;
  }

  /** The owner's process, never another owner's: it sees what their agents can read. */
  function processFor(owner) {
    let entry = processes.get(owner);
    if (!entry) {
      entry = { idle: null, process: null };
      const own = entry;
      own.process = startProcess({
        core,
        node,
        pingMs,
        log,
        onEnd: () => {
          clearTimeout(own.idle);
          if (processes.get(owner) === own) processes.delete(owner);
        },
      });
      processes.set(owner, own); // only once started: a failed start is tried again
    }
    clearTimeout(entry.idle);
    return entry;
  }
  function rest(entry) {
    clearTimeout(entry.idle);
    if (entry.process.busy()) return;
    entry.idle = setTimeout(() => entry.process.end(), idleMs);
    entry.idle.unref();
  }

  /** Runs `work` after the calls before it with the same `key`, however they ended. */
  function inTurn(key, work) {
    const mine = (turns.get(key) ?? Promise.resolve()).then(work, work);
    turns.set(key, mine);
    const leave = () => { if (turns.get(key) === mine) turns.delete(key); };
    mine.then(leave, leave);
    return mine;
  }

  let stopping = false;
  const waiting = new Set(); // { owner, wake }: questions answered when that owner's switches change
  switches.onChange((owner) => {
    for (const { id } of PLUGINS) if (!switches.isOn(owner, id)) processes.get(owner)?.process.cut(id, switchedOff(id));
    for (const one of [...waiting]) if (one.owner === owner) one.wake();
  });

  /** The tools and standing notes an agent has now. None on a Node that can't lock the process. */
  async function pluginsOn(pubkey, { known }, { signal }) {
    const { owner } = JSON.parse(await fs.readFile(path.join(dataDir, pubkey, "meta.json"), "utf8").catch(() => "{}"));
    const read = () => {
      const on = canLock ? PLUGINS.filter(({ id }) => switches.isOn(owner, id)) : [];
      return {
        key: on.map(({ id }) => id).join(),
        tools: on.flatMap((plugin) => plugin.tools),
        notes: on.map((plugin) => plugin.note).filter(Boolean),
      };
    };
    if (known === read().key && !signal?.aborted && !stopping)
      await new Promise((resolve) => {
        const one = { owner, wake: () => { clearTimeout(timer); waiting.delete(one); resolve(); } };
        const timer = setTimeout(one.wake, WAIT_MS);
        timer.unref();
        signal?.addEventListener("abort", one.wake, { once: true });
        waiting.add(one);
      });
    // An open question would keep the socket it came over, and so buzz-host, from closing.
    if (stopping) throw new Error("buzz-host is stopping.");
    return read();
  }

  async function run(pubkey, name, args, { signal }) {
    const plugin = PLUGIN_OF.get(name);
    if (!plugin) throw new Error(`No tool ${name}`);
    if (!canLock) throw new Error("Plugin tools need Node 25.3 or newer on this host; ask your owner to update it.");
    if (JSON.stringify(args).length > MAX_ARGS) throw new Error("That is too much for one call; shorten it or split it up.");
    const relay = await agentRelay({ dataDir, pubkey, fetch });
    const assertOn = () => {
      if (!switches.isOn(relay.owner, plugin)) throw new Error(switchedOff(plugin));
    };
    assertOn();
    const agent = { pubkey, owner: relay.owner, community: communityOrigin(relay.url), ...(await communityInfo(relay.url)) };
    assertOn(); // reading the community's details took a while
    const entry = processFor(relay.owner);
    try {
      return await entry.process.run(
        { plugin, tool: name, args, relay, rules: RULES.get(plugin), channel: args.channel },
        { agent, signal, callMs },
      );
    } finally {
      rest(entry);
    }
  }

  return {
    handles: (name) => name === PLUGINS_ON || PLUGIN_OF.has(name),
    async call(pubkey, name, args = {}, options = {}) {
      if (name === PLUGINS_ON) return pluginsOn(pubkey, args, options);
      const turn = RULES.get(PLUGIN_OF.get(name))?.turnOf(name, args);
      const work = () => run(pubkey, name, args, options);
      return turn === undefined ? work() : inTurn(`${pubkey}:${turn}`, work);
    },
    /** For tests and logs: the running processes by owner. */
    pids: () => new Map([...processes].map(([owner, entry]) => [owner, entry.process.pid])),
    stop() {
      stopping = true;
      for (const one of [...waiting]) one.wake();
      for (const entry of [...processes.values()]) entry.process.end();
    },
  };
}
