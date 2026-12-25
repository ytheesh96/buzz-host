// Release lookup, version order, install state and the server's update service.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkIsStale,
  compareVersions,
  createUpdateService,
  installedState,
  latestRelease,
  updatePaths,
  updateSummary,
  writeJson,
} from "./host-update.mjs";

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-hu-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A runtime/<version> + current + lib stamp, as install.sh + up leave them. */
async function install(home, version, { stamp = true, id = `${version} linux-x64 abc` } = {}) {
  const paths = updatePaths(home, {});
  const dir = path.join(paths.runtime, version);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "VERSION"), `${version}\n`);
  await fs.writeFile(path.join(dir, "BUNDLE_ID"), `${id}\n`);
  await fs.writeFile(path.join(dir, "TARGET"), "linux-x64\n");
  await fs.rm(paths.current, { force: true });
  await fs.symlink(version, paths.current);
  await fs.mkdir(paths.lib, { recursive: true });
  if (stamp) await fs.writeFile(paths.stamp, `${id}\n`);
  return paths;
}

const rel = (tag, extra = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: tag.includes("-"),
  published_at: "2026-12-01T00:00:00Z",
  html_url: `https://example.test/releases/${tag}`,
  assets: [
    { name: "buzz-host-linux-x64.tar.gz", browser_download_url: `https://dl.test/${tag}/linux-x64` },
    { name: "SHA256SUMS", browser_download_url: `https://dl.test/${tag}/sums` },
  ],
  ...extra,
});

function fakeFetch(routes, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, init });
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}

test("compareVersions: semver order, prereleases below releases, garbage lowest", () => {
  const sorted = ["0.1.0", "v0.2.0-rc.1", "0.0.0-dev.12", "0.2.0", "0.2.0-rc.2", "0.10.0", "0.2.0-beta", "nonsense", "0.0.0-dev.9"].sort(compareVersions);
  assert.deepEqual(sorted, ["nonsense", "0.0.0-dev.9", "0.0.0-dev.12", "0.1.0", "0.2.0-beta", "v0.2.0-rc.1", "0.2.0-rc.2", "0.2.0", "0.10.0"]);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
});

test("latestRelease: newest stable by default, prereleases opt-in, drafts never, this target's asset", async () => {
  const api = "https://api.test";
  const list = [rel("v0.3.0-rc.1"), rel("v0.2.0"), rel("v0.4.0", { draft: true }), rel("v0.1.0"), rel("not-a-version")];
  const calls = [];
  const fetchImpl = fakeFetch({ [`${api}/repos/o/r/releases?per_page=30`]: list }, calls);
  const stable = await latestRelease({ api, repo: "o/r", target: "linux-x64", fetchImpl, env: {} });
  assert.equal(stable.version, "0.2.0");
  assert.equal(stable.asset.url, "https://dl.test/v0.2.0/linux-x64");
  assert.equal(stable.sums, "https://dl.test/v0.2.0/sums");
  assert.equal(calls[0].init.headers["user-agent"], "buzz-host-updater");
  const pre = await latestRelease({ api, repo: "o/r", target: "linux-x64", channel: "prerelease", fetchImpl, env: {} });
  assert.equal(pre.version, "0.3.0-rc.1");
  const noAsset = await latestRelease({ api, repo: "o/r", target: "darwin-arm64", fetchImpl, env: {} });
  assert.equal(noAsset.asset, null);
  const none = await latestRelease({ api: "https://api.test", repo: "o/r", fetchImpl: fakeFetch({ [`${api}/repos/o/r/releases?per_page=30`]: [] }), env: {} });
  assert.equal(none, null);
  // A pinned tag, and BUZZ_HOST_RELEASE_API as the API base.
  const pinned = await latestRelease({ repo: "o/r", tag: "v0.1.0", target: "linux-x64", fetchImpl: fakeFetch({ "http://local/repos/o/r/releases/tags/v0.1.0": rel("v0.1.0") }), env: { BUZZ_HOST_RELEASE_API: "http://local/" } });
  assert.equal(pinned.version, "0.1.0");
  await assert.rejects(latestRelease({ api, repo: "o/r", tag: "v9.9.9", fetchImpl, env: {} }), /not found/);
  await assert.rejects(latestRelease({ api, repo: "x/y", fetchImpl, env: {} }), /HTTP 404/);
});

test("latestRelease sends GH_TOKEN only to api.github.com", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.headers);
    return { ok: true, status: 200, json: async () => [] };
  };
  await latestRelease({ repo: "o/r", fetchImpl, env: { GH_TOKEN: "secret" } });
  await latestRelease({ repo: "o/r", fetchImpl, env: { GH_TOKEN: "secret", BUZZ_HOST_RELEASE_API: "http://evil.test" } });
  assert.equal(calls[0].authorization, "Bearer secret");
  assert.equal(calls[1].authorization, undefined);
});

test("installedState: managed only for an installed release bundle, never a git deploy", async (t) => {
  const home = await tmp(t);
  const paths = updatePaths(home, {});
  assert.match((await installedState(paths)).reason, /no release install/);
  await install(home, "0.1.0", { stamp: false });
  assert.match((await installedState(paths)).reason, /not installed yet/);
  await fs.writeFile(paths.stamp, "something else\n");
  assert.match((await installedState(paths)).reason, /not runtime\/current's bundle/);
  await install(home, "0.1.0");
  const s = await installedState(paths);
  assert.equal(s.managed, true);
  assert.equal(s.version, "0.1.0");
  assert.equal(s.target, "linux-x64");
  await fs.writeFile(paths.gitDeploy, "git abc\n");
  assert.match((await installedState(paths)).reason, /git checkout/);
  await fs.rm(paths.gitDeploy);
  await fs.mkdir(path.dirname(paths.deployTimer), { recursive: true });
  await fs.writeFile(paths.deployTimer, "[Timer]\n");
  assert.match((await installedState(paths)).reason, /auto-deploy/);
});

test("updateSummary: available, in progress only while the lock holder lives", async (t) => {
  const home = await tmp(t);
  const paths = await install(home, "0.1.0");
  let s = await updateSummary(paths, { config: {} });
  assert.deepEqual(
    { managed: s.managed, installed: s.installed, latest: s.latest, available: s.available, inProgress: s.inProgress, state: s.state, autoUpdate: s.autoUpdate, channel: s.channel },
    { managed: true, installed: "0.1.0", latest: null, available: false, inProgress: false, state: "idle", autoUpdate: true, channel: "stable" },
  );
  await writeJson(fs, paths.check, { checkedAt: new Date().toISOString(), channel: "stable", latest: { version: "0.2.0", hasBundle: true } });
  await writeJson(fs, paths.status, { state: "restarting-agents", from: "0.1.0", to: "0.2.0" });
  await writeJson(fs, paths.lock, { pid: 4242 });
  s = await updateSummary(paths, { config: { autoUpdate: false }, alive: (pid) => pid === 4242 });
  assert.equal(s.available, true);
  assert.equal(s.latest, "0.2.0");
  assert.equal(s.inProgress, true);
  assert.equal(s.state, "restarting-agents");
  assert.equal(s.autoUpdate, false);
  // The updater died mid-way: not in progress, state idle.
  s = await updateSummary(paths, { config: {}, alive: () => false });
  assert.equal(s.inProgress, false);
  assert.equal(s.state, "idle");
  await writeJson(fs, paths.status, { state: "rolled-back", failedVersion: "0.2.0", error: "health" });
  s = await updateSummary(paths, { config: {}, alive: () => false });
  assert.equal(s.state, "rolled-back");
  assert.equal(s.failedVersion, "0.2.0");
  assert.equal(s.lastError, "health");
});

test("checkIsStale: missing or a day old", () => {
  const now = () => Date.parse("2026-12-05T12:00:00Z");
  assert.equal(checkIsStale(null, { now }), true);
  assert.equal(checkIsStale({ checkedAt: "2026-12-05T00:00:00Z" }, { now }), false);
  assert.equal(checkIsStale({ checkedAt: "2026-12-04T11:00:00Z" }, { now }), true);
});

test("update service: summary refreshes a stale check in the background; start runs the updater job", async (t) => {
  const home = await tmp(t);
  const paths = await install(home, "0.1.0");
  const runs = [];
  const run = async (cmd, args) => {
    runs.push([cmd, ...args]);
    return { stdout: "", stderr: "" };
  };
  const fetchImpl = fakeFetch({ "https://api.github.com/repos/ytheesh96/buzz-host/releases?per_page=30": [rel("v0.2.0")] });
  const svc = createUpdateService({ paths, run, platform: "linux", uid: 1000, fetchImpl, env: {}, log: () => {} });
  const first = await svc.summary({});
  assert.equal(first.latest, null);
  let second;
  for (const end = Date.now() + 5_000; !(second = await svc.summary({})).latest && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  assert.equal(second.latest, "0.2.0");
  assert.equal(second.available, true);

  assert.deepEqual(await svc.start({}, { by: "me" }), { started: true, from: "0.1.0", latest: "0.2.0" });
  assert.deepEqual(runs.at(-1), ["systemctl", "--user", "start", "--no-block", "buzz-host-update.service"]);
  assert.equal(JSON.parse(await fs.readFile(paths.request, "utf8")).by, "me");

  const mac = createUpdateService({ paths, run, platform: "darwin", uid: 501, fetchImpl, env: {}, log: () => {} });
  await mac.start({});
  assert.deepEqual(runs.at(-1), ["launchctl", "kickstart", "gui/501/com.buzz-host.update"]);

  // Running already: refused.
  await writeJson(fs, paths.status, { state: "downloading" });
  await writeJson(fs, paths.lock, { pid: process.pid });
  await assert.rejects(svc.start({}), /already running/);
  await fs.rm(paths.lock);

  // The unit isn't installed: say how to fix it; the request is withdrawn.
  await fs.rm(paths.request, { force: true });
  const missing = createUpdateService({
    paths,
    platform: "linux",
    fetchImpl,
    env: {},
    log: () => {},
    run: async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "Failed to start buzz-host-update.service: Unit buzz-host-update.service not found." });
    },
  });
  await assert.rejects(missing.start({}), /run `buzz-host up` once/);
  await assert.rejects(fs.access(paths.request));

  // A git-deployed host never updates from releases.
  await fs.writeFile(paths.gitDeploy, "git abc\n");
  await assert.rejects(svc.start({}), /can't update itself: deployed from a git checkout/);
  assert.equal((await svc.summary({})).managed, false);
});

test("a forced check says whether it looked, and looks again at once after a failure", async (t) => {
  const paths = await install(await tmp(t), "0.1.0");
  let clock = Date.parse("2026-12-24T12:00:00Z");
  let online = true;
  let newest = "v0.1.0";
  let asked = 0;
  const svc = createUpdateService({
    paths,
    platform: "linux",
    env: {},
    log: () => {},
    now: () => clock,
    fetchImpl: async () => {
      asked++;
      if (!online) throw new Error("fetch failed");
      return { ok: true, status: 200, json: async () => [rel(newest)] };
    },
  });
  const look = async () => {
    const { latest, looked } = await svc.summary({}, { refresh: true });
    return { latest, looked };
  };
  assert.deepEqual(await look(), { latest: "0.1.0", looked: true });
  // The answer of a moment ago is reused.
  clock += 5_000;
  assert.deepEqual(await look(), { latest: "0.1.0", looked: true });
  assert.equal(asked, 1);
  // A minute later there is a newer one, but it can't look.
  clock += 60_000;
  newest = "v0.2.0";
  online = false;
  assert.deepEqual(await look(), { latest: "0.1.0", looked: false });
  // Back online: the next try doesn't wait for anything.
  clock += 2_000;
  online = true;
  assert.deepEqual(await look(), { latest: "0.2.0", looked: true });
  // Only a forced check says it.
  assert.equal("looked" in (await svc.summary({})), false);
});
