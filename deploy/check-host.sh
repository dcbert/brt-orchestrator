#!/usr/bin/env bash
# What this host is missing for compose.yaml, and the command that fixes it. Run it before the first start.
# It changes nothing on the host. To test the sandbox it builds the worker image and starts it once
# (docker compose run --rm worker doctor), which also creates the volumes of the worker. The output of the build goes to
# a file in the folder for temporary files, which stays only when something failed.
# COMPOSE_FILE, COMPOSE_PROJECT_NAME and BRT_PUBLISH count as they do for docker compose.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

min_engine=24.0.0
min_compose=2.20.0
# Tests point this at a folder of their own.
proc="${CHECK_HOST_PROC:-/proc/sys}"
problems=0

ok() { printf 'ok      %s\n' "$1"; }
note() { printf 'NOTE    %s\n' "$1"; }
missing() {
  printf 'MISSING %s\n' "$1"
  shift
  (($# == 0)) || printf '        %s\n' "$@"
  problems=$((problems + 1))
}
finish() {
  echo
  if ((problems > 0)); then
    echo "$problems problem(s). Fix them and run deploy/check-host.sh again."
    exit 1
  fi
  echo "This host is ready. Next: docker compose run --rm --no-deps worker setup"
  exit 0
}
at_least() { [[ "$(printf '%s\n%s\n' "$2" "${1#v}" | sort -V | head -n 1)" == "$2" ]]; }
apparmor_fix=(
  "Load the AppArmor profile of the worker. The first line keeps it after a restart of the host:"
  "  sudo install -m 644 $PWD/deploy/brt-runner.apparmor /etc/apparmor.d/brt-runner"
  "  sudo apparmor_parser -r -W /etc/apparmor.d/brt-runner"
)

if [[ "$(uname -s)" != Linux ]]; then
  missing "Linux: macOS and Windows (Docker Desktop) are not supported"
  finish
fi
if ! command -v docker >/dev/null; then
  missing "Docker Engine" "Install it: https://docs.docker.com/engine/install/"
  finish
fi
if ! engine="$(docker version --format '{{.Server.Version}}' 2>/dev/null)"; then
  missing "a Docker daemon that this user can reach" \
    "Start it:        sudo systemctl enable --now docker" \
    "Allow this user: sudo usermod -aG docker \"\$USER\"   (then log in again, or run \"newgrp docker\" to go on in this shell; this group can become root on the host)"
  finish
fi
if at_least "$engine" "$min_engine"; then ok "Docker Engine $engine"; else
  missing "Docker Engine $min_engine or later (this is $engine)" "Upgrade it: https://docs.docker.com/engine/install/"
fi
compose="$(docker compose version --short 2>/dev/null || true)"
if [[ -n "$compose" ]] && at_least "$compose" "$min_compose"; then ok "Docker Compose $compose"; else
  missing "Docker Compose $min_compose or later (this is ${compose:-not installed})" \
    "Docker's packages: sudo apt-get install docker-compose-plugin   (Fedora: sudo dnf install docker-compose-plugin)" \
    "Ubuntu's packages: sudo apt-get install docker-compose-v2" \
    "Arch:              sudo pacman -S docker-compose"
fi
if ! docker buildx version >/dev/null 2>&1; then
  missing "Docker Buildx, which builds the images" \
    "Docker's packages: sudo apt-get install docker-buildx-plugin   (Fedora: sudo dnf install docker-buildx-plugin)" \
    "Ubuntu's packages: sudo apt-get install docker-buildx" \
    "Arch:              sudo pacman -S docker-buildx"
fi
info="$(docker info --format '{{.OperatingSystem}} {{.SecurityOptions}}' 2>/dev/null || true)"
if [[ "$info" == *"Docker Desktop"* ]]; then
  missing "Docker Engine on Linux: Docker Desktop is not supported (it was not tested)"
  finish
fi
[[ "$info" != *name=rootless* ]] || note "rootless Docker was not tested"

if [[ -r "$proc/user/max_user_namespaces" && "$(<"$proc/user/max_user_namespaces")" == 0 ]]; then
  missing "user namespaces, which the sandbox of the worker needs" \
    "echo user.max_user_namespaces=15000 | sudo tee /etc/sysctl.d/99-brt.conf && sudo sysctl --system"
fi
if [[ -r "$proc/kernel/unprivileged_userns_clone" && "$(<"$proc/kernel/unprivileged_userns_clone")" == 0 ]]; then
  missing "user namespaces for users without root, which the sandbox of the worker needs" \
    "echo kernel.unprivileged_userns_clone=1 | sudo tee /etc/sysctl.d/99-brt.conf && sudo sysctl --system"
fi
if [[ ! -f deploy/runner.seccomp.json ]]; then
  missing "deploy/runner.seccomp.json, the seccomp profile of the worker" "git checkout -- deploy/runner.seccomp.json"
fi
# Nothing below works without these.
((problems == 0)) || finish

if ! config="$(docker compose config 2>&1)"; then
  missing "a compose file that Docker Compose can read" "$config"
  finish
fi
if [[ -z "$(docker compose ps -q --status running orchestrator 2>/dev/null || true)" ]]; then
  while read -r address port; do
    [[ -n "$port" ]] || continue
    case "$address" in 0.0.0.0 | "::" | -) address=127.0.0.1 ;; esac
    if (exec 3<>"/dev/tcp/$address/$port") 2>/dev/null; then
      missing "a free port: something listens on $address:$port" \
        "See what it is:   sudo ss -ltnp 'sport = :$port'" \
        "Or use another:   echo BRT_PUBLISH=127.0.0.1:$((port + 1)) >> $PWD/.env"
    else
      ok "port $port is free"
    fi
  done < <(awk '
    function flush() { if (port != "") print (ip == "" ? "-" : ip), port; ip = ""; port = "" }
    /^ *- mode:/ { flush() }
    /^ *host_ip:/ { ip = $2 }
    /^ *published:/ { port = $2; gsub(/"/, "", port) }
    END { flush() }' <<<"$config")
fi

log="$(mktemp "${TMPDIR:-/tmp}/brt-check-host.XXXXXX")"
build=""
trap '[[ -z "$build" ]] || kill "$build" 2>/dev/null; exit 130' INT TERM
echo "Building the worker image, to test the sandbox in it. The first time takes some minutes. The output goes to $log"
docker compose build worker >"$log" 2>&1 &
build=$!
SECONDS=0
minute=1
while kill -0 "$build" 2>/dev/null; do
  sleep "${CHECK_HOST_POLL:-1}"
  if ((SECONDS >= minute * 60)); then
    echo "still building after $minute min"
    minute=$((minute + 1))
  fi
done
if ! wait "$build"; then
  failed="$(grep -o 'DOWNLOAD FAILED: .*' "$log" | tail -n 1 || true)"
  if [[ -n "$failed" ]]; then
    missing "a worker image: a download failed" "${failed#DOWNLOAD FAILED: }" "All output: $log"
  else
    missing "a worker image: the build failed. The last lines are below, all of them are in $log" \
      "When a line says that a server did not answer, run this check again after some minutes."
    tail -n 15 "$log" | sed 's/^/        | /'
  fi
  finish
fi
build=""
ok "the worker image is built"
out="$(docker compose run --rm --no-deps -T worker doctor 2>&1 || true)"
if grep -q 'BRT runner sandbox: gates on' <<<"$out" && grep -q 'sessions on' <<<"$out"; then
  rm -f "$log"
  ok "the sandbox of the worker starts (seccomp profile, systempaths=unconfined, AppArmor)"
  if [[ "$info" == *name=apparmor* && ! -f "${CHECK_HOST_APPARMOR_DIR:-/etc/apparmor.d}/brt-runner" ]]; then
    note "the AppArmor profile is not in /etc/apparmor.d, so it is gone after a restart of the host:"
    printf '        %s\n' "${apparmor_fix[@]:1}"
  fi
  finish
fi

said="$(grep -E 'bwrap|cannot start|OCI|rror' <<<"$out" | head -n 3 || true)"
printf '%s\n' "$out" >"$log"
if grep -qi 'apparmor' <<<"$said" && [[ "$info" == *name=apparmor* ]]; then
  missing "the AppArmor profile brt-runner" "${apparmor_fix[@]}"
elif [[ "$info" == *name=selinux* ]] && command -v getenforce >/dev/null && [[ "$(getenforce)" == Enforcing ]] && grep -q 'bwrap' <<<"$said"; then
  missing "an SELinux option for the worker: Docker labels its containers here (docs/guides/runner-image.md says what it opens)" \
    "Add this to compose.override.yaml next to compose.yaml (keep what the file has):" \
    "  services:" "    worker:" "      security_opt:" "        - label=disable"
elif grep -q "mount proc" <<<"$said"; then
  missing "the option systempaths=unconfined on the worker" \
    "compose.yaml has it under services.worker.security_opt. Remove what replaces that list (compose.override.yaml, COMPOSE_FILE)."
elif [[ "$info" == *name=apparmor* ]] && grep -q 'Permission denied' <<<"$said"; then
  missing "the AppArmor profile brt-runner" "${apparmor_fix[@]}"
elif grep -Eq 'new namespace|unshare|bwrap:.*Operation not permitted' <<<"$said"; then
  missing "the seccomp profile deploy/runner.seccomp.json on the worker" \
    "compose.yaml has it under services.worker.security_opt. Remove what replaces that list (compose.override.yaml, COMPOSE_FILE)."
else
  missing "a worker that starts its sandbox. It said:"
  printf '%s\n' "${said:-$out}" | sed 's/\. The runner refuses to start.*/./; s/^/        | /'
fi
echo "        All that the worker said: $log"
finish
