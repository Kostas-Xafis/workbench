# Workbench in Blood Browser

This experimental Linux desktop window runs the existing Workbench HTML, CSS and JavaScript in [Blood Browser](https://bloodbrowser.context.dev/). It works independently of Tauri, WebKit and the native GTK client. Blood Browser implements the browser engine in Blood. A small Python GTK 3 host displays its PNG frame stream and passes pointer, keyboard, clipboard paste and resize events back over a private Chrome DevTools Protocol pipe. There is no debugging port.

## Try it

Use Linux x86-64 with AVX2, a graphical session, Python 3.9+ at `/usr/bin/python3`, PyGObject and GTK 3. On Ubuntu the runtime packages are `python3-gi` and `gir1.2-gtk-3.0`.

In a checkout with Bun, curl and GNU coreutils, run

```sh
bun run build:browser
bun run desktop:browser
```

The build downloads the pinned Blood Browser 0.1.12 Linux package from npm and checks both the archive and executable hashes. It bundles the existing Bun server and web assets. To use the result away from the checkout, copy the whole `dist/workbench-browser-linux-x64` directory and run `./workbench-browser` inside it. The packaged demo needs no Bun or Blood compiler.

The default window starts its own loopback server and a disposable two-item board. Try typing a response in Inbox, clicking Answer, then opening Notebook. Ctrl+V pastes plain text, Ctrl+R reloads and Ctrl+Q closes the window. Closing discards the board and browser profile.

For an already running **trusted local test board**, use `./workbench-browser --port 4321` with its actual port. This writes directly to that board. Closing leaves its server and edits intact. The launcher checks the Workbench ping endpoint on 127.0.0.1 and refuses moved boards and HTTP redirects there. It never imports a paired device token. The check covers startup only. Separate temporary homes and a minimal process environment do not sandbox web content. Use non-sensitive test data, avoid external links and keep secrets out of this window. [Blood Browser's authors](https://bloodbrowser.context.dev/) describe its TLS implementation as unaudited.

## Verification and limits

After a build, `bun run test:browser` uses Xvfb, xauth and xdotool. It types into the packaged page, submits the answer, verifies the exact saved value through the local API, navigates, resizes and exits. A simulated cloud handoff must stop at the ping request.

The frame stream adds encoding and decoding work. GTK sees a picture of the page, so native accessibility, text selection and clipboard integration are limited. File pickers, system notifications, downloads, multiple windows and rich input methods have no desktop bridge here. This experiment leaves installed apps, launchers, pairing, web assets and cloud deployment unchanged.
