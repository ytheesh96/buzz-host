// The session system prompt for drivers that take one (Claude: appended via
// `initialize.appendSystemPrompt`). Byte-compatible with buzz-acp's
// `framed_system_prompt` (pool.rs): `<base>`, then `<workspace>` (cwd), then
// `<agent-instructions>`; a persona-only agent still gets its tag.
//
// `base_prompt.md` is upstream block/buzz `crates/buzz-acp/src/base_prompt.md`
// (Apache-2.0) at the patch base the live buzz-acp binary is built from, so
// native agents read the same Buzz base prompt legacy agents do.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticSection } from "./framing.mjs";

export const BUNDLED_BASE_PROMPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "base_prompt.md");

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
