"""Render jobs: one at a time, in order, each with a state the browser polls.

States: queued, waiting (the computer is busy: a game, a paused queue, a full GPU, or Resolve is open with the
person's own project), rendering, done, failed, cancelled.
"""

import json
import os
import queue
import threading
import time
import traceback
import uuid

from . import busy, config, edit, ffmpeg_render, media, resolve_render

WAIT_RESOLVE_S = int(os.environ.get("WEB_EDITOR_WAIT_RESOLVE_S", "1800"))


class Jobs:
    def __init__(self):
        self.jobs = {}
        self.q = queue.Queue()
        self.lock = threading.Lock()
        self._load()
        threading.Thread(target=self._worker, daemon=True).start()

    def _load(self):
        d = os.path.dirname(config.path("jobs", "x"))
        for f in sorted(os.listdir(d)):
            if f.endswith(".json"):
                try:
                    with open(os.path.join(d, f), encoding="utf-8") as fh:
                        j = json.load(fh)
                    if j.get("state") in ("queued", "waiting", "rendering"):
                        j["state"], j["message"] = "failed", "the connector restarted during this job"
                    self.jobs[j["id"]] = j
                except (OSError, ValueError):
                    pass

    def _save(self, j):
        path = config.path("jobs", f"{j['id']}.json")
        pub = {k: v for k, v in j.items() if k != "request"}
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(pub, f, indent=1)
        os.replace(path + ".tmp", path)

    def submit(self, req):
        job = edit.check(req, media.get)
        jid = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        j = {"id": jid, "state": "queued", "progress": 0, "message": "queued", "engine_wanted": job["engine"],
             "engine": None, "preset": job["preset"], "name": job["name"], "edit_id": job["edit_id"],
             "created": time.time(), "log": [], "output": None, "request": job}
        with self.lock:
            self.jobs[jid] = j
        self._save(j)
        self.q.put(jid)
        return self.public(j)

    def cancel(self, jid):
        j = self.jobs.get(jid)
        if j and j["state"] in ("queued", "waiting"):
            j["state"], j["message"] = "cancelled", "cancelled"
            self._save(j)
            return True
        return False

    def public(self, j):
        out = {k: v for k, v in j.items() if k not in ("request", "output")}
        out["log"] = j["log"][-40:]
        if j.get("output") and j["state"] == "done":
            out["download_url"] = f"api/jobs/{j['id']}/file"
            out["file_name"] = os.path.basename(j["output"])
            try:
                out["size"] = os.path.getsize(j["output"])
            except OSError:
                pass
        return out

    def list(self):
        return [self.public(j) for j in sorted(self.jobs.values(), key=lambda j: j["created"], reverse=True)][:50]

    # -- the worker --

    def _worker(self):
        while True:
            jid = self.q.get()
            j = self.jobs.get(jid)
            if not j or j["state"] == "cancelled":
                continue
            try:
                self._run(j)
            except Exception as e:
                j["state"], j["message"] = "failed", f"{type(e).__name__}: {e}"
                j["log"].append(traceback.format_exc()[-2000:])
            j["finished"] = time.time()
            self._save(j)

    def _run(self, j):
        job = j["request"]

        def log(msg):
            j["log"].append(time.strftime("%H:%M:%S ") + str(msg))
            self._save(j)

        def progress(pct, msg):
            j["progress"], j["message"] = round(float(pct), 1), msg
            if j["state"] != "rendering":
                j["state"] = "rendering"
            self._save(j)

        # the originals, by media id, for the renderers
        for c in job["clips"]:
            c["item"] = {"kind": "title", "name": "Title"} if c.get("title") else media.get(c["media"])
        def wait(gpus):
            """Wait while the computer is busy; False when cancelled."""
            while True:
                why = busy.reason(gpus)
                if not why:
                    return True
                if j["state"] == "cancelled":
                    return False
                j["state"], j["message"] = "waiting", f"waiting: {why}"
                self._save(j)
                time.sleep(30)

        out_dir = os.path.dirname(config.path("renders", j["id"], "x"))
        lut_dir = os.path.dirname(config.path("luts-baked", "x"))
        lut_paths = {}
        for k, text in job["luts"].items():
            p = os.path.join(lut_dir, f"{k}.cube")
            if not os.path.exists(p):
                with open(p, "w", encoding="utf-8", newline="\n") as f:
                    f.write(text)
            lut_paths[k] = p
        engine = job["engine"]
        if engine == "auto":
            why = busy.reason("watched")
            if why:
                log(f"not using Resolve now ({why}); rendering with ffmpeg")
                engine = "ffmpeg"
        if engine in ("auto", "resolve"):
            if not wait("watched"):
                return
            t_end = time.time() + WAIT_RESOLVE_S
            while True:
                try:
                    j["engine"] = "resolve"
                    j["state"] = "rendering"
                    j["output"] = resolve_render.render(job, out_dir, progress, log,
                                                        output=resolve_render.STILL if job["output"] == "still" else None)
                    j["state"], j["message"], j["progress"] = "done", "rendered in DaVinci Resolve", 100
                    return
                except resolve_render.Deferred as e:
                    log(f"Resolve: {e}")
                    if engine == "auto":
                        log("rendering with ffmpeg instead (the same LUTs)")
                        break
                    if time.time() > t_end or j["state"] == "cancelled":
                        raise RuntimeError(f"Resolve was not available: {e}")
                    j["state"], j["message"] = "waiting", f"waiting: {e}"
                    self._save(j)
                    time.sleep(30)
                except Exception as e:
                    if engine == "auto":
                        log(f"Resolve failed ({type(e).__name__}: {e}); rendering with ffmpeg instead")
                        log(traceback.format_exc()[-1500:])
                        break
                    raise
        if not wait([config.NVENC_GPU]):
            return
        j["engine"] = "ffmpeg"
        j["state"] = "rendering"
        name = job["name"].replace(" ", "_") + (".png" if job["output"] == "still" else ".mp4")
        j["output"] = ffmpeg_render.render(job, lut_paths, os.path.join(out_dir, name), progress)
        j["state"], j["message"], j["progress"] = "done", "rendered with ffmpeg", 100
