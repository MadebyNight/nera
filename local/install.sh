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

# Adopt the existing registration in place. Its credential file, PATH/proxy exports,
# workspace selection, and OS service are independently owned configuration.
if [[ -f "$ENV_FILE" && -f "$NODE_DIR/daemon.mjs" && -f "$NODE_DIR/start.sh" ]]; then
  _requested_origin="${NERA_BASE_URL:-}"
  set -a
  source "$ENV_FILE"
  set +a
  if [[ -z "${NERA_NODE_ID:-}" ]]; then echo 'Existing node identity is missing' >&2; exit 1; fi
  if [[ -n "$_requested_origin" ]]; then BASE_URL="$_requested_origin"
  elif [[ -n "${NERA_LOCAL_CONTROL_ORIGIN:-}" ]]; then BASE_URL="$NERA_LOCAL_CONTROL_ORIGIN"
  elif [[ -n "${NERA_CLOUD_WS_URL:-}" ]]; then BASE_URL="$("$NODE_BIN" -p "new URL(process.env.NERA_CLOUD_WS_URL.replace(/^ws/, 'http')).origin")"; fi
  BOOTSTRAP="$NODE_DIR/.nera-adopt-$$.mjs"
  trap 'rm -f "$BOOTSTRAP"' EXIT
  if [[ -n "${NERA_UPGRADE_BOOTSTRAP:-}" ]]; then cp "$NERA_UPGRADE_BOOTSTRAP" "$BOOTSTRAP"; else curl -fsSL "$BASE_URL/nera-node/watchdog.mjs" -o "$BOOTSTRAP"; fi
  "$NODE_BIN" --check "$BOOTSTRAP"
  NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$BOOTSTRAP" --adopt "$BASE_URL" "$NODE_DIR/start.sh"
  if [[ -x "$BIN_DIR/nera-node" && ! -e "$BIN_DIR/nera-node.before-supervisor" ]]; then cp -p "$BIN_DIR/nera-node" "$BIN_DIR/nera-node.before-supervisor"; fi
  case "$(uname -s)" in
    Darwin) launchctl kickstart -k "gui/$(id -u)/top.madebynight.nera-node";;
    Linux)
      if [[ -f "$HOME/.config/systemd/user/nera-node.service" ]] && systemctl --user is-active --quiet nera-node; then
        systemctl --user restart nera-node
      elif [[ "$(id -u)" -eq 0 ]] && systemctl is-active --quiet nera-node; then
        systemctl restart nera-node
      elif [[ -x "$BIN_DIR/nera-node" ]]; then "$BIN_DIR/nera-node" restart
      else echo 'Node was staged; restart its existing service manager' >&2; exit 1; fi;;
  esac
  if [[ -x "$BIN_DIR/nera-node.before-supervisor" ]]; then
    WRAPPER="$BIN_DIR/nera-node.upgrade-$$"
    cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
set -e
case "\${1:-status}" in
  status) set -a; source "$ENV_FILE"; set +a; NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --status ;;
  update) NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --update "$BASE_URL" && "$BIN_DIR/nera-node.before-supervisor" restart ;;
  *) exec "$BIN_DIR/nera-node.before-supervisor" "\$@" ;;
esac
EOF
    chmod +x "$WRAPPER"; mv "$WRAPPER" "$BIN_DIR/nera-node"
  fi
  echo "Existing node $NERA_NODE_ID updated with its saved configuration."
  exit 0
fi

mkdir -p "$NODE_DIR" "$ENV_DIR" "$BIN_DIR"
if [[ -z "$(command -v npm || true)" ]]; then echo 'npm is required' >&2; exit 1; fi
if ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20 ? 0 : 1)'; then echo 'Node.js >=20 is required' >&2; exit 1; fi
curl -fsSL "$BASE_URL/nera-node/watchdog.mjs" -o "$NODE_DIR/watchdog-incoming.mjs"
"$NODE_BIN" --check "$NODE_DIR/watchdog-incoming.mjs"
NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$NODE_DIR/watchdog-incoming.mjs" --update "$BASE_URL"
mv "$NODE_DIR/watchdog-incoming.mjs" "$NODE_DIR/watchdog.mjs"

if [[ ! -d "$NODE_DIR/node_modules/ws" ]]; then
  # npm init -y rejects the dotted directory name ".nera-node"; npm then walks
  # up to the parent folder, so the daemon never sees the dependency.
  if [[ ! -f "$NODE_DIR/package.json" ]]; then
    printf '{"name":"nera-node","private":true}
' > "$NODE_DIR/package.json"
  fi
  (cd "$NODE_DIR" && npm install --no-save --silent ws)
  if [[ ! -d "$NODE_DIR/node_modules/ws" ]]; then
    echo "Error: failed to install the 'ws' dependency into $NODE_DIR/node_modules." >&2
    exit 1
  fi
fi

_IN_WS_URL="${NERA_CLOUD_WS_URL:-}"
_IN_NODE_ID="${NERA_NODE_ID:-}"
_IN_SECRET="${NERA_NODE_SECRET:-}"
_IN_WORKDIR="${NERA_WORKDIR:-${NERA_WORKSPACES_DIR:-}}"
_IN_M_HOST="${MAGPIE_HOST:-}"
_IN_M_KEY="${MAGPIE_CLIENT_KEY:-}"
_IN_NOTIFY_ENABLED="${NERA_NOTIFY_ENABLED:-}"
_IN_NOTIFY_COPY_PROMPT="${NERA_NOTIFY_COPY_PROMPT:-}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  source "$ENV_FILE" || true
  set +a
fi

DEFAULT_HOST="$(hostname -s 2>/dev/null || hostname)"
NODE_ID="${_IN_NODE_ID:-${NERA_NODE_ID:-$DEFAULT_HOST}}"
WS_URL="${_IN_WS_URL:-${NERA_CLOUD_WS_URL:-wss://nera.example.com/ws/node}}"
SECRET="${_IN_SECRET:-${NERA_NODE_SECRET:-}}"
WORK_DIR="${_IN_WORKDIR:-${NERA_WORKSPACES_DIR:-$HOME/workspaces}}"
M_HOST="${_IN_M_HOST:-${MAGPIE_HOST:-$BASE_URL}}"
M_KEY="${_IN_M_KEY:-${MAGPIE_CLIENT_KEY:-}}"
NOTIFY_ENABLED="${_IN_NOTIFY_ENABLED:-${NERA_NOTIFY_ENABLED:-true}}"
NOTIFY_COPY_PROMPT="${_IN_NOTIFY_COPY_PROMPT:-${NERA_NOTIFY_COPY_PROMPT:-false}}"
mkdir -p "$WORK_DIR"

# printf %q is consumed by bash, including directories containing spaces or apostrophes.
{
  printf 'NERA_CLOUD_WS_URL=%q\nNERA_LOCAL_CONTROL_ORIGIN=%q\nNERA_NODE_ID=%q\nNERA_NODE_SECRET=%q\n' "$WS_URL" "$BASE_URL" "$NODE_ID" "$SECRET"
  printf 'NERA_LOCAL_STATUS_FILE=%q\n' "$ENV_DIR/node-status.json"
  printf 'NERA_NOTIFY_ENABLED=%q\nNERA_NOTIFY_COPY_PROMPT=%q\n' "$NOTIFY_ENABLED" "$NOTIFY_COPY_PROMPT"
  printf 'NERA_WORKSPACES_DIR=%q\nMAGPIE_HOST=%q\nMAGPIE_CLIENT_KEY=%q\nNERA_NODE_DIR=%q\n' "$WORK_DIR" "$M_HOST" "$M_KEY" "$NODE_DIR"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

cat > "$NODE_DIR/start.sh" <<EOF
#!/usr/bin/env bash
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
set -a
source "$ENV_FILE"
set +a
exec "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --supervise
EOF
chmod +x "$NODE_DIR/start.sh"

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/top.madebynight.nera-node.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>top.madebynight.nera-node</string>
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
  status) source "$ENV_FILE"; NERA_LOCAL_STATUS_FILE="\${NERA_LOCAL_STATUS_FILE:-$ENV_DIR/node-status.json}" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --status ;;
  update) NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --update "$BASE_URL" && launchctl kickstart -k "gui/\$(id -u)/top.madebynight.nera-node" ;;
  *)       echo "Usage: nera-node {status|restart|stop|logs}" ;;
esac
EOF
  chmod +x "$BIN_DIR/nera-node"
else
  STARTED_MODE=""
  if command -v systemctl >/dev/null 2>&1; then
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
    if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable nera-node >/dev/null 2>&1 && systemctl --user restart nera-node >/dev/null 2>&1; then
      loginctl enable-linger "${USER:-$(id -un)}" >/dev/null 2>&1 || true
      STARTED_MODE="systemd-user"
    elif [[ "$(id -u)" -eq 0 ]] && [[ -d /etc/systemd/system ]]; then
      cat > /etc/systemd/system/nera-node.service <<EOF
[Unit]
Description=Nera Local Execution Node
After=network-online.target

[Service]
ExecStart=$NODE_DIR/start.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
      systemctl daemon-reload
      systemctl enable nera-node
      systemctl restart nera-node
      STARTED_MODE="systemd-system"
    fi
  fi

  if [[ -z "$STARTED_MODE" ]]; then
    pkill -f "$NODE_DIR/watchdog.mjs --supervise" >/dev/null 2>&1 || true
    pkill -f "$NODE_DIR/daemon.mjs" >/dev/null 2>&1 || true
    nohup "$NODE_DIR/start.sh" >> "$NODE_DIR/daemon.log" 2>&1 < /dev/null &
    STARTED_MODE="nohup"
  fi

  printf '{"mode":"%s"}\n' "$STARTED_MODE" > "$NODE_DIR/service-mode.json"
  cat > "$BIN_DIR/nera-node" <<EOF
#!/usr/bin/env bash
case "\${1:-status}" in
  restart)
    if [[ "$STARTED_MODE" == "systemd-user" ]]; then systemctl --user restart nera-node
    elif [[ "$STARTED_MODE" == "systemd-system" ]]; then systemctl restart nera-node
    else pkill -f "$NODE_DIR/watchdog.mjs --supervise" || true; nohup "$NODE_DIR/start.sh" >> "$NODE_DIR/daemon.log" 2>&1 < /dev/null & fi ;;
  stop)
    if [[ "$STARTED_MODE" == "systemd-user" ]]; then systemctl --user stop nera-node
    elif [[ "$STARTED_MODE" == "systemd-system" ]]; then systemctl stop nera-node
    else pkill -f "$NODE_DIR/watchdog.mjs --supervise" || true; fi ;;
  logs)
    if [[ "$STARTED_MODE" == "systemd-user" ]]; then journalctl --user -u nera-node -n 50 -f
    elif [[ "$STARTED_MODE" == "systemd-system" ]]; then journalctl -u nera-node -n 50 -f
    else tail -n 50 -f "$NODE_DIR/daemon.log"; fi ;;
  status)
    source "$ENV_FILE"; NERA_LOCAL_STATUS_FILE="\${NERA_LOCAL_STATUS_FILE:-$ENV_DIR/node-status.json}" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --status ;;
  update) NERA_NODE_DIR="$NODE_DIR" "$NODE_BIN" "$NODE_DIR/watchdog.mjs" --update "$BASE_URL" && "$BIN_DIR/nera-node" restart ;;
  *) echo "Usage: nera-node {status|restart|stop|logs}" ;;
esac
EOF
  chmod +x "$BIN_DIR/nera-node"
fi

echo "Nera node ($NODE_ID) installed & started. Shortcut: $BIN_DIR/nera-node {status|restart|stop|logs}"
