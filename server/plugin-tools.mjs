// The agent tools of Buzz's own plugins, run from the plugins' own code with the
// Buzz app closed. The code is server/plugin-tools-core.mjs, built from buzz-app by
// plugin-tools/build.mjs (which says how to renew it).
//
// It runs in a process of its own, one per owner, started on the first call and
// ended when idle: no keys, files, network or programs (Node's --permission).
// This side keeps the keys. The process asks for each read and post, and gets it
// as the calling agent, only while that agent's call runs, and only what the
// plugin's rules let it have (ANY_PLUGIN, or its own in RULES).
//
// Plugins' watches (plugin-watches.mjs) run here too, each check, and each call of a tool
// that sets one up, in a process of its own for that one agent, ended right after.
//
// Programs run as this computer's user, with their sign-ins: `gh` reads GitHub as
// they do. So a plugin that starts programs is only for the agents that may run
// commands as that user themselves (fits, shell-access.mjs).
//
// A doc's channel is where this differs from the app. There the owner's key makes
// it and adds the agent. Here is only the agent's key, so the agent makes it,
// makes its owner the channel's owner and steps down to member before any content
// is written. Both end the same: the doc is among the owner's own Docs, they
// manage its sharing, and the agent can edit it.

import { spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readOnly } from "./graphql-reads.mjs";
import { agentRelay } from "./memory.mjs";
import { PLUGINS } from "./plugin-tools-list.mjs";
import { PLUGINS_ON, WAIT_MS } from "./plugin-tools-on.mjs";
import { isSandboxed } from "./sandbox/index.mjs";
import { mayRunCommands } from "./shell-access.mjs";

const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugin-tools-core.mjs");
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const IDLE_MS = 5 * 60_000;
/** Under the MCP server's own limit for a call, so the agent gets this side's reason. */
const CALL_MS = 55_000;
/** How often a process with a running call is asked whether it is still there (see startProcess). */
const PING_MS = 5_000;
/** Processor time without an answer that makes it stuck. Its start takes about 500. */
const STUCK_MS = 2_500;
const MEMORY_MB = 256;
/** One line from the process: a doc is at most 256 KiB, a page of ten 2.5 MiB. */
const MAX_LINE = 16 << 20;
const MAX_FILTERS = 50;
const COMMUNITY_INFO_MS = 60 * 60_000;
/** Questions about its plugins that wait for one agent. Each session asks one. */
const MAX_WAITING = 8;

const DOC_LABEL = "buzz.docs";
/** What this host starts for plugins, of what their manifests name: each program with its whole
 * arguments, and what it is given to read. A manifest that names anything else, also the same
 * program with other arguments, needs a line here first. */
const GRAPHQL = { program: "gh", args: ["api", "graphql", "--hostname", "github.com", "--input", "-"] };
const QUERY = "one query that only reads";
const NOTHING = "nothing";
const PROGRAMS = new Map([
  [GRAPHQL, QUERY],
  [{ program: "gh", args: ["api", "--hostname", "github.com", "--method", "GET", "--header", "Accept: application/vnd.github.diff"] }, NOTHING],
].map(([one, input]) => [startOf(one), input]));
function startOf({ program, args = [] }) {
  return JSON.stringify([program, ...args]);
}
const PROGRAM_MS = 25_000;
/** Whose a pull request is, is asked twice at most, so in 25 seconds together. */
const OWN_MS = 12_000;
const OWN_PAUSE_MS = 1_000;
/** What a program that failed is about, in words for the owner; else its own first line. */
const TROUBLE = new Map([
  ["gh", [[/auth login|bad credentials|HTTP 401/i, "gh isn't signed in to GitHub on this computer. `gh auth login` signs it in."]]],
]);
const MAX_PROGRAM_OUTPUT = 8 << 20;
/** What a plugin finds in storage for its watches whatever it kept there, and is not kept.
 * GitHub's: whose comments and reviews wake agents. The owner's own rules stay in their app,
 * and on a public repository anybody can write one, so here it is the signed-in account's. */
const SET_HERE = new Map([
  ["buzz.github", {
    "buzz.github.author-policy.v2": JSON.stringify({ version: 2, text: "deny author:@me prefix:\u{1F916}\nallow author:@me", fallback: "deny" }),
  }],
]);
const storageFor = (plugin, stored) => ({ ...stored, ...SET_HERE.get(plugin) });
const storageOf = (plugin, stored) => {
  const own = SET_HERE.get(plugin) ?? {};
  return Object.fromEntries(Object.entries(stored).filter(([key]) => !Object.hasOwn(own, key)));
};
/** What a tool's description leaves out about this computer. */
const HERE = new Map([
  ["github_watch_pr", "On this computer, only comments and reviews by the signed-in GitHub account wake you, whatever the owner's rules are. Other people's and bots' don't; read those with gh when you need them."],
]);
const describedHere = (tool) => (HERE.has(tool.name) ? { ...tool, description: `${tool.description} ${HERE.get(tool.name)}` } : tool);
/** What no plugin posts: who the agent is (0), deletions (5), sign-ins, its memory. */
const NEVER_POSTED = new Set([0, 5, 22242, 24242, 27235, 30174]);

/** What a plugin may read and post: what its agent may. The relay is the judge of that. */
const ANY_PLUGIN = {
  reads: { has: (kind) => Number.isSafeInteger(kind) },
  mayPost: ({ template }) => Number.isSafeInteger(template.kind) && !NEVER_POSTED.has(template.kind),
  turnOf: () => undefined,
};
/** Plugins held to less than ANY_PLUGIN. */
const RULES = new Map([
  [
    "buzz.docs",
    {
      // Channels with their members and roles, and doc revisions: never messages.
      reads: new Set([39000, 39001, 39002, 45010]),
      /** One new revision of the doc the agent named, where the agent said it is or `channel.join` found it. */
      mayPost: ({ call, template, tag }) =>
        !call.posted &&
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
const rulesOf = (id) => RULES.get(id) ?? ANY_PLUGIN;

/** The plugins a friend's agents get. By name, so a new or changed plugin isn't theirs until it is put here. */
const FOR_GUESTS = new Set(["buzz.docs"]);
/** Whether an agent may have a plugin at all. A friend's agents on this computer get
 * FOR_GUESTS. One that starts programs is only for its owner's agents that may start
 * programs without it: not from a box, nor with their shell taken away. */
const fits = ({ id, programs }, { guest, shell }) => (guest ? FOR_GUESTS.has(id) && !programs : !programs || shell);
/** The plugins whose switches a friend's app is asked for (hello): no others. */
export const GUEST_PLUGINS = PLUGINS.filter((plugin) => fits(plugin, { guest: true })).map(({ id }) => id);

async function installed(program) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter))
    if (dir && (await fs.access(path.join(dir, program), constants.X_OK).then(() => true, () => false))) return true;
  return false;
}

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
    if (!call.rules.mayPost({ call, template, tag: (name) => tagOf(template, name) }))
      throw new Error("This plugin may not post that.");
    call.posted = true;
    return call.relay.publish({ kind, content, tags });
  },
  /** The private channel for a new doc, with the owner owning it. The same doc id
   * always gives the same channel, so a retry can't make a second one: not while
   * the first try still runs, and not after buzz-host or the relay went away. */
  async "channel.create"({ relay, rules, args }, { input }) {
    const labels = rules.channelLabels?.(args);
    if (!labels || !UUID.test(args.id ?? "") || input?.visibility !== "private" || input.system !== true || input.labels?.join() !== labels.join() || typeof input.name !== "string")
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
  /** The agent's own Attention, for a tool that sets up a watch: its Interests, and the
   * watches of this plugin. */
  async "attention.show"({ watching }, { slug, interest }) {
    if (!watching) throw new Error("This plugin sets up no watches.");
    return watching.handle.show(slug, interest);
  },
  async "attention.write"({ watching, plugin }, { slug, value, options }) {
    const mine = (one) => one?.type === "source" && plugin.sources.includes(one.provider);
    const had = watching && (await watching.handle.show(slug)).object;
    if (!watching || (had && !mine(had)) || (value ? !mine(value) : !had)) throw new Error("This plugin may only change its own watches.");
    return watching.handle.write(slug, value, options);
  },
  /** Makes the calling agent a member of the doc's channel, and lets this call post there. */
  async "channel.join"(call, { channel, pubkey }) {
    const { relay, rules, args } = call;
    if (!rules.channelLabels || pubkey !== relay.pubkey || !UUID.test(channel ?? "")) throw new Error("This plugin may not add that member.");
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

/** Runs one of the programs a plugin's manifest names, to its end, to `signal`'s, or for `timeout` ms. */
function runProgram({ program, args }, input = "", signal, timeout = PROGRAM_MS) {
  if (typeof input !== "string") throw new Error("Bad program call.");
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: "/",
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      timeout,
      killSignal: "SIGKILL",
      signal,
    });
    child.on("error", () => reject(new Error(`${program} can't be started on this computer.`)));
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"])
      child[name]?.setEncoding("utf8").on("data", (text) => {
        if (out[name].length + text.length > MAX_PROGRAM_OUTPUT) return void child.kill("SIGKILL");
        out[name] += text;
      });
    child.on("close", (code) => resolve({ code, ...out }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const PULL_PARTS = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/;
/** Those of pull requests' addresses where the account `gh` is signed in to opened it, and both the
 * repository and the one the branch comes from belong to that account. An app such as Dependabot
 * opens its pull requests from a branch of the repository itself, with text from elsewhere in them;
 * it has no id here. The plugin asks for none of this, so buzz-host asks GitHub
 * itself, each time. It compares accounts' ids, which stay as they are when a repository or an
 * account is renamed; after a transfer GitHub names the new owner. An organization isn't the
 * account. A deleted repository, or anything else missing or failed, is not theirs. When `gh`
 * brings no answer in time, it is asked once more. */
async function ownPulls(urls, signal, { timeout = OWN_MS } = {}) {
  const ask = async (request) => {
    const { code, stdout } = await runProgram(GRAPHQL, request, signal, timeout);
    const answer = JSON.parse(stdout);
    if (!answer.data?.viewer) throw new Error("no answer");
    return { ...answer, code };
  };
  try {
    const pulls = [...new Set(urls)].map((url) => PULL_PARTS.exec(url));
    const variables = Object.fromEntries(pulls.flatMap(([, owner, name, number], i) => [[`o${i}`, owner], [`n${i}`, name], [`p${i}`, Number(number)]]));
    const query = `query(${pulls.map((_, i) => `$o${i}:String!,$n${i}:String!,$p${i}:Int!`).join()}){viewer{id} ${pulls
      .map((_, i) => `r${i}:repository(owner:$o${i},name:$n${i}){owner{id} pullRequest(number:$p${i}){author{...on User{id}} headRepository{owner{id}}}}`).join(" ")}}`;
    const request = JSON.stringify({ query, variables });
    const { code, data, errors } = await ask(request).catch(async () => {
      await sleep(OWN_PAUSE_MS, undefined, { signal });
      return ask(request);
    });
    const me = data.viewer.id;
    if (code !== 0 || errors || typeof me !== "string" || !me) return new Set();
    const isOwn = (found) => found?.owner?.id === me && found.pullRequest?.author?.id === me && found.pullRequest.headRepository?.owner?.id === me;
    return new Set(pulls.filter((_, i) => isOwn(data[`r${i}`])).map(([url]) => url));
  } catch {
    return new Set();
  }
}

// ---------- the process ----------

/** Processor time a process has had, in ms; undefined where the system doesn't say (macOS). */
function processorMs(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const [user, system] = stat.slice(stat.lastIndexOf(")") + 2).split(" ").slice(11, 13);
    return (Number(user) + Number(system)) * 10; // in hundredths of a second
  } catch {
    return undefined;
  }
}

/** Why a program that ended couldn't do its job, and whether it still answered in part, as
 * GitHub does when it can't show one of several pull requests. null: it could. */
function troubleOf(program, { code, stdout, stderr }) {
  if (code === 0) return null;
  let data;
  try {
    ({ data } = JSON.parse(stdout));
  } catch {}
  const known = TROUBLE.get(program)?.find(([pattern]) => pattern.test(stderr) || (!data && pattern.test(stdout)))?.[1];
  const line = stderr.trim().split("\n")[0].slice(0, 200);
  return { reason: known ?? (line || `${program} gave no answer.`), partly: Boolean(data && typeof data === "object") };
}

/** One owner's plugin process. `onEnd` is called once, when it is gone. */
function startProcess({ core, node, pingMs, stuckMs, log, onEnd }) {
  const child = spawn(
    node,
    // node:sqlite opens and makes files whatever --permission says. The small room
    // for new objects saves 12 MB of the 85 it otherwise takes.
    ["--permission", `--allow-fs-read=${core}`, "--no-experimental-sqlite", `--max-old-space-size=${MEMORY_MB}`, "--max-semi-space-size=2", core],
    { cwd: "/", env: { LANG: "C.UTF-8" }, stdio: ["pipe", "pipe", "pipe"] },
  );
  const calls = new Map(); // id -> running call
  let lastId = 0;
  let asked = null; // { times, processor }: "are you still there?", not answered yet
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
  /** A process that was silent for two rounds and busy is stuck, and would hold up the
   * owner's other calls. One that is silent and had hardly any processor time is only
   * waiting for its turn on a busy computer: stopping it would fail a call that was about
   * to work. A call has its own limit either way (callMs). */
  function look() {
    if (ended) return;
    if (!calls.size) return void (asked = null);
    if (!asked) asked = { times: 0, processor: processorMs(child.pid) };
    else {
      const had = processorMs(child.pid) - asked.processor;
      if (asked.times >= (Number.isNaN(had) ? 6 : 2) && !(had < stuckMs)) return hung();
    }
    asked.times += 1;
    send({ id: 0, op: "ping" });
  }
  function hung() {
    log.warn?.("plugin tools: the process stopped answering");
    end("The plugin's tools stopped answering and were started again. Try this call again.");
  }
  // After what the process already sent was read: buzz-host itself may have been late.
  const pinging = setInterval(() => setImmediate(look), pingMs);
  pinging.unref();

  async function answer(message) {
    const { rid, op } = message;
    const call = calls.get(message.call);
    try {
      if (op === "spawn") return send({ rid, result: await startProgram(message) });
      if (!call) throw new Error("This call has ended.");
      if (!Object.hasOwn(requests, op)) throw new Error(`Unknown request ${op}`);
      const result = await requests[op](call, message);
      send({ rid, result: result ?? null });
    } catch (error) {
      const text = String(error?.message ?? error);
      send({ rid, error: text, ...(op === "publish" && isRefusal({ message: text }) ? { refused: true } : {}) });
    }
  }
  /** For a plugin, not one call: it may share what it read between calls. */
  async function startProgram({ plugin, program, args, input }) {
    const call = [...calls.values()].find((one) => one.plugin.id === plugin);
    const wanted = call?.plugin.programs?.find(({ id }) => id === program);
    const reads = wanted && PROGRAMS.get(startOf(wanted));
    if (!reads) throw new Error("This plugin may not start that program here.");
    // No tool here adds any, and one of gh's could name another host, or a file to send.
    if (args?.length) throw new Error("This plugin may not add to that program's arguments here.");
    // What the plugins' tools and watches ask GitHub only reads. Their code for the app's
    // panel, which also merges and comments, is in the bundle too.
    const ran = runProgram(wanted, reads === NOTHING ? "" : readOnly(input));
    // A check hears what became of the programs it needed.
    call.ran?.push(ran.then((result) => troubleOf(wanted.program, result), (error) => ({ reason: error.message, partly: false })));
    return ran;
  }
  function receive(line) {
    asked = null; // it is there
    let message;
    try {
      message = JSON.parse(line);
    } catch {}
    if (!message || typeof message !== "object") {
      log.warn?.("plugin tools: the process sent something that is not a message");
      return end("The plugin's tools failed and were started again. Try this call again.");
    }
    if (message.rid !== undefined) return void answer(message);
    if (message.id === 0) return;
    const call = calls.get(message.id);
    if (message.error !== undefined) call?.fail(new Error(String(message.error)));
    else call?.done(call.watching ? { result: message.result, storage: storageOf(call.plugin.id, message.storage) } : message.result);
  }

  let buffered = [];
  let size = 0;
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    const lines = chunk.split("\n");
    const rest = lines.pop();
    for (const line of lines) {
      if (ended) return;
      const whole = buffered.join("") + line;
      buffered = [];
      size = 0;
      if (whole.trim()) receive(whole);
    }
    if (ended) return;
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
    /** Ends the running calls of one plugin, and the plugin. */
    off(plugin, reason) {
      for (const call of [...calls.values()]) if (call.plugin.id === plugin) call.cut(reason);
      send({ op: "off", plugin });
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
        const relay = details.relay && whileRunning(details.relay, () => calls.has(id));
        const call = { ...details, relay, posted: false, done: finish(resolve), fail: finish(reject) };
        call.cut = (reason) => {
          call.fail(new Error(reason));
          send({ op: "stop", id });
        };
        const stopped = () => call.cut("The call was stopped.");
        const timer = setTimeout(() => {
          const silent = asked?.times > 2;
          call.cut("This took too long and was stopped. Try again; when making a doc, use the same id.");
          if (silent) hung();
        }, callMs);
        signal?.addEventListener("abort", stopped, { once: true });
        calls.set(id, call);
        const { plugin, tool, args, context, slugs, watching } = details;
        send({
          id, op: slugs ? "check" : "call", plugin: plugin.id, tool, args, agent, context, slugs,
          ...(watching ? { watching: { enabled: watching.enabled, attention: watching.attention, storage: storageFor(plugin.id, watching.storage) } } : {}),
        });
      });
    },
  };
}

const switchedOff = ({ name }) => `${name} is switched off in your owner's Buzz. They can switch it on under Plugins.`;
/** What an agent would look for and can't have here, of the plugins that are on. */
const awayNote = (on) => {
  const away = on.map((plugin) => plugin.away).filter(Boolean);
  return away.length && `<plugin-instructions>\nThese need your owner's open Buzz app and aren't available here: ${away.join(", ")}.\n</plugin-instructions>`;
};
/** The chat a call came from, "<channel>" or "<channel>_<thread>", as the app's tools know it. */
function contextOf(chat) {
  const [channel, root] = String(chat ?? "").split("_");
  return UUID.test(channel) ? { channel, ...(HEX64.test(root ?? "") ? { root } : { topLevel: true }) } : {};
}

/** The service buzz-host runs: each call as the agent, from its files.
 * `switches` (plugin-switches.mjs) says which plugins each owner has on; without it, all.
 * `isGuest(meta)`: whether an agent is a friend's, someone's this computer is only shared with.
 * `watches()`: plugin-watches.mjs, for the tools that set up a watch. */
export function createPluginTools({
  dataDir,
  plugins = PLUGINS,
  isGuest = async (meta) => Boolean(meta.createdByTokenId),
  switches = { isOn: () => true, onChange() {} },
  watches = () => undefined,
  fetch = globalThis.fetch,
  core = CORE,
  node = process.execPath,
  canLock = CAN_LOCK,
  idleMs = IDLE_MS,
  callMs = CALL_MS,
  pingMs = PING_MS,
  stuckMs = STUCK_MS,
  log = console,
}) {
  /** Those with tools here. The others are only named in a note (awayNote). */
  const withTools = plugins.filter(({ tools }) => tools.length);
  const pluginOf = new Map(plugins.flatMap((plugin) => plugin.tools.map((tool) => [tool.name, plugin])));
  const sourceOf = new Map(plugins.flatMap((plugin) => (plugin.sources ?? []).map((provider) => [provider, plugin])));
  const processes = new Map(); // owner -> { process, idle }
  const alone = new Set(); // { owner, process }: those of one check or call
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
        stuckMs,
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
  /** A process for one call or check that keeps what its plugin stores, ended with it. */
  async function runAlone(owner, details, options) {
    const own = { owner };
    own.process = startProcess({ core, node, pingMs, stuckMs, log, onEnd: () => alone.delete(own) });
    alone.add(own);
    try {
      return await own.process.run(details, options);
    } finally {
      own.process.end();
    }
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
  const waiting = new Set(); // { pubkey, owner, signal, wake }, the oldest first: questions answered when that owner's switches change
  switches.onChange((owner) => {
    const process = processes.get(owner)?.process;
    const off = plugins.filter(({ id }) => !switches.isOn(owner, id));
    const all = [process, ...[...alone].filter((one) => one.owner === owner).map((one) => one.process)];
    for (const plugin of off) for (const one of all) one?.off(plugin.id, switchedOff(plugin));
    if (withTools.every((plugin) => off.includes(plugin))) process?.end();
    for (const one of [...waiting]) if (one.owner === owner) one.wake();
  });

  /** Whose agent it is, and what it may do in this session. Fails when its file can't
   * be read: without it a friend's boxed agent would look like one of the owner's own. */
  async function placeOf(pubkey, { runtime, cwd }) {
    const meta = JSON.parse(await fs.readFile(path.join(dataDir, pubkey, "meta.json"), "utf8").catch(() => "null"));
    if (!meta?.owner) throw new Error("This agent's settings could not be read; try again.");
    const guest = await isGuest(meta);
    return { owner: meta.owner, guest, shell: !guest && !isSandboxed(meta) && (await mayRunCommands({ runtime, cwd })) };
  }
  /** The programs a plugin needs that aren't installed here. */
  async function missingFor(plugin) {
    const programs = [...new Set((plugin.programs ?? []).filter((one) => PROGRAMS.has(startOf(one))).map(({ program }) => program))];
    const found = await Promise.all(programs.map(installed));
    return programs.filter((_, i) => !found[i]);
  }
  /** An agent's owner, and the plugins it may have here in this session. */
  async function agentOf(pubkey, session) {
    const place = await placeOf(pubkey, session);
    const may = [];
    for (const plugin of plugins) if (fits(plugin, place) && !(await missingFor(plugin)).length) may.push(plugin);
    return { owner: place.owner, may };
  }
  /** Why an agent's watch of `provider` can't run now, in words for its owner; undefined: it can. */
  async function whyNot(pubkey, provider, session) {
    const plugin = sourceOf.get(provider);
    if (!plugin) return `${provider} can't be watched on this computer.`;
    if (!canLock) return "Plugins need Node 25.3 or newer on this computer.";
    const place = await placeOf(pubkey, session);
    if (!switches.isOn(place.owner, plugin.id)) return `${plugin.name} is switched off in Buzz, under Plugins.`;
    if (!fits(plugin, place)) return `${plugin.name} isn't available to this agent on this computer: only to its owner's own agents that may run commands themselves.`;
    const [missing] = await missingFor(plugin);
    return missing && `${missing} isn't installed on this computer, and ${plugin.name} needs it.`;
  }
  /** Looks once after an agent's watches `slugs` of one plugin. `watching`: {attention, storage}.
   * -> { said: [{slug, text}], over: [slug], failed: [{slug, reason}], storage, trouble }
   * trouble: the first {reason, partly} of a program that failed, or that none ran. */
  async function check(pubkey, provider, { slugs, signal, ...watching }) {
    const plugin = sourceOf.get(provider);
    const meta = JSON.parse(await fs.readFile(path.join(dataDir, pubkey, "meta.json"), "utf8"));
    const ran = [];
    const { result, storage } = await runAlone(
      meta.owner,
      { plugin, slugs, ran, watching: { enabled: true, ...watching } },
      { agent: { pubkey, owner: meta.owner }, signal, callMs },
    );
    const became = await Promise.all(ran);
    const trouble = became.length ? became.find(Boolean) : { reason: `${plugin.name} didn't look.`, partly: false };
    return { ...result, storage, trouble };
  }

  /** The tools and standing notes an agent has now. None on a Node that can't lock the process.
   * `signal` is the connection's own, one for all it asks: each has one question waiting at
   * most, and a new one answers the old. Of an agent's connections together, MAX_WAITING wait. */
  async function pluginsOn(pubkey, { known }, { signal, ...session }) {
    const { owner, may } = await agentOf(pubkey, session);
    const read = () => {
      const on = canLock ? may.filter(({ id }) => switches.isOn(owner, id)) : [];
      return {
        key: on.filter(({ tools }) => tools.length).map(({ id }) => id).join(),
        tools: on.flatMap((plugin) => plugin.tools).map(describedHere),
        notes: [...on.map((plugin) => plugin.note), awayNote(on)].filter(Boolean),
      };
    };
    if (known === read().key && !signal?.aborted && !stopping) {
      for (const one of [...waiting]) if (signal && one.signal === signal) one.wake();
      const others = [...waiting].filter((one) => one.pubkey === pubkey);
      for (const one of others.slice(0, Math.max(0, others.length - MAX_WAITING + 1))) one.wake();
      await new Promise((resolve) => {
        const one = { pubkey, owner, signal, wake: () => { clearTimeout(timer); signal?.removeEventListener("abort", one.wake); waiting.delete(one); resolve(); } };
        const timer = setTimeout(one.wake, WAIT_MS);
        timer.unref();
        signal?.addEventListener("abort", one.wake, { once: true });
        waiting.add(one);
      });
    }
    // An open question would keep the socket it came over, and so buzz-host, from closing.
    if (stopping) throw new Error("buzz-host is stopping.");
    return read();
  }

  async function run(pubkey, name, args, { signal, chat, ...session }) {
    const plugin = pluginOf.get(name);
    if (!plugin) throw new Error(`No tool ${name}`);
    if (!canLock) throw new Error("Plugin tools need Node 25.3 or newer on this host; ask your owner to update it.");
    if (JSON.stringify(args).length > MAX_ARGS) throw new Error("That is too much for one call; shorten it or split it up.");
    const relay = await agentRelay({ dataDir, pubkey, fetch });
    if (!(await agentOf(pubkey, session)).may.includes(plugin)) throw new Error(`${plugin.name} isn't available to you on this computer.`);
    const assertOn = () => {
      if (!switches.isOn(relay.owner, plugin.id)) throw new Error(switchedOff(plugin));
    };
    assertOn();
    const agent = { pubkey, owner: relay.owner, community: communityOrigin(relay.url), ...(await communityInfo(relay.url)) };
    assertOn(); // reading the community's details took a while
    // Docs asks for what it needs of a chat itself.
    const details = { plugin, tool: name, args, relay, rules: rulesOf(plugin.id), channel: args.channel, context: RULES.has(plugin.id) ? {} : contextOf(chat) };
    if (plugin.watchTools?.includes(name))
      return watches().set(pubkey, plugin.id, session, (watching) => runAlone(relay.owner, { ...details, watching }, { agent, signal, callMs }));
    const entry = processFor(relay.owner);
    try {
      return await entry.process.run(details, { agent, signal, callMs });
    } finally {
      rest(entry);
    }
  }

  return {
    handles: (name) => name === PLUGINS_ON || pluginOf.has(name),
    async call(pubkey, name, args = {}, options = {}) {
      if (name === PLUGINS_ON) return pluginsOn(pubkey, args, options);
      const turn = rulesOf(pluginOf.get(name)?.id).turnOf(name, args);
      const work = () => run(pubkey, name, args, options);
      return turn === undefined ? work() : inTurn(`${pubkey}:${turn}`, work);
    },
    whyNot,
    check,
    ownPulls,
    /** The plugin that looks after the watches of a source. */
    pluginOf: (provider) => sourceOf.get(provider)?.id,
    /** For tests and logs: the running processes by owner. */
    pids: () => new Map([...processes].map(([owner, entry]) => [owner, entry.process.pid])),
    stop() {
      stopping = true;
      for (const one of [...waiting]) one.wake();
      for (const entry of [...processes.values(), ...alone]) entry.process.end();
    },
  };
}
