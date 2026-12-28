#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=${1:?Pass the absolute package directory}
case "$out" in /*) ;; *) echo "Use an absolute package directory." >&2; exit 1 ;; esac
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp ./*.blood session.c storage.c storage.h http.c http.h image.c image.h "$stage/"
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/native-cc"
(
    cd "$stage"
    if [ "${2:-}" = --test ]; then
        blood test --release
    else
        blood build --release -o "$stage/local-server"
    fi
)
if [ "${2:-}" = --test ]; then exit 0; fi

# Only the shared feature modules use this runtime. Include it with its
# notices so desktop launches do not depend on PATH or an installed Node.
node=${WB_BOARD_NODE:-$(command -v node)}
license=${WB_BOARD_NODE_LICENSE:-$(dirname "$(realpath "$node")")/../LICENSE}
if [ ! -r "$license" ] || [ "$("$node" -p 'process.versions.node.split(".")[0]')" != 24 ]; then
    echo "Use a Node 24 Linux distribution. Set WB_BOARD_NODE and WB_BOARD_NODE_LICENSE for custom paths." >&2
    exit 1
fi
bun bundle.ts "$stage/board.cjs"
"$node" --check "$stage/board.cjs"
install -m755 "$stage/local-server" "$out/local-server.new"
install -m755 "$node" "$out/board-js.new"
install -m644 "$license" "$out/NODE-LICENSE.new"
install -m644 "$stage/board.cjs" "$out/board.cjs.new"
for name in board-js NODE-LICENSE board.cjs local-server; do mv "$out/$name.new" "$out/$name"; done
