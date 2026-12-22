#!/usr/bin/env bash
# Run the shop from this computer for a trial with real phones and real LINE.
#
#   ./trial.sh init     create .env (random PINs and secrets, LINE ids copied from the dev .env)
#   ./trial.sh up       build and start; also how you apply a new version
#   ./trial.sh public   open it to the internet through Cloudflare and print the URLs for LINE
#   ./trial.sh private  close it to the internet (the shop keeps running on this computer)
#   ./trial.sh down     close it and stop everything (orders and menu are kept)
#   ./trial.sh logs     follow the app's log
set -euo pipefail
cd "$(dirname "$0")"

PORT=8088
if docker compose version >/dev/null 2>&1; then DC=(docker compose); else DC=(docker-compose); fi
DC+=(-f docker-compose.yml --env-file .env)

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
healthy() { curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; }
pin() { # 8 characters, without the ones that are easy to mix up on a tablet (0 o 1 l i)
  local p=
  while [ ${#p} -lt 8 ]; do p+=$(openssl rand -base64 24 | tr -dc 'a-hjkmnp-z2-9'); done
  echo "${p:0:8}"
}

value() { sed -n "s/^$1=//p" .env | head -1; }

wrangler() ( # Cloudflare's CLI, on the node version this project uses
  cd worker
  if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh >/dev/null; nvm use >/dev/null; fi
  npx --yes wrangler@4.176.2 "$@"
)

init() {
  [ ! -e .env ] || die ".env already exists; edit it instead"
  local shop owner
  shop=$(pin); owner=$(pin)
  while [ "$owner" = "$shop" ]; do owner=$(pin); done
  from_dev() { sed -n "s/^$1=//p" ../../.env 2>/dev/null | head -1; }
  (umask 077; cat > .env <<ENV
# Copy these two from the LINE Developers console (Messaging API channel):
LINE_CHANNEL_SECRET=
LINE_CHANNEL_ACCESS_TOKEN=

# The tunnel token from the Cloudflare dashboard (README.md, step 2). Treat it like a password.
CF_TUNNEL_TOKEN=
# First part of the public address: https://<WORKER_NAME>.<your account>.workers.dev
WORKER_NAME=order
# Filled in by ./trial.sh public
CF_VPC_SERVICE_ID=

LIFF_ID=$(from_dev LIFF_ID)
LINE_LOGIN_CHANNEL_ID=$(from_dev LINE_LOGIN_CHANNEL_ID)
PROMPTPAY_ID=$(from_dev PROMPTPAY_ID)
SHOP_NAME=ร้านของเรา

# "Your user ID" in Messaging API channel > Basic settings: who to message when nobody accepts an order.
SHOP_ALERT_LINE_USER_IDS=
SHOP_ALERT_AFTER=3m

# Kitchen screen PIN (at least 8 characters), and the owner's PIN for changing the menu (at least 6).
SHOP_PIN=$shop
OWNER_PIN=$owner

# Made by trial.sh. Changing POSTGRES_PASSWORD after the first start locks the app out of its database.
POSTGRES_PASSWORD=$(openssl rand -hex 16)
SESSION_SECRET=$(openssl rand -hex 32)

# Not used in a trial, but the production file this one builds on asks for it.
DOMAIN=localhost
ENV
  )
  echo "Created deploy/trial/.env. Fill in the two LINE values at the top, then: ./trial.sh up"
}

up() {
  [ -f .env ] || die "run ./trial.sh init first"
  local v
  for v in LINE_CHANNEL_SECRET LINE_CHANNEL_ACCESS_TOKEN LIFF_ID LINE_LOGIN_CHANNEL_ID; do
    grep -Eq "^$v=.+" .env || die "$v is empty in deploy/trial/.env"
  done
  "${DC[@]}" up -d --build
  local i
  for ((i = 0; i < 60; i++)); do
    if healthy; then echo "Running on this computer: http://localhost:$PORT/shop"; return; fi
    sleep 1
  done
  "${DC[@]}" logs --tail 30 app
  die "the app did not start"
}

public() {
  healthy || die "the shop is not running; ./trial.sh up first"
  local token tunnel service name out url
  token=$(value CF_TUNNEL_TOKEN)
  [ -n "$token" ] || die "CF_TUNNEL_TOKEN is empty in deploy/trial/.env (README.md, step 2)"
  # The token is base64 JSON that carries the tunnel's id.
  tunnel=$(printf %s "$token" | python3 -c 'import base64,json,sys
t=sys.stdin.read().strip(); print(json.loads(base64.b64decode(t+"="*(-len(t)%4)))["t"])' 2>/dev/null) ||
    die "CF_TUNNEL_TOKEN does not look like a tunnel token (copy only the long eyJ... part)"
  out=$(wrangler whoami 2>&1) || true
  if grep -qi "not authenticated" <<<"$out"; then wrangler login; fi

  "${DC[@]}" --profile public up -d cloudflared

  service=$(value CF_VPC_SERVICE_ID)
  if [ -z "$service" ]; then
    out=$(wrangler vpc service create line-food-order --type http --tunnel-id "$tunnel" \
      --hostname app.shop.internal --http-port 8080 2>&1) || die "$out"
    service=$(grep -oE '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' <<<"$out" | grep -v "$tunnel" | head -1) || true
    [ -n "$service" ] || die "created the service but could not read its id; put it in CF_VPC_SERVICE_ID:
$out"
    grep -v '^CF_VPC_SERVICE_ID=' .env > .env.new || true
    echo "CF_VPC_SERVICE_ID=$service" >> .env.new
    chmod 600 .env.new && mv .env.new .env
  fi

  name=$(value WORKER_NAME)
  cat > worker/wrangler.json <<JSON
{
  "name": "${name:-order}",
  "main": "index.js",
  "compatibility_date": "2026-12-01",
  "workers_dev": true,
  "preview_urls": false,
  "vpc_services": [{ "binding": "SHOP", "service_id": "$service" }]
}
JSON
  out=$(wrangler deploy 2>&1) || die "$out"
  url=$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' <<<"$out" | head -1) || true
  [ -n "$url" ] || die "deployed, but could not read the address:
$out"

  local i ok=
  for ((i = 0; i < 30; i++)); do
    if curl -fsS -m 5 "$url/healthz" 2>/dev/null | grep -q '"ok"'; then ok=1; break; fi
    sleep 2
  done
  [ -n "$ok" ] || die "$url does not reach the shop yet. Look at: docker logs line-food-order-trial-cloudflared-1"
  cat <<OUT

LIFF Endpoint URL : $url/
LINE Webhook URL  : $url/webhook/line
Kitchen screen    : $url/shop

Keep the computer awake while the shop is open:  caffeinate -s   (plugged in, lid open)
OUT
}

private() { "${DC[@]}" --profile public stop cloudflared; }

case "${1:-}" in
  init) init ;;
  up) up ;;
  public) public ;;
  private) private ;;
  down) "${DC[@]}" --profile public down ;;
  logs) "${DC[@]}" logs -f --tail 100 app ;;
  *) sed -n '2,11p' "$0"; exit 1 ;;
esac
