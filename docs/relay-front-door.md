# Relay front door (for sandboxed agents)

Sandboxed (Docker) agents reach the relay through its public name today, which
needs a public entrance such as Tailscale Funnel. The sandbox relay forwarder
(`install-relay-forwarder.sh`) lets them reach it on this host instead, but it
only pipes bytes to a TLS **front door on this host's loopback**. This page
sets that front door up.

The front door is a small Caddy server, run as its own system service:

- It listens on `127.0.0.1:<port>` only. Without `--port`, the installer takes
  the first free port from 18449 up (checked on every address, since another
  service may hold the same port on the tailnet IP) and prints it; a re-run
  keeps the installed one while it is running or its port is free. If the port
  changes anyway, the installer says so and prints the
  `install-relay-forwarder.sh 127.0.0.1:<new port>` re-run the forwarder needs.
  Nothing outside this machine can reach it, and only
  the forwarder sends it traffic.
- It serves the relay's real certificate for `<relay-name>` (the relay's
  `*.ts.net` name), fetched from tailscaled, so agents dialing
  `wss://<relay-name>` see a valid certificate and sign in exactly as they do
  over the public name.
- It forwards to the relay (`127.0.0.1:3000` by default) and nothing else.
  `/pair` and `/_buzz-host`, which the public name sends to buzz-host's own
  listeners, answer 404 here.
- It deletes any incoming `Tailscale-*` and `Tailscale_*` header (some servers
  read underscores as dashes; recent Caddy drops underscore headers by itself
  too, the explicit rule keeps that if the default changes) and never adds
  identity headers, so no agent can pass itself off as a tailnet user. It
  answers one path of its own, `/_relay-front-door/header-check`, which the
  check script uses to prove forged identity headers are gone; that path never
  reaches the relay.
- It runs as its own user (`buzz-relay-front-door`) with no capabilities, a
  read-only system, and network access limited to this machine's loopback; it
  can't make outside connections. (systemd filters by address, not port, so
  on loopback it is not limited to the relay's port; see Notes.) Its service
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
already uses it, the installer stops, changes nothing, and prints which file
sets it and how to clear it.

What that permission means: `buzz-relay-front-door` can ask tailscaled for the
certificate **and its private key** for any name tailscaled can issue one for
on this node (the same `*.ts.net` names Tailscale Serve and Funnel use), and
can make tailscaled request or renew one from Let's Encrypt. Whoever can run
code as that user can therefore present this node's `*.ts.net` certificate.
That is acceptable here because:

- The front door has to hold that key anyway: terminating TLS as
  `<relay-name>` is the whole job, and the name the relay uses is one of those
  names.
- It's a dedicated system user with no login shell that runs only this Caddy,
  with no capabilities, a read-only system, no admin API, and no network
  beyond loopback, so it can't send the key off the machine directly.
- The key only proves the name to TLS clients; it is not a Tailscale node or
  auth key, so it can't join the tailnet, act as this node, or change Serve,
  Funnel or ACLs. Using it to impersonate the name would also need control of
  the traffic between a client and this node.
- root and tailscaled on this machine already hold the same key; this adds
  one more holder on the same machine, not a new kind of access.

## Steps (owner, in order)

Run these from a buzz-host checkout that has this page. Each `sudo` asks for
your password; nothing else is needed.

0. **Install Caddy** (once). On Arch: `sudo pacman -S caddy`. Leave Caddy's own
   `caddy.service` off; the front door has its own service.
1. **Install the front door:**
   `sudo server/sandbox/install-relay-front-door.sh <relay-name>`
   It checks that tailscaled can issue a certificate for `<relay-name>`, picks
   a free port (or takes `--port <port>`, which must be free), then prints the
   port and each thing it changed. Other option: `--relay 127.0.0.1:<port>`
   (default `127.0.0.1:3000`). Running it again changes nothing.
   **Run it from a local terminal, or under `tmux`/`nohup` if you are on SSH:**
   its last step restarts tailscaled, which drops an SSH session that runs
   over Tailscale (Tailscale SSH or plain SSH to the tailnet address). The
   installer has finished its work by then; reconnect and carry on with step 2.
2. **Check it** (no sudo): `server/sandbox/check-relay-front-door.sh <relay-name>`
   (it reads the installed port; `--port <port>` overrides it). It connects to
   `127.0.0.1:<port>` but asks for `https://<relay-name>/` (curl
   `--connect-to`), so the Host header is the bare name, exactly as agent
   traffic sends it; a multi-tenant relay picks its community by that name. It
   checks that the port is loopback only, the certificate is valid, the relay
   answers its NIP-11 document, `/pair` and `/_buzz-host` are 404, and forged
   `Tailscale-User-Login` / `Tailscale_User_Login` headers are deleted. If
   tailscaled was just restarted, wait a few seconds first.
3. **Install (or refresh) the sandbox egress filter:**
   `sudo server/sandbox/install-firewall.sh`
4. **Point the forwarder at the front door:**
   `sudo server/sandbox/install-relay-forwarder.sh 127.0.0.1:<port>`
   with the port step 1 printed. It refuses an address nothing listens on. If
   ufw is active it also adds one rule (see "Host firewall" below); for
   firewalld or another firewall that drops incoming traffic by default it
   prints the rule to add instead.
5. **Test from a throwaway container** before touching the agents:
   ```sh
   docker run --rm --network buzz-sandbox --add-host <relay-name>:172.30.0.1 \
     curlimages/curl -sS -m 8 https://<relay-name>/ -H 'Accept: application/nostr+json'
   ```
   It should print the relay's NIP-11 JSON. A timeout means something still
   drops the traffic (a host firewall, see below); `no community is configured
   for this host` or a certificate error means the front door, not the path to
   it (run step 2 again).
6. **Restart sandboxed agents**, so their new containers use the local path.
7. **Verify:**
   - `docker exec <agent-container> getent hosts <relay-name>` shows
     `172.30.0.1`.
   - The agent connects and answers as usual.
   - `sudo nft list chain inet buzz_sandbox relay_forwarder` shows the accept
     rule's counter going up.
   - `journalctl -u buzz-relay-front-door` shows no certificate errors.

## When the forwarder starts or stops

The forwarder's socket starts at boot, after the sandbox filter and before
Docker, so agents started at boot use it.

An agent's path to the relay is fixed when its container is created: `docker-run`
adds the relay's local address (`--add-host`) only if the socket is active at that
moment. Every start of an agent makes a new container (the old one is deleted,
never reused), so restarting the agent is all it takes. A running one doesn't
switch by itself:

- **The forwarder comes up later:** running agents keep working over the public
  name. Restart them to move them to the local path.
- **The forwarder goes away** (stopped, failed, `--remove`): agents started while
  it was on lose the relay and keep retrying the local address. Start the
  forwarder again (`sudo systemctl start buzz-sandbox-relay.socket`; they
  reconnect by themselves), or restart them to go back to the public name. If
  the public name is off too (no Funnel), only the first helps.

Restart one agent with `buzz-host restart <agent>`.

If the forwarder is installed but off, or on while the front door behind it doesn't
answer, `buzz-host doctor` warns. It also warns when the firewall was flushed while
the forwarder is on: the sandbox filter is gone, or (found only while a sandboxed
agent runs) the forwarder's opening in it is. If it is off, each
sandboxed agent logs one line when it starts without it (`buzz-host logs <agent>`).

**Off after every reboot?** The first version of the socket unit didn't start after
a reboot: it waited for the filter, which starts later than sockets do, so systemd
dropped it (`journalctl -b | grep 'ordering cycle'` shows it). Run step 4 again
from an updated checkout, with the same port, then restart the sandboxed agents.
The installer replaces the unit and removes its old start link.

**Updated units.** A buzz-host update never changes the installed filter and
forwarder units. To move to newer ones, run steps 3 and 4 again from an updated
checkout (with the same port). Open relay connections of sandboxed agents drop for
a moment and come back by themselves. The older units keep working, also together
with a newer one of the other.

## Host firewall (ufw and others)

The sandbox filter (`inet buzz_sandbox`) opens 172.30.0.1:443 by accepting it
in its own chain. A host firewall such as ufw keeps its own chains, and with
an INPUT policy of drop (ufw's default) it drops the same packets there: in
nftables a drop in any chain is final, whatever another table accepted. The
containers then time out reaching the relay, and sandboxed agents restart
with "relay websocket error".

So when ufw is active, `install-relay-forwarder.sh` adds exactly this rule
(before it starts the forwarder socket), and `--remove` deletes it, but only
while it carries the `buzz-sandbox-relay` comment: the same rule added by hand
without that comment is left alone:

```sh
ufw allow in on buzzsbx0 to 172.30.0.1 port 443 proto tcp comment buzz-sandbox-relay
```

That is safe to leave in place: it only lets TCP 443 to the bridge gateway in
from the sandbox bridge, and `inet buzz_sandbox` still drops that traffic
unless `buzz-sandbox-relay.socket` is active (its `relay_forwarder` chain is
empty otherwise). The ufw rule adds no opening of its own; it stops ufw from
closing the one the forwarder controls.

For firewalld, or any other firewall whose input chain drops by default (plain
iptables or nftables), the installer changes nothing and prints a warning with
the equivalent rule (allow TCP to 172.30.0.1:443 arriving on `buzzsbx0`). Add
it the way that firewall keeps its rules, then run the container test (step 5).

## Undo

1. `sudo server/sandbox/install-relay-forwarder.sh --remove` (also deletes
   the ufw rule, if it added one)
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
- The service's network rules (`IPAddressDeny=any`, `IPAddressAllow=localhost`)
  match addresses only, so the Caddy process could connect to any port on this
  machine's loopback, not just the relay's. systemd has no unit option that
  filters outgoing connections by port (`SocketBindAllow=` limits the ports a
  service listens on, not the ones it connects to); doing it in nftables would
  mean this installer managing firewall rules, which it deliberately doesn't.
  Caddy's config only proxies to the relay and has no admin API, so this only
  matters if the Caddy process itself is compromised, and then it can reach
  what any unprivileged local process can.
- Only `*.ts.net` relay names are supported, since the certificate comes from
  tailscaled.
