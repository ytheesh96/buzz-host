#!/bin/bash
# One-shot check of the relay front door (no root, changes nothing):
#   server/sandbox/check-relay-front-door.sh <relay-name> [--port <port>]
#
# --port defaults to the installed front door's port (from
# /etc/buzz-relay-front-door/Caddyfile), else 18449.
#
# Talks to 127.0.0.1:<port> as https://<relay-name>/ (curl --connect-to), so it
# tests the front door itself, not the public name, and sends the same bare
# Host header as agent traffic through the forwarder (a multi-tenant relay
# picks the community by Host, so "<relay-name>:<port>" would not match).
# Checks that:
#   - it listens on loopback only
#   - the certificate is valid for <relay-name> (curl's normal verification)
#   - the relay answers its NIP-11 document there
#   - /pair and /_buzz-host (buzz-host's own listeners) are 404
#   - forged Tailscale-User-Login / Tailscale_User_Login headers are deleted
#     (the front door's own /_relay-front-door/header-check echoes what is left
#     of them after its deletions, the same request headers the relay would get)
# Exits non-zero if any check fails.
set -uo pipefail
relay_name="${1:-}"
[[ -n "$relay_name" && "$relay_name" != -* ]] || { echo "usage: $0 <relay-name> [--port <port>]" >&2; exit 1; }
shift
port=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) [[ $# -ge 2 ]] || { echo "--port needs a value" >&2; exit 1; }; port="$2"; shift 2 ;;
    *) echo "usage: $0 <relay-name> [--port <port>]" >&2; exit 1 ;;
  esac
done
[[ -n "$port" ]] || port="$(grep -s -oE '^https://[^ ]+:[0-9]+ \{' /etc/buzz-relay-front-door/Caddyfile | grep -oE ':[0-9]+ ' | tr -dc 0-9 || true)"
[[ -n "$port" ]] || port=18449
relay_name="${relay_name,,}"
[[ "$relay_name" =~ ^[a-z0-9.-]+$ ]] || { echo "<relay-name> must be a DNS name (no wss://, no port)" >&2; exit 1; }
[[ "$port" =~ ^[0-9]{1,5}$ ]] || { echo "--port must be a number" >&2; exit 1; }
port=$((10#$port))

failed=0
ok() { echo "ok    $*"; }
bad() { echo "FAIL  $*"; failed=1; }
base="https://$relay_name"
req() { curl -sS --max-time 10 --connect-to "$relay_name:443:127.0.0.1:$port" "$@"; }

listeners="$(ss -Hltn "( sport = :$port )" 2>/dev/null | awk '{print $4}')"
if [[ -z "$listeners" ]]; then
  bad "nothing listens on port $port (is buzz-relay-front-door.service running?)"
elif grep -qvE '^(127\.[0-9.]+|\[::1\]):[0-9]+$' <<<"$listeners"; then
  bad "port $port listens beyond loopback: $(tr '\n' ' ' <<<"$listeners")"
else
  ok "port $port listens on loopback only"
fi

# curl checks the certificate chain and the name by default.
if info="$(req -o /dev/null -w '%{http_code}' -H 'Accept: application/nostr+json' "$base/" 2>&1)"; then
  ok "certificate valid for $relay_name"
  expiry="$(echo | timeout 10 openssl s_client -connect "127.0.0.1:$port" -servername "$relay_name" 2>/dev/null |
    openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
  [[ -n "$expiry" ]] && echo "      (expires $expiry; tailscaled renews it, Caddy asks again on each new connection)"
else
  bad "TLS to $relay_name on 127.0.0.1:$port: $info"
fi

nip11="$(req -H 'Accept: application/nostr+json' "$base/" 2>/dev/null)"
if [[ "$nip11" == \{* ]]; then
  ok "relay answers its NIP-11 document at $base/"
else
  bad "no NIP-11 document at $base/ (got: ${nip11:0:120})"
fi

for path in /pair /pair/ /pair/x /_buzz-host /_buzz-host/ /_buzz-host/x; do
  code="$(req -o /dev/null -w '%{http_code}' "$base$path" 2>/dev/null)"
  if [[ "$code" == 404 ]]; then ok "$path is 404"; else bad "$path returned $code (want 404)"; fi
done

# A relay can't be asked which headers reached it, so the front door answers
# this one path itself, after the same deletions every relay request gets.
forged="$(req -H 'Tailscale-User-Login: forged@example.com' -H 'Tailscale_User_Login: forged@example.com' \
  "$base/_relay-front-door/header-check" 2>/dev/null)"
case "$forged" in
  "forged identity headers left: []") ok "forged Tailscale-User-Login and Tailscale_User_Login headers are deleted" ;;
  "forged identity headers left: "*) bad "forged identity headers get through: $forged" ;;
  *) bad "no header check at $base/_relay-front-door/header-check (installed before it existed? re-run install-relay-front-door.sh) (got: ${forged:0:120})" ;;
esac

if (( failed )); then echo "front door check FAILED"; exit 1; fi
echo "front door check passed"
