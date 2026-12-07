// Unit tests for the agents' `buzz` wrappers (`server/agent-bin/buzz` on the
// host, `server/sandbox/container-bin/buzz` in a sandbox): `messages edit
// --content -` reads the new content from stdin, as `messages send` does,
// instead of publishing a literal "-" that wipes the message.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST_WRAPPER = path.join(REPO_ROOT, "server", "agent-bin", "buzz");
const CONTAINER_WRAPPER = path.join(REPO_ROOT, "server", "sandbox", "container-bin", "buzz");
const EVENT = "e".repeat(64);

// Fake buzz: writes each argument it got, NUL-terminated, then whatever stdin
// still holds after a 0x01 marker.
const STUB = `#!/bin/bash
{ for a in "$@"; do printf '%s\\0' "$a"; done; printf '\\1'; cat; } > "\${BUZZ_STUB_CAPTURE:?}"
`;

// Each wrapper, set up to exec the fake buzz in a throwaway directory.
function hostSetup(dir) {
  const bin = path.join(dir, ".local", "lib", "buzz-host", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "buzz"), STUB, { mode: 0o755 });
  return { wrapper: HOST_WRAPPER, env: { HOME: dir } };
}

function containerSetup(dir) {
  fs.writeFileSync(path.join(dir, "real-buzz"), STUB, { mode: 0o755 });
  const src = fs
    .readFileSync(CONTAINER_WRAPPER, "utf8")
    .replace("/opt/buzz-host/bin/buzz", path.join(dir, "real-buzz"))
    .replaceAll("/run/buzz-sandbox/agent-creds.env", path.join(dir, "no-creds.env"));
  const wrapper = path.join(dir, "container-buzz");
  fs.writeFileSync(wrapper, src, { mode: 0o755 });
  return { wrapper, env: { HOME: dir } };
}

function run(t, setup, args, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-buzz-wrapper-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { wrapper, env } = setup(dir);
  const capture = path.join(dir, "capture");
  const result = spawnSync("bash", [wrapper, ...args], {
    env: { PATH: "/usr/bin:/bin", BUZZ_STUB_CAPTURE: capture, ...env },
    input,
    encoding: "utf8",
  });
  if (!fs.existsSync(capture)) return { status: result.status, stderr: result.stderr, argv: null, stdin: null };
  const raw = fs.readFileSync(capture, "utf8");
  const at = raw.indexOf("\x01");
  const argv = raw.slice(0, at).split("\0").slice(0, -1);
  return { status: result.status, stderr: result.stderr, argv, stdin: raw.slice(at + 1) };
}

const MESSAGE = "Merged ✅\n\n- **PR #48** on `patched` as `9a28806f`\n- cost: $HOME and $(not run)\n";

for (const [name, setup] of [
  ["agent-bin", hostSetup],
  ["container-bin", containerSetup],
]) {
  test(`${name}/buzz: messages edit --content - sends stdin as the content`, (t) => {
    const r = run(t, setup, ["messages", "edit", "--event", EVENT, "--content", "-"], MESSAGE);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.argv, ["messages", "edit", "--event", EVENT, "--content", MESSAGE.replace(/\n+$/, "")]);
  });

  test(`${name}/buzz: messages edit --content=- sends stdin as the content`, (t) => {
    const r = run(t, setup, ["messages", "edit", "--content=-", "--event", EVENT], "fixed text\n");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.argv, ["messages", "edit", "--content=fixed text", "--event", EVENT]);
  });

  test(`${name}/buzz: global options before the subcommand still work`, (t) => {
    const r = run(t, setup, ["--format", "json", "messages", "edit", "--event", EVENT, "--content", "-"], "x");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.argv, ["--format", "json", "messages", "edit", "--event", EVENT, "--content", "x"]);
  });

  test(`${name}/buzz: messages edit refuses empty stdin instead of blanking the message`, (t) => {
    const r = run(t, setup, ["messages", "edit", "--event", EVENT, "--content", "-"], " \n\n");
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refusing to edit a message to empty content/);
    assert.equal(r.argv, null, "the real buzz must not run");
  });

  test(`${name}/buzz: messages send --content - is passed through with stdin intact`, (t) => {
    const r = run(t, setup, ["messages", "send", "--channel", "c", "--content", "-"], "hello\n");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.argv, ["messages", "send", "--channel", "c", "--content", "-"]);
    assert.equal(r.stdin, "hello\n");
  });

  test(`${name}/buzz: other edits and commands are passed through unchanged`, (t) => {
    let r = run(t, setup, ["messages", "edit", "--event", EVENT, "--content", "- a list item"], "");
    assert.deepEqual(r.argv, ["messages", "edit", "--event", EVENT, "--content", "- a list item"]);
    r = run(t, setup, ["mem", "set", "notes", "-"], "value");
    assert.deepEqual(r.argv, ["mem", "set", "notes", "-"]);
    assert.equal(r.stdin, "value");
    r = run(t, setup, [], "");
    assert.deepEqual(r.argv, []);
  });
}
