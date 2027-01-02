# Workbench

One board for every project: the work agents are doing or will do, and the decisions, checks and reviews that wait on Konstantinos. Three places: the **Inbox** (what waits on you), **Agents** (what they're doing, and what's ready to merge) and **Projects** (where you plan the work).
The Linux desktop runs in Blood Browser with a local SQLite server. The separate web server runs on Bun.

Review decisions and checks in **Inbox** and find completed work in **Catch up** and notices under **Review**. Run `wb next --claim` to pick up a task with its context, or `wb start <ref>` to claim a specific one. [Agent handoffs](docs/agents.md#picking-up-work-and-handing-it-back) covers waiting, recovery and recording verification.

```bash
wb open        # start the board if needed and open http://localhost:4321
wb ls --mine   # what waits on me, in the project of the current folder
wb help        # everything else
```

## Install

**Desktop app** — Install the Debian package or unpack the portable Blood Browser archive from [Releases](https://github.com/Kostas-Xafis/workbench/releases). See the [installation and upgrade guide](docs/desktop-app.md) for requirements and the transition from older versions.

**From source**, with [Bun](https://bun.sh):

```bash
git clone https://github.com/Kostas-Xafis/workbench ~/Projects/workbench
cd ~/Projects/workbench && bun install
```

Put `wb` on your PATH with a small launcher, then give Claude Code the board's MCP server:

```bash
mkdir -p ~/.local/bin && printf '#!/bin/sh\nexec bun %s/src/wb.ts "$@"\n' "$PWD" > ~/.local/bin/wb && chmod +x ~/.local/bin/wb
claude mcp add -s user wb -- wb mcp
```

A new board opens the setup guide by itself: your name, your first projects, the agents' rules for each project, notifications and start on login.

## Blood desktop and Linux tools

The [Blood Browser desktop](blood/browser/README.md) runs the existing web interface in a compiled Blood and GTK host on Linux. The gateway, computer helper and standalone SQLite server run in Blood with native bindings. The standalone server runs the local board logic in one process. The desktop needs neither Node nor Bun at runtime. See the [desktop port plan](docs/blood-desktop-port.md) and [framebuffer experiment](docs/blood-framebuffer.md). Use `bun run build:browser` and `bun run desktop:browser` to try it on a disposable board. Use `bun run desktop:browser:live` for this computer's paired or local board. Edits there are real.

The [native desktop](blood/desktop/README.md) edits the live board in a GTK window. A separate WebKitGTK reader starts when you open an interactive HTML report. The optional [usage scanner](blood/usage/README.md) filters new transcript files for the local server and computer helper. Both tools are experimental. The existing web board and cloud deployment remain available.

For the native build, install Blood 0.0.28, Bun, Clang 21, pkg-config and development files for GTK 3, json-c, OpenSSL and WebKitGTK 4.1. See the [build and launcher instructions](blood/desktop/README.md) for details.

```bash
bun run test:blood                           # build and check both tools
bun run build:native:full                    # also package the launcher and server
./dist/workbench-native-linux-x64/workbench  # run the standalone x86-64 build
bun run desktop:native                       # open the live board
bun run desktop:snapshot                     # open a read-only snapshot
./dist/workbench-native blood/desktop/demo.json  # try the viewer with sample items
WB_USAGE_HELPER="$PWD/dist/usage-scan" bun run serve  # when starting a server from this checkout
```

Set `WB_USAGE_HELPER` only for a trusted executable. Leave it unset for the built-in scanner. If the executable fails, the server retries the batch with Bun.

## Documentation

| Page | What's in it |
| --- | --- |
| [Using the board](docs/board.md) | Inbox, Agents, Projects, items and the reader, asks that don't block, rulings, goals, the phone, your data |
| [Settings](docs/settings.md) | The five tabs and where each setting is kept |
| [Agents](docs/agents.md) | Setting a project up, the MCP server, agents the board starts |
| [Reports](docs/reports.md) | Report pages, the `wb` object they get, sharing, data sources |
| [Project analytics](docs/analytics.md) | Compare visits, signups, paying users, trials and revenue |
| [Status trackers](docs/trackers.md) | Live readings: by hand, from a command, built in |
| [Secrets vault](docs/vault.md) | The vault, and how agents ask for secrets |
| [Desktop app](docs/desktop-app.md) | The window, tray, updates and where it keeps things |
| [The cloud board](docs/cloud.md) | The board on Cloudflare instead of this computer (`wb sync on`), optional |
| [Development](docs/development.md) | The folders, the board's page, tests, nightly builds, releases |

## Folders

```
src/         the server, the wb command and the MCP server (TypeScript, run by Bun)
ui/          the board's page: index.html plus one .css and .js per part, no build step
test/        bun test
scripts/     nightly builds and releases
blood/       the Blood Browser desktop, native GTK client and usage scanner
worker/      the cloud board: a Cloudflare Worker running the same board (optional)
examples/    report pages to start from
docs/        the pages above
```

The board's data is `workbench.db` at the top of this folder, with daily copies in `backups/`. Both are kept out of git.
