#!/usr/bin/env bash
# Called by start.sh and upgrade.sh. The TLS proxy is the only way to reach the
# web UI and it requires client certificates, so refuse to start without them.
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="$SCRIPT_DIR/certs"

missing=0
for f in ca.crt server.crt server.key; do
  if [ ! -s "$DIR/$f" ]; then
    echo "[-] Missing certs/$f" >&2
    missing=1
  fi
done
if [ "$missing" -eq 1 ]; then
  echo "    Create them first:" >&2
  echo "      ./gen-certs.sh init <hostname-or-ip> [...]" >&2
  echo "      ./gen-certs.sh client <name>" >&2
  exit 1
fi

if ! openssl x509 -in "$DIR/server.crt" -noout -checkend 0 >/dev/null 2>&1; then
  echo "[-] certs/server.crt has expired. Move certs/ aside and run ./gen-certs.sh init again." >&2
  exit 1
fi
if ! openssl x509 -in "$DIR/server.crt" -noout -checkend 2592000 >/dev/null 2>&1; then
  echo "[!] certs/server.crt expires within 30 days." >&2
fi

if ! ls "$DIR"/client-*.p12 >/dev/null 2>&1; then
  echo "[!] No client certificate has been issued yet, so no browser can connect." >&2
  echo "    Run: ./gen-certs.sh client <name>" >&2
fi
