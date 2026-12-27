# Native Workbench reader

The Linux prototype opens a read-only snapshot of work in a separate window. Blood decodes the JSON, indexes the items and controls filtering and selection. A C adapter connects those operations to GTK 3 widgets. It uses the board’s icon and colors and follows the current GTK light or dark theme.

## Run

Build from the repository root with Blood 0.0.24, Clang 21, pkg-config and the GTK 3 development files on the path. On Debian or Ubuntu, the GTK package is `libgtk-3-dev`. A Clang with C23 `#embed` support is needed for the icon and stylesheet. To select a versioned compiler, set `BLOOD_CC=clang-21` for the build.

```sh
bun run build:native
./dist/workbench-native blood/desktop/demo.json
```

Open current work instead with `bun run desktop:native`. A short-lived Bun process uses the existing local or cloud configuration and pipes open items to the viewer. The viewer accepts `-` for standard input, with a 32 MiB limit, or a filename in the format of [demo.json](demo.json). The window does not connect to the board or update it. Close and reopen it to see newer data.

Use **Ctrl K** or **Ctrl F** to search and **Esc** to clear the query. All search words must match, in any order. Combine the text filter with the person or agent, project and status menus. **Enter** from search focuses the results. **↑**, **↓**, **J** and **K** move between items. **Ctrl Q** closes the window.

The reader displays plain text, second-level Markdown headings and simple bulleted lists. Attachments, history, live updates and actions remain in the regular app.

## Test

From the repository root, with the same compiler tools available, run the model tests without opening a display.

```sh
cd blood/desktop
BLOOD_CC="$PWD/gtk-cc" blood test
blood lint
```

The optional executable uses GTK widgets without GL surfaces. By default it skips GTK’s GL probe, which can load a software renderer even for a list. A caller-supplied `GDK_GL` takes precedence.
