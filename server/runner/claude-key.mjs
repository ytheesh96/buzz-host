// The owner's Anthropic API key for this computer's Claude (`claude.key.set`):
// one 0600 file next to config.json.
//
// `claude` is never given the key itself, only `apiKeyHelper`, a command that
// prints the file: Claude runs it when it needs the key. So the key is in no
// argv, in no log and in no environment that an agent's shell commands or MCP
// servers would inherit. It also gives the key the place Claude's own order
// has for it: below an ANTHROPIC_API_KEY in the environment, above a
// setup-token and the subscription login.
//
// Never log or return the key.
import { createHash, randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claudeTokenEnv } from "./claude-token.mjs";

export function claudeKeyPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), ".config/buzz-host/anthropic-api-key");
}

/** A usable API key. Throws with a reason that never repeats the input. */
export function normalizeClaudeKey(raw) {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) throw new Error("The API key is empty");
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("An API key is a single line without spaces");
  if (/^sk-ant-o(at|rt)\d*-/.test(key)) throw new Error("That is a Claude sign-in token, not an API key");
  if (!key.startsWith("sk-ant-")) throw new Error("That doesn't look like an Anthropic API key (sk-ant-…)");
  if (key.length < 30 || key.length > 500) throw new Error("That doesn't look like a complete API key");
  return key;
}

/** The stored key, or "" when there is none or it is unusable. */
export async function readClaudeKey({ env = process.env, fs = nodeFs } = {}) {
  const raw = await fs.readFile(claudeKeyPath(env), "utf8").catch(() => "");
  try {
    return normalizeClaudeKey(raw);
  } catch {
    return "";
  }
}

/** Store or replace the key atomically (0600 file, 0700 dir). */
export async function writeClaudeKey(raw, { env = process.env, fs = nodeFs } = {}) {
  const key = normalizeClaudeKey(raw);
  const file = claudeKeyPath(env);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${key}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Remove the key. Returns whether there was one. */
export async function removeClaudeKey({ env = process.env, fs = nodeFs } = {}) {
  try {
    await fs.rm(claudeKeyPath(env));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** `{ set, storedAt? }`: that there is a key, never the key. */
export async function claudeKeyStatus({ env = process.env, fs = nodeFs } = {}) {
  if (!(await readClaudeKey({ env, fs }))) return { set: false };
  const stat = await fs.stat(claudeKeyPath(env)).catch(() => null);
  return { set: true, ...(stat ? { storedAt: stat.mtime.toISOString() } : {}) };
}

const sq = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * How a `claude` buzz-host starts is signed in: `{ env, args }` to add, and
 * `id`, a hash that changes with the key or token (never logged). The
 * stored key as `--settings {"apiKeyHelper"}`; without one the stored
 * setup-token as env; with neither nothing, so Claude uses its own login. Only
 * one is handed over: with a key, Claude would ignore the token anyway.
 */
export async function claudeCredentials(baseEnv = process.env, { fs = nodeFs } = {}) {
  const id = (kind, value) => createHash("sha256").update(`${kind} ${value}`).digest("hex");
  const key = await readClaudeKey({ env: baseEnv, fs });
  if (key) return { id: id("key", key), env: {}, args: ["--settings", JSON.stringify({ apiKeyHelper: `cat ${sq(claudeKeyPath(baseEnv))}` })] };
  const env = await claudeTokenEnv(baseEnv, { fs });
  return { id: id("token", JSON.stringify(env)), env, args: [] };
}
