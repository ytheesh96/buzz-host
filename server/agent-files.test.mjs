import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentAffecting, agentLoadedFiles, relativeImports } from "./agent-files.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("agent-files: relativeImports finds static, re-export and literal dynamic imports", () => {
  const src = [
    'import a from "./a.mjs";',
    "import { b } from '../b.mjs';",
    'export { c } from "./c.mjs";',
    'import "./side.mjs";',
    'const d = await import("./d.mjs");',
    'import fs from "node:fs";',
  ].join("\n");
  assert.deepEqual(relativeImports(src), ["./a.mjs", "../b.mjs", "./c.mjs", "./side.mjs", "./d.mjs"]);
});

test("agent-files: the real tree's agent set covers the runner and its top-level imports, not host-only modules", () => {
  const loaded = agentLoadedFiles(REPO_ROOT);
  for (const p of [
    "server/runner/main.mjs",
    "server/agent-run",
    "server/buzz-agent@.service",
    "server/buzz-mcp-bridge.c",
    "server/sandbox/docker-run",
    "server/sandbox/container-entry.mjs",
    "server/sandbox/docker.mjs",
    "server/noble.mjs",
    "server/nip44.mjs",
    "server/attention-relay.mjs",
    "server/connectors/proxy.mjs",
    "server/connectors/resolve.mjs",
  ]) {
    assert.ok(loaded.has(p), `${p} should be agent-loaded`);
  }
  for (const p of [
    "server/buzz-host.mjs",
    "server/catalog.mjs",
    "server/orchestrator.mjs",
    "server/service-manager.mjs",
    "server/sandbox/proxy.mjs",
    "server/sandbox/build-image.sh",
    "server/sandbox/firewall/buzz-sandbox.nft",
    "deploy.sh",
    "server/connectors/testing/fake-mcp.mjs",
  ]) {
    assert.ok(!loaded.has(p), `${p} is host-only`);
  }
  assert.ok(![...loaded].some((p) => p.endsWith(".test.mjs")), "tests never ship");
});

test("agent-files: buzz-mcp.mjs and its imports count only without the compiled bridge", () => {
  const changed = ["server/buzz-mcp.mjs", "server/orchestrator.mjs"];
  assert.deepEqual(agentAffecting(REPO_ROOT, changed), []);
  assert.deepEqual(agentAffecting(REPO_ROOT, changed, { mcpFallback: true }), changed);
});

test("agent-files: agentAffecting filters a diff, matching deleted files by location", () => {
  const changed = [
    "server/buzz-host.mjs",
    "server/runner/session/pool.mjs",
    "server/runner/session/pool.test.mjs",
    "server/runner/removed-in-this-diff.mjs",
    "server/sandbox/container-bin/buzz-mcp",
    "agy-plugin/buzz-host-guards/deny-schedule.sh",
    "hermes-plugin/buzz-host-session-env/__init__.py",
    "server/agent-bin/buzz",
    "README.md",
  ];
  assert.deepEqual(agentAffecting(REPO_ROOT, changed), [
    "server/runner/session/pool.mjs",
    "server/runner/removed-in-this-diff.mjs",
    "server/sandbox/container-bin/buzz-mcp",
    "agy-plugin/buzz-host-guards/deny-schedule.sh",
  ]);
});

test("agent-files: CLI prints the agent-loaded subset of stdin", () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, "server", "agent-files.mjs"), REPO_ROOT], {
    input: "server/catalog.mjs\nserver/runner/main.mjs\n\n",
    encoding: "utf8",
  });
  assert.equal(out, "server/runner/main.mjs\n");
});

test("deploy.sh ships every top-level server module that buzz-host or an agent loads", () => {
  const listed = new Set(fs.readFileSync(path.join(REPO_ROOT, "deploy.sh"), "utf8").match(/^ {2}[\w-]+\.mjs$/gm).map((line) => line.trim()));
  const seen = new Set();
  const queue = ["server/buzz-host.mjs", ...agentLoadedFiles(REPO_ROOT)].filter((file) => file.endsWith(".mjs"));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of relativeImports(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"))) {
      const target = path.posix.join(path.posix.dirname(file), spec);
      if (target.endsWith(".mjs") && fs.existsSync(path.join(REPO_ROOT, target))) queue.push(target);
    }
  }
  const missing = [...seen].filter((file) => /^server\/[^/]+\.mjs$/.test(file)).map((file) => path.basename(file)).filter((name) => !listed.has(name));
  assert.deepEqual(missing, []);
});
