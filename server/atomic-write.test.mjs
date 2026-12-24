// TMPDIR=/tmp node --test server/atomic-write.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replaceFile } from "./atomic-write.mjs";
import { updateJsonLocked } from "./file-lock.mjs";

test("a save that fails leaves the old file and no partial one", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "save-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "tasks.json");
  await replaceFile(file, "old");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  // A full disk: part of the text is written, then ENOSPC.
  const full = { ...fs, writeFile: async (name, text, options) => { await fs.writeFile(name, text.slice(0, 2), options); throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); } };
  for (let i = 0; i < 3; i++) await assert.rejects(replaceFile(file, "new text", { fs: full }), /no space/);
  assert.deepEqual(await fs.readdir(dir), ["tasks.json"]);
  assert.equal(await fs.readFile(file, "utf8"), "old");
  // A rename that fails, through the store the agents' settings use.
  await fs.mkdir(path.join(dir, "settings.json"));
  await assert.rejects(updateJsonLocked(path.join(dir, "settings.json"), () => ({ a: 1 })));
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
  // Someone else's temporary file is not ours to remove.
  await fs.writeFile(path.join(dir, "x.tmp"), "theirs");
  await assert.rejects(replaceFile(file, "new", { tmp: path.join(dir, "x.tmp") }), { code: "EEXIST" });
  assert.equal(await fs.readFile(path.join(dir, "x.tmp"), "utf8"), "theirs");
});
