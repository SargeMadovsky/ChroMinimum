"""Windows D086 A/B, then B/A. Both runtimes are identical except for the shell.

Usage: python -B scripts/measure-local-protection.py CONTROL_DIR PROTECTED_DIR NEW_DIR
Uses the existing benchmark-only psutil 7.2.2. Only publish summary.json, never
the profiles, smoke logs or raw NetLog files in the four trial directories.
"""
import argparse
import ctypes as c
from ctypes import wintypes as w
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / ".local/benchmark-python"))
import psutil


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        match = re.fullmatch(r"/step/(\d+)", self.path)
        if not match:
            self.send_response(204)
            self.end_headers()
            return
        i = int(match[1])
        if self.headers.get("Host") != f"page-{i}.test.localhost:{self.server.server_port}":
            self.send_error(400)
            return
        self.server.events.append((i, time.perf_counter()))
        body = "<!doctype html><title>CM local</title><p>Local fixture</p>"
        if i < 20:
            url = f"http://page-{i + 1}.test.localhost:{self.server.server_port}/step/{i + 1}"
            body += f"<script>window.onload=()=>location.replace('{url}')</script>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body.encode("ascii"))


def close_browser(process):
    # Only post WM_CLOSE to the visible top-level window of our own live child.
    user = c.WinDLL("user32")
    user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
    user.IsWindowVisible.argtypes = [w.HWND]
    user.GetClientRect.argtypes = [w.HWND, c.POINTER(w.RECT)]
    user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    handles = []
    owner = w.DWORD()

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        user.GetWindowThreadProcessId(hwnd, c.byref(owner))
        rect = w.RECT()
        if (owner.value == process.pid and user.IsWindowVisible(hwnd)
                and user.GetClientRect(hwnd, c.byref(rect)) and rect.right > 380 and rect.bottom > 180):
            handles.append(hwnd)
        return True

    user.EnumWindows(visit, 0)
    if len(handles) == 1 and process.poll() is None:
        user.GetWindowThreadProcessId(handles[0], c.byref(owner))
        if owner.value == process.pid:
            user.PostMessageW(handles[0], 0x10, 0, 0)
    # If no unique window is visible, the built-in smoke watchdog closes it.
    return process.wait(timeout=50)


def sample(root, start):
    at = time.perf_counter() - start
    rows = []
    for proc in [root, *root.children(recursive=True)]:
        try:
            if proc.create_time() < root.create_time() or not proc.is_running():
                continue
            cpu = proc.cpu_times()
            mem = proc.memory_full_info()
            rows.append(dict(uss=mem.uss, commit=mem.private, cpu_ms=(cpu.user + cpu.system) * 1000))
        except psutil.NoSuchProcess:
            continue
    if not rows:
        raise RuntimeError("No live test processes")
    return dict(seconds=at, processes=rows)


def external_requests(file):
    data = json.loads(file.read_bytes())
    event_id = data["constants"]["logEventTypes"]["URL_REQUEST_START_JOB"]
    hosts = {}
    for event in data["events"]:
        if event["type"] != event_id:
            continue
        url = urlsplit(event.get("params", {}).get("url", ""))
        if url.scheme in ("http", "https") and not url.hostname.endswith(".localhost"):
            hosts[url.hostname] = hosts.get(url.hostname, 0) + 1
    return hosts


def trial(runtime, output, tag, server):
    directory = output / tag
    directory.mkdir()
    server.events = []
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("CHROMINIMUM_", "GOOGLE_API_KEY", "GOOGLE_DEFAULT_CLIENT_"))}
    env["CHROMINIMUM_DATA_DIR"] = str(directory)
    url = f"http://page-0.test.localhost:{server.server_port}/step/0"
    start = time.perf_counter()
    child = subprocess.Popen([runtime / "chrominimum.exe", "--smoke-test", "--test-net-log", "--url=" + url],
                             env=env, cwd=runtime, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    samples = []
    try:
        root = psutil.Process(child.pid)
        for second in (5, 10):
            time.sleep(max(0, start + second - time.perf_counter()))
            samples.append(sample(root, start))
    finally:
        code = close_browser(child)
        raw = dict(exit=code, samples=samples, events=[(i, t - start) for i, t in server.events])
        (directory / "samples.json").write_text(json.dumps(raw, indent=2), encoding="utf8")
    log = (directory / "smoke.log").read_text(encoding="utf8")
    if code or "shutdown_complete" not in log or "local_protection_fetch" in log:
        raise RuntimeError(f"{tag} unclean shutdown or unapproved update")
    if [i for i, _ in server.events] != list(range(21)):
        raise RuntimeError(f"{tag} incomplete navigation chain")
    marks = {k: int(v) for k, v in re.findall(r"startup; stage=(\w+); t_us=(\d+)", log)}
    first, last = [s["processes"] for s in samples]
    return dict(tag=tag, window_ms=(marks["window_shown"] - marks["core_process_created"]) / 1000,
                chain_ms=round((server.events[-1][1] - server.events[0][1]) * 1000, 3),
                private_5_mib=sum(p["uss"] for p in first) / 2**20,
                private_10_mib=sum(p["uss"] for p in last) / 2**20,
                commit_10_mib=sum(p["commit"] for p in last) / 2**20,
                live_cpu_10_ms=sum(p["cpu_ms"] for p in last), processes=len(last),
                external=external_requests(directory / "netlog.json"))


def verify(arms):
    pins = json.loads((ROOT / "patches/chromium/cef160/recipe.json").read_bytes())["local_candidate_pins"]["files"]
    ref = json.loads((ROOT / "scripts/extension-tabs160.json").read_bytes())
    pins.update({"libcef.dll": ref["engine"], "resources.pak": ref["resources"], "chrominimum.dll": ref["shell"]})
    sizes = {}
    for arm, directory in arms.items():
        for name, expected in pins.items():
            file = directory / name
            with file.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if arm == "b" and name == "chrominimum.dll":
                if digest == expected:
                    raise RuntimeError("Protected shell identical to control")
            elif digest != expected:
                raise RuntimeError(f"Unexpected {name} in {arm}")
            if name == "chrominimum.dll":
                sizes[arm] = dict(sha256=digest, bytes=file.stat().st_size)
    return sizes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("control", "protected", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    arms = {"a": args.control.resolve(), "b": args.protected.resolve()}
    output = args.output.resolve()
    output.mkdir()
    report = {"shells": verify(arms), "runs": {}, "psutil": psutil.__version__}
    runs = report["runs"]
    summary = output / "summary.json"
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for tag in ["1a", "1b", "2b", "2a"]:
                runs[tag] = trial(arms[tag[1]], output, tag, server)
                summary.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
                print(tag, runs[tag], flush=True)
        finally:
            server.shutdown()
    report["metrics"] = {}
    for key, value in runs["1a"].items():
        if not isinstance(value, (int, float)):
            continue
        a, b = [[runs[i + arm][key] for i in "12"] for arm in "ab"]
        delta = [y - x for x, y in zip(a, b)]
        report["metrics"][key] = dict(control=statistics.median(a), protected=statistics.median(b),
                                      paired=delta, delta=statistics.median(delta))
    summary.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report["metrics"], indent=2))


if __name__ == "__main__":
    main()
