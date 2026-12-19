#!/bin/sh
# Runs on the host, started by the factory-deploy.path unit when the dashboard leaves a deploy request in the data
# folder (CI asks for one after each merge to main; see docs/deployment.md). It takes the request, runs deploy.sh, and
# leaves result.json for the dashboard to tell the owner in Slack.
#
# The request says which commit CI saw, but deploy.sh always pulls main itself: a request can only ever deploy main.
# systemd runs one of these at a time. A request that arrives during a deploy waits, and several waiting ones count as
# one, because the next deploy pulls the newest main anyway.
#
# Set by the units that scripts/install-deploy-watch.sh writes:
#   FACTORY_DEPLOY_DIR     the deploy folder in the factory's data volume
#   FACTORY_DEPLOY_SCRIPT  deploy.sh (default: the one next to this script)
#   FACTORY_DEPLOY_LOG     where the whole deploy output is appended
set -eu

here=$(cd "$(dirname "$0")" && pwd)
dir=${FACTORY_DEPLOY_DIR:?FACTORY_DEPLOY_DIR is required}
script=${FACTORY_DEPLOY_SCRIPT:-$here/deploy.sh}
log=${FACTORY_DEPLOY_LOG:-/dev/null}

[ -f "$dir/request.json" ] || exit 0

# Taken before the deploy starts, so a merge during it leaves a new request for the next run.
rm -f "$dir/request.json"

output=$(mktemp)
trap 'rm -f "$output" "$dir/.result.tmp"' EXIT

{ echo "=== deploy asked for at $(date -u +%Y-%m-%dT%H:%M:%SZ)"; } >>"$log"

# deploy.sh works on the checkout it is run from.
status=0
(cd "$here/.." && "$script") >"$output" 2>&1 || status=$?
cat "$output" >>"$log"

last=$(grep -E '^DEPLOY (OK|FAILED)' "$output" | tail -n 1 || true)
ok=false
commit=null

if [ "$status" -eq 0 ] && [ "${last#DEPLOY OK: }" != "$last" ]; then
  ok=true
  sha=$(printf '%s\n' "$last" | sed -n 's/^DEPLOY OK: \([0-9a-f]\{40\}\).*/\1/p')
  [ -z "$sha" ] || commit="\"$sha\""
elif [ -z "$last" ] || [ "${last#DEPLOY OK}" != "$last" ]; then
  last="DEPLOY FAILED: the deploy ended without saying how it went"
fi

# A JSON string: no control characters, and backslashes and quotes escaped.
summary=$(printf '%s' "$last" | tr -d '\000-\037' | cut -c1-500 | sed 's/\\/\\\\/g; s/"/\\"/g')

printf '{"ok":%s,"commit":%s,"summary":"%s","finishedAt":"%s"}\n' \
  "$ok" "$commit" "$summary" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$dir/.result.tmp"
chmod 644 "$dir/.result.tmp"
# Moved into place whole, so the dashboard never reads half a result.
mv "$dir/.result.tmp" "$dir/result.json"
