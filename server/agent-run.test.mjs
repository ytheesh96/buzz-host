// Unit tests for the host-native agent launcher (`server/agent-run`) and its
// systemd template (`server/buzz-agent@.service`): the unit settings that stop
// a clean SIGTERM stop from being recorded as a failure.
// runner/integration.test.mjs runs a whole launch.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_RUN = path.join(REPO_ROOT, "server", "agent-run");
const UNIT_FILE = path.join(REPO_ROOT, "server", "buzz-agent@.service");

test("agent-run still rejects a malformed pubkey with exit 78", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bh-agent-run-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync("bash", [AGENT_RUN, "not-a-pubkey"], {
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 78);
  assert.match(result.stderr, /bad pubkey/);
});

function unitDirectives(text) {
  const directives = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) continue;
    const idx = line.indexOf("=");
    assert.notEqual(idx, -1, `not a directive: ${line}`);
    directives.push([line.slice(0, idx), line.slice(idx + 1)]);
  }
  return directives;
}

test("buzz-agent@.service treats a SIGTERM stop as success", () => {
  const directives = unitDirectives(fs.readFileSync(UNIT_FILE, "utf8"));
  const values = (key) => directives.filter(([k]) => k === key).map(([, v]) => v);
  // 128 + SIGTERM(15): what `systemctl --user stop` records for agent-run.
  assert.deepEqual(values("SuccessExitStatus"), ["143"]);
  // An explicit bad-pubkey/unactivated condition stays a failure that the
  // restart loop must not retry.
  assert.deepEqual(values("RestartPreventExitStatus"), ["78"]);
});

test("buzz-agent@.service keeps its sandboxed memory and umask settings", () => {
  const directives = unitDirectives(fs.readFileSync(UNIT_FILE, "utf8"));
  const values = (key) => directives.filter(([k]) => k === key).map(([, v]) => v);
  assert.deepEqual(values("UMask"), ["0077"]);
  assert.deepEqual(values("MemoryMax"), ["50%"]);
  // MemoryHigh must throttle below the point where the kernel OOM-kills.
  assert.deepEqual(values("MemoryHigh"), ["33%"]);
  assert.deepEqual(values("ExecStart"), ["%h/.local/lib/buzz-host/agent-run %i"]);
  assert.deepEqual(values("Restart"), ["always"]);
  // Replies to an agent's unit file are line-oriented: a trailing `#` would
  // become part of the value, so no directive may contain one.
  for (const [key, value] of directives) {
    assert.ok(!value.includes("#"), `${key}= value must not contain a '#'`);
  }
});
