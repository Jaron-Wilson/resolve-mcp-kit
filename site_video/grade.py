"""Reference look matching over the queue's HTTP API, so a chat (the Odysseus mod) can grade a clip in the Resolve on
this computer: POST /api/grade/match with the image as the body, GET /api/grade/preview/<file> for the before/after.

The work itself is resolve_mcp.grade_tools.match_reference. It waits for no one: if a site video is being edited in
Resolve at that moment, it answers 409 instead of fighting over the open project.
"""

import os
import re
import time
from typing import Dict, Tuple

MAX_IMAGE = 40 << 20
SCOPES = ("clip", "track", "timeline")


def _arg(qs, k, default=""):
    return (qs.get(k) or [default])[0]


def match_upload(q, stream, size: int, qs) -> Tuple[int, Dict]:
    """The request body is the reference image. Query: name, strength, node, scope, track, timeline."""
    from resolve_mcp import grade_tools
    if size <= 0:
        return 400, {"error": "send the reference image as the request body"}
    if size > MAX_IMAGE:
        return 413, {"error": f"too big: at most {MAX_IMAGE >> 20} MB"}
    scope = _arg(qs, "scope", "clip")
    if scope not in SCOPES:
        return 400, {"error": f"scope must be one of {', '.join(SCOPES)}"}
    try:
        strength = float(_arg(qs, "strength", "0.8"))
        track = int(_arg(qs, "track", "0") or 0)
    except ValueError:
        return 400, {"error": "strength must be a number 0..1 and track a whole number"}
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(_arg(qs, "name", "reference.png")))[-60:] or "reference"
    ext = os.path.splitext(name)[1].lower()
    if ext not in (".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp"):
        name += ".png"
    path = os.path.join(grade_tools.work_dir(), f"ref-{time.strftime('%Y%m%d-%H%M%S')}-{name}")
    left = size
    with open(path, "wb") as f:
        while left > 0:
            b = stream.read(min(1 << 20, left))
            if not b:
                break
            f.write(b)
            left -= len(b)
    try:
        from PIL import Image
        with Image.open(path) as im:
            im.verify()
    except Exception:
        os.remove(path)
        return 400, {"error": "that is not an image this can read (PNG, JPEG, WebP, TIFF or BMP)"}
    if not q._edit.acquire(blocking=False):
        return 409, {"error": "a site video is being edited in Resolve right now; try again when it is done"}
    try:
        res = grade_tools.match_reference(path, strength=strength, node=_arg(qs, "node", "auto") or "auto",
                                          scope=scope, track=track or None, timeline=_arg(qs, "timeline") or None)
    except RuntimeError as e:
        return 409, {"error": str(e)}
    finally:
        q._edit.release()
    for g in res.get("graded", []):
        g["preview_url"] = "/api/grade/preview/" + os.path.basename(g["preview"])
    return 200, res


def preview_path(name: str):
    """A preview image this API made, by file name only (nothing else in the folder is served)."""
    from resolve_mcp import grade_tools
    if not re.fullmatch(r"[A-Za-z0-9._-]+-preview\.jpg", name or ""):
        return None
    p = os.path.join(grade_tools.work_dir(), name)
    return p if os.path.isfile(p) else None
