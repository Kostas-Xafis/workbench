"""Private board transport and lifetime of the two desktop subprocesses."""
import contextlib
import json
import os
from pathlib import Path
import select
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ORIGIN = "http://127.0.0.1:24812"


@contextlib.contextmanager
def child(args, home, *, live=False, **settings):
    env = dict(os.environ) if live else {"HOME": str(home), "PATH": os.defpath, "LANG": "C.UTF-8"}
    for key in ("WB_APP_DB", "WB_DB", "WB_BACKUPS"):
        if env.get(key):
            env[key] = os.path.abspath(env[key])
    env.update(settings)
    with subprocess.Popen(args, cwd=home, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, bufsize=0) as proc:
        try:
            yield proc
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


def first_line(process):
    if not select.select([process.stdout], [], [], 30)[0]:
        raise TimeoutError("Timed out waiting for the board.")
    line = process.stdout.readline(8192)
    if not line:
        raise ValueError("The board process stopped before it was ready.")
    return line


def renderer(socket):
    # The only network route out of this namespace is the private UNIX socket.
    # No host browser data, board credentials, session bus or display in here.
    return [
        "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/var/cache/fontconfig", "/var/cache/fontconfig",
        "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
        "--ro-bind", HERE / "blood-browser", "/browser",
        "--ro-bind", socket, "/board.sock", "--chdir", "/tmp", "--setenv", "HOME", "/tmp",
        "/bin/sh", "-ec", """
            /usr/bin/socat -d0 TCP4-LISTEN:24812,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/board.sock </dev/null >/dev/null &
            for attempt in 1 2 3 4 5 6 7 8 9 10; do
                grep -q '0100007F:60EC ' /proc/net/tcp && break
                kill -0 "$!"
                sleep .01
            done
            grep -q '0100007F:60EC ' /proc/net/tcp
            # Keep glibc's dynamic mmap cutoff from climbing after large frames.
            # Reuse smaller buffers, return large surfaces to the OS on free.
            export MALLOC_MMAP_THRESHOLD_=8388608 MALLOC_TRIM_THRESHOLD_=8388608
            exec /browser serve --cdp --remote-debugging-pipe --no-first-page 3<&0 4>&1 </dev/null >/dev/null
        """,
    ]


@contextlib.contextmanager
def session(args):
    for executable in ("bwrap", "socat"):
        if not os.access("/usr/bin/" + executable, os.X_OK):
            raise OSError("Install bubblewrap and socat to run the isolated desktop renderer.")
    with contextlib.ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="wb-desktop-", dir="/tmp")))
        socket = root / "board.sock"
        port = args.port
        if not port and not args.live:
            home = root / "demo"
            home.mkdir()
            demo = stack.enter_context(child([HERE / "gateway", "--demo"], home, WB_PORT="0", WB_DB=str(home / "demo.db")))
            port = int(first_line(demo))
            print(f"Temporary Workbench on http://127.0.0.1:{port}", flush=True)
        mode = ["--live"] if args.live else ["--port", str(port)]
        gateway = stack.enter_context(child([HERE / "gateway", *mode], root,
                                            live=args.live, WB_BROWSER_SOCKET=str(socket)))
        info = json.loads(first_line(gateway))
        if not info.get("ready"):
            raise ValueError(info.get("error") or "No board available.")
        engine = stack.enter_context(child(renderer(socket), root))
        yield engine, gateway, info, str(socket)
