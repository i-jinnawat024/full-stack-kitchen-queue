#!/bin/sh
# Database backups for the shop.
#
#   backup.sh daemon                      run forever: one backup a day at BACKUP_HOUR
#   backup.sh once                        one backup now (the deploy script does this first)
#   backup.sh list                        show what is on disk
#   backup.sh restore FILE [DB]           restore FILE into a NEW database DB (default food_restore)
#
# A backup is only "good" once it has been read back: every dump is checked with
# pg_restore --list before it replaces its .partial name, so a truncated or
# corrupt file never looks like a backup. The status file's modification time is
# what the app exports as backup_last_success_timestamp_seconds, and it only
# moves when EVERYTHING configured worked (including the off-site copy).
set -eu

BACKUP_DIR=${BACKUP_DIR:-/backups}
BACKUP_HOUR=${BACKUP_HOUR:-3}          # 03:00 in the container's TZ (Asia/Bangkok in compose)
BACKUP_KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
BACKUP_REMOTE=${BACKUP_REMOTE:-}       # e.g. r2:my-bucket/food ; empty = keep on this machine only
STATUS=$BACKUP_DIR/last_success
export PGHOST=${PGHOST:-db} PGUSER=${PGUSER:-food} PGDATABASE=${PGDATABASE:-food}

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') backup: $*"; }

# Only one backup at a time. Without this, the deploy script's "once" races the daemon's own
# first backup on a fresh install: both write the same .partial file and one fails its read-back.
backup_once() {
  mkdir -p "$BACKUP_DIR"
  flock "$BACKUP_DIR/.lock" "$0" _run
}

backup_run() {
  name="food-$(date +%Y%m%d-%H%M%S)-$$.dump"
  tmp="$BACKUP_DIR/$name.partial"

  # -Fc: compressed custom format, restorable table by table with pg_restore.
  if ! pg_dump -Fc -f "$tmp"; then
    rm -f "$tmp"; log "ERROR pg_dump failed"; return 1
  fi
  # Read it back: catches truncation and corruption now, not on the day you need it.
  if ! pg_restore --list "$tmp" >/dev/null; then
    rm -f "$tmp"; log "ERROR dump could not be read back"; return 1
  fi
  mv "$tmp" "$BACKUP_DIR/$name"
  log "wrote $name ($(du -h "$BACKUP_DIR/$name" | cut -f1))"

  # Keep BACKUP_KEEP_DAYS days locally, but never delete the newest file.
  find "$BACKUP_DIR" -name 'food-*.dump' -mtime +"$BACKUP_KEEP_DAYS" ! -newer "$BACKUP_DIR/$name" -print -delete \
    | sed 's/^/backup: pruned /' || true

  if [ -n "$BACKUP_REMOTE" ]; then
    # copy, not sync: deleting old files off-site is the bucket's lifecycle rule, so a bug
    # here (or an empty local dir) can never wipe the off-site copies.
    if ! rclone copy "$BACKUP_DIR/$name" "$BACKUP_REMOTE" --log-level ERROR; then
      log "ERROR off-site copy to $BACKUP_REMOTE failed (local copy is kept)"; return 1
    fi
    log "copied to $BACKUP_REMOTE"
  fi
  touch "$STATUS"
}

seconds_until_next() {
  now=$(date +%s)
  today=$(date -d "$(date +%Y-%m-%d) $BACKUP_HOUR:00:00" +%s)
  if [ "$today" -le "$now" ]; then today=$((today + 86400)); fi
  echo $((today - now))
}

restore() {
  file=${1:?usage: backup.sh restore FILE [DB]}
  db=${2:-food_restore}
  [ -f "$file" ] || { log "no such file: $file"; return 1; }
  [ "$db" != "$PGDATABASE" ] || { log "refusing to restore over the live database '$PGDATABASE'; restore into a new name, then swap (see deploy/prod/README.md)"; return 1; }
  if psql -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'" | grep -q 1; then
    log "database $db already exists: drop it first"; return 1
  fi
  psql -d postgres -v ON_ERROR_STOP=1 -qc "CREATE DATABASE \"$db\""
  # --no-owner: the dump's owner is the role that made it, restoring as another role is fine.
  pg_restore -d "$db" --no-owner --exit-on-error "$file"
  log "restored $file into database $db"
  psql -d "$db" -tA -c "SELECT 'orders', count(*) FROM orders UNION ALL SELECT 'menu_items', count(*) FROM menu_items UNION ALL SELECT 'notifications', count(*) FROM notifications"
}

case "${1:-daemon}" in
  once)    backup_once ;;
  _run)    backup_run ;;
  list)    ls -lh "$BACKUP_DIR" ;;
  restore) shift; restore "$@" ;;
  daemon)
    log "daemon started: daily at $BACKUP_HOUR:00, keep $BACKUP_KEEP_DAYS days, remote='${BACKUP_REMOTE:-none}'"
    # A fresh install gets its first backup at once, so the "backup is stale" alert
    # has something to measure and a broken setup shows up on day one, not day 14.
    [ -f "$STATUS" ] || until backup_once; do log "retrying in 5 min"; sleep 300; done
    while :; do
      wait_s=$(seconds_until_next)
      log "next backup in ${wait_s}s"
      sleep "$wait_s"
      until backup_once; do log "retrying in 15 min"; sleep 900; done
    done ;;
  *) echo "usage: backup.sh daemon|once|list|restore FILE [DB]"; exit 2 ;;
esac
