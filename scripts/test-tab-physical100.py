"""Windows physical drag check at 100% or 150%. No synthetic input, hooks or server."""
import argparse
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import time

from PIL import Image

UI_DLL = "7be5364065ec29ff3c4664582e1786e677cea137ae7e5d647300dfea9e3d2602"
BASELINE_FIX_DLL = "0de6ae1f989f3e09650b279262f766b86bef18aa4d1dbeff4c68619a161b4183"
U = c.windll.user32
G = c.windll.gdi32
for func in (U.GetForegroundWindow, U.GetWindowDC, G.CreateCompatibleDC,
             G.CreateCompatibleBitmap, G.SelectObject):
    func.restype = c.c_void_p


def capture(hwnd, width, height):
    # The destination bitmap only has room for the test strip.
    dc = w.HDC(U.GetWindowDC(hwnd))
    mem = w.HDC(G.CreateCompatibleDC(dc))
    bitmap = w.HBITMAP(G.CreateCompatibleBitmap(dc, width, height))
    old = w.HBITMAP(G.SelectObject(mem, bitmap))
    try:
        if not U.PrintWindow(hwnd, mem, 2):
            return None
        G.SelectObject(mem, old)
        info = (c.c_long * 11)(40, width, -height, 1 + (32 << 16))
        buf = c.create_string_buffer(width * height * 4)
        if G.GetDIBits(mem, bitmap, 0, height, buf, c.byref(info), 0) != height:
            return None
        return Image.frombytes("RGB", (width, height), buf.raw, "raw", "BGRX")
    finally:
        G.SelectObject(mem, old)
        G.DeleteObject(bitmap)
        G.DeleteDC(mem)
        U.ReleaseDC(hwnd, dc)


def watch(proc, out, active, target):
    samples = []
    stamp = time.monotonic()
    dpi = set()
    previous = None
    while proc.poll() is None:
        time.sleep(.14)
        h = w.HWND(U.GetForegroundWindow())
        owner = w.DWORD()
        U.GetWindowThreadProcessId(h, c.byref(owner))
        if owner.value != proc.pid or U.IsIconic(h):
            continue
        title = c.create_unicode_buffer(200)
        U.GetWindowTextW(h, title, 200)
        if not title.value.startswith(active + " ") or "ChroMinimum" not in title.value:
            continue
        value = U.GetDpiForWindow(h)
        if value not in dpi:
            dpi.add(value)
            (out / "dpi").write_text(str(value))
        bounds = w.RECT()
        U.GetWindowRect(h, c.byref(bounds))
        width = bounds.right - bounds.left
        if value != target or width < 920:
            continue
        if len(samples) >= 180 or time.monotonic() - stamp < 1:
            continue
        image = capture(h, width, 36 * target // 96)
        if image is None or image.getbbox() is None:
            continue
        pixels = image.tobytes()
        if previous != pixels:
            name = f"strip-{len(samples):03d}.png"
            image.save(out / name)
            samples.append([round(time.monotonic() - stamp, 3), name])
            previous = pixels
    return sorted(dpi), samples


def expected_moves(edge, cycles):
    # IDs in these fresh profiles distinguish the active tab from lazy Inbox.
    if edge:
        positions = [43, 42, 41, 40, 41, 42, 43]
        return [[1, a, b] for a, b in zip(positions, positions[1:])] * cycles
    return [[-1, 1, 2]] + [[1, 0, 1], [1, 1, 0]] * cycles


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("core", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--edge", action="store_true")
    p.add_argument("--scale", type=int, choices=(100, 150), default=100)
    p.add_argument("--cycles", type=int, choices=(1, 2), default=1,
                   help="Exact number of Maps cancellations or M4 round trips")
    args = p.parse_args()
    U.SetProcessDpiAwarenessContext(c.c_void_p(-4))
    target = 96 * args.scale // 100
    x, y = w.UINT(), w.UINT()
    monitor = U.MonitorFromWindow(None, 1)
    if c.windll.shcore.GetDpiForMonitor(w.HANDLE(monitor), 0, c.byref(x), c.byref(y)) or x.value != target:
        raise RuntimeError(f"Expected {target} DPI on primary display, found {x.value}")
    core = args.core.resolve(strict=True)
    root = Path(__file__).resolve().parents[1]
    manifest = json.loads((root / "docs/research/d112-files.json").read_bytes())
    for name in ("chrominimum.dll", "chrominimum.exe", "libcef.dll"):
        with (core / name).open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if name == "chrominimum.dll":
            if digest not in (UI_DLL, BASELINE_FIX_DLL):
                raise ValueError(name)
            shell_digest = digest
        elif digest != manifest["core/seed/" + name]:
            raise ValueError(name)
    out = args.output.resolve()
    out.mkdir()
    data = out / "disposable"
    data.mkdir()
    if args.edge:
        names = [f"P{i}" for i in range(1, 41)] + ["M1", "M2", "M3", "M4"]
        active = 43
        steps = """<h1>Быстрое перетаскивание М4</h1>
        <p>Захватите <b>M4</b> за текст и сразу ведите к левой стрелке.</p>
        <p>Держите у стрелки до <b>1/4</b>. Не отпуская, ведите к правой стрелке перед плюсом и дождитесь <b>4/4</b>.</p>
        <p>Отпустите кнопку.</p>"""
        if args.cycles == 2:
            steps += "<p>Повторите весь путь M4 ещё один раз.</p>"
        steps += "<p>Закройте тестовое окно крестиком.</p>"
    else:
        names = ["Maps", "Inbox", "Calendar", "Notes", "Video"]
        active = 0
        steps = """<h1>Перетаскивание вкладок</h1>
        <p>1. Зажмите <b>Inbox</b> за текст на секунду. Медленно ведите вправо поверх <b>Calendar</b>. Отпустите, когда Inbox станет третьей.</p>
        <p>2. Потяните <b>Maps</b> с первого места на второе. Не отпуская кнопку мыши, нажмите <b>Esc</b>, затем отпустите кнопку.</p>"""
        if args.cycles == 2:
            steps += "<p>Повторите только шаг 2 ещё один раз.</p>"
        steps += "<p>3. Проверьте порядок <b>Maps · Calendar · Inbox · Notes · Video</b> и закройте это окно крестиком.</p>"
    fixtures = runpy.run_path(str(root / "scripts/test-tab-visual-vm.py"))["fixtures"](out)
    cache = bytearray((out / "icons.bin").read_bytes())
    records = []
    for i, name in enumerate(names):
        file = out / (name + ".html")
        page = fixtures.get(file.name, f"<!doctype html><title>{name}</title>").split("<style>")[0]
        file.write_text(page + """<meta charset="utf-8"><style>body{font:21px/1.55 Segoe UI;color:#e7ebef;background:#15191f;margin:64px auto;max-width:850px}
        b{color:#93c9ff}small{color:#9db7c9;letter-spacing:2px}p{margin:28px 0}h1{font-size:32px}</style>
        <small>CHROMINIMUM　 /　 SCALE %　 /　 ТЕСТ МЫШИ</small>""".replace("SCALE", str(args.scale)) + steps, encoding="utf8")
        uri = file.as_uri()
        if file.name in fixtures:
            cache = cache.replace(hashlib.sha256(f"file:///D:/{file.name}".encode()).digest(),
                                  hashlib.sha256(uri.encode()).digest())
        records.append(("pin=" if args.edge and i < 40 else "tab=") + uri)
    if not args.edge:
        (data / "last-session-icons").write_bytes(cache)
    session = data / "last-session"
    entries = "".join(f"{a}\t{b}\n" for a, b in zip(records, names))
    session.write_text(f"version=1\nactive={active}\n" + entries, encoding="utf8")
    (data / "shell-settings").write_text("version=1\nstartup_mode=last\n")
    (data / "window-size").write_text("1100 740 normal\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith("CHROMINIMUM_")}
    env["CHROMINIMUM_DATA_DIR"] = str(data)
    proc = subprocess.Popen(
        [core / "chrominimum.exe", "--smoke-test", "--test-tabs", "--test-menu"],
        env=env, cwd=core, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    (out / "pid").write_text(str(proc.pid))
    dpi, samples = watch(proc, out, names[active], target)
    log = (data / "smoke.log").read_text(encoding="utf8", errors="replace")
    events = re.findall(r"tab_moved; id=(-?\d+); from=(\d+); to=(\d+)", log)
    moves = [list(map(int, row)) for row in events]
    lines = session.read_text(encoding="utf8").splitlines()
    saved = [s.split("\t")[0] for s in lines if s.startswith(("pin=", "tab="))]
    expected = records.copy()
    if not args.edge:
        expected[1:3] = reversed(expected[1:3])
    activated = re.findall(r"tab_activated; id=(-?\d+)", log)
    checks = {
        "dpi": dpi == [target],
        "order": saved == expected,
        "active": f"active={active}" in lines,
        "path": moves == expected_moves(args.edge, args.cycles),
        "no_switch": not activated,
        "closed": proc.returncode == 0 and "shutdown_complete" in log,
    }
    labels = dict(zip(records, names))
    report = dict(
        shell=shell_digest, dpi=dpi, checks=checks, moves=moves, frames=samples,
        saved=[labels.get(x, "unknown") for x in saved],
        activated=activated, exit=proc.returncode, cycles=args.cycles,
    )
    (out / "result.json").write_text(json.dumps(report, indent=2) + "\n")
    print(checks, moves, len(samples), flush=True)
    return int(not all(checks.values()))


if __name__ == "__main__":
    raise SystemExit(main())
