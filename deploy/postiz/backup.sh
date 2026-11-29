#!/usr/bin/env bash
# Back up everything needed to rebuild this Postiz: the three databases (pg_dump, custom format), the uploaded media
# and .env (it holds ENCRYPTION_KEY: without it every channel must be connected again). Output:
#   backups/<UTC timestamp>/{postiz.dump,temporal.dump,temporal_visibility.dump,uploads.tar.gz,env}
# Keeps the newest KEEP backups (default 7). Copy the folder off this server (README "Backups").
set -euo pipefail
cd "$(dirname "$0")"

KEEP="${KEEP:-7}"
[ -f .env ] || { echo "No .env here; nothing to back up." >&2; exit 1; }
docker inspect -f '{{ .State.Running }}' postiz-postgres 2>/dev/null | grep -q true || { echo "postiz-postgres is not running; start it with: docker compose up -d postgres" >&2; exit 1; }

STAMP="$(date -u +%Y%m%d-%H%M%SZ)"
DIR="backups/$STAMP"
umask 077
mkdir -p "$DIR"

for db in postiz temporal temporal_visibility; do
  docker exec postiz-postgres pg_dump -U postiz -d "$db" -Fc >"$DIR/$db.dump"
done
if docker inspect -f '{{ .State.Running }}' postiz 2>/dev/null | grep -q true; then
  docker exec postiz tar -C /uploads -czf - . >"$DIR/uploads.tar.gz"
else
  echo "postiz is not running: uploads not included (start it and run again)." >&2
fi
cp .env "$DIR/env"

# Prune old backups (names sort by time).
ls -1d backups/*/ 2>/dev/null | sort | head -n -"$KEEP" | while read -r old; do rm -rf -- "$old"; done

echo "Backup written to $DIR ($(du -sh "$DIR" | cut -f1)). It contains secrets: keep it private and copy it off this server."
