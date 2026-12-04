// The timeline: track headers (lock, auto select, enable, solo, mute), the ruler with markers, video clips with
// thumbnails, linked clip audio with waveforms, the playhead, and the selection, trim and blade tools.

import { $, el, contextMenu } from "./ui.js";
import { icon } from "./icons.js";

const RULER = 30, VH = 58, AH = 46, BAR = 15;
export const FLAG_COLORS = { Blue: "#3f7fd9", Cyan: "#35b6c4", Green: "#4cb35b", Yellow: "#d8c23a", Red: "#d9483f", Pink: "#d465b0", Purple: "#8f62d6", Fuchsia: "#c44fc4", Rose: "#e07b8f", Lavender: "#a89be0", Sky: "#7bc0e8", Mint: "#7ed6b0", Lemon: "#e8e07b", Sand: "#c9b58a", Cocoa: "#8a6a4a", Cream: "#efe6cf" };

export class Timeline {
  constructor(app, root, { interactive = true } = {}) {
    this.app = app;
    this.root = root;
    this.interactive = interactive;
    this.ppf = 2;               // pixels per frame
    this.tool = "select";
    this.snap = true;
    root.tabIndex = 0;
    root.innerHTML = "";
    this.heads = el("div", { class: "tl-heads" });
    this.body = el("div", { class: "tl-body" });
    this.inner = el("div", { class: "tl-inner" });
    this.body.append(this.inner);
    root.append(this.heads, this.body);
    this.playhead = el("div", { class: "playhead" });
    this.bladeLine = el("div", { class: "blade-line hidden" });
    new ResizeObserver(() => this.render()).observe(root);
    this.body.addEventListener("scroll", () => { this.heads.scrollTop = this.body.scrollTop; });
    if (interactive) this._wire();
  }

  tracks() {
    const S = this.app.state;
    const nv = Math.max(2, ...S.clips.map((c) => c.track));
    const list = [];
    for (let t = nv; t >= 1; t--) list.push({ kind: "video", n: t });
    for (let t = 1; t <= nv; t++) list.push({ kind: "audio", n: t });
    let y = RULER;
    for (const tr of list) { tr.y = y; tr.h = tr.kind === "video" ? VH : AH; y += tr.h; }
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

  _head(tr) {
    const app = this.app;
    const key = `${tr.kind === "video" ? "V" : "A"}${tr.n}`;
    const ts = app.trackState(key);
    const btn = (cls, title, html, on, fn) => el("button", { class: `tbtn ${cls}${on ? " on" : ""}`, title, html,
      onclick: (e) => { e.stopPropagation(); fn(); } });
    const count = this.app.state.clips.filter((c) => c.track === tr.n && (tr.kind === "video" || (app.media[c.media] || {}).audio)).length;
    const head = el("div", { class: `tl-head ${tr.kind}${ts.lock ? " locked" : ""}`, style: `top:${tr.y}px;height:${tr.h}px` },
      el("div", { class: "tname" }, el("b", {}, key), el("span", {}, tr.kind === "video" ? `Video ${tr.n} · ${count} Clip${count === 1 ? "" : "s"}` : `Audio ${tr.n}`)));
    if (!this.interactive) return head;
    head.append(btn(ts.lock ? "lockon on" : "", ts.lock ? "Unlock track" : "Lock track", icon("lock"), ts.lock, () => app.toggleTrack(key, "lock")),
      btn("as", "Auto Track Selector: edits at the playhead and Up/Down use this track", icon("autosel"), ts.as !== false, () => app.toggleTrack(key, "as")));
    if (tr.kind === "video") {
      head.append(btn(ts.off ? "offv" : "on", ts.off ? "Enable video track (it is hidden and not rendered)" : "Disable video track (hide it and leave it out of renders)",
        icon("monitor"), !ts.off, () => app.toggleTrack(key, "off")));
    } else {
      head.append(btn("solo", "Solo (playback)", "S", ts.solo, () => app.toggleTrack(key, "solo")),
        btn("mute", "Mute (playback; renders keep clip audio in this version)", "M", ts.mute, () => app.toggleTrack(key, "mute")),
        el("span", { class: "tchan" }, "2.0"));
    }
    return head;
  }

  render() {
    const S = this.app.state;
    const tracks = this.tracks();
    const end = Math.max(this.app.endFrame(), Math.round(S.timeline.fps * 30));
    const width = Math.max(this.body.clientWidth, this.x(end) + 300);
    this.inner.style.width = `${width}px`;
    this.inner.innerHTML = "";
    this.heads.innerHTML = "";
    this.heads.append(el("div", { class: "tl-head corner", style: `top:0;height:${RULER}px` }, el("span", { class: "tc", "data-tc-small": "" }, this.app.tc(S.playhead))));
    const ruler = el("div", { class: "tl-ruler" });
    const rc = el("canvas");
    ruler.append(rc);
    this.inner.append(ruler);
    this._drawRuler(rc, width);
    for (const mk of S.markers || []) {
      const m = el("div", { class: "tl-marker", style: `left:${this.x(mk.frame)}px;background:${FLAG_COLORS[mk.color] || mk.color}`, title: `${mk.name || "Marker"} at ${this.app.tc(mk.frame)}` });
      m.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.app.pause(); this.app.seek(mk.frame); });
      ruler.append(m);
    }
    const fps = S.timeline.fps;
    for (const tr of tracks) {
      const key = `${tr.kind === "video" ? "V" : "A"}${tr.n}`;
      const ts = this.app.trackState(key);
      const vts = this.app.trackState(`V${tr.n}`);
      this.heads.append(this._head(tr));
      const row = el("div", { class: `tl-track ${tr.kind}${ts.lock ? " locked" : ""}${(tr.kind === "video" && ts.off) || (tr.kind === "audio" && this.app.isMuted(tr.n)) ? " off" : ""}`,
        style: `top:${tr.y}px;height:${tr.h}px`, "data-track": tr.n, "data-kind": tr.kind });
      this.inner.append(row);
      for (const c of S.clips.filter((c) => c.track === tr.n)) {
        const m = this.app.media[c.media] || {};
        if (tr.kind === "audio" && !m.audio) continue;
        const sel = c.id === S.clipId;
        const w = Math.max(2, this.x(c.dur) - 1);
        const box = el("div", { class: `clip${tr.kind === "audio" ? " audio" : ""}${sel ? " sel" : ""}`,
          style: `left:${this.x(c.start)}px;width:${w}px`, "data-clip": c.id, title: `${m.name || "?"}\n${this.app.tc(c.start)} to ${this.app.tc(c.start + c.dur)}` });
        const bar = el("div", { class: "cbar" });
        if (c.flag) bar.append(el("i", { class: "cflag", style: `background:${c.flag}` }));
        bar.append(el("span", { class: "cname" }, m.name || "?"));
        box.append(bar);
        if (tr.kind === "video") {
          if (m.thumb_url) box.append(el("div", { class: "thumbs", style: `background-image:url(${m.thumb_url})` }));
          if (this.interactive && !vts.lock) box.append(el("div", { class: "trim l", "data-trim": "l" }), el("div", { class: "trim r", "data-trim": "r" }));
        } else {
          const wave = this.app.wave(c.media);
          if (wave && wave.peaks.length && w > 4) box.append(this._wave(wave, c, Math.min(w, 4000), tr.h - BAR - 4, fps));
        }
        row.append(box);
      }
    }
    if (S.markIn != null || S.markOut != null) {
      const a = S.markIn ?? 0, b = S.markOut ?? this.app.endFrame();
      this.inner.append(el("div", { class: "inout", style: `left:${this.x(a)}px;width:${Math.max(1, this.x(b - a))}px` }));
    }
    this.inner.append(this.playhead, this.bladeLine);
    this.root.classList.toggle("blade", this.tool === "blade");
    this.root.classList.toggle("trim-mode", this.tool === "trim");
    this.updatePlayhead();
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
      const v = (p / 255) * (h / 2 - 1);
      ctx.fillRect(x, mid - v, 1, Math.max(1, v * 2));
    }
    return cv;
  }

  _drawRuler(rc, width) {
    const S = this.app.state;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.min(width, 32000);
    rc.width = Math.round(w * dpr); rc.height = RULER * dpr;
    rc.style.width = `${w}px`; rc.style.height = `${RULER}px`;
    const ctx = rc.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.strokeStyle = "#5a5a60";
    ctx.fillStyle = "#a2a2a8";
    ctx.font = "10px ui-monospace, Consolas, monospace";
    const fps = S.timeline.fps;
    let major = fps;
    for (const s of [1, 5, 10, Math.round(fps / 2), fps, 2 * fps, 5 * fps, 10 * fps, 30 * fps, 60 * fps, 300 * fps])
      if (s * this.ppf >= 100) { major = s; break; }
    const minor = Math.max(1, major / 10);
    for (let f = 0; this.x(f) < w; f += minor) {
      const X = Math.round(this.x(f)) + 0.5;
      const k = Math.round(f / minor);
      const isMajor = Math.abs(f / major - Math.round(f / major)) < 1e-6;
      ctx.beginPath(); ctx.moveTo(X, RULER); ctx.lineTo(X, isMajor ? 12 : k % 5 === 0 ? 21 : 25); ctx.stroke();
      if (isMajor) ctx.fillText(this.app.tc(f), X + 3, 10);
    }
  }

  updatePlayhead() {
    const S = this.app.state;
    this.playhead.style.left = `${this.x(S.playhead)}px`;
    const t = this.heads.querySelector("[data-tc-small]");
    if (t) t.textContent = this.app.tc(S.playhead);
    // keep the playhead in view while playing
    if (this.app.playing) {
      const X = this.x(S.playhead);
      if (X < this.body.scrollLeft || X > this.body.scrollLeft + this.body.clientWidth - 40)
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
      const y = e.clientY - r.top;
      if (y < RULER) { this._scrub(e); return; }
      const box = e.target.closest(".clip");
      if (!box) { this._scrub(e); return; }
      const clip = app.clipById(box.dataset.clip);
      if (!clip) return;
      if (app.trackLocked(clip.track)) { app.selectClip(clip.id, false); return; }
      if (this.tool === "blade") {
        app.splitAt(clip, this.frameAt(e.clientX));
        return;
      }
      app.selectClip(clip.id, false);
      if (box.classList.contains("audio")) return;
      if (app.posLock) return;
      const trim = e.target.dataset.trim;
      this._drag(e, clip, trim);
    });
    this.body.addEventListener("pointermove", (e) => {
      if (this.tool !== "blade") return;
      const f = this.frameAt(e.clientX);
      this.bladeLine.classList.remove("hidden");
      this.bladeLine.style.left = `${this.x(f)}px`;
    });
    this.body.addEventListener("pointerleave", () => this.bladeLine.classList.add("hidden"));
    this.body.addEventListener("contextmenu", (e) => {
      const box = e.target.closest(".clip");
      if (!box) return;
      e.preventDefault();
      const clip = app.clipById(box.dataset.clip);
      app.selectClip(clip.id, false);
      contextMenu(e.clientX, e.clientY, [
        { label: "Split at Playhead", key: "Ctrl+B", run: () => app.splitAt(clip, app.state.playhead) },
        { label: "Delete", key: "Backspace", run: () => app.deleteClip(clip, false) },
        { label: "Ripple Delete", key: "Shift+Delete", run: () => app.deleteClip(clip, true) },
        "-",
        ...Object.entries(FLAG_COLORS).slice(0, 6).map(([n, col]) => ({ label: `Flag ${n}`, swatch: col, checked: clip.flag === col, run: () => app.setFlag(clip, col) })),
        { label: "Clear Flag", off: !clip.flag, run: () => app.setFlag(clip, null) },
        "-",
        { label: "Open in Color Page", run: () => { app.selectClip(clip.id, true); app.showPage("color"); } },
      ]);
    });
    // media dropped from the pool
    this.body.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("text/x-media")) e.preventDefault(); });
    this.body.addEventListener("drop", (e) => {
      const id = e.dataTransfer.getData("text/x-media");
      if (!id) return;
      e.preventDefault();
      const r = this.body.getBoundingClientRect();
      const y = e.clientY - r.top;
      const tr = this.tracks().find((t) => t.kind === "video" && y >= t.y && y < t.y + t.h);
      app.placeMedia(id, tr ? tr.n : 1, this.frameAt(e.clientX), "overwrite");
    });
    this.body.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const z = $("#tl-zoom");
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

  snapFrame(f, ignore) {
    if (!this.snap) return f;
    const S = this.app.state;
    const pts = [0, S.playhead, ...(S.markers || []).map((m) => m.frame)];
    for (const c of S.clips) if (c !== ignore) pts.push(c.start, c.start + c.dur);
    const tol = 8 / this.ppf;
    let best = f, bd = tol;
    for (const p of pts) if (Math.abs(p - f) < bd) { bd = Math.abs(p - f); best = p; }
    return best;
  }

  _drag(e, clip, trim) {
    const app = this.app;
    const f0 = this.frameAt(e.clientX);
    const orig = { start: clip.start, dur: clip.dur, in: clip.in, track: clip.track };
    const m = app.media[clip.media] || {};
    const maxFrames = m.kind === "still" ? Infinity : Math.floor((m.duration || 0) * app.state.timeline.fps);
    // Trim Edit Mode: edges ripple the clips after them, the middle of a clip slips its source
    const ripple = this.tool === "trim";
    const after = ripple ? app.state.clips.filter((c) => c !== clip && c.start >= orig.start + orig.dur && !app.trackLocked(c.track)).map((c) => [c, c.start]) : [];
    const shift = (d) => { for (const [c, s] of after) c.start = Math.max(0, s + d); };
    let moved = false;
    const tracks = this.tracks();
    const mv = (ev) => {
      const d = this.frameAt(ev.clientX) - f0;
      if (!moved && Math.abs(d) < 1 && !trim) {
        const r = this.body.getBoundingClientRect();
        const y = ev.clientY - r.top;
        const tr = tracks.find((t) => t.kind === "video" && y >= t.y && y < t.y + t.h);
        if (!tr || tr.n === orig.track || ripple) return;
      }
      moved = true;
      if (trim === "l" && ripple) {
        // ripple the head: the clip keeps its place, its source in moves, everything after closes up
        const k = Math.max(-orig.in, Math.min(orig.dur - 1, d));
        clip.in = orig.in + k; clip.dur = orig.dur - k; clip.start = orig.start;
        shift(-k);
      } else if (trim === "l") {
        let s = this.snapFrame(orig.start + d, clip);
        s = Math.max(orig.start - orig.in, Math.min(orig.start + orig.dur - 1, s));
        const k = s - orig.start;
        clip.start = s; clip.in = orig.in + k; clip.dur = orig.dur - k;
      } else if (trim === "r") {
        let e2 = this.snapFrame(orig.start + orig.dur + d, clip);
        e2 = Math.max(orig.start + 1, Math.min(orig.start + (maxFrames - orig.in), e2));
        clip.dur = e2 - orig.start;
        if (ripple) shift(clip.dur - orig.dur);
      } else if (ripple) {
        // slip: same place and length, another part of the source
        clip.in = Math.max(0, Math.min(Number.isFinite(maxFrames) ? maxFrames - orig.dur : orig.in - d, orig.in - d));
      } else {
        let s = Math.max(0, orig.start + d);
        const se = this.snapFrame(s, clip), ee = this.snapFrame(s + orig.dur, clip) - orig.dur;
        s = se !== s ? se : ee;
        clip.start = Math.max(0, s);
        const r = this.body.getBoundingClientRect();
        const y = ev.clientY - r.top;
        const tr = tracks.find((t) => t.kind === "video" && y >= t.y && y < t.y + t.h);
        if (tr && !app.trackLocked(tr.n)) clip.track = tr.n;
      }
      app.timelineChanged(false);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      if (moved) {
        if (!trim && !ripple) app.clearUnder(clip);
        app.timelineChanged(true);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }
}
