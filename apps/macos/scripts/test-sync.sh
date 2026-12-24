#!/bin/sh
# KeepboxSync tests: the planner's unit tests, plus two "Macs" syncing through
# the local dev server (pnpm dev) as a throwaway user, deleted afterwards.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
api="$here/../api"
server=${KEEPBOX_TEST_SERVER:-localhost:3000}
email="mac-sync-$(openssl rand -hex 4)@cloud.test"
password=$(openssl rand -base64 18 | tr -d '/+=')

user() { (cd "$api" && node --env-file-if-exists=../../.env scripts/e2e-user.ts "$@" >/dev/null); }
user create "$email" "$password"
trap 'user delete "$email"' EXIT

cd "$here/Packages/KeepboxSync"
KEEPBOX_TEST_SERVER=$server KEEPBOX_TEST_EMAIL=$email KEEPBOX_TEST_PASSWORD=$password swift test "$@"
