// Edit list operations with no DOM: selections, group moves, ripple deletes, transitions, keyframes and the clip
// audio envelope. The pages call these; tests/test_web_editor.py runs them through node. The transition plan is the
// same as web_editor/fx.py's plan(), so the viewer shows what renders.

export const TRANSITIONS = { dissolve: "Cross Dissolve", dip: "Dip to Color", wipe: "Wipe" };
export const MAX_TRACKS = 8;

export const dbToGain = (d) => Math.pow(10, d / 20);
export const gainToDb = (g) => (g > 1e-9 ? 20 * Math.log10(g) : -Infinity);
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export const isTitle = (c) => c && c.kind === "title";

// source frames a clip's media has (Infinity for stills and titles)
export function mediaFrames(c, media, fps) {
  if (isTitle(c)) return Infinity;
  const m = media && media[c.media];
  if (!m || m.kind === "still") return Infinity;
  return Math.floor((m.duration || 0) * fps + 1e-6);
}

// ---- selection ----

// clips touched by a rectangle over frames [f0, f1) and the given rows; rows: [{kind: "video"|"audio", n}]
export function hitClips(clips, f0, f1, rows, hasAudio = () => true) {
  const a = Math.min(f0, f1), b = Math.max(f0, f1);
  const ids = new Set();
  for (const c of clips) {
    if (c.start + c.dur <= a || c.start >= b) continue;
    if (rows.some((r) => r.n === c.track && (r.kind === "video" || (!isTitle(c) && hasAudio(c))))) ids.add(c.id);
  }
  return ids;
}

// ---- moving a group ----

// the frame and track offsets a group can take: nothing before frame 0, tracks 1 to MAX_TRACKS, no clip onto a
// locked track. Clips on locked tracks are not part of a move (moving() leaves them out).
export function moving(clips, ids, locked = () => false) {
  return clips.filter((c) => ids.has(c.id) && !locked(c.track));
}

export function clampMove(group, dF, dT, locked = () => false) {
  if (!group.length) return { dF: 0, dT: 0 };
  const minStart = Math.min(...group.map((c) => c.start));
  dF = Math.max(dF, -minStart);
  const lo = Math.min(...group.map((c) => c.track)), hi = Math.max(...group.map((c) => c.track));
  dT = clamp(dT, 1 - lo, MAX_TRACKS - hi);
  if (dT && group.some((c) => locked(c.track + dT))) dT = 0;
  return { dF, dT };
}

// snapping for a group: the edge of any moved clip that lands nearest a snap point pulls the whole group
export function snapGroup(origs, dF, points, tol) {
  let best = dF, bd = tol + 1e-9;
  for (const o of origs) {
    for (const e of [o.start, o.start + o.dur]) {
      for (const p of points) {
        const d = p - (e + dF);
        if (Math.abs(d) < bd) { bd = Math.abs(d); best = dF + d; }
      }
    }
  }
  return best;
}

// remove what lies under [start, end) on a track (overwrite), splitting clips that straddle it; keep: ids left alone
export function clearRange(clips, track, start, end, keep, cloneClip) {
  const out = [];
  for (const c of clips) {
    if (keep.has(c.id) || c.track !== track || c.start + c.dur <= start || c.start >= end) { out.push(c); continue; }
    if (c.start < start) out.push({ ...c, dur: start - c.start, tOut: undefined });
    if (c.start + c.dur > end) {
      const k = end - c.start;
      out.push({ ...cloneClip(c), start: end, in: (c.in || 0) + k, dur: c.start + c.dur - end, tIn: undefined });
    }
  }
  return out.map((c) => { if (c.tOut === undefined) delete c.tOut; if (c.tIn === undefined) delete c.tIn; return c; });
}

// after a move: the moved clips overwrite what is under them on their tracks
export function overwriteUnder(clips, ids, cloneClip) {
  let out = clips;
  for (const c of clips.filter((x) => ids.has(x.id))) out = clearRange(out, c.track, c.start, c.start + c.dur, ids, cloneClip);
  return out;
}

// apply offsets to a group from its original positions (origs: id -> {start, track})
export function applyMove(clips, origs, dF, dT) {
  for (const c of clips) {
    const o = origs.get(c.id);
    if (!o) continue;
    c.start = o.start + dF;
    c.track = o.track + dT;
  }
}

// the whole move in one step (nudge, tests): returns the new clip list
export function moveGroup(clips, ids, dF, dT, { locked = () => false, cloneClip = (c) => ({ ...c }) } = {}) {
  const group = moving(clips, ids, locked);
  const m = clampMove(group, dF, dT, locked);
  const origs = new Map(group.map((c) => [c.id, { start: c.start, track: c.track }]));
  applyMove(clips, origs, m.dF, m.dT);
  return { clips: overwriteUnder(clips, new Set(group.map((c) => c.id)), cloneClip), ...m };
}

// ---- deleting ----

// delete the selected clips; a ripple delete closes the gaps they leave, once for time covered on several tracks
export function deleteGroup(clips, ids, ripple, locked = () => false) {
  const gone = clips.filter((c) => ids.has(c.id) && !locked(c.track));
  const goneIds = new Set(gone.map((c) => c.id));
  const left = clips.filter((c) => !goneIds.has(c.id));
  if (!ripple || !gone.length) return left;
  const iv = gone.map((c) => [c.start, c.start + c.dur]).sort((a, b) => a[0] - b[0]);
  const union = [];
  for (const [a, b] of iv) {
    if (union.length && a <= union[union.length - 1][1]) union[union.length - 1][1] = Math.max(union[union.length - 1][1], b);
    else union.push([a, b]);
  }
  for (const c of left) {
    if (locked(c.track)) continue;
    let shift = 0;
    for (const [a, b] of union) if (b <= c.start) shift += b - a;
    c.start -= shift;
  }
  return left;
}

// ---- transitions (the same plan as fx.plan) ----

export function planLayers(clips, fps, media) {
  const ext = new Map(clips.map((c) => [c.id, [0, 0]]));
  const fx = new Map(clips.map((c) => [c.id, { fades: [], wipes: [] }]));
  const dips = [], notes = [], items = [];
  const tracks = new Map();
  for (const c of clips) { if (!tracks.has(c.track)) tracks.set(c.track, []); tracks.get(c.track).push(c); }
  for (const row of tracks.values()) {
    row.sort((a, b) => a.start - b.start);
    const ends = new Map();
    for (const c of row) if (!ends.has(c.start + c.dur)) ends.set(c.start + c.dur, c);
    const starts = new Set(row.map((c) => c.start));
    for (const B of row) {
      const t = B.tIn;
      if (!t) continue;
      const d = Math.max(1, Math.round(t.dur));
      let A = ends.get(B.start);
      if (A === B) A = null;
      const c0 = B.start;
      if (!A) {
        const w = Math.min(d, B.dur);
        items.push({ owner: B.id, side: "in", track: B.track, a: c0, b: c0 + w });
        if (t.kind === "dip") dips.push({ track: B.track, start: c0, dur: w, color: t.color || "#000000", fades: [["out", c0, w]], owner: B.id });
        else if (t.kind === "wipe") fx.get(B.id).wipes.push([c0, w, t.dir || "left", false]);
        else fx.get(B.id).fades.push(["in", c0, w]);
        continue;
      }
      if (t.kind === "dip") {
        const h1 = Math.min(Math.floor(d / 2), A.dur), h2 = Math.min(d - Math.floor(d / 2), B.dur);
        items.push({ owner: B.id, side: "in", track: B.track, a: c0 - h1, b: c0 + h2 });
        if (h1 + h2 > 0) dips.push({ track: B.track, start: c0 - h1, dur: h1 + h2, color: t.color || "#000000",
          fades: [...(h1 ? [["in", c0 - h1, h1]] : []), ...(h2 ? [["out", c0, h2]] : [])], owner: B.id });
        continue;
      }
      const mB = isTitle(B) || (media[B.media] || {}).kind === "still";
      let headB = mB ? Infinity : B.in;
      let tailA = mediaFrames(A, media, fps) - (A.in + A.dur);
      headB = Math.min(headB, A.dur > 1 ? A.dur - ext.get(A.id)[0] - 1 : 0);
      tailA = Math.max(0, Math.min(tailA, B.dur - 1));
      let p = Math.min(headB, Math.floor((d + 1) / 2));
      const q0 = Math.min(tailA, d - p);
      if (p + q0 < d) p = Math.min(headB, d - q0);
      p = Math.max(0, Math.round(p));
      const q = Math.max(0, Math.round(q0));
      items.push({ owner: B.id, side: "in", track: B.track, a: c0 - p, b: c0 + q });
      if (p + q < 1) { notes.push(`no handles at ${c0}`); continue; }
      ext.get(B.id)[0] += p;
      ext.get(A.id)[1] = Math.max(ext.get(A.id)[1], q);
      if (t.kind === "wipe") fx.get(B.id).wipes.push([c0 - p, p + q, t.dir || "left", false]);
      else fx.get(B.id).fades.push(["in", c0 - p, p + q]);
    }
    for (const A of row) {
      const t = A.tOut;
      const e = A.start + A.dur;
      if (!t || starts.has(e)) continue;
      const w = Math.min(Math.max(1, Math.round(t.dur)), A.dur);
      items.push({ owner: A.id, side: "out", track: A.track, a: e - w, b: e });
      if (t.kind === "dip") dips.push({ track: A.track, start: e - w, dur: w, color: t.color || "#000000", fades: [["in", e - w, w]], owner: A.id });
      else if (t.kind === "wipe") fx.get(A.id).wipes.push([e - w, w, t.dir || "left", true]);
      else fx.get(A.id).fades.push(["out", e - w, w]);
    }
  }
  const layers = [];
  for (const c of clips) {
    const [p, q] = ext.get(c.id);
    const fades = [...fx.get(c.id).fades];
    if (isTitle(c) && c.title) {
      if (c.title.fadeIn) fades.push(["in", c.start, Math.min(c.dur, c.title.fadeIn)]);
      if (c.title.fadeOut) { const n = Math.min(c.dur, c.title.fadeOut); fades.push(["out", c.start + c.dur - n, n]); }
    }
    layers.push({ kind: "clip", clip: c, track: c.track, start: c.start - p, in: c.in - p, dur: c.dur + p + q, fades, wipes: fx.get(c.id).wipes, head: p, tail: q });
  }
  for (const d of dips) layers.push({ kind: "dip", clip: null, in: 0, wipes: [], head: 0, ...d });
  layers.sort((a, b) => a.track - b.track || (a.kind === "dip") - (b.kind === "dip") || a.start - b.start);
  return { layers, notes, items };
}

// the alpha a layer has at a frame from its fades (the product, as the chained ffmpeg fade filters give)
export function fadeAlpha(fades, f) {
  let a = 1;
  for (const [kind, st, d] of fades) {
    const x = d > 0 ? clamp((f - st) / d, 0, 1) : 1;
    a *= kind === "in" ? x : 1 - x;
  }
  return a;
}

// the wipe at a frame: {p (0..1 revealed), dir} or null
export function wipeAt(wipes, f) {
  for (const [st, d, dir, rev] of wipes) {
    if (f < st || f > st + d) continue;
    const p = clamp((f - st) / d, 0, 1);
    return { p: rev ? 1 - p : p, dir };
  }
  return null;
}

// ---- keyframes ----

export function kfAt(keys, def, frame) {
  if (!keys || !keys.length) return def;
  const ks = [...keys].sort((a, b) => a[0] - b[0]);
  if (frame <= ks[0][0]) return ks[0][1];
  for (let i = 0; i + 1 < ks.length; i++) {
    const [f0, v0] = ks[i], [f1, v1] = ks[i + 1];
    if (frame < f1) return f1 > f0 ? v0 + ((v1 - v0) * (frame - f0)) / (f1 - f0) : v0;
  }
  return ks[ks.length - 1][1];
}

export function setKey(keys, frame, value) {
  const out = (keys || []).filter((k) => k[0] !== frame);
  out.push([frame, value]);
  return out.sort((a, b) => a[0] - b[0]);
}

// ---- clip audio ----

// the clip's gain at a frame of the clip (0 = its first frame): gain in dB and linear fade in and out
export function clipAudioGain(c, local) {
  const a = c.audio || {};
  let g = dbToGain(a.gain || 0);
  if (a.fadeIn) g *= clamp(local / a.fadeIn, 0, 1);
  if (a.fadeOut) g *= clamp((c.dur - local) / a.fadeOut, 0, 1);
  return g;
}

// balance pan, as fx.pan_gains
export function panGains(p) {
  p = clamp(p || 0, -1, 1);
  return [Math.min(1, 1 - p), Math.min(1, 1 + p)];
}

export function audibleTracks(tracks, ns) {
  const solo = Object.entries(tracks || {}).some(([k, v]) => k[0] === "A" && v && v.solo);
  return ns.filter((n) => { const s = (tracks || {})[`A${n}`] || {}; return !(s.mute || (solo && !s.solo)); });
}

// ---- Cut page edits ----

// the edit point nearest the frame (Smart Insert)
export function nearestEdit(clips, frame) {
  const pts = [0, ...clips.flatMap((c) => [c.start, c.start + c.dur])];
  return pts.reduce((a, b) => (Math.abs(b - frame) < Math.abs(a - frame) ? b : a), 0);
}

// the lowest track above `above` that is empty over [start, end)
export function freeTrackAbove(clips, above, start, end) {
  for (let t = above + 1; t <= MAX_TRACKS; t++)
    if (!clips.some((c) => c.track === t && c.start < end && c.start + c.dur > start)) return t;
  return null;
}
