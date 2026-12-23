// Claude on or off for this computer (`claude.set`): a small file the owner's
// choice is kept in, read by buzz-host, by agent-run before it starts a Claude
// agent, and by the Claude driver before it starts `claude`.
//
//   {"enabled": false, "changedAt": "…", "leftStopped": ["<pubkey>"]}
//
// No file, or no `enabled`, means the owner never chose: nothing is held back.
import { randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CLAUDE_OFF_MESSAGE = "Claude is turned off on this computer. Turn it on in Buzz's settings.";

export function claudeSwitchPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), ".config/buzz-host/claude.json");
}

/** The saved choice; `enabled` is true, false, or null (never chosen, or the file can't be read). */
export async function readClaudeSwitch({ env = process.env, fs = nodeFs } = {}) {
  try {
    const raw = JSON.parse(await fs.readFile(claudeSwitchPath(env), "utf8"));
    return {
      enabled: typeof raw?.enabled === "boolean" ? raw.enabled : null,
      ...(typeof raw?.changedAt === "string" ? { changedAt: raw.changedAt } : {}),
      leftStopped: Array.isArray(raw?.leftStopped) ? raw.leftStopped.filter((p) => typeof p === "string") : [],
      starting: raw?.starting === true,
    };
  } catch {
    return { enabled: null, leftStopped: [], starting: false };
  }
}

/** Save the choice (0600, atomically). agent-run greps the `"enabled": false` this writes. */
export async function writeClaudeSwitch(value, { env = process.env, fs = nodeFs } = {}) {
  const file = claudeSwitchPath(env);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Whether the owner turned Claude off here. */
export const claudeIsOff = async (options) => (await readClaudeSwitch(options)).enabled === false;
