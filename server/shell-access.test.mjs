// node --test server/shell-access.test.mjs — whether a session's agent may run
// commands, from made-up settings of Claude.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mayRunCommands, runtimeLabel } from "./shell-access.mjs";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bh-shell-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cwd = path.join(root, "work/repo/sub");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home);
  const managed = { dir: path.join(root, "etc"), unread: [path.join(root, "preferences.plist")] };
  const put = async (file, settings) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), typeof settings === "string" ? settings : JSON.stringify(settings));
  };
  return { root, put, may: (more) => mayRunCommands({ runtime: "claude", cwd, ...more }, { home, managed }) };
}
const NO_SHELL = { permissions: { deny: ["Bash"] } };

test("Claude with nothing said against it may, other runtimes may not", async (t) => {
  const { may } = await setup(t);
  assert.equal(await may(), true);
  for (const runtime of ["hermes", "antigravity", "custom:mine", "claude2", "", undefined, "claude:relative"]) assert.equal(await may({ runtime }), false, runtime);
  for (const cwd of ["", ".", undefined]) assert.equal(await may({ cwd }), false);
});

test("a shell taken away in any place Claude reads counts, and is read anew each time", async (t) => {
  const { may, put, root } = await setup(t);
  await fs.mkdir(path.join(root, "main/.git/worktrees/repo"), { recursive: true });
  await put("work/repo/.git", `gitdir: ${root}/main/.git/worktrees/repo\n`);
  assert.equal(await may(), true);
  for (const file of [
    "home/.claude/settings.json", "home/.claude/remote-settings.json", "etc/managed-settings.json", "etc/managed-settings.d/10-shell.json",
    "work/repo/sub/.claude/settings.json", "work/repo/sub/.claude/settings.local.json", "work/repo/.claude/settings.local.json", "main/.claude/settings.local.json",
  ]) {
    await put(file, NO_SHELL);
    assert.equal(await may(), false, file);
    await put(file, "{}");
    assert.equal(await may(), true, file);
  }
  await put("preferences.plist", "x");
  assert.equal(await may(), false);
});

test("Claude's settings are looked for where the runner says they are", async (t) => {
  const { may, put, root } = await setup(t);
  const runtime = runtimeLabel("claude", { CLAUDE_CONFIG_DIR: path.join(root, "other") });
  assert.equal(await may({ runtime }), true);
  await put("other/settings.json", NO_SHELL);
  assert.equal(await may({ runtime }), false);
  assert.equal(await may(), true);
  assert.equal(runtimeLabel("claude", {}), "claude");
  assert.equal(runtimeLabel("hermes", { CLAUDE_CONFIG_DIR: "/x" }), "hermes");
});

test("which settings take the shell away", async (t) => {
  const { may, put } = await setup(t);
  const hook = (matcher) => ({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command: "true" }] }] } });
  const deny = (...rules) => ({ permissions: { deny: rules } });
  const all = {
    no: [
      deny("Bash"), deny("Bash(*)"), deny("Bash(:*)"), deny("Read", "B*"), deny("*"), deny("Bash(gh *)"), deny("Bash(gh:*)"), deny("Bash(* --force)"), deny("Bash(command gh *)"), deny("Bash(*github.com*)"), { permissions: { ask: ["Bash(*graphql*)"] } },
      { permissions: { ask: ["Bash"] } }, { permissions: { disableBypassPermissionsMode: "disable" } }, { agent: "reader" }, { sandbox: { enabled: true } },
      hook("Bash"), hook("Edit|Bash"), hook("*"), hook(""), hook(undefined), hook(".*"),
      // Names separated by a comma or with spaces, as Claude 2.1.354 takes them.
      hook("Edit,Bash"), hook("Edit, Bash"), hook("Edit | Bash"), hook(" Bash "), hook("^Bash$"), { policyHelper: { path: "/x" } },
      // Not as Claude writes them.
      deny(7), deny("Bash("), hook("("), { permissions: null }, "[", "null", '"text"x',
    ],
    yes: [
      {}, "", deny("Read(./.env)", "mcp__*", "WebFetch", "Bash(rm *)", "Bash(git push:*)", "Bash(*sudo*)"), { permissions: { allow: ["Bash"], defaultMode: "plan" } },
      { model: "opus", sandbox: { enabled: false } }, hook("Edit|Write"), hook("mcp__.*"), hook("BashOutput"), hook("Bas"), { hooks: { Stop: [{ hooks: [] }] } },
    ],
  };
  for (const [answer, settings] of Object.entries(all))
    for (const one of settings) {
      await put("home/.claude/settings.json", one);
      assert.equal(await may(), answer === "yes", JSON.stringify(one));
    }
});

test("settings that can't be read are a no", { skip: process.platform === "win32" || process.getuid() === 0 }, async (t) => {
  const { may, put, root } = await setup(t);
  await put("home/.claude/settings.json", {});
  await fs.chmod(path.join(root, "home/.claude/settings.json"), 0);
  assert.equal(await may(), false);
  await fs.rm(path.join(root, "home/.claude/settings.json"));
  await fs.mkdir(path.join(root, "home/.claude/settings.json"));
  assert.equal(await may(), false);
});
