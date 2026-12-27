"""Select a folder or CRX only in a Win32 dialog owned by our own test browser."""
import ctypes as ct
from ctypes import wintypes as w
from pathlib import Path
import sys
import time

user = ct.WinDLL("user32", use_last_error=True)
callback = ct.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)


def bind(name, result, *args):
    fn = getattr(user, name)
    fn.argtypes = args
    fn.restype = result
    return fn


children = bind("EnumChildWindows", w.BOOL, w.HWND, callback, w.LPARAM)
windows = bind("EnumWindows", w.BOOL, callback, w.LPARAM)
control_id = bind("GetDlgCtrlID", ct.c_int, w.HWND)
get_pid = bind("GetWindowThreadProcessId", w.DWORD, w.HWND, ct.POINTER(w.DWORD))
get_class = bind("GetClassNameW", ct.c_int, w.HWND, w.LPWSTR, ct.c_int)
parent = bind("GetParent", w.HWND, w.HWND)
visible = bind("IsWindowVisible", w.BOOL, w.HWND)
enabled = bind("IsWindowEnabled", w.BOOL, w.HWND)
send = bind("SendMessageW", w.LPARAM, w.HWND, w.UINT, w.WPARAM, w.LPWSTR)
post = bind("PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)


def class_name(hwnd):
    name = ct.create_unicode_buffer(128)
    get_class(hwnd, name, len(name))
    return name.value


def process(hwnd):
    pid = w.DWORD()
    get_pid(hwnd, ct.byref(pid))
    return pid.value


def handles(dialog=None):
    result = []
    collect = callback(lambda hwnd, _: result.append(hwnd) or 1)
    if dialog:
        children(dialog, collect, 0)
    else:
        windows(collect, 0)
    return result


def choose(pid, directory):
    crx = directory.is_file() and directory.suffix.lower() == '.crx'
    if not crx and not (directory / 'manifest.json').is_file():
        raise ValueError('Missing extension input')
    until = time.monotonic() + 7
    controls = []
    while time.monotonic() < until:
        time.sleep(0.12)
        for dialog in handles():
            if not visible(dialog) or class_name(dialog) != '#32770':
                continue
            owner = parent(dialog)
            if not owner or process(owner) != pid:
                continue
            controls = [(h, class_name(h), control_id(h), control_id(parent(h)))
                        for h in handles(dialog) if visible(h)]
            edit = [h for h, kind, cid, group in controls if kind == 'Edit'
                    and (cid in (1148, 1152) or group == 1148)]
            ok = [h for h, kind, cid, _ in controls if kind == 'Button' and cid == 1]
            if len(edit) != 1 or len(ok) != 1:
                continue
            value = str(directory)
            send(edit[0], 0x000C, 0, value)  # WM_SETTEXT
            actual = ct.create_unicode_buffer(len(value) + 2)
            send(edit[0], 0x000D, len(actual), actual)
            if actual.value != value or not enabled(ok[0]) or process(owner) != pid:
                raise RuntimeError("Invalid folder selection")
            if not post(ok[0], 0x00F5, 0, 0):  # BM_CLICK
                raise ct.WinError(ct.get_last_error())
            return
    raise RuntimeError("Folder picker not found: " + repr(
        [(kind, cid, group) for _, kind, cid, group in controls if kind in ('Edit', 'Button')]))


if __name__ == '__main__':
    choose(int(sys.argv[1]), Path(sys.argv[2]).resolve(strict=True))
