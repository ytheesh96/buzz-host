// Replace a private file as a whole: a temporary file next to it, then a rename.
// A save that fails (a full disk) takes its temporary file with it: each save uses
// a new name, so leftovers would fill the space that was just freed.
import { randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";

/** Write `text` to `file` (0600). `tmp` names the temporary file; `flag` "wx" refuses an existing one. */
export async function replaceFile(file, text, { tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`, flag = "wx", fs = nodeFs } = {}) {
  try {
    // Created 0600: no chmod after, which would follow a link swapped in for the temporary file.
    await fs.writeFile(tmp, text, { mode: 0o600, flag });
    await fs.rename(tmp, file);
  } catch (error) {
    // EEXIST: that file is someone else's.
    if (!(flag === "wx" && error?.code === "EEXIST")) await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
