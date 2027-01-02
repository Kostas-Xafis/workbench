#!/bin/sh
# Exercise the extracted artifacts without touching an installed app or board.
set -eu
cd "$(dirname "$0")/../dist/release"
sha256sum -c SHA256SUMS
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
tar -xzf workbench-blood_*.tar.gz -C "$tmp"
dpkg-deb -x Workbench_*.deb "$tmp/deb"
test "$(dpkg-deb -f Workbench_*.deb Package)" = workbench
test "$(dpkg-deb -f Workbench_*.deb Installed-Size)" -gt 0
test -x "$tmp/deb/usr/bin/workbench-app"
test ! -e "$tmp/deb/usr/lib/workbench/publisher.pem"
portable="$tmp/workbench-blood-linux-x64"
if [ -f browser.json ]; then
    cmp browser.json "$portable/browser.json"
    test -s "$portable/publisher.pem"
fi
for name in workbench-browser gateway blood-browser helper usage-scan local-server; do
    test -x "$portable/$name"
    test -x "$tmp/deb/usr/lib/workbench/$name"
    cmp "$portable/$name" "$tmp/deb/usr/lib/workbench/$name"
done
for dir in "$portable" "$tmp/deb/usr/lib/workbench"; do
    HOME="$tmp" XDG_DATA_HOME="$tmp/data" "$dir/workbench-browser" --launcher
    grep -F "$dir/workbench-browser" "$tmp/data/applications/workbench-browser.desktop"
done
