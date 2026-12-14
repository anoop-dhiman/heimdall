#!/usr/bin/env bash
# Sourced by start.sh and upgrade.sh. Do not execute directly.

env_value() {
  local file="$1"
  local wanted="$2"
  [ -n "$file" ] && [ -f "$file" ] || return 0
  local line
  line=$(grep -E "^[[:space:]]*${wanted}=" "$file" | tail -n 1 || true)
  [ -n "$line" ] || return 0
  local value="${line#*=}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if [ "${value#\"}" != "$value" ] && [ "${value%\"}" != "$value" ]; then
    value="${value#\"}"
    value="${value%\"}"
  elif [ "${value#\'}" != "$value" ] && [ "${value%\'}" != "$value" ]; then
    value="${value#\'}"
    value="${value%\'}"
  fi
  printf '%s' "$value"
}

# Sets COMPOSE and ENABLE_WEB_PROFILE.
# $1 is an env file for both interpolation and the web-profile check.
# Pass an empty string to let Docker Compose load .env itself.
compose_init() {
  local env_file="${1:-}"
  COMPOSE=(docker compose)
  local key_file="$env_file"
  if [ -n "$env_file" ]; then
    COMPOSE+=(--env-file "$env_file")
  elif [ -f .env ]; then
    key_file=".env"
  else
    key_file=""
  fi

  local authkey=""
  local webhash=""
  if [ -n "$key_file" ]; then
    authkey="$(env_value "$key_file" TS_AUTHKEY)"
    webhash="$(env_value "$key_file" WEB_PASSWORD_HASH)"
  fi

  ENABLE_WEB_PROFILE=0
  if [ -n "$authkey" ] && [ -n "$webhash" ]; then
    COMPOSE+=(--profile web)
    ENABLE_WEB_PROFILE=1
    echo "[+] Tailscale auth key and web password hash found. Starting the web profile."
  elif [ -n "$authkey" ] || [ -n "$webhash" ]; then
    echo "[!] Web UI needs both TS_AUTHKEY and WEB_PASSWORD_HASH. Tailscale sidecar will not start."
  fi
}
