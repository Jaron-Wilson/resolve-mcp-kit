"""The Resolve side of a render, through Resolve's scripting API (resolve_mcp.connection).

Two ways in:
  - Resolve is already running with its window: attach to it. It is never closed, and its open project is never
    switched, saved or changed: the render only goes ahead when the project open in it is one of ours. Otherwise the
    job waits (engine "resolve") or falls back to ffmpeg (engine "auto").
  - Resolve is not running: start it headless (-nogui), render, and quit it after IDLE_QUIT_S without jobs.

What the scripting API cannot build is pre-rendered with ffmpeg from the same edit list and laid on top, so the
Resolve render matches the browser and the ffmpeg fallback:
  - transitions, titles and Fusion comps: Resolve 21's API has no call to add a transition, its title and Fusion
    calls insert at the playhead on a track it picks and cannot set keyframes, so each window where one of them
    changes the picture is rendered (all tracks, graded with the same LUTs) to ProRes 422 HQ and placed on a video
    track above the edit ("patches");
  - the audio mix (clip gain, fades, faders, pan, EQ, compressor, mute, solo, master): the API has no audio mixer
    calls, so when any of these differ from their defaults the mix is rendered to a WAV, placed on a new audio track
    and the clip audio tracks are disabled (SetTrackEnable). If that call is missing the job goes to ffmpeg.

Our work only ever happens in projects named "WebEditor <edit id>" inside the project folder PROJECT_FOLDER, with the
media in a "Media" bin. Each clip's grade arrives as one baked LUT (the browser's node chain, the exact render) and,
when the API allows more nodes, each browser node's primaries as a CDL on its own disabled node so the grade can be
picked apart in Resolve.
"""

import os
import subprocess
import sys
import threading
import time

from . import config, fx
from .edit import PRESETS, has_mix, in_range

NO_WINDOW = 0x08000000 if os.name == "nt" else 0
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)


class Deferred(Exception):
    """Resolve cannot take the job now (it is busy with the person's own project); the reason says why."""


def connection():
    from resolve_mcp import connection as c
    return c


def resolve_pids():
    if os.name == "nt":
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq Resolve.exe", "/FO", "CSV", "/NH"], capture_output=True,
                             text=True, creationflags=NO_WINDOW).stdout
        return {int(line.split('","')[1]) for line in out.splitlines() if line.lower().startswith('"resolve.exe"')}
    out = subprocess.run(["pgrep", "-x", "resolve"], capture_output=True, text=True).stdout
    return {int(x) for x in out.split()}


def visible_windows(pids):
    """Titles of visible top-level windows of these processes (Windows only; [] elsewhere)."""
    if os.name != "nt" or not pids:
        return []
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        pid = wintypes.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(pid))
        if pid.value in pids and u.IsWindowVisible(h):
            n = u.GetWindowTextLengthW(h)
            buf = ctypes.create_unicode_buffer(n + 1)
            u.GetWindowTextW(h, buf, n + 1)
            found.append(buf.value)
        return True
    u.EnumWindows(cb, 0)
    return found


def foreground_pid():
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    pid = wintypes.DWORD()
    u.GetWindowThreadProcessId(u.GetForegroundWindow(), ctypes.byref(pid))
    return pid.value


class Session:
    """The one Resolve this connector talks to, and whether we started it."""

    def __init__(self):
        self.lock = threading.RLock()
        self.started_pid = None        # a headless Resolve we started
        self.last_used = 0.0
        self.busy = False
        self.launch_report = None      # what we saw when we last started Resolve (for the -nogui finding)
        threading.Thread(target=self._idle_loop, daemon=True).start()

    # -- state --

    def status(self):
        pids = resolve_pids()
        st = {"running": bool(pids), "started_by_us": bool(self.started_pid and self.started_pid in pids),
              "launch": self.launch_report, "idle_quit_s": config.IDLE_QUIT_S}
        if not pids:
            st["mode"] = "not running (a headless Resolve starts for a render)"
            return st
        st["windows"] = visible_windows(pids)
        try:
            c = connection()
            c.reset()
            r = c.connect()
            p = r.GetProjectManager().GetCurrentProject()
            st.update(product=r.GetProductName(), version=r.GetVersionString(), page=r.GetCurrentPage(),
                      project=p.GetName() if p else None)
            st["ours"] = bool(p and p.GetName().startswith(config.PROJECT_PREFIX))
        except Exception as e:
            st["error"] = str(e)
        if st["started_by_us"]:
            st["mode"] = "headless (started by the web editor)"
        else:
            st["mode"] = "open with its window" + ("" if st.get("ours") else
                                                   ": renders wait while one of your own projects is open")
        return st

    # -- getting a Resolve to work with --

    def acquire(self, log):
        """Resolve, ready for one of our projects, or Deferred."""
        c = connection()
        pids = resolve_pids()
        if not pids:
            self._start(log)
        c.reset()
        try:
            r = c.connect()
        except RuntimeError as e:
            raise Deferred(f"Resolve is running but its scripting does not answer ({e})")
        pm = r.GetProjectManager()
        if pm is None:
            raise Deferred("Resolve is still starting")
        cur = pm.GetCurrentProject()
        name = cur.GetName() if cur else None
        ours = bool(name and name.startswith(config.PROJECT_PREFIX))
        headless = bool(self.started_pid and self.started_pid in resolve_pids())
        if not ours and not headless:
            raise Deferred(f"DaVinci Resolve is open with your project {name!r}; the web editor never switches "
                           "away from your projects. Close it, or open a WebEditor project in it, and the render "
                           "goes ahead")
        self.last_used = time.time()
        return r, headless

    def _start(self, log):
        exe = config.RESOLVE_EXE
        if not os.path.exists(exe):
            raise Deferred(f"DaVinci Resolve is not installed at {exe}")
        before_fg = foreground_pid()
        log(f"starting DaVinci Resolve {' '.join(config.RESOLVE_ARGS)}")
        t0 = time.time()
        proc = subprocess.Popen([exe, *config.RESOLVE_ARGS], cwd=os.path.dirname(exe))
        self.started_pid = proc.pid
        # probing scripting during a headless Resolve's first minute can break attaching (seen with Resolve Studio 21)
        time.sleep(config.RESOLVE_FIRST_PROBE_S)
        c = connection()
        end = time.time() + config.RESOLVE_START_WAIT_S
        seen_windows = set()
        while time.time() < end:
            seen_windows.update(visible_windows(resolve_pids()))
            try:
                c.reset()
                r = c.connect()
                if r.GetProjectManager() is not None:
                    time.sleep(3)
                    seen_windows.update(visible_windows(resolve_pids()))
                    after_fg = foreground_pid()
                    self.launch_report = {
                        "args": config.RESOLVE_ARGS, "seconds_to_scripting": round(time.time() - t0, 1),
                        "visible_windows": sorted(w for w in seen_windows if w is not None),
                        "focus_changed_to_resolve": bool(after_fg and after_fg != before_fg
                                                         and after_fg in resolve_pids()),
                        "product": r.GetProductName(), "version": r.GetVersionString(), "at": time.time()}
                    log(f"Resolve answers its scripting after {self.launch_report['seconds_to_scripting']} s; "
                        f"visible windows: {self.launch_report['visible_windows'] or 'none'}")
                    self.last_used = time.time()
                    return r
            except Exception:
                pass
            time.sleep(3)
        raise Deferred(f"Resolve did not answer its scripting within {config.RESOLVE_START_WAIT_S} s")

    def _idle_loop(self):
        while True:
            time.sleep(15)
            try:
                with self.lock:
                    if not self.started_pid or self.busy:
                        continue
                    if self.started_pid not in resolve_pids():
                        self.started_pid = None
                        continue
                    if time.time() - self.last_used < config.IDLE_QUIT_S:
                        continue
                    self.quit_ours()
            except Exception:
                pass

    def quit_ours(self):
        """Quit the headless Resolve we started (never one the person opened)."""
        if not self.started_pid or self.started_pid not in resolve_pids():
            self.started_pid = None
            return False
        c = connection()
        try:
            c.reset()
            r = c.connect()
            pm = r.GetProjectManager()
            cur = pm.GetCurrentProject()
            if cur and cur.GetName().startswith(config.PROJECT_PREFIX):
                pm.SaveProject()
            r.Quit()
        except Exception:
            pass
        for _ in range(40):
            if self.started_pid not in resolve_pids():
                break
            time.sleep(1)
        self.started_pid = None
        c.reset()
        return True


SESSION = None


def session():
    global SESSION
    if SESSION is None:
        SESSION = Session()
    return SESSION


# ---- the job ----

STILL = {"format": "tif", "codec": None, "frames": 1}       # 16-bit TIFF of the first frame (the color check)


def _still_codec(p):
    codecs = p.GetRenderCodecs("tif") or {}
    for label, key in codecs.items():
        if "16" in label or "16" in key:
            return key
    return next(iter(codecs.values()), "RGB16LZW")

def _open_our_project(r, name, log):
    pm = r.GetProjectManager()
    cur = pm.GetCurrentProject()
    if cur and cur.GetName() == name:
        return cur, False
    if cur and cur.GetName().startswith(config.PROJECT_PREFIX):
        pm.SaveProject()
    pm.GotoRootFolder()
    folder = config.PROJECT_FOLDER
    if folder in (pm.GetProjectListInCurrentFolder() or []):
        folder += " projects"           # Resolve will not make a folder named like a project
    if folder not in (pm.GetFolderListInCurrentFolder() or []):
        pm.CreateFolder(folder)
    if not pm.OpenFolder(folder):
        raise RuntimeError(f"Resolve would not open the project folder {folder!r}")
    p = pm.LoadProject(name)
    new = False
    if not p:
        p = pm.CreateProject(name)
        new = True
    if not p or p.GetName() != name:
        raise RuntimeError(f"Resolve would not open or create the project {name!r}")
    log(f"{'created' if new else 'opened'} the Resolve project {folder}/{name}")
    return p, new


def _set(obj, key, value, log):
    if not obj.SetSetting(key, str(value)):
        log(f"  Resolve refused the setting {key}={value}")
        return False
    return True


def _codec(p, want_gpu=True):
    codecs = p.GetRenderCodecs("mp4") or {}
    keys = list(codecs.values())
    if want_gpu:
        for k in keys:
            if "264" in k and "NVIDIA" in k.upper():
                return k
    for want in ("H264", "H.264"):
        if want in keys:
            return want
    for k in keys:
        if "264" in k:
            return k
    return keys[0] if keys else "H264"


def _write_luts(job_luts):
    d = os.path.join(config.RESOLVE_LUT_DIR, config.LUT_SUBFOLDER)
    os.makedirs(d, exist_ok=True)
    paths = {}
    for k, text in job_luts.items():
        path = os.path.join(d, f"{k}.cube")
        if not os.path.exists(path):
            with open(path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
        paths[k] = path
    return paths


def _drx_template(n):
    """A grade with n serial nodes, if one is in the data folder (drx/serial-<n>.drx); else None."""
    p = os.path.join(config.DATA, "drx", f"serial-{n}.drx")
    return p if os.path.exists(p) else None


def _apply_color(item, clip, lut_paths, log):
    """The baked LUT on the last node; each browser node's CDL on its own node before it, disabled, when a template
    with enough nodes exists. Returns a short note of what was done."""
    graph = item.GetNodeGraph()
    if graph is None:
        return "no node graph"
    nodes = [n for n in clip.get("nodes") or []]
    note = []
    tpl = _drx_template(len(nodes) + 1) if nodes else None
    if tpl and graph.ApplyGradeFromDRX(tpl, 0) and graph.GetNumNodes() == len(nodes) + 1:
        for i, n in enumerate(nodes, start=1):
            cdl = n["cdl"]
            ok = item.SetCDL({"NodeIndex": str(i),
                              "Slope": " ".join(f"{v:.6f}" for v in cdl["slope"]),
                              "Offset": " ".join(f"{v:.6f}" for v in cdl["offset"]),
                              "Power": " ".join(f"{v:.6f}" for v in cdl["power"]),
                              "Saturation": f"{cdl['sat']:.6f}"})
            graph.SetNodeEnabled(i, False)
            note.append(f"cdl{i}:{'ok' if ok else 'refused'}")
        lut_node = len(nodes) + 1
    else:
        lut_node = 1
    if clip.get("lut"):
        path = lut_paths[clip["lut"]]
        rel = f"{config.LUT_SUBFOLDER}/{os.path.basename(path)}"
        ok = graph.SetLUT(lut_node, path) or graph.SetLUT(lut_node, rel)
        if not ok:
            raise RuntimeError(f"Resolve would not set the LUT {path} on node {lut_node}")
        note.append(f"lut on node {lut_node}: {graph.GetLUT(lut_node)}")
    return ", ".join(note) or "no grade"


def _import(mp, paths, log):
    root = mp.GetRootFolder()
    b = next((f for f in (root.GetSubFolderList() or []) if f.GetName() == "Media"), None) or mp.AddSubFolder(root, "Media")
    mp.SetCurrentFolder(b)
    have = {}
    for it in (b.GetClipList() or []):
        have[os.path.normcase(os.path.abspath(it.GetClipProperty("File Path") or ""))] = it
    missing = [p for p in paths if os.path.normcase(os.path.abspath(p)) not in have]
    if missing:
        for it in (mp.ImportMedia(missing) or []):
            have[os.path.normcase(os.path.abspath(it.GetClipProperty("File Path") or ""))] = it
    out = {}
    for p in paths:
        k = os.path.normcase(os.path.abspath(p))
        if k not in have:
            raise RuntimeError(f"Resolve did not import {os.path.basename(p)}")
        out[p] = have[k]
    mp.SetCurrentFolder(root)
    return out


def _append(mp, tl, it, c, item, fps, log, state):
    """One clip at its place, cut to its length; Resolve's end frame is checked once and remembered."""
    rec = tl.GetStartFrame() + c["start"]
    if item["kind"] == "still":
        try:
            it.SetClipProperty("FPS", str(int(fps) if float(fps).is_integer() else fps))
        except Exception:
            pass
        it.SetMarkInOut(0, c["dur"] - 1)
        got = mp.AppendToTimeline([{"mediaPoolItem": it, "trackIndex": c["track"], "recordFrame": rec,
                                    "mediaType": 1}]) or []
        it.ClearMarkInOut()
        return got[0] if got else None
    mfps = item.get("fps") or fps
    s = int(round(c["in"] / fps * mfps))
    n = int(round(c["dur"] / fps * mfps))
    for attempt in range(2):
        end = s + n - state.get("end_inclusive", 0)
        info = {"mediaPoolItem": it, "startFrame": s, "endFrame": end, "trackIndex": c["track"], "recordFrame": rec}
        if not item.get("audio"):
            info["mediaType"] = 1
        got = mp.AppendToTimeline([info]) or []
        if not got:
            return None
        v = next((g for g in got if g.GetTrackTypeAndIndex()[0] == "video"), got[0])
        d = int(v.GetDuration())
        if d == c["dur"] or "end_inclusive" in state:
            return v
        if d == c["dur"] + 1:
            state["end_inclusive"] = 1         # endFrame is inclusive in this Resolve
            tl.DeleteClips(got)
            continue
        state["end_inclusive"] = 0
        log(f"  {item['name']}: {d} frames on the timeline, {c['dur']} planned")
        return v
    return None


def _ffmpeg_piece(job, rng, output, lut_paths, path, log):
    from . import ffmpeg_render
    piece = dict(job, range=rng, output=output)
    ffmpeg_render.render(piece, lut_paths, path)
    return path


def _patches(p, mp, tl, job, clips, lut_paths, out_dir, progress, log):
    """Windows with transitions, titles or Fusion comps, rendered by ffmpeg and laid on a track above the edit."""
    layers, notes = fx.plan(job["clips"], job["timeline"]["fps"])
    for n in notes:
        log("  " + n)
    wins = fx.windows(fx.cut(layers, job["range"]))
    if not wins:
        return []
    a0 = job["range"][0]
    d = os.path.join(out_dir, "patches")
    os.makedirs(d, exist_ok=True)
    paths = []
    for i, (a, b) in enumerate(wins):
        progress(12 + 6 * i / len(wins), f"pre-rendering {len(wins)} transition, title and Fusion windows with ffmpeg")
        paths.append(_ffmpeg_piece(job, [a0 + a, a0 + b], "patch", lut_paths,
                                   os.path.join(d, f"patch-{a0 + a:07d}-{a0 + b:07d}.mov"), log))
    items = _import(mp, paths, log)
    top = max([c["track"] for c in clips] + [tl.GetTrackCount("video") or 1]) + 1
    while (tl.GetTrackCount("video") or 0) < top:
        tl.AddTrack("video")
    for (a, b), path in zip(wins, paths):
        got = mp.AppendToTimeline([{"mediaPoolItem": items[path], "startFrame": 0, "endFrame": b - a - 1,
                                    "trackIndex": top, "recordFrame": tl.GetStartFrame() + a, "mediaType": 1}])
        if not got:
            raise RuntimeError(f"Resolve would not place the pre-rendered window {a} to {b}")
    log(f"pre-rendered {len(wins)} window(s) with ffmpeg on V{top}: " + ", ".join(f"{a}-{b}" for a, b in wins))
    return wins


def _audio_mix(p, mp, tl, job, lut_paths, out_dir, progress, log):
    """The ffmpeg mix on its own audio track, the clip audio tracks off, when the mix is more than clip audio."""
    if not has_mix(job):
        return None
    progress(18, "mixing the audio with ffmpeg")
    path = _ffmpeg_piece(job, job["range"], "wav", lut_paths, os.path.join(out_dir, "mix.wav"), log)
    n = tl.GetTrackCount("audio") or 0
    if not hasattr(tl, "SetTrackEnable"):
        raise RuntimeError("this Resolve has no SetTrackEnable, so the audio mix cannot replace the clip audio")
    for i in range(1, n + 1):
        if not tl.SetTrackEnable("audio", i, False):
            raise RuntimeError(f"Resolve would not disable audio track {i} for the mix")
    tl.AddTrack("audio", "stereo")
    item = _import(mp, [path], log)[path]
    got = mp.AppendToTimeline([{"mediaPoolItem": item, "trackIndex": n + 1, "recordFrame": tl.GetStartFrame(),
                                "mediaType": 2}])
    if not got:
        raise RuntimeError("Resolve would not place the audio mix")
    log(f"audio: the ffmpeg mix on A{n + 1}, clip audio tracks A1 to A{n} disabled")
    return path


def render(job, out_dir, progress, log, output=None):
    """Build the edit in Resolve and render it. output: None for the preset's H.264 mp4, or a dict
    {"format": "tif", "codec": "...", "ext": "tif"} for stills (the color check). Returns the output path."""
    S = session()
    with S.lock:
        S.busy = True
        try:
            return _render(S, job, out_dir, progress, log, output)
        finally:
            S.busy = False
            S.last_used = time.time()


def _render(S, job, out_dir, progress, log, output):
    progress(1, "waiting for DaVinci Resolve")
    r, headless = S.acquire(log)
    name = config.PROJECT_PREFIX + job["edit_id"]
    p, new = _open_our_project(r, name, log)
    tl_cfg = job["timeline"]
    fps = tl_cfg["fps"]
    fps_s = str(int(fps)) if float(fps).is_integer() else str(fps)
    if new:
        _set(p, "colorScienceMode", "davinciYRGB", log)
        _set(p, "timelineFrameRate", fps_s, log)
        _set(p, "timelinePlaybackFrameRate", fps_s, log)
    _set(p, "timelineResolutionWidth", tl_cfg["width"], log)
    _set(p, "timelineResolutionHeight", tl_cfg["height"], log)
    _set(p, "timelineInputResMismatchBehavior", "scaleToCrop" if tl_cfg["fit"] == "fill" else "scaleToFit", log)
    progress(5, "importing media")
    clips = in_range(job["clips"], job["range"])
    paths = list(dict.fromkeys(c["item"]["path"] for c in clips if not c.get("title")))
    items = _import(p.GetMediaPool(), paths, log)
    mp = p.GetMediaPool()
    # each render builds a fresh timeline; older ones in our project go
    old = [p.GetTimelineByIndex(i) for i in range(1, (p.GetTimelineCount() or 0) + 1)]
    if old:
        mp.DeleteTimelines([t for t in old if t])
    tl = mp.CreateEmptyTimeline(f"{job['name']} {time.strftime('%H%M%S')}")
    if not tl:
        raise RuntimeError("Resolve would not create a timeline")
    p.SetCurrentTimeline(tl)
    if p.GetSetting("timelineFrameRate") not in (fps_s, f"{fps_s}.0"):
        tl.SetSetting("useCustomSettings", "1")
        _set(tl, "timelineFrameRate", fps_s, log)
    _set(tl, "timelineResolutionWidth", tl_cfg["width"], log)
    _set(tl, "timelineResolutionHeight", tl_cfg["height"], log)
    while (tl.GetTrackCount("video") or 0) < max(c["track"] for c in clips):
        tl.AddTrack("video")
    progress(10, "building the timeline")
    lut_paths = _write_luts(job["luts"])
    p.RefreshLUTList()
    state = {}
    notes = []
    for c in sorted(clips, key=lambda c: (c["track"], c["start"])):
        if c.get("title"):
            continue
        it = _append(mp, tl, items[c["item"]["path"]], c, c["item"], fps, log, state)
        if it is None:
            raise RuntimeError(f"{c['item']['name']} did not go onto the timeline")
        t = c["transform"]
        props = {"ZoomX": t["zoom"], "ZoomY": t["zoom"], "Pan": t["pan"], "Tilt": t["tilt"],
                 "RotationAngle": t["rotation"], "CropLeft": t["cropLeft"], "CropRight": t["cropRight"],
                 "CropTop": t["cropTop"], "CropBottom": t["cropBottom"], "FlipX": t["flipX"], "FlipY": t["flipY"]}
        for k, v in props.items():
            if not it.SetProperty(k, v):
                log(f"  Resolve refused {k}={v} on {c['item']['name']}")
        notes.append(_apply_color(it, c, lut_paths, log))
    log("color: " + "; ".join(notes))
    _patches(p, mp, tl, job, clips, lut_paths, out_dir, progress, log)
    _audio_mix(p, mp, tl, job, lut_paths, out_dir, progress, log)
    r.GetProjectManager().SaveProject()
    progress(20, "rendering in DaVinci Resolve")
    if p.IsRenderingInProgress():
        raise Deferred("Resolve is already rendering")
    os.makedirs(out_dir, exist_ok=True)
    base = f"{job['name']}".replace(" ", "_")
    start = tl.GetStartFrame()
    a, b = 0, job["range"][1] - job["range"][0]
    if output:
        codec = output.get("codec") or _still_codec(p)
        if not p.SetCurrentRenderFormatAndCodec(output["format"], codec):
            raise RuntimeError(f"Resolve would not select {output['format']} / {codec}")
        log(f"Resolve still: {output['format']} / {codec}")
        b = min(b, a + output.get("frames", 1))
    else:
        codec = _codec(p)
        if not p.SetCurrentRenderFormatAndCodec("mp4", codec):
            raise RuntimeError(f"Resolve would not select mp4 / {codec}")
        log(f"Resolve codec: {codec}")
    p.SetCurrentRenderMode(1)
    if not p.SetRenderSettings({"SelectAllFrames": False, "MarkIn": start + a, "MarkOut": start + b - 1,
                                "TargetDir": os.path.abspath(out_dir), "CustomName": base}):
        raise RuntimeError("Resolve refused the render range or folder")
    P = PRESETS[job["preset"]]
    extra = [("FormatWidth", tl_cfg["width"]), ("FormatHeight", tl_cfg["height"]), ("ExportVideo", True)]
    if not output:
        extra += [("ExportAudio", True), ("VideoQuality", P["kbps"])]
    else:
        extra += [("ExportAudio", False)]
    for k, v in extra:
        if not p.SetRenderSettings({k: v}):
            log(f"  Resolve refused the render setting {k}={v}")
    jid = p.AddRenderJob()
    if not jid or not p.StartRendering([jid], False):
        raise RuntimeError("Resolve would not start the render")
    t0 = time.time()
    while p.IsRenderingInProgress():
        st = p.GetRenderJobStatus(jid) or {}
        pct = float(st.get("CompletionPercentage") or 0)
        progress(20 + pct * 0.79, f"Resolve {pct:.0f}%")
        time.sleep(1)
    st = p.GetRenderJobStatus(jid) or {}
    p.DeleteRenderJob(jid)
    r.GetProjectManager().SaveProject()
    if str(st.get("JobStatus", "")).lower() not in ("complete", "completed"):
        raise RuntimeError(f"the Resolve render ended: {st.get('JobStatus')} {st.get('Error') or ''}".strip())
    found = sorted((f for f in os.listdir(out_dir) if f.startswith(base) and not f.endswith(".txt")),
                   key=lambda f: os.path.getmtime(os.path.join(out_dir, f)))
    if not found:
        raise RuntimeError("Resolve said it finished but wrote no file")
    progress(100, f"Resolve done in {time.time() - t0:.0f} s")
    return os.path.join(out_dir, found[-1])
