// Claude on or off for this computer (`claude.set`): a small file the owner's
// choice is kept in, read by buzz-host, by agent-run before it starts a Claude
// agent, and by the Claude driver before it starts `claude`.
//
//   {"enabled": false, "changedAt": "…", "leftStopped": ["<pubkey>"],
//    "retry": ["<pubkey>"], "offPeriods": [["<from>", "<to>"]]}
//
// `retry`: turning on didn't start these, or they stopped with buzz-host. `offPeriods`:
// when it was off, so a timer that came due then is known from one that is simply old.
// `down`: `buzz-host down` stopped the agents and noted them, so one that isn't in
// `retry` was stopped by hand before (a release older than this notes nothing).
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
      ...(raw?.down === true ? { down: true } : {}),
      retry: Array.isArray(raw?.retry) ? raw.retry.filter((p) => typeof p === "string") : [],
      offPeriods: Array.isArray(raw?.offPeriods) ? raw.offPeriods.filter((p) => Array.isArray(p) && p.length === 2 && p.every((at) => Number.isFinite(Date.parse(at)))) : [],
    };
  } catch {
    return { enabled: null, leftStopped: [], starting: false, retry: [], offPeriods: [] };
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

/** These agents ran since, or were stopped by hand: turning on isn't tried again for them. */
export async function forgetFailedStart(pubkeys, options = {}) {
  const now = await readClaudeSwitch(options);
  const retry = now.retry.filter((pubkey) => !pubkeys.includes(pubkey));
  if (retry.length === now.retry.length) return;
  await writeClaudeSwitch({ ...now, retry }, options);
}

/** `buzz-host down` stopped these Claude agents along with buzz-host: they start with it again. */
export async function stoppedWithServer(pubkeys, options = {}) {
  const now = await readClaudeSwitch(options);
  // Off: they are down for that, and `leftStopped` has the ones stopped by hand.
  if (now.enabled === false) return;
  await writeClaudeSwitch({ ...now, enabled: true, down: true, retry: [...new Set([...now.retry, ...pubkeys])] }, options);
}

/** Whether a Claude agent that is down was stopped by hand; undefined when nothing tells. */
export function wasLeftStopped({ enabled, leftStopped, starting, down, retry }, pubkey) {
  if (enabled === false || starting) return leftStopped.includes(pubkey);
  return down ? !retry.includes(pubkey) : undefined;
}

/**
 * What a runner needs to know: `{ off, offPeriods: [[from, to]] }` in ms, the
 * running period with `to: null`. A sandboxed runner has no such file and asks
 * its proxy (sandbox/proxy.mjs). Throws when the proxy doesn't answer.
 */
export async function claudeState({ env = process.env, fs = nodeFs, fetchImpl = globalThis.fetch } = {}) {
  if (env.BUZZ_HOST_CLAUDE_STATE_URL) {
    const response = await fetchImpl(env.BUZZ_HOST_CLAUDE_STATE_URL, { headers: { authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN ?? ""}` }, signal: AbortSignal.timeout(5_000) });
    if (response.status === 404) return { off: false, offPeriods: [] }; // a buzz-host from before the switch
    if (!response.ok) throw new Error(`Claude's state: HTTP ${response.status}`);
    const state = await response.json();
    return { off: state?.off === true, offPeriods: Array.isArray(state?.offPeriods) ? state.offPeriods : [] };
  }
  const { enabled, changedAt, offPeriods } = await readClaudeSwitch({ env, fs });
  const off = enabled === false;
  const periods = offPeriods.map((period) => period.map((at) => Date.parse(at)));
  if (off) periods.push([Date.parse(changedAt) || 0, null]);
  return { off, offPeriods: periods };
}

/** Whether the owner turned Claude off here. (A sandbox that can't ask: its proxy refuses anyway.) */
export const claudeIsOff = async (options) => (await claudeState(options).catch(() => ({ off: false }))).off;
