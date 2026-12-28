#!/usr/bin/python3 -B
"""A single Workbench page in Blood Browser, over its private CDP pipe."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
import time

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk

try:
    from gi.repository import GLibUnix
except ImportError:  # Older GLib
    GLibUnix = None

from desktop import Desktop, FrameStream, activate_existing, install_launcher, _write
from session import HERE, ORIGIN, session
from transfers import Transfers
from updates import Updates

MASK = Gdk.ModifierType
EXECUTABLE = Path(__file__).resolve()
MAX_SNAPSHOT = 8 * 1024 * 1024


class Browser:
    def __init__(self, process, gateway, info, socket, args, profile):
        self.gateway, self.info = gateway, info
        self.context = None
        self.level = 1.
        self.main_frame = None
        self.preferences = None
        self.snapshot = None
        prefs = "{}"
        if profile:
            board = hashlib.sha256(str(info.get("profile") or info["origin"]).encode()).hexdigest()
            self.preferences = profile / (board + ".json")
            self.snapshot = profile / (board + ".kept")
            try:
                prefs = json.dumps(json.loads(self.preferences.read_text()))
            except (OSError, ValueError):
                pass
        self.script = (HERE / "bridge.js").read_text().replace("/*TRANSFERS*/", (HERE / "transfers.js").read_text())
        self.script = self.script.replace("/*PROFILE*/false", json.dumps(bool(profile)), 1)
        self.script = self.script.replace("/*PREFERENCES*/{}", prefs, 1)
        self.script = (HERE / "report-transfers.js").read_text() + "\n" + self.script
        self.reader, self.writer = process.stdout.fileno(), process.stdin.fileno()
        for fd in (self.reader, self.writer):
            os.set_blocking(fd, False)
        self.pending = {}
        self.sequence = 0
        self.incoming, self.outgoing = bytearray(), bytearray()
        self.session = None
        self.size = None
        self.failure = None
        self.switching = self.restart = False
        label = "Temporary demo"
        if args.port:
            label = f"Local port {args.port}"
        elif args.live:
            label = "Live board" if info["cloud"] else "Local board"
        self.window = Gtk.Window(title=f"Workbench · Blood Browser · {label}")
        self.window.set_default_size(1280, 800)
        self.window.set_size_request(480, 400)
        self.compose = Gtk.IMContextSimple()
        self.composing = False
        self.compose.connect("commit", self.commit_text)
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
        self.transfers = Transfers(self.window, self.emit, self.evaluate)
        self.transfers.socket_path = socket
        self.transfers.board_url = info["origin"]
        self.desktop = Desktop(self.window, EXECUTABLE, profile, self.emit, self.go, self.zoom, args.hidden)
        self.updates = Updates(profile, info["version"], self.emit, self.desktop.set_update)
        self.zoom(self.desktop.level)
        self.frames = FrameStream(self.send)
        self.minimized = False
        self.window.connect("window-state-event", self.window_state)
        self.window.connect("notify::is-active", lambda *_: self.focus())
        self.window.connect("map", lambda *_: self.visibility())
        self.window.connect("unmap", lambda *_: self.visibility())
        if args.live and info["server"] == "owned":
            self.desktop.set_lan(info["lan"], self.toggle_lan)
        self.desktop.show()
        GLib.io_add_watch(gateway.stdout.fileno(), GLib.PRIORITY_DEFAULT,
                          GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.control)
        GLib.io_add_watch(self.reader, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.read)
        self.url = ORIGIN + "/" + ("" if args.live else "#inbox")
        self.startup = GLib.timeout_add_seconds(15, self.fail, "no frame received")
        self.send("Target.createTarget", self.attach, url="about:blank")

    def toggle_lan(self, enabled):
        self.gateway.stdin.write(json.dumps({"lan": enabled}).encode() + b"\n")

    def control(self, fd, condition):
        line = self.gateway.stdout.readline(8192)
        if not line:
            return self.fail("Lost the connection to the desktop gateway.")
        status = json.loads(line)
        if status.get("changed"):
            if self.snapshot:
                try:
                    self.snapshot.unlink(missing_ok=True)
                except OSError as exc:
                    print(f"Could not remove the previous board cache: {exc}", file=sys.stderr)
            if status.get("switching"):
                self.switching = True
                self.show_after_switch = self.window.get_visible()
                self.context = None
                self.image.clear()
                self.window.hide()
                return True
            if self.switching and status.get("restart"):
                self.restart = True
                Gtk.main_quit()
                return False
            self.window.hide()
            return self.fail(status["error"])
        if "server" in status:
            self.info["server"] = status["server"]
        if "lan" in status:
            self.desktop.set_lan(status["lan"], self.toggle_lan if self.info["server"] == "owned" else None)
        if status.get("error"):
            self.evaluate("toast(" + json.dumps(status["error"]) + ")")
        return True

    def go(self, fragment):
        self.evaluate("location.hash = " + json.dumps(fragment))

    def focus(self):
        self.evaluate("window.wbFocus?.(" + json.dumps(self.window.is_active()) + ")")
        if self.session and not self.startup:
            self.frames.update(self.window.get_mapped() and not self.minimized, self.window.is_active())

    def window_state(self, window, event):
        if event.changed_mask & Gdk.WindowState.ICONIFIED:
            self.minimized = bool(event.new_window_state & Gdk.WindowState.ICONIFIED)
            self.visibility()
        return False

    def visibility(self):
        visible = self.window.get_mapped() and not self.minimized
        self.evaluate("window.wbVisible?.(" + json.dumps(visible) + ")")
        self.focus()
        if not visible:
            self.image.clear()

    def evaluate(self, script):
        if self.context is not None:
            self.send("Runtime.evaluate", expression=script, contextId=self.context)

    def emit(self, name, payload):
        self.evaluate("window.wbEvent?.(..." + json.dumps([name, payload]) + ")")

    def command(self, params):
        if not self.context or params.get("executionContextId") != self.context or params.get("name") != "wbNative":
            return
        try:
            request = json.loads(params["payload"])
        except (ValueError, TypeError):
            return
        if not isinstance(request, dict) or type(request.get("id")) is not int:
            return
        context = self.context

        def reply(ok, value):
            if context == self.context:
                self.evaluate("window.wbReply?.(..." + json.dumps([request["id"], ok, value]) + ")")

        def resolve(value=None):
            reply(True, value)

        def reject(message):
            reply(False, str(message))

        name, args = request.get("command"), request.get("args")
        if not isinstance(name, str) or not isinstance(args, dict):
            return reject("Invalid desktop command.")
        try:
            if name in ("update_auto", "update_install") or (name == "autostart" and "on" in args):
                self.transfers.require_gesture()
            if name == "idle":
                if self.frames.visible and self.window.is_active():
                    self.frames.update(True, not args.get("on"))
                resolve()
            elif name == "repaint":
                self.frames.refresh()
                resolve()
            elif name == "app_info":
                resolve({k: self.info[k] for k in ("version", "server", "port")})
            elif name == "snapshot_read" and self.snapshot:
                if self.snapshot.exists():
                    stat = self.snapshot.stat()
                    if stat.st_size <= MAX_SNAPSHOT and 0 <= time.time() - stat.st_mtime < 14 * 86400:
                        return resolve(self.snapshot.read_text())
                    self.snapshot.unlink()
                resolve()
            elif name == "snapshot_write" and self.snapshot:
                data = args.get("data")
                if isinstance(data, str) and 0 < len(data.encode()) <= MAX_SNAPSHOT:
                    _write(self.snapshot, data)
                else:
                    self.snapshot.unlink(missing_ok=True)
                resolve()
            elif name == "preferences":
                if self.preferences and len(params["payload"]) < 2 * 1024 * 1024:
                    _write(self.preferences, json.dumps({k:v for k,v in args.items()
                                                         if k.startswith("wb.") and isinstance(v,str)}))
                resolve()
            elif name == "count" and (args.get("count") is None or type(args["count"]) is int):
                self.desktop.set_count(None if args.get("count") is None else max(0, args["count"]))
                resolve()
            elif name.startswith("transfer_"):
                self.transfers.command(name, args, resolve, reject)
            elif name.startswith("update_"):
                self.updates.command(name, args, resolve, reject)
            elif name in ("autostart", "zoom_level", "zoom", "notify"):
                resolve(self.desktop.command(name, args))
            else:
                reject("Unsupported desktop command.")
        except (OSError, ValueError, KeyError, TypeError, GLib.Error) as exc:
            reject(exc)

    def event(self, method, params):
        if self.switching:
            return
        if method == "Page.screencastFrame":
            self.frame(params)
        elif method == "Page.frameNavigated":
            frame = params["frame"]
            if "parentId" not in frame:
                self.context = None
                self.main_frame = frame["id"] if frame["url"].split("?")[0].split("#")[0] == ORIGIN + "/" else None
                if not self.main_frame and frame["url"] != "about:blank":
                    self.send("Page.navigate", url=self.url)
        elif method == "Runtime.executionContextCreated":
            ctx = params["context"]
            aux = ctx.get("auxData", {})
            if self.main_frame and aux.get("frameId") == self.main_frame and aux.get("isDefault") and ctx["origin"] == ORIGIN:
                self.context = ctx["id"]
        elif method == "Runtime.executionContextDestroyed" and params.get("executionContextId") == self.context:
            self.context = None
        elif method == "Runtime.bindingCalled":
            self.command(params)
        elif method == "Page.loadEventFired":
            self.visibility()
        elif method == "Inspector.targetCrashed":
            self.fail("The renderer crashed.")

    def fail(self, reason):
        print(f"Blood Browser stopped: {reason}", file=sys.stderr)
        self.failure = str(reason)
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
                    # A queued focus or notification can race a page reload.
                    if msg["error"].get("code") == -32000 and "Cannot find context" in msg["error"]["message"]:
                        self.pending.pop(msg.get("id"), None)
                        continue
                    return self.fail(msg["error"]["message"])
                if "method" in msg and msg.get("sessionId") == self.session:
                    self.event(msg["method"], msg.get("params", {}))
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
        self.send("Runtime.enable")
        self.send("Runtime.addBinding", name="wbNative")
        self.send("Page.addScriptToEvaluateOnNewDocument", source=self.script)
        self.metrics()
        self.send("Page.navigate", url=self.url)
        self.frames.set_running(True)

    def frame(self, params):
        if self.startup:
            GLib.source_remove(self.startup)
            self.startup = None
            self.visibility()
        if self.window.get_mapped() and not self.minimized:
            self.display(params["data"])
        self.send("Page.screencastFrameAck", sessionId=params["sessionId"])

    def display(self, data):
        loader = GdkPixbuf.PixbufLoader.new_with_type("png")
        loader.write(base64.b64decode(data))
        loader.close()
        self.image.set_from_pixbuf(loader.get_pixbuf())

    def resize(self, area, allocation):
        size = (allocation.width, allocation.height)
        if self.size != size:
            self.size = size
            self.metrics()

    def zoom(self, level):
        self.transfers.scale = self.level = level
        self.metrics()

    def metrics(self):
        if self.session and self.size:
            self.send("Emulation.setDeviceMetricsOverride", width=round(self.size[0] / self.level),
                      height=round(self.size[1] / self.level), deviceScaleFactor=self.level, mobile=False)
            self.frames.refresh()

    @staticmethod
    def modifiers(state):
        return sum(bit for flag, bit in ((MASK.MOD1_MASK, 1), (MASK.CONTROL_MASK, 2),
                                         (MASK.META_MASK, 4), (MASK.SHIFT_MASK, 8)) if state & flag)

    def mouse(self, area, event):
        if not self.session:
            return False
        args = dict(x=event.x / self.level, y=event.y / self.level, modifiers=self.modifiers(event.state))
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
            if not press:
                self.transfers.gesture()
            button, bit = [("left", 1), ("middle", 4), ("right", 2)][event.button - 1]
            args.update(type="mousePressed" if press else "mouseReleased", button=button,
                        buttons=buttons | bit if press else buttons & ~bit, clickCount=1)
        else:
            return False
        self.send("Input.dispatchMouseEvent", **args)
        return True

    def commit_text(self, im, text):
        self.composing = False
        self.send("Input.insertText", text=text)

    def key(self, window, event):
        down = event.type == Gdk.EventType.KEY_PRESS
        ctrl = bool(event.state & MASK.CONTROL_MASK)
        name = Gdk.keyval_name(event.keyval) or ""
        if ctrl and name == "q":
            Gtk.main_quit()
            return True
        if not self.session:
            return False
        if down:
            self.transfers.gesture()
        # Compose and dead keys (including accents on Greek keyboards) produce
        # one text insertion. Ordinary keystrokes still reach page shortcuts.
        if name == "Multi_key" or name.startswith("dead_"):
            self.composing = True
        if self.composing:
            if self.compose.filter_keypress(event):
                return True
            if down:
                self.compose.reset()
                self.composing = False
        if ctrl and name in ("r", "v"):
            if down and name == "r":
                self.send("Page.reload")
            elif down:
                self.transfers.paste(lambda text: self.send("Input.insertText", text=text))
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


def main():
    parser = argparse.ArgumentParser(description="Workbench in Blood Browser. Opens a disposable demo by default.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--port", type=int, help="edit a running local Workbench server on 127.0.0.1")
    mode.add_argument("--live", action="store_true", help="use this computer's paired or local board")
    mode.add_argument("--launcher", action="store_true", help="install a separate live desktop shortcut")
    mode.add_argument("--remove-launcher", action="store_true", help="remove the desktop shortcut and login entry")
    parser.add_argument("--hidden", action="store_true", help="start the live window in the tray")
    args = parser.parse_args()
    if args.launcher or args.remove_launcher:
        if args.remove_launcher:
            install_launcher(EXECUTABLE, remove=True, login=True)
        print(install_launcher(EXECUTABLE, remove=args.remove_launcher))
        return 0
    if args.hidden and not args.live:
        parser.error("--hidden requires --live")
    if args.port is not None and not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not Gdk.Display.get_default():
        parser.error("opening a window requires a graphical desktop")
    profile = Path(GLib.get_user_config_dir()) / "workbench-browser" if args.live else None
    if activate_existing(profile, args.hidden):
        return 0
    with session(args) as children:
        browser = Browser(*children, args, profile)
        add_signal = GLibUnix.signal_add if GLibUnix else GLib.unix_signal_add
        for sig in (signal.SIGINT, signal.SIGTERM):
            add_signal(GLib.PRIORITY_DEFAULT, sig, Gtk.main_quit)
        try:
            Gtk.main()
        finally:
            browser.desktop.close()
        if browser.failure:
            raise OSError(browser.failure)
    browser.updates.restart_if_ready()
    if browser.restart:
        flags = [] if browser.show_after_switch else ["--hidden"]
        os.execv(EXECUTABLE, [str(EXECUTABLE), "--live", *flags])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, GLib.Error) as error:
        if "--live" in sys.argv and Gdk.Display.get_default():
            dialog = Gtk.MessageDialog(message_type=Gtk.MessageType.ERROR, text="Could not open Workbench")
            dialog.format_secondary_text(str(error))
            dialog.add_buttons("Close", Gtk.ResponseType.CLOSE, "Retry", Gtk.ResponseType.OK)
            retry = dialog.run() == Gtk.ResponseType.OK
            dialog.destroy()
            if retry:
                os.execv(str(EXECUTABLE), sys.argv)
        sys.exit(f"Could not open Workbench: {error}")
