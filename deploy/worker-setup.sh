#!/usr/bin/env bash
# The guided step of a worker in a container: git identity, the logins of Claude Code, Grok Build and opencode when the
# worker has them, and GitHub, and the repos.
# Everything stays in the home volume of the worker. Nothing is sent to the orchestrator. Safe to run again.
#   docker compose run --rm --no-deps worker setup [owner/name | https address | folder ...] [sample]
set -euo pipefail

home="${HOME:-/var/lib/brt}"
workspace="$home/workspace"
config="$workspace/agent-docs/workflow.env"
kit="$home/prime-directive-workflow"
kit_url=https://github.com/dcbert/prime-directive-workflow
kit_version=v0.4.0
# The commit of that version, not the tag: the runner runs the kit's loader and commit hook outside the sandbox,
# and a tag can be moved.
kit_commit=7a8481e6a411550cb435af6f667228b1b1c8e48a
missing=()
trust=""
trap '[[ -z "$trust" ]] || rm -f -- "$trust"' EXIT

# Text of a repo or of another program: without what moves the cursor, hides text or draws a false line.
clean() {
  LC_ALL=C sed -e 's|\x1b\[[0-?]*[ -/]*[@-~]||g' -e 's/\r$//' -e 's/\r/\n/g' \
    -e 's/[\x00-\x08\x0b-\x1f\x7f]/?/g' -e 's/\xc2[\x80-\x9f]/?/g' -e 's/\xd8\x9c/?/g' -e 's/\xef\xbb\xbf/?/g' \
    -e 's/\xe2\x80[\x8b-\x8f\xa8-\xae]/?/g' -e 's/\xe2\x81[\xa0\xa6-\xa9]/?/g' -e 's/\xf3\xa0[\x80\x81][\x80-\xbf]/?/g'
}

say() { printf '\n== %s\n' "$*"; }
# The second argument is the answer when the input ended, as in a script without a terminal.
ask() {
  local answer=""
  read -r -p "$1" answer || answer="${answer:-${2:-}}"
  printf '%s' "$answer"
}
# Tests set the variable: their input is a pipe.
terminal() { [[ -t 0 || -n "${WORKER_SETUP_TERMINAL:-}" ]]; }
terminal || echo "No terminal here: no login is started for Claude Code, and a question without an answer counts as no."

# Another agent is there only when the image was built with it (BRT_AGENTS).
grok="$(command -v grok || true)"
step=0
steps=4
[[ -z "$grok" ]] || steps=$((steps + 1))
opencode="$(command -v opencode || true)"
[[ -z "$opencode" ]] || steps=$((steps + 1))
next() { say "$((step += 1)) of $steps: $*"; }

next "git identity, for the commits of a delivery"
if git -c user.useConfigOnly=true var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
  echo "already set"
else
  name="$(ask "Your name: ")"
  email="$(ask "Your e-mail: ")"
  if [[ -n "$name" && -n "$email" ]]; then
    git config --global user.name "$name"
    git config --global user.email "$email"
  else
    missing+=("git identity")
  fi
fi

next "Claude Code login"
claude="$(command -v claude || true)"
if [[ -z "$claude" ]]; then
  # The Agent SDK brings its own binary, the one the sessions run.
  claude="$(node --input-type=module -e 'const { bundledClaudeBinary } = await import(process.argv[1]); process.stdout.write(bundledClaudeBinary() ?? "");' \
    "$(find "${BASH_SOURCE[0]%/*}/../packages/runner/src" -name claude-check.ts)")"
fi
claude_logged_in() { grep -Eq '"loggedIn": *true' <<<"$("$claude" auth status --json 2>/dev/null || true)"; }
if [[ -z "$claude" ]]; then
  echo "the Claude Code binary is missing in this image" >&2
  missing+=("Claude Code login")
elif claude_logged_in; then
  # "auth status" only says that a login is there; no request is made with it.
  from=""
  for name in ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN; do
    [[ -z "${!name:-}" ]] || from="${from:+$from and }$name"
  done
  echo "found, in ${from:-the home folder of the worker}. The first run uses it; whether it is valid shows then."
elif ! terminal; then
  echo "not logged in. Run this step in a terminal to log in."
  missing+=("Claude Code login")
else
  "$claude" auth login || true
  claude_logged_in || missing+=("Claude Code login")
fi

if [[ -n "$grok" ]]; then
  next "Grok Build login"
  # Grok has no command that only says whether a login is there. Nothing of the file is shown.
  grok_logged_in() { grep -q '"' "$home/.grok/auth.json" 2>/dev/null; }
  if grok_logged_in; then
    echo "found, in the home folder of the worker. The first run uses it; whether it is valid shows then."
  elif [[ "$(ask "Log in to Grok Build now, with your own account at xAI? Only runs with the agent Grok Build need it. [Y/n] " n)" != [nN]* ]]; then
    # The device code works without a browser on this machine.
    GROK_DISABLE_AUTOUPDATER=1 "$grok" login --device-auth || true
    grok_logged_in || missing+=("Grok Build login")
  else
    echo "skipped. Run this step again to log in later."
  fi
fi

if [[ -n "$opencode" ]]; then
  next "opencode"
  unset_names=""
  for name in BRT_OPENCODE_URL BRT_OPENCODE_MODEL BRT_OPENCODE_PRICES; do
    [[ -n "${!name:-}" ]] || unset_names="${unset_names:+$unset_names, }$name"
  done
  key_file="${BRT_OPENCODE_KEY_FILE:-}"
  if [[ -n "$unset_names" ]]; then
    echo "not set: $unset_names. Only runs with the agent opencode need them: docs/guides/coding-agents.md"
  elif [[ -z "$key_file" ]]; then
    echo "its model is set, without a key (BRT_OPENCODE_KEY_FILE)."
  elif [[ -s "$key_file" ]]; then
    echo "its model is set, and its key is there."
  else
    key=""
    if terminal; then
      read -r -s -p "The key of its model service, which is stored in $key_file (empty: later): " key || true
      echo
    fi
    if [[ -n "$key" ]]; then
      mkdir -p "${key_file%/*}"
      (umask 077 && rm -f -- "$key_file" && printf '%s\n' "$key" >"$key_file")
      echo "stored."
    else
      missing+=("key of opencode")
    fi
  fi
fi

next "GitHub login"
github=0
# The runner then shows the missing login as a choice, not as a problem.
skipped="$home/.config/brt/github-skipped"
if gh auth status --hostname github.com >/dev/null 2>&1; then
  echo "already logged in"
  github=1
elif [[ "$(ask "Log in to GitHub now? Issues, pull requests and private repos need it; a typed task does not. [Y/n] " n)" != [nN]* ]]; then
  rm -f -- "$skipped"
  gh auth login --hostname github.com --git-protocol https || true
  if gh auth status --hostname github.com >/dev/null 2>&1; then github=1; else missing+=("GitHub login"); fi
else
  mkdir -p "${skipped%/*}"
  : >"$skipped"
  echo "skipped. Run this step again to log in later."
fi
if ((github)); then rm -f -- "$skipped"; fi
# git fetches and pushes with the login of gh.
((github)) && gh auth setup-git --hostname github.com

next "repos"
# Two setup steps would write the same folders and the same list.
exec 9>"$home/.brt-setup.lock"
if ! flock -w 5 9; then
  echo "another setup step of this worker is working on the repos. Wait until it has ended, then run this again." >&2
  exit 1
fi
# The hooks of agent-docs run outside the sandbox. A git repo there is not from the kit.
if [[ -e "$workspace/agent-docs/.git" ]]; then
  echo "$workspace/agent-docs is a git repository. The workspace kit uses this folder and runs scripts from it, so nothing was done. Move it away and run this again." >&2
  exit 1
fi
# Decided before any clone, so that a clone cannot make the setup step think that the kit is installed.
have_config=0
[[ -f "$config" ]] && have_config=1
listed=()
if ((have_config)); then
  mapfile -t listed < <(sed -n 's/^[[:space:]]*"\([^"|]*|[^"|]*|[^"|]*\)".*/\1/p' "$config")
fi
for entry in "${listed[@]}"; do echo "the worker has ${entry##*|}"; done

wanted=("$@")
if ((${#wanted[@]} == 0)); then
  echo "Give one repository per line. An empty line ends the list."
  echo "  owner/name            a repo on GitHub"
  echo "  https://host/a/repo   a public repo on another host, for typed tasks"
  echo "  /full/path            a git folder of this computer, for typed tasks"
  echo "  sample                the sample repo of BRT"
  while repo="$(ask "Repository: ")" && [[ -n "$repo" ]]; do wanted+=("$repo"); done
  # Only on an answer: without a terminal nothing is added.
  if ((${#wanted[@]} == 0 && ${#listed[@]} == 0)) && read -r -p "Add the sample repo brt-sample, to try a run without an account? [Y/n] " answer && [[ "$answer" != [nN]* ]]; then
    wanted+=(sample)
  fi
fi

mkdir -p "$workspace"
adding="$workspace/.brt-adding"
added=()
# The aliases to look for gates.
proposals=()
branch=""
sample=0
source_root="${BASH_SOURCE[0]%/*}/../packages/runner/src"
runner_main() { find "$source_root" -name main.ts -path '*src/main.ts'; }
sample_repo() { node "$(runner_main)" sample-repo "$workspace"; }
# The entry of REPOS that has the name $1 as folder or alias; empty when the name is free.
taken_by() {
  local entry path rest
  for entry in "${listed[@]}" "${added[@]}"; do
    path="${entry%%|*}"
    rest="${entry#*|}"
    if [[ "${path,,}" == "$1" || "${rest,,}" == "$1|"* ]]; then printf '%s' "${entry##*|}"; fi
  done
}
alias_of() {
  local name
  name="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')"
  printf '%s' "${name#"${name%%[!-]*}"}"
}
refuse() {
  echo "not added: $2" >&2
  missing+=("repo $1")
}

# A repo that is not on GitHub is named local/<alias> in REPOS: the runner then asks no forge about it.
# No login of another host is used, asked for or stored, and only these transports are allowed.
other_git() {
  {
    GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="" SSH_ASKPASS="" GIT_ALLOW_PROTOCOL="$transports" \
      GIT_SSH_COMMAND="ssh -oBatchMode=yes" git -c credential.helper= "$@" 2>&1 >&3 | clean >&2
  } 3>&1
}
# The names that the loader of the kit takes. One other name in workflow.env would stop every repo of the worker.
good_branch() { [[ "$1" =~ ^[A-Za-z0-9._/][A-Za-z0-9._/-]*$ ]]; }
refuse_branch() {
  if [[ -z "$2" ]]; then
    refuse "$1" "$1 has no branch with a commit. Make a first commit"
  else
    refuse "$1" "the default branch of $1 has a name that BRT does not take. Use letters, digits and . _ / - only"
  fi
}
# The branch that a run starts from, as the runner picks it. Empty: there is none.
origin_branch() {
  local name
  # The full name: git makes the short one longer when a tag has the same name.
  for name in "$(git -C "$1" symbolic-ref --quiet refs/remotes/origin/HEAD 2>/dev/null || true)" refs/remotes/origin/main refs/remotes/origin/master; do
    if [[ -n "$name" ]] && git -C "$1" rev-parse --verify --quiet "$name^{commit}" >/dev/null; then
      printf '%s' "${name#refs/remotes/origin/}"
      return
    fi
  done
}
long_name() { ((${#1} > 100)); }
only_typed() {
  echo "$1: typed tasks and prompt runs work (New run > Type the task), and you take the change home as a file."
  echo "    Issues, pull requests and pushes do not work for it."
}
# Whether local/$1 is free, or is there already. $2: how messages name the repo.
local_name() {
  local taken other
  if [[ -z "$1" || "$1" == agent-docs ]]; then
    refuse "$2" "$2 has a name that the worker cannot use"
    return 1
  fi
  if long_name "$1"; then
    refuse "$2" "the name of $2 is longer than 100 characters"
    return 1
  fi
  taken="$(taken_by "$1")"
  if [[ -n "$taken" && "$taken" != "local/$1" ]]; then
    refuse "$2" "$2 would have the name \"$1\", which $taken has already"
    return 1
  fi
  other="$(find "$workspace" -mindepth 1 -maxdepth 1 -iname "$1" ! -name "$1" -print -quit)"
  if [[ -n "$other" || -L "$workspace/$1" || (-e "$workspace/$1" && ! -d "$workspace/$1/.git") ]]; then
    refuse "$2" "${other:-$workspace/$1} is in the way of $2"
    return 1
  fi
}

# Clones into a folder with another name first, so that a clone that was stopped is never taken for a whole one.
fresh_clone() {
  rm -rf -- "$adding"
  if other_git clone --quiet "$@" "$adding"; then return 0; fi
  rm -rf -- "$adding"
  return 1
}

add_address() {
  local address="$1" host='[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?' path='[A-Za-z0-9_~][A-Za-z0-9._~-]*(/[A-Za-z0-9_~][A-Za-z0-9._~-]*)*/?' user='[A-Za-z0-9_][A-Za-z0-9._-]*'
  # What messages call it: a user name in it can be a token.
  local shown="${1##*@}" name alias target base transports
  # The address is not repeated: it can hold a password or a token.
  if [[ "${address,,}" =~ ^https?://[^/]*@ || "$address" =~ [?\#] ]]; then
    refuse "with a login in its address" "the address holds a login. BRT stores no login of another host. For a private repo, clone it on your computer and give the full path of that folder"
    return
  fi
  if [[ ! "$address" =~ ^https?://$host(:[0-9]+)?/$path$ && ! "$address" =~ ^ssh://($user@)?$host(:[0-9]+)?/$path$ && ! "$address" =~ ^($user@)?$host:/?$path$ ]]; then
    refuse "with an address that is not known" "this is not an address that BRT takes. Give https://host/group/repo, or the full path of a folder"
    return
  fi
  # A redirect can lead to these too, so https never goes on without encryption.
  case "$address" in
    https://*) transports=https ;;
    http://*) transports=http:https ;;
    *) transports=ssh ;;
  esac
  if [[ "$transports" == ssh ]] && ! command -v ssh >/dev/null; then
    refuse "$shown" "this worker has no ssh. For a private repo, clone it on your computer and give the full path of that folder"
    return
  fi
  name="${address%/}"
  name="${name##*[/:]}"
  alias="$(alias_of "${name%.git}")"
  local_name "$alias" "$shown" || return 0
  target="$workspace/$alias"
  if [[ -d "$target/.git" ]]; then
    if [[ "$(git -C "$target" config --get remote.origin.url || true)" != "$address" ]]; then
      refuse "$shown" "$target is there already and is not a clone of $shown"
      return
    fi
    if other_git -C "$target" fetch --quiet --prune origin && other_git -C "$target" remote set-head origin --auto >/dev/null; then
      echo "$alias: the worker has its newest commits now"
    else
      echo "$alias: could not be fetched, so the worker keeps its older copy" >&2
      missing+=("the newest commits of $alias")
    fi
  else
    if ! fresh_clone -- "$address"; then
      refuse "$shown" "$shown could not be cloned without a login. For a private repo, clone it on your computer and give the full path of that folder"
      return
    fi
    base="$(origin_branch "$adding")"
    if ! good_branch "$base"; then
      rm -rf -- "$adding"
      refuse_branch "$shown" "$base"
      return
    fi
    mv -- "$adding" "$target"
  fi
  if [[ "$transports" == http:https ]]; then echo "$alias: http is not encrypted, so somebody in the network can change what is cloned"; fi
  if [[ -n "$(taken_by "$alias")" ]]; then return; fi
  base="$(origin_branch "$target")"
  if ! good_branch "$base"; then
    refuse_branch "$shown" "$base"
    return
  fi
  added+=("$alias|$alias|local/$alias")
  proposals+=("$alias")
  branch="${branch:-$base}"
  only_typed "$alias"
  echo "    A typed task starts from the copy of the worker. After new commits there, run the same command again."
}

# One word for the shell of the host, whatever is in it.
quoted() { printf "'%s'" "${1//\'/"'\\''"}"; }

# The command that shows a folder of the host to this container. The whole path is kept, so that two folders with the
# same name are not taken for one. Fails for a path that only the shell of the host can read.
mount_command() {
  local folder="${1%/}" start="" rest source inside
  # The shell of the host fills these in.
  # shellcheck disable=SC2016,SC2088
  case "$folder" in
    "~" | "~/"*) start='"$HOME"' rest="${folder#"~"}" ;;
    /*) rest="$folder" ;;
    . | .. | ./* | ../*) start="\"\$(realpath $(quoted "$folder"))\"" rest="" ;;
    *) return 1 ;;
  esac
  source="$start" inside="/import$start"
  if [[ -n "$rest" ]]; then
    source+="$(quoted "$rest")"
    inside+="$(quoted "$rest")"
  fi
  if [[ "${BRT_COMPOSE:-}" == 1 ]]; then
    printf '  docker compose run --rm --no-deps -v %s:%s:ro worker setup %s\n' "$source" "$inside" "$inside"
  else
    printf '  docker compose -f deploy/docker-compose.runner.yml run --rm -v %s:%s:ro runner setup %s\n' "$source" "$inside" "$inside"
  fi
}

# The command that gives the copy $1 of the worker another folder, $2.
moved_command() {
  local service="-f deploy/docker-compose.runner.yml run --rm --entrypoint git runner"
  if [[ "${BRT_COMPOSE:-}" == 1 ]]; then service="run --rm --no-deps --entrypoint git worker"; fi
  printf '  docker compose %s -C %s config --local brt.folder %s\n' "$service" "$(quoted "$1")" "$(quoted "$2")"
}

add_folder() {
  local folder="${1%/}" transports=file name alias target heads head from comes
  if [[ ! -d "$folder" ]]; then
    local command
    if command="$(mount_command "$1")"; then
      refuse "$1" "the worker runs in a container and does not see $1. Run this on the host, it shows the folder to the worker for this one step, read-only:"
      printf '%s\n' "$command" >&2
    else
      refuse "$1" "the worker does not see $1. Give the full path of the folder, starting with /"
    fi
    return
  fi
  name="${folder##*/}"
  alias="$(alias_of "${name%.git}")"
  local_name "$alias" "$1" || return 0
  target="$workspace/$alias"
  if [[ -d "$target/.git" ]]; then
    # Written with the clone, so that a setup that was stopped after it can go on.
    comes="$(git -C "$target" config --local --get brt.folder || true)"
    if [[ -z "$comes" ]]; then
      refuse "$1" "$target is there already and does not come from a folder"
      return
    fi
    if [[ "$comes" != "${folder#/import}" ]]; then
      refuse "$1" "the worker has the name \"$alias\" from another folder, $(clean <<<"$comes"). For a second repo, give a folder with another name. If you moved this folder, run this on the host, then the setup again:"
      moved_command "$target" "${folder#/import}" >&2
      return
    fi
  fi
  # The files belong to the user of the host. A setting of -c does not reach the git that reads them, and this file is
  # for these calls only.
  [[ -n "$trust" ]] || trust="$(mktemp)"
  git config --file "$trust" --add safe.directory "$folder"
  git config --file "$trust" --add safe.directory "$folder/.git"
  if ! heads="$(GIT_CONFIG_GLOBAL="$trust" other_git ls-remote --symref -- "$folder" HEAD 'refs/heads/*')"; then
    refuse "$1" "$1 cannot be read as a git repository. It must be the top folder of a repo and not a linked worktree, and its files must be readable for others (chmod -R o+rX)"
    return
  fi
  head=""
  for from in main master "$(sed -n 's|^ref: refs/heads/\(.*\)\tHEAD$|\1|p' <<<"$heads")"; do
    if [[ -n "$from" ]] && grep -Fxq -- "refs/heads/$from" <<<"$(cut -f 2 <<<"$heads")"; then
      head="$from"
      break
    fi
  done
  if [[ -d "$target/.git" ]]; then head="$(git -C "$target" symbolic-ref --quiet HEAD || true)" head="${head#refs/heads/}"; fi
  if ! good_branch "$head"; then
    refuse_branch "$1" "$head"
    return
  fi
  if [[ -d "$target/.git" ]]; then
    if ! GIT_CONFIG_GLOBAL="$trust" other_git -C "$target" fetch --quiet -- "$folder" "refs/heads/$head" || ! git -C "$target" merge --quiet --ff-only FETCH_HEAD 2>&1 | clean >&2; then
      echo "$alias: the copy of the worker cannot go on to the branch $head of the folder, so it stays as it is" >&2
      missing+=("the newest commits of $alias")
      if [[ -n "$(taken_by "$alias")" ]]; then return; fi
    fi
  else
    if ! GIT_CONFIG_GLOBAL="$trust" fresh_clone --no-local --single-branch --branch "$head" -- "$folder"; then
      refuse "$1" "$1 could not be cloned"
      return
    fi
    git -C "$adding" remote remove origin
    git -C "$adding" config --local brt.folder "${folder#/import}"
    mv -- "$adding" "$target"
  fi
  if [[ -z "$(taken_by "$alias")" ]]; then
    added+=("$alias|$alias|local/$alias")
    proposals+=("$alias")
    branch="${branch:-$head}"
    only_typed "$alias"
  fi
  echo "$alias: the worker has the branch $head at $(git -C "$target" log -1 --format='%h of %cs'). It has the commits only, and never writes into your folder."
  echo "    After new commits, run the same command again."
}

for project in "${wanted[@]}"; do
  if [[ "$project" == sample ]]; then
    ((sample)) && continue
    holder="$(taken_by brt-sample)"
    if [[ -n "$holder" && "$holder" != local/brt-sample ]]; then
      echo "not added: the sample repo has the name brt-sample, which $holder has already" >&2
      missing+=("the sample repo")
    elif sample_repo; then
      [[ -n "$holder" ]] || added+=("brt-sample|brt-sample|local/brt-sample")
      sample=1
    else
      missing+=("the sample repo")
    fi
    continue
  fi
  if [[ "$(clean <<<"$project")" != "$project" ]]; then
    refuse "with a name that cannot be shown" "a name, an address or a folder with control characters"
    continue
  fi
  # An address of GitHub is owner/name.
  if [[ "$project" =~ ^(https://|ssh://git@|git@)github\.com[/:]([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)/?$ ]]; then
    project="${BASH_REMATCH[2]%.git}"
  elif [[ "$project" == *:* ]]; then
    add_address "$project"
    continue
  elif [[ "$project" == [/~.]* ]]; then
    add_folder "$project"
    continue
  fi
  if [[ "$project" == *@* ]]; then
    refuse "with a login in its name" "what is before the @ can be a login, so it is not repeated. Give owner/name, an https address or the full path of a folder"
    continue
  fi
  if [[ ! "$project" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$ || "$project" == *..* || "${project#*/}" == . ]]; then
    echo "not added: \"$project\" is not owner/name, an https address or the full path of a folder" >&2
    missing+=("repo $project")
    continue
  fi
  alias="$(alias_of "${project#*/}")"
  if long_name "$alias"; then
    refuse "$project" "the name of $project is longer than 100 characters"
    continue
  fi
  # agent-docs is the folder of the kit in the workspace. Its other names there start with a dot or end in .md,
  # which an alias cannot.
  if [[ "${project#*/}" == .* || "$alias" == agent-docs ]]; then
    echo "not added: $project would use a name that the workspace kit uses. Clone it under another name by hand." >&2
    missing+=("repo $project")
    continue
  fi
  taken="$(taken_by "$alias")"
  if [[ "$taken" == "$project" ]]; then continue; fi
  if [[ -n "$taken" || -z "$alias" ]]; then
    echo "not added: $project would have the name \"$alias\", which $taken has already" >&2
    missing+=("repo $project")
    continue
  fi
  target="$workspace/$alias"
  other="$(find "$workspace" -mindepth 1 -maxdepth 1 -iname "$alias" ! -name "$alias" -print -quit)"
  if [[ -n "$other" || -L "$target" || (-e "$target" && ! -d "$target") ]]; then
    echo "not added: ${other:-$target} is in the way of $project" >&2
    missing+=("repo $project")
    continue
  fi
  if [[ ! -d "$target/.git" ]]; then
    if ((github)); then
      gh repo clone "$project" "$target" 2>&1 | clean || true
    else
      GIT_TERMINAL_PROMPT=0 git clone "https://github.com/$project.git" "$target" 2>&1 | clean || true
    fi
  fi
  if [[ ! -d "$target/.git" ]]; then
    echo "not added: $project could not be cloned" >&2
    missing+=("repo $project")
    continue
  fi
  # A folder that was there before can be the clone of another project.
  origin="$(git -C "$target" config --get remote.origin.url || true)"
  origin="${origin%.git}"
  if [[ "${origin,,}" != *[/:]"${project,,}" ]]; then
    echo "not added: $target is there already and is not a clone of $project" >&2
    missing+=("repo $project")
    continue
  fi
  base="$(origin_branch "$target")"
  if [[ -n "$base" ]] && ! good_branch "$base"; then
    refuse_branch "$project" "$base"
    continue
  fi
  added+=("$alias|$alias|$project")
  proposals+=("$alias")
  branch="${branch:-$base}"
done

write_kit_config() {
  cat <<CONFIG
AGENT_TARGETS="claude"
WORKSPACE_NAME="brt worker"
WORKSPACE_ROOT="$workspace"
DEFAULT_BRANCH="${branch:-main}"
TICKET_KEY="GH"
COMMIT_TYPES="feat|fix|refactor|test|docs|chore|ci"
TRACKER_NAME="GitHub Issues"
TRACKER_HOWTO="gh issue view <n> --repo <owner/name>"
FORGE="github"
FORGE_HOST="github.com"
CHANGE_REQUEST="PR"
VERIFY_SURFACE="the tests of the repo"
REVIEW_FOCUS="authorization, data migrations and secrets"
CONTRACT_IDENTIFIERS="endpoint path, DTO field, enum value"
CACHE_DIR="$home/.cache"
REPOS=(
CONFIG
  for entry in "${added[@]}"; do printf '  "%s"\n' "$entry"; done
  echo ")"
}

# Always fetched anew: a folder that an interrupted setup left is not trusted.
fetch_kit() {
  rm -rf -- "$kit.part"
  git init --quiet "$kit.part" &&
    GIT_TERMINAL_PROMPT=0 git -C "$kit.part" fetch --quiet --depth 1 "$kit_url" "$kit_commit" &&
    git -C "$kit.part" -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD &&
    [[ "$(git -C "$kit.part" rev-parse HEAD)" == "$kit_commit" ]] &&
    rm -rf -- "$kit" &&
    mv "$kit.part" "$kit"
}

if ((${#added[@]} > 0)); then
  if ((have_config)); then
    # Only the new lines go in, so what a person changed in the file stays.
    lines="$(printf '  "%s"\n' "${added[@]}")"
    if LINES_TO_ADD="$lines" awk '
      /^[[:space:]]*REPOS=\(/ && !/\)/ { inside = 1 }
      inside && /^[[:space:]]*\)/ { print ENVIRON["LINES_TO_ADD"]; inside = 0; done = 1 }
      { print }
      END { exit done ? 0 : 1 }' "$config" >"$config.next"; then
      mv "$config.next" "$config"
      "$workspace/agent-docs/hooks/install-hooks.sh"
    else
      rm -f "$config.next"
      echo "$config has no REPOS=( ... ) list on several lines. Add these lines to it by hand:" >&2
      printf '%s\n' "$lines" >&2
      missing+=("the repo list")
    fi
  else
    if ! fetch_kit; then
      rm -rf -- "$kit.part"
      echo "could not get the workspace kit $kit_version (commit $kit_commit) from $kit_url" >&2
      exit 1
    fi
    write_kit_config >"$kit/workflow.env"
    if ! "$kit/bin/install.sh" --apply >"$home/workspace-kit.log" 2>&1; then
      clean <"$home/workspace-kit.log" >&2
      exit 1
    fi
    echo "installed the workspace kit $kit_version in $workspace"
  fi
elif ((!have_config)); then
  missing+=("a repo: a worker with no repo takes no run")
fi
# Once more, now that the folder of the kit is there for its gates.
if ((sample)) && [[ -d "$workspace/agent-docs" && -d "$workspace/brt-sample" ]]; then
  sample_repo || missing+=("the gates of the sample repo")
fi

if ((${#proposals[@]} > 0)) && [[ -f "$config" && -d "$source_root" ]]; then
  say "gates: the commands that check each change"
  for alias in "${proposals[@]}"; do
    BRT_WORKSPACE_ROOT="$workspace" node "$(runner_main)" gates-init "$alias" || true
  done
fi

say "done"
if ((${#missing[@]} > 0)); then
  echo "Still missing:"
  printf '  %s\n' "${missing[@]}"
  echo "Run the same command again when you have it."
fi
echo "A worker that is running reads the change after: docker compose restart worker"
((${#missing[@]} == 0))
