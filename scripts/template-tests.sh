#!/usr/bin/env bash
# Runs the doctor tests of the gates.json templates whose setup downloads, in a container made from the
# runner image. Needs docker or podman on x86_64, and the network. Fails when one of those tests fails,
# is skipped or does not run. Usage: bash scripts/template-tests.sh
# The images brt-template-tests-base:local and brt-template-tests:local stay as a cache.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
base=brt-template-tests-base:local
image=brt-template-tests:local
name="brt-template-tests-$$"

cd "$root"
DOCKER_BUILDKIT=1 docker build -f deploy/Dockerfile.runner -t "$base" .
DOCKER_BUILDKIT=1 docker build -f scripts/template-tests.Dockerfile --build-arg "BASE=$base" -t "$image" .

# The options bubblewrap needs inside a container, see docs/guides/runner-image.md. SELinux also stops it from
# mounting /proc and writing its user namespace limit, so its labels are off for this container, which has no
# mount of the host. Without SELinux the option does nothing.
opts=(
  --security-opt "seccomp=$root/deploy/runner.seccomp.json"
  --security-opt systempaths=unconfined
  --security-opt label=disable
)
info=$(docker info 2>/dev/null)
if grep -qiE '^ *(apparmor$|name=apparmor|apparmorEnabled: true)' <<<"$info"; then
  opts+=(--security-opt apparmor=brt-runner)
fi
# podman hands the proxy variables of the host to the container unless told not to.
version=$(docker --version)
if [[ "${version,,}" == *podman* ]]; then
  opts+=(--http-proxy=false)
fi

trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM

# The checkout is not mounted: the container gets a copy of what the tests read.
# /tmp is a volume because the sandbox cannot put an overlay upper directory on the container's own layer.
tar -c --exclude=node_modules --exclude=dist --exclude='.env*' --exclude='*.env' \
  package.json tsconfig.json vitest.config.ts packages scripts |
  docker run -i --rm --name "$name" "${opts[@]}" \
    -v /tmp \
    -e HOME=/tmp/home \
    -e NODE_ENV=test \
    -e npm_config_update_notifier=false \
    -e BRT_TEMPLATE_NETWORK_TESTS=1 \
    -e BRT_TEST_REQUIRE_SANDBOX=1 \
    --entrypoint bash \
    "$image" \
    -c 'set -euo pipefail
      mkdir -p "$HOME"
      cd /opt/template-tests
      tar -x --no-same-owner --no-overwrite-dir
      java -version
      mvn --version | head -n 1
      gradle --version | grep "^Gradle"
      python3 --version
      node scripts/template-tests-check.ts'
