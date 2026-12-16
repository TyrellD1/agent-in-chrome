#!/usr/bin/env bash
# Installs Agent in Chrome for the current user on Omarchy (Arch + Hyprland) with Chromium.
# Safe to run again; it updates in place. It never restarts or reconfigures a running browser.
#
#   scripts/install-omarchy.sh [--yes] [--dry-run] [--flags] [--no-agents] [--browser chromium|chrome|brave]
#
#   --yes        do not ask before each step
#   --dry-run    print what would happen, change nothing
#   --flags      also add --load-extension to ~/.config/chromium-flags.conf (takes effect on the next browser start)
#   --no-agents  do not register the MCP server with Claude Code, pi or Codex
#   --browser    which browser gets the native host manifest (default chromium)

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/agent-in-chrome"
BIN="$HOME/.local/bin"
FLAGS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/chromium-flags.conf"
EXT_ID="ejmmjbaancakjolpcpiffglaeldpmead"

YES=0 DRY=0 FLAGS=0 AGENTS=1 BROWSER=chromium
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --dry-run|-n) DRY=1 ;;
    --flags) FLAGS=1 ;;
    --no-agents) AGENTS=0 ;;
    --browser) BROWSER="$2"; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1m%s\033[0m\n' "$*"; }
run() {
  if [ "$DRY" = 1 ]; then printf '  would run: %s\n' "$*"; else "$@"; fi
}
ask() {
  [ "$YES" = 1 ] || [ "$DRY" = 1 ] && return 0
  read -r -p "$1 [Y/n] " answer
  case "$answer" in n|N|no|No) return 1 ;; *) return 0 ;; esac
}

command -v node >/dev/null || { echo "Node 20 or newer is needed (mise use -g node@lts)." >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || { echo "Node $NODE_MAJOR is too old; need 20+." >&2; exit 1; }

# 1. Build
if [ ! -f "$REPO/dist/aic.mjs" ] || [ ! -f "$REPO/dist/extension/manifest.json" ]; then
  say "Building"
  run bash -c "cd '$REPO' && npm ci && npm run build"
fi

# 2. Copy the extension and the CLI to a stable place
say "Installing files to $DATA"
run mkdir -p "$DATA" "$BIN"
run rm -rf "$DATA/extension.new"
run cp -r "$REPO/dist/extension" "$DATA/extension.new"
run rm -rf "$DATA/extension"
run mv "$DATA/extension.new" "$DATA/extension"
run cp "$REPO/dist/aic.mjs" "$DATA/aic.mjs"
if [ "$DRY" = 1 ]; then
  echo "  would write $BIN/aic"
else
  NODE_BIN="$(command -v node)"
  # Prefer a node that version managers will not remove.
  for candidate in /usr/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ] && [ "$("$candidate" -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then NODE_BIN="$candidate"; break; fi
  done
  cat > "$BIN/aic" <<EOF
#!/bin/sh
exec "$NODE_BIN" "$DATA/aic.mjs" "\$@"
EOF
  chmod 755 "$BIN/aic"
fi
case ":$PATH:" in *":$BIN:"*) ;; *) echo "  Note: $BIN is not on your PATH." ;; esac

# 3. Native messaging host (lets the extension start the bridge)
say "Writing the native messaging host for $BROWSER"
run node "$DATA/aic.mjs" install --browser "$BROWSER"

# 4. Load the extension
if [ "$FLAGS" = 1 ]; then
  say "Adding --load-extension to $FLAGS_FILE"
  if [ -f "$FLAGS_FILE" ] && grep -q -- "$DATA/extension" "$FLAGS_FILE"; then
    echo "  Already there."
  elif ask "Edit $FLAGS_FILE? It takes effect the next time Chromium starts."; then
    if [ "$DRY" = 1 ]; then
      echo "  would add $DATA/extension to the --load-extension line"
    else
      touch "$FLAGS_FILE"
      cp "$FLAGS_FILE" "$FLAGS_FILE.bak-agent-in-chrome"
      if grep -q -- '^--load-extension=' "$FLAGS_FILE"; then
        # Chromium takes one --load-extension with a comma-separated list.
        sed -i "s|^--load-extension=\(.*\)$|--load-extension=\1,$DATA/extension|" "$FLAGS_FILE"
      else
        printf '%s\n' "--load-extension=$DATA/extension" >> "$FLAGS_FILE"
      fi
      echo "  Done (backup: $FLAGS_FILE.bak-agent-in-chrome). Restart Chromium yourself when it suits you."
    fi
  fi
else
  say "Load the extension (one time)"
  cat <<EOF
  1. Open chrome://extensions in Chromium.
  2. Turn on "Developer mode" (top right).
  3. Click "Load unpacked" and choose: $DATA/extension
  Its id will be $EXT_ID. Updates: run this script again, then press the reload
  icon on the extension's card.
EOF
fi

# 5. Register the MCP server with the agents that are installed
if [ "$AGENTS" = 1 ]; then
  say "Connecting agents"
  if command -v claude >/dev/null && ask "Add the agent-in-chrome MCP server to Claude Code (user scope)?"; then
    run claude mcp add --scope user agent-in-chrome -- "$BIN/aic" mcp || echo "  (claude mcp add failed; it may already exist: claude mcp list)"
  fi
  if command -v pi >/dev/null && ask "Add the agent-in-chrome MCP server to pi?"; then
    run pi mcp add agent-in-chrome -- "$BIN/aic" mcp || echo "  (pi mcp add failed)"
  fi
  if command -v codex >/dev/null && ask "Add the agent-in-chrome MCP server to Codex?"; then
    run codex mcp add agent-in-chrome -- "$BIN/aic" mcp || echo "  (codex mcp add failed)"
  fi
fi

if [ "$DRY" != 1 ] && "$BIN/aic" reload >/dev/null 2>&1; then
  say "Reloaded the extension in the running browser"
fi

say "Done"
echo "  Check the setup any time with: aic doctor"
echo "  Scheduled tasks and shortcuts need ~/.config/agent-in-chrome/agents.json (see docs/SCHEDULED-TASKS.md)."
