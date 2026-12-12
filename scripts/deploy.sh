#!/bin/sh
# Updates a Docker Compose install without cutting off a running job.
#
# Pulls, rebuilds the image, and restarts the dashboard. The worker is restarted only when the change touches code
# it runs; it is then drained first: it stops taking jobs, finishes the one it is running, and exits. A dashboard-only
# change leaves the worker and its job alone (a heartbeat that cannot reach the dashboard for a few seconds is retried).
#
#   scripts/deploy.sh            update, draining the worker first when it must restart
#   scripts/deploy.sh --force    do not wait for the running job (it is interrupted and can be retried)
set -eu

cd "$(dirname "$0")/.."

force=""
[ "${1:-}" = "--force" ] && force="1"

profile=""
[ -f tunnel.env ] && profile="--profile tunnel"
# Keep an installed log viewer up to date too, so changes to its networks apply.
if docker compose --profile monitor ps -a --services | grep -qx logs; then
  profile="$profile --profile monitor"
fi

# The checkout may belong to another user (the one that owns the install), so name it as safe for these commands.
g() { git -c "safe.directory=$PWD" "$@"; }

old=$(g rev-parse HEAD)
g pull --ff-only -q
new=$(g rev-parse HEAD)

# The commit the running worker was built from; the first run assumes it is the one before this update.
marker=.worker-commit
base=$(cat "$marker" 2>/dev/null || echo "$old")

# Paths only the dashboard uses. Anything else (the worker, agents, storage, scripts, dependencies, the image) means
# the worker must restart too.
web_only='^(src/(app|components|server)/|src/proxy\.ts$|docs/|test/|\.github/|scripts/deploy\.sh$|.*\.md$|biome\.jsonc$|\.env\.example$|next-env\.d\.ts$|next\.config\.mjs$|postcss\.config\.mjs$|tsconfig)'
worker_changes=$(g diff --name-only "$base" "$new" | grep -Ev "$web_only" || true)

echo "Building $new..."
docker compose build -q

if [ -n "$worker_changes" ] || ! docker compose ps --status running --services | grep -qx worker; then
  echo "The worker restarts for: $(echo "$worker_changes" | head -3 | tr '\n' ' ')"
  if [ -n "$force" ]; then
    docker compose stop -t 0 worker
  else
    echo "Draining the worker: it finishes the running job first..."
    docker compose stop worker
  fi
  # shellcheck disable=SC2086
  docker compose $profile up -d
  echo "$new" > "$marker"
else
  echo "Dashboard-only change: the worker keeps running."
  # shellcheck disable=SC2086
  docker compose $profile up -d --no-deps factory
fi

# Keep the build cache, so the next build redoes only what changed, but cap it so it cannot fill the disk. Then drop
# the images this build replaced; one a container still uses is kept.
docker builder prune -af --max-used-space 15GB > /dev/null
docker image prune -f > /dev/null
docker compose ps
docker compose logs --tail 3 worker
