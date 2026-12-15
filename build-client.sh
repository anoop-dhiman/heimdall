#!/usr/bin/env bash
# Builds the local client: one HTML file you open from disk, never served by Heimdall.
#   ./build-client.sh https://example.com/heimdall/web/ [--out file] [--ask-key]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
exec node src/build-client.mjs "$@"
