#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=${1:?Pass the absolute package directory}
case "$out" in /*) ;; *) echo "Use an absolute package directory." >&2; exit 1 ;; esac
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp ./*.blood ./*.c ./*.h "$stage/"
cp ../helper/helper.h ../helper/jobs.h ../helper/folders.c ../helper/repository.c ../helper/github.inc ../helper/usage.c "$stage/"
cp ../helper/agents.c ../helper/agents.h ../helper/agents.*.inc "$stage/"
bun ../helper/tables.ts "$stage"
bun items.ts > "$stage/items.inc"
bun assets.ts "$stage/assets.inc"
bun schema.ts "$stage/schema.inc"
bun access.ts > "$stage/access.inc"
bun mcp.ts > "$stage/mcp.inc"
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/native-cc"
(
    cd "$stage"
    case "${2:-}" in
        --test)
            blood test --release
            blood check
            blood lint ;;
        --fixture)
            # Test only. The production server cannot accept synthetic peer addresses.
            sed -i 's/"-std=gnu17"/"-std=gnu17", "-DTEST_BOARD_EVENTS"/' package.blood
            blood build --release -o "$out/local-server" ;;
        "") blood build --release -o "$stage/local-server"
            install -m755 "$stage/local-server" "$out/local-server.new"
            mv "$out/local-server.new" "$out/local-server"
            rm -f "$out/board-js" "$out/board.cjs" "$out/NODE-LICENSE" ;;
        *) exit 2 ;;
    esac
)
