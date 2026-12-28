#!/bin/sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh build.sh "$work" --fixture
timeout 35s bun board-check.ts "$work"
timeout 35s bun access-check.ts "$work"
