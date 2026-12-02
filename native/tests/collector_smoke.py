"""Run with python3 collector_smoke.py PATH_TO_COLLECTOR on a Mac running Chrome."""
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time


def request(path, body):
    with socket.socket(socket.AF_UNIX) as peer:
        peer.settimeout(5)
        peer.connect(str(path))
        peer.sendall(json.dumps(body).encode() + b"\n")
        return json.loads(peer.makefile("rb").readline())


def instance():
    entries = subprocess.check_output(["ps", "-axww", "-o", "pid=,ppid=,command="], text=True)
    parents = {}
    browsers = set()
    renderers = []
    for entry in entries.splitlines():
        pid, parent, command = entry.strip().split(None, 2)
        parents[int(pid)] = int(parent)
        if re.match(r"^/.*Google Chrome\.app/Contents/MacOS/Google Chrome(?:\s|$)", command):
            browsers.add(int(pid))
        if command.startswith("/") and "Google Chrome.app/Contents/" in command and " --type=renderer " in command:
            rid = re.search(r" --renderer-client-id=(\d+)(?:\s|$)", command)
            if rid:
                renderers.append((int(pid), int(rid[1])))
    for pid, renderer in renderers:
        while pid > 1 and pid not in browsers:
            pid = parents.get(pid, 0)
        if pid in browsers:
            return pid, renderer
    raise RuntimeError("The live smoke test needs a running Google Chrome renderer.")


def main():
    binary = sys.argv[1]
    subprocess.run([binary, "--self-test"], check=True)
    browser_pid, renderer_id = instance()
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="tm-check-") as temp:
        path = Path(temp) / "monitor.sock"
        with subprocess.Popen([binary, "--serve", "--socket", str(path)]) as daemon:
            try:
                for _ in range(100):
                    if path.exists():
                        break
                    time.sleep(0.03)
                assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
                assert stat.S_IMODE(os.stat(temp).st_mode) == 0o700
                assert request(path, {"type": "read"})["connected"] is False
                subprocess.run([binary, "--serve", "--socket", str(path)], timeout=2, check=True)
                tab = {"id": 1, "title": "Fixture", "rendererIds": [renderer_id],
                       "documentId": "doc-1", "discarded": False, "complete": True}
                assert request(path, {"type": "snapshot", "browserPID": browser_pid,
                                      "profileId": "smoke", "tabs": [tab]})["ok"]
                state = request(path, {"type": "read"})
                page = next(row for row in state["rows"] if row["kind"] == "page")
                assert page["bytes"] > 0 and page["delta"] is None
                assert state["connected"] and state["tabCount"] == 1
                assert all(row["bytes"] > 0 for row in state["rows"] if row["kind"] == "other" and row["bytes"] is not None)
                assert any(row["title"] == "浏览器主进程" for row in state["rows"])
                print("Live Chrome renderer mapping, IPC permissions, single instance and attribution passed.")
            finally:
                daemon.terminate()


if __name__ == "__main__":
    main()
