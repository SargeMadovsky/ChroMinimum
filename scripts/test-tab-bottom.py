"""Check native Pixels along the bottom of inactive Windows tabs (Pillow)."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import ctypes as c
from ctypes import wintypes as w
import hashlib
from itertools import groupby
import json
import os
from pathlib import Path
import runpy
import subprocess
import time

capture = runpy.run_path(str(Path(__file__).with_name("test-tab-physical100.py")))["capture"]
user = c.windll.user32


def window_for(pid):
    found = []

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        owner = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, c.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd):
            title = c.create_unicode_buffer(200)
            user.GetWindowTextW(hwnd, title, 200)
            if title.value.startswith("Maps ") and "ChroMinimum" in title.value:
                found.append(hwnd)
        return True

    user.EnumWindows(visit, 0)
    return w.HWND(found[0]) if found else None


def sample(core, folder, pins, scale):
    folder.mkdir()
    names = ["P1", "P2"] * pins + ["Maps", "Inbox", "Calendar", "Notes", "Video"]
    entries = []
    for i, title in enumerate(names):
        file = folder / (title + ".html")
        file.write_text(f"<!doctype html><title>{title}</title>", encoding="utf8")
        kind = "pin" if i < pins * 2 else "tab"
        entries.append(f"{kind}={file.as_uri()}\t{title}\n")
    data = folder / "profile"
    data.mkdir()
    (data / "last-session").write_text(
        f"version=1\nactive={pins * 2}\n" + "".join(entries), encoding="utf8"
    )
    (data / "shell-settings").write_text("version=1\nstartup_mode=last\n")
    (data / "window-size").write_text("1100 740 normal\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith("CHROMINIMUM_")}
    env["CHROMINIMUM_DATA_DIR"] = str(data)
    proc = subprocess.Popen([core / "chrominimum.exe", "--smoke-test", "--test-tabs", "--test-menu"],
                            cwd=core, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    hwnd = None
    try:
        for _ in range(300):
            hwnd = window_for(proc.pid)
            if hwnd or proc.poll() is not None:
                break
            time.sleep(.1)
        if not hwnd:
            raise RuntimeError("Missing fixture window")
        if user.GetDpiForWindow(hwnd) != 96 * scale // 100:
            raise RuntimeError("Wrong window DPI")
        log = data / "smoke.log"
        for _ in range(300):
            if log.exists() and b"main_frame_loaded; status=200" in log.read_bytes():
                im = capture(hwnd, 1100 * scale // 100, 36 * scale // 100)
                if im and im.getbbox() and len(set(im.getdata())) > 16:
                    return im
            time.sleep(.1)
        raise RuntimeError("No rendered strip after 30 seconds")
    finally:
        if hwnd:
            user.PostMessageW(hwnd, 0x10, 0, 0)
        status = proc.wait(timeout=45)
        if status:
            raise RuntimeError(f"Browser exit {status}")


def inspect(im, pins, light):
    fill, border = ("eceae3", "ccc7bd") if light else ("201f1d", "363330")
    y = im.height - 1
    row = [bytes(im.getpixel((x, y - 5))).hex() for x in range(im.width)]
    spans = []
    for color, group in groupby(range(im.width), key=row.__getitem__):
        xs = list(group)
        if color != fill or len(xs) < 30:
            continue
        mismatches = []
        for dy in range(3):
            mismatches.append(sum(bytes(im.getpixel((x, y - dy))).hex() !=
                                  (fill if dy else border) for x in xs))
        spans.append(dict(left=xs[0], width=len(xs), mismatches=mismatches))
    return dict(spans=spans, passed=len(spans) == 4 + 2 * pins and
                not any(sum(s["mismatches"]) for s in spans))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("core", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("scale", type=int, choices=(100, 150))
    p.add_argument("theme", choices=("light", "dark"))
    args = p.parse_args()
    user.SetProcessDpiAwarenessContext(c.c_void_p(-4))
    out = args.out.resolve()
    out.mkdir()
    core = args.core.resolve()
    dll = hashlib.sha256((core / "chrominimum.dll").read_bytes()).hexdigest()
    results = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(sample, core, out / name, pins, args.scale)
                for pins, name in enumerate(("normal", "pinned"))]
    for pins, name in enumerate(("normal", "pinned")):
        image = jobs[pins].result()
        image.save(out / (name + ".png"))
        results[name] = inspect(image, pins, args.theme == "light")
        print(name, results[name], flush=True)
    report = dict(dll=dll, theme=args.theme, scale=args.scale, results=results)
    (out / "results.json").write_text(json.dumps(report, indent=2) + "\n")
    return int(not all(v["passed"] for v in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
