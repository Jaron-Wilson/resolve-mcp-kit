// Screenshots of every page at 1920 x 1080 (VIEWPORT=1440x900 for another size) for reviewing the layout. Seeds a demo edit (three clips from the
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
const edit = {
  version: 1, editId: "screens", name: "Demo reel", timeline: { width: 1920, height: 1080, fps: 30, fit: "fit" },
  markIn: null, markOut: null, deliver: { preset: "youtube-1080p", engine: "auto", range: "all", fileName: "Demo reel" },
  clips: [
    { id: "c1", media: pattern.id, track: 1, start: 0, in: 0, dur: 240, transform: T,
      grade: { bypass: false, nodes: [node("Balance", { lift: [-0.02, -0.01, 0.02, 0], gain: [1.05, 1.0, 0.95, 1] }),
        node("Contrast", { contrast: 1.15 }), node("Look", { sat: 60, gamma: [0.01, 0, -0.02, 0] })] } },
    { id: "c2", media: sweep.id, track: 1, start: 240, in: 0, dur: 150, transform: T,
      grade: { bypass: false, nodes: [node("01")] } },
    { id: "c3", media: chart.id, track: 2, start: 120, in: 0, dur: 90, transform: { ...T, zoom: 0.4, pan: 520, tilt: 260 },
      grade: { bypass: false, nodes: [node("01")] } },
  ],
};
await fetch(base + "api/edits/screens", { method: "POST", headers: HDR, body: JSON.stringify(edit) });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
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
for (const p of pages) {
  await page.evaluate((p) => { const a = window.webEditor; a.pause(); a.showPage(p); a.seek(p === "color" ? 60 : 150); }, p);
  if (p === "edit") await page.evaluate(() => { const a = window.webEditor; a.selectClip("c1", false); a.zoomFit(); });
  if (p === "deliver") await page.evaluate(async () => { const a = window.webEditor; a.dtl.setZoom(a.dtl.zoomValueFor((a.dtl.body.clientWidth - 40) / a.endFrame())); if (!a.pending.length) await a.addToQueue(); });
  if (p === "color") await page.evaluate(async () => {
    const a = window.webEditor;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1200);
    if (!a.state.gallery.length) { a.seek(30); await wait(800); a.color.grabStill(); a.seek(200); await wait(800); a.color.grabStill(); a.seek(60); await wait(300); }
    a.selectClip("c1", false); a.selectNode(2);
  });
  await page.waitForTimeout(1500);
  await page.evaluate(() => document.querySelector("#toast").classList.add("hidden"));
  const file = path.join(out, `${p}.png`);
  await page.screenshot({ path: file });
  console.log(file);
}
if (logs.length) console.log(logs.join("\n"));
await browser.close();
