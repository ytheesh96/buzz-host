import os from "node:os";
import path from "node:path";
import { latestSessionFor, readChatSettings, setChatSetting, requestFresh } from "./chat-settings.mjs";
import { chatTarget, switchChatRuntime } from "./runtimes.mjs";
import { hermesProfiles, isDeferred, isUnusableCustom, parseTarget, resolveTarget, runnableRuntimes, runtimeTitle } from "../drivers/acp/targets.mjs";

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

/**
 * True when a command event is addressed to someone other than this agent: it p-tags a
 * pubkey that is neither this agent nor the owner, and not this agent. In a chat with
 * several agents, the owner's `/runtime` meant for one of them must not run on the others.
 */
export function commandForOther(event, { ownerPubkey, agentPubkey } = {}) {
  const me = String(agentPubkey ?? "").toLowerCase();
  const owner = String(ownerPubkey ?? "").toLowerCase();
  const tagged = (event?.tags ?? [])
    .filter((tag) => Array.isArray(tag) && tag[0] === "p" && /^[0-9a-f]{64}$/i.test(String(tag[1] ?? "")))
    .map((tag) => String(tag[1]).toLowerCase());
  if (!me || tagged.includes(me)) return false;
  return tagged.some((pubkey) => pubkey !== owner);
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

/** What a /stop or /new around a start took back: `count` messages, `tasks` interrupted turns, and what may not have been read yet. */
function lateText({ count = 0, tasks = 0, unread = false } = {}) {
  if (unread) return " I just started; nothing you sent here before this will be started either, and I won't go on with anything I was working on.";
  const more = tasks ? " I also won't go on with what I was working on before I restarted." : "";
  return (count ? ` I also dropped ${count === 1 ? "one earlier message" : `${count} earlier messages`} I hadn't started on.` : "") + more;
}

/** Apply a structured owner command. `reply` and `control` are injected for testing. */
function where(key) {
  return key.includes("_") ? "this thread" : "this chat";
}

async function targetStatus(target, { runtimes, catalog }) {
  // An injected catalog answer that names availability wins (tests, host overrides).
  const injected = await catalog?.(target);
  if (typeof injected?.available === "boolean") return injected;
  return (typeof runtimes.status === "function" ? await runtimes.status(target) : resolveTarget(target)) ?? { available: true };
}

function profileList(runtimes) {
  const names = typeof runtimes.profiles === "function" ? runtimes.profiles() : hermesProfiles();
  return ["default", ...names];
}

async function runtimeOptionsText(runtimes, catalog) {
  const items = [];
  for (const runtime of (typeof runtimes.list === "function" ? runtimes.list() : runnableRuntimes())) {
    const status = await targetStatus(runtime, { runtimes, catalog });
    items.push(`\`${runtime}\`${status.available ? "" : ` (${status.reason ?? "not available"})`}`);
    if (runtime === "hermes" && status.available) for (const name of profileList(runtimes).slice(1)) items.push(`\`hermes:${name}\``);
  }
  return items.join(", ");
}

/** `/runtime [<name> [<model>]|default]`: the runtime (or Hermes profile) a chat runs on. */
async function runtimeCommand({ args, key, agentDir, freshDir, noOrchestrate, runtimes = {}, catalog, settings }) {
  const defaultTarget = runtimes.defaultTarget || "";
  const current = chatTarget(settings, key, defaultTarget);
  const place = where(key);
  if (!args.length) {
    const deferredNote = isDeferred(current)
      ? ` It isn't supported on hosts, so turns run on ${runtimeTitle(defaultTarget)}.`
      : (current !== defaultTarget && isUnusableCustom(current) ? ` It can't run here now (${(await targetStatus(current, { runtimes, catalog })).reason ?? "unavailable"}), so turns run on ${runtimeTitle(defaultTarget)}.` : "");
    return `Runtime for ${place}: ${runtimeTitle(current) || "agent default"}${current ? ` (\`${current}\`)` : ""}.${deferredNote} Options: ${await runtimeOptionsText(runtimes, catalog)}. Set with \`/runtime <name> [<model>]\` or \`/runtime default\`.`;
  }
  if (noOrchestrate) return `Worker chats cannot switch runtimes: the orchestrator runs ${place} on ${runtimeTitle(current)}.`;
  const raw = String(args[0]).trim();
  const inherited = key.includes("_") ? chatTarget(settings, key.split("_")[0], defaultTarget) : defaultTarget;
  let target;
  if (raw.toLowerCase() === "default") target = inherited;
  else {
    const parsed = parseTarget(raw);
    if (!parsed) return `\`${raw}\` isn't a runtime. Options: ${await runtimeOptionsText(runtimes, catalog)}.`;
    target = parsed.target;
  }
  const status = await targetStatus(target, { runtimes, catalog });
  if (!status.available) return `${runtimeTitle(target)} is not available on this runner${status.reason ? ` (${status.reason})` : ""}. Nothing changed.`;
  const model = args[1] && args[1].toLowerCase() !== "default" ? args[1] : "";
  if (target === current && !(raw.toLowerCase() === "default" && settings?.[key]?.runtime)) {
    if (!model) return `${place[0].toUpperCase()}${place.slice(1)} already runs on ${runtimeTitle(current)}.`;
    await setChatSetting(path.join(agentDir, "chat-settings.json"), key, { model });
    return `Model set to ${model}.`;
  }
  const dropped = await switchChatRuntime(agentDir, key, target, { model, from: current, defaultTarget, freshDir });
  const title = runtimeTitle(target);
  let text = `Runtime for ${place}: ${title}.`;
  if (model) text += ` Model: \`${model}\`.`;
  else if (Object.keys(dropped).length) text += ` Model and effort: ${title}'s default (${Object.values(dropped).map((value) => `\`${value}\``).join(", ")} stayed with ${runtimeTitle(current)}).`;
  const saved = await latestSessionFor(agentDir, key, target).catch(() => "");
  return saved
    ? `${text} The next message resumes this chat's earlier ${title} session, given only the messages it missed.`
    : `${text} The next message starts a fresh ${title} session, given this chat's recent messages.`;
}

/** `/profile [<name>|default]`: move a chat to a Hermes profile. */
async function profileCommand({ args, key, agentDir, freshDir, noOrchestrate, runtimes = {}, catalog, settings }) {
  const listing = profileList(runtimes).map((name) => `\`${name}\``).join(", ");
  const current = chatTarget(settings, key, runtimes.defaultTarget || "");
  const place = where(key);
  if (!args.length) {
    const parsed = parseTarget(current);
    if (parsed?.runtime === "hermes") return `Hermes profile for ${place}: \`${parsed.profile || "default"}\`. Profiles: ${listing}. Switch with \`/profile <name>\` or \`/profile default\`.`;
    return `${place[0].toUpperCase()}${place.slice(1)} runs on ${runtimeTitle(current) || "the agent default"}. Hermes profiles: ${listing}. Switch to one with \`/profile <name>\`.`;
  }
  const name = String(args[0]).trim();
  if (name.toLowerCase() !== "default" && !parseTarget(`hermes:${name}`)) return `\`${name}\` isn't a Hermes profile name. Profiles: ${listing}.`;
  const target = name.toLowerCase() === "default" ? "hermes" : `hermes:${name}`;
  if (!profileList(runtimes).includes(name.toLowerCase() === "default" ? "default" : name)) {
    return `Hermes profile \`${name}\` doesn't exist on ${os.hostname()}. Profiles: ${listing}. Nothing changed.`;
  }
  return runtimeCommand({ args: [target, ...args.slice(1)], key, agentDir, freshDir, noOrchestrate, runtimes, catalog, settings });
}

/**
 * `runtimes`: `{defaultTarget, status(target) → {available, reason?}, profiles() → [names]}`
 * (main.mjs builds it from drivers/acp/targets.mjs). `catalog(target)` is the
 * older availability hook, still honoured when it says `available:false`.
 */
/**
 * `recovery` (optional, quota recovery): `/stop` and `/new` cancel a pending
 * auto-resume, and a `/model`, `/effort`, `/runtime` or `/profile` change
 * also ends a backup-runtime failover; `/status` reports its state.
 */
export async function runCommand({ events, ownerPubkey, agentPubkey, agentName, key, agentDir, freshDir = "", control = {}, reply = async () => {}, catalog = async () => ({}), workspace = {}, runtimes = {}, recovery = null }) {
  const command = commandFromEvents(events, { ownerPubkey, agentPubkey, agentName });
  if (!command) return { handled: false, continueTurn: true };
  if (commandForOther(command.event, { ownerPubkey, agentPubkey })) return { handled: true, command: command.name, continueTurn: false, response: "", forOther: true };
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
    case "runtime":
      response = await runtimeCommand({ args, key, agentDir, freshDir, noOrchestrate, runtimes, catalog, settings: currentSettings });
      break;
    case "profile":
      response = await profileCommand({ args, key, agentDir, freshDir, noOrchestrate, runtimes, catalog, settings: currentSettings });
      break;
    case "new": {
      const result = await control.new?.(key);
      response = result?.error ?? "Starting a new session for this conversation.";
      response += lateText(result?.late);
      continueTurn = false;
      break;
    }
    case "stop": {
      const result = await control.cancel?.(key);
      response = result?.cancelled ? "Stopped the current turn." : "Nothing is running.";
      response += lateText(result?.late);
      continueTurn = false;
      break;
    }
    case "status": {
      const status = await control.state?.(key);
      const configured = chatTarget(currentSettings, key, runtimes.defaultTarget || "");
      let runtimeText = "";
      if (configured && isDeferred(configured)) {
        runtimeText = ` · runtime ${runtimeTitle(configured)} (not supported on hosts; running on ${runtimeTitle(runtimes.defaultTarget || "the agent default")})`;
      } else if (configured) runtimeText = ` · runtime ${runtimeTitle(configured)}`;
      response = `Session status: ${status?.state ?? "idle"}${current.model ? ` · model ${current.model}` : ""}${runtimeText}.`;
      const recoveryText = recovery?.statusLine?.(key) ?? "";
      if (recoveryText) response += ` ${recoveryText}`;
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
  if (recovery) {
    try {
      if (name === "stop") await recovery.onOwnerCancel?.(key);
      else if (name === "new") await recovery.onOwnerNewSession?.(key);
      else if (["model", "effort", "runtime", "profile"].includes(name) && args.length) await recovery.onOwnerOverride?.(key, name);
    } catch {}
  }
  if (response) await reply(response, command.event);
  return { handled: true, command: name, continueTurn, response };
}

export { HELP as COMMAND_HELP, COMMANDS };
