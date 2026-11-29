// node --test plugin/orchestrator.test.mjs
// Orchestrator moved out of Self-hosted Agents into its own plugin: the core
// bundle has no Orchestrator UI, and plugins/orchestrator/plugin.js registers
// an agent-settings tab without an in-chat worker card or worker picker, while
// the core Settings tab keeps Parallel conversations.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const core = fs.readFileSync(path.join(here, "plugin.js"), "utf8");
const orchestrator = fs.readFileSync(path.join(here, "..", "plugins", "orchestrator", "plugin.js"), "utf8");

test("core plugin.js has no Orchestrator UI and keeps Parallel conversations", () => {
  assert.doesNotMatch(core, /OrchestratorSettings|orchestrator\.(tasks|set|cancel)/);
  assert.match(core, /label:\s*"Parallel conversations"/);
  const typeSrc = fs.readFileSync(path.join(here, "src", "type.js"), "utf8");
  assert.doesNotMatch(typeSrc, /Orchestrator/, "no hidden static copy in type.js");
  assert.equal(fs.existsSync(path.join(here, "src", "orchestrator.js")), false);
});

test("Orchestrator plugin.js registers a filtered tab, keeps per-agent opt-in, and has no in-chat card or worker picker", () => {
  assert.match(orchestrator, /registerTab\(\{\s*id:\s*"orchestrator",\s*title:\s*"Orchestrator",\s*when:/);
  assert.match(orchestrator, /function OrchestratorSettings/);
  assert.match(orchestrator, /h\(OrchestratorSettings,\s*\{\s*ui,\s*agent\s*\}\)/);
  assert.match(orchestrator, /"orchestrator\.set",\s*\{\s*pubkey,\s*enabled\s*\}/);
  assert.match(orchestrator, /"orchestrator\.cancel",\s*\{\s*pubkey,\s*taskId\s*\}/);
  assert.match(orchestrator, /"orchestrator\.tasks",\s*\{\s*pubkey\s*\}/);
  assert.doesNotMatch(orchestrator, /id:\s*"orchestrator-tasks"/);
  assert.doesNotMatch(orchestrator, /function OrchestratorCard/);
  assert.doesNotMatch(orchestrator, /function eligibleWorkerAgents/);
  assert.doesNotMatch(orchestrator, /title:\s*"Worker agent"/);
});
