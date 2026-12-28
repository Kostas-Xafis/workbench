"""Run only via test:browser in an isolated X display with the packaged demo."""
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import select
import subprocess
import threading
import time

if os.getenv("WB_BROWSER_TEST_DISPLAY") != "1":
    raise SystemExit("Use bun run test:browser to isolate mouse and keyboard events in Xvfb.")

app = Path(__file__).resolve().parents[2] / "dist/workbench-browser-linux-x64/workbench-browser"


def xdo(*args):
    return subprocess.check_output(["xdotool", *args], text=True, timeout=5).strip()


def item(port):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", "/api/items/1")
        return json.load(conn.getresponse())
    finally:
        conn.close()


with subprocess.Popen([app], stdout=subprocess.PIPE, text=True) as window:
    try:
        assert select.select([window.stdout], [], [], 12)[0], "no demo address"
        line = window.stdout.readline().strip()
        assert line.startswith("Temporary Workbench on http://127.0.0.1:"), line
        port = int(line.rsplit(":", 1)[1])
        assert item(port)["title"] == "When should the morning digest arrive?"
        wid = xdo("search", "--sync", "--onlyvisible", "--pid", str(window.pid), "--name", "Temporary demo")
        xdo("windowfocus", wid)
        # 1280x800 logical pixels. Focus the free-form answer and submit it through the page.
        time.sleep(1)
        xdo("mousemove", "680", "530", "click", "1", "type", "--delay", "25", "After breakfast")
        xdo("mousemove", "1144", "577", "click", "1")
        for _ in range(50):
            if item(port)["answer"] == "After breakfast":
                break
            time.sleep(.1)
        else:
            raise AssertionError("The page did not save the typed answer.")
        xdo("mousemove", "64", "105", "click", "1", "windowsize", wid, "990", "640")
        time.sleep(.5)
        xdo("key", "ctrl+q")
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
print("Saved the exact answer on the temporary board and rejected a cloud board.")
