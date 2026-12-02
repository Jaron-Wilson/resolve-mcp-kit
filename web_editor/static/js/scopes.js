// Scopes from the graded picture (read back small from the viewer): waveform (luma), RGB parade, vectorscope and
// histogram. Code values 0..1023 style graticules, like the scopes colorists use.

import { LUMA } from "./grade.js";

const BG = "#0a0a0b";
const GRID = "rgba(140,140,150,0.28)";
const LABEL = "rgba(170,170,180,0.75)";

function prep(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(10, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(10, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, w, h);
  return { ctx, w, h, dpr };
}

// density image: counts [cols x rows] -> pixels with a color
function densityImage(ctx, counts, cols, rows, x0, y0, w, h, rgb, gain) {
  const img = ctx.createImageData(cols, rows);
  const d = img.data;
  for (let i = 0; i < cols * rows; i++) {
    const v = counts[i];
    if (!v) continue;
    const a = Math.min(1, Math.log1p(v * gain) / 2.2);
    d[i * 4] = rgb[0]; d[i * 4 + 1] = rgb[1]; d[i * 4 + 2] = rgb[2]; d[i * 4 + 3] = Math.round(a * 255);
  }
  const tmp = new OffscreenCanvas(cols, rows);
  tmp.getContext("2d").putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.globalCompositeOperation = "lighter";
  ctx.drawImage(tmp, x0, y0, w, h);
  ctx.globalCompositeOperation = "source-over";
}

function levelGrid(ctx, x0, y0, w, h, dpr) {
  ctx.strokeStyle = GRID;
  ctx.fillStyle = LABEL;
  ctx.lineWidth = 1;
  ctx.font = `${9 * dpr}px ui-monospace, Consolas, monospace`;
  for (const v of [0, 128, 256, 384, 512, 640, 768, 896, 1023]) {
    const y = Math.round(y0 + h - (v / 1023) * h) + 0.5;
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x0 + w, y); ctx.stroke();
    ctx.fillText(String(v), 2 * dpr, Math.max(9 * dpr, y - 2));
  }
}

function at(px, w, h, x, y, bottomUp) {
  const row = bottomUp ? h - 1 - y : y;
  return (row * w + x) * 4;
}

export function waveform(canvas, img, mode = "luma") {
  const { ctx, w, h, dpr } = prep(canvas);
  if (!img) return;
  const rows = 256;
  const pad = 26 * dpr;
  const parts = mode === "parade" ? 3 : 1;
  const colsEach = img.w;
  const W = (w - pad - 4) / parts;
  levelGrid(ctx, pad, 4, w - pad - 4, h - 8, dpr);
  const colors = mode === "parade" ? [[255, 70, 60], [70, 230, 90], [70, 130, 255]] : [[150, 240, 160]];
  for (let p = 0; p < parts; p++) {
    const counts = new Uint32Array(colsEach * rows);
    for (let y = 0; y < img.h; y++)
      for (let x = 0; x < img.w; x++) {
        const i = at(img.px, img.w, img.h, x, y, img.bottomUp);
        let v;
        if (mode === "parade") v = img.px[i + p];
        else v = LUMA[0] * img.px[i] + LUMA[1] * img.px[i + 1] + LUMA[2] * img.px[i + 2];
        const r = rows - 1 - Math.min(rows - 1, Math.round(v));
        counts[r * colsEach + x]++;
      }
    densityImage(ctx, counts, colsEach, rows, pad + p * W + (p ? 2 : 0), 4, W - 2, h - 8, colors[p], 220 / img.h);
  }
}

export function vectorscope(canvas, img) {
  const { ctx, w, h, dpr } = prep(canvas);
  const R = Math.min(w, h) / 2 - 8 * dpr;
  const cx = w / 2, cy = h / 2;
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
  // 75% color targets and the skin tone line
  ctx.font = `${9 * dpr}px ui-monospace, Consolas, monospace`;
  ctx.fillStyle = LABEL;
  const targets = { R: [0.75, 0, 0], Yl: [0.75, 0.75, 0], G: [0, 0.75, 0], Cy: [0, 0.75, 0.75], B: [0, 0, 0.75], Mg: [0.75, 0, 0.75] };
  for (const [name, c] of Object.entries(targets)) {
    const [u, v] = cbcr(c[0], c[1], c[2]);
    const x = cx + u * 2 * R, y = cy - v * 2 * R;
    ctx.strokeRect(x - 4 * dpr, y - 4 * dpr, 8 * dpr, 8 * dpr);
    ctx.fillText(name, x + 6 * dpr, y - 5 * dpr);
  }
  const skin = (123 * Math.PI) / 180;
  ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(skin) * R, cy - Math.sin(skin) * R); ctx.stroke();
  if (!img) return;
  const N = 256;
  const counts = new Uint32Array(N * N);
  for (let y = 0; y < img.h; y++)
    for (let x = 0; x < img.w; x++) {
      const i = at(img.px, img.w, img.h, x, y, img.bottomUp);
      const [u, v] = cbcr(img.px[i] / 255, img.px[i + 1] / 255, img.px[i + 2] / 255);
      const gx = Math.round((u + 0.5) * (N - 1));
      const gy = Math.round((0.5 - v) * (N - 1));
      if (gx >= 0 && gx < N && gy >= 0 && gy < N) counts[gy * N + gx]++;
    }
  densityImage(ctx, counts, N, N, cx - R, cy - R, 2 * R, 2 * R, [170, 240, 180], 40 / img.h);
}

export function histogram(canvas, img) {
  const { ctx, w, h, dpr } = prep(canvas);
  ctx.strokeStyle = GRID;
  for (let k = 0; k <= 4; k++) {
    const x = Math.round((k / 4) * (w - 1)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  if (!img) return;
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < img.w * img.h; i++)
    for (let c = 0; c < 3; c++) bins[c][img.px[i * 4 + c]]++;
  let max = 1;
  for (const b of bins) for (let i = 1; i < 255; i++) max = Math.max(max, b[i]);
  const cols = ["rgba(255,80,70,0.55)", "rgba(80,230,100,0.55)", "rgba(80,140,255,0.55)"];
  ctx.globalCompositeOperation = "lighter";
  for (let c = 0; c < 3; c++) {
    ctx.fillStyle = cols[c];
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < 256; i++) ctx.lineTo((i / 255) * w, h - Math.min(1, bins[c][i] / max) * (h - 6 * dpr));
    ctx.lineTo(w, h);
    ctx.fill();
  }
  ctx.globalCompositeOperation = "source-over";
}

export function cbcr(r, g, b) {
  const y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
  return [(b - y) / 1.8556, (r - y) / 1.5748];
}

export function drawScope(kind, canvas, img) {
  if (!canvas || canvas.clientWidth === 0) return;
  if (kind === "waveform") waveform(canvas, img, "luma");
  else if (kind === "parade") waveform(canvas, img, "parade");
  else if (kind === "vectorscope") vectorscope(canvas, img);
  else if (kind === "histogram") histogram(canvas, img);
}
