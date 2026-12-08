// Private JSON files for MCP lists, values and resolved transports: written
// 0600 (in a 0700 dir) through a temp file + rename, and read only when no one
// else could have written (or, for secrets, read) them.
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export class UnsafeFileError extends Error {
  constructor(file, why) {
    super(`${path.basename(file)} ${why}; make it owner-only (chmod 600, folder 700)`);
    this.code = "EUNSAFE";
  }
}

/** Write `value` as JSON to `file`: 0600, temp file + rename, parent dir created 0700. */
export async function writePrivateJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(file), 0o700); // mkdir's mode applies only to a dir it creates
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Read JSON from `file`, or `fallback` when it doesn't exist. Refuses a file
 * another user owns or could write (`secret`: or read), so a list or a value
 * someone else planted never starts a server.
 */
export async function readPrivateJson(file, fallback, { secret = false } = {}) {
  let handle;
  try {
    handle = await fs.open(file, "r");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    const stat = await handle.stat();
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) throw new UnsafeFileError(file, "belongs to another user");
    if (stat.mode & (secret ? 0o077 : 0o022)) throw new UnsafeFileError(file, secret ? "is readable by other users" : "is writable by other users");
    const dir = await fs.stat(path.dirname(file));
    if ((uid !== undefined && dir.uid !== uid) || dir.mode & 0o022) throw new UnsafeFileError(file, "is in a folder other users can write");
    const text = await handle.readFile("utf8");
    try {
      return JSON.parse(text);
    } catch {
      // Never the parser's message: it quotes the file, which may hold values.
      throw new Error(`${path.basename(file)} isn't valid JSON`);
    }
  } finally {
    await handle.close();
  }
}
