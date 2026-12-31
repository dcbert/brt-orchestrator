#!/usr/bin/env bash
# Backup and restore of the database of compose.yaml (docs/guides/docker.md).
#   deploy/database.sh backup brt-backup.tar
#   deploy/database.sh restore brt-backup.tar
# A backup gets its name only when it is complete and readable. A restore never starts the server. Also after Ctrl+C,
# no container of this script is left when it reports.
set -euo pipefail

usage() {
  echo "usage: deploy/database.sh backup|restore <file>" >&2
  exit 2
}
(($# == 2)) || usage
action="$1"
[[ "$action" == backup || "$action" == restore ]] || usage
file="$(realpath -m -- "$2")"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

id="$$-$RANDOM"
# Each one-off container has a name of its own, so that the end of the script can remove it. Ending `docker compose
# run` does not end its container.
box="brt-database-$id"
inside() { docker compose run --rm --no-deps -T --name "$box-$1" orchestrator node deploy/database.ts "$@"; }

# false when a container of this script is, or may be, still there.
remove_boxes() {
  local step left
  for step in probe backup check stage swap state clean; do
    docker rm -f "$box-$step" >/dev/null 2>&1
  done
  left="$(docker ps -aq --filter "name=$box-" 2>/dev/null)" && [[ -z "$left" ]]
}

phase=start
running=""
part="$file.part"

finish() {
  local status=$? gone=1 now=""
  # A second Ctrl+C must not stop the cleanup, and a closed terminal must not end it at the first message.
  trap '' INT TERM HUP PIPE
  set +e
  remove_boxes || gone=0
  if [[ "$action" == restore && ("$phase" == staging || "$phase" == swapping) ]] && ((status != 0 && gone)); then
    [[ "$phase" == swapping ]] && now="$(inside state "$id" </dev/null)"
    inside clean "$id" </dev/null >/dev/null
    remove_boxes || gone=0
  fi
  if ((!gone)); then
    echo "could not make sure that the containers $box-* are gone. See: docker ps -a. Remove them before you start the server." >&2
  fi
  if [[ "$action" == backup ]]; then
    if [[ "$phase" == naming && ! -e "$part" ]]; then
      echo "wrote $file"
    else
      rm -f -- "$part"
      echo "no backup was made. A file of this name from before is as it was." >&2
    fi
    # docker and not compose: the container that ran goes on as it was, also when the compose file is newer than it.
    if [[ -n "$running" ]] && ! docker start "$running" >/dev/null; then
      echo "the orchestrator could not be started again: docker compose up -d --build" >&2
    fi
  elif ((status != 0)); then
    case "$phase:$now" in
      start:*) echo "nothing was changed." >&2 ;;
      staging:* | swapping:unchanged)
        echo "nothing was restored, and the database is as it was. The containers are stopped: docker compose up -d --build" >&2
        ;;
      swapping:partly)
        echo "the database was not replaced, but files beside it were moved into a folder before-restore-* in the volume. Run the restore again." >&2
        ;;
      swapping:swapped | done:*)
        echo "the database was restored, and after-restore ran on it. The server is stopped. Before you start it, run this to see what to do again:" >&2
        echo "  docker compose run --rm --no-deps orchestrator node packages/server/src/main.ts after-restore" >&2
        ;;
      *)
        echo "it is not known whether the database was replaced. Do not start the server. Run the restore again." >&2
        ;;
    esac
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# An image from before this script has no database.ts, and node would only say that a module is missing. A database
# of an older version has another owner until the server was started once: nothing is stopped then.
probe() {
  local status=0
  docker compose run --rm --no-deps -T --name "$box-probe" orchestrator \
    sh -c 'test -f deploy/database.ts || exit 3; f="${BRT_DB:-/data/orchestrator.sqlite}"; [ ! -e "$f" ] || [ -r "$f" ] || exit 4' </dev/null || status=$?
  if ((status == 3)); then
    echo "the image of the orchestrator is older than this script. Build it first: docker compose build orchestrator" >&2
  elif ((status == 4)); then
    echo "the user of the server cannot read the database. After an upgrade, start the server once first: docker compose up -d --build" >&2
  elif ((status != 0)); then
    echo "could not run a container of the orchestrator, see the message above." >&2
  fi
  return "$status"
}

case "$action" in
  backup)
    umask 077
    probe || exit 1
    running="$(docker compose ps --status running -q orchestrator)"
    phase=copying
    docker compose stop orchestrator
    inside backup </dev/null >"$part" || exit 1
    inside check <"$part" || exit 1
    phase=naming
    mv -- "$part" "$file"
    ;;
  restore)
    if [[ ! -s "$file" ]]; then
      echo "$file is missing or empty." >&2
      exit 1
    fi
    probe || exit 1
    phase=staging
    docker compose stop
    inside stage "$id" <"$file" || exit 1
    phase=swapping
    inside swap "$id" </dev/null || exit 1
    phase="done"
    inside clean "$id" </dev/null
    echo "The server is stopped. Do what is printed above before you start it."
    ;;
esac
