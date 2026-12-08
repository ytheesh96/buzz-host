#!/usr/bin/env bash
# Sync the scrubbed public buzz-host plugin bundles into a public buzz-app
# mirror so hosted members can install them in 1 click via Settings → Plugins
# → Add from Git without access to private buzz-host and without exposing any
# personal host details:
#
#   plugins/remote-agents/  Self-hosted Agents (local.buzz-host)
#   plugins/sharing/        Host Sharing       (local.buzz-host.sharing)
#   plugins/orchestrator/   Orchestrator       (local.buzz-host.orchestrator)
#   plugins/connectors/     Connectors         (local.buzz-host.connectors)
#   plugins/viewport/       Viewport           (local.buzz-host.viewport)
#
# Each mirror README is the plugin's README in this repo plus a generated
# "Install from Git" section, so the user-facing copy has one source.
#
# Usage:
#   tools/sync-public-plugin.sh [path-to-buzz-app]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${1:-${BUZZ_APP:-$HOME/Work/buzz-app}}"

# public folder | source folder (relative to ROOT) | display name
PLUGINS=(
  "remote-agents|plugin|Self-hosted Agents"
  "sharing|plugins/sharing|Host Sharing"
  "orchestrator|plugins/orchestrator|Orchestrator"
  "connectors|plugins/connectors|Connectors"
  "viewport|plugins/viewport|Viewport"
)

if [ ! -e "$APP_DIR/.git" ]; then
  echo "ERROR: buzz-app git repo not found at $APP_DIR" >&2
  exit 1
fi

ROLLDOWN_APP="$APP_DIR"
if [ ! -d "$ROLLDOWN_APP/node_modules/.pnpm" ] && [ -d "${BUZZ_APP:-$HOME/Work/buzz-app}/node_modules/.pnpm" ]; then
  ROLLDOWN_APP="${BUZZ_APP:-$HOME/Work/buzz-app}"
fi

echo "Building scrubbed public plugin bundles from $ROOT..."
(cd "$ROOT" && node plugin/build.mjs --public --out-public "$APP_DIR/plugins" "$ROLLDOWN_APP")

DESTS=()
for entry in "${PLUGINS[@]}"; do
  IFS='|' read -r folder src name <<<"$entry"
  dest="$APP_DIR/plugins/$folder"
  DESTS+=("$dest")
  mkdir -p "$dest"
  cp -f "$ROOT/$src/manifest.json" "$dest/manifest.json"
  if [ -f "$ROOT/$src/icon.png" ]; then
    cp -f "$ROOT/$src/icon.png" "$dest/icon.png"
  fi
  {
    cat "$ROOT/$src/README.md"
    cat <<EOF

---

## Install from Git (other Buzz builds)

1. Open **Settings → Plugins → Add from Git**.
2. Enter repository \`https://github.com/ytheesh96/buzz-app.git\` and folder
   \`plugins/$folder\`.
3. Enable **$name**.

> This folder is synced from \`buzz-host\` via \`tools/sync-public-plugin.sh\` with private host defaults scrubbed. Do not edit \`plugin.js\` directly here.
EOF
  } >"$dest/README.md"
done

# Privacy gate: never leak private hostnames, personal names, or personal pubkeys into the public mirror.
if grep -rnEi '\.ts\.net|vaitheesh|ytheesh96/buzz-host|b9085cc5|9abc8b76|c9bad408|/home/ytheesh96' "${DESTS[@]}"; then
  echo "ERROR: Private host details detected in public plugin mirror!" >&2
  exit 1
fi
# Public bundles must be self-contained.
if grep -nE "from[[:space:]]*['\"]\.{1,2}/" "${DESTS[@]/%//plugin.js}"; then
  echo "ERROR: Relative imports detected in public plugin bundles!" >&2
  exit 1
fi

echo "Synced public plugins to $APP_DIR/plugins/:"
ls -lh "${DESTS[@]}"
