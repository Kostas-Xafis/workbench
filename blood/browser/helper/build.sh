#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=${1:?Pass the package output directory}
case "$out" in /*) ;; *) echo "Use an absolute package directory." >&2; exit 1 ;; esac
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp ./*.blood ./*.c ./*.h ./*.inc "$stage"
bun tables.ts "$stage"
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/../host/gtk-cc"
(
    cd "$stage"
    if [ "${2:-}" = --test ]; then
        blood test --release
        blood check
        blood lint
    else
        blood build --release -o "$stage/helper"
        install -m755 "$stage/helper" "$out/helper.new"
        mv "$out/helper.new" "$out/helper"
    fi
)
if [ "${2:-}" != --test ]; then
    cd ../../usage
    BLOOD_CC="$DESKTOP_CC" blood build --release -o "$stage/usage-scan"
    install -m755 "$stage/usage-scan" "$out/usage-scan.new"
    mv "$out/usage-scan.new" "$out/usage-scan"
fi
