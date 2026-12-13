#!/bin/sh
# Run as root before the factory starts (the `prepare` service). Safe to run again.
set -eu

# The database and keys: the factory's user only.
chmod 700 /data /home/node

# Agent sign-ins and sessions from before agents had their own user. Copied once, the originals left for going back;
# the marker, out of the agents' reach, keeps root from ever copying into their folder again.
if [ -d /data/worker/home ] && [ ! -e /data/.homes-moved ]; then
  rm -rf /agent/work/home
  cp -a /data/worker/home /agent/work/home
  chown -R agent:agent /agent/work/home
  find /agent/work/home -maxdepth 2 -type d -exec chmod 755 {} +
  touch /data/.homes-moved
fi

# Caches from before jobs had slots: nothing runs a job as the agent user any more, only the sign-ins are used. Done as
# that user, so a link it left cannot send root elsewhere.
runuser -u agent -- sh -c 'for home in /agent/work/home/*; do
  if [ -d "$home" ] && [ ! -L "$home" ]; then
    rm -rf "$home/.cache" "$home/.npm" "$home/.pub-cache" "$home/.dartServer"
  fi
done'

# Each job slot: a folder only its user and the factory can enter, the folder it works in below that, and the copies of
# repositories only it can read.
# The folders above them are root's, so no agent can put something else in their place.
mkdir -p /agent/slots
n=1
while [ "$n" -le 32 ]; do
  install -d -o root -g "agent$n" -m 750 "/agent/slots/agent$n"
  install -d -o "agent$n" -g "agent$n" -m 750 "/agent/slots/agent$n/work"
  install -d -o node -g "agent$n" -m 2750 "/agent/shared/agent$n"
  n=$((n + 1))
done

# What the agent user keeps, its sign-ins and older checkouts, is closed to the slots.
chmod 750 /agent/work
if [ -d /agent/shared/mirrors ]; then
  chgrp agent /agent/shared/mirrors
  chmod 750 /agent/shared/mirrors
fi
