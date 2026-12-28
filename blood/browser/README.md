# Workbench in Blood Browser

This experimental Linux desktop runs the existing Workbench page in [Blood Browser](https://bloodbrowser.context.dev/). It runs independently of Tauri, WebKit and the native GTK client. The compiled Blood host creates the GTK 3 window, drives the event loop, decides which document may access the desktop and controls frame capture over a private Chrome DevTools Protocol pipe. Its C bindings implement GTK callbacks, I/O, desktop services, file transfers and release verification. The existing JavaScript bridge, Bun gateway and computer helper still ship with it.

## Start the desktop

Use Linux x86-64 with AVX2, a graphical session, D-Bus, GTK 3, libsoup 3, json-c, OpenSSL 3, bubblewrap and socat. On Ubuntu install `libgtk-3-0t64 libsoup-3.0-0 libjson-c5 libssl3t64 bubblewrap socat`. For a tray menu also install `libayatana-appindicator3-1` and enable AppIndicator support on your desktop. Bubblewrap must be able to create a private user and network namespace. The app stops if isolation fails.

For a source build, put Blood 0.0.24, Bun, Clang, pkg-config, curl and GNU coreutils on PATH. The Ubuntu development packages are `libgtk-3-dev libsoup-3.0-dev libjson-c-dev libssl-dev`. Set `BLOOD_CC=clang-21` if needed.

```sh
bun run build:browser
bun run desktop:browser        # disposable two-item demo
bun run desktop:browser:live   # real paired or local board
```

The build verifies the pinned Blood Browser 0.1.12 npm archive and executable, then packages the Bun gateway, server and page. For a standalone copy, take the entire `dist/workbench-blood-linux-x64` directory. Run `./workbench-browser` for the demo or `./workbench-browser --live` inside it. The package needs no separate Bun, Blood compiler or Python runtime. Set `WB_BROWSER_DIST` to an absolute output directory to build and test another copy. The `desktop:browser` scripts always open the default build.

**Edits in live mode go directly to your board.** When this computer is paired, the app reads the existing connection beside the database and connects to the cloud board. It leaves the installed desktop and pairing in place. If pairing changes, the window restarts after confirming the change. A broken connection file stops startup. With no pairing file the app uses a local board, starting a server and creating the database if necessary.

The database comes from `WB_APP_DB`, then `WB_DB`, then an existing `~/Projects/workbench/workbench.db`, otherwise the workbench database in the XDG data directory. The local port defaults to 4321 (`WB_PORT`). A running server or computer helper stays up when this app quits. If the desktop starts its own local server, the tray can enable phone access on the local network. This exposes the board to that network.

Use `./workbench-browser --port 4321` to edit a trusted running local board in a temporary window. Its edits persist on the server. An explicit port or a live-mode `WB_APP_URL` override accepts only a local address and refuses cloud handoffs. The demo discards its server, board and profile on exit.

## Linux integration

- Run `./workbench-browser --launcher` from a stable location to add a separate live desktop shortcut. `--remove-launcher` removes this shortcut and the login entry. Start on login launches `--live --hidden`.
- A second live launch brings the window forward. Closing hides it when the tray is available. Without a tray it stays visible on launch and closes normally. Ctrl+Q quits. Ctrl+R reloads. Ctrl with plus, minus, zero or the mouse wheel controls zoom.
- The tray shows the inbox count and available updates. Enable notifications in Workbench to receive desktop alerts while the window is in the background. Click an alert to open its target.
- Copy, cut and paste text with Ctrl+C, Ctrl+X and Ctrl+V. Paste or drop images into an open item, or choose files using the desktop picker. Exports and backups stream to Downloads. Files generated in the page or a report have a 6 MiB limit. Supported external links open in their registered application.
- Live preferences, window size and zoom are separate from Tauri, under `$XDG_CONFIG_HOME/workbench-browser` (normally `~/.config/workbench-browser`). To restore the last view quickly, the app saves a private, unencrypted copy of the page's startup records, including task text, up to 8 MiB. The page checks identity, version and age (up to 14 days) and refreshes from the server. Settings → About → Forget it clears this copy. The app also removes it when it detects unpairing or revocation.

## Transport and updates

The renderer runs in a private namespace without access to the user's home, session bus or host network. Its loopback relay reaches one private Unix socket. The gateway authenticates HTTP and live WebSocket traffic with the paired device credential outside the renderer. It forwards board routes and filters headers and redirects. A paired window can read and modify whatever that device is allowed to access. Use only a trusted Workbench server. Report frames cannot call the desktop bridge directly.

Ordinary builds can check Workbench releases and show upgrade instructions. Rebuild and reopen to update. Automatic checks start disabled. Tauri installers cannot upgrade this package. For independently distributed signed builds, set `WB_BROWSER_SIGNING_KEY` to a private Ed25519 PEM file at build time. Keep that key outside the package. Distribute the resulting files and signed `browser.json` together. At runtime, set `WB_BROWSER_UPDATE_FEED` to the release directory's absolute path or HTTPS URL. The desktop asks for confirmation, verifies the release against the bundled public key, stages it separately and restarts.

## Verification and limits

After a build, `bun run test:browser` uses the build dependencies plus a C compiler, Xvfb, xauth, xdotool, dbus-run-session, Python 3 and PyGObject with GTK 3. Python only drives the development tests. The tests use temporary boards, a simulated paired connection and isolated desktop sessions. They cover gateway access, live updates in both directions, desktop services, downloads, release verification and keyboard input.

GTK displays a stream of PNG frames. To save CPU, the desktop stops capturing frames when hidden and repaints on changes when unfocused or after five seconds of inactivity. Focused editors, reports and animations keep continuous capture. Input resumes capture, so the first click after a pause may take an extra frame. The board and notifications keep running in the background. The private renderer uses an 8 MiB allocation threshold on glibc to help release large frame buffers.

The two desktop clients can share one local helper. To use the bundled usage reader when the installed desktop is running its own helper, quit both desktops completely and open this one first.

Assistive tools cannot see a native tree of page controls. Rich input methods, multiple windows and arbitrary third-party web content are limited. The paired page needs a connection to open.
