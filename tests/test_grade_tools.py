"""match_reference against a fake Resolve, the queue's /api/grade endpoints, and the chat tool. No Resolve needed.

This proves the calls are made in the right order with the right safety rules (free node only, old match switched
off while the frame is taken, playhead restored), not that Resolve accepts them.
"""

import http.client
import json
import os
import sys
import threading
import types
from http.server import ThreadingHTTPServer

import numpy as np
import pytest
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from test_lookmatch import linear_gain, scene  # noqa: E402


def _png(arr, path):
    Image.fromarray((np.clip(arr, 0, 1) * 255).astype(np.uint8)).save(path)
    return str(path)


class Graph:
    def __init__(self, nodes):
        self.nodes = nodes            # [{"label", "lut", "tools", "enabled"}]
        self.calls = []

    def GetNumNodes(self):
        return len(self.nodes)

    def GetNodeLabel(self, i):
        return self.nodes[i - 1].get("label", "")

    def GetLUT(self, i):
        return self.nodes[i - 1].get("lut", "")

    def GetToolsInNode(self, i):
        return self.nodes[i - 1].get("tools", [])

    def SetLUT(self, i, path):
        self.calls.append(("SetLUT", i, path))
        if not os.path.isabs(path):
            return False
        self.nodes[i - 1]["lut"] = "RefMatch/" + os.path.basename(path)
        return True

    def SetNodeEnabled(self, i, on):
        self.calls.append(("enable", i, on))
        self.nodes[i - 1]["enabled"] = on
        return True


class Item:
    def __init__(self, name, start, dur, nodes, track=1):
        self.name, self.start, self.dur, self.track = name, start, dur, track
        self.graph = Graph(nodes)

    def GetName(self):
        return self.name

    def GetStart(self, *a):
        return self.start

    def GetDuration(self, *a):
        return self.dur

    def GetTrackTypeAndIndex(self):
        return ["video", self.track]

    def GetNodeGraph(self, *a):
        return self.graph


class TL:
    def __init__(self, items):
        self.items, self.tc, self.seen_tc = items, "01:00:00:10", []

    def GetName(self):
        return "Main"

    def GetCurrentVideoItem(self):
        return self.items[0] if self.items else None

    def GetTrackCount(self, kind):
        return 1

    def GetItemListInTrack(self, kind, i):
        return [it for it in self.items if it.track == i]

    def GetCurrentTimecode(self):
        return self.tc

    def SetCurrentTimecode(self, tc):
        self.tc = tc
        self.seen_tc.append(tc)
        return True

    def GetSetting(self, k):
        return {"timelineFrameRate": "24", "timelineDropFrameTimecode": "0"}.get(k)


class Proj:
    def __init__(self, tl, frame):
        self.tl, self.frame, self.refreshed, self.exports = tl, frame, 0, []

    def GetName(self):
        return "Demo"

    def GetCurrentTimeline(self):
        return self.tl

    def SetCurrentTimeline(self, tl):
        return True

    def GetSetting(self, k):
        return "24"

    def ExportCurrentFrameAsStill(self, path):
        # record which nodes were on at the moment the frame was taken
        self.exports.append([n.get("enabled", True) for it in self.tl.items for n in it.graph.nodes])
        _png(self.frame, path)
        return True

    def RefreshLUTList(self):
        self.refreshed += 1
        return True


class Fake:
    def __init__(self, proj):
        self.proj = proj

    def GetProjectManager(self):
        outer = self

        class PM:
            def GetCurrentProject(self):
                return outer.proj
        return PM()

    def GetCurrentPage(self):
        return "color"

    def OpenPage(self, p):
        return True


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("RESOLVE_LUT_DIR", str(tmp_path / "LUT"))
    monkeypatch.setenv("RESOLVE_REFMATCH_DIR", str(tmp_path / "work"))
    ref = _png(linear_gain(scene(2), (1.25, 1.0, 0.75)), tmp_path / "ref.png")

    def make(items):
        tl = TL(items)
        proj = Proj(tl, scene())
        fake = Fake(proj)
        sys.modules["DaVinciResolveScript"] = types.SimpleNamespace(scriptapp=lambda n: fake)
        from resolve_mcp import connection
        connection.reset()
        return tl, proj
    return make, ref, tmp_path


def test_grades_the_empty_node_of_the_current_clip(env):
    make, ref, tmp = env
    from resolve_mcp.grade_tools import match_reference
    from resolve_mcp.lookmatch import read_cube
    item = Item("A001.mov", 86400, 48, [{"label": "", "lut": "", "tools": []}])
    tl, proj = make([item])
    res = match_reference(ref, strength=0.8)
    assert res["ok"] and len(res["graded"]) == 1
    g = res["graded"][0]
    assert g["node"] == 1 and g["lut"].startswith(str(tmp / "LUT" / "RefMatch"))
    assert read_cube(g["lut"]).shape == (33, 33, 33, 3)
    assert os.path.isfile(g["preview"]) and proj.refreshed == 1
    assert not [f for f in os.listdir(tmp / "work") if f.startswith("frame-")]      # the exported frame is cleaned up
    assert tl.seen_tc == []                                                          # scope clip: playhead untouched


def test_never_overwrites_a_graded_node(env):
    make, ref, _ = env
    from resolve_mcp.grade_tools import match_reference
    item = Item("B.mov", 0, 24, [{"label": "", "lut": "", "tools": ["Primaries"]}])
    make([item])
    res = match_reference(ref)
    assert not res["ok"] and "Alt+S" in res["skipped"][0]["reason"]
    assert not [c for c in item.graph.calls if c[0] == "SetLUT"]
    res = match_reference(ref, node="1")
    assert not res["ok"] and "not overwriting" in res["skipped"][0]["reason"]


def test_uses_the_labelled_node_and_switches_an_old_match_off_while_grabbing(env):
    make, ref, _ = env
    from resolve_mcp.grade_tools import match_reference
    item = Item("C.mov", 0, 24, [{"label": "", "lut": "", "tools": ["Primaries"]},
                                 {"label": "RefMatch", "lut": "RefMatch/old.cube", "tools": ["LUT"]},
                                 {"label": "", "lut": "", "tools": []}])
    tl, proj = make([item])
    res = match_reference(ref)
    g = res["graded"][0]
    assert g["node"] == 2 and g["replaced_lut"] == "RefMatch/old.cube"
    assert proj.exports[0] == [True, False, True]            # node 2 was off when the frame was taken
    assert item.graph.nodes[1]["enabled"] is True            # and on again after


def test_a_rerun_finds_its_own_lut_without_a_label(env):
    make, ref, _ = env
    from resolve_mcp.grade_tools import match_reference
    item = Item("D.mov", 0, 24, [{"label": "", "lut": "", "tools": []}])
    make([item])
    first = match_reference(ref)["graded"][0]
    item.graph.nodes[0]["tools"] = ["LUT"]                   # Resolve now lists the LUT as a tool
    second = match_reference(ref, strength=0.5)["graded"][0]
    assert second["node"] == 1 and second["replaced_lut"].endswith(os.path.basename(first["lut"]))


def test_whole_timeline_each_clip_on_its_middle_frame_and_playhead_restored(env):
    make, ref, _ = env
    from resolve_mcp.grade_tools import match_reference
    items = [Item("E1.mov", 86400, 48, [{"tools": []}]), Item("E2.mov", 86448, 24, [{"tools": ["Primaries"]}]),
             Item("E3.mov", 86472, 100, [{"tools": []}])]
    tl, _ = make(items)
    res = match_reference(ref, scope="timeline")
    assert [g["clip"] for g in res["graded"]] == ["E1.mov", "E3.mov"]
    assert [s["clip"] for s in res["skipped"]] == ["E2.mov"]
    assert tl.seen_tc[:2] == ["01:00:01:00", "01:00:05:02"]   # 86424 and 86522 at 24 fps
    assert tl.tc == "01:00:00:10"                              # back where the user had it


def test_timecode_drop_frame():
    from resolve_mcp.grade_tools import frames_to_tc
    assert frames_to_tc(0, 24) == "00:00:00:00"
    assert frames_to_tc(86400, 24) == "01:00:00:00"
    assert frames_to_tc(1800, 29.97, drop=True) == "00:01:00;02"
    assert frames_to_tc(17982, 29.97, drop=True) == "00:10:00;00"
    assert frames_to_tc(107892, 29.97, drop=True) == "01:00:00;00"


def test_mcp_tool_registers_with_write_on():
    import asyncio
    import resolve_mcp_server as s
    names = {t.name for t in asyncio.run(s.build(allow_write=True).list_tools())}
    assert "match_reference" in names
    names = {t.name for t in asyncio.run(s.build(allow_write=False).list_tools())}
    assert "match_reference" not in names


# ── the queue's HTTP endpoint and the chat tool ──

def _serve(tmp_path):
    from site_video.queue import Queue
    from site_video.server import make_handler
    q = Queue(str(tmp_path / "q"))
    srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(q))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return q, srv


def _post(port, path, body):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
    c.request("POST", path, body=body, headers={"Content-Type": "application/octet-stream"})
    r = c.getresponse()
    return r.status, json.loads(r.read() or b"{}")


def test_queue_endpoint_grades_and_serves_the_preview(env):
    make, ref, tmp = env
    make([Item("F.mov", 0, 24, [{"tools": []}])])
    q, srv = _serve(tmp)
    port = srv.server_address[1]
    try:
        with open(ref, "rb") as f:
            code, out = _post(port, "/api/grade/match?name=look.png&strength=0.7", f.read())
        assert code == 200 and out["ok"] and out["strength"] == 0.7
        url = out["graded"][0]["preview_url"]
        c = http.client.HTTPConnection("127.0.0.1", port)
        c.request("GET", url)
        r = c.getresponse()
        assert r.status == 200 and r.getheader("Content-Type") == "image/jpeg" and len(r.read()) > 1000
        c = http.client.HTTPConnection("127.0.0.1", port)
        c.request("GET", "/api/grade/preview/..%2F..%2Fsecret-preview.jpg")
        assert c.getresponse().status == 404
        assert _post(port, "/api/grade/match", b"not an image")[0] == 400
        assert _post(port, "/api/grade/match?scope=everything", b"x")[0] == 400
        q._edit.acquire()                       # a site video is being edited
        try:
            with open(ref, "rb") as f:
                assert _post(port, "/api/grade/match", f.read())[0] == 409
        finally:
            q._edit.release()
    finally:
        srv.shutdown()
        srv.server_close()


def test_chat_tool_takes_the_image_attached_in_this_chat(env, monkeypatch):
    make, ref, tmp = env
    make([Item("G.mov", 0, 24, [{"tools": []}])])
    q, srv = _serve(tmp)
    uploads = tmp / "uploads"
    uploads.mkdir()
    other = _png(np.zeros((10, 10, 3)), uploads / "other.png")
    mine = uploads / "look.png"
    mine.write_bytes(open(ref, "rb").read())
    db = {"a": {"id": "a", "path": str(mine), "mime": "image/png", "original_name": "look.png", "owner": "jo",
                "session_id": "s1", "uploaded_at": "2026-01-02T00:00:00"},
          "b": {"id": "b", "path": other, "mime": "image/png", "original_name": "other.png", "owner": "jo",
                "session_id": "s2", "uploaded_at": "2026-01-03T00:00:00"},
          "c": {"id": "c", "path": other, "mime": "image/png", "original_name": "theirs.png", "owner": "sam",
                "session_id": "s1", "uploaded_at": "2026-01-04T00:00:00"}}
    (uploads / "uploads.json").write_text(json.dumps(db))
    from site_video import odysseus_mod as m
    monkeypatch.setenv("ODYSSEUS_UPLOADS_DIR", str(uploads))
    monkeypatch.setattr(m, "settings", lambda: {"queue_url": f"http://127.0.0.1:{srv.server_address[1]}",
                                                "queue_token": ""})
    try:
        data, name = m.attached_image("s1", "jo")
        assert name == "look.png"                                  # not the other chat's, not another user's
        with pytest.raises(ValueError):
            m.attached_image("s3", "jo")
        out = m.tool("match_clip_to_image", {"strength": 0.6}, {"session": "s1", "user": "jo"})
        assert "error" not in out, out
        assert "Matched 1 clip" in out["output"] and "/api/grade/preview/" in out["output"]
        assert "match_clip_to_image" in [t["function"]["name"] for t in m.TOOLS]
    finally:
        srv.shutdown()
        srv.server_close()
