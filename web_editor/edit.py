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

"in" is the offset into the source in timeline frames (source seconds = in / fps). Track 1 is V1, the bottom
track; higher tracks cover lower ones. Transforms mean what they mean in Resolve's Inspector: zoom about the center
on top of the timeline's fit (scale to fit, or scale to fill with crop), pan and tilt in timeline pixels (tilt up is
positive), rotation in degrees, crops in source pixels that hide edges without moving the image.
"""

import hashlib
import re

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
        item = media_lookup(str(c.get("media")))
        if not item:
            raise ValueError(f"clip {i + 1}: unknown media")
        if item.get("kind") == "audio":
            continue
        start = int(_num(c.get("start", 0), 0, 10_000_000, "start"))
        dur = int(_num(c.get("dur", 0), 1, 10_000_000, "dur"))
        cin = int(_num(c.get("in", 0), 0, 10_000_000, "in"))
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
        clips.append({"media": item["id"], "track": int(_num(c.get("track", 1), 1, 8, "track")), "start": start,
                      "in": cin, "dur": dur, "transform": tr, "lut": lut, "nodes": nodes})
    if not clips:
        raise ValueError("the timeline has no video")
    end = max(c["start"] + c["dur"] for c in clips)
    rng = req.get("range")
    if rng:
        a, b = int(_num(rng[0], 0, end, "range")), int(_num(rng[1], 0, end, "range"))
        rng = [a, b] if b > a else None
    output = "still" if req.get("output") == "still" else "video"     # still: the first frame, 16-bit (color check)
    return {"edit_id": edit_id, "name": name, "preset": preset, "engine": engine, "timeline": timeline,
            "range": rng or [0, end], "luts": luts, "clips": clips, "output": output}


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
        n["start"] = max(s, a) - a
        n["in"] = c["in"] + cut_in
        n["dur"] = min(e, b) - max(s, a)
        out.append(n)
    return out
