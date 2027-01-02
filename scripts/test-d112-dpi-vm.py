"""D112 guest DPI check. Run prepare once, then check in a fresh child of prepare."""
import argparse
import hashlib
import json
import re
import runpy
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SETUP = "ChroMinimum-alpha19-D112-test-setup-x64.exe"
PIN = "1a6b67d3bdf911bc6ddb9fb7231eaa58869e454f5f27c84794165281d5fab882"


def run(qemu, folder, press_ms):
    cmd = [qemu / "qemu-system-x86_64.exe", "-machine", "pc", "-accel", "whpx",
           "-smp", "4", "-m", "6144", "-nic", "none", "-display", "none",
           "-serial", "file:guest.txt", "-qmp", "stdio", "-rtc", "base=utc",
           "-usb", "-device", "usb-tablet",
           "-drive", "file=disk.qcow2,index=0,format=qcow2,if=ide",
           "-drive", "file=kit.iso,media=cdrom,index=2,readonly=on"]
    result = None
    with (folder / "qemu.log").open("wb") as log, subprocess.Popen(
            cmd, cwd=folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, bufsize=0) as proc:
        def qmp(op, **kwargs):
            proc.stdin.write((json.dumps({"execute": op, "arguments": kwargs}) + "\n").encode())
            while raw := proc.stdout.readline():
                if not raw.startswith(b"{"):
                    continue
                reply = json.loads(raw)
                if "error" in reply:
                    raise RuntimeError(reply)
                if "return" in reply:
                    return reply["return"]
            raise RuntimeError("QMP disconnected")

        try:
            qmp("qmp_capabilities")
            start = time.monotonic()
            last_frame = -10
            n = 0
            while proc.poll() is None:
                elapsed = time.monotonic() - start
                if elapsed > 540:
                    raise TimeoutError("Windows guest did not complete")
                data = (folder / "guest.txt").read_bytes().split(b"\n")[:-1]
                for raw in data[n:]:
                    n += 1
                    line = raw.decode("ascii", errors="replace").strip()
                    print(f"{elapsed:.1f} {line}", flush=True)
                    if line.startswith("SHOT "):
                        name = line[5:]
                        if not name.isalnum():
                            raise ValueError("bad capture name")
                        qmp("screendump", filename=name + ".ppm")
                    if line in {"VISUAL Light", "VISUAL Dark"}:
                        runpy.run_path(str(HERE / "test-tab-visual-vm.py"))["capture"](qmp, folder, line.split()[1])
                    if line.startswith("KEY "):
                        key = line[4:]
                        if key in {"ctrl-2", "ctrl-tab", "ctrl-shift-tab", "ctrl-9"}:
                            keys = key.split("-")
                            for code, down in ([(k, True) for k in keys] + [(k, False) for k in reversed(keys)]):
                                qmp("input-send-event", events=[{
                                    "type": "key", "data": {"key": {"type": "qcode", "data": code}, "down": down}
                                }])
                                time.sleep(.24)
                        elif key in {"ctrl-o", "esc", "end", "ret", "alt-f4"}:
                            qmp("send-key", keys=[{"type": "qcode", "data": code} for code in key.split("-")],
                                **{"hold-time": 100})
                        else:
                            raise ValueError("unsupported virtual key")
                    if line.startswith(("CLICK ", "DRAG ")):
                        action, *coords = line.split()
                        x, y, width, height = map(int, coords)
                        if not (0 <= x < width and 0 <= y < height):
                            raise ValueError("outside virtual display")
                        mice = qmp("query-mice")
                        if not any(m["current"] and m["absolute"] for m in mice):
                            tablet = next(m for m in mice if m["absolute"])
                            qmp("human-monitor-command", **{"command-line": f"mouse_set {tablet['index']}"})
                        def move(px):
                            qmp("input-send-event", events=[
                                {"type": "abs", "data": {"axis": axis, "value": round(pos * 32767 / (size - 1))}}
                                for axis, pos, size in (("x", px, width), ("y", y, height))])

                        def button(pressed):
                            time.sleep(.2)
                            qmp("input-send-event", events=[
                                {"type": "btn", "data": {"button": "left", "down": pressed}}])

                        move(x)
                        button(True)
                        if action == "DRAG":
                            if (width, height) != (1920, 1200):
                                raise ValueError("drag coordinates require 1920 x 1200 at 150%")
                            if press_ms:
                                time.sleep(press_ms / 1000)
                            if press_ms >= 1000:
                                qmp("screendump", filename="pressed.ppm")
                            for end, frame in [(22, "left"), (1263, "right")]:
                                for i in range(1, 21):
                                    move(round(x + (end - x) * i / 20))
                                    time.sleep(.035)
                                x = end
                                time.sleep(2)
                                qmp("screendump", filename=frame + ".ppm")
                        button(False)
                    if line.startswith("RESULT "):
                        result = json.loads(line[7:])
                        if "moves" in result:
                            result["pressDelayMs"] = press_ms
                        (folder / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="ascii")
                if result is not None:
                    proc.wait(timeout=120)
                    break
                if elapsed - last_frame >= 5:
                    qmp("screendump", filename="screen.ppm")
                    last_frame = elapsed
                time.sleep(.2)
        finally:
            if proc.poll() is None:
                proc.terminate()
        if proc.wait() or not result or result.get("passed") is not True:
            raise RuntimeError("guest failed, see guest.txt and qemu.log")
    (folder / "ready").touch()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lab", type=Path)
    parser.add_argument("phase", choices=["prepare", "check"])
    parser.add_argument("name", help="unique alphanumeric directory in the lab")
    parser.add_argument("--prepared", help="previous successful prepare directory, required for check")
    parser.add_argument("--larger", action="store_true", help="select a larger supported display mode inside the guest")
    parser.add_argument("--drag", action="store_true", help="repeat the edge drag with the QEMU tablet")
    parser.add_argument("--visual", action="store_true", help="capture light and dark tab states with favicons")
    delay = parser.add_mutually_exclusive_group()
    delay.add_argument("--fast", action="store_true", help="start moving immediately after pressing")
    delay.add_argument("--press-ms", type=int, help="delay before first movement in milliseconds, default 1000")
    parser.add_argument("--shell", type=Path, help="development chrominimum.dll for the check child only")
    parser.add_argument("--shell-sha256", help="expected SHA-256 of the development DLL")
    args = parser.parse_args()
    lab = args.lab.resolve(strict=True)
    if not args.name.isalnum() or (args.phase == "check") != bool(args.prepared):
        parser.error("use an alphanumeric name and provide --prepared only for check")
    if args.larger and args.phase != "check":
        parser.error("--larger requires check")
    if args.drag and not args.larger:
        parser.error("--drag requires --larger")
    if args.visual and (not args.larger or args.drag):
        parser.error("--visual requires --larger without --drag")
    if (args.fast or args.press_ms is not None) and not args.drag:
        parser.error("a press delay requires --drag")
    press_ms = 0 if args.fast else 1000 if args.press_ms is None else args.press_ms
    if not 0 <= press_ms <= 1000:
        parser.error("--press-ms must be between 0 and 1000")
    if args.shell is not None or args.shell_sha256 is not None:
        if args.phase != "check" or not args.shell or not re.fullmatch("[0-9a-fA-F]{64}", args.shell_sha256 or ""):
            parser.error("use --shell and --shell-sha256 together with check")
        with args.shell.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != args.shell_sha256.lower():
                raise ValueError("development DLL SHA-256 mismatch")
    source = args.prepared or "base"
    if not source.isalnum() or not (lab / source / "ready").is_file():
        parser.error("base or prepared disk not ready")
    if args.prepared and json.loads((lab / source / "result.json").read_bytes())["phase"] != "prepare":
        parser.error("expected a prepared DPI test disk")
    folder = lab / args.name
    folder.mkdir()
    flags = " -Larger" if args.larger else ""
    if args.drag:
        flags += " -Drag"
    if args.visual:
        flags += " -Visual"
    if args.shell:
        flags += " -ShellSha256 " + args.shell_sha256.lower()
    kit = {"run.ps1": f"& 'D:\\test-d112-dpi-guest.ps1' -Phase {args.phase} -DisposableVM{flags}\n",
           "test-d112-dpi-guest.ps1": HERE / "test-d112-dpi-guest.ps1"}
    if args.shell:
        kit["candidate.dll"] = args.shell
    if args.visual:
        kit["test-tab-visual-guest.ps1"] = HERE / "test-tab-visual-guest.ps1"
        kit.update(runpy.run_path(str(HERE / "test-tab-visual-vm.py"))["fixtures"](folder))
    if args.phase == "prepare":
        installer = lab / "inputs" / SETUP
        with installer.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != PIN:
                raise ValueError("D112 setup SHA-256 mismatch")
        kit[SETUP] = installer
    runpy.run_path(str(HERE / "d112-vm.py"))["media"](folder, kit)
    qemu = lab / "Qemu"
    subprocess.run([qemu / "qemu-img.exe", "create", "-f", "qcow2", "-F", "qcow2",
                    "-b", f"../{source}/disk.qcow2", "disk.qcow2"], cwd=folder, check=True)
    run(qemu, folder, press_ms)


if __name__ == "__main__":
    main()
