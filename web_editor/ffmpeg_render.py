"""The fallback render: the same edit, the same baked LUTs, through ffmpeg (used when Resolve is not available).

Each clip is decoded to 16-bit RGB with the Rec. 709 matrix, gets its LUT (lut3d, trilinear, as Resolve and the
browser apply it), its crop, zoom, rotation and position, and is laid over a black timeline; higher tracks over
lower ones. Audio of the clips is mixed at their timeline positions.
"""

import math
import os
import re
import subprocess
import time

from . import config, media
from .edit import PRESETS, in_range

NO_WINDOW = media.NO_WINDOW


def _ff_path(p):
    """A path inside a filter graph: forward slashes, the drive colon and quotes escaped."""
    p = os.path.abspath(p).replace("\\", "/")
    return p.replace(":", "\\:").replace("'", "\\'")


def clip_geometry(c, item, W, H, fit):
    """Size and placement of a clip on the timeline: (scaled width, height, center x, center y, angle in degrees)."""
    w, h = item.get("width") or W, item.get("height") or H
    t = c["transform"]
    base = (max if fit == "fill" else min)(W / w, H / h)
    s = base * t["zoom"]
    l, r, top, bot = (max(0.0, t[k]) for k in ("cropLeft", "cropRight", "cropTop", "cropBottom"))
    cw, ch = max(2.0, w - l - r), max(2.0, h - top - bot)
    # the crop (on the picture as shown, after any flip) hides edges without moving the image: the visible part's
    # center moves off the source center
    dx, dy = (l - r) / 2 * s, (top - bot) / 2 * s
    a = math.radians(t["rotation"])
    # Resolve's rotation is counter-clockwise for positive angles; screen y points down
    rx = dx * math.cos(a) + dy * math.sin(a)
    ry = -dx * math.sin(a) + dy * math.cos(a)
    cx = W / 2 + t["pan"] + rx
    cy = H / 2 - t["tilt"] + ry
    return cw * s, ch * s, cx, cy, t["rotation"], (l, top, cw, ch)


def build(job, lut_paths, out_path):
    """The ffmpeg command line for a checked edit (see edit.check)."""
    tl = job["timeline"]
    W, H, fps = tl["width"], tl["height"], tl["fps"]
    a, b = job["range"]
    total = (b - a) / fps
    clips = sorted(in_range(job["clips"], job["range"]), key=lambda c: (c["track"], c["start"]))
    args = [config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats"]
    graph = [f"color=c=black:s={W}x{H}:r={fps}:d={total:.6f},format=gbrp[base0]"]
    audio = []
    last = "base0"
    for i, c in enumerate(clips):
        item = c["item"]
        start_s, in_s, dur_s = c["start"] / fps, c["in"] / fps, c["dur"] / fps
        if item["kind"] == "still":
            args += ["-loop", "1", "-framerate", str(fps), "-t", f"{dur_s:.6f}", "-i", item["path"]]
            rng = "pc"
        else:
            args += ["-ss", f"{in_s:.6f}", "-t", f"{dur_s:.6f}", "-i", item["path"]]
            rng = "pc" if (item.get("color") or {}).get("range") == "pc" else "tv"
        w, h, cx, cy, rot, (cl, ct, cw, ch) = clip_geometry(c, item, W, H, tl["fit"])
        sw, sh = max(2, round(w / 2) * 2), max(2, round(h / 2) * 2)
        # video: YUV to RGB with the Rec. 709 matrix; stills are RGB already (a matrix there would shift colors)
        f = [f"fps={fps}"] + ([] if item["kind"] == "still" else [f"scale=in_color_matrix=bt709:in_range={rng}:flags=bicubic"]) + ["format=gbrp16le"]
        if c.get("lut"):
            f.append(f"lut3d=file='{_ff_path(lut_paths[c['lut']])}':interp=trilinear")
        t = c["transform"]
        if t["flipX"]:
            f.append("hflip")
        if t["flipY"]:
            f.append("vflip")
        if (cl, ct, cw, ch) != (0, 0, item.get("width"), item.get("height")):
            f.append(f"crop={int(cw)}:{int(ch)}:{int(cl)}:{int(ct)}")
        f.append(f"scale={sw}:{sh}:flags=bicubic")
        f.append("format=gbrap")
        ow, oh = sw, sh
        if rot % 360:
            ar = math.radians(rot)
            ow = int(math.ceil(abs(sw * math.cos(ar)) + abs(sh * math.sin(ar)))) // 2 * 2 + 2
            oh = int(math.ceil(abs(sw * math.sin(ar)) + abs(sh * math.cos(ar)))) // 2 * 2 + 2
            f.append(f"rotate=a={-ar:.8f}:ow={ow}:oh={oh}:c=none")
        f.append(f"setpts=PTS-STARTPTS+{start_s:.6f}/TB")
        graph.append(f"[{i}:v]" + ",".join(f) + f"[c{i}]")
        x, y = round(cx - ow / 2), round(cy - oh / 2)
        nxt = f"base{i + 1}"
        graph.append(f"[{last}][c{i}]overlay=x={x}:y={y}:format=gbrp:eof_action=pass:"
                     f"enable='between(t,{start_s:.6f},{start_s + dur_s - 0.5 / fps:.6f})'[{nxt}]")
        last = nxt
        if item.get("audio"):
            ms = int(round(start_s * 1000))
            graph.append(f"[{i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,"
                         f"adelay={ms}|{ms}[a{i}]")
            audio.append(f"[a{i}]")
    if job.get("output") == "still":
        graph.append(f"[{last}]format=rgb48be,trim=end_frame=1[vout]")
        args += ["-filter_complex", ";".join(graph), "-map", "[vout]", "-frames:v", "1", "-update", "1", out_path]
        return args, 1 / fps
    graph.append(f"[{last}]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,trim=duration={total:.6f}[vout]")
    n_in = len(clips)
    args += ["-f", "lavfi", "-t", f"{total:.6f}", "-i", "anullsrc=r=48000:cl=stereo"]
    graph.append(f"[{n_in}:a]" + "".join(audio) + f"amix=inputs={len(audio) + 1}:normalize=0:duration=first[aout]")
    P = PRESETS[job["preset"]]
    args += ["-filter_complex", ";".join(graph), "-map", "[vout]", "-map", "[aout]", *media.h264_args("master"),
             "-b:v", f"{P['kbps']}k", "-maxrate", f"{P['kbps'] * 3 // 2}k", "-bufsize", f"{P['kbps'] * 2}k",
             "-r", str(fps), "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
             "-color_range", "tv", "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart", out_path]
    # -cq with nvenc ignores -b:v 0 when a bitrate is given; keep the vbr target from the preset
    if "-cq" in args:
        i = args.index("-b:v")
        if args[i + 1] == "0":
            del args[i:i + 2]
    return args, total


def render(job, lut_paths, out_path, progress=lambda pct, msg: None):
    args, total = build(job, lut_paths, out_path)
    log_path = out_path + ".ffmpeg.txt"
    with open(log_path, "w", encoding="utf-8") as lf:
        lf.write(" ".join(f'"{a}"' if " " in a else a for a in args) + "\n")
    p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, creationflags=NO_WINDOW)
    t0 = time.time()
    for line in p.stdout:
        m = re.match(r"out_time_us=(\d+)", line.strip())
        if m and total > 0:
            pct = min(99.0, int(m.group(1)) / 1e6 / total * 100)
            progress(pct, f"ffmpeg {pct:.0f}%")
    err = p.stderr.read()
    p.wait()
    with open(log_path, "a", encoding="utf-8") as lf:
        lf.write(err)
    if p.returncode != 0 or not os.path.exists(out_path):
        raise RuntimeError("ffmpeg failed: " + (err.strip().splitlines() or ["?"])[-1][:300])
    progress(100.0, f"ffmpeg done in {time.time() - t0:.0f} s")
    return out_path
