// buzz-host command line (bin/buzz-host runs this with the bundle's Node).
// Each subcommand is one entry in COMMANDS: { summary, run(argv) -> exit code }.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runClaudeToken } from "./claude-token.mjs";
import { runDesktop } from "./desktop.mjs";
import { runDevicesCommand } from "./devices.mjs";
import { runDoctor } from "./doctor.mjs";
import { createHost, stdio, UsageError } from "./host.mjs";
import { runInviteLink } from "./invite-link.mjs";
import { runDown, runRestart, runStatus } from "./lifecycle.mjs";
import { runLinksCommand } from "./links.mjs";
import { runLogs } from "./logs.mjs";
import { runMounts } from "./mounts.mjs";
import { runPair } from "./pair.mjs";
import { runRuntimesCommand } from "./runtimes.mjs";
import { runTokensCommand } from "./tokens.mjs";
import { formatHuman, parseUpArgs, up, UP_USAGE } from "./up.mjs";
import { runUpdate } from "./update.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function bundleVersion() {
  return (await fs.readFile(path.join(root, "VERSION"), "utf8").catch(() => "dev")).trim() || "dev";
}

/** A management command: `run(argv, host, io)` -> exit code, with the real host and stdio unless `ctx` supplies them. */
const managed = (summary, run) => ({
  summary,
  run: (argv, ctx = {}) => run(argv, ctx.host ?? createHost(), ctx.io ?? stdio()),
});

export const COMMANDS = {
  up: {
    summary: "Install/upgrade this bundle, start buzz-host, print URL + token (--json for scripts)",
    async run(argv) {
      const opts = parseUpArgs(argv);
      if (opts.help) {
        process.stdout.write(`${UP_USAGE}\n`);
        return 0;
      }
      const outcome = await up(opts);
      process.stdout.write(opts.json ? `${JSON.stringify(outcome.result)}\n` : formatHuman(outcome));
      return 0;
    },
  },
  update: {
    summary: "Install the latest release (doctor-checked, auto-rollback), then restart agents once idle; --check, --rollback, --enable-auto/--disable-auto, --migrate-from-git",
    run: (argv) => runUpdate(argv),
  },
  down: managed("Stop buzz-host and its agents (or one agent)", runDown),
  restart: managed("Restart buzz-host (--agents: and every agent; or restart one agent)", runRestart),
  status: managed("Show buzz-host and agent unit states, URL and version", runStatus),
  pair: managed("Print the URL, token and pairing URL for connecting a device (--qr for a QR code)", runPair),
  tokens: managed("Manage access tokens: create | create-admin | create-delegate | list | revoke", runTokensCommand),
  "invite-link": managed("Print the Buzz app link for a community invite, with the relay's iroh route when the gateway runs", runInviteLink),
  devices: managed("Devices approved for this machine's iroh gateway: list | pending | approve | remove | rename", runDevicesCommand),
  links: managed("Manage peer host links for cross-machine delegation: add | list | test | update | remove", runLinksCommand),
  runtimes: managed("Custom runtimes (any ACP CLI): add | list | show | rm | enable | disable | secret | test", runRuntimesCommand),
  logs: managed("Show buzz-host's log, or one agent's", runLogs),
  mounts: managed("Extra folders (read-write or --ro) for a Docker-sandboxed agent: list | add | rm", runMounts),
  "claude-token": managed("Store the long-lived `claude setup-token` sign-in for Claude agents: set | clear | status", runClaudeToken),
  desktop: managed("Agent desktops: install-driver (cua-driver for this CPU, checksum-pinned)", runDesktop),
  doctor: managed("Check runtimes, sign-ins, ports, linger and install state", runDoctor),
  version: {
    summary: "Print this bundle's version",
    async run() {
      process.stdout.write(`${await bundleVersion()}\n`);
      return 0;
    },
  },
};

export function usage() {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return [
    "Usage: buzz-host <command> [options]",
    "",
    "Commands:",
    ...Object.entries(COMMANDS).map(([name, cmd]) => `  ${name.padEnd(width)}  ${cmd.summary}`),
    "",
    "Run `buzz-host <command> --help` for a command's options.",
    "",
  ].join("\n");
}

export async function main(argv) {
  const [name, ...rest] = argv;
  if (!name || name === "-h" || name === "--help" || name === "help") {
    process.stdout.write(usage());
    return name ? 0 : 2;
  }
  if (name === "--version" || name === "-V") return COMMANDS.version.run([]);
  const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) {
    process.stderr.write(`buzz-host: unknown command "${name}"\n\n${usage()}`);
    return 2;
  }
  return cmd.run(rest);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`buzz-host: ${error.message}\n`);
      process.exit(error instanceof UsageError ? 2 : 1);
    },
  );
}
