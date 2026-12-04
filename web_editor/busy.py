"""Is the computer busy with its owner's things? Renders wait while a game runs (a fullscreen foreground window
other than a browser, player or editor, or a process from a Steam or Epic game library), while a pause file exists,
or while a GPU is nearly fully used (sampled three times). Proxies and renders never pop windows either way."""

import os
import shutil
import subprocess

from . import config

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

NOT_GAMES = {"explorer.exe", "searchhost.exe", "startmenuexperiencehost.exe", "lockapp.exe", "applicationframehost.exe",
             "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vlc.exe", "mpc-hc64.exe", "mpv.exe",
             "wmplayer.exe", "video.ui.exe", "resolve.exe", "obs64.exe", "code.exe", "windowsterminal.exe",
             "devenv.exe", "parsecd.exe", "sunshine.exe", "moonlight.exe", "screenclippinghost.exe"}
NOT_GAME_PREFIX = ("steamwebhelper", "steam.exe", "vc_redist", "dxsetup", "crashhandler", "unitycrashhandler",
                   "epicgameslauncher", "epicwebhelper", "unrealcefsubprocess", "easyanticheat", "eosoverlay")
NO_WINDOW = 0x08000000


def _exe(pid):
    k = ctypes.windll.kernel32
    h = k.OpenProcess(0x1000, False, pid)
    if not h:
        return None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        n = wintypes.DWORD(1024)
        if k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
            return buf.value
    finally:
        k.CloseHandle(h)
    return None


def _fullscreen_app():
    try:
        u = ctypes.windll.user32
        hwnd = u.GetForegroundWindow()
        if not hwnd:
            return None
        cls = ctypes.create_unicode_buffer(256)
        u.GetClassNameW(hwnd, cls, 256)
        if cls.value in ("Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"):
            return None
        rect = wintypes.RECT()
        u.GetWindowRect(hwnd, ctypes.byref(rect))

        class MI(ctypes.Structure):
            _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT), ("rcWork", wintypes.RECT),
                        ("dwFlags", wintypes.DWORD)]
        mi = MI()
        mi.cbSize = ctypes.sizeof(MI)
        u.GetMonitorInfoW(u.MonitorFromWindow(hwnd, 2), ctypes.byref(mi))
        m = mi.rcMonitor
        if rect.left <= m.left and rect.top <= m.top and rect.right >= m.right and rect.bottom >= m.bottom:
            pid = wintypes.DWORD()
            u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            exe = _exe(pid.value)
            name = os.path.basename(exe).lower() if exe else "?"
            if name in NOT_GAMES or name == "?":
                return None
            return name
    except Exception:
        return None
    return None


def _game_process():
    extra = {x.strip().lower() for x in os.environ.get("WEB_EDITOR_GAME_PROCESSES", "").split(",") if x.strip()}
    arr = (wintypes.DWORD * 4096)()
    got = wintypes.DWORD()
    if not ctypes.windll.psapi.EnumProcesses(arr, ctypes.sizeof(arr), ctypes.byref(got)):
        return None
    for i in range(got.value // 4):
        exe = _exe(arr[i]) if arr[i] else None
        if not exe:
            continue
        low = exe.lower()
        base = os.path.basename(low)
        if base in extra:
            return base
        in_lib = ("\\steamapps\\common\\" in low and "steamworks shared" not in low) or "\\epic games\\" in low
        if in_lib and "\\redist" not in low and not base.startswith(NOT_GAME_PREFIX) and "\\launcher\\" not in low:
            return base
    return None


def game():
    """Name of the running game, or None."""
    if os.name != "nt":
        return None
    return _fullscreen_app() or _game_process()


def gpu_utilisation():
    """[percent per GPU] from nvidia-smi, or [] when there is none."""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    try:
        out = subprocess.run([exe, "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"], capture_output=True,
                             text=True, timeout=10, creationflags=NO_WINDOW if os.name == "nt" else 0).stdout
        return [int(x.strip()) for x in out.splitlines() if x.strip().isdigit()]
    except Exception:
        return []


def watched_gpus():
    """GPU indices whose load makes a Resolve render wait (WEB_EDITOR_BUSY_GPUS, e.g. "0,1"; default all)."""
    v = os.environ.get("WEB_EDITOR_BUSY_GPUS", "all").strip().lower()
    if v in ("", "all"):
        return None
    return [int(x) for x in v.split(",") if x.strip().isdigit()]


def reason(gpus="watched"):
    """Why heavy work should wait now, or None. gpus: "watched" (WEB_EDITOR_BUSY_GPUS), None for all, or a list of
    indices (an ffmpeg render only uses its NVENC GPU)."""
    if os.path.exists(config.PAUSE_FILE):
        return "paused (the pause file exists)"
    g = game()
    if g:
        return f"a game is running ({g})"
    samples = [gpu_utilisation() for _ in range(3)]
    util = [sum(v) // len(v) for v in zip(*samples)] if all(samples) else []
    if gpus == "watched":
        gpus = watched_gpus()
    if gpus is not None:
        util = [u for i, u in enumerate(util) if i in gpus]
    if util and config.GPU_BUSY_PCT <= 100 and max(util) >= config.GPU_BUSY_PCT:
        return f"a GPU is busy ({', '.join(f'{u}%' for u in util)})"
    return None
