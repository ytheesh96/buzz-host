// `buzz-host devices list|pending|approve|remove|rename`: the devices approved
// for this machine's iroh gateway (server/gateway-devices.mjs). The owner's
// Buzz app does the same through the admin-only gateway.devices.* RPCs.

import { approveDevice, displayLabel, listDevices, removeDevice, renameDevice } from "../server/gateway-devices.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const DEVICES_USAGE = `Usage: buzz-host devices <command> [options]

Devices approved to use this machine's iroh gateway (docs/iroh-gateway.md).
A device that isn't approved yet shows up as pending once it tries to connect;
its Buzz app shows the same device code (the first 12 characters of its node id,
like abcd-ef01-2345; the dashes are optional when you type it).

Commands:
  list                       Approved devices and the waiting ones
  pending                    Only the devices waiting for approval, newest first
  approve <code|node id> [--label <name>]
                             Approve a waiting device by its code, or any device by its
                             full node id (also before it has connected)
  remove <code|node id|name> Remove an approved device; with enforcement on, its
                             connection closes within about 5 seconds
  rename <code|node id|name> <new name>
                             Rename an approved device

Every command takes --json. Changes apply without restarting the gateway.
Whether the list is enforced depends on how the gateway was installed
(server/install-iroh-gateway.sh --allow-mode log|enforce); \`list\` says which.`;

const MODE_TEXT = {
  "not-installed": "The iroh gateway isn't installed on this machine. Approvals are kept for when it is.",
  off: "The gateway has no allowlist yet: anyone with its address gets in. Approvals take effect once it's installed with --allow-mode log or enforce.",
  log: "Log-only mode: every device still gets in; unapproved ones are logged as \"would refuse\".",
  enforce: "Enforced: only approved devices get in.",
};

const when = (secs) => (secs ? new Date(secs * 1000).toISOString().replace("T", " ").slice(0, 16) : "never");

// Names come from the allow file, which can be edited by hand: never print
// its control or bidi characters to the terminal.
const name = (label) => displayLabel(label ?? "");

function printPending(io, pending) {
  if (!pending.length) {
    io.out("No devices are waiting for approval.");
    return;
  }
  io.out("Waiting for approval (newest first):");
  for (const p of pending)
    io.out(
      `  ${p.code}${p.description ? `  "${p.description.replaceAll('"', "'")}" (says the device${p.app ? `, app ${p.app}` : ""})` : ""}  first seen ${when(p.firstSeen)}  last seen ${when(p.lastSeen)}  ${p.refused} attempt${p.refused === 1 ? "" : "s"}  node id ${p.nodeId}`,
    );
  io.out("Approve one with: buzz-host devices approve <code> --label <name>");
}

export async function runDevicesCommand(argv, host, io) {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
    io.out(DEVICES_USAGE);
    return argv.length ? 0 : 2;
  }
  const [cmd, ...rest] = argv;
  const { opts, positional } = parseArgs(rest, { flags: ["json"], values: ["label"] });
  if (opts.help) {
    io.out(DEVICES_USAGE);
    return 0;
  }
  const ctx = { home: host.home, env: host.env, uid: host.uid };
  switch (cmd) {
    case "list":
    case "pending": {
      if (positional.length) throw new UsageError(`${cmd} takes no arguments`);
      const view = await listDevices(ctx);
      if (opts.json) {
        printJson(io, cmd === "pending" ? { gateway: view.gateway, pending: view.pending } : view);
        return 0;
      }
      if (cmd === "list") {
        io.out(MODE_TEXT[view.gateway.mode] ?? view.gateway.mode);
        io.out(`Allow file: ${view.gateway.allowFile}`);
        if (!view.devices.length) io.out("No approved devices.");
        else {
          io.out("Approved:");
          for (const d of view.devices)
            io.out(`  ${d.code}  ${name(d.label) || "(no name)"}  added ${d.added ?? "?"}  last seen ${when(d.lastSeen)}  node id ${d.nodeId}`);
        }
      }
      printPending(io, view.pending);
      return 0;
    }
    case "approve": {
      if (positional.length !== 1) throw new UsageError("give one device code or node id");
      const result = await approveDevice(ctx, positional[0], opts.label ?? "");
      if (opts.json) printJson(io, result);
      else {
        // The full id too: the 12-character code alone is cheap to imitate.
        io.out(`Approved ${result.code}${name(result.label) ? ` (${name(result.label)})` : ""}, node id ${result.nodeId}.`);
        if (result.mode !== "enforce" && result.mode !== "log") io.out(MODE_TEXT[result.mode]);
      }
      return 0;
    }
    case "remove": {
      if (positional.length !== 1) throw new UsageError("give one device code, node id or name");
      const result = await removeDevice(ctx, positional[0]);
      if (opts.json) printJson(io, result);
      else io.out(`Removed ${result.code}${name(result.label) ? ` (${name(result.label)})` : ""}.${result.mode === "enforce" ? " Its connection closes within about 5 seconds." : ""}`);
      return 0;
    }
    case "rename": {
      if (positional.length !== 2) throw new UsageError("give a device and its new name");
      const result = await renameDevice(ctx, positional[0], positional[1]);
      if (opts.json) printJson(io, result);
      else io.out(`Renamed ${result.code} to ${name(result.label) || "(no name)"}.`);
      return 0;
    }
    default:
      throw new UsageError(`unknown devices command "${cmd}"`);
  }
}
