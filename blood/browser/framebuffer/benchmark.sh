#!/bin/sh
set -eu
[ "$#" = 2 ] || { echo "Usage: $0 PACKAGE-DIRECTORY NEW-SAMPLES.csv|--scroll" >&2; exit 2; }
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
if [ "$2" = "--scroll" ]; then
    cp -a "$(realpath "$1")" "$home/app"
    # Keep the real reader, wheel routing and surrounding board. Substitute
    # known rows so a screen sample identifies the exact scroll position.
    cat >> "$home/app/bridge.js" <<'JS'
window.addEventListener("load", () => setTimeout(() => {
    document.querySelector(".rd-scroll").innerHTML = Array.from({length:200}, (_, i) =>
        `<div style="background:white;color:#111;box-sizing:border-box;height:100px;border-bottom:1px solid #ccc;padding:0 12px">
            <div style="height:10px;background:black;display:flex;justify-content:flex-end"><span style="width:50%;background:rgb(${i},120,120)"></span></div>
            <h3>Project ${i}</h3> Review the desktop release and check the new version. &nbsp; &nbsp; Open · Yesterday</div>`
    ).join("");
}, 500));
JS
    env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$home" \
        GDK_BACKEND=x11 GDK_SCALE=1 NO_AT_BRIDGE=1 GIO_USE_VFS=local WB_BROWSER_TEST_DISPLAY=1 \
        GSETTINGS_BACKEND=memory WB_BROWSER_FRAMEBUFFER=1 \
        xvfb-run -a -s '-screen 0 2560x1412x24' dbus-run-session -- \
        /usr/bin/python3 -B "$(dirname "$0")/scroll.py" "$home/app/workbench-browser"
    exit
fi
env -i HOME="$home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$home" \
    GDK_BACKEND=x11 GDK_SCALE=1 NO_AT_BRIDGE=1 GIO_USE_VFS=local WB_BROWSER_TEST_DISPLAY=1 \
    GSETTINGS_BACKEND=memory WB_BROWSER_DIST="$(realpath "$1")" \
    xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- \
    /usr/bin/python3 -B "$(dirname "$0")/benchmark.py" "$2"
