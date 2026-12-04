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

from . import config, fx, media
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


def _textfile(out_path, key, text):
    d = out_path + ".text"
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, f"{key}.txt")
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    return p


def build(job, lut_paths, out_path):
    """The ffmpeg command line for a checked edit (see edit.check). job["output"]: "video" (the preset's H.264 with
    audio), "still" (the first frame, 16-bit PNG), "patch" (video only, ProRes 422 HQ, for the Resolve side) or
    "audio" (the mix only, measured with ebur128; out_path is ignored) or "wav" (the mix only, 24-bit WAV)."""
    tl = job["timeline"]
    W, H, fps = tl["width"], tl["height"], tl["fps"]
    a, b = job["range"]
    total = (b - a) / fps
    output = job.get("output") or "video"
    layers, notes = fx.plan(job["clips"], fps)
    layers = fx.cut(layers, job["range"])
    args = [config.FFMPEG, "-y", "-hide_banner", "-loglevel", "info" if output == "audio" else "error",
            "-progress", "pipe:1", "-nostats"]
    graph = []
    n_in = 0
    fonts = {}

    def font(name, bold):
        if (name, bold) not in fonts:
            fonts[(name, bold)] = fx.font_file(name, bold)
        return fonts[(name, bold)]

    def add_input(*opts):
        nonlocal n_in
        args.extend(opts)
        n_in += 1
        return n_in - 1

    if output not in ("audio", "wav"):
        graph.append(f"color=c=black:s={W}x{H}:r={fps}:d={total:.6f},format=gbrp[base0]")
        last = "base0"
        for i, L in enumerate(layers):
            start_s, dur_s = L["start"] / fps, L["dur"] / fps
            if L["kind"] == "dip":
                f = [f"color=c={fx.ff_color(L['color'])}:s={W}x{H}:r={fps}:d={dur_s:.6f},format=gbrap",
                     f"setpts=PTS-STARTPTS+{start_s:.6f}/TB"] + fx.fade_filters(L["fades"], fps)
                graph.append(",".join(f) + f"[c{i}]")
                x = y = 0
            else:
                c = L["clip"]
                item = c["item"]
                comp = c.get("fusion") if fx.has_comp(c.get("fusion")) else None
                if c.get("title"):
                    src = fx.title_source(c, W, H, fps, dur_s, _textfile(out_path, f"title{i}", c["title"]["text"]),
                                          font(c["title"]["font"], c["title"]["bold"]))
                    f = [src]
                    item = {"kind": "title", "width": W, "height": H}
                    head = ""
                else:
                    in_s = L["in"] / fps
                    if item["kind"] == "still":
                        k = add_input("-loop", "1", "-framerate", str(fps), "-t", f"{dur_s:.6f}", "-i", item["path"])
                        rng = "pc"
                    else:
                        k = add_input("-ss", f"{in_s:.6f}", "-t", f"{dur_s:.6f}", "-i", item["path"])
                        rng = "pc" if (item.get("color") or {}).get("range") == "pc" else "tv"
                    head = f"[{k}:v]"
                    # video: YUV to RGB with the Rec. 709 matrix; stills are RGB already (a matrix there would shift
                    # colors)
                    conv = [] if item["kind"] == "still" else [f"scale=in_color_matrix=bt709:in_range={rng}:flags=bicubic"]
                    f = [f"fps={fps}"] + conv
                    if comp:
                        # Fusion works on the clip fitted to the timeline frame, before the grade (Resolve's order:
                        # Fusion, then Color, then the Edit page sizing)
                        mode = "increase" if tl["fit"] == "fill" else "decrease"
                        f += ["format=rgba", f"scale={W}:{H}:force_original_aspect_ratio={mode}:flags=bicubic",
                              f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black@0" if mode == "decrease" else f"crop={W}:{H}",
                              "setpts=PTS-STARTPTS"]
                        item = {"kind": "comp", "width": W, "height": H}
                    else:
                        f.append("format=gbrp16le")
                if comp:
                    pre = f"cp{i}_"
                    graph.append(head + ",".join(f) + f"[{pre}in]")
                    tf = lambda nid, text, i=i: _textfile(out_path, f"comp{i}_{nid}", text)
                    cf, out_label = fx.fusion_graph(comp, f"{pre}in", W, H, fps, dur_s, pre, tf, font,
                                                    off_s=-L["head"] / fps)
                    graph.extend(cf)
                    head, f = f"[{out_label}]", []
                if c.get("lut"):
                    f.append(f"lut3d=file='{_ff_path(lut_paths[c['lut']])}':interp=trilinear")
                w, h, cx, cy, rot, (cl, ct, cw, ch) = clip_geometry(c, item, W, H, tl["fit"])
                sw, sh = max(2, round(w / 2) * 2), max(2, round(h / 2) * 2)
                t = c["transform"]
                if t["flipX"]:
                    f.append("hflip")
                if t["flipY"]:
                    f.append("vflip")
                if (cl, ct, cw, ch) != (0, 0, item.get("width"), item.get("height")):
                    f.append(f"crop={int(cw)}:{int(ch)}:{int(cl)}:{int(ct)}")
                if (sw, sh) != (item.get("width"), item.get("height")) or item["kind"] not in ("title", "comp"):
                    f.append(f"scale={sw}:{sh}:flags=bicubic")
                f.append("format=gbrap")
                ow, oh = sw, sh
                if rot % 360:
                    ar = math.radians(rot)
                    ow = int(math.ceil(abs(sw * math.cos(ar)) + abs(sh * math.sin(ar)))) // 2 * 2 + 2
                    oh = int(math.ceil(abs(sw * math.sin(ar)) + abs(sh * math.cos(ar)))) // 2 * 2 + 2
                    f.append(f"rotate=a={-ar:.8f}:ow={ow}:oh={oh}:c=none")
                f.append(f"setpts=PTS-STARTPTS+{start_s:.6f}/TB")
                f += fx.fade_filters(L["fades"], fps) + fx.wipe_filters(L["wipes"], fps)
                graph.append(head + ",".join(f) + f"[c{i}]")
                x, y = round(cx - ow / 2), round(cy - oh / 2)
            nxt = f"base{i + 1}"
            graph.append(f"[{last}][c{i}]overlay=x={x}:y={y}:format=gbrp:eof_action=pass:"
                         f"enable='between(t,{start_s:.6f},{start_s + dur_s - 0.5 / fps:.6f})'[{nxt}]")
            last = nxt
        if output == "still":
            graph.append(f"[{last}]format=rgb48be,trim=end_frame=1[vout]")
            args += ["-filter_complex", ";".join(graph), "-map", "[vout]", "-frames:v", "1", "-update", "1", out_path]
            return args, 1 / fps
        if output == "patch":
            graph.append(f"[{last}]scale=out_color_matrix=bt709:out_range=tv,format=yuv422p10le,"
                         f"trim=duration={total:.6f}[vout]")
            args += ["-filter_complex", ";".join(graph), "-map", "[vout]", "-c:v", "prores_ks", "-profile:v", "3",
                     "-r", str(fps), "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                     "-color_range", "tv", out_path]
            return args, total
        graph.append(f"[{last}]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,trim=duration={total:.6f}[vout]")
    _audio_graph(job, args, graph, add_input, fps)
    if output == "wav":
        args += ["-filter_complex", ";".join(graph), "-map", "[aout]", "-c:a", "pcm_s24le", "-ar", "48000", out_path]
        return args, total
    if output == "audio":
        graph.append("[aout]ebur128=peak=true[ameas]")
        args += ["-filter_complex", ";".join(graph), "-map", "[ameas]", "-f", "null", "-"]
        return args, total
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


def _audio_graph(job, args, graph, add_input, fps):
    """Clip audio at its place with clip gain and fades, summed per track through the track's channel strip (EQ,
    compressor, fader, pan), the audible tracks summed with a silent bed, then the master fader: [aout]."""
    a, b = job["range"]
    total = (b - a) / fps
    mixer = job.get("mixer") or {}
    clips = [c for c in job["clips"] if not c.get("title") and (c.get("item") or {}).get("audio")
             and c["item"].get("kind") not in ("still",)]
    by_track = {}
    for c in in_range(clips, job["range"]):
        k = add_input("-vn", "-ss", f"{c['in'] / fps:.6f}", "-t", f"{c['dur'] / fps:.6f}", "-i", c["item"]["path"])
        orig = next(o for o in clips if o is c.get("_orig"))
        au = orig.get("audio") or {}
        ms = int(round(c["start"] / fps * 1000))
        f = ["aresample=48000", "aformat=channel_layouts=stereo", "asetpts=PTS-STARTPTS"]
        env = fx.envelope(au.get("gain", 0), au.get("fadeIn", 0), au.get("fadeOut", 0), orig["dur"], fps,
                          c["start"] + a - orig["start"])
        if env:
            f.append(env)
        f.append(f"adelay={ms}|{ms}")
        lab = f"a{k}"
        graph.append(f"[{k}:a]" + ",".join(f) + f"[{lab}]")
        by_track.setdefault(c["track"], []).append(lab)
    buses = []
    for n in fx.audible_tracks(mixer, sorted(by_track)):
        labs = by_track[n]
        strip = fx.strip_filters((mixer.get("tracks") or {}).get(f"A{n}") or {})
        if len(labs) == 1 and not strip:
            buses.append(labs[0])
            continue
        src = "".join(f"[{l}]" for l in labs)
        f = ([f"amix=inputs={len(labs)}:normalize=0:duration=longest"] if len(labs) > 1 else ["anull"]) + strip
        graph.append(src + ",".join(f) + f"[tb{n}]")
        buses.append(f"tb{n}")
    bed = add_input("-f", "lavfi", "-t", f"{total:.6f}", "-i", "anullsrc=r=48000:cl=stereo")
    master = float((mixer.get("master") or {}).get("fader") or 0)
    tail = f",volume={fx.num(fx.db(master))}" if abs(master) > 1e-9 else ""
    graph.append(f"[{bed}:a]" + "".join(f"[{l}]" for l in buses)
                 + f"amix=inputs={len(buses) + 1}:normalize=0:duration=first{tail}[aout]")


def measure(job, lut_paths=None):
    """Integrated loudness (LUFS), loudness range (LU) and true peak (dBTP) of the edit's mix, with ebur128."""
    job = dict(job, output="audio")
    args, total = build(job, lut_paths or {}, os.path.join(config.DATA, "loudness"))
    p = subprocess.run(args, capture_output=True, text=True, creationflags=NO_WINDOW, timeout=max(60, total * 4))
    txt = p.stderr
    if p.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + (txt.strip().splitlines() or ["?"])[-1][:300])
    summary = txt[txt.rfind("Summary:"):] if "Summary:" in txt else txt
    out = {"seconds": round(total, 3)}
    for key, pat in (("integrated", r"I:\s+(-?[\d.]+|-inf)\s+LUFS"), ("range", r"LRA:\s+(-?[\d.]+)\s+LU"),
                     ("true_peak", r"Peak:\s+(-?[\d.]+|-inf)\s+dBFS")):
        m = re.search(pat, summary)
        out[key] = (None if m.group(1) == "-inf" else float(m.group(1))) if m else None
    return out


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
