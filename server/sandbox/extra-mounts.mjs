// Extra read-write folders for one of the owner's Docker-sandboxed agents.
//
// The owner lists host folders, one absolute path per line, in
// ~/.local/share/buzz-host/agents/<pubkey>/sandbox-mounts (`buzz-host mounts`
// edits it; `#` starts a comment). docker-run mounts each one read-write at
// the same path inside the container, so a path in the agent's instructions
// means the same folder on the host and in the box.
//
// Only the owner can set it: the file lives in the agent's state folder, which
// is never mounted into the container. No chat command writes it, and no RPC
// but the owner's own admin `fs.write` (whole-home access) can.
// buzz-host doesn't rewrite it either (unlike runtime.env, which it regenerates
// on every settings change). docker-run refuses to start an agent with extra
// folders unless buzz-host marked it the owner's own (BUZZ_SANDBOX_OWNER_MOUNTS=1
// in runtime.env), so a guest's agent never gets one.
//
// Each path is canonicalized (realpath: symlinks and `..` resolved) and then
// refused unless it is a directory strictly inside $HOME that neither is, nor
// sits inside, nor contains a protected place: a hidden folder directly in
// $HOME (~/.ssh, ~/.claude, ~/.config, ~/.local, ~/.gnupg, ~/.docker, …),
// ~/Library, the agent workspace roots (~/buzz-agents, ~/buzz-sandboxes),
// buzz-host's state and lib folders, the XDG config/data/state homes, and the
// Docker sockets, ~/bin and ~/Applications (code the owner runs). A folder
// that is inside, or contains, another agent's extra folder is refused too:
// that agent could swap a subfolder for a symlink between this check and the
// mount. A refused path fails closed: the agent doesn't start.
//
// CLI (docker-run): node extra-mounts.mjs check <file>
//   prints the canonical paths, one per line, then "# checked"; exit 78 with
//   the reason on stderr.

import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The owner's list, in the agent's state folder. */
export const MOUNTS_FILE = "sandbox-mounts";
/** More than this many folders is refused (a typo guard, not a resource limit). */
export const MAX_MOUNTS = 16;
/** The CLI's last line on success. */
export const CHECKED = "# checked";

/** Hidden or not, these are never mounted (relative to $HOME). Hidden top-level folders are refused as a rule; these are listed so the error names them. */
const PROTECTED_IN_HOME = [
  ".ssh",
  ".claude",
  ".config",
  ".local",
  ".gnupg",
  ".docker",
  "Library",
  // Programs the owner runs outside the box.
  "bin",
  "Applications",
  "buzz-agents",
  "buzz-sandboxes",
];
/** Where Docker's socket can be. */
const DOCKER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"];
/** The container's own mounts: an extra folder may not land on, in or over one. */
const CONTAINER_RESERVED = ["/workspace", "/home/agent", "/run/buzz-sandbox", "/opt/buzz-host", "/opt/antigravity"];

export class MountError extends Error {}

/** `inner` is `outer` or below it (both absolute, normalized). */
export function within(inner, outer) {
  if (inner === outer) return true;
  const base = outer.endsWith(path.sep) ? outer : outer + path.sep;
  return inner.startsWith(base);
}

/** The paths in a sandbox-mounts file: trimmed, blank lines and `#` comments dropped. */
export function parseMountsFile(text) {
  return String(text)
    .split("\n")
    .map((line) => line.replace(/\s+#.*$|^#.*$/, "").trim())
    .filter(Boolean);
}

/** realpath, or null when it doesn't exist. */
function real(fs, p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Every protected place, canonicalized where it exists (a missing one still counts, by its literal path). */
function protectedPaths({ home, env, fs }) {
  const out = new Set();
  const add = (p) => {
    if (!p || !path.isAbsolute(p)) return;
    out.add(path.resolve(p));
    const r = real(fs, p);
    if (r) out.add(r);
  };
  for (const name of PROTECTED_IN_HOME) add(path.join(home, name));
  add(path.join(home, ".local/share/buzz-host"));
  add(path.join(home, ".local/lib/buzz-host"));
  add(path.join(home, ".config/buzz-host"));
  add(env.BUZZ_HOST_LIB);
  add(env.XDG_CONFIG_HOME);
  add(env.XDG_DATA_HOME);
  add(env.XDG_STATE_HOME);
  for (const sock of DOCKER_SOCKETS) add(sock);
  if (env.XDG_RUNTIME_DIR) {
    add(path.join(env.XDG_RUNTIME_DIR, "docker.sock"));
    add(path.join(env.XDG_RUNTIME_DIR, "buzz-host"));
  }
  const dockerHost = /^unix:\/\/(\/.+)$/.exec(env.DOCKER_HOST ?? "");
  if (dockerHost) add(dockerHost[1]);
  return [...out];
}

/**
 * Check one owner-listed path and return its canonical form, or throw a
 * MountError saying why it is refused.
 */
export function checkMount(raw, { home = os.homedir(), env = process.env, fs = nodeFs } = {}) {
  const p = String(raw);
  if (!path.isAbsolute(p)) throw new MountError(`"${p}" is not an absolute path`);
  // docker -v splits on ':'; control characters have no business in a path here.
  if (/[:,\p{Cc}]/u.test(p)) throw new MountError(`"${p}" contains ':', ',' or a control character`);
  const realHome = real(fs, home);
  if (!realHome) throw new MountError(`HOME (${home}) does not exist`);
  const target = real(fs, p);
  if (!target) throw new MountError(`"${p}" does not exist`);
  if (/[:,\p{Cc}]/u.test(target)) throw new MountError(`"${p}" resolves to ${JSON.stringify(target)}, which contains ':', ',' or a control character`);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (error) {
    throw new MountError(`"${p}" can't be read: ${error.message}`);
  }
  if (!stat.isDirectory()) throw new MountError(`"${p}" is not a directory`);
  const shown = target === p ? `"${p}"` : `"${p}" (${target})`;
  if (target === realHome) throw new MountError(`${shown} is HOME itself`);
  if (!within(target, realHome)) throw new MountError(`${shown} is outside HOME`);
  const top = path.relative(realHome, target).split(path.sep)[0];
  if (top.startsWith(".")) throw new MountError(`${shown} is in the hidden folder ~/${top} (sign-ins and settings live there)`);
  for (const guarded of protectedPaths({ home: realHome, env, fs })) {
    if (within(target, guarded)) throw new MountError(`${shown} is inside the protected ${guarded}`);
    if (within(guarded, target)) throw new MountError(`${shown} contains the protected ${guarded}`);
  }
  for (const reserved of CONTAINER_RESERVED) {
    if (within(target, reserved) || within(reserved, target))
      throw new MountError(`${shown} overlaps ${reserved}, which the sandbox container uses`);
  }
  return target;
}

/** Check a whole list: canonical paths, duplicates dropped; throws on the first refused one. */
export function checkMounts(paths, opts = {}) {
  if (paths.length > MAX_MOUNTS) throw new MountError(`${paths.length} folders listed; at most ${MAX_MOUNTS}`);
  const out = [];
  for (const p of paths) {
    const canonical = checkMount(p, opts);
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** The folders other agents list (agents/<pubkey>/sandbox-mounts next to `file`), canonical where they exist. */
export function otherAgentsMounts(file, { fs = nodeFs } = {}) {
  const self = path.dirname(path.resolve(file));
  const agentsDir = path.dirname(self);
  let names;
  try {
    names = fs.readdirSync(agentsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const other = path.join(agentsDir, name);
    if (other === self || !/^[0-9a-f]{64}$/.test(name)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(other, MOUNTS_FILE), "utf8");
    } catch {
      continue;
    }
    for (const p of parseMountsFile(text)) if (path.isAbsolute(p)) out.push(real(fs, p) ?? path.resolve(p));
  }
  return out;
}

/** Refuse a folder nested in (or around) another agent's: identical is fine (a mount root can't be swapped from inside). */
export function checkNotNested(mounts, others) {
  for (const m of mounts) {
    for (const o of others) {
      if (m !== o && (within(m, o) || within(o, m)))
        throw new MountError(`"${m}" is ${within(m, o) ? "inside" : "around"} another agent's extra folder ${o}; give both agents the same folder instead`);
    }
  }
  return mounts;
}

/** Read and check a sandbox-mounts file; a missing file means no extra folders. */
export function readMountsFile(file, opts = {}) {
  const fs = opts.fs ?? nodeFs;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new MountError(`${file} can't be read: ${error.message}`);
  }
  return checkNotNested(checkMounts(parseMountsFile(text), opts), otherAgentsMounts(file, { fs }));
}

/** This module is the script node was started with (also through a symlinked lib dir). */
function isMain() {
  try {
    return Boolean(process.argv[1]) && nodeFs.realpathSync(process.argv[1]) === nodeFs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const [command, file] = process.argv.slice(2);
  if (command !== "check" || !file) {
    process.stderr.write("usage: extra-mounts.mjs check <sandbox-mounts file>\n");
    process.exit(64);
  }
  try {
    for (const p of readMountsFile(file)) process.stdout.write(`${p}\n`);
    // docker-run requires this last line, so a check that never ran can't pass as "no folders".
    process.stdout.write(`${CHECKED}\n`);
  } catch (error) {
    process.stderr.write(`${file}: ${error.message}\n`);
    process.exit(78);
  }
}
