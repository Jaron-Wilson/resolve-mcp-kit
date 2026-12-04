"""The web editor's HTTP server: the editor page, the media pool, LUTs, saved edits and render jobs.

It listens on loopback only (WEB_EDITOR_HOST, default 127.0.0.1); put a private proxy such as `tailscale serve` in
front to reach it from other computers. Every address it hands out is relative, so it works under a path prefix.
Requests that change something must carry the header X-Web-Editor: 1 (a plain cross-site form cannot).
"""

import json
import mimetypes
import os
import re
import shutil
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from . import config, media

STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
LUT_NAME = re.compile(r"^[A-Za-z0-9 ._()-]{1,100}\.cube$", re.I)
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")

_jobs = None
_gen = {"state": "idle", "message": ""}


def jobs():
    global _jobs
    if _jobs is None:
        from .jobs import Jobs
        _jobs = Jobs()
    return _jobs


def user_luts():
    d = os.path.dirname(config.path("luts", "x"))
    return d


class Handler(BaseHTTPRequestHandler):
    server_version = "WebEditor/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # -- replies --

    def _send(self, code, body=b"", ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _err(self, code, msg):
        self._send(code, {"ok": False, "error": msg})

    def _file(self, path, ctype=None, download_name=None, cache=False):
        if not path or not os.path.isfile(path):
            return self._err(404, "not found")
        size = os.path.getsize(path)
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        code = 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                if m.group(1):
                    start = int(m.group(1))
                    if m.group(2):
                        end = min(size - 1, int(m.group(2)))
                elif m.group(2):
                    start = max(0, size - int(m.group(2)))
                if start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                code = 206
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", "max-age=3600" if cache else "no-store")
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        if download_name:
            self.send_header("Content-Disposition", f'attachment; filename="{download_name}"')
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                left -= len(chunk)

    def _json_body(self, limit=200 * 1024 * 1024):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("too large")
        return json.loads(self.rfile.read(n) or b"{}")

    def _guard(self):
        if self.headers.get("X-Web-Editor") != "1":
            self._err(403, "missing X-Web-Editor header")
            return False
        return True

    # -- routes --

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            self._get()
        except Exception as e:
            traceback.print_exc()
            self._err(500, f"{type(e).__name__}: {e}")

    def do_POST(self):
        try:
            if self._guard():
                self._post()
        except ValueError as e:
            self._err(400, str(e))
        except Exception as e:
            traceback.print_exc()
            self._err(500, f"{type(e).__name__}: {e}")

    def _get(self):
        u = urlparse(self.path)
        parts = [unquote(p) for p in u.path.split("/") if p]
        if not parts or parts == ["index.html"]:
            return self._file(os.path.join(STATIC, "index.html"), "text/html; charset=utf-8")
        if parts[0] == "static":
            p = os.path.normpath(os.path.join(STATIC, *parts[1:]))
            if not p.startswith(STATIC + os.sep):
                return self._err(404, "not found")
            return self._file(p)
        if parts[0] != "api":
            return self._err(404, "not found")
        a = parts[1:]
        if a == ["info"]:
            from . import busy, resolve_render
            return self._send(200, {"ok": True, "resolve": resolve_render.session().status(),
                                    "busy": busy.reason(), "nvenc": media.nvenc(), "presets": _presets(),
                                    "generating": _gen})
        if a == ["media"]:
            items = sorted(media.load().values(), key=lambda i: i.get("added", 0))
            return self._send(200, {"ok": True, "media": [media.public(i) for i in items], "generating": _gen})
        if len(a) == 3 and a[0] == "media" and ID.match(a[1]):
            item = media.get(a[1])
            if not item:
                return self._err(404, "unknown media")
            if a[2] == "proxy" and item.get("proxy"):
                return self._file(media.proxy_path(item["id"], item["kind"]), cache=True)
            if a[2] == "thumb" and item.get("thumb"):
                return self._file(media.thumb_path(item["id"]), "image/jpeg", cache=True)
            if a[2] == "wave":
                w = media.waveform(item)
                return self._send(200, {"ok": True, "rate": w["rate"], "peaks": w["peaks"]} if w
                                  else {"ok": True, "rate": media.WAVE_RATE, "peaks": []})
            return self._err(404, "not found")
        if a == ["luts"]:
            d = user_luts()
            names = sorted(f for f in os.listdir(d) if f.lower().endswith(".cube"))
            return self._send(200, {"ok": True, "luts": names})
        if len(a) == 2 and a[0] == "luts" and LUT_NAME.match(a[1]):
            return self._file(os.path.join(user_luts(), a[1]), "text/plain; charset=utf-8")
        if a == ["edits"]:
            d = os.path.dirname(config.path("edits", "x"))
            out = []
            for f in sorted(os.listdir(d)):
                if f.endswith(".json"):
                    try:
                        with open(os.path.join(d, f), encoding="utf-8") as fh:
                            j = json.load(fh)
                        out.append({"id": f[:-5], "name": j.get("name"), "saved": j.get("saved")})
                    except (OSError, ValueError):
                        pass
            return self._send(200, {"ok": True, "edits": out})
        if len(a) == 2 and a[0] == "edits" and ID.match(a[1]):
            return self._file(config.path("edits", f"{a[1]}.json"), "application/json")
        if a == ["jobs"]:
            return self._send(200, {"ok": True, "jobs": jobs().list()})
        if len(a) >= 2 and a[0] == "jobs" and ID.match(a[1]):
            j = jobs().jobs.get(a[1])
            if not j:
                return self._err(404, "unknown job")
            if len(a) == 3 and a[2] == "file":
                if j["state"] != "done" or not j.get("output"):
                    return self._err(404, "not rendered")
                return self._file(j["output"], download_name=os.path.basename(j["output"]))
            return self._send(200, {"ok": True, "job": jobs().public(j)})
        return self._err(404, "not found")

    def _post(self):
        u = urlparse(self.path)
        a = [unquote(p) for p in u.path.split("/") if p][1:]
        qs = parse_qs(u.query)
        if a == ["media", "upload"]:
            name = media.safe_name((qs.get("name") or ["clip"])[0])
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > config.MAX_UPLOAD:
                return self._err(400, "empty or too large")
            d = os.path.dirname(config.path("media", "uploads", "x"))
            base, ext = os.path.splitext(name)
            if ext.lower() not in media.VIDEO_EXT | media.STILL_EXT | media.AUDIO_EXT:
                return self._err(400, "not a video, still or audio file")
            path = os.path.join(d, name)
            k = 1
            while os.path.exists(path):
                k += 1
                path = os.path.join(d, f"{base} ({k}){ext}")
            with open(path + ".part", "wb") as f:
                left = n
                while left:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)
            if left:
                os.remove(path + ".part")
                return self._err(400, "upload cut short")
            os.replace(path + ".part", path)
            item = media.register(path, os.path.basename(path))
            return self._send(200, {"ok": True, "media": media.public(item)})
        if a == ["media", "test"]:
            if _gen["state"] == "working":
                return self._send(200, {"ok": True, "generating": _gen})
            _gen.update(state="working", message="making test media")

            def work():
                try:
                    media.make_test_media()
                    _gen.update(state="idle", message="test media ready")
                except Exception as e:
                    _gen.update(state="error", message=str(e))
            threading.Thread(target=work, daemon=True).start()
            return self._send(200, {"ok": True, "generating": _gen})
        if a == ["luts", "upload"]:
            name = os.path.basename((qs.get("name") or [""])[0])
            if not LUT_NAME.match(name):
                return self._err(400, "a LUT name ends in .cube")
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 50 * 1024 * 1024:
                return self._err(400, "empty or too large")
            text = self.rfile.read(n).decode("utf-8", "replace")
            if "LUT_3D_SIZE" not in text:
                return self._err(400, "only 3D .cube LUTs")
            with open(os.path.join(user_luts(), name), "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            return self._send(200, {"ok": True, "name": name})
        if len(a) == 2 and a[0] == "edits" and ID.match(a[1]):
            body = self._json_body(20 * 1024 * 1024)
            body["saved"] = time.time()
            p = config.path("edits", f"{a[1]}.json")
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                json.dump(body, f)
            os.replace(p + ".tmp", p)
            return self._send(200, {"ok": True, "saved": body["saved"]})
        if a == ["render"]:
            return self._send(200, {"ok": True, "job": jobs().submit(self._json_body())})
        if a == ["loudness"]:
            from . import edit, ffmpeg_render
            job = edit.check(self._json_body(), media.get)
            for c in job["clips"]:
                c["item"] = {"kind": "title", "name": "Title"} if c.get("title") else media.get(c["media"])
            return self._send(200, {"ok": True, "loudness": ffmpeg_render.measure(job)})
        if len(a) == 3 and a[0] == "jobs" and a[2] == "cancel":
            return self._send(200, {"ok": jobs().cancel(a[1])})
        if a == ["resolve", "quit"]:
            from . import resolve_render
            return self._send(200, {"ok": resolve_render.session().quit_ours()})
        if len(a) == 2 and a[0] == "selftest" and ID.match(a[1]):
            body = self._json_body(50 * 1024 * 1024)
            p = config.path("selftest", f"{a[1]}.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump(body, f)
            return self._send(200, {"ok": True})
        return self._err(404, "not found")


def _presets():
    from .edit import PRESETS
    return PRESETS


def serve(host=None, port=None):
    host = host or config.HOST
    port = port or config.PORT
    os.makedirs(config.DATA, exist_ok=True)
    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    with open(config.path("connector.pid"), "w") as f:
        f.write(str(os.getpid()))
    print(f"web editor on http://{host}:{port}/ (data in {config.DATA})", flush=True)
    srv.serve_forever()
