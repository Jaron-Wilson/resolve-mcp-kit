// The web editor: state, playback, pages, keyboard, saving, and handing renders to the connector.

import * as G from "./grade.js";
import { Viewer } from "./viewer.js";
import { drawScope } from "./scopes.js";
import { ColorPage } from "./color.js";
import { Timeline, drawPools, drawInspector } from "./timeline.js";
import { fillIcons, icon } from "./icons.js";
import { $, $$, el, toast, dialog, timecode } from "./ui.js";

const API = (p) => p;          // every address is relative, so the editor works under any path prefix
const HDR = { "X-Web-Editor": "1" };

async function api(path, opts = {}) {
  const r = await fetch(API(path), { ...opts, headers: { ...HDR, ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function hash64(str) {
  // FNV-1a, 64 bit, as two 32 bit halves: names the baked LUTs (same grade, same LUT)
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000197) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

const DEFAULT_TRANSFORM = () => ({ zoom: 1, pan: 0, tilt: 0, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0,
  cropBottom: 0, flipX: false, flipY: false });

class App {
  constructor() {
    this.media = {};
    this.lutNames = [];
    this.lutCache = {};
    this.elements = new Map();
    this.playing = false;
    this.speed = 0;
    this.history = [];
    this.future = [];
    this.pending = [];          // render queue entries not sent yet
    this.jobs = [];
    this.lastScope = 0;
    this.state = this.freshState();
    this.params = new URLSearchParams(location.search);
  }

  freshState() {
    return {
      editId: uid(), name: "Untitled edit",
      timeline: { width: 1920, height: 1080, fps: 30, fit: "fit" },
      clips: [], playhead: 0, markIn: null, markOut: null, clipId: null, nodeIndex: 0, page: "edit",
      bypassAll: false, poolSel: null,
      deliver: { preset: "youtube-1080p", engine: "auto", range: "all", fileName: "" },
    };
  }

  // ---------- setup ----------

  async start() {
    fillIcons();
    this.viewer = new Viewer($("#viewer"));
    this.color = new ColorPage(this);
    this.tl = new Timeline(this, $("#timeline"));
    this.dtl = new Timeline(this, $("#deliver-timeline"));
    this.tl.setZoom(Number($("#tl-zoom").value));
    this.dtl.setZoom(30);
    this.buildTransport();
    this.wire();
    await this.refreshMedia();
    await this.refreshLuts();
    const selftest = this.params.get("selftest");
    const want = selftest || this.params.get("edit") || localStorage.getItem("webEditor.lastEdit");
    if (want) await this.openEdit(want, true);
    if (!selftest) {
      this.showPage(this.state.page || "edit");
      this.pollInfo();
      this.pollJobs();
      setInterval(() => this.pollInfo(), 10000);
    }
    new ResizeObserver(() => this.layoutViewer()).observe($("#pages"));
    if (selftest) return this.runSelftest(selftest);
    this.commit(true);
    requestAnimationFrame((t) => this.tick(t));
  }

  wire() {
    $$("#pagebar button").forEach((b) => b.addEventListener("click", () => this.showPage(b.dataset.page)));
    document.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]");
      if (b) this.act(b.dataset.act);
    });
    $$("[data-tool]").forEach((b) => {
      b.innerHTML = icon(b.dataset.tool);
      b.addEventListener("click", () => this.setTool(b.dataset.tool));
    });
    $("[data-act=split]").innerHTML = icon("split");
    $("[data-act=snap]").innerHTML = icon("snap");
    $("#tl-zoom").addEventListener("input", (e) => this.tl.setZoom(Number(e.target.value)));
    $("#edit-name").addEventListener("change", (e) => { this.state.name = e.target.value.trim() || "Untitled edit"; this.commit(); });
    $("#edit-name").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") e.target.blur(); });
    $("#file-media").addEventListener("change", (e) => this.upload([...e.target.files]));
    $("#file-lut").addEventListener("change", (e) => this.uploadLut(e.target.files[0]));
    document.addEventListener("keydown", (e) => this.key(e));
    document.addEventListener("keyup", (e) => { if (e.key === "k" || e.key === "K") this.kHeld = false; });
    $("#scope-a").addEventListener("change", () => this.drawScopes(true));
    $("#scope-b").addEventListener("change", () => this.drawScopes(true));
    window.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); });
    window.addEventListener("drop", (e) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      this.upload([...e.dataTransfer.files].filter((f) => !f.name.toLowerCase().endsWith(".cube")));
      const lut = [...e.dataTransfer.files].find((f) => f.name.toLowerCase().endsWith(".cube"));
      if (lut) this.uploadLut(lut);
    });
  }

  buildTransport() {
    for (const t of $$("[data-transport]")) {
      t.innerHTML = "";
      const b = (ic, title, fn) => el("button", { title, html: icon(ic), onclick: fn });
      t.append(
        b("first", "Go to start (Home)", () => this.seek(0)),
        b("prevf", "Previous frame (Left)", () => this.step(-1)),
        b("rev", "Play reverse (J)", () => this.shuttle(-1)),
        b("stop", "Stop (K)", () => this.pause()),
        el("button", { title: "Play / Stop (Space)", class: "pp", html: icon("play"), onclick: () => this.togglePlay() }),
        b("nextf", "Next frame (Right)", () => this.step(1)),
        b("last", "Go to end (End)", () => this.seek(this.endFrame())),
        el("span", { class: "speed" }, ""),
      );
    }
  }

  // ---------- pages ----------

  showPage(name) {
    this.state.page = name;
    $$("#pagebar button").forEach((b) => b.classList.toggle("on", b.dataset.page === name));
    $$(".page").forEach((p) => p.classList.toggle("on", p.dataset.page === name));
    const slot = $(`.page[data-page=${name}] .viewer-slot`);
    if (slot) slot.append($("#viewer"));
    if (name === "color" && !this.currentClip()) {
      const c = this.clipAt(this.state.playhead) || this.orderedClips()[0];
      if (c) this.selectClip(c.id, false);
    }
    this.refreshAll();
    this.layoutViewer();
  }

  layoutViewer() {
    const slot = $("#viewer").parentElement;
    if (!slot || !slot.classList.contains("viewer-slot")) return;
    const r = slot.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    this.viewer.setFormat(this.state.timeline.width, this.state.timeline.height);
    this.viewer.fit(r.width - 8, r.height - 8, 1920);
    this.draw();
    this.drawScopes(true);
  }

  refreshAll() {
    $("#edit-name").value = this.state.name;
    drawPools(this);
    drawInspector(this);
    this.tl.render();
    this.dtl.render();
    this.color.refresh();
    this.drawDeliver();
    this.updateTc();
  }

  // ---------- media and LUTs ----------

  async refreshMedia() {
    try {
      const j = await api("api/media");
      const before = JSON.stringify(Object.keys(this.media)) + JSON.stringify(Object.values(this.media).map((m) => m.state));
      this.media = Object.fromEntries(j.media.map((m) => [m.id, m]));
      const after = JSON.stringify(Object.keys(this.media)) + JSON.stringify(Object.values(this.media).map((m) => m.state));
      if (before !== after) { drawPools(this); this.tl.render(); this.color.drawStrip(); }
      const working = j.media.some((m) => m.state === "proxy") || j.generating.state === "working";
      clearTimeout(this.mediaT);
      if (working) this.mediaT = setTimeout(() => this.refreshMedia(), 2000);
      if (j.generating.state === "error") toast(`Test media: ${j.generating.message}`);
    } catch (e) {
      toast(`Media: ${e.message}`);
    }
  }

  async refreshLuts() {
    try {
      this.lutNames = (await api("api/luts")).luts;
    } catch (e) { this.lutNames = []; }
  }

  async loadLut(name) {
    if (this.lutCache[name]) return this.lutCache[name];
    const r = await fetch(API(`api/luts/${encodeURIComponent(name)}`));
    if (!r.ok) throw new Error(`LUT ${name} is missing`);
    const lut = G.parseCube(await r.text(), name);
    this.lutCache[name] = lut;
    return lut;
  }

  upload(files) {
    files = files.filter((f) => f && f.size);
    if (!files.length) return;
    let i = 0;
    const next = () => {
      if (i >= files.length) { toast("Import finished"); this.refreshMedia(); return; }
      const f = files[i++];
      const x = new XMLHttpRequest();
      x.open("POST", API(`api/media/upload?name=${encodeURIComponent(f.name)}`));
      x.setRequestHeader("X-Web-Editor", "1");
      x.upload.onprogress = (e) => toast(`Uploading ${f.name}: ${Math.round((e.loaded / e.total) * 100)}%`, 10000);
      x.onload = () => {
        if (x.status !== 200) toast(`${f.name}: ${x.responseText.slice(0, 200)}`);
        this.refreshMedia();
        next();
      };
      x.onerror = () => { toast(`${f.name}: upload failed`); next(); };
      x.send(f);
      toast(`Uploading ${f.name}`, 10000);
    };
    next();
  }

  async uploadLut(f) {
    if (!f) return;
    try {
      const text = await f.text();
      G.parseCube(text, f.name);
      await api(`api/luts/upload?name=${encodeURIComponent(f.name)}`, { method: "POST", body: text });
      await this.refreshLuts();
      this.color.drawLuts();
      toast(`Added ${f.name}`);
    } catch (e) { toast(String(e.message || e)); }
  }

  element(clip) {
    // one element per media and track, so two tracks can show the same media at once
    const m = this.media[clip.media];
    if (!m || !m.proxy_url) return null;
    const key = `${m.id}:${clip.track}`;
    let e = this.elements.get(key);
    if (!e) {
      if (m.kind === "still") {
        e = new Image();
        e.decoding = "async";
        e.onload = () => this.draw();
        e.src = m.proxy_url;
      } else {
        e = document.createElement("video");
        e.src = m.proxy_url;
        e.preload = "auto";
        e.playsInline = true;
        e.muted = true;
        e.crossOrigin = "anonymous";
        e.addEventListener("seeked", () => this.draw());
        e.addEventListener("loadeddata", () => this.draw());
      }
      e.isVideo = m.kind !== "still";
      this.elements.set(key, e);
    }
    return e;
  }

  // ---------- the edit ----------

  clipById(id) { return this.state.clips.find((c) => c.id === id); }
  currentClip() { return this.clipById(this.state.clipId); }
  currentNode() {
    const c = this.currentClip();
    if (!c) return null;
    this.state.nodeIndex = Math.min(this.state.nodeIndex, c.grade.nodes.length - 1);
    return c.grade.nodes[this.state.nodeIndex];
  }
  endFrame() { return this.state.clips.reduce((m, c) => Math.max(m, c.start + c.dur), 0); }
  orderedClips() { return [...this.state.clips].sort((a, b) => a.start - b.start || a.track - b.track); }
  clipAt(frame) {
    return this.state.clips.filter((c) => frame >= c.start && frame < c.start + c.dur).sort((a, b) => b.track - a.track)[0];
  }
  tc(frame) { return timecode(frame, this.state.timeline.fps); }
  isIdentity(c) { return G.isIdentity(c.grade); }

  selectClip(id, seek) {
    const c = this.clipById(id);
    if (!c) return;
    if (this.state.clipId !== id) this.state.nodeIndex = 0;
    this.state.clipId = id;
    if (seek && !(this.state.playhead >= c.start && this.state.playhead < c.start + c.dur)) this.seek(c.start);
    drawInspector(this);
    this.tl.render();
    this.color.refresh();
    this.draw();
  }

  selectNode(i) {
    this.state.nodeIndex = i;
    this.color.refresh();
  }

  newClip(mediaId, track, start, dur, inF = 0) {
    return { id: uid(), media: mediaId, track, start, in: inF, dur, transform: DEFAULT_TRANSFORM(), grade: G.defaultGrade(), ver: 1 };
  }

  mediaFrames(m) {
    const fps = this.state.timeline.fps;
    return m.kind === "still" ? Math.round(5 * fps) : Math.max(1, Math.floor((m.duration || 0) * fps));
  }

  // remove what lies under [start, end) on a track (overwrite), splitting clips that straddle it
  clearRange(track, start, end, keep = null) {
    const out = [];
    for (const c of this.state.clips) {
      if (c === keep || c.track !== track || c.start + c.dur <= start || c.start >= end) { out.push(c); continue; }
      if (c.start < start) {
        const left = { ...c, dur: start - c.start };
        out.push(left);
      }
      if (c.start + c.dur > end) {
        const k = end - c.start;
        const right = { ...structuredCloneClip(c), id: uid(), start: end, in: c.in + k, dur: c.start + c.dur - end };
        out.push(right);
      }
    }
    this.state.clips = out;
  }

  clearUnder(clip) {
    this.clearRange(clip.track, clip.start, clip.start + clip.dur, clip);
  }

  placeMedia(mediaId, track, frame, mode) {
    const m = this.media[mediaId];
    if (!m || m.state !== "ready") { toast("That media is not ready yet"); return; }
    if (m.kind === "audio") { toast("Audio-only media is not supported on the timeline yet"); return; }
    if (!this.state.clips.length && m.fps && mode !== "keep-fps") {
      // like Resolve, the first clip can set the timeline frame rate
      const near = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a));
      this.state.timeline.fps = near;
    }
    const dur = this.mediaFrames(m);
    let start = frame;
    if (mode === "append") start = this.state.clips.filter((c) => c.track === track).reduce((a, c) => Math.max(a, c.start + c.dur), 0);
    if (mode === "insert") {
      for (const c of [...this.state.clips]) if (c.start < frame && c.start + c.dur > frame) this.splitAt(c, frame, true);
      for (const c of this.state.clips) if (c.start >= frame) c.start += dur;
    } else {
      this.clearRange(track, start, start + dur);
    }
    const c = this.newClip(mediaId, track, start, dur);
    this.state.clips.push(c);
    this.state.clipId = c.id;
    this.state.nodeIndex = 0;
    this.timelineChanged(true);
  }

  splitAt(clip, frame, quiet = false) {
    if (frame <= clip.start || frame >= clip.start + clip.dur) return;
    const k = frame - clip.start;
    const right = { ...structuredCloneClip(clip), id: uid(), start: frame, in: clip.in + k, dur: clip.dur - k };
    clip.dur = k;
    this.state.clips.push(right);
    if (!quiet) this.timelineChanged(true);
  }

  splitAtPlayhead() {
    const f = Math.round(this.state.playhead);
    const sel = this.currentClip();
    const targets = sel && f > sel.start && f < sel.start + sel.dur ? [sel]
      : this.state.clips.filter((c) => f > c.start && f < c.start + c.dur);
    for (const c of targets) this.splitAt(c, f, true);
    this.timelineChanged(true);
  }

  deleteClip(clip, ripple) {
    if (!clip) return;
    this.state.clips = this.state.clips.filter((c) => c !== clip);
    if (ripple) for (const c of this.state.clips) if (c.start >= clip.start + clip.dur) c.start -= clip.dur;
    if (this.state.clipId === clip.id) this.state.clipId = null;
    this.timelineChanged(true);
  }

  setFormat(w, h) {
    this.state.timeline.width = w;
    this.state.timeline.height = h;
    this.timelineChanged(true);
    this.layoutViewer();
  }

  setTool(t) {
    this.tl.tool = t;
    $$("[data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === t));
    this.tl.render();
  }

  // ---------- changes, undo, saving ----------

  timelineChanged(commit, light = false) {
    if (light) { this.draw(); this.drawScopes(); if (commit) this.commit(); return; }
    this.tl.render();
    this.dtl.render();
    if (commit) {
      drawInspector(this);
      this.color.refresh();
      this.drawDeliver();
      this.commit();
    }
    this.draw();
    this.drawScopes();
  }

  gradeChanged(commit) {
    const c = this.currentClip();
    if (c) c.ver = (c.ver || 0) + 1;
    if (commit) { this.color.refresh(); this.commit(); }
    else this.color.refreshValues();
    this.draw();
    this.drawScopes(true);
  }

  serialize() {
    const S = this.state;
    return {
      version: 1, editId: S.editId, name: S.name, timeline: S.timeline, markIn: S.markIn, markOut: S.markOut,
      deliver: S.deliver,
      clips: S.clips.map((c) => ({ id: c.id, media: c.media, track: c.track, start: c.start, in: c.in, dur: c.dur,
        transform: c.transform, grade: G.gradeToJSON(c.grade) })),
    };
  }

  async deserialize(j) {
    const S = this.state;
    const names = new Set();
    for (const c of j.clips || []) for (const n of c.grade.nodes || []) if (n.lut) names.add(n.lut);
    for (const n of names) { try { await this.loadLut(n); } catch (e) { toast(`LUT ${n} is missing`); } }
    S.editId = j.editId || S.editId;
    S.name = j.name || "Untitled edit";
    S.timeline = { ...S.timeline, ...(j.timeline || {}) };
    S.markIn = j.markIn ?? null; S.markOut = j.markOut ?? null;
    S.deliver = { ...S.deliver, ...(j.deliver || {}) };
    S.clips = (j.clips || []).map((c) => ({ ...c, transform: { ...DEFAULT_TRANSFORM(), ...c.transform },
      grade: G.gradeFromJSON(c.grade, this.lutCache), ver: 1 }));
    if (S.clipId && !this.clipById(S.clipId)) S.clipId = null;
  }

  commit(initial = false) {
    const snap = JSON.stringify(this.serialize());
    if (this.history.length && this.history[this.history.length - 1] === snap) return;
    this.history.push(snap);
    if (this.history.length > 150) this.history.shift();
    if (!initial) { this.future = []; this.scheduleSave(); }
  }

  async undo(redo = false) {
    if (redo) {
      if (!this.future.length) return;
      const s = this.future.pop();
      this.history.push(s);
      await this.deserialize(JSON.parse(s));
    } else {
      if (this.history.length < 2) return;
      this.future.push(this.history.pop());
      await this.deserialize(JSON.parse(this.history[this.history.length - 1]));
    }
    this.refreshAll();
    this.draw();
    this.drawScopes(true);
    this.scheduleSave();
    toast(redo ? "Redo" : "Undo", 900);
  }

  scheduleSave() {
    $("#save-state").textContent = "edited";
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => this.save(), 1500);
  }

  async save() {
    clearTimeout(this.saveT);
    try {
      await post(`api/edits/${this.state.editId}`, this.serialize());
      localStorage.setItem("webEditor.lastEdit", this.state.editId);
      $("#save-state").textContent = "saved";
    } catch (e) {
      $("#save-state").textContent = "not saved";
      toast(`Save: ${e.message}`);
    }
  }

  async openEdit(id, quiet = false) {
    try {
      const r = await fetch(API(`api/edits/${encodeURIComponent(id)}`));
      if (!r.ok) throw new Error("not found");
      const j = await r.json();
      this.pause();
      await this.deserialize(j);
      this.state.editId = id;
      this.state.playhead = 0;
      this.history = []; this.future = [];
      this.commit(true);
      localStorage.setItem("webEditor.lastEdit", id);
      this.refreshAll();
      this.layoutViewer();
    } catch (e) {
      if (!quiet) toast(`Open: ${e.message}`);
    }
  }

  async openDialog() {
    let list = [];
    try { list = (await api("api/edits")).edits; } catch (e) { toast(e.message); return; }
    list.sort((a, b) => (b.saved || 0) - (a.saved || 0));
    dialog("Open an edit", (box, close) => {
      if (!list.length) box.append(el("div", { class: "empty" }, "No saved edits"));
      for (const e of list)
        box.append(el("div", { class: "item", onclick: () => { close(); this.openEdit(e.id); } }, el("span", {}, e.name || e.id),
          el("span", { style: "color:var(--dim)" }, e.saved ? new Date(e.saved * 1000).toLocaleString() : "")));
    });
  }

  newEdit() {
    this.pause();
    this.save();
    const page = this.state.page;
    this.state = this.freshState();
    this.state.page = page;
    this.history = []; this.future = [];
    this.commit(true);
    this.refreshAll();
    this.layoutViewer();
    this.scheduleSave();
  }

  // ---------- playback ----------

  seek(frame) {
    const S = this.state;
    S.playhead = Math.max(0, Math.min(Math.max(this.endFrame(), 0), frame));
    if (S.page === "color") {
      const c = this.clipAt(Math.floor(S.playhead));
      if (c && c.id !== S.clipId) { S.clipId = c.id; S.nodeIndex = 0; this.color.refresh(); drawInspector(this); }
    }
    this.syncElements(false);
    this.updateTc();
    this.draw();
    this.drawScopes();
  }

  step(n) { this.pause(); this.seek(Math.round(this.state.playhead) + n); }

  togglePlay() {
    if (this.playing) this.pause();
    else this.play(1);
  }

  play(speed) {
    if (!this.state.clips.length) return;
    if (speed > 0 && this.state.playhead >= this.endFrame() - 1) this.state.playhead = 0;
    this.playing = true;
    this.speed = speed;
    this.lastT = null;
    this.syncElements(true);
    this.updateTransport();
  }

  pause() {
    this.playing = false;
    this.speed = 0;
    this.state.playhead = Math.round(this.state.playhead);
    for (const e of this.elements.values()) if (e.isVideo && !e.paused) e.pause();
    this.updateTransport();
    this.seek(this.state.playhead);
  }

  shuttle(dir) {
    // J and L: each press goes faster in that direction; the other key slows down first, as in Resolve
    let s = this.playing ? this.speed : 0;
    if (dir > 0) s = s <= 0 ? 1 : Math.min(32, s * 2);
    else s = s >= 0 ? -1 : Math.max(-32, s * 2);
    if (this.kHeld) s = dir;          // K held with J or L: slow, one direction
    this.play(s);
  }

  updateTransport() {
    for (const t of $$("[data-transport]")) {
      const pp = t.querySelector(".pp");
      if (pp) pp.innerHTML = icon(this.playing ? "pause" : "play");
      const sp = t.querySelector(".speed");
      if (sp) sp.textContent = this.playing && this.speed !== 1 ? `${this.speed > 0 ? "" : "-"}${Math.abs(this.speed)}x` : "";
    }
  }

  updateTc() {
    for (const t of $$("[data-tc]")) t.textContent = this.tc(this.state.playhead);
    this.tl.updatePlayhead();
    this.dtl.updatePlayhead();
  }

  layersAt(frame) {
    const fps = this.state.timeline.fps;
    return this.state.clips.filter((c) => frame >= c.start && frame < c.start + c.dur).sort((a, b) => a.track - b.track)
      .map((c) => {
        const m = this.media[c.media];
        const e = this.element(c);
        if (!m || !e) return null;
        return { clip: c, el: e, isVideo: e.isVideo, w: m.width || 1920, h: m.height || 1080, transform: c.transform,
          srcTime: (c.in + (frame - c.start)) / fps };
      }).filter(Boolean);
  }

  syncElements(playing) {
    const f = Math.floor(this.state.playhead);
    const layers = this.layersAt(f);
    const used = new Set();
    const realtime = playing && this.speed > 0 && this.speed <= 4;
    for (const L of layers) {
      used.add(L.el);
      if (!L.isVideo) continue;
      const v = L.el;
      if (v.readyState < 1) continue;
      const want = Math.min(L.srcTime, (v.duration || 1e9) - 0.001);
      if (realtime) {
        v.playbackRate = this.speed;
        v.muted = this.speed !== 1;
        if (Math.abs(v.currentTime - want) > 0.25) v.currentTime = want;
        if (v.paused) v.play().catch(() => {});
      } else {
        if (!v.paused) v.pause();
        v.muted = true;
        if (Math.abs(v.currentTime - want) > 0.5 / this.state.timeline.fps && !v.seeking) v.currentTime = want;
      }
    }
    for (const e of this.elements.values()) if (!used.has(e) && e.isVideo && !e.paused) e.pause();
  }

  tick(t) {
    if (this.playing) {
      if (this.lastT == null) this.lastT = t;
      const dt = (t - this.lastT) / 1000;
      this.lastT = t;
      const fps = this.state.timeline.fps;
      let next = this.state.playhead + dt * fps * this.speed;
      // follow the playing video's clock when playing forward in real time, so audio and picture stay together
      if (this.speed === 1) {
        const top = this.clipAt(Math.floor(this.state.playhead));
        const L = top && this.layersAt(Math.floor(this.state.playhead)).find((x) => x.clip === top);
        if (L && L.isVideo && !L.el.paused && !L.el.seeking) {
          const vf = top.start + (L.el.currentTime * fps - top.in);
          if (Math.abs(vf - next) < fps * 0.5) next = vf;
        }
      }
      const end = this.state.markOut != null && this.state.playhead < this.state.markOut ? this.state.markOut : this.endFrame();
      if (next >= end || next < 0) {
        this.state.playhead = Math.max(0, Math.min(end - 1, next));
        this.pause();
      } else {
        const before = Math.floor(this.state.playhead);
        this.state.playhead = next;
        if (Math.floor(next) !== before) {
          if (this.state.page === "color") {
            const c = this.clipAt(Math.floor(next));
            if (c && c.id !== this.state.clipId) { this.state.clipId = c.id; this.state.nodeIndex = 0; this.color.refresh(); }
          }
          this.syncElements(true);
          this.updateTc();
        }
        this.draw();
        if (t - this.lastScope > 80) { this.lastScope = t; this.drawScopes(); }
      }
    }
    requestAnimationFrame((tt) => this.tick(tt));
  }

  bakedFor(clip) {
    if (this.state.bypassAll || G.isIdentity(clip.grade)) return null;
    if (!clip._baked || clip._bakedVer !== clip.ver) {
      clip._baked = G.bakeLut(clip.grade, 33);
      clip._bakedVer = clip.ver;
    }
    return clip._baked;
  }

  draw() {
    if (!this.viewer) return;
    cancelAnimationFrame(this.drawRaf);
    this.drawRaf = requestAnimationFrame(() => this.drawNow());
  }

  drawNow() {
    const f = Math.floor(this.state.playhead);
    const layers = this.layersAt(f).map((L) => {
      const lut = this.bakedFor(L.clip);
      return { ...L, lut, lutKey: L.clip.id, lutVer: L.clip.ver };
    });
    this.viewer.setFormat(this.state.timeline.width, this.state.timeline.height);
    this.viewer.draw(layers, this.state.timeline.fit);
    if (this.scopesDirty) { this.scopesDirty = false; this.drawScopesNow(); }
  }

  drawScopes(force) {
    if (this.state.page !== "color") return;
    this.scopesDirty = true;
    if (force) this.draw();
  }

  drawScopesNow() {
    if (this.state.page !== "color") return;
    const img = this.viewer.readSmall(384);
    const a = $("#scope-a").value, b = $("#scope-b").value;
    const ca = $("#scope-canvas-a"), cb = $("#scope-canvas-b");
    cb.classList.toggle("hidden", !b);
    drawScope(a, ca, img);
    if (b) drawScope(b, cb, img);
  }

  // ---------- keyboard (Resolve's defaults) ----------

  key(e) {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") return;
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const S = this.state;
    const pages = { "@": "media", "2": "media", "3": "cut", "#": "cut", "4": "edit", "$": "edit", "5": "fusion", "%": "fusion",
      "6": "color", "^": "color", "7": "fairlight", "&": "fairlight", "8": "deliver", "*": "deliver" };
    const code = e.code;
    let done = true;
    if (e.shiftKey && !ctrl && !e.altKey && /^Digit[2-8]$/.test(code)) this.showPage(pages[code.slice(5)]);
    else if (k === " ") this.togglePlay();
    else if (k === "j" || k === "J") this.shuttle(-1);
    else if (k === "k" || k === "K") { this.kHeld = true; this.pause(); }
    else if (k === "l" || k === "L") this.shuttle(1);
    else if (k === "ArrowLeft") this.step(e.shiftKey ? -Math.round(S.timeline.fps) : -1);
    else if (k === "ArrowRight") this.step(e.shiftKey ? Math.round(S.timeline.fps) : 1);
    else if (k === "ArrowUp" || k === "ArrowDown") this.jumpEdit(k === "ArrowUp" ? -1 : 1);
    else if (k === "Home") { this.pause(); this.seek(0); }
    else if (k === "End") { this.pause(); this.seek(this.endFrame()); }
    else if ((k === "i" || k === "I") && !ctrl && !e.altKey) { S.markIn = Math.round(S.playhead); this.marksChanged(); }
    else if ((k === "o" || k === "O") && !ctrl && !e.altKey) { S.markOut = Math.round(S.playhead); this.marksChanged(); }
    else if (e.altKey && (k === "x" || k === "X" || code === "KeyX")) { S.markIn = S.markOut = null; this.marksChanged(); }
    else if (ctrl && (k === "z" || k === "Z")) this.undo(e.shiftKey);
    else if (ctrl && (k === "y" || k === "Y")) this.undo(true);
    else if (ctrl && (k === "s" || k === "S")) { this.save(); toast("Saved", 900); }
    else if (ctrl && (k === "b" || k === "B" || k === "\\")) this.splitAtPlayhead();
    else if (ctrl && (k === "d" || k === "D") && !e.shiftKey) this.color.toggleNode();
    else if (e.shiftKey && (k === "D" || k === "d") && !ctrl) this.toggleBypass();
    else if (e.altKey && (code === "KeyS") && !e.shiftKey) this.color.addNode(true);
    else if (e.shiftKey && (k === "S" || k === "s") && !ctrl && !e.altKey) this.color.addNode(false);
    else if ((k === "b" || k === "B") && !ctrl) this.setTool("blade");
    else if ((k === "a" || k === "A") && !ctrl) this.setTool("select");
    else if ((k === "n" || k === "N") && !ctrl) this.toggleSnap();
    else if (k === "Delete" || k === "Backspace") {
      if (S.page === "color" && this.currentClip()) this.color.deleteNode();
      else this.deleteClip(this.currentClip(), e.shiftKey);
    }
    else if (k === "F9") this.editFromPool("insert");
    else if (k === "F10") this.editFromPool("overwrite");
    else if (k === "F12" && e.shiftKey) this.editFromPool("append");
    else if (k === "F12") this.editFromPool("overwrite", 2);
    else done = false;
    if (done) e.preventDefault();
  }

  marksChanged() {
    this.tl.render();
    this.dtl.render();
    this.drawDeliver();
    this.commit();
    this.scheduleSave();
  }

  jumpEdit(dir) {
    this.pause();
    const pts = [...new Set(this.state.clips.flatMap((c) => [c.start, c.start + c.dur]).concat([0]))].sort((a, b) => a - b);
    const p = Math.round(this.state.playhead);
    const next = dir > 0 ? pts.find((x) => x > p) : [...pts].reverse().find((x) => x < p);
    if (next != null) this.seek(Math.min(next, Math.max(0, this.endFrame() - 1)));
  }

  editFromPool(mode, track = 1) {
    const id = this.state.poolSel || Object.keys(this.media)[0];
    if (!id) { toast("Select a clip in the Media Pool first"); return; }
    this.placeMedia(id, track, Math.round(this.state.playhead), mode);
  }

  toggleBypass() {
    this.state.bypassAll = !this.state.bypassAll;
    this.color.refresh();
    this.draw();
    this.drawScopes(true);
  }

  toggleSnap() {
    this.tl.snap = !this.tl.snap;
    $("[data-act=snap]").classList.toggle("on", this.tl.snap);
  }

  // ---------- buttons ----------

  act(name) {
    switch (name) {
      case "import": $("#file-media").click(); break;
      case "test-media":
        post("api/media/test", {}).then(() => { toast("Making test media on the server"); this.refreshMedia(); }).catch((e) => toast(e.message));
        break;
      case "lut-upload": $("#file-lut").click(); break;
      case "split": this.splitAtPlayhead(); break;
      case "snap": this.toggleSnap(); break;
      case "insert": this.editFromPool("insert"); break;
      case "overwrite": this.editFromPool("overwrite"); break;
      case "append": this.editFromPool("append"); break;
      case "bypass": this.toggleBypass(); break;
      case "node-add": this.color.addNode(true); break;
      case "node-bypass": this.color.toggleNode(); break;
      case "node-delete": this.color.deleteNode(); break;
      case "node-reset": this.color.resetNode(); break;
      case "save": this.save().then(() => toast("Saved", 900)); break;
      case "new-edit": this.newEdit(); break;
      case "open-edit": this.openDialog(); break;
      case "add-queue": this.addToQueue(); break;
      case "render-all": this.renderAll(); break;
      case "resolve-quit":
        post("api/resolve/quit", {}).then((j) => toast(j.ok ? "Quit the headless Resolve" : "No headless Resolve of ours is running")).catch((e) => toast(e.message));
        break;
      default: break;
    }
  }

  // ---------- Deliver ----------

  drawDeliver() {
    const root = $("#render-settings");
    if (!root) return;
    const D = this.state.deliver;
    root.innerHTML = "";
    const presets = el("div", { class: "presets" });
    const P = this.presets || { "youtube-1080p": { label: "YouTube 1080p", width: 1920, height: 1080 },
      "shorts-1080x1920": { label: "Vertical 1080 x 1920 (Shorts)", width: 1080, height: 1920 } };
    for (const [key, p] of Object.entries(P)) {
      const tile = el("div", { class: `preset${D.preset === key ? " on" : ""}`, html: icon(p.height > p.width ? "vertical" : "youtube") },
        el("span", {}, p.label), el("small", {}, `${p.width} x ${p.height}, H.264`));
      tile.addEventListener("click", () => {
        D.preset = key;
        if (this.state.timeline.width !== p.width || this.state.timeline.height !== p.height) {
          this.setFormat(p.width, p.height);
          toast(`Timeline is now ${p.width} x ${p.height}; the viewer shows the framing that renders`);
        }
        this.drawDeliver();
        this.commit();
        this.scheduleSave();
      });
      presets.append(tile);
    }
    const name = el("input", { value: D.fileName || this.state.name, spellcheck: "false" });
    name.addEventListener("change", () => { D.fileName = name.value; this.scheduleSave(); });
    name.addEventListener("keydown", (e) => e.stopPropagation());
    const eng = el("select", {}, ...[["auto", "DaVinci Resolve, else ffmpeg"], ["resolve", "DaVinci Resolve only"], ["ffmpeg", "ffmpeg (same LUTs)"]].map(([v, l]) =>
      el("option", { value: v, selected: D.engine === v }, l)));
    eng.addEventListener("change", () => { D.engine = eng.value; this.scheduleSave(); });
    const range = el("div", { class: "opts" });
    for (const [v, l] of [["all", "Entire Timeline"], ["inout", "In/Out Range"]]) {
      const r = el("input", { type: "radio", name: "range", value: v, checked: D.range === v });
      r.addEventListener("change", () => { D.range = v; this.scheduleSave(); });
      range.append(el("label", {}, r, ` ${l}`));
    }
    const S = this.state;
    root.append(presets,
      el("div", { class: "field" }, el("label", {}, "File name"), name),
      el("div", { class: "field" }, el("label", {}, "Render with"), eng),
      el("div", { class: "field radio" }, el("label", {}, "Render"), range),
      el("div", { style: "color:var(--dim);font-size:11px" },
        `Timeline ${S.timeline.width} x ${S.timeline.height} at ${S.timeline.fps} fps. ${S.markIn != null || S.markOut != null ? `In ${this.tc(S.markIn ?? 0)}, out ${this.tc(S.markOut ?? this.endFrame())}.` : "Set In and Out with I and O."}`),
      el("button", { class: "primary", "data-act": "add-queue" }, "Add to Render Queue"));
    this.drawQueue();
  }

  async buildRenderRequest() {
    const S = this.state;
    const D = S.deliver;
    const luts = {};
    const clips = [];
    for (const c of [...S.clips].sort((a, b) => a.track - b.track || a.start - b.start)) {
      let lutId = null;
      if (!G.isIdentity(c.grade)) {
        const text = G.cubeText(G.bakeLut(c.grade, 33), `${S.name} ${c.id}`);
        lutId = hash64(text);
        luts[lutId] = text;
      }
      const nodes = c.grade.nodes.map((n) => ({ label: n.label, enabled: n.enabled, cdl: G.nodeCdl(n) }));
      clips.push({ media: c.media, track: c.track, start: c.start, in: c.in, dur: c.dur, transform: c.transform, lut: lutId, nodes });
    }
    let range = null;
    if (D.range === "inout" && (S.markIn != null || S.markOut != null)) range = [S.markIn ?? 0, S.markOut ?? this.endFrame()];
    return { edit_id: S.editId, name: (D.fileName || S.name), preset: D.preset, engine: D.engine, timeline: S.timeline, range, luts, clips };
  }

  async addToQueue() {
    if (!this.state.clips.length) { toast("The timeline is empty"); return; }
    const req = await this.buildRenderRequest();
    this.pending.push({ id: uid(), req, label: req.name, preset: req.preset });
    this.drawQueue();
    toast("Added to the Render Queue. Press Render All to start.");
  }

  async renderAll() {
    if (!this.pending.length) {
      if (this.state.clips.length) await this.addToQueue();
      else { toast("Nothing to render"); return; }
    }
    const list = this.pending.splice(0);
    for (const p of list) {
      try { await post("api/render", p.req); } catch (e) { toast(`Render: ${e.message}`); }
    }
    this.drawQueue();
    this.pollJobs(true);
  }

  async pollJobs(force) {
    clearTimeout(this.jobsT);
    try { this.jobs = (await api("api/jobs")).jobs; } catch (e) { /* the server is away for a moment */ }
    this.drawQueue();
    const active = this.jobs.some((j) => ["queued", "waiting", "rendering"].includes(j.state));
    this.jobsT = setTimeout(() => this.pollJobs(), active || force ? 1500 : 8000);
  }

  drawQueue() {
    const root = $("#render-queue");
    if (!root) return;
    root.innerHTML = "";
    for (const p of this.pending)
      root.append(el("div", { class: "job" }, el("div", { class: "jt" }, el("b", {}, p.label), el("span", {}, "ready")),
        el("div", { class: "jm" }, `${(this.presets?.[p.preset]?.label) || p.preset}, ${p.req.engine}`),
        el("button", { onclick: () => { this.pending = this.pending.filter((x) => x !== p); this.drawQueue(); } }, "Remove")));
    for (const j of this.jobs) {
      const box = el("div", { class: `job ${j.state}` },
        el("div", { class: "jt" }, el("b", { title: j.id }, j.name), el("span", {}, j.state)),
        el("div", { class: "jm" }, `${j.engine ? (j.engine === "resolve" ? "DaVinci Resolve" : "ffmpeg") : j.engine_wanted}: ${j.message}`),
        el("div", { class: "bar" }, el("i", { style: `width:${j.state === "done" ? 100 : j.progress || 0}%` })));
      if (j.download_url) box.append(el("div", { class: "jm" }, el("a", { href: j.download_url, download: j.file_name }, `Download ${j.file_name}`),
        j.size ? ` (${(j.size / 1e6).toFixed(1)} MB)` : ""));
      if (["queued", "waiting"].includes(j.state)) box.append(el("button", { onclick: () => post(`api/jobs/${j.id}/cancel`, {}).then(() => this.pollJobs(true)) }, "Cancel"));
      if (j.log && j.log.length) {
        const d = el("details", {}, el("summary", {}, "Log"), el("pre", {}, j.log.join("\n")));
        box.append(d);
      }
      root.append(box);
    }
    if (!this.pending.length && !this.jobs.length) root.append(el("div", { class: "empty" }, "No render jobs"));
  }

  async pollInfo() {
    try {
      const j = await api("api/info");
      this.presets = j.presets;
      const r = j.resolve || {};
      const st = $("#resolve-state");
      let txt;
      if (!r.running) txt = "Resolve: starts headless when you render";
      else if (r.started_by_us) txt = `Resolve: headless${r.version ? ` ${r.version}` : ""}`;
      else txt = `Resolve: open${r.ours ? " (web editor project)" : " with your project"}`;
      if (j.busy) txt += `; waiting: ${j.busy}`;
      st.textContent = txt;
      st.className = r.error ? "warn" : r.running && !r.started_by_us && !r.ours ? "warn" : "ok";
      const p = $("#resolve-panel");
      if (p) {
        p.innerHTML = "";
        p.append(...[el("div", {}, r.mode || ""), r.product ? el("div", {}, `${r.product} ${r.version || ""}`) : null,
          r.project ? el("div", {}, `Open project: ${r.project}`) : null,
          r.launch ? el("div", {}, `Last start: ${(r.launch.args || []).join(" ")}, scripting after ${r.launch.seconds_to_scripting} s, windows: ${(r.launch.visible_windows || []).length ? r.launch.visible_windows.join(", ") : "none"}`) : null,
          el("div", {}, `GPU encode for proxies: ${j.nvenc ? "NVENC" : "CPU"}`),
          j.busy ? el("div", { style: "color:var(--warn)" }, `Renders wait: ${j.busy}`) : null].filter(Boolean));
      }
    } catch (e) {
      $("#resolve-state").textContent = "Connector: not reachable";
      $("#resolve-state").className = "warn";
    }
  }

  // ---------- the color check: render frame 0 at full size and send the pixels to the server ----------

  async runSelftest(id) {
    const S = this.state;
    document.title = "selftest running";
    const c = this.orderedClips()[0];
    const e = c && this.element(c);
    if (!e) { document.title = "selftest failed: no clip"; return; }
    await new Promise((res) => {
      if (e.isVideo) { if (e.readyState >= 2) res(); else e.addEventListener("loadeddata", res, { once: true }); }
      else if (e.complete && e.naturalWidth) res(); else e.addEventListener("load", res, { once: true });
    });
    if (e.isVideo) {
      e.currentTime = 0.5 / S.timeline.fps;
      await new Promise((res) => e.addEventListener("seeked", res, { once: true }));
    }
    this.viewer.setFormat(S.timeline.width, S.timeline.height);
    this.viewer.setPixels(S.timeline.width, S.timeline.height);
    const layers = this.layersAt(0).map((L) => ({ ...L, lut: this.bakedFor(L.clip), lutKey: L.clip.id, lutVer: L.clip.ver }));
    this.viewer.draw(layers, S.timeline.fit);
    const img = this.viewer.readFull();
    // RGB, top row first, base64
    const w = img.w, h = img.h;
    const rgb = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const s = ((h - 1 - y) * w + x) * 4, d = (y * w + x) * 3;
        rgb[d] = img.px[s]; rgb[d + 1] = img.px[s + 1]; rgb[d + 2] = img.px[s + 2];
      }
    let bin = "";
    for (let i = 0; i < rgb.length; i += 0x8000) bin += String.fromCharCode.apply(null, rgb.subarray(i, i + 0x8000));
    const cube = this.bakedFor(c) ? G.cubeText(this.bakedFor(c)) : null;
    await post(`api/selftest/${id}`, { w, h, rgb: btoa(bin), cube, renderer: this.viewer.gl.getParameter(this.viewer.gl.VERSION) });
    document.title = "selftest done";
  }
}

function structuredCloneClip(c) {
  return { ...c, transform: { ...c.transform }, grade: G.gradeFromJSON(JSON.parse(JSON.stringify(G.gradeToJSON(c.grade))), Object.fromEntries(c.grade.nodes.filter((n) => n.lut).map((n) => [n.lut.name, n.lut]))), ver: (c.ver || 0) + 1, _baked: null };
}

const app = new App();
window.webEditor = app;
app.start().catch((e) => { console.error(e); toast(`Could not start: ${e.message}`, 10000); document.title = `error: ${e.message}`; });
