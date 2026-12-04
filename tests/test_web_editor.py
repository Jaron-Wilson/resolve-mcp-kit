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

    def AddTrack(self, kind):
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
            n = (i["endFrame"] - i["startFrame"]) if "endFrame" in i else (i["mediaPoolItem"].mark[1] + 1)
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
