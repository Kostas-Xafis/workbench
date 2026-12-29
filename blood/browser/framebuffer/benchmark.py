"""Typing latency through the real GTK host. Use benchmark.sh for Xvfb isolation."""
import csv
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
APP = Path(os.environ["WB_BROWSER_DIST"]).resolve() / "workbench-browser"
ROOT = Gdk.get_default_root_window()
TICKS = os.sysconf("SC_CLK_TCK")
clock = time.monotonic
x = ct.CDLL("libX11.so.6")
xtest = ct.CDLL("libXtst.so.6")
x.XOpenDisplay.restype = ct.c_void_p
display = ct.c_void_p(x.XOpenDisplay(None))
assert display and ROOT.get_width() == 1280 and ROOT.get_height() == 800
keys = [x.XKeysymToKeycode(display, key) for key in (ord("x"), 0xff08)]


def resources(pid):
    ticks = pss = 0
    queue = [pid]
    for process in queue:
        base = Path("/proc") / str(process)
        try:
            for file in (base / "task").glob("*/children"):
                queue.extend(map(int, file.read_text().split()))
            stat = (base / "stat").read_text().split(") ")[1].split()
            ticks += sum(map(int, stat[11:15]))
            pss += int((base / "smaps_rollup").read_text().split("Pss:")[1].split()[0])
        except OSError:
            pass
    return ticks / TICKS, pss / 1024


def placeholder():
    # A strip inside "Answer in your own words…" disappears when text appears.
    pix = Gdk.pixbuf_get_from_window(ROOT, 695, 562, 152, 20)
    return sum(v < 190 for v in pix.get_pixels()[::pix.get_n_channels()]) > 50


def xdo(*args):
    return subprocess.check_output(["xdotool", *args], timeout=10, text=True).strip()


def trial(mode, run, writer):
    env = dict(os.environ, WB_BROWSER_FRAMEBUFFER=mode)
    with subprocess.Popen([APP], env=env, stdout=subprocess.DEVNULL) as window:
        try:
            wid = xdo("search", "--all", "--sync", "--onlyvisible",
                      "--pid", str(window.pid), "--name", "Temporary demo")
            xdo("windowfocus", wid)
            deadline = clock() + 8
            while not placeholder() and clock() < deadline:
                time.sleep(.02)
            time.sleep(.3)
            xdo("mousemove", "680", "573", "click", "1")
            time.sleep(.3)
            assert placeholder(), "Missing answer prompt"
            mapped = "memfd:workbench-rgba" in Path(f"/proc/{window.pid}/maps").read_text()
            assert mapped == (mode == "1"), "Frame transport did not match requested mode"
            timings = []
            for n in range(-4, 40):
                if n == 0:
                    start_cpu, _ = resources(window.pid)
                key = keys[n % 2]
                expected = bool(n % 2)
                assert placeholder() != expected
                start = clock()
                xtest.XTestFakeKeyEvent(display, key, 1, 0)
                xtest.XTestFakeKeyEvent(display, key, 0, 0)
                x.XFlush(display)
                while placeholder() != expected:
                    if clock() - start > 2:
                        raise AssertionError("No visible change after key")
                    time.sleep(.002)
                dt = (clock() - start) * 1000
                if n >= 0:
                    timings.append(dt)
                time.sleep(max(0, .13 - (clock() - start)))
            cpu, pss = resources(window.pid)
            label = "rgba" if mapped else "png"
            print(f"{label} run {run}, 40 keys, median {statistics.median(timings):.2f} ms, "
                  f"CPU {cpu-start_cpu:.3f} s, final PSS {pss:.1f} MiB", flush=True)
            for i, dt in enumerate(timings):
                writer.writerow([run, label, i, f"{dt:.3f}", f"{cpu-start_cpu:.3f}", f"{pss:.2f}"])
            return timings, cpu-start_cpu, pss
        finally:
            window.terminate()
            try:
                window.wait(timeout=6)
            except subprocess.TimeoutExpired:
                window.kill()


with open(sys.argv[1], "x", newline="") as out:
    table = csv.writer(out)
    table.writerow(["run", "transport", "sample", "visible_ms", "run_cpu_s", "end_pss_mib"])
    trials = {"0": [], "1": []}
    for run, mode in enumerate("01101001", 1):
        trials[mode].append(trial(mode, run, table))
        out.flush()
    for mode, samples in trials.items():
        times = sorted(dt for sample, _, _ in samples for dt in sample)
        print("rgba" if mode == "1" else "png", "latency ms median/p90",
              round(statistics.median(times), 2), round(times[len(times)*9//10-1], 2),
              "CPU per key ms", round(sum(cpu for _, cpu, _ in samples)*1000/len(times), 2),
              "median final PSS MiB", round(statistics.median(pss for _, _, pss in samples), 2))
