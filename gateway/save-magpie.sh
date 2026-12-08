#!/usr/bin/env bash
set -euo pipefail

ENC_FILE="${NERA_MAGPIE_ENC_FILE:-/etc/nera/magpie-config.tar.gz.enc}"
ENV_FILE="${NERA_MAGPIE_ENV_FILE:-/etc/nera/magpie.env}"
TMPFS_MAGPIE="/run/nera-magpie/config/magpie"

if [[ -z "${NERA_MASTER_KEY:-}" && -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

if [[ -z "${NERA_MASTER_KEY:-}" ]]; then
  echo "NERA_MASTER_KEY is required (pass via env or $ENV_FILE)" >&2
  exit 1
fi
if [[ ! -d "$TMPFS_MAGPIE" ]]; then
  echo "Magpie tmpfs config dir not found: $TMPFS_MAGPIE" >&2
  exit 1
fi

mkdir -p "$(dirname "$ENC_FILE")"
chmod 700 "$(dirname "$ENC_FILE")"

FILES=()
for f in providers.json logins.json settings.json gateway.json caller-keys.json plugins.json plugins.yml plugin-auth.json plugin-providers.json; do
  if [[ -f "$TMPFS_MAGPIE/$f" ]]; then
    FILES+=("$f")
  fi
done

if [[ ${#FILES[@]} -eq 0 ]]; then
  echo "No Magpie config files found in $TMPFS_MAGPIE" >&2
  exit 1
fi

umask 177
(cd "$TMPFS_MAGPIE" && tar -czf - "${FILES[@]}") \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -out "${ENC_FILE}.tmp" -pass env:NERA_MASTER_KEY
mv "${ENC_FILE}.tmp" "$ENC_FILE"
chmod 600 "$ENC_FILE"
echo "Saved encrypted Magpie config to $ENC_FILE"
