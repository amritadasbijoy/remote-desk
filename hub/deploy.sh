#!/bin/bash
# Copies the hub to the VPS and restarts it. Run from the remote-desk folder: ./hub/deploy.sh
# The login and device keys live on the VPS in /var/lib/remote-desk-hub and are never copied or overwritten.
set -euo pipefail
cd "$(dirname "$0")/.."
HUB_SSH="${HUB_SSH:-vps}" # ssh name of your server; override with HUB_SSH=user@host ./hub/deploy.sh
ssh -o BatchMode=yes "$HUB_SSH" 'mkdir -p /opt/remote-desk-hub/public'
scp -q hub/hub.js hub/hub.html hub/package.json "$HUB_SSH":/opt/remote-desk-hub/
scp -q public/index.html "$HUB_SSH":/opt/remote-desk-hub/public/
ssh -o BatchMode=yes "$HUB_SSH" 'cd /opt/remote-desk-hub && npm install --omit=dev --no-audit --no-fund >/dev/null && chown -R root:root /opt/remote-desk-hub && (systemctl is-enabled remote-desk-hub >/dev/null 2>&1 && systemctl restart remote-desk-hub || true)'
echo "Hub files updated on the VPS."
