// Is the optional iroh gateway (buzz-host-iroh-gateway.service, docs/iroh-gateway.md)
// still running the buzz-host-iroh it started with, now that an update or a
// deploy has replaced the file? Installs replace the binary by rename, so the
// running process keeps the old (deleted) inode until the unit restarts. The
// gateway is a separate unit on purpose (it carries live chat): a restart drops
// every open connection for a moment. So `buzz-host update` restarts it once,
// at the end, and only when the bytes really differ; `status` and `doctor` only
// say so. BUZZ_HOST_RESTART_GATEWAY=0 leaves the restart to the owner.
//
// Linux (systemd --user) only: there is no gateway unit on macOS.

import nodeFs from "node:fs/promises";
import path from "node:path";

export const GATEWAY_UNIT = "buzz-host-iroh-gateway.service";
export const GATEWAY_RESTART_COMMAND = "systemctl --user restart buzz-host-iroh-gateway";

/** systemd's {active, pid} for the gateway unit. Throws when systemd can't be asked. */
async function gatewayUnit(run) {
  const { stdout } = await run("systemctl", ["--user", "show", GATEWAY_UNIT, "-p", "ActiveState", "-p", "MainPID"], { timeout: 30_000 });
  const props = new Map(
    String(stdout ?? "")
      .split("\n")
      .map((l) => l.trim().split("=")),
  );
  return { active: props.get("ActiveState") ?? "", pid: Number(props.get("MainPID")) };
}

/** An unlinked binary can still be read through /proc/<pid>/exe. False when it can't be. */
async function sameBytes(fs, a, b) {
  try {
    const [x, y] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
    return x.equals(y);
  } catch {
    return false;
  }
}

/**
 * The gateway unit's binary state:
 *   {state: "none", down?}               not Linux, the unit isn't running, or systemd can't be asked;
 *                                        `down` is systemd's word when it should run but doesn't (failed, activating)
 *   {state: "current", pid}              it runs the installed binary
 *   {state: "stale", pid}                it runs another binary than `binPath` (other bytes, not just another copy)
 *   {state: "unknown", pid?, error}      running, but we couldn't tell
 * Never throws.
 */
export async function gatewayBinaryState({ platform = process.platform, run, fs = nodeFs, binPath, procRoot = "/proc" }) {
  if (platform !== "linux") return { state: "none" };
  let unit;
  try {
    unit = await gatewayUnit(run);
  } catch (error) {
    // No user manager to ask (a container, no session bus): no gateway we can see.
    return { state: "none", error: `systemctl show failed: ${error.message}` };
  }
  const { active, pid } = unit;
  if (active !== "active") return { state: "none", ...(active === "failed" || active === "activating" ? { down: active } : {}) };
  if (!Number.isInteger(pid) || pid <= 0) return { state: "unknown", error: "the unit is active but has no main pid" };

  const exe = path.join(procRoot, String(pid), "exe");
  const installed = await fs.stat(binPath).catch(() => null);
  if (!installed) return { state: "unknown", pid, error: `${binPath} is missing` };
  // stat() through /proc/<pid>/exe reaches the running inode even after it was unlinked.
  const running = await fs.stat(exe).catch(() => null);
  if (running) {
    const same = (running.dev === installed.dev && running.ino === installed.ino) || (running.size === installed.size && (await sameBytes(fs, exe, binPath)));
    return { state: same ? "current" : "stale", pid };
  }
  // Can't stat it (hardened /proc): the link text still says "(deleted)" once the file was replaced.
  const target = await fs.readlink(exe).catch(() => null);
  if (target?.endsWith(" (deleted)")) return { state: "stale", pid };
  if (target === binPath) return { state: "current", pid };
  return { state: "unknown", pid, error: `can't read ${exe}` };
}

/**
 * Why the installed binary can't take over from the running gateway, or null.
 * It has to start at all, and to know every option the running one was given:
 * one it doesn't know ends it at once, over and over (a rollback to a version
 * from before an option in gateway.env, say). Ask before stopping what works.
 */
export async function gatewayBlocked({ run, fs = nodeFs, binPath, pid, procRoot = "/proc" }) {
  let help;
  try {
    const { stdout, stderr } = await run(binPath, ["--help"], { timeout: 10_000 });
    help = `${stdout ?? ""}${stderr ?? ""}`;
  } catch (error) {
    help = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    if (!/usage/i.test(help)) return `the new one doesn't start (${help.trim().split("\n")[0] || error.message})`;
  }
  const [, ...args] = (await fs.readFile(path.join(procRoot, String(pid), "cmdline"), "utf8").catch(() => "")).split("\0");
  const words = args.filter((a, i) => /^--[a-z]/.test(a) || (i === 0 && /^[a-z]+$/.test(a)));
  const known = new Set(help.split(/[^A-Za-z0-9-]+/));
  const missing = [...new Set(words.map((w) => w.split("=")[0]))].filter((w) => !known.has(w));
  return missing.length ? `the new one doesn't know ${missing.join(", ")}` : null;
}

/** One line for the user about a stale gateway, or null when there's nothing to say. */
export function describeGatewayBinary(g) {
  if (g?.state === "stale" && g.blocked) return `gateway (${GATEWAY_UNIT}) not restarted: ${g.blocked}, so the old one keeps running. Fix ~/.config/buzz-host/gateway/gateway.env or update buzz-host, then: ${GATEWAY_RESTART_COMMAND}`;
  if (g?.state === "stale") return `gateway (${GATEWAY_UNIT}) running an old binary — restart when convenient: ${GATEWAY_RESTART_COMMAND}`;
  if (g?.state === "restarted") return `gateway restarted on the new binary (${GATEWAY_UNIT})`;
  if (g?.state === "restart-failed") return `gateway restart failed (${g.error}); the update itself is fine, but the gateway ${g.running ? "still runs the old binary" : "isn't running"}. Try: ${GATEWAY_RESTART_COMMAND}`;
  return null;
}

/** `update` restarts a stale gateway unless BUZZ_HOST_RESTART_GATEWAY says no (0|false|no|off). */
export const restartGatewayFromEnv = (env = process.env) => !/^(0|false|no|off)$/i.test(String(env.BUZZ_HOST_RESTART_GATEWAY ?? "").trim());

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After an install or a rollback: restart the gateway when it runs and its
 * binary changed (unless `restart` is false, or the new one can't take over:
 * then the state is "stale" with `blocked`). Returns the state as
 * gatewayBinaryState does, with "restarted" / "restart-failed" when it tried.
 * `systemctl restart` is happy once the program was started, so look again
 * after `settleMs`: one that ends right away counts as a failed restart. Never
 * throws: a gateway that doesn't come back must not undo the update.
 */
export async function gatewayAfterInstall({ platform, run, fs, binPath, procRoot, restart = true, sleep = defaultSleep, settleMs = 2_000, log = () => {} }) {
  const g = await gatewayBinaryState({ platform, run, fs, binPath, procRoot });
  if (g.state !== "stale" || !restart) return g;
  const blocked = await gatewayBlocked({ run, fs, binPath, pid: g.pid, procRoot });
  if (blocked) return { ...g, blocked };
  const unit = () => gatewayUnit(run).catch(() => ({ active: "", pid: 0 }));
  let error = null;
  try {
    await run("systemctl", ["--user", "restart", GATEWAY_UNIT], { timeout: 60_000 });
    const started = await unit();
    await sleep(settleMs);
    const now = await unit();
    if (now.active !== "active" || now.pid !== started.pid) error = `it doesn't stay up: ${now.active === "active" ? "it keeps restarting" : now.active || "unknown"}; see journalctl --user -u ${GATEWAY_UNIT}`;
  } catch (e) {
    error = String(e.stderr ?? "").trim() || e.message;
  }
  if (error) {
    const now = await unit();
    return { state: "restart-failed", pid: g.pid, running: now.active === "active" && now.pid === g.pid, error };
  }
  log(`restarted ${GATEWAY_UNIT} on the new buzz-host-iroh`);
  return { state: "restarted", previousPid: g.pid };
}
