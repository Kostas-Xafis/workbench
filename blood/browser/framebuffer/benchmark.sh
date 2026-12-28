#!/bin/sh
set -eu
[ "$#" = 2 ] || { echo "Usage: $0 PACKAGE-DIRECTORY NEW-SAMPLES.csv" >&2; exit 2; }
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$home" \
    GDK_BACKEND=x11 GDK_SCALE=1 NO_AT_BRIDGE=1 GIO_USE_VFS=local WB_BROWSER_TEST_DISPLAY=1 \
    GSETTINGS_BACKEND=memory WB_BROWSER_DIST="$(realpath "$1")" \
    xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- \
    /usr/bin/python3 -B "$(dirname "$0")/benchmark.py" "$2"
