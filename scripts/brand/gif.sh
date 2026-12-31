#!/usr/bin/env bash
# Turns the frames from capture.mjs (ONLY=demo) into docs/assets/demo.gif. See scripts/brand/README.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
frames="${BRAND_TMP:-$root/.brt/brand}/demo-frames"
out="${BRAND_OUT:-$root/docs/assets}/demo.gif"
fps=12
width=960
fade=0.6

count=$(find "$frames" -name 'f*.png' | wc -l)
if [ "$count" -lt 30 ]; then
  echo "Found $count frames in $frames. Run capture.mjs with ONLY=demo first." >&2
  exit 1
fi
duration=$(awk -v n="$count" -v f="$fps" 'BEGIN { printf "%.3f", n / f }')
offset=$(awk -v d="$duration" -v x="$fade" 'BEGIN { printf "%.3f", d - x }')
palette="$(dirname "$frames")/demo-palette.png"

# The last moment fades into the first frame, so the loop does not jump.
loop="[0:v]fps=$fps,settb=AVTB,split[main][head];
[head]trim=end_frame=1,loop=loop=$((fps)):size=1,setpts=N/$fps/TB[first];
[main][first]xfade=transition=fade:duration=$fade:offset=$offset,scale=$width:-1:flags=lanczos"

# One palette for the whole clip; Bayer dithering stays still from frame to frame on the dark background.
ffmpeg -v error -y -framerate "$fps" -i "$frames/f%04d.png" -filter_complex "$loop,palettegen=max_colors=128:stats_mode=full" -frames:v 1 -update 1 "$palette"
ffmpeg -v error -y -framerate "$fps" -i "$frames/f%04d.png" -i "$palette" \
  -filter_complex "$loop[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" -loop 0 "$out"

echo "$out: $count frames, $(stat -c %s "$out") bytes"
