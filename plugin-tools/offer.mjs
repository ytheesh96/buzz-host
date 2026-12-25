// What of the plugins' own list (process.mjs) agents on buzz-host are offered.
import { ATTENTION_TOOLS } from "../server/attention-core.mjs";
import { MEMORY_TOOLS } from "../server/memory.mjs";
import { ORCHESTRATOR_TOOLS } from "../server/orchestrator.mjs";
import { WORKSPACE_TOOLS } from "../server/sidebar-workspaces.mjs";
import { AWAY, LIMITED, NEEDS_PAGE, NOT_FOLLOWED, WATCH_TOOLS } from "./plugins.mjs";

const OURS = new Set([...ATTENTION_TOOLS, ...MEMORY_TOOLS, ...ORCHESTRATOR_TOOLS, ...WORKSPACE_TOOLS].map((tool) => tool.name));

export function offer(plugins) {
  return plugins.flatMap(({ id, name, error, tools, note, programs, sources }) => {
    if (error && !NEEDS_PAGE.has(id)) throw new Error(`${name} (${id}) doesn't start: ${error}`);
    const offered = tools.filter((tool) => !Object.hasOwn(LIMITED, tool.name));
    const away = Object.hasOwn(AWAY, id) ? AWAY[id] : undefined; // proto-safe: an own key
    const twice = offered.find((tool) => OURS.has(tool.name));
    if (twice) throw new Error(`${name} (${id}) has a tool ${twice.name}, and buzz-host has its own: put it in LIMITED as "ours", or drop buzz-host's`);
    const followed = sources.filter((provider) => !NOT_FOLLOWED.has(provider));
    const watchTools = offered.map((tool) => tool.name).filter((tool) => WATCH_TOOLS.has(tool));
    if (!offered.length && !note && !away && !followed.length) return [];
    return [{
      id, name, tools: offered,
      ...(note ? { note } : {}),
      ...(away ? { away } : {}),
      ...(followed.length ? { sources: followed, watchTools } : {}),
      ...((offered.length || followed.length) && programs?.length ? { programs: programs.map(({ id, program, args = [] }) => ({ id, program, args })) } : {}),
    }];
  });
}
