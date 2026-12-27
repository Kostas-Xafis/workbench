#!/bin/sh
set -eu
cd "$(dirname "$0")"
pkg-config --exists gtk+-3.0 || { echo "Install the GTK 3 development files first" >&2; exit 1; }
mkdir -p ../../dist
export DESKTOP_CC="${BLOOD_CC:-clang}"
export BLOOD_CC="$PWD/gtk-cc"
sh report-build.sh
blood build --release -o ../../dist/workbench-native
