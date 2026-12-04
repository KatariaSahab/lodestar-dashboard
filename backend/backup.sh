#!/bin/sh
# Nightly backup of the sensor archive (runs in the "backup" service, docker-compose.yml).
# Writes /backups/lodestar-YYYY-MM-DD_HHMM-IST.dump (pg_dump custom format, compressed)
# once at container start, then daily at BACKUP_UTC_HOUR:BACKUP_UTC_MINUTE UTC
# (default 21:00 UTC = 02:30 IST). Keeps KEEP_DAYS (default 30) days of files.
#
# Restore (run in /share/lodestar/backend over SSH; replaces the current archive contents):
#   sudo $CS/bin/docker compose exec -T db pg_restore -U lodestar -d lodestar --clean --if-exists < ../backups/<file>.dump
set -eu

BACKUP_UTC_HOUR="${BACKUP_UTC_HOUR:-21}"
BACKUP_UTC_MINUTE="${BACKUP_UTC_MINUTE:-0}"
KEEP_DAYS="${KEEP_DAYS:-30}"
mkdir -p /backups

backup() {
    stamp=$(date -u -d "@$(( $(date +%s) + 19800 ))" +%Y-%m-%d_%H%M)   # IST = UTC+5:30
    file="/backups/lodestar-${stamp}-IST.dump"
    rc=0
    pg_dump -Fc -f "${file}.partial" || rc=$?
    if [ "$rc" -eq 0 ]; then
        mv "${file}.partial" "$file"   # only complete dumps get the .dump name
        echo "[backup] $(date -u +%FT%TZ) wrote $(basename "$file") ($(du -h "$file" | cut -f1))"
    else
        rm -f "${file}.partial"
        echo "[backup] $(date -u +%FT%TZ) FAILED (pg_dump exit code $rc)"
    fi
    find /backups -name 'lodestar-*.dump' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/[backup] removed old /'
}

backup
while true; do
    now=$(date +%s)
    target=$(( BACKUP_UTC_HOUR * 3600 + BACKUP_UTC_MINUTE * 60 ))
    wait=$(( (target - now % 86400 + 86400) % 86400 ))
    [ "$wait" -eq 0 ] && wait=86400
    echo "[backup] next backup in $(( wait / 3600 ))h $(( wait % 3600 / 60 ))m"
    sleep "$wait"
    backup
done
