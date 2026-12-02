"""Settings, all from the environment, with defaults that assume nothing about the computer."""

import os
import sys


def _default_data():
    return os.path.join(os.path.expanduser("~"), "web-editor-data")


def _default_resolve_exe():
    if sys.platform.startswith("win"):
        return r"C:\Program Files\Blackmagic Design\DaVinci Resolve\Resolve.exe"
    if sys.platform == "darwin":
        return "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/MacOS/Resolve"
    return "/opt/resolve/bin/resolve"


def _default_lut_dir():
    if sys.platform.startswith("win"):
        pd = os.environ.get("PROGRAMDATA", r"C:\ProgramData")
        return os.path.join(pd, "Blackmagic Design", "DaVinci Resolve", "Support", "LUT")
    if sys.platform == "darwin":
        return "/Library/Application Support/Blackmagic Design/DaVinci Resolve/LUT"
    return "/opt/resolve/LUT"


DATA = os.path.abspath(os.environ.get("WEB_EDITOR_DATA", _default_data()))
HOST = os.environ.get("WEB_EDITOR_HOST", "127.0.0.1")       # loopback; expose it with a private proxy (tailscale serve)
PORT = int(os.environ.get("WEB_EDITOR_PORT", "8972"))
FFMPEG = os.environ.get("WEB_EDITOR_FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("WEB_EDITOR_FFPROBE", "ffprobe")
RESOLVE_EXE = os.environ.get("WEB_EDITOR_RESOLVE_EXE", _default_resolve_exe())
RESOLVE_ARGS = os.environ.get("WEB_EDITOR_RESOLVE_ARGS", "-nogui").split()
RESOLVE_LUT_DIR = os.environ.get("WEB_EDITOR_RESOLVE_LUT_DIR", _default_lut_dir())
LUT_SUBFOLDER = "Web editor"                                  # inside Resolve's LUT folder
PROJECT_FOLDER = os.environ.get("WEB_EDITOR_PROJECT_FOLDER", "Web editor")   # Resolve project folder for our projects
PROJECT_PREFIX = "WebEditor "
IDLE_QUIT_S = int(os.environ.get("WEB_EDITOR_IDLE_QUIT_S", "600"))           # a Resolve we started quits after this
RESOLVE_FIRST_PROBE_S = int(os.environ.get("WEB_EDITOR_RESOLVE_FIRST_PROBE_S", "75"))
RESOLVE_START_WAIT_S = int(os.environ.get("WEB_EDITOR_RESOLVE_START_WAIT_S", "240"))
# GPUs at or above this utilisation (percent, averaged) count as busy with someone else's work; 101 turns it off
GPU_BUSY_PCT = int(os.environ.get("WEB_EDITOR_GPU_BUSY_PCT", "90"))
PAUSE_FILE = os.environ.get("WEB_EDITOR_PAUSE_FILE", os.path.join(DATA, "PAUSE"))
NVENC_GPU = int(os.environ.get("WEB_EDITOR_NVENC_GPU", "0"))                    # the GPU ffmpeg encodes on
PROXY_HEIGHT = int(os.environ.get("WEB_EDITOR_PROXY_HEIGHT", "720"))
MAX_UPLOAD = int(os.environ.get("WEB_EDITOR_MAX_UPLOAD_MB", "4096")) * 1024 * 1024


def path(*parts):
    p = os.path.join(DATA, *parts)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    return p
