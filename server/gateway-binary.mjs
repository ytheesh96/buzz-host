// Is the optional iroh gateway (buzz-host-iroh-gateway.service, docs/iroh-gateway.md)
// still running the buzz-host-iroh it started with, now that an update or a
// deploy has replaced the file? Installs replace the binary by rename, so the
// running process keeps the old (deleted) inode until someone restarts the
// unit. The gateway is a separate unit on purpose (it carries live chat), so
// nothing restarts it by default: `buzz-host update` and `buzz-host status`
// only say so, and `update --restart-gateway` (or BUZZ_HOST_RESTART_GATEWAY=1)
// restarts it.
//
// Linux (systemd --user) only: there is no gateway unit on macOS.

import nodeFs from "node:fs/promises";
import path from "node:path";

export const GATEWAY_UNIT = "buzz-host-iroh-gateway.service";
export const GATEWAY_RESTART_COMMAND = "systemctl --user restart buzz-host-iroh-gateway";

/**
 * The gateway unit's binary state:
 *   {state: "none"}                      not Linux, the unit isn't running, or systemd can't be asked
 *   {state: "current", pid}              it runs the installed binary
 *   {state: "stale", pid}                it runs an older binary than `binPath`
 *   {state: "unknown", pid?, error}      running, but we couldn't tell
 * Never throws.
 */
export async function gatewayBinaryState({ platform = process.platform, run, fs = nodeFs, binPath, procRoot = "/proc" }) {
  if (platform !== "linux") return { state: "none" };
  let props;
  try {
    const { stdout } = await run("systemctl", ["--user", "show", GATEWAY_UNIT, "-p", "ActiveState", "-p", "MainPID"], { timeout: 30_000 });
    props = Object.fromEntries(
      String(stdout ?? "")
        .split("\n")
        .map((l) => l.trim().split("="))
        .filter(([k]) => k),
    );
  } catch (error) {
    // No user manager to ask (a container, no session bus): no gateway we can see.
    return { state: "none", error: `systemctl show failed: ${error.message}` };
  }
  const pid = Number(props.MainPID);
  if (props.ActiveState !== "active") return { state: "none" };
  if (!Number.isInteger(pid) || pid <= 0) return { state: "unknown", error: "the unit is active but has no main pid" };

  const exe = path.join(procRoot, String(pid), "exe");
  const installed = await fs.stat(binPath).catch(() => null);
  if (!installed) return { state: "unknown", pid, error: `${binPath} is missing` };
  // stat() through /proc/<pid>/exe reaches the running inode even after it was unlinked.
  const running = await fs.stat(exe).catch(() => null);
  if (running) return { state: running.dev === installed.dev && running.ino === installed.ino ? "current" : "stale", pid };
  // Can't stat it (hardened /proc): the link text still says "(deleted)" once the file was replaced.
  const target = await fs.readlink(exe).catch(() => null);
  if (target?.endsWith(" (deleted)")) return { state: "stale", pid };
  if (target === binPath) return { state: "current", pid };
  return { state: "unknown", pid, error: `can't read ${exe}` };
}

/** One line for the user about a stale gateway, or null when there's nothing to say. */
export function describeGatewayBinary(g) {
  if (g?.state === "stale") return `gateway (${GATEWAY_UNIT}) running an old binary — restart when convenient: ${GATEWAY_RESTART_COMMAND}`;
  if (g?.state === "restarted") return `gateway restarted on the new binary (${GATEWAY_UNIT})`;
  if (g?.state === "restart-failed") return `gateway restart failed (${g.error}); it still runs the old binary: ${GATEWAY_RESTART_COMMAND}`;
  return null;
}

/** BUZZ_HOST_RESTART_GATEWAY=1|true|yes|on asks update to restart a stale gateway. */
export const restartGatewayFromEnv = (env = process.env) => /^(1|true|yes|on)$/i.test(String(env.BUZZ_HOST_RESTART_GATEWAY ?? "").trim());

/**
 * After an install: check the gateway, and restart it only when `restart` is
 * true (an explicit opt-in) and it runs an old binary. Returns the state as
 * gatewayBinaryState does, with "restarted" / "restart-failed" when it tried.
 */
export async function gatewayAfterInstall({ platform, run, fs, binPath, procRoot, restart = false, log = () => {} }) {
  const g = await gatewayBinaryState({ platform, run, fs, binPath, procRoot });
  if (g.state !== "stale" || !restart) return g;
  try {
    await run("systemctl", ["--user", "restart", GATEWAY_UNIT], { timeout: 60_000 });
    log(`restarted ${GATEWAY_UNIT} on the new buzz-host-iroh`);
    return { state: "restarted", previousPid: g.pid };
  } catch (error) {
    return { state: "restart-failed", pid: g.pid, error: String(error.stderr ?? "").trim() || error.message };
  }
}
