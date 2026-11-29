"""site-video as an Odysseus mod (odysseus-mod.json at the repo root): a tab with the queue page, and chat tools.

match_clip_to_image takes the image attached in the chat: it reads Odysseus's uploads index (uploads.json in the
uploads folder, found next to this mod's data folder, or set uploads_dir in settings.json) for the newest image of
the calling chat session, and sends it to the queue's /api/grade/match.

Two ways to run, chosen in the mod's settings:
- remote: "Queue address" points at a site-video queue on another machine (the one with DaVinci Resolve); the page,
  its API and the tools go there.
- local:  no address; the mod runs a queue itself on a loopback port (ffmpeg edits unless Resolve is on this machine).

Every request except /health must carry the core's signed identity (X-Odysseus-User/-Ts/-Sig).
"""

import hashlib
import hmac
import http.client
import json
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from .util import read_json, write_json

MOD_ID = os.environ.get("ODYSSEUS_MOD_ID", "site-video")
TOKEN = os.environ.get("ODYSSEUS_MOD_TOKEN", "")
DATA = os.environ.get("MOD_DATA_DIR", os.path.join(os.path.expanduser("~"), "site-videos"))
SETTINGS = os.path.join(DATA, "settings.json")

TOOLS = [
    {"type": "function", "function": {
        "name": "make_site_video",
        "description": ("Make a narrated promo video of a website, of the user's own videos, or of both: it reads the "
                        "site, watches the videos, writes a script, records the site in a browser and edits it in "
                        "DaVinci Resolve. Takes minutes; returns a job id. Use when asked to make a video of a site, go "
                        "through a website and make a video, or edit their videos into a promo."),
        "parameters": {"type": "object", "properties": {
            "url": {"type": "string", "description": "The website's link (leave out for videos only)"},
            "videos": {"type": "array", "description": "The user's own videos to edit in, as files the queue already has: uploaded on the Site videos page, or in a folder the queue allows (SITE_VIDEO_MEDIA_DIRS). With a url too, website scenes fill the length around them; without one, the video is made from these alone",
                       "items": {"type": "object", "properties": {
                           "file": {"type": "string", "description": "the file's path on the queue's computer"},
                           "note": {"type": "string", "description": "what it is and what to use from it, in the user's words"}},
                           "required": ["file"]}},
            "length": {"type": "string", "description": "e.g. 5min, 90s, 1:30, or auto (default)"},
            "notes": {"type": "string", "description": "What the video must do or show, in the user's words; auto if nothing"},
            "voice": {"type": "string", "description": "none, odysseus, openai[:voice], elevenlabs:<voice id>; leave out for the default"},
            "editor": {"type": "string", "enum": ["auto", "resolve", "ffmpeg"]},
            "cursor": {"type": "string", "enum": ["auto", "dot", "arrow", "hand", "ring", "none"], "description": "The cursor drawn on website scenes: auto (an arrow only in scenes that point, click or type), dot (default, a soft dot in the site's color), arrow, hand, ring (arrow with a highlight and a ripple on clicks), none"},
            "model": {"type": "string", "description": "The model that writes the script, if the user named one; leave out for the default"},
            "deliverables": {"type": "array", "items": {"type": "string", "enum": ["video", "script", "voiceover", "clips", "timeline", "resolve_project", "package"]},
                             "description": "What to hand back besides the video, if the user asked: script, voiceover files, clips, the timeline (.drt/.fcpxml/.edl), the Resolve project (.drp), or package (all of it zipped)"}}}},
     "x-odysseus": {"keywords": ["video", "promo", "walkthrough"], "read_only": False}},
    {"type": "function", "function": {
        "name": "edit_site_video",
        "description": ("Change a finished (or failed) site video and make it again: describe the change in the user's "
                        "words, e.g. 'in scene 3 point the cursor at the Pro plan instead', 'make the intro shorter', "
                        "'swap scenes 4 and 5', 'use the hand cursor'. Only the scenes that change are redone. "
                        "Returns what changed; check progress with site_video_status."),
        "parameters": {"type": "object", "properties": {
            "job_id": {"type": "string"},
            "change": {"type": "string", "description": "The change, in the user's words"},
            "cursor": {"type": "string", "enum": ["auto", "dot", "arrow", "hand", "ring", "none"], "description": "Only if they asked for a different cursor"}},
            "required": ["job_id", "change"]}},
     "x-odysseus": {"keywords": ["video", "change", "edit"], "read_only": False}},
    {"type": "function", "function": {
        "name": "site_video_status",
        "description": "How a site video job is going (status, current step, error), or the finished video's link.",
        "parameters": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]}},
     "x-odysseus": {"keywords": ["video"], "read_only": True}},
    {"type": "function", "function": {
        "name": "list_site_videos",
        "description": "The newest site videos: queued, in progress and finished.",
        "parameters": {"type": "object", "properties": {"limit": {"type": "integer"}}}},
     "x-odysseus": {"keywords": ["videos"], "read_only": True}},
    {"type": "function", "function": {
        "name": "match_clip_to_image",
        "description": ("Grade a clip in DaVinci Resolve so it matches the look of a reference image (color balance, "
                        "contrast, saturation, tone), as a LUT on a free color node. Use when the user says 'match this "
                        "clip to this image', 'make it look like this screenshot', 'copy this look/grade'. The image is "
                        "the one attached in this chat unless they give a link. It grades the clip under Resolve's "
                        "playhead, or every clip of a track or the timeline, and never overwrites an existing grade."),
        "parameters": {"type": "object", "properties": {
            "image": {"type": "string", "description": "Leave out for the image attached in this chat (the newest one). Or the attached image's file name, or an http(s) link to an image"},
            "strength": {"type": "number", "description": "0..1, how far to go toward the reference (default 0.8; 'subtle' about 0.5, 'exactly' 1)"},
            "scope": {"type": "string", "enum": ["clip", "track", "timeline"], "description": "clip (default): the clip under the playhead; track: every clip on that track; timeline: every video clip"},
            "track": {"type": "integer", "description": "Video track number for scope track (default: the current clip's track)"},
            "node": {"type": "string", "description": "auto (default), a node label, or a node number"}}}},
     "x-odysseus": {"keywords": ["grade", "look", "lut", "match", "color", "colour", "clip", "resolve"],
                    "read_only": False}},
]


def settings():
    s = read_json(SETTINGS, {}) or {}
    return {"queue_url": str(s.get("queue_url") or "").rstrip("/"), "queue_token": str(s.get("queue_token") or "")}


class Backend:
    """Where requests go: the remote queue from the settings, or a local one started on demand."""

    def __init__(self):
        self._local = None
        self._lock = threading.Lock()

    def target(self):
        s = settings()
        if s["queue_url"]:
            return s["queue_url"], s["queue_token"]
        with self._lock:
            if not self._local:
                from .server import make_handler
                from .queue import Queue
                q = Queue(DATA, 2)
                q.start()
                srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(q))
                threading.Thread(target=srv.serve_forever, daemon=True).start()
                self._local = f"http://127.0.0.1:{srv.server_address[1]}"
        return self._local, ""

    def call(self, method, path, body=None, headers=None):
        base, tok = self.target()
        u = urlparse(base)
        conn = (http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection)(
            u.hostname, u.port or (443 if u.scheme == "https" else 80), timeout=300)
        h = dict(headers or {})
        if tok:
            h["Authorization"] = "Bearer " + tok
        conn.request(method, (u.path or "") + path, body=body, headers=h)
        return conn, conn.getresponse()

    def json(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        conn, r = self.call(method, path, data, {"Content-Type": "application/json"} if data else {})
        try:
            out = json.loads(r.read() or b"{}")
        finally:
            conn.close()
        if r.status >= 400:
            raise RuntimeError(out.get("error") if isinstance(out, dict) else f"HTTP {r.status}")
        return out


BACKEND = Backend()


class _Limited:
    """The first n bytes of a stream, read in pieces (http.client sends a file-like body as it reads it)."""

    def __init__(self, f, n):
        self.f, self.left = f, n

    def read(self, size=-1):
        if self.left <= 0:
            return b""
        b = self.f.read(self.left if size is None or size < 0 else min(size, self.left))
        self.left -= len(b)
        return b


def _job_text(j, base):
    r = j.get("request") or {}
    line = f"Job {j['id']}: {j['status']}"
    if j["status"] in ("queued", "preparing", "waiting", "editing"):
        line += f" ({j.get('step')}, {int((j.get('progress') or 0) * 100)}%)"
    what = " + ".join(x for x in [r.get("url") or "", ", ".join(os.path.basename(m["file"]) for m in r.get("media") or [])] if x)
    line += f". {what}, length {r.get('length')}, voice {r.get('voice')}, script model {r.get('model') or 'default'}"
    if r.get("notes") and r["notes"] != "auto":
        line += f", notes: {r['notes'][:200]}"
    if j.get("error"):
        line += f". Error: {j['error']}"
    if j["status"] == "done":
        kinds = sorted({f.get("kind") for f in j.get("files") or []})
        line += (f". Finished: {j.get('seconds')} s, edited with {j.get('editor')}"
                 + (f"; deliverables: {', '.join(kinds)}" if kinds else "")
                 + f". Watch or download it on the Site videos tab ({base}/).")
    return line


IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp")
MAX_IMAGE = 40 << 20


def uploads_dir():
    """Odysseus's chat uploads folder: the setting, ODYSSEUS_UPLOADS_DIR, or <data>/uploads next to <data>/mods."""
    s = read_json(SETTINGS, {}) or {}
    for d in (s.get("uploads_dir"), os.environ.get("ODYSSEUS_UPLOADS_DIR"),
              os.path.join(DATA, "..", "..", "..", "uploads")):
        if d and os.path.isfile(os.path.join(d, "uploads.json")):
            return os.path.realpath(d)
    return None


def attached_image(session: str, user: str, want: str = ""):
    """(bytes, name) of the newest image attached in this chat (or the one named `want`), else ValueError.

    Only uploads of this chat session are looked at, and only the user's own when Odysseus says who they are."""
    root = uploads_dir()
    if not root:
        raise ValueError("cannot find Odysseus's uploads folder; set uploads_dir in this mod's settings, "
                         "or give the image as a link")
    if not session:
        raise ValueError("no chat to take the attached image from; give the image as a link")
    db = read_json(os.path.join(root, "uploads.json"), {}) or {}
    rows = []
    for r in db.values():
        if not isinstance(r, dict) or r.get("session_id") != session:
            continue
        if user and user not in ("local", "odysseus-core") and r.get("owner") and r.get("owner") != user:
            continue
        name = str(r.get("original_name") or r.get("name") or "")
        if not (str(r.get("mime") or "").startswith("image/") or name.lower().endswith(IMAGE_EXTS)):
            continue
        if want and want not in (name, r.get("name"), r.get("id")) and os.path.basename(want) != name:
            continue
        rows.append(r)
    if not rows:
        raise ValueError("no image is attached in this chat" + (f" named {want!r}" if want else "")
                         + "; attach one (or give a link) and ask again")
    r = max(rows, key=lambda x: str(x.get("uploaded_at") or ""))
    path = os.path.realpath(str(r.get("path") or ""))
    if not path.startswith(root + os.sep) or not os.path.isfile(path):
        raise ValueError("the attached image is not in the uploads folder any more")
    if os.path.getsize(path) > MAX_IMAGE:
        raise ValueError(f"the image is over {MAX_IMAGE >> 20} MB")
    with open(path, "rb") as f:
        return f.read(), str(r.get("original_name") or r.get("name") or "reference.png")


def linked_image(url: str):
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "site-video-refmatch"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = r.read(MAX_IMAGE + 1)
    if len(data) > MAX_IMAGE:
        raise ValueError(f"the image is over {MAX_IMAGE >> 20} MB")
    name = os.path.basename(urlparse(url).path) or "reference.png"
    return data, name


def match_text(res, base):
    lines = []
    for g in res.get("graded") or []:
        label = f" ({g['node_label']})" if g.get("node_label") else ""
        again = " (replaced the earlier match)" if g.get("replaced_lut") else ""
        lines.append(f"- {g['clip']}: node {g['node']}{label}{again}, LUT {g['lut']}. "
                     f"Before | after | reference: {base}{g['preview_url']}")
    for k in res.get("skipped") or []:
        lines.append(f"- {k['clip']}: skipped, {k['reason']}")
    head = (f"Matched {len(res.get('graded') or [])} clip(s) on timeline {res.get('timeline')!r} to the reference at "
            f"strength {res.get('strength')}." if res.get("ok") else "Nothing was graded.")
    return "\n".join([head] + lines + [res.get("note") or ""]).strip()


def tool(name, args, ctx=None):
    base = os.environ.get("ODYSSEUS_MOD_BASE", f"/mods/{MOD_ID}")
    if name == "match_clip_to_image":
        ctx = ctx or {}
        want = str(args.get("image") or "").strip()
        if want.lower().startswith(("http://", "https://")):
            data, fname = linked_image(want)
        else:
            data, fname = attached_image(ctx.get("session", ""), ctx.get("user", ""),
                                         "" if want.lower() in ("", "attached", "latest", "this") else want)
        from urllib.parse import urlencode
        qs = urlencode({"name": fname, "strength": args.get("strength", 0.8), "scope": args.get("scope") or "clip",
                        "track": args.get("track") or 0, "node": args.get("node") or "auto"})
        conn, r = BACKEND.call("POST", "/api/grade/match?" + qs, data,
                               {"Content-Type": "application/octet-stream", "Content-Length": str(len(data))})
        try:
            out = json.loads(r.read() or b"{}")
        finally:
            conn.close()
        if r.status >= 400:
            return {"error": out.get("error") or f"HTTP {r.status}"}
        return {"output": match_text(out, base), "data": out}
    if name == "make_site_video":
        body = {"url": str(args.get("url") or "").strip(), "media": args.get("videos") or [],
                "cursor": args.get("cursor") or "dot",
                "length": args.get("length") or "auto",
                "notes": args.get("notes") or "auto", "editor": args.get("editor") or "auto",
                "model": args.get("model") or "", "deliverables": args.get("deliverables") or ["video"]}
        body["voice"] = args.get("voice") or BACKEND.json("GET", "/api/info").get("default_voice", "none")
        j = BACKEND.json("POST", "/api/jobs", body)
        return {"output": _job_text(j, base) + " It takes a few minutes; check it with site_video_status.", "data": j}
    if name == "edit_site_video":
        jid = str(args.get("job_id") or "")
        got = BACKEND.json("POST", f"/api/jobs/{jid}/suggest", {"change": str(args.get("change") or "")})
        body = {"plan": got["plan"]}
        if args.get("cursor"):
            body["cursor"] = args["cursor"]
        j = BACKEND.json("POST", f"/api/jobs/{jid}/revise", body)
        return {"output": "Changed: " + "; ".join(got["changes"]) + ". " + _job_text(j, base), "data": j}
    if name == "site_video_status":
        j = BACKEND.json("GET", f"/api/jobs/{args.get('job_id')}")
        return {"output": _job_text(j, base), "data": j}
    if name == "list_site_videos":
        js = BACKEND.json("GET", "/api/jobs")[: max(1, int(args.get("limit") or 8))]
        return {"output": "\n".join(_job_text(j, base) for j in js) or "No site videos yet.", "data": {"jobs": js}}
    return {"error": f"no tool {name}"}


SETTINGS_PAGE = r"""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Site videos settings</title><style>
:root{color-scheme:dark}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#14161a;color:#e7e9ec}main{max-width:640px;margin:0 auto;padding:20px 16px}
label{display:block;font-size:12px;color:#959ca5;text-transform:uppercase;letter-spacing:.05em;margin:14px 0 6px}
input{font:inherit;color:inherit;background:#191c21;border:1px solid #2c3036;border-radius:9px;padding:9px 11px;width:100%}
p{color:#959ca5}button{font:inherit;margin-top:16px;background:#4f9dff;border:0;border-radius:8px;padding:9px 18px;color:#081221;font-weight:650;cursor:pointer}
#m{margin-left:10px;color:#959ca5}</style></head><body><main><h2>Site videos</h2>
<p>Where videos are made. Leave the address empty to make them on this server (edited with ffmpeg unless DaVinci Resolve
runs here). To edit in Resolve on another computer, run <code>python -m site_video serve</code> there and give its address.</p>
<label for="u">Queue address</label><input id="u" placeholder="http://100.x.y.z:8940">
<label for="t">Queue token (if it has one)</label><input id="t" type="password" placeholder="leave empty to keep">
<button id="s">Save</button><span id="m"></span>
<script>
fetch('settings/data').then(r=>r.json()).then(d=>{document.getElementById('u').value=d.queue_url||'';document.getElementById('m').textContent=d.status||''});
document.getElementById('s').onclick=async()=>{const r=await fetch('settings/data',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({queue_url:document.getElementById('u').value.trim(),queue_token:document.getElementById('t').value})});
  const d=await r.json();document.getElementById('m').textContent=d.status||d.error||'saved'};
</script></main></body></html>"""


def _signed(h) -> bool:
    if not TOKEN:
        return True
    user, ts, sig = h.get("X-Odysseus-User", ""), h.get("X-Odysseus-Ts", ""), h.get("X-Odysseus-Sig", "")
    try:
        if abs(time.time() - int(ts)) > 300:
            return False
    except ValueError:
        return False
    want = hmac.new(TOKEN.encode(), f"v1\n{MOD_ID}\n{user}\n{ts}".encode(), hashlib.sha256).hexdigest()
    return bool(user) and hmac.compare_digest(want, sig)


class Handler(BaseHTTPRequestHandler):
    server_version = "site-video-mod"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _proxy(self, method):
        body = None
        fwd = {k: v for k, v in self.headers.items() if k.lower() in ("content-type", "range", "accept")}
        if method == "POST":
            n = int(self.headers.get("Content-Length") or 0)
            fwd["Content-Length"] = str(n)
            body = _Limited(self.rfile, n) if n else b""
        try:
            conn, r = BACKEND.call(method, self.path, body, fwd)
        except (OSError, socket.timeout) as e:
            where = settings()["queue_url"] or "the local queue"
            return self._send(502, {"error": f"the video queue at {where} is not reachable ({e.__class__.__name__}). "
                                             "If it runs on a PC, is the PC on and the queue started?"})
        try:
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() in ("content-type", "content-length", "content-range", "accept-ranges",
                                 "content-disposition", "cache-control"):
                    self.send_header(k, v)
            if not r.getheader("Content-Length"):
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                self.wfile.write(chunk)
        finally:
            conn.close()

    def _route(self, method):
        path = urlparse(self.path).path
        if path == "/health":
            return self._send(200, {"ok": True})
        if not _signed(self.headers):
            return self._send(401, {"error": "not signed by Odysseus"})
        if path == "/mod/tools" and method == "GET":
            return self._send(200, {"tools": TOOLS})
        if path.startswith("/mod/tools/") and method == "POST":
            try:
                args = json.loads(self._body() or b"{}")
                ctx = {"session": self.headers.get("X-Odysseus-Session", ""),
                       "user": self.headers.get("X-Odysseus-User", "")}
                return self._send(200, tool(path.rsplit("/", 1)[1], args, ctx))
            except Exception as e:
                return self._send(200, {"error": str(e)[:500]})
        if path == "/settings" and method == "GET":
            return self._send(200, SETTINGS_PAGE, "text/html; charset=utf-8")
        if path == "/settings/data":
            if method == "POST":
                b = json.loads(self._body() or b"{}")
                s = read_json(SETTINGS, {}) or {}
                s["queue_url"] = str(b.get("queue_url") or "").strip().rstrip("/")
                if b.get("queue_token"):
                    s["queue_token"] = str(b["queue_token"])
                os.makedirs(DATA, exist_ok=True)
                write_json(SETTINGS, s)
            s = settings()
            try:
                info = BACKEND.json("GET", "/api/info")
                status = f"connected: voices {', '.join(info.get('voices', []))}; Resolve {'open' if info.get('resolve') else 'closed'}"
            except Exception as e:
                status = f"not reachable: {e}"
            return self._send(200, {"queue_url": s["queue_url"], "status": status})
        if method in ("GET", "HEAD", "POST"):
            return self._proxy("GET" if method == "HEAD" else method)
        return self._send(405, {"error": "method not allowed"})

    def do_GET(self):
        self._route("GET")

    def do_HEAD(self):
        self._route("HEAD")

    def do_POST(self):
        self._route("POST")


def main():
    os.makedirs(DATA, exist_ok=True)
    host, port = os.environ.get("MOD_HOST", "127.0.0.1"), int(os.environ.get("MOD_PORT", "8945"))
    srv = ThreadingHTTPServer((host, port), Handler)
    print(f"site-video mod on {host}:{port} ({settings()['queue_url'] or 'local queue'})", flush=True)
    srv.serve_forever()
