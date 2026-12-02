// The grade math. This file is the single source of truth for color: the browser preview, the scopes, the LUT that
// Resolve applies on render and the LUT the ffmpeg fallback applies are all made from these functions.
//
// Values are display-referred code values (0 is black, 1 is white) in the timeline's color space, as in a
// non color managed DaVinci YRGB project. Nothing is clamped between nodes; the final output is clamped by the
// display or the encoder.
//
// Order inside one node: Temp/Tint, Offset, Lift, Gain, Gamma, Contrast around Pivot, Saturation, Custom curves, LUT.
// Nodes run in order (serial nodes); a bypassed node passes its input through.

export const LUMA = [0.2126, 0.7152, 0.0722];          // Rec. 709
export const DEFAULT_PIVOT = 0.435;

let nextId = 1;

export function identityCurve() {
  return [[0, 0], [1, 1]];
}

export function defaultNode(label = "") {
  return {
    id: nextId++,
    label,
    enabled: true,
    lift: [0, 0, 0, 0],      // r, g, b, master (the ring)
    gamma: [0, 0, 0, 0],
    gain: [1, 1, 1, 1],
    offset: [0, 0, 0, 0],
    contrast: 1,
    pivot: DEFAULT_PIVOT,
    sat: 50,                 // 50 is unchanged, as in Resolve
    temp: 0,                 // -2000 .. 2000
    tint: 0,                 // -100 .. 100
    curves: { y: identityCurve(), r: identityCurve(), g: identityCurve(), b: identityCurve() },
    lut: null,               // { name, size, data: Float32Array } (a parsed .cube) or null
  };
}

export function defaultGrade() {
  return { nodes: [defaultNode("01")], bypass: false };
}

export function cloneNode(n) {
  return {
    ...n,
    id: nextId++,
    lift: [...n.lift], gamma: [...n.gamma], gain: [...n.gain], offset: [...n.offset],
    curves: Object.fromEntries(Object.entries(n.curves).map(([k, v]) => [k, v.map((p) => [...p])])),
  };
}

// ---- custom curves: monotone cubic (Fritsch-Carlson), linear beyond the end points ----

const curveCache = new WeakMap();

function curveTables(pts) {
  let t = curveCache.get(pts);
  if (t) return t;
  const p = [...pts].sort((a, b) => a[0] - b[0]);
  const n = p.length;
  const xs = p.map((q) => q[0]);
  const ys = p.map((q) => q[1]);
  const d = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-9, xs[i + 1] - xs[i]));
  const m = new Array(n);
  if (n === 2) {
    m[0] = m[1] = d[0];
  } else {
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / d[i];
      const b = m[i + 1] / d[i];
      const s = a * a + b * b;
      if (s > 9) {
        const k = 3 / Math.sqrt(s);
        m[i] = k * a * d[i];
        m[i + 1] = k * b * d[i];
      }
    }
  }
  t = { xs, ys, m, identity: n === 2 && xs[0] === 0 && ys[0] === 0 && xs[1] === 1 && ys[1] === 1 };
  curveCache.set(pts, t);
  return t;
}

export function evalCurve(pts, x) {
  const t = curveTables(pts);
  if (t.identity) return x;
  const { xs, ys, m } = t;
  const n = xs.length;
  // the end points always sit at x = 0 and x = 1; values outside that pass through with slope 1
  if (x <= xs[0]) return ys[0] + (x - xs[0]);
  if (x >= xs[n - 1]) return ys[n - 1] + (x - xs[n - 1]);
  let i = 0;
  while (i < n - 2 && x > xs[i + 1]) i++;
  const h = xs[i + 1] - xs[i];
  const s = (x - xs[i]) / h;
  const s2 = s * s, s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * ys[i] + (s3 - 2 * s2 + s) * h * m[i] + (-2 * s3 + 3 * s2) * ys[i + 1]
    + (s3 - s2) * h * m[i + 1];
}

// ---- LUTs: a parsed .cube, sampled trilinearly ----

export function parseCube(text, name = "lut") {
  let size = 0;
  let dmin = [0, 0, 0], dmax = [1, 1, 1];
  const vals = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const up = line.toUpperCase();
    if (up.startsWith("LUT_3D_SIZE")) { size = parseInt(line.split(/\s+/)[1], 10); continue; }
    if (up.startsWith("DOMAIN_MIN")) { dmin = line.split(/\s+/).slice(1, 4).map(Number); continue; }
    if (up.startsWith("DOMAIN_MAX")) { dmax = line.split(/\s+/).slice(1, 4).map(Number); continue; }
    if (/^[A-Z_]/.test(up)) continue;      // TITLE, LUT_1D_SIZE (1D LUTs are not supported) and the like
    const v = line.split(/\s+/).map(Number);
    if (v.length >= 3 && v.every((x) => Number.isFinite(x))) vals.push(v[0], v[1], v[2]);
  }
  if (!size || vals.length !== size * size * size * 3) throw new Error(`${name}: not a 3D .cube LUT`);
  return { name, size, dmin, dmax, data: Float32Array.from(vals) };
}

export function sampleLut(lut, r, g, b, out) {
  const n = lut.size, d = lut.data;
  const c = [r, g, b];
  const i0 = [0, 0, 0], f = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    let x = (c[k] - lut.dmin[k]) / (lut.dmax[k] - lut.dmin[k]);
    x = Math.min(1, Math.max(0, x)) * (n - 1);
    const i = Math.min(n - 2, Math.floor(x));
    i0[k] = i;
    f[k] = x - i;
  }
  const at = (ri, gi, bi, ch) => d[((bi * n + gi) * n + ri) * 3 + ch];
  for (let ch = 0; ch < 3; ch++) {
    const [ri, gi, bi] = i0;
    const [fr, fg, fb] = f;
    const c00 = at(ri, gi, bi, ch) * (1 - fr) + at(ri + 1, gi, bi, ch) * fr;
    const c10 = at(ri, gi + 1, bi, ch) * (1 - fr) + at(ri + 1, gi + 1, bi, ch) * fr;
    const c01 = at(ri, gi, bi + 1, ch) * (1 - fr) + at(ri + 1, gi, bi + 1, ch) * fr;
    const c11 = at(ri, gi + 1, bi + 1, ch) * (1 - fr) + at(ri + 1, gi + 1, bi + 1, ch) * fr;
    const c0 = c00 * (1 - fg) + c10 * fg;
    const c1 = c01 * (1 - fg) + c11 * fg;
    out[ch] = c0 * (1 - fb) + c1 * fb;
  }
  return out;
}

// ---- one node ----

export function gammaExponent(g) {
  return Math.pow(2, -2 * g);
}

export function applyNode(n, rgb) {
  let [r, g, b] = rgb;
  // Temp/Tint: a white balance gain, warm is positive
  if (n.temp || n.tint) {
    const k = n.temp / 10000;
    const t = n.tint / 400;
    r *= 1 + k;
    b *= 1 - k;
    g *= 1 - t;
  }
  const c = [r, g, b];
  for (let i = 0; i < 3; i++) {
    let x = c[i] + n.offset[i] + n.offset[3];
    const L = n.lift[i] + n.lift[3];
    x = x + L * (1 - x);
    x *= n.gain[i] * n.gain[3];
    const e = gammaExponent(n.gamma[i] + n.gamma[3]);
    if (x > 0 && e !== 1) x = Math.pow(x, e);
    if (n.contrast !== 1) x = (x - n.pivot) * n.contrast + n.pivot;
    c[i] = x;
  }
  if (n.sat !== 50) {
    const y = LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2];
    const s = n.sat / 50;
    for (let i = 0; i < 3; i++) c[i] = y + (c[i] - y) * s;
  }
  const cv = n.curves;
  for (let i = 0; i < 3; i++) {
    c[i] = evalCurve(cv.y, c[i]);
    c[i] = evalCurve(cv["rgb"[i]], c[i]);
  }
  if (n.lut) sampleLut(n.lut, c[0], c[1], c[2], c);
  return c;
}

export function applyGrade(grade, rgb) {
  if (grade.bypass) return [...rgb];
  let c = [...rgb];
  for (const n of grade.nodes) if (n.enabled) c = applyNode(n, c);
  return c;
}

// ---- baking: the whole node chain as a 3D LUT ----

export function bakeLut(grade, size = 33) {
  const data = new Float32Array(size * size * size * 3);
  let o = 0;
  const s = size - 1;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const c = applyGrade(grade, [r / s, g / s, b / s]);
        data[o++] = c[0];
        data[o++] = c[1];
        data[o++] = c[2];
      }
  return { size, data, dmin: [0, 0, 0], dmax: [1, 1, 1], name: "baked" };
}

export function cubeText(lut, title = "Web editor grade") {
  const lines = [`TITLE "${title.replace(/"/g, "")}"`, `LUT_3D_SIZE ${lut.size}`, "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0"];
  const d = lut.data;
  for (let i = 0; i < d.length; i += 3) lines.push(`${d[i].toFixed(6)} ${d[i + 1].toFixed(6)} ${d[i + 2].toFixed(6)}`);
  return lines.join("\n") + "\n";
}

// ---- the primaries of one node as an ASC CDL (slope, offset, power, saturation) ----
// A CDL cannot hold lift, contrast or curves exactly. This is a least squares fit of the node's primaries on a grey
// ramp per channel, so the node can be tweaked in Resolve; the render itself always uses the baked LUT.

export function nodeCdl(n) {
  const p = { ...n, lut: null, curves: { y: identityCurve(), r: identityCurve(), g: identityCurve(), b: identityCurve() } };
  const slope = [], offset = [], power = [];
  for (let ch = 0; ch < 3; ch++) {
    // fit out = (x*s + o)^p by trying powers and solving s, o by least squares in the linearised space
    let best = null;
    for (let pw = 0.3; pw <= 3.0001; pw += 0.01) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0, k = 0;
      for (let i = 0; i <= 32; i++) {
        const x = i / 32;
        const y = applyNodeNoSat(p, x, ch);
        if (y <= 0) continue;
        const yl = Math.pow(y, 1 / pw);
        sx += x; sy += yl; sxx += x * x; sxy += x * yl; k++;
      }
      if (k < 4) continue;
      const s = (k * sxy - sx * sy) / Math.max(1e-12, k * sxx - sx * sx);
      const o = (sy - s * sx) / k;
      let err = 0;
      for (let i = 0; i <= 32; i++) {
        const x = i / 32;
        const y = applyNodeNoSat(p, x, ch);
        const v = Math.pow(Math.max(0, x * s + o), pw);
        err += (v - y) * (v - y);
      }
      if (!best || err < best.err) best = { s, o, pw, err };
    }
    best = best || { s: 1, o: 0, pw: 1 };
    slope.push(best.s); offset.push(best.o); power.push(best.pw);
  }
  return { slope, offset, power, sat: n.sat / 50 };
}

function applyNodeNoSat(n, x, ch) {
  const q = { ...n, sat: 50 };
  return applyNode(q, [x, x, x])[ch];
}

// ---- serialising a grade for the server (LUTs by name, the baked cube carried separately) ----

export function gradeToJSON(grade) {
  return {
    bypass: grade.bypass,
    nodes: grade.nodes.map((n) => ({
      label: n.label, enabled: n.enabled, lift: n.lift, gamma: n.gamma, gain: n.gain, offset: n.offset,
      contrast: n.contrast, pivot: n.pivot, sat: n.sat, temp: n.temp, tint: n.tint, curves: n.curves,
      lut: n.lut ? n.lut.name : null,
    })),
  };
}

export function gradeFromJSON(j, luts = {}) {
  const g = defaultGrade();
  g.bypass = !!j.bypass;
  g.nodes = (j.nodes || []).map((x) => {
    const n = defaultNode(x.label || "");
    for (const k of ["enabled", "lift", "gamma", "gain", "offset", "contrast", "pivot", "sat", "temp", "tint", "curves"])
      if (x[k] !== undefined) n[k] = structuredClone(x[k]);
    n.lut = x.lut && luts[x.lut] ? luts[x.lut] : null;
    return n;
  });
  if (!g.nodes.length) g.nodes = [defaultNode("01")];
  return g;
}

export function isIdentity(grade) {
  if (grade.bypass) return true;
  return grade.nodes.every((n) => !n.enabled || (
    n.lift.every((v) => v === 0) && n.gamma.every((v) => v === 0) && n.gain.every((v) => v === 1)
    && n.offset.every((v) => v === 0) && n.contrast === 1 && n.sat === 50 && !n.temp && !n.tint && !n.lut
    && Object.values(n.curves).every((c) => curveTables(c).identity)));
}
