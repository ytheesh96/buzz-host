// `buzz-host invite-link <relay invite>`: turns a community invite the relay
// minted (https://<name>/invite/<code>, or a buzz://join link) into the app
// link `buzz://join?relay=wss://<name>&code=…&iroh=<endpointAddr>`, with the
// relay's private iroh route when this machine runs the iroh gateway. A
// friend's app saves that route and reaches the relay over iroh, without the
// public name. Without gateway-addr.json the link is the plain app link.

import { communityInviteLink, gatewayAddrFiles, parseRelayInvite, readGatewayAddr, relayOnlyEndpointAddr } from "../server/discovery.mjs";
import { parseArgs, printJson, UsageError } from "./host.mjs";

export const INVITE_LINK_USAGE = `Usage: buzz-host invite-link <invite link> [--with-direct] [--json]

Print the Buzz app link for a community invite: paste the invite link Buzz
made (https://<relay>/invite/<code> or buzz://join?…). When this machine runs
the iroh gateway (buzz-host-iroh-gateway), the link also carries the gateway's
address (iroh=…), so the friend's app reaches the relay over iroh. Apps that
don't know iroh ignore it. The address is the gateway's current one: if it
changes, send a fresh link.

By default iroh= names only the gateway's node id and home relay, not this
machine's IP addresses (invites get forwarded); iroh connects through the
relay and then finds the direct path itself.

Options:
  --with-direct  Also put the gateway's direct IP addresses in iroh=
  --json         Print {link, relay, iroh, direct}
  -h, --help`;

export async function runInviteLink(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json", "with-direct"] });
  if (opts.help) {
    io.out(INVITE_LINK_USAGE);
    return 0;
  }
  if (positional.length !== 1) throw new UsageError("give one invite link");
  const invite = parseRelayInvite(positional[0]);
  if (!invite) throw new UsageError("not a community invite link (https://<relay>/invite/<code> or buzz://join?relay=…&code=…)");
  const found = await readGatewayAddr(gatewayAddrFiles({ env: host.env, home: host.home, uid: host.uid }), { warn: (line) => io.err(line) });
  const direct = Boolean(opts["with-direct"]);
  const endpointAddr = found && (direct ? found.endpointAddr : relayOnlyEndpointAddr(found.endpointAddr));
  const gateway = endpointAddr ? { nodeId: found.nodeId, endpointAddr } : null;
  const link = communityInviteLink(invite, gateway);
  if (opts.json) printJson(io, { link, relay: invite.relay, iroh: Boolean(gateway), direct: Boolean(gateway) && direct });
  else {
    io.out(link);
    if (!found) io.err("No iroh gateway address found (gateway-addr.json): the link has no iroh route.");
  }
  if (found && !gateway) io.err("The gateway's address names no home relay: the link has no iroh route (--with-direct includes its IP addresses).");
  return 0;
}
