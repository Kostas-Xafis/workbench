"""Desktop transfers for the trusted Workbench document.

No page command accepts a local path or reads the clipboard. Only native file
chooser selections, desktop drops and the user's paste shortcut can supply files.
"""
import base64
import binascii
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import threading
import time
from urllib.parse import urlsplit

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, Gio, GLib, Gtk

MAX_FILE = 20 * 1024 * 1024  # src/images.ts
CHUNK = 384 * 1024
UUID = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
CLAUDE = re.compile(r"claude://(?:resume/?\?session=|claude\.ai/epitaxy/local_)" + UUID)
EXPORT = re.compile(r"/api/data/(?:export|backups/workbench-\d{4}-\d{2}-\d{2}-\d{6}\.db)")
REPORT = re.compile(r"/\?solo#report/\d+(?:/v\d+)?")


def external_url(url):
    if not isinstance(url, str) or not url or len(url) > 8192 or re.search(r"[\s\\\x00-\x1f\x7f]", url):
        return False
    if CLAUDE.fullmatch(url):
        return True
    try:
        parts = urlsplit(url)
        if parts.scheme == "mailto":
            return bool(parts.path) and not re.search(r"%0[ad]", url, re.I)
        if parts.scheme not in ("http", "https") or parts.username is not None or parts.port == 0:
            return False
        host = (parts.hostname or "").rstrip(".")
        if not host or "%" in host or host == "localhost" or host.endswith(".localhost"):
            return False
        try:
            # Include decimal, octal and shortened spellings of IPv4 loopback.
            ip = ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError:
            if ":" not in host:
                return True
            ip = ipaddress.IPv6Address(host)
            ip = ip.ipv4_mapped or ip
        return not ip.is_loopback and not ip.is_unspecified
    except (ValueError, UnicodeError):
        return False


def safe_name(name):
    name = re.sub(r"[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", "_", name)
    name = name.encode("utf-8")[:200].decode("utf-8", "ignore").lstrip(" .").strip()
    return name or "download"


def save_download(directory, name, stream):
    """Exclusive creation protects existing files and symlinks, including simultaneous saves."""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    name = safe_name(name)
    stem, suffix = os.path.splitext(name)
    for count in range(10000):
        target = directory / (name if not count else f"{stem} ({count}){suffix}")
        try:
            fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            continue
        try:
            with os.fdopen(fd, "wb") as file:
                while data := stream.read(CHUNK):
                    file.write(data)
                if getattr(stream, "length", 0):
                    raise OSError("Download stopped early")
            return target.name
        except Exception:
            target.unlink(missing_ok=True)
            raise
    raise OSError("Too many files with the same name")


def read_file(path, csv):
    # A dropped URI could name a device or FIFO, or point outside the selection.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE:
            raise ValueError("Choose a regular file up to 20 MiB.")
        data = file.read(MAX_FILE + 1)
    if len(data) > MAX_FILE:
        raise ValueError("The file is larger than 20 MiB.")
    if csv and path.suffix.lower() in (".csv", ".tsv"):
        mime = "text/csv" if path.suffix.lower() == ".csv" else "text/tab-separated-values"
    elif not csv and data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif not csv and data.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif not csv and data.startswith((b"GIF87a", b"GIF89a")):
        mime = "image/gif"
    elif not csv and data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        raise ValueError("Choose CSV or TSV." if csv else "Choose PNG, JPEG, GIF or WebP.")
    return path.name, mime, data


class Transfers:
    def __init__(self, window, emit, evaluate):
        self.window, self.emit, self.evaluate = window, emit, evaluate
        self.scale = 1.0
        self.board_url = self.socket_path = None
        self.until = 0
        self.pending = {}
        self.recent = {}
        self.at, self.tokens = time.monotonic(), 3
        self.choosing = None
        window.drag_dest_set(Gtk.DestDefaults.ALL, [], Gdk.DragAction.COPY)
        window.drag_dest_add_uri_targets()
        window.connect("drag-data-received", self.drop)

    def gesture(self):
        # Called from GTK input handlers only. Consume at most one action per gesture.
        self.until = time.monotonic() + 5

    def require_gesture(self):
        if time.monotonic() > self.until:
            raise ValueError("Click or press a key to allow this action.")
        self.until = 0

    def command(self, name, args, resolve, reject):
        try:
            if name == "transfer_chunk":
                return resolve(self.chunk(args["id"]))
            self.require_gesture()
            if name == "transfer_copy":
                text = args["text"]
                if not isinstance(text, str) or len(text) > 1024 * 1024 or "\x00" in text:
                    raise ValueError("Could not copy this text.")
                Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).set_text(text, -1)
            elif name == "transfer_choose":
                return self.choose(bool(args.get("csv")), bool(args.get("multiple")), resolve, reject)
            elif name == "transfer_open":
                self.open_link(args["url"])
            elif name == "transfer_download":
                return self.download(args, resolve, reject)
            else:
                raise ValueError("Unsupported transfer.")
            resolve(None)
        except (ValueError, OSError, TypeError, KeyError, GLib.Error, binascii.Error) as error:
            reject(str(error) if isinstance(error, ValueError) else "The transfer failed.")

    def open_link(self, url):
        if REPORT.fullmatch(url) and self.board_url:
            # Only this exact route may leave through the configured board address.
            url = self.board_url.rstrip("/") + url
        elif not external_url(url):
            raise ValueError("Blocked a link outside the supported protocols.")
        now = time.monotonic()
        self.tokens = min(3, self.tokens + (now - self.at) / 5)
        self.at = now
        self.recent = {u: t for u, t in self.recent.items() if now - t < 3}
        if self.tokens < 1 or url in self.recent:
            return
        self.tokens -= 1
        self.recent[url] = now
        Gio.AppInfo.launch_default_for_uri(url, None)

    def download(self, args, resolve, reject):
        import io
        path = args.get("path", "")
        name = safe_name(args.get("name", "download"))
        if path:
            if not EXPORT.fullmatch(path):
                raise ValueError("Unsupported download.")
        else:
            # The board generates .env files as small, local blobs.
            encoded = args["base64"]
            if not isinstance(encoded, str) or len(encoded) > 8 * 1024 * 1024:
                raise ValueError("This generated file is too large.")
            data = base64.b64decode(encoded, validate=True)
        directory = Path(GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) or Path.home() / "Downloads")

        def complete(saved):
            self.emit("download-finished", {"success": bool(saved), "name": saved or name, "url": path, "path": None})
            if saved:
                resolve(saved)
            else:
                reject("Could not save the file.")

        def save():
            try:
                if path:
                    saved = self.stream_export(path, directory, name)
                else:
                    saved = save_download(directory, name, io.BytesIO(data))
            except (OSError, ValueError, http.client.HTTPException):
                saved = None
            GLib.idle_add(complete, saved)

        threading.Thread(target=save, daemon=True).start()

    def stream_export(self, path, directory, name):
        # Stream large backups directly into Downloads. Never return bytes, credentials
        # or a filesystem path to the page. No redirects or user-selected endpoints.
        if self.socket_path:
            conn = http.client.HTTPConnection("127.0.0.1", 24812, timeout=60)
            conn.sock = socket.socket(socket.AF_UNIX)
        else:
            origin = urlsplit(self.board_url or "")
            if origin.scheme != "http" or origin.hostname != "127.0.0.1" or not origin.port:
                raise ValueError("No local board.")
            conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=60)
        try:
            if self.socket_path:
                conn.sock.settimeout(60)
                conn.sock.connect(str(self.socket_path))
            conn.request("GET", path)
            with conn.getresponse() as response:
                if response.status != 200:
                    raise ValueError("Download failed.")
                return save_download(directory, response.headers.get_filename() or name, response)
        finally:
            conn.close()

    def choose(self, csv, multiple, resolve, reject):
        if self.choosing:
            raise ValueError("A file chooser is already open.")
        dialog = Gtk.FileChooserNative.new("Choose a file", self.window, Gtk.FileChooserAction.OPEN, "Open", "Cancel")
        dialog.set_local_only(True)
        dialog.set_select_multiple(multiple)
        filt = Gtk.FileFilter()
        filt.set_name("CSV or TSV" if csv else "Pictures")
        for ext in (["csv", "tsv"] if csv else ["jpg", "jpeg", "png", "gif", "webp"]):
            filt.add_pattern("*." + ext)
            filt.add_pattern("*." + ext.upper())
        dialog.add_filter(filt)
        self.choosing = dialog

        def response(dialog, result):
            paths = dialog.get_filenames() if result == Gtk.ResponseType.ACCEPT else []
            self.choosing = None
            dialog.destroy()
            self.load(paths, csv, resolve, reject)

        dialog.connect("response", response)
        dialog.show()

    def load(self, paths, csv, resolve, reject):
        if not paths:
            return resolve([])
        def read():
            try:
                files = []
                for path in paths:
                    files.append(read_file(Path(path), csv))
                    if len(files) > 32 or sum(len(data) for _, _, data in files) > MAX_FILE * 3:
                        raise ValueError("Select up to 32 files and 60 MiB at a time.")
                GLib.idle_add(self.offer, files, resolve)
            except ValueError as error:
                GLib.idle_add(reject, str(error))
            except OSError:
                GLib.idle_add(reject, "Could not read the selected file.")

        threading.Thread(target=read, daemon=True).start()

    def offer(self, files, resolve):
        # Keep binary data out of desktop command replies. The document fetches
        # bounded chunks by random one-use handles, never filenames or paths.
        self.pending.clear()
        selections = []
        for name, mime, data in files:
            token = secrets.token_hex(16)
            self.pending[token] = (data, 0)
            GLib.timeout_add_seconds(90, self.expire, token)
            selections.append(dict(id=token, name=name, type=mime, size=len(data)))
        resolve(selections)

    def expire(self, token):
        self.pending.pop(token, None)
        return False

    def chunk(self, token):
        data, offset = self.pending.pop(token)
        piece = data[offset:offset + CHUNK]
        offset += len(piece)
        if offset < len(data):
            self.pending[token] = (data, offset)
        return base64.b64encode(piece).decode("ascii")

    def drop(self, window, context, x, y, selection, info, stamp):
        # GTK gives coordinates in the toplevel, including client-side decorations.
        point = window.translate_coordinates(window.get_child(), x, y)
        if not point:
            return
        paths = []
        for uri in selection.get_uris() or []:
            parsed = urlsplit(uri)
            if parsed.scheme == "file" and not parsed.netloc:
                paths.append(Gio.File.new_for_uri(uri).get_path())
        where = [v / self.scale for v in point]
        self.load([p for p in paths if p], False,
                  lambda files: self.deliver(files, where), self.error)

    def deliver(self, files, point=None):
        args = json.dumps([files, point])
        self.evaluate(f"window.wbDesktopFiles(...{args})")

    def error(self, message):
        self.evaluate(f"window.wbTransferError({json.dumps(message)})")

    def paste(self, insert_text):
        def image(clipboard, pixels, _):
            if not pixels:
                return
            ok, data = pixels.save_to_bufferv("png", [], [])
            if ok and len(data) <= MAX_FILE:
                self.offer([("paste.png", "image/png", data)], self.deliver)
            else:
                self.error("Paste an image up to 20 MiB.")

        def text(clipboard, value, _):
            if value:
                insert_text(value)
            else:
                clipboard.request_image(image, None)

        Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).request_text(text, None)
