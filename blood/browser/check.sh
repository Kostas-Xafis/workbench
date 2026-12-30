#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
export WB_BROWSER_DIST="${WB_BROWSER_DIST:-$PWD/dist/workbench-blood-linux-x64}"
(
    cd blood/browser/host
    export DESKTOP_CC="${BLOOD_CC:-clang}"
    export BLOOD_CC="$PWD/gtk-cc"
    blood test --release
    blood check
    blood lint
)
bun test test/browser-gateway.test.ts
sh blood/browser/gateway/test.sh "$WB_BROWSER_DIST"
sh blood/browser/helper/build.sh "$WB_BROWSER_DIST" --test
bun test ./blood/browser/helper/helper.test.ts
sh blood/browser/server/build.sh "$WB_BROWSER_DIST" --test
sh blood/browser/server/test-storage.sh
sh blood/browser/server/test-http.sh
sh blood/browser/server/test-media.sh "$WB_BROWSER_DIST"
sh blood/browser/server/test-board.sh "$WB_BROWSER_DIST"
bun test ./blood/browser/server/server.test.ts ./blood/browser/server/vault.test.ts ./blood/browser/server/items.test.ts ./blood/browser/server/activity.test.ts ./blood/browser/server/sources.test.ts ./blood/browser/server/mcp.test.ts
/usr/bin/python3 -B blood/browser/test_bridge.py

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Each harness includes its production module and a small set of test doubles.
compile() {
    "${CC:-cc}" -std=gnu17 -Wall -Wextra -Wno-unused-parameter "$1" -o "$tmp/$2" \
        $(pkg-config --cflags --libs gtk+-3.0 json-c libsoup-3.0 openssl) -ldl -lm
}

# Never send test input to a user's desktop or a user's own session bus.
isolated() {
    home=$(mktemp -d "$tmp/home.XXXXXX")
    env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$home" \
        GDK_BACKEND=x11 GDK_SCALE=1 NO_AT_BRIDGE=1 GIO_USE_VFS=local WB_BROWSER_TEST_DISPLAY=1 \
        WB_BROWSER_DIST="$WB_BROWSER_DIST" WB_BROWSER_SCREENSHOT="${WB_BROWSER_SCREENSHOT:-}" \
        WB_BROWSER_EXPECT_SURFACE="${WB_BROWSER_EXPECT_SURFACE:-}" \
        WB_BROWSER_FRAMEBUFFER="${WB_BROWSER_FRAMEBUFFER:-0}" GSETTINGS_BACKEND=memory \
        xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- "$@"
}

compile blood/browser/host/desktop_test.c desktop-test
compile blood/browser/host/test_transfers.c transfers-test
compile blood/browser/host/test_updates.c updates-test
compile blood/browser/host/test_surface.c surface-test
compile blood/browser/helper/test_agents.c agents-test
compile blood/browser/helper/test_github.c github-test
"$tmp/github-test"
"$tmp/surface-test"
env -i HOME="$tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 "$tmp/agents-test"
env -i HOME="$tmp" PATH="$PATH" LANG=C.UTF-8 XDG_DATA_HOME="$tmp/data" "$tmp/updates-test"
isolated "$tmp/desktop-test"
isolated "$tmp/transfers-test"
isolated /usr/bin/python3 -B blood/browser/smoke.py
