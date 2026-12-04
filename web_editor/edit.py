"""The edit list the browser sends to render, checked, and the render presets.

    {"edit_id": "a1b2c3", "name": "My edit", "preset": "youtube-1080p", "engine": "auto",
     "timeline": {"width": 1920, "height": 1080, "fps": 30, "fit": "fit"},
     "range": null or [first_frame, end_frame],                      # timeline frames, end exclusive
     "luts": {"<sha1>": "<.cube text>"},                             # baked node chains, one per distinct grade
     "clips": [{"media": "<media id>", "track": 1, "start": 0, "in": 0, "dur": 90,     # timeline frames
                "transform": {"zoom": 1, "pan": 0, "tilt": 0, "rotation": 0, "cropLeft": 0, "cropRight": 0,
                              "cropTop": 0, "cropBottom": 0, "flipX": false, "flipY": false},
                "lut": "<sha1>" or null,
                "nodes": [{"label": "", "enabled": true, "cdl": {"slope": [..], "offset": [..], "power": [..],
                                                                  "sat": 1.0}}]}]}

Optional (edits saved before these existed load and render as before):
     clip "kind": "title" with "title": {"text", "font": sans|serif|mono, "bold", "size" (px at timeline size), "color",
                  "x", "y" (center, fractions of the frame), "bg" (box color or null), "bgOpacity", "fadeIn",
                  "fadeOut" (frames)} and no media
     clip "tIn" / "tOut": {"kind": dissolve|dip|wipe, "dur": frames, "color" (dip), "dir": left|right|up|down (wipe)}
     clip "audio": {"gain": dB, "fadeIn": frames, "fadeOut": frames}
     clip "fusion": {"nodes": [{"id", "type", "inputs": {port: node id}, "params": {..}, "keys": {param: [[frame, v]]}}]}
     "mixer": {"tracks": {"A1": {"fader": dB, "pan": -1..1, "mute", "solo", "eq": {"low", "mid", "high"} dB,
                                 "comp": bool}}, "master": {"fader": dB}}
(see fx.py for what each does in the render).

"in" is the offset into the source in timeline frames (source seconds = in / fps). Track 1 is V1, the bottom
track; higher tracks cover lower ones. Transforms mean what they mean in Resolve's Inspector: zoom about the center
on top of the timeline's fit (scale to fit, or scale to fill with crop), pan and tilt in timeline pixels (tilt up is
positive), rotation in degrees, crops in source pixels that hide edges without moving the image.
"""

import hashlib
import re

from . import fx

PRESETS = {
    "youtube-1080p": {"label": "YouTube 1080p", "width": 1920, "height": 1080, "kbps": 16000},
    "shorts-1080x1920": {"label": "Vertical 1080 x 1920 (Shorts)", "width": 1080, "height": 1920, "kbps": 16000},
}
TRANSFORM_KEYS = {"zoom": 1.0, "pan": 0.0, "tilt": 0.0, "rotation": 0.0, "cropLeft": 0.0, "cropRight": 0.0,
                  "cropTop": 0.0, "cropBottom": 0.0, "flipX": False, "flipY": False}
LUT_ID = re.compile(r"^[0-9a-f]{8,64}$")
MAX_CLIPS = 500


def lut_id(text):
    return hashlib.sha1(text.encode()).hexdigest()[:16]


def _num(v, lo, hi, name):
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"{name} is not a number")
    if not (lo <= x <= hi):
        raise ValueError(f"{name} is out of range")
    return x


HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
NODE_ID = re.compile(r"^[A-Za-z0-9_]{1,24}$")


def _color(v, default):
    return v.lower() if isinstance(v, str) and HEX.match(v) else default


def _frames(v, hi, name):
    return int(_num(v or 0, 0, hi, name))


def _transition(t, name):
    if not t:
        return None
    if not isinstance(t, dict) or t.get("kind") not in fx.TRANSITION_KINDS:
        raise ValueError(f"{name}: unknown transition")
    return {"kind": t["kind"], "dur": max(1, _frames(t.get("dur", 30), 3600, name)),
            "color": _color(t.get("color"), "#000000"),
            "dir": t.get("dir") if t.get("dir") in fx.WIPE_DIRS else "left"}


def _title(t, dur):
    if not isinstance(t, dict):
        raise ValueError("a title has no settings")
    text = str(t.get("text") or "")[:500].replace("\r", "")
    return {"text": text or " ", "font": t.get("font") if t.get("font") in fx.FONTS else "sans",
            "bold": bool(t.get("bold", True)), "size": _num(t.get("size", 96), 4, 2000, "title size"),
            "color": _color(t.get("color"), "#ffffff"), "x": _num(t.get("x", 0.5), -2, 3, "title x"),
            "y": _num(t.get("y", 0.5), -2, 3, "title y"),
            "bg": _color(t.get("bg"), None) if t.get("bg") else None,
            "bgOpacity": _num(t.get("bgOpacity", 0.6), 0, 1, "title background opacity"),
            "fadeIn": min(dur, _frames(t.get("fadeIn"), 100_000, "fade in")),
            "fadeOut": min(dur, _frames(t.get("fadeOut"), 100_000, "fade out"))}


def _audio(a, dur):
    if not a:
        return None
    out = {"gain": _num(a.get("gain", 0), -96, 24, "clip gain"),
           "fadeIn": min(dur, _frames(a.get("fadeIn"), 1_000_000, "audio fade in")),
           "fadeOut": min(dur, _frames(a.get("fadeOut"), 1_000_000, "audio fade out"))}
    return None if out == {"gain": 0, "fadeIn": 0, "fadeOut": 0} else out


def check_fusion(comp):
    """A clean Fusion comp, or None when there is none."""
    if not comp:
        return None
    nodes_in = comp.get("nodes") if isinstance(comp, dict) else None
    if not isinstance(nodes_in, list) or not nodes_in:
        return None
    if len(nodes_in) > 64:
        raise ValueError("a Fusion comp has too many nodes")
    nodes = []
    seen = set()
    for n in nodes_in:
        nid, typ = str(n.get("id") or ""), n.get("type")
        if not NODE_ID.match(nid) or nid in seen or typ not in fx.NODE_TYPES:
            raise ValueError("a Fusion node has a bad id or type")
        seen.add(nid)
        p_in = n.get("params") or {}
        params = {}
        for k, (d, lo, hi) in fx.NODE_PARAMS.get(typ, {}).items():
            params[k] = _num(p_in.get(k, d), lo, hi, f"{typ} {k}")
        for k, d in fx.NODE_STR.get(typ, {}).items():
            v = p_in.get(k, d)
            if k == "color":
                v = _color(v, d)
            elif k == "font":
                v = v if v in fx.FONTS else "sans"
            else:
                v = (str(v or "")[:500].replace("\r", "")) or " "
            params[k] = v
        for k, d in fx.NODE_BOOL.get(typ, {}).items():
            params[k] = bool(p_in.get(k, d))
        keys = {}
        for k, ks in (n.get("keys") or {}).items():
            if k not in fx.KEYABLE.get(typ, ()) or not isinstance(ks, list):
                continue
            lo, hi = fx.NODE_PARAMS[typ][k][1:]
            keys[k] = sorted([[int(_num(f, 0, 10_000_000, "keyframe")), _num(v, lo, hi, f"{typ} {k}")]
                              for f, v in ks[:200]], key=lambda x: x[0])
        inputs = {}
        for port in fx.NODE_INPUTS[typ]:
            src = (n.get("inputs") or {}).get(port)
            if src:
                inputs[port] = str(src)
        nodes.append({"id": nid, "type": typ, "inputs": inputs, "params": params, "keys": keys,
                      "x": float(n.get("x") or 0), "y": float(n.get("y") or 0)})
    out = {"nodes": nodes}
    fx.comp_order(out)                 # raises on a loop or a missing MediaOut
    return out


def _mixer(m):
    m = m if isinstance(m, dict) else {}
    tracks = {}
    for k, t in (m.get("tracks") or {}).items():
        if not re.match(r"^A[1-8]$", str(k)) or not isinstance(t, dict):
            continue
        eq = t.get("eq") or {}
        tracks[k] = {"fader": _num(t.get("fader", 0), -96, 12, "fader"), "pan": _num(t.get("pan", 0), -1, 1, "pan"),
                     "mute": bool(t.get("mute")), "solo": bool(t.get("solo")), "comp": bool(t.get("comp")),
                     "eq": {b: _num(eq.get(b, 0), -24, 24, "EQ") for b in fx.EQ_BANDS}}
    master = {"fader": _num((m.get("master") or {}).get("fader", 0), -96, 12, "master fader")}
    return {"tracks": tracks, "master": master}


def check(req, media_lookup):
    """A clean copy of a render request, or ValueError. media_lookup(id) gives the pool item or None."""
    if not isinstance(req, dict):
        raise ValueError("the request is not an object")
    preset = req.get("preset") or "youtube-1080p"
    if preset not in PRESETS:
        raise ValueError(f"unknown preset {preset!r}")
    engine = req.get("engine") or "auto"
    if engine not in ("auto", "resolve", "ffmpeg"):
        raise ValueError("engine is auto, resolve or ffmpeg")
    tl = req.get("timeline") or {}
    P = PRESETS[preset]
    fps = _num(tl.get("fps", 30), 1, 120, "fps")
    timeline = {"width": P["width"], "height": P["height"], "fps": fps,
                "fit": "fill" if tl.get("fit") == "fill" else "fit"}
    edit_id = re.sub(r"[^A-Za-z0-9]", "", str(req.get("edit_id") or ""))[:16] or "edit"
    name = re.sub(r"[^A-Za-z0-9 ._-]+", "", str(req.get("name") or "Untitled edit")).strip()[:60] or "Untitled edit"
    luts = {}
    for k, v in (req.get("luts") or {}).items():
        if not LUT_ID.match(str(k)) or not isinstance(v, str) or "LUT_3D_SIZE" not in v or len(v) > 40_000_000:
            raise ValueError("a LUT is not a .cube")
        luts[k] = v
    clips = []
    raw = req.get("clips") or []
    if not isinstance(raw, list) or not raw:
        raise ValueError("the timeline is empty")
    if len(raw) > MAX_CLIPS:
        raise ValueError("too many clips")
    for i, c in enumerate(raw):
        is_title = c.get("kind") == "title"
        item = None if is_title else media_lookup(str(c.get("media")))
        if not item and not is_title:
            raise ValueError(f"clip {i + 1}: unknown media")
        if item and item.get("kind") == "audio":
            continue
        start = int(_num(c.get("start", 0), 0, 10_000_000, "start"))
        dur = int(_num(c.get("dur", 0), 1, 10_000_000, "dur"))
        cin = 0 if is_title else int(_num(c.get("in", 0), 0, 10_000_000, "in"))
        tr = dict(TRANSFORM_KEYS)
        for k, d in TRANSFORM_KEYS.items():
            v = (c.get("transform") or {}).get(k, d)
            tr[k] = bool(v) if isinstance(d, bool) else _num(v, -100_000, 100_000, k)
        tr["zoom"] = max(0.01, min(100.0, tr["zoom"]))
        lut = c.get("lut")
        if lut is not None and lut not in luts:
            raise ValueError(f"clip {i + 1}: its LUT was not sent")
        nodes = []
        for n in (c.get("nodes") or [])[:32]:
            cdl = n.get("cdl") or {}
            nodes.append({"label": str(n.get("label") or "")[:40], "enabled": bool(n.get("enabled", True)),
                          "cdl": {k: [float(x) for x in (cdl.get(k) or [1 if k != "offset" else 0] * 3)][:3]
                                  for k in ("slope", "offset", "power")} | {"sat": float(cdl.get("sat", 1.0))}})
        clip = {"media": item["id"] if item else None, "track": int(_num(c.get("track", 1), 1, 8, "track")),
                "start": start, "in": cin, "dur": dur, "transform": tr, "lut": lut, "nodes": nodes}
        if is_title:
            clip["kind"] = "title"
            clip["title"] = _title(c.get("title"), dur)
        for k in ("tIn", "tOut"):
            t = _transition(c.get(k), f"clip {i + 1}")
            if t:
                clip[k] = t
        a = None if is_title else _audio(c.get("audio"), dur)
        if a:
            clip["audio"] = a
        comp = check_fusion(c.get("fusion"))
        if comp and fx.has_comp(comp):
            clip["fusion"] = comp
        clips.append(clip)
    if not clips:
        raise ValueError("the timeline has no video")
    end = max(c["start"] + c["dur"] for c in clips)
    rng = req.get("range")
    if rng:
        a, b = int(_num(rng[0], 0, end, "range")), int(_num(rng[1], 0, end, "range"))
        rng = [a, b] if b > a else None
    output = "still" if req.get("output") == "still" else "video"     # still: the first frame, 16-bit (color check)
    output = req.get("output") if req.get("output") in ("still", "patch", "audio") else output
    return {"edit_id": edit_id, "name": name, "preset": preset, "engine": engine, "timeline": timeline,
            "range": rng or [0, end], "luts": luts, "clips": clips, "output": output, "mixer": _mixer(req.get("mixer"))}


def has_mix(job):
    """True when the audio is more than the clips at their own level (the Resolve side then takes the ffmpeg mix)."""
    m = job.get("mixer") or {}
    if abs((m.get("master") or {}).get("fader", 0)) > 1e-9:
        return True
    for t in (m.get("tracks") or {}).values():
        if t["mute"] or t["solo"] or t["comp"] or abs(t["fader"]) > 1e-9 or abs(t["pan"]) > 1e-9 \
                or any(abs(v) > 1e-9 for v in t["eq"].values()):
            return True
    return any(c.get("audio") for c in job["clips"])


def in_range(clips, rng):
    """The clips cut to the render range, with starts relative to its first frame."""
    a, b = rng
    out = []
    for c in clips:
        s, e = c["start"], c["start"] + c["dur"]
        if e <= a or s >= b:
            continue
        cut_in = max(0, a - s)
        n = dict(c)
        n["_orig"] = c.get("_orig", c)
        n["start"] = max(s, a) - a
        n["in"] = c["in"] + cut_in
        n["dur"] = min(e, b) - max(s, a)
        out.append(n)
    return out
