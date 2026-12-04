// The Fairlight page: monitoring meters along the top, the audio tracks (clip gain lines and fade handles) on the
// left, the mixer on the right (a channel strip per audio track: EQ, compressor, pan, mute, solo, fader and meter, and
// the master bus), and a loudness readout. The same mixer shows on the Edit page (toolbar: Mixer).
// Everything here changes state.tracks["A<n>"] and state.master, which the render's mix uses (fx.py).

import { $, $$, el, scrub } from "./ui.js";
import { Timeline } from "./timeline.js";
import { audioInspector } from "./panels.js";

const FLOOR = -60;

function meterDraw(cv, lv) {
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  const dpr = Math.min(2, devicePixelRatio || 1);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const x = cv.getContext("2d");
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.fillStyle = "#0f0f10";
  x.fillRect(0, 0, w, h);
  const horiz = w > h;
  const bars = lv ? [lv.l, lv.r] : [FLOOR, FLOOR];
  const n = 2, gap = 1;
  bars.forEach((dbv, i) => {
    const f = Math.max(0, Math.min(1, (dbv - FLOOR) / -FLOOR));
    const seg = (a, b, col) => {
      const s = Math.min(f, b), e = a;
      if (s <= e) return;
      x.fillStyle = col;
      if (horiz) { const bh = (h - gap) / n; x.fillRect(e * w, i * (bh + gap), (s - e) * w, bh); }
      else { const bw = (w - gap) / n; x.fillRect(i * (bw + gap), h - s * h, bw, (s - e) * h); }
    };
    const f18 = (-18 - FLOOR) / -FLOOR, f6 = (-6 - FLOOR) / -FLOOR;
    seg(0, f18, "#3fae5a");
    seg(f18, f6, "#cdbb3a");
    seg(f6, 1, "#d9483f");
  });
  // the scale: -6, -18, -30, -42 dB
  x.fillStyle = "rgba(255,255,255,.18)";
  for (const d of [-6, -18, -30, -42]) {
    const f = (d - FLOOR) / -FLOOR;
    if (horiz) x.fillRect(f * w, 0, 1, h); else x.fillRect(0, h - f * h, w, 1);
  }
}

export class Fairlight {
  constructor(app) {
    this.app = app;
    this.tl = new Timeline(app, $("#fl-timeline"), { mode: "fairlight", zoomInput: $("#fl-zoom") });
    this.tl.setZoom(Number($("#fl-zoom").value));
    $("#fl-zoom").addEventListener("input", (e) => this.tl.setZoom(Number(e.target.value)));
    this.loud = null;
    const loop = () => { this.meters(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  refresh() {
    if (this.app.state.page === "fairlight") {
      // the first time the page shows, the whole edit fits
      if (!this.fitted && this.tl.body.clientWidth > 100 && this.app.endFrame()) {
        this.fitted = true;
        const z = $("#fl-zoom");
        z.value = this.tl.zoomValueFor((this.tl.body.clientWidth - 60) / this.app.endFrame());
        this.tl.setZoom(Number(z.value));
      }
      this.tl.render();
    }
    for (const root of $$("[data-mixer]")) if (root.offsetParent) this.drawMixer(root);
    this.drawMonitor();
    const insp = $("#fl-inspector");
    if (insp && insp.offsetParent) { insp.innerHTML = ""; audioInspector(this.app, insp, this.app.currentClip()); }
  }

  // ---- the mixer ----

  set(key, prop, v, commit) {
    this.app.setTrack(key, prop, v, commit);
  }

  strip(n) {
    const app = this.app;
    const key = `A${n}`;
    const ts = app.trackState(key);
    const eq = ts.eq || {};
    const knob = (band, label) => el("div", { class: "eqrow" }, el("label", {}, label),
      scrub({ get: () => (app.trackState(key).eq || {})[band] || 0, set: (v) => this.set(key, "eq", { ...(app.trackState(key).eq || {}), [band]: Math.round(v * 10) / 10 }, false),
        commit: () => app.commit(), step: 0.1, min: -24, max: 24, digits: 1, def: 0, title: `${label} (dB): drag, double-click to type` }));
    const fader = el("input", { type: "range", class: "fader", min: -60, max: 12, step: 0.1, value: ts.fader || 0, title: "Fader (dB): drag; double-click for 0 dB", "data-fader": key });
    const val = el("div", { class: "fval" }, `${(ts.fader || 0).toFixed(1)}`);
    fader.addEventListener("input", () => { this.set(key, "fader", Number(fader.value), false); val.textContent = Number(fader.value).toFixed(1); });
    fader.addEventListener("change", () => app.commit());
    fader.addEventListener("dblclick", () => { fader.value = 0; this.set(key, "fader", 0, true); val.textContent = "0.0"; });
    const pan = scrub({ get: () => app.trackState(key).pan || 0, set: (v) => this.set(key, "pan", Math.round(v * 100) / 100, false), commit: () => app.commit(),
      step: 0.01, min: -1, max: 1, digits: 2, def: 0, title: "Pan: drag left or right, double-click to type",
      format: (v) => (Math.abs(v) < 0.005 ? "C" : `${v < 0 ? "L" : "R"} ${Math.round(Math.abs(v) * 100)}`) });
    const panBar = el("div", { class: "panbar" }, el("i", { style: `left:${50 + (ts.pan || 0) * 50}%` }));
    const tog = (prop, label, title, cls) => el("button", { class: `${cls}${ts[prop] ? " on" : ""}`, title, onclick: () => this.set(key, prop, !app.trackState(key)[prop], true) }, label);
    return el("div", { class: "strip", "data-strip": key },
      el("div", { class: "sname" }, el("b", {}, key), el("span", {}, `Audio ${n}`)),
      el("div", { class: "ssec" }, el("div", { class: "sh" }, "EQ"), knob("low", "Lo"), knob("mid", "Mid"), knob("high", "Hi")),
      el("div", { class: "ssec" }, el("div", { class: "sh" }, "Dynamics"), tog("comp", "Comp", "Compressor: threshold -24 dB, ratio 4:1", "comp")),
      el("div", { class: "ssec" }, el("div", { class: "sh" }, "Pan"), panBar, pan),
      el("div", { class: "ms" }, tog("mute", "M", "Mute", "mute"), tog("solo", "S", "Solo", "solo")),
      el("div", { class: "fwrap" }, fader, el("canvas", { class: "meter", "data-meter": key })),
      val);
  }

  masterStrip() {
    const app = this.app;
    const S = app.state;
    const m = S.master || (S.master = { fader: 0 });
    const fader = el("input", { type: "range", class: "fader", min: -60, max: 12, step: 0.1, value: m.fader || 0, title: "Master fader (dB)", "data-fader": "master" });
    const val = el("div", { class: "fval" }, `${(m.fader || 0).toFixed(1)}`);
    fader.addEventListener("input", () => { app.setMaster(Number(fader.value), false); val.textContent = Number(fader.value).toFixed(1); });
    fader.addEventListener("change", () => app.commit());
    fader.addEventListener("dblclick", () => { fader.value = 0; app.setMaster(0, true); val.textContent = "0.0"; });
    return el("div", { class: "strip master", "data-strip": "master" },
      el("div", { class: "sname" }, el("b", {}, "Bus 1"), el("span", {}, "Master")),
      el("div", { class: "ssec grow" }, el("div", { class: "sh" }, "Loudness"), el("div", { class: "loud", "data-loud": "" })),
      el("div", { class: "fwrap" }, fader, el("canvas", { class: "meter", "data-meter": "master" })),
      val);
  }

  drawMixer(root) {
    root.innerHTML = "";
    const n = Math.max(2, ...this.app.state.clips.map((c) => c.track));
    for (let i = 1; i <= n; i++) root.append(this.strip(i));
    root.append(this.masterStrip());
    this.drawLoud();
  }

  drawMonitor() {
    const root = $("#fl-monitor");
    if (!root || !root.offsetParent) return;
    root.innerHTML = "";
    const n = Math.max(2, ...this.app.state.clips.map((c) => c.track));
    for (let i = 1; i <= n; i++) root.append(el("div", { class: "mon" }, el("b", {}, `A${i}`), el("canvas", { class: "hmeter", "data-meter": `A${i}` })));
    root.append(el("div", { class: "mon master" }, el("b", {}, "Bus 1"), el("canvas", { class: "hmeter", "data-meter": "master" })));
    root.append(el("div", { class: "mon loudbox", "data-loud": "" }));
    this.drawLoud();
  }

  drawLoud() {
    const a = this.app.audio.approxIntegrated();
    const L = this.loud;
    for (const box of $$("[data-loud]")) {
      box.innerHTML = "";
      box.append(
        el("div", { class: "lrow" }, el("span", {}, "Integrated"), el("b", {}, L && L.integrated != null ? `${L.integrated.toFixed(1)} LUFS` : "not measured")),
        el("div", { class: "lrow" }, el("span", {}, "True peak"), el("b", {}, L && L.true_peak != null ? `${L.true_peak.toFixed(1)} dBTP` : "")),
        el("div", { class: "lrow" }, el("span", {}, "Range"), el("b", {}, L && L.range != null ? `${L.range.toFixed(1)} LU` : "")),
        el("div", { class: "lrow dim", title: "Unweighted RMS of what played, 400 ms blocks, gated" }, el("span", {}, "While playing"), el("b", { "data-approx": "" }, a != null ? `${a.toFixed(1)} LUFS (approx.)` : "play to measure")),
        el("button", { title: "Measure the whole mix as it renders (ffmpeg ebur128 on the connector)", onclick: () => this.measure() }, "Measure Mix"));
    }
  }

  async measure() {
    const app = this.app;
    if (!app.state.clips.length) { app.toast("The timeline is empty"); return; }
    app.toast("Measuring the mix with ffmpeg ebur128", 4000);
    try {
      const req = await app.buildRenderRequest();
      req.range = null;
      this.loud = (await app.post("api/loudness", req)).loudness;
      this.drawLoud();
      app.toast(`Integrated ${this.loud.integrated == null ? "silence" : this.loud.integrated.toFixed(1) + " LUFS"}`, 2500);
    } catch (e) { app.toast(`Loudness: ${e.message}`); }
  }

  meters() {
    const cvs = $$("canvas[data-meter]").filter((c) => c.offsetParent);
    if (!cvs.length) return;
    const lv = this.app.audio.levels();
    for (const c of cvs) {
      const k = c.dataset.meter;
      meterDraw(c, k === "master" ? lv.master : lv.tracks[Number(k.slice(1))] || null);
    }
    const ap = this.app.audio.approxIntegrated();
    if (ap != null) for (const b of $$("[data-approx]")) b.textContent = `${ap.toFixed(1)} LUFS (approx.)`;
  }
}

