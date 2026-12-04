// The Color page: serial node graph, primaries wheels, custom curves, LUT list, clip strip.

import { defaultNode, evalCurve, identityCurve, gradeToJSON, gradeFromJSON, LUMA, DEFAULT_PIVOT } from "./grade.js";
import { $, $$, el, scrub, contextMenu, dialog, toast } from "./ui.js";
import { icon } from "./icons.js";
import { cbcr } from "./scopes.js";

const SOON = {
  match: ["Color Match", "Matching a shot to a chart is coming."],
  hdr: ["HDR", "HDR zone wheels are coming."],
  rgbmixer: ["RGB Mixer", "The RGB mixer is coming."],
  motion: ["Motion Effects", "Temporal and spatial noise reduction and motion blur are coming."],
  warper: ["Color Warper", "The hue and saturation mesh is coming."],
  qualifier: ["Qualifier", "HSL and RGB keying to isolate a color is coming."],
  window: ["Window", "Power windows (shapes that limit a node) are coming."],
  tracker: ["Tracker", "Tracking windows across the shot is coming."],
  magicmask: ["Magic Mask", "Object masks are coming."],
  blur: ["Blur", "Blur, sharpen and mist are coming."],
  key: ["Key", "Key input and output gain are coming."],
  sizing: ["Sizing", "Node sizing is coming. Clip position, zoom, rotation and crop are in the Edit page Inspector."],
  keyframes: ["Keyframes", "Animating a grade over time is coming."],
};

const WHEELS = [
  { key: "lift", title: "Lift", neutral: 0, scale: 0.15, ring: 0.0015, show: (v) => v, digits: 2 },
  { key: "gamma", title: "Gamma", neutral: 0, scale: 0.15, ring: 0.0015, show: (v) => v, digits: 2 },
  { key: "gain", title: "Gain", neutral: 1, scale: 0.3, ring: 0.003, show: (v) => v, digits: 2 },
  { key: "offset", title: "Offset", neutral: 0, scale: 0.15, ring: 0.0008, show: (v) => 25 + v * 100, digits: 2,
    parse: (d) => (d - 25) / 100 },
];

function chromaToRgb(u, v) {
  return [1.5748 * v, -0.1873 * u - 0.4681 * v, 1.8556 * u];
}

export class ColorPage {
  constructor(app) {
    this.app = app;
    this.curveCh = "y";
    this.buildPrimaries();
    this.buildCurves();
    for (const b of $$(".palette .ptabs button[data-pal]")) {
      // the label in its own span, so a narrow palette can show icons only (see .palette in the stylesheet)
      for (const n of [...b.childNodes]) {
        if (n.nodeType !== 3 || !n.textContent.trim()) continue;
        b.title = n.textContent.trim();
        b.insertBefore(el("span", { class: "lbl" }, n.textContent), n);
        b.removeChild(n);
      }
      if (b.hasAttribute("data-soon")) b.title += " (coming)";
      b.addEventListener("click", () => this.showPalette(b.closest(".palette"), b.dataset.pal));
    }
  }

  node() { return this.app.currentNode(); }

  changed(commit = false) { this.app.gradeChanged(commit); }

  // each palette panel has its own tabs; a tab that is not in this version shows what is coming instead of a palette
  showPalette(panel, name) {
    const soon = SOON[name];
    $$(".ptabs button[data-pal]", panel).forEach((b) => b.classList.toggle("on", b.dataset.pal === name));
    $$(".pal", panel).forEach((p) => p.classList.toggle("hidden", p.dataset.palBody !== (soon ? "soon" : name)));
    $$("[data-pal-tools]", panel).forEach((t) => t.classList.toggle("hidden", t.dataset.palTools !== name));
    if (soon) {
      const body = $("[data-pal-body=soon]", panel);
      body.innerHTML = "";
      body.append(el("div", { class: "soon-card" }, el("div", { class: "sic", html: icon(name === "magicmask" ? "magicmask" : name === "keyframes" ? "keyframes" : $(`button[data-pal=${name}] i`, panel)?.dataset.icon || "info") }),
        el("b", {}, soon[0]), el("span", { class: "badge" }, "Coming"), el("span", {}, soon[1]),
        el("span", {}, "The grade on this node is not changed. Primaries, Curves and LUTs work today.")));
    }
    this.app.drawScopes(true);
    this.refresh();
  }

  // ---- primaries ----

  buildPrimaries() {
    const root = $("#primaries");
    root.innerHTML = "";
    const bar = el("div", { class: "prim-bar" });
    const kv = (label, get, set, o) => el("span", { class: "kv" }, label,
      this.reg(scrub({ get, set: (v) => { set(v); this.changed(); }, commit: () => this.changed(true), ...o })));
    this.scrubs = [];
    const N = () => this.node() || {};
    bar.append(
      el("span", { class: "ptitle" }, "Primaries - Color Wheels"),
      kv("Temp", () => N().temp ?? 0, (v) => { if (this.node()) this.node().temp = v; }, { step: 5, min: -2000, max: 2000, digits: 1, def: 0 }),
      kv("Tint", () => N().tint ?? 0, (v) => { if (this.node()) this.node().tint = v; }, { step: 0.25, min: -100, max: 100, digits: 2, def: 0 }),
      kv("Contrast", () => N().contrast ?? 1, (v) => { if (this.node()) this.node().contrast = v; }, { step: 0.002, min: 0, max: 2, digits: 3, def: 1 }),
      kv("Pivot", () => N().pivot ?? DEFAULT_PIVOT, (v) => { if (this.node()) this.node().pivot = v; }, { step: 0.001, min: 0, max: 1, digits: 3, def: DEFAULT_PIVOT }),
    );
    root.append(bar);
    const wheels = el("div", { class: "wheels" });
    this.wheelEls = WHEELS.map((w) => this.makeWheel(w));
    wheels.append(...this.wheelEls.map((x) => x.root));
    root.append(wheels);
    const bar2 = el("div", { class: "prim-bar" });
    bar2.append(kv("Saturation", () => N().sat ?? 50, (v) => { if (this.node()) this.node().sat = v; }, { step: 0.2, min: 0, max: 100, digits: 2, def: 50 }));
    bar2.append(el("span", { style: "color:var(--faint);margin-left:auto" }, "Drag a wheel or the ring under it. Shift for fine, double-click to reset."));
    root.append(bar2);
  }

  reg(s) { this.scrubs.push(s); return s; }

  makeWheel(w) {
    const root = el("div", { class: "wheel" });
    const reset = el("button", { title: `Reset ${w.title}`, html: icon("reset"), style: "width:13px;height:13px" });
    root.append(el("div", { class: "wtitle" }, el("span", {}, w.title), reset));
    const disc = el("canvas", { class: "disc", width: 300, height: 300 });
    const ring = el("div", { class: "ring", title: `${w.title} master: drag left or right` });
    const vals = el("div", { class: "vals" });
    root.append(disc, ring, vals);
    const vget = (i) => { const n = this.node(); return n ? n[w.key][i] : w.neutral; };
    const vset = (i, v) => { const n = this.node(); if (n) n[w.key][i] = v; };
    const labels = ["Y", "R", "G", "B"];
    const idx = [3, 0, 1, 2];
    for (let k = 0; k < 4; k++) {
      const i = idx[k];
      const s = scrub({
        get: () => w.show(vget(i)),
        set: (d) => { vset(i, w.parse ? w.parse(d) : d); this.changed(); },
        commit: () => this.changed(true),
        step: w.key === "offset" ? 0.05 : 0.002, digits: 2, def: w.show(w.neutral),
      });
      this.reg(s);
      vals.append(s);
    }
    for (const l of labels) vals.append(el("div", { class: `lab ${l.toLowerCase()}` }, l));
    const doReset = () => {
      const n = this.node();
      if (!n) return;
      n[w.key] = [w.neutral, w.neutral, w.neutral, w.neutral];
      this.changed(true);
    };
    reset.addEventListener("click", doReset);
    disc.addEventListener("dblclick", () => {
      const n = this.node();
      if (!n) return;
      for (let i = 0; i < 3; i++) n[w.key][i] = w.neutral;
      this.changed(true);
    });
    ring.addEventListener("dblclick", () => { const n = this.node(); if (n) { n[w.key][3] = w.neutral; this.changed(true); } });
    // puck drag
    let drag = null;
    disc.addEventListener("pointerdown", (e) => {
      const n = this.node();
      if (!n || e.button !== 0) return;
      disc.setPointerCapture(e.pointerId);
      const d0 = [0, 1, 2].map((i) => n[w.key][i] - w.neutral);
      const y0 = LUMA[0] * d0[0] + LUMA[1] * d0[1] + LUMA[2] * d0[2];
      const [u0, v0] = cbcr(d0[0], d0[1], d0[2]);
      drag = { x: e.clientX, y: e.clientY, u0, v0, y0, R: disc.clientWidth / 2 };
    });
    disc.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const n = this.node();
      const k = (e.shiftKey ? 0.15 : 1) * w.scale * 0.5 / drag.R;
      const u = drag.u0 + (e.clientX - drag.x) * k;
      const v = drag.v0 - (e.clientY - drag.y) * k;
      const c = chromaToRgb(u, v);
      for (let i = 0; i < 3; i++) n[w.key][i] = w.neutral + drag.y0 + c[i];
      this.changed();
    });
    disc.addEventListener("pointerup", () => { if (drag) this.changed(true); drag = null; });
    let rdrag = null;
    ring.addEventListener("pointerdown", (e) => {
      const n = this.node();
      if (!n || e.button !== 0) return;
      ring.setPointerCapture(e.pointerId);
      rdrag = { x: e.clientX, v: n[w.key][3] };
    });
    ring.addEventListener("pointermove", (e) => {
      if (!rdrag) return;
      const n = this.node();
      n[w.key][3] = rdrag.v + (e.clientX - rdrag.x) * w.ring * (e.shiftKey ? 0.15 : 1);
      ring.style.backgroundPosition = `${e.clientX - rdrag.x}px 0`;
      this.changed();
    });
    ring.addEventListener("pointerup", () => { if (rdrag) this.changed(true); rdrag = null; });
    return { root, disc, w, draw: () => this.drawWheel(disc, w) };
  }

  drawWheel(disc, w) {
    const ctx = disc.getContext("2d");
    const S = disc.width, R = S / 2 - 8, c = S / 2;
    ctx.clearRect(0, 0, S, S);
    // a muted hue ring placed the way a vectorscope shows hues
    const steps = 72;
    for (let i = 0; i < steps; i++) {
      const a0 = (i / steps) * Math.PI * 2, a1 = ((i + 1.05) / steps) * Math.PI * 2;
      const u = Math.cos((a0 + a1) / 2) * 0.35, v = Math.sin((a0 + a1) / 2) * 0.35;
      const rgb = chromaToRgb(u, v).map((x) => Math.round(Math.min(1, Math.max(0, 0.45 + x)) * 255));
      ctx.strokeStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.arc(c, c, R, -a1, -a0);
      ctx.stroke();
    }
    ctx.fillStyle = "#18181b";
    ctx.beginPath(); ctx.arc(c, c, R - 4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "rgba(150,150,160,0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(c - R + 6, c); ctx.lineTo(c + R - 6, c); ctx.moveTo(c, c - R + 6); ctx.lineTo(c, c + R - 6); ctx.stroke();
    ctx.beginPath(); ctx.arc(c, c, (R - 4) / 2, 0, Math.PI * 2); ctx.stroke();
    const n = this.node();
    let px = c, py = c;
    if (n) {
      const d = [0, 1, 2].map((i) => n[w.key][i] - w.neutral);
      const [u, v] = cbcr(d[0], d[1], d[2]);
      let x = (u / (w.scale * 0.5)), y = (v / (w.scale * 0.5));
      const m = Math.hypot(x, y);
      if (m > 1) { x /= m; y /= m; }
      px = c + x * (R - 6); py = c - y * (R - 6);
    }
    ctx.strokeStyle = "#e8e8ec";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(px, py, 7, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(px - 3, py); ctx.lineTo(px + 3, py); ctx.moveTo(px, py - 3); ctx.lineTo(px, py + 3); ctx.stroke();
  }

  // ---- curves ----

  buildCurves() {
    const root = $("#curves");
    root.innerHTML = "";
    const cv = el("canvas", { width: 520, height: 520, style: "width:220px;height:220px" });
    this.curveCanvas = cv;
    const chs = el("div", { class: "chs" });
    for (const ch of ["y", "r", "g", "b"]) {
      chs.append(el("button", { "data-ch": ch, class: ch === this.curveCh ? "on" : "", onclick: () => {
        this.curveCh = ch;
        $$(".chs button", root).forEach((b) => b.classList.toggle("on", b.dataset.ch === ch));
        this.drawCurves();
      } }, ch.toUpperCase()));
    }
    const side = el("div", { class: "curve-side" }, el("div", {}, "Custom"), chs,
      el("button", { onclick: () => { const n = this.node(); if (n) { n.curves[this.curveCh] = identityCurve(); this.changed(true); } } }, "Reset curve"),
      el("p", {}, "Click the curve to add a point, drag to move it, right-click or double-click a point to delete it. Y changes all three channels."));
    root.append(cv, side);
    let drag = null;
    const pos = (e) => {
      const r = cv.getBoundingClientRect();
      return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height))];
    };
    const hit = (pts, p) => pts.findIndex((q) => Math.abs(q[0] - p[0]) < 0.03 && Math.abs(q[1] - p[1]) < 0.04);
    cv.addEventListener("pointerdown", (e) => {
      const n = this.node();
      if (!n) return;
      const p = pos(e);
      let pts = n.curves[this.curveCh].map((q) => [...q]);
      let i = hit(pts, p);
      if (e.button === 2) {
        if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); n.curves[this.curveCh] = pts; this.changed(true); }
        return;
      }
      if (i < 0) {
        pts.push([p[0], evalCurve(n.curves[this.curveCh], p[0])]);
        pts.sort((a, b) => a[0] - b[0]);
        i = pts.findIndex((q) => q[0] === p[0]);
      }
      n.curves[this.curveCh] = pts;
      drag = { i };
      cv.setPointerCapture(e.pointerId);
      this.changed();
    });
    cv.addEventListener("contextmenu", (e) => e.preventDefault());
    cv.addEventListener("dblclick", (e) => {
      const n = this.node();
      if (!n) return;
      const pts = n.curves[this.curveCh].map((q) => [...q]);
      const i = hit(pts, pos(e));
      if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); n.curves[this.curveCh] = pts; this.changed(true); }
    });
    cv.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const n = this.node();
      const pts = n.curves[this.curveCh].map((q) => [...q]);
      const p = pos(e);
      const i = drag.i;
      if (i === 0) pts[0] = [0, p[1]];
      else if (i === pts.length - 1) pts[i] = [1, p[1]];
      else pts[i] = [Math.min(pts[i + 1][0] - 0.01, Math.max(pts[i - 1][0] + 0.01, p[0])), p[1]];
      n.curves[this.curveCh] = pts;      // a new array each move, so cached tables are rebuilt
      this.changed();
    });
    cv.addEventListener("pointerup", () => { if (drag) this.changed(true); drag = null; });
  }

  sizeCurves() {
    const cv = this.curveCanvas;
    const box = $("#curves");
    if (!cv || !box || !box.clientHeight) return;
    const size = Math.round(Math.max(120, Math.min(420, box.clientHeight - 14, box.clientWidth - 200)));
    if (cv.style.width !== `${size}px`) { cv.style.width = cv.style.height = `${size}px`; cv.width = cv.height = size * 2; }
  }

  drawCurves() {
    const cv = this.curveCanvas;
    if (!cv) return;
    this.sizeCurves();
    const ctx = cv.getContext("2d");
    const S = cv.width;
    ctx.fillStyle = "#141416";
    ctx.fillRect(0, 0, S, S);
    ctx.strokeStyle = "rgba(150,150,160,0.18)";
    ctx.lineWidth = 1;
    for (let k = 1; k < 4; k++) {
      const p = Math.round((k / 4) * S) + 0.5;
      ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, S); ctx.moveTo(0, p); ctx.lineTo(S, p); ctx.stroke();
    }
    ctx.beginPath(); ctx.moveTo(0, S); ctx.lineTo(S, 0); ctx.stroke();
    const n = this.node();
    if (!n) return;
    const colors = { y: "#dcdce0", r: "#e0574e", g: "#5ccf6a", b: "#5b8fe8" };
    for (const ch of ["r", "g", "b", "y"]) {
      const pts = n.curves[ch];
      const on = ch === this.curveCh;
      ctx.strokeStyle = colors[ch];
      ctx.globalAlpha = on ? 1 : 0.35;
      ctx.lineWidth = (on ? 3 : 1.5) * (S / 520);
      ctx.beginPath();
      for (let i = 0; i <= 256; i++) {
        const x = i / 256, y = evalCurve(pts, x);
        const X = x * S, Y = S - Math.min(1.05, Math.max(-0.05, y)) * S;
        i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
      }
      ctx.stroke();
      if (on) {
        ctx.fillStyle = colors[ch];
        for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x * S, S - y * S, S / 70, 0, Math.PI * 2); ctx.fill(); }
      }
    }
    ctx.globalAlpha = 1;
  }

  // ---- nodes ----

  drawNodes() {
    const root = $("#nodes");
    if (!root) return;
    const clip = this.app.currentClip();
    root.innerHTML = "";
    if (!clip) { root.append(el("div", { class: "empty" }, "Put a clip on the timeline (Edit page) to grade it.")); $("#node-name").textContent = ""; return; }
    const g = clip.grade;
    const m = this.app.media[clip.media] || {};
    // node boxes: a label strip with the number, the clip's picture, an input on the left and an output on the right
    const NW = 98, NH = 72, LAB = 15, GAP = 40, X0 = 60;
    const H = Math.max(150, root.clientHeight - 4);
    const Y0 = Math.max(30, Math.round(H * 0.36 - NH / 2));
    const width = Math.max(X0 + g.nodes.length * (NW + GAP) + 50, root.clientWidth - 2);
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", width);
    svg.setAttribute("height", H);
    const mk = (tag, attrs, parent = svg) => {
      const e = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      parent.append(e);
      return e;
    };
    const cy = Y0 + LAB + (NH - LAB) / 2;
    const outX = width - 24;
    // the clip's source on the left edge and the output on the right edge
    const io = (x, label) => {
      const gr = mk("g", { class: "node-io", transform: `translate(${x},${cy - 9})` });
      mk("rect", { x: 0, y: 0, width: 22, height: 18, rx: 4 }, gr);
      const t = mk("text", { x: 11, y: 12.5, "text-anchor": "middle" }, gr);
      t.textContent = label;
    };
    io(2, "IN");
    io(outX, "OUT");
    let px = 24;
    g.nodes.forEach((n, i) => {
      const x = X0 + i * (NW + GAP);
      mk("path", { d: `M${px},${cy} C${px + 20},${cy} ${x - 20},${cy} ${x - 4},${cy}`, class: "node-link" });
      px = x + NW + 4;
    });
    mk("path", { d: `M${px},${cy} C${px + 20},${cy} ${outX - 20},${cy} ${outX},${cy}`, class: "node-link" });
    g.nodes.forEach((n, i) => {
      const x = X0 + i * (NW + GAP);
      const grp = mk("g", { class: `node-box${i === this.app.state.nodeIndex ? " sel" : ""}${n.enabled ? "" : " off"}`,
        transform: `translate(${x},${Y0})` });
      mk("rect", { class: "body", x: 0, y: 0, width: NW, height: NH, rx: 5 }, grp);
      mk("rect", { class: "lab", x: 1, y: 1, width: NW - 2, height: LAB, rx: 4 }, grp);
      if (m.thumb_url) mk("image", { href: m.thumb_url, x: 6, y: LAB + 5, width: NW - 12, height: NH - LAB - 10, preserveAspectRatio: "xMidYMid slice" }, grp);
      // inputs: picture (green) and key (blue); outputs the same
      mk("path", { d: `M-5,${cy - Y0 - 5} L1,${cy - Y0} L-5,${cy - Y0 + 5} Z`, class: "node-port-in" }, grp);
      mk("path", { d: `M-5,${NH - 12} L1,${NH - 8} L-5,${NH - 4} Z`, class: "node-port-key" }, grp);
      mk("path", { d: `M${NW - 1},${cy - Y0 - 5} L${NW + 5},${cy - Y0} L${NW - 1},${cy - Y0 + 5} Z`, class: "node-port-out" }, grp);
      mk("path", { d: `M${NW - 1},${NH - 12} L${NW + 5},${NH - 8} L${NW - 1},${NH - 4} Z`, class: "node-port-key" }, grp);
      const t1 = mk("text", { x: 6, y: 11.5, class: "num" }, grp);
      t1.textContent = String(i + 1).padStart(2, "0");
      const t2 = mk("text", { x: 24, y: 11.5 }, grp);
      t2.textContent = (n.label && n.label !== String(i + 1).padStart(2, "0") ? n.label : "").slice(0, 11);
      const tags = [];
      if (!n.enabled) tags.push("off");
      if (n.lut) tags.push("LUT");
      if (Object.values(n.curves).some((c) => c.length > 2 || c[0][1] !== 0 || c[c.length - 1][1] !== 1)) tags.push("curves");
      if (tags.length) {
        const t3 = mk("text", { x: NW / 2, y: NH + 12, class: "tags", "text-anchor": "middle" }, grp);
        t3.textContent = tags.join(" · ");
      }
      grp.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        this.app.selectNode(i);
        const sx = e.clientX;
        let moved = 0;
        const mv = (ev) => {
          moved = ev.clientX - sx;
          grp.setAttribute("transform", `translate(${x + moved},${Y0})`);
        };
        const up = () => {
          window.removeEventListener("pointermove", mv);
          window.removeEventListener("pointerup", up);
          const j = Math.max(0, Math.min(g.nodes.length - 1, Math.round(i + moved / (NW + GAP))));
          if (j !== i) {
            const [nd] = g.nodes.splice(i, 1);
            g.nodes.splice(j, 0, nd);
            this.app.state.nodeIndex = j;
            this.changed(true);
          } else this.drawNodes();
        };
        window.addEventListener("pointermove", mv);
        window.addEventListener("pointerup", up);
      });
      grp.addEventListener("dblclick", () => this.renameNode(i));
      grp.addEventListener("contextmenu", (e) => { e.preventDefault(); this.app.selectNode(i); this.nodeMenu(e.clientX, e.clientY); });
    });
    svg.addEventListener("contextmenu", (e) => { if (e.target === svg) { e.preventDefault(); this.nodeMenu(e.clientX, e.clientY); } });
    root.append(svg);
    $("#node-name").textContent = this.node() ? `Node ${String(this.app.state.nodeIndex + 1).padStart(2, "0")}${this.node().label ? " " + this.node().label : ""}` : "";
  }

  nodeMenu(x, y) {
    contextMenu(x, y, [
      { label: "Add Serial Node", key: "Alt+S", run: () => this.addNode(true) },
      { label: "Add Serial Node Before", key: "Shift+S", run: () => this.addNode(false) },
      "-",
      { label: "Enable / Disable Node", key: "Ctrl+D", run: () => this.toggleNode() },
      { label: "Node Label", run: () => this.renameNode(this.app.state.nodeIndex) },
      { label: "Reset Node Grade", run: () => this.resetNode() },
      { label: "Delete Node", key: "Delete", run: () => this.deleteNode() },
      "-",
      { label: "Reset All Grades and Nodes", run: () => this.resetAll() },
    ]);
  }

  addNode(after = true) {
    const clip = this.app.currentClip();
    if (!clip) return;
    const g = clip.grade;
    const at = after ? this.app.state.nodeIndex + 1 : this.app.state.nodeIndex;
    g.nodes.splice(at, 0, defaultNode(""));
    this.app.state.nodeIndex = at;
    this.changed(true);
  }

  toggleNode() {
    const n = this.node();
    if (!n) return;
    n.enabled = !n.enabled;
    this.changed(true);
  }

  deleteNode() {
    const clip = this.app.currentClip();
    if (!clip) return;
    const g = clip.grade;
    if (g.nodes.length === 1) { g.nodes[0] = defaultNode(""); }
    else g.nodes.splice(this.app.state.nodeIndex, 1);
    this.app.state.nodeIndex = Math.min(this.app.state.nodeIndex, g.nodes.length - 1);
    this.changed(true);
  }

  resetNode() {
    const clip = this.app.currentClip();
    const n = this.node();
    if (!n) return;
    const fresh = defaultNode(n.label);
    fresh.enabled = n.enabled;
    clip.grade.nodes[this.app.state.nodeIndex] = fresh;
    this.changed(true);
  }

  resetAll() {
    const clip = this.app.currentClip();
    if (!clip) return;
    clip.grade.nodes = [defaultNode("")];
    this.app.state.nodeIndex = 0;
    this.changed(true);
  }

  renameNode(i) {
    const clip = this.app.currentClip();
    if (!clip) return;
    const n = clip.grade.nodes[i];
    dialog("Node Label", (box, close) => {
      const inp = el("input", { value: n.label || "", style: "width:100%" });
      inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") { n.label = inp.value.slice(0, 24); close(); this.changed(true); }
        if (e.key === "Escape") close();
      });
      box.append(inp);
      setTimeout(() => inp.focus());
    });
  }

  // ---- LUT list ----

  drawLuts() {
    const root = $("#lut-list");
    root.innerHTML = "";
    const n = this.node();
    const cur = n && n.lut ? n.lut.name : null;
    const mk = (name, label) => {
      const row = el("div", { class: `lut${cur === name ? " on" : ""}${name ? "" : " none"}`, title: name ? "Apply to the current node" : "No LUT on this node" },
        el("span", { class: "sw" }), el("span", {}, label));
      row.addEventListener("click", async () => {
        const node = this.node();
        if (!node) return;
        if (!name) { node.lut = null; this.changed(true); return; }
        try {
          node.lut = await this.app.loadLut(name);
          this.changed(true);
        } catch (e) { toast(String(e.message || e)); }
      });
      root.append(row);
    };
    mk(null, "None");
    for (const name of this.app.lutNames) mk(name, name.replace(/\.cube$/i, ""));
    if (!this.app.lutNames.length) root.append(el("div", { class: "empty" }, "Add a .cube LUT to use it on a node."));
  }

  // ---- the gallery: stills keep a frame and its grade; double-click applies the grade to the current clip ----

  async grabStill() {
    const clip = this.app.currentClip();
    if (!clip) { toast("Select a clip first"); return; }
    const img = this.app.viewer.readSmall(240);
    if (!img) return;
    const cv = document.createElement("canvas");
    cv.width = img.w; cv.height = img.h;
    const ctx = cv.getContext("2d");
    const id = ctx.createImageData(img.w, img.h);
    for (let y = 0; y < img.h; y++) {
      const src = (img.bottomUp ? img.h - 1 - y : y) * img.w * 4;
      id.data.set(img.px.subarray(src, src + img.w * 4), y * img.w * 4);
    }
    ctx.putImageData(id, 0, 0);
    const G = this.app.state.gallery;
    const n = G.length ? Math.max(...G.map((g) => g.n || 0)) + 1 : 1;
    G.push({ n, label: `1.${n}`, img: cv.toDataURL("image/jpeg", 0.8), grade: gradeToJSON(clip.grade), tc: this.app.tc(this.app.state.playhead),
      clip: (this.app.media[clip.media] || {}).name || "" });
    this.app.commit();
    this.drawGallery();
    toast(`Still ${G[G.length - 1].label} saved`);
  }

  async applyStill(st) {
    const clip = this.app.currentClip();
    if (!clip) { toast("Select a clip first"); return; }
    for (const n of st.grade.nodes || []) if (n.lut) { try { await this.app.loadLut(n.lut); } catch (e) { toast(`LUT ${n.lut} is missing`); } }
    clip.grade = gradeFromJSON(JSON.parse(JSON.stringify(st.grade)), this.app.lutCache);
    this.app.state.nodeIndex = 0;
    this.changed(true);
    toast(`Applied the grade from still ${st.label}`);
  }

  drawGallery() {
    const root = $("#gallery");
    if (!root) return;
    root.innerHTML = "";
    const G = this.app.state.gallery || [];
    if (!G.length) root.append(el("div", { class: "empty" }, "Grab a still (Ctrl+Alt+G) to keep a frame and its grade. Double-click a still to apply its grade."));
    for (const st of G) {
      const it = el("div", { class: "still", title: `${st.clip} at ${st.tc}\nDouble-click to apply this grade` }, el("img", { src: st.img, draggable: "false" }), el("span", {}, st.label));
      it.addEventListener("dblclick", () => this.applyStill(st));
      it.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        contextMenu(e.clientX, e.clientY, [
          { label: "Apply Grade", run: () => this.applyStill(st) },
          { label: "Delete Still", run: () => { this.app.state.gallery = G.filter((x) => x !== st); this.app.commit(); this.drawGallery(); } },
        ]);
      });
      root.append(it);
    }
  }

  // ---- clip strip, mini timeline, clip info, lightbox ----

  drawStrip() {
    const root = $("#clip-strip");
    root.innerHTML = "";
    const clips = this.app.orderedClips();
    clips.forEach((c, i) => {
      const m = this.app.media[c.media];
      const graded = !this.app.isIdentity(c);
      const card = el("div", { class: `cs${c.id === this.app.state.clipId ? " sel" : ""}`, title: m ? m.name : "" },
        el("div", { class: "cst" }, el("b", {}, String(i + 1).padStart(2, "0")), el("span", {}, this.app.tc(c.start)), el("span", {}, `V${c.track}`)),
        m && m.thumb_url ? el("img", { src: m.thumb_url, draggable: "false" }) : el("div", { class: "noimg" }),
        el("div", { class: "csl" }, el("span", {}, m ? (m.kind === "still" ? "Still" : "H.264") : c.kind === "title" ? "Title" : ""), el("span", { class: "graded" }, graded ? "graded" : "")));
      card.addEventListener("click", () => this.app.selectClip(c.id, true));
      root.append(card);
    });
    if (!clips.length) root.append(el("div", { class: "empty" }, "No clips on the timeline."));
    this.drawMiniTimeline();
  }

  drawMiniTimeline() {
    const root = $("#mini-tl");
    if (!root) return;
    root.innerHTML = "";
    const end = Math.max(1, this.app.endFrame());
    for (const c of this.app.orderedClips())
      root.append(el("i", { class: c.id === this.app.state.clipId ? "sel" : "", style: `left:${(c.start / end) * 100}%;width:${(c.dur / end) * 100}%;opacity:${c.track > 1 ? 0.6 : 1}` }));
    this.miniHead = el("b", { style: `left:${(this.app.state.playhead / end) * 100}%` });
    root.append(this.miniHead);
    if (!root.dataset.wired) {
      root.dataset.wired = "1";
      root.addEventListener("pointerdown", (e) => {
        const at = (ev) => { const r = root.getBoundingClientRect(); this.app.pause(); this.app.seek(Math.round(((ev.clientX - r.left) / r.width) * Math.max(1, this.app.endFrame()))); };
        at(e);
        const up = () => { window.removeEventListener("pointermove", at); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", at);
        window.addEventListener("pointerup", up);
      });
    }
  }

  updatePlayhead() {
    if (this.miniHead) this.miniHead.style.left = `${(this.app.state.playhead / Math.max(1, this.app.endFrame())) * 100}%`;
  }

  drawClipInfo() {
    const c = this.app.currentClip();
    const root = $("#clip-info");
    if (!c) { root.textContent = "No clip"; return; }
    const m = this.app.media[c.media] || {};
    root.innerHTML = "";
    const row = (k, v) => el("div", {}, `${k}: `, el("b", {}, v));
    root.append(row("Clip", m.name || "?"), row("Source", `${m.width || "?"} x ${m.height || "?"}${m.fps ? ` at ${m.fps} fps` : ""}`),
      row("Track", `V${c.track}`), row("Record", `${this.app.tc(c.start)} to ${this.app.tc(c.start + c.dur)}`),
      row("Nodes", `${c.grade.nodes.length}${c.grade.nodes.some((n) => !n.enabled) ? ` (${c.grade.nodes.filter((n) => !n.enabled).length} off)` : ""}`),
      row("Grade", this.app.isIdentity(c) ? "none" : "graded"));
  }

  toggleLightbox(on) {
    const box = $("#lightbox");
    on = on ?? box.classList.contains("hidden");
    box.classList.toggle("hidden", !on);
    $("#lightbox-btn").classList.toggle("on", on);
    if (!on) return;
    box.innerHTML = "";
    const grid = el("div", { class: "lb-grid" });
    this.app.orderedClips().forEach((c, i) => {
      const m = this.app.media[c.media] || {};
      const it = el("div", { class: `lb-item${c.id === this.app.state.clipId ? " sel" : ""}` }, m.thumb_url ? el("img", { src: m.thumb_url }) : el("div", { class: "noimg" }),
        el("div", {}, el("b", {}, String(i + 1).padStart(2, "0")), el("span", {}, m.name || ""), el("span", {}, this.app.tc(c.start)), el("span", { class: "graded", style: "color:var(--accent)" }, this.app.isIdentity(c) ? "" : "graded")));
      it.addEventListener("click", () => { this.toggleLightbox(false); this.app.selectClip(c.id, true); });
      grid.append(it);
    });
    box.append(el("div", { class: "ph" }, el("span", {}, "Lightbox"), el("span", { class: "ph-tools" }, el("span", { class: "dim" }, "Click a clip to grade it, Esc to close"),
      el("button", { onclick: () => this.toggleLightbox(false) }, "Close"))), grid);
  }

  // wheels as big as the palette allows, as in Resolve
  sizeWheels() {
    const box = $("#primaries");
    if (!box || !box.clientHeight || !this.wheelEls) return;
    const bars = [...box.querySelectorAll(".prim-bar")].reduce((a, b) => a + b.offsetHeight, 0);
    const avail = box.clientHeight - bars - 96;
    const col = (box.clientWidth - 20) / 4 - 12;
    const size = Math.round(Math.max(56, Math.min(170, avail, col)));
    for (const w of this.wheelEls) {
      if (w.disc.style.width === `${size}px`) continue;
      w.disc.style.width = w.disc.style.height = `${size}px`;
      w.root.querySelector(".ring").style.width = `${size}px`;
    }
  }

  refresh() {
    this.sizeWheels();
    for (const s of this.scrubs) s.refresh();
    for (const w of this.wheelEls) w.draw();
    this.drawCurves();
    this.drawNodes();
    this.drawLuts();
    this.drawGallery();
    this.drawStrip();
    this.drawClipInfo();
    $("[data-act=bypass]").classList.toggle("on", !!this.app.state.bypassAll);
    const c = this.app.currentClip();
    const m = c && this.app.media[c.media];
    $("[data-viewer-title]").textContent = `${m ? m.name : "Viewer"}${this.app.state.bypassAll ? " (grades bypassed)" : ""}`;
  }

  // light refresh while dragging: values and drawings, no rebuilding lists
  refreshValues() {
    for (const s of this.scrubs) s.refresh();
    for (const w of this.wheelEls) w.draw();
    this.drawCurves();
  }
}
