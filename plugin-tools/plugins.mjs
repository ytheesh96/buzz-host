// The one list about Buzz's plugins: the agent tools that can't do their job in
// buzz-host, and why. Every other tool a bundled plugin adds is offered, from the
// plugin's own code, with nothing to write down here; check.mjs calls each one.

/** tool -> why
 *   "app"     it needs the owner's open Buzz app. Offered: a call says so.
 *   "inside"  it is about the app itself. Never offered.
 *   "ours"    buzz-host has a tool of that name for the same thing, which stays. Not offered.
 *   "watch"   it sets up a watch that a plugin runs, which buzz-host can't do yet. Not offered. */
export const LIMITED = {
  saved_item_add: "app", // the owner's Saved list is locked with their key
  decisions_ask: "app", // decisions are answered in the app
  plugin_status: "app",
  plugin_reload: "app",
  smart_routing_log: "inside", // answers with an empty log here
  performance_snapshot: "inside", // measures the app
  attention_sources: "watch",
  github_watch_pr: "watch",
};

/** What plugins may add to agents (`ctx.agents.add…`): tools and notes, which agents
 * here get, and sources for watches, see above. check.mjs names the plugin that adds
 * anything else. */
export const KNOWN_KINDS = new Set(["addTool", "addInstructions", "addAttentionSource"]);

/** Plugins that can't start without a page to draw on. They give agents nothing. */
export const NEEDS_PAGE = new Set(["buzz.community-marketplace"]);
