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

# Entered as root: Docker keeps its volumes in a folder only root can pass through, so the dashboard's user can reach
# this folder only from inside it. Every path below is relative to it.
cd "$dir"

# The folder belongs to the dashboard's user. Run as root, every change in it is made as that user, so a link someone
# planted there can never make root write to another file.
as_owner() {
  if [ "$(id -u)" = 0 ]; then
    setpriv --reuid="$(stat -c %u .)" --regid="$(stat -c %g .)" --clear-groups -- "$@"
  else
    "$@"
  fi
}

# Writes result.json: under a new random name first, then moved into place whole, so the dashboard never reads half of
# it. set -C opens that name only if nothing, not even a link, is there yet. Not mktemp: some versions turn the name into
# a full path, which the dashboard's user cannot pass through.
finish() {
  ok=$1 commit=$2
  # A JSON string: no control characters, and backslashes and quotes escaped.
  summary=$(printf '%s' "$3" | tr -d '\000-\037\177' | cut -c1-500 | sed 's/\\/\\\\/g; s/"/\\"/g')

  printf '{"ok":%s,"commit":%s,"summary":"%s","finishedAt":"%s"}\n' \
    "$ok" "$commit" "$summary" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" |
    as_owner sh -c 't=.result.$(od -An -N8 -tx1 /dev/urandom | tr -d " \n") && set -C && cat >"$t" && chmod 644 "$t" &&
      mv -f "$t" result.json'
  finished=1
}

# Taken before the deploy starts, so a merge during it leaves a new request for the next run.
as_owner rm -f request.json

output=$(mktemp)
finished=""
# Stopped halfway (systemd's time limit, a shutdown) or failed in this script: the owner still hears of it.
trap 'exit 1' TERM INT HUP
trap '[ -n "$finished" ] || finish false null "DEPLOY FAILED: the deploy was stopped before it finished"; rm -f "$output"' EXIT

echo "=== deploy asked for at $(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$log"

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

finish "$ok" "$commit" "$last"
