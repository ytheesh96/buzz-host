// Which repo files a running agent (a buzz-agent@<pubkey> unit) has loaded,
// so auto-deploy.sh knows when a deploy needs `buzz-host restart --when-idle`
// on top of the buzz-host restart. A deploy that changes only files buzz-host
// itself loads leaves the agents alone.
//
// An agent unit runs agent-run, which execs one of:
//   - the native runner (runner/main.mjs) and what it imports, including
//     top-level server modules (noble.mjs, nip44.mjs, attention-relay.mjs, ...);
//   - a sandbox: sandbox/docker-run starts a container that mounts the lib dir
//     and runs container-entry.mjs (+ container-mcp.mjs, container-bin/,
//     container-shims/), with the sandbox.env that sandbox/docker.mjs writes;
//     the rest of sandbox/ (proxy, openshell, desktop sidecar, image build,
//     firewall) runs in buzz-host or at install time, not in the agent unit;
//   - the patched buzz-acp, whose workers are acp-proxy + shims/*.
// Its runtimes start the per-session MCP stdio bridge (buzz-mcp-bridge.c; the
// Node fallback buzz-mcp.mjs only on hosts without the compiled bridge) and,
// for Antigravity, read agy-plugin/ at start. agent-bin/buzz is exec'd fresh
// on every call and the Hermes plugin lives in the Hermes gateway, so neither
// needs an agent restart.
//
// CLI: node server/agent-files.mjs [--mcp-fallback] <repo-root> < changed-paths
// prints the changed paths (repo-relative, one per line) that agents load.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Directories an agent loads wholesale (repo-relative, trailing slash). */
export const AGENT_DIRS = [
  "server/runner/",
  // connectors/proxy.mjs: each runtime session starts one per listed MCP server.
  "server/connectors/",
  "server/shims/",
  "server/sandbox/container-bin/",
  "server/sandbox/container-shims/",
  "agy-plugin/",
];
/** Single files an agent loads. */
export const AGENT_FILES = [
  "server/agent-run",
  "server/acp-proxy",
  "server/buzz-agent@.service",
  "server/buzz-mcp-bridge.c",
  "server/sandbox/docker-run",
  "server/sandbox/container-entry.mjs",
  "server/sandbox/container-mcp.mjs",
  "server/sandbox/docker.mjs",
];
/** Only loaded when the compiled MCP bridge is missing. */
export const MCP_FALLBACK = "server/buzz-mcp.mjs";

/** Files deploy.sh never ships: changing them can't change a running agent. */
export function isTestOnly(rel) {
  return /\.test\.m?js$/.test(rel) || /(^|\/)test_[^/]*\.py$/.test(rel) || /\/drivers\/[^/]+\/testing\//.test(rel) || /^server\/connectors\/testing\//.test(rel);
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;

/** Relative module specifiers a JS module imports (static and literal dynamic). */
export function relativeImports(source) {
  const out = [];
  for (const m of source.matchAll(SPEC)) out.push(m[1]);
  return out;
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
}

/**
 * Every repo-relative path a running agent loads: the agent dirs and files
 * above plus everything their JS modules import, transitively.
 */
export function agentLoadedFiles(repoRoot, { mcpFallback = false } = {}) {
  const root = path.resolve(repoRoot);
  const rel = (abs) => path.relative(root, abs).split(path.sep).join("/");
  const seen = new Set();
  const queue = [];
  const add = (abs) => {
    const r = rel(abs);
    if (r.startsWith("..") || seen.has(r) || isTestOnly(r)) return;
    seen.add(r);
    if (/\.(mjs|js)$/.test(r)) queue.push(abs);
  };
  for (const d of AGENT_DIRS) {
    const files = [];
    walk(path.join(root, d), files);
    files.forEach(add);
  }
  for (const f of [...AGENT_FILES, ...(mcpFallback ? [MCP_FALLBACK] : [])]) {
    if (fs.existsSync(path.join(root, f))) add(path.join(root, f));
  }
  while (queue.length) {
    const abs = queue.pop();
    let source;
    try {
      source = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    for (const spec of relativeImports(source)) {
      const target = path.resolve(path.dirname(abs), spec);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) add(target);
    }
  }
  return seen;
}

/** The subset of `changed` (repo-relative paths) that running agents load. */
export function agentAffecting(repoRoot, changed, opts = {}) {
  const loaded = agentLoadedFiles(repoRoot, opts);
  const fixed = new Set([...AGENT_FILES, ...(opts.mcpFallback ? [MCP_FALLBACK] : [])]);
  return changed.filter((p) => {
    if (!p || isTestOnly(p)) return false;
    // Deleted files are no longer in the tree: match them by location.
    return loaded.has(p) || fixed.has(p) || AGENT_DIRS.some((d) => p.startsWith(d));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const mcpFallback = args.includes("--mcp-fallback");
  const repoRoot = args.filter((a) => !a.startsWith("--"))[0];
  if (!repoRoot) {
    process.stderr.write("usage: agent-files.mjs [--mcp-fallback] <repo-root> < changed-paths\n");
    process.exit(2);
  }
  const changed = fs.readFileSync(0, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const p of agentAffecting(repoRoot, changed, { mcpFallback })) process.stdout.write(`${p}\n`);
}
