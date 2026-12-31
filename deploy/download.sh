#!/bin/sh
# Downloads one pinned file for the runner image, and checks its sha256.
#   download.sh <sha256> <file> <url> [another address of the same file ...]
# A server that does not answer is asked again, and then the next address is tried. A file with another checksum is
# never kept. Only sh, curl and sha256sum are used.
set -eu
sum="$1"
file="$2"
shift 2
hosts=""
round=1
while [ "$round" -le 3 ]; do
  for url in "$@"; do
    host="${url#*://}"
    host="${host%%/*}"
    case " $hosts " in *" $host "*) ;; *) hosts="${hosts:+$hosts }$host" ;; esac
    if curl -fsSL --connect-timeout 15 --speed-limit 1000 --speed-time 60 -o "$file.part" "$url"; then
      if echo "$sum  $file.part" | sha256sum -c - >/dev/null 2>&1; then
        mv "$file.part" "$file"
        echo "downloaded $file from $host"
        exit 0
      fi
      echo "the file from $host has another checksum than the pinned one, so it is not used" >&2
    else
      echo "$host did not give the file (try $round of 3)" >&2
    fi
    rm -f "$file.part"
  done
  [ "$round" -eq 3 ] || sleep "$((round * ${DOWNLOAD_PAUSE:-5}))"
  round=$((round + 1))
done
echo "DOWNLOAD FAILED: $file, from: $hosts. Check that this machine reaches these hosts, then build again: a server is often back after some minutes." >&2
exit 1
