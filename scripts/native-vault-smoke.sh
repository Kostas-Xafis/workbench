#!/bin/sh
# Real GTK controls, a temporary board and a second implementation of the wire format.
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
"${BLOOD_CC:-clang}" -std=c23 $(pkg-config --cflags gtk+-3.0) scripts/native-vault-smoke.c \
    -o "$tmp/vault-test" $(pkg-config --libs gtk+-3.0) -lcrypto -ljson-c
xvfb-run -a bun scripts/native-vault-smoke.ts "$tmp/vault-test"
