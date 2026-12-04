"""The media pool on disk: originals (uploaded, generated, or registered by path), their proxies and thumbnails.

Proxies are what the browser plays: H.264 at PROXY_HEIGHT (NVENC when the GPU has it), a keyframe every half second
for scrubbing. They are tagged with the sRGB transfer so a browser shows their code values unchanged, which is what
the grade expects (Resolve, not color managed, works on code values too). Stills get a PNG proxy. Renders always use
the originals.
"""

import array
import hashlib
import json
import os
import re
import struct
import subprocess
import threading
import time
import zlib

from . import config

NO_WINDOW = 0x08000000 if os.name == "nt" else 0
VIDEO_EXT = {".mp4", ".mov", ".mkv", ".mxf", ".avi", ".webm", ".m4v", ".mts", ".braw"}
STILL_EXT = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".dpx", ".exr", ".bmp"}
AUDIO_EXT = {".wav", ".mp3", ".aac", ".m4a", ".flac"}
STILL_SECONDS = 5

_lock = threading.RLock()
_nvenc = None


def run(args, timeout=None):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, creationflags=NO_WINDOW)


def registry_path():
    return config.path("media.json")


def load():
    try:
        with open(registry_path(), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save(reg):
    tmp = registry_path() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(reg, f, indent=1)
    os.replace(tmp, registry_path())


def safe_name(name):
    base = os.path.basename(name or "clip")
    base = re.sub(r"[^A-Za-z0-9._ -]+", "_", base).strip(" .") or "clip"
    return base[:120]


def media_id(path):
    st = os.stat(path)
    return hashlib.sha1(f"{os.path.abspath(path)}|{st.st_size}|{int(st.st_mtime)}".encode()).hexdigest()[:12]


def kind_of(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in STILL_EXT:
        return "still"
    if ext in AUDIO_EXT:
        return "audio"
    return "video"


def probe(path):
    out = run([config.FFPROBE, "-v", "error", "-show_streams", "-show_format", "-of", "json", path], timeout=60)
    if out.returncode != 0:
        raise RuntimeError(f"ffprobe could not read {os.path.basename(path)}: {out.stderr.strip()[:300]}")
    j = json.loads(out.stdout)
    v = next((s for s in j.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in j.get("streams", []) if s.get("codec_type") == "audio"), None)
    info = {"audio": a is not None}
    dur = float(j.get("format", {}).get("duration") or 0)
    if v:
        num, _, den = (v.get("avg_frame_rate") or v.get("r_frame_rate") or "30/1").partition("/")
        fps = float(num) / float(den or 1) if float(den or 1) else 30.0
        info.update(width=int(v.get("width") or 0), height=int(v.get("height") or 0), fps=round(fps, 3) or 30.0,
                    codec=v.get("codec_name"), pix_fmt=v.get("pix_fmt"),
                    color=dict(matrix=v.get("color_space"), trc=v.get("color_transfer"), range=v.get("color_range")))
        if not dur and v.get("duration"):
            dur = float(v["duration"])
    info["duration"] = dur
    return info


def nvenc():
    """True when ffmpeg can encode H.264 on an NVIDIA GPU here."""
    global _nvenc
    if _nvenc is None:
        try:
            r = run([config.FFMPEG, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=black:s=256x256:d=0.1", "-c:v", "h264_nvenc", "-f", "null", "-"], timeout=60)
            _nvenc = r.returncode == 0
        except Exception:
            _nvenc = False
    return _nvenc


def h264_args(quality="proxy"):
    if nvenc():
        cq = "23" if quality == "proxy" else "19"
        return ["-c:v", "h264_nvenc", "-gpu", str(config.NVENC_GPU), "-preset", "p5", "-rc", "vbr", "-cq", cq, "-b:v", "0"]
    crf = "23" if quality == "proxy" else "18"
    return ["-c:v", "libx264", "-preset", "veryfast" if quality == "proxy" else "medium", "-crf", crf]


def proxy_path(mid, kind):
    return config.path("proxies", f"{mid}.{'png' if kind == 'still' else 'mp4'}")


def thumb_path(mid):
    return config.path("thumbs", f"{mid}.jpg")


def make_proxy(item, log=print):
    """Proxy and thumbnail for one item; returns the item with proxy fields set."""
    src, mid, kind = item["path"], item["id"], item["kind"]
    out = proxy_path(mid, kind)
    th = thumb_path(mid)
    if kind == "still":
        # full range RGB, the code values as they are
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-frames:v", "1",
                 "-vf", f"scale=-2:'min({config.PROXY_HEIGHT * 3 // 2},ih)':flags=bicubic", "-pix_fmt", "rgb24", out],
                timeout=300)
    elif kind == "audio":
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-c:a", "aac", "-b:a",
                 "160k", "-movflags", "+faststart", out], timeout=1800)
    else:
        fps = item.get("fps") or 30
        gop = max(1, int(round(fps / 2)))
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-map", "0:v:0", "-map", "0:a:0?",
                 "-vf", f"scale=-2:'min({config.PROXY_HEIGHT},ih)':in_color_matrix=bt709:out_color_matrix=bt709"
                        f":in_range=auto:out_range=tv:flags=bicubic,format=yuv420p",
                 *h264_args("proxy"), "-g", str(gop), "-bf", "0",
                 "-color_primaries", "bt709", "-color_trc", "iec61966-2-1", "-colorspace", "bt709", "-color_range", "tv",
                 "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", out], timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(f"proxy failed for {item['name']}: {r.stderr.strip()[-400:]}")
    if kind != "audio":
        at = "0" if kind == "still" else str(min(1.0, (item.get("duration") or 0) / 3))
        run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-ss", at, "-i", src, "-frames:v", "1",
             "-vf", "scale=320:-2", "-q:v", "4", th], timeout=120)
    item["proxy"] = os.path.basename(out)
    item["thumb"] = os.path.basename(th) if os.path.exists(th) else None
    item["state"] = "ready"
    return item


WAVE_RATE = 50          # peaks per second of source


def wave_path(mid):
    return config.path("waves", f"{mid}.json")


def waveform(item):
    """Peaks of the item's audio for drawing in timeline clips: {"rate": 50, "peaks": [0..255, ...]} (one per 1/50 s),
    made once from the proxy with ffmpeg and cached. None when the item has no audio."""
    if not item.get("audio") or item.get("kind") == "still" or not item.get("proxy"):
        return None
    out = wave_path(item["id"])
    try:
        with open(out, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        pass
    sr = 8000
    r = subprocess.run([config.FFMPEG, "-hide_banner", "-loglevel", "error", "-i", proxy_path(item["id"], item["kind"]),
                        "-vn", "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                       capture_output=True, timeout=600, creationflags=NO_WINDOW)
    if r.returncode != 0:
        return None
    pcm = r.stdout
    n = len(pcm) // 2
    step = sr // WAVE_RATE
    peaks = []
    samples = array.array("h")
    samples.frombytes(pcm[: n * 2])
    for i in range(0, n, step):
        chunk = samples[i:i + step]
        peaks.append(min(255, max(abs(min(chunk)), abs(max(chunk))) * 255 // 32767))
    j = {"rate": WAVE_RATE, "peaks": peaks}
    with open(out + ".tmp", "w", encoding="utf-8") as f:
        json.dump(j, f, separators=(",", ":"))
    os.replace(out + ".tmp", out)
    return j


def register(path, name=None, log=print, proxy=True):
    """Add a file to the pool (the file stays where it is) and make its proxy."""
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise FileNotFoundError(path)
    mid = media_id(path)
    kind = kind_of(path)
    info = probe(path)
    if kind == "still":
        info["duration"] = STILL_SECONDS
        info["fps"] = None
    item = {"id": mid, "name": name or os.path.basename(path), "path": path, "kind": kind, "added": time.time(),
            "state": "proxy", **info}
    with _lock:
        reg = load()
        old = reg.get(mid)
        if old and old.get("state") == "ready" and os.path.exists(proxy_path(mid, kind)):
            return old
        reg[mid] = item
        save(reg)
    if proxy:
        try:
            make_proxy(item, log)
        except Exception as e:
            item["state"] = "error"
            item["error"] = str(e)
        with _lock:
            reg = load()
            reg[mid] = item
            save(reg)
    return item


def get(mid):
    return load().get(mid)


def public(item):
    """What the browser sees of an item (no paths)."""
    keys = ("id", "name", "kind", "duration", "fps", "width", "height", "audio", "state", "error", "added")
    out = {k: item.get(k) for k in keys}
    out["proxy_url"] = f"api/media/{item['id']}/proxy" if item.get("proxy") else None
    out["thumb_url"] = f"api/media/{item['id']}/thumb" if item.get("thumb") else None
    out["wave_url"] = f"api/media/{item['id']}/wave" if item.get("audio") and item.get("kind") != "still" else None
    return out


# ---- generated test media ----

def write_png(path, width, height, pixel_rows):
    """A plain 8-bit RGB PNG from rows of bytes (no image library needed)."""
    raw = b"".join(b"\x00" + bytes(row) for row in pixel_rows)

    def chunk(t, data):
        c = struct.pack(">I", len(data)) + t + data
        return c + struct.pack(">I", zlib.crc32(t + data) & 0xFFFFFFFF)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


# 24 patches like a classic color checker (sRGB code values), then a 12 step grey ramp and 12 saturated hues
CHECKER = [(115, 82, 68), (194, 150, 130), (98, 122, 157), (87, 108, 67), (133, 128, 177), (103, 189, 170),
           (214, 126, 44), (80, 91, 166), (193, 90, 99), (94, 60, 108), (157, 188, 64), (224, 163, 46),
           (56, 61, 150), (70, 148, 73), (175, 54, 60), (231, 199, 31), (187, 86, 149), (8, 133, 161),
           (243, 243, 242), (200, 200, 200), (160, 160, 160), (122, 122, 121), (85, 85, 85), (52, 52, 52)]
GREYS = [round(i * 255 / 11) for i in range(12)]
HUES = [(255, 0, 0), (255, 128, 0), (255, 255, 0), (128, 255, 0), (0, 255, 0), (0, 255, 128), (0, 255, 255),
        (0, 128, 255), (0, 0, 255), (128, 0, 255), (255, 0, 255), (255, 0, 128)]


def chart_layout(width=1920, height=1080):
    """[(x0, y0, x1, y1, (r, g, b))] patches of the test chart: a 6x4 checker, a grey ramp row and a hue row."""
    patches = []
    mx, my = width // 24, height // 18
    pw = (width - 2 * mx) // 6
    ph = (height - 2 * my) * 4 // 6 // 4
    for i, c in enumerate(CHECKER):
        x, y = mx + (i % 6) * pw, my + (i // 6) * ph
        patches.append((x, y, x + pw, y + ph, c))
    rw = (width - 2 * mx) // 12
    rh = ((height - 2 * my) - 4 * ph) // 2
    for row, cols in ((0, [(g, g, g) for g in GREYS]), (1, HUES)):
        for i, c in enumerate(cols):
            x, y = mx + i * rw, my + 4 * ph + row * rh
            patches.append((x, y, x + rw, y + rh, c))
    return patches


def make_chart(path, width=1920, height=1080):
    bg = (40, 40, 40)
    rows = [bytearray(bg * width) for _ in range(height)]
    for (x0, y0, x1, y1, c) in chart_layout(width, height):
        # a 6 px border of background keeps measurement away from edges
        seg = bytes(c) * (x1 - x0 - 12)
        for y in range(y0 + 6, y1 - 6):
            rows[y][(x0 + 6) * 3:(x1 - 6) * 3] = seg
    write_png(path, width, height, rows)
    return path


def make_test_media(log=print):
    """A color chart still and a short synthetic clip with motion, a ramp and a tone, registered in the pool."""
    d = config.path("media", "generated", "x")
    d = os.path.dirname(d)
    items = []
    chart = os.path.join(d, "color-chart-1080p.png")
    if not os.path.exists(chart):
        make_chart(chart)
    items.append(register(chart, "Color chart 1080p", log))
    clip = os.path.join(d, "test-pattern-10s.mp4")
    if not os.path.exists(clip):
        vf = ("testsrc2=s=1920x1080:r=30:d=10,format=yuv420p")
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", vf, "-f", "lavfi",
                 "-i", "sine=frequency=440:sample_rate=48000:duration=10",
                 "-vf", "scale=in_color_matrix=bt709:out_color_matrix=bt709:out_range=tv", *h264_args("master"),
                 "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
                 "-c:a", "aac", "-shortest", "-movflags", "+faststart", clip], timeout=600)
        if r.returncode != 0:
            raise RuntimeError("could not make the test clip: " + r.stderr[-300:])
    items.append(register(clip, "Test pattern 10s", log))
    grad = os.path.join(d, "gradient-sweep-6s.mp4")
    if not os.path.exists(grad):
        src = ("gradients=s=1920x1080:r=30:d=6:c0=0x203040:c1=0xe0c090:c2=0x3080c0:c3=0xc04030:nb_colors=4:speed=0.02,"
               "format=yuv420p")
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", src, "-f", "lavfi",
                 "-i", "sine=frequency=220:sample_rate=48000:duration=6",
                 "-vf", "scale=in_color_matrix=bt709:out_color_matrix=bt709:out_range=tv", *h264_args("master"),
                 "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
                 "-c:a", "aac", "-shortest", "-movflags", "+faststart", grad], timeout=600)
        if r.returncode == 0:
            items.append(register(grad, "Gradient sweep 6s", log))
    return items


def excerpt(src, start, seconds, name, log=print):
    """Copy a few seconds of a file into the pool, re-encoded so it starts on a clean frame (the source is only
    read)."""
    d = os.path.dirname(config.path("media", "excerpts", "x"))
    out = os.path.join(d, safe_name(name))
    if not os.path.exists(out):
        r = run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-ss", str(start), "-i", src, "-t",
                 str(seconds), "-map", "0:v:0", "-map", "0:a:0?", *h264_args("master"), "-pix_fmt", "yuv420p",
                 "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
                 "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out], timeout=900)
        if r.returncode != 0:
            raise RuntimeError(r.stderr[-300:])
    return register(out, name, log)
