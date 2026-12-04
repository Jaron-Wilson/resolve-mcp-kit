"""Transitions, titles, Fusion lite comps and the audio mix as ffmpeg filter graph pieces.

The browser (static/js/editops.js, fusion.js, audio.js) computes the same things for the viewer and the speakers;
the functions here are the render side, kept apart from ffmpeg_render.py so they can be tested on their own.

Transitions sit on a clip's head (``tIn``) or, when no clip follows, its tail (``tOut``):
  - with a clip ending exactly where this one starts on the same track, a two sided transition centered on the cut
    when both clips have handles (source frames beyond the edit); with handles on one side only it moves to that side,
    as Resolve does; with no handles there is nothing to blend and it is skipped (reported in the plan's notes);
  - with no neighbour, a one sided transition: cross dissolve and wipe fade or wipe the clip in from what is below
    it (lower tracks or black), dip to color fades in from the color. On a tail they go the other way.
Dip to color needs no handles: the color rises over the outgoing clip to the cut and falls over the incoming one.
"""

import math
import os
import shutil
import subprocess

TRANSITION_KINDS = ("dissolve", "dip", "wipe")
WIPE_DIRS = ("left", "right", "up", "down")
FONTS = ("sans", "serif", "mono")
NODE_TYPES = ("MediaIn", "MediaOut", "Background", "TextPlus", "Transform", "Merge", "Blur", "ColorCorrector",
              "Rectangle")
NODE_INPUTS = {"MediaIn": (), "Background": (), "TextPlus": (), "Rectangle": (), "MediaOut": ("in",),
               "Transform": ("in",), "Blur": ("in", "mask"), "ColorCorrector": ("in", "mask"),
               "Merge": ("bg", "fg", "mask")}
# parameter: (default, low, high); strings and booleans are listed apart
NODE_PARAMS = {
    "Background": {"alpha": (1.0, 0, 1)},
    "TextPlus": {"size": (96.0, 4, 2000), "x": (0.5, -2, 3), "y": (0.5, -2, 3), "opacity": (1.0, 0, 1)},
    "Transform": {"x": (0.5, -2, 3), "y": (0.5, -2, 3), "size": (1.0, 0.01, 20), "angle": (0.0, -3600, 3600),
                  "opacity": (1.0, 0, 1)},
    "Merge": {"blend": (1.0, 0, 1)},
    "Blur": {"size": (8.0, 0, 500)},
    "ColorCorrector": {"gain": (1.0, 0, 4), "lift": (0.0, -1, 1), "gamma": (1.0, 0.1, 4), "saturation": (1.0, 0, 4)},
    "Rectangle": {"x": (0.5, -2, 3), "y": (0.5, -2, 3), "width": (0.5, 0, 4), "height": (0.5, 0, 4),
                  "soft": (0.0, 0, 500)},
}
NODE_STR = {"Background": {"color": "#000000"}, "TextPlus": {"text": "Title", "font": "sans", "color": "#ffffff"}}
NODE_BOOL = {"TextPlus": {"bold": True}, "Rectangle": {"invert": False}}
KEYABLE = {"TextPlus": ("x", "y", "opacity"), "Transform": ("x", "y", "opacity")}

# the channel strip: a 3 band EQ (low shelf, peak, high shelf) and a fixed compressor, the same in the browser
EQ_BANDS = {"low": ("lowshelf", 100), "mid": ("equalizer", 1000), "high": ("highshelf", 8000)}
COMP = {"threshold_db": -24.0, "ratio": 4.0, "attack_ms": 5.0, "release_ms": 100.0, "knee_db": 6.0}


def db(x):
    return 10 ** (x / 20.0)


def hex_rgb(c):
    c = c.lstrip("#")
    return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))


def ff_color(c, alpha=1.0):
    return f"0x{c.lstrip('#').lower()}@{max(0.0, min(1.0, alpha)):.4f}"


def ff_path(p):
    """A path inside a filter graph: forward slashes, the drive colon and quotes escaped."""
    p = os.path.abspath(p).replace("\\", "/")
    return p.replace(":", "\\:").replace("'", "\\'")


def num(x):
    """A short decimal for a filter graph."""
    s = f"{x:.6f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


# ---- fonts (the browser asks the same family names; on Linux fontconfig resolves both the same way) ----

WIN_FONTS = {("sans", False): "arial.ttf", ("sans", True): "arialbd.ttf", ("serif", False): "times.ttf",
             ("serif", True): "timesbd.ttf", ("mono", False): "consola.ttf", ("mono", True): "consolab.ttf"}
FAMILY = {"sans": "Arial", "serif": "Times New Roman", "mono": "Consolas"}
FALLBACK = {"sans": "DejaVu Sans", "serif": "DejaVu Serif", "mono": "DejaVu Sans Mono"}


def font_file(font, bold):
    font = font if font in FONTS else "sans"
    if os.name == "nt":
        p = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", WIN_FONTS[(font, bool(bold))])
        if os.path.exists(p):
            return p
    if shutil.which("fc-match"):
        for fam in (FAMILY[font], FALLBACK[font]):
            try:
                out = subprocess.run(["fc-match", "-f", "%{file}", f"{fam}:{'bold' if bold else 'regular'}"],
                                     capture_output=True, text=True, timeout=10).stdout.strip()
            except (OSError, subprocess.SubprocessError):
                out = ""
            if out and os.path.exists(out):
                return out
    return None


# ---- transitions ----

def media_frames(item, fps):
    if not item or item.get("kind") in ("still", "title"):
        return math.inf
    return int(math.floor((item.get("duration") or 0) * fps + 1e-6))


def plan(clips, fps):
    """The video layers of an edit: each clip with the frames it gains for transitions, its alpha ramps and wipes,
    and dip to color layers. Frames are timeline frames. Returns (layers, notes)."""
    ext = {id(c): [0, 0] for c in clips}
    fx = {id(c): {"fades": [], "wipes": []} for c in clips}
    dips, notes = [], []
    tracks = {}
    for c in clips:
        tracks.setdefault(c["track"], []).append(c)
    for row in tracks.values():
        row.sort(key=lambda c: c["start"])
        ends = {}
        for c in row:
            ends.setdefault(c["start"] + c["dur"], c)
        starts = {c["start"] for c in row}
        for B in row:
            t = B.get("tIn")
            if not t:
                continue
            d = max(1, int(t["dur"]))
            A = ends.get(B["start"])
            if A is B:
                A = None
            c0 = B["start"]
            if A is None:
                w = min(d, B["dur"])
                if t["kind"] == "dip":
                    dips.append({"track": B["track"], "start": c0, "dur": w, "color": t["color"],
                                 "fades": [("out", c0, w)]})
                elif t["kind"] == "wipe":
                    fx[id(B)]["wipes"].append((c0, w, t["dir"], False))
                else:
                    fx[id(B)]["fades"].append(("in", c0, w))
                continue
            if t["kind"] == "dip":
                h1 = min(d // 2, A["dur"])
                h2 = min(d - d // 2, B["dur"])
                if h1 + h2 > 0:
                    fades = ([("in", c0 - h1, h1)] if h1 else []) + ([("out", c0, h2)] if h2 else [])
                    dips.append({"track": B["track"], "start": c0 - h1, "dur": h1 + h2, "color": t["color"],
                                 "fades": fades})
                continue
            head_b = B["in"] if (B.get("item") or {}).get("kind") not in ("still", "title") and not B.get("title") \
                else math.inf
            tail_a = (math.inf if A.get("title") else media_frames(A.get("item"), fps)) - (A["in"] + A["dur"])
            head_b = min(head_b, A["dur"] - ext[id(A)][0] - 1 if A["dur"] > 1 else 0)
            tail_a = max(0, min(tail_a, B["dur"] - 1))
            p = min(head_b, (d + 1) // 2)
            q = min(tail_a, d - p)
            if p + q < d:
                p = min(head_b, d - q)
            p, q = int(max(0, p)), int(max(0, q))
            if p + q < 1:
                notes.append(f"a {t['kind']} at frame {c0} has no handles on either clip and is left out")
                continue
            if p + q < d:
                notes.append(f"a {t['kind']} at frame {c0} is {p + q} frames, not {d} (handles)")
            ext[id(B)][0] += p
            ext[id(A)][1] = max(ext[id(A)][1], q)
            if t["kind"] == "wipe":
                fx[id(B)]["wipes"].append((c0 - p, p + q, t["dir"], False))
            else:
                fx[id(B)]["fades"].append(("in", c0 - p, p + q))
        for A in row:
            t = A.get("tOut")
            e = A["start"] + A["dur"]
            if not t or e in starts:
                continue
            w = min(max(1, int(t["dur"])), A["dur"])
            if t["kind"] == "dip":
                dips.append({"track": A["track"], "start": e - w, "dur": w, "color": t["color"],
                             "fades": [("in", e - w, w)]})
            elif t["kind"] == "wipe":
                fx[id(A)]["wipes"].append((e - w, w, t["dir"], True))
            else:
                fx[id(A)]["fades"].append(("out", e - w, w))
    layers = []
    for c in clips:
        p, q = ext[id(c)]
        f = fx[id(c)]
        fades = list(f["fades"])
        title = c.get("title")
        if title:
            if title.get("fadeIn"):
                fades.append(("in", c["start"], min(c["dur"], int(title["fadeIn"]))))
            if title.get("fadeOut"):
                n = min(c["dur"], int(title["fadeOut"]))
                fades.append(("out", c["start"] + c["dur"] - n, n))
        layers.append({"kind": "clip", "clip": c, "track": c["track"], "start": c["start"] - p, "in": c["in"] - p,
                       "dur": c["dur"] + p + q, "fades": fades, "wipes": f["wipes"], "head": p})
    for d in dips:
        layers.append({"kind": "dip", "clip": None, "head": 0, "in": 0, "wipes": [], **d})
    layers.sort(key=lambda L: (L["track"], 1 if L["kind"] == "dip" else 0, L["start"]))
    return layers, notes


def cut(layers, rng):
    """The layers cut to the render range, times relative to its first frame."""
    a, b = rng
    out = []
    for L in layers:
        s, e = L["start"], L["start"] + L["dur"]
        if e <= a or s >= b:
            continue
        k = max(0, a - s)
        n = dict(L)
        n["start"] = max(s, a) - a
        n["in"] = L["in"] + k
        n["dur"] = min(e, b) - max(s, a)
        n["head"] = L["head"] - k          # clip frame 0 is this many frames after the layer's first frame
        n["fades"] = [(kind, st - a, d) for kind, st, d in L["fades"]]
        n["wipes"] = [(st - a, d, dr, rev) for st, d, dr, rev in L["wipes"]]
        out.append(n)
    return out


def windows(layers):
    """Timeline frame windows where a transition, a title or a Fusion comp changes the picture (the Resolve side
    pre-renders these with ffmpeg). Merged, sorted."""
    w = []
    for L in layers:
        if L["kind"] == "dip":
            w.append([L["start"], L["start"] + L["dur"]])
            continue
        c = L["clip"]
        if c.get("title") or has_comp(c.get("fusion")):
            w.append([L["start"], L["start"] + L["dur"]])
            continue
        for _, st, d in L["fades"]:
            w.append([st, st + d])
        for st, d, _, _ in L["wipes"]:
            w.append([st, st + d])
    w.sort()
    out = []
    for a, b in w:
        if b <= a:
            continue
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def fade_filters(fades, fps):
    out = []
    for kind, st, d in fades:
        if d > 0:
            out.append(f"fade=t={kind}:st={num(st / fps)}:d={num(d / fps)}:alpha=1")
    return out


def wipe_filters(wipes, fps):
    """A wipe reveals the layer from one side (local to the layer's own frame, as the browser draws it)."""
    out = []
    for st, d, dr, rev in wipes:
        if d <= 0:
            continue
        s0, s1 = st / fps, (st + d) / fps
        p = f"clip((T-{num(s0)})/{num(s1 - s0)},0,1)"
        if rev:
            p = f"(1-{p})"
        cond = {"left": f"lt(X,W*{p})", "right": f"gt(X,W*(1-{p}))", "up": f"gt(Y,H*(1-{p}))",
                "down": f"lt(Y,H*{p})"}[dr]
        out.append(f"geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if({cond},alpha(X,Y),0)'"
                   f":enable='between(t,{num(s0)},{num(s1)})'")
        # after the wipe, an outgoing wipe leaves nothing
        if rev:
            out.append(f"geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='0':enable='gte(t,{num(s1)})'")
    return out


# ---- titles ----

def drawtext(t, W, H, textfile, font_path, x="0.5", y="0.5", alpha=None):
    """drawtext options for a title or a Text+ node (centered on x, y as fractions of the frame)."""
    opts = [f"textfile='{ff_path(textfile)}'", "expansion=none", f"fontsize={num(t['size'])}",
            f"fontcolor={ff_color(t['color'])}"]
    if font_path:
        opts.insert(0, f"fontfile='{ff_path(font_path)}'")
    if "\n" in t["text"]:
        opts.append("text_align=C")
    opts.append(f"x='({x})*{W}-text_w/2'")
    opts.append(f"y='({y})*{H}-text_h/2'")
    if t.get("bg"):
        pad = max(1, round(t["size"] * 0.3))
        opts += ["box=1", f"boxcolor={ff_color(t['bg'], t.get('bgOpacity', 1.0))}", f"boxborderw={pad}"]
    if alpha is not None:
        opts.append(f"alpha='{alpha}'")
    return "drawtext=" + ":".join(opts)


def title_source(c, W, H, fps, dur_s, textfile, font_path):
    t = c["title"]
    return (f"color=c=black@0:s={W}x{H}:r={num(fps)}:d={num(dur_s)},format=rgba,"
            + drawtext(t, W, H, textfile, font_path, num(t["x"]), num(t["y"])))


# ---- Fusion lite ----

def has_comp(comp):
    """True when the comp does more than MediaIn -> MediaOut."""
    if not comp or not comp.get("nodes"):
        return False
    nodes = {n["id"]: n for n in comp["nodes"]}
    out = next((n for n in comp["nodes"] if n["type"] == "MediaOut"), None)
    if not out:
        return False
    src = nodes.get(out["inputs"].get("in"))
    return not (src and src["type"] == "MediaIn")


def kf_expr(keys, default, fps, off_s=0.0, var="t"):
    """A piecewise linear ffmpeg expression of t (seconds since the layer starts; geq calls it T) for keyframes at
    clip frames. off_s: clip time at t = 0."""
    if not keys:
        return num(default)
    ks = sorted(keys, key=lambda k: k[0])
    if len(ks) == 1:
        return num(ks[0][1])
    T = f"({var}+{num(off_s)})" if off_s else var
    expr = num(ks[-1][1])
    for (f0, v0), (f1, v1) in reversed(list(zip(ks, ks[1:]))):
        t0, t1 = f0 / fps, f1 / fps
        seg = num(v0) if t1 <= t0 else f"{num(v0)}+({num(v1 - v0)})*({T}-{num(t0)})/{num(t1 - t0)}"
        expr = f"if(lt({T},{num(t1)}),{seg},{expr})"
    return f"if(lt({T},{num(ks[0][0] / fps)}),{num(ks[0][1])},{expr})"


def kf_at(keys, default, frame):
    """The same value at one clip frame (what the browser shows)."""
    if not keys:
        return default
    ks = sorted(keys, key=lambda k: k[0])
    if frame <= ks[0][0]:
        return ks[0][1]
    for (f0, v0), (f1, v1) in zip(ks, ks[1:]):
        if frame < f1:
            return v0 + (v1 - v0) * (frame - f0) / (f1 - f0) if f1 > f0 else v0
    return ks[-1][1]


def comp_order(comp):
    """Nodes from MediaOut back to its sources, sources first; raises ValueError on a loop."""
    nodes = {n["id"]: n for n in comp["nodes"]}
    out = next((n for n in comp["nodes"] if n["type"] == "MediaOut"), None)
    if not out:
        raise ValueError("the Fusion comp has no MediaOut")
    order, state = [], {}

    def visit(nid):
        if state.get(nid) == 1:
            raise ValueError("the Fusion comp has a loop")
        if state.get(nid) == 2:
            return
        state[nid] = 1
        for port in NODE_INPUTS[nodes[nid]["type"]]:
            src = nodes[nid]["inputs"].get(port)
            if src in nodes:
                visit(src)
        state[nid] = 2
        order.append(nid)
    visit(out["id"])
    return order, nodes


def fusion_graph(comp, src, W, H, fps, dur_s, tag, textfile_for, font_for, off_s=0.0):
    """Filters that turn the MediaIn stream `src` (rgba, W x H, t = 0 at the layer's first frame) into the comp's
    MediaOut. off_s is the clip time at t = 0 (keyframes are in clip frames). Returns (filters, output label)."""
    order, nodes = comp_order(comp)
    users = {}
    for nid in order:
        for port in NODE_INPUTS[nodes[nid]["type"]]:
            s = nodes[nid]["inputs"].get(port)
            if s in nodes:
                users[s] = users.get(s, 0) + 1
    f = []
    outs = {}          # node id -> list of labels still to hand out (one per user)
    blank = f"color=c=black@0:s={W}x{H}:r={num(fps)}:d={num(dur_s)},format=rgba"
    k = [0]

    def lab(x):
        k[0] += 1
        return f"{tag}{x}{k[0]}"

    def take(nid):
        if nid not in nodes or not outs.get(nid):
            l = lab("z")
            f.append(f"{blank}[{l}]")
            return l
        return outs[nid].pop()

    def publish(nid, label):
        n = users.get(nid, 0)
        if n <= 1:
            outs[nid] = [label]
            return
        ls = [lab("s") for _ in range(n)]
        f.append(f"[{label}]split={n}" + "".join(f"[{x}]" for x in ls))
        outs[nid] = ls

    def masked(base, done, mask_id):
        """`done` where the mask is white, `base` elsewhere (maskedmerge per plane, alpha too)."""
        if mask_id not in nodes:
            return done
        m = take(mask_id)
        l = lab("m")
        b2, d2, m2 = lab("p"), lab("p"), lab("p")
        f.append(f"[{base}]format=gbrap[{b2}]")
        f.append(f"[{done}]format=gbrap[{d2}]")
        f.append(f"[{m}]format=gbrap[{m2}]")
        f.append(f"[{b2}][{d2}][{m2}]maskedmerge,format=rgba[{l}]")
        return l

    for nid in order:
        n = nodes[nid]
        P, K, typ = n["params"], n.get("keys") or {}, n["type"]
        val = lambda p: kf_expr(K.get(p), P[p], fps, off_s)
        if typ == "MediaIn":
            publish(nid, src)
        elif typ == "MediaOut":
            outs[nid] = [take(n["inputs"].get("in"))]
        elif typ == "Background":
            l = lab("bg")
            f.append(f"color=c={ff_color(P['color'], P['alpha'])}:s={W}x{H}:r={num(fps)}:d={num(dur_s)},format=rgba[{l}]")
            publish(nid, l)
        elif typ == "TextPlus":
            l = lab("tx")
            t = {"text": P["text"], "size": P["size"], "color": P["color"]}
            f.append(f"{blank}," + drawtext(t, W, H, textfile_for(nid, P["text"]), font_for(P["font"], P["bold"]),
                                            val("x"), val("y"), alpha=val("opacity")) + f"[{l}]")
            publish(nid, l)
        elif typ == "Rectangle":
            l = lab("rc")
            rw, rh = max(2, round(P["width"] * W)), max(2, round(P["height"] * H))
            x, y = round(P["x"] * W - rw / 2), round(P["y"] * H - rh / 2)
            ch = [f"color=c=black:s={W}x{H}:r={num(fps)}:d={num(dur_s)},format=gbrap[{l}a]",
                  f"color=c=white:s={rw}x{rh}:r={num(fps)}:d={num(dur_s)},format=gbrap[{l}b]",
                  f"[{l}a][{l}b]overlay=x={x}:y={y}:format=gbrp,format=gbrap"
                  + (f",gblur=sigma={num(P['soft'])}" if P["soft"] > 0 else "")
                  + (",negate" if P["invert"] else "") + f",format=rgba[{l}]"]
            f.extend(ch)
            publish(nid, l)
        elif typ == "Transform":
            i = take(n["inputs"].get("in"))
            l = lab("tf")
            sz, ang = P["size"], P["angle"]
            sw, sh = max(2, round(W * sz / 2) * 2), max(2, round(H * sz / 2) * 2)
            ch = f"[{i}]scale={sw}:{sh}:flags=bicubic,format=rgba"
            ow, oh = sw, sh
            if ang % 360:
                a = math.radians(ang)
                ow = int(math.ceil(abs(sw * math.cos(a)) + abs(sh * math.sin(a)))) // 2 * 2 + 2
                oh = int(math.ceil(abs(sw * math.sin(a)) + abs(sh * math.cos(a)))) // 2 * 2 + 2
                ch += f",rotate=a={num(-a)}:ow={ow}:oh={oh}:c=none"
            if K.get("opacity"):
                ch += f",geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip({kf_expr(K['opacity'], P['opacity'], fps, off_s, 'T')},0,1)'"
            elif P["opacity"] < 1:
                ch += f",colorchannelmixer=aa={num(P['opacity'])}"
            f.append(ch + f"[{l}f]")
            f.append(f"{blank}[{l}b]")
            f.append(f"[{l}b][{l}f]overlay=x='({val('x')})*{W}-{ow}/2':y='({val('y')})*{H}-{oh}/2'"
                     f":format=auto:eval=frame,format=rgba[{l}]")
            publish(nid, l)
        elif typ == "Merge":
            bg = take(n["inputs"].get("bg"))
            fg = take(n["inputs"].get("fg"))
            l = lab("mg")
            if P["blend"] < 1:
                f.append(f"[{fg}]colorchannelmixer=aa={num(P['blend'])}[{l}f]")
                fg = f"{l}f"
            if n["inputs"].get("mask") in nodes:
                z = lab("z")
                f.append(f"{blank}[{z}]")
                fg = masked(z, fg, n["inputs"]["mask"])
            f.append(f"[{bg}][{fg}]overlay=format=auto:eof_action=pass,format=rgba[{l}]")
            publish(nid, l)
        elif typ in ("Blur", "ColorCorrector"):
            i = take(n["inputs"].get("in"))
            has_mask = n["inputs"].get("mask") in nodes
            base = i
            if has_mask:
                b1, b2 = lab("s"), lab("s")
                f.append(f"[{i}]split=2[{b1}][{b2}]")
                base, i = b1, b2
            l = lab("fx")
            if typ == "Blur":
                ch = f"[{i}]format=gbrap" + (f",gblur=sigma={num(P['size'])}" if P["size"] > 0 else "") + ",format=rgba"
            else:
                g, lf, gm, s = P["gain"], P["lift"], P["gamma"], P["saturation"]
                e = f"255*pow(clip((val/255)*{num(g)}+{num(lf)}*(1-val/255),0,1),{num(1 / gm)})"
                ch = f"[{i}]format=rgba,lutrgb=r='{e}':g='{e}':b='{e}'"
                if abs(s - 1) > 1e-6:
                    lr, lg, lb = 0.2126, 0.7152, 0.0722
                    m = lambda a, b: num((1 - s) * b + (s if a else 0))
                    ch += (f",colorchannelmixer=rr={m(1, lr)}:rg={m(0, lg)}:rb={m(0, lb)}"
                           f":gr={m(0, lr)}:gg={m(1, lg)}:gb={m(0, lb)}:br={m(0, lr)}:bg={m(0, lg)}:bb={m(1, lb)}")
            f.append(ch + f"[{l}]")
            if has_mask:
                l = masked(base, l, n["inputs"]["mask"])
            publish(nid, l)
    out_id = order[-1]
    return f, outs[out_id][0]


# ---- audio ----

def envelope(gain_db, fade_in, fade_out, dur, fps, off):
    """volume filter for clip gain and fades. off: clip frames already past at the stream's first sample."""
    g = db(gain_db)
    if not fade_in and not fade_out:
        return None if abs(gain_db) < 1e-9 else f"volume={num(g)}"
    T = f"(t+{num(off / fps)})" if off else "t"
    terms = []
    if fade_in:
        terms.append(f"{T}/{num(fade_in / fps)}")
    if fade_out:
        terms.append(f"({num(dur / fps)}-{T})/{num(fade_out / fps)}")
    e = terms[0] if len(terms) == 1 else f"min({terms[0]},{terms[1]})"
    return f"volume='{num(g)}*clip({e},0,1)':eval=frame"


def pan_gains(p):
    """Balance: the far side goes down, the near side stays (the browser does the same)."""
    p = max(-1.0, min(1.0, p))
    return (min(1.0, 1 - p), min(1.0, 1 + p))


def strip_filters(t):
    """A track's channel strip: EQ, compressor, fader, pan."""
    f = []
    eq = t.get("eq") or {}
    for band, (kind, freq) in EQ_BANDS.items():
        g = float(eq.get(band) or 0)
        if abs(g) < 1e-6:
            continue
        if kind == "equalizer":
            f.append(f"equalizer=f={freq}:t=q:w=0.7:g={num(g)}")
        else:
            f.append(f"{kind}=f={freq}:t=s:w=1:g={num(g)}")
    if t.get("comp"):
        f.append(f"acompressor=threshold={num(db(COMP['threshold_db']))}:ratio={num(COMP['ratio'])}"
                 f":attack={num(COMP['attack_ms'])}:release={num(COMP['release_ms'])}:knee={num(db(COMP['knee_db']))}")
    if abs(float(t.get("fader") or 0)) > 1e-9:
        f.append(f"volume={num(db(float(t['fader'])))}")
    pan = float(t.get("pan") or 0)
    if abs(pan) > 1e-6:
        L, R = pan_gains(pan)
        f.append(f"pan=stereo|c0={num(L)}*c0|c1={num(R)}*c1")
    return f


def audible_tracks(mixer, tracks):
    """The audio tracks that play: mute drops a track; any solo keeps only the soloed ones."""
    T = (mixer or {}).get("tracks") or {}
    solo = any(v.get("solo") for v in T.values())
    out = []
    for n in tracks:
        s = T.get(f"A{n}") or {}
        if s.get("mute") or (solo and not s.get("solo")):
            continue
        out.append(n)
    return out
