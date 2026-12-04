// The Cut page: one viewer with Source Clip, Source Tape and Timeline modes, the Media Pool, the edit buttons
// (Smart Insert, Append, Ripple Overwrite, Close Up, Place on Top, Source Overwrite), transition buttons, Fast Review,
// and two timelines: the whole edit on top and a zoomed one that follows the playhead below. Both edit the same
// edit list as the Edit page.

import { $, $$, el, toast } from "./ui.js";
import { icon } from "./icons.js";
import { Timeline } from "./timeline.js";
import * as E from "./editops.js";

export class CutPage {
  constructor(app) {
    this.app = app;
    this.mode = "timeline";
    this.upper = new Timeline(app, $("#cut-upper"), { mode: "overview" });
    this.lower = new Timeline(app, $("#cut-lower"), { mode: "cut", zoomInput: $("#cut-zoom") });
    this.lower.follow = true;
    this.lower.setZoom(Number($("#cut-zoom").value));
    $("#cut-zoom").addEventListener("input", (e) => this.lower.setZoom(Number(e.target.value)));
    for (const b of $$("[data-cut-mode]")) b.addEventListener("click", () => this.setMode(b.dataset.cutMode));
    for (const b of $$("[data-cut]")) {
      if (b.dataset.icon2) b.prepend(el("i", { html: icon(b.dataset.icon2) }));
      b.addEventListener("click", () => this.act(b.dataset.cut));
    }
    $("#cut-tape").addEventListener("pointerdown", (e) => this.tapeScrub(e));
  }

  timelines() { return [this.upper, this.lower]; }

  render() {
    if (this.app.state.page !== "cut") return;
    this.upper.render();
    this.lower.render();
    this.drawTape();
  }

  setMode(m) {
    this.mode = m;
    $$("[data-cut-mode]").forEach((b) => b.classList.toggle("on", b.dataset.cutMode === m));
    $("#cut-src-slot").classList.toggle("hidden", m === "timeline");
    $("[data-viewer=cut]").classList.toggle("hidden", m !== "timeline");
    $("#cut-tape").classList.toggle("hidden", m !== "tape");
    if (m !== "timeline") {
      const id = this.app.source.mediaId || this.app.state.poolSel || this.tapeItems()[0]?.m.id;
      if (id) this.app.source.load(id);
    }
    this.app.setActiveViewer(m === "timeline" ? "timeline" : "source");
    this.app.layoutViewer();
    this.drawTape();
  }

  // ---- Source Tape: every pool clip one after another, scrubbed as one ----

  tapeItems() {
    const fps = this.app.state.timeline.fps;
    let at = 0;
    return Object.values(this.app.media).filter((m) => m.state === "ready" && m.kind !== "audio").map((m) => {
      const n = m.kind === "still" ? Math.round(5 * fps) : Math.max(1, Math.floor((m.duration || 0) * fps));
      const it = { m, a: at, n };
      at += n;
      return it;
    });
  }

  drawTape() {
    const root = $("#cut-tape");
    if (!root || root.classList.contains("hidden")) return;
    root.innerHTML = "";
    const items = this.tapeItems();
    const total = items.reduce((s, i) => s + i.n, 0) || 1;
    for (const it of items)
      root.append(el("div", { class: `tseg${this.app.source.mediaId === it.m.id ? " on" : ""}`, style: `left:${(it.a / total) * 100}%;width:${(it.n / total) * 100}%`, title: it.m.name },
        el("span", {}, it.m.name)));
    const cur = items.find((i) => i.m.id === this.app.source.mediaId);
    if (cur) {
      const f = cur.a + Math.round(this.app.source.time() * this.app.state.timeline.fps);
      root.append(el("i", { class: "tph", style: `left:${(f / total) * 100}%` }));
    }
  }

  tapeScrub(e) {
    const root = $("#cut-tape");
    const items = this.tapeItems();
    const total = items.reduce((s, i) => s + i.n, 0);
    if (!total) return;
    const at = (ev) => {
      const r = root.getBoundingClientRect();
      const f = E.clamp((ev.clientX - r.left) / r.width, 0, 0.99999) * total;
      const it = items.find((i) => f >= i.a && f < i.a + i.n) || items[items.length - 1];
      if (this.app.source.mediaId !== it.m.id) { this.app.state.poolSel = it.m.id; this.app.source.load(it.m.id); }
      this.app.source.seek((f - it.a) / this.app.state.timeline.fps);
      this.drawTape();
    };
    at(e);
    const up = () => { window.removeEventListener("pointermove", at); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", at);
    window.addEventListener("pointerup", up);
  }

  // ---- the edit buttons ----

  act(name) {
    const app = this.app;
    switch (name) {
      case "smart-insert": app.smartInsert(); break;
      case "append": app.editFromPool("append"); break;
      case "ripple-overwrite": app.rippleOverwrite(); break;
      case "close-up": app.closeUp(); break;
      case "place-top": app.placeOnTop(); break;
      case "source-overwrite": app.sourceOverwrite(); break;
      case "split": app.splitAtPlayhead(); break;
      case "dissolve": case "dip": case "wipe": app.transitionAtNearestEdit(name); break;
      case "title": app.addTitle(app.titleTrack(), Math.round(app.state.playhead)); break;
      case "fast-review": this.fastReview(); break;
      default: break;
    }
  }

  // play through the edit faster, more so for a longer edit
  fastReview() {
    const app = this.app;
    if (app.playing && this.fast) { app.pause(); this.fast = false; return; }
    const secs = app.endFrame() / app.state.timeline.fps;
    const s = Math.max(2, Math.min(16, Math.round(secs / 15)));
    this.fast = true;
    if (this.mode !== "timeline") this.setMode("timeline");
    app.play(s);
    toast(`Fast Review: ${s}x (press again or K to stop)`, 1600);
  }
}
