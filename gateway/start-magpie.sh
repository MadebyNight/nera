#!/usr/bin/env bash
set -euo pipefail

ENC_FILE="${NERA_MAGPIE_ENC_FILE:-/etc/nera/magpie-config.tar.gz.enc}"
KEY_FILE="${NERA_MASTER_KEY_FILE:-/etc/nera/master.key}"
ENV_FILE="${NERA_MAGPIE_ENV_FILE:-/etc/nera/magpie.env}"
TMPFS_DIR="/run/nera-magpie/config"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "${NERA_MASTER_KEY:-}" && -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

if [[ ! -f "$ENC_FILE" ]]; then
  echo "Encrypted Magpie config not found: $ENC_FILE" >&2
  exit 1
fi

mkdir -p "$TMPFS_DIR/magpie" "$TMPFS_DIR/home/.codex" "$TMPFS_DIR/cache" "$TMPFS_DIR/data" "$TMPFS_DIR/state"
chmod 700 /run/nera-magpie "$TMPFS_DIR" "$TMPFS_DIR/magpie"

if [[ -n "${NERA_MASTER_KEY:-}" ]]; then
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in "$ENC_FILE" -pass env:NERA_MASTER_KEY \
    | tar -xzf - -C "$TMPFS_DIR/magpie"
elif [[ -f "$KEY_FILE" ]]; then
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in "$ENC_FILE" -pass "file:$KEY_FILE" \
    | tar -xzf - -C "$TMPFS_DIR/magpie"
else
  echo "Provide NERA_MASTER_KEY or $KEY_FILE" >&2
  exit 1
fi

chown -R 65532:65532 "$TMPFS_DIR"
chmod -R u+rwX,go-rwx "$TMPFS_DIR"
if [[ -f /etc/nera/cloud.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /etc/nera/cloud.env
  set +a
fi
docker compose -f "$SCRIPT_DIR/docker-compose.yml" up -d
