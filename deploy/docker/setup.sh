#!/bin/sh
# Writes .env for Docker Compose: Keepbox's address and fresh secrets.
#
#   ./setup.sh [URL] [--behind-proxy]
#
#   URL             how people reach Keepbox [http://<this machine's IP>]
#                   https://cloud.example.com: Caddy gets a certificate (ports 80 and 443 must reach it)
#   --behind-proxy  another reverse proxy terminates TLS for URL and forwards to this machine's port 80
#
# Running it again keeps the secrets and changes only the address. Then:
#   docker compose up -d --build
set -eu
cd "$(dirname "$0")"

url="" behind=""
for arg in "$@"; do
  case $arg in
    --behind-proxy) behind=1 ;;
    -h | --help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    http://* | https://*) url=${arg%/} ;;
    *) echo "unknown option: $arg (see --help)" >&2; exit 1 ;;
  esac
done
if [ -z "$url" ]; then
  ip=$( (ip -4 route get 1.1.1.1 2>/dev/null || true) | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  url="http://${ip:-localhost}"
fi

host=${url#*://}
host=${host%%/*}
case $url in
  https://*) termination=true ;;
  *) termination=false ;;
esac
if [ -n "$behind" ] || [ "$termination" = false ]; then
  site=":80"
else
  site=$host
fi
trusted="127.0.0.1/32"
[ -z "$behind" ] || trusted="private_ranges"

secret() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
old() { [ -f .env ] && sed -n "s/^$1=//p" .env || true; }
db_password=$(old KEEPBOX_DB_PASSWORD)
pg_password=$(old POSTGRES_PASSWORD)
app_secret=$(old APP_SECRET)
name=$(old INSTANCE_NAME)

umask 077
cat >.env <<EOF
# Keepbox settings for Docker Compose (written by setup.sh; the secrets are kept when it runs again).
# After changes: docker compose up -d
PUBLIC_URL=$url
PUBLIC_HOST=$host
INSTANCE_NAME=${name:-Keepbox}
KEEPBOX_SITE=$site
TRUSTED_PROXIES=$trusted
OFFICE_SSL_TERMINATION=$termination
NODE_ENV=production
LOG_LEVEL=info
APP_SECRET=${app_secret:-$(secret 32)}
KEEPBOX_DB_PASSWORD=${db_password:-$(secret 24)}
POSTGRES_PASSWORD=${pg_password:-$(secret 24)}
# Files: a Docker volume by default. For a folder on this machine instead, set a path
# and give it to uid 1000 (the image's user):  chown -R 1000:1000 /tank/keepbox
#KEEPBOX_DATA=/tank/keepbox
EOF
echo "Wrote .env for $url. Now: docker compose up -d --build"
