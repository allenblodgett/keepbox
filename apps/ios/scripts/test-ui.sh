#!/bin/sh
# Keepbox Files UI tests on the simulator, against the local dev server
# (pnpm dev), with a throwaway user deleted afterwards.
#   SCREENSHOT_DIR=/tmp/shots scripts/test-ui.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
api="$here/../api"
# Not the simulator you use by hand: the test signs every account out there.
device=${SIMULATOR:-iPhone 17}
email="ios-ui-$(openssl rand -hex 4)@cloud.test"
password=$(openssl rand -base64 18 | tr -d '/+=')

user() { (cd "$api" && node --env-file-if-exists=../../.env scripts/e2e-user.ts "$@" >/dev/null); }
email2="ios-ui-b-$(openssl rand -hex 4)@cloud.test"
user create "$email" "$password"
user create "$email2" "$password"
trap 'user delete "$email"; user delete "$email2"' EXIT

scheme=${SCHEME:-KeepboxFiles}
cd "$here"
xcodegen generate --quiet
if [ "$scheme" = KeepboxPhotos ]; then
  # A few photos in the camera roll (once per simulator), and access granted in advance.
  xcrun simctl boot "$device" 2>/dev/null || true
  marker="build/.photos-seeded-$(echo "$device" | tr ' ' '-')"
  if [ ! -f "$marker" ]; then
    mkdir -p build/seed
    for symbol in sun.max.fill leaf.fill mountain.2.fill; do
      swift scripts/make-icon.swift "$symbol" "build/seed/$symbol.png"
      sips -s format jpeg "build/seed/$symbol.png" --out "build/seed/$symbol.jpg" >/dev/null
    done
    xcrun simctl addmedia "$device" build/seed/*.jpg
    touch "$marker"
  fi
  # One photo bigger than the 2048 px preview, so the viewer downloads its original.
  big="build/.photos-big-$(echo "$device" | tr ' ' '-')"
  if [ ! -f "$big" ]; then
    mkdir -p build/seed
    swift scripts/make-icon.swift camera.fill build/seed/big.png
    sips -s format jpeg -z 3072 4096 build/seed/big.png --out build/seed/big-4096.jpg >/dev/null
    xcrun simctl addmedia "$device" build/seed/big-4096.jpg
    touch "$big"
  fi
  # A short video, for the player (its controls, and getting back to the viewer's bars).
  clip="build/.photos-video-$(echo "$device" | tr ' ' '-')"
  if [ ! -f "$clip" ]; then
    mkdir -p build/seed
    ffmpeg -v error -f lavfi -i testsrc=size=1280x720:rate=30:duration=20 -f lavfi -i sine=frequency=440:duration=20 \
      -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -metadata creation_time=2015-06-01T12:00:00Z -movflags +faststart -y build/seed/clip.mp4
    xcrun simctl addmedia "$device" build/seed/clip.mp4
    touch "$clip"
  fi
  xcrun simctl privacy "$device" grant photos com.allenjblodgett.keepbox.photos || true
  # The second user's library gets a made-up person (CLOUD-44), for fixing faces:
  # seven photos, face recognition on and scanned, then synthetic faces.
  server="http://${KEEPBOX_TEST_SERVER:-localhost:3000}/api/v1"
  # A field from JSON on stdin (a JavaScript expression over `j`).
  field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
  token=$(curl -sf "$server/auth/login" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$email2\",\"password\":\"$password\"}" | field j.token)
  space=$(curl -sf "$server/spaces" -H "Authorization: Bearer $token" | field 'j.find(s => s.kind === "personal").id')
  mkdir -p build/seed/faces
  ids=""
  for i in 1 2 3 4 5 6 7; do
    ffmpeg -v error -f lavfi -i "color=c=0x$(openssl rand -hex 3):s=480x360" -frames:v 1 -y "build/seed/faces/face-$i.jpg"
    id=$(curl -sf -X PUT "$server/files/content?spaceId=$space&name=face-$i.jpg" -H "Authorization: Bearer $token" \
      -H 'Content-Type: application/octet-stream' --data-binary "@build/seed/faces/face-$i.jpg" | field 'j.id ?? j.node.id')
    ids="$ids${ids:+,}\"$id\""
    sleep 1 # distinct times, so "newest" is well defined
  done
  curl -sf "$server/media/import/files" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -d "{\"spaceId\":\"$space\",\"nodeIds\":[$ids],\"albumPerFolder\":false}" >/dev/null
  curl -sf -X PUT "$server/media/faces/settings" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -d "{\"spaceId\":\"$space\",\"enabled\":true}" >/dev/null
  # Wait for the worker's scan, or it would clear the synthetic faces afterwards.
  for _ in $(seq 90); do
    settings=$(curl -sf "$server/media/faces/settings?spaceId=$space" -H "Authorization: Bearer $token")
    scanned=$(echo "$settings" | field j.scanned); total=$(echo "$settings" | field j.total)
    [ -n "$total" ] && [ "$total" -ge 7 ] && [ "$scanned" = "$total" ] && break
    sleep 1
  done
  (cd "$api" && node --env-file-if-exists=../../.env scripts/e2e-user.ts faces "$email2" 7)
else
  # A file to keep offline.
  server="http://${KEEPBOX_TEST_SERVER:-localhost:3000}/api/v1"
  field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
  token=$(curl -sf "$server/auth/login" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"$password\"}" | field j.token)
  space=$(curl -sf "$server/spaces" -H "Authorization: Bearer $token" | field 'j.find(s => s.kind === "personal").id')
  printf 'Notes for the trip.\n' | curl -sf -X PUT "$server/files/content?spaceId=$space&name=field-notes.txt" \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/octet-stream' --data-binary @- >/dev/null
fi
TEST_RUNNER_KEEPBOX_TEST_EMAIL=$email TEST_RUNNER_KEEPBOX_TEST_EMAIL2=$email2 TEST_RUNNER_KEEPBOX_TEST_PASSWORD=$password \
TEST_RUNNER_KEEPBOX_TEST_SERVER=${KEEPBOX_TEST_SERVER:-localhost:3000} TEST_RUNNER_SCREENSHOT_DIR=${SCREENSHOT_DIR:-} \
  xcodebuild test -project Keepbox.xcodeproj -scheme "$scheme" -destination "platform=iOS Simulator,name=$device" \
  -derivedDataPath build/DerivedData "$@"
