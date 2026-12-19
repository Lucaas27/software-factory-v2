#!/bin/sh
# Updates a Docker Compose install without cutting off a running job, and checks that it works afterwards.
#
# Backs up first, where the host has a factory-backup.service; a failed backup stops the deploy.
#
# Pulls, rebuilds the image, and restarts the dashboard. The worker is restarted only when the change touches code
# it runs; it is then drained first: it stops taking jobs, finishes the one it is running, and exits. A dashboard-only
# change leaves the worker and its job alone (a heartbeat that cannot reach the dashboard for a few seconds is retried).
#
# Half a minute later it reads what the worker and the gateway logged since, and checks that agents are still kept apart
# from the factory's files. The last line says DEPLOY OK or DEPLOY FAILED, and a failure exits with an error. Running it
# again with nothing new to deploy repeats the checks.
#
#   scripts/deploy.sh            update, draining the worker first when it must restart
#   scripts/deploy.sh --force    do not wait for the running job (it is interrupted and can be retried)
set -eu

problems=""
# Also when a command fails halfway, so a deploy never ends without saying how it went.
trap '[ $? -eq 0 ] || echo "DEPLOY FAILED: ${problems:-a step did not finish, see above}"' EXIT

# The checkout may belong to another user (the one that owns the install), so name it as safe for these commands.
g() { git -c "safe.directory=$PWD" "$@"; }

problem() { problems="${problems:+$problems, }$1"; }

# Whether a service's container runs, and how often Docker has restarted it. A crash shows as a change.
state() { docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$(docker compose ps -aq "$1")"; }

# check_service <service> <its state half a minute ago> <pattern of the log lines that mean it is broken>
check_service() {
  now=$(state "$1")
  if [ "$now" != "$2" ] || [ "${now% *}" != running ]; then
    echo "$1: $now (status and restarts), was: $2"
    problem "the $1 does not stay up"
  fi

  logs=$(docker compose logs --no-log-prefix --since "$since" "$1" 2>&1)
  if printf '%s\n' "$logs" | grep -E "$3"; then
    problem "the $1 logged a failure"
  fi
}

# All in one function, called on the last line: the shell has then read the whole file before the pull replaces it.
main() {
  cd "$(dirname "$0")/.."

  force=""
  [ "${1:-}" = "--force" ] && force="1"

  profile=""
  [ -f tunnel.env ] && profile="--profile tunnel"
  # Keep an installed log viewer up to date too, so changes to its networks apply.
  if docker compose --profile monitor ps -a --services | grep -qx logs; then
    profile="$profile --profile monitor"
  fi

  if systemctl cat factory-backup.service > /dev/null 2>&1; then
    echo "Backing up..."
    if ! systemctl start factory-backup.service; then
      problem "the backup failed, so nothing was changed (see: journalctl -u factory-backup.service)"
      exit 1
    fi
  else
    echo "This host has no factory-backup.service, so no backup was taken."
  fi

  old=$(g rev-parse HEAD)
  g pull --ff-only -q
  new=$(g rev-parse HEAD)

  # The commit the running worker was built from; the first run assumes it is the one before this update.
  marker=.worker-commit
  base=$(cat "$marker" 2>/dev/null || echo "$old")

  # Paths only the dashboard uses. Anything else (the worker, agents, storage, scripts, dependencies, the image, the
  # playbooks) means the worker must restart too.
  web_only='^(src/(app|components|server)/|src/proxy\.ts$|docs/|test/|\.github/|scripts/(deploy|deploy-watch|install-deploy-watch)\.sh$|[^/]*\.md$|biome\.jsonc$|\.env\.example$|next-env\.d\.ts$|next\.config\.mjs$|postcss\.config\.mjs$|tsconfig)'
  worker_changes=$(g diff --name-only "$base" "$new" | grep -Ev "$web_only" || true)

  echo "Building $new..."
  # Baked into the image, so the factory can say which commit it runs (GET /api/v1/info).
  export FACTORY_COMMIT="$new"
  docker compose build -q

  if [ -n "$worker_changes" ] || ! docker compose ps --status running --services | grep -qx worker; then
    echo "The worker restarts for: $(echo "$worker_changes" | head -3 | tr '\n' ' ')"
    if [ -n "$force" ]; then
      docker compose stop -t 0 worker
    else
      echo "Draining the worker: it finishes the running job first..."
      docker compose stop worker
    fi
    # The worker and the gateway start once the dashboard is healthy; if it never is, this fails.
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    # shellcheck disable=SC2086
    docker compose $profile up -d
    echo "$new" > "$marker"
    worker_broken='^\[worker\] (Worker failed|Worker stopped|stopped):|^Node\.js v'
  else
    echo "Dashboard-only change: the worker keeps running."
    # shellcheck disable=SC2086
    docker compose $profile up -d --no-deps --wait factory
    # Only from here on: while the dashboard was away the worker could not reach it. "Worker stopped" is left out, as a
    # running job that lost its claim meanwhile logs it too, and the worker carries on.
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    worker_broken='^\[worker\] (Worker failed|stopped):|^Node\.js v'
  fi

  # Keep the build cache, so the next build redoes only what changed, but cap it so it cannot fill the disk. Then drop
  # the images this build replaced; one a container still uses is kept.
  docker builder prune -af --max-used-space 5GB > /dev/null
  docker image prune -f > /dev/null
  docker compose ps

  # The dashboard answering does not mean jobs can run: a worker that fails starts again every few seconds.
  echo "Checking the worker and the gateway..."
  worker_state=$(state worker)
  gateway_state=$(state gateway)
  sleep 30
  check_service worker "$worker_state" "$worker_broken"
  check_service gateway "$gateway_state" '^(Gateway request|Proxy request|Proxy connection) failed:|was not logged:|^Node\.js v'

  # It uses job places of its own, so a running job is not disturbed.
  if ! isolation=$(docker compose exec -T worker node scripts/check-isolation.mjs 2>&1); then
    echo "$isolation"
    problem "the isolation check failed"
  fi

  [ -z "$problems" ] || exit 1
  echo "DEPLOY OK: $new is running, and the worker, the gateway and the isolation check are fine."
}

main "$@"; exit
