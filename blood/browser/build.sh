#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
if [ "$(uname -sm)" != 'Linux x86_64' ] || ! grep -qw avx2 /proc/cpuinfo; then
    echo "The pinned Blood Browser build requires Linux x86-64 with AVX2." >&2
    exit 1
fi
out=${WB_BROWSER_DIST:-"$PWD/dist/workbench-blood-linux-x64"}
mkdir -p "$out"
export WB_BROWSER_DIST="$(cd "$out" && pwd)"
out=$WB_BROWSER_DIST
command -v blood >/dev/null || { echo "Install Blood 0.0.24 and add it to PATH." >&2; exit 1; }
pkg-config --exists gtk+-3.0 json-c libsoup-3.0 openssl || {
    echo 'Install the development files for GTK 3, json-c, libsoup 3 and OpenSSL.' >&2
    exit 1
}
(
    cd blood/browser/host
    export DESKTOP_CC="${BLOOD_CC:-clang}"
    export BLOOD_CC="$PWD/gtk-cc"
    blood build --release -o "$out/workbench-browser.new"
    mv "$out/workbench-browser.new" "$out/workbench-browser"
)
version=0.1.12
package=blood-browser-linux-x64
digest=d524402e482037fadcc42c19e8c83285f8bb3b5443ee7105deafb7d771e08c08
verify() { echo "$digest  $1" | sha256sum --check --status; }
if [ ! -f "$out/blood-browser" ] || ! verify "$out/blood-browser" 2>/dev/null; then
    stage=$(mktemp -d "$out/.download.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    curl -fsS "https://registry.npmjs.org/@context-dot-dev/$package/-/$package-$version.tgz" -o "$stage/browser.tgz"
    echo "f3707bf3d8837464ee5c3a6264f226ac9fb4a3e69de7fb14503b834288a15f3155336edddb318531d1f650f97c2c6c7cb7ee1e60958074cebd1309a076ee1b5d  $stage/browser.tgz" | sha512sum -c -
    tar -xzf "$stage/browser.tgz" -C "$stage" package/bin/blood-browser package/LICENSE package/NOTICES.txt
    verify "$stage/package/bin/blood-browser"
    mv "$stage/package/LICENSE" "$stage/package/NOTICES.txt" "$stage/package/bin/blood-browser" "$out/"
fi
if [ -n "${WB_FRAME_ENGINE:-}" ]; then
    : "${WB_FRAME_ENGINE_SHA256:?Supply the SHA-256 of the custom frame engine}"
    (
        candidate=$(mktemp "$out/.frame-engine.XXXXXX")
        trap 'rm -f "$candidate"' EXIT
        install -m 755 "$WB_FRAME_ENGINE" "$candidate"
        if [ "$(sha256sum < "$candidate" | cut -d' ' -f1)" != "$WB_FRAME_ENGINE_SHA256" ]; then
            echo 'Custom frame engine SHA-256 mismatch.' >&2
            exit 1
        fi
        mv "$candidate" "$out/blood-browser"
    )
fi
sh blood/browser/gateway/build.sh "$out"
sh blood/browser/helper/build.sh "$out"
bun build --compile --minify scripts/browser-local.ts --outfile "$out/local-server.new"
mv "$out/local-server.new" "$out/local-server"
bun scripts/browser-release.ts
