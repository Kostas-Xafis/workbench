# Workbench Native for Linux

The live desktop uses a Blood event loop and search index, GTK 3 widgets implemented in C, and a Bun process for the existing board API. The primary window runs without WebKit. Opening a tool marked ↗ or choosing **Full view** starts the checkout’s Tauri host on demand. This is a separate Linux client with a shared board. Saving an edit affects the same items that appear on the web and on paired devices.

## Run

From a built checkout, run `bun run desktop:native`. For a fresh build, use Blood 0.0.24, Clang 21 with C23 `#embed`, pkg-config, GTK 3 and json-c development files. The Debian and Ubuntu packages are `libgtk-3-dev` and `libjson-c-dev`. For a versioned Clang, set `BLOOD_CC=clang-21`. The full build also needs the [desktop build prerequisites](../../docs/desktop-app.md).

```sh
bun run build:native:full
bun run desktop:native
```

For GTK development, `bun run build:native` rebuilds just `dist/workbench-native`. The on-demand views need the matching `src-tauri/target/release/workbench-app` and its server. The launcher accepts an absolute `WB_NATIVE_HOST` path to another trusted build with native routing support.

The optional `bun run desktop:launcher` command adds **Workbench Native** to the Linux applications menu. The shortcut points into the checkout. Run it again after moving the folder. Pass `--start-on-login` to also start at login, `--stop-on-login` to disable that behavior or `--remove` to remove both shortcuts. The installed release and nightly shortcuts stay separate. This checkout build has no signed native update channel. Rebuild it after source changes.

## Working with the board

| Control | Behavior |
| --- | --- |
| Open work menu | All work, open work, your inbox, agent work, closed work, deferred items, decisions, errands and reviews |
| Ctrl I or Ctrl 1 / 2 / 3 | Your inbox or its decisions, errands and reviews respectively |
| Ctrl K or Ctrl F | Search the local index by words across fields. Combine with project, status and owner filters. |
| Ctrl Shift F | Search the server, including closed descriptions and notes |
| Esc, Enter and arrow keys | Clear search, focus results and move between items. J and K move in the list too. |
| Ctrl N | Create an item. Use **Edit** for details, assignment and decisions. |
| Ctrl R or F5 | Refresh the board and selected item |
| Ctrl + / − / 0 | Change or reset zoom |
| Ctrl M / W / Q | Minimize, close or quit |

**More** on an item provides status changes, handoffs, deferral, pictures, agent operations and a link to the same item on the full board. Actions depend on the item. Select a linked item to follow a dependency. Decisions accept a single option, several options or written answers. Checks save results step by step.

**Workspace** opens project, goal and ruling editors, as well as lists for agents, jobs, catch-up, reports, links, trackers, usage and analytics. Those lists refresh with **Reload**. **Full view** opens the detailed dashboards, such as agent merge review and usage charts. Report contents, the vault, setup, board settings and the complete board use the authenticated Tauri window. Close it with **Quit** to release WebKit when its own close-to-tray option is enabled.

The top-right menu controls native notifications, tray use and zoom. Notifications are opt-in and omit item contents. Tray support requires XEmbed. Without a tray, closing exits. Window preferences live under `$XDG_CONFIG_HOME/workbench-native/desktop.ini` (normally `~/.config/workbench-native/desktop.ini`). A second launch for the same board raises the existing window when a session bus is available.

## Data and isolation

Board selection uses `WB_APP_DB`, then `WB_DB`, then the installed desktop convention of `~/Projects/workbench/workbench.db` if present or the XDG data folder’s `workbench/workbench.db`. The Bun parent uses the existing sync file for a paired board. It keeps the token out of GTK, rejects redirects, and stops issuing requests if the pairing changes. Reopen after changing boards. The session attaches to the local server or starts one when needed and stops only the server it started. An explicit `WB_APP_URL` must be a loopback HTTP origin and disables cloud login. Use a separate database and port together for testing.

The primary list listens for changes and makes conditional requests every ten seconds as a fallback. The board can send item deltas. Only open descriptions enter the search index. Selecting an item loads details and history, and pictures load on demand. An unavailable board leaves the last in-memory list visible. Offline writes are not queued.

For a **read-only snapshot**, run `./dist/workbench-native blood/desktop/demo.json` for sample work or `bun run desktop:snapshot` for open work from the checkout. A filename or `-` for piped JSON uses the [sample format](demo.json) and never opens a live connection. The pipe accepts up to 32 MiB.

## Verification

`bun run test:blood` runs Blood lint, model and usage scanner tests, release builds and Bun integration tests. `bun run test:native-ui` needs the built GTK binary, Xvfb, xauth and xdotool. It exercises search, live board replacement while editing, a rejected save, retry, selection and exit on a synthetic board. The routing tests for the Tauri host run with `cargo test --locked` in `src-tauri`.
