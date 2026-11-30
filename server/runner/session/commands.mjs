import path from "node:path";
import { readChatSettings, setChatSetting, requestFresh } from "./chat-settings.mjs";

const COMMANDS = new Set(["model", "effort", "runtime", "profile", "new", "stop", "status", "help", "workspace"]);
const GENERIC_MENTION_RE = /^(?:\s*(?:@\S+|nostr:n(?:pub|profile)1[0-9a-z]+)[,:]?)+\s*/i;

function tokenize(line) {
  const out = [];
  let token = "";
  let quote = "";
  let escaped = false;
  for (const char of line) {
    if (escaped) { token += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ""; else token += char; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/\s/.test(char)) { if (token) out.push(token); token = ""; continue; }
    token += char;
  }
  if (escaped) token += "\\";
  if (quote) return [];
  if (token) out.push(token);
  return out;
}

function stripAgentMention(line, agentName, agentPubkey) {
  let trimmed = line.trim();
  const candidates = [agentName, agentPubkey].filter(Boolean).map((name) => `@${name}`);
  for (const mention of candidates) {
    if (trimmed.toLowerCase().startsWith(mention.toLowerCase())) {
      const rest = trimmed.slice(mention.length);
      if (!rest || /^[\s,:]/.test(rest)) {
        trimmed = rest.replace(/^[:,]?\s*/, "");
      }
    }
  }
  return trimmed.replace(GENERIC_MENTION_RE, "");
}

/** Commands are recognized only from a signed, structured owner event (never from prompt text). */
export function commandOf(ownerEvent, { ownerPubkey, agentName, agentPubkey } = {}) {
  if (!ownerEvent || typeof ownerEvent.content !== "string" || !ownerPubkey) return null;
  if (String(ownerEvent.pubkey).toLowerCase() !== String(ownerPubkey).toLowerCase()) return null;
  const firstLine = ownerEvent.content.split(/\r?\n/, 1)[0];
  const tokens = tokenize(stripAgentMention(firstLine, agentName, agentPubkey));
  const match = tokens[0]?.match(/^\/(\w+)$/);
  if (!match) return null;
  const cmdName = match[1].toLowerCase();
  if (!COMMANDS.has(cmdName)) return null;
  const args = cmdName === "workspace"
    ? tokens.slice(1).map((t) => t.replace(/^`+|`+$/g, "")).filter(Boolean)
    : tokens.slice(1);
  return { name: cmdName, args, event: ownerEvent };
}

export function commandFromEvents(events, options = {}) {
  const lastOwnerEvent = [...(events ?? [])].reverse().find((event) =>
    String(event?.pubkey ?? "").toLowerCase() === String(options.ownerPubkey ?? "").toLowerCase());
  return commandOf(lastOwnerEvent, options);
}

const HELP = "Commands: /model [id|default], /effort [level|default], /runtime [name [model]|default], /profile [name|default], /new, /stop, /status, /help, /workspace [path…|off|default].";

function workspaceFolders(entry) {
  if (Array.isArray(entry?.workspace)) return entry.workspace;
  if (Array.isArray(entry?.workspace?.folders)) return entry.workspace.folders;
  return [];
}

/** Apply a structured owner command. `reply` and `control` are injected for testing. */
export async function runCommand({ events, ownerPubkey, agentPubkey, agentName, key, agentDir, freshDir = "", control = {}, reply = async () => {}, catalog = async () => ({}), workspace = {} }) {
  const command = commandFromEvents(events, { ownerPubkey, agentPubkey, agentName });
  if (!command) return { handled: false, continueTurn: true };
  const { name, args } = command;
  const settingsFile = path.join(agentDir, "chat-settings.json");
  const currentSettings = await readChatSettings(settingsFile);
  const current = currentSettings[key] ?? {};
  const channelCurrent = currentSettings[key.split("_")[0]] ?? {};
  const noOrchestrate = current.noOrchestrate === true || channelCurrent.noOrchestrate === true;
  let response = "";
  let continueTurn = (events?.length ?? 0) > 1;
  switch (name) {
    case "model":
      if (!args.length) response = `Model: ${current.model || "runtime default"}`;
      else if (args[0] === "default") { await setChatSetting(settingsFile, key, {}, { clear: ["model"] }); response = "Model reset to the runtime default."; }
      else { await setChatSetting(settingsFile, key, { model: args[0] }); response = `Model set to ${args[0]}.`; }
      break;
    case "effort":
      if (!args.length) response = `Effort: ${current.effort || "runtime default"}`;
      else if (args[0] === "default") { await setChatSetting(settingsFile, key, {}, { clear: ["effort"] }); response = "Effort reset to the runtime default."; }
      else { await setChatSetting(settingsFile, key, { effort: args[0] }); response = `Effort set to ${args[0]}.`; }
      break;
    case "runtime": {
      if (!args.length) { response = `Runtime: ${current.runtime || "agent default"}`; break; }
      if (noOrchestrate) { response = "Worker chats cannot switch runtimes."; break; }
      if (args[0] === "default") {
        await setChatSetting(settingsFile, key, {}, { clear: ["runtime", "profile", "model", "effort"] });
        await requestFresh(agentDir, key, freshDir);
        response = "Runtime reset to the agent default; next turn starts a fresh session.";
        break;
      }
      const target = args[0];
      const available = await catalog(target);
      if (available?.available === false) { response = `${target} is not available on this runner.`; break; }
      const patch = { runtime: target, handoff: { from: current.runtime ?? "default", at: Date.now() } };
      if (args[1]) patch.model = args[1];
      await setChatSetting(settingsFile, key, patch, { clear: ["effort", ...(args[1] ? [] : ["model"])] });
      await requestFresh(agentDir, key, freshDir);
      response = `Runtime set to ${target}; the next turn starts a fresh session.`;
      break;
    }
    case "profile":
      if (!args.length) response = `Profile: ${current.profile || "default"}`;
      else if (args[0] === "default") { await setChatSetting(settingsFile, key, {}, { clear: ["profile", "model", "effort"] }); response = "Profile reset to default."; }
      else { await setChatSetting(settingsFile, key, { profile: args[0] }, { clear: ["model", "effort"] }); response = `Profile set to ${args[0]}.`; }
      break;
    case "new": {
      const result = await control.new?.(key);
      response = result?.error ?? "Starting a new session for this conversation.";
      continueTurn = false;
      break;
    }
    case "stop": {
      const result = await control.cancel?.(key);
      response = result?.cancelled ? "Stopped the current turn." : "Nothing is running.";
      continueTurn = false;
      break;
    }
    case "status": {
      const status = await control.state?.(key);
      response = `Session status: ${status?.state ?? "idle"}${current.model ? ` · model ${current.model}` : ""}${current.runtime ? ` · runtime ${current.runtime}` : ""}.`;
      break;
    }
    case "help": response = HELP; break;
    case "workspace": {
      if (!args.length) {
        const folders = workspaceFolders(current);
        response = `Workspace: ${folders.join(" ") || "agent default"}`;
      } else if (args[0] === "off") {
        await setChatSetting(settingsFile, key, { workspace: [] });
        await requestFresh(agentDir, key, freshDir);
        response = "Workspace disabled for this conversation; the next turn starts a fresh session.";
      } else if (args[0] === "default") {
        await setChatSetting(settingsFile, key, {}, { clear: ["workspace"] });
        await requestFresh(agentDir, key, freshDir);
        response = "Workspace override cleared.";
      } else {
        const folders = args;
        if (workspace.validate) await workspace.validate(folders, key);
        await setChatSetting(settingsFile, key, { workspace: folders });
        await requestFresh(agentDir, key, freshDir);
        response = `Workspace set to ${folders.join(" ")}; the next turn starts a fresh session.`;
      }
      break;
    }
  }
  if (response) await reply(response, command.event);
  return { handled: true, command: name, continueTurn, response };
}

export { HELP as COMMAND_HELP, COMMANDS };
