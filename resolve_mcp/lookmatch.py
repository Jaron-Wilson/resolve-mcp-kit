"""Reference look matching: make a clip look like a reference image, as a 3D LUT.

Pure Python + numpy (Pillow only to read and write image files). Nothing here talks to Resolve; grade_tools.py does
that. The method:

1. Crop near-uniform borders off both images (letterbox bars, flat UI chrome around a screenshot).
2. Work in Oklab, a perceptual space where L is lightness and a/b are the color axes.
3. Color: a linear Monge-Kantorovich (MKL) transfer of the mean and covariance of (L, a, b). Because it uses the full
   3x3 covariance, tone-dependent tints (cool shadows, warm highlights) come across too. Its gains are clipped so a
   flat or tiny reference cannot blow colors up.
4. Contrast and tone: the lightness channel is replaced by a histogram match of L (source quantiles to reference
   quantiles) anchored at the black point (1st percentile to 1st percentile, lift capped), smoothed and
   slope-limited so it cannot band, crush, or float blacks up to gray. Very dark sources get a gentler,
   noise-aware curve.
5. Safeguards: skin tones, bright neutrals and near-black get only part of the color shift, chroma growth is capped, and colors
   that leave the RGB gamut are pulled back toward gray at the same lightness instead of being clipped per channel.
6. Strength 0..1 blends the result with the untouched color, in Oklab.

The result is a function of input color only, so it is sampled on a 33^3 grid and written as a Resolve .cube.

    lut = match_look(reference_rgb, source_rgb, strength=0.8)    # float arrays 0..1, shape (H, W, 3)
    write_cube(lut, "look.cube")

CLI (no Resolve needed):  python -m resolve_mcp.lookmatch REF.png FRAME.png -o look.cube --preview preview.jpg
"""

import argparse
import os
from dataclasses import dataclass, field
from typing import Optional, Tuple

import numpy as np

LUT_SIZE = 33
DARK_LIFT = 0.18                  # the most a very dark source's median is raised, in Oklab L
STATS_PIXELS = 512 * 512          # images are subsampled to about this many pixels for the statistics


# ---------------------------------------------------------------- color spaces

def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.maximum(x, 0.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


_M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929],
                [0.2119034982, 0.6806995451, 0.1073969566],
                [0.0883024619, 0.2817188376, 0.6299787005]])
_M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468],
                [1.9779984951, -2.4285922050, 0.4505937099],
                [0.0259040371, 0.7827717662, -0.8086757660]])
_M1_INV = np.linalg.inv(_M1)
_M2_INV = np.linalg.inv(_M2)


def rgb_to_oklab(rgb: np.ndarray) -> np.ndarray:
    """sRGB-encoded 0..1 (..., 3) -> Oklab (..., 3)."""
    lms = srgb_to_linear(rgb) @ _M1.T
    return np.cbrt(lms) @ _M2.T


def oklab_to_rgb(lab: np.ndarray) -> np.ndarray:
    """Oklab -> sRGB-encoded, NOT clipped (values outside 0..1 mean out of gamut)."""
    lms = (lab @ _M2_INV.T) ** 3
    lin = lms @ _M1_INV.T
    return np.sign(lin) * linear_to_srgb(np.abs(lin))


# ---------------------------------------------------------------- image helpers

def crop_borders(img: np.ndarray, tol: float = 0.0015, max_frac: float = 0.4) -> np.ndarray:
    """Trim rows/columns at the edges that are nearly one flat color (letterbox or pillarbox bars, flat UI chrome).

    A line is "flat" when its per-channel standard deviation is under `tol`, well under one 8-bit code value: bars
    and UI fills are exactly flat, while a real dark area (a night silhouette) still has some noise and stays. Trimming repeats on what is left (a black
    bar inside flat UI gray comes off on the second pass). If that would leave less than 1 - 2 * max_frac of the
    height or width, or only a flat remnant (a flat image), the image is returned whole.
    """
    out = img
    for _ in range(4):                  # again on what is left: a bar inside a flat frame comes off on the next pass
        h, w = out.shape[:2]
        row_flat = out.std(axis=1).max(axis=-1) < tol
        col_flat = out.std(axis=0).max(axis=-1) < tol
        top, bottom = _run(row_flat, int(h * max_frac)), _run(row_flat[::-1], int(h * max_frac))
        left, right = _run(col_flat, int(w * max_frac)), _run(col_flat[::-1], int(w * max_frac))
        if not (top or bottom or left or right):
            break
        if h - top - bottom < 8 or w - left - right < 8:
            break
        out = out[top:h - bottom, left:w - right]
    # Never more than max_frac per side overall, and never down to a flat remnant of a flat image.
    if out.shape[0] < img.shape[0] * (1 - 2 * max_frac) or out.shape[1] < img.shape[1] * (1 - 2 * max_frac):
        return img
    if out.reshape(-1, out.shape[-1]).std(axis=0).max() < tol:
        return img
    return out


def _run(flags, limit):
    n = 0
    while n < limit and flags[n]:
        n += 1
    return n


def _sample(img: np.ndarray, n: int = STATS_PIXELS) -> np.ndarray:
    """Pixels as (N, 3), evenly subsampled to at most about n."""
    h, w = img.shape[:2]
    step = max(1, int(np.sqrt(h * w / n)))
    return img[::step, ::step].reshape(-1, 3)


def as_float_rgb(img) -> np.ndarray:
    """uint8/uint16/float array (or a PIL image) -> float64 (H, W, 3) in 0..1. Alpha and gray are handled."""
    if not isinstance(img, np.ndarray):
        img = np.asarray(img.convert("RGB"))
    a = np.asarray(img)
    if a.ndim == 2:
        a = np.stack([a] * 3, axis=-1)
    if a.shape[-1] == 4:
        a = a[..., :3]
    if a.dtype == np.uint8:
        return a.astype(np.float64) / 255.0
    if a.dtype == np.uint16:
        return a.astype(np.float64) / 65535.0
    return np.clip(a.astype(np.float64), 0.0, 1.0)


def load_image(path: str) -> np.ndarray:
    from PIL import Image
    with Image.open(path) as im:
        if im.mode in ("I;16", "I;16B", "I;16L", "I"):
            a = np.asarray(im, dtype=np.float64) / 65535.0
            return np.clip(np.stack([a] * 3, axis=-1), 0, 1)
        return as_float_rgb(im.convert("RGB"))


# ---------------------------------------------------------------- the transfer

def _sqrtm(m: np.ndarray) -> np.ndarray:
    w, v = np.linalg.eigh((m + m.T) / 2)
    return (v * np.sqrt(np.clip(w, 0, None))) @ v.T


def _mkl(cov_s: np.ndarray, cov_r: np.ndarray, eps: float = 1e-6) -> np.ndarray:
    """The linear map T with T cov_s T^T = cov_r closest to identity (Pitie and Kokaram's MKL solution)."""
    d = cov_s.shape[0]
    cs = cov_s + eps * np.eye(d)
    cr = cov_r + eps * np.eye(d)
    a = _sqrtm(cs)
    w, v = np.linalg.eigh(a)
    a_inv = (v / np.clip(w, 1e-9, None)) @ v.T
    return a_inv @ _sqrtm(a @ cr @ a) @ a_inv


def _clip_gains(t: np.ndarray, lo: float, hi: float) -> np.ndarray:
    u, s, vt = np.linalg.svd(t)
    return (u * np.clip(s, lo, hi)) @ vt


def _smooth(y: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0:
        return y
    r = int(3 * sigma) + 1
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.pad(y, r, mode="edge")
    return np.convolve(pad, k, mode="valid")


def _smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


@dataclass
class Look:
    """A fitted look: everything needed to map any input color. Build with fit_look(); apply with .apply()."""
    mean_s: np.ndarray
    mean_r: np.ndarray
    t: np.ndarray                  # 3x3 MKL map in Oklab
    curve_x: np.ndarray            # lightness curve: input L samples
    curve_y: np.ndarray            # ... and output L
    strength: float = 0.8
    protect_skin: float = 0.6
    protect_neutrals: float = 0.7
    max_chroma_gain: float = 2.0
    stats: dict = field(default_factory=dict)

    def lightness(self, L: np.ndarray) -> np.ndarray:
        return np.interp(L, self.curve_x, self.curve_y)

    def apply_lab(self, lab: np.ndarray) -> np.ndarray:
        """Oklab (N, 3) -> matched Oklab (N, 3), before gamut handling."""
        L, ab = lab[:, 0], lab[:, 1:]
        moved = (lab - self.mean_s) @ self.t.T + self.mean_r
        d_ab = moved[:, 1:] - ab

        chroma = np.hypot(ab[:, 0], ab[:, 1])
        hue = np.degrees(np.arctan2(ab[:, 1], ab[:, 0]))
        # Skin sits in a narrow band of Oklab hue (about 45 to 75 degrees, orange-ish) at low-moderate chroma.
        skin = (np.exp(-0.5 * ((hue - 58.0) / 15.0) ** 2) * _smoothstep(0.015, 0.035, chroma)
                * (1 - _smoothstep(0.14, 0.2, chroma)) * _smoothstep(0.25, 0.4, L) * (1 - _smoothstep(0.9, 0.97, L)))
        # Bright, nearly neutral: whites and highlights that should stay clean.
        neutral = _smoothstep(0.72, 0.92, L) * (1 - _smoothstep(0.02, 0.06, chroma))
        keep = np.clip(1 - self.protect_skin * skin - self.protect_neutrals * neutral, 0.0, 1.0)
        # Near black gets no tint: the color shift fades in with lightness (in and out), so shadows and
        # silhouettes stay neutral black instead of turning into colored noise.
        new_L = self.lightness(L)
        keep = keep * _smoothstep(0.08, 0.3, np.minimum(L, new_L) + 0.5 * np.abs(new_L - L))
        new_ab = ab + d_ab * keep[:, None]

        # Cap chroma growth (a desaturated source must not be turned neon by a vivid reference).
        new_c = np.hypot(new_ab[:, 0], new_ab[:, 1])
        cap = chroma * self.max_chroma_gain + 0.04
        scale = np.where(new_c > cap, cap / np.maximum(new_c, 1e-12), 1.0)
        new_ab = new_ab * scale[:, None]

        out = np.concatenate([new_L[:, None], new_ab], axis=1)
        s = float(np.clip(self.strength, 0.0, 1.0))
        return lab + (out - lab) * s

    def apply(self, rgb: np.ndarray) -> np.ndarray:
        """sRGB-encoded 0..1 (..., 3) -> matched, in gamut, 0..1."""
        shape = rgb.shape
        lab = rgb_to_oklab(rgb.reshape(-1, 3).astype(np.float64))
        out = _into_gamut(self.apply_lab(lab))
        return out.reshape(shape)


def _into_gamut(lab: np.ndarray, steps: int = 12) -> np.ndarray:
    """Oklab -> RGB in 0..1. Out-of-gamut colors keep their lightness and hue and lose chroma (bisection)."""
    rgb = oklab_to_rgb(lab)
    bad = np.any((rgb < -1e-6) | (rgb > 1 + 1e-6), axis=1)
    if bad.any():
        sub = lab[bad].copy()
        sub[:, 0] = np.clip(sub[:, 0], 0.0, 1.0)
        lo = np.zeros(len(sub))
        hi = np.ones(len(sub))
        for _ in range(steps):
            mid = (lo + hi) / 2
            test = np.concatenate([sub[:, :1], sub[:, 1:] * mid[:, None]], axis=1)
            t = oklab_to_rgb(test)
            ok = np.all((t >= -1e-6) & (t <= 1 + 1e-6), axis=1)
            lo = np.where(ok, mid, lo)
            hi = np.where(ok, hi, mid)
        sub[:, 1:] *= lo[:, None]
        rgb[bad] = oklab_to_rgb(sub)
    return np.clip(rgb, 0.0, 1.0)


def _lightness_curve(Ls: np.ndarray, Lr: np.ndarray, n: int = 160, smooth: float = 10.0,
                     min_slope: float = 0.35, max_slope: float = 2.5, black_lift: float = 0.06,
                     max_lift: Optional[float] = None) -> Tuple[np.ndarray, np.ndarray]:
    """Monotone, smooth L -> L curve from histogram matching, anchored at the black point.

    Tonal anchors, not the mean: the source's 1st percentile goes to the reference's 1st percentile (a lift of the
    black point is capped at `black_lift`; pulling a raised black down is not), then the curve follows the
    quantile-to-quantile match up to the 99th percentile with its slope clamped to [min_slope, max_slope], built
    upward from the black anchor. So clamping can cost contrast but can never float the blacks up to gray.
    Below the 1st percentile the curve runs straight to (0, 0) and above the 99th straight to (1, 1).
    `max_lift` caps how far the median is raised (used for very dark sources, where a full match would mostly
    lift noise). Identical histograms give exactly the identity curve.
    """
    q = np.linspace(0.01, 0.99, 99)
    qs, qr = np.quantile(Ls, q), np.quantile(Lr, q)
    s1, s99 = qs[0], qs[-1]
    if s99 - s1 < 1e-4:
        x = np.linspace(0.0, 1.0, n)
        return x, x.copy()
    y1 = min(qr[0], s1 + black_lift)
    qs_u, idx = np.unique(qs, return_index=True)          # flat areas repeat quantiles: keep x increasing
    qr_u = qr[idx]
    xm = np.linspace(s1, s99, n)
    target = np.interp(xm, qs_u, qr_u)
    target = xm + _smooth(target - xm, smooth)            # smooth the deviation, so identity stays identity
    dx = np.diff(xm)
    dy = np.clip(np.diff(target), min_slope * dx, max_slope * dx)
    ym = np.concatenate([[y1], y1 + np.cumsum(dy)])
    if max_lift is not None:
        # The median may rise at most max_lift: if it would rise more, every step above the black anchor shrinks
        # by the same factor (never below min_slope), so the shape stays and only the exposure push is smaller.
        s50 = float(np.median(Ls))
        y50 = float(np.interp(s50, xm, ym))
        if y50 > s50 + max_lift and y50 > y1:
            f = max(0.0, s50 + max_lift - y1) / (y50 - y1)
            dy = np.maximum(dy * f, min_slope * dx)
            ym = np.concatenate([[y1], y1 + np.cumsum(dy)])
    ym = np.minimum(ym, 1.0)
    # Above the 99th percentile (highlights, stars): straight to (1, 1) when that is at least as steep as the curve
    # was, otherwise a shoulder that starts at the curve's own slope and eases into 1, so bright points keep the
    # contrast the rest of the image got instead of being dimmed.
    k = float(np.mean(dy[-max(1, n // 10):] / dx[-max(1, n // 10):])) if len(dy) else 1.0
    y99 = ym[-1]
    xt = np.linspace(s99, 1.0, 48)[1:]
    if y99 >= 1.0 or s99 >= 1.0:
        yt = np.ones_like(xt)
    elif k <= (1 - y99) / (1 - s99) + 1e-9:
        yt = y99 + (1 - y99) * (xt - s99) / (1 - s99)
    else:
        a = k / (1 - y99)
        yt = y99 + (1 - y99) * (1 - np.exp(-a * (xt - s99))) / (1 - np.exp(-a * (1 - s99)))
    x = np.concatenate([[0.0], xm, xt]) if s1 > 0 else np.concatenate([xm, xt])
    y = np.concatenate([[0.0], ym, yt]) if s1 > 0 else np.concatenate([ym, yt])
    return x, np.clip(np.maximum.accumulate(y), 0.0, 1.0)


def _noise(img: np.ndarray) -> float:
    """Noise level in Oklab L: robust spread of neighbor differences (MAD), on a few hundred rows."""
    rows = img[:: max(1, img.shape[0] // 300)]
    L = rgb_to_oklab(rows.reshape(-1, 3))[:, 0].reshape(rows.shape[:2])
    return float(1.4826 * np.median(np.abs(np.diff(L, axis=1))) / np.sqrt(2))


def fit_look(reference: np.ndarray, source: np.ndarray, strength: float = 0.8, crop: bool = True,
             protect_skin: float = 0.6, protect_neutrals: float = 0.7,
             max_gain: float = 2.5, max_shift: float = 0.08) -> Look:
    """Fit the transfer that makes `source` look like `reference`. Both are (H, W, 3) floats 0..1 (sRGB-encoded)."""
    ref = as_float_rgb(reference)
    src = as_float_rgb(source)
    if crop:
        ref, src = crop_borders(ref), crop_borders(src)
    lr = rgb_to_oklab(_sample(ref))
    ls = rgb_to_oklab(_sample(src))
    if ls[:, 0].std() < 1e-3 and np.abs(ls[:, 1:]).max() < 1e-3:
        raise ValueError("the source frame is one flat gray (black frame?); move the playhead to a real shot")
    mean_s, mean_r = ls.mean(axis=0), lr.mean(axis=0)
    # Clamp the overall color shift so an extreme reference (a pure red poster) cannot drag everything with it.
    d = mean_r[1:] - mean_s[1:]
    n = np.hypot(*d)
    if n > max_shift:
        mean_r = mean_r.copy()
        mean_r[1:] = mean_s[1:] + d * (max_shift / n)
    t = _mkl(np.cov(ls, rowvar=False), np.cov(lr, rowvar=False))
    t = _clip_gains(t, 1 / max_gain, max_gain)
    # A very dark source (median luma under about 0.1, an underexposed night shot) gets a gentler curve: its median
    # is raised at most DARK_LIFT, and the slope may go higher than usual (its tones are squeezed into a sliver)
    # only as far as its noise and 8-bit steps allow.
    luma = np.median(_sample(src) @ np.array([0.2126, 0.7152, 0.0722]))
    dark = bool(luma < 0.1)
    noise = _noise(src)
    # 0.003 L is about half an 8-bit code step in deep shadows: below that, banding, not noise, is the limit.
    slope = float(np.clip(0.02 / max(noise, 0.003), 2.5, 6.0)) if dark else 2.5
    cx, cy = _lightness_curve(ls[:, 0], lr[:, 0], max_slope=slope, max_lift=DARK_LIFT if dark else None)
    return Look(mean_s=mean_s, mean_r=mean_r, t=t, curve_x=cx, curve_y=cy, strength=strength,
                protect_skin=protect_skin, protect_neutrals=protect_neutrals,
                stats={"source_mean_oklab": mean_s.round(4).tolist(), "reference_mean_oklab": mean_r.round(4).tolist(),
                       "dark_source": dark, "noise": round(noise, 5), "max_slope": round(slope, 2),
                       "source_px": int(len(ls)), "reference_px": int(len(lr)),
                       "reference_crop": list(ref.shape[:2]), "source_crop": list(src.shape[:2])})


# ---------------------------------------------------------------- LUTs

def identity_grid(size: int = LUT_SIZE) -> np.ndarray:
    """(size, size, size, 3) indexed [b, g, r]: the .cube order (red changes fastest)."""
    v = np.linspace(0.0, 1.0, size)
    b, g, r = np.meshgrid(v, v, v, indexing="ij")
    return np.stack([r, g, b], axis=-1)


def look_to_lut(look: Look, size: int = LUT_SIZE, source: Optional[np.ndarray] = None) -> np.ndarray:
    """Sample the look on the grid. With the source frame, the darkest corner of the LUT is then fitted to it."""
    grid = identity_grid(size)
    lut = look.apply(grid.reshape(-1, 3)).reshape(grid.shape)
    if source is not None:
        lut = _fit_shadow_corner(lut, look, _sample(as_float_rgb(source), 40000))
    return lut


def _corners(lut_size: int, rgb: np.ndarray):
    """For each color: the 8 surrounding grid nodes (b, g, r indices) and their trilinear weights."""
    n = lut_size - 1
    p = np.clip(rgb, 0.0, 1.0) * n
    i0 = np.minimum(p.astype(int), n - 1)
    f = p - i0
    idx, w = [], []
    for db in (0, 1):
        for dg in (0, 1):
            for dr in (0, 1):
                idx.append(np.stack([i0[:, 2] + db, i0[:, 1] + dg, i0[:, 0] + dr], axis=1))
                w.append((f[:, 2] if db else 1 - f[:, 2]) * (f[:, 1] if dg else 1 - f[:, 1])
                         * (f[:, 0] if dr else 1 - f[:, 0]))
    return np.stack(idx, axis=1), np.stack(w, axis=1)


def _fit_shadow_corner(lut: np.ndarray, look: Look, pixels: np.ndarray, k: int = 2,
                       prior: float = 0.05) -> np.ndarray:
    """Least-squares fit of the LUT nodes nearest black to the source's own dark colors.

    The first grid step of a 33 point LUT is 1/32 of the code range, about as bright as a whole underexposed night
    shot, so plain node sampling cannot hold a curve that pulls a phone's raised black (about 5/255) to true black:
    interpolation would leave it gray. The (k+1)^3 nodes of the dark corner are instead chosen so that interpolating
    them reproduces the look on the frame's dark pixels (plus an even spread of dark colors so other footage is not
    hurt), pulled gently toward the sampled values.
    """
    size = lut.shape[0]
    lim = k / (size - 1)
    dark = pixels[np.all(pixels < lim, axis=1)]
    if len(dark) < 50:
        return lut
    rng = np.random.default_rng(0)
    pts = np.concatenate([dark, rng.uniform(0.0, lim, (max(500, len(dark) // 4), 3))])
    idx, w = _corners(size, pts)
    m = k + 1
    col = idx[..., 0] * m * m + idx[..., 1] * m + idx[..., 2]
    a = np.zeros((len(pts), m ** 3))
    np.add.at(a, (np.repeat(np.arange(len(pts)), 8), col.ravel()), w.ravel())
    target = look.apply(pts)
    node_vals = lut[:m, :m, :m].reshape(-1, 3)
    lam = np.sqrt(prior * len(pts) / m ** 3)
    a_full = np.concatenate([a, lam * np.eye(m ** 3)])
    t_full = np.concatenate([target, lam * node_vals])
    sol, *_ = np.linalg.lstsq(a_full, t_full, rcond=None)
    out = lut.copy()
    out[:m, :m, :m] = np.clip(sol, 0.0, 1.0).reshape(m, m, m, 3)
    return out


def match_look(reference, source, strength: float = 0.8, size: int = LUT_SIZE, **kw) -> np.ndarray:
    """The whole thing: reference image + source frame -> 3D LUT, shape (size, size, size, 3) indexed [b, g, r]."""
    return look_to_lut(fit_look(reference, source, strength=strength, **kw), size, source=source)


def write_cube(lut: np.ndarray, path: str, title: str = "Reference match") -> str:
    size = lut.shape[0]
    flat = np.clip(lut.reshape(-1, 3), 0.0, 1.0)
    safe = "".join(ch for ch in title if ch.isprintable() and ch != '"')[:80]
    lines = [f'TITLE "{safe}"', f"LUT_3D_SIZE {size}", "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"]
    lines += [f"{r:.6f} {g:.6f} {b:.6f}" for r, g, b in flat]
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="ascii", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, path)
    return path


def read_cube(path: str) -> np.ndarray:
    size, rows = None, []
    with open(path, encoding="ascii") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            if s.startswith("LUT_3D_SIZE"):
                size = int(s.split()[1])
            elif s[0].isdigit() or s[0] in "-.":
                rows.append([float(v) for v in s.split()])
    if size is None or len(rows) != size ** 3:
        raise ValueError(f"{path}: not a 3D .cube ({len(rows)} rows, size {size})")
    return np.array(rows).reshape(size, size, size, 3)


def apply_lut(lut: np.ndarray, rgb: np.ndarray) -> np.ndarray:
    """Trilinear interpolation of a [b, g, r]-indexed LUT, as Resolve applies it."""
    n = lut.shape[0] - 1
    shape = rgb.shape
    p = np.clip(rgb.reshape(-1, 3), 0.0, 1.0) * n
    i0 = np.minimum(p.astype(int), n - 1)
    f = p - i0
    r0, g0, b0 = i0[:, 0], i0[:, 1], i0[:, 2]
    fr, fg, fb = f[:, 0:1], f[:, 1:2], f[:, 2:3]
    out = 0
    for db, wb in ((0, 1 - fb), (1, fb)):
        for dg, wg in ((0, 1 - fg), (1, fg)):
            for dr, wr in ((0, 1 - fr), (1, fr)):
                out = out + lut[b0 + db, g0 + dg, r0 + dr] * (wb * wg * wr)
    return out.reshape(shape)


# ---------------------------------------------------------------- preview

def preview(source: np.ndarray, lut: np.ndarray, reference: Optional[np.ndarray], path: str,
            height: int = 360) -> str:
    """Side by side: before | after | reference, each scaled to `height` px. JPEG or PNG by extension."""
    from PIL import Image, ImageDraw

    def scaled(a):
        im = Image.fromarray((np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8))
        w = max(1, round(im.width * height / im.height))
        return im.resize((w, height), Image.LANCZOS)

    small = np.asarray(scaled(source), dtype=np.float64) / 255.0
    panels = [("before", scaled(small)), ("after", scaled(apply_lut(lut, small)))]
    if reference is not None:
        panels.append(("reference", scaled(crop_borders(as_float_rgb(reference)))))
    gap = 6
    canvas = Image.new("RGB", (sum(p.width for _, p in panels) + gap * (len(panels) - 1), height), (20, 20, 20))
    x = 0
    draw = ImageDraw.Draw(canvas)
    for label, p in panels:
        canvas.paste(p, (x, 0))
        draw.rectangle([x + 6, 6, x + 14 + 7 * len(label), 24], fill=(0, 0, 0))
        draw.text((x + 10, 9), label, fill=(255, 255, 255))
        x += p.width + gap
    canvas.save(path, quality=90) if path.lower().endswith((".jpg", ".jpeg")) else canvas.save(path)
    return path


# ---------------------------------------------------------------- CLI

def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m resolve_mcp.lookmatch",
                                 description="Match a frame to a reference image's look; write a 33^3 .cube LUT.")
    ap.add_argument("reference", help="the look to copy: any screenshot, still or photo")
    ap.add_argument("frame", help="a frame of the clip to grade (PNG/JPEG/TIFF)")
    ap.add_argument("-o", "--out", default="reference-match.cube")
    ap.add_argument("--strength", type=float, default=0.8, help="0 = no change, 1 = full match (default 0.8)")
    ap.add_argument("--preview", help="also write a before | after | reference image here")
    ap.add_argument("--no-crop", action="store_true", help="do not trim flat borders (letterbox bars, UI chrome)")
    a = ap.parse_args(argv)
    ref, src = load_image(a.reference), load_image(a.frame)
    lut = match_look(ref, src, strength=a.strength, crop=not a.no_crop)
    write_cube(lut, a.out, title=f"Match {os.path.basename(a.reference)}")
    print(f"LUT: {os.path.abspath(a.out)}")
    if a.preview:
        preview(src, lut, ref, a.preview)
        print(f"preview: {os.path.abspath(a.preview)}")


if __name__ == "__main__":
    main()
