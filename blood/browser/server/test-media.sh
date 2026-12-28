#!/bin/sh
set -eu
dist=$(cd "${1:?Pass the packaged desktop directory}" && pwd)
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Drive the actual image entrypoint with no JavaScript engine available.
convert_image() { env -i HOME="$tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 "$dist/local-server" --image "$1" "$2" 85; }
convert_image 64 48 < ../../../src-tauri/icons/128x128.png > "$tmp/large"
convert_image 32 24 < "$tmp/large" > "$tmp/small"
if convert_image 2001 10 < "$tmp/small"; then exit 1; fi
if printf '<svg/>' | convert_image 12 12; then exit 1; fi
python3 -B - "$tmp" <<'PY'
import ctypes, sys
from pathlib import Path
webp = ctypes.CDLL('libwebp.so.7')
for name, width, height in [('large',64,48), ('small',32,24)]:
    data = (Path(sys.argv[1]) / name).read_bytes()
    w, h = ctypes.c_int(), ctypes.c_int()
    assert webp.WebPGetInfo(data, len(data), ctypes.byref(w), ctypes.byref(h))
    assert (w.value,h.value) == (width,height)
print("Verified native WebP conversion and output dimensions.")
PY
