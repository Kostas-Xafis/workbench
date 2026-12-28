# Direct frame delivery for Workbench

**Decision for the compiled host** — Keep PNG over the private DevTools pipe. A raw surface is feasible on Linux, but the current engine does not expose one. A small engine-side experiment is justified before maintaining a fork.

## What the engine actually exports

The [v0.1.12 screencast implementation](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_screencast.blood#L24-L43) accepts PNG and JPEG for live frames. [Single screenshots](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_capture.blood#L24-L30) add WebP. The pinned Linux x64 binary rejected `raw`, `rgba` and `bgra` on both methods with error −32602. The [upstream revision inspected](https://github.com/context-dot-dev/blood-browser/blob/a6a295633160fbe0a0c5866aac86b1dde4416829/pkg/app/cdp_screencast.blood) had identical screencast code. The engine's [existing memory-backed relay](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/pool_payload.blood#L31-L44) handles payloads and provides no screen surface to the desktop.

A suitable hook sits in [cast_one after deduplication](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_screencast.blood#L95-L113), before encoding and base64 conversion. The [raster bitmap](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/raster/types.blood#L4-L5) is top-down premultiplied RGBA8. The live path paints on an [opaque background](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/decode_images.blood#L27-L35), so an opaque buffer can be wrapped directly by GdkPixbuf. Transparent content would need alpha conversion. Cairo ARGB32 also needs a channel-order check. The engine schedules captures at least 33 ms apart. Bypassing the codec would leave that pacing and the 250 ms canvas recheck intact.

## Reproduction and limits

Run `python3 blood/browser/lab/probe.py` from the checkout after building the pinned package, or supply `--engine PATH`. The lab uses Python 3, bubblewrap, a C compiler, pkg-config and GdkPixbuf development files. The browser runs on a synthetic, network-isolated page with no Workbench access. No display or live app is needed.

At 1280 × 800, the fixture produced a 115,300-byte PNG (153,736 bytes in base64), a 134,112-byte JPEG at default quality and 4,096,000 bytes of opaque RGBA. The prototype uses two fixed slots, 7.81 MiB in total. The producer copies a predecoded frame into a size-sealed Linux memfd. A separate consumer maps it read-only, checks the sequence, wraps the pixels as a GdkPixbuf and acknowledges release. Warm-up compares the complete buffer with the source in both slots.

Mean wall time per frame in three local runs, each with five warm-up frames and 100 measured repetitions of the same image, on Linux x86-64 with GdkPixbuf 2.44.5.

| Timed operation | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Base64 and PNG decode into a GdkPixbuf | 3.582 ms | 3.788 ms | 3.589 ms |
| Simulated RGBA copy, IPC, pixbuf wrap and release | 0.077 ms | 0.075 ms | 0.076 ms |

This isolates the cost of obtaining a pixbuf. The raw experiment starts from hot, already decoded pixels. Neither path measures layout, paint, browser encoding, GTK presentation, GPU upload or interaction latency. The consumer does not read all pixels during the timed iterations. No modified engine was built. These numbers cannot predict an app-level speedup.

## Proposed engine contract

An opt-in local transport would pair a dedicated inherited Unix socket with the current CDP pipe. The host would allocate and size-seal two slots, pass the descriptor only to the intended page and map it read-only in the GTK process. The [page launcher](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_launcher.blood) and [worker pool](https://github.com/context-dot-dev/blood-browser/blob/a14972a33970b607dfe22ae0657918fe6bc9c643/pkg/app/cdp_pool.blood) are separate from the control process. Descriptor routing must handle both launch paths and discard mappings when a page changes owners. Keep the existing sandbox, gateway isolation and device credentials outside the renderer.

The host would validate a version, page generation, sequence, slot, pixel format, dimensions, stride and byte count against its own allocation before display. A slot stays busy until the last GTK reference drops. Drop intermediate frames when both slots are busy. Resizes need a new generation with safe retirement of old mappings. Use PNG if negotiation fails or the surface becomes invalid. A real integration would need to demonstrate pixel equality at different zoom levels, bounded memory on resize, clean recovery after worker restarts and lower CPU or input latency on the same board. That evidence should drive the decision to ship it.
