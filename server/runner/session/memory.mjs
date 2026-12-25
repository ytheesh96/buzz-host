// Is there memory for one more runtime session? A live Claude session takes
// 245-272 MB and its tools can take over 1 GB, so on a small machine a few at
// once get the whole agent unit killed. `lowMemory` answers "" (there is room)
// or why there isn't; SessionPool then waits before it opens a new session.
//
// systemd-oomd kills on memory *pressure*, not on free memory, and an agent
// unit's own MemoryHigh makes that pressure: at the limit the kernel throttles
// and swaps the unit while the rest of the machine has memory to spare. So on
// Linux this reads, next to MemAvailable:
//   - how far the unit (and every slice above it) is below its limit;
//   - the pressure of the machine, the unit and every slice above it. oomd
//     watches one of those slices and kills at 60% for 10 s.
// macOS has neither: there it's the kernel's own pressure level. A signal that
// can't be read never holds a session back.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const MB = 1024 * 1024;
/** In a reason: only this agent is short of memory, not the computer. */
export const OWN_LIMIT = "this agent's memory limit";
/** A new session needs this much free: itself, and room for a tool. */
export const DEFAULT_FLOOR_BYTES = 512 * MB;
/** What a session that has just been let through will take, before the readings show it. */
export const SESSION_BYTES = 300 * MB;
/** % of the time everything was stalled on memory. oomd's default limit is 60. */
export const PRESSURE_LIMIT = 10;
/** kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. */
const MACOS_CRITICAL = 4;

const numberIn = (text) => (/^\d+$/.test(String(text ?? "").trim()) ? Number(text) : null);

function readText(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

/** The worst of a PSI file's 10 s and 60 s `full` averages (60 s: pressure that comes in waves). */
export function parsePressure(text) {
  const line = String(text ?? "").split("\n").find((l) => l.startsWith("full "));
  if (!line) return null;
  const values = ["avg10", "avg60"].map((key) => Number(line.match(new RegExp(`${key}=([\\d.]+)`))?.[1])).filter(Number.isFinite);
  return values.length ? Math.max(...values) : null;
}

/** The runner's cgroup v2 folder and every one above it, nearest first. */
function cgroupDirs({ procDir, cgroupDir, read }) {
  const own = read(path.join(procDir, "self/cgroup")).split("\n").find((l) => l.startsWith("0::"))?.slice(3).trim();
  if (!own) return [];
  const dirs = [];
  for (let rel = path.posix.normalize(own); ; rel = path.posix.dirname(rel)) {
    if (rel.includes("..")) return dirs; // outside this cgroup namespace
    dirs.push(path.join(cgroupDir, rel));
    if (rel === "/" || rel === ".") return dirs;
  }
}

/** Bytes left below a cgroup's MemoryHigh/MemoryMax, or null without one. Cached files can be dropped, so they don't count. */
function headroom(dir, read) {
  const limits = ["memory.high", "memory.max"].map((name) => numberIn(read(path.join(dir, name)))).filter((n) => n !== null);
  const current = numberIn(read(path.join(dir, "memory.current")));
  if (!limits.length || current === null) return null;
  const cached = numberIn(read(path.join(dir, "memory.stat")).match(/^file (\d+)$/m)?.[1]) ?? 0;
  return Math.min(...limits) - Math.max(0, current - cached);
}

function linuxLowMemory(needed, { procDir = "/proc", cgroupDir = "/sys/fs/cgroup", read = readText } = {}) {
  const mb = (bytes) => `${Math.max(0, Math.round(bytes / MB))} MB`;
  const dirs = cgroupDirs({ procDir, cgroupDir, read });
  for (const dir of dirs) {
    const left = headroom(dir, read);
    if (left !== null && left < needed) return `${mb(left)} left before ${dir === dirs[0] ? OWN_LIMIT : `${path.basename(dir)}'s memory limit`}`;
  }
  const kb = read(path.join(procDir, "meminfo")).match(/^MemAvailable:\s+(\d+) kB$/m)?.[1];
  if (kb && Number(kb) * 1024 < needed) return `${mb(Number(kb) * 1024)} of memory available`;
  const worst = Math.max(...[path.join(procDir, "pressure/memory"), ...dirs.map((dir) => path.join(dir, "memory.pressure"))].map((file) => parsePressure(read(file)) ?? 0));
  if (worst >= PRESSURE_LIMIT) return `memory pressure ${Math.round(worst)}%`;
  return "";
}

function macLowMemory({ sysctl = defaultSysctl } = {}) {
  return sysctl("kern.memorystatus_vm_pressure_level").then(
    (out) => (Number(out) >= MACOS_CRITICAL ? "macOS reports critical memory pressure" : ""),
    () => "",
  );
}

function defaultSysctl(name) {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/sysctl", ["-n", name], { timeout: 2_000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())));
  });
}

/** `(reservedBytes) => Promise<reason>`: "" when a new session fits. `reservedBytes`: just-started sessions the readings don't show yet. */
export function createMemoryCheck({ platform = process.platform, floorBytes = DEFAULT_FLOOR_BYTES, ...sources } = {}) {
  return async (reservedBytes = 0) => {
    if (platform === "linux") return linuxLowMemory(floorBytes + reservedBytes, sources);
    if (platform === "darwin") return macLowMemory(sources);
    return "";
  };
}

/** The check for a runner's config: none when BUZZ_HOST_MEMORY_FLOOR_MB=0. */
export function memoryCheckFrom(config) {
  return config.memoryFloorMb > 0 ? createMemoryCheck({ floorBytes: config.memoryFloorMb * MB }) : null;
}
