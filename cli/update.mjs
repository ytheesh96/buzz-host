// `buzz-host update`: install the latest published release over this bundle
// install, the way install.sh + `buzz-host up` would, then restart the agents
// once each is idle.
//
//   1. Find the newest release (GitHub releases of ytheesh96/buzz-host;
//      prereleases only with --channel prerelease or config updateChannel).
//   2. Stop if it isn't newer than runtime/current (--check stops here).
//   3. Download buzz-host-<target>.tar.gz and SHA256SUMS, verify the checksum,
//      unpack into runtime/<version> and point runtime/current at it.
//   4. Run the new bundle's `buzz-host up --json`: reinstall the files, restart
//      buzz-host and wait for /health. If that fails, point current back at the
//      previous version and run its `up --force` (rollback).
//   5. Run the new bundle's `buzz-host doctor --json`. A check that fails now
//      but didn't fail before the update (same doctor, run before the swap)
//      rolls back the same way. Failures the host already had don't count.
//   6. Restart each running agent when it has no turn in progress
//      (server/agent-restart.mjs), so it runs the new runner code.
//   7. Keep the new and the previous version in runtime/, drop older ones.
//   8. Before the agents (they can take hours to get idle): if the separate iroh
//      gateway unit (docs/iroh-gateway.md) runs and its buzz-host-iroh changed,
//      restart it (result.gateway). It carries live chat, so this happens once,
//      after the new version is known to be good; a rollback checks it too. A
//      gateway that doesn't come back never fails or undoes the update.
//
// `--rollback` points runtime/current back at the kept previous version (and
// marks the one it left as failed, so the daily job doesn't reinstall it).
// `--enable-auto` / `--disable-auto` set config autoUpdate and (re)write the
// daily timer. `--migrate-from-git` converts a git checkout + auto-deploy host
// to this release install (cli/migrate.mjs).
//
// `--json` prints one object on stdout (README "buzz-host update --json").
// `--scheduled` is what buzz-host-update.timer / com.buzz-host.update runs: it
// skips git-deployed hosts silently, honours `autoUpdate: false` (then it only
// refreshes the cached check) unless the app asked for an update
// (update/request.json), and doesn't retry a version that already failed.
// A host that was stopped on purpose (`buzz-host down`) stays stopped: a
// scheduled run leaves it as it is, one by hand installs without starting it.
// It also retries the release check and downloads on network errors for about
// two minutes (NETWORK_RETRY_DELAYS_MS): a missed timer fires the moment a
// laptop wakes, often before Wi-Fi is back.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { restartAgentsWhenIdle } from "../server/agent-restart.mjs";
import {
  compareVersions,
  hostTarget,
  installedState,
  latestRelease,
  lockHolder,
  readStatus,
  updatePaths,
  writeJson,
} from "../server/host-update.mjs";
import { describeGatewayBinary, gatewayAfterInstall, restartGatewayFromEnv } from "../server/gateway-binary.mjs";
import { startedAgain, stoppedOnPurpose } from "../server/host-stopped.mjs";
import { createHost, UsageError } from "./host.mjs";
import { ensureUpdater } from "./up.mjs";

const defaultRun = promisify(execFile);
const UP_TIMEOUT_MS = 30 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
/** Waits between attempts after a network error (scheduled runs): ~2 min in all. */
export const NETWORK_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 30_000, 30_000];
const NETWORK_RETRY_BUDGET_MS = 150_000;
const NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "ENETDOWN",
  "EHOSTUNREACH", "EHOSTDOWN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

export const UPDATE_USAGE = `Usage: buzz-host update [options]

Install the latest buzz-host release over this install (install.sh + up), restart
buzz-host, then restart each agent once it has no turn in progress. Rolls back to
the previous version when the new one doesn't come up healthy.

Options:
  --check              Only report the installed and latest versions; change nothing
  --json               Print one JSON object on stdout (see README)
  --channel <c>        stable (default, or config updateChannel) | prerelease
  --version <tag>      Install this release (e.g. v0.2.0), even an older one
  --no-agents          Don't restart agents afterwards (they keep the old runner)
  --agent-wait <min>   Give up on an agent still mid-turn after this long (default 360)
  --no-service         Install files only; don't restart anything (tests, containers)
  --no-adapters        Passed to \`up\`; only releases up to v0.1.5 use it
  --no-doctor          Don't run \`buzz-host doctor\` after the restart (no rollback on its failures)
  --restart-gateway    Restart the iroh gateway unit (buzz-host-iroh-gateway) if it runs and
                       its binary changed. This is the default; the option only overrides
                       BUZZ_HOST_RESTART_GATEWAY=0, which leaves that restart to you
  --scheduled          Run as the daily updater job (see README "Updates")

Other actions (one at a time):
  --rollback           Go back to the previous installed version (kept in runtime/)
  --enable-auto        Turn the daily update on (config autoUpdate: true) and install its timer
  --disable-auto       Turn the daily update off (config autoUpdate: false)
  --migrate-from-git   Convert a git checkout + auto-deploy host to this release install.
                       Backs up the old install and prints how to undo it (README "Migrating")
  -h, --help`;

export function parseUpdateArgs(argv) {
  const opts = { check: false, json: false, agents: true, service: true, adapters: true, scheduled: false };
  const modes = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case "--check": opts.check = true; break;
      case "--json": opts.json = true; break;
      case "--no-agents": opts.agents = false; break;
      case "--no-service": opts.service = false; break;
      case "--no-adapters": opts.adapters = false; break;
      case "--scheduled": opts.scheduled = true; break;
      case "--no-doctor": opts.doctor = false; break;
      case "--restart-gateway": opts.restartGateway = true; break;
      case "--rollback": modes.push(arg); opts.action = "rollback"; break;
      case "--enable-auto": modes.push(arg); opts.action = "enable-auto"; break;
      case "--disable-auto": modes.push(arg); opts.action = "disable-auto"; break;
      case "--migrate-from-git": modes.push(arg); opts.action = "migrate"; break;
      case "--channel": {
        const c = value();
        if (c !== "stable" && c !== "prerelease") throw new UsageError("--channel must be stable or prerelease");
        opts.channel = c;
        break;
      }
      case "--version": {
        const v = value().trim();
        if (!/^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) throw new UsageError("--version must be a release tag like v0.2.0");
        opts.tag = v.startsWith("v") ? v : `v${v}`;
        break;
      }
      case "--agent-wait": {
        const n = Number(value());
        if (!Number.isFinite(n) || n < 0) throw new UsageError("--agent-wait must be minutes (0 or more)");
        opts.agentWaitMs = n * 60_000;
        break;
      }
      case "-h": case "--help": opts.help = true; break;
      default: throw new UsageError(`unknown option ${arg}`);
    }
  }
  if (opts.check && opts.scheduled) throw new UsageError("--check and --scheduled don't go together");
  if (modes.length > 1) throw new UsageError(`${modes.join(" and ")} don't go together`);
  if (opts.action && opts.scheduled) throw new UsageError(`${modes[0]} and --scheduled don't go together`);
  if (opts.action && opts.action !== "migrate" && (opts.check || opts.tag || opts.channel))
    throw new UsageError(`${modes[0]} takes no --check, --version or --channel`);
  return opts;
}

/** The error chain: err, err.cause, …, plus an AggregateError's errors. */
function errorChain(error) {
  const out = [];
  const queue = [error];
  while (queue.length && out.length < 10) {
    const e = queue.shift();
    if (!e || typeof e !== "object" || out.includes(e)) continue;
    out.push(e);
    if (e.cause) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return out;
}

/**
 * A transient network failure worth retrying: Node fetch's "fetch failed"
 * (the reason is in err.cause), a DNS/connect/socket error code, or a timeout.
 * HTTP errors, checksum mismatches and bad tags are thrown as plain Errors and
 * never match.
 */
export function isNetworkError(error) {
  return errorChain(error).some(
    (e) =>
      NETWORK_CODES.has(e.code) ||
      e.name === "TimeoutError" ||
      (e.name === "TypeError" && e.message === "fetch failed"),
  );
}

/** err.message plus the causes Node's fetch hides: "fetch failed (ENOTFOUND: getaddrinfo ENOTFOUND api.github.com)". */
export function describeError(error) {
  const [first, ...rest] = errorChain(error);
  if (!first) return String(error);
  const causes = rest
    .map((e) => [e.code, e.message].filter(Boolean).join(": "))
    .filter((c) => c && c !== first.message);
  return causes.length ? `${first.message} (${causes.join("; ")})` : first.message;
}

/**
 * Run `fn`, retrying network errors after each of `delays` while the total
 * time stays within `budgetMs`. Any other error is thrown at once.
 */
export async function withNetworkRetry(what, fn, { delays = NETWORK_RETRY_DELAYS_MS, budgetMs = NETWORK_RETRY_BUDGET_MS, sleep, log, now = Date.now } = {}) {
  const start = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const delay = delays[attempt - 1];
      if (!isNetworkError(error) || delay === undefined || now() - start + delay > budgetMs) {
        if (attempt > 1 && isNetworkError(error)) log?.(`${what}: giving up after ${attempt} attempts: ${describeError(error)}`);
        throw error;
      }
      log?.(`${what} failed (attempt ${attempt}): ${describeError(error)}; retrying in ${Math.round(delay / 1000)}s`);
      await sleep(delay);
    }
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sha256File = async (fs, file) => createHash("sha256").update(await fs.readFile(file)).digest("hex");

export async function exists(fs, file) {
  return fs.lstat(file).then(() => true, () => false);
}

export async function readText(fs, file) {
  return (await fs.readFile(file, "utf8").catch(() => null))?.trim() ?? null;
}

async function download(fetchImpl, url, file, fs) {
  const res = await fetchImpl(url, {
    headers: { "user-agent": "buzz-host-updater", accept: "application/octet-stream" },
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`download failed: ${url}: HTTP ${res.status}`);
  await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
}

/** Point `link` at `target` atomically (rename over the old link). */
export async function swapLink(fs, link, target) {
  const tmp = `${path.dirname(link)}/.${path.basename(link)}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.symlink(target, tmp);
  await fs.rename(tmp, link);
}

/** Take the update lock, or say who holds it. */
export async function acquireLock(paths, fs) {
  await fs.mkdir(paths.state, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(paths.lock, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
      return () => fs.rm(paths.lock, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = await lockHolder(paths, { fs });
      if (holder) throw new Error(`another update is running (pid ${holder})`);
      await fs.rm(paths.lock, { force: true }); // stale
    }
  }
  throw new Error("could not take the update lock");
}

/**
 * Run `update`. Every side effect goes through `deps` so tests drive it in a
 * temporary HOME against a fake release server. Returns {code, result}.
 */
export async function update(opts = {}, deps = {}) {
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
  } = deps;
  // Scheduled runs wait out a network that isn't up yet; a manual run fails fast.
  const retry = opts.scheduled
    ? (what, fn) => withNetworkRetry(what, fn, { sleep: deps.sleep ?? defaultSleep, log, now, ...(deps.networkRetry ?? {}) })
    : (_what, fn) => fn();
  const paths = deps.paths ?? updatePaths(home, env);
  const config = JSON.parse((await readText(fs, paths.config)) || "{}");
  const channel = opts.channel ?? (config.updateChannel === "prerelease" ? "prerelease" : "stable");
  const installed = await installedState(paths, { fs });
  const base = { installed: installed.version, latest: null, available: false, channel };

  if (!installed.managed) {
    if (opts.scheduled) return { code: 0, result: { ...base, action: "skipped", reason: installed.reason } };
    if (!opts.check) return { code: 1, result: { ...base, action: "failed", error: `can't update this host: ${installed.reason}` } };
  }

  // The scheduled job: an update the app asked for runs even with autoUpdate off.
  let requested = null;
  if (opts.scheduled) {
    requested = JSON.parse((await readText(fs, paths.request)) || "null");
    await fs.rm(paths.request, { force: true });
  }
  const autoOff = opts.scheduled && !requested && config.autoUpdate === false;

  const target = installed.target || hostTarget(platform, arch);
  if (!target) return { code: 1, result: { ...base, action: "failed", error: `no buzz-host bundle for ${platform}-${arch}` } };
  const release = await retry("release check", () =>
    latestRelease({ channel, tag: opts.tag, target, env, fetchImpl, repo: env.BUZZ_HOST_RELEASE_REPO || undefined }),
  );
  const latest = release?.version ?? null;
  await writeJson(fs, paths.check, {
    checkedAt: new Date(now()).toISOString(),
    channel,
    current: installed.version,
    latest: release ? { version: release.version, tag: release.tag, prerelease: release.prerelease, publishedAt: release.publishedAt, url: release.htmlUrl, hasBundle: Boolean(release.asset) } : null,
  });
  const cmp = latest && installed.version ? compareVersions(latest, installed.version) : -1;
  const available = Boolean(release?.asset) && (opts.tag ? cmp !== 0 : cmp > 0);
  const result = { ...base, latest, available };
  if (!release) return { code: 0, result: { ...result, action: opts.check ? "check" : "up-to-date", reason: "no published release" } };
  if (opts.check) return { code: 0, result: { ...result, action: "check", ...(installed.managed ? {} : { managed: false, reason: installed.reason }) } };
  if (!release.asset) return { code: opts.scheduled ? 0 : 1, result: { ...result, action: opts.scheduled ? "skipped" : "failed", error: `release ${release.tag} has no bundle for ${target}` } };
  // Asked again before each step that starts something: it may be stopped while this runs.
  const stopped = async () => opts.service !== false && (await isStopped({ deps, home, env, platform, fs, run, fetchImpl }));
  if (!available) return { code: 0, result: { ...result, action: "up-to-date", version: installed.version, ...(!opts.scheduled && (await stopped()) ? { stopped: true } : {}) } };
  if (autoOff) return { code: 0, result: { ...result, action: "skipped", reason: "autoUpdate is off (config.json); `buzz-host update` installs it" } };
  const lastStatus = await readStatus(paths, { fs });
  if (opts.scheduled && !requested && lastStatus?.failedVersion === latest)
    return { code: 0, result: { ...result, action: "skipped", reason: `${latest} failed to start here before; run \`buzz-host update\` to retry` } };
  if (!release.sums) return { code: 1, result: { ...result, action: "failed", error: `release ${release.tag} has no SHA256SUMS` } };

  if (opts.scheduled && (await stopped()))
    return { code: 0, result: { ...result, action: "skipped", stopped: true, reason: "buzz-host is stopped; it updates again once it is started" } };

  const unlock = await acquireLock(paths, fs);
  let status = { state: "downloading", from: installed.version, to: latest, startedAt: new Date(now()).toISOString(), ...(requested ? { requestedBy: requested.by ?? "app" } : {}) };
  // Writes are chained so a late progress write can't land after the final state.
  let writes = Promise.resolve();
  const setStatus = (patch) => {
    status = { ...status, ...patch };
    const snapshot = status;
    writes = writes.catch(() => {}).then(() => writeJson(fs, paths.status, snapshot));
    return writes;
  };
  const work = path.join(paths.runtime, `.update.${randomBytes(4).toString("hex")}`);
  try {
    await setStatus({});
    const { version, dest } = await fetchBundle({ release, target, latest, paths, work, fs, run, fetchImpl, retry, log, onInstalling: () => setStatus({ state: "installing" }) });
    // The new bundle's doctor, before anything changes: failures the host already has.
    const doctorOn = opts.doctor !== false;
    const baseline = doctorOn ? await runDoctorJson(dest, { run, env }) : null;
    const previous = await fs.readlink(paths.current);
    await swapLink(fs, paths.current, version);
    log(`runtime/current -> ${version} (was ${previous})`);

    // ---- up (restart + health), then doctor; rollback on either failure ----
    await setStatus({ state: "restarting" });
    const upArgs = async () => upArgsFor((await stopped()) ? { ...opts, service: false } : opts);
    let why = null;
    const args = await upArgs();
    try {
      await runUp({ run, env, log, dir: dest, args });
    } catch (error) {
      // Stopped while it was coming up: that isn't the new version's fault.
      if (args.includes("--no-service") || !(await stopped())) {
        why = upError(error);
        log(`buzz-host ${version} did not come up (${why}); rolling back to ${previous}`);
      }
    }
    // Stopped, it can't be checked.
    if (!why && doctorOn && !(await stopped())) {
      const fresh = await doctorGate(dest, baseline, { run, env, log, sleep: deps.sleep ?? defaultSleep, retryMs: deps.doctorRetryMs });
      if (fresh.length) {
        why = `doctor: ${fresh.map((c) => `${c.id}: ${c.message}`).join("; ")}`;
        log(`buzz-host ${version} is up but \`buzz-host doctor\` fails (${why}); rolling back to ${previous}`);
      } else log(`doctor ok${baseline?.fails?.length ? ` (failing before too: ${baseline.fails.map((c) => c.id).join(", ")})` : ""}`);
    }
    if (why) {
      await setStatus({ state: "rolling-back", error: why });
      const rollbackError = await restoreVersion({ fs, run, env, log, paths, previous, upArgs: await upArgs() });
      if (path.resolve(paths.runtime, previous) !== dest) await fs.rm(dest, { recursive: true, force: true });
      // It wasn't restarted for the new version, so this only does something if it restarted by itself meanwhile.
      const gateway = rollbackError ? null : await updateGateway({ opts, deps, env, platform, fs, run, paths, log });
      await setStatus({
        state: rollbackError ? "failed" : "rolled-back",
        failedVersion: version,
        finishedAt: new Date(now()).toISOString(),
        ...(rollbackError ? { rollbackError } : {}),
      });
      return {
        code: 1,
        result: { ...result, action: rollbackError ? "failed" : "rolled-back", version: previous, error: why, ...(rollbackError ? { rollbackError } : {}), ...(gateway ? { gateway } : {}) },
      };
    }

    // ---- prune: keep the new and the previous version ----
    for (const name of await fs.readdir(paths.runtime)) {
      if (name.startsWith(".") || name === "current" || name === version || name === previous) continue;
      const full = path.join(paths.runtime, name);
      if ((await fs.lstat(full)).isDirectory()) await fs.rm(full, { recursive: true, force: true });
    }
    await ensureBinLink(fs, paths);
    let isDown = await stopped();
    log(`buzz-host ${version} is ${isDown ? "installed; it was stopped, so it isn't started" : "running"}`);
    if (isDown && (await endStopFor(dest, { deps, home, env, platform, fs, run, fetchImpl, log }))) isDown = false;

    // ---- the separate iroh gateway unit, when its binary changed ----
    const gateway = await updateGateway({ opts, deps, env, platform, fs, run, paths, log });

    // ---- agents ----
    let agents = [];
    if (opts.agents !== false && opts.service !== false) {
      await setStatus({ state: "restarting-agents" });
      agents = await restartAgents({ opts, deps, home, env, platform, fs, run, fetchImpl, log, setStatus });
    }
    await setStatus({ state: "done", error: undefined, failedVersion: undefined, pendingAgents: undefined, previous, finishedAt: new Date(now()).toISOString() });
    return { code: 0, result: { ...result, action: "updated", version, previous, agents, ...(isDown ? { stopped: true } : {}), ...(gateway ? { gateway } : {}) } };
  } catch (error) {
    await setStatus({ state: "failed", error: describeError(error), finishedAt: new Date(now()).toISOString() }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    await unlock();
  }
}

// ---------- pieces shared by update, --rollback and --migrate-from-git ----------

/** `up` arguments for this update's options. */
export const upArgsFor = (opts) => ["up", "--json", ...(opts.service === false ? ["--no-service"] : []), ...(opts.adapters === false ? ["--no-adapters"] : [])];

/** Run <dir>/bin/buzz-host up …; throws when it fails or prints no JSON. */
export async function runUp({ run, env, log, dir, args }) {
  const { stdout, stderr } = await run(path.join(dir, "bin/buzz-host"), args, { env, timeout: UP_TIMEOUT_MS, maxBuffer: 16 << 20 });
  for (const line of String(stderr).split("\n")) if (line.trim()) log(line);
  return JSON.parse(String(stdout).trim().split("\n").pop());
}

export const upError = (error) => `${String(error.stderr ?? "").trim().split("\n").pop() || error.message}`;

/** Point current back at `previous` and reinstall it (`up --force`). Returns an error string, or null when it worked. */
export async function restoreVersion({ fs, run, env, log, paths, previous, upArgs }) {
  await swapLink(fs, paths.current, previous);
  try {
    await runUp({ run, env, log, dir: path.resolve(paths.runtime, previous), args: [...upArgs, "--force"] });
    return null;
  } catch (e) {
    const rollbackError = upError(e);
    log(`rollback to ${previous} failed too: ${rollbackError}`);
    return rollbackError;
  }
}

/**
 * `buzz-host doctor --json` from bundle `dir`: {ran: true, fails: [{id, message}]}
 * or {ran: false, error} when it didn't run or printed no report (older bundles).
 * doctor exits 1 when a check fails; its report is on stdout either way.
 */
export async function runDoctorJson(dir, { run, env }) {
  let stdout;
  try {
    ({ stdout } = await run(path.join(dir, "bin/buzz-host"), ["doctor", "--json"], { env, timeout: 120_000, maxBuffer: 16 << 20 }));
  } catch (error) {
    stdout = error.stdout;
    if (stdout === undefined || stdout === null) return { ran: false, error: error.message };
  }
  try {
    const report = JSON.parse(String(stdout));
    if (!Array.isArray(report?.checks)) throw new Error("no checks");
    return { ran: true, fails: report.checks.filter((c) => c?.status === "fail").map((c) => ({ id: String(c.id), message: String(c.message ?? "") })) };
  } catch (error) {
    return { ran: false, error: `doctor printed no report (${error.message})` };
  }
}

/**
 * The doctor failures `after` adds to `baseline` (same check id failing before
 * doesn't count). A doctor that couldn't run afterwards is itself a failure;
 * without a baseline every failure counts.
 */
export function newDoctorFailures(baseline, after) {
  if (!after?.ran) return [{ id: "doctor", message: after?.error ?? "did not run" }];
  const before = new Set(baseline?.ran ? baseline.fails.map((c) => c.id) : []);
  return after.fails.filter((c) => !before.has(c.id));
}

/**
 * Doctor after a restart: the failures that are new since `baseline`. A check
 * that is only slow to come up (a listener a moment behind /health) gets one
 * more chance after `retryMs`.
 */
export async function doctorGate(dir, baseline, { run, env, log = () => {}, sleep = defaultSleep, retryMs = 5_000 }) {
  let fresh = newDoctorFailures(baseline, await runDoctorJson(dir, { run, env }));
  if (fresh.length) {
    log(`doctor: ${fresh.map((c) => c.id).join(", ")} failing; checking again in ${Math.round(retryMs / 1000)}s`);
    await sleep(retryMs);
    fresh = newDoctorFailures(baseline, await runDoctorJson(dir, { run, env }));
  }
  return fresh;
}

/** ~/.local/bin/buzz-host -> runtime/current/bin/buzz-host, unless something is there already. */
export async function ensureBinLink(fs, paths, { replace = false } = {}) {
  await fs.mkdir(paths.binDir, { recursive: true });
  const binLink = path.join(paths.binDir, "buzz-host");
  const want = path.join(paths.current, "bin/buzz-host");
  if (await exists(fs, binLink)) {
    if (!replace || (await fs.readlink(binLink).catch(() => null)) === want) return;
    await swapLink(fs, binLink, want);
    return;
  }
  await fs.symlink(want, binLink);
}

/** Was this buzz-host stopped on purpose (`buzz-host down`)? */
export async function isStopped({ deps, home, env, platform, fs, run, fetchImpl }) {
  const host = deps.host ?? createHost({ home, env, platform, fs, run, fetchImpl });
  return stoppedOnPurpose({ home, services: host.services, fs });
}

/**
 * A release from before `down` left a note can't take it away, nor turn starting at
 * login on again (launchd then refuses to start it at all). Installed over a stopped
 * host, it goes by its own rule: down until the next login. Says whether it did that.
 */
async function endStopFor(dir, { deps, home, env, platform, fs, run, fetchImpl, log }) {
  if (await exists(fs, path.join(dir, "server/host-stopped.mjs"))) return false;
  const host = deps.host ?? createHost({ home, env, platform, fs, run, fetchImpl });
  const activated = (await host.agents()).filter((a) => a.activated).map((a) => a.pubkey);
  await startedAgain({ home, services: host.services, activated, fs, log: { error: log } });
  log("this older buzz-host can't stay stopped: it starts again at the next login. `buzz-host up` starts it now");
  return true;
}

/** Restart the iroh gateway unit if its binary changed. What there is to say about it (result.gateway), or null. */
async function updateGateway({ opts, deps, env, platform, fs, run, paths, log }) {
  if (opts.service === false) return null;
  const g = await gatewayAfterInstall({
    platform,
    run,
    fs,
    binPath: path.join(paths.lib, "bin/buzz-host-iroh"),
    procRoot: deps.procRoot,
    restart: opts.restartGateway === true || restartGatewayFromEnv(env),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    log,
  });
  const line = describeGatewayBinary(g);
  if (line && g.state !== "restarted") log(line);
  return g.state === "none" || g.state === "current" ? null : g;
}

/** Restart each activated agent once it is idle (server/agent-restart.mjs). */
export async function restartAgents({ opts, deps, home, env, platform, fs, run, fetchImpl, log, setStatus }) {
  const host = deps.host ?? createHost({ home, env, platform, fs, run, fetchImpl });
  const list = (await host.agents()).filter((a) => a.activated);
  return restartAgentsWhenIdle({
    agents: list,
    services: host.services,
    runDir: host.runDir,
    ...(deps.probe ? { probe: deps.probe } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(opts.agentWaitMs !== undefined ? { maxWaitMs: opts.agentWaitMs } : {}),
    log,
    onProgress: ({ pending }) => setStatus({ pendingAgents: pending.map((a) => a.name) }).catch(() => {}),
  });
}

/**
 * Download `release`'s bundle for `target` and SHA256SUMS into `work`, refuse
 * it unless the checksum matches, check it is that version for this target,
 * and unpack it into runtime/<version>. runtime/current is not touched.
 */
export async function fetchBundle({ release, target, latest, paths, work, fs, run, fetchImpl, retry = (_w, fn) => fn(), log, onInstalling }) {
  await fs.mkdir(work, { recursive: true });
  log(`downloading buzz-host ${latest} (${release.asset.name})`);
  const tarball = path.join(work, release.asset.name);
  await retry("SHA256SUMS download", () => download(fetchImpl, release.sums, path.join(work, "SHA256SUMS"), fs));
  await retry(`${release.asset.name} download`, () => download(fetchImpl, release.asset.url, tarball, fs));
  const sums = await fs.readFile(path.join(work, "SHA256SUMS"), "utf8");
  const want = sums.split("\n").map((l) => l.trim().split(/\s+/)).find(([, f]) => f === release.asset.name || f === `*${release.asset.name}`)?.[0];
  if (!want) throw new Error(`SHA256SUMS lists no ${release.asset.name}`);
  const got = await sha256File(fs, tarball);
  if (got !== want) throw new Error(`checksum mismatch for ${release.asset.name}: expected ${want}, got ${got}`);
  log(`checksum ok (${got})`);

  await onInstalling?.();
  const x = path.join(work, "x");
  await fs.mkdir(x);
  await run("tar", ["-xzf", tarball, "-C", x], { timeout: 300_000 });
  const tops = await fs.readdir(x);
  if (tops.length !== 1) throw new Error("unexpected bundle layout (want one top-level directory)");
  const src = path.join(x, tops[0]);
  const version = await readText(fs, path.join(src, "VERSION"));
  if (!version || !(await exists(fs, path.join(src, "bin/buzz-host")))) throw new Error("not a buzz-host bundle (no VERSION or bin/buzz-host)");
  if (version !== latest) throw new Error(`bundle says version ${version}, release is ${latest}`);
  if (/[/]|^\./.test(version)) throw new Error(`bad bundle version '${version}'`);
  const bundleTarget = await readText(fs, path.join(src, "TARGET"));
  if (bundleTarget !== target) throw new Error(`bundle is for ${bundleTarget}, this machine is ${target}`);
  const dest = path.join(paths.runtime, version);
  const newId = await readText(fs, path.join(src, "BUNDLE_ID"));
  if ((await exists(fs, dest)) && (await readText(fs, path.join(dest, "BUNDLE_ID"))) === newId) log(`${version} is already unpacked`);
  else {
    if (await exists(fs, dest)) await fs.rename(dest, path.join(work, "old"));
    await fs.rename(src, dest);
  }
  return { version, dest, bundleId: newId };
}

/** The version `--rollback` goes back to: the one the last update replaced, else the newest other kept version. */
export async function previousVersion(paths, installed, { fs = nodeFs } = {}) {
  const kept = [];
  for (const name of await fs.readdir(paths.runtime).catch(() => [])) {
    if (name.startsWith(".") || name === "current" || name === installed.version) continue;
    const full = path.join(paths.runtime, name);
    const st = await fs.lstat(full).catch(() => null);
    if (st?.isDirectory() && (await readText(fs, path.join(full, "VERSION"))) === name && (await exists(fs, path.join(full, "bin/buzz-host")))) kept.push(name);
  }
  const status = await readStatus(paths, { fs });
  if (status?.previous && kept.includes(status.previous)) return status.previous;
  kept.sort((a, b) => compareVersions(b, a));
  return kept[0] ?? null;
}

/**
 * `buzz-host update --rollback`: point runtime/current at the previous kept
 * version, reinstall it (`up --force`) and restart agents once idle. The
 * version it leaves is marked failed, so the daily job won't reinstall it
 * (a plain `buzz-host update` still does).
 */
export async function rollback(opts = {}, deps = {}) {
  const { home = os.homedir(), env = process.env, platform = process.platform, fs = nodeFs, run = defaultRun, fetchImpl = fetch, log = (line) => process.stderr.write(`${line}\n`), now = Date.now } = deps;
  const paths = deps.paths ?? updatePaths(home, env);
  const installed = await installedState(paths, { fs });
  const base = { action: "failed", installed: installed.version };
  // A host converted with --migrate-from-git goes back to git with the backup's restore.sh.
  const backup = await readText(fs, path.join(paths.state, "migrated-from-git"));
  const gitHint = backup ? `; to go back to the git deploy run: sh ${path.join(backup, "restore.sh")}` : "";
  if (!installed.managed) return { code: 1, result: { ...base, error: `can't roll back this host: ${installed.reason}` } };
  const previous = await previousVersion(paths, installed, { fs });
  if (!previous) return { code: 1, result: { ...base, error: `no previous version is kept in ${paths.runtime}${gitHint}` } };
  const unlock = await acquireLock(paths, fs);
  const from = installed.version;
  const stopped = async () => opts.service !== false && (await isStopped({ deps, home, env, platform, fs, run, fetchImpl }));
  const upArgs = async () => upArgsFor((await stopped()) ? { ...opts, service: false } : opts);
  const setStatus = (patch) => readStatus(paths, { fs }).then((s) => writeJson(fs, paths.status, { ...(s ?? {}), ...patch }));
  try {
    await writeJson(fs, paths.status, { state: "rolling-back", from, to: previous, startedAt: new Date(now()).toISOString(), requestedBy: "rollback" });
    log(`rolling back buzz-host ${from} -> ${previous}`);
    const error = await restoreVersion({ fs, run, env, log, paths, previous, upArgs: await upArgs() });
    if (error) {
      // The old version didn't come up: go forward again.
      log(`putting ${from} back`);
      const againError = await restoreVersion({ fs, run, env, log, paths, previous: from, upArgs: await upArgs() });
      await setStatus({ state: "failed", error: `rollback to ${previous} failed: ${error}`, ...(againError ? { rollbackError: againError } : {}), finishedAt: new Date(now()).toISOString() });
      return { code: 1, result: { ...base, version: againError ? previous : from, error: `${previous} did not come up (${error}); ${againError ? `and ${from} failed too: ${againError}` : `kept ${from}`}` } };
    }
    let isDown = await stopped();
    if (isDown && (await endStopFor(path.resolve(paths.runtime, previous), { deps, home, env, platform, fs, run, fetchImpl, log }))) isDown = false;
    const gateway = await updateGateway({ opts, deps, env, platform, fs, run, paths, log });
    let agents = [];
    if (opts.agents !== false && opts.service !== false) agents = await restartAgents({ opts, deps, home, env, platform, fs, run, fetchImpl, log, setStatus });
    await setStatus({ state: "rolled-back", error: undefined, failedVersion: from, previous: from, pendingAgents: undefined, finishedAt: new Date(now()).toISOString() });
    return { code: 0, result: { action: "rolled-back", requested: true, installed: previous, version: previous, previous: from, agents, ...(isDown ? { stopped: true } : {}), ...(gateway ? { gateway } : {}) } };
  } finally {
    await unlock();
  }
}

/**
 * `--enable-auto` / `--disable-auto`: save autoUpdate in config.json and, on a
 * release install, (re)write the updater timer the way `up` does. buzz-host
 * itself doesn't restart.
 */
export async function setAutoUpdate(on, opts = {}, deps = {}) {
  const { home = os.homedir(), env = process.env, platform = process.platform, uid = process.getuid?.(), fs = nodeFs, run = defaultRun, log = (line) => process.stderr.write(`${line}\n`) } = deps;
  const paths = deps.paths ?? updatePaths(home, env);
  const text = await readText(fs, paths.config);
  if (text === null) return { code: 1, result: { action: "failed", error: `${paths.config} is missing: install buzz-host first` } };
  const config = JSON.parse(text);
  const was = config.autoUpdate !== false;
  if (on) delete config.autoUpdate;
  else config.autoUpdate = false;
  if (was !== on) {
    await writeJson(fs, paths.config, config);
    log(`set autoUpdate ${on} in ${paths.config}`);
  }
  const installed = await installedState(paths, { fs });
  let timer = "not installed";
  if (installed.managed) {
    const root = await fs.realpath(paths.current);
    const r = await ensureUpdater({ root, bundle: { bundleId: installed.bundleId }, platform, home, env, uid, fs, run, config, service: opts.service, log });
    timer = r.state;
  }
  return {
    code: 0,
    result: {
      action: on ? "auto-on" : "auto-off",
      autoUpdate: on,
      timer,
      ...(installed.managed ? {} : { reason: `no daily timer here: ${installed.reason}` }),
    },
  };
}

export function formatUpdate(result) {
  const lines = [];
  switch (result.action) {
    case "check":
      lines.push(`installed: ${result.installed ?? "none"}`, `latest:    ${result.latest ?? "none"} (${result.channel})`);
      lines.push(result.available ? "An update is available: run `buzz-host update`." : "Up to date.");
      if (result.managed === false) lines.push(`Note: \`update\` can't install it here: ${result.reason}`);
      break;
    case "up-to-date":
      lines.push(`buzz-host ${result.installed} is up to date${result.reason ? ` (${result.reason})` : ""}.`);
      break;
    case "skipped":
      lines.push(`skipped: ${result.reason ?? result.error}`);
      break;
    case "updated":
      lines.push(`updated buzz-host ${result.previous} -> ${result.version}`);
      for (const a of result.agents ?? []) lines.push(`  agent ${a.name}: ${a.result}`);
      break;
    case "rolled-back":
      if (result.requested) {
        lines.push(`rolled back buzz-host ${result.previous} -> ${result.version}`);
        lines.push(`The daily update skips ${result.previous} now; \`buzz-host update\` installs it again.`);
        for (const a of result.agents ?? []) lines.push(`  agent ${a.name}: ${a.result}`);
      } else lines.push(`update to ${result.latest} failed (${result.error}); rolled back to ${result.version}`);
      break;
    case "auto-on":
    case "auto-off":
      lines.push(`daily updates: ${result.autoUpdate ? "on" : "off"}${result.timer === "on" || result.timer === "off" ? "" : ` (${result.reason ?? `timer ${result.timer}`})`}`);
      if (!result.autoUpdate) lines.push("`buzz-host update` and the app's Update button still install updates.");
      break;
    case "migrated":
      lines.push(`migrated this host from the git deploy to release ${result.version}`);
      lines.push(`daily updates: ${result.autoUpdate ? "on" : "off"}`);
      lines.push(`backup of the git install: ${result.backup}`);
      lines.push(`to undo: sh ${result.backup}/restore.sh  (README "Migrating from a git checkout")`);
      for (const a of result.agents ?? []) lines.push(`  agent ${a.name}: ${a.result}`);
      break;
    case "migrate-plan":
      lines.push("--migrate-from-git --check: nothing changed. It would:");
      for (const step of result.steps) lines.push(`  - ${step}`);
      break;
    default:
      lines.push(`update failed: ${result.error}`);
  }
  const gateway = describeGatewayBinary(result.gateway);
  if (gateway) lines.push(gateway);
  if (result.stopped && result.action !== "skipped") lines.push("buzz-host is stopped and stays stopped. Start it with `buzz-host up`.");
  return `${lines.join("\n")}\n`;
}

export async function runUpdate(argv, deps = {}) {
  const opts = parseUpdateArgs(argv);
  const out = deps.out ?? ((text) => process.stdout.write(text));
  if (opts.help) {
    out(`${UPDATE_USAGE}\n`);
    return 0;
  }
  let outcome;
  try {
    if (opts.action === "rollback") outcome = await rollback(opts, deps);
    else if (opts.action === "enable-auto" || opts.action === "disable-auto") outcome = await setAutoUpdate(opts.action === "enable-auto", opts, deps);
    else if (opts.action === "migrate") outcome = await (await import("./migrate.mjs")).migrateFromGit(opts, deps);
    else outcome = await update(opts, deps);
  } catch (error) {
    outcome = { code: 1, result: { action: "failed", error: describeError(error) } };
  }
  out(opts.json ? `${JSON.stringify(outcome.result)}\n` : formatUpdate(outcome.result));
  return outcome.code;
}
