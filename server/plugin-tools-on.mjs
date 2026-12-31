// Which plugin tools an agent has right now. Only buzz-host knows, so its own code
// in other places (the runner, the MCP servers, inside a sandbox) asks for it over
// the socket that carries the agent's tool calls. Answered by plugin-tools.mjs.
import { PLUGIN_TOOLS, PLUGINS } from "./plugin-tools-list.mjs";

/** The question. Not a tool: no agent sees it. {known?} -> {key, tools, notes}
 * With `known`, the last answer's key, it is answered once that changed, or after WAIT_MS,
 * or sooner when too many wait (plugin-tools.mjs MAX_WAITING). */
export const PLUGINS_ON = "_plugins";
export const WAIT_MS = 10 * 60_000;
const RETRY_MS = 5_000;

/** On until an app or buzz-host has said something: what agents had before apps told. */
export const ON_UNTOLD = new Set(["buzz.docs"]);

const PLUGIN_NAMES = new Set(PLUGIN_TOOLS.map((tool) => tool.name));
const UNTOLD_NAMES = new Set(PLUGINS.filter(({ id }) => ON_UNTOLD.has(id)).flatMap(({ tools }) => tools.map((tool) => tool.name)));

/** One agent session's plugin tools: `list` for tools/list, and `changed()` when
 * the session should list them again. `ask(name, args, {signal, timeoutMs})`. */
export function sessionPlugins({ ask, changed, signal }) {
  /** The key of what the session was last told; null: ON_UNTOLD, as nobody answered. */
  let known;
  const pause = () => new Promise((resolve) => {
    const timer = setTimeout(resolve, RETRY_MS);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  void (async () => {
    while (!signal.aborted) {
      const before = known;
      try {
        const { key } = await ask(PLUGINS_ON, known == null ? {} : { known }, { signal, timeoutMs: WAIT_MS + 15_000 });
        if (typeof key !== "string") throw new Error("not an answer"); // else this would ask without a pause
        const other = known !== undefined && known !== key;
        known = key;
        if (other && !signal.aborted) changed();
        // Nothing new: another session's question took this one's place. Asked again at once,
        // the two would go on answering each other.
        if (key === before) await pause();
      } catch {
        await pause(); // buzz-host is restarting, or older than this file
      }
    }
  })();
  return {
    /** `tools` as MCP lists them, with only those plugin tools that are on. Without
     * an answer those of ON_UNTOLD are listed: a call says what is wrong. */
    async list(tools) {
      let on = UNTOLD_NAMES;
      try {
        const answer = await ask(PLUGINS_ON, {}, { signal });
        on = new Set(answer.tools.map((tool) => tool.name));
        known = answer.key;
      } catch {
        known = null;
      }
      return tools
        .filter(({ name }) => !PLUGIN_NAMES.has(name) || on.has(name))
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    },
  };
}
