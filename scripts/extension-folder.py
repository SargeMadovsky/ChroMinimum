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
get_text = bind("GetWindowTextW", ct.c_int, w.HWND, w.LPWSTR, ct.c_int)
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


def showing_directory(dialog, directory):
    # In the Windows folder picker, the first IDOK may navigate into the
    # typed folder. Only its address bar, not the editable name, proves this.
    expected = str(directory).casefold()
    text = ct.create_unicode_buffer(len(expected) + 128)
    for button in handles(dialog):
        if visible(button) and class_name(button) == 'ToolbarWindow32':
            send(button, 0x000D, len(text), text)
            location = text.value.split(': ', 1)[-1].rstrip('\\')
            if location.casefold() == expected:
                return True
    return False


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
            # Explorer can still populate the current folder after the edit
            # control appears. Wait for the selected path to survive that
            # initialization. Never retry a submission of the same input.
            if not enabled(dialog) or not enabled(edit[0]):
                continue
            title = ct.create_unicode_buffer(256)
            get_text(dialog, title, len(title))
            folder_picker = title.value in ('Выберите папку расширения', 'Select extension folder')
            file_picker = 'CRX' in title.value
            if (crx and folder_picker) or (not crx and file_picker):
                raise RuntimeError("Unexpected picker type for the selected extension command")
            value = str(directory)
            actual = ct.create_unicode_buffer(len(value) + 2)
            send(edit[0], 0x000C, 0, value)  # WM_SETTEXT
            time.sleep(0.45)
            send(edit[0], 0x000D, len(actual), actual)
            if (not visible(dialog) or parent(dialog) != owner or process(owner) != pid or
                    not enabled(dialog) or not enabled(ok[0]) or actual.value != value):
                continue
            # BM_CLICK can be ignored when a file dialog isn't active.
            # Dispatch the single IDOK notification to this exact picker.
            if not post(dialog, 0x0111, 1, ok[0]):  # WM_COMMAND, BN_CLICKED
                raise ct.WinError(ct.get_last_error())
            selected = False
            for attempt in range(70):
                time.sleep(0.1)
                if not visible(dialog) or parent(dialog) != owner or process(owner) != pid:
                    return
                if not folder_picker or selected or attempt < 6 or attempt % 3:
                    continue
                send(edit[0], 0x000D, len(actual), actual)
                if (enabled(dialog) and visible(ok[0]) and enabled(ok[0]) and
                        visible(edit[0]) and actual.value in ('', directory.name) and
                        showing_directory(dialog, directory)):
                    # Explorer consumed the path and now offers the current folder.
                    # Confirm that exact folder once. Never repeat this for a CRX.
                    if not post(dialog, 0x0111, 1, ok[0]):
                        raise ct.WinError(ct.get_last_error())
                    selected = True
            # Report only the control state, never a path or dialog text.
            send(edit[0], 0x000D, len(actual), actual)
            raise RuntimeError(f"Picker still visible (folder={folder_picker}, "
                               f"file={file_picker}, same_input={actual.value == value}, "
                               f"leaf={actual.value == directory.name}, empty={not actual.value}, "
                               f"address={showing_directory(dialog, directory)}, "
                               f"selected={selected}, enabled={bool(enabled(dialog))})")
    raise RuntimeError("Folder picker not found: " + repr(
        [(kind, cid, group) for _, kind, cid, group in controls if kind in ('Edit', 'Button')]))


if __name__ == '__main__':
    choose(int(sys.argv[1]), Path(sys.argv[2]).resolve(strict=True))
