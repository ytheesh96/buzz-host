// The plugin process: runs the agent tools of the plugins in plugins.mjs from
// Buzz's own code, with a stand-in for the parts of the app they use. Bundled by
// build.mjs into server/plugin-tools-core.mjs and started by server/plugin-tools.mjs,
// one per owner, without keys, files, network or programs. Whatever a tool reads
// or posts it asks of buzz-host, one JSON object per line on stdin/stdout:
//
//   buzz-host:  {id, op: "call", tool, args, agent}  {op: "stop", id}
//               {id, op: "ping"}  {id, op: "list"}  {rid, result} | {rid, error, refused}
//   here:       {id, result} | {id, error}   {rid, call, op, ...}
import "./lock.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { eventsDto } from "buzz/features/relay/events.ts";
import { parseArtifactSummaries } from "buzz/features/relay/artifact-summaries.ts";
import { PublishRejected } from "buzz/features/relay/outbox.ts";
import { pluginInstructions } from "buzz/features/agent-harness/plugin-instructions.ts";
import { PLUGINS } from "./plugins.mjs";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
// Only protocol lines may reach stdout.
console.log = console.info = console.debug = (...args) => console.error(...args);

const asked = new Map(); // rid -> { resolve, reject }
let lastRid = 0;
/** Asks buzz-host for something the running call may have. */
function ask(call, op, data) {
  call.signal.throwIfAborted();
  const rid = ++lastRid;
  return new Promise((resolve, reject) => {
    const stop = () => settle(reject)(call.signal.reason);
    const settle = (done) => (value) => {
      asked.delete(rid);
      call.signal.removeEventListener("abort", stop);
      done(value);
    };
    call.signal.addEventListener("abort", stop, { once: true });
    asked.set(rid, { resolve: settle(resolve), reject: settle(reject) });
    send({ rid, call: call.id, op, ...data });
  });
}

/** One call's connection: the app's RelaySession and BuzzClient as far as the
 * tools use them. Reads and posts are the calling agent's own. Made for each
 * call, so nothing one agent read is there for the next. */
function connect(call, agent) {
  // Ids and signatures are checked here, as in the app: the tools refuse events that were not.
  const read = async (filters) => eventsDto(await ask(call, "query", { filters }));
  const summaries = agent.summaries
    ? async (filter) => parseArtifactSummaries(await ask(call, "summaries", { filter }), filter)
    : undefined;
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
    // In the app this signs as the owner. The tools only look whether there is one.
    configArtifactWriter: {
      sign: async () => { throw new Error("Only your owner's app can do this."); },
      publish: async () => { throw new Error("Only your owner's app can do this."); },
    },
    channels: {},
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
    signal: call.signal,
    query: read,
    ...(summaries ? { artifactSummaries: summaries } : {}),
    publish: (template) => ask(call, "publish", { template }),
    // buzz-host reads a tool's `path` in the agent's own folder or box and sends the text.
    read: async () => { throw new Error("Files are read before the call gets here."); },
  };
  return { session, client };
}

const calls = new AsyncLocalStorage();
const plugins = PLUGINS.map((plugin) => ({
  ...plugin,
  tools: plugin.tools(() => {
    const running = calls.getStore();
    if (!running) throw new Error("No agent call is running.");
    return running.session;
  }),
}));

const running = new Map(); // call id -> AbortController
async function run({ id, tool: name, args, agent }) {
  const tool = plugins.flatMap((plugin) => plugin.tools).find((t) => t.name === name);
  if (!tool) throw new Error(`No tool ${name}`);
  const stop = new AbortController();
  running.set(id, stop);
  try {
    const { session, client } = connect({ id, signal: stop.signal }, agent);
    const stopped = new Promise((_, reject) =>
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
    return await calls.run({ session }, () => Promise.race([tool.call(client, {}, args), stopped]));
  } finally {
    running.delete(id);
    stop.abort(new Error("This call has ended.")); // ends whatever the tool left running
  }
}

const list = () =>
  plugins.map(({ id, name, note, tools }) => ({
    id,
    name,
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    note: pluginInstructions([{ plugin: id, text: note }]),
  }));

async function handle(message) {
  if (message.rid !== undefined) {
    const waiting = asked.get(message.rid);
    if (message.error === undefined) return waiting?.resolve(message.result);
    return waiting?.reject(message.refused ? new PublishRejected(message.error, message.error) : new Error(message.error));
  }
  if (message.op === "stop") return running.get(message.id)?.abort(new Error("The call was stopped."));
  try {
    let result = null;
    if (message.op === "call") result = await run(message);
    else if (message.op === "list") result = list();
    else if (message.op !== "ping") throw new Error(`Unknown request ${message.op}`);
    send({ id: message.id, result });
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
process.stdin.on("end", () => process.exit(0));
