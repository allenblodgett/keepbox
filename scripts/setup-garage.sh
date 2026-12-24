#!/usr/bin/env bash
# Sets up Garage (an open-source, S3-compatible object store) for local
# development and the storage contract tests, then writes its credentials
# into .env. macOS + Homebrew; safe to re-run.
#
#   brew install garage && ./scripts/setup-garage.sh
set -euo pipefail

CONF=/opt/homebrew/etc/garage/config.toml
VAR=/opt/homebrew/var/garage
REPO=$(cd "$(dirname "$0")/.." && pwd)

if [[ ! -f $CONF ]]; then
  mkdir -p "$(dirname "$CONF")" "$VAR/meta" "$VAR/data"
  cat >"$CONF" <<EOF
# Single-node Garage for local Keepbox development (S3 API on :3900).
metadata_dir = "$VAR/meta"
data_dir = "$VAR/data"
db_engine = "sqlite"
replication_factor = 1

rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "garage"
api_bind_addr = "127.0.0.1:3900"
root_domain = ".s3.garage.localhost"

[admin]
api_bind_addr = "127.0.0.1:3903"
admin_token = "$(openssl rand -base64 32)"
EOF
  chmod 600 "$CONF"
  echo "wrote $CONF"
fi

brew services start garage >/dev/null
G() { garage -c "$CONF" "$@"; }
for _ in $(seq 1 30); do G status >/dev/null 2>&1 && break; sleep 0.5; done

if G status 2>/dev/null | grep -q "NO ROLE ASSIGNED"; then
  ID=$(G status | awk '/HEALTHY NODES/{getline; getline; print $1}')
  G layout assign -z dev -c 20G "$ID" >/dev/null
  G layout apply --version 1 >/dev/null
  echo "assigned storage layout"
fi

if grep -q '^S3_ACCESS_KEY_ID=' "$REPO/.env" 2>/dev/null; then
  echo ".env already has S3 credentials; leaving them alone"
else
  OUT=$(G key create cloud-dev)
  KEY_ID=$(echo "$OUT" | awk -F': *' '/Key ID/{print $2}')
  SECRET=$(echo "$OUT" | awk -F': *' '/Secret key/{print $2}')
  cat >>"$REPO/.env" <<EOF

# Local S3-compatible storage (Garage via Homebrew) for development and tests.
S3_ENDPOINT=http://127.0.0.1:3900
S3_REGION=garage
S3_BUCKET=cloud-dev
S3_ACCESS_KEY_ID=$KEY_ID
S3_SECRET_ACCESS_KEY=$SECRET
S3_FORCE_PATH_STYLE=true
TEST_S3_BUCKET=cloud-test
TEST_S3_FILES_BUCKET=cloud-test-files
EOF
  echo "added S3 credentials to .env"
fi

for b in cloud-dev cloud-test cloud-test-files; do
  G bucket info "$b" >/dev/null 2>&1 || G bucket create "$b" >/dev/null
  G bucket allow --read --write --owner "$b" --key cloud-dev >/dev/null
done
echo "Garage ready on http://127.0.0.1:3900 (buckets: cloud-dev, cloud-test, cloud-test-files)"
