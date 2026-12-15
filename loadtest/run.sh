#!/usr/bin/env bash
# Runs the rush scenario against a throwaway server and database, so it never
# touches your dev data:
#   - recreates database `food_load` on the compose Postgres and seeds the menu
#   - starts the server on :18081 (metrics on :19091) with dev auth
#   - runs k6, then prints the server's own view (pool waits, queues, errors)
#   - stops the server it started
#
#   CUSTOMERS=200 DURATION=5m ./loadtest/run.sh
#   LOAD_POOL=25 ...   # database pool size (default 25)
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE=${COMPOSE:-docker-compose}
command -v "$COMPOSE" >/dev/null 2>&1 || COMPOSE="docker compose"
command -v k6 >/dev/null 2>&1 || { echo "k6 is not installed (brew install k6)"; exit 1; }

PORT=${LOAD_PORT:-18081}
MPORT=${LOAD_METRICS_PORT:-19091}
DBURL="postgres://food:food@localhost:5433/food_load?sslmode=disable${LOAD_POOL:+&pool_max_conns=$LOAD_POOL}"

# The shop only takes orders during opening hours (default 10:00-20:00 in the
# shop's time zone). Pick a zone where it is 14:00 right now, so the test works
# at any hour. Override with SHOP_TIMEZONE to use a real one.
if [ -z "${SHOP_TIMEZONE:-}" ]; then
  utc_h=$((10#$(date -u +%H)))
  off=$(( (14 - utc_h + 24) % 24 ))
  [ "$off" -gt 12 ] && off=$((off - 24))
  if   [ "$off" -gt 0 ]; then SHOP_TIMEZONE="Etc/GMT-$off"
  elif [ "$off" -lt 0 ]; then SHOP_TIMEZONE="Etc/GMT+$((-off))"
  else SHOP_TIMEZONE="Etc/GMT"; fi
fi
echo "shop time zone for this run: $SHOP_TIMEZONE"

$COMPOSE up -d db >/dev/null
$COMPOSE exec -T db psql -q -U food -d postgres -c "DROP DATABASE IF EXISTS food_load WITH (FORCE)" -c "CREATE DATABASE food_load" >/dev/null

(cd backend && go build -o bin/server ./cmd/server)
LOG=$(mktemp -t loadtest-server.XXXXXX)
env -i PATH="$PATH" HOME="$HOME" \
  DATABASE_URL="$DBURL" HTTP_ADDR=":$PORT" METRICS_ADDR="127.0.0.1:$MPORT" \
  DEV_AUTH=true SHOP_PIN="${SHOP_PIN:-1234}" SHOP_TIMEZONE="$SHOP_TIMEZONE" \
  LOG_LEVEL=warn backend/bin/server >"$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true; wait $SERVER 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
  curl -fsS "localhost:$PORT/healthz" >/dev/null 2>&1 && break
  sleep 0.3
done
curl -fsS "localhost:$PORT/healthz" >/dev/null || { echo "server did not start:"; cat "$LOG"; exit 1; }
$COMPOSE exec -T db psql -q -U food -d food_load <backend/seed.sql

set +e
BASE_URL="http://localhost:$PORT" SHOP_PIN="${SHOP_PIN:-1234}" k6 run ${K6_ARGS:-} loadtest/rush.js
K6_EXIT=$?
set -e

echo
echo "=== the server's own view (http://127.0.0.1:$MPORT/metrics) ==="
curl -fsS "127.0.0.1:$MPORT/metrics" | grep -E '^(orders_created_total|http_errors_total|db_pool_|webhook_queue|kitchen_stream|notifications|orders_last_24h|go_goroutines|process_resident)' || true
echo
echo "=== server log (warnings and errors only) ==="
grep -E 'level=(WARN|ERROR)' "$LOG" | head -20 || true
exit $K6_EXIT
