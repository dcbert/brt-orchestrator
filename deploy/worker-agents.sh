#!/usr/bin/env bash
# Installs the programs of the coding agents other than Claude Code, which comes with the npm packages.
#   worker-agents.sh <folder> [agent ...]      such as: sudo deploy/worker-agents.sh /usr/local/bin grok
# Dockerfile.runner calls it with the names of BRT_AGENTS (docs/guides/coding-agents.md). Each program has one fixed
# version and a sha256 for each processor, so nothing newer comes in without a change here.
set -euo pipefail

known="claude grok opencode"

fail() {
  echo "BRT_AGENTS: $*" >&2
  exit 1
}

folder="${1:?usage: worker-agents.sh <folder> [agent ...]}"
shift
read -r -a names <<<"${*//,/ }"
for name in "${names[@]}"; do
  if [[ " $known " != *" $name "* ]]; then fail "\"$name\" is not known; use $known. See docs/guides/coding-agents.md"; fi
done

dl="$(mktemp -d)"
trap 'rm -rf "$dl"' EXIT

grok() {
  local version=1.0.122 cpu sum
  case "$(uname -m)" in
    x86_64) cpu=x86_64 sum=a13cf78925562bfd98517f272675d735f6881b4983ca40862bc89dee8f9e87f3 ;;
    aarch64 | arm64) cpu=aarch64 sum=2c57d898e74b9fb4628ed68cae197c8d7bf791414f3b3e541bb082f454167296 ;;
    *) fail "there is no Grok Build for $(uname -m)" ;;
  esac
  # The two addresses of xAI's own installer (https://x.ai/cli/install.sh).
  sh "${BASH_SOURCE[0]%/*}/download.sh" "$sum" "$dl/grok" \
    "https://x.ai/cli/grok-$version-linux-$cpu" \
    "https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-$version-linux-$cpu"
  install -m 755 "$dl/grok" "$folder/grok"
}

opencode() {
  local version=2.7.0 cpu sum
  case "$(uname -m)" in
    x86_64) cpu=x64 sum=da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60 ;;
    aarch64 | arm64) cpu=arm64 sum=15ed34ebf68256a86b808ccbd99d32e9ab654186487c06d8199acb662edb498a ;;
    *) fail "there is no opencode for $(uname -m)" ;;
  esac
  sh "${BASH_SOURCE[0]%/*}/download.sh" "$sum" "$dl/opencode.tar.gz" \
    "https://github.com/anomalyco/opencode/releases/download/v$version/opencode-linux-$cpu.tar.gz"
  tar -xzf "$dl/opencode.tar.gz" -C "$dl" opencode
  install -m 755 "$dl/opencode" "$folder/opencode"
}

if [[ " ${names[*]} " == *" grok "* ]]; then grok; fi
if [[ " ${names[*]} " == *" opencode "* ]]; then opencode; fi
