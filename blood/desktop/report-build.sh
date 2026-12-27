#!/bin/sh
# The WebKit runtime and its companion processes run only while reading HTML.
set -eu
cd "$(dirname "$0")"
pkg-config --exists 'webkit2gtk-4.1 >= 2.40' || {
    echo 'Install libwebkit2gtk-4.1-dev (WebKitGTK 2.40 or newer) to build the report reader.' >&2
    exit 1
}
mkdir -p ../../dist
"${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Wno-unused-parameter \
    report.c -o ../../dist/workbench-report $(pkg-config --cflags --libs webkit2gtk-4.1) -ljson-c
