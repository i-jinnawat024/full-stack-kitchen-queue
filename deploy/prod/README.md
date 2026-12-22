# Running the shop on a server

One small Linux server (1 vCPU / 1 GB is enough to *run* it) with Docker and the compose plugin.
The server never compiles anything: CI builds the image, the server pulls it.

```
Internet ──443──> Caddy (HTTPS) ──> app (Go + web) ──> Postgres
                                      │                   ▲
                       Prometheus ────┘ (:9090, internal)  └── backup (pg_dump daily ──> off-site bucket)
```

> **Old version.** The current `web/` does not work with this Go server: customers could not order.
> The shop runs from [`cloudflare/`](../../cloudflare/README.md). To use this one, start from commit `5d9b7fc`,
> the last where both match; its `publish-image` workflow runs on pushes to `main`, today's only by hand.

## 1. One-time setup

**a. Publish an image** (from your laptop, once; afterwards CI does it on every push to `main`)

1. GitHub repo → Settings → Secrets and variables → Actions → **Variables**: add `VITE_LIFF_ID` (your LIFF id; it is
   public, it ends up in the web bundle) and optionally `VITE_SHOP_NAME`.
2. Merge `dev` into `main` (or push a tag `v1.0.0`). The `publish-image` workflow pushes
   `ghcr.io/<owner>/<repo>:<short-sha>` (and `:latest` from main).
3. The package is private by default. On the server: create a GitHub token with only `read:packages`,
   then `docker login ghcr.io -u <your-github-username>` (paste the token; it is stored in `~/.docker/config.json`).

**b. DNS and firewall**: an `A` record for your domain pointing at the server; open ports 80 and 443 only.
Caddy fetches the HTTPS certificate by itself on first start (the DNS record must already be correct).

**c. Configure**
```bash
git clone <repo> && cd <repo>/deploy/prod
cp env.example .env && chmod 600 .env        # fill every value; generate secrets with: openssl rand -hex 24
```

**d. Off-site backups** (do this now, not later). A backup on the same disk dies with the server.
Any S3-compatible bucket works (Cloudflare R2 has a free tier, Backblaze B2, AWS S3). Create a bucket and an
access key that can only write to it, then in `.env`:
```
BACKUP_REMOTE=offsite:my-bucket/food
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Cloudflare        # or AWS, Other ...
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=...
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=...
RCLONE_CONFIG_OFFSITE_ENDPOINT=https://<account>.r2.cloudflarestorage.com
```
The remote must be called `offsite` (that is what the variable names say). The container copies, it never deletes
off-site: set a **lifecycle rule on the bucket** to expire files after ~30 days.
Without `BACKUP_REMOTE` the daily backup still happens but only on this machine. The `BackupStale` alert covers
"no recent backup", not "the backup is on the same disk as the database", so set the remote.

**e. Deploy**
```bash
./deploy.sh ghcr.io/<owner>/<repo>:<short-sha>
```

Then set the LIFF **Endpoint URL** to `https://<DOMAIN>/` and the Messaging API **Webhook URL** to
`https://<DOMAIN>/webhook/line` (see "ต่อ LINE จริง" in the main README).

## 2. Every release

```bash
./deploy.sh ghcr.io/<owner>/<repo>:<short-sha>
```
In order: checks `.env` → takes a database backup (refuses to deploy if it fails) → pulls the image (a failed pull
changes nothing) → restarts only the app → waits up to 90 s for the health check. **If the new version does not
become healthy it starts the previous image again by itself** and exits non-zero. Tested with a deliberately broken
image.

Go back by hand: `./deploy.sh --rollback` (to the image that ran before the last successful deploy).

"Healthy" here means `/healthz` answers, and that only pings the database: it does not place an order. Migrations only go forward, so an image older than the schema can run but still fail. Migration `00005` keeps images back to Phase 0 able to insert orders; below that, check by hand that an order can be placed (open the app from LINE and order one dish) after any rollback.

**Migrations only go forward.** The app applies new migrations when it starts, and rolling back the *image* does not
undo them. So write migrations that the previous version can live with (add a column or table in one release; stop
using and drop the old one in a later release). If a release has to be undone together with its migration, restore
the pre-deploy backup (section 4); you lose orders made since it was taken, which is why you want the shop quiet
when you do that.

## 3. Backups

- Daily at `BACKUP_HOUR` (default 03:00 Bangkok), kept `BACKUP_KEEP_DAYS` (default 14) on the server, copied off-site.
  The first backup is taken as soon as the stack starts.
- Every dump is **read back** (`pg_restore --list`) before it counts. A backup that fails to write, read back, or
  copy off-site is retried (15 min) and leaves the success marker untouched.
- Prometheus alert `BackupStale` fires when there has been no successful backup for 26 hours.
- Look: `docker compose exec backup backup.sh list` · logs: `docker compose logs backup`
- Take one now: `docker compose exec backup backup.sh once`

## 4. Restore (practice this once, on a quiet day, before you need it)

Restoring never overwrites the live database: it creates a new one, you check it, then swap the names.

```bash
docker compose exec backup backup.sh list                         # pick a file
# (new server, or file only off-site?  docker compose exec backup rclone copy offsite:my-bucket/food/food-XXXX.dump /backups)

docker compose stop app                                           # nobody writes while you swap
docker compose exec backup backup.sh restore /backups/food-XXXX.dump food_restored
#   prints the row counts of the restored copy: sanity-check them

docker compose exec db psql -U food -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='food' AND pid<>pg_backend_pid()" \
  -c "ALTER DATABASE food RENAME TO food_before_restore" \
  -c "ALTER DATABASE food_restored RENAME TO food"

docker compose start app
```
The old database stays as `food_before_restore` for you to inspect; drop it when you are sure
(`DROP DATABASE food_before_restore`). Tested end to end: wiped a table, restored, got the rows back.

**Server lost completely?** New server → steps 1b, 1c, 1e (deploy) → copy the newest dump from the bucket → restore as
above. You lose what happened after the last backup (up to a day with the default schedule; lower it by running
`backup.sh once` from cron more often if one day is too much for you).

## 5. What to look at

- `docker compose ps` · `docker compose logs -f app`
- Prometheus is not published to the internet (only Caddy opens ports). Ask it from inside the compose network:
  `docker compose exec prometheus wget -qO- localhost:9090/api/v1/alerts` lists firing alerts.
- Disk: container logs are capped at 5 × 10 MB each; backups stay within `BACKUP_KEEP_DAYS` files.

## Not covered

Zero-downtime deploys (the app is down for a few seconds per release), Alertmanager (nothing pushes an alert to your
phone yet: look at the alerts, or add Alertmanager with a LINE Notify / email receiver), point-in-time recovery
(WAL archiving), and a second server.
