// Playback audio through Web Audio, laid out like the render's mix (web_editor/fx.py): each clip's <video> element
// -> clip gain and fades -> its track's channel strip (low shelf 100 Hz, peak 1 kHz, high shelf 8 kHz, compressor,
// fader, balance pan) -> master fader -> speakers. Analysers on each strip and the master feed the meters; the master
// also gives an approximate loudness (unweighted RMS in 400 ms blocks, gated at -70; the exact figure is measured on
// the server with ffmpeg's ebur128).

import * as E from "./editops.js";

const COMP = { threshold: -24, ratio: 4, attack: 0.005, release: 0.1, knee: 6 };

export class AudioEngine {
  constructor(app) {
    this.app = app;
    this.ctx = null;
    this.strips = new Map();     // track number -> nodes
    this.sources = new WeakMap(); // media element -> {src, gain, track}
    this.peaks = new Map();      // key -> {l, r, holdL, holdR}
    this.blocks = [];            // loudness blocks (dB) while playing
  }

  ensure() {
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {}); return this.ctx; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const ctx = this.ctx = new AC({ latencyHint: "interactive" });
    this.master = ctx.createGain();
    this.masterMeter = this._meter(this.master);
    this.master.connect(ctx.destination);
    return ctx;
  }

  _meter(node) {
    const ctx = this.ctx;
    const split = ctx.createChannelSplitter(2);
    node.connect(split);
    const L = ctx.createAnalyser(), R = ctx.createAnalyser();
    L.fftSize = R.fftSize = 2048;
    split.connect(L, 0); split.connect(R, 1);
    return { L, R, buf: new Float32Array(2048) };
  }

  strip(n) {
    let s = this.strips.get(n);
    if (s) return s;
    const ctx = this.ctx;
    const input = ctx.createGain();
    const low = ctx.createBiquadFilter(); low.type = "lowshelf"; low.frequency.value = 100;
    const mid = ctx.createBiquadFilter(); mid.type = "peaking"; mid.frequency.value = 1000; mid.Q.value = 0.7;
    const high = ctx.createBiquadFilter(); high.type = "highshelf"; high.frequency.value = 8000;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = COMP.threshold; comp.ratio.value = COMP.ratio; comp.attack.value = COMP.attack;
    comp.release.value = COMP.release; comp.knee.value = COMP.knee;
    const dry = ctx.createGain(), wet = ctx.createGain();
    // Chrome's compressor adds its own makeup gain; ffmpeg's acompressor (makeup 1) does not. A gain after it takes
    // that back out (measured once, below), so playback matches the render
    const unmake = ctx.createGain();
    unmake.gain.value = this.makeup ? 1 / this.makeup : 1;
    this.measureMakeup();
    const fader = ctx.createGain();
    const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    const gl = ctx.createGain(), gr = ctx.createGain();
    input.connect(low); low.connect(mid); mid.connect(high);
    high.connect(dry); high.connect(comp); comp.connect(unmake); unmake.connect(wet);
    dry.connect(fader); wet.connect(fader);
    fader.connect(split);
    split.connect(gl, 0); split.connect(gr, 1);
    gl.connect(merge, 0, 0); gr.connect(merge, 0, 1);
    merge.connect(this.master);
    s = { input, low, mid, high, comp, unmake, dry, wet, fader, gl, gr, out: merge, meter: this._meter(merge) };
    this.strips.set(n, s);
    this.apply();
    return s;
  }

  // the compressor's makeup gain: a quiet tone (far under the threshold, so no gain reduction) through it, offline
  measureMakeup() {
    if (this.makeup || this.measuring || !window.OfflineAudioContext) return;
    this.measuring = true;
    const sr = 48000, n = sr / 2;
    const oc = new OfflineAudioContext(1, n, sr);
    const osc = oc.createOscillator();
    osc.frequency.value = 1000;
    const g = oc.createGain();
    g.gain.value = 0.001;            // -60 dB
    const comp = oc.createDynamicsCompressor();
    comp.threshold.value = COMP.threshold; comp.ratio.value = COMP.ratio; comp.attack.value = COMP.attack;
    comp.release.value = COMP.release; comp.knee.value = COMP.knee;
    osc.connect(g); g.connect(comp); comp.connect(oc.destination);
    osc.start();
    oc.startRendering().then((buf) => {
      const d = buf.getChannelData(0);
      let p = 0;
      for (let i = n / 2; i < n; i++) p = Math.max(p, Math.abs(d[i]));
      this.makeup = p > 0 ? p / 0.001 : 1;
      for (const st of this.strips.values()) st.unmake.gain.value = 1 / this.makeup;
    }).catch(() => { this.makeup = 1; });
  }

  // a media element plays through its track's strip
  attach(elm, track) {
    if (!this.ensure()) return;
    let s = this.sources.get(elm);
    if (!s) {
      try {
        const src = this.ctx.createMediaElementSource(elm);
        const gain = this.ctx.createGain();
        src.connect(gain);
        s = { src, gain, track: null };
        this.sources.set(elm, s);
      } catch (e) {
        return;
      }
    }
    if (s.track !== track) {
      s.gain.disconnect();
      s.gain.connect(this.strip(track).input);
      s.track = track;
    }
  }

  // the mixer settings from the edit (state.tracks A<n> and state.master)
  apply() {
    if (!this.ctx) return;
    const S = this.app.state;
    const t = this.ctx.currentTime;
    for (const [n, s] of this.strips) {
      const ts = this.app.trackState(`A${n}`);
      const eq = ts.eq || {};
      s.low.gain.setTargetAtTime(eq.low || 0, t, 0.01);
      s.mid.gain.setTargetAtTime(eq.mid || 0, t, 0.01);
      s.high.gain.setTargetAtTime(eq.high || 0, t, 0.01);
      s.dry.gain.value = ts.comp ? 0 : 1;
      s.wet.gain.value = ts.comp ? 1 : 0;
      s.fader.gain.setTargetAtTime(E.dbToGain(ts.fader || 0), t, 0.01);
      const [L, R] = E.panGains(ts.pan || 0);
      s.gl.gain.setTargetAtTime(L, t, 0.01);
      s.gr.gain.setTargetAtTime(R, t, 0.01);
    }
    this.master.gain.setTargetAtTime(E.dbToGain((S.master || {}).fader || 0), t, 0.01);
  }

  // clip gain and fades for the clip each element is playing now
  clipGain(elm, clip, frame) {
    const s = this.sources.get(elm);
    if (!s || !clip) return;
    s.gain.gain.setTargetAtTime(E.clipAudioGain(clip, frame - clip.start), this.ctx.currentTime, 0.005);
  }

  _level(m) {
    const read = (a) => {
      a.getFloatTimeDomainData(m.buf);
      let p = 0, sq = 0;
      for (let i = 0; i < m.buf.length; i++) { const v = Math.abs(m.buf[i]); if (v > p) p = v; sq += v * v; }
      return { p, rms: Math.sqrt(sq / m.buf.length) };
    };
    return [read(m.L), read(m.R)];
  }

  // peak levels in dBFS with a falling hold, per track and for the master
  levels() {
    const out = { tracks: {}, master: null };
    if (!this.ctx) return out;
    const k = (key, m) => {
      const [l, r] = this._level(m);
      const prev = this.peaks.get(key) || { l: -90, r: -90 };
      const dl = E.gainToDb(l.p), dr = E.gainToDb(r.p);
      const v = { l: Math.max(dl, prev.l - 1.2), r: Math.max(dr, prev.r - 1.2), ms: l.rms * l.rms + r.rms * r.rms };
      this.peaks.set(key, v);
      return v;
    };
    for (const [n, s] of this.strips) out.tracks[n] = k(`A${n}`, s.meter);
    out.master = k("master", this.masterMeter);
    if (this.app.playing) {
      const now = performance.now();
      if (!this.lastBlock || now - this.lastBlock > 400) {
        this.lastBlock = now;
        const lufs = -0.691 + 10 * Math.log10(Math.max(1e-18, out.master.ms));
        if (lufs > -70) this.blocks.push(lufs);
        out.momentary = lufs;
      }
    }
    return out;
  }

  // gated mean of the 400 ms blocks heard since the last reset (approximate integrated loudness)
  approxIntegrated() {
    if (!this.blocks.length) return null;
    const mean = (xs) => 10 * Math.log10(xs.reduce((a, x) => a + Math.pow(10, x / 10), 0) / xs.length);
    const abs = mean(this.blocks);
    const rel = this.blocks.filter((x) => x > abs - 10);
    return rel.length ? mean(rel) : abs;
  }

  resetLoudness() { this.blocks = []; }
}
