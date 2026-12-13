#!/bin/bash
# One-time, root: the relay's TLS front door on this host's loopback, for the
# sandbox relay forwarder (install-relay-forwarder.sh) to point at.
#   sudo server/sandbox/install-relay-front-door.sh <relay-name> [--port <port>] [--relay <ip>:<port>]
#   sudo server/sandbox/install-relay-front-door.sh --remove
#        server/sandbox/install-relay-front-door.sh --print-config <relay-name> [...]   # no root, changes nothing
#
# <relay-name>  the relay's *.ts.net name (what agents dial as wss://<relay-name>)
# --port        the front door's port on 127.0.0.1; must be free. Without it: the
#               installed front door's port on a re-run (while it is running or
#               free), else the first free one of 18449-18468 (printed). If the
#               port changes, re-run install-relay-forwarder.sh with the new one
# --relay       the relay itself, plain HTTP on loopback (default 127.0.0.1:3000)
#
# What it sets up: Caddy as its own unit (buzz-relay-front-door.service, its
# own system user, no capabilities, loopback-only networking) listening on
# 127.0.0.1:<port> only, serving <relay-name>'s certificate from tailscaled,
# forwarding to the relay only (404 for /pair and /_buzz-host), and stripping
# any incoming Tailscale-* headers. It also lets that user fetch certificates
# from tailscaled (TS_PERMIT_CERT_UID, via a tailscaled drop-in) and restarts
# tailscaled once if needed. Tailscale Serve and Funnel are not touched.
# See docs/relay-front-door.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/front-door"
unit=buzz-relay-front-door.service
user=buzz-relay-front-door
conf_dir=/etc/buzz-relay-front-door
state_dir=/var/lib/buzz-relay-front-door
ts_dropin_dir=/etc/systemd/system/tailscaled.service.d
ts_dropin="$ts_dropin_dir/50-buzz-relay-front-door.conf"
ts_default=/etc/default/tailscaled
caddy_bin=/usr/bin/caddy
default_port=18449

usage() {
  echo "usage: $0 <relay-name> [--port <port>] [--relay <ip>:<port>] | --remove | --print-config <relay-name> [...]" >&2
  exit 1
}
changed() { echo "  changed: $*"; }

if [[ "${1:-}" == "--remove" ]]; then
  [[ $# -eq 1 ]] || usage
  [[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
  if [[ -e "/etc/systemd/system/$unit" ]]; then
    systemctl disable --now "$unit" 2>/dev/null || true
    rm -f "/etc/systemd/system/$unit"; changed "stopped and removed /etc/systemd/system/$unit"
  fi
  [[ -d "$conf_dir" ]] && { rm -rf "$conf_dir"; changed "removed $conf_dir"; }
  [[ -d "$state_dir" ]] && { rm -rf "$state_dir"; changed "removed $state_dir"; }
  if [[ -e "$ts_dropin" ]]; then
    rm -f "$ts_dropin"; rmdir "$ts_dropin_dir" 2>/dev/null || true
    # No tailscaled restart needed: the setting names a user that is about to
    # stop existing, so nothing can use it; it is gone at the next restart.
    changed "removed $ts_dropin (tailscaled forgets it at its next restart)"
  fi
  systemctl daemon-reload
  if id -u "$user" >/dev/null 2>&1; then
    userdel "$user"; changed "removed system user $user"
  fi
  echo "removed the relay front door. If the sandbox relay forwarder points at it, remove that too: sudo $here/install-relay-forwarder.sh --remove"
  exit 0
fi

print_only=0
if [[ "${1:-}" == "--print-config" ]]; then print_only=1; shift; fi
relay_name="${1:-}"
[[ -n "$relay_name" && "$relay_name" != -* ]] || usage
shift
port="" relay=127.0.0.1:3000
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) [[ $# -ge 2 ]] || usage; port="$2"; shift 2 ;;
    --relay) [[ $# -ge 2 ]] || usage; relay="$2"; shift 2 ;;
    *) usage ;;
  esac
done

# The relay's tailnet name: lowercase DNS labels ending in .ts.net, which is
# what tailscaled can hand out a certificate for.
relay_name="${relay_name,,}"
label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
if ! [[ "$relay_name" =~ ^($label\.)+ts\.net$ ]] || (( ${#relay_name} > 253 )); then
  echo "<relay-name> must be the relay's *.ts.net name (e.g. relay.example.ts.net), without wss:// or a port" >&2
  exit 1
fi
# No --port: 18449 for --print-config; an install picks a free one below.
port_auto=0
[[ -z "$port" ]] && { port_auto=1; port=$default_port; }
# Ports in base 10, so a leading zero ("08449") isn't read as octal.
if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1024 || 10#$port > 65535 )); then
  echo "--port must be 1024-65535 (the front door runs without privileges)" >&2
  exit 1
fi
port=$((10#$port))
if [[ "$relay" =~ ^(127)\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3}):([0-9]{1,5})$ ]]; then
  relay_ip="127.$((10#${BASH_REMATCH[2]})).$((10#${BASH_REMATCH[3]})).$((10#${BASH_REMATCH[4]}))"
  for octet in "${BASH_REMATCH[@]:2:3}"; do (( 10#$octet <= 255 )) || relay_ip=""; done
  relay_port=$((10#${BASH_REMATCH[5]}))
  relay="$relay_ip:$relay_port"
elif [[ "$relay" =~ ^\[(::1|0:0:0:0:0:0:0:1)\]:([0-9]{1,5})$ ]]; then
  relay_ip="::1" relay_port=$((10#${BASH_REMATCH[2]}))
  relay="[::1]:$relay_port"
else
  relay_ip=""
fi
if [[ -z "$relay_ip" ]] || (( relay_port < 1 || relay_port > 65535 )); then
  echo "--relay must be the relay on this host's loopback (127.0.0.1:<port> or [::1]:<port>), plain HTTP" >&2
  exit 1
fi
if (( relay_port == port && ! port_auto )); then
  echo "--relay and --port can't be the same port" >&2
  exit 1
fi

render() {
  sed -e "s|@RELAY_NAME@|$relay_name|g" -e "s|@PORT@|$port|g" -e "s|@RELAY_UPSTREAM@|$relay|g" \
    -e "s|@STATE_DIR@|$state_dir|g" -e "s|@SERVICE_USER@|$user|g" "$src/Caddyfile.in"
}
if (( print_only )); then
  render
  exit 0
fi

[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
[[ -x "$caddy_bin" ]] || { echo "$caddy_bin not found; install Caddy first (Arch: pacman -S caddy). Its own caddy.service can stay disabled" >&2; exit 1; }
systemctl is-active --quiet tailscaled.service || { echo "tailscaled.service is not active; the certificate comes from tailscaled" >&2; exit 1; }
# tailscaled must be able to issue a certificate for exactly this name (a
# typo would otherwise leave Caddy without one).
cert_domains="$(tailscale status --json 2>/dev/null | tr -d ' \n' | grep -oE '"CertDomains":\[[^]]*\]' || true)"
if [[ "${cert_domains,,}" != *"\"$relay_name\""* ]]; then
  echo "tailscaled can't issue a certificate for $relay_name on this machine (check the name, and that HTTPS certificates are enabled for the tailnet)" >&2
  exit 1
fi

# TS_PERMIT_CERT_UID holds one user. Don't take it over from something else.
# Look where it can be set, and at what the running tailscaled actually has.
ts_pid="$(systemctl show tailscaled.service -p MainPID --value)"
# (|| true on each: under set -e a source with no match would end the list early.)
mapfile -t permit_envs < <(
  systemctl show tailscaled.service -p Environment --value | tr ' ' '\n' || true
  grep -hs '^[[:space:]]*TS_PERMIT_CERT_UID=' "$ts_default" | tr -d "\"' \t" || true
  # The braces put 2>/dev/null around the < too, so a missing /proc entry is silent.
  { tr '\0' '\n' < "/proc/$ts_pid/environ"; } 2>/dev/null | grep '^TS_PERMIT_CERT_UID=' || true
)
current_permit=""
for env in "${permit_envs[@]}"; do
  [[ "$env" == TS_PERMIT_CERT_UID=* ]] && current_permit="${env#TS_PERMIT_CERT_UID=}"
done
if [[ -n "$current_permit" && "$current_permit" != "$user" && "$current_permit" != "$(id -u "$user" 2>/dev/null)" ]]; then
  # Name the files that set it, so the owner knows exactly what to edit.
  read -ra ts_unit_files <<<"$(systemctl show tailscaled.service -p FragmentPath -p DropInPaths --value | tr '\n' ' ')"
  mapfile -t permit_files < <(grep -ls 'TS_PERMIT_CERT_UID' "${ts_unit_files[@]}" "$ts_default" 2>/dev/null || true)
  {
    echo "tailscaled already lets '$current_permit' fetch certificates (TS_PERMIT_CERT_UID=$current_permit)."
    echo "It holds only one user, so this installer won't replace it. Nothing was changed."
    if (( ${#permit_files[@]} )); then
      echo "It is set in: ${permit_files[*]}"
      echo "If nothing needs '$current_permit' to fetch Tailscale certificates any more (for example a"
      echo "Caddy set up from an older buzz-host README), delete the TS_PERMIT_CERT_UID line there"
      echo "(or the whole file, if that line is all it holds), then run:"
    else
      echo "No config file sets it any more; only the running tailscaled still has it. Run:"
    fi
    echo "  sudo systemctl daemon-reload && sudo systemctl restart tailscaled"
    echo "(Tailscale and Funnel drop for a few seconds) and run this installer again."
    echo "If something still needs '$current_permit', leave it as it is and don't install the front door."
  } >&2
  exit 1
fi

# The port must be free on any address, unless it's this front door already.
own_port="$(grep -s -oE '^https://[^ ]+:[0-9]+ \{' "$conf_dir/Caddyfile" | grep -oE ':[0-9]+ ' | tr -dc 0-9 || true)"
if (( port_auto )); then
  # A re-run keeps the installed port (the forwarder points at it) while the
  # front door holds it or it is free, even if the unit has failed; a first
  # install takes the first free port of the range, on any address.
  if [[ -n "$own_port" ]] && { systemctl is-active --quiet "$unit" || ! ss -Hltn "( sport = :$own_port )" 2>/dev/null | grep -q .; }; then
    port=$own_port
  else
    port=""
    for (( candidate = default_port; candidate < default_port + 20; candidate++ )); do
      (( candidate == relay_port )) && continue
      ss -Hltn "( sport = :$candidate )" 2>/dev/null | grep -q . || { port=$candidate; break; }
    done
    [[ -n "$port" ]] || { echo "ports $default_port-$((default_port + 19)) are all in use; pick one with --port" >&2; exit 1; }
  fi
  echo "using port $port for the front door (pass --port to choose another)"
fi
# The forwarder still points at the old port until it is re-run.
port_moved=0
if [[ -n "$own_port" && "$own_port" != "$port" ]]; then
  port_moved=1
  echo "warning: the front door moves from port $own_port to $port. The sandbox relay forwarder still points at 127.0.0.1:$own_port: once this finishes, re-run" >&2
  echo "  sudo $here/install-relay-forwarder.sh 127.0.0.1:$port" >&2
fi
listeners="$(ss -Hltn "( sport = :$port )" 2>/dev/null || true)"
if [[ -n "$listeners" ]]; then
  if ! { systemctl is-active --quiet "$unit" && [[ "$own_port" == "$port" ]]; }; then
    echo "port $port is already in use:" >&2
    echo "$listeners" >&2
    echo "pick another with --port" >&2
    exit 1
  fi
fi
ss -Hltn "( sport = :$relay_port )" 2>/dev/null | grep -q . ||
  echo "warning: nothing is listening on $relay yet; the front door will answer 502 until the relay is up" >&2

echo "installing the relay front door for $relay_name on 127.0.0.1:$port -> $relay"
if ! id -u "$user" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir "$state_dir" --shell /usr/bin/nologin \
    --comment "buzz-host relay front door" "$user"
  changed "added system user $user"
fi

install -d -m 755 "$conf_dir"
restart=0
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
render > "$tmp"
# Caddy checks the file before anything is replaced.
"$caddy_bin" validate --adapter caddyfile --config "$tmp" >/dev/null 2>&1 || {
  echo "the generated Caddyfile does not validate; nothing changed:" >&2
  "$caddy_bin" validate --adapter caddyfile --config "$tmp" >&2 || true
  rm -f "$tmp"; exit 1
}
if ! cmp -s "$tmp" "$conf_dir/Caddyfile"; then
  install -m 644 "$tmp" "$conf_dir/Caddyfile"; changed "wrote $conf_dir/Caddyfile"; restart=1
fi
rm -f "$tmp"
if ! cmp -s "$src/$unit" "/etc/systemd/system/$unit"; then
  install -m 644 "$src/$unit" "/etc/systemd/system/$unit"; changed "wrote /etc/systemd/system/$unit"; restart=1
fi
ts_conf="# Written by buzz-host's install-relay-front-door.sh: lets the front door's
# user fetch this machine's certificate from tailscaled. Remove with --remove.
[Service]
Environment=TS_PERMIT_CERT_UID=$user"
if [[ "$(cat "$ts_dropin" 2>/dev/null)" != "$ts_conf" ]]; then
  install -d -m 755 "$ts_dropin_dir"
  printf '%s\n' "$ts_conf" > "$ts_dropin"; chmod 644 "$ts_dropin"
  changed "wrote $ts_dropin"
fi
systemctl daemon-reload
systemctl is-enabled --quiet "$unit" || { systemctl enable --quiet "$unit"; changed "enabled $unit"; }
# Restart only when something changed (or it isn't running): a restart drops
# every agent connection going through the front door.
if (( restart )) || ! systemctl is-active --quiet "$unit"; then
  systemctl restart "$unit"
  changed "(re)started $unit"
fi
systemctl is-active --quiet "$unit" || { echo "$unit failed to start; see: journalctl -u $unit" >&2; exit 1; }

# tailscaled reads TS_PERMIT_CERT_UID when it starts. Restart it only if the
# running process doesn't have it yet; done last and without waiting, so a
# Tailscale SSH session dropping for a moment can't cut this script short.
if ! { tr '\0' '\n' < "/proc/$ts_pid/environ"; } 2>/dev/null | grep -qx "TS_PERMIT_CERT_UID=$user"; then
  echo "restarting tailscaled so it lets $user fetch the certificate: Tailscale (and Funnel) drop for a few seconds and come back by themselves"
  echo "(an SSH session over Tailscale drops with it: reconnect and carry on with the steps below)"
  systemctl restart --no-block tailscaled.service
  changed "restarted tailscaled"
fi
echo "done. Check it with: $here/check-relay-front-door.sh $relay_name --port $port"
if (( port_moved )); then
  echo "the port changed from $own_port to $port: re-run the forwarder now, or sandboxed agents can't reach the relay:"
  echo "  sudo $here/install-relay-forwarder.sh 127.0.0.1:$port"
else
  echo "then point the forwarder at it: sudo $here/install-relay-forwarder.sh 127.0.0.1:$port"
fi
