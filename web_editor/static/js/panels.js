// The side panels: the Media Pool (bins, thumbnails or list), the Inspector (tabs and collapsible sections), the Edit
// Index, the Effects library, and the Media page's metadata.

import { $, $$, el, scrub } from "./ui.js";
import { icon } from "./icons.js";
import * as E from "./editops.js";
import { FONT_FAMILY } from "./titles.js";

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
  if (where === "media" || where === "edit") {
    body.append(el("div", { class: "bins" },
      el("div", { class: "bin on" }, el("i", { "data-icon": "bin", html: icon("bin") }), "Master"),
      el("div", { class: "bhead" }, "Smart Bins"),
      el("div", { class: "bin", title: "Smart bins are coming" }, el("i", { html: icon("smartbin") }), "Video"),
      el("div", { class: "bin", title: "Smart bins are coming" }, el("i", { html: icon("smartbin") }), "Stills")));
  }
  const pool = el("div", { class: "pool", "data-pool": "" });
  body.append(pool);
  panel.append(head, body);
  panel.dataset.built = "1";
  poolMarquee(app, pool);
}

// drag on empty pool space: a rectangle that selects the clips it touches (Shift adds, Ctrl toggles)
function poolMarquee(app, pool) {
  pool.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(".mitem, tr")) return;
    const r0 = pool.getBoundingClientRect();
    const x0 = e.clientX - r0.left + pool.scrollLeft, y0 = e.clientY - r0.top + pool.scrollTop;
    const mode = e.ctrlKey || e.metaKey ? "toggle" : e.shiftKey ? "add" : "set";
    const before = new Set(app.poolSet);
    const box = el("div", { class: "marquee" });
    let moved = false;
    const mv = (ev) => {
      const r = pool.getBoundingClientRect();
      const x1 = ev.clientX - r.left + pool.scrollLeft, y1 = ev.clientY - r.top + pool.scrollTop;
      if (!moved && Math.hypot(x1 - x0, y1 - y0) < 4) return;
      if (!moved) pool.append(box);
      moved = true;
      const L = Math.min(x0, x1), T = Math.min(y0, y1), W = Math.abs(x1 - x0), H = Math.abs(y1 - y0);
      Object.assign(box.style, { left: `${L}px`, top: `${T}px`, width: `${W}px`, height: `${H}px` });
      const hit = new Set();
      for (const it of pool.querySelectorAll("[data-mid]")) {
        const b = it.getBoundingClientRect();
        const bx = b.left - r.left + pool.scrollLeft, by = b.top - r.top + pool.scrollTop;
        if (bx < L + W && bx + b.width > L && by < T + H && by + b.height > T) hit.add(it.dataset.mid);
      }
      let next;
      if (mode === "set") next = hit;
      else if (mode === "add") next = new Set([...before, ...hit]);
      else { next = new Set(before); for (const id of hit) { if (next.has(id)) next.delete(id); else next.add(id); } }
      app.poolSet = next;
      for (const it of pool.querySelectorAll("[data-mid]")) it.classList.toggle("sel", next.has(it.dataset.mid));
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      box.remove();
      if (!moved && mode === "set") app.poolSet = new Set();
      if (app.poolSet.size) app.state.poolSel = [...app.poolSet][0];
      drawPools(app);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  });
}

function poolMeta(m) {
  if (m.state !== "ready") return m.state === "error" ? `error: ${m.error || ""}` : "making proxy";
  return `${m.kind === "still" ? "still" : `${(m.duration || 0).toFixed(1)} s`}${m.width ? `, ${m.width}x${m.height}` : ""}`;
}

function poolItemEvents(app, it, m) {
  it.dataset.mid = m.id;
  it.addEventListener("click", (e) => {
    const s = new Set(app.poolSet);
    if (e.ctrlKey || e.metaKey) { if (s.has(m.id)) s.delete(m.id); else s.add(m.id); }
    else if (e.shiftKey) s.add(m.id);
    else { s.clear(); s.add(m.id); }
    app.poolSet = s;
    app.state.poolSel = m.id;
    app.source.load(m.id);
    drawPools(app);
    drawMediaMeta(app);
  });
  it.addEventListener("dblclick", () => { app.state.poolSel = m.id; app.source.load(m.id); app.setActiveViewer("source"); });
  it.addEventListener("dragstart", (e) => {
    // several selected clips drag together and go onto the timeline one after another
    const many = app.poolSet.has(m.id) && app.poolSet.size > 1
      ? Object.values(app.media).filter((x) => app.poolSet.has(x.id) && x.state === "ready").map((x) => x.id) : null;
    if (many) e.dataTransfer.setData("text/x-media-list", JSON.stringify(many));
    e.dataTransfer.setData("text/x-media", m.id);
    e.dataTransfer.effectAllowed = "copy";
  });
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
        const it = el("div", { class: `mitem${app.poolSet.has(m.id) || (!app.poolSet.size && app.state.poolSel === m.id) ? " sel" : ""}`, draggable: m.state === "ready" ? "true" : "false", title: `${m.name}\n${poolMeta(m)}` },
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
        const tr = el("tr", { class: app.poolSet.has(m.id) || (!app.poolSet.size && app.state.poolSel === m.id) ? "sel" : "", draggable: m.state === "ready" ? "true" : "false", title: poolMeta(m) },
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
  const m = c ? (E.isTitle(c) ? { name: "Text", kind: "title" } : app.media[c.media] || {}) : null;
  if (tab === "audio") { audioInspector(app, root, c); return; }
  if (tab === "effect") { effectInspector(app, root, c); return; }
  if (tab === "transition") { transitionInspector(app, root); return; }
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
  if (c && E.isTitle(c)) root.append(titleSection(app, c));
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

// ---- titles, clip audio, transitions, effects ----

function row(label, ...ctl) { return el("div", { class: "irow" }, el("label", {}, label), ...ctl); }

function titleSection(app, c) {
  const t = c.title;
  const ch = (commit) => { c.ver = (c.ver || 0) + 1; app.timelineChanged(commit, !commit); };
  const num = (key, o) => scrub({ get: () => t[key], set: (v) => { t[key] = v; ch(false); }, commit: () => ch(true), ...o });
  const text = el("textarea", { rows: 3, spellcheck: "false" });
  text.value = t.text;
  text.addEventListener("keydown", (e) => e.stopPropagation());
  text.addEventListener("input", () => { t.text = text.value; ch(false); });
  text.addEventListener("change", () => ch(true));
  const font = el("select", {}, ...Object.keys(FONT_FAMILY).map((k) => el("option", { value: k, selected: t.font === k }, k === "sans" ? "Sans (Arial)" : k === "serif" ? "Serif (Times)" : "Mono (Consolas)")));
  font.addEventListener("change", () => { t.font = font.value; ch(true); });
  const bold = el("button", { class: t.bold ? "on" : "", onclick: (e) => { t.bold = !t.bold; e.target.classList.toggle("on", t.bold); ch(true); } }, "Bold");
  const color = el("input", { type: "color", value: t.color });
  color.addEventListener("input", () => { t.color = color.value; ch(false); });
  color.addEventListener("change", () => ch(true));
  const bgOn = el("input", { type: "checkbox", checked: !!t.bg });
  const bg = el("input", { type: "color", value: t.bg || "#000000" });
  bgOn.addEventListener("change", () => { t.bg = bgOn.checked ? bg.value : null; ch(true); });
  bg.addEventListener("input", () => { if (bgOn.checked) { t.bg = bg.value; ch(false); } });
  bg.addEventListener("change", () => ch(true));
  return section(app, "insp.title", "Title", { body: [
    el("div", { class: "irow", style: "grid-template-columns:92px 1fr" }, el("label", {}, "Text"), text),
    row("Font", font, bold),
    row("Size", num("size", { step: 0.5, min: 4, max: 2000, digits: 1, def: 96 }), color),
    el("div", { class: "irow", style: "grid-template-columns:92px 1fr" }, el("label", {}, "Position"),
      el("span", { class: "xy" }, el("b", {}, "X"), num("x", { step: 0.002, min: -1, max: 2, digits: 3, def: 0.5 }), el("b", {}, "Y"), num("y", { step: 0.002, min: -1, max: 2, digits: 3, def: 0.5 }))),
    row("Background", el("span", { class: "inl" }, bgOn, bg), num("bgOpacity", { step: 0.005, min: 0, max: 1, digits: 2, def: 0.6, title: "Background opacity" })),
    row("Fade In", num("fadeIn", { step: 0.25, min: 0, max: c.dur, digits: 0, def: 0, title: "frames" }), el("span", { class: "dim" }, "frames")),
    row("Fade Out", num("fadeOut", { step: 0.25, min: 0, max: c.dur, digits: 0, def: 0, title: "frames" }), el("span", { class: "dim" }, "frames"))] });
}

export function audioInspector(app, root, c) {
  if (!c || !app.hasAudio(c)) {
    root.append(el("div", { class: "empty" }, c ? "This clip has no audio." : "Select a clip with audio on the timeline."));
    return;
  }
  const a = () => c.audio || (c.audio = { gain: 0, fadeIn: 0, fadeOut: 0 });
  const num = (key, o) => scrub({ get: () => (c.audio || {})[key] || 0, set: (v) => { a()[key] = key === "gain" ? Math.round(v * 10) / 10 : Math.round(v); app.timelineChanged(false); },
    commit: () => app.timelineChanged(true), ...o });
  const key = `A${c.track}`;
  const ts = app.trackState(key);
  const tnum = (prop, o) => scrub({ get: () => app.trackState(key)[prop] || 0, set: (v) => app.setTrack(key, prop, Math.round(v * 100) / 100, false), commit: () => app.commit(), ...o });
  const tog = (prop, label) => el("button", { class: ts[prop] ? "on" : "", onclick: () => { app.setTrack(key, prop, !app.trackState(key)[prop], true); drawInspector(app); } }, label);
  root.append(
    section(app, "insp.clipaudio", "Volume", { body: [
      row("Clip Volume", num("gain", { step: 0.1, min: -60, max: 12, digits: 1, def: 0, format: (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB` }), el("span")),
      row("Fade In", num("fadeIn", { step: 0.25, min: 0, max: c.dur, digits: 0, def: 0 }), el("span", { class: "dim" }, "frames")),
      row("Fade Out", num("fadeOut", { step: 0.25, min: 0, max: c.dur, digits: 0, def: 0 }), el("span", { class: "dim" }, "frames"))] }),
    section(app, "insp.track", `Track ${key}`, { body: [
      row("Fader", tnum("fader", { step: 0.1, min: -60, max: 12, digits: 1, def: 0, format: (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB` }), el("span")),
      row("Pan", tnum("pan", { step: 0.01, min: -1, max: 1, digits: 2, def: 0 }), el("span")),
      row("", tog("mute", "Mute"), tog("solo", "Solo"))] }),
    el("div", { class: "ihint" }, "Clip volume and fades also show on the clip in the timeline: drag the line up or down, drag the corner handles for fades. EQ and the compressor are on the Fairlight page mixer. All of it renders."));
}

function transitionInspector(app, root) {
  const st = app.selTrans;
  const c = st && app.clipById(st.id);
  const t = c && (st.side === "in" ? c.tIn : c.tOut);
  if (!t) {
    root.append(el("div", { class: "empty" }, "Select a transition on the timeline, or add one:"),
      el("div", { class: "ibtns" }, ...Object.entries(E.TRANSITIONS).map(([k, n]) => el("button", { onclick: () => app.transitionAtNearestEdit(k) }, n))),
      el("div", { class: "ihint" }, "A transition goes on the edit point nearest the playhead. Drag one from Effects onto a clip edge, or press Ctrl+T for a cross dissolve."));
    return;
  }
  const ch = (commit) => app.timelineChanged(commit, false);
  const kind = el("select", {}, ...Object.entries(E.TRANSITIONS).map(([k, n]) => el("option", { value: k, selected: t.kind === k }, n)));
  kind.addEventListener("change", () => { t.kind = kind.value; ch(true); drawInspector(app); });
  const fps = app.state.timeline.fps;
  const plan = app.plan();
  const it = plan.items.find((i) => i.owner === c.id && i.side === st.side);
  const got = it ? it.b - it.a : 0;
  const body = [row("Type", kind, el("span")),
    row("Duration", scrub({ get: () => t.dur, set: (v) => { t.dur = Math.max(1, Math.round(v)); ch(false); }, commit: () => ch(true), step: 0.25, min: 1, max: 3600, digits: 0, def: Math.round(fps),
      format: (v) => `${Math.round(v)} f (${(v / fps).toFixed(2)} s)` }), el("span")),
    row("Alignment", el("span", { class: "ro" }, it && it.a < (st.side === "in" ? c.start : c.start + c.dur) && it.b > (st.side === "in" ? c.start : c.start + c.dur) ? "Center on edit" : st.side === "in" ? "Start on edit" : "End on edit"), el("span"))];
  if (got < t.dur) body.push(el("div", { class: "ihint warn" }, `${got} of ${t.dur} frames: the clips do not have enough source frames beyond the edit (handles).`));
  if (t.kind === "dip") {
    const col = el("input", { type: "color", value: t.color || "#000000" });
    col.addEventListener("input", () => { t.color = col.value; ch(false); });
    col.addEventListener("change", () => ch(true));
    body.push(row("Color", col, el("span")));
  }
  if (t.kind === "wipe") {
    const dir = el("select", {}, ...[["left", "Left to right"], ["right", "Right to left"], ["up", "Bottom to top"], ["down", "Top to bottom"]].map(([v, l]) => el("option", { value: v, selected: t.dir === v }, l)));
    dir.addEventListener("change", () => { t.dir = dir.value; ch(true); });
    body.push(row("Direction", dir, el("span")));
  }
  body.push(el("div", { class: "ibtns" }, el("button", { onclick: () => app.setTransition(c, st.side, null) }, "Delete Transition")));
  root.append(section(app, "insp.trans", E.TRANSITIONS[t.kind], { body }));
}

function effectInspector(app, root, c) {
  if (!c || E.isTitle(c)) { root.append(el("div", { class: "empty" }, "Select a video clip on the timeline.")); return; }
  const comp = c.fusion;
  const nodes = comp ? comp.nodes.filter((n) => n.type !== "MediaIn" && n.type !== "MediaOut") : [];
  root.append(section(app, "insp.fusion", "Fusion Composition", { body: [
    el("div", { class: "ihint", style: "padding:2px 0" }, nodes.length ? `${nodes.length} node${nodes.length === 1 ? "" : "s"}: ${nodes.map((n) => n.id).join(", ")}` : "No Fusion nodes on this clip."),
    el("div", { class: "ibtns" }, el("button", { onclick: () => { app.selectClip(c.id, true); app.showPage("fusion"); } }, "Open in Fusion Page"))] }),
  section(app, "insp.fx", "Open Effects", { soon: "Blur, sharpen and the other open effects are coming; Fusion's Blur node blurs a clip today." }));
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
    const m = E.isTitle(c) ? { name: `Text: ${c.title.text.split("\n")[0]}` } : app.media[c.media] || {};
    const tr = el("tr", { class: app.isSelected(c.id) ? "sel" : "" },
      el("td", {}, String(i + 1).padStart(3, "0")), el("td", {}, m.name || "?"), el("td", {}, `V${c.track}`), el("td", {}, "C"),
      el("td", {}, src(c.dur)), el("td", {}, src(c.in)), el("td", {}, src(c.in + c.dur)), el("td", {}, app.tc(c.start)), el("td", {}, app.tc(c.start + c.dur)),
      el("td", {}, c.flag ? el("span", { style: `display:inline-block;width:8px;height:8px;border-radius:1px;background:${c.flag}` }) : ""));
    tr.addEventListener("click", () => { app.selectClip(c.id, false); app.seek(c.start); drawIndex(app); });
    tb.append(tr);
  });
  root.append(el("table", { class: "ptable", title: `Timecodes at ${fps} fps` }, el("thead", {}, el("tr", {}, ...["#", "Reel", "V", "C", "Dur", "Source In", "Source Out", "Record In", "Record Out", "Flag"].map((h) => el("th", {}, h)))), tb));
}

// ---- the Effects library: transitions and Text work (drag onto the timeline or double-click), the rest is coming ----

const FX = {
  "Video Transitions": [["Cross Dissolve", { type: "transition", kind: "dissolve" }], ["Dip to Color", { type: "transition", kind: "dip" }],
    ["Wipe", { type: "transition", kind: "wipe" }], ["Smooth Cut"], ["Push"]],
  "Audio Transitions": [["Cross Fade +3 dB"], ["Cross Fade 0 dB"], ["Cross Fade -3 dB"]],
  "Titles": [["Text", { type: "title" }], ["Scrolling text"], ["Lower third"]],
  "Generators": [["Solid Color"], ["Color Bars"], ["Gradient"], ["Noise"]],
  "Effects": [["Adjustment Clip"], ["Fusion Composition", { type: "fusion" }]],
  "Filters": [["Blur"], ["Sharpen"], ["Film grain"], ["Vignette"]],
  "Audio FX": [["Equalizer", { type: "mixer" }], ["Compressor", { type: "mixer" }], ["Noise reduction"]],
};

export function buildFx(root, app) {
  if (!root) return;
  root.innerHTML = "";
  const tree = el("div", { class: "fxtree" });
  const list = el("div", { class: "fxlist" });
  let cur = "Video Transitions";
  const use = (fx) => {
    if (fx.type === "transition") app.transitionAtNearestEdit(fx.kind);
    else if (fx.type === "title") app.addTitle(app.titleTrack(), Math.round(app.state.playhead));
    else if (fx.type === "fusion") { const c = app.currentClip(); if (c) app.showPage("fusion"); else app.toast("Select a clip first"); }
    else if (fx.type === "mixer") app.showPage("fairlight");
  };
  const draw = () => {
    tree.innerHTML = "";
    tree.append(el("div", { class: "h" }, "Toolbox"));
    for (const k of Object.keys(FX)) {
      if (k === "Filters") tree.append(el("div", { class: "h" }, "Open effects"));
      if (k === "Audio FX") tree.append(el("div", { class: "h" }, "Audio"));
      tree.append(el("div", { class: k === cur ? "on" : "", onclick: () => { cur = k; draw(); } }, k));
    }
    list.innerHTML = "";
    for (const [n, fx] of FX[cur]) {
      if (!fx) { list.append(el("div", { class: "fxitem", title: "Coming in a later version" }, el("span", { class: "sw" }), n, el("em", {}, "Coming"))); continue; }
      const drag = fx.type === "transition" || fx.type === "title";
      const it = el("div", { class: "fxitem live", draggable: drag ? "true" : "false",
        title: fx.type === "transition" ? `${n}: drag onto a clip edge, or double-click for the edit nearest the playhead`
          : fx.type === "title" ? "Text: drag onto a video track, or double-click to add it at the playhead"
            : fx.type === "mixer" ? `${n}: on each track's channel strip (Fairlight page mixer)` : "Opens the Fusion page for the selected clip" },
        el("span", { class: `sw ${fx.kind || fx.type}` }), n, fx.type === "mixer" ? el("em", {}, "Mixer") : null);
      it.addEventListener("dblclick", () => use(fx));
      if (drag) it.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/x-fx", JSON.stringify(fx)); e.dataTransfer.effectAllowed = "copy"; });
      list.append(it);
    }
  };
  draw();
  root.append(tree, list);
}
