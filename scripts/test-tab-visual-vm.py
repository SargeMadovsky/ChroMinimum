"""Fixture and QMP helpers for test-d112-dpi-vm.py check --larger --visual."""
import base64
import hashlib
import json
from pathlib import Path
import struct
import time
import zlib


def png(width, height, pixels, channels):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    stride = width * channels
    rows = b"".join(b"\0" + pixels[i:i + stride] for i in range(0, len(pixels), stride))
    header = struct.pack(">IIBBBBB", width, height, 8, 6 if channels == 4 else 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def fixtures(folder):
    # Match src/session_icons.rs: SHA-256 of the exact URL, then 1x/2x RGBA.
    files = {}
    records = bytearray()
    for name, color in [("Maps", "138962"), ("Inbox", "d34238"), ("Calendar", "246bdb")]:
        records.extend(hashlib.sha256(f"file:///D:/{name}.html".encode()).digest())
        for size in (16, 32):
            pixels = bytearray()
            for y in range(size):
                for x in range(size):
                    u, v = (x + .5) / size - .5, (y + .5) / size - .5
                    mark = {"Maps": u*u + v*v < .032, "Inbox": abs(v + abs(u)*.65 - .1) < .055 and abs(u) < .32,
                            "Calendar": abs(u) < .22 and abs(v) < .2}[name]
                    if u*u + v*v > .225:
                        pixels.extend(bytes(4))
                    else:
                        pixels.extend(bytes.fromhex("ffffffff" if mark else color + "ff"))
            records.extend(pixels)
        # ChroMinimum accepts data: icons. A file: candidate is ignored by
        # on_favicon_urlchange and clears the active tab's restored icon.
        encoded = base64.b64encode(png(size, size, pixels, 4)).decode("ascii")
        files[name + ".html"] = (
            f'<!doctype html><title>{name}</title><link rel="icon" href="data:image/png;base64,{encoded}">'
            '<style>:root{color-scheme:light dark}body{margin:36px;font:22px Segoe UI}</style>'
            f'<h1>{name}</h1>')
    cache = folder / "icons.bin"
    cache.write_bytes(records)
    files[cache.name] = cache
    return files


def capture(qmp, folder, theme):
    # The guest verifies DPI, desktop and window size before requesting input.
    mice = qmp("query-mice")
    if not any(m["current"] and m["absolute"] for m in mice):
        tablet = next(m for m in mice if m["absolute"])
        qmp("human-monitor-command", **{"command-line": f"mouse_set {tablet['index']}"})

    def move(x, y=32):
        qmp("input-send-event", events=[
            {"type": "abs", "data": {"axis": axis, "value": round(pos * 32767 / limit)}}
            for axis, pos, limit in (("x", x, 1919), ("y", y, 1199))])

    def press(down):
        qmp("input-send-event", events=[{"type": "btn", "data": {"button": "left", "down": down}}])

    def slide(start, end):
        for i in range(1, 13):
            move(round(start + (end - start) * i / 12))
            time.sleep(.045)

    def shot(name, wait=.55):
        time.sleep(wait)
        stem = theme + "-" + name
        qmp("screendump", filename=stem + ".ppm")
        with (folder / (stem + ".ppm")).open("rb") as f:
            if (f.readline().strip(), f.readline().strip(), f.readline().strip()) != (b"P6", b"1920 1200", b"255"):
                raise ValueError("unexpected QEMU display")
            pixels = f.read(1920 * 120 * 3)
        (folder / (stem + ".png")).write_bytes(png(1920, 120, pixels, 3))
        print("FRAME", stem, flush=True)

    try:
        move(550, 400)
        shot("01-idle")
        move(478)
        shot("02-hover")
        press(True)
        shot("03-pressed", 1.3)
        move(490)
        shot("03-lifted")
        slide(490, 622)
        shot("04-overlap")
        slide(622, 964)
        shot("05-crossed")
        press(False)
        # Keep the pointer at the drop location until the virtual USB device
        # delivers the release. Capture the actual drop before moving away.
        shot("05-dropped", .35)
        move(550, 400)
        shot("06-released")
        move(132)
        time.sleep(.25)
        press(True)
        time.sleep(.18)
        press(False)
        shot("07-active")
        press(True)
        shot("08-active-pressed", 1.1)
        slide(132, 632)
        shot("09-active-drag")
        qmp("send-key", keys=[{"type": "qcode", "data": "esc"}], **{"hold-time": 100})
        shot("10-escape")
    finally:
        press(False)
    move(550, 400)
    shot("11-finished")


def read_frame(path):
    with path.open("rb") as stream:
        header = tuple(stream.readline().strip() for _ in range(3))
        if header != (b"P6", b"1920 1200", b"255"):
            raise ValueError(f"unexpected frame {path.name}")
        data = stream.read(1920 * 54 * 3)
        if len(data) != 1920 * 54 * 3:
            raise ValueError(f"incomplete frame {path.name}")
        return data


def check(folder):
    # Pin the design tokens independently of the implementation. The fixture
    # shows three 244 DIP tabs at 150%. Stay clear of rounded corners and text.
    colors = {"Dark": ("161514", "201f1d", "32302d", "272725"),
              "Light": ("e3e0d8", "eceae3", "e2dfd7", "f6f5f1")}
    run = json.loads((folder / "result.json").read_bytes())
    results = {"shell": run["shell"], "checks": [], "passed": run["passed"]}
    for theme, (strip, normal, floating, active) in colors.items():
        for stage, x, expected in [
            ("03-pressed", 384, normal), ("03-lifted", 396, floating),
            ("04-overlap", 528, floating), ("08-active-pressed", 12, active),
            ("09-active-drag", 512, active),
        ]:
            data = read_frame(folder / f"{theme}-{stage}.ppm")

            def rgb(px, py):
                offset = (1920 * py + px) * 3
                return data[offset:offset + 3].hex()

            samples = [rgb(x + dx, 31) for dx in (3, 11, 148, 204, 242, 312, 355, 362)]
            gap_errors = 0
            if stage in {"04-overlap", "09-active-drag"}:
                gap_errors = sum(rgb(px, py) != strip for py in range(14, 52) for px in range(400, 506))
            passed = samples == [expected] * len(samples) and not gap_errors
            results["checks"].append(dict(theme=theme, stage=stage, expected=expected,
                                          samples=samples, gapErrors=gap_errors, passed=passed))
            results["passed"] &= passed
    return results


if __name__ == "__main__":
    import sys

    if len(sys.argv) != 2:
        raise SystemExit("Usage: python -B scripts/test-tab-visual-vm.py <completed visual run>")
    result = check(Path(sys.argv[1]))
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if result["passed"] else 1)
