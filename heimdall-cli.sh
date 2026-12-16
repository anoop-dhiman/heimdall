#!/usr/bin/env bash
# Terminal client for Heimdall. Same sealed protocol and OPAQUE sign-in as the browser client.
#   ./heimdall-cli.sh                                  # the local instance, http://127.0.0.1:8787/
#   ./heimdall-cli.sh https://example.com/heimdall/web/
#   ./heimdall-cli.sh https://example.com/heimdall/web/ -p "what pods are failing?"
#   HEIMDALL_URL=... ./heimdall-cli.sh
#
# Uses Node 22 if it is installed. Otherwise it runs the client in a small Node container
# (Dockerfile.cli), so the only requirement is Docker. Force the container with
# HEIMDALL_CLI_DOCKER=1.
#
# Container options:
#   HEIMDALL_DOCKER_NETWORK   Docker network to join, e.g. the one Heimdall's compose file made
#                             (then use http://heimdall:8787/ with --allow-insecure-http), or
#                             "host" on Linux to reach 127.0.0.1.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

use_node() {
  command -v node >/dev/null 2>&1 || return 1
  [ "${HEIMDALL_CLI_DOCKER:-}" = "1" ] && return 1
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] 2>/dev/null
}

if use_node; then
  exec node "$SCRIPT_DIR/src/cli.mjs" "$@"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[-] Needs Node 22 or newer, or Docker, on this machine." >&2
  exit 1
fi

# The image is tagged with a hash of the client files, so it is rebuilt when they change.
FILES=("$SCRIPT_DIR/Dockerfile.cli" "$SCRIPT_DIR"/src/{cli,channel-client,build-client,opaque-params}.mjs "$SCRIPT_DIR"/src/vendor/*)
if command -v sha256sum >/dev/null 2>&1; then HASH=(sha256sum); else HASH=(shasum -a 256); fi
TAG="heimdall-cli:$(cat "${FILES[@]}" | "${HASH[@]}" | cut -c1-12)"
if ! docker image inspect "$TAG" >/dev/null 2>&1; then
  echo "[+] Building $TAG (first run only)..." >&2
  docker build -q -f "$SCRIPT_DIR/Dockerfile.cli" -t "$TAG" "$SCRIPT_DIR" >/dev/null
fi

# --init runs a tiny init as PID 1; without it Node ignores Ctrl+C and `docker stop`.
ARGS=(run --rm -i --init --read-only --cap-drop ALL --security-opt no-new-privileges)
# A terminal only when both ends are one, so `-p ... > file` keeps stdout and stderr apart.
if [ -t 0 ] && [ -t 1 ]; then ARGS+=(-t); fi
if [ -n "${HEIMDALL_DOCKER_NETWORK:-}" ]; then ARGS+=(--network "$HEIMDALL_DOCKER_NETWORK"); fi

# Inside a container, 127.0.0.1 is the container itself. With the default network, point a
# local address (including the default, http://127.0.0.1:8787/) at the host instead.
LOCAL_URL='^http://(127\.0\.0\.1|localhost)([:/]|$)'
to_host() { local u="${1/127.0.0.1/host.docker.internal}"; printf '%s' "${u/localhost/host.docker.internal}"; }
CLI_ARGS=()
REWRITE=0
HAVE_URL=0
SKIP=0
for arg in "$@"; do
  if [ "$SKIP" = 1 ]; then SKIP=0; CLI_ARGS+=("$arg"); continue; fi   # the text after -p
  case "$arg" in -p|--prompt) SKIP=1 ;; esac
  if [[ "$arg" =~ ^https?:// ]]; then
    HAVE_URL=1
    if [ -z "${HEIMDALL_DOCKER_NETWORK:-}" ] && [[ "$arg" =~ $LOCAL_URL ]]; then arg="$(to_host "$arg")"; REWRITE=1; fi
  fi
  CLI_ARGS+=("$arg")
done
if [ "$HAVE_URL" = 0 ] && [ -z "${HEIMDALL_DOCKER_NETWORK:-}" ]; then
  URL="${HEIMDALL_URL:-http://127.0.0.1:8787/}"
  if [[ "$URL" =~ $LOCAL_URL ]]; then ARGS+=(-e "HEIMDALL_URL=$(to_host "$URL")"); REWRITE=1; else ARGS+=(-e "HEIMDALL_URL=$URL"); fi
fi
if [ "$REWRITE" = 1 ]; then
  CLI_ARGS+=(--allow-insecure-http)
  ARGS+=(--add-host host.docker.internal:host-gateway)   # Linux; Docker Desktop already has it
fi

# Names without a value pass the variable through from this shell, so the secret never
# appears in the command line.
for name in HEIMDALL_SECRET HEIMDALL_HISTORY NO_COLOR TERM; do
  if [ -n "${!name:-}" ]; then ARGS+=(-e "$name"); fi
done
if [ "$HAVE_URL" = 0 ] && [ -n "${HEIMDALL_DOCKER_NETWORK:-}" ] && [ -n "${HEIMDALL_URL:-}" ]; then ARGS+=(-e HEIMDALL_URL); fi
exec docker "${ARGS[@]}" "$TAG" ${CLI_ARGS[@]+"${CLI_ARGS[@]}"}
