#!/usr/bin/env bash
# Packs the committed tree (HEAD) as a release for the Linux installer:
#   dist/keepbox-<date>-<commit>.tar.gz   the source, with a RELEASE file naming it
#   dist/keepbox-install.sh   the installer, for any supported Linux (deploy/linux)
#   dist/keepbox-ct.sh        makes a Proxmox VE container and runs the installer in it
# The container installs dependencies and builds the web app itself, so the
# release works on any CPU (amd64 or arm64).
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -z $(git status --porcelain --untracked-files=no) ]] || {
  echo "Commit or stash your changes first: a release is made from HEAD." >&2
  exit 1
}
name="$(git show -s --format=%cd --date=format:%Y.%m.%d HEAD)-$(git rev-parse --short HEAD)"
mkdir -p dist
out="dist/keepbox-$name.tar.gz"
git archive --format=tar.gz --prefix=keepbox/ --add-virtual-file="keepbox/RELEASE:$name" -o "$out" HEAD
cp deploy/proxmox/keepbox-ct.sh deploy/linux/keepbox-install.sh dist/
chmod +x dist/keepbox-ct.sh dist/keepbox-install.sh
(cd dist && shasum -a 256 "keepbox-$name.tar.gz" >"keepbox-$name.tar.gz.sha256")
echo "$out ($(du -h "$out" | cut -f1)), with dist/keepbox-ct.sh and dist/keepbox-install.sh"
