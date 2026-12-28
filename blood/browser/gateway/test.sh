#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
export WB_BROWSER_DIST="${1:?Pass the package output directory}"
sh blood/browser/gateway/build.sh "$WB_BROWSER_DIST" --test
WB_TEST_COMPILED_GATEWAY=1 bun test --preload "$PWD/blood/browser/gateway/adapter.ts" ./test/browser-gateway.test.ts ./blood/browser/gateway/gateway.test.ts
