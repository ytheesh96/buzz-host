// Whether the agent of a session may run commands on this computer itself. Plugin
// tools that start programs with this computer's user's sign-ins (GitHub's `gh`)
// are only for those (plugin-tools.mjs): an agent whose shell its owner took away
// must not get at the sign-in another way.
//
// buzz-host has no such setting of its own. It starts every runtime with its own
// permission prompts off, and the owner takes the shell away in the runtime's
// settings:
//   claude       read here, from the files Claude Code reads
//   hermes       not known: its tools also depend on its plugins and a managed
//                config, and its shell can be on another computer or in a box
//   antigravity  not known: it doesn't document what its settings do to its tools
//   custom:*     not known: it can be any program
// What isn't known, or can't be read, is a no.
//
// Claude's settings are read more strictly than Claude reads them. Not seen: hooks
// of Claude's own plugins, and options that a wrapper around `claude` adds.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** What the runner says a session runs on, in its MCP servers' environment. */
export const RUNTIME_ENV = "BUZZHOST_RUNTIME";
/** Its value: "claude", or "claude:<folder>" when Claude's settings are elsewhere; else the runtime's id. */
export const runtimeLabel = (runtime, env = process.env) =>
  runtime === "claude" && env.CLAUDE_CONFIG_DIR ? `claude:${env.CLAUDE_CONFIG_DIR}` : runtime;

const PREFERENCES = "com.anthropic.claudecode.plist";
/** Where an administrator's settings are. `unread`: files that are only looked for. */
const managedHere = () =>
  process.platform === "darwin"
    ? {
        dir: "/Library/Application Support/ClaudeCode",
        unread: ["", os.userInfo().username].map((user) => path.join("/Library/Managed Preferences", user, PREFERENCES)),
      }
    : { dir: "/etc/claude-code", unread: [] };

const missing = (error) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
};
const readText = (file) => fs.readFile(file, "utf8").catch(missing);

/** The folders whose .claude/ counts in `cwd`: all above it, and a worktree's main checkout. */
async function projectFolders(cwd) {
  const folders = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    folders.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  for (const dir of [...folders]) {
    const link = await fs.readFile(path.join(dir, ".git"), "utf8").catch((error) => (error.code === "EISDIR" ? null : missing(error)));
    const main = link?.match(/^gitdir:\s*(.+?)[/\\]\.git[/\\]/)?.[1];
    if (main) folders.push(path.resolve(dir, main));
  }
  return folders;
}

async function settingsFiles(configDir, cwd, managedDir) {
  const more = path.join(managedDir, "managed-settings.d");
  return [
    path.join(configDir, "settings.json"),
    path.join(configDir, "remote-settings.json"),
    path.join(managedDir, "managed-settings.json"),
    ...((await fs.readdir(more).catch(missing)) ?? []).map((name) => path.join(more, name)),
    ...(await projectFolders(cwd)).flatMap((dir) => ["settings.json", "settings.local.json"].map((name) => path.join(dir, ".claude", name))),
  ];
}

const glob = (pattern) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&")).join(".*")}$`);
/** The command GitHub's tools start (its manifest's, in plugin-tools-list.mjs). */
const GH = "gh api graphql --hostname github.com --input -";
/** Whether a deny or ask rule is about the shell as a whole, or about `gh`: "Bash", "B*", "Bash(gh *)", "Bash(*github.com*)". */
function coversShell(rule) {
  const [, tool, what = "*"] = rule.match(/^\s*([^(]*?)\s*(?:\((.*)\)\s*)?$/s) ?? [];
  if (tool === undefined) return true; // not a rule this can read
  const [first] = what.trim().split(/[\s:]/);
  return glob(tool).test("Bash") && (!first || glob(first).test("gh") || /\bgh\b/.test(what) || glob(what.trim()).test(GH));
}
/** Whether a hook is asked about the shell. As Claude reads a matcher: names separated by "|" or ",", else a regular expression. */
function watchesShell(matcher) {
  if (!matcher || matcher === "*") return true;
  if (/^[\w|, -]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === "Bash");
  return new RegExp(matcher).test("Bash");
}

/** Whether one settings file leaves the shell alone. */
function leavesShell(settings) {
  const { permissions = {}, hooks = {}, sandbox = {}, agent, policyHelper } = settings;
  if (agent || sandbox.enabled) return false; // another set of tools; commands in a box
  if (policyHelper) return false; // an administrator's program makes the settings; they are in no file
  if (permissions.disableBypassPermissionsMode || [permissions.deny ?? [], permissions.ask ?? []].flat().some(coversShell)) return false;
  // A program decides about each command, and what it says can't be known here.
  return !(hooks.PreToolUse ?? []).some(({ matcher }) => watchesShell(matcher));
}

/** `runtime`: as runtimeLabel gives it. `cwd`: the session's folder. Reads the settings anew each time. */
export async function mayRunCommands({ runtime, cwd } = {}, { home = os.homedir(), managed = managedHere() } = {}) {
  const [, configDir = path.join(home, ".claude")] = String(runtime ?? "").match(/^claude(?::(.+))?$/s) ?? [null, null];
  if (configDir === null || !path.isAbsolute(configDir) || !path.isAbsolute(cwd ?? "")) return false;
  try {
    for (const file of managed.unread) if (await fs.stat(file).catch(missing)) return false;
    for (const file of await settingsFiles(configDir, cwd, managed.dir)) {
      const text = await readText(file);
      if (text?.trim() && !leavesShell(JSON.parse(text))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
