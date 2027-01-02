#!/usr/bin/env bash
set -euo pipefail

# The renderer uses its own network namespace, including a private loopback.
# Probe that operation before building. Some Noble runner images lack a
# Bubblewrap profile. Keep the exception specific to the packaged executable
# on this ephemeral VM, and leave the host's namespace policy in place.
probe() {
    /usr/bin/bwrap --unshare-all --die-with-parent --ro-bind /usr /usr \
        --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
        --dev /dev --proc /proc /usr/bin/grep -q 127.0.0.1 /proc/net/fib_trie
}
if ! probe; then
    [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]
    profile=$(mktemp)
    cat > "$profile" <<'PROFILE'
abi <abi/4.0>,
profile workbench-ci-bwrap /usr/bin/bwrap flags=(unconfined) {
    userns,
}
PROFILE
    sudo apparmor_parser -a "$profile"
    trap 'sudo apparmor_parser -R "$profile"; rm -- "$profile"' EXIT
    probe
fi

bun install --frozen-lockfile
(cd blood/usage && blood test --release && blood check && blood lint)
bun run build:browser
bun run test:browser
