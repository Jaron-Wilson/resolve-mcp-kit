"""Reference look matching (resolve_mcp/lookmatch.py) on synthetic images. No Resolve, no network.

Run: python -m pytest tests/test_lookmatch.py
"""

import os
import sys

import numpy as np
import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from resolve_mcp import lookmatch as lm  # noqa: E402


def scene(seed=0, h=120, w=160):
    """A frame with gradients, colored patches, a skin-like patch and noise, sRGB 0..1."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w] / np.array([h, w])[:, None, None]
    img = np.stack([0.15 + 0.6 * x, 0.2 + 0.5 * y, 0.25 + 0.4 * (1 - x) * y], axis=-1)
    img[10:40, 10:50] = [0.75, 0.2, 0.15]        # red
    img[60:100, 100:140] = [0.15, 0.5, 0.25]     # green
    img[20:50, 110:150] = [0.2, 0.3, 0.7]        # blue
    img[70:110, 20:60] = [0.88, 0.67, 0.55]      # skin
    img[5:15, 70:100] = [0.95, 0.95, 0.95]       # white
    img += rng.normal(0, 0.01, img.shape)
    return np.clip(img, 0, 1)


def linear_gain(img, gains):
    return np.clip(lm.linear_to_srgb(lm.srgb_to_linear(img) * np.array(gains)), 0, 1)


def mean_lab(img):
    return lm.rgb_to_oklab(img.reshape(-1, 3)).mean(axis=0)


def test_oklab_round_trip():
    g = lm.identity_grid(9).reshape(-1, 3)
    assert np.abs(lm.oklab_to_rgb(lm.rgb_to_oklab(g)) - g).max() < 1e-9


def test_same_image_gives_an_identity_lut():
    src = scene()
    lut = lm.match_look(src, src, strength=1.0)
    assert np.abs(lut - lm.identity_grid()).max() < 2e-3


def test_strength_zero_is_exactly_identity():
    lut = lm.match_look(linear_gain(scene(1), (1.3, 1.0, 0.7)), scene(), strength=0.0)
    assert np.abs(lut - lm.identity_grid()).max() < 1e-6


@pytest.mark.parametrize("gains", [(1.25, 1.0, 0.75), (0.8, 0.95, 1.3)])
def test_a_known_cast_is_applied(gains):
    src = scene()
    ref = linear_gain(scene(2), gains)          # same kind of scene, other noise, with a cast
    lut = lm.match_look(ref, src, strength=1.0, protect_skin=0, protect_neutrals=0)
    out = lm.apply_lut(lut, src)
    before = np.abs(mean_lab(src)[1:] - mean_lab(ref)[1:]).sum()
    after = np.abs(mean_lab(out)[1:] - mean_lab(ref)[1:]).sum()
    assert after < 0.25 * before, (before, after)


def test_a_known_cast_is_removed():
    ref = scene(3)
    src = linear_gain(scene(), (0.75, 1.0, 1.3))   # the clip is too blue
    lut = lm.match_look(ref, src, strength=1.0, protect_skin=0, protect_neutrals=0)
    out = lm.apply_lut(lut, src)
    before = np.abs(mean_lab(src)[1:] - mean_lab(ref)[1:]).sum()
    after = np.abs(mean_lab(out)[1:] - mean_lab(ref)[1:]).sum()
    assert after < 0.25 * before, (before, after)
    # and with the default safeguards it still moves most of the way
    out2 = lm.apply_lut(lm.match_look(ref, src, strength=1.0), src)
    assert np.abs(mean_lab(out2)[1:] - mean_lab(ref)[1:]).sum() < 0.5 * before


def test_strength_scales_the_change():
    src, ref = scene(), linear_gain(scene(2), (1.3, 1.0, 0.7))
    d = [np.abs(lm.apply_lut(lm.match_look(ref, src, strength=s), src) - src).mean() for s in (0.3, 0.6, 1.0)]
    assert d[0] < d[1] < d[2]


def test_contrast_is_matched():
    src = scene()
    L = lm.rgb_to_oklab(src.reshape(-1, 3))[:, 0]
    ref_lab = lm.rgb_to_oklab(scene(4).reshape(-1, 3))
    ref_lab[:, 0] = np.clip(0.55 + (ref_lab[:, 0] - 0.55) * 1.6, 0, 1)   # a punchier reference
    ref = np.clip(lm.oklab_to_rgb(ref_lab), 0, 1).reshape(src.shape)
    Lr = lm.rgb_to_oklab(ref.reshape(-1, 3))[:, 0]
    out = lm.apply_lut(lm.match_look(ref, src, strength=1.0), src)
    Lo = lm.rgb_to_oklab(out.reshape(-1, 3))[:, 0]
    assert abs(Lo.std() - Lr.std()) < 0.35 * abs(L.std() - Lr.std())


def test_gray_axis_stays_monotone_and_smooth():
    """No banding or tone reversals: along the neutral axis, lightness rises steadily."""
    ref = linear_gain(scene(5), (1.4, 1.0, 0.6))
    lut = lm.match_look(ref, scene(), strength=1.0)
    gray = np.array([lut[i, i, i] for i in range(lut.shape[0])])
    ident = np.array([lm.identity_grid()[i, i, i] for i in range(lut.shape[0])])
    steps = np.diff(lm.rgb_to_oklab(gray)[:, 0]) / np.diff(lm.rgb_to_oklab(ident)[:, 0])
    assert (steps > 0.2).all() and steps.max() < 3       # each step is a sane multiple of the original step
    assert np.abs(np.diff(steps)).max() < 0.5            # and it changes gradually: no kinks to band on


def test_letterbox_and_flat_ui_chrome_are_ignored():
    ref = linear_gain(scene(6), (1.2, 1.0, 0.8))
    boxed = np.zeros((200, 200, 3))
    boxed[:] = (0.12, 0.12, 0.13)                 # flat UI gray around it
    boxed[40:160, 20:180] = ref                   # and the picture inside
    boxed[40:52, 20:180] = 0.0                    # plus a black bar inside the frame
    assert lm.crop_borders(boxed).shape[:2] == (108, 160)
    a = lm.match_look(ref[12:], scene(), strength=1.0)        # what is left of the picture under the bar
    b = lm.match_look(boxed, scene(), strength=1.0)
    assert np.abs(a - b).max() < 1e-6


def test_crop_never_eats_a_flat_image():
    flat = np.full((50, 80, 3), 0.4)
    assert lm.crop_borders(flat).shape == flat.shape


def test_extreme_reference_is_tamed():
    """A flat pure-red poster must not turn the clip into red mush."""
    ref = np.zeros((60, 80, 3))
    ref[..., 0] = 1.0
    src = scene()
    lut = lm.match_look(ref, src, strength=1.0)
    assert np.isfinite(lut).all() and lut.min() >= 0 and lut.max() <= 1
    out = lm.apply_lut(lut, src)
    shift = np.hypot(*(mean_lab(out)[1:] - mean_lab(src)[1:]))
    assert shift < 0.12
    # the picture keeps structure: output still varies
    assert out.std() > 0.3 * src.std()


def test_skin_is_protected():
    src, ref = scene(), linear_gain(scene(7), (0.6, 1.0, 1.5))   # a cold teal look
    skin = np.array([[0.88, 0.67, 0.55]])
    free = lm.apply_lut(lm.match_look(ref, src, strength=1.0, protect_skin=0), skin)
    kept = lm.apply_lut(lm.match_look(ref, src, strength=1.0, protect_skin=1.0), skin)
    d = lambda o: np.hypot(*(lm.rgb_to_oklab(o)[0, 1:] - lm.rgb_to_oklab(skin)[0, 1:]))  # noqa: E731
    assert d(kept) < 0.6 * d(free)


def test_flat_black_source_is_refused():
    with pytest.raises(ValueError):
        lm.match_look(scene(), np.zeros((40, 40, 3)))


def test_cube_file_is_valid(tmp_path):
    lut = lm.match_look(linear_gain(scene(8), (1.2, 1.0, 0.8)), scene())
    path = lm.write_cube(lut, str(tmp_path / "look.cube"), title='My "look"')
    with open(path, encoding="ascii") as f:
        lines = f.read().splitlines()
    assert lines[0] == 'TITLE "My look"'
    assert lines[1] == "LUT_3D_SIZE 33"
    rows = [ln for ln in lines if ln and (ln[0].isdigit() or ln[0] == "-")]
    assert len(rows) == 33 ** 3
    vals = np.array([[float(v) for v in r.split()] for r in rows])
    assert vals.shape == (33 ** 3, 3) and vals.min() >= 0 and vals.max() <= 1
    assert np.allclose(lm.read_cube(path), lut, atol=1e-6)


def test_cube_order_is_red_fastest(tmp_path):
    path = lm.write_cube(lm.identity_grid(), str(tmp_path / "id.cube"))
    with open(path) as f:
        rows = [ln for ln in f.read().splitlines() if ln[:1].isdigit()]
    assert rows[0] == "0.000000 0.000000 0.000000"
    assert rows[1] == f"{1 / 32:.6f} 0.000000 0.000000"
    assert rows[33] == f"0.000000 {1 / 32:.6f} 0.000000"
    assert rows[33 * 33] == f"0.000000 0.000000 {1 / 32:.6f}"


def test_apply_lut_identity():
    img = scene()
    assert np.abs(lm.apply_lut(lm.identity_grid(), img) - img).max() < 1e-9


def test_cli_writes_lut_and_preview(tmp_path):
    from PIL import Image
    ref_p, src_p = tmp_path / "ref.png", tmp_path / "frame.png"
    Image.fromarray((linear_gain(scene(9), (1.2, 1, 0.8)) * 255).astype(np.uint8)).save(ref_p)
    Image.fromarray((scene() * 255).astype(np.uint8)).save(src_p)
    lm.main([str(ref_p), str(src_p), "-o", str(tmp_path / "x.cube"), "--preview", str(tmp_path / "p.jpg")])
    assert lm.read_cube(str(tmp_path / "x.cube")).shape == (33, 33, 33, 3)
    with Image.open(tmp_path / "p.jpg") as im:
        assert im.height == 360 and im.width > 3 * 360


def night(seed=0, h=200, w=300, bright=False):
    """A night sky over black tree silhouettes: underexposed (phone) or bright and contrasty (astro photo)."""
    rng = np.random.default_rng(seed)
    y = np.linspace(0, 1, h)[:, None, None] * np.ones((1, w, 1))
    tint = np.array([0.9, 1.0, 1.1])
    if bright:
        img = (0.12 + 0.25 * y) * tint
        img[:, w // 3: w // 2] += 0.25                       # a milky way band
        ground = 0.01
    else:
        img = (0.045 + 0.03 * y) * tint + rng.normal(0, 0.002, (h, w, 1))
        img[h // 2: h // 2 + 20, w // 2: w // 2 + 60] += 0.06  # a faint cloud glow
        ground = 0.04                         # a phone's raised black, about 10 of 255 (like the real night shot)
    img[int(h * 0.7):] = ground + rng.normal(0, 0.01 if bright else 0.003, (h - int(h * 0.7), w, 1))  # silhouettes
    ys, xs = rng.integers(0, int(h * 0.65), 300), rng.integers(0, w, 300)
    img[ys, xs] = rng.uniform(0.6, 1.0, (300, 1)) if bright else rng.uniform(0.15, 0.35, (300, 1))
    return np.clip(img, 0, 1)


def test_dark_source_keeps_black_blacks_and_contrast():
    """Regression: an underexposed night shot matched to a bright astro photo came out flat gray (the mean
    transfer lifted the black point and crushed contrast)."""
    src, ref = night(), night(1, bright=True)
    L = lambda a: lm.rgb_to_oklab(a.reshape(-1, 3))[:, 0]  # noqa: E731
    look = lm.fit_look(ref, src, strength=1.0)
    assert look.stats["dark_source"]
    out = lm.apply_lut(lm.look_to_lut(look, source=src), src)       # as Resolve would apply the LUT
    p_out, p_ref, p_src = (np.percentile(L(a), [1, 99]) for a in (out, ref, src))
    assert abs(p_out[0] - p_ref[0]) < 0.06 and p_out[0] < 0.1          # blacks stay black, not gray
    assert p_out[1] - p_out[0] > 0.4 * (p_ref[1] - p_ref[0])          # contrast is kept
    assert p_out[1] - p_out[0] > p_src[1] - p_src[0]                  # and grows from the flat source
    # silhouettes are not tinted
    lab = lm.rgb_to_oklab(out[int(src.shape[0] * 0.7):].reshape(-1, 3))
    assert np.percentile(np.hypot(lab[:, 1], lab[:, 2]), 99) < 0.01      # invisible at this lightness


def test_black_point_lift_is_capped():
    """A matte reference with gray blacks raises the source's blacks only a little."""
    src = scene()
    lab = lm.rgb_to_oklab(scene(3).reshape(-1, 3))
    lab[:, 0] = 0.45 + lab[:, 0] * 0.5                                  # everything above L 0.45
    ref = np.clip(lm.oklab_to_rgb(lab), 0, 1).reshape(src.shape)
    look = lm.fit_look(ref, src, strength=1.0)
    s1 = np.percentile(lm.rgb_to_oklab(src.reshape(-1, 3))[:, 0], 1)
    assert look.lightness(np.array([s1]))[0] <= s1 + 0.06 + 1e-6
