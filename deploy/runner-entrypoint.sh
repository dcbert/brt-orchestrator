#!/usr/bin/env bash
# Starts the runner in the container image, or with the argument "setup" the guided setup step.
# Credentials are never baked into the image.
# The file the runner reads is $HOME/.config/brt/runner.env, owned by this user (uid 10001) and mode 600.
# A Docker secret is mode 0444. When one is mounted at /run/secrets/brt-runner.env and this user can read it,
# it is copied to a mode 600 file. The session sandbox denies /run/secrets, so the mode 0444 source is not
# visible to implement Bash. A mode 600 file owned by another uid is not readable here: the copy fails with
# that reason instead of a raw cp error.
set -euo pipefail

home="${HOME:-/var/lib/brt}"
install_dir="$(cd "${BASH_SOURCE[0]%/*}/.." && pwd)"
secret=/run/secrets/brt-runner.env
default="$home/.config/brt/runner.env"
private="$home/.config/brt/runner.env.private"
me="$(id -u)"

fail() {
  echo "brt runner image: $*" >&2
  exit 1
}

loose() {
  local mode
  mode="$(stat -c %a -- "$1")"
  (( (8#$mode & 8#077) != 0 ))
}

# rm -f removes a symlink without following it. install then creates a regular file, so the token is not
# written through a link that was already at the destination.
copy_private() {
  local src="$1"
  rm -f -- "$private" || fail "could not remove $private before copying the env file (a symlink there is not followed)"
  if [[ -e "$private" || -L "$private" ]]; then
    fail "$private is still there after removal; refusing to write the token through it"
  fi
  install -m 600 -- "$src" "$private" || fail "could not copy $src to $private for uid $me"
}

unreadable() {
  fail "$1 is not readable by uid $me. Mount a file owned by uid $me with mode 600 at $default. A mode 600 file owned by another user cannot be read by this user; chmod on the host does not change that."
}

mkdir -p "$home/.config/brt" "$home/.local/share/brt"

# The guided step needs no token and no server.
if [[ "${1:-}" == setup ]]; then
  shift
  exec "$install_dir/deploy/worker-setup.sh" "$@"
fi

if [[ -n "${BRT_ENV_FILE:-}" && -e "$BRT_ENV_FILE" ]]; then
  [[ -r "$BRT_ENV_FILE" ]] || unreadable "$BRT_ENV_FILE"
  if [[ "$BRT_ENV_FILE" != "$default" ]] && loose "$BRT_ENV_FILE"; then
    copy_private "$BRT_ENV_FILE"
    export BRT_ENV_FILE="$private"
  fi
elif [[ -z "${BRT_ENV_FILE:-}" && -e "$secret" ]]; then
  [[ -r "$secret" ]] || unreadable "$secret"
  copy_private "$secret"
  export BRT_ENV_FILE="$private"
elif [[ -z "${BRT_ENV_FILE:-}" && -e "$default" ]]; then
  [[ -r "$default" ]] || unreadable "$default"
fi

# The workspace that the setup step made. It is not set before it exists: the runner does not start with a
# workspace folder that has no workflow.env. A repo list in the env file stays.
workspace="$home/workspace"
env_file="${BRT_ENV_FILE:-$default}"
if [[ -z "${BRT_WORKSPACE_ROOT:-}" && -z "${BRT_REPOS:-}" && -f "$workspace/agent-docs/workflow.env" ]] &&
  ! { [[ -r "$env_file" ]] && grep -Eq '^[[:space:]]*BRT_(WORKSPACE_ROOT|REPOS)[[:space:]]*=' "$env_file"; }; then
  export BRT_WORKSPACE_ROOT="$workspace"
fi

cd "$install_dir"
exec node packages/runner/src/main.ts "$@"
