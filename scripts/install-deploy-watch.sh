#!/bin/sh
# Installs, on the host, the service that runs scripts/deploy.sh when CI asks for a deploy after a merge to main.
# Run it once as root from the install's checkout, with the factory running:
#
#   sudo scripts/install-deploy-watch.sh
#
# It writes two systemd units: factory-deploy.path watches for the request the dashboard leaves in its data volume,
# and factory-deploy.service runs scripts/deploy-watch.sh. Running it again rewrites them.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
units=${FACTORY_UNIT_DIR:-/etc/systemd/system}

cd "$root"

# Where /data of the dashboard's container lives on the host, whatever the Compose project is called.
container=$(docker compose ps -q factory)
data=""
[ -z "$container" ] ||
  data=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$container")

if [ -z "$data" ]; then
  echo "Could not find the factory's data volume. Start the factory first (docker compose up -d)." >&2
  exit 1
fi

# Made inside the container, so it belongs to the user the dashboard runs as and it can write requests there.
docker compose exec -T factory mkdir -p /data/deploy

cat >"$units/factory-deploy.path" <<UNIT
[Unit]
Description=Deploy the factory when the dashboard asks for it

[Path]
PathExists=$data/deploy/request.json

[Install]
WantedBy=multi-user.target
UNIT

cat >"$units/factory-deploy.service" <<UNIT
[Unit]
Description=Deploy the factory
After=docker.service

# As root, the same as running scripts/deploy.sh by hand with sudo: it starts the backup service and drives Docker.
# deploy-watch.sh changes files in the data volume only as the dashboard's user.
[Service]
Type=oneshot
WorkingDirectory=$root
# systemd sets no home for a system service; git and docker read their settings from it.
Environment=HOME=/root
Environment=FACTORY_DEPLOY_DIR=$data/deploy
Environment=FACTORY_DEPLOY_LOG=/var/log/factory-deploy.log
ExecStart=/bin/sh $here/deploy-watch.sh
# deploy.sh waits for the running job to finish before it restarts the worker.
TimeoutStartSec=2h
UNIT

systemctl daemon-reload
systemctl enable --now factory-deploy.path
echo "Installed. The factory now deploys when CI asks; the output goes to /var/log/factory-deploy.log."
