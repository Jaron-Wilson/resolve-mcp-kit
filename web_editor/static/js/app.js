// The web editor: state, playback, pages, keyboard, saving, and handing renders to the connector.

import * as G from "./grade.js";
import { Viewer } from "./viewer.js";
import { drawScope } from "./scopes.js";
import { ColorPage } from "./color.js";
import { Timeline, FLAG_COLORS } from "./timeline.js";
import { drawPools, drawInspector, drawIndex, drawMediaMeta, buildFx } from "./panels.js";
import { Layout } from "./layout.js";
import { SourceViewer } from "./source.js";
import { fillIcons, icon } from "./icons.js";
import { $, $$, el, toast, dialog, timecode, contextMenu, hideMenu, menuOpen } from "./ui.js";
import * as E from "./editops.js";
import { AudioEngine } from "./audio.js";
import { Fairlight } from "./fairlight.js";
import { FusionPage, hasComp } from "./fusion.js";
import { CutPage } from "./cut.js";
import { renderTitle, DEFAULT_TITLE } from "./titles.js";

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
    this.inspTab = "video";
    this.posLock = false;
    this.loop = false;
    this.activeViewer = "timeline";
    this.waves = {};
    this.markerColor = "Blue";
    this.sel = new Set();          // selected timeline clips (state.clipId is the one the Inspector and Color show)
    this.poolSet = new Set();      // selected media pool clips
    this.selTrans = null;          // the selected transition: {id, side}
    this.titleCanvases = new Map();
    this.toast = toast;
    this.post = post;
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
      markers: [], gallery: [], tracks: {}, master: { fader: 0 },
    };
  }

  // ---------- setup ----------

  async start() {
    fillIcons();
    this.layout = new Layout({ onChange: () => this.panelsChanged(), onResize: (done) => this.panelsChanged(done) });
    this.viewer = new Viewer($("#viewer"));
    this.source = new SourceViewer(this);
    buildFx($("#fx-library"), this);
    this.color = new ColorPage(this);
    this.audio = new AudioEngine(this);
    this.tl = new Timeline(this, $("#timeline"));
    this.dtl = new Timeline(this, $("#deliver-timeline"), { mode: "deliver" });
    this.cut = new CutPage(this);
    this.fusion = new FusionPage(this);
    this.fairlight = new Fairlight(this);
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
    const ro = new ResizeObserver(() => this.layoutViewer());
    for (const s of $$(".viewer-slot")) ro.observe(s);
    const ro2 = new ResizeObserver(() => { clearTimeout(this.roT); this.roT = setTimeout(() => this.color.refresh(), 60); });
    for (const s of ["#nodes", "#curves", "#primaries"]) ro2.observe($(s));
    if (selftest) return this.runSelftest(selftest);
    this.commit(true);
    requestAnimationFrame((t) => this.tick(t));
  }

  wire() {
    $$("#pagebar [data-page]").forEach((b) => b.addEventListener("click", () => this.showPage(b.dataset.page)));
    document.addEventListener("click", (e) => {
      const g = e.target.closest("[data-goto]");
      if (g) { this.showPage(g.dataset.goto); return; }
      const b = e.target.closest("[data-act]");
      if (b && !b.disabled) this.act(b.dataset.act, b);
    });
    $$("[data-tool]").forEach((b) => {
      b.innerHTML = icon(b.dataset.tool);
      b.addEventListener("click", () => this.setTool(b.dataset.tool));
    });
    const icons = { split: "split", snap: "snap", dyntrim: "dyntrim", insert: "insert", overwrite: "overwrite", replace: "replace",
      linked: "link", poslock: "poslock", "flag-menu": "flag", "marker-menu": "marker", "zoom-fit": "zoomfit", "zoom-detail": "zoomdetail", "zoom-out": "zoomout" };
    for (const [a, ic] of Object.entries(icons)) for (const b of $$(`.tl-toolbar [data-act="${a}"]`)) b.innerHTML = icon(ic);
    this.setTool("select");
    // the menu bar: click opens, moving across while one is open switches
    for (const b of $$("[data-menu]")) {
      b.addEventListener("pointerdown", (e) => { e.preventDefault(); if (b.classList.contains("open")) hideMenu(); else this.openMenu(b); });
      b.addEventListener("pointerenter", () => { if (menuOpen() && !b.classList.contains("open")) this.openMenu(b); });
    }
    $$("#insp-tabs [data-itab]").forEach((b) => b.addEventListener("click", () => { this.inspTab = b.dataset.itab; drawInspector(this); }));
    $("#render-range").addEventListener("change", (e) => { this.state.deliver.range = e.target.value; this.drawDeliver(); this.scheduleSave(); });
    for (const v of $$("[data-viewer]")) {
      if (v.dataset.viewer !== "source") v.addEventListener("pointerdown", () => this.setActiveViewer("timeline"));
      const sc = v.querySelector(".vscrub");
      if (sc && v.dataset.viewer !== "source") sc.addEventListener("pointerdown", (e) => {
        const at = (ev) => { const r = sc.getBoundingClientRect(); this.pause(); this.seek(Math.round(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * this.endFrame())); };
        at(e);
        const up = () => { window.removeEventListener("pointermove", at); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", at);
        window.addEventListener("pointerup", up);
      });
    }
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
      const b = (ic, title, fn, cls = "") => el("button", { title, class: cls, html: icon(ic), onclick: fn });
      const jog = el("div", { class: "jog", title: "Jog: drag to move frame by frame" });
      this.source.wireJog(jog, (n) => this.step(n));
      t.append(
        el("span", { class: "tgrp" }, jog),
        el("span", { class: "tgrp mid" },
          b("first", "Go to start (Home)", () => this.seek(0)),
          b("prevf", "Previous frame (Left)", () => this.step(-1)),
          b("rev", "Play reverse (J)", () => this.shuttle(-1)),
          b("stop", "Stop (K)", () => this.pause()),
          b("play", "Play / Stop (Space)", () => this.togglePlay(), "pp"),
          b("nextf", "Next frame (Right)", () => this.step(1)),
          b("last", "Go to end (End)", () => this.seek(this.endFrame())),
          b("loop", "Loop (Ctrl+/)", () => this.toggleLoop(), `loop${this.loop ? " on" : ""}`),
          el("span", { class: "speed" }, "")),
        el("span", { class: "tgrp" },
          b("markin", "Mark In (I)", () => { this.state.markIn = Math.round(this.state.playhead); this.marksChanged(); }),
          b("markout", "Mark Out (O)", () => { this.state.markOut = Math.round(this.state.playhead); this.marksChanged(); })),
      );
    }
  }

  toggleLoop() {
    this.loop = !this.loop;
    $$("[data-transport] .loop").forEach((b) => b.classList.toggle("on", this.loop));
    toast(this.loop ? "Loop on" : "Loop off", 900);
  }

  srcPage() { return this.state.page === "edit" || this.state.page === "media" || (this.state.page === "cut" && this.cut && this.cut.mode !== "timeline"); }

  setActiveViewer(which) {
    if (this.state.page === "cut" && this.cut) which = this.cut.mode === "timeline" ? "timeline" : "source";
    if (which === "source" && !this.srcPage()) which = "timeline";
    this.activeViewer = which;
    $$("[data-viewer]").forEach((v) => v.classList.toggle("active-viewer",
      (which === "source") === (v.dataset.viewer === "source") && (this.state.page === "edit" || this.state.page === "media")));
  }

  panelsChanged(done = true) {
    this.layoutViewer();
    if (done) { this.color.refresh(); this.renderTimelines(); this.fusion.refresh(); this.fairlight.refresh(); }
  }

  // every timeline view of the edit (the hidden ones draw when their page shows)
  renderTimelines() {
    this.tl.render();
    this.dtl.render();
    this.cut.render();
    if (this.state.page === "fairlight") this.fairlight.tl.render();
  }

  // ---- the menu bar ----

  openMenu(btn) {
    $$("[data-menu]").forEach((b) => b.classList.toggle("open", b === btn));
    const r = btn.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 1, this.menuItems(btn.dataset.menu), () => $$("[data-menu]").forEach((b) => b.classList.remove("open")));
  }

  menuItems(name) {
    const S = this.state, L = this.layout;
    const page = (p, k) => ({ label: `${p[0].toUpperCase()}${p.slice(1)} Page`, key: `Shift+${k}`, checked: S.page === p, run: () => this.showPage(p) });
    const panel = (key, label) => ({ label, checked: L.shown(key), run: () => L.toggle(key) });
    const c = this.currentClip();
    switch (name) {
      case "file": return [
        { label: "New Edit", run: () => this.newEdit() }, { label: "Open Edit...", run: () => this.openDialog() },
        { label: "Save Edit", key: "Ctrl+S", run: () => this.act("save") }, "-",
        { label: "Import Media...", key: "Ctrl+I", run: () => this.act("import") }, { label: "Make Test Media", run: () => this.act("test-media") },
        { label: "Import LUT...", run: () => this.act("lut-upload") }];
      case "edit": return [
        { label: "Undo", key: "Ctrl+Z", off: this.history.length < 2, run: () => this.undo() }, { label: "Redo", key: "Ctrl+Shift+Z", off: !this.future.length, run: () => this.undo(true) }, "-",
        { label: "Select All", key: "Ctrl+A", run: () => this.selectAll() }, { label: "Deselect All", key: "Esc", off: !this.sel.size, run: () => this.setSelection(new Set()) },
        { label: "Delete", key: "Backspace", off: !this.sel.size && !c, run: () => this.deleteSelected(false) }, { label: "Ripple Delete", key: "Shift+Delete", off: !this.sel.size && !c, run: () => this.deleteSelected(true) },
        { label: "Nudge Left / Right", key: ",  .", off: !this.sel.size, run: () => this.nudge(1) }, "-",
        { label: "Insert", key: "F9", run: () => this.editFromPool("insert") }, { label: "Overwrite", key: "F10", run: () => this.editFromPool("overwrite") },
        { label: "Replace", key: "F11", run: () => this.replaceClip() }, { label: "Place on Top", key: "F12", run: () => this.editFromPool("overwrite", 2) },
        { label: "Append at End of Timeline", key: "Shift+F12", run: () => this.editFromPool("append") }];
      case "trim": return [
        { label: "Selection Mode", key: "A", checked: this.tl.tool === "select", run: () => this.setTool("select") },
        { label: "Trim Edit Mode", key: "T", checked: this.tl.tool === "trim", run: () => this.setTool("trim") },
        { label: "Dynamic Trim Mode", key: "W", off: true, title: "Coming", run: () => {} },
        { label: "Blade Edit Mode", key: "B", checked: this.tl.tool === "blade", run: () => this.setTool("blade") }, "-",
        { label: "Split Clip", key: "Ctrl+B", run: () => this.splitAtPlayhead() }, "-",
        { label: "Add Cross Dissolve", key: "Ctrl+T", run: () => this.transitionAtNearestEdit("dissolve") },
        { label: "Add Dip to Color", run: () => this.transitionAtNearestEdit("dip") }, { label: "Add Wipe", run: () => this.transitionAtNearestEdit("wipe") },
        { label: "Add Text Title", run: () => this.addTitle(this.titleTrack(), Math.round(this.state.playhead)) }];
      case "timeline": return [
        { label: "Snapping", key: "N", checked: this.tl.snap, run: () => this.toggleSnap() },
        { label: "Linked Selection", key: "Ctrl+Shift+L", checked: true, run: () => this.act("linked") },
        { label: "Position Lock", checked: this.posLock, run: () => this.act("poslock") }, "-",
        { label: "Zoom to Fit", key: "Shift+Z", run: () => this.zoomFit() }, { label: "Zoom In", key: "Ctrl+=", run: () => this.zoomBy(8) },
        { label: "Zoom Out", key: "Ctrl+-", run: () => this.zoomBy(-8) }];
      case "clip": return [
        ...Object.entries(FLAG_COLORS).slice(0, 6).map(([n, col]) => ({ label: `Flag ${n}`, swatch: col, off: !c, checked: c && c.flag === col, run: () => this.setFlag(c, col) })),
        { label: "Clear Flag", off: !c || !c.flag, run: () => this.setFlag(c, null) }, "-",
        { label: "Open in Color Page", off: !c, run: () => { this.selectClip(c.id, true); this.showPage("color"); } }];
      case "mark": return [
        { label: "Mark In", key: "I", run: () => this.markKey("in") }, { label: "Mark Out", key: "O", run: () => this.markKey("out") },
        { label: "Clear In and Out", key: "Alt+X", run: () => this.markKey("clear") }, "-",
        { label: "Add Marker", key: "M", run: () => this.addMarker() }, { label: "Previous Marker", key: "Shift+Up", run: () => this.jumpMarker(-1) },
        { label: "Next Marker", key: "Shift+Down", run: () => this.jumpMarker(1) }, { label: "Delete All Markers", off: !S.markers.length, run: () => { S.markers = []; this.marksChanged(); } }];
      case "view": return [
        panel("edit.pool", "Media Pool (Edit)"), panel("edit.inspector", "Inspector (Edit)"), panel("edit.index", "Edit Index"),
        panel("edit.fx", "Effects"), "-", panel("color.gallery", "Gallery"), panel("color.luts", "LUTs"), panel("color.nodes", "Nodes"),
        panel("color.clips", "Clips"), "-", { label: "Source / Timeline Viewer", key: "Q", run: () => this.setActiveViewer(this.activeViewer === "source" ? "timeline" : "source") }];
      case "playback": return [
        { label: "Play / Stop", key: "Space", run: () => this.togglePlay() }, { label: "Play Reverse", key: "J", run: () => this.shuttle(-1) },
        { label: "Play Forward", key: "L", run: () => this.shuttle(1) }, { label: "Loop", key: "Ctrl+/", checked: this.loop, run: () => this.toggleLoop() }, "-",
        { label: "Go to Start", key: "Home", run: () => this.seek(0) }, { label: "Go to End", key: "End", run: () => this.seek(this.endFrame()) },
        { label: "Previous Edit", key: "Up", run: () => this.jumpEdit(-1) }, { label: "Next Edit", key: "Down", run: () => this.jumpEdit(1) }];
      case "color": return [
        { label: "Add Serial Node", key: "Alt+S", run: () => this.color.addNode(true) }, { label: "Add Serial Node Before", key: "Shift+S", run: () => this.color.addNode(false) },
        { label: "Enable / Disable Current Node", key: "Ctrl+D", run: () => this.color.toggleNode() }, { label: "Reset Current Node", run: () => this.color.resetNode() }, "-",
        { label: "Grab Still", key: "Ctrl+Alt+G", run: () => this.color.grabStill() }, { label: "Bypass All Grades", key: "Shift+D", checked: S.bypassAll, run: () => this.toggleBypass() },
        { label: "Lightbox", run: () => { this.showPage("color"); this.color.toggleLightbox(); } }];
      case "workspace": return [
        page("media", 2), page("cut", 3), page("edit", 4), page("fusion", 5), page("color", 6), page("fairlight", 7), page("deliver", 8), "-",
        { label: "Reset UI Layout", run: () => { this.layout.reset(); toast("Layout reset"); } }];
      case "help": return [{ label: "Keyboard Shortcuts", run: () => this.shortcuts() }, { label: "About this editor", run: () => this.about() }];
      default: return [];
    }
  }

  shortcuts() {
    const rows = [["Pages", ""], ["Shift+2 to Shift+8", "Media, Cut, Edit, Fusion, Color, Fairlight, Deliver"],
      ["Playback", ""], ["Space", "Play / Stop"], ["J  K  L", "Shuttle reverse, stop, forward (again for faster)"], ["Left / Right", "One frame (Shift: one second)"],
      ["Up / Down", "Previous / next edit"], ["Home / End", "Start / end"], ["Ctrl+/", "Loop"], ["Q", "Source or timeline viewer"],
      ["Editing", ""], ["I  O  Alt+X", "Mark In, Mark Out, clear"], ["F9 F10 F11 F12", "Insert, Overwrite, Replace, Place on Top"], ["Shift+F12", "Append at end"],
      ["A  T  B", "Selection, Trim, Blade mode"], ["Ctrl+B", "Split at playhead"], ["Backspace / Shift+Delete", "Delete / Ripple delete"],
      ["N", "Snapping"], ["M", "Add marker"], ["Ctrl+A  Esc", "Select all clips, clear the selection"],
      [",  .  (Shift)", "Nudge the selection one frame (five)"], ["Drag on empty timeline", "Select clips with a rectangle (Shift adds, Ctrl toggles)"],
      ["Ctrl+T", "Cross dissolve at the nearest edit"], ["Shift+Up / Down", "Previous / next marker"], ["Shift+Z  Ctrl+=  Ctrl+-", "Zoom to fit, in, out"],
      ["Ctrl+Z  Ctrl+Shift+Z", "Undo, Redo"], ["Ctrl+S", "Save"],
      ["Color", ""], ["Alt+S  Shift+S", "Add serial node after / before"], ["Ctrl+D", "Enable / disable node"], ["Shift+D", "Bypass all grades"], ["Ctrl+Alt+G", "Grab still"]];
    dialog("Keyboard shortcuts", (box) => {
      const t = el("table", { class: "keys" });
      for (const [k, v] of rows) t.append(v ? el("tr", {}, el("td", {}, k), el("td", {}, v)) : el("tr", {}, el("th", { colspan: 2 }, k)));
      box.append(t);
    });
  }

  about() {
    dialog("About this editor", (box) => box.append(el("p", { style: "max-width:420px;color:var(--dim);margin:0" },
      "A browser editor laid out the way DaVinci Resolve users expect. It edits and grades in the browser and hands renders to DaVinci Resolve Studio on the connector computer (ffmpeg when Resolve cannot take the job). The icons and styling are this project's own.")));
  }

  settingsMenu(btn) {
    const r = btn.getBoundingClientRect();
    contextMenu(r.left - 160, r.top - 90, [{ label: "Keyboard Shortcuts", run: () => this.shortcuts() },
      { label: "Reset UI Layout", run: () => { this.layout.reset(); toast("Layout reset"); } }, { label: "About this editor", run: () => this.about() }]);
  }

  // ---------- pages ----------

  showPage(name) {
    this.state.page = name;
    $("#app").dataset.page = name;
    $$("#pagebar [data-page]").forEach((b) => b.classList.toggle("on", b.dataset.page === name));
    $$(".page").forEach((p) => p.classList.toggle("on", p.dataset.page === name));
    const slot = $(`.page[data-page=${name}] [data-viewer]:not([data-viewer=source]) .viewer-slot`);
    if (slot) slot.append($("#viewer"));
    const sslot = $(`.page[data-page=${name}] [data-source-slot]`);
    if (sslot) sslot.append($("#source-viewer"));
    if (name !== "color") $("#lightbox").classList.add("hidden");
    if (name === "cut") this.cut.setMode(this.cut.mode);
    this.setActiveViewer(this.activeViewer);
    this.layout.apply();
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
    $("[data-proj-name]").textContent = this.state.name;
    $$("[data-tl-name]").forEach((e) => { e.textContent = `${this.state.name}`; });
    $$("[data-tl-dur]").forEach((e) => { e.textContent = this.tc(this.endFrame()).replace(/^01/, "00"); });
    drawPools(this);
    drawMediaMeta(this);
    drawInspector(this);
    drawIndex(this);
    this.renderTimelines();
    this.color.refresh();
    this.fusion.refresh();
    this.fairlight.refresh();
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
      if (before !== after) { drawPools(this); this.renderTimelines(); this.color.drawStrip(); }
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
    // one element per media, track and side: two tracks can show the same media at once, and the two clips of a
    // dissolve (which can be the same media) each have their own
    if (E.isTitle(clip)) return null;
    const m = this.media[clip.media];
    if (!m || !m.proxy_url) return null;
    const row = this.state.clips.filter((c) => c.track === clip.track && !E.isTitle(c)).sort((a, b) => a.start - b.start);
    const key = `${m.id}:${clip.track}:${row.indexOf(clip) % 2}`;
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

  // audio peaks for timeline waveforms, fetched once per media
  wave(mid) {
    if (mid in this.waves) return this.waves[mid];
    const m = this.media[mid];
    if (!m || !m.wave_url || m.state !== "ready") return null;
    this.waves[mid] = null;
    fetch(API(m.wave_url)).then((r) => r.json()).then((j) => {
      this.waves[mid] = { rate: j.rate || 50, peaks: j.peaks || [] };
      this.renderTimelines();
    }).catch(() => { this.waves[mid] = { rate: 50, peaks: [] }; });
    return null;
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
    this.sel = new Set([id]);
    this.selTrans = null;
    if (seek && !(this.state.playhead >= c.start && this.state.playhead < c.start + c.dur)) this.seek(c.start);
    this.selectionChanged();
  }

  // ---------- selection ----------

  isSelected(id) { return this.sel.has(id); }

  selectionChanged() {
    drawInspector(this);
    drawIndex(this);
    this.renderTimelines();
    this.color.refresh();
    this.fusion.refresh();
    this.draw();
  }

  // live: while a selection rectangle is being drawn (the timeline updates its own boxes)
  setSelection(ids, live = false) {
    this.sel = new Set([...ids].filter((id) => this.clipById(id)));
    if (!this.sel.has(this.state.clipId)) { this.state.clipId = this.sel.size ? [...this.sel][0] : null; this.state.nodeIndex = 0; }
    this.selTrans = null;
    if (!live) this.selectionChanged();
  }

  toggleSel(id) {
    const s = new Set(this.sel);
    if (s.has(id)) s.delete(id); else s.add(id);
    this.setSelection(s);
    if (s.has(id)) this.setPrimary(id);
  }

  addSel(id) { this.setSelection(new Set([...this.sel, id])); this.setPrimary(id); }

  setPrimary(id) {
    if (this.state.clipId === id) return;
    this.state.clipId = id;
    this.state.nodeIndex = 0;
    drawInspector(this);
    this.color.refresh();
  }

  selectAll() { this.setSelection(new Set(this.state.clips.map((c) => c.id))); toast(`${this.sel.size} clips selected`, 900); }

  hasAudio(c) {
    if (E.isTitle(c)) return false;
    const m = this.media[c.media];
    return !!(m && m.audio && m.kind !== "still");
  }

  cloneClip(c) { return { ...structuredCloneClip(c), id: uid() }; }

  deleteSelected(ripple) {
    if (this.selTrans) { const c = this.clipById(this.selTrans.id); if (c) this.setTransition(c, this.selTrans.side, null); return; }
    const ids = this.sel.size ? this.sel : new Set(this.state.clipId ? [this.state.clipId] : []);
    if (!ids.size) return;
    const locked = (t) => this.trackLocked(t);
    if ([...ids].every((id) => { const c = this.clipById(id); return c && locked(c.track); })) { toast("Those tracks are locked"); return; }
    this.state.clips = E.deleteGroup(this.state.clips, ids, ripple, locked);
    this.sel = new Set();
    if (!this.clipById(this.state.clipId)) this.state.clipId = null;
    this.timelineChanged(true);
  }

  // , and . move the selection a frame (Shift: five), overwriting what they land on
  nudge(n) {
    if (!this.sel.size || this.posLock) return;
    const r = E.moveGroup(this.state.clips, this.sel, n, 0, { locked: (t) => this.trackLocked(t), cloneClip: (c) => this.cloneClip(c) });
    this.state.clips = r.clips;
    this.timelineChanged(true);
  }

  // ---------- transitions and titles ----------

  plan() { return E.planLayers(this.state.clips, this.state.timeline.fps, this.media); }

  transitionItems(plan, track) {
    return plan.items.filter((i) => {
      const c = i.track === track && this.clipById(i.owner);
      return c && (i.side === "in" ? c.tIn : c.tOut);
    });
  }

  selectTransition(id, side) {
    this.selTrans = { id, side };
    this.inspTab = "transition";
    if (this.layout && !this.layout.shown("edit.inspector") && this.state.page === "edit") this.layout.toggle("edit.inspector", true);
    drawInspector(this);
    this.renderTimelines();
  }

  // the clip that starts where this one ends, on its track
  nextAdjacent(c) { return this.state.clips.find((x) => x !== c && x.track === c.track && x.start === c.start + c.dur); }

  setTransition(c, side, kind, opts = {}) {
    if (!c) return;
    if (side === "out") { const n = this.nextAdjacent(c); if (n) { c = n; side = "in"; } }
    const key = side === "in" ? "tIn" : "tOut";
    if (!kind) { delete c[key]; if (this.selTrans && this.selTrans.id === c.id) this.selTrans = null; }
    else {
      const prev = c[key] || {};
      c[key] = { kind, dur: opts.dur || prev.dur || Math.round(this.state.timeline.fps), color: opts.color || prev.color || "#000000", dir: opts.dir || prev.dir || "left" };
      this.selTrans = { id: c.id, side };
      this.inspTab = "transition";
    }
    this.timelineChanged(true);
  }

  transitionAtEnd(c, kind) { this.setTransition(c, "out", kind); }

  // a transition dropped on a clip goes to its nearer edge
  dropTransition(c, frame, kind) {
    if (!c) return;
    this.setTransition(c, frame - c.start < c.start + c.dur - frame ? "in" : "out", kind);
  }

  // the edit point nearest the playhead on the auto selected video tracks
  transitionAtNearestEdit(kind) {
    const f = this.state.playhead;
    let best = null;
    for (const c of this.state.clips) {
      if (this.trackLocked(c.track) || this.trackState(`V${c.track}`).as === false) continue;
      for (const [side, at] of [["in", c.start], ["out", c.start + c.dur]]) {
        const d = Math.abs(at - f) + (side === "out" && this.nextAdjacent(c) ? 0.5 : 0);
        if (!best || d < best.d || (d === best.d && c.track < best.c.track)) best = { c, side, d };
      }
    }
    if (!best) { toast("No edit point to put a transition on"); return; }
    this.setTransition(best.c, best.side, kind);
    toast(`${E.TRANSITIONS[kind]} at ${this.tc(best.side === "in" ? best.c.start : best.c.start + best.c.dur)}`, 1400);
  }

  titleTrack() {
    const f = Math.round(this.state.playhead), d = Math.round(5 * this.state.timeline.fps);
    return E.freeTrackAbove(this.state.clips, 1, f, f + d) || 2;
  }

  addTitle(track, frame, title = {}) {
    if (this.trackLocked(track)) { toast(`V${track} is locked`); return null; }
    const dur = Math.round(5 * this.state.timeline.fps);
    this.clearRange(track, frame, frame + dur);
    const c = { id: uid(), kind: "title", track, start: frame, in: 0, dur, title: { ...DEFAULT_TITLE(), ...title }, transform: DEFAULT_TRANSFORM(), grade: G.defaultGrade(), ver: 1 };
    this.state.clips.push(c);
    this.state.clipId = c.id;
    this.sel = new Set([c.id]);
    this.inspTab = "video";
    this.timelineChanged(true);
    return c;
  }

  // several pool clips dropped together go one after another
  placeMany(ids, track, frame) {
    let f = frame;
    this.batch = true;          // one undo step for the lot
    try {
      for (const id of ids) {
        const c = this.placeMedia(id, track, f, "overwrite");
        if (c) f = c.start + c.dur;
      }
    } finally { this.batch = false; }
    this.commit();
    if (ids.length > 1) this.setSelection(new Set(this.state.clips.filter((c) => c.track === track && c.start >= frame && c.start < f).map((c) => c.id)));
  }

  // the title's picture (redrawn when its settings change)
  titleLayer(c) {
    const S = this.state;
    const scale = Math.min(1, 1280 / S.timeline.width);
    const key = JSON.stringify([c.title, S.timeline.width, S.timeline.height]);
    let t = this.titleCanvases.get(c.id);
    let dynamic = false;
    if (!t || t.key !== key) {
      t = { canvas: (t && t.canvas) || document.createElement("canvas"), key };
      renderTitle(t.canvas, c.title, S.timeline.width, S.timeline.height, scale);
      this.titleCanvases.set(c.id, t);
      dynamic = true;
    }
    return { el: t.canvas, dynamic };
  }

  // ---------- the Cut page's edits (they use the same operations as the Edit page) ----------

  sourceId() { return this.source.mediaId || this.state.poolSel || Object.keys(this.media)[0]; }

  smartInsert() {
    const id = this.sourceId();
    if (!id) { toast("Select a clip in the Media Pool first"); return; }
    const at = E.nearestEdit(this.state.clips.filter((c) => c.track === 1), Math.round(this.state.playhead));
    this.placeMedia(id, 1, at, "insert", this.source.range(id));
    toast(`Smart Insert at ${this.tc(at)}`, 1200);
  }

  // the clip under the playhead is replaced by the source clip; what follows moves by the difference
  rippleOverwrite() {
    const id = this.sourceId();
    const m = this.media[id];
    if (!m || m.state !== "ready") { toast("Select a clip in the Media Pool first"); return; }
    const f = Math.floor(this.state.playhead);
    const c = this.state.clips.filter((x) => !E.isTitle(x) && f >= x.start && f < x.start + x.dur && !this.trackLocked(x.track) && this.trackState(`V${x.track}`).as !== false).sort((a, b) => a.track - b.track)[0];
    if (!c) { this.editFromPool("append"); return; }
    const fps = this.state.timeline.fps;
    const r = this.source.range(id);
    const inF = r ? Math.round(r[0] * fps) : 0;
    const dur = r ? Math.max(1, Math.round((r[1] - r[0]) * fps)) : this.mediaFrames(m);
    const d = dur - c.dur, end = c.start + c.dur;
    for (const x of this.state.clips) if (x !== c && x.start >= end && !this.trackLocked(x.track)) x.start += d;
    Object.assign(c, { media: id, in: inF, dur, ver: (c.ver || 0) + 1 });
    this.selectClip(c.id, false);
    this.timelineChanged(true);
  }

  // the source clip on the track above, punched in to 150 percent
  closeUp() {
    const id = this.sourceId();
    if (!id) return;
    const f = Math.round(this.state.playhead);
    const r = this.source.range(id);
    const dur = r ? Math.round((r[1] - r[0]) * this.state.timeline.fps) : this.mediaFrames(this.media[id] || {});
    const t = E.freeTrackAbove(this.state.clips, 1, f, f + dur) || 2;
    this.batch = true;
    let c = null;
    try { c = this.placeMedia(id, t, f, "overwrite", r); } finally { this.batch = false; }
    if (c) { c.transform.zoom = 1.5; this.timelineChanged(true); }
  }

  placeOnTop() {
    const id = this.sourceId();
    if (!id) return;
    const f = Math.round(this.state.playhead);
    const r = this.source.range(id);
    const dur = r ? Math.round((r[1] - r[0]) * this.state.timeline.fps) : this.mediaFrames(this.media[id] || {});
    const top = Math.max(0, ...this.state.clips.filter((c) => c.start < f + dur && c.start + c.dur > f).map((c) => c.track));
    const t = E.freeTrackAbove(this.state.clips, top, f, f + dur);
    if (!t) { toast("No free track above"); return; }
    this.placeMedia(id, t, f, "overwrite", r);
  }

  // the source clip on the track above, placed so the frame showing in the source viewer lands at the playhead
  // (Resolve lines clips up by their source timecode; these files have none, so the source position stands in)
  sourceOverwrite() {
    const id = this.sourceId();
    if (!id || this.source.mediaId !== id) { toast("Open a clip in the source viewer first (Source Clip mode)"); return; }
    const fps = this.state.timeline.fps;
    const r = this.source.range(id) || [0, this.source.duration()];
    const at = Math.round((this.source.time() - r[0]) * fps);
    const f = Math.max(0, Math.round(this.state.playhead) - at);
    const dur = Math.round((r[1] - r[0]) * fps);
    const t = E.freeTrackAbove(this.state.clips, 1, f, f + dur) || 2;
    this.placeMedia(id, t, f, "overwrite", r);
  }

  // ---------- the mixer ----------

  setTrack(key, prop, v, commit) {
    const T = this.state.tracks || (this.state.tracks = {});
    T[key] = { ...this.trackState(key), [prop]: v };
    this.audio.apply();
    if (prop === "mute" || prop === "solo") this.syncElements(this.playing);
    if (commit) { this.commit(); this.fairlight.refresh(); this.tl.render(); }
    else this.scheduleSave();
  }

  setMaster(db, commit) {
    this.state.master = { ...(this.state.master || {}), fader: db };
    this.audio.apply();
    if (commit) this.commit(); else this.scheduleSave();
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
    this.state.clips = E.clearRange(this.state.clips, track, start, end, new Set(keep ? [keep.id] : []), (c) => this.cloneClip(c));
  }

  clearUnder(clip) {
    this.clearRange(clip.track, clip.start, clip.start + clip.dur, clip);
  }

  placeMedia(mediaId, track, frame, mode, range = null) {
    const m = this.media[mediaId];
    if (!m || m.state !== "ready") { toast("That media is not ready yet"); return null; }
    if (m.kind === "audio") { toast("Audio-only media is not supported on the timeline yet"); return null; }
    if (!this.state.clips.length && m.fps && mode !== "keep-fps") {
      // like Resolve, the first clip can set the timeline frame rate
      const near = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a));
      this.state.timeline.fps = near;
    }
    const fpsT = this.state.timeline.fps;
    const inF = range ? Math.round(range[0] * fpsT) : 0;
    const dur = range ? Math.max(1, Math.round((range[1] - range[0]) * fpsT)) : this.mediaFrames(m);
    if (this.trackLocked(track)) { toast(`V${track} is locked`); return null; }
    let start = frame;
    if (mode === "append") start = this.state.clips.filter((c) => c.track === track).reduce((a, c) => Math.max(a, c.start + c.dur), 0);
    if (mode === "insert") {
      for (const c of [...this.state.clips]) if (c.start < frame && c.start + c.dur > frame) this.splitAt(c, frame, true);
      for (const c of this.state.clips) if (c.start >= frame) c.start += dur;
    } else {
      this.clearRange(track, start, start + dur);
    }
    const c = this.newClip(mediaId, track, start, dur, inF);
    this.state.clips.push(c);
    this.state.clipId = c.id;
    this.sel = new Set([c.id]);
    this.state.nodeIndex = 0;
    this.timelineChanged(true);
    return c;
  }

  splitAt(clip, frame, quiet = false) {
    if (frame <= clip.start || frame >= clip.start + clip.dur) return;
    const k = frame - clip.start;
    const right = { ...structuredCloneClip(clip), id: uid(), start: frame, in: clip.in + k, dur: clip.dur - k };
    delete right.tIn;
    delete clip.tOut;
    if (right.audio) right.audio = { ...right.audio, fadeIn: 0 };
    if (clip.audio) clip.audio = { ...clip.audio, fadeOut: 0 };
    clip.dur = k;
    this.state.clips.push(right);
    if (!quiet) this.timelineChanged(true);
  }

  splitAtPlayhead() {
    const f = Math.round(this.state.playhead);
    const sel = this.currentClip();
    // the selected clip, else every clip under the playhead on an auto selected, unlocked track
    const targets = sel && f > sel.start && f < sel.start + sel.dur && !this.trackLocked(sel.track) ? [sel]
      : this.state.clips.filter((c) => f > c.start && f < c.start + c.dur && !this.trackLocked(c.track) && this.trackState(`V${c.track}`).as !== false);
    for (const c of targets) this.splitAt(c, f, true);
    this.timelineChanged(true);
  }

  deleteClip(clip, ripple) {
    if (!clip) return;
    if (this.trackLocked(clip.track)) { toast(`V${clip.track} is locked`); return; }
    this.state.clips = E.deleteGroup(this.state.clips, new Set([clip.id]), ripple, (t) => this.trackLocked(t));
    this.sel.delete(clip.id);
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

  // ---------- tracks, markers, flags ----------

  trackState(key) {
    const T = this.state.tracks || (this.state.tracks = {});
    return T[key] || { lock: false, off: false, as: true, mute: false, solo: false, fader: 0, pan: 0, eq: { low: 0, mid: 0, high: 0 }, comp: false };
  }

  toggleTrack(key, prop) {
    const T = this.state.tracks || (this.state.tracks = {});
    const t = { ...this.trackState(key) };
    t[prop] = prop === "as" ? t.as === false : !t[prop];
    T[key] = t;
    this.renderTimelines();
    this.audio.apply();
    this.fairlight.refresh();
    this.syncElements(this.playing);
    this.draw();
    this.drawScopes();
    this.commit();
  }

  trackLocked(n) { return this.trackState(`V${n}`).lock || this.trackState(`A${n}`).lock; }
  trackOff(n) { return !!this.trackState(`V${n}`).off; }
  isMuted(n) {
    const T = this.state.tracks || {};
    const solo = Object.entries(T).some(([k, v]) => k[0] === "A" && v.solo);
    const t = this.trackState(`A${n}`);
    return t.mute || (solo && !t.solo);
  }

  addMarker() {
    const f = Math.round(this.state.playhead);
    const M = this.state.markers;
    if (M.some((m) => m.frame === f)) { toast("There is a marker here already"); return; }
    M.push({ frame: f, color: this.markerColor, name: `Marker ${M.length + 1}` });
    M.sort((a, b) => a.frame - b.frame);
    this.marksChanged();
  }

  jumpMarker(dir) {
    this.pause();
    const p = Math.round(this.state.playhead);
    const fr = this.state.markers.map((m) => m.frame);
    const next = dir > 0 ? fr.find((x) => x > p) : [...fr].reverse().find((x) => x < p);
    if (next != null) this.seek(next);
  }

  setFlag(clip, color) {
    if (!clip) { toast("Select a clip first"); return; }
    clip.flag = color;
    this.timelineChanged(true);
  }

  zoomBy(d) {
    const z = $("#tl-zoom");
    z.value = Math.max(0, Math.min(100, Number(z.value) + d));
    this.tl.setZoom(Number(z.value));
  }

  zoomFit() {
    const w = this.tl.body.clientWidth - 40;
    const z = $("#tl-zoom");
    z.value = this.tl.zoomValueFor(w / Math.max(30, this.endFrame()));
    this.tl.setZoom(Number(z.value));
    this.tl.body.scrollLeft = 0;
  }

  markKey(which) {
    const S = this.state;
    if (this.activeViewer === "source" && (S.page === "edit" || S.page === "media")) {
      if (which === "clear") this.source.clearMarks(); else this.source.mark(which);
      return;
    }
    if (which === "in") S.markIn = Math.round(S.playhead);
    else if (which === "out") S.markOut = Math.round(S.playhead);
    else S.markIn = S.markOut = null;
    this.marksChanged();
  }

  // the source viewer's clip replaces the clip under the playhead, keeping its place and length
  replaceClip() {
    const id = this.source.mediaId || this.state.poolSel;
    const m = this.media[id];
    if (!m || m.state !== "ready") { toast("Open a clip in the source viewer first"); return; }
    const f = Math.floor(this.state.playhead);
    const c = this.state.clips.filter((x) => f >= x.start && f < x.start + x.dur && !this.trackLocked(x.track) && this.trackState(`V${x.track}`).as !== false)
      .sort((a, b) => b.track - a.track)[0];
    if (!c) { toast("No clip under the playhead"); return; }
    const fps = this.state.timeline.fps;
    const r = this.source.range(id);
    const inF = r ? Math.round(r[0] * fps) : 0;
    const max = m.kind === "still" ? Infinity : Math.floor((m.duration || 0) * fps) - inF;
    c.media = id;
    c.in = inF;
    c.dur = Math.max(1, Math.min(c.dur, max));
    c.ver = (c.ver || 0) + 1;
    this.timelineChanged(true);
  }

  // ---------- changes, undo, saving ----------

  timelineChanged(commit, light = false) {
    if (light) { this.draw(); this.drawScopes(); if (commit) this.commit(); return; }
    this.renderTimelines();
    if (commit) {
      if (this.selTrans && !this.clipById(this.selTrans.id)) this.selTrans = null;
      for (const id of [...this.sel]) if (!this.clipById(id)) this.sel.delete(id);
      drawInspector(this);
      drawIndex(this);
      this.fusion.refresh();
      this.fairlight.refresh();
      $$("[data-tl-dur]").forEach((e) => { e.textContent = this.tc(this.endFrame()).replace(/^01/, "00"); });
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
      version: 2, editId: S.editId, name: S.name, timeline: S.timeline, markIn: S.markIn, markOut: S.markOut,
      deliver: S.deliver, markers: S.markers, gallery: S.gallery, tracks: S.tracks, master: S.master,
      clips: S.clips.map((c) => ({ id: c.id, ...(E.isTitle(c) ? { kind: "title", title: c.title } : { media: c.media }), track: c.track, start: c.start, in: c.in, dur: c.dur,
        transform: c.transform, grade: G.gradeToJSON(c.grade), ...(c.flag ? { flag: c.flag } : {}),
        ...(c.tIn ? { tIn: c.tIn } : {}), ...(c.tOut ? { tOut: c.tOut } : {}), ...(c.audio ? { audio: c.audio } : {}),
        ...(c.fusion ? { fusion: c.fusion } : {}) })),
    };
  }

  async deserialize(j) {
    const S = this.state;
    const names = new Set();
    for (const c of j.clips || []) for (const n of (c.grade && c.grade.nodes) || []) if (n.lut) names.add(n.lut);
    for (const n of names) { try { await this.loadLut(n); } catch (e) { toast(`LUT ${n} is missing`); } }
    S.editId = j.editId || S.editId;
    S.name = j.name || "Untitled edit";
    S.timeline = { ...S.timeline, ...(j.timeline || {}) };
    S.markIn = j.markIn ?? null; S.markOut = j.markOut ?? null;
    S.deliver = { ...S.deliver, ...(j.deliver || {}) };
    S.markers = Array.isArray(j.markers) ? j.markers : [];
    S.gallery = Array.isArray(j.gallery) ? j.gallery : [];
    S.tracks = j.tracks && typeof j.tracks === "object" ? j.tracks : {};
    S.master = j.master && typeof j.master === "object" ? { fader: 0, ...j.master } : { fader: 0 };
    // edits saved before titles, transitions, clip audio and Fusion load as they were (the new fields are optional)
    S.clips = (j.clips || []).map((c) => ({ ...JSON.parse(JSON.stringify(c)), transform: { ...DEFAULT_TRANSFORM(), ...c.transform },
      ...(c.kind === "title" ? { title: { ...DEFAULT_TITLE(), ...(c.title || {}) } } : {}),
      grade: c.grade ? G.gradeFromJSON(c.grade, this.lutCache) : G.defaultGrade(), ver: 1 }));
    if (S.clipId && !this.clipById(S.clipId)) S.clipId = null;
    for (const id of [...this.sel]) if (!this.clipById(id)) this.sel.delete(id);
    if (this.audio) this.audio.apply();
  }

  commit(initial = false) {
    if (this.batch) return;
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
    $("#save-state").textContent = "Edited";
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => this.save(), 1500);
  }

  async save() {
    clearTimeout(this.saveT);
    try {
      await post(`api/edits/${this.state.editId}`, this.serialize());
      localStorage.setItem("webEditor.lastEdit", this.state.editId);
      $("#save-state").textContent = "Saved";
    } catch (e) {
      $("#save-state").textContent = "Not saved";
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
    if (S.page === "fusion") { clearTimeout(this.fuT); this.fuT = setTimeout(() => { this.fusion.drawViewers(); this.fusion.drawKeys(); }, 60); }
    if (S.page === "cut" && this.cut.mode === "timeline") this.cut.lower.updatePlayhead();
  }

  step(n) { this.pause(); this.seek(Math.round(this.state.playhead) + n); }

  togglePlay() {
    if (this.playing) this.pause();
    else this.play(1);
  }

  play(speed) {
    if (!this.state.clips.length) return;
    this.audio.ensure();
    if (!this.playing) this.audio.resetLoudness();
    if (speed > 0 && this.state.playhead >= this.endFrame() - 1) this.state.playhead = 0;
    this.playing = true;
    this.speed = speed;
    this.lastT = null;
    this.syncElements(true);
    this.updateTransport();
  }

  pause() {
    if (this.cut) this.cut.fast = false;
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
    const S = this.state;
    for (const t of $$("[data-tc]")) t.textContent = this.tc(S.playhead);
    this.tl.updatePlayhead();
    this.dtl.updatePlayhead();
    if (this.color) this.color.updatePlayhead();
    const end = Math.max(1, this.endFrame());
    for (const sc of $$(".vscrub:not([data-vscrub=source])")) {
      sc.querySelector(".vph").style.left = `${(S.playhead / end) * 100}%`;
      const band = sc.querySelector(".vin");
      if (S.markIn != null || S.markOut != null) {
        const a = S.markIn ?? 0, b = S.markOut ?? end;
        band.style.display = "block";
        band.style.left = `${(a / end) * 100}%`;
        band.style.width = `${(Math.max(0, b - a) / end) * 100}%`;
      } else band.style.display = "none";
    }
  }

  // what the viewer draws at a frame, bottom first: clips (with the frames transitions add), titles, Fusion comps,
  // dip to color layers, each with its transition opacity or wipe (the same plan the render uses)
  layersAt(frame) {
    const S = this.state;
    const fps = S.timeline.fps;
    const out = [];
    for (const L of this.plan().layers) {
      if (frame < L.start || frame >= L.start + L.dur || this.trackOff(L.track)) continue;
      const opacity = E.fadeAlpha(L.fades, frame);
      const wipe = E.wipeAt(L.wipes, frame);
      if (L.kind === "dip") {
        out.push({ clip: null, el: this.viewer.solid(L.color), isVideo: false, w: S.timeline.width, h: S.timeline.height,
          transform: DEFAULT_TRANSFORM(), opacity });
        continue;
      }
      const c = L.clip;
      if (E.isTitle(c)) {
        const t = this.titleLayer(c);
        out.push({ clip: c, el: t.el, dynamic: t.dynamic, isVideo: false, w: S.timeline.width, h: S.timeline.height, transform: c.transform, opacity, wipe });
        continue;
      }
      const m = this.media[c.media];
      const e = this.element(c);
      if (!m || !e) continue;
      const comp = hasComp(c.fusion);
      out.push({ clip: c, el: e, isVideo: e.isVideo, w: comp ? S.timeline.width : m.width || 1920, h: comp ? S.timeline.height : m.height || 1080,
        transform: c.transform, srcTime: (c.in + (frame - c.start)) / fps, opacity, wipe, comp, inClip: frame >= c.start && frame < c.start + c.dur });
    }
    return out;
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
        v.muted = this.speed !== 1 || this.isMuted(L.clip.track) || !L.inClip;
        if (this.speed === 1 && !v.muted) { this.audio.attach(v, L.clip.track); this.audio.clipGain(v, L.clip, f); }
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
      if (this.loop && this.speed > 0 && next >= end) {
        this.state.playhead = this.state.markIn != null && this.state.markIn < end ? this.state.markIn : 0;
        this.syncElements(true);
        this.updateTc();
        this.draw();
      } else if (next >= end || next < 0) {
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
          if (this.state.page === "fusion") this.fusion.drawViewers();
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
      if (!L.clip) return L;
      const lut = this.bakedFor(L.clip);
      // a Fusion comp: the clip through its node graph, then the grade and the Edit sizing, as in Resolve
      if (L.comp) return { ...L, el: this.fusion.output(L.clip, L.el, f), isVideo: false, dynamic: true, lut, lutKey: L.clip.id, lutVer: L.clip.ver };
      return { ...L, lut, lutKey: L.clip.id, lutVer: L.clip.ver };
    });
    this.viewer.setFormat(this.state.timeline.width, this.state.timeline.height);
    this.viewer.draw(layers, this.state.timeline.fit);
    if (this.state.page === "fusion" && !this.playing) this.fusion.drawViewers();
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
    const pages = { "2": "media", "3": "cut", "4": "edit", "5": "fusion", "6": "color", "7": "fairlight", "8": "deliver" };
    const code = e.code;
    const src = this.activeViewer === "source" && this.srcPage() && this.source.mediaId;
    let done = true;
    const tlPage = S.page === "edit" || S.page === "cut" || S.page === "fairlight" || S.page === "deliver";
    if (k === "Escape") {
      if (menuOpen()) hideMenu();
      else if (!$("#lightbox").classList.contains("hidden")) this.color.toggleLightbox(false);
      else { this.setSelection(new Set()); this.poolSet = new Set(); drawPools(this); }
    }
    else if (ctrl && (k === "a" || k === "A") && tlPage) this.selectAll();
    else if ((code === "Comma" || code === "Period") && !ctrl && !e.altKey && tlPage) this.nudge((code === "Comma" ? -1 : 1) * (e.shiftKey ? 5 : 1));
    else if (ctrl && (k === "t" || k === "T") && !e.shiftKey) this.transitionAtNearestEdit("dissolve");
    else if (e.shiftKey && !ctrl && !e.altKey && /^Digit[2-8]$/.test(code)) this.showPage(pages[code.slice(5)]);
    else if (ctrl && e.altKey && code === "KeyG") this.color.grabStill();
    else if (k === " ") src ? this.source.toggle() : this.togglePlay();
    else if ((k === "j" || k === "J") && !ctrl) src ? this.source.shuttle(-1) : this.shuttle(-1);
    else if ((k === "k" || k === "K") && !ctrl) { this.kHeld = true; src ? this.source.pause() : this.pause(); }
    else if ((k === "l" || k === "L") && !ctrl && !e.shiftKey) src ? this.source.shuttle(1) : this.shuttle(1);
    else if (ctrl && e.shiftKey && code === "KeyL") this.act("linked");
    else if (k === "ArrowLeft") src ? this.source.step(e.shiftKey ? -Math.round(this.source.fps()) : -1) : this.step(e.shiftKey ? -Math.round(S.timeline.fps) : -1);
    else if (k === "ArrowRight") src ? this.source.step(e.shiftKey ? Math.round(this.source.fps()) : 1) : this.step(e.shiftKey ? Math.round(S.timeline.fps) : 1);
    else if ((k === "ArrowUp" || k === "ArrowDown") && e.shiftKey) this.jumpMarker(k === "ArrowUp" ? -1 : 1);
    else if (k === "ArrowUp" || k === "ArrowDown") this.jumpEdit(k === "ArrowUp" ? -1 : 1);
    else if (k === "Home") { if (src) this.source.seek(0); else { this.pause(); this.seek(0); } }
    else if (k === "End") { if (src) this.source.seek(this.source.duration()); else { this.pause(); this.seek(this.endFrame()); } }
    else if ((k === "i" || k === "I") && !ctrl && !e.altKey) this.markKey("in");
    else if ((k === "o" || k === "O") && !ctrl && !e.altKey) this.markKey("out");
    else if (e.altKey && (k === "x" || k === "X" || code === "KeyX")) this.markKey("clear");
    else if ((k === "q" || k === "Q") && !ctrl) this.setActiveViewer(this.activeViewer === "source" ? "timeline" : "source");
    else if ((k === "m" || k === "M") && !ctrl && !e.altKey) this.addMarker();
    else if ((k === "z" || k === "Z") && e.shiftKey && !ctrl) this.zoomFit();
    else if (ctrl && (k === "=" || k === "+")) this.zoomBy(8);
    else if (ctrl && (k === "-" || k === "_")) this.zoomBy(-8);
    else if (ctrl && (k === "/" || code === "Slash")) this.toggleLoop();
    else if (ctrl && (k === "i" || k === "I")) this.act("import");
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
    else if ((k === "t" || k === "T") && !ctrl) this.setTool("trim");
    else if ((k === "w" || k === "W") && !ctrl) this.act("dyntrim");
    else if ((k === "n" || k === "N") && !ctrl) this.toggleSnap();
    else if (k === "Delete" || k === "Backspace") {
      if (S.page === "color" && this.currentClip()) this.color.deleteNode();
      else if (S.page === "fusion") this.fusion.deleteNode();
      else this.deleteSelected(e.shiftKey);
    }
    else if (k === "F9") this.editFromPool("insert");
    else if (k === "F10") this.editFromPool("overwrite");
    else if (k === "F11") this.replaceClip();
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
    const on = this.state.clips.filter((c) => this.trackState(`V${c.track}`).as !== false);
    const pts = [...new Set(on.flatMap((c) => [c.start, c.start + c.dur]).concat([0]))].sort((a, b) => a - b);
    const p = Math.round(this.state.playhead);
    const next = dir > 0 ? pts.find((x) => x > p) : [...pts].reverse().find((x) => x < p);
    if (next != null) this.seek(Math.min(next, Math.max(0, this.endFrame() - 1)));
  }

  editFromPool(mode, track = 1) {
    // the clip in the source viewer (with its In and Out), else the one selected in the Media Pool
    const id = this.source.mediaId || this.state.poolSel || Object.keys(this.media)[0];
    if (!id) { toast("Select a clip in the Media Pool first"); return; }
    this.placeMedia(id, track, Math.round(this.state.playhead), mode, this.source.range(id));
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

  act(name, btn) {
    switch (name) {
      case "replace": this.replaceClip(); break;
      case "dyntrim": toast("Dynamic Trim Mode is coming in a later version. Trim Edit Mode (T) ripples edges and slips clips."); break;
      case "linked": toast("Linked selection: clip audio always moves with its video in this version"); break;
      case "poslock":
        this.posLock = !this.posLock;
        $$("[data-act=poslock]").forEach((b) => b.classList.toggle("on", this.posLock));
        toast(this.posLock ? "Position lock on: clips cannot be moved or trimmed" : "Position lock off", 1500);
        break;
      case "flag-menu": {
        const c = this.currentClip();
        const r = btn.getBoundingClientRect();
        contextMenu(r.left, r.bottom + 2, [...Object.entries(FLAG_COLORS).map(([n, col]) => ({ label: n, swatch: col, off: !c, checked: c && c.flag === col, run: () => this.setFlag(c, col) })),
          "-", { label: "Clear Flag", off: !c || !c.flag, run: () => this.setFlag(c, null) }]);
        break;
      }
      case "marker-menu": {
        const r = btn.getBoundingClientRect();
        contextMenu(r.left, r.bottom + 2, [{ label: "Add Marker", key: "M", run: () => this.addMarker() }, "-",
          ...Object.entries(FLAG_COLORS).slice(0, 8).map(([n, col]) => ({ label: `${n} markers`, swatch: col, checked: this.markerColor === n, run: () => { this.markerColor = n; } })),
          "-", { label: "Previous Marker", key: "Shift+Up", run: () => this.jumpMarker(-1) }, { label: "Next Marker", key: "Shift+Down", run: () => this.jumpMarker(1) },
          { label: "Delete All Markers", off: !this.state.markers.length, run: () => { this.state.markers = []; this.marksChanged(); } }]);
        break;
      }
      case "zoom-fit": this.zoomFit(); break;
      case "zoom-detail": this.zoomBy(10); break;
      case "zoom-out": this.zoomBy(-10); break;
      case "grab-still": this.color.grabStill(); break;
      case "lightbox": this.color.toggleLightbox(); break;
      case "settings": this.settingsMenu(btn); break;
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
    const S = this.state;
    root.innerHTML = "";
    const P = this.presets || { "youtube-1080p": { label: "YouTube 1080p", width: 1920, height: 1080, kbps: 16000 },
      "shorts-1080x1920": { label: "Vertical 1080 x 1920 (Shorts)", width: 1080, height: 1920, kbps: 16000 } };
    // the preset row along the top, as in Resolve; presets not in this version are shown dimmed
    const presets = el("div", { class: "presets" });
    for (const [key, p] of Object.entries(P)) {
      const tile = el("div", { class: `preset${D.preset === key ? " on" : ""}`, title: `${p.label}: ${p.width} x ${p.height}, H.264`,
        html: icon(p.height > p.width ? "vertical" : "youtube") }, el("span", {}, p.height > p.width ? "Vertical" : "YouTube"));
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
    for (const [n, ic] of [["Custom", "custom"], ["H.264 Master", "render"], ["ProRes", "render"]])
      presets.append(el("div", { class: "preset soon", title: `${n}: coming in a later version`, html: icon(ic) }, el("span", {}, n)));
    const p = P[D.preset] || Object.values(P)[0];
    const name = el("input", { value: D.fileName || S.name, spellcheck: "false" });
    name.addEventListener("change", () => { D.fileName = name.value; this.scheduleSave(); });
    name.addEventListener("keydown", (e) => e.stopPropagation());
    const eng = el("select", {}, ...[["auto", "DaVinci Resolve, else ffmpeg"], ["resolve", "DaVinci Resolve only"], ["ffmpeg", "ffmpeg (same LUTs)"]].map(([v, l]) =>
      el("option", { value: v, selected: D.engine === v }, l)));
    eng.addEventListener("change", () => { D.engine = eng.value; this.scheduleSave(); });
    const fixed = (v) => el("select", { disabled: true, title: "Set by the preset" }, el("option", {}, v));
    const field = (label, ctl) => el("div", { class: "field" }, el("label", {}, label), ctl);
    const tab = this.deliverTab || "video";
    const tabs = el("div", { class: "rs-tabs" }, ...[["video", "Video"], ["audio", "Audio"], ["file", "File"]].map(([k, l]) =>
      el("button", { class: tab === k ? "on" : "", onclick: () => { this.deliverTab = k; this.drawDeliver(); } }, l)));
    const body = el("div", { class: "rs-body" });
    if (tab === "video") {
      body.append(el("label", { class: "rs-check" }, el("input", { type: "checkbox", checked: true, disabled: true }), "Export Video"),
        field("Format", fixed("MP4")), field("Codec", fixed("H.264")), field("Render with", eng),
        field("Resolution", fixed(`${p.width} x ${p.height}`)), field("Frame rate", fixed(String(S.timeline.fps))),
        field("Quality", fixed(`Restrict to ${Math.round((p.kbps || 16000) / 1000)} Mb/s`)));
    } else if (tab === "audio") {
      body.append(el("label", { class: "rs-check" }, el("input", { type: "checkbox", checked: true, disabled: true }), "Export Audio"),
        field("Codec", fixed("AAC")), field("Bit rate", fixed("320 kb/s")), el("div", { class: "rs-note" }, "The mix renders as the Fairlight mixer has it: clip volume and fades, track faders, pan, EQ, compressor, mute and solo, and the master fader. Measure Mix on the Fairlight page gives its loudness."));
    } else {
      body.append(field("File name", el("div", { class: "ro" }, `${D.fileName || S.name}.mp4`)),
        el("div", { class: "rs-note" }, "Each render gets its own folder on the connector, so a name can be reused."));
    }
    const range = D.range === "inout" && (S.markIn != null || S.markOut != null) ? `${this.tc(S.markIn ?? 0)} to ${this.tc(S.markOut ?? this.endFrame())}` : "Entire Timeline";
    $("#render-range").value = D.range;
    root.append(presets,
      el("div", { class: "rs-title" }, `Render Settings - ${p.label}`),
      el("div", { class: "rs-body", style: "padding-bottom:0" },
        field("Filename", name),
        field("Location", el("div", { class: "ro", title: "Renders are written on the connector computer; download them from the Render Queue" }, "Connector renders folder")),
        field("Render", el("div", { class: "opts" }, el("label", {}, el("input", { type: "radio", checked: true, name: "single" }), " Single clip"),
          el("label", { title: "Coming in a later version", style: "color:var(--faint)" }, el("input", { type: "radio", disabled: true, name: "single" }), " Individual clips"))),
        field("Range", el("div", { class: "ro" }, range))),
      tabs, body,
      el("div", { class: "rs-foot" }, el("button", { class: "primary", "data-act": "add-queue" }, "Add to Render Queue")));
    this.drawQueue();
  }

  async buildRenderRequest() {
    const S = this.state;
    const D = S.deliver;
    const luts = {};
    const clips = [];
    // a disabled video track is left out of the render, as in Resolve
    for (const c of [...S.clips].filter((c) => !this.trackOff(c.track)).sort((a, b) => a.track - b.track || a.start - b.start)) {
      let lutId = null;
      if (!G.isIdentity(c.grade)) {
        const text = G.cubeText(G.bakeLut(c.grade, 33), `${S.name} ${c.id}`);
        lutId = hash64(text);
        luts[lutId] = text;
      }
      const nodes = c.grade.nodes.map((n) => ({ label: n.label, enabled: n.enabled, cdl: G.nodeCdl(n) }));
      const x = { media: c.media, track: c.track, start: c.start, in: c.in, dur: c.dur, transform: c.transform, lut: lutId, nodes };
      if (E.isTitle(c)) Object.assign(x, { kind: "title", media: null, title: c.title });
      if (c.tIn) x.tIn = c.tIn;
      if (c.tOut) x.tOut = c.tOut;
      if (c.audio) x.audio = c.audio;
      if (hasComp(c.fusion)) x.fusion = c.fusion;
      clips.push(x);
    }
    let range = null;
    if (D.range === "inout" && (S.markIn != null || S.markOut != null)) range = [S.markIn ?? 0, S.markOut ?? this.endFrame()];
    const tracks = {};
    for (const [k, v] of Object.entries(S.tracks || {})) if (k[0] === "A") tracks[k] = { fader: v.fader || 0, pan: v.pan || 0, mute: !!v.mute, solo: !!v.solo, comp: !!v.comp, eq: v.eq || {} };
    return { edit_id: S.editId, name: (D.fileName || S.name), preset: D.preset, engine: D.engine, timeline: S.timeline, range, luts, clips,
      mixer: { tracks, master: { fader: (S.master || {}).fader || 0 } } };
  }

  async addToQueue() {
    if (!this.state.clips.length) { toast("The timeline is empty"); return; }
    if (this.state.clips.every((c) => this.trackOff(c.track))) { toast("Every video track is disabled"); return; }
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
    const n = this.pending.length + this.jobs.length;
    $("#queue-count").textContent = n ? `${n} job${n === 1 ? "" : "s"}` : "";
    let k = 0;
    for (const p of this.pending)
      root.append(el("div", { class: "job" }, el("div", { class: "jt" }, el("b", {}, `Job ${++k}: ${p.label}`), el("span", {}, "ready")),
        el("div", { class: "jm" }, `${(this.presets?.[p.preset]?.label) || p.preset}, ${p.req.engine}`),
        el("button", { onclick: () => { this.pending = this.pending.filter((x) => x !== p); this.drawQueue(); } }, "Remove")));
    for (const j of this.jobs) {
      const box = el("div", { class: `job ${j.state}` },
        el("div", { class: "jt" }, el("b", { title: j.id }, `Job ${++k}: ${j.name}`), el("span", {}, j.state)),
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
  const deep = (k) => (c[k] ? { [k]: JSON.parse(JSON.stringify(c[k])) } : {});
  return { ...c, ...deep("title"), ...deep("tIn"), ...deep("tOut"), ...deep("audio"), ...deep("fusion"), transform: { ...c.transform }, grade: G.gradeFromJSON(JSON.parse(JSON.stringify(G.gradeToJSON(c.grade))), Object.fromEntries(c.grade.nodes.filter((n) => n.lut).map((n) => [n.lut.name, n.lut]))), ver: (c.ver || 0) + 1, _baked: null };
}

const app = new App();
window.webEditor = app;
app.start().catch((e) => { console.error(e); toast(`Could not start: ${e.message}`, 10000); document.title = `error: ${e.message}`; });
