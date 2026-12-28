# Workbench desktop port to Blood

The goal is a Linux desktop that can run the same Workbench board as the installed client with less idle CPU and memory. The web interface, its API and the cloud deployment stay shared. A second implementation of every screen would make each new board feature a separate port.

The experimental Linux build now includes a Blood host, paired services and standalone SQLite server. The local server runs in a single native process. The original interface still uses JavaScript in Blood Browser. General distribution remains gated by the checks below. The [direct frame path](blood-framebuffer.md) is available in an opt-in engine build.

## Milestone 1 · A compiled desktop host

Blood owns the desktop session and browser lifecycle. GTK, GDK, GLib and operating system calls cross a native interface. The first package kept the pinned Blood Browser, the JavaScript bridge and the compiled Bun gateway and helper. Users should need neither a Python runtime nor a separately installed compiler. Development tests can still use Python.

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

The [Blood entry point](../blood/browser/host/main.blood) now builds the GTK hierarchy, manages browser and capture state, validates the board frame and routes bridge requests. The compiled host links native C modules for platform APIs, pipe transport, transfers and update verification. Its package contains no Python. That build still embedded Bun in the gateway and helper. The [frame transport experiment](blood-framebuffer.md) documents the separate engine work needed for direct pixel access.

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

## Milestone 2 results

The paired package now starts two Blood executables. The [gateway](../blood/browser/gateway/main.blood) decides which requests can reach the board, monitors pairing and controls local server ownership. The [helper](../blood/browser/helper/main.blood) routes all 15 job types, schedules project refresh and run monitoring, maintains the connection and falls back to HTTP long polling. The [Blood scanner](../blood/usage/main.blood) processes incremental transcript ranges. Substantial C code implements the native bindings and job logic, including libsoup transport, accounting, Git and GitHub queries, project discovery, permissions, trackers and agent supervision.

Build-time generators use the existing route list and model rates. The previous TypeScript gateway supplies a test reference. When this desktop owns the helper, paired operation starts neither Bun nor a local SQLite server. A pre-existing helper keeps running if another desktop owns it. At this milestone the standalone entry point still embedded Bun for demos, unpaired boards and transitions back to local mode. That signed manifest covered six executables. Upgrade from a previous fixed-file package by installing the complete directory side by side.

### Paired service measurements

Three fresh profiles per package connected to a loopback simulation with one empty project and no agent history. Each run settled for two seconds and sampled both processes once a second for ten seconds. These are medians across the runs, using each process's lower median PSS for each run. They exclude the GTK host, browser and simulated board.

| Idle measurement | Previous Bun services | Blood services |
| --- | ---: | ---: |
| Gateway PSS | 16.26 MiB | 1.41 MiB |
| Computer helper PSS | 18.15 MiB | 4.49 MiB |
| Combined PSS, median of paired sums | 34.44 MiB | 5.86 MiB |
| Combined CPU time in ten seconds, range | 10–20 ms | 0 ticks recorded |

The CPU counters resolve only 10 ms. These samples cannot establish a lasting CPU benefit. Reproduce the service comparison with `bun blood/browser/helper/benchmark.ts /path/to/previous /path/to/current`. For key-to-screen timing and CPU during edits see the separate [frame delivery measurements](blood-framebuffer.md).

### Compatibility evidence and limits

The packaged gateway passed the original HTTP and WebSocket contract plus native tests for profile identity, generated routes, large binary transfers, server ownership and pairing changes. Disposable profiles exercised the real gateway and helper together, including Unicode, reconnects, HTTP fallback, unpairing, repository queries, landing detection and incremental cost totals compared with the TypeScript reader. Mock programs exercised command decisions, tracker filters, typed messages, run adoption, stopping and acknowledgements. The GTK suite exercised both browser builds with a simulated paired board.

These runs leave real provider credentials, live agents, a long Wayland session and the user's full usage history untested. External commands depend on local tools and permissions. Explicit project logos must resolve under the project directory. A fallback transcript reader skips individual lines over 64 MiB if the fast scanner rejects a file. The patch for direct frames is optional and PNG stays enabled by default.

## Milestone 3 results

Milestone 3 shipped a compiled [Blood server](../blood/browser/server/main.blood) for the disposable demo and unpaired local boards. It owns the listener, live connections, maintenance schedule and database handles. The [storage module](../blood/browser/server/storage.blood) selects and steps statements, drains writes that return rows and controls schema upgrades. C bindings implement libsoup, GLib, SQLite and the private channels between processes. The gateway still reuses an existing server when possible. A paired desktop runs neither the standalone server nor its worker.

That build removed the embedded Bun server. To preserve the board's behavior without duplicating every rule, a private Node 24 worker ran the existing shared routes, access checks, schema definitions and jobs. The build bundles these and the web assets from the checkout. The worker sends synchronous, parameterized database operations to Blood over an inherited socket. This adds a process and a round trip per query. It also leaves much of the application in TypeScript. The desktop build does not change the web server, cloud worker, board schema or Tauri app.

### SQLite compatibility and recovery

The native server selects one absolute database path and refuses an existing pairing marker or unrecognized database. On an existing board a schema change under a writer lock triggers a backup from a second connection. This captures the last committed rows, including WAL changes. The server verifies the copy before committing. If the upgrade or backup fails, it rolls back. The [recovery instructions](../blood/browser/README.md#local-upgrades-and-recovery) cover using the prior executable with a separate restored database.

Seven existing suites ran 96 tests through the native SQL adapter. The fixtures included a board created with the original driver and an older schema, an interrupted transaction, a failed migration, a failed recovery copy, binary attachments and a backup reopened with the original driver. Packaged tests exercised a concurrent writer, WebSocket notifications, restart, streaming exports, mobile access and revocation, and a simulated sync handover. All 80 web assets matched the existing UI files. The expanded signed update manifest covers all seven executables, the board bundle, Node license and desktop resources. A disposable key verified a complete test manifest. Local development packages use manual updates.

### Standalone service measurements

The [Linux benchmark](../blood/browser/server/benchmark.py) alternated the previous embedded Bun server and the new package, using three fresh two-item demos per package. The figures below are medians across runs. Memory includes the service process and its children. Each run waited one second after the first successful ping and sampled proportional set size (PSS) six times at half-second intervals. Each read used the same loopback HTTP connection and included decoding one item in Python.

| Measurement | Previous standalone | Blood server and Node worker |
| --- | ---: | ---: |
| Launch to first ping | 54 ms | 158 ms |
| Idle PSS | 48.5 MiB | 64.4 MiB |
| Idle CPU time in three seconds, range | 0–10 ms | 0 ms recorded |
| CPU time for 100 reads | 20 ms | 120 ms |
| Median item read | 0.22 ms | 0.82 ms |
| 90th percentile item read | 0.27 ms | 1.26 ms |

The milestone 3 standalone path costs about 16 MiB more at idle and uses more CPU during reads. Idle sampling has only 10 ms resolution. These measurements exclude the renderer, paired services and real board history. They cannot establish a change in key-to-screen latency or long-session idle cost. Reproduce with `python3 blood/browser/server/benchmark.py /path/to/previous /path/to/current`.

Both PNG and direct RGBA desktop tests saved a local answer, received paired updates and returned to a separate local database after unpairing. The standalone listener limits uploads to 32 MiB per request and 40 MiB in aggregate. The desktop remains experimental. Disposable X11 tests and a temporary signing key do not establish production upgrade safety, accessibility coverage, sustained Wayland performance or compatibility with every board size.

## Native standalone server

The [Blood event loop](../blood/browser/server/main.blood) now dispatches requests in process. Blood coordinates access, migration, live connections, backups, trackers and agent maintenance. The native C code implements much of the domain logic, including SQL queries, body validation, member filtering, vault operations and report generation. Handlers use the same SQLite connection. The socket adapter remains in the test harness so shared database suites still exercise the Blood driver.

The desktop build extracts schema definitions, access tables, templates and the existing web assets with Bun. The packaged server has no Node, Bun, application worker bundle or query transport process. The web interface continues to use JavaScript in the browser. The paired desktop still uses the gateway and computer helper. It bypasses this server entirely. The unsigned stock package shrank from 150.2 to 29.9 MiB. The changed release manifest requires installing a complete directory alongside the previous build.

### Compatibility

The native routes are a separate implementation of the board rules. The desktop tests exercise disposable databases, loopback peers and simulated providers. They cover device admission and revocation, member visibility, local edits, backup recovery, live updates and a simulated pairing transition. Both PNG and RGBA builds passed the desktop scenarios. A second check compared HTTP status and top-level fields on 24 demo reads. Matching fields alone cannot establish equal behavior for every value, write or error case.

### Standalone feature parity

The desktop now implements the shared agent controls, command approvals, queued input, handoffs, spending caps and project autopilot. The [queue](../blood/browser/server/items.blood) uses project-specific term weights and the same grouping thresholds as the shared implementation. Differential fixtures compare its output, nested checks and deadline decisions with shared code on disposable boards. [MCP](../blood/browser/server/mcp.blood) uses schemas generated from the shared server, including 26 ordinary tools, the run-only permission tool, 16 legacy aliases, resources, prompts and subscriptions. All 19 shared MCP tests run against the native transport.

The standalone server reads GitHub Actions and pull requests off the listener thread. A cache combines concurrent reads, and each pending request goes back through access checks. The share process holds the loopback port and checks an expiring grant for one report version. A restart can reuse the same link. A private lock prevents serving the report while the board is offline. The shared cloud API accepts a one-time key to re-encrypt an initial upload's data source credentials.

Provider checks used disposable repositories, synthetic credentials, mock agents and a fake tunnel. They do not establish end-to-end operation with production accounts. See [runtime requirements](../blood/browser/README.md#which-services-run) for optional tools and local permissions. Native summaries and uncommon text normalization can differ from the shared implementation. The measurements below describe the initial worker removal before this feature expansion.

### Server benchmark after removing the worker

Run `python3 blood/browser/server/benchmark.py dist/workbench-blood-m3-linux-x64 dist/workbench-blood-linux-x64` from the repository. Repeat with `--extra 600`. Each size uses three fresh demo profiles per package in alternating order. The larger profile adds identical synthetic items with 275-character bodies after the first ping. Launch timing therefore always measures a fresh two-item demo. The benchmark checks the returned data and includes loopback HTTP and Python JSON decoding in latency. CPU and proportional memory include the standalone service and its children. The desktop host, browser, paired services and cloud are outside this measurement.

| Median across three runs | Two items, worker | Two items, native | 602 items, worker | 602 items, native |
| --- | ---: | ---: | ---: | ---: |
| Idle PSS | 63.75 MiB | 3.78 MiB | 63.77 MiB | 3.83 MiB |
| CPU time for 100 single reads | 130 ms | 40 ms | 160 ms | 50 ms |
| Median single read | 1.14 ms | 0.60 ms | 1.70 ms | 0.63 ms |
| 90th percentile single read | 2.15 ms | 0.79 ms | 4.34 ms | 1.03 ms |
| Median full list read | 1.12 ms | 0.77 ms | 38.62 ms | 21.72 ms |
| CPU time for ten full lists | 10 ms | <10 ms | 330 ms | 160 ms |
| PSS after ten full lists | 65.07 MiB | 3.73 MiB | 71.94 MiB | 8.07 MiB |

In the two-item runs, first ping improved from 197 to 16 ms. The three-second idle samples recorded 0–10 ms of CPU with the worker and zero ticks with the native server. The 10 ms counter resolution limits what these samples can show about idle CPU. The demo omits background jobs. These are service measurements on synthetic boards, so the results do not predict frame latency or total desktop memory on a live board.
