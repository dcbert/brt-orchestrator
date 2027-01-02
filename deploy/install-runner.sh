#!/usr/bin/env bash
# Installs the brt runner on this worker as a systemd user service. Dry run by default.
#
# Usage:
#   deploy/install-runner.sh --server wss://host --token <t> --machine-id <id>           show the plan, change nothing
#   deploy/install-runner.sh --server wss://host --token <t> --machine-id <id> --apply   write the files
#   deploy/install-runner.sh ... --apply --start      also reload systemd and enable and start the service
#   deploy/install-runner.sh --hooks [--apply]          add the terminal-session hooks to Claude Code settings
#   deploy/install-runner.sh --http-hooks [--apply]     the older HTTP hooks, for a runner that runs as another user
#   deploy/install-runner.sh --remove-hooks [--apply]   take them out again
#   deploy/install-runner.sh --system                   print the steps for a runner as its own user (brt)
#   deploy/install-runner.sh --help
#
# Options:
#   --server URL            orchestrator hub. wss:// for a host that is not this machine; ws:// is only for
#                           loopback (127.0.0.0/8, ::1, localhost). See docs/guides/deploy-orchestrator.md for TLS (reverse proxy or Tailscale)
#   --allow-insecure-ws     write BRT_ALLOW_INSECURE_WS=1, so a plaintext ws:// to another host is kept. The runner
#                           logs that at start. The machine token then travels in clear
#   --token T               the machine token from enrolment. Use "-" to read it from stdin (keeps it out of
#                           the shell history and the process list)
#   --machine-id ID         the machine id the token was issued for
#   --replace-token         when the env file exists, replace only its BRT_RUNNER_TOKEN line with --token
#                           (after "New token" in the Fleet page). Restart the service afterwards.
#   --workspace-root DIR    optional: workspace with agent-docs/workflow.env (repos and kit files). Ticket runs
#                           need it: they read workflow.env, agent-docs/gates.json (setup and gate commands
#                           per repo alias) and agent-docs/hooks/commit-msg from there
#   --hooks                 add command hooks to ${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json, so the runner can
#                           show the Claude Code sessions you start in a terminal (read-only). They post to the
#                           runner's socket with curl. The HTTP hooks of older installs are removed; other hooks are
#                           kept; running it twice changes nothing; a backup with a timestamp is written first.
#                           The state folder must exist and belong to you (the runner makes it at its first start);
#                           otherwise nothing is changed, because your sessions could not reach the socket.
#   --http-hooks            add HTTP hooks to 127.0.0.1:--hook-port instead, with the secret in BRT_HOOK_SECRET. For a
#                           runner that runs as another user (brt), whose socket you cannot reach. While the runner
#                           does not hold the port, another local process can take it and read what the hooks send.
#   --remove-hooks          take the brt hooks (command and HTTP) out of that file again (backup first)
#   --hook-port N           port of the runner's HTTP hook listener, for --http-hooks (default: $BRT_HOOK_PORT or 7411)
#   --state-dir DIR         the runner's state folder, which holds hooks/hook.sock and hook-secret (default:
#                           $BRT_STATE_DIR or ~/.local/share/brt)
#   --system                print (never run) the commands that set up the runner as the system user brt,
#                           with its own Claude Code and GitHub logins and the unit deploy/brt-runner-system.service
#
# The runner runs from this checkout: node packages/runner/src/main.ts. Run `npm ci` here first.
# Checks: node >= 22.18, git >= 2.41, and claude installed and logged in (`claude auth status`, no tokens used).
# Warns (does not fail) when gh is missing or not logged in (`gh auth status`): ticket runs need it.
# Writes ~/.config/brt/runner.env (mode 600) from deploy/runner.env.example. An existing env file is never
# overwritten: edit it by hand. The unit goes to ~/.config/systemd/user/brt-runner.service.
set -euo pipefail
install_dir="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
apply=0 start=0 replace_token=0 allow_insecure=0 server="" token="" machine_id="" workspace_root=""
hooks=0 http_hooks=0 remove_hooks=0 system=0 hook_port="${BRT_HOOK_PORT:-7411}" state_dir="${BRT_STATE_DIR:-$HOME/.local/share/brt}"
while (( $# )); do
  case "$1" in
    --apply) apply=1 ;;
    --start) start=1 ;;
    --replace-token) replace_token=1 ;;
    --allow-insecure-ws) allow_insecure=1 ;;
    --hooks) hooks=1 ;;
    --http-hooks) http_hooks=1 ;;
    --remove-hooks) remove_hooks=1 ;;
    --system) system=1 ;;
    --server|--token|--machine-id|--workspace-root|--hook-port|--state-dir)
      [[ $# -ge 2 ]] || { echo "$1 needs a value (try --help)" >&2; exit 2; }
      case "$1" in
        --server) server="$2" ;;
        --token) token="$2" ;;
        --machine-id) machine_id="$2" ;;
        --workspace-root) workspace_root="$2" ;;
        --hook-port) hook_port="$2" ;;
        --state-dir) state_dir="$2" ;;
      esac
      shift ;;
    -h|--help) sed -n '2,/^set /p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done
if (( start && !apply )); then echo "--start needs --apply" >&2; exit 2; fi
if (( hooks + http_hooks + remove_hooks + system > 1 )); then echo "use one of --hooks, --http-hooks, --remove-hooks and --system at a time" >&2; exit 2; fi

# Values go into a systemd unit. systemd reads % as a specifier everywhere.
# Environment takes double quotes, where a backslash and a double quote need a backslash.
# The executable of ExecStart is the first word: systemd does not unescape it, so $ stays as it is and a quote,
# a backslash or an apostrophe cannot be written at all (the script refuses them). Its arguments here have no $.
# WorkingDirectory is not split or unquoted: a space is fine there and quotes would stay part of the path.
# Line breaks cannot be written.
unit_quote() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  v="${v//%/%%}"
  printf '"%s"' "$v"
}
fill_unit() {
  local text="$1" dir="$2" node="$3" path="$4" value q
  for value in "$dir" "$node" "$path"; do
    [[ "$value" != *[[:cntrl:]]* ]] || { echo "install: a value for the systemd unit holds a control character or a line break" >&2; exit 2; }
  done
  [[ "$node" != *[\"\\\']* ]] || { echo "install: the node path $node holds a quote or a backslash, which systemd cannot take in an executable path" >&2; exit 2; }
  q="${dir//%/%%}"; text="${text//@INSTALL_DIR@/"$q"}"
  q="\"${node//%/%%}\""; text="${text//@NODE@/"$q"}"
  q="$(unit_quote "PATH=$path")"; text="${text//@PATH@/"$q"}"
  printf '%s' "$text"
}

# The handler that posts every hook to the runner's Unix socket. Only the runner's user can reach the socket, so no
# secret is needed. BRT_RUN_ID is set only in the sessions a runner starts itself, so the runner can ignore those.
# The command always exits 0 and prints nothing: when the runner is down, the session goes on as if there were no
# hook. Each form replaces the other, so a switch leaves one set of brt hooks.
# The HTTP handler (--http-hooks): the secret is not written into settings.json; Claude Code puts the value of
# BRT_HOOK_SECRET into the header when the variable is listed in allowedEnvVars. Claude Code allows no HTTP hook for
# SessionStart.
HOOK_EVENTS='["SessionStart","UserPromptSubmit","PreToolUse","PostToolUse","PostToolUseFailure","SubagentStart","SubagentStop","Stop","SessionEnd"]'
HTTP_HOOK_EVENTS='["UserPromptSubmit","PreToolUse","PostToolUse","PostToolUseFailure","SubagentStart","SubagentStop","Stop","SessionEnd"]'
# shellcheck disable=SC2016 # $BRT_HOOK_SECRET and $BRT_RUN_ID are for Claude Code to fill in, not for this shell.
JQ_DEFS='
def http_ours: type == "object" and .type == "http" and ((.url // "") | test("^http://127\\.0\\.0\\.1:[0-9]+/hook$"))
  and ((.headers // {}) | type == "object" and has("X-Brt-Hook-Secret"));
def command_ours: type == "object" and .type == "command"
  and ((.command // "") | test("^curl -s -m 2 --unix-socket \u0027[^\u0027]*/hooks/hook\\.sock\u0027 .* http://localhost/hook "));
def ours: http_ours or command_ours;
'
# shellcheck disable=SC2016 # $http, $url, $command, $on_failure, $events, $add and $e are jq variables, not shell.
JQ_HOOKS="$JQ_DEFS"'
def strip:
  if (.hooks | type) == "object" then
    .hooks |= with_entries(
      if any(.value[]?.hooks[]?; ours) then
        .value |= map(if any(.hooks[]?; ours) then (.hooks |= map(select(ours | not))) | select(.hooks | length > 0) else . end)
      else . end)
    | .hooks |= with_entries(select(.value | length > 0))
    | if .hooks == {} then del(.hooks) else . end
  else . end;
def handler: if $http then
    {type: "http", url: $url, timeout: 2,
      headers: {"X-Brt-Hook-Secret": "$BRT_HOOK_SECRET", "X-Brt-Run-Id": "$BRT_RUN_ID"},
      allowedEnvVars: ["BRT_HOOK_SECRET", "BRT_RUN_ID"]}
    + (if $on_failure then {onFailure: "continue"} else {} end)
  else {type: "command", command: $command, timeout: 5} end;
strip | if $add then reduce $events[] as $e (.; .hooks[$e] = ((.hooks[$e] // []) + [{hooks: [handler]}])) else . end
'

# The sessions of the user who runs this script reach the socket only when the state folder is theirs. Otherwise a
# runner of another user (brt) would get hooks that cannot reach it, in place of HTTP hooks that work.
socket_reachable() {
  local folder="$1" me
  me="$(id -u)"
  if [[ ! -d "$folder" ]]; then
    echo "$folder does not exist. Start the runner first (it makes this folder), or name its state folder with --state-dir."
    return 1
  fi
  if [[ "$(stat -L -c %u -- "$folder")" != "$me" ]]; then
    echo "$folder belongs to user $(stat -L -c %U -- "$folder"), not to you, so your sessions cannot reach the runner's socket."
    return 1
  fi
  if [[ -e "$folder/hooks" && "$(stat -c %u -- "$folder/hooks")" != "$me" ]]; then
    echo "$folder/hooks belongs to user $(stat -c %U -- "$folder/hooks"), not to you, so your sessions cannot reach the runner's socket."
    return 1
  fi
}

if (( hooks || http_hooks || remove_hooks )); then
  command -v jq >/dev/null || { echo "jq is not installed: it is needed to change settings.json safely" >&2; exit 1; }
  settings_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  settings="$settings_dir/settings.json"
  state_dir="${state_dir%/}"
  socket="$state_dir/hooks/hook.sock"
  if (( hooks )); then
    [[ "$state_dir" == /* ]] || { echo "--state-dir must be an absolute path" >&2; exit 2; }
    [[ "$socket" != *"'"* && "$socket" != *$'\n'* ]] || { echo "the state folder must not contain a quote or a line break" >&2; exit 2; }
    (( $(printf %s "$socket" | LC_ALL=C wc -c) <= 107 )) || { echo "$socket is longer than 107 bytes: use a shorter state folder" >&2; exit 2; }
    if ! why="$(socket_reachable "$state_dir")"; then
      echo "$why" >&2
      echo "Nothing was changed. For a runner that runs as another user, such as brt, use --http-hooks." >&2
      exit 1
    fi
  fi
  # 08 and 09 are not octal. A leading zero is not a port, and a bare (( 08 )) aborts the
  # arithmetic (bash writes "value too great for base") and the old check treated that as success.
  if [[ ! "$hook_port" =~ ^[1-9][0-9]{0,4}$ ]] || (( 10#$hook_port > 65535 )); then
    echo "--hook-port must be a port number" >&2
    exit 2
  fi
  url="http://127.0.0.1:$hook_port/hook"
  # onFailure needs Claude Code 2.1.295 or later; an older one gets the HTTP handler without it.
  on_failure=false
  if (( http_hooks )) && cc_version="$(claude --version 2>/dev/null | grep -Eo '^[0-9]+\.[0-9]+\.[0-9]+')"; then
    IFS=. read -r cc_major cc_minor cc_patch <<<"$cc_version"
    if (( cc_major > 2 || (cc_major == 2 && (cc_minor > 1 || (cc_minor == 1 && cc_patch >= 295))) )); then on_failure=true; fi
  fi
  events="$HOOK_EVENTS"; (( http_hooks )) && events="$HTTP_HOOK_EVENTS"
  http=false; (( http_hooks )) && http=true
  # shellcheck disable=SC2016 # ${BRT_RUN_ID:-} is for the shell of the hook, not for this one.
  command="curl -s -m 2 --unix-socket '$socket' -H 'Content-Type: application/json' -H \"X-Brt-Run-Id: \${BRT_RUN_ID:-}\" --data-binary @- http://localhost/hook >/dev/null 2>&1 || true"
  # A settings.json that is a symlink (for example into a dotfiles repo) is written through: the link stays.
  target="$settings"
  if [[ -L "$settings" ]]; then
    target="$(readlink -f -- "$settings")" && [[ -f "$target" ]] || {
      echo "$settings is a symlink that does not lead to an existing file. Nothing was written; fix it by hand first." >&2
      exit 1
    }
  fi
  if [[ -e "$settings" ]]; then
    if ! jq -e 'type == "object" and ((.hooks // {}) | type == "object")' "$settings" >/dev/null 2>&1; then
      echo "$settings is not a JSON object with a hooks object (or not valid JSON). Nothing was written; fix it by hand first." >&2
      exit 1
    fi
    # Claude Code wants a list of groups per event, each group an object with a list of handlers.
    bad="$(jq -r '[(.hooks // {}) | to_entries[] | .key as $event | if (.value | type) != "array" then "hooks.\($event)"
      else .value | to_entries[] | select((.value | type) != "object" or ((.value.hooks // []) | type) != "array")
        | "hooks.\($event)[\(.key)]" end] | first // empty' "$settings")"
    if [[ -n "$bad" ]]; then
      echo "$settings: $bad is not a hook group (an object with a list in \"hooks\"). Nothing was written; fix it by hand first." >&2
      exit 1
    fi
    current="$(jq . "$settings")"
  else
    current="{}"
  fi
  # HTTP hooks that work are replaced only when the runner already listens on the socket: a runner started before
  # the socket existed, or with BRT_HOOK_SOCKET=off, would otherwise watch nothing.
  if (( hooks )) && jq -e "$JQ_DEFS"'any(.hooks[]?[]?.hooks[]?; http_ours)' <<<"$current" >/dev/null; then
    if ! command -v curl >/dev/null; then
      echo "$settings has the HTTP hooks of an older install, and curl is not installed: the new hooks need it, and it is" >&2
      echo "needed to check that the runner answers on $socket. Nothing was changed. Install curl, then run this again." >&2
      exit 1
    fi
    answer="$(curl -s -m 2 --unix-socket "$socket" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' --data-binary '{}' http://localhost/hook 2>/dev/null || true)"
    if [[ "$answer" != 200 ]]; then
      echo "$settings has the HTTP hooks of an older install, and no runner answers on $socket." >&2
      echo "Nothing was changed, so the HTTP hooks keep working. Restart the runner first (with BRT_HOOK_SOCKET on), then run this again." >&2
      exit 1
    fi
  fi
  add=true; (( remove_hooks )) && add=false
  # Key order of the file is kept; the comparison ignores it, so a second run changes nothing.
  updated="$(jq --arg command "$command" --arg url "$url" --argjson http "$http" --argjson on_failure "$on_failure" --argjson events "$events" --argjson add "$add" "$JQ_HOOKS" <<<"$current")"
  echo "Claude Code settings: $settings"
  [[ "$target" == "$settings" ]] || echo "It is a symlink; the change is written to $target and the link stays."
  if [[ "$(jq -S . <<<"$updated")" == "$(jq -S . <<<"$current")" ]]; then
    echo "No change: the brt hooks are $( (( hooks || http_hooks )) && echo "already there" || echo "not there" )."
  else
    diff -u --label "$settings (now)" --label "$settings (new)" <(printf '%s\n' "$current") <(printf '%s\n' "$updated") || true
    if (( apply )); then
      umask 077
      mkdir -p "$settings_dir"
      if [[ -e "$settings" ]]; then
        backup="$settings.brt-backup-$(date +%Y%m%d-%H%M%S)"
        n=1; base="$backup"
        while [[ -e "$backup" ]]; do backup="$base-$n"; n=$((n + 1)); done
        cp -pL "$settings" "$backup"
        echo "Backup: $backup"
      fi
      tmp="$(mktemp "$(dirname -- "$target")/.settings.json.XXXXXX")"
      printf '%s\n' "$updated" >"$tmp"
      if [[ -e "$target" ]]; then chmod --reference="$target" "$tmp"; else chmod 600 "$tmp"; fi
      mv "$tmp" "$target"
      echo "Written."
    else
      echo "Dry run: nothing written. Add --apply to write this change."
    fi
  fi
  if (( hooks )); then
    echo
    echo "The hooks post to the runner's socket $socket with curl. The runner answers at once and never blocks"
    echo "a session; when it is down the hook does nothing and the session goes on. No secret is needed any more:"
    echo "only your user can reach the socket. You can remove an export of BRT_HOOK_SECRET from your shell start files."
    command -v curl >/dev/null || echo "Note: curl is not installed. Install it, or the hooks do nothing."
    [[ -S "$socket" ]] || echo "Note: $socket does not exist yet. The runner makes it when it starts."
  fi
  if (( http_hooks )); then
    echo
    echo "The hooks post to $url. The runner answers at once and never blocks a session; when it is down the"
    echo "hook fails and the session goes on. SessionStart cannot use an HTTP hook, so a session appears with its first prompt."
    echo "Limit: while the runner does not hold the port, another local process can take it, read what the hooks send"
    echo "(prompts, tool outputs, the secret) and answer them. Use --hooks where the runner runs as your user."
    echo "The secret is not in settings.json. Claude Code reads it from the variable BRT_HOOK_SECRET; set it in the"
    echo "environment you start claude from, for example in ~/.bashrc or ~/.profile:"
    echo "  export BRT_HOOK_SECRET=\"\$(cat $state_dir/hook-secret)\""
    [[ -r "$state_dir/hook-secret" ]] || echo "  ($state_dir/hook-secret does not exist yet or is not readable by you: the runner makes it at its first start. A runner that runs as another user, such as brt, has it in its own state folder: copy it with mode 600.)"
    [[ "$on_failure" == true ]] || echo "Note: claude older than 2.1.295 (or not found): the handlers have no onFailure field."
  fi
  exit 0
fi

if (( system )); then
  node_path="$(command -v node || echo /usr/bin/node)"
  unit_text="$(fill_unit "$(<"$install_dir/deploy/brt-runner-system.service")" /opt/brt-orchestrator "$node_path" /usr/local/bin:/usr/bin:/bin)"
  source_q="$(printf '%q' "$install_dir")"
  cat <<EOF_SYSTEM
Runner as its own user (brt). This script only PRINTS the steps; run them yourself as an administrator.
The brt user cannot read your home folder, so it gets its own copy of this code, its own workspace and repo
clones, its own Claude Code login, and a GitHub login limited to the repos it works on.

1. Create the user, with its home and state folder in /var/lib/brt:
   sudo useradd --system --create-home --home-dir /var/lib/brt --shell /usr/sbin/nologin brt

2. Put the code where brt can read it, owned by root so the runner cannot change its own code. npm ci runs as
   brt, not as root, so the install scripts of the dependencies do not run with root rights. git will not
   read a checkout owned by another user unless its .git directory is a safe.directory. A -c on the clone
   command is not enough: git checks ownership before it reads that. A temporary global config is read in
   time (safe.directory=* needs git 2.36 or newer), and it is removed after the clone. --no-hardlinks
   copies the git objects. Without it a local clone hardlinks them, and the chown below would change
   the checkout you cloned from:
   cfg="\$(sudo mktemp)"
   sudo git config --file "\$cfg" --add safe.directory '*'
   sudo env GIT_CONFIG_GLOBAL="\$cfg" git clone --no-hardlinks $source_q /opt/brt-orchestrator
   sudo rm -f "\$cfg"
   sudo chown -R brt:brt /opt/brt-orchestrator
   sudo -u brt -H sh -c 'cd /opt/brt-orchestrator && npm ci'
   sudo chown -R root:root /opt/brt-orchestrator

3. Log in as brt, by hand (each command asks you to sign in):
   sudo -u brt -H claude auth login
   sudo -u brt -H gh auth login --with-token < token.txt
   Use a fine-grained GitHub token that reaches only the repos this runner works on (Contents and Pull
   requests: read and write; Issues: read). Delete token.txt afterwards.
   Only for the agent Grok Build (experimental, docs/guides/coding-agents.md): its program goes where brt finds it and
   cannot change it. The login stays in /var/lib/brt/.grok:
   sudo /opt/brt-orchestrator/deploy/worker-agents.sh /usr/local/bin grok
   sudo -u brt -H env GROK_DISABLE_AUTOUPDATER=1 grok login --device-auth
   Only for the agent opencode (experimental, the same page). It has no login: its model is in the env file of step 4:
   sudo /opt/brt-orchestrator/deploy/worker-agents.sh /usr/local/bin opencode

4. Its env file (mode 600), from deploy/runner.env.example; set BRT_WORKSPACE_ROOT to a workspace with clones
   that brt owns, for example /var/lib/brt/work:
   sudo -u brt -H mkdir -p /var/lib/brt/.config/brt
   sudo install -o brt -g brt -m 600 /opt/brt-orchestrator/deploy/runner.env.example /var/lib/brt/.config/brt/runner.env
   sudoedit /var/lib/brt/.config/brt/runner.env

   Only on Ubuntu 24.04 or later, whose AppArmor stops the sandbox of sessions (docs/guides/add-a-worker.md). When
   /usr/local/bin/bwrap is there already, move it away first: with this profile every user could use it. /usr/local/bin
   must belong to root, and only root may write there:
   sudo install -o root -g brt -m 750 /opt/brt-orchestrator/deploy/brt-bwrap /usr/local/bin/bwrap
   sudo install -m 644 /opt/brt-orchestrator/deploy/brt-bwrap.apparmor /etc/apparmor.d/brt-bwrap
   sudo apparmor_parser -r -W /etc/apparmor.d/brt-bwrap

5. The system unit /etc/systemd/system/brt-runner.service, with this content:
---
$unit_text
---
   sudo systemctl daemon-reload
   sudo systemctl enable --now brt-runner.service
   journalctl -u brt-runner.service -f

If the user service of this script is installed for your own account, stop it first:
   systemctl --user disable --now brt-runner.service

Not tested by this script: bubblewrap under NoNewPrivileges, ProtectSystem=strict and PrivateTmp. bwrap is not
setuid here and uses unprivileged user namespaces, which these settings do not forbid; check the start log of
the runner for "sandbox: gates on". Terminal sessions of other users are watched only if their cwd is in one
of brt's repos (or BRT_HOOK_ALL=1). They cannot reach brt's hook socket, so they install the older HTTP hooks with
deploy/install-runner.sh --http-hooks --apply, and need a copy of brt's hook secret
(/var/lib/brt/.local/share/brt/hook-secret, mode 600) in BRT_HOOK_SECRET. While brt's runner does not hold its port,
another local process can take it and read what these hooks send. BRT_HOOK_ALL=1 shortens only the
folder path of such a session to its name: its prompts, tool inputs and tool outputs are sent in full.
EOF_SYSTEM
  exit 0
fi
if [[ "$token" == "-" ]]; then IFS= read -r token || true; fi

config_dir="$HOME/.config/brt"
env_file="$config_dir/runner.env"
unit_dir="$HOME/.config/systemd/user"
unit_file="$unit_dir/brt-runner.service"
problems=0
problem() { echo "  FAIL    $*"; problems=$((problems + 1)); }
warn() { echo "  WARN    $*"; }

echo "Install directory: $install_dir"
echo "Checks:"
node_ok=0
if node_bin="$(command -v node)"; then
  node_version="$(node -p 'process.versions.node')"
  IFS=. read -r major minor _ <<<"$node_version"
  if (( major < 22 || (major == 22 && minor < 18) )); then problem "node $node_version is too old: the runner needs >= 22.18 (type stripping)"
  elif [[ "$(node -p 'process.features.typescript')" == false ]]; then
    problem "node $node_version ($node_bin) cannot run TypeScript (process.features.typescript is false), so the runner cannot start. Install Node from https://nodejs.org: the nodejs package of Ubuntu is built without it."
  else echo "  ok      node $node_version ($node_bin)"; node_ok=1; fi
else
  node_bin=""
  problem "node is not installed"
fi
if command -v git >/dev/null; then
  git_said="$(git --version 2>/dev/null | head -n1 || true)"
  if [[ "$git_said" =~ ^git\ version\ ([0-9]{1,4})\.([0-9]{1,4})([^0-9]|$) ]]; then
    if (( 10#${BASH_REMATCH[1]} > 2 || (10#${BASH_REMATCH[1]} == 2 && 10#${BASH_REMATCH[2]} >= 41) )); then echo "  ok      $git_said"
    else problem "$git_said is too old: the runner needs git 2.41 or later to capture the changes of a run"; fi
  else warn "the version of git could not be read from '$git_said': the runner needs git 2.41 or later"; fi
else problem "git is not installed"; fi
if command -v claude >/dev/null; then
  echo "  ok      claude $(claude --version 2>/dev/null | head -n1)"
  # Local check only: it reads the stored login and calls no model. Its output names the account, so it is not shown.
  # Read it all before matching. With pipefail, grep -q would close the pipe while claude still writes and the
  # check would say "not logged in" for a good login.
  status_json="$(claude auth status --json 2>/dev/null || true)"
  if grep -Eq '"loggedIn":[[:space:]]*true' <<<"$status_json"; then echo "  ok      claude is logged in"
  else problem "claude is not logged in: run 'claude auth login' as this user"; fi
else
  problem "claude is not installed"
fi
if command -v grok >/dev/null; then
  # Optional, and only its file tells whether a login is there. Nothing of the file is shown.
  if grep -q '"' "$HOME/.grok/auth.json" 2>/dev/null; then echo "  ok      grok is installed and has a login"
  else warn "grok is installed and has no login: only runs with the agent Grok Build need it. Run 'grok login' as this user"; fi
fi
if command -v opencode >/dev/null; then
  echo "  ok      opencode is installed: runs with it need the BRT_OPENCODE_ variables in the env file (docs/guides/coding-agents.md)"
fi
if command -v gh >/dev/null; then
  if gh auth status >/dev/null 2>&1; then echo "  ok      gh is logged in"
  else warn "gh is not logged in: ticket runs need it. Run 'gh auth login' as this user"; fi
else
  warn "gh is not installed: ticket runs need the GitHub CLI (prompt runs work without it)"
fi
# Ubuntu: the runner's own check, so both choose the same bwrap and say the same. It never runs the commands it prints.
if (( node_ok )) && [[ "$(cat "${INSTALL_PROC:-/proc/sys}/kernel/apparmor_restrict_unprivileged_userns" 2>/dev/null || true)" == 1 ]]; then
  # shellcheck disable=SC2016
  said="$("$node_bin" --no-warnings --input-type=module -e '
    const { pathToFileURL } = await import("node:url");
    const { sessionSandboxError, apparmorFix } = await import(pathToFileURL(process.argv[1]).href);
    const error = sessionSandboxError();
    console.log(error === null ? "ok" : `${error}\n${apparmorFix().replace(/^/gm, " ".repeat(10))}`);
  ' "$install_dir/packages/runner/src/sandbox/ubuntu-apparmor.ts" 2>&1 || true)"
  if [[ "$said" == ok ]]; then
    if command -v socat >/dev/null; then echo "  ok      the sandbox of sessions starts"
    else problem "socat is not installed: sudo apt-get install socat"; fi
  else
    problem "the sandbox of sessions does not start, so every command of a run would fail: ${said%%$'\n'*}"
    [[ "$said" != *$'\n'* ]] || echo "${said#*$'\n'}"
  fi
fi
if [[ -d "$install_dir/node_modules/ws" && -d "$install_dir/node_modules/@anthropic-ai/claude-agent-sdk" ]]; then echo "  ok      dependencies installed"
else problem "dependencies are missing: run 'npm ci' in $install_dir"; fi
if [[ -n "$workspace_root" && ! -f "$workspace_root/agent-docs/workflow.env" ]]; then
  problem "--workspace-root $workspace_root has no agent-docs/workflow.env"
fi
if [[ -n "$workspace_root" && -f "$workspace_root/agent-docs/workflow.env" && ! -f "$workspace_root/agent-docs/gates.json" ]]; then
  warn "$workspace_root/agent-docs/gates.json does not exist: ticket runs will run no setup and no gates"
fi

echo "Files:"
if [[ -e "$env_file" ]]; then
  if (( replace_token )); then
    [[ -n "$token" && "$token" != *[[:space:]]* ]] || problem "--token is missing or holds white space"
    grep -q '^BRT_RUNNER_TOKEN=' "$env_file" || problem "$env_file has no BRT_RUNNER_TOKEN line to replace"
    echo "  update  $env_file (only the BRT_RUNNER_TOKEN line)"
  else
    echo "  exists  $env_file (kept; flags --server, --token, --machine-id are not applied to it)"
    [[ -z "$token" ]] || echo "  NOTE    the token in $env_file is NOT changed. To change it, add --replace-token"
    (( allow_insecure )) && echo "  NOTE    --allow-insecure-ws does not change an existing env file. Set BRT_ALLOW_INSECURE_WS=1 in it by hand."
  fi
  mode="$(stat -c %a "$env_file")"
  if (( 8#$mode & 8#077 )); then problem "$env_file has mode $mode: run chmod 600 $env_file"; fi
  env_new=0
else
  # Same hosts as isLoopbackHost in packages/protocol/src/wire/loopback.ts. Node normalizes 127.1 and [::ffff:127.0.0.1].
  if [[ "$server" =~ ^wss?://[^[:space:]]+$ ]]; then
    if (( ! allow_insecure )) && [[ -n "${node_bin:-}" ]]; then
      hub_rc=0
      "$node_bin" --input-type=module -e '
        import { BlockList, isIP } from "node:net";
        const url = process.argv[1];
        let parsed;
        try { parsed = new URL(url); } catch { process.exit(2); }
        if (parsed.protocol === "wss:") process.exit(0);
        if (parsed.protocol !== "ws:") process.exit(2);
        const host = parsed.hostname.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
        if (host === "localhost" || host === "localhost.") process.exit(0);
        const family = isIP(host);
        const loop = new BlockList();
        loop.addSubnet("127.0.0.0", 8, "ipv4");
        loop.addAddress("::1", "ipv6");
        loop.addSubnet("::ffff:127.0.0.0", 104, "ipv6");
        if (family !== 0 && loop.check(host, family === 4 ? "ipv4" : "ipv6")) process.exit(0);
        process.exit(1);
      ' "$server" || hub_rc=$?
      if (( hub_rc == 1 )); then
        problem "--server ${server} is plaintext ws:// to a host that is not loopback. Use wss://, or pass --allow-insecure-ws (the runner logs BRT_ALLOW_INSECURE_WS=1 at start)"
      elif (( hub_rc != 0 )); then
        problem "--server must be a ws:// or wss:// URL"
      fi
    fi
  else
    problem "--server must be a ws:// or wss:// URL"
  fi
  (( allow_insecure )) && echo "  note    BRT_ALLOW_INSECURE_WS=1; the runner logs this at start"
  [[ -n "$token" && "$token" != *[[:space:]]* ]] || problem "--token is missing or holds white space"
  [[ "$machine_id" =~ ^[A-Za-z0-9_.-]{1,60}$ ]] || problem "--machine-id must be 1-60 of letters, digits, . _ -"
  echo "  create  $env_file (mode 600)"
  env_new=1
fi
unit_text="$(fill_unit "$(<"$install_dir/deploy/brt-runner.service")" "$install_dir" "${node_bin:-/usr/bin/node}" "$PATH")"
if [[ ! -e "$unit_file" ]]; then echo "  create  $unit_file"
elif [[ "$(cat "$unit_file")" == "$unit_text" ]]; then echo "  same    $unit_file"
else echo "  update  $unit_file"; fi

if (( problems )); then
  echo "$problems problem(s). Nothing was written." >&2
  exit 1
fi

if (( apply )); then
  umask 077
  mkdir -p "$config_dir" "$unit_dir"
  if (( env_new )); then
    tmp="$(mktemp "$config_dir/.runner.env.XXXXXX")"
    while IFS= read -r line || [[ -n "$line" ]]; do
      case "$line" in
        BRT_SERVER_URL=*) line="BRT_SERVER_URL=$server" ;;
        BRT_RUNNER_TOKEN=*) line="BRT_RUNNER_TOKEN=$token" ;;
        BRT_MACHINE_ID=*) line="BRT_MACHINE_ID=$machine_id" ;;
        "#BRT_ALLOW_INSECURE_WS="*) (( allow_insecure )) && line="BRT_ALLOW_INSECURE_WS=1" ;;
        "#BRT_WORKSPACE_ROOT="*) [[ -n "$workspace_root" ]] && line="BRT_WORKSPACE_ROOT=$workspace_root" ;;
      esac
      printf '%s\n' "$line"
    done <"$install_dir/deploy/runner.env.example" >"$tmp"
    chmod 600 "$tmp"
    mv -n "$tmp" "$env_file"
    [[ -e "$tmp" ]] && { rm -f "$tmp"; echo "install: $env_file appeared meanwhile; kept it" >&2; }
  fi
  if (( !env_new && replace_token )); then
    tmp="$(mktemp "$config_dir/.runner.env.XXXXXX")"
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ "$line" == BRT_RUNNER_TOKEN=* ]] && line="BRT_RUNNER_TOKEN=$token"
      printf '%s\n' "$line"
    done <"$env_file" >"$tmp"
    chmod 600 "$tmp"
    mv "$tmp" "$env_file"
  fi
  printf '%s\n' "$unit_text" >"$unit_file"
  chmod 644 "$unit_file"
  echo "Written."
else
  echo "Dry run: nothing written. Add --apply to write these files."
fi

commands=(
  "systemctl --user daemon-reload"
  "systemctl --user enable --now brt-runner.service"
)
if (( replace_token )); then commands+=("systemctl --user restart brt-runner.service"); fi
if (( start )); then
  for c in "${commands[@]}"; do echo "+ $c"; $c; done
else
  echo "Then run:"
  for c in "${commands[@]}"; do echo "  $c"; done
fi
echo "To keep the runner going after you log out:  loginctl enable-linger ${USER:-$(id -un)}"
echo "Logs:                                        journalctl --user -u brt-runner.service -f"
