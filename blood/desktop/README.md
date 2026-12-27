# Workbench Native for Linux

Workbench Native shares the live board with the web client and paired devices. Blood calls GTK 3 directly to construct the main window, navigation column, page stack and work list container. It runs the event loop, holds the current snapshot and handles search, filters and counts. C implements individual views, widget ownership, GTK signals and I/O. A Bun parent handles the board API and starts the existing server when necessary. The main window does not load WebKit. Only opening an interactive HTML report starts a separate WebKitGTK reader.

## Build and run

For a source build, install Bun, Blood 0.0.24, Clang 21 with C23 `#embed`, a C compiler, pkg-config and the development packages for GTK 3, json-c, OpenSSL and WebKitGTK 4.1 (2.40+). On Debian or Ubuntu the library packages are `libgtk-3-dev`, `libjson-c-dev`, `libssl-dev` and `libwebkit2gtk-4.1-dev`. Set `BLOOD_CC=clang-21` if needed. No Rust, Cargo or Tauri installation is required.

```sh
bun run build:native           # GTK executable and HTML report reader
bun run desktop:native         # launch from the checkout
bun run build:native:full      # build a movable directory with Bun included
./dist/workbench-native-linux-x64/workbench
```

The example shows x86-64. To package another copy while an earlier build is running, use `WB_NATIVE_DIST=dist/parity bun run build:native:full`. That places the new directory inside `dist/parity`. Keep the entire architecture-specific directory together. The packaged launcher and local server share one executable and run in separate processes. The computer needs the runtime libraries listed above. The package needs neither the source checkout nor a separate Bun or Blood installation.

To add **Workbench Native** to the applications menu, run `./workbench --launcher` inside the package or `bun run desktop:launcher` from the checkout. This opts into the native window for `wb open` on Linux with gtk-launch. Append `--start-on-login` to also start at login, `--stop-on-login` to disable autostart, or `--remove` to remove both shortcuts. Run the command again after moving the folder. The other desktop shortcuts are separate.

## Desktop controls

The top-right menu controls notifications, tray use and zoom. Notifications are opt-in and omit item contents. Tray support requires XEmbed. Without a tray, closing exits. Window preferences live under `$XDG_CONFIG_HOME/workbench-native/desktop.ini` (normally `~/.config/workbench-native/desktop.ini`). A second launch for the same board raises the existing window when a session bus is available.

**Desktop & updates** controls login startup and phone access. Only the local server started by the current window can be restarted here. Turning on phone access makes the pairing page reachable on the local network for that server session. Use a trusted network and pair phones in Settings. If another service runs the board, configure network access there.

Unsigned packages and checkout builds update by rebuilding. For release builds, the publisher can set `WB_NATIVE_SIGNING_KEY` to the path of a protected Ed25519 PEM private key before running `bun run build:native:full`. Only the public key and signed manifest ship with the binaries. Start from a trusted package. For later versions, enter an absolute folder or HTTPS directory containing the published files, or supply `WB_NATIVE_FEED` to prefill it. The updater verifies the pinned signature, platform, newer version and file sizes and hashes. Installation stages a new directory under `$XDG_DATA_HOME/workbench-native/versions` and switches the shortcuts. Quit and reopen from the applications menu to use it. No public update feed is configured by default.

## Working with the board

The app starts in **Inbox**. The project list and tools stay on the left as you move between pages. Below 1100 pixels the column folds into icons. The top bar offers search and **New**. The top-right menu includes Reports, Trackers, Links, Permissions, Goals, Rulings, project management and the setup guide.

In **Inbox**, switch between Decide, Do and Review. Read a brief, answer a decision, defer an item or work through checks. **One at a time** hides the list. **Agents** shows running work, branches waiting for a merge, stuck work and recently finished items. Select a project in the sidebar for its composer, active goal, ordered queue, pages, rulings and completed work.

| Control | Behavior |
| --- | --- |
| All work and its filter menu | All work, open work, your inbox, agent work, closed work, deferred items, decisions, errands and reviews |
| Ctrl I or Ctrl 1 / 2 / 3 | Your inbox or its decisions, errands and reviews respectively |
| Ctrl G | Open Agents |
| Alt Left | Go back to the previous page |
| Ctrl K or Ctrl F | Search the local index by words across fields. Combine with project, status and owner filters. |
| Ctrl Shift F | Search the server, including closed descriptions and notes |
| Esc, Enter and arrow keys | Clear search, focus results and move between items. J and K move in the list too. |
| Ctrl N | Create an item. Use **Edit** for details, assignment and decisions. |
| Ctrl R or F5 | Refresh the board and selected item |
| Ctrl + / − / 0 | Change or reset zoom |
| Ctrl M / W / Q | Minimize, close or quit |

**More** on an item provides status changes, handoffs, deferral, pictures and agent operations. Actions depend on the item. Select a linked item to follow a dependency. Decisions accept a single option, several options or written answers. Checks save results step by step.

Jobs, Catch up, Reports, Links, Trackers, Permissions, Settings, Usage and Analytics open in the main window. The dashboards filter by date range, project and metric. The vault, item editor and detailed operations use native dialogs. The report reader offers version selection, interactive board data and saved state. Sharing is available on a local board.

The sidebar groups projects by organization. When there are multiple groups, the selector narrows the Inbox, work summaries, job and agent counts, tracker warnings and Catch up. Group choices and folded sections are saved per board. Links and direct searches can still open items in other visible projects. The server controls which projects you can access.

In **Inbox**, drag a row left to defer until tomorrow. Drag right to accept a recommendation or acknowledge a review or notice. Release after the preview changes color. Use **B** for the full brief, **O** to write, **Enter** to send and **Shift Enter** for a new line. Drafts remain in memory while switching items. **Undo answer** is available briefly after answering a decision.

**Catch up** starts with a gallery for longer walks. Use **Left / Right** to step through the work, **Up / Down** to cycle pictures and **Z** to enlarge one. **Esc** returns to Inbox. Leaving early preserves your place. Finishing the walk marks work seen up to the snapshot date. The app asks before also marking hidden projects seen. Select a thumbnail in Agents or a project's Done tab to browse its pictures. Previews load as they enter the viewport, with a 16 MiB cache for scaled pictures.

If the board exceeds its SQL parameter limit while assembling Agents, the desktop combines the existing item, run, repository and recent completion feeds. This view labels its limitations and keeps automatic merge actions disabled until the board supplies its normal checks. Project history loads in pages of 20. In Pages, use the arrows next to a group to change its position.

The vault uses the existing board format. The desktop asks for the password again for sensitive actions. Agent requests still go through the computer’s separate vault consent dialog. Board exports and backup downloads require a new destination file and are private to the current user.

## Data and isolation

Board selection uses `WB_APP_DB`, then `WB_DB`, then the installed desktop convention of `~/Projects/workbench/workbench.db` if present or the XDG data folder’s `workbench/workbench.db`. The Bun parent uses the existing sync file for a paired board. It keeps the token out of GTK, rejects redirects, and stops issuing requests if the pairing changes. Reopen after changing boards. The session attaches to the local server or starts one when needed and stops only the server it started. An explicit `WB_APP_URL` must be a loopback HTTP origin and disables cloud login. Use a separate database and port together for testing.

The primary list listens for changes and makes conditional requests every ten seconds as a fallback. The board can send item deltas. Only open descriptions enter the search index. Selecting an item loads details and history, and pictures load on demand. An unavailable board leaves the last in-memory list visible. Offline writes are not queued.

For a **read-only snapshot**, run `./dist/workbench-native blood/desktop/demo.json` for sample work or `bun run desktop:snapshot` for open work from the checkout. A filename or `-` for piped JSON uses the [sample format](demo.json) and never opens a live connection. The pipe accepts up to 32 MiB.

## Verification

`bun run test:blood` runs Blood lint, model and usage scanner tests, release builds and Bun integration tests. Run these additional checks with Xvfb, xauth, xdotool and a session bus installed.

```sh
bun run test:native-ui
bun run test:native-vault
WB_TEST_NATIVE_REPORT_READER=1 dbus-run-session -- xvfb-run -a bun test test/native-reports.test.ts
```

The UI checks exercise inline replies, Inbox swipe thresholds, navigation to Agents and back, search, live board replacement while editing, rejected saves, retries, organization membership changes, group counts, tracker warnings and scoped galleries. The vault check uses a disposable board and checks interoperability with WebCrypto. The optional reader test opens a real report, saves state and follows an item link.
