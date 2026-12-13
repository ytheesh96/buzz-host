# Relay front door (for sandboxed agents)

Sandboxed (Docker) agents reach the relay through its public name today, which
needs a public entrance such as Tailscale Funnel. The sandbox relay forwarder
(`install-relay-forwarder.sh`) lets them reach it on this host instead, but it
only pipes bytes to a TLS **front door on this host's loopback**. This page
sets that front door up.

The front door is a small Caddy server, run as its own system service:

- It listens on `127.0.0.1:<port>` only (default 8449). Nothing outside this
  machine can reach it, and only the forwarder sends it traffic.
- It serves the relay's real certificate for `<relay-name>` (the relay's
  `*.ts.net` name), fetched from tailscaled, so agents dialing
  `wss://<relay-name>` see a valid certificate and sign in exactly as they do
  over the public name.
- It forwards to the relay (`127.0.0.1:3000` by default) and nothing else.
  `/pair` and `/_buzz-host`, which the public name sends to buzz-host's own
  listeners, answer 404 here.
- It deletes any incoming `Tailscale-*` header and never adds identity headers,
  so no agent can pass itself off as a tailnet user.
- It runs as its own user (`buzz-relay-front-door`) with no capabilities, a
  read-only system, and network access limited to this machine's loopback; it
  can't make outside connections. Its service
  (`buzz-relay-front-door.service`) is separate from buzz-host's units, so
  buzz-host updates and auto-deploys never change or restart it.

Tailscale Serve and Funnel are not changed. The public name keeps working the
whole time, so agents that aren't moved over (and people outside) are not
affected.

## Certificate and renewal

tailscaled already holds the `*.ts.net` certificate the public name uses and
renews it with Let's Encrypt on its own. Caddy asks tailscaled for it over
tailscaled's local socket when a connection comes in (Caddy's built-in
`get_certificate tailscale`), so a renewed certificate is picked up with no
restart and no timer.

tailscaled only hands certificates to root, plus one other user named in its
`TS_PERMIT_CERT_UID` setting. The installer sets that, once, to
`buzz-relay-front-door` in a separate systemd drop-in
(`/etc/systemd/system/tailscaled.service.d/50-buzz-relay-front-door.conf`), and
restarts tailscaled so it takes effect. That restart drops Tailscale (and
Funnel) for a few seconds; it comes back by itself, with the same Serve and
Funnel settings. `TS_PERMIT_CERT_UID` holds one user only: if something else
already uses it, the installer stops and changes nothing.

## Steps (owner, in order)

Run these from a buzz-host checkout that has this page. Each `sudo` asks for
your password; nothing else is needed.

0. **Install Caddy** (once). On Arch: `sudo pacman -S caddy`. Leave Caddy's own
   `caddy.service` off; the front door has its own service.
1. **Install the front door:**
   `sudo server/sandbox/install-relay-front-door.sh <relay-name>`
   It checks that the port is free and that tailscaled can issue a certificate
   for `<relay-name>`, then prints each thing it changed. Options:
   `--port <port>` (default 8449), `--relay 127.0.0.1:<port>` (default
   `127.0.0.1:3000`). Running it again with the same options changes nothing.
2. **Check it** (no sudo): `server/sandbox/check-relay-front-door.sh <relay-name>`
   (add `--port <port>` if you changed it). It connects to `127.0.0.1` as
   `<relay-name>` and checks that the port is loopback only, the certificate
   is valid, the relay answers its NIP-11 document, and `/pair` and
   `/_buzz-host` are 404. If tailscaled was just restarted, wait a few seconds
   first.
3. **Install (or refresh) the sandbox egress filter:**
   `sudo server/sandbox/install-firewall.sh`
4. **Point the forwarder at the front door:**
   `sudo server/sandbox/install-relay-forwarder.sh 127.0.0.1:8449`
   (use your port if you changed it).
5. **Restart sandboxed agents**, so their new containers use the local path.
6. **Verify:**
   - `docker exec <agent-container> getent hosts <relay-name>` shows
     `172.30.0.1`.
   - The agent connects and answers as usual.
   - `sudo nft list chain inet buzz_sandbox relay_forwarder` shows the accept
     rule's counter going up.
   - `journalctl -u buzz-relay-front-door` shows no certificate errors.

## Undo

1. `sudo server/sandbox/install-relay-forwarder.sh --remove`
2. Restart sandboxed agents (they go back to the public name).
3. `sudo server/sandbox/install-relay-front-door.sh --remove`

`--remove` stops and deletes the service, its config, its state and its user,
and the tailscaled drop-in. tailscaled isn't restarted; the setting it still
holds names a user that no longer exists, so nothing can use it, and it is gone
after tailscaled's next restart. Caddy itself stays installed
(`sudo pacman -R caddy` removes it).

## Notes

- Every sandboxed agent reaches the relay from the same address (this host's
  loopback). The relay sees one client address for all of them.
- This front door is for the sandbox forwarder only. The iroh gateway
  (`docs/iroh-gateway.md`) needs a front door that also routes `/pair` and
  `/_buzz-host`, so don't point it at this one.
- Only `*.ts.net` relay names are supported, since the certificate comes from
  tailscaled.
