// The one list about Buzz's plugins: the agent tools that can't do their job in
// buzz-host, and why. They are not offered. Every other tool a bundled plugin adds
// is, from the plugin's own code, with nothing to write down here; check.mjs calls
// each one, these too.

/** tool -> why
 *   "app"     it needs the owner's open Buzz app.
 *   "inside"  it is about the app itself.
 *   "long"    its answer is too long for a turn and sends the agent to a tool that isn't here.
 *   "ours"    buzz-host has a tool of that name for the same thing, which stays.
 *   "one"     it lists what watches can follow. The only one that works here has its own tool. */
export const LIMITED = {
  saved_item_add: "app", // the owner's Saved list is locked with their key
  decisions_ask: "app", // decisions are answered in the app
  plugin_status: "app",
  plugin_reload: "app",
  plugin_authoring_guide: "long", // 150,000 characters, and then plugin_reload
  smart_routing_log: "inside", // answers with an empty log here
  performance_snapshot: "inside", // measures the app
  attention_sources: "one",
};

/** Tools that set up a watch their plugin runs (server/plugin-watches.mjs). */
export const WATCH_TOOLS = new Set(["github_watch_pr"]);
/** What watches could follow in the app and can't here: any command, which an agent
 * would then have run with nobody looking. Every other source of a bundled plugin works. */
export const NOT_FOLLOWED = new Set(["attention/command"]);

/** What the owner's own agents are told needs the open app, by the plugin that has to
 * be on for it: only what a person is likely to ask an agent for. */
export const AWAY = {
  "buzz.reminders": "saving items",
  "buzz.agents": "quick decisions",
};

/** What plugins may add to agents (`ctx.agents.add…`): tools and notes, which agents
 * here get, and sources for watches. check.mjs names the plugin that adds
 * anything else. */
export const KNOWN_KINDS = new Set(["addTool", "addInstructions", "addAttentionSource"]);

/** Plugins that can't start without a page to draw on. They give agents nothing. */
export const NEEDS_PAGE = new Set(["buzz.community-marketplace"]);
