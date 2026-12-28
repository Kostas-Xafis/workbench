"""Desktop transfer boundaries and a real Blood Browser file/clipboard round trip."""
import base64
import io
import json
from pathlib import Path
import socketserver
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from transfers import CHUNK, Transfers, external_url, read_file, safe_name, save_download

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parents[1] / "dist/workbench-browser-linux-x64/blood-browser"


class TransferTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.host = Transfers(Mock(), Mock(), Mock())

    def test_external(self):
        uuid = "07ac1ebc-b571-480c-a26f-7cf8a8ae7efa"
        for good in ("https://example.org/a?b=c", "mailto:a@example.com", "http://192.168.1.1",
                     "claude://resume?session=" + uuid, "claude://claude.ai/epitaxy/local_" + uuid):
            self.assertTrue(external_url(good), good)
        for bad in ("javascript:void(0)", "http://user@example.com", "mailto:a%0d%0abc",
                    "file:///etc/hosts", "http://localhost:9000", "http://other.localhost./",
                    "http://127.1", "http://2130706433", "http://0x7f000001", "http://0",
                    "http://[::1]", "http://[::ffff:127.0.0.1]", "https://%31%32%37.0.0.1",
                    "claude://resume?session=" + uuid + "&more", "claude://other"):
            self.assertFalse(external_url(bad), bad)

    @patch("transfers.Gio.AppInfo.launch_default_for_uri")
    def test_gesture_budget_and_report_origin(self, launch):
        ok, no = Mock(), Mock()
        self.host.board_url = "http://127.0.0.1:9944"
        args = {"url": "/?solo#report/23"}
        self.host.command("transfer_open", args, ok, no)
        no.assert_called_once()
        launch.assert_not_called()
        self.host.gesture()
        self.host.command("transfer_open", args, ok, no)
        ok.assert_called_once_with(None)
        self.host.command("transfer_open", {"url": "https://example.com"}, ok, no)
        self.assertEqual(no.call_count, 2)
        self.host.gesture()
        self.host.command("transfer_open", args, ok, no)
        launch.assert_called_once_with("http://127.0.0.1:9944/?solo#report/23", None)
        with self.assertRaises(ValueError):
            self.host.open_link("//evil.example/?solo#report/23")

    def test_download(self):
        self.assertLessEqual(len(safe_name("α" * 250).encode()), 200)
        for name in ("..", "/a/b", "..\\.profile", "\x00"):
            result = safe_name(name)
            self.assertTrue(result and not result.startswith("."))
            self.assertNotRegex(result, r"[/\\\x00]")
        existing = self.directory / "another"
        existing.write_bytes(b"untouched")
        (self.directory / "secret.env").symlink_to(existing)
        saved = save_download(self.directory, ".secret.env", io.BytesIO(b"private"))
        self.assertEqual(saved, "secret (1).env")
        self.assertEqual(existing.read_bytes(), b"untouched")
        self.assertEqual((self.directory / saved).stat().st_mode & 0o777, 0o600)
        partial = io.BytesIO(b"incomplete")
        partial.length = 99
        with self.assertRaises(OSError):
            save_download(self.directory, "partial.db", partial)
        self.assertFalse((self.directory / "partial.db").exists())
        with self.assertRaises(ValueError):
            self.host.download({"path": "/api/data/backups/../../secret"}, Mock(), Mock())

    def test_socket_export(self):
        calls = []

        class Fake(socketserver.StreamRequestHandler):
            def handle(self):
                for line in self.rfile:
                    if line == b"\r\n":
                        break
                    calls.append(line)
                self.wfile.write(b'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n'
                                 b'Content-Disposition: attachment; filename="export.jsonl"\r\n\r\nTEST')

        self.host.socket_path = str(self.directory / "board.sock")
        with socketserver.UnixStreamServer(self.host.socket_path, Fake) as server:
            thread = threading.Thread(target=server.handle_request, daemon=True)
            thread.start()
            name = self.host.stream_export("/api/data/export", self.directory, "fallback")
            thread.join(2)
        self.assertEqual(name, "export.jsonl")
        self.assertEqual((self.directory / name).read_bytes(), b"TEST")
        self.assertIn(b"GET /api/data/export HTTP/1.1\r\n", calls)
        self.assertIn(b"Host: 127.0.0.1:24812\r\n", calls)

    def test_picker_data(self):
        image = self.directory / "example.png"
        image.write_bytes(b"not an image")
        with self.assertRaises(ValueError):
            read_file(image, False)
        data = b"\x89PNG\r\n\x1a\n" + bytes(CHUNK)
        image.write_bytes(data)
        offered = []
        self.host.offer([read_file(image, False)], offered.extend)
        self.assertEqual(offered[0]["name"], "example.png")
        token = offered[0]["id"]
        self.assertEqual(b"".join(base64.b64decode(self.host.chunk(token)) for _ in range(2)), data)
        with self.assertRaises(KeyError):
            self.host.chunk(token)

    @unittest.skipUnless(ENGINE.is_file(), "build the Linux browser package first")
    def test_desktop_visibility(self):
        script = """
        (() => {
            SCRIPT
            const events = [];
            document.addEventListener("visibilitychange", () => events.push(document.visibilityState));
            wbFocus(true);
            const active = document.hasFocus();
            wbFocus(false);
            wbVisible(false);
            wbVisible(false);
            const hidden = document.hidden;
            wbVisible(true);
            return [active, document.hasFocus(), hidden, document.hidden, events];
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text())
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", "<body>",
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [True, False, True, False, ["hidden", "visible"]])

    @unittest.skipUnless(ENGINE.is_file(), "build the Linux browser package first")
    def test_snapshot_skips_unchanged_records(self):
        script = """
        (async () => {
            const keep = {wrote: new Map([["inbox","v1"]])};
            const calls = [];
            let keptSave = async () => {}, keptForget = async () => {};
            const keptStore = async () => ({getAll() {
                calls.push("read");
                return {result: [], set onsuccess(fn) { fn(); }};
            }});
            window.wbNative = message => {
                const {id, command, args} = JSON.parse(message);
                if (command === "snapshot_write") calls.push(args.data || "clear");
                window.wbReply(id, true);
            };
            SCRIPT
            window.dispatchEvent(new Event("load"));
            await keptSave();
            await keptSave();
            keep.wrote.set("inbox","v2");
            await keptSave();
            await keptForget();
            await keptSave();
            return calls;
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text().replace("/*PROFILE*/false", "true"))
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", "<body>",
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), ["read", "[]", "read", "[]", "clear", "read", "[]"])

    @unittest.skipUnless(ENGINE.is_file(), "build the Linux browser package first")
    def test_report_boundary(self):
        script = """
        (() => {
            const calls = [];
            window.wbDesktopInvoke = async (...args) => { calls.push(args); };
            window.state = {report:{id:123}};
            let message;
            window.addEventListener = (name, fn) => { if (name === "message") message = fn; };
            SCRIPT
            const frame = document.getElementById("r-frame");
            frame.focus();
            const post = (body, origin = "null", source = frame.contentWindow) =>
                message({source, origin, data:{wbTransfer:1, report:"/r/123", ...body}});
            post({url:"https://example.org/"});
            post({name:"x.csv", base64:"YQ==", path:"/api/data/export"});
            post({url:"claude://resume?session=evil"});
            post({url:"https://example.org/2", report:"/r/124"});
            post({url:"https://example.org/3"}, location.origin);
            post({url:"https://example.org/4"}, "null", window);
            return calls;
        })()
        """.replace("SCRIPT", (HERE / "transfers.js").read_text())
        html = '<body><iframe id="r-frame" data-src="/r/123" title="Report" tabindex="0"></iframe>'
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [
            ["transfer_open", {"url": "https://example.org/"}],
            ["transfer_download", {"name": "x.csv", "base64": "YQ=="}],
        ])

    @unittest.skipUnless(ENGINE.is_file(), "build the Linux browser package first")
    def test_browser_events(self):
        script = """
        (async () => {
            const events = {};
            window.wbDesktopInvoke = async (name, args) => {
                events[name] = args;
                if (name === "transfer_choose") return [{id:"x", name:"file.csv", type:"text/csv", size:3}];
                if (name === "transfer_chunk") return "YWJj";
            };
            SCRIPT
            const input = document.querySelector("input");
            input.onchange = async () => { events.csv = await input.files[0].text(); };
            input.click();
            await navigator.clipboard.writeText("Ελληνικά");
            document.querySelector("a").click();
            const file = document.createElement("a");
            file.href = URL.createObjectURL(new Blob(["abc"]));
            file.download = "test.env";
            file.click();
            const target = document.querySelector(".rd");
            target.addEventListener("paste", e => events.paste = e.clipboardData.files[0].name);
            target.addEventListener("drop", e => events.drop = e.dataTransfer.files[0].name);
            const batch = [{id:"img", name:"pic.png", size:3, type:"image/png"}];
            await window.wbDesktopFiles(batch, null);
            await window.wbDesktopFiles(batch, [5, 6]);
            await new Promise(resolve => setTimeout(resolve, 50));
            return events;
        })()
        """.replace("SCRIPT", (HERE / "transfers.js").read_text())
        html = ('<body style="margin:0"><form class="rd"><input type=file accept=".csv">'
                '<a href="https://example.org/" target="_blank">Example</a></form>')
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        events = json.loads(output)
        self.assertTrue(events["transfer_choose"]["csv"])
        self.assertEqual(events["csv"], "abc")
        self.assertEqual(events["transfer_copy"]["text"], "Ελληνικά")
        self.assertEqual(events["transfer_open"]["url"], "https://example.org/")
        self.assertEqual(events["transfer_download"], {"name": "test.env", "base64": "YWJj"})
        self.assertEqual(events["paste"], "pic.png")
        self.assertEqual(events["drop"], "pic.png")


if __name__ == "__main__":
    unittest.main()
