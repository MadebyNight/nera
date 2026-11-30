#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${NERA_BASE_URL:-https://nera.example.com}"
NODE_DIR="${NERA_NODE_DIR:-$HOME/.nera-node}"
ENV_DIR="$HOME/.config/nera"
ENV_FILE="$ENV_DIR/local-daemon.env"
BIN_DIR="$HOME/.local/bin"
NODE_BIN="$(command -v node || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 20) is required." >&2
  exit 1
fi

mkdir -p "$NODE_DIR" "$ENV_DIR" "$BIN_DIR"
for f in daemon.mjs idle-detector.mjs runner.mjs claude-hooks.mjs; do
  curl -fsSL "$BASE_URL/nera-node/$f" -o "$NODE_DIR/$f"
done

if [[ ! -d "$NODE_DIR/node_modules/ws" ]]; then
  (cd "$NODE_DIR" && npm init -y >/dev/null 2>&1 || true)
  (cd "$NODE_DIR" && npm install --no-save --silent ws)
fi

if [[ ! -f "$ENV_FILE" ]]; then
  DEFAULT_HOST="$(hostname -s 2>/dev/null || hostname)"
  NODE_ID="${NERA_NODE_ID:-$DEFAULT_HOST}"
  WS_URL="${NERA_CLOUD_WS_URL:-wss://nera.example.com/ws/node}"
  SECRET="${NERA_NODE_SECRET:-}"
  cat > "$ENV_FILE" <<EOF
NERA_CLOUD_WS_URL=$WS_URL
NERA_NODE_ID=$NODE_ID
NERA_NODE_SECRET=$SECRET
EOF
  chmod 600 "$ENV_FILE"
fi

cat > "$NODE_DIR/start.sh" <<EOF
#!/usr/bin/env bash
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
set -a
source "$ENV_FILE"
set +a
exec "$NODE_BIN" "$NODE_DIR/daemon.mjs"
EOF
chmod +x "$NODE_DIR/start.sh"

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/dev.nera.node.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.nera.node</string>
  <key>ProgramArguments</key><array><string>$NODE_DIR/start.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$NODE_DIR/daemon.log</string>
  <key>StandardErrorPath</key><string>$NODE_DIR/daemon.log</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load -w "$PLIST"

  cat > "$BIN_DIR/nera-node" <<EOF
#!/usr/bin/env bash
case "\${1:-status}" in
  restart) launchctl unload "$PLIST" 2>/dev/null || true; launchctl load -w "$PLIST"; echo "nera-node restarted" ;;
  stop)    launchctl unload "$PLIST" 2>/dev/null || true; echo "nera-node stopped" ;;
  logs)    tail -n 50 -f "$NODE_DIR/daemon.log" ;;
  status)  launchctl list | grep dev.nera.node || echo "stopped" ;;
  *)       echo "Usage: nera-node {status|restart|stop|logs}" ;;
esac
EOF
  chmod +x "$BIN_DIR/nera-node"
else
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/nera-node.service" <<EOF
[Unit]
Description=Nera Local Execution Node
After=network-online.target

[Service]
ExecStart=$NODE_DIR/start.sh
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now nera-node

  cat > "$BIN_DIR/nera-node" <<'EOF'
#!/usr/bin/env bash
case "${1:-status}" in
  restart) systemctl --user restart nera-node ;;
  stop)    systemctl --user stop nera-node ;;
  logs)    journalctl --user -u nera-node -n 50 -f ;;
  status)  systemctl --user status nera-node --no-pager ;;
  *)       echo "Usage: nera-node {status|restart|stop|logs}" ;;
esac
EOF
  chmod +x "$BIN_DIR/nera-node"
fi

echo "Nera node installed & started. Shortcut: $BIN_DIR/nera-node {status|restart|stop|logs}"
