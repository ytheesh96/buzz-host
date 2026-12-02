import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const LAUNCHER = path.join(path.dirname(fileURLToPath(import.meta.url)), "launcher.sh");

// Seeds the config tree only (HERMES_BD_SEED_ONLY), on a PATH with stand-ins for the
// programs the dock launchers need, as a sandboxed desktop's first and later starts.
async function seed(tmp, workdir) {
  const bin = path.join(tmp, "bin");
  await fs.mkdir(bin, { recursive: true });
  for (const name of ["xauth", "xfce4-terminal", "thunar"])
    await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await promisify(execFile)("bash", [LAUNCHER], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: path.join(tmp, "home"),
      HERMES_BD_PROFILE: "test",
      HERMES_BD_DISPLAY_NUM: "991",
      HERMES_BD_SOCKET: path.join(tmp, "run", "rfb.sock"),
      HERMES_BD_XAUTH: path.join(tmp, "xauth"),
      HERMES_BD_ENV_FILE: path.join(tmp, "env"),
      HERMES_BD_CONFIG_HOME: path.join(tmp, "config"),
      HERMES_BD_SEED_ONLY: "1",
      ...(workdir ? { BUZZ_DESKTOP_WORKDIR: workdir } : {}),
    },
  });
  const panel = path.join(tmp, "config", "xfce4", "panel");
  const launchers = {};
  for (const d of await fs.readdir(panel)) {
    if (!d.startsWith("launcher-")) continue;
    const text = await fs.readFile(path.join(panel, d, "hermes.desktop"), "utf8");
    launchers[text.match(/^Name=(.*)$/m)[1]] = text.match(/^Exec=(.*)$/m)[1];
  }
  const bookmarks = await fs.readFile(path.join(tmp, "config", "gtk-3.0", "bookmarks"), "utf8").catch(() => "");
  return { launchers, bookmarks };
}

test("a desktop with its agent's workspace opens Terminal and Files there and bookmarks it, once", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-launcher-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.mkdir(path.join(tmp, "config", "gtk-3.0"), { recursive: true });
  await fs.writeFile(path.join(tmp, "config", "gtk-3.0", "bookmarks"), "file:///home/a/Music Music\n");

  let seeded = await seed(tmp, "/workspace");
  assert.equal(seeded.launchers.Terminal, "xfce4-terminal --default-working-directory=/workspace");
  assert.equal(seeded.launchers.Files, "thunar /workspace");
  assert.equal(seeded.bookmarks, "file:///home/a/Music Music\nfile:///workspace Agent workspace\n");

  // Started again (the layout already exists): still one bookmark.
  seeded = await seed(tmp, "/workspace");
  assert.equal(seeded.bookmarks, "file:///home/a/Music Music\nfile:///workspace Agent workspace\n");

  // Without a workspace, back to plain launchers and the human's own bookmarks.
  seeded = await seed(tmp, "");
  assert.equal(seeded.launchers.Terminal, "xfce4-terminal");
  assert.equal(seeded.launchers.Files, "thunar");
  assert.equal(seeded.bookmarks, "file:///home/a/Music Music\n");
});
