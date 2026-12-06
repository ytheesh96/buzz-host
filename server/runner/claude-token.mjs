// Long-lived Claude Code auth for buzz-host: the token `claude setup-token`
// prints, stored once by the owner (`buzz-host claude-token set`) and handed to
// every `claude` buzz-host starts as CLAUDE_CODE_OAUTH_TOKEN. The interactive
// login in ~/.claude/.credentials.json has a hard maximum lifetime; when it
// runs out every Claude agent fails with "Failed to authenticate" until the
// owner signs in again. A setup-token lasts much longer (about a year).
//
// The file is mode 0600 in a 0700 dir and is read at each `claude` spawn (and
// each sandbox proxy request), so setting or clearing it needs no restart for
// new Claude processes. Shared by the native runner (drivers/claude), the
// sandbox credential proxy (../sandbox/proxy.mjs) and the CLI (cli/claude-token.mjs).
// Never log the token itself.
import { randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

/** `$BUZZ_HOST_CLAUDE_TOKEN_FILE`, else ~/.config/buzz-host/claude-oauth-token (next to config.json). */
export function claudeTokenPath(env = process.env) {
  if (env.BUZZ_HOST_CLAUDE_TOKEN_FILE) return env.BUZZ_HOST_CLAUDE_TOKEN_FILE;
  return path.join(env.HOME || os.homedir(), ".config/buzz-host/claude-oauth-token");
}

/** A usable token: one non-empty run of printable, non-space ASCII. Throws with a reason otherwise. */
export function normalizeClaudeToken(raw) {
  const token = String(raw ?? "").trim();
  if (!token) throw new Error("the token is empty");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("the token must be a single line without spaces");
  if (token.length < 20) throw new Error("the token is too short to be a `claude setup-token` token");
  return token;
}

/** Whether it has the `claude setup-token` shape (sk-ant-oat…). Other shapes are accepted with a warning. */
export const looksLikeSetupToken = (token) => /^sk-ant-oat\d*-/.test(String(token ?? ""));

/** The stored token, or "" when there is none or it is unusable. */
export async function readClaudeToken({ env = process.env, fs = nodeFs } = {}) {
  const raw = await fs.readFile(claudeTokenPath(env), "utf8").catch(() => "");
  try {
    return normalizeClaudeToken(raw);
  } catch {
    return "";
  }
}

/** Store `token` atomically (0600 file, 0700 dir). Returns the file path. */
export async function writeClaudeToken(token, { env = process.env, fs = nodeFs } = {}) {
  const clean = normalizeClaudeToken(token);
  const file = claudeTokenPath(env);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${clean}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return file;
}

/** Remove the stored token. Returns whether there was one. */
export async function clearClaudeToken({ env = process.env, fs = nodeFs } = {}) {
  const file = claudeTokenPath(env);
  try {
    await fs.rm(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** Where the stored token came from, without its value: `{ set, file, mode?, storedAt? }`. */
export async function claudeTokenStatus({ env = process.env, fs = nodeFs } = {}) {
  const file = claudeTokenPath(env);
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) return { set: false, file };
  const token = await readClaudeToken({ env, fs });
  return {
    set: Boolean(token),
    file,
    mode: (stat.mode & 0o777).toString(8).padStart(4, "0"),
    storedAt: stat.mtime.toISOString(),
    ...(token ? { setupTokenShape: looksLikeSetupToken(token) } : { invalid: true }),
  };
}

/**
 * Env to add for a `claude` child: `{ CLAUDE_CODE_OAUTH_TOKEN }` from the
 * stored token, unless `baseEnv` already has one (an explicit env wins).
 * Empty when nothing is stored, so Claude Code falls back to its own login.
 */
export async function claudeTokenEnv(baseEnv = process.env, { fs = nodeFs } = {}) {
  if (baseEnv?.[CLAUDE_TOKEN_ENV]) return {};
  const token = await readClaudeToken({ env: baseEnv ?? {}, fs });
  return token ? { [CLAUDE_TOKEN_ENV]: token } : {};
}
