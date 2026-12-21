// `buzz-host mounts <agent> [list] | add [--ro] <path> | rm <path>`: the extra
// folders one of the owner's Docker-sandboxed agents gets
// (server/sandbox/extra-mounts.mjs explains the rules). This command and a
// hand edit of the file set them (no chat command, and no RPC but the
// owner's own admin fs.write, writes sandbox-mounts). `add` applies at the
// agent's next start; `rm` restarts a running agent so it loses the folder now.

import path from "node:path";
import { createTokenStore, isGuestAgentFor } from "../server/auth.mjs";
import {
  checkMounts,
  checkNotNested,
  formatMountsFile,
  MAX_MOUNTS,
  MOUNTS_FILE,
  MountError,
  otherAgentsMounts,
  parseMountsFile,
} from "../server/sandbox/extra-mounts.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const MOUNTS_USAGE = `Usage: buzz-host mounts <agent> [list] [--json]
       buzz-host mounts <agent> add [--ro] <folder>
       buzz-host mounts <agent> rm [--no-restart] <folder>

Extra folders for a Docker-sandboxed agent (name, or a pubkey prefix of 4+ hex
digits), read-write unless added with --ro. Each folder is mounted at the same
path inside the box, next to /workspace, so e.g. a wiki in ~/Notes is
/home/<you>/Notes in both places. The agent sees the list in
$BUZZ_SANDBOX_EXTRA_MOUNTS (the read-only ones also in
$BUZZ_SANDBOX_EXTRA_MOUNTS_RO). Bind mounts are recursive: anything mounted
below a folder on the host (sshfs, rclone, a disk) comes along.

A folder must be a directory inside your home folder, and is refused (after
resolving symlinks and ..) when it is your home folder itself, sits in a hidden
folder directly in it (~/.ssh, ~/.claude, ~/.config, ~/.local, ~/.gnupg, ...),
or is, sits in or contains ~/Library, ~/bin, ~/Applications, ~/buzz-agents,
~/buzz-sandboxes, buzz-host's own folders or a Docker socket, contains ':', ',',
'"' or '#', or is nested in (or around) another agent's extra folder. Within one
agent's list, folders may not nest, except a read-only folder inside a
read-write one, e.g. a vault read-write with its .obsidian read-only:
  buzz-host mounts <agent> add ~/Postdoc
  buzz-host mounts <agent> add --ro ~/Postdoc/Wiki/.obsidian
(the folders in between are then pinned, so the agent can't rename them away).
Only the owner's own agents get extra folders, never a guest's.

The agent can change anything in a read-write folder. Don't give it one holding
code you run outside the box (scripts, a source checkout you deploy, git hooks,
editor plugins) unless you mean to, or add that part --ro.

The list lives in ~/.local/share/buzz-host/agents/<pubkey>/${MOUNTS_FILE}
(one path per line, "ro <path>" for read-only, lines starting with # are
comments). The agent refuses to start if a listed path no longer resolves to
itself (a symlink appeared in it): remove it and add it again.
\`add\` applies at the agent's next restart (buzz-host restart <agent>). \`rm\`
restarts the agent if it is running, so it loses the folder at once; with
--no-restart it keeps the folder until you restart it.

Options:
  --ro          (add) Mount the folder read-only
  --no-restart  (rm) Don't restart the agent
  --json        (list) Print {agent, file, mounts[]}
  -h, --help`;

/** Unit states in which the agent may already be running with the old list. */
const RUNNING = new Set(["active", "activating", "reloading"]);

export async function runMounts(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "ro", "no-restart"] });
  if (opts.help || !positional.length) {
    io.out(MOUNTS_USAGE);
    return opts.help ? 0 : 2;
  }
  const [selector, command = "list", folder, ...rest] = positional;
  if (!["list", "add", "rm"].includes(command)) throw new UsageError(`unknown mounts command "${command}" (list, add or rm)`);
  if (command === "list" ? folder !== undefined : folder === undefined) throw new UsageError(command === "list" ? "list takes no folder" : `${command} needs a folder`);
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
  if (opts.ro && command !== "add") throw new UsageError("--ro only applies to add");
  if (opts["no-restart"] && command !== "rm") throw new UsageError("--no-restart only applies to rm");
  const agent = await host.findAgent(selector);
  const dir = path.join(host.paths.agents, agent.pubkey);
  const file = path.join(dir, MOUNTS_FILE);
  const text = await host.fs.readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const listed = parseMountsFile(text);
  const env = { ...host.env, HOME: host.home };
  const checkOpts = { home: host.home, env, requireCanonical: true };
  const check = (e) => checkMounts([e], checkOpts)[0];

  if (command === "list") {
    const rows = listed.map((e) => {
      try {
        return { path: e.path, readonly: e.readonly, canonical: check(e).path, ok: true };
      } catch (error) {
        return { path: e.path, readonly: e.readonly, ok: false, error: error.message };
      }
    });
    // What docker-run checks across the whole list (nesting), when each line passes on its own.
    let listError = null;
    if (rows.every((r) => r.ok)) {
      try {
        checkNotNested(checkMounts(listed, checkOpts), otherAgentsMounts(file));
      } catch (error) {
        listError = error.message;
      }
    }
    if (opts.json) printJson(io, { agent: { pubkey: agent.pubkey, name: agent.name }, file, mounts: rows, ...(listError ? { error: listError } : {}) });
    else if (!rows.length) io.out(`${agent.name}: no extra folders`);
    else {
      for (const r of rows) {
        const mode = r.readonly ? "  (read-only)" : "";
        io.out(r.ok ? `${r.canonical}${mode}` : `${r.path}${mode}  REFUSED: ${r.error} (the agent won't start until it is removed)`);
      }
      if (listError) io.out(`REFUSED: ${listError} (the agent won't start until the list is fixed)`);
    }
    return 0;
  }

  if (agent.runner !== "docker") throw new Error(`${agent.name} runs on the ${agent.runner} runner; extra folders are only for Docker-sandboxed agents (a host agent already sees your files)`);
  const meta = JSON.parse(await host.fs.readFile(path.join(dir, "meta.json"), "utf8"));
  // The same rule buzz-host applies (BUZZ_SANDBOX_OWNER_MOUNTS): a guest token made it, or its owner is bound to one.
  const tokens = await createTokenStore({ filePath: host.paths.tokens })
    .list()
    .catch(() => null);
  if (isGuestAgentFor(tokens, meta))
    throw new Error(`${agent.name} belongs to a guest (or the token list can't be read); guests' agents never get extra folders`);

  let next;
  if (command === "add") {
    const wanted = { path: path.resolve(folder), readonly: Boolean(opts.ro) };
    let entry;
    try {
      // Canonical first: `add` writes realpaths, which docker-run then requires.
      entry = { path: checkMounts([{ ...wanted }], { home: host.home, env })[0].path, readonly: wanted.readonly };
    } catch (error) {
      if (error instanceof MountError) throw new Error(`refused: ${error.message}`);
      throw error;
    }
    const canonicalOf = (e) => {
      try {
        return check(e).path;
      } catch {
        return e.path;
      }
    };
    const same = listed.find((e) => canonicalOf(e) === entry.path);
    if (same && same.readonly === entry.readonly) {
      io.out(`${agent.name} already has ${entry.path}${entry.readonly ? " (read-only)" : ""}`);
      return 0;
    }
    if (same)
      throw new Error(
        `${agent.name} already has ${entry.path} ${same.readonly ? "read-only" : "read-write"}; remove it first to add it ${entry.readonly ? "read-only" : "read-write"}`,
      );
    if (listed.length >= MAX_MOUNTS) throw new Error(`${agent.name} already has ${MAX_MOUNTS} extra folders`);
    next = [...listed, entry];
    try {
      // The whole list as docker-run will check it: nesting within it and with other agents' folders.
      checkNotNested(checkMounts(next, checkOpts), otherAgentsMounts(file));
    } catch (error) {
      if (error instanceof MountError) throw new Error(`refused: ${error.message}`);
      throw error;
    }
    io.out(`added ${entry.path}${entry.readonly ? " (read-only)" : ""} to ${agent.name}`);
  } else {
    const wanted = path.resolve(folder);
    const canonicalOf = (e) => {
      try {
        return checkMounts([e], { home: host.home, env })[0].path;
      } catch {
        return null;
      }
    };
    const target = canonicalOf({ path: wanted });
    next = listed.filter((e) => e.path !== folder && e.path !== wanted && (target === null || canonicalOf(e) !== target));
    if (next.length === listed.length) throw new Error(`${agent.name} has no extra folder ${folder} (see \`buzz-host mounts ${selector}\`)`);
    io.out(`removed ${folder} from ${agent.name}`);
  }
  // Comments in a hand-edited file are not kept: the file is rewritten as a plain list.
  await host.fs.writeFile(file, formatMountsFile(next), { mode: 0o600 });
  await host.fs.chmod(file, 0o600);
  if (command === "add") {
    io.out(`restart it to apply: buzz-host restart ${agent.name}`);
    return 0;
  }
  // A removed folder stays mounted in a running box until it restarts.
  const state = await host.services.status(agent.pubkey).catch(() => "unknown");
  if (!RUNNING.has(state)) {
    io.out(`${agent.name} isn't running (${state}); it starts without the folder`);
    return 0;
  }
  if (opts["no-restart"]) {
    io.err(`WARNING: ${agent.name} is running and still has ${folder} mounted until it restarts: buzz-host restart ${agent.name}`);
    return 0;
  }
  try {
    await host.services.restart(agent.pubkey);
  } catch (error) {
    io.err(`WARNING: ${agent.name} still has ${folder} mounted: restarting it failed (${error.message}). Run: buzz-host restart ${agent.name}`);
    return 1;
  }
  io.out(`restarted ${agent.name} (${state} -> ${await host.services.status(agent.pubkey).catch(() => "unknown")}), so it no longer has the folder`);
  return 0;
}
