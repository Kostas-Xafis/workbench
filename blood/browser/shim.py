#!/usr/bin/python3
"""A single Workbench page in Blood Browser, over its private CDP pipe."""
import argparse
import base64
import contextlib
import http.client
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk

try:
    from gi.repository import GLibUnix
except ImportError:  # Older GLib
    GLibUnix = None

HERE = Path(__file__).resolve().parent
MASK = Gdk.ModifierType


@contextlib.contextmanager
def child(args, home, **settings):
    # Give the server and renderer separate homes and no inherited credentials.
    env = {"HOME": str(home), "PATH": os.defpath, "LANG": "C.UTF-8", **settings}
    with subprocess.Popen(args, cwd=home, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, bufsize=0) as proc:
        try:
            yield proc
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()


def check_board(port):
    # No redirect following, pairing links, browser profile or cloud token.
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
        conn.request("GET", "/api/ping")
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("Expected a local Workbench server.")
        info = json.loads(response.read(16384))
        if not isinstance(info, dict) or info.get("app") != "workbench" or "moved" in info:
            raise ValueError("Only local Workbench boards are supported. Cloud pairing is disabled.")


class Browser:
    def __init__(self, process, port, demo):
        self.reader, self.writer = process.stdout.fileno(), process.stdin.fileno()
        for fd in (self.reader, self.writer):
            os.set_blocking(fd, False)
        self.pending = {}
        self.sequence = 0
        self.incoming, self.outgoing = bytearray(), bytearray()
        self.session = None
        self.size = None
        self.failed = False
        label = "Temporary demo" if demo else f"Local port {port}"
        self.window = Gtk.Window(title=f"Workbench · Blood Browser · {label}")
        self.window.set_default_size(1280, 800)
        self.window.connect("destroy", Gtk.main_quit)
        self.window.connect("key-press-event", self.key)
        self.window.connect("key-release-event", self.key)

        # Overlay children don't force the window to stay as large as the last frame.
        overlay = Gtk.Overlay()
        area = Gtk.EventBox()
        overlay.add(area)
        self.image = Gtk.Image(halign=Gtk.Align.START, valign=Gtk.Align.START)
        overlay.add_overlay(self.image)
        overlay.set_overlay_pass_through(self.image, True)
        self.window.add(overlay)
        area.add_events(Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.SMOOTH_SCROLL_MASK |
                        Gdk.EventMask.SCROLL_MASK | Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK)
        area.connect("size-allocate", self.resize)
        for event in ("button-press-event", "button-release-event", "motion-notify-event", "scroll-event"):
            area.connect(event, self.mouse)
        self.window.show_all()
        GLib.io_add_watch(self.reader, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.read)
        self.url = f"http://127.0.0.1:{port}/#inbox"
        self.startup = GLib.timeout_add_seconds(15, self.fail, "no frame received")
        self.send("Target.createTarget", self.attach, url="about:blank")

    def fail(self, reason):
        print(f"Blood Browser stopped: {reason}", file=sys.stderr)
        self.failed = True
        Gtk.main_quit()
        return False

    def send(self, method, callback=None, **params):
        self.sequence += 1
        message = {"id": self.sequence, "method": method, "params": params}
        if self.session:
            message["sessionId"] = self.session
        if callback:
            self.pending[self.sequence] = callback
        if not self.outgoing:
            GLib.io_add_watch(self.writer, GLib.PRIORITY_DEFAULT, GLib.IO_OUT, self.write)
        self.outgoing.extend(json.dumps(message).encode() + b"\0")

    def write(self, fd, condition):
        try:
            del self.outgoing[:os.write(fd, self.outgoing)]
        except BlockingIOError:
            return True
        except OSError as error:
            return self.fail(error)
        return bool(self.outgoing)

    def read(self, fd, condition):
        try:
            data = os.read(fd, 65536)
            if not data:
                return self.fail("closed debugging pipe")
            self.incoming.extend(data)
            while (end := self.incoming.find(0)) >= 0:
                msg = json.loads(self.incoming[:end])
                del self.incoming[:end + 1]
                if "error" in msg:
                    return self.fail(msg["error"]["message"])
                if msg.get("method") == "Page.screencastFrame":
                    self.frame(msg["params"])
                elif callback := self.pending.pop(msg.get("id"), None):
                    callback(msg["result"])
        except BlockingIOError:
            return True
        except (OSError, ValueError, KeyError, GLib.Error) as error:
            return self.fail(error)
        return True

    def attach(self, result):
        self.send("Target.attachToTarget", self.navigate, targetId=result["targetId"], flatten=True)

    def navigate(self, result):
        self.session = result["sessionId"]
        self.send("Page.enable")
        self.metrics()
        self.send("Page.navigate", url=self.url)
        self.send("Page.startScreencast", format="png")

    def frame(self, params):
        if self.startup:
            GLib.source_remove(self.startup)
            self.startup = None
        loader = GdkPixbuf.PixbufLoader.new_with_type("png")
        loader.write(base64.b64decode(params["data"]))
        loader.close()
        self.image.set_from_pixbuf(loader.get_pixbuf())
        self.send("Page.screencastFrameAck", sessionId=params["sessionId"])

    def resize(self, area, allocation):
        size = (allocation.width, allocation.height)
        if self.size != size:
            self.size = size
            self.metrics()

    def metrics(self):
        if self.session and self.size:
            self.send("Emulation.setDeviceMetricsOverride", width=self.size[0], height=self.size[1],
                      deviceScaleFactor=1, mobile=False)

    @staticmethod
    def modifiers(state):
        return sum(bit for flag, bit in ((MASK.MOD1_MASK, 1), (MASK.CONTROL_MASK, 2),
                                         (MASK.META_MASK, 4), (MASK.SHIFT_MASK, 8)) if state & flag)

    def mouse(self, area, event):
        if not self.session:
            return False
        args = dict(x=event.x, y=event.y, modifiers=self.modifiers(event.state))
        buttons = sum(bit for mask, bit in ((MASK.BUTTON1_MASK, 1), (MASK.BUTTON2_MASK, 4),
                                            (MASK.BUTTON3_MASK, 2)) if event.state & mask)
        if event.type == Gdk.EventType.SCROLL:
            smooth, dx, dy = event.get_scroll_deltas()
            if not smooth:
                dx, dy = [(0, -1), (0, 1), (-1, 0), (1, 0)][event.direction]
            args.update(type="mouseWheel", deltaX=dx * 80, deltaY=dy * 80)
        elif event.type == Gdk.EventType.MOTION_NOTIFY:
            args.update(type="mouseMoved", buttons=buttons)
        elif event.type in (Gdk.EventType.BUTTON_PRESS, Gdk.EventType.BUTTON_RELEASE) and 1 <= event.button <= 3:
            press = event.type == Gdk.EventType.BUTTON_PRESS
            button, bit = [("left", 1), ("middle", 4), ("right", 2)][event.button - 1]
            args.update(type="mousePressed" if press else "mouseReleased", button=button,
                        buttons=buttons | bit if press else buttons & ~bit, clickCount=1)
        else:
            return False
        self.send("Input.dispatchMouseEvent", **args)
        return True

    def key(self, window, event):
        down = event.type == Gdk.EventType.KEY_PRESS
        ctrl = bool(event.state & MASK.CONTROL_MASK)
        name = Gdk.keyval_name(event.keyval)
        if ctrl and name == "q":
            Gtk.main_quit()
            return True
        if not self.session:
            return False
        if ctrl and name in ("r", "v"):
            if down and name == "r":
                self.send("Page.reload")
            elif down:
                Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).request_text(self.paste, None)
            return True
        char = chr(Gdk.keyval_to_unicode(event.keyval))
        special = {"Return": ("Enter", 13), "KP_Enter": ("Enter", 13), "Escape": ("Escape", 27),
                   "BackSpace": ("Backspace", 8), "Delete": ("Delete", 46), "Tab": ("Tab", 9),
                   "ISO_Left_Tab": ("Tab", 9), "Left": ("ArrowLeft", 37), "Right": ("ArrowRight", 39),
                   "Up": ("ArrowUp", 38), "Down": ("ArrowDown", 40), "Home": ("Home", 36),
                   "End": ("End", 35), "Page_Up": ("PageUp", 33), "Page_Down": ("PageDown", 34)}
        if name in special:
            key, vk = special[name]
            code = key
        elif char.isprintable():
            key, vk = char, ord(char.upper()[0]) if char.isascii() else 0
            code = "Space" if char == " " else char
            if char.isascii() and char.isalnum():
                code = ("Digit" if char.isdigit() else "Key") + char.upper()
        else:
            return False
        text = char if down and not ctrl and (char.isprintable() or key == "Enter") else ""
        self.send("Input.dispatchKeyEvent", type="keyDown" if down else "keyUp", key=key, code=code,
                  windowsVirtualKeyCode=vk, modifiers=self.modifiers(event.state), text=text)
        return True

    def paste(self, clipboard, text, data):
        if text:
            self.send("Input.insertText", text=text)


def main():
    parser = argparse.ArgumentParser(description="Workbench in Blood Browser. Opens a disposable demo by default.")
    parser.add_argument("--port", type=int, help="edit a running local Workbench board on 127.0.0.1 instead")
    args = parser.parse_args()
    if args.port is not None and not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not Gdk.Display.get_default():
        parser.error("opening a window requires a graphical desktop")
    with contextlib.ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="workbench-browser-")))
        port = args.port
        if port is None:
            home = root / "board"
            home.mkdir()
            demo = stack.enter_context(child([HERE / "demo"], home, WB_PORT="0", WB_DB=str(home / "demo.db")))
            if not select.select([demo.stdout], [], [], 10)[0]:
                raise TimeoutError("The temporary Workbench server did not start.")
            port = int(demo.stdout.readline())
            print(f"Temporary Workbench on http://127.0.0.1:{port}", flush=True)
        check_board(port)
        home = root / "renderer"
        home.mkdir()
        # Blood Browser reserves fds 3 and 4 for NUL-delimited CDP. Keep logs off the pipe.
        engine = stack.enter_context(child([
            "/bin/sh", "-c", 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', "cdp",
            HERE / "blood-browser", "serve", "--cdp", "--remote-debugging-pipe", "--no-first-page",
        ], home))
        browser = Browser(engine, port, args.port is None)
        add_signal = GLibUnix.signal_add if GLibUnix else GLib.unix_signal_add
        for sig in (signal.SIGINT, signal.SIGTERM):
            add_signal(GLib.PRIORITY_DEFAULT, sig, Gtk.main_quit)
        Gtk.main()
        return int(browser.failed)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, http.client.HTTPException) as error:
        sys.exit(f"Could not open Workbench: {error}")
