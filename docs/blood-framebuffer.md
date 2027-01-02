# Direct frame delivery for Workbench

The Linux desktop supports an optional renderer patch that sends sealed RGBA buffers straight to GTK. The ordinary package still runs the upstream browser and uses PNG. A build with the extension also uses PNG unless launched with `WB_BROWSER_FRAMEBUFFER=1`. Quit any existing instance first if testing a live profile.

## Build and try it

The [rebuild script](../blood/browser/framebuffer/build.sh) checks out the pinned upstream commit, applies the [small renderer patch](../blood/browser/framebuffer/renderer.patch) and runs the upstream installer with an isolated home. The renderer uses its own Blood 0.0.21 compiler, independent of the desktop compiler. This temporary build needs network access, Git, curl, a recent Clang and roughly 20 GiB of available RAM plus swap. LLD is optional. The output path must be new.

```sh
lab=$(mktemp -d)
BLOOD_CC=clang-21 blood/browser/framebuffer/build.sh "$lab/blood-browser"
python3 -B blood/browser/framebuffer/verify.py "$lab/blood-browser"
WB_FRAME_ENGINE="$lab/blood-browser" \
  WB_FRAME_ENGINE_SHA256="$(sha256sum "$lab/blood-browser" | cut -d' ' -f1)" \
  WB_BROWSER_DIST="$lab/desktop" BLOOD_CC=clang-21 bun run build:browser
WB_BROWSER_FRAMEBUFFER=1 "$lab/desktop/workbench-browser"
```

This launches a disposable board. For a build from a different source, obtain the expected digest independently. Keep the engine override in the packaging step so the signed manifest covers the actual binary. The pinned [release tag](https://github.com/context-dot-dev/blood-browser/tree/f0302b6f00984a7d9acc06bffe0abf56ca9d5ffa) is v0.1.14. Local builds print 0.1.1 because the [release workflow](https://github.com/context-dot-dev/blood-browser/blob/f0302b6f00984a7d9acc06bffe0abf56ca9d5ffa/.github/workflows/programs.yml) stamps version numbers separately.

## Scrolling

The board scrolls panels inside a fixed viewport. The upstream [capture loop](https://github.com/context-dot-dev/blood-browser/blob/f0302b6f00984a7d9acc06bffe0abf56ca9d5ffa/pkg/app/cdp_screencast.blood) checks viewport coordinates and document changes. When only a panel moves it can wait for the 250 ms fallback. The renderer patch includes the engine's existing CSSOM movement counter in the capture check. The pixel test also sends wheel input to an inner panel and checks the latency of the resulting frames.

Use the matching patch when supplying `WB_FRAME_ENGINE`. Standard packages use a small workaround in the desktop bridge that toggles a comment on inner scroll events to signal a document change. Custom builds omit this workaround. In both packages GTK spreads vertical mouse wheel notches across frame ticks when desktop animations are enabled. Fine touchpad input and modified wheel events keep their original deltas.

Each notch has its own 135 ms easing curve. GTK adds the overlapping distances on the display clock and sends the input before drawing the preceding frame. Direct capture measures its minimum interval from the beginning of a paint. A new scroll position skips the full pixel hash. For 25 ms after that paint, unrelated style changes can wait for the next movement. Once motion stops the next capture restores pixel deduplication.

## Delivery and failure handling

The host creates a private Unix datagram socket in the session directory. The renderer sees only a read-only bind mount of that endpoint at `/wb-surface.sock` in addition to the usual sandbox resources. It has no new access to host folders, credentials or network. A capture request still asks for PNG and offers the optional `wbSurfaceV1` generation with one frame in flight.

The worker copies tightly packed, opaque RGBA8 pixels into a Linux memfd and passes the descriptor, generation and frame number over the socket. Only after a successful send does the engine replace the PNG event payload with dimensions and matching identifiers. [GTK's receiver](../blood/browser/host/surface.c) checks the sequence, seals, descriptor count and exact byte length, with a 64 MiB upper bound.

With `wbReuseV1` and one frame in flight, a single stream can reuse the buffer. The worker keeps its original writable mapping and seals size changes and future writes with `F_SEAL_FUTURE_WRITE`. GTK maps the descriptor read-only and copies the pixels into a private Cairo RGB24 surface **before** acknowledging each frame. The worker can then overwrite the buffer while GTK repaints its own copy. A change of generation or size starts a new buffer. Older hosts and kernels without the needed seal still get a fresh, write-sealed buffer for each frame.

An ordinary engine ignores the extra request field. A failed transfer falls back to PNG for the same frame. A malformed descriptor disables the extension for the session and restarts the current capture using PNG. Stale generations are discarded. The existing focus and idle rules, frame acknowledgement, user input, zoom and live synchronization still apply.

## Verification and performance

Run `blood/browser/framebuffer/benchmark.sh "$lab/desktop" --scroll` to measure visible scroll updates. The test copies the package to a temporary directory, puts 200 marked rows in the demo task reader and scrolls 32 wheel notches in each direction at 55 ms intervals. It polls the Xvfb screen every millisecond at 2560 × 1412 and 150% app zoom. It checks the total distance and reports the median and 95th percentile frame intervals plus gaps over 22 ms. Run comparisons without concurrent builds. These measurements include GTK presentation on Xvfb and exclude the physical display and desktop compositor.

The isolated [pixel check](../blood/browser/framebuffer/verify.py) needs Python 3, Pillow and bubblewrap. It compared every RGBA byte with a PNG from the same patched browser at 100%, 125% and 150% scaling. All three comparisons passed, including a non-integer output scale. Previous mappings remained readable after resize, and closing the socket returned the next frame as PNG. The GTK smoke test passed on the stock and patched browsers, including background live edits, typed answers, unpairing and zoom. A [receiver test](../blood/browser/host/test_surface.c) also exercised unsealed, malformed, truncated and stale descriptors under AddressSanitizer and UndefinedBehaviorSanitizer.

Run `blood/browser/framebuffer/benchmark.sh "$lab/desktop" "$lab/samples.csv"` with Xvfb, xdotool, dbus-run-session, Python GObject bindings and libXtst. The test alternates transports over eight fresh disposable Workbench windows at 1280 × 800. Each run warms up on four key events, then inserts and removes a character 40 times total at 130 ms intervals. It checks the GTK process mapping to confirm which transport actually ran. A 2 ms screen poll detects the answer prompt disappearing and returning. CPU time includes the full application tree with the demo server. Each CSV row includes the run's total CPU time and final PSS.

On this Linux x86-64 machine each comparison used the same patched engine for both modes, with 160 measured key changes per mode. The local demo server still ran under Bun. Both gateway configurations passed the GTK smoke tests.

| Gateway and frame transport | Median key to screen | 90th percentile | CPU per key | Median final PSS |
| --- | ---: | ---: | ---: | ---: |
| Blood gateway, PNG | 34.23 ms | 57.69 ms | 27.62 ms | 156.43 MiB |
| Blood gateway, sealed RGBA | 20.63 ms | 30.86 ms | 17.00 ms | 151.74 MiB |
| Earlier Bun gateway, PNG | 39.37 ms | 62.03 ms | 30.69 ms | 139.72 MiB |
| Earlier Bun gateway, sealed RGBA | 21.24 ms | 34.57 ms | 18.06 ms | 138.79 MiB |

Compare PNG and RGBA **within** each gateway. The gateway builds were measured at separate times, with potentially different background load. The Blood gateway run showed 40% lower median input latency and 38% lower CPU per key with sealed frames.

These short synthetic runs do not measure a large live board or long-term memory growth. The extension still paints the full viewport. It checks for a changed scene after 12 ms when direct frames are requested. The [capture loop](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_screencast.blood#L24-L27) spaces captures by at least 33 ms and rechecks canvas content after 250 ms.

## Upstream interface

The [v0.1.12 screencast implementation](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_screencast.blood#L24-L43) accepts PNG and JPEG for live frames. [Single screenshots](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_capture.blood#L24-L30) add WebP. The pinned Linux x64 binary rejected `raw`, `rgba` and `bgra` on both methods with error −32602. The [upstream revision inspected](https://github.com/context-dot-dev/blood-browser/blob/a6a295633160fbe0a0c5866aac86b1dde4416829/pkg/app/cdp_screencast.blood) had identical screencast code. The engine's [existing memory-backed relay](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/pool_payload.blood#L31-L44) handles payloads and provides no screen surface to the desktop.

The patch hooks into the renderer in [cast_one after deduplication](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_screencast.blood#L95-L113), before encoding and base64 conversion. The [raster bitmap](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/raster/types.blood#L4-L5) is top-down premultiplied RGBA8. The live path paints on an [opaque background](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/decode_images.blood#L27-L35), so an opaque buffer can be wrapped directly by GdkPixbuf. Transparent content would need alpha conversion. Cairo ARGB32 also needs a channel-order check. The engine schedules captures at least 33 ms apart. Bypassing the codec would leave that pacing and the 250 ms canvas recheck intact.

## Earlier transport microbenchmark

Run `python3 blood/browser/lab/probe.py` from the checkout after building the pinned package, or supply `--engine PATH`. The lab uses Python 3, bubblewrap, a C compiler, pkg-config and GdkPixbuf development files. The browser runs on a synthetic, network-isolated page with no Workbench access. No display or live app is needed.

At 1280 × 800, the fixture produced a 115,300-byte PNG (153,736 bytes in base64), a 134,112-byte JPEG at default quality and 4,096,000 bytes of opaque RGBA. The prototype uses two fixed slots, 7.81 MiB in total. The producer copies a predecoded frame into a size-sealed Linux memfd. A separate consumer maps it read-only, checks the sequence, wraps the pixels as a GdkPixbuf and acknowledges release. Warm-up compares the complete buffer with the source in both slots.

Mean wall time per frame in three local runs, each with five warm-up frames and 100 measured repetitions of the same image, on Linux x86-64 with GdkPixbuf 2.44.5.

| Timed operation | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Base64 and PNG decode into a GdkPixbuf | 3.582 ms | 3.788 ms | 3.589 ms |
| Simulated RGBA copy, IPC, pixbuf wrap and release | 0.077 ms | 0.075 ms | 0.076 ms |

This isolates the cost of obtaining a pixbuf. The raw experiment starts from hot, already decoded pixels. Neither path measures layout, paint, browser encoding, GTK presentation, GPU upload or interaction latency. The consumer does not read all pixels during the timed iterations. The earlier experiment used a stock engine. These numbers cannot predict an app-level speedup.
