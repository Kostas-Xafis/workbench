"""Compare two Linux packages on fresh demo boards, excluding the desktop and renderer."""
import argparse
import csv
import http.client
import json
import os
from pathlib import Path
import re
import select
import statistics
import subprocess
import sys
import tempfile
import time


def stats(pid):
    directory = Path("/proc") / str(pid)
    # utime and stime are fields 14 and 15. The process name may have spaces.
    fields = (directory / "stat").read_text().rsplit(")", 1)[1].split()
    cpu = sum(map(int, fields[11:13])) / os.sysconf("SC_CLK_TCK")
    memory = (directory / "smaps_rollup").read_text()
    pss = int(re.search(r"^Pss:\s+(\d+)", memory, re.M)[1]) / 1024
    for task in (directory / "task").iterdir():
        try:
            children = (task / "children").read_text().split()
        except FileNotFoundError:
            continue
        for child in children:
            try:
                child_cpu, child_pss = stats(int(child))
            except FileNotFoundError:
                continue
            cpu += child_cpu
            pss += child_pss
    return cpu, pss


def get(client, path):
    client.request("GET", path)
    response = client.getresponse()
    if response.status != 200:
        raise RuntimeError(f"{path} returned {response.status}")
    return json.load(response)


def measure(proc, start):
    if not select.select([proc.stdout], [], [], 10)[0]:
        raise TimeoutError("No demo port from the local server")
    port = int(proc.stdout.readline())
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        if get(client, "/api/ping")["pid"] != proc.pid:
            raise RuntimeError("The responding server is not the demo")
        startup = (time.perf_counter() - start) * 1000
        time.sleep(1)
        idle = []
        for _ in range(6):
            idle.append(stats(proc.pid))
            time.sleep(0.5)
        first = stats(proc.pid)[0]
        times = []
        for _ in range(100):
            t = time.perf_counter()
            if get(client, "/api/items/1")["project"] != "notes":
                raise RuntimeError("Unexpected demo data")
            times.append(1000 * (time.perf_counter() - t))
        cpu, active = stats(proc.pid)
        return (
            startup, statistics.median(m for _, m in idle), active,
            (first - idle[0][0]) * 1000, (cpu - first) * 1000,
            statistics.median(times), sorted(times)[89],
        )
    finally:
        client.close()


def run(folder):
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, WB_DB=home + "/demo.db", WB_PORT="0",
                   LANG="C.UTF-8", PATH="/usr/bin:/bin", XDG_RUNTIME_DIR=home)
        executable = folder.resolve() / "local-server"
        start = time.perf_counter()
        proc = subprocess.Popen([executable, "--demo"], cwd=home, env=env,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            return measure(proc, start)
        finally:
            proc.stdin.close()
            try:
                if proc.wait(timeout=5) != 0:
                    raise RuntimeError(f"{executable} exited with {proc.returncode}")
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
            finally:
                proc.stdout.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path)
    parser.add_argument("current", type=Path)
    packages = vars(parser.parse_args())
    out = csv.writer(sys.stdout)
    out.writerow(["build", "ping_ms", "idle_pss_mib", "end_pss_mib",
                  "idle_cpu_ms", "read_cpu_ms", "median_read_ms", "p90_read_ms"])
    for name in ("previous", "current", "current", "previous", "previous", "current"):
        out.writerow([name, *(round(x, 3) for x in run(packages[name]))])
        sys.stdout.flush()
