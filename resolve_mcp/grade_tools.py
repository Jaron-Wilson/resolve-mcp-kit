"""Grade clips in Resolve to match a reference image (the look math is in lookmatch.py).

    match_reference(ref_path, strength=0.8, node="auto", scope="clip")

For each clip: export the frame under the playhead (scope "clip") or the clip's middle frame (scopes "track" and
"timeline") with Project.ExportCurrentFrameAsStill, fit the look, write a 33^3 .cube into a "RefMatch" folder under
Resolve's LUT folder, Project.RefreshLUTList, then Graph.SetLUT on one node.

Which node. Resolve's scripting API cannot add nodes, so this never makes one and never touches a node that has a
grade. With node="auto" it uses, in order: a node labelled "RefMatch" (make one with Alt+S on the Color page and
label it), a node that already holds a RefMatch LUT (a re-run replaces it), or the last node if it is empty (no
tools, no LUT; a fresh clip's only node is). Otherwise it stops and says how to add the node. node=<label> uses the
node with that label; node=<number> uses that node only if it is empty or already a RefMatch node.

The exported frame is what the clip looks like at that point, so a RefMatch node should be the last serial node:
the look is matched to the grade that comes before it. While the frame is exported, a RefMatch node that already has
a LUT is switched off for a moment so the old match does not feed the new one.

Paths (on the computer running Resolve):
  RESOLVE_LUT_DIR        Resolve's LUT folder (default: the master LUT folder of this OS). LUTs go in RefMatch\\.
  RESOLVE_REFMATCH_DIR   where exported frames (deleted after use) and preview images go (default: ~/RefMatch).

CLI:  python -m resolve_mcp.grade_tools REF.png [--strength 0.8] [--node auto] [--scope clip|track|timeline]
"""

import argparse
import json
import os
import re
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

from . import connection as c

LABEL = "RefMatch"
SCOPES = ("clip", "track", "timeline")


def default_lut_dir() -> str:
    if os.environ.get("RESOLVE_LUT_DIR"):
        return os.environ["RESOLVE_LUT_DIR"]
    if sys.platform.startswith("win"):
        pd = os.environ.get("PROGRAMDATA", r"C:\ProgramData")
        return os.path.join(pd, "Blackmagic Design", "DaVinci Resolve", "Support", "LUT")
    if sys.platform == "darwin":
        return "/Library/Application Support/Blackmagic Design/DaVinci Resolve/LUT"
    return "/opt/resolve/LUT"


def work_dir() -> str:
    d = os.environ.get("RESOLVE_REFMATCH_DIR") or os.path.join(os.path.expanduser("~"), "RefMatch")
    os.makedirs(d, exist_ok=True)
    return d


def _safe(s: str, n: int = 40) -> str:
    return (re.sub(r"[^A-Za-z0-9._-]+", "_", s or "").strip("._") or "clip")[:n]


# ---------------------------------------------------------------- timecode

def _fps(tl, p) -> Tuple[float, bool]:
    raw = None
    try:
        raw = tl.GetSetting("timelineFrameRate")
    except Exception:
        pass
    raw = raw or p.GetSetting("timelineFrameRate") or 24
    df = "DF" in str(raw).upper()
    try:
        df = df or str(tl.GetSetting("timelineDropFrameTimecode") or "0") == "1"
    except Exception:
        pass
    fps = float(str(raw).upper().replace("DF", "").strip())
    return fps, df and round(fps, 2) in (29.97, 59.94)


def frames_to_tc(frame: int, fps: float, drop: bool = False) -> str:
    """Absolute frame number -> HH:MM:SS:FF (HH:MM:SS;FF with drop frame), as Resolve's timecode fields take it."""
    nominal = int(round(fps))
    f = int(frame)
    if drop:
        dropn = 2 if nominal == 30 else 4
        per10 = nominal * 600 - dropn * 9
        d, m = divmod(f, per10)
        if m > dropn:
            f += dropn * 9 * d + dropn * ((m - dropn) // (nominal * 60 - dropn))
        else:
            f += dropn * 9 * d
    ff = f % nominal
    s = f // nominal
    sep = ";" if drop else ":"
    return f"{s // 3600 % 24:02d}:{s // 60 % 60:02d}:{s % 60:02d}{sep}{ff:02d}"


# ---------------------------------------------------------------- nodes

class _Graph:
    """Graph API (Resolve 18.5+: TimelineItem.GetNodeGraph()) with a fallback to the older TimelineItem methods."""

    def __init__(self, item):
        g = None
        try:
            g = item.GetNodeGraph()
        except Exception:
            g = None
        self.g = g if g else item

    def count(self) -> int:
        return int(self.g.GetNumNodes() or 0)

    def label(self, i) -> str:
        try:
            return str(self.g.GetNodeLabel(i) or "")
        except Exception:
            return ""

    def lut(self, i) -> str:
        try:
            return str(self.g.GetLUT(i) or "")
        except Exception:
            return ""

    def tools(self, i) -> List[str]:
        try:
            return [str(t) for t in (self.g.GetToolsInNode(i) or [])]
        except Exception:
            return []

    def set_lut(self, i, path) -> bool:
        return bool(self.g.SetLUT(i, path))

    def enable(self, i, on) -> bool:
        try:
            return bool(self.g.SetNodeEnabled(i, on))
        except Exception:
            return False


def _ours(lut: str) -> bool:
    return LABEL.lower() in lut.replace("\\", "/").lower().split("/")


def _empty(g: _Graph, i: int) -> bool:
    return not g.lut(i) and not g.tools(i)


def choose_node(g: _Graph, node: Any = "auto") -> int:
    """The node index to put the LUT on, or RuntimeError explaining why none is safe."""
    n = g.count()
    if n < 1:
        raise RuntimeError("the clip has no color nodes (is it a video clip?)")
    spec = str(node if node is not None else "auto").strip()
    if spec.isdigit():
        i = int(spec)
        if not 1 <= i <= n:
            raise RuntimeError(f"node {i} does not exist; the clip has {n} node(s)")
        if _empty(g, i) or _ours(g.lut(i)) or g.label(i).lower() == LABEL.lower():
            return i
        raise RuntimeError(f"node {i} already has a grade ({', '.join(g.tools(i)) or g.lut(i)}); not overwriting "
                           "it. Add a serial node (Alt+S on the Color page) and pass its number, or label it "
                           f"{LABEL}.")
    want = LABEL if spec.lower() in ("", "auto") else spec
    for i in range(1, n + 1):
        if g.label(i).strip().lower() == want.lower():
            return i
    if spec.lower() not in ("", "auto"):
        raise RuntimeError(f"no node is labelled {spec!r}")
    for i in range(n, 0, -1):
        if _ours(g.lut(i)):
            return i
    if _empty(g, n):
        return n
    raise RuntimeError(
        f"every node of this clip has a grade, and Resolve's scripting cannot add a node. On the Color page select "
        f"the last node, press Alt+S to add a serial node (optionally label it {LABEL}), then run this again.")


# ---------------------------------------------------------------- frames

def _export_frame(r, p, path: str) -> str:
    """The frame under the playhead, as Resolve shows it, to path (PNG)."""
    if os.path.exists(path):
        os.remove(path)
    ok = p.ExportCurrentFrameAsStill(path)
    if not ok and r.GetCurrentPage() != "color":
        r.OpenPage("color")             # some versions only export from the Color page
        ok = p.ExportCurrentFrameAsStill(path)
    for _ in range(50):                 # the file can land a moment after the call returns
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return path
        time.sleep(0.2)
    raise RuntimeError("Resolve did not export the current frame (Project.ExportCurrentFrameAsStill"
                       f" returned {ok}). Is a clip under the playhead on the current timeline?")


def _items(tl, scope: str, track: Optional[int]) -> List[Any]:
    if scope == "clip":
        it = tl.GetCurrentVideoItem()
        if it is None:
            raise RuntimeError("no video clip under the playhead; move the playhead onto the clip to grade")
        return [it]
    if scope == "track":
        if not track:
            cur = tl.GetCurrentVideoItem()
            track = int(cur.GetTrackTypeAndIndex()[1]) if cur is not None else 1
        return list(tl.GetItemListInTrack("video", int(track)) or [])
    out = []
    for t in range(1, int(tl.GetTrackCount("video") or 0) + 1):
        out += list(tl.GetItemListInTrack("video", t) or [])
    return out


# ---------------------------------------------------------------- the action

def match_reference(ref_path: str, strength: float = 0.8, node: Any = "auto", scope: str = "clip",
                    track: Optional[int] = None, timeline: Optional[str] = None,
                    protect_skin: float = 0.6, log=None) -> Dict[str, Any]:
    from . import lookmatch as lm

    if scope not in SCOPES:
        raise RuntimeError(f"scope must be one of {', '.join(SCOPES)}")
    if not os.path.isfile(ref_path):
        raise RuntimeError(f"no reference image at {ref_path!r} (a path on the computer running Resolve)")
    strength = max(0.0, min(1.0, float(strength)))
    ref = lm.load_image(ref_path)
    r = c.connect()
    p = c.project()
    tl = c.find_timeline(p, timeline)
    cur = p.GetCurrentTimeline()
    if cur is None or cur.GetName() != tl.GetName():
        p.SetCurrentTimeline(tl)
    items = _items(tl, scope, track)
    if not items:
        raise RuntimeError("no clips to grade there")
    fps, drop = _fps(tl, p)
    playhead = tl.GetCurrentTimecode()
    lut_root = default_lut_dir()
    lut_dir = os.path.join(lut_root, LABEL)
    os.makedirs(lut_dir, exist_ok=True)
    wd = work_dir()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    ref_name = _safe(os.path.splitext(os.path.basename(ref_path))[0], 30)
    done, skipped = [], []
    try:
        for k, it in enumerate(items):
            name = it.GetName() or f"clip{k + 1}"
            try:
                g = _Graph(it)
                idx = choose_node(g, node)
            except RuntimeError as e:
                skipped.append({"clip": name, "reason": str(e)})
                continue
            if scope != "clip":
                mid = int(it.GetStart()) + max(0, int(it.GetDuration()) // 2)
                tl.SetCurrentTimecode(frames_to_tc(mid, fps, drop))
            old = g.lut(idx)
            toggled = bool(old) and g.enable(idx, False)
            frame_path = os.path.join(wd, f"frame-{stamp}-{k + 1}.png")
            try:
                _export_frame(r, p, frame_path)
            finally:
                if toggled:
                    g.enable(idx, True)
            try:
                src = lm.load_image(frame_path)
                look = lm.fit_look(ref, src, strength=strength, protect_skin=protect_skin)
                lut = lm.look_to_lut(look, source=src)
            except ValueError as e:
                skipped.append({"clip": name, "reason": str(e)})
                continue
            finally:
                try:
                    os.remove(frame_path)
                except OSError:
                    pass
            base = f"{ref_name}-{_safe(name)}-{stamp}-{k + 1}"
            cube = lm.write_cube(lut, os.path.join(lut_dir, base + ".cube"), title=f"RefMatch {ref_name}")
            prev = lm.preview(src, lut, ref, os.path.join(wd, base + "-preview.jpg"))
            p.RefreshLUTList()
            rel = f"{LABEL}/{base}.cube"
            ok = g.set_lut(idx, cube) or g.set_lut(idx, rel)
            if not ok:
                skipped.append({"clip": name, "reason": f"Resolve refused SetLUT on node {idx} ({cube})",
                                "lut": cube})
                continue
            done.append({"clip": name, "node": idx, "node_label": g.label(idx), "lut": cube,
                         "replaced_lut": old or None, "preview": prev})
            if log:
                log(f"{name}: node {idx} <- {cube}")
    finally:
        if scope != "clip" and playhead:
            tl.SetCurrentTimecode(playhead)
    return {"ok": bool(done), "graded": done, "skipped": skipped, "strength": strength, "reference": ref_path,
            "timeline": tl.GetName(), "lut_folder": lut_dir,
            "note": ("Grades only change in the open project; save it in Resolve to keep them."
                     if done else "Nothing was graded.")}


_run = match_reference          # the tool below takes the same name


def register(mcp):
    @mcp.tool()
    def match_reference(ref_path: str, strength: float = 0.8, node: str = "auto", scope: str = "clip",
                             track: int = 0, timeline: Optional[str] = None) -> Dict[str, Any]:
        """WRITE. Grade clips to match a reference image's look (color balance, contrast, saturation, tone).

        ref_path: an image on the Resolve computer (screenshot, still, photo). strength: 0..1 (default 0.8).
        scope: "clip" (the clip under the playhead, matched on the frame shown), "track" (every clip on `track`,
        or the current clip's track), "timeline" (every video clip; each is matched on its middle frame).
        node: "auto" (a node labelled RefMatch, else one holding an earlier RefMatch LUT, else the last node if
        it is empty), a node label, or a node number. Existing grades are never overwritten: if no node is free,
        the clip is skipped with a reason (add a serial node with Alt+S and run again).
        Returns the LUT written per clip and a before/after preview image path.
        """
        return _run(ref_path, strength=strength, node=node, scope=scope, track=track or None, timeline=timeline)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m resolve_mcp.grade_tools",
                                 description="Grade the clip in Resolve to match a reference image (as a LUT).")
    ap.add_argument("reference")
    ap.add_argument("--strength", type=float, default=0.8)
    ap.add_argument("--node", default="auto", help="auto, a node label, or a node number")
    ap.add_argument("--scope", choices=SCOPES, default="clip")
    ap.add_argument("--track", type=int, default=0)
    ap.add_argument("--timeline")
    a = ap.parse_args(argv)
    res = match_reference(os.path.abspath(a.reference), a.strength, a.node, a.scope, a.track or None, a.timeline,
                          log=print)
    print(json.dumps(res, indent=1))
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
