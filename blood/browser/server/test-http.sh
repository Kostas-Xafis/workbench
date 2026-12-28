#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
"${CC:-cc}" -std=gnu17 -Wall -Wextra -Werror -Wno-unused-parameter \
    test_http.c http.c $(pkg-config --cflags --libs libsoup-3.0 json-c) -o "$tmp/listener"
G_DEBUG=fatal-criticals WB_TEST_HTTP="$tmp/listener" bun test ./http.test.ts
"${CC:-cc}" -std=gnu17 -Wall -Wextra -Werror -Wno-unused-parameter \
    -ffunction-sections -Wl,--gc-sections -I../helper test_icons.c \
    $(pkg-config --cflags --libs libsoup-3.0 json-c sqlite3) -o "$tmp/icons"
G_DEBUG=fatal-criticals "$tmp/icons"
