// Installs Claude Code for this user the way Anthropic's own install.sh does
// (https://claude.ai/install.sh): the newest version's manifest and program
// from downloads.claude.ai, the program's SHA-256 checked against the
// manifest, then the program's own `install` command, which puts it in
// ~/.local/bin. Unlike the script it reports progress and can be cancelled.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { launchEnv } from "./runner/drivers/claude/spawn.mjs";
import { stopGroup } from "./claude-signin.mjs";

export const CLAUDE_DOWNLOADS = "https://downloads.claude.ai/claude-code-releases";
/** Give up when nothing arrives for this long. */
const STALL_MS = 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const MAX_BYTES = 2 ** 30;

/** Anthropic's name for this machine ("linux-x64", "darwin-arm64", "linux-x64-musl"), or "" when there is no build. */
export function claudePlatform({ platform = process.platform, arch = process.arch, musl = isMusl(platform) } = {}) {
  if (!["linux", "darwin"].includes(platform) || !["x64", "arm64"].includes(arch)) return "";
  return `${platform}-${arch}${platform === "linux" && musl ? "-musl" : ""}`;
}

function isMusl(platform) {
  return platform === "linux" && !process.report?.getReport?.()?.header?.glibcVersionRuntime;
}

class Cancelled extends Error {}

/**
 * @param {object} deps
 * @param {string} deps.dir                 where the download goes (emptied at start and at the end)
 * @param {() => object} deps.env           env for the program's own `install`
 * @param {() => Promise<{installed: boolean, version?: string}>} deps.installed
 * @param {(event: "progress"|"end") => void} [deps.onChange]
 */
export function createClaudeInstaller({
  dir,
  env,
  installed,
  onChange = () => {},
  fetchImpl = globalThis.fetch,
  platform = claudePlatform(),
  baseUrl = CLAUDE_DOWNLOADS,
  stallMs = STALL_MS,
  installTimeoutMs = INSTALL_TIMEOUT_MS,
  log = console,
} = {}) {
  let state = { state: "idle" };
  let current = null; // { abort, done }

  const set = (next, event = "progress") => {
    state = next;
    onChange(event);
  };

  async function get(url, signal) {
    const response = await fetchImpl(url, { signal, redirect: "error" });
    if (!response.ok) throw new Error(`Anthropic's download server answered ${response.status}`);
    return response;
  }

  async function download(signal) {
    const version = (await (await get(`${baseUrl}/latest`, signal)).text()).trim();
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Anthropic's download server didn't answer with a version");
    const manifest = await (await get(`${baseUrl}/${version}/manifest.json`, signal)).json();
    const builds = manifest?.platforms;
    const build = builds && Object.hasOwn(builds, platform) ? builds[platform] : null;
    if (!build) throw new Error(`Anthropic has no Claude for this computer (${platform})`);
    const { checksum, size } = build;
    if (!/^[0-9a-f]{64}$/.test(checksum) || !Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) throw new Error("The download's checksum is missing");
    const space = await fs.statfs(dir).catch(() => null);
    // The download, and the copy its installer makes.
    if (space && space.bavail * space.bsize < size * 2) throw new Error(`Not enough free disk space: Claude needs about ${Math.ceil((size * 2) / 1e6)} MB while it installs`);

    const work = path.join(dir, randomBytes(6).toString("hex"));
    await fs.mkdir(work, { mode: 0o700 });
    const file = path.join(work, "claude");
    const response = await get(`${baseUrl}/${version}/${platform}/claude`, signal);
    const hash = createHash("sha256");
    const out = await fs.open(file, "wx", 0o600);
    let received = 0;
    let shown = -1;
    try {
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > size) throw new Error("The download is larger than it should be");
        hash.update(chunk);
        await out.writeFile(chunk);
        const percent = Math.floor((received / size) * 100);
        current?.alive();
        if (percent !== shown) {
          shown = percent;
          set({ state: "downloading", version, received, total: size, percent });
        }
      }
      await out.sync();
    } finally {
      await out.close();
    }
    if (received !== size || hash.digest("hex") !== checksum) throw new Error("The download doesn't match Anthropic's checksum. Nothing was installed.");
    return { version, file };
  }

  /** `claude install <version>`: the program puts itself in place. */
  function runInstall(file, version, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, ["install", version], { cwd: path.dirname(file), env: launchEnv(env()), stdio: ["ignore", "ignore", "ignore"], detached: true });
      const stop = () => stopGroup(child);
      const timer = setTimeout(() => {
        stop();
        reject(new Error("Claude's own installer didn't finish in time"));
      }, installTimeoutMs);
      signal.addEventListener("abort", stop, { once: true });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`The downloaded Claude doesn't start here (${error.code ?? "error"})`));
      });
      child.once("exit", (code, killed) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (signal.aborted) reject(new Cancelled());
        else if (code === 0) resolve();
        else reject(new Error(`Claude's own installer failed (${killed ?? `exit ${code}`})`));
      });
    });
  }

  async function run(abort) {
    const { signal } = abort;
    let end;
    try {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const { version, file } = await download(signal);
      current?.pause();
      set({ state: "installing", version });
      await fs.chmod(file, 0o700);
      await runInstall(file, version, signal);
      const now = await installed();
      if (!now.installed) throw new Error("Claude was installed, but buzz-host can't start it");
      log.log?.(`claude install: ${now.version} installed`);
      end = { state: "done", version: now.version };
    } catch (error) {
      const cancelled = abort.cancelled || error instanceof Cancelled;
      const message = abort.stalled ? "The download stopped. Check the internet connection and try again." : error?.name === "TypeError" ? "Can't reach Anthropic's download server" : error.message;
      if (!cancelled) log.warn?.(`claude install: ${message}`);
      end = cancelled ? { state: "cancelled" } : { state: "failed", error: message };
    }
    current?.pause();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    // Said last: by then nothing is left and a new start is possible.
    current = null;
    set(end, "end");
  }

  return {
    status: () => ({ ...state }),

    /** Starts in the background. `{state: "done", already: true}` when Claude is there already. */
    async start() {
      if (current) throw new Error("Claude is already being installed");
      const abort = new AbortController();
      let timer;
      current = {
        abort,
        alive() {
          clearTimeout(timer);
          timer = setTimeout(() => {
            abort.stalled = true;
            abort.abort();
          }, stallMs);
        },
        pause: () => clearTimeout(timer),
        done: null,
      };
      try {
        const now = await installed();
        if (now.installed) {
          current = null;
          set({ state: "done", version: now.version, already: true }, "end");
          return { ...state };
        }
        if (!platform) throw new Error("Anthropic has no Claude for this kind of computer");
      } catch (error) {
        current = null;
        throw error;
      }
      if (abort.cancelled) {
        current = null;
        set({ state: "cancelled" }, "end");
        return { ...state };
      }
      set({ state: "downloading", received: 0, total: 0, percent: 0 });
      current.alive();
      current.done = run(abort);
      return { ...state };
    },

    /** Stops it and removes what was downloaded. */
    async cancel() {
      const running = current;
      if (!running) return { ...state };
      running.abort.cancelled = true;
      running.abort.abort();
      await running.done;
      return { ...state };
    },
  };
}
