#!/bin/bash
# Installs Remote Desk so it starts when you log in to the Mac.
#   ./install-autostart.sh          install or update
#   ./install-autostart.sh remove   stop and remove auto-start (keeps the installed files)
set -e

LABEL="com.remotedesk.host"
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/Library/Application Support/RemoteDesk"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node || true)"

# Stops the running host and waits until it is really gone (starting it again too soon fails).
stop_host() {
  launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
  for _ in $(seq 1 20); do launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1 || return 0; sleep 0.5; done
}

if [ "$1" = "remove" ]; then
  stop_host
  rm -f "$PLIST"
  echo "Auto-start removed. Files stay in: $DEST"
  exit 0
fi

# Everything that can go wrong comes first: the host that runs now is stopped only when the new one is ready.
[ -n "$NODE" ] || { echo "node not found"; exit 1; }
command -v ffmpeg >/dev/null || { echo "ffmpeg not found"; exit 1; }

# Copy the app. The installed config.json (password) is kept if it already exists.
mkdir -p "$DEST" "$HOME/Library/LaunchAgents"
rsync -a --delete --exclude config.json --exclude host.log --exclude mic-prev.txt "$SRC/" "$DEST/"
if [ ! -f "$DEST/config.json" ] && [ -f "$SRC/config.json" ]; then
  cp -p "$SRC/config.json" "$DEST/config.json"
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DEST/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$DEST</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(dirname "$NODE"):$(dirname "$(command -v ffmpeg)"):/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DEST/host.log</string>
  <key>StandardErrorPath</key><string>$DEST/host.log</string>
</dict>
</plist>
EOF

stop_host
launchctl bootstrap "gui/$UID" "$PLIST"
echo "Installed. Remote Desk now starts at login."
echo "Files: $DEST"
echo "Log:   $DEST/host.log"
