#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=${1:?Pass the package output directory}
case "$out" in /*) ;; *) echo "Use an absolute package directory." >&2; exit 1 ;; esac
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp ./*.blood ./*.c ./*.h "$stage"
bun routes.ts "$stage"
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/native-cc"
(
    cd "$stage"
    if [ "${2:-}" = --test ]; then
        blood test --release
        blood check
        blood lint
    else
        blood build --release -o "$stage/gateway"
        install -m755 "$stage/gateway" "$out/gateway.new"
        mv "$out/gateway.new" "$out/gateway"
    fi
)
