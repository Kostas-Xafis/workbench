#!/bin/sh
# Rebuild only the optional Linux renderer. The official v0.1.12 installer
# bootstraps its own verified compiler in a disposable HOME.
set -eu
[ "$#" = 1 ] || { echo "Usage: $0 /path/to/new/blood-browser" >&2; exit 2; }
[ "$(uname -sm)" = 'Linux x86_64' ] || { echo 'Linux x86-64 required' >&2; exit 2; }
[ ! -e "$1" ] && [ ! -L "$1" ] || { echo "Refusing to overwrite $1" >&2; exit 2; }
mkdir -p "$(dirname "$1")"
out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d "${TMPDIR:-/var/tmp}/workbench-engine.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
export HOME="$scratch/home" TMPDIR="$scratch/tmp" XDG_CACHE_HOME="$scratch/home/.cache"
mkdir -p "$HOME" "$TMPDIR"
git clone --quiet --depth=1 --branch=v0.1.12 https://github.com/context-dot-dev/blood-browser.git upstream
cd upstream
[ "$(git rev-parse HEAD)" = a14972a33970b607dfe22ae0657918fe6bc9c643 ] || exit 1
git apply "$here/renderer.patch"
export WB_FRAME_CC="${BLOOD_CC:-clang}" WB_FRAME_OBJECT="$scratch/send.o"
"$WB_FRAME_CC" -O2 -Wall -fPIC -c "$here/send.c" -o "$WB_FRAME_OBJECT"
export BLOOD_CC="$here/clang-frame"
./install.sh build --prefix "$scratch/result"
cp -n "$scratch/result/bin/blood-browser" "$out"
sha256sum "$out"
