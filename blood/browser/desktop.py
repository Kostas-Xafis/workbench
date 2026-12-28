"""Linux session services for the Workbench window. All GTK calls run on its main loop."""
import hashlib
import html
import json
import os
from pathlib import Path
import sys
import tempfile

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gio, GLib, Gtk

try:
    import cairo
except ImportError:
    cairo = None

try:
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import AyatanaAppIndicator3 as Indicator
except (ImportError, ValueError):
    Indicator = None

APP = "workbench-browser"
MARKER = "X-Workbench-Browser=true"
LEVELS = (.5, .67, .75, .8, .9, 1., 1.1, 1.25, 1.5, 1.75, 2.)
NOTIFY = "org.freedesktop.Notifications"
NOTIFY_PATH = "/org/freedesktop/Notifications"

# Reserve the bus name before the launcher starts a second helper or board server.
_instance = None
_activation = None
_waiting = False


def activate_existing(profile, hidden=False):
    """Return True when another process in this session owns the live profile."""
    global _instance
    if profile is None:
        return False

    def activate(app):
        global _waiting
        if _activation:
            _activation()
        else:
            _waiting = True

    suffix = hashlib.sha256(os.fsencode(profile.resolve())).hexdigest()[:16]
    app = Gio.Application(application_id="dev.workbench.BloodBrowser.p" + suffix)
    app.connect("activate", activate)
    try:
        app.register(None)
    except GLib.Error as exc:
        print(f"Session registration unavailable: {exc}", file=sys.stderr)
        return False
    if app.get_is_remote():
        if not hidden:
            app.activate()
            app.get_dbus_connection().flush_sync(None)
        return True
    _instance = app
    return False


def _write(path, text):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8")
    try:
        with tmp:
            tmp.write(text)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def _entry(login):
    if login:
        base = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "autostart"
    else:
        base = Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications"
    return base / (APP + ".desktop")


def _enabled(path):
    if path.is_symlink() or (path.exists() and MARKER not in path.read_text().splitlines()):
        raise ValueError(f"Another application owns {path}")
    return path.exists()


def install_launcher(executable, remove=False, *, login=False):
    path = _entry(login)
    _enabled(path)
    if remove:
        path.unlink(missing_ok=True)
    else:
        exe = str(executable.resolve())
        if "\n" in exe or "\r" in exe:
            raise ValueError("Invalid launcher path")
        # A desktop file unescapes its strings before splitting Exec into arguments.
        quoted = "".join(("\\" if c in '\\"$`' else "") + c for c in exe)
        quoted = quoted.replace("%", "%%").replace("\\", "\\\\")
        # GLib tests the executable for existence before expanding %% in Exec.
        prefix = "/usr/bin/env -- " if "%" in exe else ""
        icon = str(executable.resolve().with_name("icon.png")).replace("\\", "\\\\")
        _write(path, "\n".join((
            "[Desktop Entry]", "Type=Application", "Name=Workbench · Blood Browser", MARKER,
            "Terminal=false", "Categories=Office;ProjectManagement;", f"Icon={icon}",
            f'Exec={prefix}"{quoted}" --live' + (" --hidden" if login else ""), ""
        )))
    return path


class Notifications:
    """Track only notifications this process sent. The board decides when and what to send."""

    def __init__(self, icon, present, emit):
        self.icon, self.present, self.emit = icon, present, emit
        self.entries, self.tokens = {}, {}
        self.bus = None

    def send(self, title, body=None, tag=None, target=None):
        if not isinstance(title, str) or not all(isinstance(s, (str, type(None))) for s in (tag, body)):
            raise ValueError("Invalid notification")
        if len(json.dumps(target, ensure_ascii=False).encode()) > 4096:
            raise ValueError("Notification target exceeds 4096 bytes")
        if self.bus is None:
            self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
            self.subscription = self.bus.signal_subscribe(
                NOTIFY, NOTIFY, None, NOTIFY_PATH, None, Gio.DBusSignalFlags.NONE, self.signal)
        replaces = next((i for i, e in self.entries.items() if tag and e["tag"] == tag), 0)
        title = title if len(title) <= 200 else title[:199] + "…"
        body = body or ""
        body = body if len(body) <= 2000 else body[:1999] + "…"
        params = GLib.Variant("(susssasa{sv}i)", (
            "Workbench", replaces, str(self.icon), title, html.escape(body, quote=False),
            ["default", "Open"], {"desktop-entry": GLib.Variant("s", APP)}, -1))
        reply = self.bus.call_sync(NOTIFY, NOTIFY_PATH, NOTIFY, "Notify", params,
                                   GLib.VariantType.new("(u)"), Gio.DBusCallFlags.NONE, 1500)
        ident, = reply.unpack()
        self.forget(replaces)
        self.forget(ident)
        self.entries[ident] = {"tag": tag, "target": target}
        if len(self.entries) > 100:
            self.forget(next(iter(self.entries)))
        return ident

    def forget(self, ident):
        self.tokens.pop(ident, None)
        return self.entries.pop(ident, None)

    def signal(self, bus, sender, path, interface, name, params):
        if name not in ("ActivationToken", "NotificationClosed", "ActionInvoked"):
            return
        ident, action = params.unpack()
        if ident not in self.entries:
            return
        if name == "ActivationToken":
            self.tokens[ident] = action
        elif name == "NotificationClosed":
            self.forget(ident)
        elif action == "default":
            self.present(self.tokens.get(ident))
            self.emit("notification-clicked", self.forget(ident))

    def close(self):
        if self.bus is not None:
            self.bus.signal_unsubscribe(self.subscription)
            self.bus = None


class FrameStream:
    """Keep live data running without continuously capturing a background window."""

    def __init__(self, send):
        self.send = send
        self.running = False
        self.visible = self.focused = False
        self.timer = None

    def set_running(self, on):
        if self.running == on:
            return
        self.running = on
        if on:
            self.send("Page.startScreencast", format="png")
        else:
            self.send("Page.stopScreencast")

    def update(self, visible, focused):
        self.visible, self.focused = visible, focused
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = None
        self.set_running(visible)
        if visible and not focused:
            self.refresh()

    def refresh(self):
        if self.visible and not self.focused and not self.timer:
            self.set_running(True)
            # Keep the stream briefly for the browser to paint async changes.
            self.timer = GLib.timeout_add(160, self.pause)

    def pause(self):
        self.timer = None
        self.set_running(False)
        return False


class Desktop:
    def __init__(self, window, executable, profile, emit, navigate, zoom, hidden=False):
        self.window, self.executable, self.emit, self.zoom = window, executable, emit, zoom
        self.hidden = hidden
        self.profile = profile
        self.geometry = {}
        self.level = 1.
        self.tray = None
        self.badges = None
        self.lan_callback = None
        self.updating = False
        self.fallback = None
        self.icon = executable.with_name("icon.png")
        self.notifications = Notifications(self.icon, self.present, emit)
        if self.icon.is_file():
            window.set_icon_from_file(str(self.icon))
        if profile is not None:
            self.restore()
            window.connect("configure-event", self.resize)
            window.connect("delete-event", self.delete)
            if Indicator:
                self.make_tray()

    def restore(self):
        try:
            prefs = json.loads((self.profile / "window.json").read_text())
        except (OSError, ValueError):
            return
        if not isinstance(prefs, dict):
            return
        if type(prefs.get("zoom")) in (float, int) and prefs["zoom"] in LEVELS:
            self.level = prefs["zoom"]
        w, h = prefs.get("width"), prefs.get("height")
        if isinstance(w, int) and isinstance(h, int) and 480 <= w <= 20000 and 400 <= h <= 20000:
            self.geometry = {"width": w, "height": h}
            self.window.set_default_size(w, h)
        if prefs.get("maximized") is True:
            self.window.maximize()

    def resize(self, window, event):
        if not window.is_maximized() and event.width >= 480 and event.height >= 400:
            self.geometry = {"width": event.width, "height": event.height}

    def save(self):
        if self.profile is not None:
            prefs = dict(self.geometry, maximized=self.window.is_maximized(), zoom=self.level)
            try:
                _write(self.profile / "window.json", json.dumps(prefs))
            except OSError as exc:
                print(f"Could not save window settings: {exc}", file=sys.stderr)

    def show(self):
        global _activation, _waiting
        if self.profile is not None:
            _activation = self.present
        if not self.hidden or _waiting or not self.tray:
            self.present()
        elif not self.tray.props.connected:
            self.defer_fallback()
        _waiting = False

    def present(self, token=None):
        self.window.show_all()
        self.window.deiconify()
        if token:
            self.window.set_startup_id(token)
        self.window.present()

    def delete(self, window, event):
        if self.tray and self.tray.props.connected:
            self.save()
            window.hide()
            return True
        return False

    def defer_fallback(self, *_):
        # A just-starting panel may not have answered the indicator yet. If it
        # never registers, or disappears, don't leave an unreachable hidden app.
        def check():
            self.fallback = None
            if self.tray and not self.tray.props.connected and not self.window.get_visible():
                self.present()
            return False

        if not self.fallback:
            self.fallback = GLib.timeout_add(2500, check)

    def make_tray(self):
        menu = Gtk.Menu()

        def item(label, action=None, toggle=False):
            widget = (Gtk.CheckMenuItem if toggle else Gtk.MenuItem)(label=label)
            menu.append(widget)
            if action:
                widget.connect("toggled" if toggle else "activate", action)
            else:
                widget.set_sensitive(False)
            return widget

        item("Open board", lambda _: self.present())
        self.needs = item("Connecting to board…")
        self.update = item("Update…", self.open_update)
        menu.append(Gtk.SeparatorMenuItem())
        self.login = item("Start on login", self.toggle_login, True)
        self.lan = item("Phone access (on my network)", self.toggle_lan, True)
        menu.append(Gtk.SeparatorMenuItem())
        item("Quit", lambda _: Gtk.main_quit())
        menu.show_all()
        self.update.hide()
        self.lan.hide()
        try:
            self.set_checked(self.login, _enabled(_entry(True)))
        except (ValueError, OSError):
            self.login.set_sensitive(False)
        icon = str(self.icon) if self.icon.is_file() else "applications-office"
        self.tray = Indicator.Indicator.new(APP, icon, Indicator.IndicatorCategory.APPLICATION_STATUS)
        self.tray.set_title("Workbench · Blood Browser")
        self.tray.connect("connection-changed", self.defer_fallback)
        self.tray.set_menu(menu)
        self.tray.set_status(Indicator.IndicatorStatus.ACTIVE)

    def set_checked(self, item, checked):
        self.updating = True
        try:
            item.set_active(checked)
        finally:
            self.updating = False

    def set_count(self, count):
        if self.tray:
            text = "Board not reachable" if count is None else (
                f"Needs you: {count}" if count else "Nothing waits on you")
            self.needs.set_label(text)
            label = ("9+" if count > 9 else str(count)) if count else ""
            if cairo and self.icon.is_file():
                try:
                    icon = self.badge(label) if label else self.icon
                    self.tray.set_icon_full(str(icon), text)
                    label = ""
                except (OSError, cairo.Error):
                    self.tray.set_icon_full(str(self.icon), text)
            self.tray.set_label(label, "9+")

    def badge(self, label):
        # Panels cache by icon path and some ignore indicator labels entirely.
        if not self.badges:
            self.badges = tempfile.TemporaryDirectory(prefix="workbench-tray-")
        path = Path(self.badges.name) / (label + ".png")
        if not path.exists():
            image = cairo.ImageSurface.create_from_png(str(self.icon))
            ctx = cairo.Context(image)
            ctx.scale(image.get_width() / 128, image.get_height() / 128)
            ctx.arc(90, 38, 38, 0, 6.284)
            ctx.set_source_rgb(.84, .1, .16)
            ctx.fill()
            ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
            ctx.set_font_size(40 if label == "9+" else 58)
            x, y, w, h, _, _ = ctx.text_extents(label)
            ctx.set_source_rgb(1, 1, 1)
            ctx.move_to(90 - x - w / 2, 38 - y - h / 2)
            ctx.show_text(label)
            image.write_to_png(str(path))
        return path

    def set_update(self, version):
        if self.tray:
            self.update.set_label(f"Update to {version}…")
            self.update.set_visible(bool(version))

    def open_update(self, item):
        self.present()
        self.emit("update-open", {})

    def set_lan(self, enabled, callback):
        self.lan_callback = callback
        if self.tray:
            self.set_checked(self.lan, enabled)
            self.lan.set_visible(bool(callback))
            self.lan.set_sensitive(bool(callback))

    def toggle_lan(self, item):
        if self.lan_callback and not self.updating:
            item.set_sensitive(False)
            self.lan_callback(item.get_active())

    def toggle_login(self, item):
        if not self.updating:
            try:
                self.command("autostart", {"on": item.get_active()})
            except (OSError, ValueError) as exc:
                self.set_checked(item, not item.get_active())
                print(f"Could not change Start on login: {exc}", file=sys.stderr)

    def command(self, name, args):
        if name == "notify":
            try:
                return self.notifications.send(**args)
            except (TypeError, GLib.Error) as exc:
                raise ValueError(f"Notification unavailable: {exc}") from exc
        if name == "autostart":
            if self.profile is None:
                raise ValueError("Start on login is only available for the live board")
            on = args.get("on")
            if on is not None:
                if not isinstance(on, bool):
                    raise ValueError("Expected on or off")
                install_launcher(self.executable, remove=not on, login=True)
            enabled = _enabled(_entry(True))
            if self.tray:
                self.set_checked(self.login, enabled)
            return {"enabled": enabled}
        if name == "zoom_level":
            return self.level
        if name == "zoom":
            step = args.get("step")
            if type(step) is not int or step not in (-1, 0, 1):
                raise ValueError("Expected a zoom step of -1, 0 or 1")
            index = LEVELS.index(self.level) + step
            level = LEVELS[max(0, min(index, len(LEVELS) - 1))] if step else 1.
            self.zoom(level)
            self.level = level
            self.save()
            return level
        raise ValueError(f"Unknown desktop command: {name}")

    def close(self):
        global _activation
        self.save()
        self.notifications.close()
        if self.profile is not None:
            _activation = None
        if self.tray:
            self.tray.set_status(Indicator.IndicatorStatus.PASSIVE)
            self.tray = None
        if self.badges:
            self.badges.cleanup()
            self.badges = None
        if self.fallback:
            GLib.source_remove(self.fallback)
            self.fallback = None
