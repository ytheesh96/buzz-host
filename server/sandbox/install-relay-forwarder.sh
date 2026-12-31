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
#
# A host firewall with its own INPUT drop (ufw's default) drops the same
# packets in its own chains, and a drop in any nftables/iptables chain is
# final. With ufw active, this installer adds (and --remove deletes) exactly
#   ufw allow in on buzzsbx0 to 172.30.0.1 port 443 proto tcp comment buzz-sandbox-relay
# --remove only deletes that rule while it carries that comment: the same rule
# added by hand without it (or with another comment) is left alone.
# For firewalld or another INPUT drop policy it prints the rule to add instead.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
dir="$(cd "$(dirname "$0")" && pwd)/firewall"
socket=buzz-sandbox-relay.socket
service=buzz-sandbox-relay.service
dropin_dir="/etc/systemd/system/$service.d"

# --- host firewall (tested on its own in sandbox.test.mjs) ---
# The one opening the forwarder needs in a host firewall: TCP 443 to the
# sandbox bridge gateway, arriving on the sandbox bridge. Safe to leave open:
# inet buzz_sandbox still drops it unless buzz-sandbox-relay.socket is active.
ufw_rule=(in on buzzsbx0 to 172.30.0.1 port 443 proto tcp)
ufw_comment=buzz-sandbox-relay
# (Output is captured before matching: with pipefail, grep -q quitting early
# could kill ufw with SIGPIPE and turn a match into a failure.)
ufw_active() {
  command -v ufw >/dev/null || return 1
  local out; out="$(LC_ALL=C ufw status 2>/dev/null)" || return 1
  [[ "$out" == "Status: active"* ]]
}
# "ours" if the rule is there with our comment, "other" if it is there without
# it (added by hand; ufw matches rules regardless of comment), else nothing.
ufw_rule_state() {
  local out line state=""; out="$(LC_ALL=C ufw show added 2>/dev/null)" || return 1
  while IFS= read -r line; do
    case "$line" in
      "ufw allow ${ufw_rule[*]} comment '$ufw_comment'") echo ours; return 0 ;;
      "ufw allow ${ufw_rule[*]}" | "ufw allow ${ufw_rule[*]} comment "*) state=other ;;
    esac
  done <<<"$out"
  echo "$state"
}
# Base chains on the input hook, outside our table, that drop by default
# (ufw and plain iptables-nft both show up here): "<family> <table> <chain>".
input_drop_chains() {
  nft list chains 2>/dev/null | awk '
    /^table / { fam = $2; tbl = $3 }
    /^[[:space:]]*chain / { ch = $2 }
    /hook input/ && /policy drop/ && !(fam == "inet" && tbl == "buzz_sandbox") { print fam, tbl, ch }'
  if command -v iptables-legacy >/dev/null; then
    local legacy; legacy="$(iptables-legacy -S INPUT 2>/dev/null || true)"
    grep -qx -- '-P INPUT DROP' <<<"$legacy" && echo "iptables-legacy filter INPUT"
  fi
  return 0
}
# Adds the ufw rule, or says what to add by hand. Fails only if ufw refuses.
open_host_firewall() {
  if ufw_active; then
    local state; state="$(ufw_rule_state)" || state=""
    if [[ "$state" == ours ]]; then
      echo "ufw: the rule for the forwarder is already there"
    elif [[ "$state" == other ]]; then
      echo "ufw: 'ufw allow ${ufw_rule[*]}' is already there without comment $ufw_comment, so it isn't this installer's: kept as is, and --remove won't delete it"
    else
      ufw allow "${ufw_rule[@]}" comment "$ufw_comment" >/dev/null || {
        echo "ufw refused: ufw allow ${ufw_rule[*]} comment $ufw_comment" >&2; return 1; }
      echo "ufw is active: added 'ufw allow ${ufw_rule[*]} comment $ufw_comment' (--remove deletes it)"
    fi
    return 0
  fi
  if command -v firewall-cmd >/dev/null && [[ "$(firewall-cmd --state 2>/dev/null)" == running ]]; then
    echo "warning: firewalld is running and may drop the forwarder's traffic. This installer doesn't change firewalld. If the test below times out, allow it in the zone of buzzsbx0, e.g.:" >&2
    echo "  sudo firewall-cmd --permanent --zone=\"\$(firewall-cmd --get-zone-of-interface=buzzsbx0)\" --add-rich-rule='rule family=ipv4 destination address=172.30.0.1/32 port port=443 protocol=tcp accept' && sudo firewall-cmd --reload" >&2
    return 0
  fi
  local chains
  chains="$(input_drop_chains)"
  if [[ -n "$chains" ]]; then
    echo "warning: another firewall drops incoming traffic by default and will drop the forwarder's too:" >&2
    sed 's/^/  /' <<<"$chains" >&2
    echo "This installer doesn't change it. Allow exactly TCP to 172.30.0.1:443 arriving on buzzsbx0 there (with iptables: iptables -I INPUT -i buzzsbx0 -d 172.30.0.1 -p tcp --dport 443 -j ACCEPT, made persistent the way that firewall is). inet buzz_sandbox still drops it while the forwarder is off." >&2
  fi
  return 0
}
# Deletes the ufw rule whether or not ufw is active (ufw keeps its rules while
# disabled), but only if it carries our comment: ufw would delete the same rule
# added by hand too, since it matches rules regardless of comment.
close_host_firewall() {
  command -v ufw >/dev/null || return 0
  [[ "$(ufw_rule_state || true)" == ours ]] || return 0
  ufw delete allow "${ufw_rule[@]}" >/dev/null || { echo "ufw would not delete: ufw allow ${ufw_rule[*]}" >&2; return 1; }
  echo "ufw: deleted 'ufw allow ${ufw_rule[*]}'"
}
# --- end host firewall ---

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now "$socket" 2>/dev/null || true
  systemctl stop "$service" 2>/dev/null || true
  rm -f "/etc/systemd/system/$socket" "/etc/systemd/system/$service"
  rm -rf "$dropin_dir"
  systemctl daemon-reload
  # The socket already did this when it stopped; make sure the opening is gone
  # even if the socket was never started from this checkout.
  nft flush chain inet buzz_sandbox relay_forwarder 2>/dev/null || true
  close_host_firewall || true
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
# The long spelling of ::1 as ::1, the way ss prints it (for the listener check).
[[ "$family" == 6 ]] && ip="::1"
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
# The front door must already be up: a loopback upstream with no listener
# would leave sandboxed agents dialing a forwarder that leads nowhere.
# --- upstream listener ---
listening=0
while read -r addr; do
  case "${addr%:*}" in
    "$ip" | "[$ip]" | "*" | "0.0.0.0" | "[::]") listening=1 ;;
  esac
done < <(ss -Hltn "( sport = :$port )" 2>/dev/null | awk '{print $4}' || true)
if (( ! listening )); then
  echo "nothing listens on $upstream. Install the front door first (install-relay-front-door.sh prints its port) and pass that address" >&2
  exit 1
fi
# --- end upstream listener ---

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
# The host firewall opens before the socket starts: docker-run points restarted
# agents at the forwarder as soon as the socket is active, so an active socket
# behind a closed host firewall would time them out. If ufw refuses, set -e
# ends the script here with the socket as it was.
open_host_firewall
# reenable, not enable: it first drops the links an older version of the unit
# made (sockets.target.wants, which kept the socket off after a reboot).
systemctl reenable "$socket"
systemctl restart "$socket"
systemctl try-restart "$service" || true
systemctl is-active --quiet "$socket" || {
  echo "$socket was installed and enabled but did not start (sandboxed agents keep using the relay's public name); see: systemctl status $socket" >&2
  exit 1
}
echo "installed $socket -> $upstream"
echo "Test it from a throwaway container before restarting agents (want the relay's NIP-11 JSON, not a timeout):"
echo "  docker run --rm --network buzz-sandbox --add-host <relay-name>:172.30.0.1 curlimages/curl -sS -m 8 https://<relay-name>/ -H 'Accept: application/nostr+json'"
echo "then restart sandboxed agents so new containers use it."
