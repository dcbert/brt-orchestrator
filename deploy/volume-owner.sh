#!/bin/sh
# Gives the volumes of the server to the user of the server (deploy/Dockerfile). The compose files run it as root
# before each start of the server. It changes only what has another owner.
#   volume-owner.sh [id]    another id only to go back to an older version (docs/guides/docker.md)
set -eu
id="${1:-61000}"
if ! find /data /enrol \( ! -user "$id" -o ! -group "$id" \) -exec chown -h "$id:$id" {} +; then
  echo "volume-owner: could not give /data and /enrol to user $id, see the lines above. The server was not started." >&2
  echo "volume-owner: see \"The volume-owner step failed\" in docs/guides/docker.md." >&2
  exit 1
fi
