"""Run directly under Xvfb and dbus-run-session. Never touch the real desktop."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

if __name__ == "__main__" and "--isolated" not in sys.argv:
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, XDG_RUNTIME_DIR=home, PATH=os.environ["PATH"], LANG="C.UTF-8",
                   GDK_BACKEND="x11", NO_AT_BRIDGE="1", GIO_USE_VFS="local")
        result = subprocess.run(["xvfb-run", "-a", "dbus-run-session", "--", sys.executable,
                                 "-B", __file__, "--isolated"], env=env)
        sys.exit(result.returncode)

import desktop
from desktop import Desktop, Gio, GLib, Gtk, activate_existing, install_launcher


def spin_until(done):
    loop = GLib.MainLoop()
    def tick():
        if done():
            loop.quit()
            return False
        return True
    GLib.timeout_add(20, tick)
    timer = GLib.timeout_add_seconds(4, loop.quit)
    loop.run()
    if not done():
        raise AssertionError("Session did not respond")
    GLib.source_remove(timer)


@unittest.skipUnless("--isolated" in sys.argv, "Run this file directly to isolate the session")
class CaptureTest(unittest.TestCase):
    def test_blur_invalidations_and_resume(self):
        send = Mock()
        stream = desktop.FrameStream(send)
        stream.update(True, True)
        stream.update(True, False)
        spin_until(lambda: not stream.running)
        send.assert_called_with("Page.stopScreencast")
        stream.refresh()
        stream.refresh()
        self.assertEqual(send.call_count, 3)
        send.assert_called_with("Page.startScreencast", format="png")
        stream.update(True, True)
        self.assertIsNone(stream.timer)
        self.assertTrue(stream.running)
        stream.update(False, False)
        stream.refresh()
        self.assertEqual(send.call_count, 4)
        self.assertFalse(stream.running)
        self.assertIsNone(stream.timer)


@unittest.skipUnless("--isolated" in sys.argv, "Run this file directly to isolate the session")
class DesktopTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(dir=Path.home()))
        self.profile = self.home / "profile"
        self.exe = self.home / 'browser with % and $'
        self.window = Gtk.Window()
        self.events, self.zoom = Mock(), Mock()
        self.addCleanup(self.window.destroy)

    def start(self, live=True, tray=False, hidden=False):
        with patch.object(desktop, "Indicator", desktop.Indicator if tray else None):
            shell = Desktop(self.window, self.exe, self.profile if live else None,
                            self.events, Mock(), self.zoom, hidden=hidden)
        self.addCleanup(shell.close)
        shell.show()
        return shell

    def test_autostart_is_separate_and_opt_in(self):
        shell = self.start()
        self.assertEqual(shell.command("autostart", {}), {"enabled": False})
        launch = install_launcher(self.exe)
        login = desktop._entry(True)
        self.assertFalse(login.exists())
        self.assertIn('browser with %% and \\\\$" --live', launch.read_text())
        self.assertTrue(shell.command("autostart", {"on": True})["enabled"])
        self.assertIn('--live --hidden', login.read_text())
        self.assertNotIn('--hidden', launch.read_text())
        self.assertFalse(shell.command("autostart", {"on": False})["enabled"])
        self.assertFalse(login.exists())
        launch.write_text("Another app")
        with self.assertRaises(ValueError):
            install_launcher(self.exe, remove=True)
        self.assertEqual(launch.read_text(), "Another app")
        launch.unlink()

    def test_zoom_and_geometry(self):
        shell = self.start(hidden=True)
        self.assertTrue(self.window.get_visible())
        self.assertFalse(shell.delete(self.window, None))
        self.assertEqual(shell.command("zoom", {"step": -1}), .9)
        self.assertEqual(shell.command("zoom", {"step": 0}), 1.)
        with self.assertRaises(ValueError):
            shell.command("zoom", {"step": True})
        for i in range(10):
            shell.command("zoom", {"step": 1})
        self.assertEqual(shell.command("zoom_level", {}), 2.)
        shell.resize(self.window, Mock(width=880, height=610))
        shell.close()
        other = Gtk.Window()
        self.addCleanup(other.destroy)
        self.window = other
        restored = self.start()
        self.assertEqual(restored.level, 2.)
        self.assertEqual(restored.window.get_default_size(), (880, 610))

    def test_demo_cannot_enable_login(self):
        shell = self.start(live=False)
        with self.assertRaises(ValueError):
            shell.command("autostart", {"on": True})
        shell.command("zoom", {"step": 1})
        self.assertFalse(self.profile.exists())

    def test_notify_replacement_and_click(self):
        shell = self.start()
        notices = shell.notifications
        bus = Mock()
        bus.call_sync.side_effect = [GLib.Variant("(u)", (i,)) for i in (27, 38)]
        with patch.object(Gio, "bus_get_sync", return_value=bus):
            for i in (1, 2):
                shell.command("notify", dict(title="Ask", body="A & <B>", tag="same", target={"item": i}))
        sent = bus.call_sync.call_args.args[4].unpack()
        self.assertEqual((sent[1], sent[4]), (27, "A &amp; &lt;B&gt;"))
        notices.present = Mock()
        for name, value in (("ActionInvoked", (27, "default")), ("ActivationToken", (38, "token")),
                            ("ActionInvoked", (38, "default")), ("ActionInvoked", (38, "default"))):
            notices.signal(None, None, None, None, name, GLib.Variant("(us)", value))
        notices.present.assert_called_once_with("token")
        self.events.assert_called_once_with("notification-clicked", {"tag": "same", "target": {"item": 2}})
        with self.assertRaises(ValueError):
            shell.command("notify", dict(title="x", target={"item": "x" * 4096}))

    @unittest.skipUnless(desktop.Indicator, "Optional AppIndicator package missing")
    def test_tray_and_second_launch(self):
        # A panel on the disposable bus. Exercise the real indicator registration.
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        name = "org.kde.StatusNotifierWatcher"
        interface = Gio.DBusNodeInfo.new_for_xml(f'<node><interface name="{name}">'
            '<method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method></interface></node>')
        def register(bus, sender, path, iface, method, params, reply):
            reply.return_value(None)
        registration = bus.register_object("/StatusNotifierWatcher", interface.interfaces[0], register)
        self.addCleanup(bus.unregister_object, registration)
        owner = Gio.bus_own_name_on_connection(bus, name, Gio.BusNameOwnerFlags.NONE)
        self.addCleanup(Gio.bus_unown_name, owner)
        self.assertFalse(activate_existing(self.profile))
        shell = self.start(tray=True, hidden=True)
        spin_until(lambda: shell.tray.props.connected)
        self.assertFalse(self.window.get_visible())
        other = subprocess.Popen([sys.executable, "-B", "-c",
            "from desktop import *; assert activate_existing(Path(sys.argv[1]))", str(self.profile)],
            cwd=Path(__file__).parent)
        spin_until(lambda: other.poll() is not None and self.window.get_visible())
        self.assertEqual(other.returncode, 0)
        shell.set_count(14)
        self.assertEqual(shell.tray.get_label(), "9+")
        self.assertEqual(shell.needs.get_label(), "Needs you: 14")
        if desktop.cairo:
            shell.icon = Path(__file__).resolve().parents[2] / "src-tauri/icons/128x128.png"
            shell.set_count(17)
            self.assertTrue(Path(shell.tray.get_icon()).is_file())
            self.assertEqual(Path(shell.tray.get_icon()).name, "9+.png")
            shell.set_count(None)
            self.assertEqual(shell.tray.get_icon(), str(shell.icon))
        shell.set_update("1.2")
        shell.update.activate()
        self.events.assert_called_once_with("update-open", {})
        callback = Mock()
        self.assertFalse(shell.lan.get_visible())
        shell.set_lan(False, callback)
        shell.lan.activate()
        callback.assert_called_once_with(True)
        self.assertTrue(shell.delete(self.window, None))
        self.assertFalse(self.window.get_visible())


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]])
