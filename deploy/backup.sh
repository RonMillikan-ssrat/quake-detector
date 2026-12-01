#!/bin/sh
# Nightly database dump, keeping the last 14. Run from cron on the server:
#   15 9 * * *  /opt/quake-detector/deploy/backup.sh >> /var/log/qd-backup.log 2>&1
# Copy the dumps off the server too (another provider's object storage, or your laptop):
# a backup on the same disk does not survive losing the server.
set -eu
cd "$(dirname "$0")"
mkdir -p backups
f="backups/quake-$(date -u +%Y%m%d).sql.gz"
docker compose exec -T postgres pg_dump -U quake quake | gzip > "$f.tmp" && mv "$f.tmp" "$f"
ls -1t backups/quake-*.sql.gz | tail -n +15 | xargs -r rm --
echo "$(date -u +%FT%TZ) wrote $f ($(du -h "$f" | cut -f1))"
