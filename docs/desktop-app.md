# Workbench desktop

The Linux desktop runs the shared board UI in Blood Browser. Blood runs the GTK host, connection gateway, computer helper, usage scanner and local SQLite server. C bindings provide desktop services and implement parts of the server. JavaScript runs the UI. The desktop runs without a Bun installation.

## Install or upgrade

Use Linux x86-64 with AVX2 and a graphical session. The renderer needs bubblewrap with user and network namespaces enabled. See [runtime dependencies and limitations](../blood/browser/README.md) before installing. Choose one download from [Releases](https://github.com/Kostas-Xafis/workbench/releases).

- **Debian package** — On Ubuntu 24.04 or a compatible system, run `sudo apt install ./Workbench_<version>_amd64.deb` with the downloaded filename. Open Workbench from the application menu or run `workbench-app`. The package manager owns the system files. Install each new package with the same command.
- **Portable archive** — Extract `workbench-blood_<version>_linux_x86_64.tar.gz` into a fresh directory. Keep the files together. Run `./workbench-blood-linux-x64/workbench-browser --live` for the real board or omit `--live` for a disposable demo. Run the same executable with `--launcher` for a menu shortcut.

**Moving from 0.8.7 or earlier** requires one manual installation. Disable the previous app's login entry, quit it from the tray, and keep your database, backups and pairing files in place. The Debian package upgrades the existing `workbench` package. If you previously ran a single portable executable, switch your shortcut to the extracted folder. The new profile under `~/.config/workbench-browser` has its own zoom, notification and login settings. Enable start on login again if needed. The standalone web server is available separately.

## Working with a board

Live mode looks for `WB_APP_DB`, then `WB_DB`, then an existing `~/Projects/workbench/workbench.db`, then the database under the XDG data directory. It uses the cloud connection beside the database when paired. Otherwise it attaches to a matching local board on port 4321 or starts its own. Edits in live mode are real. Back up your board before upgrading. See [local recovery instructions](../blood/browser/README.md#local-upgrades-and-recovery).

The tray controls start on login and phone access for a server the app owns. Closing hides the window if a tray is available. Ctrl+Q quits. An independently running board service keeps running.

## Updates

Open Settings → About to check for releases. Automatic checks start disabled. Signed portable releases verify each update against the installed public key and ask before installing. Updates stage a separate copy under the user data directory and switch shortcuts. Use the updated shortcut on subsequent launches. Debian and source builds show manual instructions. A separately managed server needs its own update.

## Development

Run `bun run app:dev` for an isolated demo or `bun run app:build` followed by `bun run desktop:browser:live` to open your board. See [build requirements](../blood/browser/README.md) and [release instructions](development.md#releases).
