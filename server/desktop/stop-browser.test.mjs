// node --test server/desktop/
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-desktop-stop-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.BUZZHOST_DESKTOP_ROOT = root;
const { browserPids } = await import("./desktop.mjs");

const proc = path.join(root, "proc");
const fakeProc = (pid, argv) => {
  fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
  fs.writeFileSync(path.join(proc, String(pid), "cmdline"), argv.join("\0") + "\0");
};

test("browserPids finds only this desktop's main browser processes", () => {
  const dir = path.join(root, "a".repeat(64), "desktop");
  const other = path.join(root, "b".repeat(64), "desktop");
  fakeProc(101, ["/usr/lib/chromium/chromium", "--ozone-platform=x11", `--user-data-dir=${dir}/browser`]);
  fakeProc(102, ["/usr/lib/chromium/chromium", "--type=renderer", `--user-data-dir=${dir}/browser`]);
  fakeProc(103, ["/usr/lib/chromium/chromium", `--user-data-dir=${other}/browser`]);
  fakeProc(104, ["/usr/lib/firefox/firefox", "--profile", `${dir}/browser`]);
  fakeProc(105, ["/usr/bin/Xvnc", ":90"]);
  // Chromium rewrites its cmdline into one space-separated string.
  fakeProc(107, [`/usr/lib/chromium/chromium --ozone-platform=x11 --user-data-dir=${dir}/browser about:blank`]);
  fakeProc(108, [`/usr/lib/chromium/chromium --type=gpu-process --user-data-dir=${dir}/browser`]);
  fakeProc(106, ["/usr/lib/chromium/chromium", `--user-data-dir=${dir}/browser-old`]);
  fs.mkdirSync(path.join(proc, "self"), { recursive: true });
  assert.deepEqual(browserPids(dir, proc).sort(), [101, 104, 107]);
  assert.deepEqual(browserPids(other, proc), [103]);
  assert.deepEqual(browserPids(dir, path.join(root, "missing")), []);
});
