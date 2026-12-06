import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  claudeTokenEnv,
  claudeTokenPath,
  claudeTokenStatus,
  clearClaudeToken,
  looksLikeSetupToken,
  normalizeClaudeToken,
  readClaudeToken,
  writeClaudeToken,
} from "./claude-token.mjs";

const FAKE = "sk-ant-oat01-FAKE-unit-test-token-not-real-0000";

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bh-claude-token-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { HOME: home };
}

test("claudeTokenPath: next to config.json, overridable", () => {
  assert.equal(claudeTokenPath({ HOME: "/h" }), "/h/.config/buzz-host/claude-oauth-token");
  assert.equal(claudeTokenPath({ HOME: "/h", BUZZ_HOST_CLAUDE_TOKEN_FILE: "/x/t" }), "/x/t");
});

test("normalizeClaudeToken: trims, refuses empty, multi-word and too-short values", () => {
  assert.equal(normalizeClaudeToken(`  ${FAKE}\n`), FAKE);
  assert.throws(() => normalizeClaudeToken(""), /empty/);
  assert.throws(() => normalizeClaudeToken("abc def ghi jkl mno pqr"), /single line/);
  assert.throws(() => normalizeClaudeToken(`${FAKE}\nsecond`), /single line/);
  assert.throws(() => normalizeClaudeToken("short"), /too short/);
  assert.equal(looksLikeSetupToken(FAKE), true);
  assert.equal(looksLikeSetupToken("sk-ant-api03-xyz"), false);
});

test("write/read/clear: 0600 file in a 0700 dir, atomic, no temp files left", async (t) => {
  const env = await tempHome(t);
  assert.equal(await readClaudeToken({ env }), "");
  assert.deepEqual(await claudeTokenStatus({ env }), { set: false, file: claudeTokenPath(env) });
  const file = await writeClaudeToken(`${FAKE}\n`, { env });
  assert.equal(file, claudeTokenPath(env));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["claude-oauth-token"]);
  assert.equal(await readClaudeToken({ env }), FAKE);
  const status = await claudeTokenStatus({ env });
  assert.equal(status.set, true);
  assert.equal(status.mode, "0600");
  assert.equal(status.setupTokenShape, true);
  assert.ok(!JSON.stringify(status).includes(FAKE), "status never carries the token");
  // Overwrite keeps 0600 even when the old file was looser.
  await fs.chmod(file, 0o644);
  await writeClaudeToken(`${FAKE}-2`, { env });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal(await readClaudeToken({ env }), `${FAKE}-2`);
  assert.equal(await clearClaudeToken({ env }), true);
  assert.equal(await clearClaudeToken({ env }), false);
  assert.equal(await readClaudeToken({ env }), "");
});

test("an unusable stored file reads as no token", async (t) => {
  const env = await tempHome(t);
  await fs.mkdir(path.dirname(claudeTokenPath(env)), { recursive: true });
  await fs.writeFile(claudeTokenPath(env), "two words here that are long\n");
  assert.equal(await readClaudeToken({ env }), "");
  assert.equal((await claudeTokenStatus({ env })).invalid, true);
  await assert.rejects(writeClaudeToken("", { env }), /empty/);
});

test("claudeTokenEnv: the stored token, unless the env already has one", async (t) => {
  const env = await tempHome(t);
  assert.deepEqual(await claudeTokenEnv(env), {});
  await writeClaudeToken(FAKE, { env });
  assert.deepEqual(await claudeTokenEnv(env), { CLAUDE_CODE_OAUTH_TOKEN: FAKE });
  assert.deepEqual(await claudeTokenEnv({ ...env, CLAUDE_CODE_OAUTH_TOKEN: "bhs_proxy" }), {});
});
