"""Run only via test:browser in an isolated X display with the packaged demo."""
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import tempfile
import threading
import time

if os.getenv("WB_BROWSER_TEST_DISPLAY") != "1":
    raise SystemExit("Use bun run test:browser to isolate mouse and keyboard events in Xvfb.")

package = Path(os.environ.get("WB_BROWSER_DIST",
                              Path(__file__).resolve().parents[2] / "dist/workbench-blood-linux-x64"))
app = package / "workbench-browser"
with app.open("rb") as binary:
    assert binary.read(4) == b"\x7fELF", "The desktop host must be a native executable."
assert not list(package.glob("*.py")), "The package still contains Python runtime modules."
for args in (["--hidden"], ["--port", "0"], ["--port", "65536"], ["--live", "--port", "1"]):
    result = subprocess.run([app, *args], capture_output=True, timeout=5)
    assert result.returncode == 2, (args, result.stderr)


def xdo(*args):
    return subprocess.check_output(["xdotool", *args], text=True, timeout=5).strip()


def api(port, path, method="GET", data=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request(method, path, json.dumps(data) if data else None, {"Content-Type": "application/json"})
        response = conn.getresponse()
        assert 200 <= response.status < 300, (method, path, response.status)
        return json.load(response)
    finally:
        conn.close()


def item(port):
    return api(port, "/api/items/1")


with subprocess.Popen([app], stdout=subprocess.PIPE, text=True) as window:
    try:
        assert select.select([window.stdout], [], [], 12)[0], "no demo address"
        line = window.stdout.readline().strip()
        assert line.startswith("Temporary Workbench on http://127.0.0.1:"), line
        port = int(line.rsplit(":", 1)[1])
        assert item(port)["title"] == "When should the morning digest arrive?"
        assert Path(f"/proc/{window.pid}/exe").samefile(app), "Host delegated to a runtime."
        wid = xdo("search", "--all", "--sync", "--onlyvisible", "--pid", str(window.pid), "--name", "Temporary demo")
        xdo("windowfocus", wid)
        # 1280x800 logical pixels. Focus the free-form answer and submit it through the page.
        time.sleep(1)
        expected = os.getenv("WB_BROWSER_EXPECT_SURFACE")
        if expected in ("0", "1"):
            mapped = "memfd:workbench-rgba" in Path(f"/proc/{window.pid}/maps").read_text()
            assert mapped == (expected == "1"), "Unexpected GTK frame transport"
            print("Verified GTK frame transport", "RGBA" if mapped else "PNG")
        if screenshot := os.getenv("WB_BROWSER_SCREENSHOT"):
            import gi
            gi.require_version("Gdk", "3.0")
            from gi.repository import Gdk
            root = Gdk.get_default_root_window()
            image = Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height())
            image.savev(screenshot, "png", [], [])
        xdo("mousemove", "680", "573", "click", "1", "type", "--delay", "25", "After breakfast")
        xdo("mousemove", "1144", "620", "click", "1")
        for _ in range(50):
            if item(port)["answer"] == "After breakfast":
                break
            time.sleep(.1)
        else:
            raise AssertionError("The page did not save the typed answer.")
        xdo("mousemove", "64", "105", "click", "1", "windowsize", wid, "990", "640")
        time.sleep(.5)
        geometry = dict(line.split("=", 1) for line in xdo("getwindowgeometry", "--shell", wid).splitlines())
        xdo("mousemove", "--window", wid, "28", str(int(geometry["HEIGHT"]) - 26), "sleep", ".1", "click", "1")
        # Settings used to hide the board header until search was focused.
        time.sleep(.5)
        xdo("mousemove", "--window", wid, str(int(geometry["WIDTH"]) - 26), "26", "sleep", ".1", "click", "1")
        assert window.wait(timeout=5) == 0
    finally:
        if window.poll() is None:
            window.kill()


class Moved(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(self.path)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"app":"workbench","moved":"https://example.invalid"}')


with HTTPServer(("127.0.0.1", 0), Moved) as server:
    server.requests = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        result = subprocess.run([app, "--port", str(server.server_port)], capture_output=True, timeout=5)
        assert result.returncode and b"Cloud pairing is disabled" in result.stderr
        assert server.requests == ["/api/ping"]
    finally:
        server.shutdown()
print("Saved the exact answer on the temporary board and rejected a cloud handoff on --port.")


def title_pixels():
    # The detail heading is replaced after an incoming change. Sample the
    # right half of the title, where the short replacement has no ink.
    from gi.repository import Gdk
    pix = Gdk.pixbuf_get_from_window(Gdk.get_default_root_window(), 835, 120, 330, 40)
    return sum(v < 110 for v in pix.get_pixels()[::pix.get_n_channels()])


def paired_window(home, port):
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("Gtk", "3.0")
    gi.require_version("GdkX11", "3.0")
    from gi.repository import GdkX11, Gtk
    # The upstream and the desktop must have separate profiles. Creating a
    # pairing beside the upstream DB would instruct that server to exit.
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        local_port = reserve.getsockname()[1]
    env = dict(os.environ, WB_APP_DB=str(home / "local.db"), WB_PORT=str(local_port))
    Path(env["WB_APP_DB"] + ".sync.json").write_text(json.dumps({
        "url": f"http://127.0.0.1:{port}", "token": "test-device", "device": "smoke", "since": "test"
    }))
    # More than ten items suppress the first-use guide.
    for i in range(10):
        api(port, "/api/items", "POST", {"title": f"Work {i}", "project": "notes", "kind": "task"})
    with subprocess.Popen([app, "--live"], env=env) as window:
        try:
            wid = xdo("search", "--all", "--sync", "--onlyvisible", "--pid", str(window.pid), "--name", "Live board")
            xdo("windowfocus", wid)
            time.sleep(1.2)
            assert title_pixels() > 200, "Missing initial decision"
            # Keep the board visible behind another focused window. Continuous
            # capture must be off, but a live change should still be painted.
            other = Gtk.Window()
            other.set_default_size(60, 40)
            other.show_all()
            other.get_display().sync()
            other_id = str(GdkX11.X11Window.get_xid(other.get_window()))
            xdo("windowfocus", other_id)
            time.sleep(.65)
            assert xdo("getwindowfocus") == other_id
            # Faster than the 10-second fallback poll. No manual refresh.
            api(port, "/api/items/1", "PATCH", {"title": "Breakfast?"})
            for _ in range(40):
                time.sleep(.1)
                if title_pixels() < 30:
                    break
            else:
                raise AssertionError("Incoming WebSocket edit did not repaint the page.")
            assert xdo("getwindowfocus") == other_id
            xdo("windowfocus", wid)
            other.destroy()
            # Let focused capture idle, then make sure the first input wakes it.
            time.sleep(6.3)
            # The incoming title edit adds a history entry above the answer box.
            xdo("mousemove", "680", "653", "click", "1", "type", "--delay", "25", "Nine")
            xdo("mousemove", "1144", "697", "click", "1")
            for _ in range(40):
                if item(port)["answer"] == "Nine":
                    break
                time.sleep(.1)
            else:
                raise AssertionError("No edit arrived from the paired desktop.")
            xdo("key", "ctrl+plus")
            time.sleep(.4)
            profile = Path.home() / ".config/workbench-browser"
            for _ in range(110):
                cache = next(profile.glob("*.kept"), None)
                if cache:
                    break
                time.sleep(.1)
            assert cache and cache.stat().st_mode & 0o777 == 0o600
            keys = {record["key"] for record in json.loads(cache.read_text())}
            assert {"about", "/api/projects", "/api/items?bodies=open&view=board"} <= keys
            assert not keys.intersection({"/api/vault", "/api/items", "/api/sources"})
            # Leaving the simulated shared board should restart on the local
            # database, with a different renderer and the same visible window.
            Path(env["WB_APP_DB"] + ".sync.json").unlink()
            local = subprocess.check_output(["xdotool", "search", "--all", "--sync", "--onlyvisible",
                "--pid", str(window.pid), "--name", "Local board"], text=True, timeout=12).strip()
            xdo("windowfocus", local)
            info = api(local_port, "/api/ping")
            assert info["db"] == env["WB_APP_DB"] and not info.get("moved")
            assert not cache.exists(), "The previous device's board cache survived unpairing."
            time.sleep(.6)
            xdo("key", "ctrl+q")
            assert window.wait(timeout=5) == 0
            prefs = profile / "window.json"
            assert json.loads(prefs.read_text())["zoom"] == 1.1
            assert item(port)["answer"] == "Nine", "Closing desktop stopped the borrowed board."
        finally:
            if window.poll() is None:
                window.terminate()


with tempfile.TemporaryDirectory() as folder:
    home = Path(folder)
    env = dict(HOME=folder, WB_DB=str(home / "demo.db"), WB_PORT="0", PATH=os.defpath)
    with subprocess.Popen([app.with_name("gateway"), "--demo"], env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as upstream:
        try:
            assert select.select([upstream.stdout], [], [], 10)[0], "no test board"
            paired_window(home, int(upstream.stdout.readline()))
        finally:
            upstream.stdin.close()
            upstream.wait(timeout=5)
print("A paired window received a change, saved an answer, followed unpairing and persisted zoom.")
