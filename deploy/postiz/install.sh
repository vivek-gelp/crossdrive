#!/usr/bin/env bash
# One-command install of Postiz on this server (Ubuntu with Docker). Safe to run again: it keeps an existing .env,
# never overwrites a secret, and only starts or updates this kit's containers.
#
#   ./install.sh --hostname social.example.com [--proxy existing-caddy|host|bundled] [--create-swap 2G] [--check]
#
# It stops with a message, changing nothing, when Docker is missing, memory or disk is short, a port it needs is
# taken, or containers with its names belong to something else. Secrets are generated into .env (mode 600) and
# never printed.
set -euo pipefail

cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
stop() {
  printf '\nSTOP: %s\n' "$1" >&2
  shift
  for line in "$@"; do printf '  %s\n' "$line" >&2; done
  exit 1
}

HOSTNAME_ARG=""
PROXY_ARG=""
SWAP_SIZE=""
CHECK_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) HOSTNAME_ARG="${2:-}"; shift 2 ;;
    --proxy) PROXY_ARG="${2:-}"; shift 2 ;;
    --create-swap) SWAP_SIZE="${2:-}"; shift 2 ;;
    --check) CHECK_ONLY=1; shift ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) stop "unknown option $1" "Run ./install.sh --help." ;;
  esac
done

# --- .env: create once, fill only what is empty -------------------------------------------------------------------
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  say "Created .env from .env.example."
fi
chmod 600 .env

get_env() { grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- || true; }
set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  if grep -qE "^$key=" .env; then
    awk -v k="$key" -v v="$value" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' .env >"$tmp"
  else
    cat .env >"$tmp"
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  cat "$tmp" >.env
  rm -f "$tmp"
}

[ -n "$HOSTNAME_ARG" ] && set_env POSTIZ_HOSTNAME "$HOSTNAME_ARG"
[ -n "$PROXY_ARG" ] && set_env PROXY_MODE "$PROXY_ARG"
HOST="$(get_env POSTIZ_HOSTNAME)"
PROXY="$(get_env PROXY_MODE)"
PROXY="${PROXY:-existing-caddy}"
LOCAL_PORT="$(get_env POSTIZ_LOCAL_PORT)"
LOCAL_PORT="${LOCAL_PORT:-4007}"
MIN_FREE_MB="$(get_env MIN_FREE_MB)"
MIN_FREE_MB="${MIN_FREE_MB:-1800}"

[ -n "$HOST" ] || stop "no hostname." "Run ./install.sh --hostname social.example.com (a name whose DNS points at this server)."
echo "$HOST" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' ||
  stop "\"$HOST\" is not a public host name." "Use a lower-case DNS name such as social.example.com, not an IP address or a URL."
case "$PROXY" in existing-caddy | host | bundled) ;; *) stop "PROXY_MODE must be existing-caddy, host or bundled (it is \"$PROXY\")." ;; esac

# --- Docker -------------------------------------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || stop "Docker is not installed." "Install Docker Engine: https://docs.docker.com/engine/install/ubuntu/ , then run this again."
docker info >/dev/null 2>&1 || stop "cannot talk to Docker." "Run as root (sudo ./install.sh) or as a user in the docker group."
docker compose version >/dev/null 2>&1 || stop "Docker Compose v2 (docker compose) is missing." "Install the docker-compose-plugin package."
command -v openssl >/dev/null 2>&1 || stop "openssl is missing." "sudo apt-get install -y openssl"

# Containers with this kit's names that belong to another compose project: never touch them.
for name in postiz postiz-postgres postiz-redis temporal postiz-caddy temporal-ui; do
  owner="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$name" 2>/dev/null || true)"
  if [ -n "$(docker ps -aq -f "name=^${name}$")" ] && [ "$owner" != "postiz" ]; then
    stop "a container named $name already exists and is not part of this kit (project \"${owner:-none}\")." \
      "This kit uses fixed container names. Rename or remove that container first, or run this kit on another server."
  fi
done
RUNNING_OURS="$(docker ps -q -f label=com.docker.compose.project=postiz | wc -l | tr -d ' ')"

# --- Memory: refuse rather than push the server into swapping and take its other apps down ------------------------
mem_kb() { awk -v k="$1:" '$1 == k { print $2 }' /proc/meminfo; }
AVAIL_MB=$(($(mem_kb MemAvailable) / 1024))
SWAP_FREE_MB=$(($(mem_kb SwapFree) / 1024))
TOTAL_MB=$(($(mem_kb MemTotal) / 1024))
CPUS="$(nproc 2>/dev/null || echo 1)"

if [ -n "$SWAP_SIZE" ]; then
  echo "$SWAP_SIZE" | grep -Eq '^[1-8]G$' || stop "--create-swap takes 1G to 8G (got \"$SWAP_SIZE\")."
  [ "$(id -u)" -eq 0 ] || stop "creating swap needs root." "Run: sudo ./install.sh --create-swap $SWAP_SIZE"
  if [ -e /swapfile ]; then
    say "A /swapfile already exists; not creating another one."
  else
    say "Creating a $SWAP_SIZE swap file at /swapfile."
    fallocate -l "$SWAP_SIZE" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=$((${SWAP_SIZE%G} * 1024)) status=none
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
    SWAP_FREE_MB=$(($(mem_kb SwapFree) / 1024))
  fi
fi

if [ "$RUNNING_OURS" -eq 0 ]; then
  HAVE=$((AVAIL_MB + SWAP_FREE_MB))
  if [ "$HAVE" -lt "$MIN_FREE_MB" ] || [ "$AVAIL_MB" -lt 1000 ]; then
    stop "not enough free memory for Postiz next to what already runs here." \
      "Total RAM ${TOTAL_MB} MB, available now ${AVAIL_MB} MB, free swap ${SWAP_FREE_MB} MB, ${CPUS} vCPU." \
      "Needed: at least ${MIN_FREE_MB} MB available RAM plus free swap, of which at least 1000 MB real RAM (README \"Will it fit?\")." \
      "Options:" \
      "  1. Add swap (helps only when RAM is close): sudo ./install.sh --create-swap 2G" \
      "  2. Stop something you do not need on this server, then run this again." \
      "  3. Resize the server to 4 GB (costs more per month), or use another free host." \
      "Nothing was installed or started."
  fi
fi

# --- Disk ---------------------------------------------------------------------------------------------------------
DOCKER_ROOT="$(docker info -f '{{ .DockerRootDir }}' 2>/dev/null || echo /var/lib/docker)"
FREE_DISK_GB=$(($(df -Pk "$DOCKER_ROOT" | awk 'NR == 2 { print $4 }') / 1024 / 1024))
[ "$FREE_DISK_GB" -ge 6 ] || stop "only ${FREE_DISK_GB} GB free under $DOCKER_ROOT." "The images, databases and uploads need at least 6 GB; free some space (docker system df shows what Docker uses)."

# --- Ports --------------------------------------------------------------------------------------------------------
port_busy() { ss -Hltn "sport = :$1" 2>/dev/null | grep -q .; }
if [ "$RUNNING_OURS" -eq 0 ] && port_busy "$LOCAL_PORT"; then
  stop "port $LOCAL_PORT on this server is already in use." "Set POSTIZ_LOCAL_PORT in .env to a free port (it is bound to 127.0.0.1 only)."
fi
if [ "$PROXY" = "bundled" ] && [ -z "$(docker ps -q -f name=^postiz-caddy$)" ]; then
  for p in 80 443; do
    port_busy "$p" && stop "port $p is in use, so the bundled Caddy cannot start." \
      "Another web server (your existing Caddy?) runs here. Use --proxy existing-caddy or --proxy host instead; README \"Reverse proxy\"."
  done
fi

# --- DNS (a warning only: certificates need it, Postiz does not) -------------------------------------------------
RESOLVED="$(getent ahosts "$HOST" 2>/dev/null | awk '{ print $1 }' | sort -u | tr '\n' ' ')"
[ -n "$RESOLVED" ] || say "Warning: $HOST does not resolve yet. Create its DNS record before the first visit, or HTTPS will fail."

# --- Secrets ------------------------------------------------------------------------------------------------------
gen() { [ -n "$(get_env "$1")" ] || { set_env "$1" "$2"; say "Generated $1."; }; }
gen JWT_SECRET "$(openssl rand -hex 48)"
gen ENCRYPTION_KEY "$(openssl rand -base64 32)"
gen POSTIZ_DB_PASSWORD "$(openssl rand -hex 24)"
gen TEMPORAL_DB_PASSWORD "$(openssl rand -hex 24)"

if [ "$PROXY" = "bundled" ]; then set_env COMPOSE_PROFILES caddy; fi
say "Checks passed: ${AVAIL_MB} MB RAM available, ${SWAP_FREE_MB} MB swap free, ${FREE_DISK_GB} GB disk free, proxy: $PROXY."
docker compose config -q || stop "docker compose rejected the configuration." "Check .env for a stray quote or space."
if [ "$CHECK_ONLY" -eq 1 ]; then
  say "--check: nothing was started."
  exit 0
fi

# The bundled Caddy is a compose profile; COMPOSE_PROFILES in .env keeps later `docker compose` commands consistent.
if [ "$PROXY" = "bundled" ]; then set_env COMPOSE_PROFILES caddy; else set_env COMPOSE_PROFILES ""; fi
docker compose pull
docker compose up -d --remove-orphans

say "Waiting for Postiz to report healthy (first start runs database migrations; up to about 5 minutes)."
for _ in $(seq 1 60); do
  state="$(docker inspect -f '{{ .State.Health.Status }}' postiz 2>/dev/null || echo starting)"
  [ "$state" = "healthy" ] && break
  sleep 5
done
[ "${state:-}" = "healthy" ] || say "Postiz is not healthy yet ($state). Check: docker compose logs --tail=100 postiz temporal"

cat <<EOF

Postiz is running on 127.0.0.1:$LOCAL_PORT. Next steps (README.md has the details):

EOF
case "$PROXY" in
  existing-caddy)
    cat <<EOF
- Let your Caddy container reach Postiz:   docker network connect postiz-proxy <your-caddy-container>
   (and add the network to that container's compose file so it survives a re-create; README "Reverse proxy").
- Add this site block to your Caddyfile, then reload Caddy:

   $HOST {
   	encode zstd gzip
   	request_body {
   		max_size 100MB
   	}
   	reverse_proxy postiz:5000 {
   		flush_interval -1
   	}
   }
EOF
    ;;
  host)
    say "- Point your host proxy at http://127.0.0.1:$LOCAL_PORT for https://$HOST (Caddy: reverse_proxy 127.0.0.1:$LOCAL_PORT; nginx: nginx-site.conf.example)."
    ;;
  bundled)
    say "- The bundled Caddy requests a certificate for $HOST on first visit."
    ;;
esac
cat <<EOF
- Open https://$HOST and register your own account (registration is open now).
- Close registration: set DISABLE_REGISTRATION=true in .env and run: docker compose up -d
- Back up now and regularly: ./backup.sh  (keep a copy of .env elsewhere: ENCRYPTION_KEY is in it).
- Settings, Developers in Postiz: copy the API key and connect it to Crossdrive on /connect (service Postiz).
EOF
