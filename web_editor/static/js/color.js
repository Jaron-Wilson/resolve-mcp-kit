// The Color page: serial node graph, primaries wheels, custom curves, LUT list, clip strip.

import { defaultNode, cloneNode, evalCurve, identityCurve, LUMA, DEFAULT_PIVOT } from "./grade.js";
import { $, $$, el, scrub, contextMenu, dialog, toast } from "./ui.js";
import { cbcr } from "./scopes.js";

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
    $$("#palette-tabs button[data-pal]").forEach((b) => b.addEventListener("click", () => this.showPalette(b.dataset.pal)));
  }

  node() { return this.app.currentNode(); }

  changed(commit = false) { this.app.gradeChanged(commit); }

  showPalette(name) {
    $$("#palette-tabs button[data-pal]").forEach((b) => b.classList.toggle("on", b.dataset.pal === name));
    $$(".pal").forEach((p) => p.classList.toggle("hidden", p.dataset.palBody !== name));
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
    bar2.append(kv("Sat", () => N().sat ?? 50, (v) => { if (this.node()) this.node().sat = v; }, { step: 0.2, min: 0, max: 100, digits: 2, def: 50 }));
    bar2.append(el("span", { style: "color:var(--faint)" }, "Drag a wheel or the ring under it. Shift for fine, double-click to reset."));
    root.append(bar2);
  }

  reg(s) { this.scrubs.push(s); return s; }

  makeWheel(w) {
    const root = el("div", { class: "wheel" });
    const reset = el("button", { title: `Reset ${w.title}`, html: "&#8634;" });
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
    for (const l of labels) vals.append(el("div", { class: "lab" }, l));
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
    const cv = el("canvas", { width: 520, height: 520, style: "width:260px;height:260px" });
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

  drawCurves() {
    const cv = this.curveCanvas;
    if (!cv) return;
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
      ctx.lineWidth = on ? 3 : 1.5;
      ctx.beginPath();
      for (let i = 0; i <= 256; i++) {
        const x = i / 256, y = evalCurve(pts, x);
        const X = x * S, Y = S - Math.min(1.05, Math.max(-0.05, y)) * S;
        i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
      }
      ctx.stroke();
      if (on) {
        ctx.fillStyle = colors[ch];
        for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x * S, S - y * S, 7, 0, Math.PI * 2); ctx.fill(); }
      }
    }
    ctx.globalAlpha = 1;
  }

  // ---- nodes ----

  drawNodes() {
    const root = $("#nodes");
    const clip = this.app.currentClip();
    root.innerHTML = "";
    if (!clip) { root.append(el("div", { class: "empty" }, "Put a clip on the timeline (Edit page) to grade it.")); return; }
    const g = clip.grade;
    const NW = 86, NH = 54, GAP = 34, X0 = 40, Y0 = 46;
    const width = X0 + g.nodes.length * (NW + GAP) + 40;
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", Math.max(width, root.clientWidth - 2));
    svg.setAttribute("height", Math.max(150, root.clientHeight - 4));
    const mk = (tag, attrs, parent = svg) => {
      const e = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      parent.append(e);
      return e;
    };
    const cy = Y0 + NH / 2;
    // the source and output markers, and the links
    mk("circle", { cx: 14, cy, r: 6, class: "node-io" });
    const outX = X0 + g.nodes.length * (NW + GAP) - GAP + 26;
    mk("circle", { cx: outX, cy, r: 6, class: "node-io" });
    let px = 20;
    g.nodes.forEach((n, i) => {
      const x = X0 + i * (NW + GAP);
      mk("path", { d: `M${px},${cy} C${px + 16},${cy} ${x - 16},${cy} ${x},${cy}`, class: "node-link" });
      px = x + NW;
    });
    mk("path", { d: `M${px},${cy} C${px + 10},${cy} ${outX - 16},${cy} ${outX - 6},${cy}`, class: "node-link" });
    g.nodes.forEach((n, i) => {
      const x = X0 + i * (NW + GAP);
      const grp = mk("g", { class: `node-box${i === this.app.state.nodeIndex ? " sel" : ""}${n.enabled ? "" : " off"}`,
        transform: `translate(${x},${Y0})` });
      mk("rect", { class: "body", x: 0, y: 0, width: NW, height: NH, rx: 5 }, grp);
      mk("circle", { cx: 0, cy: NH / 2, r: 3.5, class: "node-port" }, grp);
      mk("circle", { cx: NW, cy: NH / 2, r: 3.5, class: "node-port" }, grp);
      const t1 = mk("text", { x: 8, y: 16, class: "num" }, grp);
      t1.textContent = String(i + 1).padStart(2, "0");
      const t2 = mk("text", { x: 8, y: 34 }, grp);
      t2.textContent = (n.label || "").slice(0, 12);
      const tags = [];
      if (!n.enabled) tags.push("off");
      if (n.lut) tags.push("LUT");
      if (Object.values(n.curves).some((c) => c.length > 2 || c[0][1] !== 0 || c[c.length - 1][1] !== 1)) tags.push("curves");
      const t3 = mk("text", { x: 8, y: 48, class: "num" }, grp);
      t3.textContent = tags.join(" ");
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
      const row = el("div", { class: `lut${cur === name ? " on" : ""}`, title: name ? "Apply to the current node" : "No LUT on this node" },
        el("span", {}, label));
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

  // ---- clip strip and clip info ----

  drawStrip() {
    const root = $("#clip-strip");
    root.innerHTML = "";
    const clips = this.app.orderedClips();
    clips.forEach((c, i) => {
      const m = this.app.media[c.media];
      const graded = !this.app.isIdentity(c);
      const card = el("div", { class: `cs${c.id === this.app.state.clipId ? " sel" : ""}`, title: m ? m.name : "" },
        m && m.thumb_url ? el("img", { src: m.thumb_url, draggable: "false" }) : el("div", { class: "noimg" }),
        el("div", { class: "csl" }, el("b", {}, String(i + 1).padStart(2, "0")), el("span", {}, this.app.tc(c.start)),
          el("span", { class: "graded" }, graded ? "graded" : "")));
      card.addEventListener("click", () => this.app.selectClip(c.id, true));
      root.append(card);
    });
    if (!clips.length) root.append(el("div", { class: "empty" }, "No clips on the timeline."));
  }

  drawClipInfo() {
    const c = this.app.currentClip();
    const root = $("#clip-info");
    if (!c) { root.textContent = "No clip"; return; }
    const m = this.app.media[c.media] || {};
    root.innerHTML = "";
    root.append(el("div", {}, m.name || "?"), el("div", {}, `${m.width || "?"} x ${m.height || "?"}${m.fps ? ` at ${m.fps} fps` : ""}`),
      el("div", {}, `V${c.track}, ${this.app.tc(c.start)} to ${this.app.tc(c.start + c.dur)}`),
      el("div", {}, `${c.grade.nodes.length} node${c.grade.nodes.length > 1 ? "s" : ""}`));
  }

  refresh() {
    for (const s of this.scrubs) s.refresh();
    for (const w of this.wheelEls) w.draw();
    this.drawCurves();
    this.drawNodes();
    this.drawLuts();
    this.drawStrip();
    this.drawClipInfo();
    $("[data-act=bypass]").classList.toggle("on", !!this.app.state.bypassAll);
    $("[data-viewer-title]").textContent = this.app.state.bypassAll ? "Viewer (grades bypassed)" : "Viewer";
  }

  // light refresh while dragging: values and drawings, no rebuilding lists
  refreshValues() {
    for (const s of this.scrubs) s.refresh();
    for (const w of this.wheelEls) w.draw();
    this.drawCurves();
  }
}
