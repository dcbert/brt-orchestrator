#!/usr/bin/env bash
# Run the test suite with Debian 13 (trixie, current Debian stable) git 2.47.3.
# The .deb is extracted and not installed. git-remote-http from it is linked to
# libcurl-gnutls.so.4. Where that library (or one it needs) is missing, the
# matching Debian libraries are extracted beside it and used only by this git.
# No root, and no extra npm packages.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=2.47.3-0+deb13u1
deb="git_${version}_amd64.deb"
url="https://deb.debian.org/debian/pool/main/g/git/${deb}"
sha=3e35662fd5c46add561703e54031a1d8ad9df45811927689f0a51122b13be722
dest="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/brt-debian-git-${version}"
mirror="https://deb.debian.org/debian"

mkdir -p "$dest"
if [[ ! -f "$dest/$deb" ]] || ! echo "${sha}  $dest/$deb" | sha256sum -c --status; then
  curl -fsSL "$url" -o "$dest/$deb"
  echo "${sha}  $dest/$deb" | sha256sum -c --status
fi

extract_deb() {
  local archive="$1" into="$2"
  rm -rf "$into"
  mkdir -p "$into"
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -x "$archive" "$into"
    return
  fi
  python3 - "$archive" "$into" << 'PY'
import io, sys, tarfile
data = open(sys.argv[1], "rb").read()
if not data.startswith(b"!<arch>\n"):
    sys.exit("not a deb (ar) archive")
i = 8
while i + 60 <= len(data):
    header, i = data[i : i + 60], i + 60
    name = header[:16].decode().strip()
    size = int(header[48:58].decode().strip())
    blob, i = data[i : i + size], i + size + (size % 2)
    if name.startswith("data.tar"):
        tarfile.open(fileobj=io.BytesIO(blob), mode="r:*").extractall(sys.argv[2])
        sys.exit(0)
sys.exit("deb has no data.tar")
PY
}

# Shared objects, including the SONAME symlinks git's loader asks for.
copy_sos() {
  local from="$1" into="$2"
  python3 - "$from" "$into" << 'PY'
import os, shutil, sys
src, dest = sys.argv[1], sys.argv[2]
os.makedirs(dest, exist_ok=True)
for dirpath, dirnames, filenames in os.walk(src):
    for name in filenames:
        if ".so" not in name:
            continue
        path = os.path.join(dirpath, name)
        target = os.path.join(dest, name)
        if os.path.islink(path):
            if not os.path.lexists(target):
                os.symlink(os.path.basename(os.readlink(path)), target)
        elif os.path.isfile(path) and not os.path.exists(target):
            shutil.copy2(path, target)
PY
}

# Packages that own a SONAME, from the Debian contents index. Cached next to the debs.
package_for() {
  local soname="$1" contents="$dest/Contents-amd64.gz" hit pkg
  if [[ ! -f "$contents" ]]; then
    curl -fsSL -o "$contents" "$mirror/dists/trixie/main/Contents-amd64.gz"
  fi
  # awk exits at the first hit, so gzip gets SIGPIPE; that is not a failed download.
  hit=$(gzip -dc "$contents" | awk -v s="$soname" '$1 ~ ("/" s "$") { print; exit }' || true)
  pkg=$(printf '%s\n' "$hit" | awk '{ print $NF }' | awk -F, '{ print $1 }' | awk -F/ '{ print $NF }')
  printf '%s\n' "$pkg"
}

filename_of() {
  local pkg="$1" packages="$dest/Packages-amd64.gz"
  if [[ ! -f "$packages" ]]; then
    curl -fsSL -o "$packages" "$mirror/dists/trixie/main/binary-amd64/Packages.gz"
  fi
  gzip -dc "$packages" | awk -v p="$pkg" '
    $1 == "Package:" && $2 == p { grab = 1 }
    grab && $1 == "Filename:" { print $2; exit }
    grab && $1 == "Package:" && $2 != p { grab = 0 }
  ' || true
}

# Download Debian libraries until ldd of git-remote-http reports nothing missing.
fill_libraries() {
  local bin="$1" libdir="$2" round soname pkg fname archive ex
  mkdir -p "$libdir" "$dest/debs"
  for round in 1 2 3 4 5 6 7 8 9 10 11 12; do
    mapfile -t missing < <(LD_LIBRARY_PATH="${libdir}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$bin" | awk '/not found/ { print $1 }')
    if [[ ${#missing[@]} -eq 0 ]]; then
      return 0
    fi
    local added=0
    for soname in "${missing[@]}"; do
      [[ -e "$libdir/$soname" ]] && continue
      pkg=$(package_for "$soname")
      fname=$(filename_of "$pkg")
      if [[ -z "$pkg" || -z "$fname" ]]; then
        echo "no Debian package provides $soname" >&2
        return 1
      fi
      archive="$dest/debs/$(basename "$fname")"
      if [[ ! -f "$archive" ]]; then
        echo "fetching $pkg for $soname"
        curl -fsSL -o "$archive" "$mirror/$fname"
      fi
      ex="$dest/debs/ex-$pkg"
      extract_deb "$archive" "$ex"
      copy_sos "$ex" "$libdir"
      added=1
    done
    if [[ "$added" -eq 0 ]]; then
      echo "could not add the libraries git-remote-http is missing" >&2
      LD_LIBRARY_PATH="${libdir}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$bin" >&2 || true
      return 1
    fi
  done
  echo "git-remote-http is still missing a library" >&2
  LD_LIBRARY_PATH="${libdir}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$bin" >&2 || true
  return 1
}

extract_deb "$dest/$deb" "$dest/root"
git_bin="$dest/root/usr/bin/git"
exec_path="$dest/root/usr/lib/git-core"
if [[ ! -x "$git_bin" || ! -x "$exec_path/git-remote-http" ]]; then
  echo "Debian git did not extract to $dest/root" >&2
  exit 1
fi

libdir="$dest/libs"
rm -rf "$libdir"
fill_libraries "$exec_path/git-remote-http" "$libdir"

# The loader path stays inside git, so the rest of the test process keeps its own libraries.
wrap="$dest/bin"
rm -rf "$wrap"
mkdir -p "$wrap"
if [[ -n "$(find "$libdir" -name '*.so*' -print -quit)" ]]; then
  cat > "$wrap/git" << EOF
#!/bin/bash
export LD_LIBRARY_PATH="$libdir\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
export GIT_EXEC_PATH="$exec_path"
exec "$git_bin" "\$@"
EOF
  chmod +x "$wrap/git"
  export PATH="$wrap:${PATH}"
else
  export PATH="$dest/root/usr/bin:${PATH}"
fi
export GIT_EXEC_PATH="$exec_path"
echo "using $(git --version) (GIT_EXEC_PATH=$GIT_EXEC_PATH)"
cd "$root"
npm test
