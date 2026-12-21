// Extra folders for one of the owner's Docker-sandboxed agents.
//
// The owner lists host folders, one absolute path per line, in
// ~/.local/share/buzz-host/agents/<pubkey>/sandbox-mounts (`buzz-host mounts`
// edits it). A line starting with `#` is a comment (only at the start of a
// line: `~/Notes #2` is a folder named "Notes #2"). A line `ro <path>` is
// mounted read-only; a bare `<path>` (or `rw <path>`) read-write. docker-run
// mounts each one at the same path inside the container, so a path in the
// agent's instructions means the same folder on the host and in the box. Bind
// mounts are recursive: whatever is mounted below a listed folder on the host
// (sshfs, rclone, a USB disk) is visible in the box too.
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
// Docker sockets, ~/bin and ~/Applications (code the owner runs).
//
// At start (`check`), a listed path must already be canonical: `mounts add`
// writes realpaths, so a path that now resolves elsewhere changed after the
// owner approved it (e.g. the agent swapped a folder in another of its
// folders for a symlink to ~/Documents) and is refused.
//
// Nesting is refused, with one exception. A folder inside, or around, another
// agent's extra folder is refused: that agent could swap a subfolder for a
// symlink between this check and the mount. Within one agent's own list, a
// folder may not sit inside another, except a read-only folder inside a
// read-write one (e.g. ~/Postdoc read-write, ~/Postdoc/Wiki/.obsidian
// read-only, so the agent can't plant plugin code the owner's Obsidian runs).
// Docker applies the parent first. Each folder between the two (here
// ~/Postdoc/Wiki) is also bound onto itself read-write ("pin"): mount points
// can't be renamed or removed, so the agent can't move ~/Postdoc/Wiki aside
// and create a fresh, writable Wiki/.obsidian in its place.
// A refused path fails closed: the agent doesn't start.
//
// CLI (docker-run): node extra-mounts.mjs check <file>
//   prints the mounts in order, one `rw|ro|pin <path>` per line, then
//   "# checked"; exit 78 with the reason on stderr.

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

const FORBIDDEN = /[:,"#\p{Cc}]/u;
const FORBIDDEN_TEXT = `':', ',', '"', '#' or a control character (a newline)`;

/** `inner` is `outer` or below it (both absolute, normalized). */
export function within(inner, outer) {
  if (inner === outer) return true;
  const base = outer.endsWith(path.sep) ? outer : outer + path.sep;
  return inner.startsWith(base);
}

/**
 * The entries in a sandbox-mounts file, `{ path, readonly }`: lines trimmed,
 * blank lines and lines starting with `#` dropped. `ro <path>` is read-only,
 * `<path>` or `rw <path>` read-write. A `#` later in a line is part of the path.
 */
export function parseMountsFile(text) {
  return String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const mode = /^(ro|rw)\s+(.*)$/.exec(line);
      return mode ? { path: mode[2], readonly: mode[1] === "ro" } : { path: line, readonly: false };
    });
}

/** The file text for a list of entries (comments aren't kept). */
export function formatMountsFile(entries) {
  return entries.map((e) => `${e.readonly ? "ro " : ""}${e.path}\n`).join("");
}

const entryOf = (e) => (typeof e === "string" ? { path: e, readonly: false } : { path: String(e?.path ?? ""), readonly: Boolean(e?.readonly) });
const modeOf = (e) => (e.readonly ? "read-only" : "read-write");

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
  // --mount is a CSV list (',' and '"'), the agent's env list splits on ':', and the
  // file's lines would read a newline, a '#' or edge whitespace differently.
  if (FORBIDDEN.test(p)) throw new MountError(`${JSON.stringify(p)} contains ${FORBIDDEN_TEXT}`);
  if (p !== p.trim()) throw new MountError(`"${p}" starts or ends with whitespace`);
  const realHome = real(fs, home);
  if (!realHome) throw new MountError(`HOME (${home}) does not exist`);
  const target = real(fs, p);
  if (!target) throw new MountError(`"${p}" does not exist`);
  if (FORBIDDEN.test(target) || target !== target.trim())
    throw new MountError(`"${p}" resolves to ${JSON.stringify(target)}, which contains ${FORBIDDEN_TEXT}, or starts or ends with whitespace`);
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

/**
 * Check a whole list (entries `{ path, readonly }`, or plain paths for
 * read-write) and return canonical entries, duplicates dropped; throws on the
 * first refused one. With `requireCanonical` (docker-run's check), a path must
 * already be its own realpath.
 */
export function checkMounts(list, opts = {}) {
  if (list.length > MAX_MOUNTS) throw new MountError(`${list.length} folders listed; at most ${MAX_MOUNTS}`);
  const out = [];
  for (const raw of list.map(entryOf)) {
    const canonical = checkMount(raw.path, opts);
    if (opts.requireCanonical && canonical !== path.resolve(raw.path))
      throw new MountError(
        `"${raw.path}" now resolves to ${canonical}: it changed after it was added (a folder in its path was replaced by a symlink?), or was hand-edited. Check it, then remove it and add it again with buzz-host mounts`,
      );
    const same = out.find((e) => e.path === canonical);
    if (same && same.readonly !== raw.readonly) throw new MountError(`${canonical} is listed both read-write and read-only`);
    if (!same) out.push({ path: canonical, readonly: raw.readonly });
  }
  return checkOwnNesting(out);
}

/** Within one agent's list, only a read-only folder inside a read-write one may nest. */
export function checkOwnNesting(entries) {
  for (const inner of entries) {
    for (const outer of entries) {
      if (inner.path === outer.path || !within(inner.path, outer.path)) continue;
      if (inner.readonly && !outer.readonly) continue;
      throw new MountError(
        `${inner.path} (${modeOf(inner)}) is inside ${outer.path} (${modeOf(outer)}); the only nesting allowed is a read-only folder inside a read-write one`,
      );
    }
  }
  return entries;
}

/**
 * The docker mounts for checked entries, parents first: each listed entry
 * (`rw`/`ro`), plus a read-write self-bind (`pin`) of every folder between a
 * read-only entry and the read-write entry around it, so those can't be
 * renamed or removed from inside the box.
 */
export function mountPlan(entries) {
  const plan = entries.map((e) => ({ kind: e.readonly ? "ro" : "rw", path: e.path }));
  for (const child of entries) {
    if (!child.readonly) continue;
    const parent = entries.find((e) => !e.readonly && e.path !== child.path && within(child.path, e.path));
    if (!parent) continue;
    for (let dir = path.dirname(child.path); dir !== parent.path && within(dir, parent.path); dir = path.dirname(dir)) {
      if (!plan.some((m) => m.path === dir)) plan.push({ kind: "pin", path: dir });
    }
  }
  const depth = (p) => p.split(path.sep).length;
  // Stable: same-depth mounts keep the listed order.
  return plan.map((m, i) => ({ m, i })).sort((a, b) => depth(a.m.path) - depth(b.m.path) || a.i - b.i).map(({ m }) => m);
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
    for (const { path: p } of parseMountsFile(text)) if (path.isAbsolute(p)) out.push(real(fs, p) ?? path.resolve(p));
  }
  return out;
}

/** Refuse a folder (entries or paths) nested in (or around) another agent's: identical is fine (a mount root can't be swapped from inside). */
export function checkNotNested(mounts, others) {
  for (const m of mounts.map((e) => entryOf(e).path)) {
    for (const o of others) {
      if (m !== o && (within(m, o) || within(o, m)))
        throw new MountError(`"${m}" is ${within(m, o) ? "inside" : "around"} another agent's extra folder ${o}; give both agents the same folder instead`);
    }
  }
  return mounts;
}

/** Read and check a sandbox-mounts file: checked canonical entries; a missing file means no extra folders. */
export function readMountsFile(file, opts = {}) {
  const fs = opts.fs ?? nodeFs;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new MountError(`${file} can't be read: ${error.message}`);
  }
  const entries = checkMounts(parseMountsFile(text), { ...opts, requireCanonical: true });
  checkNotNested(entries, otherAgentsMounts(file, { fs }));
  return entries;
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
    for (const m of mountPlan(readMountsFile(file))) process.stdout.write(`${m.kind} ${m.path}\n`);
    // docker-run requires this last line, so a check that never ran can't pass as "no folders".
    process.stdout.write(`${CHECKED}\n`);
  } catch (error) {
    process.stderr.write(`${file}: ${error.message}\n`);
    process.exit(78);
  }
}
