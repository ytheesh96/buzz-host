#!/bin/bash
# Pull-based auto-deploy for buzz-host on its host machine.
# Driven by buzz-host-deploy.timer (or manually via `systemctl --user start buzz-host-deploy`).
#
# Flow:
#   1. Acquire non-blocking flock so overlapping timer/manual runs never collide.
#   2. Fetch origin/$BRANCH into a dedicated clean checkout (separate from ~/Work/buzz-host).
#   3. Fast no-op when origin/$BRANCH matches deployed-sha (or known last-failed-sha).
#   4. Skip restarting buzz-host if no server/hermes-plugin/deploy.sh files changed.
#   5. Run the local server test suites before touching live files.
#   6. Snapshot managed live files, atomically install via deploy.sh --local, restart,
#      and verify service active + /health; roll back automatically on failure.
#   7. When the deployed diff touches files the agents load (server/agent-files.mjs:
#      the native runner and its imports, sandbox, agent-run, ...),
#      start `buzz-host restart --when-idle` detached, so every agent restarts as
#      soon as it has no turn in progress. Host-only changes leave agents alone.
#
# Overrides (environment, or ~/.config/buzz-host/auto-deploy.env via the unit):
#   BUZZ_HOST_REPO_URL, BUZZ_HOST_BRANCH         what to track (default: public repo, main)
#   BUZZ_HOST_AGENT_RESTART=off                  never restart agents (default: when-idle)
#   BUZZ_HOST_AGENT_RESTART_MAX_WAIT=<min>       give up on a still-busy agent (default 360)
set -euo pipefail

REPO_URL="${BUZZ_HOST_REPO_URL:-https://github.com/ytheesh96/buzz-host.git}"
BRANCH="${BUZZ_HOST_BRANCH:-main}"
DEPLOY_REPO="${BUZZ_HOST_DEPLOY_REPO:-$HOME/.local/share/buzz-host-deploy/repo}"
STATE_DIR="${BUZZ_HOST_DEPLOY_STATE:-$HOME/.local/state/buzz-host-deploy}"
LIB_DIR="${BUZZ_HOST_LIB_DIR:-$HOME/.local/lib/buzz-host}"
SYSTEMD_DIR="${BUZZ_HOST_SYSTEMD_DIR:-$HOME/.config/systemd/user}"
HERMES_DIR="${BUZZ_HOST_HERMES_DIR:-$HOME/.hermes}"
GEMINI_DIR="${BUZZ_HOST_GEMINI_DIR:-$HOME/.gemini}"
CONFIG_PATH="${BUZZ_HOST_CONFIG:-$HOME/.config/buzz-host/config.json}"
HEALTH_TIMEOUT="${BUZZ_HOST_HEALTH_TIMEOUT:-15}"
AGENT_RESTART="${BUZZ_HOST_AGENT_RESTART:-when-idle}"
AGENT_RESTART_MAX_WAIT="${BUZZ_HOST_AGENT_RESTART_MAX_WAIT:-360}"
AGENT_RESTART_UNIT="${BUZZ_HOST_AGENT_RESTART_UNIT:-buzz-host-agent-restart}"

SEED_ONLY=0
if [ "${1:-}" = "--seed" ]; then
  SEED_ONLY=1
fi

mkdir -p "$(dirname "$DEPLOY_REPO")" "$STATE_DIR"

exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then
  exit 0
fi

log() {
  printf '[buzz-host-deploy] %s\n' "$*"
}

err() {
  printf '[buzz-host-deploy] ERROR: %s\n' "$*" >&2
}

write_atomic() {
  local path="$1" value="$2" tmp
  tmp="$(mktemp "$(dirname "$path")/.$(basename "$path").tmp.XXXXXX")"
  printf '%s\n' "$value" > "$tmp"
  mv -f "$tmp" "$path"
}

resolve_health_url() {
  if [ -n "${BUZZ_HOST_HEALTH_URL:-}" ]; then
    printf '%s' "$BUZZ_HOST_HEALTH_URL"
    return
  fi
  # Mirror buzz-host's listeners (auth.mjs parseListenerConfig): the tailnet
  # listener on `port` exists only when allowLogins is non-empty. Token-only
  # hosts (e.g. m1) serve /health on the guest listener (guestPort, default 8467).
  local port=8457
  if [ -f "$CONFIG_PATH" ] && command -v node >/dev/null 2>&1; then
    local parsed
    parsed="$(node -e 'try { const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const tailnet = Array.isArray(c.allowLogins) && c.allowLogins.length > 0; if (tailnet) { console.log(Number.isInteger(c.port) ? c.port : 8457); } else { console.log(Number.isInteger(c.guestPort) && c.guestPort > 0 ? c.guestPort : 8467); } } catch {}' "$CONFIG_PATH" 2>/dev/null || true)"
    if [ -n "$parsed" ]; then
      port="$parsed"
    fi
  fi
  printf 'http://127.0.0.1:%s/health' "$port"
}

service_active() {
  if [ -n "${BUZZ_HOST_ACTIVE_CMD:-}" ]; then
    bash -c "$BUZZ_HOST_ACTIVE_CMD"
  else
    systemctl --user is-active --quiet buzz-host.service
  fi
}

run_git() {
  if [ -n "${BUZZ_HOST_GIT_SSH_COMMAND:-}" ]; then
    GIT_SSH_COMMAND="$BUZZ_HOST_GIT_SSH_COMMAND" git "$@"
  else
    git "$@"
  fi
}

# Changed paths (newline list in $1) that running agents load. Run after
# deploy.sh, so the MCP-bridge check sees what this deploy installed. Without node, any
# server/ or agy-plugin/ change counts: an extra idle-safe restart beats agents
# left on old code.
agent_loaded_changes() {
  local changed="$1" fallback=()
  if [ ! -x "$LIB_DIR/bin/buzz-mcp-bridge" ]; then
    fallback=(--mcp-fallback)
  fi
  if command -v node >/dev/null 2>&1 && [ -f "$DEPLOY_REPO/server/agent-files.mjs" ]; then
    if printf '%s\n' "$changed" | node "$DEPLOY_REPO/server/agent-files.mjs" "${fallback[@]}" "$DEPLOY_REPO"; then
      return 0
    fi
  fi
  printf '%s\n' "$changed" | grep -E '^(server/|agy-plugin/)' || true
}

# 1. Ensure dedicated clean checkout and fetch latest origin/$BRANCH.
if [ ! -d "$DEPLOY_REPO/.git" ]; then
  rm -rf "$DEPLOY_REPO"
  run_git clone --quiet --branch "$BRANCH" --single-branch "$REPO_URL" "$DEPLOY_REPO"
else
  run_git -C "$DEPLOY_REPO" fetch --quiet origin "$BRANCH"
fi

target_sha="$(git -C "$DEPLOY_REPO" rev-parse "origin/$BRANCH")"
deployed_sha=""
if [ -f "$STATE_DIR/deployed-sha" ]; then
  deployed_sha="$(tr -d '[:space:]' < "$STATE_DIR/deployed-sha")"
fi
last_failed_sha=""
if [ -f "$STATE_DIR/last-failed-sha" ]; then
  last_failed_sha="$(tr -d '[:space:]' < "$STATE_DIR/last-failed-sha")"
fi

if [ "$SEED_ONLY" -eq 1 ]; then
  git -C "$DEPLOY_REPO" reset --hard --quiet "$target_sha"
  git -C "$DEPLOY_REPO" clean -fdq
  write_atomic "$STATE_DIR/deployed-sha" "$target_sha"
  rm -f "$STATE_DIR/last-failed-sha"
  log "seeded deployed-sha at ${target_sha:0:7}"
  exit 0
fi

# 2. Fast no-op checks.
if [ "$target_sha" = "$deployed_sha" ]; then
  exit 0
fi

if [ "$target_sha" = "$last_failed_sha" ] && [ "${BUZZ_HOST_FORCE_RETRY:-0}" != "1" ]; then
  exit 0
fi

# Stopped, not starting: one that crashes at start-up is "activating" and needs the deploy.
service_stopped() {
  if [ -n "${BUZZ_HOST_ACTIVE_CMD:-}" ]; then
    ! service_active
  else
    case "$(systemctl --user is-active buzz-host.service 2>/dev/null || true)" in
      active | activating | reloading) return 1 ;;
    esac
  fi
}

# Stopped on purpose (`buzz-host down`): it stays stopped and catches up once it runs again.
if [ -e "$HOME/.local/share/buzz-host/stopped.json" ] && service_stopped; then
  exit 0
fi

# 3. Reset dedicated checkout cleanly to target_sha.
git -C "$DEPLOY_REPO" reset --hard --quiet "$target_sha"
git -C "$DEPLOY_REPO" clean -fdq

short_old="${deployed_sha:0:7}"
if [ -z "$short_old" ]; then
  short_old="none"
fi
short_new="${target_sha:0:7}"

# 4. Path filter: skip restart when only docs changed.
needs_deploy=1
changed=""
if [ -n "$deployed_sha" ] && git -C "$DEPLOY_REPO" cat-file -e "${deployed_sha}^{commit}" 2>/dev/null; then
  changed="$(git -C "$DEPLOY_REPO" diff --name-only "$deployed_sha" "$target_sha")"
  if ! printf '%s\n' "$changed" | grep -qE '^(server/|hermes-plugin/|agy-plugin/|deploy\.sh$)'; then
    needs_deploy=0
  fi
fi

if [ "$needs_deploy" -eq 0 ]; then
  write_atomic "$STATE_DIR/deployed-sha" "$target_sha"
  rm -f "$STATE_DIR/last-failed-sha"
  log "skip (no server/hermes-plugin changes): $short_old -> $short_new"
  exit 0
fi

# 5. Pre-deploy test gate.
run_tests() {
  if [ "${BUZZ_HOST_DEPLOY_SKIP_TESTS:-0}" = "1" ]; then
    return 0
  fi
  if [ -n "${BUZZ_HOST_TEST_CMD:-}" ]; then
    (cd "$DEPLOY_REPO" && bash -c "$BUZZ_HOST_TEST_CMD")
    return $?
  fi
  # Joined: `set -e` is off in here, as the caller tests the result, so only the
  # last command's would count.
  (cd "$DEPLOY_REPO" && node --test server/ && node --test attention/ memory/)
}

log "testing $short_old -> $short_new"
if ! run_tests; then
  err "pre-deploy tests failed for $short_new; keeping live $short_old"
  write_atomic "$STATE_DIR/last-failed-sha" "$target_sha"
  exit 1
fi

# 6. Snapshot managed live files (never touches bin/buzz, probe/).
BACKUP_DIR="$STATE_DIR/backup"
backup_live() {
  rm -rf "$BACKUP_DIR"
  mkdir -p "$BACKUP_DIR/lib/bin" "$BACKUP_DIR/systemd"
  local f d
  for f in "$LIB_DIR"/*.mjs "$LIB_DIR"/agent-run "$LIB_DIR"/auto-deploy.sh; do
    if [ -f "$f" ]; then
      cp -p "$f" "$BACKUP_DIR/lib/"
    fi
  done
  for f in buzz-host-tokens buzz-host-links buzz-mcp-bridge; do
    if [ -f "$LIB_DIR/bin/$f" ]; then
      cp -p "$LIB_DIR/bin/$f" "$BACKUP_DIR/lib/bin/"
    fi
  done
  for d in desktop sandbox runner agent-bin hermes-plugin agy-plugin; do
    if [ -d "$LIB_DIR/$d" ]; then
      cp -rp "$LIB_DIR/$d" "$BACKUP_DIR/lib/"
    fi
  done
  for f in buzz-host.service buzz-agent@.service buzz-host-deploy.service buzz-host-deploy.timer; do
    if [ -f "$SYSTEMD_DIR/$f" ]; then
      cp -p "$SYSTEMD_DIR/$f" "$BACKUP_DIR/systemd/"
    fi
  done
}

restore_backup() {
  if [ ! -d "$BACKUP_DIR/lib" ]; then
    return 0
  fi
  mkdir -p "$LIB_DIR/bin" "$SYSTEMD_DIR"
  local f tmp d
  for f in "$BACKUP_DIR"/lib/*.mjs "$BACKUP_DIR"/lib/agent-run "$BACKUP_DIR"/lib/auto-deploy.sh; do
    if [ -f "$f" ]; then
      tmp="$(mktemp "$LIB_DIR/.restore.tmp.XXXXXX")"
      cp -p "$f" "$tmp"
      mv -f "$tmp" "$LIB_DIR/$(basename "$f")"
    fi
  done
  for f in buzz-host-tokens buzz-host-links buzz-mcp-bridge; do
    if [ -f "$BACKUP_DIR/lib/bin/$f" ]; then
      tmp="$(mktemp "$LIB_DIR/bin/.restore.tmp.XXXXXX")"
      cp -p "$BACKUP_DIR/lib/bin/$f" "$tmp"
      mv -f "$tmp" "$LIB_DIR/bin/$f"
    fi
  done
  for d in desktop sandbox runner agent-bin hermes-plugin agy-plugin; do
    if [ -d "$BACKUP_DIR/lib/$d" ]; then
      tmp="$(mktemp -d "$LIB_DIR/.restore-${d}.tmp.XXXXXX")"
      cp -rp "$BACKUP_DIR/lib/$d/." "$tmp/"
      rm -rf "${LIB_DIR:?}/$d"
      mv "$tmp" "$LIB_DIR/$d"
    fi
  done
  for f in "$BACKUP_DIR"/systemd/*; do
    if [ -f "$f" ]; then
      tmp="$(mktemp "$SYSTEMD_DIR/.restore.tmp.XXXXXX")"
      cp -p "$f" "$tmp"
      mv -f "$tmp" "$SYSTEMD_DIR/$(basename "$f")"
    fi
  done
}

restart_service() {
  if [ -n "${BUZZ_HOST_RESTART_CMD:-}" ]; then
    bash -c "$BUZZ_HOST_RESTART_CMD"
  else
    systemctl --user daemon-reload
    systemctl --user restart buzz-host.service
  fi
}

check_health() {
  local url
  url="$(resolve_health_url)"
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local active_ok=0 health_ok=0
    if service_active; then
      active_ok=1
    fi
    if [ "$active_ok" -eq 1 ]; then
      if [ -n "${BUZZ_HOST_HEALTH_CMD:-}" ]; then
        if bash -c "$BUZZ_HOST_HEALTH_CMD"; then
          health_ok=1
        fi
      else
        if [ "$(curl -sf --max-time 2 "$url" 2>/dev/null | tr -d '[:space:]')" = "ok" ]; then
          health_ok=1
        fi
      fi
    fi
    if [ "$active_ok" -eq 1 ] && [ "$health_ok" -eq 1 ]; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

# 8. Restart agents whose loaded files changed, each once it has no turn in
# progress. Runs detached in its own transient unit: a busy agent can take
# hours, and the next deploy must not wait for it (a newer deploy replaces a
# still-waiting restart). Restarting an agent never touches buzz-host.
restart_agents_when_idle() {
  local reason="$1"
  if [ "$AGENT_RESTART" = "off" ]; then
    log "$reason; not restarting agents (BUZZ_HOST_AGENT_RESTART=off)"
    return 0
  fi
  log "$reason; restarting agents when idle"
  if [ -n "${BUZZ_HOST_AGENT_RESTART_CMD:-}" ]; then
    bash -c "$BUZZ_HOST_AGENT_RESTART_CMD"
    return $?
  fi
  local node_bin cli
  node_bin="$(command -v node || true)"
  cli="$DEPLOY_REPO/cli/main.mjs"
  if [ -z "$node_bin" ] || [ ! -f "$cli" ]; then
    err "node or $cli missing"
    return 1
  fi
  systemctl --user stop "$AGENT_RESTART_UNIT.service" 2>/dev/null || true
  systemctl --user reset-failed "$AGENT_RESTART_UNIT.service" 2>/dev/null || true
  systemd-run --user --quiet --collect --unit="$AGENT_RESTART_UNIT" \
    --description="buzz-host: restart agents when idle after deploy $short_new" \
    "$node_bin" "$cli" restart --when-idle --max-wait "$AGENT_RESTART_MAX_WAIT"
}

# A restart still waiting from an earlier deploy must not restart an agent
# into a half-installed lib dir, or into code a rollback is about to undo:
# stop it now and start it again once this deploy has settled.
pause_agent_restart() {
  if [ -n "${BUZZ_HOST_AGENT_RESTART_PAUSE_CMD:-}" ]; then
    bash -c "$BUZZ_HOST_AGENT_RESTART_PAUSE_CMD"
    return $?
  fi
  if [ "$AGENT_RESTART" != "off" ] && systemctl --user is-active --quiet "$AGENT_RESTART_UNIT.service" 2>/dev/null; then
    systemctl --user stop "$AGENT_RESTART_UNIT.service" || true
    return 0
  fi
  return 1
}

restart_pending=0
if pause_agent_restart; then
  restart_pending=1
  log "paused the agent restart still waiting from an earlier deploy"
fi

backup_live

# 7. Atomic install + restart + health check (rollback on any failure).
deploy_ok=0
if BUZZ_HOST_LIB_DIR="$LIB_DIR" \
   BUZZ_HOST_SYSTEMD_DIR="$SYSTEMD_DIR" \
   BUZZ_HOST_HERMES_DIR="$HERMES_DIR" \
   BUZZ_HOST_GEMINI_DIR="$GEMINI_DIR" \
   BUZZ_HOST_SKIP_RESTART=1 \
   "$DEPLOY_REPO/deploy.sh" --local; then
  if restart_service && check_health; then
    deploy_ok=1
  fi
fi

if [ "$deploy_ok" -eq 1 ]; then
  write_atomic "$STATE_DIR/deployed-sha" "$target_sha"
  rm -f "$STATE_DIR/last-failed-sha"
  log "deployed: $short_old -> $short_new"
  # Unknown base (first deploy, or deployed-sha no longer in history): assume
  # the agents' files changed too. `--seed` avoids that on a fresh setup.
  if [ -z "$changed" ]; then
    agent_changes="no known base commit"
  else
    agent_changes="$(agent_loaded_changes "$changed")"
  fi
  reason=""
  if [ -n "$agent_changes" ]; then
    n_changes="$(printf '%s\n' "$agent_changes" | wc -l | tr -d ' ')"
    reason="agent files changed ($(printf '%s\n' "$agent_changes" | head -3 | paste -sd ' ' -)"
    if [ "$n_changes" -gt 3 ]; then
      reason="$reason +$((n_changes - 3)) more"
    fi
    reason="$reason)"
  elif [ "$restart_pending" -eq 1 ]; then
    reason="resuming the agent restart from an earlier deploy"
  fi
  if [ -n "$reason" ] && ! restart_agents_when_idle "$reason"; then
    err "could not start the agent restart; run \`buzz-host restart --when-idle\` by hand"
    exit 1
  fi
  exit 0
fi

err "deploy or health check failed for $short_new; rolling back to $short_old"
restore_backup || true
restart_service || true
write_atomic "$STATE_DIR/last-failed-sha" "$target_sha"
if [ "$restart_pending" -eq 1 ]; then
  restart_agents_when_idle "resuming the agent restart from an earlier deploy (after rollback)" || \
    err "could not resume the agent restart; run \`buzz-host restart --when-idle\` by hand"
fi
exit 1
