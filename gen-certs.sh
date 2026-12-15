#!/usr/bin/env bash
# Private certificate authority for the Heimdall TLS proxy.
#
#   ./gen-certs.sh init [host-or-ip ...]   Create the CA and the server certificate.
#                                          Default names: localhost 127.0.0.1
#   ./gen-certs.sh client <name>           Issue a browser certificate (<name>.p12).
#
# Output goes to ./certs (override with CERTS_DIR). Nothing is overwritten.
# Keep certs/ca.key off the server once you have issued the client certificates
# you need; the proxy never reads it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERTS_DIR="${CERTS_DIR:-$SCRIPT_DIR/certs}"
CA_DAYS=3650
LEAF_DAYS=365
TMP=""
trap 'if [ -n "$TMP" ]; then rm -rf "$TMP"; fi' EXIT

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

new_key() {
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out "$1"
  chmod 600 "$1"
}

sign() {
  # sign <csr> <crt> <extfile> <days>
  openssl x509 -req -in "$1" -CA "$CERTS_DIR/ca.crt" -CAkey "$CERTS_DIR/ca.key" \
    -CAcreateserial -out "$2" -days "$4" -extfile "$3" >/dev/null 2>&1
}

cmd_init() {
  if [ -e "$CERTS_DIR/ca.key" ] || [ -e "$CERTS_DIR/server.key" ]; then
    echo "[-] $CERTS_DIR already has a CA or server key. Move it aside to start over." >&2
    exit 1
  fi
  local names=("$@")
  [ ${#names[@]} -gt 0 ] || names=(localhost 127.0.0.1)

  local san=""
  for n in "${names[@]}"; do
    if [[ "$n" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || [[ "$n" == *:* ]]; then
      san+="IP:$n,"
    elif [[ "$n" =~ ^[A-Za-z0-9.-]+$ ]]; then
      san+="DNS:$n,"
    else
      echo "[-] Not a hostname or IP address: $n" >&2
      exit 1
    fi
  done
  san="${san%,}"

  umask 077
  mkdir -p "$CERTS_DIR"
  chmod 700 "$CERTS_DIR"
  TMP="$(mktemp -d)"
  local tmp="$TMP"

  new_key "$CERTS_DIR/ca.key"
  openssl req -x509 -new -key "$CERTS_DIR/ca.key" -out "$CERTS_DIR/ca.crt" -days "$CA_DAYS" \
    -subj "/CN=Heimdall private CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"

  new_key "$CERTS_DIR/server.key"
  openssl req -new -key "$CERTS_DIR/server.key" -out "$tmp/server.csr" -subj "/CN=heimdall"
  cat > "$tmp/server.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=$san
EOF
  sign "$tmp/server.csr" "$CERTS_DIR/server.crt" "$tmp/server.ext" "$LEAF_DAYS"
  chmod 644 "$CERTS_DIR/ca.crt" "$CERTS_DIR/server.crt"

  echo "[+] Created the CA and a server certificate valid for: ${names[*]}"
  echo "    Next: ./gen-certs.sh client <name>"
}

cmd_client() {
  local name="${1:-}"
  if [[ ! "$name" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "[-] Give the certificate a simple name, for example: ./gen-certs.sh client anoop-laptop" >&2
    exit 1
  fi
  if [ ! -f "$CERTS_DIR/ca.key" ]; then
    echo "[-] No CA in $CERTS_DIR. Run ./gen-certs.sh init first." >&2
    exit 1
  fi
  local base="$CERTS_DIR/client-$name"
  if [ -e "$base.p12" ]; then
    echo "[-] $base.p12 already exists. Pick another name." >&2
    exit 1
  fi

  umask 077
  TMP="$(mktemp -d)"
  local tmp="$TMP"

  new_key "$tmp/client.key"
  openssl req -new -key "$tmp/client.key" -out "$tmp/client.csr" -subj "/CN=$name"
  cat > "$tmp/client.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=clientAuth
EOF
  sign "$tmp/client.csr" "$tmp/client.crt" "$tmp/client.ext" "$LEAF_DAYS"

  local pass
  pass="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"
  # SHA1/3DES keeps the file importable by macOS Keychain and Windows. It only
  # protects the file while you move it to the browser machine.
  P12_PASS="$pass" openssl pkcs12 -export -name "Heimdall $name" \
    -inkey "$tmp/client.key" -in "$tmp/client.crt" -certfile "$CERTS_DIR/ca.crt" \
    -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
    -passout env:P12_PASS -out "$base.p12"
  chmod 600 "$base.p12"

  echo "[+] Wrote $base.p12"
  echo "    Import password (shown once): $pass"
  echo "    On the browser machine: import the .p12, and trust $CERTS_DIR/ca.crt as a root."
}

case "${1:-}" in
  init) shift; cmd_init "$@" ;;
  client) shift; cmd_client "$@" ;;
  *) usage ;;
esac
