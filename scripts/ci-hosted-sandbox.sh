#!/usr/bin/env bash
# Prepares a machine of GitHub (Ubuntu 26.04) for the tests of the real sandboxes, which are skipped without bubblewrap.
# It weakens the AppArmor rules of the host, so it runs only on a machine that is thrown away after the job. The worker
# image does not need this: the job runner-image tests it with the rules of Ubuntu and deploy/brt-runner.apparmor.
set -euo pipefail
if [[ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo "This is not a machine of GitHub: nothing changed." >&2
  exit 1
fi
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap socat
# Ubuntu lets no program without a profile use user namespaces, and its profile for bwrap takes the capabilities away
# that the sandbox of Claude Code needs inside.
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
profile=/etc/apparmor.d/bwrap-userns-restrict
if [[ -f "$profile" ]]; then sudo apparmor_parser -R "$profile"; fi
bwrap --version
# From here on a sandbox that does not start fails the tests.
echo "BRT_TEST_REQUIRE_SANDBOX=1" >> "$GITHUB_ENV"
