#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=${1:?Pass the absolute package directory}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh fixtures/build.sh "$work/host"
# The test harness calls node by name. Exercise the exact packaged engine.
ln -s "$out/board-js" "$work/runtime"
cat > "$work/node" <<'EOF'
#!/bin/sh
exec "$(dirname "$0")/runtime" --memory-reducer-favors-memory --no-node-snapshot --max-semi-space-size=1 --optimize-for-size --expose-gc "$@"
EOF
chmod +x "$work/node"
timeout 35s bun worker-check.ts "$work" "$out"
