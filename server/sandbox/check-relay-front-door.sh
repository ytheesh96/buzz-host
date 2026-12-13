#!/bin/bash
# One-shot check of the relay front door (no root, changes nothing):
#   server/sandbox/check-relay-front-door.sh <relay-name> [--port <port>]
#
# Talks to 127.0.0.1:<port> as <relay-name> (curl --resolve), so it tests the
# front door itself, not the public name. Checks that:
#   - it listens on loopback only
#   - the certificate is valid for <relay-name> (curl's normal verification)
#   - the relay answers its NIP-11 document there
#   - /pair and /_buzz-host (buzz-host's own listeners) are 404
# Exits non-zero if any check fails.
set -uo pipefail
relay_name="${1:-}"
[[ -n "$relay_name" && "$relay_name" != -* ]] || { echo "usage: $0 <relay-name> [--port <port>]" >&2; exit 1; }
shift
port=8449
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) [[ $# -ge 2 ]] || { echo "--port needs a value" >&2; exit 1; }; port="$2"; shift 2 ;;
    *) echo "usage: $0 <relay-name> [--port <port>]" >&2; exit 1 ;;
  esac
done
relay_name="${relay_name,,}"
[[ "$relay_name" =~ ^[a-z0-9.-]+$ ]] || { echo "<relay-name> must be a DNS name (no wss://, no port)" >&2; exit 1; }
[[ "$port" =~ ^[0-9]{1,5}$ ]] || { echo "--port must be a number" >&2; exit 1; }
port=$((10#$port))

failed=0
ok() { echo "ok    $*"; }
bad() { echo "FAIL  $*"; failed=1; }
base="https://$relay_name:$port"
req() { curl -sS --max-time 10 --resolve "$relay_name:$port:127.0.0.1" "$@"; }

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

if (( failed )); then echo "front door check FAILED"; exit 1; fi
echo "front door check passed"
