// Which plugin tools an agent has right now. Only buzz-host knows, so its own code
// in other places (the runner, the MCP servers, inside a sandbox) asks for it over
// the socket that carries the agent's tool calls. Answered by plugin-tools.mjs.
import { PLUGIN_TOOLS } from "./plugin-tools-list.mjs";

/** The question. Not a tool: no agent sees it. -> {tools, notes} */
export const PLUGINS_ON = "_plugins";

const PLUGIN_NAMES = new Set(PLUGIN_TOOLS.map((tool) => tool.name));

/** `tools` as MCP lists them, with only those plugin tools that are on. Without an
 * answer (buzz-host is restarting) all are listed: a call says what is wrong. */
export async function listedTools(tools, ask) {
  let on = null;
  try {
    on = new Set((await ask(PLUGINS_ON)).tools.map((tool) => tool.name));
  } catch {}
  return tools
    .filter(({ name }) => !on || !PLUGIN_NAMES.has(name) || on.has(name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}
