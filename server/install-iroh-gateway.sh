#!/bin/bash
# Turn the optional iroh gateway (docs/iroh-gateway.md) on or off as a systemd
# user unit. No root.
#   server/install-iroh-gateway.sh --target 127.0.0.1:<port> [--alpn <alpn>]
#                                  [--allow-file <path>] [--allow-mode log|enforce]
#                                  [--max-streams <n>] [--max-streams-per-peer <n>]
#                                  [--max-conns-per-peer <n>]                  # install / update
#   server/install-iroh-gateway.sh --remove [--purge]                          # uninstall
#   server/install-iroh-gateway.sh --print-env --target ...                    # show the env file, change nothing
#
# --max-streams (default 128) caps concurrent connections and streams;
# --max-streams-per-peer (default 32, at most --max-streams) caps one peer node
# id's concurrent streams; --max-conns-per-peer (default 4, at most
# --max-streams) caps its concurrent connections. They end up in
# BUZZ_GATEWAY_ARGS in the env file; pass them again on a re-run to keep them
# (a re-run writes only what it's given).
#
# --allow-mode log admits everyone but logs (and lists as pending) the devices
# the allowlist would refuse; enforce (the default with --allow-file) refuses
# them. --allow-mode without --allow-file uses ~/.config/buzz-host/gateway/allow,
# and log mode creates it (empty) if it's missing. Approve devices with
# `buzz-host devices` or the Devices list in Buzz.
#
# --target is the relay's loopback TLS front door. --alpn defaults to
# buzz-gateway/tls/1 (what Buzz Desktop's gateway route dials); pass
# --alpn buzz-host/ws/1 for older dialers. It installs
# server/buzz-host-iroh-gateway.service into ~/.config/systemd/user, writes
# ~/.config/buzz-host/gateway/gateway.env, and starts the unit. The gateway
# makes its own key (~/.config/buzz-host/gateway/iroh-gateway.key) on first
# start; buzz-host's iroh.key and its machine tunnel are never touched.
#
# A re-run with the same settings changes nothing and doesn't restart the unit
# (it carries live chat connections). Changed settings restart it once.
# Once it's up, a copy of its address is written to
# ${XDG_STATE_HOME:-~/.local/state}/buzz-host/gateway-addr.json (the live one
# is $XDG_RUNTIME_DIR/buzz-host-gateway/gateway-addr.json).
#
# --remove stops and disables the unit and deletes the unit, the env file and
# the address copy. The key is kept, so a reinstall keeps the same node id;
# --purge also deletes ~/.config/buzz-host/gateway: the key, pending.json, and
# the allowlist only if it lives in that dir (an --allow-file elsewhere is left alone).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
unit=buzz-host-iroh-gateway.service
unit_src="$here/$unit"
unit_dir="$HOME/.config/systemd/user"
# The unit reads these through %h, so they follow $HOME, not XDG_CONFIG_HOME.
cfg_dir="$HOME/.config/buzz-host/gateway"
env_file="$cfg_dir/gateway.env"
bin="$HOME/.local/lib/buzz-host/bin/buzz-host-iroh"
runtime_addr="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/buzz-host-gateway/gateway-addr.json"
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/buzz-host"
state_addr="$state_dir/gateway-addr.json"
wait_secs="${BUZZ_GATEWAY_INSTALL_WAIT:-30}"

die() { echo "install-iroh-gateway: $*" >&2; exit 1; }
sysd() { systemctl --user "$@"; }
# Over ssh without a login session there is often no user bus, and every
# systemctl --user call fails. Check once, before changing anything.
need_user_bus() {
  sysd show-environment >/dev/null 2>&1 \
    || die "can't reach the systemd user manager (no user bus; over ssh, log in with a session or run loginctl enable-linger $(id -un) and set XDG_RUNTIME_DIR=/run/user/$(id -u)). Nothing was changed."
}

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

mode=install target="" alpn="buzz-gateway/tls/1" allow_file="" allow_mode="" default_allow=0 max_streams="" max_streams_per_peer="" max_conns_per_peer="" purge=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --remove) mode=remove ;;
    --purge) purge=1 ;;
    --print-env) mode=print ;;
    --target) [[ $# -ge 2 ]] || die "$1 needs a value"; target="$2"; shift ;;
    --alpn) [[ $# -ge 2 ]] || die "$1 needs a value"; alpn="$2"; shift ;;
    --allow-file) [[ $# -ge 2 ]] || die "$1 needs a value"; allow_file="$2"; shift ;;
    --allow-mode) [[ $# -ge 2 ]] || die "$1 needs a value"; allow_mode="$2"; shift ;;
    --max-streams) [[ $# -ge 2 ]] || die "$1 needs a value"; max_streams="$2"; shift ;;
    --max-streams-per-peer) [[ $# -ge 2 ]] || die "$1 needs a value"; max_streams_per_peer="$2"; shift ;;
    --max-conns-per-peer) [[ $# -ge 2 ]] || die "$1 needs a value"; max_conns_per_peer="$2"; shift ;;
    -h|--help) usage ;;
    *) echo "install-iroh-gateway: unknown argument: $1" >&2; usage ;;
  esac
  shift
done

if [[ "$mode" == remove ]]; then
  need_user_bus
  sysd disable --now "$unit" 2>/dev/null || true
  if [[ -f "$unit_dir/$unit" ]]; then rm -f "$unit_dir/$unit"; echo "removed $unit_dir/$unit"; fi
  sysd daemon-reload
  if [[ -f "$env_file" ]]; then rm -f "$env_file"; echo "removed $env_file"; fi
  rm -f "$state_addr"
  if [[ "$purge" == 1 ]]; then
    rm -rf "$cfg_dir"; echo "removed $cfg_dir (gateway key, and the allowlist if it was in there)"
  elif [[ -f "$cfg_dir/iroh-gateway.key" ]]; then
    echo "kept $cfg_dir/iroh-gateway.key (same node id on reinstall; --remove --purge deletes it)"
  fi
  echo "$unit is off. buzz-host and its machine tunnel weren't touched."
  exit 0
fi
[[ "$purge" == 0 ]] || die "--purge only goes with --remove"

# --- settings ---
[[ -n "$target" ]] || die "--target 127.0.0.1:<port> is required (the relay's loopback TLS front door)"
if [[ "$target" =~ ^127\.0\.0\.1:([0-9]{1,5})$ || "$target" =~ ^\[::1\]:([0-9]{1,5})$ ]]; then
  port="${BASH_REMATCH[1]}"
  (( 10#$port >= 1 && 10#$port <= 65535 )) || die "--target port out of range: $target"
else
  die "--target must be 127.0.0.1:<port> or [::1]:<port> (loopback only), not: $target"
fi
[[ "$alpn" =~ ^[A-Za-z0-9._/-]+$ ]] || die "--alpn must be non-empty with no spaces: $alpn"
args=(--alpn "$alpn")
case "$allow_mode" in
  "") ;;
  # The default list lives under $HOME (the unit sees it), so the checks below
  # are for a path the owner gave.
  log|enforce) [[ -n "$allow_file" ]] || { allow_file="$cfg_dir/allow"; default_allow=1; } ;;
  *) die "--allow-mode must be log or enforce, not: $allow_mode" ;;
esac
if [[ -n "$allow_file" ]]; then
  # The env file expands neither ~ nor $HOME, and the args are split on spaces.
  [[ "$allow_file" == /* ]] || die "--allow-file must be an absolute path: $allow_file"
  [[ "$allow_file" =~ ^[^[:space:]]+$ ]] || die "--allow-file can't contain spaces: $allow_file"
  # The unit runs with PrivateTmp=yes: it sees its own empty /tmp and /var/tmp,
  # so a file there would be missing to it and admit nobody.
  [[ "$default_allow" == 1 ]] || for p in "$allow_file" "$(realpath -m -- "$allow_file")"; do
    case "$p" in
      /tmp|/tmp/*|/var/tmp|/var/tmp/*)
        die "--allow-file can't be under /tmp or /var/tmp (the unit has PrivateTmp=yes and wouldn't see it): $allow_file" ;;
    esac
  done
  args+=(--allow-file "$allow_file")
  [[ -z "$allow_mode" ]] || args+=(--allow-mode "$allow_mode")
fi
if [[ -n "$max_streams" ]]; then
  [[ "$max_streams" =~ ^[1-9][0-9]{0,5}$ ]] || die "--max-streams must be a positive number: $max_streams"
  args+=(--max-streams "$max_streams")
fi
if [[ -n "$max_streams_per_peer" ]]; then
  [[ "$max_streams_per_peer" =~ ^[1-9][0-9]{0,5}$ ]] \
    || die "--max-streams-per-peer must be a positive number: $max_streams_per_peer"
  # Checked here too: the binary refuses it and the unit would crash-loop.
  (( 10#$max_streams_per_peer <= 10#${max_streams:-128} )) \
    || die "--max-streams-per-peer ($max_streams_per_peer) can't exceed --max-streams (${max_streams:-128})"
  args+=(--max-streams-per-peer "$max_streams_per_peer")
fi
if [[ -n "$max_conns_per_peer" ]]; then
  [[ "$max_conns_per_peer" =~ ^[1-9][0-9]{0,5}$ ]] \
    || die "--max-conns-per-peer must be a positive number: $max_conns_per_peer"
  (( 10#$max_conns_per_peer <= 10#${max_streams:-128} )) \
    || die "--max-conns-per-peer ($max_conns_per_peer) can't exceed --max-streams (${max_streams:-128})"
  args+=(--max-conns-per-peer "$max_conns_per_peer")
fi

# Keep an iroh relay policy the owner set by hand in an earlier env file.
relays_line=""
if [[ -f "$env_file" ]]; then relays_line="$(grep -E '^BUZZ_MESH_IROH_RELAYS=' "$env_file" | tail -n1 || true)"; fi
env_content="# Written by server/install-iroh-gateway.sh: re-run it to change. See docs/iroh-gateway.md.
BUZZ_GATEWAY_TARGET=$target
BUZZ_GATEWAY_ARGS=${args[*]}"
[[ -z "$relays_line" ]] || env_content+=$'\n'"$relays_line"

if [[ "$mode" == print ]]; then printf '%s\n' "$env_content"; exit 0; fi

# What the gateway would make of an allow file, in its own format: each line
# up to the first `#`, trimmed; blank ones are skipped and the rest must be a
# node id (64 lowercase hex, or 52 base32 characters). The gateway doesn't
# strip a byte order mark, so a line holding one isn't an entry. Prints `ok`
# (at least one entry, none invalid), `bad:<line>` or `empty`. Whether the
# key is a valid Ed25519 point is left to the gateway.
allow_file_status() {
  LC_ALL=C awk '
    { sub(/\r$/, "")
      i = index($0, "#"); e = i ? substr($0, 1, i - 1) : $0
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", e)
      if (e == "") next
      if ((length(e) == 64 && e ~ /^[0-9a-f]+$/) || (length(e) == 52 && e ~ /^[A-Za-z2-7]+$/)) { ok++; next }
      bad = NR; exit }
    END { if (bad) print "bad:" bad; else if (ok) print "ok"; else print "empty" }' "$1"
}

# --- preconditions ---
[[ -f "$unit_src" ]] || die "missing $unit_src (run this from a buzz-host checkout)"
[[ -x "$bin" ]] || die "missing $bin: install buzz-host first"
bin_help="$("$bin" --help 2>&1 || true)"
grep -q '^ *buzz-host-iroh gateway' <<<"$bin_help" \
  || die "$bin has no gateway mode: update buzz-host (gateway mode shipped in #127)"
if [[ -n "$max_streams_per_peer" ]]; then
  grep -q -- '--max-streams-per-peer' <<<"$bin_help" \
    || die "$bin has no --max-streams-per-peer: update buzz-host"
fi
if [[ -n "$max_conns_per_peer" ]]; then
  grep -q -- '--max-conns-per-peer' <<<"$bin_help" \
    || die "$bin has no --max-conns-per-peer: update buzz-host"
fi
if [[ -n "$allow_mode" ]]; then
  # An older binary would refuse the flag and the unit would crash-loop.
  grep -q -- '--allow-mode' <<<"$bin_help" \
    || die "$bin has no --allow-mode: update buzz-host"
fi
if [[ "$default_allow" == 1 && "$allow_mode" == enforce && ! -f "$allow_file" ]]; then
  die "--allow-mode enforce with no approved devices would admit nobody. Start with --allow-mode log, approve devices (buzz-host devices), then switch to enforce."
fi
# In enforce mode (the default with --allow-file) an existing list the gateway
# can't use locks everyone out just the same: unreadable, a line that isn't a
# node id (the gateway then refuses every peer), or no entries at all.
if [[ -n "$allow_file" && "$allow_mode" != log && -e "$allow_file" ]]; then
  [[ -f "$allow_file" && -r "$allow_file" ]] \
    || die "$allow_file exists but isn't a readable file: enforcing it would admit nobody."
  allow_status="$(allow_file_status "$allow_file")"
  case "$allow_status" in
    ok) ;;
    bad:*)
      die "$allow_file line ${allow_status#bad:} isn't a node id (64 lowercase hex characters, or 52 base32 ones): the gateway would refuse every peer. Fix it by hand (a byte order mark counts as part of the line), or install with --allow-mode log." ;;
    *)
      die "$allow_file has no approved devices: enforcing it would admit nobody. Install with --allow-mode log, approve devices (buzz-host devices), then switch to enforce." ;;
  esac
fi
if [[ -n "$allow_file" && ! -f "$allow_file" && "$allow_mode" == log ]]; then
  : # created below, once the config dir exists
elif [[ -n "$allow_file" && ! -f "$allow_file" ]]; then
  echo "warning: $allow_file doesn't exist yet. Until it does, the gateway admits nobody." >&2
elif [[ -n "$allow_file" ]]; then
  # Whoever can write the allowlist decides who reaches the front door.
  [[ -O "$allow_file" ]] || echo "warning: $allow_file isn't owned by $(id -un). Whoever owns it decides who gets in." >&2
  if [[ -n "$(find "$allow_file" -maxdepth 0 -perm /022 2>/dev/null)" ]]; then
    echo "warning: $allow_file is group- or other-writable. Others could add themselves: chmod go-w $allow_file" >&2
  fi
fi
need_user_bus

# --- install ---
changed=0
# The parent is buzz-host's own config dir: create it if needed, never re-mode it.
mkdir -p "$HOME/.config/buzz-host"
install -d -m 700 "$cfg_dir"
chmod 700 "$cfg_dir"
if [[ -n "$allow_file" && ! -e "$allow_file" && "$allow_mode" == log ]]; then
  # Log mode with no list yet: start an empty one, so the gateway logs
  # "would refuse" per device instead of "can't read the allowlist".
  # Create its directory only if it's missing: an existing one (a custom
  # --allow-file may live anywhere) keeps its mode.
  allow_dir="$(dirname -- "$allow_file")"
  [[ -d "$allow_dir" ]] || install -d -m 700 "$allow_dir"
  tmp="$(mktemp "$(dirname -- "$allow_file")/.allow.XXXXXX")"
  printf '%s\n' "# Devices approved for this machine's iroh gateway: one node id per line." \
    "# Change it with \`buzz-host devices\` (or the Devices list in Buzz)." >"$tmp"
  chmod 600 "$tmp"; mv -f "$tmp" "$allow_file"
  echo "created $allow_file (empty: approve devices with buzz-host devices)"
fi
if [[ ! -f "$env_file" ]] || [[ "$(cat "$env_file")" != "$env_content" ]]; then
  tmp="$(mktemp "$cfg_dir/.gateway.env.XXXXXX")"
  printf '%s\n' "$env_content" >"$tmp"; chmod 600 "$tmp"; mv -f "$tmp" "$env_file"
  echo "wrote $env_file"; changed=1
fi
install -d -m 755 "$unit_dir"
if ! cmp -s "$unit_src" "$unit_dir/$unit"; then
  install -m 644 "$unit_src" "$unit_dir/$unit"
  echo "installed $unit_dir/$unit"; changed=1
  sysd daemon-reload
fi
sysd enable "$unit" >/dev/null 2>&1 || die "systemctl --user enable $unit failed"

if [[ "$changed" == 1 ]] || ! sysd is-active --quiet "$unit"; then
  rm -f "$state_addr"
  sysd restart "$unit"
  echo "started $unit"
else
  echo "$unit already running with these settings: not restarted"
fi

# --- wait for its address ---
for ((i = 0; i < wait_secs * 2; i++)); do
  [[ -s "$runtime_addr" ]] && break
  sleep 0.5
done
if [[ ! -s "$runtime_addr" ]]; then
  echo "install-iroh-gateway: no address in $runtime_addr after ${wait_secs}s; see: journalctl --user -u $unit" >&2
  exit 1
fi
install -d -m 700 "$state_dir"
tmp="$(mktemp "$state_dir/.gateway-addr.XXXXXX")"
cat "$runtime_addr" >"$tmp"; chmod 600 "$tmp"; mv -f "$tmp" "$state_addr"
echo "gateway address: $state_addr (live copy: $runtime_addr)"
echo "logs: journalctl --user -u $unit    undo: $0 --remove"
