"""Poll actual changes on the private Xvfb screen during a steady wheel burst."""
import ctypes as ct
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time

import gi
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk

if os.getenv("WB_BROWSER_TEST_DISPLAY") != "1" or not os.environ["DISPLAY"].startswith(":"):
    raise SystemExit("Use benchmark.sh on a private display.")
root = Gdk.get_default_root_window()
x = ct.CDLL("libX11.so.6")
xtest = ct.CDLL("libXtst.so.6")
x.XOpenDisplay.restype = ct.c_void_p
display = ct.c_void_p(x.XOpenDisplay(None))
assert display and root.get_width() == 2560 and root.get_height() == 1412


def xdo(*args):
    return subprocess.check_output(["xdotool", *args], timeout=10, text=True).strip()


def offset():
    # At 150% each row is 150 px tall. Find the next full marker stripe
    # in the right margin, with the row number in the red channel.
    pix = Gdk.pixbuf_get_from_window(root, 2050, 300, 1, 175)
    red = pix.get_pixels()[::pix.get_rowstride()]
    for i in range(1, len(red) - 2):
        if red[i] < 64 <= red[i-1]:
            return red[i+2] * 150 - i
    raise AssertionError("Reader marker missing")


def run(button):
    start = time.monotonic()
    initial = last = offset()
    times = []
    sent = 0
    while True:
        t = 1000 * (time.monotonic() - start)
        if sent < 32 and t >= sent * 55:
            xtest.XTestFakeButtonEvent(display, button, 1, 0)
            xtest.XTestFakeButtonEvent(display, button, 0, 0)
            x.XFlush(display)
            sent += 1
        value = offset()
        if value != last:
            times.append(t)
            last = value
        if t > 31 * 55 + 400:
            break
        time.sleep(.001)
    assert last - initial == (3840 if button == 5 else -3840), "Unexpected wheel travel"
    gaps = [b - a for a, b in zip(times, times[1:])]
    print(f"{last-initial:+d} px, {1000/statistics.mean(gaps):.1f} visible FPS, "
          f"median {statistics.median(gaps):.1f} ms, p95 {sorted(gaps)[int(len(gaps)*.95)]:.1f} ms, "
          f"{sum(g > 22 for g in gaps)}/{len(gaps)} gaps over 22 ms")


with subprocess.Popen([sys.argv[1]], stdout=subprocess.DEVNULL) as window:
    try:
        wid = xdo("search", "--all", "--sync", "--onlyvisible", "--pid", str(window.pid),
                  "--name", "Temporary demo")
        xdo("windowfocus", wid, "windowmove", wid, "0", "0", "windowsize", wid, "2560", "1412")
        time.sleep(1.5)
        xdo("key", "ctrl+plus", "ctrl+plus", "ctrl+plus")
        time.sleep(1.5)
        xdo("mousemove", "1740", "405")
        time.sleep(.2)
        assert "memfd:workbench-rgba" in Path(f"/proc/{window.pid}/maps").read_text()
        run(5)
        run(4)
    finally:
        window.terminate()
        window.wait(timeout=6)
