// Starts a delegated turn ("wake") on an agent's runner.
//
// The wake goes over the runner's control socket (`{op: "wake"}`); the runner
// answers `{accepted: true}` once the turn is queued. Only when no runner
// accepts it (stopped, restarting during a deploy, or a runner that predates
// the op) is it written to the agent's wake dir instead, which the runner reads
// when it is back. The runner runs a wake id once whichever way it came
// (runner/session/wake.mjs `markAccepted`), so a socket ack lost on the way
// back and the file written after it can't start two turns.

import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { listControlSockets, querySocket } from "./control.mjs";

const SOCKET_WAKE_TIMEOUT_MS = 5_000;

export function cleanWakeId(wakeId, fallback = "orch-wake") {
  return String(wakeId || fallback)
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 128);
}

/** Write a wake file. Runners from before `model`/`effort` refuse unknown fields, so they are left out. */
export async function writeWakeFile(wakeDir, { id, channel, root, prompt }) {
  await fs.mkdir(path.join(wakeDir, "results"), { recursive: true, mode: 0o700 });
  const finalPath = path.join(wakeDir, `${id}.json`);
  const tmpPath = path.join(wakeDir, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await fs.writeFile(tmpPath, `${JSON.stringify({ id, channel, ...(root ? { root } : {}), prompt })}\n`, { mode: 0o600 });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, finalPath);
  return finalPath;
}

/**
 * Deliver one wake to `workerPubkey`'s runner.
 * Returns `{ id, via: "socket" }` when a runner acked it, else `{ id, via: "file", path }`:
 * only a file wake can sit unread, so only it needs the caller's unclaimed-wake fallback.
 */
export async function deliverWake({
  dataDir,
  runDir,
  workerPubkey,
  wakeId,
  fallbackId,
  channelId,
  root = "",
  prompt,
  model = "",
  effort = "",
  timeoutMs = SOCKET_WAKE_TIMEOUT_MS,
  log = console,
}) {
  const id = cleanWakeId(wakeId, fallbackId);
  const request = { id, channel: channelId, ...(root ? { root } : {}), prompt, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  if (runDir) {
    const sockets = await listControlSockets(runDir, workerPubkey).catch(() => []);
    for (const sockPath of sockets) {
      try {
        const res = await querySocket(sockPath, { op: "wake", request }, timeoutMs);
        if (res.ok && res.reply?.accepted === true) return { id, via: "socket" };
        // "unknown op": a runner from before socket wakes; it reads the file.
        if (res.ok && res.reply?.error && res.reply.error !== "unknown op") {
          log.warn?.(`wake ${id}: runner refused it over the control socket (${res.reply.error}); writing a wake file`);
        }
      } catch (error) {
        log.warn?.(`wake ${id}: control socket: ${error?.message || error}; writing a wake file`);
      }
    }
  }
  const filePath = await writeWakeFile(path.join(dataDir, workerPubkey, "wake"), request);
  return { id, via: "file", path: filePath };
}
