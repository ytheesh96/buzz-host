// "Stopped on purpose": `buzz-host down` (Buzz's Cancel runs it) leaves a note
// and turns off starting at login. While the note is there and buzz-host isn't
// running, updates leave it stopped. buzz-host removes the note when it starts,
// however it was started. A crash or a restart leaves no note.
import nodeFs from "node:fs/promises";
import path from "node:path";
import { writeJson } from "./host-update.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const RUNNING = new Set(["active", "activating", "reloading"]);
const notePath = (home) => path.join(home, ".local/share/buzz-host/stopped.json");

/** The agents that started at login before `down`, or null without a note. */
async function readNote(home, fs) {
  let text;
  try {
    text = await fs.readFile(notePath(home), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const { agents } = JSON.parse(text);
    return agents.filter((p) => HEX64.test(p));
  } catch {
    return []; // unreadable, but still stopped on purpose
  }
}

/**
 * Keep buzz-host and `agents` (pubkeys) from starting at the next login. Noted
 * first, so that one cut short is known too. It stops nothing.
 */
export async function keepStopped({ home, services, agents = [], fs = nodeFs }) {
  const enabled = [];
  for (const pubkey of agents) if (await services.enabled(pubkey)) enabled.push(pubkey);
  // A second `down` finds them turned off already: it keeps the first one's.
  const before = (await readNote(home, fs)) ?? [];
  await writeJson(fs, notePath(home), { at: new Date().toISOString(), agents: [...new Set([...before, ...enabled])] });
  await services.server.disable();
  for (const pubkey of enabled) await services.disable(pubkey);
}

/** Was buzz-host stopped on purpose, and not started since? */
export async function stoppedOnPurpose({ home, services, fs = nodeFs }) {
  return (await readNote(home, fs)) !== null && !RUNNING.has(await services.server.status());
}

/** buzz-host is starting: it and the agents `down` noted start at login again. Starts no agent. */
export async function startedAgain({ home, services, activated, fs = nodeFs, log = console }) {
  const agents = await readNote(home, fs);
  if (agents === null) return;
  const enable = async (what, act) => act().catch((error) => log.error?.(`${what} won't start at login: ${error.message}`));
  await enable("buzz-host", () => services.server.enable());
  for (const pubkey of agents) if (activated.includes(pubkey)) await enable(`agent ${pubkey.slice(0, 8)}`, () => services.enable(pubkey));
  await fs.rm(notePath(home), { force: true });
}
