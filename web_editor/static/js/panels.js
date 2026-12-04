// The side panels: the Media Pool (bins, thumbnails or list), the Inspector (tabs and collapsible sections), the Edit
// Index, the Effects library, and the Media page's metadata.

import { $, $$, el, scrub } from "./ui.js";
import { icon } from "./icons.js";

const fmtDur = (s) => {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
};

// ---- the media pool ----

function buildPool(app, panel) {
  const where = panel.dataset.poolPanel;
  const search = el("input", { placeholder: "Search", spellcheck: "false", title: "Show clips whose name contains this" });
  search.addEventListener("input", () => { panel.dataset.filter = search.value.toLowerCase(); drawPools(app); });
  search.addEventListener("keydown", (e) => e.stopPropagation());
  const vb = (v, ic, title) => el("button", { class: `ib${panel.dataset.view === v ? " on" : ""}`, "data-view-btn": v, title, html: icon(ic),
    onclick: () => { panel.dataset.view = v; $$("[data-view-btn]", panel).forEach((b) => b.classList.toggle("on", b.dataset.viewBtn === v)); drawPools(app); } });
  const head = el("div", { class: "ph pool-head" }, el("span", { class: "ptitle" }, where === "color" ? "Media Pool" : "Master"),
    el("span", { class: "ph-tools" }, search, vb("grid", "grid", "Thumbnail view"), vb("list", "list", "List view"),
      el("button", { class: "ib", title: "Import Media (Ctrl+I)", "data-act": "import", html: icon("import") }),
      el("button", { class: "ib", title: "Make test media on the connector", "data-act": "test-media", html: icon("testmedia") })));
  const body = el("div", { class: "pool-body" });
  if (where !== "color") {
    body.append(el("div", { class: "bins" },
      el("div", { class: "bin on" }, el("i", { "data-icon": "bin", html: icon("bin") }), "Master"),
      el("div", { class: "bhead" }, "Smart Bins"),
      el("div", { class: "bin", title: "Smart bins are coming" }, el("i", { html: icon("smartbin") }), "Video"),
      el("div", { class: "bin", title: "Smart bins are coming" }, el("i", { html: icon("smartbin") }), "Stills")));
  }
  body.append(el("div", { class: "pool", "data-pool": "" }));
  panel.append(head, body);
  panel.dataset.built = "1";
}

function poolMeta(m) {
  if (m.state !== "ready") return m.state === "error" ? `error: ${m.error || ""}` : "making proxy";
  return `${m.kind === "still" ? "still" : `${(m.duration || 0).toFixed(1)} s`}${m.width ? `, ${m.width}x${m.height}` : ""}`;
}

function poolItemEvents(app, it, m) {
  it.addEventListener("click", () => { app.state.poolSel = m.id; app.source.load(m.id); drawPools(app); drawMediaMeta(app); });
  it.addEventListener("dblclick", () => { app.state.poolSel = m.id; app.source.load(m.id); app.setActiveViewer("source"); });
  it.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/x-media", m.id); e.dataTransfer.effectAllowed = "copy"; });
}

export function drawPools(app) {
  for (const panel of $$("[data-pool-panel]")) {
    if (!panel.dataset.built) buildPool(app, panel);
    const root = $("[data-pool]", panel);
    root.innerHTML = "";
    const q = panel.dataset.filter || "";
    const items = Object.values(app.media).filter((m) => !q || m.name.toLowerCase().includes(q));
    const grid = panel.dataset.view !== "list";
    root.className = `pool ${grid ? "pool-grid" : "pool-list"}`;
    if (!items.length) {
      root.append(el("div", { class: "empty" }, q ? "No clips match." : "No media yet. Import files or make test media."));
      continue;
    }
    if (grid) {
      for (const m of items) {
        const kindIcon = m.kind === "still" ? "still" : m.kind === "audio" ? "sound" : null;
        const it = el("div", { class: `mitem${app.state.poolSel === m.id ? " sel" : ""}`, draggable: m.state === "ready" ? "true" : "false", title: `${m.name}\n${poolMeta(m)}` },
          el("div", { class: "mthumb" }, m.thumb_url ? el("img", { src: m.thumb_url, draggable: "false" }) : el("div", { class: "noimg" }),
            m.state === "ready" && m.kind !== "still" ? el("span", { class: "mdur" }, fmtDur(m.duration)) : null,
            kindIcon ? el("i", { class: "mkind", html: icon(kindIcon) }) : null),
          el("div", { class: "mname" }, m.name), el("div", { class: "mmeta" }, poolMeta(m)));
        poolItemEvents(app, it, m);
        root.append(it);
      }
    } else {
      const tb = el("tbody");
      for (const m of items) {
        const tr = el("tr", { class: app.state.poolSel === m.id ? "sel" : "", draggable: m.state === "ready" ? "true" : "false", title: poolMeta(m) },
          el("td", {}, m.thumb_url ? el("img", { src: m.thumb_url, draggable: "false" }) : null, m.name),
          el("td", {}, m.state !== "ready" ? m.state : m.kind === "still" ? "still" : fmtDur(m.duration)),
          el("td", {}, m.width ? `${m.width}x${m.height}` : ""),
          el("td", {}, m.fps ? String(Math.round(m.fps * 100) / 100) : ""));
        poolItemEvents(app, tr, m);
        tb.append(tr);
      }
      root.append(el("table", { class: "ptable" }, el("thead", {}, el("tr", {}, el("th", {}, "Clip Name"), el("th", {}, "Duration"),
        el("th", {}, "Resolution"), el("th", {}, "FPS"))), tb));
    }
  }
}

export function drawMediaMeta(app) {
  const root = $("#media-meta");
  if (!root) return;
  root.innerHTML = "";
  const m = app.media[app.state.poolSel];
  if (!m) { root.append(el("div", { class: "empty" }, "Select a clip in the Media Pool")); return; }
  const row = (k, v) => el("div", { class: "mrow" }, el("span", {}, k), el("span", {}, v ?? ""));
  root.append(m.thumb_url ? el("img", { src: m.thumb_url }) : "",
    row("Clip Name", m.name), row("Type", m.kind), row("Duration", m.kind === "still" ? "still (5 s on the timeline)" : `${(m.duration || 0).toFixed(2)} s`),
    row("Resolution", m.width ? `${m.width} x ${m.height}` : ""), row("Frame rate", m.fps ? String(m.fps) : ""),
    row("Audio", m.audio ? "yes" : "no"), row("State", m.state), row("Added", m.added ? new Date(m.added * 1000).toLocaleString() : ""));
}

// ---- the Inspector ----

function section(app, key, title, { body = null, soon = false, reset = null } = {}) {
  const open = app.layout.open[key] ?? !soon;
  const sec = el("div", { class: `isec${open ? " open" : ""}` });
  const h = el("h4", {}, el("i", { class: "chev", "data-icon": "chevron", html: icon("chevron") }), title);
  if (soon) h.append(el("em", {}, "Coming"));
  else if (reset) h.append(el("button", { class: "ib", style: "margin-left:auto;background:none;border:none;padding:0;width:16px;height:16px;color:var(--faint)",
    title: `Reset ${title}`, html: icon("reset"), onclick: (e) => { e.stopPropagation(); reset(); } }));
  h.addEventListener("click", () => {
    const on = !sec.classList.contains("open");
    sec.classList.toggle("open", on);
    app.layout.open[key] = on;
    app.layout.save();
  });
  const b = el("div", { class: "ibody" });
  if (soon) b.append(el("div", { class: "ihint", style: "padding:2px 0" }, soon === true ? `${title} is coming in a later version.` : soon));
  else if (body) b.append(...[body].flat());
  sec.append(h, b);
  return sec;
}

function soonTab(text) {
  return el("div", { class: "soon-card", style: "padding:30px 14px" }, el("span", { class: "badge" }, "Coming"), el("span", {}, text));
}

export function drawInspector(app) {
  const root = $("#inspector");
  if (!root) return;
  const tab = app.inspTab || "video";
  $$("#insp-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.itab === tab));
  root.innerHTML = "";
  const S = app.state;
  const c = app.currentClip();
  const m = c ? app.media[c.media] || {} : null;
  if (tab === "audio") {
    root.append(soonTab("Clip volume, pan and EQ are coming. Clip audio plays and renders at its own level; the mute and solo buttons on the audio track headers work for playback."));
    return;
  }
  if (tab === "effect") { root.append(soonTab("Effects on clips are coming in a later version.")); return; }
  if (tab === "transition") { root.append(soonTab("Transitions are coming in a later version. Cuts render exactly.")); return; }
  if (tab === "file") {
    if (!c) { root.append(el("div", { class: "empty" }, "Select a clip on the timeline")); return; }
    const row = (k, v) => el("div", { class: "irow" }, el("label", {}, k), el("span", { style: "grid-column: span 2" }, v ?? ""));
    root.append(section(app, "insp.file", "File", { body: [row("Clip Name", m.name), row("Type", m.kind),
      row("Resolution", m.width ? `${m.width} x ${m.height}` : ""), row("Frame rate", m.fps ? String(m.fps) : ""),
      row("Duration", m.kind === "still" ? "still" : `${(m.duration || 0).toFixed(2)} s`), row("Audio", m.audio ? "yes" : "no"),
      row("Track", `V${c.track}`), row("Record In", app.tc(c.start)), row("Record Out", app.tc(c.start + c.dur)),
      row("Source In", app.tc(c.in)), row("Clip Duration", app.tc(c.dur).replace(/^01/, "00"))] }));
    return;
  }
  if (c) {
    const t = c.transform;
    const f = (key, o) => scrub({ get: () => t[key], set: (v) => { t[key] = v; app.timelineChanged(false, true); },
      commit: () => app.timelineChanged(true), ...o });
    const flip = (key, label) => el("button", { class: t[key] ? "on" : "", onclick: (e) => { t[key] = !t[key]; e.target.classList.toggle("on", t[key]); app.timelineChanged(true); } }, label);
    const xy = (a, b) => el("span", { class: "xy" }, el("b", {}, "X"), a, el("b", {}, "Y"), b);
    const resetKeys = (keys) => () => { for (const [k, v] of Object.entries(keys)) t[k] = v; app.timelineChanged(true); };
    root.append(
      section(app, "insp.transform", "Transform", { reset: resetKeys({ zoom: 1, pan: 0, tilt: 0, rotation: 0, flipX: false, flipY: false }), body: [
        el("div", { class: "irow" }, el("label", {}, "Zoom"), f("zoom", { step: 0.005, min: 0.01, max: 100, digits: 3, def: 1 }), el("span")),
        el("div", { class: "irow", style: "grid-template-columns:92px 1fr" }, el("label", {}, "Position"),
          xy(f("pan", { step: 1, min: -16000, max: 16000, digits: 1, def: 0, title: "X" }), f("tilt", { step: 1, min: -16000, max: 16000, digits: 1, def: 0, title: "Y" }))),
        el("div", { class: "irow" }, el("label", {}, "Rotation Angle"), f("rotation", { step: 0.2, min: -360, max: 360, digits: 2, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Flip"), flip("flipX", "Horizontal"), flip("flipY", "Vertical"))] }),
      section(app, "insp.crop", "Cropping", { reset: resetKeys({ cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }), body: [
        el("div", { class: "irow" }, el("label", {}, "Crop Left"), f("cropLeft", { step: 1, min: 0, max: m.width || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Right"), f("cropRight", { step: 1, min: 0, max: m.width || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Top"), f("cropTop", { step: 1, min: 0, max: m.height || 8192, digits: 1, def: 0 }), el("span")),
        el("div", { class: "irow" }, el("label", {}, "Crop Bottom"), f("cropBottom", { step: 1, min: 0, max: m.height || 8192, digits: 1, def: 0 }), el("span"))] }),
      section(app, "insp.dynzoom", "Dynamic Zoom", { soon: true }),
      section(app, "insp.composite", "Composite", { soon: "Composite modes and opacity are coming. Upper tracks cover lower ones." }),
      section(app, "insp.speed", "Speed Change", { soon: true }),
      section(app, "insp.stab", "Stabilization", { soon: true }),
      section(app, "insp.lens", "Lens Correction", { soon: true }),
    );
  } else {
    root.append(el("div", { class: "empty" }, "Select a clip on the timeline to see its transform."));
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
  root.append(section(app, "insp.timeline", "Timeline Settings", { body: [
    el("div", { class: "irow" }, el("label", {}, "Resolution"), res, el("span")),
    el("div", { class: "irow" }, el("label", {}, "Frame rate"), fps, el("span")),
    el("div", { class: "irow" }, el("label", { title: "Mismatched resolution files" }, "Mismatched res."), fit, el("span"))] }),
  el("div", { class: "ihint" }, "Drag a value to change it, double-click to type, Alt+click to reset."));
}

// ---- the Edit Index ----

export function drawIndex(app) {
  const root = $("#edit-index");
  if (!root) return;
  root.innerHTML = "";
  const clips = app.orderedClips();
  $("#index-count").textContent = `${clips.length} event${clips.length === 1 ? "" : "s"}`;
  if (!clips.length) { root.append(el("div", { class: "empty" }, "No clips on the timeline")); return; }
  const fps = app.state.timeline.fps;
  const src = (f) => app.tc(f).replace(/^\d\d/, "00");
  const tb = el("tbody");
  clips.forEach((c, i) => {
    const m = app.media[c.media] || {};
    const tr = el("tr", { class: c.id === app.state.clipId ? "sel" : "" },
      el("td", {}, String(i + 1).padStart(3, "0")), el("td", {}, m.name || "?"), el("td", {}, `V${c.track}`), el("td", {}, "C"),
      el("td", {}, src(c.dur)), el("td", {}, src(c.in)), el("td", {}, src(c.in + c.dur)), el("td", {}, app.tc(c.start)), el("td", {}, app.tc(c.start + c.dur)),
      el("td", {}, c.flag ? el("span", { style: `display:inline-block;width:8px;height:8px;border-radius:1px;background:${c.flag}` }) : ""));
    tr.addEventListener("click", () => { app.selectClip(c.id, false); app.seek(c.start); drawIndex(app); });
    tb.append(tr);
  });
  root.append(el("table", { class: "ptable", title: `Timecodes at ${fps} fps` }, el("thead", {}, el("tr", {}, ...["#", "Reel", "V", "C", "Dur", "Source In", "Source Out", "Record In", "Record Out", "Flag"].map((h) => el("th", {}, h)))), tb));
}

// ---- the Effects library (the categories are shown; nothing in it is in this version yet) ----

const FX = {
  "Video Transitions": ["Cross Dissolve", "Dip to Color", "Smooth Cut", "Wipe", "Push"],
  "Audio Transitions": ["Cross Fade +3 dB", "Cross Fade 0 dB", "Cross Fade -3 dB"],
  "Titles": ["Text", "Scrolling text", "Lower third"],
  "Generators": ["Solid Color", "Color Bars", "Gradient", "Noise"],
  "Effects": ["Adjustment Clip", "Fade In and Out"],
  "Filters": ["Blur", "Sharpen", "Film grain", "Vignette"],
  "Audio FX": ["Equalizer", "Compressor", "Noise reduction"],
};

export function buildFx(root) {
  if (!root) return;
  root.innerHTML = "";
  const tree = el("div", { class: "fxtree" });
  const list = el("div", { class: "fxlist" });
  let cur = "Video Transitions";
  const draw = () => {
    tree.innerHTML = "";
    tree.append(el("div", { class: "h" }, "Toolbox"));
    for (const k of Object.keys(FX)) {
      if (k === "Filters") tree.append(el("div", { class: "h" }, "Open effects"));
      if (k === "Audio FX") tree.append(el("div", { class: "h" }, "Audio"));
      tree.append(el("div", { class: k === cur ? "on" : "", onclick: () => { cur = k; draw(); } }, k));
    }
    list.innerHTML = "";
    for (const n of FX[cur]) list.append(el("div", { class: "fxitem", title: "Coming in a later version" }, el("span", { class: "sw" }), n, el("em", {}, "Coming")));
  };
  draw();
  root.append(tree, list);
}
