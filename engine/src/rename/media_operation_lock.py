"""Cross-runtime mutation lock shared with the desktop subtitle edition writer."""
import json
import os
import time
from contextlib import contextmanager

from ..utils.path import DATA_PATH


def _alive(pid):
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return ctypes.get_last_error() == 5
        try:
            code = ctypes.c_ulong()
            return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextmanager
def media_lock():
    folder = DATA_PATH / '.media-write-lock'
    owner = folder / 'owner.json'
    start = time.monotonic()
    while True:
        try:
            folder.mkdir()
            owner.write_text(json.dumps({'pid': os.getpid()}), encoding='utf-8')
            break
        except FileExistsError:
            try:
                stale = not _alive(int(json.loads(owner.read_text(encoding='utf-8'))['pid']))
            except (FileNotFoundError, ValueError, KeyError):
                try:
                    stale = time.time() - folder.stat().st_mtime > 5
                except FileNotFoundError:
                    continue
            if stale:
                owner.unlink(missing_ok=True)
                try:
                    folder.rmdir()
                except (FileNotFoundError, OSError):
                    pass
                continue
            if time.monotonic() - start > 600:
                raise ValueError('其他媒体操作仍在进行，请稍后重试')
            time.sleep(.1)
    try:
        yield
    finally:
        owner.unlink(missing_ok=True)
        folder.rmdir()
