// Text drawn on a canvas the way the render draws it with ffmpeg's drawtext: centered on (x, y) as fractions of the
// frame, the ink box of the text centered there, an optional box behind it padded by 0.3 x the size.

export const FONT_FAMILY = {
  sans: "Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif",
  serif: "'Times New Roman', 'Liberation Serif', 'DejaVu Serif', serif",
  mono: "Consolas, 'Liberation Mono', 'DejaVu Sans Mono', monospace",
};

export const DEFAULT_TITLE = () => ({ text: "Title", font: "sans", bold: true, size: 96, color: "#ffffff", x: 0.5, y: 0.5,
  bg: null, bgOpacity: 0.6, fadeIn: 0, fadeOut: 0 });

function rgba(hex, a) {
  const h = (hex || "#000000").replace("#", "");
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
}

// ctx is a canvas of the frame drawn at `scale` (canvas pixels per timeline pixel); W, H: the timeline size
export function drawText(ctx, t, W, H, scale, { x = t.x, y = t.y, alpha = 1 } = {}) {
  const size = t.size * scale;
  ctx.save();
  ctx.font = `${t.bold ? "bold " : ""}${size}px ${FONT_FAMILY[t.font] || FONT_FAMILY.sans}`;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  const lines = String(t.text || "").split("\n");
  const ms = lines.map((l) => ctx.measureText(l || " "));
  const asc = Math.max(...ms.map((m) => m.actualBoundingBoxAscent || size * 0.72));
  const desc = Math.max(...ms.map((m) => m.actualBoundingBoxDescent || 0));
  const lineH = asc + desc + size * 0.2;
  const tw = Math.max(...ms.map((m) => m.width));
  const th = asc + desc + (lines.length - 1) * lineH;
  const cx = x * W * scale, cy = y * H * scale;
  const left = cx - tw / 2, top = cy - th / 2;
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  if (t.bg) {
    const pad = Math.max(1, Math.round(t.size * 0.3)) * scale;
    ctx.fillStyle = rgba(t.bg, t.bgOpacity ?? 0.6);
    ctx.fillRect(left - pad, top - pad, tw + 2 * pad, th + 2 * pad);
  }
  ctx.fillStyle = t.color || "#ffffff";
  lines.forEach((l, i) => {
    const w = ms[i].width;
    ctx.fillText(l, lines.length > 1 ? cx - w / 2 : left, top + asc + i * lineH);
  });
  ctx.restore();
}

// a title clip's picture: a transparent canvas the size of the frame (at `scale`)
export function renderTitle(canvas, t, W, H, scale) {
  const w = Math.max(2, Math.round(W * scale)), h = Math.max(2, Math.round(H * scale));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  drawText(ctx, t, W, H, scale);
  return canvas;
}
