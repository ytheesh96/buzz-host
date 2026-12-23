// The session system prompt for drivers that take one (Claude: appended via
// `initialize.appendSystemPrompt`). Byte-compatible with buzz-acp's
// `framed_system_prompt` (pool.rs): `<base>`, then `<workspace>` (cwd), then
// `<agent-instructions>`; a persona-only agent still gets its tag.
//
// `base_prompt.md` is upstream block/buzz `crates/buzz-acp/src/base_prompt.md`
// (Apache-2.0) at the patch base the live buzz-acp binary is built from, so
// native agents read the same Buzz base prompt legacy agents do.
// `session_model_{thread,channel}.md` are the same crate's files: buzz-acp
// appends the session policy's `## Session Model` to the base (bundled or
// custom) before framing it (`SessionPolicy::append_session_model`).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticSection } from "./framing.mjs";
import { REPLY_FALLBACK_NOTE } from "../session/fallback.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_BASE_PROMPT = path.join(HERE, "base_prompt.md");
export const SESSION_MODEL_FILES = Object.freeze({
  thread: path.join(HERE, "session_model_thread.md"),
  channel: path.join(HERE, "session_model_channel.md"),
});

/** The base prompt plus the session policy's `## Session Model` (buzz-acp `append_session_model`); "" stays "". */
export function appendSessionModel(basePrompt, sessionPolicy = "thread", { readFile = fs.readFileSync } = {}) {
  const base = String(basePrompt ?? "");
  if (!base.trim()) return base;
  let model = "";
  try { model = String(readFile(SESSION_MODEL_FILES[sessionPolicy === "channel" ? "channel" : "thread"], "utf8")); } catch { return base; }
  return `${base.trimEnd()}\n\n${model.trimEnd()}`;
}

/**
 * buzz-host's own addition to the base prompt (bundled or custom): its reply fallback posts
 * an addressed turn's final text, so the agent is told how to decline instead. "" stays "".
 */
export function appendReplyFallbackNote(basePrompt) {
  const base = String(basePrompt ?? "");
  if (!base.trim()) return base;
  return `${base.trimEnd()}\n\n## Replying\n\n${REPLY_FALLBACK_NOTE}`;
}

/** The full mini app guide, read on demand by the path `appendMiniAppsNote` gives. Ships with runner/. */
export const MINI_APPS_GUIDE = path.join(HERE, "mini_apps.md");
/** The only always-loaded text about mini apps, and only while `miniAppsOn`. */
export const MINI_APPS_NOTE = `- You can post a mini app: a small interactive page that runs inside your message, for something people should explore, adjust or see move. Before you make one, read \`${MINI_APPS_GUIDE}\` in full.`;

/**
 * Whether agents hear about mini apps: `"miniApps": true` in this host's config.json. The Buzz app's
 * plugin switch is local to the app, so the owner says here that people can run them. Off for a
 * guest's agent (its people aren't the owner's) and in the Docker sandbox (no config.json there).
 */
export function miniAppsOn(env = process.env, { guest = false, readFile = fs.readFileSync } = {}) {
  if (guest || env.BUZZ_HOST_SANDBOX === "1") return false;
  const file = env.BUZZ_HOST_CONFIG || (env.HOME ? path.join(env.HOME, ".config/buzz-host/config.json") : "");
  if (!file) return false;
  try { return JSON.parse(String(readFile(file, "utf8")))?.miniApps === true; } catch { return false; }
}

/** "" stays "". */
export function appendMiniAppsNote(basePrompt, on = false) {
  const base = String(basePrompt ?? "");
  if (!on || !base.trim()) return base;
  return `${base.trimEnd()}\n\n## Mini apps\n\n${MINI_APPS_NOTE}`;
}

/** `BUZZ_ACP_NO_BASE_PROMPT` disables it; `BUZZ_ACP_BASE_PROMPT_FILE` replaces it (same as buzz-acp). */
export function loadBasePrompt(env = process.env, { readFile = fs.readFileSync } = {}) {
  if (/^(1|true|yes|on)$/i.test(String(env.BUZZ_ACP_NO_BASE_PROMPT ?? ""))) return "";
  try { return String(readFile(env.BUZZ_ACP_BASE_PROMPT_FILE || BUNDLED_BASE_PROMPT, "utf8")); }
  catch { return ""; }
}

/** The agent's own instructions (`$D/instructions.md` via BUZZ_ACP_SYSTEM_PROMPT_FILE), or "". */
export function loadInstructions(file, { readFile = fs.readFileSync } = {}) {
  if (!file) return "";
  try { return String(readFile(file, "utf8")); } catch { return ""; }
}

export function framedSystemPrompt({ cwd = "", basePrompt = "", instructions = "" } = {}) {
  const base = String(basePrompt ?? "").trim() ? semanticSection("base", String(basePrompt).trimEnd()) : "";
  const own = String(instructions ?? "").trim() ? semanticSection("agent-instructions", String(instructions)) : "";
  if (base) return [base, semanticSection("workspace", `Current working directory: ${cwd}`), ...(own ? [own] : [])].join("\n\n");
  return own;
}
