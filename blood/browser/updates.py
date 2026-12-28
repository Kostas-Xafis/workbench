"""Desktop release checks. Only the publisher pinned in this build may supply code."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
import time
from datetime import datetime
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler

from desktop import GLib, Gtk, _enabled, _entry, _write, install_launcher

HERE = Path(__file__).resolve().parent
RELEASES = "https://github.com/Kostas-Xafis/workbench/releases"
EXECUTABLES = ("workbench-browser", "gateway", "blood-browser")
FILES = EXECUTABLES + ("desktop.py", "session.py", "updates.py", "transfers.py", "bridge.js",
                       "transfers.js", "report-transfers.js", "icon.png", "LICENSE", "NOTICES.txt", "README.md")


def version_parts(version):
    part = r"(?:0|[1-9][0-9]{0,7})"
    if not isinstance(version, str) or not re.fullmatch(rf"{part}\.{part}\.{part}", version):
        raise ValueError("Invalid Workbench version")
    return tuple(map(int, version.split(".")))


class ReleaseRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if url.scheme != "https" or url.netloc not in ("github.com", "release-assets.githubusercontent.com",
                                                       "objects.githubusercontent.com"):
            raise ValueError("Unexpected release redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def source(base, name):
    if Path(base).is_absolute():
        return (Path(base) / name).open("rb")
    url = urlsplit(base)
    if url.scheme != "https" or not url.hostname or "@" in url.netloc or url.query or url.fragment:
        raise ValueError("The release directory must be an absolute path or HTTPS URL")
    return build_opener(ReleaseRedirects()).open(base.rstrip("/") + "/" + name, timeout=30)


def metadata(base, name):
    with source(base, name) as stream:
        raw = stream.read(65537)
    if len(raw) > 65536:
        raise ValueError("Release metadata too large")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Invalid release metadata")
    return result


def signed_release(base, pem, current):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from cryptography.hazmat.primitives.serialization import load_pem_public_key

    envelope = metadata(base, "browser.json")
    text = envelope["manifest"]
    key = load_pem_public_key(pem)
    if not isinstance(key, Ed25519PublicKey) or not isinstance(text, str):
        raise ValueError("Expected an Ed25519 release")
    try:
        key.verify(base64.b64decode(envelope["signature"], validate=True), text.encode())
    except InvalidSignature as exc:
        raise ValueError("Publisher signature verification failed") from exc
    release = json.loads(text)
    if release["product"] != "workbench-browser" or release["platform"] != "linux-x64":
        raise ValueError("Wrong release product or platform")
    if version_parts(release["version"]) <= version_parts(current):
        return None
    files = release["files"]
    if not isinstance(files, dict) or set(files) != set(FILES):
        raise ValueError("Unexpected release files")
    for item in files.values():
        if (type(item["bytes"]) is not int or not 1 <= item["bytes"] <= 512 * 1024**2
                or not re.fullmatch("[0-9a-f]{64}", item["sha256"])):
            raise ValueError("Invalid release file metadata")
    return release


def stage(base, pem, current, expected, target, progress):
    release = signed_release(base, pem, current)
    if not release or release != expected:
        raise ValueError("Release changed. Check for updates again.")
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix=release["version"] + "-", dir=target))
    try:
        total = sum(f["bytes"] for f in release["files"].values())
        done = 0
        for name in FILES:
            item = release["files"][name]
            digest, size = hashlib.sha256(), 0
            with source(base, name) as src, (folder / name).open("xb") as dest:
                while chunk := src.read(1024**2):
                    size += len(chunk)
                    if size > item["bytes"]:
                        raise ValueError(f"Oversized {name}")
                    digest.update(chunk)
                    dest.write(chunk)
                    done += len(chunk)
                    progress(done, total)
                dest.flush()
                os.fsync(dest.fileno())
            if size != item["bytes"] or digest.hexdigest() != item["sha256"]:
                raise ValueError(f"Invalid contents for {name}")
        (folder / "publisher.pem").write_bytes(pem)
        for name in EXECUTABLES:
            (folder / name).chmod(0o700)
        return folder / "workbench-browser"
    except Exception:
        shutil.rmtree(folder)
        raise


def _worker(work, finish):
    def run():
        try:
            result = work()
        except Exception as exc:
            GLib.idle_add(finish, None, str(exc) or "Update failed")
        else:
            GLib.idle_add(finish, result, None)
    threading.Thread(target=run, daemon=True).start()


def _switch_shortcuts(exe):
    """Keep both shortcuts on the old release if the login entry cannot be switched."""
    menu = _entry(False)
    previous = menu.read_text() if _enabled(menu) else None
    login = _enabled(_entry(True))
    install_launcher(exe)
    try:
        if login:
            install_launcher(exe, login=True)
    except (OSError, ValueError):
        if previous is None:
            menu.unlink(missing_ok=True)
        else:
            _write(menu, previous)
        raise


def _now():
    return int(time.time() * 1000)


class Updates:
    def __init__(self, profile, version, emit, set_update):
        self.emit, self.set_update = emit, set_update
        self.path = profile / "updates.json" if profile else None
        self.restart = self.pending = None
        key = HERE / "publisher.pem"
        self.base = os.getenv("WB_BROWSER_UPDATE_FEED") if profile and key.is_file() else None
        self.key = key.read_bytes() if self.base else None
        self.version = version
        self.state = dict(version=version, enabled=bool(profile), kind="browser" if self.base else "source",
                          auto=False, checking=False, checkedAt=None, available=None, skipped=None, later=None,
                          busy=None, done=0, total=None, error=None, justUpdated=None)
        self.until = 0
        if not profile:
            return
        try:
            saved = json.loads(self.path.read_text())
            self.until = int(saved.get("until", 0))
            self.state["auto"] = saved.get("auto") is True
            for field in ("checkedAt", "skipped", "later"):
                self.state[field] = saved.get(field, self.state[field])
            if version_parts(saved["seen"]) < version_parts(version):
                self.state["justUpdated"] = {"from": saved["seen"], "to": version,
                                             "notes": saved.get("notes", "")}
        except (OSError, KeyError, ValueError, TypeError, AttributeError):
            pass
        self.save()
        GLib.timeout_add_seconds(10, self.automatic)
        GLib.timeout_add_seconds(6 * 3600, self.automatic, True)

    def save(self):
        prefs = {k: self.state[k] for k in ("auto", "checkedAt", "skipped", "later")}
        prefs.update(seen=self.version, until=self.until, notes=(self.state["available"] or {}).get("notes", ""))
        _write(self.path, json.dumps(prefs))

    def publish(self, **changes):
        self.state.update(changes)
        offer = self.state["available"]
        version = offer and offer["version"]
        self.set_update(version if version != self.state["skipped"] and not self.state["busy"] else None)
        self.emit("update-state", self.state)

    def automatic(self, repeat=False):
        if self.state["auto"] and not self.state["checking"] and not self.state["busy"]:
            self.check(lambda *_: None)
        return repeat

    def inspect(self):
        if self.base:
            return signed_release(self.base, self.key, self.version)
        # The standard release describes the board. Its installers belong to Tauri.
        doc = metadata(RELEASES + "/latest/download", "latest.json")
        version = doc["version"].removeprefix("v")
        if version_parts(version) > version_parts(self.version):
            return dict(version=version, notes=doc.get("notes"), pub_date=doc.get("pub_date"),
                        page=RELEASES + "/tag/v" + version)
        return None

    def check(self, resolve):
        def finish(release, error):
            self.pending = release if self.base else None
            offer = None
            if release:
                date = None
                if isinstance(release.get("pub_date"), str):
                    try:
                        date = int(datetime.fromisoformat(release["pub_date"].replace("Z", "+00:00")).timestamp() * 1000)
                    except (OSError, ValueError, OverflowError):
                        pass
                offer = dict(version=release["version"], install="app" if self.base else "manual",
                             notes=str(release.get("notes") or "")[:20000], date=date,
                             page=None if self.base else release["page"])
            self.publish(checking=False, checkedAt=_now(), available=offer, error=error)
            try:
                self.save()
            except OSError as exc:
                self.publish(error=str(exc))
            resolve(self.state)

        self.publish(checking=True, error=None)
        _worker(self.inspect, finish)

    def command(self, name, args, resolve, reject):
        if self.state["later"] and _now() >= self.until:
            self.publish(later=None)
        if name == "update_state":
            return resolve(self.state)
        if not self.path:
            return reject("Updates are available in live mode only")
        if self.state["busy"] or self.state["checking"]:
            return reject("An update operation is already in progress")
        if name == "update_check":
            return self.check(resolve)
        if name == "update_auto" and type(args.get("on")) is bool:
            self.publish(auto=args["on"])
        elif name == "update_seen":
            self.publish(justUpdated=None)
        elif name == "update_skip" and args.get("version") is None:
            self.publish(skipped=None)
        else:
            version = args.get("version")
            if not self.state["available"] or self.state["available"]["version"] != version:
                return reject("Check for updates again")
            if name == "update_skip":
                self.publish(skipped=version)
            elif name == "update_later":
                self.until = _now() + 86400000
                self.publish(later=version)
            elif name == "update_install" and self.pending:
                return self.confirm(version, resolve, reject)
            else:
                return reject("This build requires a manual update")
        self.save()
        resolve(self.state)

    def confirm(self, version, resolve, reject):
        parent = next((w for w in Gtk.Window.list_toplevels() if w.is_active()), None)
        dialog = Gtk.MessageDialog(transient_for=parent, modal=True, message_type=Gtk.MessageType.QUESTION,
                                   text=f"Update Workbench · Blood Browser to {version}?")
        dialog.format_secondary_text("The desktop will verify the signed release, update its shortcuts "
                                     "and restart. Save any unfinished edits first.")
        dialog.add_buttons("Cancel", Gtk.ResponseType.CANCEL, "Install and restart", Gtk.ResponseType.OK)
        dialog.set_default_response(Gtk.ResponseType.CANCEL)
        self.publish(busy="install")
        if dialog.run() != Gtk.ResponseType.OK:
            dialog.destroy()
            self.publish(busy=None)
            return reject("Update cancelled")
        dialog.destroy()
        self.publish(busy="download", done=0, total=None, error=None)
        target = Path(GLib.get_user_data_dir()) / "workbench-browser" / "versions"
        def progress(done, total):
            GLib.idle_add(lambda: self.publish(done=done, total=total))

        def finish(exe, error):
            if exe:
                try:
                    _switch_shortcuts(exe)
                except (OSError, ValueError) as exc:
                    error = str(exc)
                    shutil.rmtree(exe.parent, ignore_errors=True)
            if error:
                self.publish(busy=None, error=error)
                reject(error)
                return
            self.restart = exe
            self.publish(busy="restart")
            resolve()
            Gtk.main_quit()

        _worker(lambda: stage(self.base, self.key, self.version, self.pending, target, progress), finish)

    def restart_if_ready(self):
        if self.restart:
            os.execv(self.restart, [str(self.restart), "--live"])
