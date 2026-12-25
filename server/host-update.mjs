// Release updates for bundle installs (install.sh + `buzz-host up`): where the
// installed runtime and the updater's state live, which GitHub release is the
// latest, and the summary `hello` / `host.update.status` report to the app.
// Shared by the CLI (`buzz-host update`, cli/update.mjs) and buzz-host.mjs.
//
// Layout (install.sh):
//   ~/.local/share/buzz-host/runtime/<version>/   one unpacked bundle each
//   ~/.local/share/buzz-host/runtime/current      -> <version> (what runs)
//   ~/.local/share/buzz-host/update/              this module's state:
//     check.json    last release check {checkedAt, channel, current, latest}
//     status.json   last/ongoing update {state, from, to, startedAt, …}
//     request.json  an update asked for from the app (the updater job consumes it)
//     lock          {pid} while an update runs
//
// Hosts deployed from a git checkout (deploy.sh / auto-deploy.sh: omarchy, m1)
// are never updated from releases: deploy.sh leaves <lib>/.git-deploy there,
// and they have no runtime/current whose BUNDLE_ID matches <lib>/.bundle-id.

import nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { replaceFile } from "./atomic-write.mjs";

export const DEFAULT_REPO = "ytheesh96/buzz-host";
export const DEFAULT_API = "https://api.github.com";
export const CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const TARGETS = new Set(["linux-x64", "linux-arm64", "darwin-arm64"]);
/** status.json states while an update is running. */
export const ACTIVE_STATES = new Set(["checking", "downloading", "installing", "restarting", "rolling-back", "restarting-agents", "migrating"]);
export const UPDATE_UNIT = "buzz-host-update.service";
export const UPDATE_TIMER = "buzz-host-update.timer";
export const UPDATE_LABEL = "com.buzz-host.update";

/** Every path the updater touches for `home` (env overrides as in install.sh). */
export function updatePaths(home = os.homedir(), env = process.env) {
  const share = path.join(home, ".local/share/buzz-host");
  const runtime = env.BUZZ_HOST_RUNTIME_DIR || path.join(share, "runtime");
  const state = path.join(share, "update");
  const lib = path.join(home, ".local/lib/buzz-host");
  return {
    runtime,
    current: path.join(runtime, "current"),
    binDir: env.BUZZ_HOST_BIN_DIR || path.join(home, ".local/bin"),
    lib,
    stamp: path.join(lib, ".bundle-id"),
    gitDeploy: path.join(lib, ".git-deploy"),
    deployTimer: path.join(home, ".config/systemd/user/buzz-host-deploy.timer"),
    state,
    check: path.join(state, "check.json"),
    status: path.join(state, "status.json"),
    request: path.join(state, "request.json"),
    lock: path.join(state, "lock"),
    config: env.BUZZ_HOST_CONFIG || path.join(home, ".config/buzz-host/config.json"),
  };
}

/** This machine's bundle target (install.sh's names), or null when there is no bundle for it. */
export function hostTarget(platform = process.platform, arch = process.arch) {
  const os_ = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  const target = os_ && cpu ? `${os_}-${cpu}` : null;
  return TARGETS.has(target) ? target : null;
}

// ---------- versions ----------

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** {major, minor, patch, pre[]} for a semver (optionally v-prefixed), else null. */
export function parseVersion(text) {
  const m = SEMVER.exec(String(text ?? "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

/** Semver precedence: <0, 0, >0. Unparseable versions sort below every real one. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] - y[k];
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

// ---------- installed state ----------

async function readText(fs, file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

async function readJson(fs, file) {
  const text = await readText(fs, file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function writeJson(fs, file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await replaceFile(file, `${JSON.stringify(value, null, 2)}\n`, { fs });
}

/**
 * What is installed and whether releases may update it:
 * {managed, reason?, version, bundleId, target, dir, previous}.
 * `managed` is false on a git-deployed host or without an install.sh runtime.
 */
export async function installedState(paths, { fs = nodeFs } = {}) {
  const link = await fs.readlink(paths.current).catch(() => null);
  const dir = link ? path.resolve(paths.runtime, link) : null;
  const version = dir ? await readText(fs, path.join(dir, "VERSION")) : null;
  const bundleId = dir ? await readText(fs, path.join(dir, "BUNDLE_ID")) : null;
  const target = dir ? await readText(fs, path.join(dir, "TARGET")) : null;
  const base = { version: version || null, bundleId: bundleId || null, target: target || null, dir };
  if (await readText(fs, paths.gitDeploy))
    return { ...base, managed: false, reason: "deployed from a git checkout (deploy.sh); update it with git instead" };
  if (await fs.stat(paths.deployTimer).then(() => true, () => false))
    return { ...base, managed: false, reason: "auto-deploy from git is installed on this host (buzz-host-deploy.timer)" };
  if (!dir || !version) return { ...base, managed: false, reason: `no release install at ${paths.current} (install with install.sh)` };
  const stamp = await readText(fs, paths.stamp);
  if (!stamp) return { ...base, managed: false, reason: "this bundle is unpacked but not installed yet: run `buzz-host up`" };
  if (stamp !== bundleId)
    return { ...base, managed: false, reason: `the installed files (${stamp}) are not runtime/current's bundle (${bundleId}); run \`buzz-host up\`` };
  return { ...base, managed: true };
}

// ---------- releases ----------

function apiHeaders(api, env) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "buzz-host-updater" };
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (token && api === DEFAULT_API) headers.authorization = `Bearer ${token}`;
  return headers;
}

/**
 * The newest published release for `channel` ("stable": no prereleases;
 * "prerelease": either), with this target's bundle and SHA256SUMS URLs:
 * {tag, version, prerelease, publishedAt, htmlUrl, asset: {name, url}|null, sums: url|null}.
 * null when there is none. `tag` pins one release instead.
 */
export async function latestRelease({
  repo = DEFAULT_REPO,
  api,
  channel = "stable",
  tag,
  target,
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 30_000,
} = {}) {
  const base = (api || env.BUZZ_HOST_RELEASE_API || DEFAULT_API).replace(/\/+$/, "");
  const url = tag
    ? `${base}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `${base}/repos/${repo}/releases?per_page=30`;
  const res = await fetchImpl(url, { headers: apiHeaders(base, env), signal: AbortSignal.timeout(timeoutMs) });
  if (tag && res.status === 404) throw new Error(`release ${tag} of ${repo} not found`);
  if (!res.ok) throw new Error(`could not list releases of ${repo}: HTTP ${res.status}`);
  const body = await res.json();
  const list = (tag ? [body] : Array.isArray(body) ? body : []).filter(
    (r) => r && !r.draft && parseVersion(r.tag_name) && (tag || channel === "prerelease" || !r.prerelease),
  );
  list.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  const r = list[0];
  if (!r) return null;
  const assets = Array.isArray(r.assets) ? r.assets : [];
  const name = target ? `buzz-host-${target}.tar.gz` : null;
  const asset = name ? assets.find((a) => a?.name === name) : null;
  const sums = assets.find((a) => a?.name === "SHA256SUMS");
  return {
    tag: r.tag_name,
    version: String(r.tag_name).replace(/^v/, ""),
    prerelease: r.prerelease === true,
    publishedAt: r.published_at ?? null,
    htmlUrl: r.html_url ?? null,
    asset: asset ? { name, url: asset.browser_download_url } : null,
    sums: sums?.browser_download_url ?? null,
  };
}

/** Look up the latest release and save it as check.json. Returns the saved record. */
export async function refreshCheck(paths, { fs = nodeFs, channel = "stable", current, now = Date.now, ...opts } = {}) {
  const latest = await latestRelease({ channel, ...opts });
  const record = {
    checkedAt: new Date(now()).toISOString(),
    channel,
    current: current ?? null,
    latest: latest ? { version: latest.version, tag: latest.tag, prerelease: latest.prerelease, publishedAt: latest.publishedAt, url: latest.htmlUrl, hasBundle: Boolean(latest.asset) } : null,
  };
  await writeJson(fs, paths.check, record);
  return record;
}

export const readCheck = (paths, { fs = nodeFs } = {}) => readJson(fs, paths.check);
export const readStatus = (paths, { fs = nodeFs } = {}) => readJson(fs, paths.status);

/** Is the process that holds the update lock still running? */
export async function lockHolder(paths, { fs = nodeFs, alive = pidAlive } = {}) {
  const lock = await readJson(fs, paths.lock);
  const pid = Number(lock?.pid);
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * The update summary the app shows (hello.update / host.update.status):
 * {managed, reason?, installed, latest, available, channel, checkedAt,
 *  inProgress, state, autoUpdate, lastError?, failedVersion?}.
 */
export async function updateSummary(paths, { fs = nodeFs, config = {}, alive = pidAlive } = {}) {
  const [installed, check, status, holder] = await Promise.all([
    installedState(paths, { fs }),
    readCheck(paths, { fs }),
    readStatus(paths, { fs }),
    lockHolder(paths, { fs, alive }),
  ]);
  const latest = check?.latest?.version ?? null;
  const inProgress = Boolean(holder) && ACTIVE_STATES.has(status?.state);
  const summary = {
    managed: installed.managed,
    ...(installed.reason ? { reason: installed.reason } : {}),
    installed: installed.version,
    latest,
    available: Boolean(installed.managed && latest && installed.version && compareVersions(latest, installed.version) > 0 && check.latest.hasBundle !== false),
    channel: config.updateChannel === "prerelease" ? "prerelease" : "stable",
    checkedAt: check?.checkedAt ?? null,
    inProgress,
    state: status?.state && (inProgress || !ACTIVE_STATES.has(status.state)) ? status.state : "idle",
    autoUpdate: config.autoUpdate !== false,
  };
  if (status?.error) summary.lastError = status.error;
  if (status?.failedVersion) summary.failedVersion = status.failedVersion;
  if (status?.finishedAt) summary.lastFinishedAt = status.finishedAt;
  return summary;
}

/** True when check.json is missing or older than `maxAgeMs`. */
export function checkIsStale(check, { now = Date.now, maxAgeMs = CHECK_MAX_AGE_MS } = {}) {
  const at = Date.parse(check?.checkedAt ?? "");
  return !Number.isFinite(at) || now() - at >= maxAgeMs;
}

/** How long an answer still counts as "just now" when a person asks again. */
const FOUND_JUST_NOW_MS = 10_000;

/**
 * buzz-host's side (hello.update, host.update.status, host.update.start).
 * `summary(config)` never waits on the network: a stale check (older than a
 * day) starts a background refresh whose result the next call sees. `start`
 * asks the updater job to install the latest release; it runs outside
 * buzz-host's own unit because it restarts buzz-host.
 */
export function createUpdateService({
  paths = updatePaths(),
  run,
  platform = process.platform,
  uid = process.getuid?.(),
  fs = nodeFs,
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  log = console.log,
  alive = pidAlive,
} = {}) {
  let refreshing = null;
  let lastAttempt = 0;
  let lastFound = 0;
  const channelOf = (config) => (config?.updateChannel === "prerelease" ? "prerelease" : "stable");

  async function refresh(config, { force = false } = {}) {
    if (refreshing) return refreshing;
    // A failing check (offline, rate-limited) is retried at most hourly unless forced.
    if (!force && now() - lastAttempt < 60 * 60 * 1000) return null;
    // Asked for by a person: look now. Only an answer from seconds ago is still good.
    if (force && now() - lastFound < FOUND_JUST_NOW_MS) return readCheck(paths, { fs });
    lastAttempt = now();
    refreshing = (async () => {
      const installed = await installedState(paths, { fs });
      const target = installed.target || hostTarget(platform);
      const record = await refreshCheck(paths, { fs, env, fetchImpl, now, channel: channelOf(config), current: installed.version, target });
      lastFound = now();
      return record;
    })()
      .catch((error) => {
        log(`update check failed: ${error.message}`);
        return null;
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }

  async function summary(config = {}, { refresh: wantRefresh = false } = {}) {
    const found = wantRefresh && (await refresh(config, { force: true }));
    const s = await updateSummary(paths, { fs, config, alive });
    // A failed look leaves the older answer in place, so say which one this is.
    if (wantRefresh) s.looked = Boolean(found);
    const check = await readCheck(paths, { fs });
    if (!wantRefresh && s.managed && !s.inProgress && (checkIsStale(check, { now }) || check?.channel !== s.channel)) void refresh(config);
    return s;
  }

  async function start(config = {}, { by = "app" } = {}) {
    const s = await updateSummary(paths, { fs, config, alive });
    if (!s.managed) throw new Error(`This machine can't update itself: ${s.reason}`);
    if (s.inProgress) throw new Error("An update is already running");
    await writeJson(fs, paths.request, { by, at: new Date(now()).toISOString() });
    try {
      if (platform === "darwin") await run("launchctl", ["kickstart", `gui/${uid}/${UPDATE_LABEL}`], { timeout: 30_000 });
      else await run("systemctl", ["--user", "start", "--no-block", UPDATE_UNIT], { timeout: 30_000 });
    } catch (error) {
      await fs.rm(paths.request, { force: true });
      const why = `${error.stderr ?? ""}${error.message ?? ""}`;
      if (/not (be )?found|could not find|no such/i.test(why))
        throw new Error("The updater isn't installed here: run `buzz-host up` once on this machine");
      throw new Error(`Could not start the updater: ${why.trim().split("\n")[0]}`);
    }
    log(`update requested by ${by}`);
    return { started: true, from: s.installed, latest: s.latest };
  }

  return { summary, refresh, start };
}
