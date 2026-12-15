# Backup sidecar: pg_dump on a schedule, keep N days, optionally copy off the
# machine with rclone (S3, Cloudflare R2, Backblaze B2, Google Drive, ...).
FROM postgres:17-alpine
RUN apk add --no-cache rclone tzdata
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod +x /usr/local/bin/backup.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["daemon"]
