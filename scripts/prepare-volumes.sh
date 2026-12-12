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
