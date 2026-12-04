// Screenshots of every page (and a few states: a group selection with the mixer, a transition in the Inspector, the Cut page's Source Tape) at 1920 x 1080 (VIEWPORT=1440x900 for another size) for reviewing the layout. Seeds a demo edit (three clips from the
// generated test media, a three node grade on the first) through the connector, opens it and captures each page.
// Needs playwright-core installed where this runs from (the working directory) and Chrome or Chromium (CHROME_PATH).
//   node shots.mjs http://127.0.0.1:8972/ ./out
import { createRequire } from "module";
import fs from "fs";
import path from "path";

const require = createRequire(process.cwd() + "/");
const { chromium } = require("playwright-core");
const base = (process.argv[2] || "http://127.0.0.1:8972/").replace(/\/?$/, "/");
const out = process.argv[3] || "shots";
fs.mkdirSync(out, { recursive: true });
const HDR = { "X-Web-Editor": "1", "Content-Type": "application/json" };

const media = (await (await fetch(base + "api/media")).json()).media.filter((m) => m.state === "ready");
if (!media.length) { console.error("no ready media: run `python -m web_editor test-media` first"); process.exit(1); }
const byName = (s) => media.find((m) => m.name.toLowerCase().includes(s)) || media[0];
const chart = byName("chart"), pattern = byName("pattern"), sweep = byName("gradient");
const node = (label, o = {}) => ({ label, enabled: true, lift: [0, 0, 0, 0], gamma: [0, 0, 0, 0], gain: [1, 1, 1, 1],
  offset: [0, 0, 0, 0], contrast: 1, pivot: 0.435, sat: 50, temp: 0, tint: 0,
  curves: { y: [[0, 0], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] }, lut: null, ...o });
const T = { zoom: 1, pan: 0, tilt: 0, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, flipX: false, flipY: false };
const comp = { nodes: [
  { id: "MediaIn1", type: "MediaIn", inputs: {}, params: {}, keys: {}, x: 30, y: 50 },
  { id: "Rectangle1", type: "Rectangle", inputs: {}, params: { x: 0.3, y: 0.5, width: 0.4, height: 0.7, soft: 12, invert: false }, keys: {}, x: 170, y: 150 },
  { id: "ColorCorrector1", type: "ColorCorrector", inputs: { in: "MediaIn1", mask: "Rectangle1" }, params: { gain: 1.05, lift: 0, gamma: 1, saturation: 0.25 }, keys: {}, x: 170, y: 50 },
  { id: "TextPlus1", type: "TextPlus", inputs: {}, params: { text: "FUSION", font: "sans", bold: true, size: 150, color: "#ffd24a", x: 0.5, y: 0.5, opacity: 1 },
    keys: { x: [[0, 0.3], [180, 0.7]], opacity: [[0, 0], [40, 1]] }, x: 310, y: 150 },
  { id: "Merge1", type: "Merge", inputs: { bg: "ColorCorrector1", fg: "TextPlus1" }, params: { blend: 1 }, keys: {}, x: 450, y: 50 },
  { id: "MediaOut1", type: "MediaOut", inputs: { in: "Merge1" }, params: {}, keys: {}, x: 600, y: 50 }] };
const title = { text: "Demo reel", font: "sans", bold: true, size: 110, color: "#ffffff", x: 0.5, y: 0.78, bg: "#101820", bgOpacity: 0.6, fadeIn: 10, fadeOut: 10 };
const edit = {
  version: 2, editId: "screens", name: "Demo reel", timeline: { width: 1920, height: 1080, fps: 30, fit: "fit" },
  markIn: null, markOut: null, deliver: { preset: "youtube-1080p", engine: "auto", range: "all", fileName: "Demo reel" },
  tracks: { A1: { fader: -2, pan: -0.2, eq: { low: 2, mid: 0, high: 3 }, comp: true } }, master: { fader: -1 },
  clips: [
    { id: "c1", media: pattern.id, track: 1, start: 0, in: 0, dur: 240, transform: T, fusion: comp, audio: { gain: -3, fadeIn: 20, fadeOut: 0 },
      grade: { bypass: false, nodes: [node("Balance", { lift: [-0.02, -0.01, 0.02, 0], gain: [1.05, 1.0, 0.95, 1] }),
        node("Contrast", { contrast: 1.15 }), node("Look", { sat: 60, gamma: [0.01, 0, -0.02, 0] })] } },
    { id: "c2", media: sweep.id, track: 1, start: 240, in: 30, dur: 150, transform: T, tIn: { kind: "dissolve", dur: 30, color: "#000000", dir: "left" },
      tOut: { kind: "dip", dur: 20, color: "#000000", dir: "left" }, audio: { gain: 0, fadeIn: 0, fadeOut: 30 },
      grade: { bypass: false, nodes: [node("01")] } },
    { id: "c3", media: chart.id, track: 2, start: 120, in: 0, dur: 90, transform: { ...T, zoom: 0.4, pan: 520, tilt: 260 },
      tIn: { kind: "wipe", dur: 15, color: "#000000", dir: "left" }, grade: { bypass: false, nodes: [node("01")] } },
    { id: "t1", kind: "title", track: 2, start: 250, in: 0, dur: 120, title, transform: T, grade: { bypass: false, nodes: [node("01")] } },
  ],
};
await fetch(base + "api/edits/screens", { method: "POST", headers: HDR, body: JSON.stringify(edit) });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"] });
const [vw, vh] = (process.env.VIEWPORT || "1920x1080").split("x").map(Number);
const page = await browser.newPage({ viewport: { width: vw, height: vh } });
const logs = [];
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") logs.push(`${m.type()}: ${m.text()}`); });
page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
await page.goto(base + "?edit=screens", { waitUntil: "networkidle" });
await page.waitForFunction(() => window.webEditor && window.webEditor.state.clips.length > 0, null, { timeout: 30000 });
const pages = (process.env.PAGES || "media,cut,edit,fusion,color,fairlight,deliver").split(",");
// a source clip with In and Out marks, a still in the gallery, a job waiting in the render queue
await page.evaluate(async ({ src }) => {
  const a = window.webEditor;
  a.state.poolSel = src;
  a.source.load(src);
  await new Promise((r) => setTimeout(r, 800));
  a.source.seek(2); a.source.mark("in"); a.source.seek(6); a.source.mark("out"); a.source.seek(3.5);
  a.state.markers = [{ frame: 90, color: "Blue", name: "Marker 1" }, { frame: 300, color: "Green", name: "Marker 2" }];
  a.clipById("c2").flag = "#d8c23a";
}, { src: sweep.id });
const wait = (ms) => page.waitForTimeout(ms);
const shot = async (name) => {
  await page.evaluate(() => document.querySelector("#toast").classList.add("hidden"));
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
};
for (const p of pages) {
  await page.evaluate((p) => { const a = window.webEditor; a.pause(); a.showPage(p); a.seek({ color: 60, fusion: 120, cut: 255, fairlight: 300 }[p] ?? 150); }, p);
  if (p === "edit") await page.evaluate(() => { const a = window.webEditor; a.selectClip("t1", false); a.seek(300); a.zoomFit(); });
  if (p === "cut") await page.evaluate(() => { const a = window.webEditor; a.setSelection(new Set()); });
  if (p === "fusion") await page.evaluate(() => { const a = window.webEditor; a.selectClip("c1", false); a.fusion.sel = "TextPlus1"; a.seek(120); a.fusion.refresh(); });
  if (p === "fairlight") await page.evaluate(async () => { const a = window.webEditor; a.selectClip("c1", false); await a.fairlight.measure(); a.seek(0); a.play(1); });
  if (p === "deliver") await page.evaluate(async () => { const a = window.webEditor; a.dtl.setZoom(a.dtl.zoomValueFor((a.dtl.body.clientWidth - 40) / a.endFrame())); if (!a.pending.length) await a.addToQueue(); });
  if (p === "color") await page.evaluate(async () => {
    const a = window.webEditor;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1200);
    if (!a.state.gallery.length) { a.seek(30); await wait(800); a.color.grabStill(); a.seek(200); await wait(800); a.color.grabStill(); a.seek(60); await wait(300); }
    a.selectClip("c1", false); a.selectNode(2);
  });
  await wait(p === "fairlight" ? 2500 : 1500);
  await shot(p);
  if (p === "fairlight") await page.evaluate(() => window.webEditor.pause());
}
// the Edit page with a group selected by a rectangle, the mixer open, and a transition in the Inspector
if (pages.includes("edit") && !process.env.NO_EXTRA) {
  await page.evaluate(() => { const a = window.webEditor; a.showPage("edit"); a.seek(250); a.zoomFit(); a.setSelection(new Set(["c3", "t1", "c2"])); a.layout.toggle("edit.mixer", true); });
  await wait(1200);
  await shot("edit-selection-mixer");
  await page.evaluate(() => { const a = window.webEditor; a.layout.toggle("edit.mixer", false); a.selectTransition("c2", "in"); a.seek(240); });
  await wait(1200);
  await shot("edit-transition");
  await page.evaluate(() => { const a = window.webEditor; a.showPage("cut"); a.cut.setMode("tape"); });
  await wait(1500);
  await shot("cut-source-tape");
  await page.evaluate(() => { const a = window.webEditor; a.cut.setMode("timeline"); });
}
if (logs.length) console.log(logs.join("\n"));
await browser.close();
