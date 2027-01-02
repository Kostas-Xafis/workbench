"""Linux transport lab. No Workbench processes, credentials or board data."""
import argparse
import base64
import collections
import hashlib
import json
import os
from pathlib import Path
import select
import shlex
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parents[2] / "dist/workbench-blood-linux-x64/blood-browser"
PIN = "54abd7f0cb42145f693a6f00c7dc41aefec8b1a920459214084040d1412be7ef"
PAGE = """
document.body.style = 'font:16px sans-serif;margin:20px;background:#fafbfc';
document.body.innerHTML = '<h2>Example board</h2>' + Array.from({length:18}, (_, i) =>
  '<div style="background:white;border-bottom:1px solid #ccc;padding:9px;color:#234">' +
  '<b style="color:#008680">Project ' + i + '</b> &nbsp; Review the desktop release ' +
  ' &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp;  Open  &nbsp; &nbsp;  Yesterday </div>').join('');
true
"""


class Pipe:
    def __init__(self, process):
        self.process = process
        self.pending = bytearray()
        self.events = collections.deque()
        self.serial = 0
        self.session = None

    def read(self):
        deadline = time.monotonic() + 10
        while 0 not in self.pending:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.process.stdout], [], [], left)[0]:
                raise TimeoutError("Blood Browser did not respond")
            block = os.read(self.process.stdout.fileno(), 65536)
            if not block:
                raise RuntimeError("Browser exited early")
            self.pending.extend(block)
        message, _, self.pending = self.pending.partition(b"\0")
        return json.loads(message)

    def call(self, method, **params):
        self.serial += 1
        cmd = {"method": method, "params": params, "id": self.serial}
        if self.session:
            cmd["sessionId"] = self.session
        self.process.stdin.write(json.dumps(cmd).encode() + b"\0")
        self.process.stdin.flush()
        while True:
            msg = self.read()
            if msg.get("id") == self.serial:
                if "error" in msg:
                    raise ValueError(msg["error"])
                return msg["result"]
            if msg.get("method") == "Page.screencastFrame":
                self.events.append(msg)

    def frame(self):
        while True:
            msg = self.events.popleft() if self.events else self.read()
            if msg.get("method") == "Page.screencastFrame":
                params = msg["params"]
                self.call("Page.screencastFrameAck", sessionId=params["sessionId"])
                return params["data"]


def probe(pipe):
    target = pipe.call("Target.createTarget", url="about:blank")
    pipe.session = pipe.call("Target.attachToTarget", targetId=target["targetId"], flatten=True)["sessionId"]
    pipe.call("Page.enable")
    pipe.call("Emulation.setDeviceMetricsOverride", width=1280, height=800, deviceScaleFactor=1, mobile=False)
    if not pipe.call("Runtime.evaluate", expression=PAGE)["result"].get("value"):
        raise RuntimeError("Fixture failed")
    for method in ["Page.startScreencast", "Page.captureScreenshot"]:
        for fmt in ["raw", "rgba", "bgra"]:
            try:
                pipe.call(method, format=fmt)
            except ValueError as exc:
                print(method, fmt, exc, flush=True)
            else:
                raise RuntimeError("A raw format was accepted. Inspect the protocol first.")
    for fmt in ["jpeg", "png"]:
        pipe.call("Page.startScreencast", format=fmt, maxFramesInFlight=1)
        frame = pipe.frame()
        data = base64.b64decode(frame, validate=True)
        if not data.startswith({"jpeg": b"\xff\xd8", "png": b"\x89PNG"}[fmt]):
            raise RuntimeError("Unexpected image type")
        print(fmt, len(data), "encoded bytes,", len(frame), "base64 bytes", flush=True)
        pipe.call("Page.stopScreencast")
    return frame


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", type=Path, default=ENGINE)
    engine = parser.parse_args().engine.resolve()
    if hashlib.sha256(engine.read_bytes()).hexdigest() != PIN:
        raise SystemExit("Expected the pinned 0.1.14 Linux x64 build")
    command = [
        "bwrap", "--unshare-all", "--die-with-parent", "--new-session",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", "/etc/fonts", "/etc/fonts",
        "--ro-bind-try", "/var/cache/fontconfig", "/var/cache/fontconfig",
        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
        "--ro-bind", engine, "/browser", "--chdir", "/tmp",
        "/bin/sh", "-ec",
        "exec /browser serve --cdp --remote-debugging-pipe --no-first-page 3<&0 4>&1 </dev/null >/dev/null",
    ]
    with tempfile.TemporaryDirectory() as work:
        with subprocess.Popen(command, cwd=work, env={"PATH": os.defpath, "HOME": "/tmp", "LANG": "C.UTF-8"},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as browser:
            try:
                png = probe(Pipe(browser))
            finally:
                browser.stdin.close()
                try:
                    browser.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    browser.kill()
        flags = subprocess.check_output(["pkg-config", "--cflags", "--libs", "gdk-pixbuf-2.0"], text=True)
        binary = Path(work) / "handoff"
        subprocess.run(["cc", "-O2", "-Wall", "-Wextra", HERE / "handoff.c", "-o", binary,
                        *shlex.split(flags)], check=True)
        subprocess.run([binary], input=png.encode("ascii"), timeout=15, check=True)


if __name__ == "__main__":
    main()
