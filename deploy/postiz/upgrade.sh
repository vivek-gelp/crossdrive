#!/usr/bin/env bash
# Upgrade to the image versions set in .env: backup first, then pull and recreate. To move to a new Postiz release,
# set POSTIZ_VERSION in .env (or pass --postiz v2.X.Y) after reading its release notes (README "Upgrading").
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" = "--postiz" ]; then
  v="${2:-}"
  echo "$v" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || { echo "--postiz takes a release tag such as v2.26.0" >&2; exit 1; }
  tmp="$(mktemp)"
  awk -v v="$v" 'BEGIN { FS = OFS = "=" } $1 == "POSTIZ_VERSION" { print "POSTIZ_VERSION=" v; next } { print }' .env >"$tmp"
  cat "$tmp" >.env
  rm -f "$tmp"
fi

echo "Versions in .env:"
grep -E '^(POSTIZ|POSTGRES|REDIS|TEMPORAL|TEMPORAL_UI|CADDY|ELASTICSEARCH)_VERSION=' .env | sed 's/^/  /'

./backup.sh
docker compose config -q
docker compose pull
docker compose up -d --remove-orphans

echo "Waiting for Postiz to report healthy..."
for _ in $(seq 1 60); do
  state="$(docker inspect -f '{{ .State.Health.Status }}' postiz 2>/dev/null || echo starting)"
  [ "$state" = "healthy" ] && { echo "Postiz is healthy."; docker image prune -f >/dev/null; exit 0; }
  sleep 5
done
echo "Postiz is not healthy yet ($state). Look at: docker compose logs --tail=200 postiz temporal" >&2
echo "To go back: set the previous versions in .env and run ./upgrade.sh again, or restore the backup (README)." >&2
exit 1
