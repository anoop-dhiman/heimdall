#!/usr/bin/env bash
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

read -s -p "Web password: " PASS
echo
if [ -z "$PASS" ]; then
  echo "Password cannot be empty." >&2
  exit 1
fi

printf '%s' "$PASS" | node src/hash-password.mjs
unset PASS
