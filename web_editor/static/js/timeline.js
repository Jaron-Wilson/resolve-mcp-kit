// The timeline: track headers (lock, auto select, enable, solo, mute), the ruler with markers, video clips with
// thumbnails, titles, transitions at edit points, linked clip audio with waveforms, clip gain lines and fade handles,
// the playhead, and the selection (click, Shift, Ctrl, marquee), trim and blade tools. Several pages show one:
// the Edit page (mode "edit"), the Cut page's overview and zoomed timelines ("overview", "cut"), Fairlight's audio
// tracks ("fairlight") and Deliver ("deliver"). They all edit the same edit list.

import { $, el, contextMenu } from "./ui.js";
import { icon } from "./icons.js";
import * as E from "./editops.js";

const BAR = 15;
const MODES = {
  edit: { ruler: 30, vh: 58, ah: 46, heads: 186 },
  deliver: { ruler: 30, vh: 50, ah: 34, heads: 186 },
  cut: { ruler: 24, vh: 46, ah: 30, heads: 70 },
  overview: { ruler: 16, vh: 18, ah: 12, heads: 70, fit: true },
  fairlight: { ruler: 26, vh: 0, ah: 84, heads: 186, audioOnly: true },
};
export const FLAG_COLORS = { Blue: "#3f7fd9", Cyan: "#35b6c4", Green: "#4cb35b", Yellow: "#d8c23a", Red: "#d9483f", Pink: "#d465b0", Purple: "#8f62d6", Fuchsia: "#c44fc4", Rose: "#e07b8f", Lavender: "#a89be0", Sky: "#7bc0e8", Mint: "#7ed6b0", Lemon: "#e8e07b", Sand: "#c9b58a", Cocoa: "#8a6a4a", Cream: "#efe6cf" };
// clip gain line: -36 dB at the bottom of the audio clip, +12 dB at the top
const G_TOP = 12, G_BOT = -36;

export class Timeline {
  constructor(app, root, { interactive = true, mode = "edit", zoomInput = null } = {}) {
    this.app = app;
    this.root = root;
    this.interactive = interactive;
    this.mode = mode;
    this.M = MODES[mode] || MODES.edit;
    this.zoomInput = zoomInput;
    this.ppf = 2;               // pixels per frame
    this.tool = "select";
    this.snap = true;
    root.tabIndex = 0;
    root.innerHTML = "";
    root.classList.add("tl-root", `tl-${mode}`);
    root.style.setProperty("--heads", `${this.M.heads}px`);
    root.style.setProperty("--ruler", `${this.M.ruler}px`);
    this.heads = el("div", { class: "tl-heads" });
    this.body = el("div", { class: "tl-body" });
    this.inner = el("div", { class: "tl-inner" });
    this.body.append(this.inner);
    root.append(this.heads, this.body);
    this.playhead = el("div", { class: "playhead" });
    this.bladeLine = el("div", { class: "blade-line hidden" });
    this.marquee = el("div", { class: "marquee hidden" });
    new ResizeObserver(() => this.render()).observe(root);
    this.body.addEventListener("scroll", () => { this.heads.scrollTop = this.body.scrollTop; });
    if (interactive) this._wire();
  }

  tracks() {
    const S = this.app.state;
    const nv = Math.max(2, ...S.clips.map((c) => c.track));
    const list = [];
    if (!this.M.audioOnly) for (let t = nv; t >= 1; t--) list.push({ kind: "video", n: t });
    for (let t = 1; t <= nv; t++) list.push({ kind: "audio", n: t });
    let y = this.M.ruler;
    let ah = this.M.ah;
    if (this.M.audioOnly) ah = Math.max(this.M.ah, Math.floor((this.root.clientHeight - this.M.ruler - 4) / nv));
    for (const tr of list) { tr.y = y; tr.h = tr.kind === "video" ? this.M.vh : ah; y += tr.h; }
    return list;
  }

  setZoom(v) {
    // 0..100 -> 0.05 .. 12 px per frame, log scale
    this.ppf = Math.exp(Math.log(0.05) + (v / 100) * (Math.log(12) - Math.log(0.05)));
    this.render();
  }

  zoomValueFor(ppf) {
    return Math.max(0, Math.min(100, ((Math.log(ppf) - Math.log(0.05)) / (Math.log(12) - Math.log(0.05))) * 100));
  }

  x(frame) { return frame * this.ppf; }
  frameAt(clientX) {
    const r = this.body.getBoundingClientRect();
    return Math.max(0, Math.round((clientX - r.left + this.body.scrollLeft) / this.ppf));
  }
  rowAt(clientY) {
    const r = this.body.getBoundingClientRect();
    const y = clientY - r.top + this.body.scrollTop;
    return this.tracks().find((t) => y >= t.y && y < t.y + t.h) || null;
  }

  _head(tr) {
    const app = this.app;
    const key = `${tr.kind === "video" ? "V" : "A"}${tr.n}`;
    const ts = app.trackState(key);
    const btn = (cls, title, html, on, fn) => el("button", { class: `tbtn ${cls}${on ? " on" : ""}`, title, html,
      onclick: (e) => { e.stopPropagation(); fn(); } });
    const count = this.app.state.clips.filter((c) => c.track === tr.n && (tr.kind === "video" || app.hasAudio(c))).length;
    const small = this.mode === "overview" || this.mode === "cut";
    const head = el("div", { class: `tl-head ${tr.kind}${ts.lock ? " locked" : ""}`, style: `top:${tr.y}px;height:${tr.h}px` },
      el("div", { class: "tname" }, el("b", {}, key), small ? null : el("span", {}, tr.kind === "video" ? `Video ${tr.n} · ${count} Clip${count === 1 ? "" : "s"}` : `Audio ${tr.n}`)));
    if (!this.interactive || this.mode === "overview") return head;
    if (this.mode === "cut") {
      head.append(btn(ts.lock ? "lockon on" : "", ts.lock ? "Unlock track" : "Lock track", icon("lock"), ts.lock, () => app.toggleTrack(key, "lock")));
      return head;
    }
    head.append(btn(ts.lock ? "lockon on" : "", ts.lock ? "Unlock track" : "Lock track", icon("lock"), ts.lock, () => app.toggleTrack(key, "lock")),
      btn("as", "Auto Track Selector: edits at the playhead and Up/Down use this track", icon("autosel"), ts.as !== false, () => app.toggleTrack(key, "as")));
    if (tr.kind === "video") {
      head.append(btn(ts.off ? "offv" : "on", ts.off ? "Enable video track (it is hidden and not rendered)" : "Disable video track (hide it and leave it out of renders)",
        icon("monitor"), !ts.off, () => app.toggleTrack(key, "off")));
    } else {
      head.append(btn("solo", "Solo (playback and render)", "S", ts.solo, () => app.toggleTrack(key, "solo")),
        btn("mute", "Mute (playback and render)", "M", ts.mute, () => app.toggleTrack(key, "mute")),
        el("span", { class: "tchan", title: "Track fader" }, `${(ts.fader || 0) > 0 ? "+" : ""}${(ts.fader || 0).toFixed(1)}`));
    }
    return head;
  }

  fitZoom() {
    const w = Math.max(50, this.body.clientWidth - 12);
    this.ppf = Math.max(0.01, w / Math.max(30, this.app.endFrame()));
  }

  render() {
    const S = this.app.state;
    if (this.M.fit) this.fitZoom();
    const tracks = this.tracks();
    const end = Math.max(this.app.endFrame(), Math.round(S.timeline.fps * (this.M.fit ? 1 : 30)));
    const width = this.M.fit ? this.body.clientWidth : Math.max(this.body.clientWidth, this.x(end) + 300);
    const R = this.M.ruler;
    this.inner.style.width = `${width}px`;
    this.inner.style.height = `${(tracks.length ? tracks[tracks.length - 1].y + tracks[tracks.length - 1].h : R) + 2}px`;
    this.inner.innerHTML = "";
    this.heads.innerHTML = "";
    this.heads.append(el("div", { class: "tl-head corner", style: `top:0;height:${R}px` }, el("span", { class: "tc", "data-tc-small": "" }, this.app.tc(S.playhead))));
    const ruler = el("div", { class: "tl-ruler", style: `height:${R}px` });
    const rc = el("canvas");
    ruler.append(rc);
    this.inner.append(ruler);
    this._drawRuler(rc, width);
    for (const mk of S.markers || []) {
      const m = el("div", { class: "tl-marker", style: `left:${this.x(mk.frame)}px;top:${Math.max(0, R - 15)}px;background:${FLAG_COLORS[mk.color] || mk.color}`, title: `${mk.name || "Marker"} at ${this.app.tc(mk.frame)}` });
      m.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.app.pause(); this.app.seek(mk.frame); });
      ruler.append(m);
    }
    const fps = S.timeline.fps;
    const plan = this.app.plan();
    for (const tr of tracks) {
      const key = `${tr.kind === "video" ? "V" : "A"}${tr.n}`;
      const ts = this.app.trackState(key);
      const vts = this.app.trackState(`V${tr.n}`);
      this.heads.append(this._head(tr));
      const row = el("div", { class: `tl-track ${tr.kind}${ts.lock ? " locked" : ""}${(tr.kind === "video" && ts.off) || (tr.kind === "audio" && this.app.isMuted(tr.n)) ? " off" : ""}`,
        style: `top:${tr.y}px;height:${tr.h}px`, "data-track": tr.n, "data-kind": tr.kind });
      this.inner.append(row);
      for (const c of S.clips.filter((c) => c.track === tr.n)) {
        const title = E.isTitle(c);
        const m = title ? {} : this.app.media[c.media] || {};
        if (tr.kind === "audio" && !this.app.hasAudio(c)) continue;
        const sel = this.app.isSelected(c.id);
        const w = Math.max(2, this.x(c.dur) - 1);
        const name = title ? (c.title.text || "Text").split("\n")[0] : m.name || "?";
        const box = el("div", { class: `clip${tr.kind === "audio" ? " audio" : ""}${title ? " title" : ""}${c.fusion && c.fusion.nodes && c.fusion.nodes.length > 2 ? " fusion" : ""}${sel ? " sel" : ""}`,
          style: `left:${this.x(c.start)}px;width:${w}px`, "data-clip": c.id, title: `${name}\n${this.app.tc(c.start)} to ${this.app.tc(c.start + c.dur)}` });
        const bar = el("div", { class: "cbar" });
        if (c.flag) bar.append(el("i", { class: "cflag", style: `background:${c.flag}` }));
        if (title) bar.append(el("i", { class: "ckind", html: icon("title") }));
        else if (box.classList.contains("fusion")) bar.append(el("i", { class: "ckind", html: icon("fusion") }));
        bar.append(el("span", { class: "cname" }, name));
        box.append(bar);
        if (tr.kind === "video") {
          if (!title && m.thumb_url && tr.h > 24) box.append(el("div", { class: "thumbs", style: `background-image:url(${m.thumb_url})` }));
          if (this.interactive && !vts.lock && this.mode !== "overview") box.append(el("div", { class: "trim l", "data-trim": "l" }), el("div", { class: "trim r", "data-trim": "r" }));
        } else {
          const wave = this.app.wave(c.media);
          const wh = tr.h - BAR - 4;
          if (wave && wave.peaks.length && w > 4 && wh > 4) box.append(this._wave(wave, c, Math.min(w, 4000), wh, fps));
          if (this.mode !== "overview" && tr.h >= 26) this._gainLine(box, c, w, tr.h);
        }
        row.append(box);
      }
      if (tr.kind === "video") this._transitions(row, plan, tr.n, this.mode === "overview");
    }
    if (S.markIn != null || S.markOut != null) {
      const a = S.markIn ?? 0, b = S.markOut ?? this.app.endFrame();
      this.inner.append(el("div", { class: "inout", style: `left:${this.x(a)}px;width:${Math.max(1, this.x(b - a))}px;height:${R}px` }));
    }
    this.inner.append(this.playhead, this.bladeLine, this.marquee);
    this.root.classList.toggle("blade", this.tool === "blade");
    this.root.classList.toggle("trim-mode", this.tool === "trim");
    this.updatePlayhead();
  }

  // transitions as items at the edit points, with handles to change their length
  _transitions(row, plan, track, passive = false) {
    const app = this.app;
    for (const it of app.transitionItems(plan, track)) {
      const c = app.clipById(it.owner);
      const t = it.side === "in" ? c.tIn : c.tOut;
      const sel = app.selTrans && app.selTrans.id === c.id && app.selTrans.side === it.side;
      const box = el("div", { class: `trans ${t.kind}${sel ? " sel" : ""}`, style: `left:${this.x(it.a)}px;width:${Math.max(6, this.x(it.b - it.a))}px`,
        title: `${E.TRANSITIONS[t.kind]}: ${it.b - it.a} frames${it.b - it.a < t.dur ? ` (of ${t.dur}: not enough handles)` : ""}`,
        "data-trans": c.id, "data-side": it.side });
      if (!passive && this.x(it.b - it.a) > 46) box.append(el("span", {}, E.TRANSITIONS[t.kind]));
      if (!passive) box.append(el("i", { class: "th l", "data-th": "l" }), el("i", { class: "th r", "data-th": "r" }));
      row.append(box);
    }
  }

  // the clip gain line (rubber band) and the fade handles on an audio clip
  _gainLine(box, c, w, h) {
    const a = c.audio || {};
    const top = BAR, hh = h - BAR - 3;
    const y = top + ((G_TOP - E.clamp(a.gain || 0, G_BOT, G_TOP)) / (G_TOP - G_BOT)) * hh;
    const fi = this.x(a.fadeIn || 0), fo = this.x(a.fadeOut || 0);
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "gainsvg");
    svg.setAttribute("width", w); svg.setAttribute("height", h);
    const pl = document.createElementNS(NS, "polyline");
    const bot = top + hh;
    pl.setAttribute("points", `0,${fi ? bot : y} ${fi},${y} ${w - fo},${y} ${w},${fo ? bot : y}`);
    svg.append(pl);
    box.append(svg);
    box.append(el("div", { class: "gainline", style: `top:${y - 3}px`, "data-gain": "1", title: `Clip gain ${(a.gain || 0).toFixed(1)} dB: drag up or down (double-click: 0 dB)` }));
    box.append(el("i", { class: "fadeh in", style: `left:${Math.max(0, fi - 4)}px;top:${top}px`, "data-fade": "in", title: `Fade in ${a.fadeIn || 0} frames: drag` }),
      el("i", { class: "fadeh out", style: `left:${Math.min(w - 8, w - fo - 4)}px;top:${top}px`, "data-fade": "out", title: `Fade out ${a.fadeOut || 0} frames: drag` }));
  }

  _wave(wave, c, w, h, fps) {
    const cv = el("canvas", { class: "wave" });
    const dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.width = `${w}px`; cv.style.height = `${h}px`;
    const ctx = cv.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "rgba(170, 235, 190, 0.85)";
    const a = (c.in / fps) * wave.rate, b = ((c.in + c.dur) / fps) * wave.rate;
    const mid = h / 2;
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor(a + ((b - a) * x) / w), i1 = Math.max(i0 + 1, Math.floor(a + ((b - a) * (x + 1)) / w));
      let p = 0;
      for (let i = i0; i < i1 && i < wave.peaks.length; i++) p = Math.max(p, wave.peaks[i]);
      // the waveform follows the clip gain and fades, as Resolve draws it
      const local = ((x + 0.5) / w) * c.dur;
      const v = Math.min(h / 2 - 1, (p / 255) * (h / 2 - 1) * E.clipAudioGain(c, local));
      ctx.fillRect(x, mid - v, 1, Math.max(1, v * 2));
    }
    return cv;
  }

  _drawRuler(rc, width) {
    const S = this.app.state;
    const R = this.M.ruler;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.min(width, 32000);
    rc.width = Math.round(w * dpr); rc.height = R * dpr;
    rc.style.width = `${w}px`; rc.style.height = `${R}px`;
    const ctx = rc.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.strokeStyle = "#5a5a60";
    ctx.fillStyle = "#a2a2a8";
    ctx.font = "10px ui-monospace, Consolas, monospace";
    const fps = S.timeline.fps;
    let major = fps;
    for (const s of [1, 5, 10, Math.round(fps / 2), fps, 2 * fps, 5 * fps, 10 * fps, 30 * fps, 60 * fps, 300 * fps, 600 * fps])
      if (s * this.ppf >= 100) { major = s; break; }
    const minor = Math.max(1, major / 10);
    for (let f = 0; this.x(f) < w; f += minor) {
      const X = Math.round(this.x(f)) + 0.5;
      const k = Math.round(f / minor);
      const isMajor = Math.abs(f / major - Math.round(f / major)) < 1e-6;
      ctx.beginPath(); ctx.moveTo(X, R); ctx.lineTo(X, isMajor ? R * 0.4 : k % 5 === 0 ? R * 0.7 : R * 0.83); ctx.stroke();
      if (isMajor && R >= 20) ctx.fillText(this.app.tc(f), X + 3, 10);
    }
  }

  updatePlayhead() {
    const S = this.app.state;
    this.playhead.style.left = `${this.x(S.playhead)}px`;
    const t = this.heads.querySelector("[data-tc-small]");
    if (t) t.textContent = this.app.tc(S.playhead);
    // keep the playhead in view while playing (the Cut page's lower timeline keeps it in the middle)
    if (this.app.playing || this.follow) {
      const X = this.x(S.playhead);
      if (this.follow && !this.dragging) this.body.scrollLeft = Math.max(0, X - this.body.clientWidth / 2);
      else if (X < this.body.scrollLeft || X > this.body.scrollLeft + this.body.clientWidth - 40)
        this.body.scrollLeft = Math.max(0, X - 80);
    }
  }

  // ---- interaction ----

  _wire() {
    const app = this.app;
    this.body.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.root.focus();
      app.setActiveViewer("timeline");
      const r = this.body.getBoundingClientRect();
      const y = e.clientY - r.top + this.body.scrollTop;
      if (y < this.M.ruler || this.mode === "overview") { this._scrub(e); return; }
      const tb = e.target.closest(".trans");
      if (tb) { this._transDrag(e, tb); return; }
      const box = e.target.closest(".clip");
      if (!box) { this._marquee(e); return; }
      const clip = app.clipById(box.dataset.clip);
      if (!clip) return;
      if (app.trackLocked(clip.track)) { app.selectClip(clip.id, false); return; }
      if (this.tool === "blade") {
        app.splitAt(clip, this.frameAt(e.clientX));
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl) { app.toggleSel(clip.id); return; }
      if (e.shiftKey) app.addSel(clip.id);
      else if (!app.isSelected(clip.id)) app.selectClip(clip.id, false);
      else app.setPrimary(clip.id);
      if (app.posLock) return;
      if (e.target.dataset.gain) { this._gainDrag(e, clip); return; }
      if (e.target.dataset.fade) { this._fadeDrag(e, clip, e.target.dataset.fade); return; }
      const trim = box.classList.contains("audio") ? undefined : e.target.dataset.trim;
      if (trim || this.tool === "trim") this._drag(e, clip, trim);
      else this._groupDrag(e, clip);
    });
    this.body.addEventListener("dblclick", (e) => {
      const g = e.target.closest("[data-gain]");
      if (g) {
        const c = app.clipById(g.closest(".clip").dataset.clip);
        if (c) { c.audio = { ...(c.audio || {}), gain: 0 }; app.timelineChanged(true); }
      }
    });
    this.body.addEventListener("pointermove", (e) => {
      if (this.tool !== "blade") return;
      const f = this.frameAt(e.clientX);
      this.bladeLine.classList.remove("hidden");
      this.bladeLine.style.left = `${this.x(f)}px`;
    });
    this.body.addEventListener("pointerleave", () => this.bladeLine.classList.add("hidden"));
    this.body.addEventListener("contextmenu", (e) => {
      const tb = e.target.closest(".trans");
      if (tb) {
        e.preventDefault();
        const c = app.clipById(tb.dataset.trans);
        app.selectTransition(c.id, tb.dataset.side);
        contextMenu(e.clientX, e.clientY, [
          ...Object.entries(E.TRANSITIONS).map(([k, n]) => ({ label: n, checked: (tb.dataset.side === "in" ? c.tIn : c.tOut)?.kind === k, run: () => app.setTransition(c, tb.dataset.side, k) })),
          "-", { label: "Delete Transition", key: "Delete", run: () => app.setTransition(c, tb.dataset.side, null) }]);
        return;
      }
      const box = e.target.closest(".clip");
      if (!box) return;
      e.preventDefault();
      const clip = app.clipById(box.dataset.clip);
      if (!app.isSelected(clip.id)) app.selectClip(clip.id, false);
      const many = app.sel.size > 1;
      contextMenu(e.clientX, e.clientY, [
        { label: "Split at Playhead", key: "Ctrl+B", run: () => app.splitAt(clip, app.state.playhead) },
        { label: many ? `Delete ${app.sel.size} Clips` : "Delete", key: "Backspace", run: () => app.deleteSelected(false) },
        { label: many ? `Ripple Delete ${app.sel.size} Clips` : "Ripple Delete", key: "Shift+Delete", run: () => app.deleteSelected(true) },
        "-",
        { label: "Add Cross Dissolve at Start", run: () => app.setTransition(clip, "in", "dissolve") },
        { label: "Add Cross Dissolve at End", run: () => app.transitionAtEnd(clip, "dissolve") },
        "-",
        ...Object.entries(FLAG_COLORS).slice(0, 6).map(([n, col]) => ({ label: `Flag ${n}`, swatch: col, checked: clip.flag === col, run: () => app.setFlag(clip, col) })),
        { label: "Clear Flag", off: !clip.flag, run: () => app.setFlag(clip, null) },
        "-",
        { label: "Open in Fusion Page", off: E.isTitle(clip), run: () => { app.selectClip(clip.id, true); app.showPage("fusion"); } },
        { label: "Open in Color Page", run: () => { app.selectClip(clip.id, true); app.showPage("color"); } },
      ]);
    });
    // media dropped from the pool (one clip or several), transitions and titles from the Effects library
    this.body.addEventListener("dragover", (e) => {
      const t = e.dataTransfer.types;
      if (t.includes("text/x-media") || t.includes("text/x-media-list") || t.includes("text/x-fx")) e.preventDefault();
    });
    this.body.addEventListener("drop", (e) => {
      const fxs = e.dataTransfer.getData("text/x-fx");
      const list = e.dataTransfer.getData("text/x-media-list");
      const id = e.dataTransfer.getData("text/x-media");
      if (!fxs && !list && !id) return;
      e.preventDefault();
      const tr = this.rowAt(e.clientY);
      const track = tr ? tr.n : 1;
      const f = this.frameAt(e.clientX);
      if (fxs) {
        const fx = JSON.parse(fxs);
        const box = document.elementsFromPoint(e.clientX, e.clientY).map((x) => x.closest && x.closest(".clip")).find(Boolean);
        if (fx.type === "title") app.addTitle(track, f);
        else if (box) app.dropTransition(app.clipById(box.dataset.clip), f, fx.kind);
        else app.toast("Drop a transition on a clip, near the edit point");
        return;
      }
      const ids = list ? JSON.parse(list) : [id];
      app.placeMany(ids, track, f);
    });
    this.body.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const z = this.zoomInput || $("#tl-zoom");
      z.value = Math.max(0, Math.min(100, Number(z.value) - Math.sign(e.deltaY) * 4));
      this.setZoom(Number(z.value));
    }, { passive: false });
  }

  _scrub(e) {
    const app = this.app;
    app.pause();
    const mv = (ev) => app.seek(this.frameAt(ev.clientX));
    mv(e);
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  // drag on empty space: a selection rectangle across tracks and time; a click without dragging moves the playhead
  _marquee(e) {
    const app = this.app;
    const r0 = this.body.getBoundingClientRect();
    const x0 = e.clientX - r0.left + this.body.scrollLeft, y0 = e.clientY - r0.top + this.body.scrollTop;
    const mode = e.ctrlKey || e.metaKey ? "toggle" : e.shiftKey ? "add" : "set";
    const before = new Set(app.sel);
    let moved = false;
    const tracks = this.tracks();
    const mv = (ev) => {
      const r = this.body.getBoundingClientRect();
      const x1 = ev.clientX - r.left + this.body.scrollLeft, y1 = ev.clientY - r.top + this.body.scrollTop;
      if (!moved && Math.hypot(x1 - x0, y1 - y0) < 4) return;
      moved = true;
      const L = Math.min(x0, x1), T = Math.max(this.M.ruler, Math.min(y0, y1)), Wd = Math.abs(x1 - x0), Hd = Math.max(y0, y1) - T;
      Object.assign(this.marquee.style, { left: `${L}px`, top: `${T}px`, width: `${Wd}px`, height: `${Math.max(0, Hd)}px` });
      this.marquee.classList.remove("hidden");
      const rows = tracks.filter((t) => t.y < T + Hd && t.y + t.h > T);
      const hit = E.hitClips(app.state.clips, Math.floor(L / this.ppf), Math.ceil((L + Wd) / this.ppf), rows, (c) => app.hasAudio(c));
      let next;
      if (mode === "set") next = hit;
      else if (mode === "add") next = new Set([...before, ...hit]);
      else { next = new Set(before); for (const id of hit) { if (next.has(id)) next.delete(id); else next.add(id); } }
      app.setSelection(next, true);
      for (const b of this.inner.querySelectorAll(".clip")) b.classList.toggle("sel", next.has(b.dataset.clip));
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      this.marquee.classList.add("hidden");
      if (!moved) {
        if (mode === "set") app.setSelection(new Set());
        app.pause();
        app.seek(this.frameAt(ev.clientX));
        return;
      }
      app.setSelection(app.sel);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  snapPoints(ignore) {
    const S = this.app.state;
    const pts = [0, Math.round(S.playhead), ...(S.markers || []).map((m) => m.frame)];
    for (const c of S.clips) if (!ignore.has(c.id)) pts.push(c.start, c.start + c.dur);
    return pts;
  }

  snapFrame(f, ignore) {
    if (!this.snap) return f;
    const pts = this.snapPoints(new Set(ignore ? [ignore.id] : []));
    const tol = 8 / this.ppf;
    let best = f, bd = tol;
    for (const p of pts) if (Math.abs(p - f) < bd) { bd = Math.abs(p - f); best = p; }
    return best;
  }

  // the selected clips move together: frames and tracks, snapping on any edge, locked tracks left alone
  _groupDrag(e, clip) {
    const app = this.app;
    const locked = (t) => app.trackLocked(t);
    const group = E.moving(app.state.clips, app.sel, locked);
    if (!group.length) return;
    const ids = new Set(group.map((c) => c.id));
    const origs = new Map(group.map((c) => [c.id, { start: c.start, track: c.track, dur: c.dur }]));
    const f0 = this.frameAt(e.clientX);
    const row0 = this.rowAt(e.clientY);
    const pts = this.snapPoints(ids);
    let moved = false;
    this.dragging = true;
    const mv = (ev) => {
      let dF = this.frameAt(ev.clientX) - f0;
      const row = this.rowAt(ev.clientY);
      const dT = row && row0 && row.kind === row0.kind ? row.n - row0.n : 0;
      if (!moved && dF === 0 && dT === 0) return;
      moved = true;
      if (this.snap) dF = E.snapGroup([...origs.values()], dF, pts, 8 / this.ppf);
      const m = E.clampMove([...origs.values()].map((o) => ({ ...o })), dF, dT, locked);
      E.applyMove(app.state.clips, origs, m.dF, m.dT);
      app.timelineChanged(false);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      this.dragging = false;
      if (moved) {
        app.state.clips = E.overwriteUnder(app.state.clips, ids, (c) => app.cloneClip(c));
        app.timelineChanged(true);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  _gainDrag(e, clip) {
    const app = this.app;
    const box = e.target.closest(".clip");
    const hh = box.clientHeight - BAR - 3;
    const y0 = e.clientY, g0 = (clip.audio || {}).gain || 0;
    const mv = (ev) => {
      let g = E.clamp(g0 - ((ev.clientY - y0) / hh) * (G_TOP - G_BOT), -60, G_TOP);
      if (Math.abs(g) < 0.4) g = 0;
      clip.audio = { ...(clip.audio || {}), gain: Math.round(g * 10) / 10 };
      app.timelineChanged(false);
      app.toast(`Clip gain ${clip.audio.gain.toFixed(1)} dB`, 800);
    };
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); app.timelineChanged(true); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  _fadeDrag(e, clip, side) {
    const app = this.app;
    const f0 = this.frameAt(e.clientX);
    const a0 = { ...(clip.audio || {}) };
    const k0 = side === "in" ? a0.fadeIn || 0 : a0.fadeOut || 0;
    const mv = (ev) => {
      const d = this.frameAt(ev.clientX) - f0;
      const v = E.clamp(k0 + (side === "in" ? d : -d), 0, clip.dur);
      clip.audio = { ...(clip.audio || {}), [side === "in" ? "fadeIn" : "fadeOut"]: Math.round(v) };
      app.timelineChanged(false);
    };
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); app.timelineChanged(true); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  // a transition: click selects it; dragging its edges changes its length
  _transDrag(e, tb) {
    const app = this.app;
    const c = app.clipById(tb.dataset.trans);
    const side = tb.dataset.side;
    app.selectTransition(c.id, side);
    const handle = e.target.dataset.th;
    if (!handle) return;
    const t = side === "in" ? c.tIn : c.tOut;
    const f0 = this.frameAt(e.clientX), d0 = t.dur;
    const twoSided = side === "in" && app.state.clips.some((x) => x !== c && x.track === c.track && x.start + x.dur === c.start);
    const mv = (ev) => {
      const d = this.frameAt(ev.clientX) - f0;
      const k = handle === "r" ? d : -d;
      t.dur = Math.max(1, Math.round(d0 + k * (twoSided ? 2 : 1)));
      app.timelineChanged(false);
    };
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); app.timelineChanged(true); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }

  // one clip: trim an edge, or in Trim Edit Mode ripple an edge or slip the source
  _drag(e, clip, trim) {
    const app = this.app;
    const f0 = this.frameAt(e.clientX);
    const orig = { start: clip.start, dur: clip.dur, in: clip.in, track: clip.track };
    const maxFrames = E.mediaFrames(clip, app.media, app.state.timeline.fps);
    // Trim Edit Mode: edges ripple the clips after them, the middle of a clip slips its source
    const ripple = this.tool === "trim";
    const after = ripple ? app.state.clips.filter((c) => c !== clip && c.start >= orig.start + orig.dur && !app.trackLocked(c.track)).map((c) => [c, c.start]) : [];
    const shift = (d) => { for (const [c, s] of after) c.start = Math.max(0, s + d); };
    let moved = false;
    const mv = (ev) => {
      const d = this.frameAt(ev.clientX) - f0;
      if (!moved && d === 0) return;
      moved = true;
      if (trim === "l" && ripple) {
        // ripple the head: the clip keeps its place, its source in moves, everything after closes up
        const k = Math.max(E.isTitle(clip) ? -Infinity : -orig.in, Math.min(orig.dur - 1, d));
        clip.in = Math.max(0, orig.in + k); clip.dur = orig.dur - k; clip.start = orig.start;
        shift(-k);
      } else if (trim === "l") {
        let s = this.snapFrame(orig.start + d, clip);
        s = Math.max(E.isTitle(clip) ? 0 : orig.start - orig.in, Math.min(orig.start + orig.dur - 1, s));
        const k = s - orig.start;
        clip.start = s; clip.in = Math.max(0, orig.in + k); clip.dur = orig.dur - k;
      } else if (trim === "r") {
        let e2 = this.snapFrame(orig.start + orig.dur + d, clip);
        e2 = Math.max(orig.start + 1, Math.min(orig.start + (maxFrames - orig.in), e2));
        clip.dur = e2 - orig.start;
        if (ripple) shift(clip.dur - orig.dur);
      } else if (ripple) {
        // slip: same place and length, another part of the source
        clip.in = Math.max(0, Math.min(Number.isFinite(maxFrames) ? maxFrames - orig.dur : orig.in - d, orig.in - d));
      }
      app.timelineChanged(false);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      if (moved) app.timelineChanged(true);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }
}
