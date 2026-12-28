# Workbench desktop port to Blood

The goal is a Linux desktop that can run the same Workbench board as the installed client with less idle CPU and memory. The web interface, its API and the cloud deployment stay shared. A second implementation of every screen would make each new board feature a separate port.

## Milestone 1 · A compiled desktop host

Blood owns the desktop session and browser lifecycle. GTK, GDK, GLib and operating system calls cross a native interface. The package keeps the pinned Blood Browser, the JavaScript bridge and the compiled Bun gateway and helper. Users should need neither a Python runtime nor a separately installed compiler. Development tests can still use Python.

The compatibility target is the current Linux shim, including its command line, demo and paired modes, single instance, input, transfers, tray, zoom, notifications, profile, pairing transitions and signed updates. The renderer must stay isolated from the device token, host network and home directory. Only the top-level board may call the desktop bridge. The helper must respect existing command approvals. Preserve the old package during testing and run the new build on temporary boards before trying it with a personal profile.

The release check is a clean package running without Python. Exercise both directions of live updates, focus and hidden behavior, restart and cleanup. Compare client process trees separately from the helper. Measure PSS, CPU time and input to visible change. The previous build took about 62 ms to open a project after a pause. A few frames on the first click are acceptable if the desktop stays responsive and idle cost stays low.

## Parallel investigation · Frame delivery

The existing path sends PNG through a private DevTools pipe. Determine whether the pinned engine exposes a supported raw pixel or shared surface interface. Validate plausible alternatives on a disposable workload. A production candidate must preserve renderer isolation, handle dimensions, stride, scale, backpressure and lifetime, and keep a working PNG fallback. Compare CPU, memory, pixel fidelity and input latency before changing the default.

## Milestone 2 · Paired desktop services

Move the desktop gateway behind the same HTTP and WebSocket contract. Compare authentication, reconnects, revocation, report isolation and route restrictions against the existing gateway. Then migrate local jobs by capability, beginning with usage accounting. Agent launch, cancellation, permissions, repository discovery and cost reporting must have matching results before removing Bun from paired mode. Keep test inputs local and redact all device and session data.

## Milestone 3 · Standalone desktop and distribution

Replace the local server only after validating SQLite compatibility, backups and recovery on disposable copies. Preserve the existing web and cloud implementations. Gate general distribution on reproducible builds, signed packages and upgrades, migration and rollback, keyboard and accessibility coverage, and longer Wayland sessions. Measure hardware and platform support separately from the Linux x86-64 AVX2 build.

## Decision criteria

A change is valuable if it removes a runtime dependency, reduces measured resource use or makes a feature more reliable. A rewrite alone does not establish a performance gain. The shared board's large-project Agents query failure affects both clients and must be kept separate from desktop performance results.

## Milestone 1 results

The [Blood entry point](../blood/browser/host/main.blood) now builds the GTK hierarchy, manages browser and capture state, validates the board frame and routes bridge requests. The compiled host links native C modules for platform APIs, pipe transport, transfers and update verification. Its package contains no Python. Bun remains embedded in the gateway and helper. The [frame transport experiment](blood-framebuffer.md) documents the separate engine work needed for direct pixel access.

### Disposable board comparison

Two simultaneous 1280 × 800 Linux desktops used separate temporary demo boards, Xvfb displays and session buses. The builds shared the exact engine and gateway files. The first 20 seconds of measurement covered the focused, settled Inbox. The next 17.4 seconds covered 120 edits at 145 ms intervals with a 2 ms screen polling interval. The memory figures are median proportional set size (PSS), including a proportional share of common pages. The process tree includes the demo server, gateway and renderer.

| Measurement | Previous Python host | Compiled Blood host |
| --- | ---: | ---: |
| Idle host memory | 35.4 MiB | 15.0 MiB |
| Idle process tree memory | 129.4 MiB | 106.9 MiB |
| Active process tree memory | 130.3 MiB | 108.2 MiB |
| Idle CPU, one core | 0.55% | 0.40% |
| Active CPU, one core | 15.45% | 15.22% |
| Median key to visible edit | 19.74 ms | 19.48 ms |
| 90th percentile key to visible edit | 21.94 ms | 22.22 ms |

Both demos saved the exact answer. The idle and typed screenshots matched outside the randomly generated demo item reference. These short trials support a memory reduction and similar typing latency. They do not measure a long Wayland session, the paired helper or a personal board.

### Trying the build

See [build and runtime requirements](../blood/browser/README.md). The compiled package is under `dist/workbench-blood-linux-x64`. A previously built Python package under `dist/workbench-browser-linux-x64` can stay in place for comparison. Both hosts use the same live profile and single-instance identity. Quit the active desktop completely before switching builds. The disposable demo can run alongside either.
