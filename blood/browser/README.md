# Workbench in Blood Browser

This experimental Linux desktop runs the existing Workbench page in [Blood Browser](https://bloodbrowser.context.dev/). It runs independently of Tauri, WebKit and the native GTK client. The compiled Blood host creates the GTK 3 window, drives the event loop, decides which document may access the desktop and controls frame capture over a private Chrome DevTools Protocol pipe. Its C bindings implement GTK callbacks, I/O, desktop services, file transfers and release verification. Blood also runs the desktop gateway, the paired computer helper and the standalone SQLite server. The web interface and JavaScript bridge are unchanged.

## Start the desktop

Use Linux x86-64 with AVX2, a graphical session, D-Bus, GTK 3, libsoup 3, json-c, OpenSSL 3, SQLite 3.38 or newer with JSON support, bubblewrap and socat. On Ubuntu install `libgtk-3-0t64 libsoup-3.0-0 libjson-c5 libssl3t64 libsqlite3-0 bubblewrap socat`. GTK supplies GdkPixbuf. Install libwebp7 for optional image compression and libqrencode4 for local QR codes. For a tray menu also install `libayatana-appindicator3-1` and enable AppIndicator support on your desktop. Bubblewrap must be able to create a private user and network namespace. The app stops if isolation fails.

For a source build, put Blood 0.0.28, Bun, Clang, pkg-config, curl and GNU coreutils on PATH. The Ubuntu development packages are `libgtk-3-dev libsoup-3.0-dev libjson-c-dev libssl-dev libsqlite3-dev`. Set `BLOOD_CC=clang-21` if needed.

```sh
bun run build:browser
bun run desktop:browser        # disposable two-item demo
bun run desktop:browser:live   # real paired or local board
```

The build verifies the pinned Blood Browser 0.1.12 npm archive and executable, then packages the host, gateway, helper, usage scanner and standalone server. For a standalone copy, take the entire `dist/workbench-blood-linux-x64` directory. Run `./workbench-browser` for the demo or `./workbench-browser --live` inside it. The package needs no separate Node, Bun, Blood compiler or Python runtime. Set `WB_BROWSER_DIST` to an absolute output directory to build and test another copy. The `desktop:browser` scripts always open the default build.

**Edits in live mode go directly to your board.** When this computer is paired, the app reads the existing connection beside the database and connects to the cloud board. It leaves the installed desktop and pairing in place. If pairing changes, the window restarts after confirming the change. A broken connection file stops startup. With no pairing file the app uses a local board, starting a server and creating the database if necessary.

The database comes from `WB_APP_DB`, then `WB_DB`, then an existing `~/Projects/workbench/workbench.db`, otherwise the workbench database in the XDG data directory. The local port defaults to 4321 (`WB_PORT`). A running server or computer helper stays up when this app quits. If the desktop starts its own local server, the tray can enable phone access on the local network. This exposes the board to that network.

Use `./workbench-browser --port 4321` to edit a trusted running local board in a temporary window. Its edits persist on the server. An explicit port or a live-mode `WB_APP_URL` override accepts only a local address and refuses cloud handoffs. The demo discards its server, board and profile on exit.

## Which services run

The gateway owns the private socket, decides which page requests to forward and monitors the board connection. For paired boards it uses the computer helper already on the configured port, or starts the packaged Blood helper. Both services run without Bun. Native libraries handle HTTP, WebSockets, job execution, file access and local command approvals. The helper uses Git and GNU coreutils for repository jobs, the GitHub CLI for GitHub queries and Zenity for interactive command approval. Without Zenity, use `wb helper allow`. Configured agent and tracker commands still require their own tools.

The demo and an unpaired local board use `local-server`. Blood runs the event loop, selects handlers, applies access decisions and schedules maintenance. C implements substantial board logic as well as native bindings to SQLite, libsoup, GLib and json-c. The build uses Bun to extract schema definitions, templates and assets from the shared source. The packaged server runs in one process without a JavaScript worker. The existing page still uses JavaScript in Blood Browser. Paired mode skips the standalone server.

**Standalone compatibility is experimental.** Use the demo first. The native implementation handles local editing, attachments, reports, trackers, backup and recovery, device access and live updates. Queue grouping uses the project's own vocabulary and rulings. The Agents view refreshes landing evidence in the background. GitHub Actions and pull request status require a GitHub remote and an authenticated GitHub CLI. A paired desktop still uses the shared board. Use `./workbench-browser --port 4321` to connect to an existing trusted local server.

The local owner can continue a session, send messages while disconnected, move a session to Claude Desktop, select model and effort, and apply spending limits. Desktop handoff needs `xdg-open` and a registered Claude Desktop handler. Owner phone controls require the phone setting. Members cannot launch agents on the owner's computer. Command approvals remain local. Autopilot stores consent beside the database in a private `.autopilot.json` file. Replacing the database or changing a project's folder requires renewed consent.

Local MCP exposes the shared tools, prompts and resources. A running agent can also request a permission decision. For vault access enable agent requests and install Zenity. Each request requires approval on this computer. Private result files expire after 15 minutes or at server shutdown. Brief warnings and summary text can differ from the shared implementation.

Starting a public report link explicitly requires cloudflared. Each active share uses a small separate read-only listener and a tunnel until stopped or expired. Private state lives in a `.shares` directory beside the database. Restarting the local server preserves the URL and pinned version while those processes survive. An offline board refuses report reads. Stopping a link revokes access immediately. When the owner seeds an empty cloud board, the desktop transfers encrypted data source headers using a one-time key and checks that the destination sealed them again. The local source key stays on this computer.

## Local upgrades and recovery

The standalone server refuses to open a paired board or an unrecognized nonempty database. It enables WAL and foreign keys. When the schema changes on an existing board, the server writes a private SQLite copy next to the database with a `.before-upgrade-XXXXXX` suffix. It verifies the copy before committing. A failure rolls back the migration. Keep room for a full copy. These recovery files contain sensitive data and are separate from routine backups and their retention settings.

To roll back an unpaired board, stop all writers first. Preserve the current database together with its `-wal` and `-shm` files if present. Copy the verified pre-upgrade file to a fresh directory under a new database name, with no sidecars. Use the previous package with `WB_APP_DB=/absolute/path/to/recovered.db ./workbench-browser --live` and an unused `WB_PORT`. Verify the restored board before resuming edits. This recovers only the local state at the time of the copy.

## Linux integration

- Run `./workbench-browser --launcher` from a stable location to add a separate live desktop shortcut. `--remove-launcher` removes this shortcut and the login entry. Start on login launches `--live --hidden`.
- A second live launch brings the window forward. Closing hides it when the tray is available. Without a tray it stays visible on launch and closes normally. Ctrl+Q quits. Ctrl+R reloads. Ctrl with plus, minus, zero or the mouse wheel controls zoom.
- The tray shows the inbox count and available updates. Enable notifications in Workbench to receive desktop alerts while the window is in the background. Click an alert to open its target.
- Copy, cut and paste text with Ctrl+C, Ctrl+X and Ctrl+V. Paste or drop images into an open item, or choose files using the desktop picker. Exports and backups stream to Downloads. Files generated in the page or a report have a 6 MiB limit. Supported external links open in their registered application.
- Live preferences, window size and zoom are separate from Tauri, under `$XDG_CONFIG_HOME/workbench-browser` (normally `~/.config/workbench-browser`). To restore the last view quickly, the app saves a private, unencrypted copy of the page's startup records, including task text, up to 8 MiB. The page checks identity, version and age (up to 14 days) and refreshes from the server. Settings → About → Forget it clears this copy. The app also removes it when it detects unpairing or revocation.

## Transport and updates

The renderer runs in a private namespace without access to the user's home, session bus or host network. Its loopback relay reaches one private Unix socket. The gateway authenticates HTTP and live WebSocket traffic with the paired device credential outside the renderer. It forwards board routes and filters headers and redirects. A paired window can read and modify whatever that device is allowed to access. Use only a trusted Workbench server. Report frames cannot call the desktop bridge directly.

Ordinary builds can check Workbench releases and show upgrade instructions. Install this complete directory alongside earlier builds with different manifests. Rebuild and reopen to update. Automatic checks start disabled. Tauri installers cannot upgrade this package. For independently distributed signed builds, set `WB_BROWSER_SIGNING_KEY` to a private Ed25519 PEM file at build time. Keep that key outside the package. Distribute the resulting files and signed `browser.json` together. At runtime, set `WB_BROWSER_UPDATE_FEED` to the release directory's absolute path or HTTPS URL. The desktop asks for confirmation, verifies the release against the bundled public key, stages it separately and restarts.

## Verification and limits

After a build, `bun run test:browser` runs Blood tests, checks and lint on the host and the generated gateway, helper and server packages. It uses the build dependencies plus a C compiler, Xvfb, xauth, xdotool, dbus-run-session, Python 3 and PyGObject with GTK 3. Python only drives the development tests. The tests use temporary boards, a simulated paired connection and isolated desktop sessions. They compare the compiled gateway against the reference contract and exercise the helper over WebSockets and HTTP. Agent tests use mock commands. They cover gateway access, live updates in both directions, desktop services, downloads, release verification and keyboard input. The SQLite tests open older boards, verify rollback and recovery with the original driver, run shared database suites through the Blood adapter and check notifications after external writes.

GTK displays PNG frames by default. A build with the optional patched engine can send read-only RGBA frames directly to GTK. Run `WB_BROWSER_FRAMEBUFFER=1 ./workbench-browser` for a disposable trial. The stock engine falls back to PNG. To save CPU, the desktop stops capturing frames when hidden and repaints on changes when unfocused or after five seconds of inactivity. Focused editors, reports and animations keep continuous capture. Input resumes capture, so the first click after a pause may take an extra frame. The board and notifications keep running in the background. The private renderer uses an 8 MiB allocation threshold on glibc to help release large frame buffers.

The desktop keeps navigation links and icons in place when only the selection changes. It also reuses the previous heading and asks the renderer to collect temporary script objects after every eight main-page history changes, once a frame has been presented. With the patched renderer and direct frames enabled, a changed scene can be captured 12 ms after the previous capture. Unchanged scenes keep the regular polling interval. The stock PNG renderer keeps its original timing.

The two desktop clients can share one local helper. To test the bundled helper when the installed desktop is running its own helper, quit both desktops completely and open this one first. A separately managed helper can continue to serve both.

Assistive tools cannot see a native tree of page controls. Rich input methods, multiple windows and arbitrary third-party web content are limited. The paired page needs a connection to open.
