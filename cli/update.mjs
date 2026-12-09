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
//   5. Restart each running agent when it has no turn in progress
//      (server/agent-restart.mjs), so it runs the new runner code.
//   6. Keep the new and the previous version in runtime/, drop older ones.
//
// `--json` prints one object on stdout (README "buzz-host update --json").
// `--scheduled` is what buzz-host-update.timer / com.buzz-host.update runs: it
// skips git-deployed hosts silently, honours `autoUpdate: false` (then it only
// refreshes the cached check) unless the app asked for an update
// (update/request.json), and doesn't retry a version that already failed.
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
import { createHost, UsageError } from "./host.mjs";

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
  --no-adapters        Passed to \`up\`: don't npm-install missing ACP adapters
  --scheduled          Run as the daily updater job (see README "Updates")
  -h, --help`;

export function parseUpdateArgs(argv) {
  const opts = { check: false, json: false, agents: true, service: true, adapters: true, scheduled: false };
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

async function exists(fs, file) {
  return fs.lstat(file).then(() => true, () => false);
}

async function readText(fs, file) {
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
async function swapLink(fs, link, target) {
  const tmp = `${path.dirname(link)}/.${path.basename(link)}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.symlink(target, tmp);
  await fs.rename(tmp, link);
}

/** Take the update lock, or say who holds it. */
async function acquireLock(paths, fs) {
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
  if (!available) return { code: 0, result: { ...result, action: "up-to-date", version: installed.version } };
  if (autoOff) return { code: 0, result: { ...result, action: "skipped", reason: "autoUpdate is off (config.json); `buzz-host update` installs it" } };
  const lastStatus = await readStatus(paths, { fs });
  if (opts.scheduled && !requested && lastStatus?.failedVersion === latest)
    return { code: 0, result: { ...result, action: "skipped", reason: `${latest} failed to start here before; run \`buzz-host update\` to retry` } };
  if (!release.sums) return { code: 1, result: { ...result, action: "failed", error: `release ${release.tag} has no SHA256SUMS` } };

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
    // ---- download + verify ----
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

    // ---- unpack into runtime/<version> ----
    await setStatus({ state: "installing" });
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
    const previous = await fs.readlink(paths.current);
    await swapLink(fs, paths.current, version);
    log(`runtime/current -> ${version} (was ${previous})`);

    // ---- up (restart + health), rollback on failure ----
    await setStatus({ state: "restarting" });
    const upArgs = ["up", "--json", ...(opts.service === false ? ["--no-service"] : []), ...(opts.adapters === false ? ["--no-adapters"] : [])];
    const runUp = (dir, extra = []) =>
      run(path.join(dir, "bin/buzz-host"), [...upArgs, ...extra], { env, timeout: UP_TIMEOUT_MS, maxBuffer: 16 << 20 });
    try {
      const { stdout, stderr } = await runUp(dest);
      for (const line of String(stderr).split("\n")) if (line.trim()) log(line);
      JSON.parse(String(stdout).trim().split("\n").pop());
    } catch (error) {
      const why = `${String(error.stderr ?? "").trim().split("\n").pop() || error.message}`;
      log(`buzz-host ${version} did not come up (${why}); rolling back to ${previous}`);
      await setStatus({ state: "rolling-back", error: why });
      await swapLink(fs, paths.current, previous);
      let rollbackError = null;
      try {
        await runUp(path.resolve(paths.runtime, previous), ["--force"]);
      } catch (e) {
        rollbackError = String(e.stderr ?? "").trim().split("\n").pop() || e.message;
        log(`rollback to ${previous} failed too: ${rollbackError}`);
      }
      if (path.resolve(paths.runtime, previous) !== dest) await fs.rm(dest, { recursive: true, force: true });
      await setStatus({
        state: rollbackError ? "failed" : "rolled-back",
        failedVersion: version,
        finishedAt: new Date(now()).toISOString(),
        ...(rollbackError ? { rollbackError } : {}),
      });
      return {
        code: 1,
        result: { ...result, action: rollbackError ? "failed" : "rolled-back", version: previous, error: why, ...(rollbackError ? { rollbackError } : {}) },
      };
    }

    // ---- prune: keep the new and the previous version ----
    for (const name of await fs.readdir(paths.runtime)) {
      if (name.startsWith(".") || name === "current" || name === version || name === previous) continue;
      const full = path.join(paths.runtime, name);
      if ((await fs.lstat(full)).isDirectory()) await fs.rm(full, { recursive: true, force: true });
    }
    await fs.mkdir(paths.binDir, { recursive: true });
    const binLink = path.join(paths.binDir, "buzz-host");
    if (!(await exists(fs, binLink))) await fs.symlink(path.join(paths.current, "bin/buzz-host"), binLink);
    log(`buzz-host ${version} is running`);

    // ---- agents ----
    let agents = [];
    if (opts.agents !== false && opts.service !== false) {
      await setStatus({ state: "restarting-agents" });
      const host = deps.host ?? createHost({ home, env, platform, fs, run, fetchImpl });
      const list = (await host.agents()).filter((a) => a.activated);
      agents = await restartAgentsWhenIdle({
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
    await setStatus({ state: "done", error: undefined, failedVersion: undefined, pendingAgents: undefined, finishedAt: new Date(now()).toISOString() });
    return { code: 0, result: { ...result, action: "updated", version, previous, agents } };
  } catch (error) {
    await setStatus({ state: "failed", error: describeError(error), finishedAt: new Date(now()).toISOString() }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    await unlock();
  }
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
      lines.push(`update to ${result.latest} failed (${result.error}); rolled back to ${result.version}`);
      break;
    default:
      lines.push(`update failed: ${result.error}`);
  }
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
    outcome = await update(opts, deps);
  } catch (error) {
    outcome = { code: 1, result: { action: "failed", error: describeError(error) } };
  }
  out(opts.json ? `${JSON.stringify(outcome.result)}\n` : formatUpdate(outcome.result));
  return outcome.code;
}
