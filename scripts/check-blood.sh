#!/bin/sh
# Optional Linux checks. Neither the regular Bun server nor the signed release depends on Blood.
set -eu
cd "$(dirname "$0")/.."
(
	cd blood/usage
	blood lint
	blood test --release
)
(
	cd blood/desktop
	export DESKTOP_CC="${BLOOD_CC:-clang}"
	export BLOOD_CC="$PWD/gtk-cc"
	blood lint
	blood test --release
)
bun run build:usage
bun run build:native
WB_USAGE_HELPER="$PWD/dist/usage-scan" bun test test/usage-helper.test.ts test/native-board.test.ts test/native-session.test.ts test/native-open.test.ts
