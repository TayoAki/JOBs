#!/usr/bin/env bash
# First-time setup for Relay + Vane. Safe to re-run: it only fills in what's missing.
#
#   ./setup.sh you@example.com
#
# 1. Creates .env from .env.example and generates the database password and SearxNG secret.
# 2. Starts Postgres and Relay, then creates your Relay account (printing its password once),
#    grants INITIAL_CREDIT_USD of credit, and creates an API key for Vane.
# 3. Starts everything.
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "error: $*" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || die "Docker with the Compose plugin is required (docker compose version)."

[ -f .env ] || cp .env.example .env

get_env() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
set_env() {
  if grep -qE "^$1=" .env; then
    local tmp; tmp=$(mktemp)
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' .env > "$tmp" && cat "$tmp" > .env && rm -f "$tmp"
  else
    echo "$1=$2" >> .env
  fi
}
secret() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

[ -n "$(get_env POSTGRES_PASSWORD)" ] || set_env POSTGRES_PASSWORD "$(secret)"
[ -n "$(get_env SEARXNG_SECRET)" ] || set_env SEARXNG_SECRET "$(secret)"

if [ -z "$(get_env OPENROUTER_API_KEY)$(get_env OPENAI_API_KEY)$(get_env ANTHROPIC_API_KEY)$(get_env GEMINI_API_KEY)" ]; then
  die "Add at least one provider key (OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY) to bundle/.env, then run this again."
fi

echo "Starting Postgres and Relay (the first build takes a few minutes)..."
docker compose up -d --wait postgres relay

if [ -z "$(get_env RELAY_API_KEY)" ]; then
  email="${1:-$(get_env ADMIN_EMAIL)}"
  if [ -z "$email" ]; then
    read -r -p "Email for your Relay account: " email
  fi
  [ -n "$email" ] || die "An email is needed for your Relay account."
  set_env ADMIN_EMAIL "$email"
  credit="$(get_env INITIAL_CREDIT_USD)"

  args=(--email "$email" --key-name vane)
  [ -n "$credit" ] && [ "$credit" != "0" ] && args+=(--grant-usd "$credit")
  output=$(docker compose exec -T relay bun src/cli/bootstrap.ts "${args[@]}")
  key=$(printf '%s\n' "$output" | grep -o 'sk-relay-v1-[0-9a-f]*' | head -1)
  [ -n "$key" ] || die "Could not create Vane's API key: $output"
  set_env RELAY_API_KEY "$key"
  printf '%s\n' "$output" | grep -v 'sk-relay-v1-' | grep -v 'Shown once' || true
fi

echo "Starting SearxNG and Vane..."
docker compose up -d --wait

relay_port="$(get_env RELAY_PORT)"; vane_port="$(get_env VANE_PORT)"
cat <<EOF

Ready.
  Vane (search):        http://localhost:${vane_port:-3000}
  Relay (dashboard):    http://localhost:${relay_port:-8080}   sign in as $(get_env ADMIN_EMAIL)

In Vane's first-run screen the "Relay" connection is already set up: pick a chat model and an
embedding model (Relay's, or a free local one) and start searching. Every model call shows up
in Relay's Activity page, labelled "Vane".
EOF
