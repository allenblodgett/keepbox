#!/bin/sh
# Builds Keepbox for Mac as a notarized DMG (ADR-0042):
# archive → Developer ID export → notarize the app → DMG (app + Applications link) →
# sign, notarize and staple the DMG. Needs the "Developer ID Application" certificate
# and a notarytool profile named "notary" in the keychain.
#   scripts/make-dmg.sh            → dist/Keepbox-<version>.dmg
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

xcodegen generate --quiet
xcodebuild archive -project KeepboxDesktop.xcodeproj -scheme KeepboxDesktop -configuration Release \
  -destination 'generic/platform=macOS' -archivePath "$work/Keepbox.xcarchive" -allowProvisioningUpdates -quiet
cat > "$work/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>developer-id</string>
<key>teamID</key><string>VRUDVPH2YU</string>
<key>signingStyle</key><string>automatic</string>
<key>destination</key><string>export</string>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$work/Keepbox.xcarchive" -exportOptionsPlist "$work/export.plist" \
  -exportPath "$work/export" -allowProvisioningUpdates -quiet
app="$work/export/Keepbox.app"
version=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$app/Contents/Info.plist")
build=$(/usr/libexec/PlistBuddy -c "Print CFBundleVersion" "$app/Contents/Info.plist")

# The app first, so it's stapled inside the DMG too (works offline on first launch).
ditto -c -k --keepParent "$app" "$work/Keepbox.zip"
xcrun notarytool submit "$work/Keepbox.zip" --keychain-profile notary --wait
xcrun stapler staple "$app"

mkdir -p "$work/dmg" dist
ditto "$app" "$work/dmg/Keepbox.app"
ln -s /Applications "$work/dmg/Applications"
dmg="dist/Keepbox-$version-$build.dmg"
rm -f "$dmg"
hdiutil create -volname "Keepbox" -srcfolder "$work/dmg" -fs APFS -format UDZO "$dmg" -quiet
codesign --sign "Developer ID Application: Allen Blodgett (VRUDVPH2YU)" --timestamp "$dmg"
xcrun notarytool submit "$dmg" --keychain-profile notary --wait
xcrun stapler staple "$dmg"
spctl -a -t open --context context:primary-signature -vv "$dmg"
echo "Built $dmg"
