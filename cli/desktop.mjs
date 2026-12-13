// `buzz-host desktop install-driver`: put the cua-driver release for this
// CPU where agent desktops look for it (server/desktop/requirements.mjs).
// The download must match the sha256 pinned in requirements.mjs; anything
// else is deleted and nothing is installed.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cuaAssetUrl, cuaDriverDir, cuaRelease, CUA_VERSION } from "../server/desktop/requirements.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const DESKTOP_USAGE = `Usage: buzz-host desktop install-driver [--force] [--json]

Download cua-driver ${CUA_VERSION} for this machine's CPU (linux x64 or arm64)
from its GitHub release, check it against the sha256 pinned in buzz-host, and
unpack it into ~/.local/share/buzz-host/tools/cua-driver-${CUA_VERSION}-linux-<arch>/,
where agent desktops look for it. Does nothing when it is already there
(--force reinstalls). The desktop's system packages (Xvnc, Xfce, Chromium)
come from your distro: \`buzz-host doctor\` prints the command.

Options:
  --force  Reinstall even if cua-driver is already installed
  --json   Print {installed, path, version, arch, alreadyInstalled}
  -h, --help`;

// The tarballs are ~30 MB; anything far larger is not the release.
const MAX_BYTES = 200 * 1024 * 1024;

async function exists(fs, file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Install cua-driver for `host.arch`. Returns {path, version, arch, alreadyInstalled}. */
export async function installDriver(host, { force = false, releases } = {}) {
  const { fs, home, run } = host;
  if (host.platform !== "linux") throw new Error(`agent desktops run on Linux hosts only, not ${host.platform}`);
  const arch = host.arch;
  const release = releases ? releases[arch] : cuaRelease(arch);
  if (!release) throw new Error(`cua-driver ${CUA_VERSION} has no Linux build for this CPU (${arch}); only x64 and arm64`);
  const dest = cuaDriverDir(home, arch);
  const driver = path.join(dest, "cua-driver");
  const result = { path: driver, version: CUA_VERSION, arch };
  if (!force && (await exists(fs, driver))) return { ...result, alreadyInstalled: true };

  const tools = path.dirname(dest);
  await fs.mkdir(tools, { recursive: true, mode: 0o700 });
  const work = await fs.mkdtemp(path.join(tools, ".cua-install-"));
  try {
    const tarball = path.join(work, release.asset);
    const url = release.url ?? cuaAssetUrl(release.asset);
    const res = await host.fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`download failed: ${url} answered ${res.status}`);
    const hash = createHash("sha256");
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _enc, done) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) return done(new Error(`download is larger than ${MAX_BYTES} bytes; refusing it`));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const body = typeof res.body.getReader === "function" ? Readable.fromWeb(res.body) : res.body;
    await pipeline(body, meter, createWriteStream(tarball, { mode: 0o600 }));
    const actual = hash.digest("hex");
    if (actual !== release.sha256)
      throw new Error(`checksum mismatch for ${release.asset}: expected ${release.sha256}, got ${actual}; nothing installed`);

    const unpack = path.join(work, "unpack");
    await fs.mkdir(unpack);
    await run("tar", ["-xzf", tarball, "-C", unpack, "--no-same-owner", "--no-same-permissions"], { timeout: 120_000 });
    // The release tarball has one top-level folder (cua-driver-rs-<v>-linux-<arch>/).
    const top = await fs.readdir(unpack);
    const root = top.length === 1 ? path.join(unpack, top[0]) : unpack;
    if (!(await exists(fs, path.join(root, "cua-driver")))) throw new Error(`${release.asset} has no cua-driver binary`);
    await fs.chmod(path.join(root, "cua-driver"), 0o700);
    await fs.chmod(root, 0o700);
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rename(root, dest);
    return { ...result, alreadyInstalled: false };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

export async function runDesktop(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "force"] });
  const [sub, ...extra] = positional;
  if (opts.help || !sub) {
    io.out(DESKTOP_USAGE);
    return sub || opts.help ? 0 : 2;
  }
  if (sub !== "install-driver") throw new UsageError(`unknown desktop command "${sub}" (try install-driver)`);
  if (extra.length) throw new UsageError(`unexpected argument ${extra[0]}`);
  const out = await installDriver(host, { force: opts.force === true });
  if (opts.json) printJson(io, { installed: true, ...out });
  else if (out.alreadyInstalled) io.out(`cua-driver ${out.version} (${out.arch}) is already installed: ${out.path} (--force reinstalls)`);
  else io.out(`Installed cua-driver ${out.version} (${out.arch}, sha256 checked): ${out.path}`);
  return 0;
}
