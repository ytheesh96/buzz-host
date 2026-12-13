#!/bin/bash
# One-time, root: let sandboxed agents reach the relay on this host instead of
# through its public name.
#   sudo server/sandbox/install-relay-forwarder.sh <upstream-ip>:<port>   # install / update
#   sudo server/sandbox/install-relay-forwarder.sh --remove              # uninstall
#
# <upstream-ip>:<port> is the relay's TLS front door: something on this host
# that serves the relay's certificate and routes like the public name does,
# e.g. Tailscale Serve on this machine's tailnet IP (<tailnet-ip>:443) or a
# loopback reverse proxy (127.0.0.1:<port>). It must be an IP literal.
#
# Needs the egress filter (install-firewall.sh) from the same checkout, which
# carries the one allow rule for 172.30.0.1:443. docker-run only points agents
# at the forwarder while buzz-sandbox-relay.socket is active, so --remove (or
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
  echo "removed $socket (sandboxed agents use the relay's public name again; restart them to pick it up)"
  exit 0
fi

upstream="${1:-}"
ip="" port=""
if [[ "$upstream" =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}):([0-9]{1,5})$ ]]; then
  ip="${BASH_REMATCH[1]}" port="${BASH_REMATCH[3]}"
elif [[ "$upstream" =~ ^\[([0-9a-fA-F:]+)\]:([0-9]{1,5})$ ]]; then
  ip="${BASH_REMATCH[1]}" port="${BASH_REMATCH[2]}"
fi
if [[ -z "$ip" ]] || (( port < 1 || port > 65535 )); then
  echo "usage: $0 <upstream-ip>:<port> | [<ipv6>]:<port> | --remove" >&2
  exit 1
fi
if [[ "$ip" == 172.30.0.* ]]; then
  echo "the upstream must not be on the sandbox subnet" >&2
  exit 1
fi

systemctl is-active --quiet buzz-sandbox-firewall.service || {
  echo "buzz-sandbox-firewall.service is not active; run install-firewall.sh first" >&2
  exit 1
}
grep -q 'ip daddr 172.30.0.1 tcp dport 443' /etc/buzz-host/buzz-sandbox.nft || {
  echo "the installed egress filter has no forwarder rule; re-run install-firewall.sh from this checkout first" >&2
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
