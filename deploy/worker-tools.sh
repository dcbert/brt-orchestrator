#!/usr/bin/env bash
# Adds the tools of other languages to the runner image. Dockerfile.runner calls it as root with the names of
# BRT_WORKER_TOOLS (docs/guides/runner-image.md#language-stacks); without a name it adds nothing.
# Debian 12 has Go, Rust and Maven that are too old for many projects, so these come from their own release files,
# each checked by sha256 or sha512.
set -euo pipefail

known="python go rust java java17 java25 php ruby c"
arch="$(dpkg --print-architecture)"
dl="$(mktemp -d)"
trap 'rm -rf "$dl"' EXIT

fail() {
  echo "BRT_WORKER_TOOLS: $*" >&2
  exit 1
}
packages() {
  apt-get update
  apt-get install -y --no-install-recommends "$@"
  rm -rf /var/lib/apt/lists/*
}
# get <url> <checksum of amd64> <checksum of arm64>: the file is $dl/file.
get() {
  local sum="$2"
  if [[ "$arch" == arm64 ]]; then sum="$3"; fi
  curl -fsSL --retry 3 -o "$dl/file" "$1"
  case ${#sum} in
    64) echo "$sum  $dl/file" | sha256sum -c - ;;
    128) echo "$sum  $dl/file" | sha512sum -c - ;;
    *) fail "no checksum for $1" ;;
  esac
}
# jdk <major> <version> <build> <checksum of amd64> <checksum of arm64>
jdk() {
  local cpu=x64 maven=3.9.16 maven_sum=831a8591fe20c8243b1dbe7d71e3244f31d1665b0804b2e825e38cbbe5ce0cafb8338851f90780735568773e0a6cd07bbec107cda0b896b008b861075358b6f6
  if [[ "$arch" == arm64 ]]; then cpu=aarch64; fi
  if [[ -e /opt/jdk ]]; then fail "name only one Java"; fi
  get "https://github.com/adoptium/temurin$1-binaries/releases/download/jdk-$2%2B$3/OpenJDK$1U-jdk_${cpu}_linux_hotspot_$2_$3.tar.gz" "$4" "$5"
  mkdir /opt/jdk /opt/maven
  tar -xzf "$dl/file" -C /opt/jdk --strip-components=1
  get "https://archive.apache.org/dist/maven/maven-3/$maven/binaries/apache-maven-$maven-bin.tar.gz" "$maven_sum" "$maven_sum"
  tar -xzf "$dl/file" -C /opt/maven --strip-components=1
  ln -s /opt/jdk/bin/* /opt/maven/bin/mvn /usr/local/bin/
}

case "$arch" in amd64 | arm64) ;; *) fail "no tools for $arch" ;; esac
read -r -a names <<<"${*//,/ }"
for name in "${names[@]}"; do
  if [[ " $known " != *" $name "* ]]; then fail "\"$name\" is not known; use $known. For anything else build an own image, see docs/guides/runner-image.md"; fi
done

for name in "${names[@]}"; do
  case "$name" in
    python) echo "Python is in the image already" ;;
    go)
      get "https://go.dev/dl/go1.27.5.linux-$arch.tar.gz" \
        174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 \
        6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
      tar -xzf "$dl/file" -C /usr/local
      ln -s /usr/local/go/bin/* /usr/local/bin/
      ;;
    rust)
      # rustc links with the C compiler.
      packages gcc libc6-dev libssl-dev pkg-config xz-utils
      cpu=x86_64
      if [[ "$arch" == arm64 ]]; then cpu=aarch64; fi
      get "https://static.rust-lang.org/dist/rust-1.101.0-$cpu-unknown-linux-gnu.tar.xz" \
        1ca5a637c974ee38f38baf6d2bc697d87dc9c221579982d00b44a179f67a8858 \
        e220bb96590b2916669dc431dda267366907fdedfc5a9e6877cf47cb70e93d17
      mkdir "$dl/rust"
      tar -xJf "$dl/file" -C "$dl/rust" --strip-components=1
      "$dl/rust/install.sh" --prefix=/usr/local --components="rustc,cargo,rustfmt-preview,clippy-preview,rust-std-$cpu-unknown-linux-gnu"
      ;;
    java)
      jdk 21 21.0.13.1 2 \
        bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e \
        8c72816a6b308842d5ed1f13e5826b69c567da4784f7238d7e800efa71fe54b1
      ;;
    java17)
      jdk 17 17.0.21.1 2 \
        0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4 \
        1d808f4b558e9de63d8ba3ead21ffc8b9de204894eff3c19d52c1480aa17cc58
      ;;
    java25)
      jdk 25 25.0.5.1 2 \
        760f91b22c3efc9bd1b64ff950598231be82928cc807e30691a0e7a2995a62c0 \
        c37879e0d08eeb1baa69fcbb7758cd455b7b1c0ceab1e2a136ccb1713c530984
      ;;
    php) packages php-cli php-curl php-mbstring php-sqlite3 php-xml php-zip composer unzip ;;
    ruby) packages ruby ruby-dev bundler build-essential libyaml-dev ;;
    c) packages build-essential cmake ninja-build pkg-config ;;
  esac
done
