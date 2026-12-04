#!/bin/sh
# One-step update of the LODESTAR containers on the NAS, after new files are copied in.
# Usage (SSH on the NAS):   sudo sh /share/lodestar/backend/update.sh
set -e
cd "$(dirname "$0")"

CS=$(getcfg container-station Install_Path -f /etc/config/qpkg.conf)
if [ ! -x "$CS/bin/docker" ]; then
    echo "Container Station not found. Install/open it in App Center first."
    exit 1
fi
dc() { "$CS/bin/docker" compose "$@"; }

echo "== Building..."
dc build --quiet
echo "== Restarting the backend with the new build..."
dc up -d --force-recreate backend
dc up -d   # start anything else that is new or stopped (db, backup, ngrok)

echo "== Containers:"
dc ps --format '  {{.Service}}: {{.Status}}'
echo "== Done. The dashboard backend is updated."
