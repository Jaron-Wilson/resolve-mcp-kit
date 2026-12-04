// The workspace: panels shown and hidden from the interface toolbar, splitters that resize them, and both remembered
// in this browser (localStorage), the way Resolve keeps a page's layout until Workspace > Reset UI Layout.

import { $$ } from "./ui.js";

const KEY = "webEditor.ui";
const DEFAULT_PANELS = {
  "media.storage": true, "media.meta": true,
  "edit.pool": true, "edit.fx": false, "edit.index": false, "edit.sound": false, "edit.inspector": true,
  "color.gallery": true, "color.luts": false, "color.pool": false, "color.clips": true, "color.nodes": true,
  "deliver.settings": true, "deliver.queue": true,
  "cut.pool": true, "edit.mixer": false,
  "fusion.lib": false, "fusion.viewer2": true, "fusion.nodes": true, "fusion.keys": true, "fusion.inspector": true,
  "fairlight.meters": true, "fairlight.inspector": true, "fairlight.mixer": true,
};

function visibleSibling(s, dir) {
  let e = dir < 0 ? s.previousElementSibling : s.nextElementSibling;
  while (e && (e.classList.contains("hidden") || e.classList.contains("split") || e.id === "lightbox"))
    e = dir < 0 ? e.previousElementSibling : e.nextElementSibling;
  return e;
}

export class Layout {
  constructor({ onChange, onResize } = {}) {
    this.onChange = onChange;
    this.onResize = onResize;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { saved = {}; }
    this.panels = { ...DEFAULT_PANELS, ...(saved.panels || {}) };
    this.sizes = saved.sizes || {};
    this.open = saved.open || {};          // collapsible sections (Inspector)
    this.defaults = new Map();
    for (const e of $$("[data-size]")) this.defaults.set(e, e.style.flexBasis);
    for (const [k, v] of Object.entries(this.sizes)) for (const e of $$(`[data-size="${k}"]`)) e.style.flexBasis = `${v}px`;
    for (const b of $$("[data-toggle]")) b.addEventListener("click", () => this.toggle(b.dataset.toggle));
    for (const s of $$(".split")) this.wireSplit(s);
    this.apply();
  }

  save() {
    localStorage.setItem(KEY, JSON.stringify({ panels: this.panels, sizes: this.sizes, open: this.open }));
  }

  shown(name) { return !!this.panels[name]; }

  toggle(name, on) {
    this.panels[name] = on ?? !this.panels[name];
    this.apply();
    this.save();
    if (this.onChange) this.onChange(name);
  }

  reset() {
    this.panels = { ...DEFAULT_PANELS };
    this.sizes = {};
    for (const [e, v] of this.defaults) e.style.flexBasis = v;
    this.apply();
    this.save();
    if (this.onChange) this.onChange(null);
  }

  apply() {
    for (const [k, v] of Object.entries(this.panels)) {
      for (const p of $$(`[data-panel="${k}"]`)) p.classList.toggle("hidden", !v);
      for (const b of $$(`[data-toggle="${k}"]`)) b.classList.toggle("on", !!v);
    }
    // a column of panels hides when all of its panels are hidden
    for (const c of $$(".panel-col")) c.classList.toggle("hidden", ![...c.children].some((p) => !p.classList.contains("hidden")));
    // a splitter shows only when the panel it sizes and something on its other side are both showing
    for (const s of $$(".split")) {
      const t = this.target(s);
      const other = visibleSibling(s, s.dataset.resize === "next" ? -1 : 1);
      s.classList.toggle("hidden", !t || t.classList.contains("hidden") || !other);
    }
  }

  target(s) {
    return s.dataset.resize === "next" ? s.nextElementSibling : s.previousElementSibling;
  }

  wireSplit(s) {
    s.addEventListener("pointerdown", (e) => {
      const t = this.target(s);
      if (!t || e.button !== 0) return;
      e.preventDefault();
      const horiz = getComputedStyle(s.parentElement).flexDirection.startsWith("row");
      const r0 = t.getBoundingClientRect();
      const start = horiz ? e.clientX : e.clientY;
      const size0 = horiz ? r0.width : r0.height;
      const sign = s.dataset.resize === "next" ? -1 : 1;
      const room = horiz ? s.parentElement.clientWidth : s.parentElement.clientHeight;
      s.setPointerCapture(e.pointerId);
      s.classList.add("drag");
      const mv = (ev) => {
        const d = ((horiz ? ev.clientX : ev.clientY) - start) * sign;
        t.style.flexBasis = `${Math.round(Math.max(60, Math.min(room - 140, size0 + d)))}px`;
        if (this.onResize) this.onResize();
      };
      const up = () => {
        s.removeEventListener("pointermove", mv);
        s.removeEventListener("pointerup", up);
        s.classList.remove("drag");
        if (t.dataset.size) {
          this.sizes[t.dataset.size] = parseFloat(t.style.flexBasis);
          this.save();
        }
        if (this.onResize) this.onResize(true);
      };
      s.addEventListener("pointermove", mv);
      s.addEventListener("pointerup", up);
    });
    s.addEventListener("dblclick", () => {
      const t = this.target(s);
      if (!t || !t.dataset.size) return;
      t.style.flexBasis = this.defaults.get(t) || "";
      delete this.sizes[t.dataset.size];
      this.save();
      if (this.onResize) this.onResize(true);
    });
  }
}
