// Cross-process advisory file lock + atomic private JSON read-modify-write.
// Matches server/acp-proxy's lock protocol (<file>.lock via O_CREAT|O_EXCL
// containing the holder PID, inode-verified unlock, and serialized stale-lock
// reaping via <file>.lock.reap) so Node (buzz-host / orchestrator) and
// multiple Python acp-proxy worker processes can safely share per-agent JSON
// files like chat-settings.json.

import { randomBytes } from "node:crypto";
import { constants as fsc } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 10_000;
const RETRY_MS = 10;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function readLockPid(lockPath) {
  let handle;
  try {
    handle = await fs.open(lockPath, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size > 64) return "";
    return await handle.readFile("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function isStaleLock(lockPath, staleMs) {
  try {
    // lstat + no-follow read: a lock that isn't a regular file (a planted
    // symlink or FIFO) is never a real holder's, so it counts as stale.
    const stat = await fs.lstat(lockPath);
    if (!stat.isFile()) return true;
    const raw = await readLockPid(lockPath);
    const pid = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) return true;
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

async function tryReapStaleLock(lockPath, staleMs) {
  const reapPath = `${lockPath}.reap`;
  let reapHandle = null;
  try {
    reapHandle = await fs.open(reapPath, "wx", 0o600);
    await reapHandle.writeFile(`${process.pid}\n`, "utf8");
    await reapHandle.close();
    reapHandle = null;
  } catch (error) {
    if (reapHandle) await reapHandle.close().catch(() => {});
    if (error?.code === "EEXIST" && (await isStaleLock(reapPath, staleMs))) {
      await fs.unlink(reapPath).catch(() => {});
    }
    return;
  }
  try {
    if (await isStaleLock(lockPath, staleMs)) {
      await fs.unlink(lockPath).catch(() => {});
    }
  } finally {
    await fs.unlink(reapPath).catch(() => {});
  }
}

/** Acquire `<filePath>.lock` exclusively, run `fn`, and release (inode-verified). */
export async function withFileLock(
  filePath,
  fn,
  { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {},
) {
  const lockPath = `${filePath}.lock`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let ourIno = null;

  while (ourIno === null) {
    let handle = null;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      const st = await handle.stat();
      ourIno = st.ino;
      await handle.close();
      handle = null;
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (error?.code !== "EEXIST") throw error;
      if (await isStaleLock(lockPath, staleMs)) {
        await tryReapStaleLock(lockPath, staleMs);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock on ${path.basename(filePath)}`);
      }
      await sleep(RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const cur = await fs.stat(lockPath);
      if (cur.ino === ourIno) {
        await fs.unlink(lockPath).catch(() => {});
      }
    } catch {}
  }
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;

/**
 * Throw unless every path component of `dir` below `root` is a real directory
 * (or does not exist yet). O_NOFOLLOW only guards the last component, so a
 * container that can write inside `root` could otherwise swap a parent folder
 * for a symlink and send host reads and writes to another agent's files.
 */
export async function assertNoSymlinkBelow(root, dir) {
  const rel = path.relative(root, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${dir} is not inside ${root}`);
  let cur = root;
  for (const part of rel ? rel.split(path.sep) : []) {
    cur = path.join(cur, part);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (!st.isDirectory()) throw new Error(`refusing to use ${cur}: not a plain directory`);
  }
}

/**
 * Read a JSON object without following a symlink or blocking on a FIFO: a
 * sandboxed agent can write the folders some of these files live in
 * (<runDir>/sandbox/<pk16>/agent), so the host must never read through a
 * link it planted. Anything but a regular file (or bad JSON) reads as
 * `fallback`.
 */
export async function readJsonObjectSafe(filePath, fallback = {}) {
  let handle;
  try {
    handle = await fs.open(filePath, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_JSON_BYTES) return fallback;
    const parsed = JSON.parse(await handle.readFile("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ELOOP" || error instanceof SyntaxError) return fallback;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Read, mutate, and atomically replace a private (0600) JSON object under lock. */
export async function updateJsonLocked(filePath, mutator, options = {}) {
  return withFileLock(
    filePath,
    async () => {
      // A planted symlink or FIFO reads as empty; the rename below replaces the link itself.
      const current = await readJsonObjectSafe(filePath, {});
      const next = await mutator(current);
      if (next === undefined) return current;
      const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      // O_EXCL creates the file 0600 (umask only clears bits). No chmod after:
      // in a sandbox-writable folder the temp name could be swapped for a
      // symlink between write and chmod, and chmod would follow it.
      await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await fs.rename(tmp, filePath);
      return next;
    },
    options,
  );
}
