#!/usr/bin/env bash
# Choose the secret you will type into the local client, and print the two values the server
# needs. The secret is not stored anywhere and is not written to disk by this script.
#
#   ./set-secret.sh              first time: prints WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD
#   ./set-secret.sh --rotate     keep the server's setup from .env, print only a new record
#
# Add the printed lines to .env, then: docker compose up -d --build heimdall
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" = "--rotate" ]; then
  if [ ! -f .env ] || ! grep -q '^WEB_OPAQUE_SETUP=' .env; then
    echo "No WEB_OPAQUE_SETUP in .env to keep. Run without --rotate." >&2
    exit 1
  fi
  WEB_OPAQUE_SETUP="$(grep '^WEB_OPAQUE_SETUP=' .env | head -n 1 | cut -d= -f2-)"
  export WEB_OPAQUE_SETUP
fi

read -r -s -p "New secret (12+ characters): " first; echo >&2
read -r -s -p "Repeat the secret: " second; echo >&2
if [ "$first" != "$second" ]; then
  echo "The two entries differ." >&2
  exit 1
fi

printf '%s\n' "$first" | node src/register-secret.mjs
unset first second
