#!/usr/bin/env node
// Do all of Buzz's bundled plugins still work in buzz-host? Starts every plugin of a
// buzz-app checkout from its own code and calls each agent tool once, through the
// real server/plugin-tools.mjs, with a made-up relay, people and `gh`. Run it
// before taking over a new Buzz version:
//
//   node plugin-tools/check.mjs <buzz-app>              default ~/Work/buzz-app
//
// Fails with the plugin's name when one doesn't start, a tool asks for something
// buzz-host doesn't have, or there is a tool this file has no call for.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createPluginTools } from "../server/plugin-tools.mjs";
import { addAgent, fakeGh, fakeRelay, person, soloChat } from "../server/testing/plugin-relay.mjs";
import { bundle, bundledPlugins, listed } from "./bundle.mjs";
import { offer } from "./offer.mjs";
import { AWAY, KNOWN_KINDS, LIMITED, NEEDS_PAGE } from "./plugins.mjs";

const app = path.resolve(process.argv[2] ?? path.join(os.homedir(), "Work/buzz-app"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-check-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const problems = [];

const core = path.join(tmp, "core.mjs");
fs.writeFileSync(core, (await bundle(app, bundledPlugins(app))).code);
const plugins = listed(core);
for (const { id, name, error, gives } of plugins) {
  if (error && !NEEDS_PAGE.has(id)) problems.push(`${name} (${id}) doesn't start: ${error}`);
  for (const kind of gives) if (!KNOWN_KINDS.has(kind)) problems.push(`${name} (${id}) gives agents something new: ctx.agents.${kind}`);
}
try {
  offer(plugins.filter(({ error }) => !error));
} catch (error) {
  problems.push(error.message);
}
const tools = plugins.flatMap((plugin) => plugin.tools.map((tool) => tool.name));
for (const name of Object.keys(LIMITED)) if (!tools.includes(name)) problems.push(`plugins.mjs names ${name}, which no plugin has any more`);
for (const id of Object.keys(AWAY))
  if (!plugins.find((plugin) => plugin.id === id)?.tools.some(({ name }) => LIMITED[name] === "app")) problems.push(`plugins.mjs says what needs the open app of ${id}, which has no such tool any more`); // proto-safe: only compared

// ---------- each tool once ----------

const dataDir = path.join(tmp, "agents");
fs.mkdirSync(dataDir);
const relay = fakeRelay();
const owner = person();
const agent = await addAgent(dataDir, owner);
const chat = soloChat(relay, owner, agent);
await fakeGh(tmp);
process.env.PATH = `${tmp}:${process.env.PATH}`;

const id = randomUUID();
const url = "https://github.com/example-org/demo/pull/7";
let doc = {};
/** A call that works, for every tool that is offered, in this order: [tool, args, what the answer must have]. */
const CALLS = [
  ["doc_help", () => ({}), /doc_set/],
  ["doc_set", () => ({ id, title: "Bread", text: "# Bread" }), /"revision"/],
  ["doc_get", () => ({ url: doc.link }), /# Bread/],
  ["doc_history", () => ({ id, channel: doc.channel }), /"revision/],
  ["doc_delete", () => ({ id, channel: doc.channel, revision: doc.revision }), /true/],
  ["github_pr_state", () => ({ url, details: true }), /Add a kettle/],
  ["github_link_pr", () => ({ url }), /Linked/],
];
/** Arguments that get a tool of LIMITED as far as the app. */
const ARGS = {
  saved_item_add: { note: "Water the plants" },
  decisions_ask: { state: "It rains.", questions: { wet: { type: "noul", instructions: "Is it wet?" } } },
  plugin_reload: { id: "example.x" },
};
/** An answer of a "long" tool that would be worth offering. */
const SHORT = 20_000;
process.env.HOME = tmp; // whose Claude settings say whether an agent may run commands
const session = { chat, runtime: "claude", cwd: tmp };
const host = createPluginTools({ dataDir, core, fetch: relay.fetch, plugins: plugins.filter(({ tools }) => tools.length), log: { warn: (text) => console.error(text) } });
const nameOf = (tool) => plugins.find((plugin) => plugin.tools.some(({ name }) => name === tool))?.name;
for (const [tool, args, expected] of CALLS) {
  if (!tools.includes(tool)) problems.push(`check.mjs calls ${tool}, which no plugin has any more`);
  else
    try {
      const answer = await host.call(agent.pubkey, tool, args(), session);
      if (!expected.test(answer)) problems.push(`${nameOf(tool)}: ${tool} answered something else: ${String(answer).slice(0, 300)}`);
      if (tool === "doc_set") doc = JSON.parse(answer);
    } catch (error) {
      problems.push(`${nameOf(tool)}: ${tool} doesn't work here: ${error.message}`);
    }
}
for (const tool of tools) {
  if (CALLS.some(([name]) => name === tool)) continue;
  if (!Object.hasOwn(LIMITED, tool)) problems.push(`${nameOf(tool)}: ${tool} is new. Add a call to CALLS in check.mjs, or put it in LIMITED in plugins.mjs`);
  else if (LIMITED[tool] === "app") // proto-safe: an own key
    await host.call(agent.pubkey, tool, ARGS[tool] ?? {}, session).then( // proto-safe: a name from LIMITED
      () => problems.push(`${nameOf(tool)}: ${tool} works here now. Take it out of LIMITED in plugins.mjs`),
      () => {},
    );
  else if (LIMITED[tool] === "long") // proto-safe: an own key
    await host.call(agent.pubkey, tool, {}, session).then(
      (answer) => { if (answer.length < SHORT || !answer.includes("plugin_reload")) problems.push(`${nameOf(tool)}: ${tool} answers something else now (${answer.length} characters). Can it be offered?`); },
      (error) => problems.push(`${nameOf(tool)}: ${tool} doesn't work here: ${error.message}`),
    );
}
host.stop();

for (const problem of problems) console.error(`✖ ${problem}`);
console.log(`${plugins.length} plugins, ${tools.length} tools, ${problems.length} problems`);
process.exitCode = problems.length ? 1 : 0;
