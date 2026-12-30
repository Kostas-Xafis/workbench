#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp fixtures/*.blood storage.c storage.h storage.blood test_storage.c "$stage"
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/native-cc"
(cd "$stage" && blood check && blood lint && blood build --release -o "$1")
