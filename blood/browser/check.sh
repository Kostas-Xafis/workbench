#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
bun test test/browser-gateway.test.ts
/usr/bin/python3 -B blood/browser/test_desktop.py
/usr/bin/python3 -B blood/browser/test_updates.py
/usr/bin/python3 -B blood/browser/test_transfers.py
# Never send test input to a user's desktop or a user's own session bus.
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$home" \
    GDK_BACKEND=x11 GDK_SCALE=1 NO_AT_BRIDGE=1 GIO_USE_VFS=local WB_BROWSER_TEST_DISPLAY=1 \
    xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- /usr/bin/python3 -B blood/browser/smoke.py
