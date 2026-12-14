#!/bin/bash
# Builds "Remote Desk.app" (menu bar app) and installs it in ~/Applications. Run: ./mac/build.sh
set -euo pipefail
cd "$(dirname "$0")"
APP="build/Remote Desk.app"
ICON="../ios/RemoteDesk/Assets.xcassets/AppIcon.appiconset/icon-1024.png"
rm -rf build && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" build/AppIcon.iconset
swiftc -O -parse-as-library -target "$(uname -m)-apple-macos13.0" RemoteDeskMenu.swift -o "$APP/Contents/MacOS/RemoteDeskMenu"
cp Info.plist "$APP/Contents/Info.plist"
for s in 16 32 128 256 512; do
  sips -z $s $s "$ICON" --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$ICON" --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns build/AppIcon.iconset -o "$APP/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$APP" >/dev/null 2>&1
mkdir -p "$HOME/Applications"
pkill -x RemoteDeskMenu 2>/dev/null || true
rm -rf "$HOME/Applications/Remote Desk.app"
cp -R "$APP" "$HOME/Applications/"
echo "Installed: ~/Applications/Remote Desk.app"
