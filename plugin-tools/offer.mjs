// What of the plugins' own list (process.mjs) agents on buzz-host are offered.
import { ATTENTION_TOOLS } from "../server/attention-core.mjs";
import { MEMORY_TOOLS } from "../server/memory.mjs";
import { ORCHESTRATOR_TOOLS } from "../server/orchestrator.mjs";
import { WORKSPACE_TOOLS } from "../server/sidebar-workspaces.mjs";
import { LIMITED, NEEDS_PAGE } from "./plugins.mjs";

/** The first sentence, and that it does nothing here: agents read this in every turn. */
const shortly = (tool) => ({
  name: tool.name,
  description: `${tool.description.split(/(?<=\.)\s|;/)[0].replace(/\.$/, "")}. Doesn't work on this computer yet: it needs your owner's open Buzz app.`,
  inputSchema: { type: "object", properties: {} },
});

const OURS = new Set([...ATTENTION_TOOLS, ...MEMORY_TOOLS, ...ORCHESTRATOR_TOOLS, ...WORKSPACE_TOOLS].map((tool) => tool.name));

export function offer(plugins) {
  return plugins.flatMap(({ id, name, error, tools, note, programs }) => {
    if (error && !NEEDS_PAGE.has(id)) throw new Error(`${name} (${id}) doesn't start: ${error}`);
    const why = (tool) => (Object.hasOwn(LIMITED, tool.name) ? LIMITED[tool.name] : undefined); // proto-safe: an own key
    const needsApp = tools.filter((tool) => why(tool) === "app").map((tool) => tool.name);
    const offered = tools.flatMap((tool) => (why(tool) === "app" ? [shortly(tool)] : why(tool) ? [] : [tool]));
    const twice = offered.find((tool) => OURS.has(tool.name));
    if (twice) throw new Error(`${name} (${id}) has a tool ${twice.name}, and buzz-host has its own: put it in LIMITED as "ours", or drop buzz-host's`);
    if (!offered.length && !note) return [];
    return [{
      id, name, tools: offered,
      ...(note ? { note } : {}),
      ...(needsApp.length ? { needsApp } : {}),
      ...(programs?.length ? { programs: programs.map(({ id, program, args = [] }) => ({ id, program, args })) } : {}),
    }];
  });
}
