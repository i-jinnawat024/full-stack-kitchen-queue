#!/usr/bin/env bash
# Deploy a version of the shop on this server, and undo it by itself if it does not come up.
#
#   ./deploy.sh ghcr.io/OWNER/REPO:abc1234     deploy that image
#   ./deploy.sh                                redeploy what is configured in APP_IMAGE / the local build
#   ./deploy.sh --rollback                     go back to the image that ran before the last deploy
#
# What it does, in order, and why:
#   1. checks .env has what the app needs (a half-configured start is worse than none)
#   2. takes a database backup first   -> the only real way back if a migration goes wrong
#   3. pulls the new image BEFORE touching anything running (a failed pull changes nothing)
#   4. restarts only the app (database, backups, Caddy, Prometheus keep running)
#   5. waits for the app's health check; if it never turns healthy, starts the previous image again
#
# Database migrations run when the app starts, and they only go forward. Rolling back the IMAGE does
# not undo a migration: keep migrations compatible with the previous version (add columns/tables
# first, remove them in a later release), or restore the pre-deploy backup (see README).
set -euo pipefail

cd "$(dirname "$0")"
STATE=.deploy-state
WAIT_SECONDS=${WAIT_SECONDS:-90}

if docker compose version >/dev/null 2>&1; then DC=(docker compose); else DC=(docker-compose); fi
DC+=(-f docker-compose.yml --env-file .env)

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -f .env ] || die "deploy/prod/.env is missing. Copy env.example to .env and fill it in."
for v in DOMAIN POSTGRES_PASSWORD LIFF_ID LINE_LOGIN_CHANNEL_ID LINE_CHANNEL_SECRET LINE_CHANNEL_ACCESS_TOKEN SHOP_PIN OWNER_PIN SESSION_SECRET; do
  grep -Eq "^${v}=.+" .env || die "$v is empty in deploy/prod/.env"
done

[ "$(sed -n 's/^SHOP_PIN=//p' .env | head -1 | tr -d '[:space:]"'"'"'' | wc -c)" -ge 8 ] || die "SHOP_PIN in deploy/prod/.env must be at least 8 characters (it confirms payments): the server would refuse to start"

current_image() { # what the running app container was started from
  local id; id=$("${DC[@]}" ps -q app 2>/dev/null | head -1)
  [ -n "$id" ] && docker inspect --format '{{.Config.Image}}' "$id" 2>/dev/null || true
}

wait_healthy() {
  local id status i
  for ((i = 0; i < WAIT_SECONDS; i += 2)); do
    id=$("${DC[@]}" ps -q app 2>/dev/null | head -1)
    status=$([ -n "$id" ] && docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)
    [ "$status" = healthy ] && return 0
    sleep 2
  done
  return 1
}

pull_image() { # $1 = image reference. A failed pull changes nothing that is running.
  export APP_IMAGE="$1"
  "${DC[@]}" pull app
}

start_app() { # $1 = image reference, or empty for the compose default
  if [ -n "$1" ]; then export APP_IMAGE="$1"; else unset APP_IMAGE || true; fi
  # compose's own exit code is NOT trusted here: with a crashing app, "up" fails because Caddy
  # waits for a healthy app. Whether the release works is decided by running_ok below.
  "${DC[@]}" up -d --no-build --remove-orphans || true
}

running_ok() { # $1 = image that must be the one running; true only if it is healthy
  wait_healthy || return 1
  [ -z "$1" ] || [ "$(current_image)" = "$1" ]
}

case "${1:-}" in
  --rollback)
    [ -f "$STATE" ] && PREV=$(sed -n 's/^previous=//p' "$STATE") || PREV=""
    [ -n "${PREV:-}" ] || die "no previous image recorded in deploy/prod/$STATE"
    say "rolling back to $PREV"
    pull_image "$PREV" || die "could not pull $PREV"
    start_app "$PREV"
    running_ok "$PREV" || die "previous image $PREV did not become healthy either: look at '${DC[*]} logs app'"
    printf 'current=%s\nprevious=%s\n' "$PREV" "$(sed -n 's/^current=//p' "$STATE")" >"$STATE"
    say "rolled back, healthy"
    exit 0 ;;
  -*) die "unknown option $1" ;;
esac

NEW=${1:-}
BEFORE=$(current_image)

say "database up, backup first"
"${DC[@]}" up -d --build db backup
"${DC[@]}" exec -T backup /usr/local/bin/backup.sh once || die "pre-deploy backup failed: not deploying. Fix the backup first."

say "deploying ${NEW:-the compose default image}"
if [ -n "$NEW" ]; then pull_image "$NEW" || die "could not pull $NEW. Nothing was changed, the shop is still running as before"; fi
start_app "$NEW"

if running_ok "$NEW"; then
  printf 'current=%s\nprevious=%s\n' "${NEW:-$(current_image)}" "$BEFORE" >"$STATE"
  say "healthy. Now serving ${NEW:-$(current_image)} (before: ${BEFORE:-nothing})"
  exit 0
fi

say "NOT healthy after ${WAIT_SECONDS}s. Last app logs:"
"${DC[@]}" logs --tail 30 app || true
if [ -n "$BEFORE" ]; then
  say "starting the previous image again: $BEFORE"
  start_app "$BEFORE"
  if running_ok "$BEFORE"; then die "deploy of ${NEW:-the default image} failed and was rolled back to $BEFORE"; fi
  die "deploy failed AND the previous image is not healthy: the shop is down. Restore with the README's recovery steps"
fi
die "deploy failed and there is no previous image to return to"
