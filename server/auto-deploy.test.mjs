import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTestOnly, relativeImports } from "./agent-files.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUTO_DEPLOY = path.join(REPO_ROOT, "server", "auto-deploy.sh");
const DEPLOY_SH = path.join(REPO_ROOT, "deploy.sh");
const AGENT_FILES = path.join(REPO_ROOT, "server", "agent-files.mjs");

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extraEnv,
    },
  }).trim();
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bh-autodeploy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const deployRepo = path.join(root, "deploy-repo");
  const stateDir = path.join(root, "state");
  const libDir = path.join(root, "lib");
  const systemdDir = path.join(root, "systemd");
  const hermesDir = path.join(root, "hermes");
  const geminiDir = path.join(root, "gemini");
  const restartLog = path.join(root, "restarts.log");
  const testLog = path.join(root, "tests.log");
  const agentRestartLog = path.join(root, "agent-restarts.log");

  git(root, ["init", "--bare", "-b", "main", origin]);
  git(root, ["clone", origin, work]);
  git(work, ["checkout", "-B", "main"]);

  // Populate minimal buzz-host tree matching deploy.sh expectations.
  fs.mkdirSync(path.join(work, "server", "desktop"), { recursive: true });
  fs.mkdirSync(path.join(work, "server", "agent-bin"), { recursive: true });
  fs.mkdirSync(path.join(work, "hermes-plugin", "buzz-host-session-env"), { recursive: true });
  fs.mkdirSync(path.join(work, "agy-plugin", "buzz-host-guards"), { recursive: true });

  fs.copyFileSync(DEPLOY_SH, path.join(work, "deploy.sh"));
  fs.chmodSync(path.join(work, "deploy.sh"), 0o755);
  fs.copyFileSync(AUTO_DEPLOY, path.join(work, "server", "auto-deploy.sh"));
  fs.chmodSync(path.join(work, "server", "auto-deploy.sh"), 0o755);
  fs.copyFileSync(AGENT_FILES, path.join(work, "server", "agent-files.mjs"));
  // Native runner importing a top-level server module, like the real one.
  fs.mkdirSync(path.join(work, "server", "runner"), { recursive: true });
  fs.writeFileSync(path.join(work, "server", "runner", "main.mjs"), 'import "../noble.mjs";\n// runner v1\n');
  fs.writeFileSync(path.join(work, "server", "runner", "main.test.mjs"), "// runner test v1\n");

  const serverFiles = [
    "buzz-host.mjs",
    "agent-run",
    "auth.mjs",
    "attention.mjs",
    "attention-core.mjs",
    "buzz-mcp.mjs",
    "mcp-server.mjs",
    "memory.mjs",
    "plugin-switches.mjs",
    "plugin-tools.mjs",
    "plugin-tools-core.mjs",
    "plugin-tools-list.mjs",
    "plugin-tools-on.mjs",
    "plugin-watches.mjs",
    "graphql-reads.mjs",
    "source-prompt.mjs",
    "shell-access.mjs",
    "nip44.mjs",
    "discovery.mjs",
    "attention-relay.mjs",
    "noble.mjs",
    "workspace.mjs",
    "catalog.mjs",
    "claude-rpc.mjs",
    "claude-status.mjs",
    "claude-install.mjs",
    "claude-signin.mjs",
    "orchestrator.mjs",
    "sidebar-workspaces.mjs",
    "control.mjs",
    "file-lock.mjs",
    "atomic-write.mjs",
    "fs.mjs",
    "ws-security.mjs",
    "service-manager.mjs",
    "iroh-supervisor.mjs",
    "tokens-cli.mjs",
    "links.mjs",
    "links-cli.mjs",
    "gateway-devices.mjs",
    "gateway-pairing.mjs",
    "pairing.mjs",
    "delegate-executor.mjs",
    "quota-recovery.mjs",
    "runtime-schedulers.mjs",
    "runtime-timers-host.mjs",
    "host-events.mjs",
    "host-update.mjs",
    "host-stopped.mjs",
    "agent-restart.mjs",
    "worker-watch.mjs",
    "wake-delivery.mjs",
  ];
  for (const f of serverFiles) {
    const p = path.join(work, "server", f);
    fs.writeFileSync(p, `// ${f} v1\n`);
    if (f === "buzz-host.mjs" || f === "agent-run") fs.chmodSync(p, 0o755);
  }
  fs.writeFileSync(path.join(work, "server", "buzz-host-tokens"), "#!/bin/sh\necho v1\n");
  fs.chmodSync(path.join(work, "server", "buzz-host-tokens"), 0o755);
  fs.writeFileSync(path.join(work, "server", "buzz-host-links"), "#!/bin/sh\necho v1\n");
  fs.chmodSync(path.join(work, "server", "buzz-host-links"), 0o755);
  fs.writeFileSync(path.join(work, "server", "desktop", "desktop.mjs"), "// desktop v1\n");
  fs.writeFileSync(path.join(work, "server", "desktop", "desktop.test.mjs"), "// should not deploy\n");
  fs.writeFileSync(path.join(work, "server", "desktop", "launcher.sh"), "#!/bin/sh\n");
  fs.chmodSync(path.join(work, "server", "desktop", "launcher.sh"), 0o755);
  fs.writeFileSync(path.join(work, "server", "desktop", "wallpaper.png"), "PNG");
  fs.writeFileSync(path.join(work, "server", "agent-bin", "buzz"), "#!/bin/sh\n");
  fs.chmodSync(path.join(work, "server", "agent-bin", "buzz"), 0o755);
  fs.writeFileSync(path.join(work, "server", "buzz-host.service"), "[Unit]\nDescription=v1\n");
  fs.writeFileSync(path.join(work, "server", "buzz-agent@.service"), "[Unit]\nDescription=agent v1\n");
  fs.writeFileSync(path.join(work, "hermes-plugin", "buzz-host-session-env", "plugin.py"), "# v1\n");
  fs.writeFileSync(path.join(work, "agy-plugin", "buzz-host-guards", "plugin.json"), '{"name":"buzz-host-guards"}\n');
  fs.writeFileSync(path.join(work, "agy-plugin", "buzz-host-guards", "deny-schedule.sh"), "#!/bin/sh\n");
  fs.chmodSync(path.join(work, "agy-plugin", "buzz-host-guards", "deny-schedule.sh"), 0o755);
  fs.writeFileSync(path.join(work, "README.md"), "# v1\n");

  git(work, ["add", "."]);
  git(work, ["commit", "-m", "initial v1"]);
  git(work, ["push", "-u", "origin", "main"]);

  // Pre-seed unmanaged binaries in lib/bin and hermes plugins dir.
  fs.mkdirSync(path.join(libDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(libDir, "npm"), { recursive: true });
  fs.writeFileSync(path.join(libDir, "bin", "buzz-acp"), "UNMANAGED_BINARY");
  fs.writeFileSync(path.join(libDir, "npm", "keep.txt"), "KEEP");
  fs.mkdirSync(path.join(hermesDir, "plugins"), { recursive: true });

  const baseEnv = {
    ...process.env,
    BUZZ_HOST_REPO_URL: origin,
    BUZZ_HOST_BRANCH: "main",
    BUZZ_HOST_DEPLOY_REPO: deployRepo,
    BUZZ_HOST_DEPLOY_STATE: stateDir,
    BUZZ_HOST_LIB_DIR: libDir,
    BUZZ_HOST_SYSTEMD_DIR: systemdDir,
    BUZZ_HOST_HERMES_DIR: hermesDir,
    BUZZ_HOST_GEMINI_DIR: geminiDir,
    BUZZ_HOST_HEALTH_TIMEOUT: "2",
    BUZZ_HOST_TEST_CMD: `echo ran >> "${testLog}"`,
    BUZZ_HOST_RESTART_CMD: `echo restarted >> "${restartLog}"`,
    BUZZ_HOST_ACTIVE_CMD: "true",
    BUZZ_HOST_HEALTH_CMD: "true",
    BUZZ_HOST_AGENT_RESTART_CMD: `echo agents >> "${agentRestartLog}"`,
    // No restart from an earlier deploy is still waiting.
    BUZZ_HOST_AGENT_RESTART_PAUSE_CMD: "false",
  };

  const runDeploy = (extraEnv = {}, args = []) => {
    try {
      const stdout = execFileSync(AUTO_DEPLOY, args, {
        encoding: "utf8",
        env: { ...baseEnv, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (e) {
      return {
        code: e.status ?? 1,
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? ""),
      };
    }
  };

  const countLines = (p) =>
    fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).length : 0;

  return {
    root,
    origin,
    work,
    deployRepo,
    stateDir,
    libDir,
    systemdDir,
    hermesDir,
    restartLog,
    testLog,
    agentRestartLog,
    runDeploy,
    countLines,
  };
}

test("deploy.sh ships every server module the shipped ones import", () => {
  const list = fs.readFileSync(DEPLOY_SH, "utf8").match(/^SERVER_FILES=\(\n([\s\S]*?)^\)/m)[1];
  const shipped = new Set(list.trim().split(/\s+/));
  const modules = [...shipped].filter((f) => f.endsWith(".mjs"));
  for (const dir of ["runner", "sandbox", "connectors", "desktop"]) {
    for (const f of fs.readdirSync(path.join(REPO_ROOT, "server", dir), { recursive: true })) {
      if (f.endsWith(".mjs") && !isTestOnly(`server/${dir}/${f}`)) modules.push(path.join(dir, f));
    }
  }
  const missing = modules.flatMap((f) =>
    relativeImports(fs.readFileSync(path.join(REPO_ROOT, "server", f), "utf8"))
      .map((spec) => path.join(path.dirname(f), spec))
      .filter((target) => path.dirname(target) === "." && !shipped.has(target))
      .map((target) => `${f} imports ${target}`),
  );
  assert.deepEqual(missing, []);
});

test("auto-deploy: initial deploy, no-op repeat, path-filtered skip, and server deploy", (t) => {
  const fx = makeFixture(t);
  const sha1 = git(fx.work, ["rev-parse", "HEAD"]);

  // 1. Initial deploy installs managed files, preserves unmanaged files, runs tests & restarts.
  const r1 = fx.runDeploy();
  assert.equal(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, /deployed:/);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), sha1);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "buzz-host.mjs"), "utf8"), "// buzz-host.mjs v1\n");
  assert.equal(fs.existsSync(path.join(fx.libDir, "desktop", "desktop.test.mjs")), false);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "bin", "buzz-acp"), "utf8"), "UNMANAGED_BINARY");
  assert.equal(fs.readFileSync(path.join(fx.libDir, "npm", "keep.txt"), "utf8"), "KEEP");
  assert.equal(
    fs.readFileSync(path.join(fx.hermesDir, "plugins", "buzz-host-session-env", "plugin.py"), "utf8"),
    "# v1\n",
  );
  assert.equal(fx.countLines(fx.testLog), 1);
  assert.equal(fx.countLines(fx.restartLog), 1);
  // No known base commit: agents restart (when idle) too.
  assert.equal(fx.countLines(fx.agentRestartLog), 1);

  // 2. Second run with no new commits is a silent no-op.
  const r2 = fx.runDeploy();
  assert.equal(r2.code, 0);
  assert.equal(r2.stdout, "");
  assert.equal(fx.countLines(fx.testLog), 1);
  assert.equal(fx.countLines(fx.restartLog), 1);

  // 3. Docs-only commit advances deployed-sha without running tests or restarting.
  fs.writeFileSync(path.join(fx.work, "README.md"), "# v2\n");
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", "docs only"]);
  git(fx.work, ["push", "origin", "main"]);
  const sha2 = git(fx.work, ["rev-parse", "HEAD"]);

  const r3 = fx.runDeploy();
  assert.equal(r3.code, 0, r3.stderr);
  assert.match(r3.stdout, /skip \(no server\/hermes-plugin changes\)/);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), sha2);
  assert.equal(fx.countLines(fx.testLog), 1);
  assert.equal(fx.countLines(fx.restartLog), 1);

  // 4. Server change runs tests, installs atomically, and restarts.
  fs.writeFileSync(path.join(fx.work, "server", "catalog.mjs"), "// catalog.mjs v2\n");
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", "update catalog"]);
  git(fx.work, ["push", "origin", "main"]);
  const sha3 = git(fx.work, ["rev-parse", "HEAD"]);

  const r4 = fx.runDeploy();
  assert.equal(r4.code, 0, r4.stderr);
  assert.match(r4.stdout, /deployed:/);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), sha3);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "catalog.mjs"), "utf8"), "// catalog.mjs v2\n");
  assert.equal(fx.countLines(fx.testLog), 2);
  assert.equal(fx.countLines(fx.restartLog), 2);
  // catalog.mjs is host-only: agents keep running.
  assert.equal(fx.countLines(fx.agentRestartLog), 1);
  assert.doesNotMatch(r4.stdout, /restarting agents/);
});

test("auto-deploy: failing tests abort without touching live files and deduplicate retries", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy().code, 0);
  const goodSha = git(fx.work, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(fx.work, "server", "buzz-host.mjs"), "// broken v2\n");
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", "broken server"]);
  git(fx.work, ["push", "origin", "main"]);
  const badSha = git(fx.work, ["rev-parse", "HEAD"]);

  const failRes = fx.runDeploy({ BUZZ_HOST_TEST_CMD: `echo fail >> "${fx.testLog}"; exit 1` });
  assert.equal(failRes.code, 1);
  assert.match(failRes.stderr, /pre-deploy tests failed/);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "buzz-host.mjs"), "utf8"), "// buzz-host.mjs v1\n");
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), goodSha);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "last-failed-sha"), "utf8").trim(), badSha);
  assert.equal(fx.countLines(fx.restartLog), 1);

  // Repeat run on the same broken SHA skips without re-running tests.
  const dedupRes = fx.runDeploy({ BUZZ_HOST_TEST_CMD: `echo fail >> "${fx.testLog}"; exit 1` });
  assert.equal(dedupRes.code, 0);
  assert.equal(fx.countLines(fx.testLog), 2);

  // New fix commit clears last-failed-sha and deploys cleanly.
  fs.writeFileSync(path.join(fx.work, "server", "buzz-host.mjs"), "// fixed v3\n");
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", "fix server"]);
  git(fx.work, ["push", "origin", "main"]);
  const fixedSha = git(fx.work, ["rev-parse", "HEAD"]);

  const okRes = fx.runDeploy();
  assert.equal(okRes.code, 0, okRes.stderr);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "buzz-host.mjs"), "utf8"), "// fixed v3\n");
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), fixedSha);
  assert.equal(fs.existsSync(path.join(fx.stateDir, "last-failed-sha")), false);
});

test("auto-deploy: a failure in any of the test folders keeps the live files", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy().code, 0);
  // The script's own test commands. They would take themselves for a part of this run.
  const own = { BUZZ_HOST_TEST_CMD: "", NODE_TEST_CONTEXT: undefined };
  const folders = ["server", "attention", "memory"];
  const commit = (failing) => {
    for (const folder of folders) {
      fs.mkdirSync(path.join(fx.work, folder), { recursive: true });
      fs.writeFileSync(path.join(fx.work, folder, "gate.test.mjs"), `import test from "node:test";\ntest("gate", () => { if (${folder === failing}) throw new Error("no"); });\n`);
    }
    fs.writeFileSync(path.join(fx.work, "server", "buzz-host.mjs"), `// failing: ${failing}\n`);
    git(fx.work, ["add", "."]);
    git(fx.work, ["commit", "-m", `failing: ${failing}`]);
    git(fx.work, ["push", "origin", "main"]);
  };
  const live = () => fs.readFileSync(path.join(fx.libDir, "buzz-host.mjs"), "utf8");
  for (const folder of folders) {
    commit(folder);
    const res = fx.runDeploy(own);
    assert.equal(res.code, 1, folder);
    assert.match(res.stderr, /pre-deploy tests failed/);
    assert.equal(live(), "// buzz-host.mjs v1\n");
  }
  commit("none");
  const res = fx.runDeploy(own);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(live(), "// failing: none\n");
});

test("auto-deploy: failed health check automatically rolls back live files and systemd units", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy().code, 0);
  const goodSha = git(fx.work, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(fx.work, "server", "buzz-host.mjs"), "// unhealthy v2\n");
  fs.writeFileSync(path.join(fx.work, "server", "buzz-host.service"), "[Unit]\nDescription=v2\n");
  fs.writeFileSync(path.join(fx.work, "server", "runner", "main.mjs"), "// runner v2\n");
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", "unhealthy server"]);
  git(fx.work, ["push", "origin", "main"]);
  const badSha = git(fx.work, ["rev-parse", "HEAD"]);

  const res = fx.runDeploy({
    BUZZ_HOST_HEALTH_CMD: "false",
    BUZZ_HOST_HEALTH_TIMEOUT: "1",
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /rolling back/);
  // Live files and systemd unit restored to v1; unmanaged bin untouched.
  assert.equal(fs.readFileSync(path.join(fx.libDir, "buzz-host.mjs"), "utf8"), "// buzz-host.mjs v1\n");
  assert.equal(
    fs.readFileSync(path.join(fx.systemdDir, "buzz-host.service"), "utf8"),
    "[Unit]\nDescription=v1\n",
  );
  // The runner is restored too, so agents never restart into the failed code.
  assert.equal(fs.readFileSync(path.join(fx.libDir, "runner", "main.mjs"), "utf8"), 'import "../noble.mjs";\n// runner v1\n');
  assert.equal(fs.readFileSync(path.join(fx.libDir, "bin", "buzz-acp"), "utf8"), "UNMANAGED_BINARY");
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), goodSha);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "last-failed-sha"), "utf8").trim(), badSha);
  // Restart called for initial deploy (1) + failed deploy (2) + rollback (3).
  assert.equal(fx.countLines(fx.restartLog), 3);
  // Only the initial deploy restarted agents; the rolled-back one did not.
  assert.equal(fx.countLines(fx.agentRestartLog), 1);
});

test("auto-deploy: --seed records current origin/main without restarting", (t) => {
  const fx = makeFixture(t);
  const sha1 = git(fx.work, ["rev-parse", "HEAD"]);

  const res = fx.runDeploy({}, ["--seed"]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /seeded deployed-sha/);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), sha1);
  assert.equal(fx.countLines(fx.restartLog), 0);
  assert.equal(fx.countLines(fx.testLog), 0);
  assert.equal(fx.countLines(fx.agentRestartLog), 0);
});

function commitAndPush(fx, files, message) {
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(fx.work, rel), content);
  git(fx.work, ["add", "."]);
  git(fx.work, ["commit", "-m", message]);
  git(fx.work, ["push", "origin", "main"]);
  return git(fx.work, ["rev-parse", "HEAD"]);
}

test("auto-deploy: agent-loaded changes restart agents when idle after buzz-host", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy({}, ["--seed"]).code, 0);

  // Runner change: buzz-host restarts, then agents.
  commitAndPush(fx, { "server/runner/main.mjs": 'import "../noble.mjs";\n// runner v2\n' }, "runner");
  const r2 = fx.runDeploy();
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /deployed:/);
  assert.match(r2.stdout, /agent files changed \(server\/runner\/main\.mjs\); restarting agents when idle/);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "runner", "main.mjs"), "utf8"), 'import "../noble.mjs";\n// runner v2\n');
  assert.equal(fx.countLines(fx.restartLog), 1);
  assert.equal(fx.countLines(fx.agentRestartLog), 1);

  // A top-level module the runner imports counts too.
  commitAndPush(fx, { "server/noble.mjs": "// noble.mjs v2\n" }, "noble");
  const r3 = fx.runDeploy();
  assert.equal(r3.code, 0, r3.stderr);
  assert.match(r3.stdout, /agent files changed \(server\/noble\.mjs\)/);
  assert.equal(fx.countLines(fx.agentRestartLog), 2);

  // So do agent-run and the agent unit.
  commitAndPush(
    fx,
    {
      "server/agent-run": "// agent-run v2\n",
      "server/buzz-agent@.service": "[Unit]\nDescription=agent v2\n",
    },
    "agent entrypoints",
  );
  const r4 = fx.runDeploy();
  assert.equal(r4.code, 0, r4.stderr);
  assert.match(r4.stdout, /agent files changed \(server\/agent-run server\/buzz-agent@\.service\)/);
  assert.equal(fx.countLines(fx.agentRestartLog), 3);

  // Host-only and test-only changes restart buzz-host but not the agents.
  commitAndPush(
    fx,
    { "server/buzz-host.mjs": "// buzz-host.mjs v2\n", "server/runner/main.test.mjs": "// runner test v2\n" },
    "host only",
  );
  const r5 = fx.runDeploy();
  assert.equal(r5.code, 0, r5.stderr);
  assert.match(r5.stdout, /deployed:/);
  assert.doesNotMatch(r5.stdout, /restarting agents/);
  assert.equal(fx.countLines(fx.restartLog), 4);
  assert.equal(fx.countLines(fx.agentRestartLog), 3);
});

test("auto-deploy: BUZZ_HOST_AGENT_RESTART=off deploys without restarting agents", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy({}, ["--seed"]).code, 0);
  commitAndPush(fx, { "server/runner/main.mjs": "// runner v2\n" }, "runner");
  const res = fx.runDeploy({ BUZZ_HOST_AGENT_RESTART: "off" });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /not restarting agents \(BUZZ_HOST_AGENT_RESTART=off\)/);
  assert.equal(fx.countLines(fx.restartLog), 1);
  assert.equal(fx.countLines(fx.agentRestartLog), 0);
});

test("auto-deploy: a failed agent restart keeps the deploy but exits non-zero", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy({}, ["--seed"]).code, 0);
  const sha = commitAndPush(fx, { "server/runner/main.mjs": "// runner v2\n" }, "runner");
  const res = fx.runDeploy({ BUZZ_HOST_AGENT_RESTART_CMD: "exit 3" });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /could not start the agent restart/);
  assert.equal(fs.readFileSync(path.join(fx.stateDir, "deployed-sha"), "utf8").trim(), sha);
  assert.equal(fs.existsSync(path.join(fx.stateDir, "last-failed-sha")), false);
  // Next tick is a no-op: buzz-host is not rolled back or redeployed.
  assert.equal(fx.runDeploy().code, 0);
  assert.equal(fx.countLines(fx.restartLog), 1);
});

test("auto-deploy: a restart still waiting from an earlier deploy is paused during install and resumed after", (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.runDeploy({}, ["--seed"]).code, 0);
  const pauseLog = path.join(fx.root, "pauses.log");
  // A restart from an earlier deploy is still waiting on a busy agent.
  const pending = { BUZZ_HOST_AGENT_RESTART_PAUSE_CMD: `echo paused >> "${pauseLog}"` };

  // Host-only deploy: the agents still owe the earlier restart, so it resumes.
  commitAndPush(fx, { "server/buzz-host.mjs": "// buzz-host.mjs v2\n" }, "host only");
  const r1 = fx.runDeploy(pending);
  assert.equal(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, /paused the agent restart still waiting from an earlier deploy/);
  assert.match(r1.stdout, /resuming the agent restart from an earlier deploy; restarting agents when idle/);
  assert.equal(fx.countLines(pauseLog), 1);
  assert.equal(fx.countLines(fx.agentRestartLog), 1);

  // Failed deploy: paused before installing, resumed after the rollback.
  commitAndPush(fx, { "server/runner/main.mjs": "// runner bad\n" }, "bad runner");
  const r2 = fx.runDeploy({ ...pending, BUZZ_HOST_HEALTH_CMD: "false", BUZZ_HOST_HEALTH_TIMEOUT: "1" });
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /rolling back/);
  assert.match(r2.stdout, /resuming the agent restart from an earlier deploy \(after rollback\)/);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "runner", "main.mjs"), "utf8"), 'import "../noble.mjs";\n// runner v1\n');
  assert.equal(fx.countLines(pauseLog), 2);
  assert.equal(fx.countLines(fx.agentRestartLog), 2);

  // Failing pre-deploy tests never touch live files or the waiting restart.
  commitAndPush(fx, { "server/runner/main.mjs": "// runner worse\n" }, "worse runner");
  const r3 = fx.runDeploy({ ...pending, BUZZ_HOST_TEST_CMD: "exit 1" });
  assert.equal(r3.code, 1);
  assert.equal(fx.countLines(pauseLog), 2);
  assert.equal(fx.countLines(fx.agentRestartLog), 2);
});

test("a buzz-host that was stopped on purpose isn't deployed to until it runs again", (t) => {
  const fx = makeFixture(t);
  fx.runDeploy();
  const before = fx.countLines(fx.restartLog);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-stopped-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".local/share/buzz-host"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local/share/buzz-host/stopped.json"), "{}");
  commitAndPush(fx, { "server/auth.mjs": "// auth v2\n" }, "v2");
  assert.equal(fx.runDeploy({ HOME: home, BUZZ_HOST_ACTIVE_CMD: "false" }).code, 0);
  assert.equal(fx.countLines(fx.restartLog), before);
  assert.equal(fs.readFileSync(path.join(fx.libDir, "auth.mjs"), "utf8"), "// auth.mjs v1\n");
  assert.equal(fx.runDeploy({ HOME: home }).code, 0);
  assert.equal(fx.countLines(fx.restartLog), before + 1);
});

test("a leftover note doesn't keep a buzz-host that crashes at start-up from the deploy that fixes it", (t) => {
  const script = fs.readFileSync(new URL("./auto-deploy.sh", import.meta.url), "utf8");
  const fn = /^service_stopped\(\) \{\n[\s\S]*?^\}$/m.exec(script)[0];
  const stopped = (state) => spawnSync("bash", ["-c", `set -euo pipefail\nsystemctl() { echo ${state}; [ ${state} = active ]; }\n${fn}\nif service_stopped; then echo stopped; else echo runs; fi`], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim();
  assert.deepEqual(["active", "activating", "reloading", "inactive", "failed"].map(stopped), ["runs", "runs", "runs", "stopped", "stopped"]);
});

test("health URL follows buzz-host's listeners: tailnet port with allowLogins, else the guest port", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-health-url-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fn = fs.readFileSync(AUTO_DEPLOY, "utf8").match(/^resolve_health_url\(\) \{[\s\S]*?^\}$/m)[0];
  const url = (config, env = {}) => {
    const cfg = path.join(dir, "config.json");
    if (config === null) fs.rmSync(cfg, { force: true });
    else fs.writeFileSync(cfg, JSON.stringify(config));
    return execFileSync("bash", ["-c", `${fn}\nresolve_health_url`], {
      encoding: "utf8",
      env: { ...process.env, CONFIG_PATH: cfg, ...env },
    });
  };
  assert.equal(url({ port: 9001, allowLogins: ["me@example.com"] }), "http://127.0.0.1:9001/health");
  assert.equal(url({ allowLogins: ["me@example.com"] }), "http://127.0.0.1:8457/health");
  // Token-only hosts (m1): nothing listens on `port`, so probe the guest listener.
  assert.equal(url({ port: 8457, guestPort: 8467 }), "http://127.0.0.1:8467/health");
  assert.equal(url({ port: 8457, allowLogins: [] }), "http://127.0.0.1:8467/health");
  assert.equal(url({ allowLogins: [], guestPort: 9100 }), "http://127.0.0.1:9100/health");
  assert.equal(url(null), "http://127.0.0.1:8457/health");
  assert.equal(url({}, { BUZZ_HOST_HEALTH_URL: "http://x/health" }), "http://x/health");
});
