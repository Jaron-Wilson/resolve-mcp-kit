"""The web editor: the edit list check, the ffmpeg fallback's filter graph, the color check math, the grade math
(through node when it is installed) and the HTTP server."""

import http.client
import json
import os
import shutil
import subprocess
import threading
from http.server import ThreadingHTTPServer

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@pytest.fixture()
def data(tmp_path, monkeypatch):
    from web_editor import config
    monkeypatch.setattr(config, "DATA", str(tmp_path))
    monkeypatch.setattr(config, "PAUSE_FILE", str(tmp_path / "PAUSE"))
    return tmp_path


MEDIA = {"m1": {"id": "m1", "name": "a.mp4", "path": "/x/a.mp4", "kind": "video", "width": 1920, "height": 1080,
                "fps": 30, "duration": 10, "audio": True},
         "s1": {"id": "s1", "name": "chart.png", "path": "/x/chart.png", "kind": "still", "width": 1920, "height": 1080,
                "fps": None, "duration": 5, "audio": False}}
CUBE = "LUT_3D_SIZE 2\n" + "\n".join(f"{r} {g} {b}" for b in (0, 1) for g in (0, 1) for r in (0, 1)) + "\n"


def req(**kw):
    r = {"edit_id": "abc", "name": "My edit", "preset": "youtube-1080p", "engine": "ffmpeg",
         "timeline": {"fps": 30, "fit": "fit"}, "luts": {"0123456789abcdef": CUBE},
         "clips": [{"media": "m1", "track": 1, "start": 0, "in": 30, "dur": 60, "lut": "0123456789abcdef",
                    "transform": {"zoom": 1.5, "rotation": 10, "cropLeft": 100}},
                   {"media": "s1", "track": 2, "start": 30, "in": 0, "dur": 45}]}
    r.update(kw)
    return r


def test_check_accepts_a_good_edit_and_fills_defaults():
    from web_editor.edit import check
    j = check(req(), MEDIA.get)
    assert j["timeline"] == {"width": 1920, "height": 1080, "fps": 30.0, "fit": "fit"}
    assert j["range"] == [0, 75]
    assert j["clips"][0]["transform"]["zoom"] == 1.5 and j["clips"][0]["transform"]["pan"] == 0
    assert j["clips"][1]["lut"] is None and j["output"] == "video"


@pytest.mark.parametrize("bad", [
    {"preset": "nope"}, {"engine": "blender"}, {"clips": []},
    {"clips": [{"media": "zz", "dur": 10}]},
    {"clips": [{"media": "m1", "dur": 10, "lut": "ffffffffffffffff"}]},
    {"luts": {"not hex!": CUBE}},
    {"luts": {"0123456789abcdef": "hello"}},
])
def test_check_refuses_bad_edits(bad):
    from web_editor.edit import check
    with pytest.raises(ValueError):
        check(req(**bad), MEDIA.get)


def test_the_vertical_preset_sets_the_timeline_size():
    from web_editor.edit import check
    j = check(req(preset="shorts-1080x1920"), MEDIA.get)
    assert (j["timeline"]["width"], j["timeline"]["height"]) == (1080, 1920)


def test_in_range_cuts_clips_to_the_range():
    from web_editor.edit import in_range
    clips = [{"start": 0, "in": 10, "dur": 100}, {"start": 100, "in": 0, "dur": 50}, {"start": 200, "in": 0, "dur": 5}]
    out = in_range(clips, [50, 120])
    assert [(c["start"], c["in"], c["dur"]) for c in out] == [(0, 60, 50), (50, 0, 20)]


def test_ffmpeg_graph(data):
    from web_editor import ffmpeg_render
    from web_editor.edit import check
    job = check(req(), MEDIA.get)
    for c in job["clips"]:
        c["item"] = MEDIA[c["media"]]
    args, total = ffmpeg_render.build(job, {"0123456789abcdef": "/l/x.cube"}, "/o/out.mp4")
    g = args[args.index("-filter_complex") + 1]
    assert total == pytest.approx(75 / 30)
    assert "lut3d=file='/l/x.cube':interp=trilinear" in g
    assert "crop=1820:1080:100:0" in g and "rotate=" in g
    # the video is converted with the Rec. 709 matrix, the still is not (it is RGB already)
    assert g.count("in_color_matrix=bt709") == 1
    assert "amix=inputs=2" in g          # one clip with audio plus the silent bed
    assert args[-1] == "/o/out.mp4" and "-color_primaries" in args
    job["output"] = "still"
    args, _ = ffmpeg_render.build(job, {"0123456789abcdef": "/l/x.cube"}, "/o/still.png")
    assert "rgb48be" in args[args.index("-filter_complex") + 1] and "-frames:v" in args


def test_geometry_crop_keeps_the_image_in_place():
    from web_editor.ffmpeg_render import clip_geometry
    from web_editor.edit import TRANSFORM_KEYS
    c = {"transform": dict(TRANSFORM_KEYS, cropLeft=200)}
    w, h, cx, cy, rot, crop = clip_geometry(c, {"width": 1920, "height": 1080}, 1920, 1080, "fit")
    assert (w, h) == (1720, 1080) and cx == 960 + 100 and cy == 540
    c = {"transform": dict(TRANSFORM_KEYS, zoom=0.5, pan=100, tilt=50)}
    w, h, cx, cy, rot, crop = clip_geometry(c, {"width": 3840, "height": 2160}, 1080, 1920, "fill")
    assert round(h) == 960 and (cx, cy) == (540 + 100, 960 - 50)


def test_de2000_reference_pair_and_png_round_trip(tmp_path):
    from web_editor import colorcheck, media
    assert colorcheck.de2000([0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) == 0
    # Sharma, Wu and Dalal's CIEDE2000 test data, pairs 1 and 7
    assert colorcheck.de2000_lab((50, 2.6772, -79.7751), (50, 0, -82.7485)) == pytest.approx(2.0425, abs=1e-4)
    assert colorcheck.de2000_lab((50, 0, 0), (50, -1, 2)) == pytest.approx(2.3669, abs=1e-4)
    p = str(tmp_path / "c.png")
    media.make_chart(p, 192, 108)
    w, h, ch, mx, px = colorcheck.read_png(p)
    assert (w, h, ch, mx) == (192, 108, 3, 255)
    means = colorcheck.patch_means((w, h, ch, mx, px), media.chart_layout(192, 108), shrink=0.4)
    assert [round(v * 255) for v in means[0]] == list(media.CHECKER[0])


def test_busy_gpu_filter(monkeypatch):
    from web_editor import busy
    monkeypatch.setattr(busy, "game", lambda: None)
    monkeypatch.setattr(busy, "gpu_utilisation", lambda: [5, 99])
    assert "busy" in busy.reason(None)
    assert busy.reason([0]) is None
    monkeypatch.setenv("WEB_EDITOR_BUSY_GPUS", "0")
    assert busy.reason() is None


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_grade_math_and_baked_lut_agree():
    script = """
import * as G from "./web_editor/static/js/grade.js";
const g = G.defaultGrade();
const ok = [G.isIdentity(g)];
const n = g.nodes[0];
n.lift = [0.02, 0, -0.02, 0]; n.gain = [1.1, 1, 0.9, 1]; n.gamma = [0, 0, 0, 0.1]; n.contrast = 1.2; n.sat = 65;
n.curves.y = [[0, 0], [0.5, 0.6], [1, 1]];
const node2 = G.defaultNode("b"); node2.temp = 400; node2.enabled = false; g.nodes.push(node2);
const L = G.bakeLut(g, 33);
let max = 0;
for (let i = 0; i < 500; i++) {
  const c = [Math.random(), Math.random(), Math.random()];
  const a = G.applyGrade(g, c), b = G.sampleLut(L, c[0], c[1], c[2], [0, 0, 0]);
  for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(a[k] - b[k]));
}
const P = G.parseCube(G.cubeText(L));
ok.push(P.size === 33, max < 0.02, !G.isIdentity(g));
const back = G.gradeFromJSON(JSON.parse(JSON.stringify(G.gradeToJSON(g))));
ok.push(JSON.stringify(G.applyGrade(back, [0.3, 0.4, 0.5])) === JSON.stringify(G.applyGrade(g, [0.3, 0.4, 0.5])));
const cdl = G.nodeCdl(n);
ok.push(cdl.slope.length === 3 && cdl.sat === 1.3);
console.log(JSON.stringify(ok));
"""
    out = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True,
                         check=True).stdout
    assert json.loads(out) == [True, True, True, True, True, True]


def _serve(data):
    from web_editor.server import Handler
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def _get(port, path, method="GET", body=None, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse()
    return r.status, r.getheader("Content-Type"), r.read()


def test_server_pages_edits_and_guard(data):
    srv = _serve(data)
    port = srv.server_address[1]
    try:
        st, ct, body = _get(port, "/")
        assert st == 200 and b"Web editor" in body and "text/html" in ct
        st, ct, body = _get(port, "/static/js/grade.js")
        assert st == 200 and "javascript" in ct
        assert _get(port, "/static/../server.py")[0] == 404
        st, _, body = _get(port, "/api/media")
        assert st == 200 and json.loads(body)["media"] == []
        # changes need the header
        assert _get(port, "/api/edits/e1", "POST", b"{}")[0] == 403
        st, _, body = _get(port, "/api/edits/e1", "POST", json.dumps({"name": "x"}).encode(), {"X-Web-Editor": "1"})
        assert st == 200
        st, _, body = _get(port, "/api/edits/e1")
        assert json.loads(body)["name"] == "x"
        st, _, body = _get(port, "/api/edits")
        assert [e["id"] for e in json.loads(body)["edits"]] == ["e1"]
        assert _get(port, "/api/edits/..%2Fx")[0] == 404
        st, _, body = _get(port, "/api/luts/upload?name=a.cube", "POST", CUBE.encode(), {"X-Web-Editor": "1"})
        assert st == 200
        st, _, body = _get(port, "/api/luts/a.cube")
        assert st == 200 and body.decode().startswith("LUT_3D_SIZE")
        assert _get(port, "/api/luts/upload?name=x.txt", "POST", CUBE.encode(), {"X-Web-Editor": "1"})[0] == 400
        st, _, body = _get(port, "/api/render", "POST", json.dumps({"clips": []}).encode(), {"X-Web-Editor": "1"})
        assert st == 400
    finally:
        srv.shutdown()
        srv.server_close()


def test_server_ranges(data):
    p = data / "proxies"
    p.mkdir()
    (p / "m1.mp4").write_bytes(bytes(range(256)) * 4)
    (data / "media.json").write_text(json.dumps({"m1": {"id": "m1", "name": "a", "kind": "video", "proxy": "m1.mp4",
                                                        "path": "/x"}}))
    srv = _serve(data)
    port = srv.server_address[1]
    try:
        st, _, body = _get(port, "/api/media/m1/proxy", headers={"Range": "bytes=10-19"})
        assert st == 206 and body == bytes(range(10, 20))
        st, _, body = _get(port, "/api/media/m1/proxy")
        assert st == 200 and len(body) == 1024
    finally:
        srv.shutdown()
        srv.server_close()


# ---- the Resolve side against a fake Resolve (the real one is checked by `python -m web_editor colorcheck --resolve`)

class FakeItem:
    def __init__(self, path):
        self.path = path

    def GetClipProperty(self, k=None):
        return self.path if k == "File Path" else {}

    def SetClipProperty(self, k, v):
        return True

    def SetMarkInOut(self, a, b):
        self.mark = (a, b)
        return True

    def ClearMarkInOut(self):
        return True


class FakeGraph:
    def __init__(self):
        self.luts = {}

    def GetNumNodes(self):
        return 1

    def SetLUT(self, i, p):
        self.luts[i] = p
        return True

    def GetLUT(self, i):
        return self.luts.get(i, "")

    def ApplyGradeFromDRX(self, p, m):
        return False


class FakeTlItem:
    def __init__(self, dur):
        self.dur, self.props, self.graph = dur, {}, FakeGraph()

    def GetTrackTypeAndIndex(self):
        return ["video", 1]

    def GetDuration(self):
        return self.dur

    def SetProperty(self, k, v):
        self.props[k] = v
        return True

    def GetNodeGraph(self):
        return self.graph


class FakeFolder:
    def __init__(self, name):
        self.name, self.subs, self.clips = name, [], []

    def GetName(self):
        return self.name

    def GetSubFolderList(self):
        return self.subs

    def GetClipList(self):
        return self.clips


class FakeTimeline:
    def __init__(self, name):
        self.name, self.items, self.tracks = name, [], 1

    def GetName(self):
        return self.name

    def GetStartFrame(self):
        return 108000

    def SetSetting(self, k, v):
        return True

    def GetTrackCount(self, kind):
        return self.tracks

    def AddTrack(self, kind, sub=None):
        self.tracks += 1
        return True

    def DeleteClips(self, items):
        return True


class FakeMediaPool:
    def __init__(self, project):
        self.p, self.root, self.cur = project, FakeFolder("Master"), None

    def GetRootFolder(self):
        return self.root

    def AddSubFolder(self, parent, name):
        f = FakeFolder(name)
        parent.subs.append(f)
        return f

    def SetCurrentFolder(self, f):
        self.cur = f
        return True

    def ImportMedia(self, paths):
        items = [FakeItem(p) for p in paths]
        self.cur.clips += items
        return items

    def DeleteTimelines(self, tls):
        self.p.timelines = [t for t in self.p.timelines if t not in tls]
        return True

    def CreateEmptyTimeline(self, name):
        t = FakeTimeline(name)
        self.p.timelines.append(t)
        return t

    def AppendToTimeline(self, infos):
        out = []
        for i in infos:
            n = (i["endFrame"] - i["startFrame"]) if "endFrame" in i else (i["mediaPoolItem"].mark[1] + 1) \
                if hasattr(i["mediaPoolItem"], "mark") else 1
            it = FakeTlItem(n)
            self.p.appended.append((i, it))
            out.append(it)
        return out


class FakeProject:
    def __init__(self, name):
        self.name, self.settings, self.timelines, self.appended = name, {}, [], []
        self.mp = FakeMediaPool(self)
        self.render = {}

    def GetName(self):
        return self.name

    def SetSetting(self, k, v):
        self.settings[k] = v
        return True

    def GetSetting(self, k):
        return self.settings.get(k, "")

    def GetMediaPool(self):
        return self.mp

    def GetTimelineCount(self):
        return len(self.timelines)

    def GetTimelineByIndex(self, i):
        return self.timelines[i - 1]

    def SetCurrentTimeline(self, t):
        return True

    def RefreshLUTList(self):
        return True

    def IsRenderingInProgress(self):
        return False

    def GetRenderCodecs(self, fmt):
        return {"H.264": "H264", "H.264 NVIDIA": "H264_NVIDIA"} if fmt == "mp4" else {"RGB 16 bits": "RGB16"}

    def SetCurrentRenderFormatAndCodec(self, f, c):
        self.render["fmt"] = (f, c)
        return True

    def SetCurrentRenderMode(self, m):
        return True

    def SetRenderSettings(self, s):
        self.render.update(s)
        return True

    def AddRenderJob(self):
        return "job1"

    def StartRendering(self, jobs, interactive=False):
        ext = "mp4" if self.render["fmt"][0] == "mp4" else "tif"
        with open(os.path.join(self.render["TargetDir"], f"{self.render['CustomName']}.{ext}"), "wb") as f:
            f.write(b"x")
        return True

    def GetRenderJobStatus(self, j):
        return {"JobStatus": "Complete", "CompletionPercentage": 100}

    def DeleteRenderJob(self, j):
        return True


class FakePM:
    def __init__(self, current):
        self.current, self.projects, self.folders, self.saved = current, {}, [], 0

    def GetCurrentProject(self):
        return self.current

    def SaveProject(self):
        self.saved += 1
        return True

    def GotoRootFolder(self):
        return True

    def GetProjectListInCurrentFolder(self):
        return []

    def GetFolderListInCurrentFolder(self):
        return self.folders

    def CreateFolder(self, n):
        self.folders.append(n)
        return True

    def OpenFolder(self, n):
        return n in self.folders

    def LoadProject(self, n):
        p = self.projects.get(n)
        if p:
            self.current = p
        return p

    def CreateProject(self, n):
        self.current = self.projects[n] = FakeProject(n)
        return self.current


class FakeResolveApp:
    def __init__(self, pm):
        self.pm = pm

    def GetProjectManager(self):
        return self.pm


def _fake_session(monkeypatch, current):
    from web_editor import resolve_render
    from resolve_mcp import connection
    pm = FakePM(current)
    app = FakeResolveApp(pm)
    monkeypatch.setattr(resolve_render, "resolve_pids", lambda: {4242})
    monkeypatch.setattr(connection, "connect", lambda: app)
    monkeypatch.setattr(connection, "reset", lambda: None)
    s = resolve_render.Session()
    monkeypatch.setattr(resolve_render, "SESSION", s)
    return pm, s


def test_resolve_never_touches_the_persons_project(data, monkeypatch):
    from web_editor import resolve_render
    from web_editor.edit import check
    pm, s = _fake_session(monkeypatch, FakeProject("My big film"))
    job = check(req(), MEDIA.get)
    with pytest.raises(resolve_render.Deferred):
        resolve_render.render(job, str(data / "out"), lambda *a: None, lambda *a: None)
    assert pm.current.GetName() == "My big film" and pm.saved == 0 and not pm.projects


def test_resolve_builds_and_renders_in_our_project(data, monkeypatch):
    from web_editor import config, resolve_render
    from web_editor.edit import check
    monkeypatch.setattr(config, "RESOLVE_LUT_DIR", str(data / "resolve-luts"))
    pm, s = _fake_session(monkeypatch, FakeProject("WebEditor old"))
    job = check(req(), MEDIA.get)
    for c in job["clips"]:
        c["item"] = MEDIA[c["media"]]
    out = resolve_render.render(job, str(data / "out"), lambda *a: None, lambda *a: None)
    p = pm.current
    assert p.GetName() == "WebEditor abc" and "Web editor" in pm.folders
    assert out.endswith("My_edit.mp4") and os.path.exists(out)
    assert p.render["fmt"] == ("mp4", "H264_NVIDIA")
    assert p.render["MarkIn"] == 108000 and p.render["MarkOut"] == 108000 + 74
    (video, it), (still, sit) = p.appended
    assert video["startFrame"] == 30 and video["endFrame"] == 90 and video["recordFrame"] == 108000
    assert still["trackIndex"] == 2 and still["mediaPoolItem"].mark == (0, 44)
    assert it.props["ZoomX"] == 1.5 and it.props["RotationAngle"] == 10 and it.props["CropLeft"] == 100
    assert it.graph.luts[1].endswith("0123456789abcdef.cube")
    assert os.path.exists(os.path.join(data, "resolve-luts", "Web editor", "0123456789abcdef.cube"))
    assert p.settings["colorScienceMode"] == "davinciYRGB"


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")
def test_waveform_peaks_from_the_proxy(data):
    from web_editor import media
    item = {"id": "w1", "kind": "video", "audio": True, "proxy": "w1.mp4"}
    out = media.proxy_path("w1", "video")
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",   # amplitude 1/8
                    "-af", "volume=4", "-c:a", "aac", out], check=True, timeout=60)
    w = media.waveform(item)
    assert w["rate"] == media.WAVE_RATE
    assert 45 <= len(w["peaks"]) <= 60
    assert max(w["peaks"]) > 100 and all(0 <= p <= 255 for p in w["peaks"])
    assert media.waveform(item) == w                         # cached
    assert media.waveform({"id": "s1", "kind": "still", "audio": False, "proxy": "s1.png"}) is None
    assert media.public({**item, "name": "x"})["wave_url"] == "api/media/w1/wave"


# ---- this pass: transitions, titles, the audio mix, Fusion lite, group edits ----

def _items(job):
    for c in job["clips"]:
        c["item"] = {"kind": "title"} if c.get("title") else MEDIA[c["media"]]
    return job


def _graph(job, out="/o/out.mp4"):
    from web_editor import ffmpeg_render
    args, total = ffmpeg_render.build(job, {"0123456789abcdef": "/l/x.cube"}, out)
    return args, args[args.index("-filter_complex") + 1], total


def test_old_edits_check_and_render_as_before(data):
    """An edit list from before this pass (no titles, transitions, audio or Fusion fields) renders the same graph."""
    from web_editor.edit import check, has_mix
    job = _items(check(req(), MEDIA.get))
    assert job["mixer"] == {"tracks": {}, "master": {"fader": 0.0}} and not has_mix(job)
    assert all(not ({"tIn", "tOut", "audio", "fusion", "title", "kind"} & set(c)) for c in job["clips"])
    args, g, _ = _graph(job)
    for absent in ("fade=", "geq=", "drawtext", "volume", "equalizer", "pan=", "maskedmerge"):
        assert absent not in g
    # the clip input is seeked to its own in point, as before
    assert args[args.index("-ss") + 1] == "1.000000"


def test_check_new_fields_are_cleaned_and_bad_ones_refused():
    from web_editor.edit import check
    clips = [{"media": "m1", "track": 1, "start": 0, "in": 30, "dur": 60,
              "tIn": {"kind": "wipe", "dur": 12, "dir": "sideways", "color": "red"},
              "audio": {"gain": -6, "fadeIn": 500, "fadeOut": 10}},
             {"kind": "title", "track": 2, "start": 0, "dur": 30,
              "title": {"text": "x" * 900, "font": "comic", "size": 50, "color": "#FF0000", "bg": "#000000"}}]
    j = check(req(clips=clips, mixer={"tracks": {"A1": {"fader": -3, "pan": 0.5, "eq": {"low": 3}}, "Z9": {}},
                                       "master": {"fader": -1}}), MEDIA.get)
    a, t = j["clips"]
    assert a["tIn"] == {"kind": "wipe", "dur": 12, "color": "#000000", "dir": "left"}
    assert a["audio"] == {"gain": -6.0, "fadeIn": 60, "fadeOut": 10}
    assert t["kind"] == "title" and t["media"] is None and len(t["title"]["text"]) == 500
    assert t["title"]["font"] == "sans" and t["title"]["color"] == "#ff0000" and t["title"]["bg"] == "#000000"
    assert list(j["mixer"]["tracks"]) == ["A1"] and j["mixer"]["tracks"]["A1"]["eq"] == {"low": 3, "mid": 0, "high": 0}
    for bad in ({"tIn": {"kind": "spin", "dur": 5}}, {"audio": {"gain": 99}},
                {"fusion": {"nodes": [{"id": "bad id!", "type": "Blur"}]}},
                {"fusion": {"nodes": [{"id": "a", "type": "Blur", "inputs": {"in": "b"}},
                                      {"id": "b", "type": "Blur", "inputs": {"in": "a"}},
                                      {"id": "o", "type": "MediaOut", "inputs": {"in": "a"}}]}}):
        with pytest.raises(ValueError):
            check(req(clips=[{"media": "m1", "track": 1, "start": 0, "dur": 30, **bad}]), MEDIA.get)


def _plan_case():
    # V1: a (handles after) | b (handles before) with a 20 frame dissolve; c, no handles before, a dissolve that
    # moves onto a's... no: c follows b, b has 0 frames after its out (6 s sweep), so the dissolve moves to c's head
    # V2: a still fading in from nothing, a title with fades, a dip to color at its tail
    return [
        {"id": "a", "media": "m1", "track": 1, "start": 0, "in": 0, "dur": 60},
        {"id": "b", "media": "m1", "track": 1, "start": 60, "in": 30, "dur": 60, "tIn": {"kind": "dissolve", "dur": 20}},
        {"id": "c", "media": "m1", "track": 1, "start": 120, "in": 0, "dur": 30, "tIn": {"kind": "wipe", "dur": 10, "dir": "up"}},
        {"id": "s", "media": "s1", "track": 2, "start": 10, "in": 0, "dur": 40, "tIn": {"kind": "dissolve", "dur": 8},
         "tOut": {"kind": "dip", "dur": 6, "color": "#ffffff"}},
        {"id": "t", "kind": "title", "track": 3, "start": 0, "in": 0, "dur": 50, "title": {"fadeIn": 5, "fadeOut": 7}},
    ]


def test_transition_plan():
    from web_editor import fx
    clips = _plan_case()
    for c in clips:
        c["item"] = {"kind": "title"} if c.get("kind") == "title" else MEDIA[c["media"]]
        if c.get("kind") == "title":
            c["title"] = {**c["title"], "text": "x"}
    media_10s = 300
    layers, notes = fx.plan(clips, 30)
    L = {l["clip"]["id"]: l for l in layers if l["kind"] == "clip"}
    # a/b: centered on 60, 10 frames each side (a has 240 frames after its out, b has 30 before its in)
    assert (L["b"]["start"], L["b"]["in"]) == (50, 20) and L["b"]["fades"] == [("in", 50, 20)]
    assert (L["a"]["start"], L["a"]["dur"]) == (0, 70)
    # b/c: c has no frames before its in, b has (300 - 90) after: the wipe sits after the cut
    assert L["c"]["start"] == 120 and L["c"]["wipes"] == [(120, 10, "up", False)] and L["b"]["dur"] == 10 + 60 + 10
    assert media_10s - (30 + 60) >= 10
    # the still fades in from what is below; its tail dips to white; the title fades
    assert L["s"]["fades"] == [("in", 10, 8)]
    dip = next(l for l in layers if l["kind"] == "dip")
    assert (dip["start"], dip["dur"], dip["color"], dip["fades"]) == (44, 6, "#ffffff", [("in", 44, 6)])
    assert sorted(L["t"]["fades"]) == [("in", 0, 5), ("out", 43, 7)]
    # the title covers 0..50 and runs into the dissolve: one window; the wipe is another
    assert fx.windows(layers) == [[0, 70], [120, 130]]
    # no handles on either side: left out, with a note
    lone = [{"id": "x", "media": "m1", "track": 1, "start": 0, "in": 0, "dur": 300, "item": MEDIA["m1"]},
            {"id": "y", "media": "m1", "track": 1, "start": 300, "in": 0, "dur": 30, "tIn": {"kind": "dissolve", "dur": 10},
             "item": MEDIA["m1"]}]
    layers, notes = fx.plan(lone, 30)
    assert all(not l["fades"] for l in layers) and "no handles" in notes[0]


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_the_browser_plans_transitions_like_the_render():
    from web_editor import fx
    clips = _plan_case()
    media = {"m1": {"kind": "video", "duration": 10}, "s1": {"kind": "still"}}
    script = f"""
import * as E from "./web_editor/static/js/editops.js";
const clips = {json.dumps(clips)};
const p = E.planLayers(clips, 30, {json.dumps(media)});
console.log(JSON.stringify(p.layers.map((l) => [l.kind, l.clip ? l.clip.id : l.color, l.start, l.in, l.dur, l.fades, l.wipes])));
"""
    out = json.loads(subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True,
                                    check=True).stdout)
    for c in clips:
        c["item"] = {"kind": "title"} if c.get("kind") == "title" else MEDIA[c["media"]]
        if c.get("kind") == "title":
            c["title"] = {**c["title"], "text": "x"}
    layers, _ = fx.plan(clips, 30)
    want = [[l["kind"], l["clip"]["id"] if l["clip"] else l["color"], l["start"], l["in"], l["dur"],
             [list(f) for f in l["fades"]], [list(w) for w in l["wipes"]]] for l in layers]
    assert out == want


def test_ffmpeg_graph_transitions_and_titles(data):
    from web_editor.edit import check
    clips = [{"media": "m1", "track": 1, "start": 0, "in": 0, "dur": 60},
             {"media": "m1", "track": 1, "start": 60, "in": 30, "dur": 60, "tIn": {"kind": "dissolve", "dur": 20},
              "tOut": {"kind": "dip", "dur": 10, "color": "#ff0000"}},
             {"media": "s1", "track": 2, "start": 0, "dur": 30, "tIn": {"kind": "wipe", "dur": 10, "dir": "right"}},
             {"kind": "title", "track": 3, "start": 5, "dur": 40,
              "title": {"text": "Hello, world: it's 'quoted'", "size": 80, "bg": "#000000", "fadeIn": 5}}]
    job = _items(check(req(clips=clips, luts={}), MEDIA.get))
    args, g, total = _graph(job, str(data / "out.mp4"))
    assert total == pytest.approx(120 / 30)
    # b starts 10 frames early (source 20) for 80 frames; a runs 10 frames past its out
    ss = [args[i + 1] for i, a in enumerate(args) if a == "-ss"]
    assert "0.666667" in ss and args[args.index("0.666667") + 2] == "2.333333"
    assert "fade=t=in:st=1.666667:d=0.666667:alpha=1" in g
    assert "color=c=0xff0000@1.0000" in g and "fade=t=in:st=3.666667:d=0.333333:alpha=1" in g
    assert "geq=" in g and "gt(X,W*(1-clip((T-0)/0.333333,0,1)))" in g and "enable='between(t,0,0.333333)'" in g
    assert "drawtext=fontfile=" in g or "drawtext=textfile=" in g
    assert "box=1:boxcolor=0x000000@0.6000" in g and "fade=t=in:st=0.166667:d=0.166667:alpha=1" in g
    # the title text goes through a file, so quotes, colons and commas need no escaping
    tf = [p for p in os.listdir(str(data / "out.mp4.text"))]
    assert tf and open(os.path.join(str(data / "out.mp4.text"), tf[0]), encoding="utf-8").read() == "Hello, world: it's 'quoted'"


def test_ffmpeg_audio_mix_graph():
    from web_editor.edit import check
    clips = [{"media": "m1", "track": 1, "start": 0, "in": 0, "dur": 90, "audio": {"gain": -6, "fadeIn": 15}},
             {"media": "m1", "track": 2, "start": 30, "in": 0, "dur": 60, "audio": {"fadeOut": 30}}]
    mixer = {"tracks": {"A1": {"fader": -3, "pan": 0.5, "comp": True, "eq": {"low": 4, "mid": -2, "high": 3}},
                        "A2": {"mute": True}}, "master": {"fader": -1}}
    job = _items(check(req(clips=clips, luts={}, mixer=mixer), MEDIA.get))
    args, g, _ = _graph(job)
    assert "volume='0.501187*clip(t/0.5,0,1)':eval=frame" in g
    assert "lowshelf=f=100:t=s:w=1:g=4" in g and "equalizer=f=1000:t=q:w=0.7:g=-2" in g and "highshelf=f=8000:t=s:w=1:g=3" in g
    assert "acompressor=threshold=0.063096" in g and "volume=0.707946" in g and "pan=stereo|c0=0.5*c0|c1=1*c1" in g
    # A2 is muted: its clip is decoded but not mixed; the master fader is last
    assert "amix=inputs=2:normalize=0:duration=first,volume=0.891251[aout]" in g
    job["mixer"]["tracks"]["A2"] = {"solo": True, "mute": False, "fader": 0, "pan": 0, "comp": False, "eq": {}}
    _, g2, _ = _graph(job)
    assert "lowshelf" not in g2.split("[aout]")[0].split("amix=inputs=")[-1] and "[tb1]" not in g2
    assert "volume='1*clip((2-t)/1,0,1)':eval=frame" in g2


def test_ffmpeg_fusion_graph():
    from web_editor import fx
    comp = {"nodes": [
        {"id": "In", "type": "MediaIn", "inputs": {}, "params": {}, "keys": {}},
        {"id": "Txt", "type": "TextPlus", "inputs": {}, "params": {"text": "Hi", "font": "sans", "bold": True, "size": 100,
                                                                     "color": "#ffffff", "x": 0.5, "y": 0.5, "opacity": 1},
         "keys": {"x": [[0, 0.2], [30, 0.8]]}},
        {"id": "Rect", "type": "Rectangle", "inputs": {}, "params": {"x": 0.5, "y": 0.5, "width": 0.5, "height": 0.5,
                                                                      "soft": 4, "invert": True}, "keys": {}},
        {"id": "Blur", "type": "Blur", "inputs": {"in": "In", "mask": "Rect"}, "params": {"size": 6}, "keys": {}},
        {"id": "CC", "type": "ColorCorrector", "inputs": {"in": "Blur"}, "params": {"gain": 1.2, "lift": 0, "gamma": 1,
                                                                                    "saturation": 0.5}, "keys": {}},
        {"id": "Xf", "type": "Transform", "inputs": {"in": "Txt"}, "params": {"x": 0.5, "y": 0.5, "size": 0.5, "angle": 0,
                                                                              "opacity": 1},
         "keys": {"opacity": [[0, 0], [10, 1]]}},
        {"id": "M", "type": "Merge", "inputs": {"bg": "CC", "fg": "Xf"}, "params": {"blend": 0.8}, "keys": {}},
        {"id": "Out", "type": "MediaOut", "inputs": {"in": "M"}, "params": {}, "keys": {}}]}
    assert fx.has_comp(comp)
    assert not fx.has_comp({"nodes": [{"id": "i", "type": "MediaIn", "inputs": {}}, {"id": "o", "type": "MediaOut", "inputs": {"in": "i"}}]})
    f, out = fx.fusion_graph(comp, "src", 1920, 1080, 30, 2.0, "cp0_", lambda nid, t: f"/t/{nid}.txt",
                             lambda font, bold: "/f/arial.ttf", off_s=0.5)
    g = ";".join(f)
    assert out.startswith("cp0_mg")
    assert "drawtext=fontfile='/f/arial.ttf':textfile='/t/Txt.txt'" in g
    # keyframes in clip frames become expressions of the layer's time plus its offset into the clip
    assert "x='(if(lt((t+0.5),0),0.2,if(lt((t+0.5),1),0.2+(0.6)*((t+0.5)-0)/1,0.8)))*1920-text_w/2'" in g
    assert "maskedmerge" in g and "gblur=sigma=6" in g and "negate" in g and "gblur=sigma=4" in g
    assert "lutrgb=r='255*pow(clip((val/255)*1.2+0*(1-val/255),0,1),1)'" in g and "colorchannelmixer=rr=0.6063:rg=0.3576" in g
    assert "a='alpha(X,Y)*clip(if(lt((T+0.5),0),0,if(lt((T+0.5),0.333333)" in g
    assert "colorchannelmixer=aa=0.8" in g and "overlay=x='(0.5)*1920-960/2'" in g
    assert fx.kf_at([[0, 0.2], [30, 0.8]], 0.5, 15) == pytest.approx(0.5)


def test_ffmpeg_graph_with_a_comp_clip(data):
    from web_editor.edit import check
    comp = {"nodes": [{"id": "In", "type": "MediaIn"}, {"id": "Bg", "type": "Background", "params": {"color": "#102030"}},
                      {"id": "M", "type": "Merge", "inputs": {"bg": "Bg", "fg": "In"}, "params": {"blend": 0.5}},
                      {"id": "Out", "type": "MediaOut", "inputs": {"in": "M"}}]}
    job = _items(check(req(clips=[{"media": "m1", "track": 1, "start": 0, "in": 30, "dur": 60, "fusion": comp,
                                   "lut": "0123456789abcdef"}]), MEDIA.get))
    _, g, _ = _graph(job, str(data / "o.mp4"))
    # the comp works on the clip fitted to the frame, before the grade (lut3d after the comp)
    assert "force_original_aspect_ratio=decrease" in g and "pad=1920:1080" in g
    assert g.index("color=c=0x102030@1.0000") < g.index("lut3d")


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_group_edit_operations():
    script = """
import * as E from "./web_editor/static/js/editops.js";
const mk = (id, track, start, dur, extra = {}) => ({ id, media: "m", track, start, in: 0, dur, ...extra });
const ok = [];
// marquee: frames 50..130 over V1 and A2 rows
let clips = [mk("a", 1, 0, 60), mk("b", 1, 100, 50), mk("c", 2, 40, 30), mk("d", 2, 200, 10)];
ok.push(JSON.stringify([...E.hitClips(clips, 130, 50, [{ kind: "video", n: 1 }, { kind: "audio", n: 2 }])].sort()) === '["a","b","c"]');
// a group move keeps offsets, stops at frame 0, never goes onto a locked track
let r = E.moveGroup(clips, new Set(["a", "c"]), -10, 1, { locked: (t) => t === 3 });
ok.push(r.dF === 0 && r.dT === 0, clips.find((c) => c.id === "c").start === 40);
clips = [mk("a", 1, 0, 60), mk("b", 1, 100, 50), mk("c", 2, 40, 30), mk("x", 3, 0, 300)];
r = E.moveGroup(clips, new Set(["a", "c"]), 20, 0, { locked: (t) => t === 3 });
const at = (id) => r.clips.find((c) => c.id === id);
ok.push(at("a").start === 20 && at("c").start === 60 && at("b").start === 100);
// moving onto another clip overwrites the part under it (b is cut to start at 80 + 60 = 140? no: a ends at 80)
r = E.moveGroup(r.clips, new Set(["a"]), 50, 0, { cloneClip: (c) => ({ ...c, id: c.id + "2" }) });
const b = r.clips.filter((c) => c.id.startsWith("b"));
ok.push(b.length === 1 && b[0].start === 130 && b[0].in === 30 && b[0].dur === 20);
// clips on a locked track are not part of a move
ok.push(E.moving(clips, new Set(["a", "x"]), (t) => t === 3).map((c) => c.id).join() === "a");
// snapping: the group's nearest edge pulls it onto a point
ok.push(E.snapGroup([{ start: 10, dur: 20 }, { start: 50, dur: 10 }], 3, [64], 5) === 4);
// ripple delete of overlapping clips on two tracks closes the gap once
clips = [mk("a", 1, 0, 50), mk("b", 1, 50, 50), mk("c", 2, 60, 20), mk("d", 1, 100, 30), mk("e", 2, 120, 10)];
let left = E.deleteGroup(clips, new Set(["b", "c"]), true);
ok.push(left.map((c) => c.id + c.start).join() === "a0,d50,e70");
left = E.deleteGroup([mk("a", 1, 0, 50), mk("b", 1, 50, 50), mk("d", 2, 100, 30)], new Set(["b"]), true, (t) => t === 2);
ok.push(left.map((c) => c.id + c.start).join() === "a0,d100");
// keyframes, clip audio gain and fades, balance pan, Cut page helpers
ok.push(E.kfAt([[0, 0], [10, 1]], 5, 5) === 0.5 && E.kfAt([], 0.7, 3) === 0.7 && E.kfAt([[4, 2]], 0, 99) === 2);
const g = E.clipAudioGain({ dur: 100, audio: { gain: -6, fadeIn: 10, fadeOut: 20 } }, 5);
ok.push(Math.abs(g - 0.5 * Math.pow(10, -6 / 20)) < 1e-9, E.panGains(0.5).join() === "0.5,1");
ok.push(E.nearestEdit([mk("a", 1, 0, 60), mk("b", 1, 60, 40)], 70) === 60);
ok.push(E.freeTrackAbove([mk("a", 1, 0, 60), mk("b", 2, 0, 60)], 1, 10, 20) === 3);
ok.push(JSON.stringify(E.audibleTracks({ A1: { mute: true }, A3: { solo: true } }, [1, 2, 3])) === "[3]");
console.log(JSON.stringify(ok));
"""
    out = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True,
                         check=True).stdout
    res = json.loads(out)
    assert res == [True] * len(res), res


def test_resolve_patches_transitions_titles_and_the_mix(data, monkeypatch):
    from web_editor import config, ffmpeg_render, resolve_render
    from web_editor.edit import check
    monkeypatch.setattr(config, "RESOLVE_LUT_DIR", str(data / "resolve-luts"))
    pieces = []

    def fake_render(job, lut_paths, out_path, progress=None):
        pieces.append((job["output"], tuple(job["range"])))
        with open(out_path, "wb") as f:
            f.write(b"x")
        return out_path
    monkeypatch.setattr(ffmpeg_render, "render", fake_render)
    enabled = {}
    FakeTimeline.SetTrackEnable = lambda self, kind, i, on: enabled.__setitem__((kind, i), on) or True
    try:
        pm, s = _fake_session(monkeypatch, FakeProject("WebEditor old"))
        clips = [{"media": "m1", "track": 1, "start": 0, "in": 0, "dur": 60},
                 {"media": "m1", "track": 1, "start": 60, "in": 30, "dur": 30, "tIn": {"kind": "dissolve", "dur": 20},
                  "audio": {"gain": -6}},
                 {"kind": "title", "track": 2, "start": 70, "dur": 10, "title": {"text": "Hi"}}]
        job = _items(check(req(clips=clips, luts={}), MEDIA.get))
        resolve_render.render(job, str(data / "out"), lambda *a: None, lambda *a: None)
        p = pm.current
        # the dissolve (50..70) and the title (70..80) are one window, pre-rendered once and laid on V3
        assert pieces[0] == ("patch", (50, 80)) and pieces[1] == ("wav", (0, 90))
        patch = [i for i, it in p.appended if i.get("trackIndex") == 3]
        assert len(patch) == 1 and patch[0]["recordFrame"] == 108000 + 50 and patch[0]["endFrame"] == 29
        # the title itself is not appended as media; the mix goes on a new audio track and clip audio is off
        assert all(i["mediaPoolItem"].path != "" for i, _ in p.appended)
        mix = [i for i, it in p.appended if i.get("mediaType") == 2]
        assert len(mix) == 1 and mix[0]["mediaPoolItem"].path.endswith("mix.wav")
        assert enabled and all(v is False for v in enabled.values())
        # without SetTrackEnable the Resolve path gives up (auto then renders with ffmpeg)
        del FakeTimeline.SetTrackEnable
        pm2, s2 = _fake_session(monkeypatch, FakeProject("WebEditor old"))
        with pytest.raises(RuntimeError, match="SetTrackEnable"):
            resolve_render.render(job, str(data / "out2"), lambda *a: None, lambda *a: None)
    finally:
        if hasattr(FakeTimeline, "SetTrackEnable"):
            del FakeTimeline.SetTrackEnable


def _tone_clip(path, freq, color, seconds=2):
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                    f"color=c={color}:s=320x180:r=30:d={seconds}", "-f", "lavfi", "-i",
                    f"sine=frequency={freq}:duration={seconds}", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-shortest", path], check=True, timeout=60)


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")
def test_real_ffmpeg_render_dissolve_title_and_fader(data, monkeypatch):
    from web_editor import edit, ffmpeg_render
    red, blue = str(data / "red.mp4"), str(data / "blue.mp4")
    _tone_clip(red, 440, "red")
    _tone_clip(blue, 660, "blue")
    M = {"r": {"id": "r", "name": "r", "path": red, "kind": "video", "width": 320, "height": 180, "fps": 30, "duration": 2,
               "audio": True},
         "b": {"id": "b", "name": "b", "path": blue, "kind": "video", "width": 320, "height": 180, "fps": 30, "duration": 2,
               "audio": True}}

    def job_with(fader):
        r = {"edit_id": "t", "name": "t", "engine": "ffmpeg", "timeline": {"fps": 30, "fit": "fill"},
             "clips": [{"media": "r", "track": 1, "start": 0, "in": 0, "dur": 30},
                       {"media": "b", "track": 1, "start": 30, "in": 15, "dur": 30, "tIn": {"kind": "dissolve", "dur": 20}},
                       {"kind": "title", "track": 2, "start": 40, "dur": 20,
                        "title": {"text": "TITLE", "size": 200, "color": "#00ff00", "bold": True}}],
             "mixer": {"tracks": {"A1": {"fader": fader}}}}
        j = edit.check(r, M.get)
        for c in j["clips"]:
            c["item"] = {"kind": "title"} if c.get("title") else M[c["media"]]
        return j
    out = str(data / "a.mp4")
    ffmpeg_render.render(job_with(0), {}, out)

    def px(t, x, y):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t), "-i", out, "-frames:v", "1", "-vf",
                              f"crop=2:2:{x}:{y}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True,
                             check=True).stdout
        return list(raw[:3])
    r0, mid, b1 = px(0.1, 100, 100), px(30.2 / 30, 100, 100), px(59 / 30, 100, 100)
    assert r0[0] > 200 and r0[2] < 60 and b1[2] > 200 and b1[0] < 60
    assert 80 < mid[0] < 180 and 80 < mid[2] < 180          # half red, half blue at the cut
    # the title's green around the center of the frame
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(50 / 30), "-i", out, "-frames:v", "1", "-vf",
                          "crop=800:300:560:390", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True,
                         check=True).stdout
    green = sum(1 for i in range(0, len(raw), 3) if raw[i + 1] > 200 and raw[i] < 80 and raw[i + 2] < 80)
    assert green > 5000
    ld0 = ffmpeg_render.measure(job_with(0))
    ld6 = ffmpeg_render.measure(job_with(-6))
    assert ld0["integrated"] - ld6["integrated"] == pytest.approx(6, abs=0.3)


def test_server_loudness_endpoint(data, monkeypatch):
    from web_editor import ffmpeg_render, media
    monkeypatch.setattr(media, "get", lambda mid: MEDIA.get(mid))
    monkeypatch.setattr(ffmpeg_render, "measure", lambda job: {"integrated": -20.0, "clips": len(job["clips"])})
    srv = _serve(data)
    port = srv.server_address[1]
    try:
        st, _, body = _get(port, "/api/loudness", "POST", json.dumps(req()).encode(), {"X-Web-Editor": "1"})
        assert st == 200 and json.loads(body)["loudness"] == {"integrated": -20.0, "clips": 2}
        assert _get(port, "/api/loudness", "POST", b"{}")[0] == 403
    finally:
        srv.shutdown()
        srv.server_close()
