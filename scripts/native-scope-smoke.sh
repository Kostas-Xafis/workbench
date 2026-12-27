#!/bin/sh
# A private GTK window and a disposable preferences file. No board or server.
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
"${BLOOD_CC:-clang}" -std=c23 $(pkg-config --cflags gtk+-3.0) scripts/native-scope-smoke.c \
    -o "$tmp/scope-test" $(pkg-config --libs gtk+-3.0) -lcrypto -ljson-c
HOME="$tmp" G_DEBUG=fatal-criticals xvfb-run -a "$tmp/scope-test" "$tmp/prefs" >"$tmp/log"
tail -1 "$tmp/log"
