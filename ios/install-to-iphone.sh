#!/bin/bash
# Builds Remote Desk and installs it on the iPhone connected by USB. Run again any time to renew the 7 days.
#   ./ios/install-to-iphone.sh          the first iPhone or iPad found
#   ./ios/install-to-iphone.sh iPad     only an iPad (or: iPhone), when both are plugged in
set -euo pipefail
cd "$(dirname "$0")"
DEVICE=$(xcrun devicectl list devices 2>/dev/null | awk -v want="${1:-iPhone|iPad}" '!/simulated/ && $0 ~ want { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) { print $i; exit } }')
if [ -z "$DEVICE" ]; then echo "No ${1:-iPhone or iPad} found. Plug it in with USB, unlock it, and try again."; exit 1; fi
# Your Apple team ID lives in ios/team.local (one line, not in git). Find it in Xcode > Settings > Accounts.
TEAM=$(cat team.local 2>/dev/null | tr -d '[:space:]' || true)
if [ -z "$TEAM" ]; then echo "Put your Apple team ID in ios/team.local first."; exit 1; fi
# The address the app opens, for example https://your-hub.example.com, lives in ios/hub.local (one line, not in git).
HUB=$(cat hub.local 2>/dev/null | tr -d '[:space:]' || true)
if [ -z "$HUB" ]; then echo "Note: no ios/hub.local, so the app will ask for an address."; fi
BUILD=$(mktemp -d)
# Xcode keeps using the signing file it already has, and the 7 days count from the day that file was made. So this
# app's own file is put aside first and Xcode gets a new one. If the build fails, the old file comes back.
PROFILES="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$BUILD/old"
for f in "$PROFILES"/*.mobileprovision; do
  if [ -f "$f" ] && grep -a -q 'com\.remotedesk\.viewer' "$f"; then mv "$f" "$BUILD/old/"; fi
done
finish() {
  if [ ! -d "${APP:-}" ]; then mv "$BUILD/old/"* "$PROFILES/" 2>/dev/null || true; fi
  rm -rf "$BUILD"
}
trap finish EXIT
echo "Building..."
xcodebuild -project RemoteDesk.xcodeproj -scheme RemoteDesk -configuration Debug -destination "id=$DEVICE" \
  -derivedDataPath "$BUILD" -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" HUB_ADDRESS="$HUB" build 2>&1 | grep -E " error|BUILD (SUCCEEDED|FAILED)" || true
APP="$BUILD/Build/Products/Debug-iphoneos/RemoteDesk.app"
[ -d "$APP" ] || { echo "Build failed."; exit 1; }
echo "Installing on the device..."
xcrun devicectl device install app --device "$DEVICE" "$APP" 2>&1 | grep -i -E "App installed|error" || true
UNTIL=$(security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null | plutil -extract ExpirationDate raw -o - - 2>/dev/null || true)
echo "Done. Remote Desk opens until ${UNTIL:-7 days from now} (UTC)."
