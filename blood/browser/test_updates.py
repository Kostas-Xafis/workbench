"""Private temporary signing fixtures. No network, package installation or desktop changes."""
import base64
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import updates


class UpdatesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.base = self.root / "feed"
        self.base.mkdir()
        self.key = Ed25519PrivateKey.generate()
        self.pem = self.key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)
        self.files = {}
        for name in updates.FILES:
            data = name.encode()
            (self.base / name).write_bytes(data)
            self.files[name] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        self.release = dict(product="workbench-browser", platform="linux-x64", version="1.0.2", files=self.files)
        self.seal()
        for p in (patch.object(updates, "HERE", self.root),
                  patch.dict(updates.os.environ, WB_BROWSER_UPDATE_FEED=str(self.base)),
                  patch.object(updates.GLib, "timeout_add_seconds"),
                  patch.object(updates, "_worker", side_effect=lambda work, finish: finish(work(), None))):
            p.start()
            self.addCleanup(p.stop)

    def seal(self):
        text = json.dumps(self.release)
        signature = base64.b64encode(self.key.sign(text.encode())).decode()
        (self.base / "browser.json").write_text(json.dumps(dict(manifest=text, signature=signature)))

    def stage(self):
        return updates.stage(str(self.base), self.pem, "1.0.1", self.release, self.root / "versions", Mock())

    def test_signed_download(self):
        exe = self.stage()
        self.assertEqual(exe.name, "workbench-browser")
        self.assertEqual(exe.stat().st_mode & 0o777, 0o700)
        self.assertEqual((exe.parent / "publisher.pem").read_bytes(), self.pem)
        self.assertIsNone(updates.signed_release(str(self.base), self.pem, "1.0.2"))
        self.assertIsNone(updates.signed_release(str(self.base), self.pem, "2.0.0"))

    def test_bad_signature_or_changed_content(self):
        path = self.base / "browser.json"
        path.write_text(path.read_text().replace("1.0.2", "1.0.3"))
        with self.assertRaisesRegex(ValueError, "signature"):
            self.stage()
        self.seal()
        (self.base / "gateway").write_bytes(b"CORRUPT")
        with self.assertRaisesRegex(ValueError, "Invalid contents"):
            self.stage()
        self.assertEqual(list((self.root / "versions").iterdir()), [])

    def test_reject_other_app_and_unexpected_files(self):
        self.release.update(product="workbench-native")
        self.seal()
        with self.assertRaisesRegex(ValueError, "product"):
            self.stage()
        self.release.update(product="workbench-browser")
        self.files["../other"] = self.files.pop("gateway")
        self.seal()
        with self.assertRaisesRegex(ValueError, "files"):
            self.stage()
        for base in ("http://example.org", "https://a:b@example.org", "../relative"):
            with self.assertRaises(ValueError):
                updates.source(base, "browser.json")

    def test_unsigned_metadata_is_manual_only(self):
        shell = updates.Updates(self.root, "1.0.1", Mock(), Mock())
        resolve, reject = Mock(), Mock()
        self.assertFalse(shell.state["auto"])
        with patch.object(updates, "metadata", return_value={"version": "v1.0.2", "notes": "New"}):
            shell.command("update_check", {}, resolve, reject)
        self.assertEqual(shell.state["available"]["install"], "manual")
        shell.command("update_install", {"version": "1.0.2"}, resolve, reject)
        reject.assert_called_once()
        disposable = updates.Updates(None, "1.0.1", Mock(), Mock())
        self.assertFalse(disposable.state["enabled"])

    def test_choices_and_install_confirmation(self):
        (self.root / "publisher.pem").write_bytes(self.pem)
        tray, resolve, reject = Mock(), Mock(), Mock()
        shell = updates.Updates(self.root, "1.0.1", Mock(), tray)
        shell.command("update_check", {}, resolve, reject)
        tray.assert_called_with("1.0.2")
        args = {"version": "1.0.2"}
        shell.command("update_later", args, resolve, reject)
        shell.command("update_skip", args, resolve, reject)
        tray.assert_called_with(None)
        shell.command("update_auto", {"on": True}, resolve, reject)
        restored = updates.Updates(self.root, "1.0.1", Mock(), tray)
        self.assertEqual(restored.state["skipped"], "1.0.2")
        self.assertEqual(restored.state["later"], "1.0.2")
        self.assertTrue(restored.state["auto"])
        with patch.object(updates.Gtk, "MessageDialog") as dialog:
            shell.command("update_install", {"version": "1.0.3"}, resolve, reject)
            dialog.assert_not_called()
            dialog.return_value.run.return_value = updates.Gtk.ResponseType.CANCEL
            shell.command("update_install", args, resolve, reject)
            reject.assert_called_with("Update cancelled")
            self.assertIsNone(shell.restart)
            self.assertFalse((self.root / "versions").exists())

    def test_confirmed_install_switches_both_shortcuts_then_requests_restart(self):
        (self.root / "publisher.pem").write_bytes(self.pem)
        with (patch.dict(updates.os.environ, XDG_CONFIG_HOME=str(self.root), XDG_DATA_HOME=str(self.root)),
              patch.object(updates.GLib, "get_user_data_dir", return_value=str(self.root)),
              patch.object(updates.GLib, "idle_add", side_effect=lambda f: f()),
              patch.object(updates.Gtk, "MessageDialog") as dialog,
              patch.object(updates.Gtk, "main_quit") as quit_main,
              patch.object(updates.os, "execv") as restart):
            dialog.return_value.run.return_value = updates.Gtk.ResponseType.OK
            updates.install_launcher(self.root / "old", login=True)
            shell = updates.Updates(self.root, "1.0.1", Mock(), Mock())
            shell.command("update_check", {}, Mock(), self.fail)
            shell.command("update_install", {"version": "1.0.2"}, Mock(), self.fail)
            quit_main.assert_called_once()
            restart.assert_not_called()
            for login in (True, False):
                self.assertIn(str(shell.restart), updates._entry(login).read_text())
            shell.restart_if_ready()
            restart.assert_called_once_with(shell.restart, [str(shell.restart), "--live"])

    def test_shortcut_rollback(self):
        with patch.dict(updates.os.environ, XDG_CONFIG_HOME=str(self.root), XDG_DATA_HOME=str(self.root)):
            menu = updates.install_launcher(self.root / "old")
            login = updates.install_launcher(self.root / "old", login=True)
            real = updates.install_launcher
            def failing(exe, login=False):
                if login:
                    raise OSError("permission denied")
                real(exe)
            with patch.object(updates, "install_launcher", side_effect=failing):
                with self.assertRaises(OSError):
                    updates._switch_shortcuts(self.root / "new")
            for entry in (menu, login):
                self.assertIn(str(self.root / "old"), entry.read_text())


if __name__ == "__main__":
    unittest.main()
