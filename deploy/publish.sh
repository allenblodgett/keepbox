#!/usr/bin/env bash
# Makes a signed release that installers and the built-in updater pick up.
#
#   deploy/publish.sh             build and sign into dist/site/ (look before publishing)
#   deploy/publish.sh --publish   also upload the tarball as a GitHub release and put
#                                 the installer and release list on the website
#
# What the website serves (from the keepbox-site repo):
#   /install.sh            the installer      (curl -fsSL https://keepbox.cloud/install.sh | sudo bash -s -- install)
#   /keepbox-ct.sh         the Proxmox VE container script
#   /releases/latest       name, download URL and checksums of the newest release
#   /releases/latest.sig   its signature: ssh-keygen -Y sign, namespace keepbox-release
#
# The signing key stays on this machine (KEEPBOX_SIGNING_KEY); installers carry its
# public half (RELEASE_KEY in deploy/linux/keepbox-install.sh). Back it up: without
# it no installation will accept another release.
set -euo pipefail
cd "$(dirname "$0")/.."

KEY=${KEEPBOX_SIGNING_KEY:-$HOME/.config/keepbox/release-signing-key}
REPO=${KEEPBOX_REPO:-allenblodgett/keepbox}
SITE_DIR=${KEEPBOX_SITE_DIR:-$(cd .. && pwd)/keepbox-site}
publish=""
[[ ${1:-} == --publish ]] && publish=1

[[ -f $KEY ]] || { echo "No signing key at $KEY" >&2; exit 1; }
want=$(cut -d' ' -f1-2 "$KEY.pub")
grep -qF "RELEASE_KEY=\"$want\"" deploy/linux/keepbox-install.sh &&
  grep -qF "RELEASE_KEY=\"$want\"" deploy/proxmox/keepbox-ct.sh || {
  echo "RELEASE_KEY in the installer or keepbox-ct.sh isn't the public half of $KEY" >&2
  exit 1
}

deploy/release.sh
name="$(git show -s --format=%cd --date=format:%Y.%m.%d HEAD)-$(git rev-parse --short HEAD)"
tarball=dist/keepbox-$name.tar.gz
site=dist/site
rm -rf $site && mkdir -p $site/releases
cp deploy/linux/keepbox-install.sh $site/install.sh
cp deploy/proxmox/keepbox-ct.sh $site/keepbox-ct.sh

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
cat >$site/releases/latest <<MANIFEST
name=$name
published=$(date -u +%Y-%m-%dT%H:%M:%SZ)
url=https://github.com/$REPO/releases/download/v$name/keepbox-$name.tar.gz
sha256=$(sha "$tarball")
installer_sha256=$(sha $site/install.sh)
ct_sha256=$(sha $site/keepbox-ct.sh)
MANIFEST
ssh-keygen -q -Y sign -f "$KEY" -n keepbox-release $site/releases/latest
echo "Signed $site/releases/latest:"
sed 's/^/  /' $site/releases/latest

[[ -n $publish ]] || { echo "Not published (run with --publish)."; exit 0; }

[[ -d $SITE_DIR/.git ]] || { echo "No website repo at $SITE_DIR" >&2; exit 1; }
echo "Uploading $tarball to github.com/$REPO as v$name"
gh release view "v$name" --repo "$REPO" >/dev/null 2>&1 ||
  gh release create "v$name" "$tarball" --repo "$REPO" --title "Keepbox $name" \
    --notes "Install or update: https://keepbox.cloud/#deploy"
echo "Putting the installer and release list on the website"
cp $site/install.sh $site/keepbox-ct.sh "$SITE_DIR/"
mkdir -p "$SITE_DIR/releases"
cp $site/releases/latest $site/releases/latest.sig "$SITE_DIR/releases/"
git -C "$SITE_DIR" add install.sh keepbox-ct.sh releases
git -C "$SITE_DIR" commit -q -m "Keepbox $name"
git -C "$SITE_DIR" push -q
echo "Published Keepbox $name"
