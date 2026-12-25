# iroh gateway (optional, off by default)

`buzz-host-iroh gateway` gives people a private way to reach the relay over
iroh instead of a public entrance (such as Tailscale Funnel). It's a separate
process from buzz-host, with its own key and its own systemd user unit. buzz-host's
install, deploy and update never install or start it: you turn it on with
`server/install-iroh-gateway.sh` (below).

## What it does

The gateway is an iroh endpoint that accepts encrypted QUIC connections and
pipes every stream, byte for byte, to one loopback TCP address: the relay's
**TLS front door** on this machine (something that serves the relay's real
certificate and routes `/`, `/pair` and `/_buzz-host` the way the public name
does). It doesn't decrypt or rewrite anything:

- The client still opens TLS to `<relay-name>`, checks the real certificate,
  sends `Host: <relay-name>` and signs in (NIP-42 / NIP-98 / Blossom) for
  `wss://<relay-name>`. The relay can't tell the difference, so accounts,
  messages, media URLs and invites keep working.
- Only the first hop changes: instead of looking the name up in public DNS, the
  client sends the same bytes into an iroh connection to the gateway's node id.

## Security design

- **Own key, own node id.** The gateway's key (`iroh-gateway.key`, mode 0600)
  is separate from buzz-host's `iroh.key`, so it can be rotated or revoked on its
  own, and a gateway node id is never a buzz-host machine link.
- **Loopback target only.** `--target` must be `127.0.0.1:<port>` or
  `[::1]:<port>`. The gateway can't become a proxy to other hosts.
- **No public discovery.** Like buzz-host's bridge, it publishes nothing to
  DNS or pkarr. Its address is written to `gateway-addr.json` (in
  `$XDG_RUNTIME_DIR/buzz-host-gateway/`, mode 0700) for invites to carry.
  iroh relays (n0's by default, `BUZZ_MESH_IROH_RELAYS` to change) only forward
  encrypted QUIC. They see node ids, IP addresses, timing and volume, never
  content.
- **Optional allowlist** (`--allow-file <path>`): one node id per line, `#`
  comments allowed. iroh's handshake proves the peer's node id; any peer not in
  the file is closed (code 3, `not allowed`) before a single byte reaches the
  front door. The file is re-read on every new connection, before every new
  stream, and every 5 seconds while a connection is open, so adding or
  removing a friend's device needs no restart: a removed device's open
  connection, and every stream on it (a chat that's already connected
  included), is closed within about 5 seconds. A missing, unreadable or invalid
  file (one bad line is enough) admits **nobody**. Refused node ids are logged
  and listed as pending (see [Approved devices](#approved-devices)), so you can
  approve a friend's device without copying ids around. Without `--allow-file`, anyone who has the
  gateway's address can reach the front door. That's the same exposure as a
  public name, and the relay still requires sign-in and membership.
  The installer refuses an allowlist under `/tmp` or `/var/tmp` (the unit runs
  with `PrivateTmp=yes`, so it would never see the file and admit nobody), and
  warns if the file isn't yours or is group- or other-writable.
- **Optional separate ALPN** (`--alpn buzz-gateway/tls/1`): accept only this
  ALPN instead of `buzz-host/ws/1`. That keeps gateway traffic distinct from
  buzz-host machine links. Clients must then dial with the same ALPN
  (`buzz-host-iroh connect --alpn buzz-gateway/tls/1`). The default stays
  `buzz-host/ws/1`, because that's what existing dialers speak.
- **Resource bounds.** `--max-streams` (default 128) caps both concurrent
  connections and concurrent streams. `--max-streams-per-peer` (default 32 in
  gateway mode, never more than `--max-streams`) caps the concurrent streams of
  one node id across all its connections, and `--max-conns-per-peer` (default 4
  in gateway mode, never more than `--max-streams`) caps its concurrent
  connections. Set any of them with the installer flags of the same names (they
  land in `BUZZ_GATEWAY_ARGS` in `gateway.env`).
  The per-peer caps are not a defense against a hostile caller on its own:
  without `--allow-file`, node ids are free, so a caller can mint a new one per
  connection and get a fresh share each time. It only keeps one honest or
  allowlisted peer (a buggy client, a friend's device) from taking every
  stream or connection slot; the allowlist is the real protection.
  buzz-host's own bridge (machine links and desktops) keeps both per-peer caps
  at `--max-streams` by default, so a single `connect` process, which carries up
  to `--max-streams` local sockets as one node id, isn't limited by it.
  `handshake failed`, refused-stream and refused-connection log lines are
  limited to one per
  caller (IPv4 address, IPv6 /64, or relayed node id for handshakes; node id
  and reason for refusals) per minute, and 20 in total per minute each; the
  rest, including counts from callers that went quiet, go into one summary
  line per kind, at most once a minute (within about 5 seconds of the minute
  ending). The unit runs with `NoNewPrivileges`, `PrivateTmp` and
  `UMask=0077`.

## Approved devices

With an allowlist, each device (each Buzz app install: the app keeps one iroh
key per install) is approved once by the owner.

- **Modes** (`--allow-mode`, needs `--allow-file`): `enforce` (the default)
  refuses unlisted devices; `log` admits everyone and logs
  `would refuse <id> (... device code <code>)`, so you can see who'd be cut off
  before turning enforcement on. In log mode, a device removed from the list
  keeps its connection (`would close <id>` is logged once per connection).
  Without `--allow-file` nothing is checked or recorded, as before.
- **Pending list.** Both modes record every unlisted node id in
  `pending.json` next to the allow file (`--pending-file` to put it
  elsewhere): node id, first and last seen (unix seconds) and how many
  connections were refused (or would have been). No IP addresses. It keeps the
  64 ids, is written atomically, at most once a minute per id and at most 20
  times a minute overall; the log lines follow the same schedule. Node ids are
  free to make, so the overall cap is what keeps a caller that uses a new one
  per connection from flooding the disk or the log. Ids not seen for 7 days
  are dropped. When the list is full, the id that just connected is never the
  one dropped; ids not seen for 15 minutes go first (the longest unseen
  first), so old one-burst ids make room for devices that are retrying now.
  Among recently seen ids, one seen in more than two distinct minutes
  outlives every one-burst id; within each group the id seen in the fewest
  distinct minutes (counted up to 10), then the newest first sighting, then
  the latest to arrive, goes first, so a flood of fresh ids (even in the same
  second) can't push out a device that is waiting and retrying. The number of
  attempts doesn't count (a caller can pump it in one burst), and among recent
  ids reconnecting doesn't refresh an id's place. A real device that keeps
  retrying every few minutes is therefore likely to stay listed, but not
  guaranteed: someone flooding the gateway with many ids that each keep
  retrying for as long can still push it off, and a device that stops
  retrying for 15 minutes can be pushed off by any newcomer. The reliable path doesn't need the list: approve the device by its full
  node id, which its Buzz app can copy (see Approving). The same file keeps
  the last connection time of approved devices (`seen`). Only the gateway
  writes it.
- **Device hello.** A gateway with an allowlist also accepts the ALPN
  `buzz-gateway/hello/1`, before the allowlist check: the device opens one
  unidirectional stream (within 3 s; at most 8 hellos are read at once, so
  a flood of fresh node ids can't hold more connection slots than that)
  with a JSON object of at most 1 KiB,
  `{"description": "Work laptop — macOS", "app": "1.0.18"}`, and the gateway
  closes the connection. For a device that isn't approved, the description
  (at most 64 characters) and app version (32) are kept on its pending entry,
  after control, line-separator and bidi/format characters become spaces; a
  hello that comes first makes the entry with no attempt counted. The text is
  what the device *says* it is: it is shown next to the device code (Buzz uses
  it as the default name when approving) and never decides anything. Approval
  is always by node id. Each hello gets one journal line
  (`hello from device <code> (<description>, app <version>)`), limited to one
  per node id per minute and 20 a minute overall, like the refusal lines. A changed description is written within the overall
  20-a-minute cap; approved devices' hellos are ignored. Older apps send no
  hello, and older gateways refuse the ALPN (the app ignores that).
- **Pairing a device** (the usual way to add one). In Buzz, Machines → this
  machine → Your devices → "Add a device" shows a QR code and a link. The new
  device scans or opens it; both screens show the same 6-digit code; the owner
  checks they match, names the device and taps "Codes match". See
  [Pairing a device](#pairing-a-device).
- **Approving.** The device's Buzz app shows `This device: <code>` (the first
  12 characters of its node id, in groups of four: `abcd-ef01-2345`) and, while the gateway refuses it, that it's
  waiting for approval. The owner approves it in Buzz (Machines → this machine
  → Devices) or at a shell:
  ```sh
  buzz-host devices pending                       # waiting devices, newest first
  buzz-host devices approve <code> --label "Laptop"   # prints the full node id
  buzz-host devices list                          # approved + waiting, and the mode
  buzz-host devices rename <code|name> "Work laptop"
  buzz-host devices remove <code|name>
  ```
  `approve` takes the device code (all 12 characters, dashes optional, or a
  longer unique prefix of the node id; shorter prefixes are refused because
  node ids are free to make and an 8-character collision is cheap) of a
  *pending* device, or a full node id (also for a device
  that hasn't connected yet, or one that has dropped off a flooded pending
  list; it must be a real Ed25519 key, since one bad line would make the
  gateway refuse everyone). Ask the device's owner to copy the full node id
  from their Buzz app when the code isn't in the pending list.
  `rename` and `remove` take the same 12-character code, the full node id
  or the device's name. The app uses the owner-only RPCs
  `gateway.devices.list|approve|remove|rename` (admin sessions only: guest and
  delegate tokens are refused). Every change takes a lock, re-reads the file,
  checks every line is a node id (the gateway's rule), writes a private temp
  file and renames it over the list, so the gateway never sees a half-written
  file. Lines are `<node id>  # <name> · added <date>`; lines you wrote by
  hand are kept. A list with a line that isn't a node id is never written to:
  fix it by hand first. Changes apply without a restart (the list is re-read
  for every connection).
- **Rolling it out.** Install with `--allow-mode log` (it creates an empty
  `~/.config/buzz-host/gateway/allow` if there's none), let your own devices
  and friends' connect, approve them from the pending list, and watch the
  `would refuse` lines. When only unknown ids are left, re-run the installer
  with `--allow-mode enforce` (one gateway restart; the installer refuses
  `enforce` on the default list while it doesn't exist, and on any list it
  can't read, that has a line that isn't a node id, or that has no entries
  yet). Apps older than the
  per-install key get a new node id every launch and can't be approved, so
  wait until everyone has updated.
- **Removing a device** doesn't remove the person from the relay; to cut
  someone off fully, also remove their relay membership.

## Pairing a device

Approving by device code needs the device to knock first and the owner to
match 12 characters by eye. Pairing replaces that with a link or QR code and
a short code both screens show, the way phone pairing works.

1. **Offer** (owner only, `gateway.pair.start`, same auth as
   `gateway.devices.*`): buzz-host mints 32 random bytes with a 10-minute
   expiry and adds them to `pair-offers.json` next to the allow file (mode
   0600, written only by buzz-host, at most 4 open offers). It returns the
   secret once, the offer id (16 hex characters of
   `SHA-256("buzz-gateway/pair/1 offer\0" ‖ secret)`), and the gateway's
   route (node id and home relay, no IP addresses). The app puts the secret,
   a community invite and the route in one link, so a brand-new install needs
   nothing else.
2. **Claim**: the device dials the gateway on the ALPN `buzz-gateway/pair/1`
   (offered only with an allowlist, and before the allowlist check, so it
   works in enforce mode) and opens one bi-stream of newline-separated JSON.
   It picks a fresh 32-byte nonce and sends
   `{"offer": <id>, "proof": <base64url>, "commit": <base64url>, "description", "app"}`
   (at most 1 KiB), where
   `proof = HMAC-SHA256(secret, "buzz-gateway/pair/1 proof\0" ‖ gateway id ‖ device id)`
   (raw 32-byte node ids) and
   `commit = SHA-256("buzz-gateway/pair/1 commit\0" ‖ device nonce)`. The
   gateway refuses an unknown, expired, used (claimed by or confirmed for
   another device) or wrong offer with `{"status":"refused","reason":…}`.
   Otherwise it records the claim (device, commitment and its own fresh
   nonce) in `pair-claims.json` (written only by the gateway) and answers
   `{"status":"nonce","nonce":<base64url>}`. From then on the offer belongs to
   that device and commitment: the same device can come back with the same
   commitment (a dropped connection) and gets the same nonce; anything else
   is "used". The device then sends `{"reveal": <its nonce>}`; the gateway
   checks it against the commitment, stores it, and answers
   `{"status":"waiting"}`.
3. **Compare**: both screens show
   `HMAC-SHA256(secret, "buzz-gateway/pair/1 code\0" ‖ gateway id ‖ device id ‖ gateway nonce ‖ device nonce)`,
   its first 8 bytes as a big-endian number mod 1,000,000, as 6 digits. The
   device computes it once it has the gateway's nonce; buzz-host from the
   offer, the claim and the gateway's address (`gateway.pair.status`, which
   shows a claim only once its nonce is revealed). Each side's nonce is
   fixed before it sees the other's, so someone in the middle who holds the
   link can't search for keys that make the two codes match: each try is one
   in a million, and an offer takes one claim.
4. **Confirm** (`gateway.pair.confirm {offer, device, label}`): under the
   offers lock, buzz-host checks the offer is still open and held by that
   device, adds it to the allow file (the same locked write as
   `gateway.devices.approve`) and marks the offer used. Once the waiting
   gateway stream sees both, it replies
   `{"status":"approved","mac":<base64url>}` with
   `HMAC-SHA256(secret, "buzz-gateway/pair/1 approved\0" ‖ gateway id ‖ device id ‖ gateway nonce ‖ device nonce)`;
   the device saves the route only if the MAC checks out, so a node that
   merely appears in a link can't claim to have approved it.
   `gateway.pair.cancel` withdraws an offer, and a waiting device hears
   `{"status":"refused","reason":"cancelled"}`. A confirmed offer stays live
   until it would have expired, so a device whose connection dropped can
   come back with the same commitment and still get its approval; once an
   offer expires, buzz-host drops its secret and keeps only the id and state.

Limits: a dial while no offer is open is closed at once (reason `unknown`).
A connection must send its request and reveal within 4 s; until then it
holds one of 16 shared slots, and when all are taken the oldest is dropped
to make room, so silent connections can't keep a real device out. A proven device waits in its offer's own slot
(a newer stream for the same offer replaces an older one). Only failures
spend the budget of 20 answered refusals a minute (past it, failures are
dropped unanswered); a valid request is never counted or refused for it.
One journal line per attempt names the device code and the outcome, limited
per device like the other lines.

Nothing on the pairing path writes the allow file but the owner's confirm,
and the gateway never trusts the claim's description: it is display text.

### Sending a pairing to a person

The owner can also pair a community member's device without a link: Add a
device → Send to a person.

1. `gateway.pair.start {person, name}` binds the offer to the member's Nostr
   pubkey (`person` in `pair-offers.json`). A person offer lives 24 hours, is
   single use and can be cancelled; at most 16 are open (counted apart from
   link offers), and sending to the same person again replaces their open
   one. `gateway.pair.list` (owner only) lists these offers and their state
   for the owner's "Waiting for <name>…" rows.
2. The owner's app seals `{t: "buzz-person-pair/1", community, offer, secret,
   endpointAddr, expiresAt, recipient}` to the member with NIP-44 v2 (owner
   key → member key) and posts only the ciphertext in their DM. Buzz DMs are
   relay channels the relay can read, so the secret is never there in
   plaintext. The member's app shows its popup only when the sender is the
   community's owner or an admin and the ciphertext opens as one sealed by
   that sender, to this member, for this community.
3. On Allow the device runs the same exchange as above, but its reveal
   carries `"sig"`: a BIP-340 signature (hex) by the member's Nostr key over
   `SHA-256("buzz-gateway/pair/1 person\0" ‖ offer id (16 ASCII hex) ‖ gateway id ‖ device id ‖ gateway nonce ‖ device nonce)`.
   The gateway refuses a person offer's reveal without one and stores it in
   the claim (`personSig`); it doesn't check it.
4. buzz-host checks it every second against the offer's `person` (the
   gateway's nonce is fresh per claim, so a signature can't be replayed for
   another offer, device or session). A valid one confirms the offer with the
   label "<name>'s Mac" (or PC, from the device's description) the same way
   as `gateway.pair.confirm`, and the gateway sends `approved` with its MAC.
   A wrong one ends the offer (`refused`); the waiting device hears `expired`.
   A person offer is never confirmed by hand: there are no digits to compare.

### Invites that pair

When the owner makes a community invite in the app, the app also mints an
offer tied to it, and the invite link carries the offer:
`buzz://join?relay=…&code=…&iroh=<endpointAddr>&pair=<secret>&bind=invite`.

1. `gateway.pair.start {invite: {id, code, expiresAt}, relay, relayAuthor,
   members}` records the relay's invite id, a hash of its code, the
   community's relay URL and signing key, and a hash of every current
   member's pubkey (`membersAtMint`). The offer expires with the invite (at
   most 30 days for one that never expires), is single use, and at most 32 are
   open (counted apart from the others). buzz-host first reads the
   community's member list from that relay once: if it can't (no agent of
   this host there and unsigned reads refused, say), no offer is minted and
   the app shares the plain invite.
2. Revoking the invite in the app also calls `gateway.pair.cancel {invite:
   {id}}` (or `{code}`), which drops the offer: its link no longer pairs. The
   app retries a cancel that didn't go through and tells the owner if it
   still fails.
3. The invited person opens the link. Their app keeps the pairing aside and
   arms it only when the join dialog's claim of that link's code returns
   "joined" in this session (an account that was already a member, a declined
   join or a failed claim pairs nothing). A community with no saved route to
   that gateway asks "Pair this device?" before anything is dialed. The
   reveal carries `"sig"` (as for a person offer, by the key that joined),
   `"signer"` (that pubkey) and `"name"`; without the first two the gateway
   refuses it. The device never sends the member list.
4. buzz-host reads the community's current member list (kind 13534) from the
   recorded relay itself, over its HTTP API, signed as one of this host's
   agents in that community (the next one when the relay refuses one with
   401/403). It confirms only if the signature is by
   `signer`, the latest list is signed by `relayAuthor`, its id and signature
   check out, it is no older than the offer, it names `signer` now, and
   `signer` was not a member when the invite was made. The allow file entry
   records the member's pubkey (`· member <hex> ·`, `memberPubkey` in
   `gateway.devices.list`), and the label is "<profile name>'s Mac" (or PC)
   from the member's profile on that relay, never the name the device sent.
   If the relay can't be read, nothing is decided and it is read again
   10 s later; a claim still unread after 3 minutes is set aside as in 5.
   Person offers are decided before invite offers' relay reads, which run
   side by side.
5. A claim that fails these checks is set aside (`rejected`, by its gateway
   nonce): the gateway drops it and tells that device "wrong", and the offer
   stays open for whoever really joined. After 5 such claims the offer is
   refused. A device that proves the secret but never finishes its reveal
   doesn't hold an invite offer either: its claim is dropped when the
   handshake ends. A confirmed person or invite offer drops its secret five
   minutes after confirm.

The relay doesn't say which invite a member redeemed, so an invite meant for
several people pairs the first new member's device; the others can be sent a
pairing (above). `buzz-host invite-link` is unchanged: its links carry no
pairing offer.

## Why a separate unit

buzz-host restarts on every deploy. The gateway carries people's live chat
connections, so it must not restart with it. `server/buzz-host-iroh-gateway.service`
isn't part of the unit lists that `install.sh`, `deploy.sh` and auto-deploy
copy or restart. A deploy replaces the `buzz-host-iroh` file on disk, and the
running gateway keeps its old copy until the unit restarts.

`buzz-host update` does that itself: once the new version is up and passed its
checks, it restarts the gateway if it is running and its `buzz-host-iroh`
really changed. Open connections drop for a moment and the app reconnects. A
release with the same binary doesn't touch the gateway, nor does an update that
was rolled back; `buzz-host update --rollback` restarts it if the older version
has another binary. The unit file and `gateway.env` are never changed, and a
gateway that is stopped stays stopped. If the restart fails, the update stays
installed, and its output and `buzz-host doctor` say so.
Before it stops the old one, it checks that the new `buzz-host-iroh` starts and
knows every option the gateway runs with; if not, the old one keeps running and
the output and `doctor` say why.

To choose the moment yourself, set `BUZZ_HOST_RESTART_GATEWAY=0` for the update
(the daily one too). After that, and after a `deploy.sh` or auto-deploy (which
never restart the gateway), `buzz-host status` prints "gateway running an old
binary — restart when convenient". Restart it with
`systemctl --user restart buzz-host-iroh-gateway`.

## Turning it on

1. Have a loopback TLS front door for `<relay-name>`, on `127.0.0.1:<port>`
   (see `docs/relay-front-door.md`).
2. From a buzz-host checkout, as yourself (no sudo):
   ```sh
   server/install-iroh-gateway.sh --target 127.0.0.1:<port>
   # optional: --alpn buzz-host/ws/1 (default buzz-gateway/tls/1)
   #           --allow-file /home/<you>/.config/buzz-host/gateway/allow
   #           --allow-mode log|enforce   (see Approved devices)
   #           --max-streams <n> --max-streams-per-peer <n> --max-conns-per-peer <n>
   ```
   It copies `server/buzz-host-iroh-gateway.service` to
   `~/.config/systemd/user/`, writes `~/.config/buzz-host/gateway/gateway.env`
   (mode 600, in a 700 dir), enables and starts the unit, waits for its address
   and copies it to `~/.local/state/buzz-host/gateway-addr.json`. The key is
   created on first start in `~/.config/buzz-host/gateway/iroh-gateway.key`.
   Re-running it with the same settings changes nothing and doesn't restart
   the gateway; changed settings restart it once. `--print-env` shows the env
   file it would write. A `BUZZ_MESH_IROH_RELAYS=` line you added to the env
   file by hand is kept.
3. Logs: `journalctl --user -u buzz-host-iroh-gateway` (`endpoint <node id> (...) -> 127.0.0.1:<port>`).
   The live address is `$XDG_RUNTIME_DIR/buzz-host-gateway/gateway-addr.json`;
   the copy in `~/.local/state` is from the last install run.
4. Check from a machine off your network:
   ```sh
   buzz-host-iroh connect --addr <endpointAddr> --node-id <nodeId> [--alpn buzz-gateway/tls/1]
   # prints {"listen":"127.0.0.1:<p>",...}
   curl --connect-to <relay-name>:443:127.0.0.1:<p> https://<relay-name>/
   ```
   You should get the relay's NIP-11 document with a valid certificate.

Turning it off: `server/install-iroh-gateway.sh --remove` stops and disables
the unit and deletes the unit, the env file and the address copy. It keeps the
key, so a reinstall keeps the same node id; `--remove --purge` also deletes
`~/.config/buzz-host/gateway`: the key, `pending.json`, and the allowlist only
if it lives in that dir. An `--allow-file` anywhere else is left alone. It doesn't touch
buzz-host, its machine tunnel or the public name. Both need the systemd user
manager: over ssh without a login session the installer stops before changing
anything and says so.

## Invites that carry the route

- **Community invites.** `buzz-host invite-link <invite link>` takes the
  invite link Buzz made (`https://<relay-name>/invite/<code>` or a
  `buzz://join` link) and prints
  `buzz://join?relay=wss://<relay-name>&code=…&iroh=<endpointAddr>`, with
  the gateway's current address from `gateway-addr.json` (live file first,
  then the `~/.local/state` copy). By default `iroh` names only the
  gateway's node id and home relay URL, not its IP addresses, since invites
  get forwarded; iroh reaches the gateway through that relay and then
  hole-punches the direct path. `--with-direct` includes the IP addresses.
  A `gateway-addr.json` whose `endpointAddr` isn't a base64url
  `EndpointAddr` for its `nodeId` is ignored, with a warning. A recent Buzz
  app asks before saving the route, both when the person joins with that
  link and for a community it already has, and warns when the private
  address would change to another node. It saves the route only after the
  person says yes (and, on a first join, only once the join succeeds). Older apps ignore `iroh`. Without
  a gateway address, the link has no `iroh`. The app itself never adds a
  route to invites it mints: send the link this command prints.
- **Guest machine invites.** `tokens.create` (the app's Share dialog) and
  `buzz-host tokens create --json` also return
  `routes: [{type:"iroh", nodeId, endpointAddr}, {type:"wss", url}]` when
  `iroh-addr.json` exists. The app puts them in the `buzz-host-invite` DM.
  As with `invite-link`, `endpointAddr` names only the machine's node id and
  home relay URL, not its IP addresses (an address without a home relay
  gives no iroh route). `withDirect: true` (RPC) or `--with-direct` (CLI)
  includes the IP addresses.
  `hello` names this machine's own node as `irohNodeId` (while iroh runs).
  Anyone can DM an invite, and an iroh route answers for whatever URL the
  invite claims, so the guest's app first checks the invite over the
  TLS-checked wss URL and keeps the iroh route only when that `hello` names
  the same node (pinning it for later invites). If the wss URL can't be
  reached, a new machine is saved as its own "Unverified machine (node …)"
  entry, and a saved machine uses only its pinned node. Older hosts without
  `irohNodeId` work over wss as before. Without `iroh-addr.json` the result
  is the same as before.
- **Address refresh.** Not automatic yet. An invite carries the address of
  the moment. If it goes stale, the app falls back to the public name; send
  a fresh invite. `readGatewayAddr` / `readRoutes` in `server/discovery.mjs`
  are where a refresh source would plug in.
