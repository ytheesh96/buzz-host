// `buzz-host update --migrate-from-git`: turn a host that deploys from a git
// checkout (deploy.sh + the auto-deploy timer, buzz-host-deploy.timer) into a
// release install that updates itself (install.sh + `buzz-host update`).
//
// Opt-in only: nothing else ever runs it. It changes how buzz-host's own files
// get onto the machine, nothing else: config.json, tokens, agents, their keys,
// memory, workspaces and every other piece of state stay where they are.
//
//   1. Check: Linux, a git deploy (<lib>/.git-deploy or the deploy timer), not
//      run from inside buzz-host or an agent (the restart would kill it).
//   2. Download the release bundle and SHA256SUMS, refuse a checksum mismatch,
//      unpack into runtime/<version>. Run the new doctor as the baseline.
//      Nothing is changed before this point.
//   3. Stop the auto-deploy timer and wait for a running deploy to finish.
//   4. Back up the git install into ~/.local/share/buzz-host/migrate-backup-<time>/:
//      <lib> (whole), the systemd units, config.json, ~/.local/bin/buzz-host,
//      and write restore.sh there, which undoes the migration.
//   5. Disable and remove the auto-deploy units, drop <lib>/.git-deploy,
//      point runtime/current at the release and ~/.local/bin/buzz-host at it.
//   6. Run the release's `buzz-host up --json --force`: reinstall the files,
//      restart buzz-host, wait for /health, install the daily update timer.
//      Then its doctor: a check failing now that didn't fail at step 2 counts
//      as a failure.
//   7. On any failure in 5–6: run restore.sh (the git deploy comes back as it
//      was). On success: restart each agent once it is idle.
//
// The auto-deploy's own state (~/.local/state/buzz-host-deploy, its clean
// checkout in ~/.local/share/buzz-host-deploy) is left alone, so going back
// with restore.sh needs nothing else.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hostTarget, installedState, latestRelease, UPDATE_TIMER, UPDATE_UNIT, updatePaths, writeJson } from "../server/host-update.mjs";
import {
  acquireLock,
  describeError,
  doctorGate,
  ensureBinLink,
  exists,
  fetchBundle,
  isStopped,
  readText,
  restartAgents,
  runDoctorJson,
  runUp,
  swapLink,
  upArgsFor,
  upError,
} from "./update.mjs";

const defaultRun = promisify(execFile);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const DEPLOY_TIMER = "buzz-host-deploy.timer";
export const DEPLOY_SERVICE = "buzz-host-deploy.service";
/** Units a git deploy installs; each one present is backed up and put back by restore.sh. */
export const GIT_UNITS = ["buzz-host.service", "buzz-agent@.service", DEPLOY_SERVICE, DEPLOY_TIMER];
const DEPLOY_WAIT_MS = 10 * 60 * 1000;
const SELF = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/buzz-host");

/** A string as one single-quoted sh word. */
export const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

/**
 * restore.sh for a migration backup: put the git deploy back as it was.
 * `m` is the manifest: {backup, lib, units, unitFiles[], deployTimerEnabled,
 * binLink, bin: {kind: "symlink", target} | {kind: "file"} | {kind: "none"},
 * runtimeCurrent, currentWas, marker, updateUnits[]}.
 */
export function restoreScript(m) {
  const lines = [
    "#!/bin/sh",
    `# Undo \`buzz-host update --migrate-from-git\` (${m.at}): put the git deploy`,
    "# (deploy.sh + buzz-host-deploy.timer) back exactly as it was before. Config,",
    "# tokens and agents were never touched by the migration and stay as they are.",
    "# Run it from a terminal, not from an agent's chat (it restarts buzz-host).",
    "set -eu",
    `BACKUP=${shq(m.backup)}`,
    `LIB=${shq(m.lib)}`,
    `UNITS=${shq(m.units)}`,
    `say() { printf 'buzz-host restore: %s\\n' "$*" >&2; }`,
    "",
    'say "turning off the release updater"',
    `systemctl --user disable --now ${UPDATE_TIMER} >/dev/null 2>&1 || true`,
    `rm -f "$UNITS/${UPDATE_UNIT}" "$UNITS/${UPDATE_TIMER}"`,
    "",
    'say "putting back $LIB from $BACKUP/lib"',
    'rm -rf "$LIB.restoring" "$LIB.migrated"',
    'cp -a --reflink=auto "$BACKUP/lib" "$LIB.restoring" 2>/dev/null || { rm -rf "$LIB.restoring"; cp -a "$BACKUP/lib" "$LIB.restoring"; }',
    'if [ -e "$LIB" ]; then mv "$LIB" "$LIB.migrated"; fi',
    'mv "$LIB.restoring" "$LIB"',
    'rm -rf "$LIB.migrated"',
    "",
    'say "putting back the systemd units"',
    'mkdir -p "$UNITS"',
    ...m.unitFiles.map((f) => `cp -p "$BACKUP/units/${f}" "$UNITS/${f}"`),
  ];
  if (m.bin.kind === "symlink") lines.push(`ln -sfn ${shq(m.bin.target)} ${shq(m.binLink)}`);
  else if (m.bin.kind === "file") lines.push(`rm -f ${shq(m.binLink)}`, `cp -p "$BACKUP/bin-buzz-host" ${shq(m.binLink)}`);
  else lines.push(`rm -f ${shq(m.binLink)}`);
  if (m.currentWas) lines.push(`ln -sfn ${shq(m.currentWas)} ${shq(m.runtimeCurrent)}`);
  else lines.push(`rm -f ${shq(m.runtimeCurrent)}`);
  lines.push(
    `rm -f ${shq(m.marker)}`,
    "",
    "systemctl --user daemon-reload",
    ...(m.deployTimerEnabled ? [`systemctl --user enable --now ${DEPLOY_TIMER}`] : []),
    'say "restarting buzz-host"',
    "systemctl --user restart buzz-host",
    `say "done: the git deploy is back${m.deployTimerEnabled ? " and auto-deploy is on again" : ""}."`,
    'say "agents keep the runner they started with until they restart: buzz-host restart --when-idle"',
    "",
  );
  return lines.join("\n");
}

/** Is this process inside buzz-host's own unit or an agent's? (Restarting buzz-host would kill it.) */
async function insideBuzzHost(fs, cgroupFile) {
  const text = await readText(fs, cgroupFile);
  return Boolean(text && /buzz-agent@|buzz-host\.service/.test(text));
}

export async function migrateFromGit(opts = {}, deps = {}) {
  const {
    home = os.homedir(),
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    fs = nodeFs,
    run = defaultRun,
    fetchImpl = fetch,
    log = (line) => process.stderr.write(`${line}\n`),
    now = Date.now,
    sleep = defaultSleep,
    cgroupFile = "/proc/self/cgroup",
    deployWaitMs = DEPLOY_WAIT_MS,
  } = deps;
  const fail = (error, extra = {}) => ({ code: 1, result: { action: "failed", error, ...extra } });
  if (platform !== "linux") return fail("--migrate-from-git converts Linux hosts (systemd auto-deploy) only");
  const paths = deps.paths ?? updatePaths(home, env);
  const units = path.join(home, ".config/systemd/user");
  const systemctl = (...args) => run("systemctl", ["--user", ...args], { timeout: 60_000 });

  // ---- 1. is this a git deploy we can convert? ----
  const marker = await readText(fs, paths.gitDeploy);
  const hasTimer = await exists(fs, paths.deployTimer);
  if (!marker && !hasTimer) {
    const installed = await installedState(paths, { fs });
    return fail(installed.managed ? "this host is already a release install (`buzz-host update` updates it)" : `no git deploy here (no ${paths.gitDeploy} and no ${DEPLOY_TIMER}); install with install.sh`);
  }
  if (!(await exists(fs, path.join(paths.lib, "buzz-host.mjs")))) return fail(`nothing is installed in ${paths.lib}`);
  const configText = await readText(fs, paths.config);
  if (configText === null) return fail(`${paths.config} is missing`);
  const config = JSON.parse(configText);
  if (!opts.check && (await insideBuzzHost(fs, cgroupFile)))
    return fail(
      "this runs inside buzz-host or one of its agents, and the migration restarts buzz-host. Run it from a terminal, or detached: " +
        `systemd-run --user --unit=buzz-host-migrate ${SELF} update --migrate-from-git (then journalctl --user -u buzz-host-migrate -f)`,
    );
  if (!opts.check && (await isStopped({ deps, home, env, platform, fs, run, fetchImpl })))
    return fail("buzz-host is stopped here, and the migration has to start it: start it first (`buzz-host restart`)");
  const target = hostTarget(platform, arch);
  if (!target) return fail(`no buzz-host bundle for ${platform}-${arch}`);
  const channel = opts.channel ?? (config.updateChannel === "prerelease" ? "prerelease" : "stable");
  const release = await latestRelease({ channel, tag: opts.tag, target, env, fetchImpl, repo: env.BUZZ_HOST_RELEASE_REPO || undefined });
  if (!release) return fail(`no published ${channel} release`);
  if (!release.asset) return fail(`release ${release.tag} has no bundle for ${target}`);
  if (!release.sums) return fail(`release ${release.tag} has no SHA256SUMS`);
  const latest = release.version;
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const backup = path.join(path.dirname(paths.state), `migrate-backup-${stamp}`);
  const binLink = path.join(paths.binDir, "buzz-host");
  const steps = [
    `download buzz-host ${latest} (${release.asset.name}), check it against SHA256SUMS, unpack it into ${path.join(paths.runtime, latest)}`,
    `stop ${DEPLOY_TIMER} and wait for a running deploy to finish`,
    `back up ${paths.lib}, the systemd units, config.json and ${binLink} into ${backup}, with restore.sh to undo`,
    `disable and remove ${DEPLOY_SERVICE}/${DEPLOY_TIMER}; remove ${paths.gitDeploy}`,
    `point ${paths.current} and ${binLink} at ${latest}; run its \`buzz-host up --force\` (restarts buzz-host, installs ${UPDATE_TIMER}${config.autoUpdate === false ? ", off: autoUpdate is false" : ""})`,
    "run `buzz-host doctor`; on a new failure, run restore.sh",
    "restart each agent once it has no turn in progress",
  ];
  if (opts.check) return { code: 0, result: { action: "migrate-plan", from: marker ?? "git", latest, channel, backup, steps } };

  // ---- 2. fetch + verify, baseline doctor (nothing changed yet) ----
  const unlock = await acquireLock(paths, fs);
  const work = path.join(paths.runtime, `.migrate.${randomBytes(4).toString("hex")}`);
  let timerStopped = false;
  try {
    await fs.mkdir(paths.runtime, { recursive: true });
    const status = { state: "migrating", from: marker ?? "git", to: latest, startedAt: new Date(now()).toISOString(), requestedBy: "migrate-from-git" };
    await writeJson(fs, paths.status, status);
    const { version, dest } = await fetchBundle({ release, target, latest, paths, work, fs, run, fetchImpl, log });
    const doctorOn = opts.doctor !== false;
    const baseline = doctorOn ? await runDoctorJson(dest, { run, env }) : null;

    // ---- 3. stop auto-deploy, let a running deploy finish ----
    const deployTimerEnabled = hasTimer && (await systemctl("is-enabled", DEPLOY_TIMER).then((r) => String(r.stdout).trim() === "enabled", () => false));
    if (hasTimer) {
      await systemctl("stop", DEPLOY_TIMER).catch((e) => log(`warning: could not stop ${DEPLOY_TIMER} (${upError(e)})`));
      timerStopped = true;
      const deadline = now() + deployWaitMs;
      for (;;) {
        const state = await systemctl("is-active", DEPLOY_SERVICE).then((r) => String(r.stdout).trim(), (e) => String(e.stdout ?? "").trim() || "inactive");
        if (state !== "active" && state !== "activating" && state !== "reloading") break;
        if (now() >= deadline) throw new Error(`an auto-deploy (${DEPLOY_SERVICE}) is still running after ${Math.round(deployWaitMs / 60000)} min; try again later`);
        log("waiting for the running auto-deploy to finish");
        await sleep(2_000);
      }
    }

    // ---- 4. back up the git install, write restore.sh ----
    await fs.mkdir(path.join(backup, "units"), { recursive: true, mode: 0o700 });
    await fs.chmod(backup, 0o700);
    log(`backing up the git install into ${backup}`);
    await run("cp", ["-a", "--reflink=auto", paths.lib, path.join(backup, "lib")], { timeout: 600_000 });
    const unitFiles = [];
    for (const f of GIT_UNITS)
      if (await exists(fs, path.join(units, f))) {
        await fs.copyFile(path.join(units, f), path.join(backup, "units", f));
        unitFiles.push(f);
      }
    await fs.copyFile(paths.config, path.join(backup, "config.json"));
    await fs.chmod(path.join(backup, "config.json"), 0o600);
    const binStat = await fs.lstat(binLink).catch(() => null);
    let bin = { kind: "none" };
    if (binStat?.isSymbolicLink()) bin = { kind: "symlink", target: await fs.readlink(binLink) };
    else if (binStat) {
      await fs.copyFile(binLink, path.join(backup, "bin-buzz-host"));
      bin = { kind: "file" };
    }
    const markerFile = path.join(paths.state, "migrated-from-git");
    const manifest = {
      at: new Date(now()).toISOString(),
      gitDeploy: marker ?? null,
      release: latest,
      backup,
      lib: paths.lib,
      units,
      unitFiles,
      deployTimerEnabled,
      binLink,
      bin,
      runtimeCurrent: paths.current,
      currentWas: await fs.readlink(paths.current).catch(() => null),
      marker: markerFile,
    };
    await writeJson(fs, path.join(backup, "manifest.json"), manifest);
    const restore = path.join(backup, "restore.sh");
    await fs.writeFile(restore, restoreScript(manifest), { mode: 0o700 });
    await fs.writeFile(markerFile, `${backup}\n`, { mode: 0o600 });

    // ---- 5–6. switch over; restore.sh on any failure ----
    try {
      if (hasTimer) {
        await systemctl("disable", DEPLOY_TIMER).catch((e) => log(`warning: could not disable ${DEPLOY_TIMER} (${upError(e)})`));
        for (const f of [DEPLOY_TIMER, DEPLOY_SERVICE]) await fs.rm(path.join(units, f), { force: true });
        await systemctl("daemon-reload");
        log(`auto-deploy is off (${DEPLOY_TIMER} removed; its state is kept)`);
      }
      await fs.rm(paths.gitDeploy, { force: true });
      await swapLink(fs, paths.current, version);
      await ensureBinLink(fs, paths, { replace: true });
      log(`runtime/current -> ${version}; installing it`);
      await runUp({ run, env, log, dir: dest, args: [...upArgsFor(opts), "--force"] });
      if (doctorOn) {
        const fresh = await doctorGate(dest, baseline, { run, env, log, sleep, retryMs: deps.doctorRetryMs });
        if (fresh.length) throw new Error(`doctor: ${fresh.map((c) => `${c.id}: ${c.message}`).join("; ")}`);
      }
    } catch (error) {
      const why = error.stderr ? upError(error) : describeError(error);
      log(`migration failed (${why}); putting the git deploy back with ${restore}`);
      let restoreError = null;
      try {
        const r = await run("sh", [restore], { env, timeout: 600_000, maxBuffer: 16 << 20 });
        for (const line of String(r.stderr).split("\n")) if (line.trim()) log(line);
      } catch (e) {
        restoreError = upError(e);
        log(`restore.sh failed too: ${restoreError}`);
      }
      timerStopped = false; // restore.sh turned it back on
      await writeJson(fs, paths.status, { ...status, state: "failed", error: `migration: ${why}`, finishedAt: new Date(now()).toISOString() });
      return fail(`migration failed (${why}); ${restoreError ? `restore.sh failed too (${restoreError}); run it by hand: sh ${restore}` : "the git deploy is back as it was"}`, { backup, ...(restoreError ? { restoreError } : { restored: true }) });
    }
    timerStopped = false;

    // ---- 7. agents ----
    let agents = [];
    const setStatus = (patch) => writeJson(fs, paths.status, { ...status, ...patch });
    let agentError = null;
    if (opts.agents !== false && opts.service !== false) {
      await setStatus({ state: "restarting-agents" });
      try {
        agents = await restartAgents({ opts, deps, home, env, platform, fs, run, fetchImpl, log, setStatus });
      } catch (error) {
        agentError = describeError(error);
        log(`warning: could not restart the agents (${agentError}); run \`buzz-host restart --when-idle\``);
      }
    }
    await writeJson(fs, paths.status, { ...status, state: "done", ...(agentError ? { error: `agents: ${agentError}` } : {}), finishedAt: new Date(now()).toISOString() });
    log(`migrated to buzz-host ${version}. Undo with: sh ${restore}`);
    return { code: 0, result: { action: "migrated", version, latest, channel, backup, restore, autoUpdate: config.autoUpdate !== false, agents } };
  } catch (error) {
    // Failed before anything was switched: just turn auto-deploy back on.
    if (timerStopped) await systemctl("start", DEPLOY_TIMER).catch(() => {});
    await writeJson(fs, paths.status, { state: "failed", error: `migration: ${describeError(error)}`, finishedAt: new Date(now()).toISOString() }).catch(() => {});
    return fail(`migration stopped before changing anything: ${describeError(error)}`);
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    await unlock();
  }
}
