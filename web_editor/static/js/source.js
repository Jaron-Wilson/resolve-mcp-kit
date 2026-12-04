// The source viewer (left of the timeline viewer on the Edit page, the viewer on the Media page): plays a media pool
// clip as it is (no grade), with its own In and Out that Insert, Overwrite, Replace and Append use, as in Resolve.

import { $, el, timecode } from "./ui.js";
import { icon } from "./icons.js";

export class SourceViewer {
  constructor(app) {
    this.app = app;
    this.root = $("#source-viewer");
    this.video = $("#src-video");
    this.img = $("#src-img");
    this.mediaId = null;
    this.marks = {};               // media id -> { in, out } in seconds
    this.speed = 0;
    this.video.addEventListener("timeupdate", () => this.update());
    this.video.addEventListener("seeked", () => this.update());
    this.video.addEventListener("loadedmetadata", () => this.update());
    this.video.addEventListener("pause", () => { this.speed = 0; this.update(); });
    this.root.addEventListener("pointerdown", () => app.setActiveViewer("source"));
    const scrub = this.root.querySelector(".vscrub");
    scrub.addEventListener("pointerdown", (e) => {
      if (!this.media()) return;
      const at = (ev) => {
        const r = scrub.getBoundingClientRect();
        this.seek(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * this.duration());
      };
      at(e);
      const up = () => { window.removeEventListener("pointermove", at); window.removeEventListener("pointerup", up); };
      window.addEventListener("pointermove", at);
      window.addEventListener("pointerup", up);
    });
    this.buildTransport();
    this.update();
  }

  media() { return this.mediaId ? this.app.media[this.mediaId] : null; }
  fps() { const m = this.media(); return (m && m.fps) || this.app.state.timeline.fps; }
  duration() {
    const m = this.media();
    if (!m) return 0;
    return m.kind === "still" ? 5 : (this.video.duration || m.duration || 0);
  }
  time() { const m = this.media(); return m && m.kind !== "still" ? this.video.currentTime || 0 : (this.stillT || 0); }

  load(id) {
    const m = this.app.media[id];
    if (!m || m.state !== "ready") return;
    this.pause();
    this.mediaId = id;
    this.stillT = 0;
    const still = m.kind === "still";
    this.img.classList.toggle("hidden", !still);
    this.video.classList.toggle("hidden", still);
    if (still) { this.img.src = m.proxy_url; this.video.removeAttribute("src"); this.video.load(); }
    else if (this.video.getAttribute("src") !== m.proxy_url) { this.video.src = m.proxy_url; this.video.currentTime = 0; }
    $("#src-msg").classList.add("hidden");
    this.update();
  }

  buildTransport() {
    const t = this.root.querySelector("[data-src-transport]");
    t.innerHTML = "";
    const b = (ic, title, fn, cls = "") => el("button", { title, class: cls, html: icon(ic), onclick: fn });
    const jog = el("div", { class: "jog", title: "Jog: drag to move frame by frame" });
    this.wireJog(jog, (n) => this.step(n));
    t.append(
      el("span", { class: "tgrp" }, jog),
      el("span", { class: "tgrp mid" },
        b("first", "Go to start (Home)", () => this.seek(0)),
        b("prevf", "Previous frame (Left)", () => this.step(-1)),
        b("rev", "Play reverse (J)", () => this.shuttle(-1)),
        b("stop", "Stop (K)", () => this.pause()),
        b("play", "Play / Stop (Space)", () => this.toggle(), "pp"),
        b("nextf", "Next frame (Right)", () => this.step(1)),
        b("last", "Go to end (End)", () => this.seek(this.duration())),
        el("span", { class: "speed" }, "")),
      el("span", { class: "tgrp" },
        b("markin", "Mark In (I)", () => this.mark("in")),
        b("markout", "Mark Out (O)", () => this.mark("out"))),
    );
  }

  wireJog(jog, step) {
    let x0 = null;
    jog.addEventListener("pointerdown", (e) => { x0 = e.clientX; jog.setPointerCapture(e.pointerId); });
    jog.addEventListener("pointermove", (e) => {
      if (x0 == null) return;
      const n = Math.trunc((e.clientX - x0) / 6);
      if (n) { step(n); x0 += n * 6; jog.style.backgroundPosition = `${e.clientX}px 0`; }
    });
    jog.addEventListener("pointerup", () => { x0 = null; });
  }

  seek(t) {
    const m = this.media();
    if (!m) return;
    t = Math.max(0, Math.min(this.duration(), t));
    if (m.kind === "still") this.stillT = t; else this.video.currentTime = Math.min(t, Math.max(0, this.duration() - 0.001));
    this.update();
  }

  step(n) { this.pause(); this.seek(this.time() + n / this.fps()); }

  toggle() { if (this.video.paused) this.play(1); else this.pause(); }

  play(speed) {
    const m = this.media();
    if (!m || m.kind === "still") return;
    this.speed = speed;
    if (speed < 0) {
      // the browser cannot play backwards: step back on a timer
      this.video.pause();
      clearInterval(this.revT);
      this.revT = setInterval(() => {
        if (this.video.currentTime <= 0) { this.pause(); return; }
        this.video.currentTime = Math.max(0, this.video.currentTime + speed / 10);
      }, 100);
    } else {
      clearInterval(this.revT);
      this.video.playbackRate = speed;
      this.video.muted = speed !== 1;
      this.video.play().catch(() => {});
    }
    this.update();
  }

  pause() {
    clearInterval(this.revT);
    this.speed = 0;
    if (!this.video.paused) this.video.pause();
    this.video.muted = true;
    this.update();
  }

  shuttle(dir) {
    let s = this.speed;
    if (dir > 0) s = s <= 0 ? 1 : Math.min(16, s * 2);
    else s = s >= 0 ? -1 : Math.max(-16, s * 2);
    this.play(s);
  }

  mark(which) {
    if (!this.mediaId) return;
    const mk = this.marks[this.mediaId] || (this.marks[this.mediaId] = {});
    mk[which] = this.time();
    if (mk.in != null && mk.out != null && mk.out <= mk.in) { if (which === "in") mk.out = null; else mk.in = null; }
    this.update();
  }

  clearMarks() { if (this.mediaId) delete this.marks[this.mediaId]; this.update(); }

  // the range to edit into the timeline for this media, in seconds: [in, out]
  range(id) {
    const mk = this.marks[id];
    const m = this.app.media[id];
    if (!mk || !m) return null;
    const dur = m.kind === "still" ? 5 : (m.duration || 0);
    const a = mk.in ?? 0, b = mk.out ?? dur;
    return b > a ? [a, b] : null;
  }

  update() {
    const m = this.media();
    const fps = this.fps();
    const tc = (s) => timecode(Math.round(s * fps), fps, 0);
    $("#src-name").textContent = m ? m.name : "Source";
    $("#src-tc").textContent = tc(this.time());
    const mk = m && this.marks[m.id];
    const d = this.duration();
    $("#src-dur").textContent = m ? tc(mk && (mk.in != null || mk.out != null) ? (mk.out ?? d) - (mk.in ?? 0) : d) : "";
    const ph = this.root.querySelector(".vph");
    const band = this.root.querySelector(".vin");
    ph.style.left = d ? `${(this.time() / d) * 100}%` : "0";
    if (mk && (mk.in != null || mk.out != null) && d) {
      band.style.display = "block";
      band.style.left = `${((mk.in ?? 0) / d) * 100}%`;
      band.style.width = `${(((mk.out ?? d) - (mk.in ?? 0)) / d) * 100}%`;
    } else band.style.display = "none";
    const pp = this.root.querySelector(".pp");
    if (pp) pp.innerHTML = icon(!this.video.paused || this.speed < 0 ? "pause" : "play");
    const sp = this.root.querySelector(".speed");
    if (sp) sp.textContent = this.speed && this.speed !== 1 ? `${this.speed}x` : "";
  }
}
