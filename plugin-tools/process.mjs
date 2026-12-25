// The plugin process: runs the agent tools of Buzz's bundled plugins from their own
// code, in a stand-in for the app (app.mjs). Bundled by build.mjs into
// server/plugin-tools-core.mjs and started by server/plugin-tools.mjs, one per
// owner, without keys, files, network or programs. Whatever a tool reads, posts or
// runs it asks of buzz-host, one JSON object per line on stdin/stdout:
//
//   buzz-host:  {id, op: "call", plugin, tool, args, agent, context, watching}  {op: "stop", id}
//               {id, op: "check", plugin, agent, watching, slugs}
//               {op: "off", plugin}  {id, op: "ping"}  {id, op: "list"}
//               {rid, result} | {rid, error, refused}
//   here:       {id, result} | {id, error}   {rid, call, op, ...}
//
// A plugin starts with the first call of one of its tools. One that can't start
// fails that call, and the others go on.
//
// Watches (server/plugin-watches.mjs) have a process of their own for one agent and one
// call or check. `watching` is that agent's Attention and what its plugin had in storage;
// what it has there afterwards goes back with the result.
import "./lock.mjs";
import { keep, kept, page } from "./globals.mjs";
import { eventsDto } from "buzz/features/relay/events.ts";
import { parseArtifactSummaries } from "buzz/features/relay/artifact-summaries.ts";
import { PublishRejected } from "buzz/features/relay/outbox.ts";
import { pluginInstructions } from "buzz/features/agent-harness/plugin-instructions.ts";
import { channelIdentity } from "buzz/features/relay/channel-labels.ts";
import * as app from "./app.mjs";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const asked = new Map(); // rid -> { resolve, reject }
let lastRid = 0;
/** Asks buzz-host for something the running call may have. */
function ask(call, op, data) {
  call.signal?.throwIfAborted();
  const rid = ++lastRid;
  return new Promise((resolve, reject) => {
    const stop = () => settle(reject)(call.signal.reason);
    const settle = (done) => (value) => {
      asked.delete(rid);
      call.signal?.removeEventListener("abort", stop);
      done(value);
    };
    call.signal?.addEventListener("abort", stop, { once: true });
    asked.set(rid, { resolve: settle(resolve), reject: settle(reject) });
    send({ rid, call: call.id, op, ...data });
  });
}

/** Programs running now, and when the last one ended. */
const programs = { running: 0, ended: 0 };
/** A plugin's program. Not tied to a call: a plugin may share what one call read
 * with another. buzz-host runs it only while a call of the plugin runs. */
app.onSpawn(async (plugin, program, { args = [], onStdout, onStderr } = {}) => {
  let input = "";
  let ended;
  const exited = new Promise((resolve, reject) => (ended = { resolve, reject }));
  exited.catch(() => {});
  return {
    write: async (data) => void (input += data),
    async end(data = "") {
      programs.running += 1;
      ask({}, "spawn", { plugin, program, args, input: input + data }).finally(() => {
        programs.running -= 1;
        programs.ended = Date.now();
      }).then(({ code, stdout, stderr }) => {
        onStdout?.(stdout);
        onStderr?.(stderr);
        ended.resolve(code);
      }, ended.reject);
    },
    kill: async () => ended.resolve(null),
    exited,
  };
});

const tagOf = (event, name) => event.tags.find((tag) => tag[0] === name)?.[1];
/** One channel as the app lists it, as far as tools look at it. */
async function readChannel(read, id) {
  const events = await read([39000, 39002].map((kind) => ({ kinds: [kind], "#d": [id], limit: 1, consistency: "strong" })));
  const meta = events.find((event) => event.kind === 39000);
  if (!meta) return [];
  const { type = "stream", labels, creator } = channelIdentity(meta);
  const roster = events.find((event) => event.kind === 39002);
  return [{
    id, labels, creator,
    name: tagOf(meta, "name") ?? "",
    visibility: meta.tags.some(([key]) => key === "private") ? "private" : "public",
    channelType: labels.includes("buzz.solo") ? "solo" : type,
    members: (roster?.tags ?? []).filter(([key]) => key === "p").map((tag) => tag[1]),
  }];
}

/** One call's connection: the app's RelaySession and BuzzClient as far as the
 * tools use them; parts it lacks are left out, as an older app leaves them out. Reads and posts are the calling agent's own. Made for each
 * call, so nothing one agent read is there for the next. */
async function connect(call, agent, context, watching) {
  // Ids and signatures are checked here, as in the app: the tools refuse events that were not.
  const read = async (filters) => eventsDto(await ask(call, "query", { filters }));
  const summaries = agent.summaries
    ? async (filter) => parseArtifactSummaries(await ask(call, "summaries", { filter }), filter)
    : undefined;
  // The chat the agent called from, where buzz-host names it.
  const channels = context.channel ? await readChannel(read, context.channel) : [];
  const session = {
    viewer: agent.owner,
    relayAuthor: agent.relayAuthor,
    scope: `${agent.community}:${agent.owner}`,
    lifetimeSignal: call.signal,
    // The proof that this agent is its owner's: buzz-host has it, a profile may lack it.
    snapshotRead: async (filters) =>
      filters.length === 1 && filters[0].kinds?.join() === "0"
        ? eventsDto(await ask(call, "ownership", {}))
        : read(filters),
    ...(summaries ? { artifactSummaries: summaries } : {}),
    // In the app this signs as the owner. Here only the agent can: buzz-host signs when it posts.
    configArtifactWriter: {
      sign: async (template) => template,
      publish: ({ kind, content, tags }) => ask(call, "publish", { template: { kind, content, tags } }),
    },
    channels: { list: () => ({ status: "ready", channels }), get: (id) => channels.find((one) => one.id === id), subscribe: () => () => {} },
    agentChoices: {
      ensure() {},
      refresh: async () => {},
      snapshot: () => ({ complete: true, pending: false, selectable: [{ pubkey: agent.pubkey }] }),
    },
    // In the app the owner's key makes the channel and adds the agent. buzz-host
    // makes it as the agent and hands it to the owner; `add` makes the agent a member.
    channelCreation: { create: (input) => ask(call, "channel.create", { input }) },
    memberAdditions: { add: (channel, pubkey) => ask(call, "channel.join", { channel, pubkey }) },
  };
  const client = {
    pubkey: agent.pubkey,
    key: agent.pubkey,
    owner: agent.owner,
    relayAuthor: agent.relayAuthor,
    communityOrigin: agent.community,
    signal: call.signal,
    query: read,
    ...(summaries ? { artifactSummaries: summaries } : {}),
    publish: (template) => ask(call, "publish", { template }),
    // The agent's own Interests and watches, for tools that set up a watch. buzz-host
    // checks each write as it does the agent's.
    ...(watching ? { attention: {
      enabled: () => watching.enabled,
      classifier: () => "unavailable",
      show: (slug, interest) => ask(call, "attention.show", { slug, interest }),
      write: (slug, value, options) => ask(call, "attention.write", { slug, value, options }),
    } } : {}),
    // buzz-host reads a tool's `path` in the agent's own folder or box and sends the text.
    read: async () => { throw new Error("Files are read before the call gets here."); },
  };
  return { session, client };
}

const running = new Map(); // call id -> AbortController
const start = (plugin) =>
  app.start(plugin).catch((error) => { throw new Error(`This plugin could not be started on this host: ${error.message}`); });
/** Before the plugin starts: it reads its storage then. */
function remember({ pubkey }, { attention, storage }) {
  keep(storage);
  app.setAgents([{ key: pubkey, pubkey, attention }]);
}
async function run({ id, plugin, tool: name, args, agent, context = {}, watching }) {
  const stop = new AbortController();
  running.set(id, stop);
  try {
    if (watching) remember(agent, watching);
    await start(plugin);
    const tool = app.toolNamed(name);
    if (tool?.plugin !== plugin) throw new Error(`No tool ${name}`);
    const { session, client } = await connect({ id, signal: stop.signal }, agent, context, watching);
    const { community: origin, owner: viewer } = agent;
    const call = { connection: { status: "ready", session, viewer, origin, scope: session.scope } };
    const stopped = new Promise((_, reject) =>
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
    return await app.calls.run(call, () => Promise.race([tool.value.call(client, context, args), stopped]));
  } finally {
    running.delete(id);
    stop.abort(new Error("This call has ended.")); // ends whatever the tool left running
  }
}

/** Without a program running for this long, a plugin is done with what it read. */
const QUIET_MS = 200;
async function quiet(signal) {
  for (let since = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    signal.throwIfAborted();
    if (!programs.running && Date.now() - Math.max(since, programs.ended) >= QUIET_MS) return;
  }
}
/** Runs an agent's watches until their plugin has looked once, and stops them there. A
 * watch goes on from what the plugin put in storage, as it does after the app was closed.
 * -> what each said, and those that are over or could not run. */
async function check({ id, plugin, agent, watching, slugs }) {
  const stop = new AbortController();
  running.set(id, stop);
  const said = [];
  const over = [];
  const failed = [];
  try {
    remember(agent, watching);
    await start(plugin);
    page();
    for (const slug of slugs) {
      const watch = watching.attention[slug].value; // proto-safe: buzz-host names its own watches
      const source = app.sources().find((one) => one.plugin === plugin && one.provider === watch.provider);
      const emit = (text) => {
        if (stop.signal.aborted) throw new Error("This source watch is no longer running");
        if (text.trim()) said.push({ slug, text });
      };
      const spawn = async () => { throw new Error("Commands don't run for watches here."); };
      void Promise.resolve()
        .then(() => {
          if (!source) throw new Error(`${watch.provider} isn't there any more.`);
          return source.value.run({ id: slug, agent: agent.pubkey, watch, signal: stop.signal, emit, spawn });
        })
        .then(() => stop.signal.aborted || over.push(slug), (error) => failed.push({ slug, reason: String(error?.message ?? error) }));
    }
    await quiet(stop.signal);
    return { said: [...said], over: [...over], failed: [...failed] };
  } finally {
    running.delete(id);
    stop.abort(new Error("This check has ended."));
  }
}

let listing;
/** Every plugin of this bundle, started, with what it gives agents. For build.mjs and check.mjs. */
async function list() {
  const plugins = [];
  for (const { id, name, host } of app.known()) {
    const error = await app.start(id).then(() => undefined, (reason) => String(reason.message));
    const given = app.givenBy(id);
    const values = (kind) => given.filter((one) => one.kind === kind).map((one) => one.value);
    plugins.push({
      id, name, error,
      tools: values("addTool").map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      note: pluginInstructions(values("addInstructions").map(({ text }) => ({ plugin: id, text }))),
      sources: app.sources().filter((one) => one.plugin === id).map(({ provider }) => provider),
      programs: host?.processes,
      gives: [...new Set(given.map((one) => one.kind))],
    });
  }
  return plugins;
}

async function handle(message) {
  if (message.rid !== undefined) {
    const waiting = asked.get(message.rid);
    if (message.error === undefined) return waiting?.resolve(message.result);
    return waiting?.reject(message.refused ? new PublishRejected(message.error, message.error) : new Error(message.error));
  }
  if (message.op === "stop") return running.get(message.id)?.abort(new Error("The call was stopped."));
  if (message.op === "off") return app.stop(message.plugin);
  try {
    let result = null;
    if (message.op === "call") result = await run(message);
    else if (message.op === "check") result = await check(message);
    else if (message.op === "list") result = await (listing = list());
    else if (message.op !== "ping") throw new Error(`Unknown request ${message.op}`);
    send({ id: message.id, result, ...(message.watching ? { storage: kept() } : {}) });
  } catch (error) {
    send({ id: message.id, error: String(error?.message ?? error) });
  }
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let i; (i = buffered.indexOf("\n")) >= 0; ) {
    const line = buffered.slice(0, i);
    buffered = buffered.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});
process.stdin.on("end", async () => {
  await listing;
  setImmediate(() => process.exit(0));
});
// One plugin's loose end must not take the others down.
process.on("uncaughtException", (error) => console.error("uncaught:", error));
process.on("unhandledRejection", (error) => console.error("unhandled:", error));
