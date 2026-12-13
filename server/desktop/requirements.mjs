// What an agent desktop needs on a Linux host: the programs launcher.sh and
// desktop.mjs run, the distro packages that ship them, and the cua-driver
// release for this CPU. Shared by desktop.mjs (a clear error before a launch
// that could only fail) and `buzz-host doctor` / `buzz-host desktop`.
// No side effects here: callers pass `which` and the home directory.

import path from "node:path";

/** The cua-driver release buzz-host runs. Each sha256 below was checked
 *  against the release's checksums.txt and its cosign bundle
 *  (`cosign verify-blob --bundle <asset>.sigstore.json --certificate-identity
 *  https://github.com/trycua/cua/.github/workflows/cd-rust-cua-driver.yml@refs/tags/cua-driver-rs-v0.55.0
 *  --certificate-oidc-issuer https://token.actions.githubusercontent.com`).
 *  The installer trusts only these pinned hashes, never a downloaded list. */
export const CUA_VERSION = "0.55.0";
export const CUA_TAG = `cua-driver-rs-v${CUA_VERSION}`;
export const CUA_RELEASES = {
  x64: {
    asset: `cua-driver-rs-${CUA_VERSION}-linux-x86_64.tar.gz`,
    sha256: "fd863defadb13573d53fd327e7d09268460a658224651329cb0b857b0c8752ac",
  },
  arm64: {
    asset: `cua-driver-rs-${CUA_VERSION}-linux-arm64.tar.gz`,
    sha256: "37aea5c4d833b94e7df782c770f2d0e50e0a0adabc6adb8b48e6ced10021e7ae",
  },
};

export const cuaAssetUrl = (asset) => `https://github.com/trycua/cua/releases/download/${CUA_TAG}/${asset}`;

/** The release for a Node `process.arch`, or null when cua-driver ships none. */
export const cuaRelease = (arch) => (Object.hasOwn(CUA_RELEASES, arch) ? CUA_RELEASES[arch] : null);

/** ~/.local/share/buzz-host/tools/cua-driver-<version>-linux-<arch>: the
 *  version in the name keys computer.mjs's cached tool list. */
export const cuaDriverDir = (home, arch) =>
  path.join(home, ".local/share/buzz-host/tools", `cua-driver-${CUA_VERSION}-linux-${arch}`);
export const defaultCuaDriver = (home, arch) => path.join(cuaDriverDir(home, arch), "cua-driver");

/** Programs the desktop runs, with the package that ships each. */
export const DESKTOP_PROGRAMS = [
  { cmd: "Xvnc", pacman: "tigervnc", apt: "tigervnc-standalone-server" },
  { cmd: "xauth", pacman: "xorg-xauth", apt: "xauth" },
  { cmd: "xdpyinfo", pacman: "xorg-xdpyinfo", apt: "x11-utils" },
  { cmd: "xprop", pacman: "xorg-xprop", apt: "x11-utils" },
  { cmd: "setxkbmap", pacman: "xorg-setxkbmap", apt: "x11-xkb-utils" },
  { cmd: "xsetroot", pacman: "xorg-xsetroot", apt: "x11-xserver-utils" },
  { cmd: "xset", pacman: "xorg-xset", apt: "x11-xserver-utils" },
  { cmd: "dbus-run-session", pacman: "dbus", apt: "dbus" },
  { cmd: "xfsettingsd", pacman: "xfce4-settings", apt: "xfce4-settings" },
  { cmd: "xfwm4", pacman: "xfwm4", apt: "xfwm4" },
  { cmd: "xfdesktop", pacman: "xfdesktop", apt: "xfdesktop4" },
  { cmd: "xfce4-panel", pacman: "xfce4-panel", apt: "xfce4-panel" },
  { cmd: "bwrap", pacman: "bubblewrap", apt: "bubblewrap" },
];
/** Any one will do, in desktop.mjs's findBrowser order (distros name them differently);
 *  Chromium is what we install. */
export const BROWSERS = [
  "chromium",
  "chromium-browser",
  "google-chrome-stable",
  "google-chrome",
  "brave",
  "brave-browser",
  "firefox",
];
const BROWSER_PACKAGE = { pacman: "chromium", apt: "chromium" };

/** What's missing: `which(cmd)` returns a path or null. `browser: false`
 *  leaves the browser out: a desktop starts without one (doctor warns). */
export function missingDesktopPrograms(which, { browser = true } = {}) {
  const programs = DESKTOP_PROGRAMS.filter((p) => !which(p.cmd));
  const noBrowser = browser && !BROWSERS.some((b) => which(b)) ? { cmd: BROWSERS[0], ...BROWSER_PACKAGE } : null;
  return noBrowser ? [...programs, noBrowser] : programs;
}

/** The package manager to name in a hint: pacman, apt or null. */
export const packageManager = (which) => (which("pacman") ? "pacman" : which("apt-get") ? "apt" : null);

/** The one command that installs `missing` (from missingDesktopPrograms), or null for an unknown distro. */
export function installCommand(pm, missing) {
  if (!missing.length || !pm) return null;
  const pkgs = [...new Set(missing.map((p) => p[pm]))];
  return pm === "pacman" ? `sudo pacman -S --needed ${pkgs.join(" ")}` : `sudo apt-get install -y ${pkgs.join(" ")}`;
}

/** One line for an error or hint: what to install, by command when the distro is known. */
export function installHint(pm, missing) {
  const cmd = installCommand(pm, missing);
  if (cmd) return `run \`${cmd}\``;
  return `install the packages that provide: ${missing.map((p) => p.cmd).join(", ")}`;
}
