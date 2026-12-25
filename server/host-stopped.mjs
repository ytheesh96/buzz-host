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

/**
 * null without a note, else `{ agents }`: those that started at login before `down`.
 * `agents` is null when the note can't be read (cut short by a power cut, or another
 * user's): still stopped on purpose, but nobody knows who they were.
 */
async function readNote(home, fs) {
  try {
    const { agents } = JSON.parse(await fs.readFile(notePath(home), "utf8"));
    return { agents: agents.filter((p) => HEX64.test(p)) };
  } catch (error) {
    return error.code === "ENOENT" ? null : { agents: null };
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
  const before = (await readNote(home, fs))?.agents ?? [];
  await writeJson(fs, notePath(home), { at: new Date().toISOString(), agents: [...new Set([...before, ...enabled])] });
  await services.server.disable();
  for (const pubkey of enabled) await services.disable(pubkey);
}

/** Was buzz-host stopped on purpose, and not started since? */
export async function stoppedOnPurpose({ home, services, fs = nodeFs }) {
  return (await readNote(home, fs)) !== null && !RUNNING.has(await services.server.status());
}

/**
 * buzz-host is starting: it and the agents `down` noted (all of them when the note can't
 * be read) start at login again. Starts no agent. False when something couldn't be turned
 * on: the note stays then, so that asking again tries it again.
 */
export async function startedAgain({ home, services, activated, fs = nodeFs, log = console }) {
  const note = await readNote(home, fs);
  if (note === null) return true;
  let done = true;
  const enable = async (what, act) =>
    act().catch((error) => {
      done = false;
      log.error?.(`${what} won't start at login: ${error.message}`);
    });
  await enable("buzz-host", () => services.server.enable());
  for (const pubkey of activated) if (note.agents?.includes(pubkey) ?? true) await enable(`agent ${pubkey.slice(0, 8)}`, () => services.enable(pubkey));
  if (done) await fs.rm(notePath(home), { force: true });
  return done;
}
