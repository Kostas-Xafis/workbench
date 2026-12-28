#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
out=dist/workbench-browser-linux-x64
if [ "$(uname -sm)" != 'Linux x86_64' ] || ! grep -qw avx2 /proc/cpuinfo; then
    echo "The pinned Blood Browser build requires Linux x86-64 with AVX2." >&2
    exit 1
fi
mkdir -p "$out"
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
bun build --compile --minify scripts/browser-demo.ts --outfile "$out/demo"
install -m 755 blood/browser/shim.py "$out/workbench-browser"
cp blood/browser/README.md "$out/"
