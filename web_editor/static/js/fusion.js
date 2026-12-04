// The Fusion page (lite): each timeline clip can have a comp, a small node graph from MediaIn (the clip fitted to the
// timeline frame) to MediaOut, with Background, Text+, Transform, Merge, Blur, ColorCorrector and Rectangle (a mask)
// nodes. The browser draws the comp on a canvas; renders build the same graph with ffmpeg filters (fx.py). As in
// Resolve, the comp comes before the grade and the Edit page sizing. Transform and Text+ position and opacity take
// keyframes (clip frames, linear).

import { $, $$, el, scrub, contextMenu, toast } from "./ui.js";
import { icon } from "./icons.js";
import { drawText, FONT_FAMILY } from "./titles.js";
import * as E from "./editops.js";

export const NODES = {
  MediaIn: { inputs: [], params: {}, color: "#4a6b8a" },
  MediaOut: { inputs: ["in"], params: {}, color: "#4a6b8a" },
  Background: { inputs: [], params: { color: "#000000", alpha: 1 }, color: "#6b5a3a" },
  TextPlus: { label: "Text+", inputs: [], params: { text: "Title", font: "sans", bold: true, size: 96, color: "#ffffff", x: 0.5, y: 0.5, opacity: 1 }, keyable: ["x", "y", "opacity"], color: "#7a4f7f" },
  Transform: { inputs: ["in"], params: { x: 0.5, y: 0.5, size: 1, angle: 0, opacity: 1 }, keyable: ["x", "y", "opacity"], color: "#3f6f5a" },
  Merge: { inputs: ["bg", "fg", "mask"], params: { blend: 1 }, color: "#3f5f7f" },
  Blur: { inputs: ["in", "mask"], params: { size: 8 }, color: "#5a5a6a" },
  ColorCorrector: { label: "Color Corrector", inputs: ["in", "mask"], params: { gain: 1, lift: 0, gamma: 1, saturation: 1 }, color: "#7a5a3a" },
  Rectangle: { inputs: [], params: { x: 0.5, y: 0.5, width: 0.5, height: 0.5, soft: 0, invert: false }, color: "#3a5a8a" },
};
const RANGES = { alpha: [0, 1, 0.005], size: [0.01, 20, 0.005], x: [-2, 3, 0.002], y: [-2, 3, 0.002], opacity: [0, 1, 0.005],
  angle: [-3600, 3600, 0.2], blend: [0, 1, 0.005], gain: [0, 4, 0.005], lift: [-1, 1, 0.002], gamma: [0.1, 4, 0.005],
  saturation: [0, 4, 0.005], width: [0, 4, 0.002], height: [0, 4, 0.002], soft: [0, 500, 0.5] };
const PRETTY = { x: "Center X", y: "Center Y", size: "Size", angle: "Angle", opacity: "Opacity", blend: "Blend", gain: "Gain",
  lift: "Lift", gamma: "Gamma", saturation: "Saturation", width: "Width", height: "Height", soft: "Soft Edge", invert: "Invert",
  color: "Color", alpha: "Alpha", text: "Styled Text", font: "Font", bold: "Bold" };
const PORT_CLASS = { in: "node-port-in", bg: "node-port-bg", fg: "node-port-in", mask: "node-port-key" };

export const defaultComp = () => ({ nodes: [
  { id: "MediaIn1", type: "MediaIn", inputs: {}, params: {}, keys: {}, x: 40, y: 60 },
  { id: "MediaOut1", type: "MediaOut", inputs: { in: "MediaIn1" }, params: {}, keys: {}, x: 420, y: 60 }] });

// does more than MediaIn -> MediaOut (the same test as fx.has_comp)
export function hasComp(comp) {
  if (!comp || !comp.nodes) return false;
  const out = comp.nodes.find((n) => n.type === "MediaOut");
  if (!out) return false;
  const src = comp.nodes.find((n) => n.id === out.inputs.in);
  return !(src && src.type === "MediaIn");
}

function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}

// ---- evaluating a comp ----

// value of a parameter at a clip frame (keyframed or not)
export const pv = (n, p, frame) => (n.keys && n.keys[p] && n.keys[p].length ? E.kfAt(n.keys[p], n.params[p], frame) : n.params[p]);

export function evalComp(comp, src, W, H, frame, scale, fit = "fit", upto = null) {
  const w = Math.max(2, Math.round(W * scale)), h = Math.max(2, Math.round(H * scale));
  const nodes = new Map(comp.nodes.map((n) => [n.id, n]));
  const memo = new Map();
  const visiting = new Set();
  const blank = () => canvas(w, h);
  const get = (id) => {
    if (!nodes.has(id)) return blank();
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return blank();
    visiting.add(id);
    const out = run(nodes.get(id));
    visiting.delete(id);
    memo.set(id, out);
    return out;
  };
  const masked = (base, done, maskId) => {
    if (!nodes.has(maskId)) return done;
    const m = get(maskId);
    const t = blank(), x = t.getContext("2d");
    x.drawImage(done, 0, 0);
    x.globalCompositeOperation = "destination-in";
    x.drawImage(m, 0, 0);
    const o = blank(), y = o.getContext("2d");
    if (base) y.drawImage(base, 0, 0);
    y.drawImage(t, 0, 0);
    return o;
  };
  const run = (n) => {
    const P = (p) => pv(n, p, frame);
    const c = blank(), x = c.getContext("2d");
    switch (n.type) {
      case "MediaIn": {
        if (src && (src.videoWidth || src.naturalWidth || src.width)) {
          const sw = src.videoWidth || src.naturalWidth || src.width, sh = src.videoHeight || src.naturalHeight || src.height;
          const k = (fit === "fill" ? Math.max : Math.min)(w / sw, h / sh);
          x.drawImage(src, (w - sw * k) / 2, (h - sh * k) / 2, sw * k, sh * k);
        }
        return c;
      }
      case "MediaOut": return get(n.inputs.in);
      case "Background": {
        x.globalAlpha = P("alpha");
        x.fillStyle = n.params.color;
        x.fillRect(0, 0, w, h);
        return c;
      }
      case "TextPlus": {
        drawText(x, { text: n.params.text, font: n.params.font, bold: n.params.bold, size: n.params.size, color: n.params.color }, W, H, scale,
          { x: P("x"), y: P("y"), alpha: P("opacity") });
        return c;
      }
      case "Rectangle": {
        const rw = Math.max(2, Math.round(P("width") * W)) * scale, rh = Math.max(2, Math.round(P("height") * H)) * scale;
        const rx = Math.round(P("x") * W - (P("width") * W) / 2) * scale, ry = Math.round(P("y") * H - (P("height") * H) / 2) * scale;
        if (n.params.soft > 0) x.filter = `blur(${n.params.soft * scale}px)`;
        x.fillStyle = "#fff";
        if (n.params.invert) {
          const t = blank(), y = t.getContext("2d");
          y.fillStyle = "#fff"; y.fillRect(rx, ry, rw, rh);
          x.fillRect(-w, -h, 3 * w, 3 * h);
          x.filter = "none";
          x.globalCompositeOperation = "destination-out";
          if (n.params.soft > 0) x.filter = `blur(${n.params.soft * scale}px)`;
          x.drawImage(t, 0, 0);
        } else x.fillRect(rx, ry, rw, rh);
        return c;
      }
      case "Transform": {
        const i = get(n.inputs.in);
        x.globalAlpha = E.clamp(P("opacity"), 0, 1);
        x.translate(P("x") * w, P("y") * h);
        x.rotate((-P("angle") * Math.PI) / 180);
        x.scale(P("size"), P("size"));
        x.drawImage(i, -w / 2, -h / 2);
        return c;
      }
      case "Merge": {
        x.drawImage(get(n.inputs.bg), 0, 0);
        let fg = get(n.inputs.fg);
        if (n.inputs.mask && nodes.has(n.inputs.mask)) fg = masked(null, fg, n.inputs.mask);
        x.globalAlpha = P("blend");
        x.drawImage(fg, 0, 0);
        return c;
      }
      case "Blur": {
        const i = get(n.inputs.in);
        if (P("size") > 0) x.filter = `blur(${P("size") * scale}px)`;
        x.drawImage(i, 0, 0);
        x.filter = "none";
        return n.inputs.mask && nodes.has(n.inputs.mask) ? masked(i, c, n.inputs.mask) : c;
      }
      case "ColorCorrector": {
        const i = get(n.inputs.in);
        x.drawImage(i, 0, 0);
        const g = P("gain"), l = P("lift"), gm = 1 / P("gamma"), s = P("saturation");
        const lut = new Uint8ClampedArray(256);
        for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.pow(E.clamp((v / 255) * g + l * (1 - v / 255), 0, 1), gm));
        const d = x.getImageData(0, 0, w, h), a = d.data;
        for (let k = 0; k < a.length; k += 4) {
          let r = lut[a[k]], gg = lut[a[k + 1]], b = lut[a[k + 2]];
          if (s !== 1) {
            const Y = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
            r = Y + (r - Y) * s; gg = Y + (gg - Y) * s; b = Y + (b - Y) * s;
          }
          a[k] = r; a[k + 1] = gg; a[k + 2] = b;
        }
        x.putImageData(d, 0, 0);
        return n.inputs.mask && nodes.has(n.inputs.mask) ? masked(i, c, n.inputs.mask) : c;
      }
      default: return c;
    }
  };
  if (upto) return get(upto);
  const out = comp.nodes.find((n) => n.type === "MediaOut");
  return out ? get(out.id) : blank();
}

// ---- the page ----

export class FusionPage {
  constructor(app) {
    this.app = app;
    this.sel = null;          // selected node id
    this.cache = new Map();   // clip id -> output canvas for the timeline viewer
    this.view1 = $("#fu-view1");
    this.view2 = $("#fu-view2");
    $("#fu-nodes").addEventListener("contextmenu", (e) => {
      if (e.target.closest(".fnode")) return;
      e.preventDefault();
      const r = $("#fu-nodes").getBoundingClientRect();
      this.addMenu(e.clientX, e.clientY, e.clientX - r.left + $("#fu-nodes").scrollLeft, e.clientY - r.top);
    });
    const lib = $("#fu-library");
    if (lib) {
      for (const [t, d] of Object.entries(NODES)) {
        if (t === "MediaIn" || t === "MediaOut") continue;
        lib.append(el("div", { class: "fxitem", title: `Add ${d.label || t} (double-click)`, ondblclick: () => this.addNode(t) },
          el("span", { class: "sw", style: `background:${d.color}` }), d.label || t, el("button", { class: "addb", onclick: () => this.addNode(t) }, "Add")));
      }
    }
    for (const b of $$("[data-fu-add]")) b.addEventListener("click", () => this.addNode(b.dataset.fuAdd));
  }

  clip() {
    const a = this.app;
    const c = a.currentClip();
    if (c && !E.isTitle(c)) return c;
    const under = a.state.clips.filter((x) => !E.isTitle(x) && a.state.playhead >= x.start && a.state.playhead < x.start + x.dur).sort((p, q) => q.track - p.track)[0];
    return under || null;
  }

  comp(c, make = true) {
    if (!c) return null;
    if (!c.fusion && make) c.fusion = defaultComp();
    return c.fusion;
  }

  node(id) { const c = this.comp(this.clip(), false); return c && c.nodes.find((n) => n.id === id); }
  localFrame(c) { return Math.round(this.app.state.playhead) - c.start; }

  changed(commit) {
    const c = this.clip();
    if (c) c.ver = (c.ver || 0) + 1;
    this.app.timelineChanged(commit, !commit);
    if (commit) this.refresh();
    else { this.drawViewers(); this.drawKeys(); }
  }

  newId(type, comp) {
    let i = 1;
    while (comp.nodes.some((n) => n.id === `${type}${i}`)) i++;
    return `${type}${i}`;
  }

  // add a node; with a node selected it goes after it in the flow (Merge: as the foreground over it)
  addNode(type, x = null, y = null) {
    const c = this.clip();
    if (!c) { toast("Put a clip under the playhead (Edit page) first"); return; }
    const comp = this.comp(c);
    const d = NODES[type];
    const n = { id: this.newId(type, comp), type, inputs: {}, params: JSON.parse(JSON.stringify(d.params)), keys: {} };
    const sel = comp.nodes.find((q) => q.id === this.sel) || comp.nodes.find((q) => q.type === "MediaOut" && q.inputs.in && comp.nodes.find((z) => z.id === q.inputs.in));
    const out = comp.nodes.find((q) => q.type === "MediaOut");
    const after = sel && sel.type !== "MediaOut" ? sel : comp.nodes.find((q) => q.id === (out && out.inputs.in));
    n.x = x ?? (after ? after.x + 130 : 160);
    n.y = y ?? (after ? after.y + (d.inputs.length ? 0 : 90) : 140);
    comp.nodes.push(n);
    if (after && out) {
      if (!d.inputs.length) {
        // a generator (Text+, Background, Rectangle): Text+ and Background get merged over the flow
        if (type !== "Rectangle") {
          const m = { id: this.newId("Merge", comp), type: "Merge", inputs: { bg: after.id, fg: n.id }, params: { blend: 1 }, keys: {}, x: after.x + 130, y: after.y };
          for (const q of comp.nodes) if (q !== n) for (const [p, s] of Object.entries(q.inputs)) if (s === after.id && p !== "mask") q.inputs[p] = m.id;
          comp.nodes.push(m);
          out.x = Math.max(out.x, m.x + 140);
        }
      } else {
        const port = d.inputs[0] === "bg" ? "bg" : d.inputs[0];
        for (const q of comp.nodes) if (q !== n) for (const [p, s] of Object.entries(q.inputs)) if (s === after.id && p !== "mask") q.inputs[p] = n.id;
        n.inputs[port] = after.id;
        out.x = Math.max(out.x, n.x + 140);
      }
    }
    this.sel = n.id;
    this.changed(true);
  }

  deleteNode() {
    const c = this.clip();
    const comp = this.comp(c, false);
    const n = comp && comp.nodes.find((q) => q.id === this.sel);
    if (!n || n.type === "MediaIn" || n.type === "MediaOut") return;
    // what fed it feeds what it fed
    const feed = n.inputs.in || n.inputs.bg || null;
    for (const q of comp.nodes) for (const [p, s] of Object.entries(q.inputs)) if (s === n.id) { if (feed && p !== "mask") q.inputs[p] = feed; else delete q.inputs[p]; }
    comp.nodes = comp.nodes.filter((q) => q !== n);
    this.sel = null;
    this.changed(true);
  }

  resetComp() {
    const c = this.clip();
    if (!c) return;
    c.fusion = defaultComp();
    this.sel = null;
    this.changed(true);
  }

  addMenu(cx, cy, x, y) {
    contextMenu(cx, cy, [...Object.entries(NODES).filter(([t]) => t !== "MediaIn" && t !== "MediaOut").map(([t, d]) => ({ label: `Add ${d.label || t}`, run: () => this.addNode(t, x, y) })),
      "-", { label: "Delete Selected Node", key: "Delete", off: !this.sel, run: () => this.deleteNode() }, { label: "Reset Comp", run: () => this.resetComp() }]);
  }

  // the timeline viewer's picture for a clip with a comp (before the grade, as in Resolve)
  output(c, src, frame) {
    const S = this.app.state;
    const scale = Math.min(1, 960 / S.timeline.width);
    return evalComp(c.fusion, src, S.timeline.width, S.timeline.height, frame - c.start, scale, S.timeline.fit);
  }

  refresh() {
    if (this.app.state.page !== "fusion") return;
    this.drawNodes();
    this.drawInspector();
    this.drawViewers();
    this.drawKeys();
  }

  drawViewers() {
    if (this.app.state.page !== "fusion") return;
    const c = this.clip();
    const S = this.app.state;
    const src = c ? this.app.element(c) : null;
    for (const [cv, upto, label] of [[this.view1, null, "MediaOut"], [this.view2, this.sel, this.sel || "(select a node)"]]) {
      if (!cv) continue;
      const box = cv.parentElement;
      const bw = box.clientWidth - 8, bh = box.clientHeight - 8;
      const a = S.timeline.width / S.timeline.height;
      let w = bw, h = bw / a;
      if (h > bh) { h = bh; w = bh * a; }
      cv.style.width = `${Math.max(10, Math.floor(w))}px`; cv.style.height = `${Math.max(10, Math.floor(h))}px`;
      const pw = Math.max(2, Math.round(Math.min(w, 960))), ph = Math.max(2, Math.round(pw / a));
      if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
      const x = cv.getContext("2d");
      x.fillStyle = "#000"; x.fillRect(0, 0, pw, ph);
      // a checkerboard shows transparency
      x.fillStyle = "#151517";
      const k = 12;
      for (let yy = 0; yy < ph; yy += k) for (let xx = (yy / k) % 2 ? k : 0; xx < pw; xx += 2 * k) x.fillRect(xx, yy, k, k);
      const lab = box.parentElement.querySelector(".vlabel");
      if (lab) lab.textContent = label;
      if (!c) continue;
      const comp = c.fusion || defaultComp();
      if (upto && !comp.nodes.some((n) => n.id === upto)) continue;
      const img = evalComp(comp, src, S.timeline.width, S.timeline.height, this.localFrame(c), pw / S.timeline.width, S.timeline.fit, upto);
      x.drawImage(img, 0, 0, pw, ph);
    }
    const t = $("#fu-tc");
    if (t) t.textContent = this.app.tc(S.playhead);
  }

  // ---- the node editor ----

  drawNodes() {
    const root = $("#fu-nodes");
    if (!root) return;
    root.innerHTML = "";
    const c = this.clip();
    $("#fu-clip").textContent = c ? `${(this.app.media[c.media] || {}).name || "Clip"} (V${c.track}, ${this.app.tc(c.start)})` : "";
    if (!c) { root.append(el("div", { class: "empty" }, "Move the playhead over a clip (or select one on the Edit page) to open its comp.")); return; }
    const comp = this.comp(c);
    const NW = 104, NH = 30;
    const NS = "http://www.w3.org/2000/svg";
    const W = Math.max(root.clientWidth - 2, ...comp.nodes.map((n) => n.x + NW + 60)), H = Math.max(root.clientHeight - 4, ...comp.nodes.map((n) => n.y + NH + 60));
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("width", W); svg.setAttribute("height", H);
    const mk = (tag, attrs, parent = svg) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent.append(e); return e; };
    const byId = new Map(comp.nodes.map((n) => [n.id, n]));
    const portPos = (n, port) => {
      const ins = NODES[n.type].inputs;
      if (port === "out") return [n.x + NW + 4, n.y + NH / 2];
      const i = ins.indexOf(port);
      if (port === "mask") return [n.x + NW / 2, n.y + NH + 4];
      return [n.x - 4, n.y + (NH * (i + 1)) / (ins.filter((p) => p !== "mask").length + 1)];
    };
    const curve = (a, b) => `M${a[0]},${a[1]} C${a[0] + 40},${a[1]} ${b[0] - 40},${b[1]} ${b[0]},${b[1]}`;
    for (const n of comp.nodes) for (const [port, s] of Object.entries(n.inputs)) {
      const from = byId.get(s);
      if (!from) continue;
      mk("path", { d: curve(portPos(from, "out"), portPos(n, port)), class: `node-link ${port}` });
    }
    const live = mk("path", { d: "", class: "node-link live" });
    for (const n of comp.nodes) {
      const d = NODES[n.type];
      const g = mk("g", { class: `node-box fnode${n.id === this.sel ? " sel" : ""}`, transform: `translate(${n.x},${n.y})`, "data-node": n.id });
      mk("rect", { class: "body", x: 0, y: 0, width: NW, height: NH, rx: 4 }, g);
      mk("rect", { x: 0, y: 0, width: 6, height: NH, rx: 2, fill: d.color }, g);
      const t = mk("text", { x: 12, y: 13 }, g); t.textContent = n.id.length > 15 ? n.id.slice(0, 15) : n.id;
      const t2 = mk("text", { x: 12, y: 25, class: "tags" }, g);
      t2.textContent = (d.label || n.type) + (Object.values(n.keys || {}).some((k) => k && k.length) ? "  ◆" : "");
      for (const port of d.inputs) {
        const [px, py] = portPos(n, port);
        const p = mk("circle", { cx: px - n.x, cy: py - n.y, r: 5, class: `${PORT_CLASS[port]} port`, "data-port": port }, g);
        mk("title", {}, p).textContent = `${port === "in" ? "Input" : port === "bg" ? "Background" : port === "fg" ? "Foreground" : "Effect mask"}${n.inputs[port] ? ` (from ${n.inputs[port]}; click to disconnect)` : ""}`;
      }
      if (n.type !== "MediaOut") mk("circle", { cx: NW + 4, cy: NH / 2, r: 5, class: "node-port-out port", "data-out": "1" }, g);
      g.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        const port = e.target.dataset.port;
        if (port) { if (n.inputs[port]) { delete n.inputs[port]; this.changed(true); } return; }
        if (e.target.dataset.out) { this.linkDrag(e, n, svg, live, portPos, curve, comp); return; }
        this.sel = n.id;
        const sx = e.clientX, sy = e.clientY, x0 = n.x, y0 = n.y;
        let moved = false;
        const mv = (ev) => { moved = true; n.x = Math.max(0, x0 + ev.clientX - sx); n.y = Math.max(0, y0 + ev.clientY - sy); g.setAttribute("transform", `translate(${n.x},${n.y})`); };
        const up = () => {
          window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
          if (moved) this.app.commit();
          this.refresh();
        };
        window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
      });
      g.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); this.sel = n.id; this.refresh(); this.addMenu(e.clientX, e.clientY, n.x + 140, n.y); });
    }
    svg.addEventListener("pointerdown", (e) => { if (e.target === svg) { this.sel = null; this.refresh(); } });
    root.append(svg);
  }

  // drag from an output to an input to connect them
  linkDrag(e, from, svg, live, portPos, curve, comp) {
    const r = svg.getBoundingClientRect();
    const a = portPos(from, "out");
    const mv = (ev) => live.setAttribute("d", curve(a, [ev.clientX - r.left, ev.clientY - r.top]));
    const up = (ev) => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      live.setAttribute("d", "");
      const t = document.elementFromPoint(ev.clientX, ev.clientY);
      const g = t && t.closest && t.closest(".fnode");
      if (!g) return;
      const to = comp.nodes.find((n) => n.id === g.dataset.node);
      if (!to || to === from) return;
      const ins = NODES[to.type].inputs;
      const port = (t.dataset && t.dataset.port) || ins.find((p) => !to.inputs[p] && p !== "mask") || ins[0];
      if (!port) return;
      to.inputs[port] = from.id;
      this.sel = to.id;
      this.changed(true);
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }

  // ---- the inspector ----

  drawInspector() {
    const root = $("#fu-inspector");
    if (!root) return;
    root.innerHTML = "";
    const c = this.clip();
    const n = this.sel && this.node(this.sel);
    if (!c || !n) { root.append(el("div", { class: "empty" }, "Select a node to see its controls. Right-click the node area to add nodes.")); return; }
    const d = NODES[n.type];
    const f = this.localFrame(c);
    root.append(el("div", { class: "fu-ihead" }, el("span", { class: "sw", style: `background:${d.color}` }), el("b", {}, n.id), el("span", { class: "dim" }, d.label || n.type)));
    if (!Object.keys(d.params).length) root.append(el("div", { class: "ihint" }, n.type === "MediaIn" ? "The clip, fitted to the timeline frame." : "What renders: the clip's picture from here on goes to Color and the Edit page sizing."));
    for (const [p, def] of Object.entries(d.params)) {
      const keyable = (d.keyable || []).includes(p);
      const row = el("div", { class: "irow fu-row" }, el("label", {}, PRETTY[p] || p));
      let ctl;
      if (p === "text") {
        ctl = el("textarea", { rows: 2, spellcheck: "false" });
        ctl.value = n.params.text;
        ctl.addEventListener("keydown", (e) => e.stopPropagation());
        ctl.addEventListener("input", () => { n.params.text = ctl.value; this.changed(false); });
        ctl.addEventListener("change", () => this.changed(true));
      } else if (p === "color") {
        ctl = el("input", { type: "color", value: n.params.color });
        ctl.addEventListener("input", () => { n.params.color = ctl.value; this.changed(false); });
        ctl.addEventListener("change", () => this.changed(true));
      } else if (p === "font") {
        ctl = el("select", {}, ...Object.keys(FONT_FAMILY).map((k) => el("option", { value: k, selected: n.params.font === k }, k === "sans" ? "Sans (Arial)" : k === "serif" ? "Serif (Times)" : "Mono (Consolas)")));
        ctl.addEventListener("change", () => { n.params.font = ctl.value; this.changed(true); });
      } else if (typeof def === "boolean") {
        ctl = el("input", { type: "checkbox", checked: !!n.params[p] });
        ctl.addEventListener("change", () => { n.params[p] = ctl.checked; this.changed(true); });
      } else {
        const [lo, hi, step] = RANGES[p] || [-1e6, 1e6, 0.01];
        ctl = scrub({ get: () => pv(n, p, this.localFrame(c)), set: (v) => this.setParam(n, p, v, false), commit: () => this.changed(true),
          step: p === "size" && n.type === "TextPlus" ? 0.5 : step, min: p === "size" && n.type === "TextPlus" ? 4 : lo, max: p === "size" && n.type === "TextPlus" ? 2000 : hi,
          digits: p === "size" && n.type === "TextPlus" ? 1 : 3, def });
      }
      row.append(ctl);
      if (keyable) {
        const has = (n.keys[p] || []).some((k) => k[0] === f);
        row.append(el("button", { class: `kf${has ? " on" : ""}${(n.keys[p] || []).length ? " anim" : ""}`, title: has ? "Remove the keyframe here" : "Add a keyframe here (the value then animates)",
          html: icon("keyframes"), onclick: () => this.toggleKey(n, p) }));
      } else row.append(el("span"));
      root.append(row);
    }
    if (d.keyable) root.append(el("div", { class: "ihint" }, "The diamond adds a keyframe at the playhead; once a value has keyframes, changing it adds or moves one at the playhead. Keyframes are linear."));
    root.append(el("div", { class: "fu-ibtns" }, n.type !== "MediaIn" && n.type !== "MediaOut" ? el("button", { onclick: () => this.deleteNode() }, "Delete Node") : null));
  }

  setParam(n, p, v, commit) {
    const c = this.clip();
    if (n.keys && n.keys[p] && n.keys[p].length) n.keys[p] = E.setKey(n.keys[p], this.localFrame(c), v);
    else n.params[p] = v;
    this.changed(commit);
  }

  toggleKey(n, p) {
    const c = this.clip();
    const f = this.localFrame(c);
    const ks = n.keys[p] || [];
    if (ks.some((k) => k[0] === f)) n.keys[p] = ks.filter((k) => k[0] !== f);
    else n.keys[p] = E.setKey(ks, f, pv(n, p, f));
    if (!n.keys[p].length) delete n.keys[p];
    this.changed(true);
  }

  // the clip's time ruler with the selected node's keyframes
  drawKeys() {
    const root = $("#fu-keys");
    if (!root || this.app.state.page !== "fusion") return;
    root.innerHTML = "";
    const c = this.clip();
    if (!c) return;
    const n = this.sel && this.node(this.sel);
    const w = root.clientWidth - 16;
    const X = (f) => 8 + (f / Math.max(1, c.dur - 1)) * w;
    const bar = el("div", { class: "fk-bar" });
    root.append(bar);
    for (let s = 0; s < c.dur; s += Math.round(this.app.state.timeline.fps)) bar.append(el("i", { class: "fk-tick", style: `left:${X(s)}px` }));
    if (n) for (const [p, ks] of Object.entries(n.keys || {})) for (const [f] of ks || []) bar.append(el("b", { class: "fk-key", style: `left:${X(f)}px`, title: `${PRETTY[p] || p} at clip frame ${f}` }));
    bar.append(el("div", { class: "fk-ph", style: `left:${X(this.localFrame(c))}px` }));
    bar.addEventListener("pointerdown", (e) => {
      const r = bar.getBoundingClientRect();
      const at = (ev) => { this.app.pause(); this.app.seek(c.start + Math.round(E.clamp((ev.clientX - r.left - 8) / w, 0, 1) * (c.dur - 1))); };
      at(e);
      const up = () => { window.removeEventListener("pointermove", at); window.removeEventListener("pointerup", up); };
      window.addEventListener("pointermove", at); window.addEventListener("pointerup", up);
    });
  }
}
