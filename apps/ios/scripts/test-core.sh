#!/bin/sh
# KeepboxCore tests: unit tests, plus integration tests against the local dev
# server (pnpm dev) with a throwaway user that is deleted afterwards.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
api="$here/../api"
server=${KEEPBOX_TEST_SERVER:-localhost:3000}
email="ios-$(openssl rand -hex 4)@cloud.test"
password=$(openssl rand -base64 18 | tr -d '/+=')

user() { (cd "$api" && node --env-file-if-exists=../../.env scripts/e2e-user.ts "$@" >/dev/null); }
email2="ios-b-$(openssl rand -hex 4)@cloud.test"
user create "$email" "$password"
user create "$email2" "$password"
trap 'user delete "$email"; user delete "$email2"' EXIT

cd "$here/Packages/KeepboxCore"
KEEPBOX_TEST_SERVER=$server KEEPBOX_TEST_EMAIL=$email KEEPBOX_TEST_EMAIL2=$email2 KEEPBOX_TEST_PASSWORD=$password swift test "$@"
