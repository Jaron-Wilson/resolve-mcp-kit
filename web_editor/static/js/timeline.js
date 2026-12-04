// The Edit page: a two video track timeline with linked clip audio, the media pool and the Inspector.

import { $, $$, el, scrub, contextMenu } from "./ui.js";

const RULER = 26, VH = 52, AH = 34;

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

  x(frame) { return frame * this.ppf; }
  frameAt(clientX) {
    const r = this.body.getBoundingClientRect();
    return Math.max(0, Math.round((clientX - r.left + this.body.scrollLeft) / this.ppf));
  }

  render() {
    const S = this.app.state;
    const tracks = this.tracks();
    const end = Math.max(this.app.endFrame(), Math.round(S.timeline.fps * 30));
    const width = Math.max(this.body.clientWidth, this.x(end) + 300);
    this.inner.style.width = `${width}px`;
    this.inner.innerHTML = "";
    this.heads.innerHTML = "";
    this.heads.append(el("div", { class: "tl-head", style: `top:0;height:${RULER}px` }, el("span", { class: "tc", "data-tc-small": "" }, this.app.tc(S.playhead))));
    // ruler
    const ruler = el("div", { class: "tl-ruler" });
    const rc = el("canvas");
    ruler.append(rc);
    this.inner.append(ruler);
    this._drawRuler(rc, width);
    for (const tr of tracks) {
      this.heads.append(el("div", { class: "tl-head", style: `top:${tr.y}px;height:${tr.h}px` }, el("b", {}, `${tr.kind === "video" ? "V" : "A"}${tr.n}`),
        el("span", {}, tr.kind === "video" ? `Video ${tr.n}` : `Audio ${tr.n}`)));
      const row = el("div", { class: `tl-track ${tr.kind}`, style: `top:${tr.y}px;height:${tr.h}px`, "data-track": tr.n, "data-kind": tr.kind });
      this.inner.append(row);
      for (const c of S.clips.filter((c) => c.track === tr.n)) {
        const m = this.app.media[c.media] || {};
        if (tr.kind === "audio" && !m.audio) continue;
        const sel = c.id === S.clipId;
        const box = el("div", { class: `clip${tr.kind === "audio" ? " audio" : ""}${sel && tr.kind === "video" ? " sel" : ""}`,
          style: `left:${this.x(c.start)}px;width:${Math.max(2, this.x(c.dur) - 1)}px`, "data-clip": c.id });
        if (tr.kind === "video") {
          if (m.thumb_url) box.append(el("div", { class: "thumbs", style: `background-image:url(${m.thumb_url})` }));
          box.append(el("span", { class: "cname" }, m.name || "?"));
          if (this.interactive) box.append(el("div", { class: "trim l", "data-trim": "l" }), el("div", { class: "trim r", "data-trim": "r" }));
        } else {
          box.append(el("span", { class: "cname" }, m.name || ""));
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
    this.updatePlayhead();
  }

  _drawRuler(rc, width) {
    const S = this.app.state;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.min(width, 32000);
    rc.width = Math.round(w * dpr); rc.height = RULER * dpr;
    rc.style.width = `${w}px`; rc.style.height = `${RULER}px`;
    const ctx = rc.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.strokeStyle = "#55555c";
    ctx.fillStyle = "#9a9aa2";
    ctx.font = "10px ui-monospace, Consolas, monospace";
    const fps = S.timeline.fps;
    let major = fps;
    for (const s of [1, 5, 10, Math.round(fps / 2), fps, 2 * fps, 5 * fps, 10 * fps, 30 * fps, 60 * fps, 300 * fps])
      if (s * this.ppf >= 90) { major = s; break; }
    const minor = Math.max(1, major / 5);
    for (let f = 0; this.x(f) < w; f += minor) {
      const X = Math.round(this.x(f)) + 0.5;
      const isMajor = Math.abs(f / major - Math.round(f / major)) < 1e-6;
      ctx.beginPath(); ctx.moveTo(X, RULER); ctx.lineTo(X, isMajor ? 10 : 18); ctx.stroke();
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
      const r = this.body.getBoundingClientRect();
      const y = e.clientY - r.top;
      if (y < RULER) { this._scrub(e); return; }
      const box = e.target.closest(".clip");
      if (!box) { this._scrub(e); return; }
      const clip = app.clipById(box.dataset.clip);
      if (!clip) return;
      if (this.tool === "blade") {
        app.splitAt(clip, this.frameAt(e.clientX));
        return;
      }
      app.selectClip(clip.id, false);
      if (box.classList.contains("audio")) return;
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
    const pts = [0, S.playhead];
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
    let moved = false;
    const tracks = this.tracks();
    const mv = (ev) => {
      const d = this.frameAt(ev.clientX) - f0;
      if (!moved && Math.abs(d) < 1 && !trim) {
        const r = this.body.getBoundingClientRect();
        const y = ev.clientY - r.top;
        const tr = tracks.find((t) => t.kind === "video" && y >= t.y && y < t.y + t.h);
        if (!tr || tr.n === orig.track) return;
      }
      moved = true;
      if (trim === "l") {
        let s = this.snapFrame(orig.start + d, clip);
        s = Math.max(orig.start - orig.in, Math.min(orig.start + orig.dur - 1, s));
        const k = s - orig.start;
        clip.start = s; clip.in = orig.in + k; clip.dur = orig.dur - k;
      } else if (trim === "r") {
        let e2 = this.snapFrame(orig.start + orig.dur + d, clip);
        e2 = Math.max(orig.start + 1, Math.min(orig.start + (maxFrames - orig.in), e2));
        clip.dur = e2 - orig.start;
      } else {
        let s = Math.max(0, orig.start + d);
        const se = this.snapFrame(s, clip), ee = this.snapFrame(s + orig.dur, clip) - orig.dur;
        s = se !== s ? se : ee;
        clip.start = Math.max(0, s);
        const r = this.body.getBoundingClientRect();
        const y = ev.clientY - r.top;
        const tr = tracks.find((t) => t.kind === "video" && y >= t.y && y < t.y + t.h);
        if (tr) clip.track = tr.n;
      }
      app.timelineChanged(false);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      if (moved) {
        if (!trim) app.clearUnder(clip);
        app.timelineChanged(true);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  }
}

// ---- the media pool ----

export function drawPools(app) {
  for (const root of $$("[data-pool]")) {
    root.innerHTML = "";
    const items = Object.values(app.media);
    if (!items.length) root.append(el("div", { class: "empty" }, "No media yet. Import files or make test media."));
    for (const m of items) {
      const meta = m.state !== "ready" ? (m.state === "error" ? `error: ${m.error || ""}` : "making proxy")
        : `${m.kind === "still" ? "still" : `${(m.duration || 0).toFixed(1)} s`}${m.width ? `, ${m.width}x${m.height}` : ""}`;
      const it = el("div", { class: `mitem${app.state.poolSel === m.id ? " sel" : ""}`, draggable: m.state === "ready" ? "true" : "false", title: m.name },
        m.thumb_url ? el("img", { src: m.thumb_url, draggable: "false" }) : el("div", { class: "noimg" }),
        el("div", { style: "min-width:0" }, el("div", { class: "mname" }, m.name), el("div", { class: "mmeta" }, meta)));
      it.addEventListener("click", () => { app.state.poolSel = m.id; drawPools(app); });
      it.addEventListener("dblclick", () => app.placeMedia(m.id, 1, app.endFrame(), "append"));
      it.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/x-media", m.id); e.dataTransfer.effectAllowed = "copy"; });
      root.append(it);
    }
  }
}

// ---- the Inspector ----

export function drawInspector(app) {
  const root = $("#inspector");
  root.innerHTML = "";
  const S = app.state;
  const c = app.currentClip();
  const sec = (title, ...rows) => el("div", { class: "isec" }, el("h4", {}, title), ...rows);
  if (c) {
    const t = c.transform;
    const f = (key, o) => scrub({ get: () => t[key], set: (v) => { t[key] = v; app.timelineChanged(false, true); },
      commit: () => app.timelineChanged(true), ...o });
    const flip = (key, label) => el("button", { class: t[key] ? "on" : "", onclick: (e) => { t[key] = !t[key]; e.target.classList.toggle("on", t[key]); app.timelineChanged(true); } }, label);
    const m = app.media[c.media] || {};
    root.append(
      sec("Transform",
        el("div", { class: "irow" }, el("label", {}, "Zoom"), f("zoom", { step: 0.005, min: 0.01, max: 100, digits: 3, def: 1 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Position"), f("pan", { step: 1, min: -16000, max: 16000, digits: 1, def: 0, title: "X" }), f("tilt", { step: 1, min: -16000, max: 16000, digits: 1, def: 0, title: "Y" })),
        el("div", { class: "irow" }, el("label", {}, "Rotation Angle"), f("rotation", { step: 0.2, min: -360, max: 360, digits: 2, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Flip"), flip("flipX", "Horizontal"), flip("flipY", "Vertical"))),
      sec("Cropping",
        el("div", { class: "irow" }, el("label", {}, "Crop Left"), f("cropLeft", { step: 1, min: 0, max: m.width || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Right"), f("cropRight", { step: 1, min: 0, max: m.width || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Top"), f("cropTop", { step: 1, min: 0, max: m.height || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Bottom"), f("cropBottom", { step: 1, min: 0, max: m.height || 8192, digits: 1, def: 0 }), el("span"))),
      el("div", { style: "color:var(--faint);font-size:10.5px;margin-bottom:10px" }, "Alt+click a value to reset it."),
    );
  } else {
    root.append(el("div", { class: "empty" }, "Select a clip to see its transform."));
  }
  const tl = S.timeline;
  const res = el("select", {}, ...[["1920x1080", "1920 x 1080 HD"], ["1080x1920", "1080 x 1920 vertical"]].map(([v, l]) =>
    el("option", { value: v, selected: `${tl.width}x${tl.height}` === v }, l)));
  res.addEventListener("change", () => { const [w, h] = res.value.split("x").map(Number); app.setFormat(w, h); });
  const fps = el("select", { disabled: S.clips.length > 0, title: S.clips.length ? "Set before the first clip, as in Resolve" : "" },
    ...[23.976, 24, 25, 29.97, 30, 50, 59.94, 60].map((v) => el("option", { value: v, selected: tl.fps === v }, String(v))));
  fps.addEventListener("change", () => { tl.fps = Number(fps.value); app.timelineChanged(true); });
  const fit = el("select", {}, el("option", { value: "fit", selected: tl.fit === "fit" }, "Scale entire image to fit"),
    el("option", { value: "fill", selected: tl.fit === "fill" }, "Scale full frame with crop"));
  fit.addEventListener("change", () => { tl.fit = fit.value; app.timelineChanged(true); });
  root.append(sec("Timeline Settings",
    el("div", { class: "irow" }, el("label", {}, "Resolution"), res, el("span")),
    el("div", { class: "irow" }, el("label", {}, "Frame rate"), fps, el("span")),
    el("div", { class: "irow" }, el("label", {}, "Mismatched resolution"), fit, el("span"))));
}
