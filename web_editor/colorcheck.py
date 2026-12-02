"""The color check: does what the browser shows match what Resolve and ffmpeg render?

    python -m web_editor colorcheck [--base http://127.0.0.1:8972] [--resolve] [--chrome <chrome.exe>]

1. A 3 node test grade (lift/gamma/gain, contrast, curves, saturation, temp/tint) goes on the generated color chart
   (a saved edit, "colorcheck").
2. The browser renders it (headless Chrome through tools/selftest.mjs, the real editor page and WebGL code) and sends
   back its pixels and the .cube it baked from the grade.
3. The same edit renders through the connector as a 16-bit still: with ffmpeg, and with --resolve also in Resolve.
4. The exact grade math (grade.js under node, no LUT) is the reference. Each chart patch is averaged and compared:
   CIEDE2000 between browser and math, ffmpeg and browser, Resolve and browser.
It runs twice: on the chart as a PNG still (the grade math alone) and on the chart as a Rec. 709 H.264 clip (video
decoding too: the browser plays the proxy, the renderers read the original). Reports go to
<data>/colorcheck/<still|video>/report.json and are printed.
"""

import base64
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import zlib

from . import config, media

HERE = os.path.dirname(os.path.abspath(__file__))

TEST_GRADE = {"bypass": False, "nodes": [
    {"label": "Balance", "enabled": True, "lift": [0.03, 0, -0.02, -0.02], "gamma": [0.02, 0, -0.02, 0.05],
     "gain": [1.06, 1.0, 0.94, 1.04], "offset": [0, 0, 0.005, 0], "contrast": 1.12, "pivot": 0.435, "sat": 50,
     "temp": 0, "tint": 0, "curves": {"y": [[0, 0], [1, 1]], "r": [[0, 0], [1, 1]], "g": [[0, 0], [1, 1]],
                                      "b": [[0, 0], [1, 1]]}, "lut": None},
    {"label": "Curve", "enabled": True, "lift": [0, 0, 0, 0], "gamma": [0, 0, 0, 0], "gain": [1, 1, 1, 1],
     "offset": [0, 0, 0, 0], "contrast": 1, "pivot": 0.435, "sat": 50, "temp": 0, "tint": 0,
     "curves": {"y": [[0, 0.02], [0.25, 0.2], [0.75, 0.8], [1, 0.98]], "r": [[0, 0], [0.5, 0.53], [1, 1]],
                "g": [[0, 0], [1, 1]], "b": [[0, 0], [1, 1]]}, "lut": None},
    {"label": "Look", "enabled": True, "lift": [0, 0, 0, 0], "gamma": [0, 0, 0, 0], "gain": [1, 1, 1, 1],
     "offset": [0, 0, 0, 0], "contrast": 1, "pivot": 0.435, "sat": 60, "temp": 250, "tint": -5,
     "curves": {"y": [[0, 0], [1, 1]], "r": [[0, 0], [1, 1]], "g": [[0, 0], [1, 1]], "b": [[0, 0], [1, 1]]},
     "lut": None},
]}


# ---- images ----

def read_png(path):
    """(width, height, channels, maxval, flat list of samples) of a non-interlaced 8 or 16-bit RGB(A) PNG."""
    with open(path, "rb") as f:
        data = f.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat = 8, b""
    while pos < len(data):
        n, t = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if t == b"IHDR":
            w, h, depth, ctype, _, _, inter = struct.unpack(">IIBBBBB", body)
        elif t == b"IDAT":
            idat += body
        pos += 12 + n
    assert inter == 0 and ctype in (2, 6) and depth in (8, 16), f"unsupported PNG {ctype}/{depth}/{inter}"
    ch = 3 if ctype == 2 else 4
    bpp = ch * depth // 8
    stride = w * bpp
    raw = zlib.decompress(idat)
    out = bytearray(h * stride)
    prev = bytearray(stride)
    for y in range(h):
        ft = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ft == 1:
                line[i] = (line[i] + a) & 255
            elif ft == 2:
                line[i] = (line[i] + b) & 255
            elif ft == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif ft == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        out[y * stride:(y + 1) * stride] = line
        prev = line
    if depth == 16:
        vals = struct.unpack(f">{len(out) // 2}H", bytes(out))
        return w, h, ch, 65535, vals
    return w, h, ch, 255, out


def to_png16(src, dst):
    r = media.run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-frames:v", "1",
                   "-pix_fmt", "rgb48be", dst], timeout=120)
    if r.returncode != 0:
        raise RuntimeError(r.stderr[-300:])
    return dst


def patch_means(img, patches, shrink=0.3):
    w, h, ch, mx, px = img
    out = []
    for (x0, y0, x1, y1, _) in patches:
        dx, dy = int((x1 - x0) * shrink), int((y1 - y0) * shrink)
        s = [0.0, 0.0, 0.0]
        n = 0
        for y in range(y0 + dy, y1 - dy, 2):
            row = y * w * ch
            for x in range(x0 + dx, x1 - dx, 2):
                i = row + x * ch
                s[0] += px[i]; s[1] += px[i + 1]; s[2] += px[i + 2]
                n += 1
        out.append([v / n / mx for v in s])
    return out


# ---- CIEDE2000 ----

def _lin(c):
    c = min(1.0, max(0.0, c))
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def lab(rgb):
    r, g, b = (_lin(c) for c in rgb)
    X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    Y = (0.2126 * r + 0.7152 * g + 0.0722 * b)
    Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883

    def f(t):
        return t ** (1 / 3) if t > 216 / 24389 else (24389 / 27 * t + 16) / 116
    fx, fy, fz = f(X), f(Y), f(Z)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def de2000(c1, c2):
    """CIEDE2000 between two sRGB colors (0..1)."""
    return de2000_lab(lab(c1), lab(c2))


def de2000_lab(lab1, lab2):
    L1, a1, b1 = lab1
    L2, a2, b2 = lab2
    C1, C2 = math.hypot(a1, b1), math.hypot(a2, b2)
    Cb = (C1 + C2) / 2
    G = 0.5 * (1 - math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)))
    a1p, a2p = (1 + G) * a1, (1 + G) * a2
    C1p, C2p = math.hypot(a1p, b1), math.hypot(a2p, b2)
    h1p = math.degrees(math.atan2(b1, a1p)) % 360
    h2p = math.degrees(math.atan2(b2, a2p)) % 360
    dLp, dCp = L2 - L1, C2p - C1p
    dhp = 0 if C1p * C2p == 0 else (h2p - h1p if abs(h2p - h1p) <= 180 else h2p - h1p - 360 if h2p > h1p
                                     else h2p - h1p + 360)
    dHp = 2 * math.sqrt(C1p * C2p) * math.sin(math.radians(dhp / 2))
    Lbp, Cbp = (L1 + L2) / 2, (C1p + C2p) / 2
    if C1p * C2p == 0:
        hbp = h1p + h2p
    elif abs(h1p - h2p) <= 180:
        hbp = (h1p + h2p) / 2
    else:
        hbp = (h1p + h2p + 360) / 2 if h1p + h2p < 360 else (h1p + h2p - 360) / 2
    T = (1 - 0.17 * math.cos(math.radians(hbp - 30)) + 0.24 * math.cos(math.radians(2 * hbp))
         + 0.32 * math.cos(math.radians(3 * hbp + 6)) - 0.20 * math.cos(math.radians(4 * hbp - 63)))
    dth = 30 * math.exp(-(((hbp - 275) / 25) ** 2))
    Rc = 2 * math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7))
    Sl = 1 + 0.015 * (Lbp - 50) ** 2 / math.sqrt(20 + (Lbp - 50) ** 2)
    Sc, Sh = 1 + 0.045 * Cbp, 1 + 0.015 * Cbp * T
    Rt = -math.sin(math.radians(2 * dth)) * Rc
    return math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh))


def compare(a, b):
    d = [de2000(x, y) for x, y in zip(a, b)]
    d_sorted = sorted(d)
    return {"mean": round(sum(d) / len(d), 3), "max": round(max(d), 3),
            "p95": round(d_sorted[int(0.95 * (len(d) - 1))], 3),
            "max_code_value_diff_8bit": round(max(abs(p - q) for x, y in zip(a, b) for p, q in zip(x, y)) * 255, 2)}


def chart_video(log=print):
    """The chart as a 2 second Rec. 709 H.264 clip (limited range, 4:2:0), registered in the pool."""
    still = os.path.join(config.DATA, "media", "generated", "color-chart-1080p.png")
    if not os.path.exists(still):
        media.make_test_media(log)
    out = os.path.join(config.DATA, "media", "generated", "color-chart-1080p-709.mp4")
    if not os.path.exists(out):
        r = media.run([config.FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-loop", "1", "-framerate", "30",
                       "-t", "2", "-i", still, "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                       "-c:v", "libx264", "-crf", "6", "-color_primaries", "bt709", "-color_trc", "bt709",
                       "-colorspace", "bt709", "-color_range", "tv", out], timeout=300)
        if r.returncode != 0:
            raise RuntimeError(r.stderr[-300:])
    return media.register(out, "Color chart 1080p video")


# ---- talking to the connector ----

def call(base, path, body=None):
    req = urllib.request.Request(base.rstrip("/") + "/" + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"X-Web-Editor": "1", "Content-Type": "application/json"},
                                 method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())


def render_still(base, chart_id, cube, engine, log, tag="still"):
    lut = __import__("hashlib").sha1(cube.encode()).hexdigest()[:16]
    req = {"edit_id": "colorcheck", "name": f"colorcheck {tag} {engine}", "preset": "youtube-1080p", "engine": engine,
           "timeline": {"fps": 30, "fit": "fit"}, "output": "still", "luts": {lut: cube},
           "clips": [{"media": chart_id, "track": 1, "start": 0, "in": 0, "dur": 30, "lut": lut, "nodes": []}]}
    job = call(base, "api/render", req)["job"]
    log(f"{engine}: job {job['id']}")
    while True:
        time.sleep(3)
        j = call(base, f"api/jobs/{job['id']}")["job"]
        if j["state"] in ("done", "failed", "cancelled"):
            break
    if j["state"] != "done":
        raise RuntimeError(f"{engine} render {j['state']}: {j['message']} {j.get('log', [])[-3:]}")
    return os.path.join(config.DATA, "renders", j["id"], j["file_name"]), j


def run(base="http://127.0.0.1:8972", with_resolve=False, chrome=None, log=print, source="still"):
    """source: "still" (the chart PNG: the grade math alone) or "video" (the chart as H.264: also video decoding,
    the browser playing the proxy and the renderers reading the original)."""
    out_dir = os.path.dirname(config.path("colorcheck", source, "x"))
    if source == "video":
        chart = chart_video(log)
    else:
        chart = next((m for m in media.load().values() if m["name"] == "Color chart 1080p" and m.get("state") == "ready"), None)
        if not chart:
            media.make_test_media(log)
            chart = next(m for m in media.load().values() if m["name"] == "Color chart 1080p")
    patches = media.chart_layout(1920, 1080)
    # the edit the browser opens
    edit = {"version": 1, "editId": "colorcheck", "name": "Color check", "timeline": {"width": 1920, "height": 1080,
            "fps": 30, "fit": "fit"}, "clips": [{"id": "chart", "media": chart["id"], "track": 1, "start": 0, "in": 0,
            "dur": 30, "transform": {}, "grade": TEST_GRADE}]}
    call(base, "api/edits/colorcheck", edit)
    st = os.path.join(config.DATA, "selftest", "colorcheck.json")
    if os.path.exists(st):
        os.remove(st)
    node = shutil.which("node") or "node"
    tool = os.path.join(HERE, "tools", "selftest.mjs")
    env = dict(os.environ)
    if chrome:
        env["CHROME_PATH"] = chrome
    r = subprocess.run([node, tool, base.rstrip("/") + "/?selftest=colorcheck"], capture_output=True, text=True,
                       timeout=180, env=env, cwd=os.environ.get("WEB_EDITOR_NODE_MODULES_DIR") or None)
    log(r.stdout.strip()[-400:] + r.stderr.strip()[-400:])
    if not os.path.exists(st):
        raise RuntimeError("the browser did not send its pixels")
    with open(st, encoding="utf-8") as f:
        b = json.load(f)
    rgb = base64.b64decode(b["rgb"])
    browser_img = (b["w"], b["h"], 3, 255, rgb)
    cube = b["cube"]
    with open(os.path.join(out_dir, "browser.cube"), "w", encoding="utf-8", newline="\n") as f:
        f.write(cube)
    # the exact math for the chart's patch colors: the PNG's values, or for the video what ffmpeg decodes from it
    src = [[c / 255 for c in p[4]] for p in patches]
    if source == "still":
        chart_img = read_png(media.proxy_path(chart["id"], "still"))
    else:
        chart_img = read_png(to_png16(chart["path"], os.path.join(out_dir, "source-decoded.png")))
    decoded = patch_means(chart_img, patches)
    r = subprocess.run([node, os.path.join(HERE, "tools", "grade_eval.mjs")], input=json.dumps({"grade": TEST_GRADE,
                       "colors": decoded, "cube": cube}), capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise RuntimeError(r.stderr[-400:])
    ev = json.loads(r.stdout)
    math_out, lut_out = ev["math"], ev["lut"]
    res = {"source": source, "renderer": b.get("renderer"), "patches": len(patches),
           "at": time.strftime("%Y-%m-%d %H:%M:%S")}
    browser = patch_means(browser_img, patches)
    res["source_vs_chart_values"] = compare(decoded, src)
    res["browser_vs_exact_math"] = compare(browser, math_out)
    res["lut33_vs_exact_math"] = compare(lut_out, math_out)
    res["browser_vs_lut33"] = compare(browser, lut_out)
    fpath, _ = render_still(base, chart["id"], cube, "ffmpeg", log, source)
    ff = patch_means(read_png(to_png16(fpath, os.path.join(out_dir, "ffmpeg.png"))), patches)
    res["ffmpeg_vs_browser"] = compare(ff, browser)
    res["ffmpeg_vs_exact_math"] = compare(ff, math_out)
    if with_resolve:
        try:
            rpath, job = render_still(base, chart["id"], cube, "resolve", log, source)
            rs = patch_means(read_png(to_png16(rpath, os.path.join(out_dir, "resolve.png"))), patches)
            res["resolve_vs_browser"] = compare(rs, browser)
            res["resolve_vs_exact_math"] = compare(rs, math_out)
            res["resolve_log"] = job.get("log", [])[-12:]
            res["resolve_patches"] = [[round(v * 255, 2) for v in p] for p in rs]
        except Exception as e:
            res["resolve_error"] = str(e)
    res["browser_patches"] = [[round(v * 255, 2) for v in p] for p in browser]
    res["math_patches"] = [[round(v * 255, 2) for v in p] for p in math_out]
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(res, f, indent=1)
    return res


def main(argv):
    base, with_resolve, chrome = "http://127.0.0.1:8972", False, None
    it = iter(argv)
    for a in it:
        if a == "--base":
            base = next(it)
        elif a == "--resolve":
            with_resolve = True
        elif a == "--chrome":
            chrome = next(it)
    for source in ("still", "video"):
        res = run(base, with_resolve, chrome, source=source)
        print(json.dumps({k: v for k, v in res.items() if not k.endswith("_patches")}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
