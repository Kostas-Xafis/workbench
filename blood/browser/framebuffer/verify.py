"""Check actual engine pixels in a private, networkless namespace. No GTK or board."""
import argparse
import array
import base64
import fcntl
import io
import mmap
import os
from pathlib import Path
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import time

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lab"))
from probe import PAGE, Pipe


def event(pipe):
    while True:
        msg = pipe.events.popleft() if pipe.events else pipe.read()
        if msg.get("method") == "Page.screencastFrame":
            return msg["params"]


def frame(pipe, epoch=0):
    pipe.call("Page.startScreencast", format="png", wbSurfaceV1=epoch, maxFramesInFlight=1)
    data = event(pipe)
    pipe.call("Page.screencastFrameAck", sessionId=data["sessionId"])
    pipe.call("Page.stopScreencast")
    return data


def png(data):
    assert "wbSurfaceV1" not in data
    image = Image.open(io.BytesIO(base64.b64decode(data["data"], validate=True)))
    assert image.format == "PNG"
    return image.convert("RGBA")


def surface(sock, data, epoch, slots=None):
    assert data.get("wbSurfaceV1") == epoch, "Engine fell back to PNG"
    tag, ancillary, flags, _ = sock.recvmsg(16, socket.CMSG_SPACE(4), socket.MSG_CMSG_CLOEXEC)
    assert not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
    assert struct.unpack("=QQ", tag) == (epoch, data["sessionId"])
    [(level, kind, contents)] = ancillary
    assert (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS)
    [fd] = array.array("i", contents)
    try:
        seals = fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        if slots is None:
            seals |= fcntl.F_SEAL_WRITE
        else:
            seals |= getattr(fcntl, "F_SEAL_FUTURE_WRITE", 0x10)
            slots.add(os.fstat(fd).st_ino)
        assert fcntl.fcntl(fd, fcntl.F_GET_SEALS) & seals == seals
        size = os.fstat(fd).st_size
        assert 0 < size == data["width"] * data["height"] * 4 <= 64 * 1024**2
        return mmap.mmap(fd, size, access=mmap.ACCESS_READ)
    finally:
        os.close(fd)


def check_panel_scroll(pipe, sock):
    # Move only an inner box. Viewport scrolling and DOM edits would also
    # trigger the old capture code and hide the quarter-second stall.
    pipe.call("Runtime.evaluate", expression="""
        document.body.innerHTML = '<section style="height:300px;overflow:auto">' +
            document.body.innerHTML.repeat(3) + '</section>'
    """)
    pipe.call("Page.startScreencast", format="png", wbSurfaceV1=5, wbReuseV1=True, maxFramesInFlight=1)
    slots = set()
    samples = []
    for i in range(6):
        if i:
            time.sleep(.025)
            start = time.monotonic()
            pipe.call("Input.dispatchMouseEvent", type="mouseWheel", x=110, y=130, deltaX=0, deltaY=80)
        data = event(pipe)
        with surface(sock, data, 5, slots) as pixels:
            if i:
                samples.append(1000 * (time.monotonic() - start))
            if i == 5:
                # A style change at the end of a scroll must reach the host
                # without another wheel event or a write to an unacked slot.
                held = pixels[:]
                pipe.call("Runtime.evaluate", expression="""
                    document.querySelector('section').style.borderLeft = '6px solid red'
                """)
                time.sleep(.035)
                assert pixels[:] == held
        pipe.call("Page.screencastFrameAck", sessionId=data["sessionId"])
    settled = event(pipe)
    with surface(sock, settled, 5, slots) as pixels:
        final = pixels[:]
        assert final != held
    pipe.call("Page.screencastFrameAck", sessionId=settled["sessionId"])
    pipe.call("Page.stopScreencast")
    assert len(slots) == 1, "The renderer allocated a new transfer buffer during scroll"
    assert final == png(frame(pipe)).tobytes()
    pos = pipe.call("Runtime.evaluate", expression="document.querySelector('section').scrollTop")
    assert pos["result"]["value"] == 400
    median = statistics.median(samples)
    print(f"Median nested wheel to frame: {median:.1f} ms")
    assert median < 180, "Scrolling waited for the 250 ms fallback capture"


def compare(pipe, sock):
    target = pipe.call("Target.createTarget", url="about:blank")
    pipe.session = pipe.call("Target.attachToTarget", targetId=target["targetId"], flatten=True)["sessionId"]
    pipe.call("Page.enable")
    assert pipe.call("Runtime.evaluate", expression=PAGE)["result"]["value"]
    saved = []
    for epoch, (width, height, scale) in enumerate([(1280, 800, 1), (1024, 640, 1.25), (819, 527, 1.5)], 1):
        pipe.call("Emulation.setDeviceMetricsOverride", width=width, height=height,
                  deviceScaleFactor=scale, mobile=False)
        pipe.call("Runtime.evaluate", expression=f"document.querySelector('h2').textContent='Test {epoch}'")
        reference = png(frame(pipe))
        raw = frame(pipe, epoch)
        pixels = surface(sock, raw, epoch)
        assert reference.size == (raw["width"], raw["height"])
        assert reference.tobytes() == pixels[:], f"Pixel mismatch at {scale}×"
        assert reference.getchannel("A").getextrema() == (255, 255)
        saved.append((pixels, reference))
        print(f"{scale}× {reference.width}x{reference.height} matched every RGBA byte.")
    # Update the page with an outstanding frame. Even on the shorter
    # direct-frame interval the renderer must wait for the acknowledgement
    # and present the latest scene without another input event.
    pipe.call("Page.startScreencast", format="png", wbSurfaceV1=4, maxFramesInFlight=1)
    first = event(pipe)
    with surface(sock, first, 4) as pixels:
        assert pixels[:] == saved[-1][1].tobytes()
        pipe.call("Runtime.evaluate", expression="document.querySelector('h2').textContent='Updated'")
        assert not pipe.events
        pipe.call("Page.screencastFrameAck", sessionId=first["sessionId"])
        second = event(pipe)
        assert second["sessionId"] == first["sessionId"] + 1
        with surface(sock, second, 4) as updated:
            assert pixels[:] != updated[:]
            pipe.call("Page.screencastFrameAck", sessionId=second["sessionId"])
            pipe.call("Page.stopScreencast")
            latest = png(frame(pipe)).tobytes()
            assert updated[:] == latest
    print("Verified that a pending change is delivered after frame acknowledgement.")
    check_panel_scroll(pipe, sock)
    latest = png(frame(pipe)).tobytes()
    # Stop accepting frames while CDP remains healthy. Every failed descriptor
    # handoff must fall back to the standard PNG event in that same capture.
    sock.close()
    assert png(frame(pipe, 6)).tobytes() == latest
    for pixels, reference in saved:
        assert pixels[:] == reference.tobytes()
        pixels.close()
    print("Verified sealed buffers, retained mappings across resizes and PNG fallback.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("engine", type=Path)
    engine = parser.parse_args().engine.resolve()
    with tempfile.TemporaryDirectory() as work, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        address = str(Path(work) / "surface.sock")
        sock.bind(address)
        sock.settimeout(3)
        command = [
            "bwrap", "--unshare-all", "--die-with-parent", "--new-session",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
            "--ro-bind", "/etc/fonts", "/etc/fonts",
            "--ro-bind-try", "/var/cache/fontconfig", "/var/cache/fontconfig",
            "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
            "--ro-bind", engine, "/browser", "--ro-bind", address, "/wb-surface.sock",
            "--chdir", "/tmp", "/bin/sh", "-ec",
            "exec /browser serve --cdp --remote-debugging-pipe --no-first-page 3<&0 4>&1 </dev/null >/dev/null",
        ]
        with subprocess.Popen(command, cwd=work, env={"PATH": os.defpath, "HOME": "/tmp", "LANG": "C.UTF-8"},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as browser:
            try:
                compare(Pipe(browser), sock)
            finally:
                browser.stdin.close()
                try:
                    browser.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    browser.kill()


if __name__ == "__main__":
    main()
