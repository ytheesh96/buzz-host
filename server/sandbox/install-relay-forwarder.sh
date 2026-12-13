#!/bin/bash
# One-time, root: let sandboxed agents reach the relay on this host instead of
# through its public name.
#   sudo server/sandbox/install-relay-forwarder.sh <upstream-ip>:<port>   # install / update
#   sudo server/sandbox/install-relay-forwarder.sh --remove              # uninstall
#
# <upstream-ip>:<port> is the relay's TLS front door: a reverse proxy on this
# host's loopback (127.0.0.1:<port> or [::1]:<port>) that serves the relay's
# certificate and routes to the relay only. It must be an IP literal, and it
# must be loopback: Tailscale Serve on this machine's tailnet IP is refused,
# because connections from the forwarder reach Serve from this host's own
# tailnet address, so Serve would stamp the owner's Tailscale-User-Login on
# every sandboxed agent's requests. The front door must not forward to Serve
# either (see the README for what it needs).
#
# Needs the egress filter (install-firewall.sh) from the same checkout. Its
# port 443 opening is the chain relay_forwarder, which only
# buzz-sandbox-relay.socket fills, while it is active; without the socket
# (never installed, --remove, stopped) the port stays dropped. docker-run only
# points agents at the forwarder while the socket is active, so --remove (or
# stopping the socket) sends new agent containers back to the public name.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
dir="$(cd "$(dirname "$0")" && pwd)/firewall"
socket=buzz-sandbox-relay.socket
service=buzz-sandbox-relay.service
dropin_dir="/etc/systemd/system/$service.d"

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now "$socket" 2>/dev/null || true
  systemctl stop "$service" 2>/dev/null || true
  rm -f "/etc/systemd/system/$socket" "/etc/systemd/system/$service"
  rm -rf "$dropin_dir"
  systemctl daemon-reload
  # The socket's ExecStopPost already did this; make sure the opening is gone
  # even if the socket was never started from this checkout.
  nft flush chain inet buzz_sandbox relay_forwarder 2>/dev/null || true
  echo "removed $socket (sandboxed agents use the relay's public name again; restart them to pick it up)"
  exit 0
fi

upstream="${1:-}"
ip="" port="" family=""
if [[ "$upstream" =~ ^(([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})):([0-9]{1,5})$ ]]; then
  octets=("${BASH_REMATCH[@]:2:4}") port="${BASH_REMATCH[6]}" family=4
  # Rebuild in base 10, so "127.000.0.01" can't be read as octal anywhere.
  ip="$((10#${octets[0]})).$((10#${octets[1]})).$((10#${octets[2]})).$((10#${octets[3]}))"
  for octet in "${octets[@]}"; do
    (( 10#$octet <= 255 )) || ip=""
  done
elif [[ "$upstream" =~ ^\[([0-9a-fA-F:]+)\]:([0-9]{1,5})$ ]]; then
  ip="${BASH_REMATCH[1]}" port="${BASH_REMATCH[2]}" family=6
fi
# Base 10, so a leading zero ("0443") isn't read as octal.
[[ -n "$port" ]] && port=$((10#$port))
if [[ -z "$ip" ]] || (( port < 1 || port > 65535 )); then
  echo "usage: $0 <loopback-ip>:<port> | [::1]:<port> | --remove" >&2
  exit 1
fi
# Loopback only (127.0.0.0/8, ::1). Not the tailnet: Tailscale Serve would
# treat every sandboxed agent as this host's owner (Tailscale-User-Login).
if [[ "$family" == 4 && "$ip" != 127.* ]] || [[ "$family" == 6 && "$ip" != "::1" && "${ip,,}" != "0:0:0:0:0:0:0:1" ]]; then
  echo "the upstream must be a loopback address (127.0.0.1:<port> or [::1]:<port>): a TLS front door on this host that serves the relay only. Tailscale Serve and other tailnet or LAN addresses are refused" >&2
  exit 1
fi
if [[ "$family" == 6 ]]; then upstream="[$ip]:$port"; else upstream="$ip:$port"; fi

systemctl is-active --quiet buzz-sandbox-firewall.service || {
  echo "buzz-sandbox-firewall.service is not active; run install-firewall.sh first" >&2
  exit 1
}
grep -q 'ip daddr 172.30.0.1 tcp dport 443 jump relay_forwarder' /etc/buzz-host/buzz-sandbox.nft || {
  echo "the installed egress filter has no relay_forwarder chain; re-run install-firewall.sh from this checkout first" >&2
  exit 1
}
[[ -x /usr/lib/systemd/systemd-socket-proxyd ]] || { echo "/usr/lib/systemd/systemd-socket-proxyd not found" >&2; exit 1; }

install -m 644 "$dir/$socket" "/etc/systemd/system/$socket"
install -m 644 "$dir/$service" "/etc/systemd/system/$service"
install -d -m 755 "$dropin_dir"
cat > "$dropin_dir/upstream.conf" <<CONF
[Service]
Environment=BUZZ_SANDBOX_RELAY_UPSTREAM=$upstream
IPAddressAllow=$ip
CONF
chmod 644 "$dropin_dir/upstream.conf"
systemctl daemon-reload
systemctl enable "$socket"
systemctl restart "$socket"
systemctl try-restart "$service" || true
systemctl is-active --quiet "$socket"
echo "installed $socket -> $upstream (restart sandboxed agents so new containers use it)"
