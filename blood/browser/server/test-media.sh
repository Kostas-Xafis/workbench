#!/bin/sh
set -eu
dist=$(cd "${1:?Pass the packaged desktop directory}" && pwd)
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ln -s "$dist/local-server" "$tmp/local-server"
bun build --target=node --format=cjs --minify media-check.ts --outfile "$tmp/test.cjs" >/dev/null
env -i HOME="$tmp" PATH="$PATH" LANG=C.UTF-8 timeout 30 "$dist/board-js" --memory-reducer-favors-memory --no-node-snapshot --max-semi-space-size=1 --optimize-for-size --expose-gc "$tmp/test.cjs" ../../../src-tauri/icons/128x128.png
