// `buzz-host mounts <agent> [list] | add <path> | rm <path>`: the extra
// read-write folders one of the owner's Docker-sandboxed agents gets
// (server/sandbox/extra-mounts.mjs explains the rules). This command and a
// hand edit of the file set them (no chat command, and no RPC but the
// owner's own admin fs.write, writes sandbox-mounts). The change applies at
// the agent's next start.

import path from "node:path";
import { checkMount, checkNotNested, MAX_MOUNTS, MOUNTS_FILE, MountError, otherAgentsMounts, parseMountsFile } from "../server/sandbox/extra-mounts.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const MOUNTS_USAGE = `Usage: buzz-host mounts <agent> [list] [--json]
       buzz-host mounts <agent> add <folder>
       buzz-host mounts <agent> rm <folder>

Extra read-write folders for a Docker-sandboxed agent (name, or a pubkey prefix
of 4+ hex digits). Each folder is mounted at the same path inside the box, next
to /workspace, so e.g. a wiki in ~/Notes is /home/<you>/Notes in both places.
The agent sees the list in $BUZZ_SANDBOX_EXTRA_MOUNTS.

A folder must be a directory inside your home folder, and is refused (after
resolving symlinks and ..) when it is your home folder itself, sits in a hidden
folder directly in it (~/.ssh, ~/.claude, ~/.config, ~/.local, ~/.gnupg, ...),
or is, sits in or contains ~/Library, ~/bin, ~/Applications, ~/buzz-agents,
~/buzz-sandboxes, buzz-host's own folders or a Docker socket, or is nested in
(or around) another agent's extra folder. Only the owner's own agents get
extra folders, never a guest's.

The agent can change anything in these folders. Don't give it one holding
code you run outside the box (scripts, a source checkout you deploy, git
hooks) unless you mean to.

The list lives in ~/.local/share/buzz-host/agents/<pubkey>/${MOUNTS_FILE}
(one path per line, # comments). Restart the agent to apply a change:
  buzz-host restart <agent>

Options:
  --json   (list) Print {agent, file, mounts[]}
  -h, --help`;

export async function runMounts(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json"] });
  if (opts.help || !positional.length) {
    io.out(MOUNTS_USAGE);
    return opts.help ? 0 : 2;
  }
  const [selector, command = "list", folder, ...rest] = positional;
  if (!["list", "add", "rm"].includes(command)) throw new UsageError(`unknown mounts command "${command}" (list, add or rm)`);
  if (command === "list" ? folder !== undefined : folder === undefined) throw new UsageError(command === "list" ? "list takes no folder" : `${command} needs a folder`);
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
  const agent = await host.findAgent(selector);
  const dir = path.join(host.paths.agents, agent.pubkey);
  const file = path.join(dir, MOUNTS_FILE);
  const text = await host.fs.readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const listed = parseMountsFile(text);
  const env = { ...host.env, HOME: host.home };
  const check = (p) => checkMount(p, { home: host.home, env });

  if (command === "list") {
    const rows = listed.map((p) => {
      try {
        return { path: p, canonical: check(p), ok: true };
      } catch (error) {
        return { path: p, ok: false, error: error.message };
      }
    });
    if (opts.json) printJson(io, { agent: { pubkey: agent.pubkey, name: agent.name }, file, mounts: rows });
    else if (!rows.length) io.out(`${agent.name}: no extra folders`);
    else for (const r of rows) io.out(r.ok ? r.canonical : `${r.path}  REFUSED: ${r.error} (the agent won't start until it is removed)`);
    return 0;
  }

  if (agent.runner !== "docker") throw new Error(`${agent.name} runs on the ${agent.runner} runner; extra folders are only for Docker-sandboxed agents (a host agent already sees your files)`);
  const meta = JSON.parse(await host.fs.readFile(path.join(dir, "meta.json"), "utf8"));
  if (meta.createdByTokenId) throw new Error(`${agent.name} belongs to a guest; guests' agents never get extra folders`);

  let next;
  if (command === "add") {
    let canonical;
    try {
      canonical = check(path.resolve(folder));
      checkNotNested([canonical], otherAgentsMounts(file));
    } catch (error) {
      if (error instanceof MountError) throw new Error(`refused: ${error.message}`);
      throw error;
    }
    const known = listed.map((p) => {
      try {
        return check(p);
      } catch {
        return p;
      }
    });
    if (known.includes(canonical)) {
      io.out(`${agent.name} already has ${canonical}`);
      return 0;
    }
    if (listed.length >= MAX_MOUNTS) throw new Error(`${agent.name} already has ${MAX_MOUNTS} extra folders`);
    next = [...listed, canonical];
    io.out(`added ${canonical} to ${agent.name}`);
  } else {
    const wanted = path.resolve(folder);
    const canonicalOf = (p) => {
      try {
        return check(p);
      } catch {
        return null;
      }
    };
    const target = canonicalOf(wanted);
    next = listed.filter((p) => p !== folder && p !== wanted && (target === null || canonicalOf(p) !== target));
    if (next.length === listed.length) throw new Error(`${agent.name} has no extra folder ${folder} (see \`buzz-host mounts ${selector}\`)`);
    io.out(`removed ${folder} from ${agent.name}`);
  }
  // Comments in a hand-edited file are not kept: the file is rewritten as a plain list.
  await host.fs.writeFile(file, next.length ? `${next.join("\n")}\n` : "", { mode: 0o600 });
  await host.fs.chmod(file, 0o600);
  io.out(`restart it to apply: buzz-host restart ${agent.name}`);
  return 0;
}
