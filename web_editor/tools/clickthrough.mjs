// A click-through of this pass's features in headless Chrome, driving the editor the way a person does (mouse drags,
// keys, buttons, Inspector fields), then two renders through the Deliver page and checks of the files with ffmpeg:
//   marquee select -> group move -> undo -> nudge, Ctrl+T cross dissolve, a Text title from the Cut page, a Fusion
//   Text+ node, a fader change on the Fairlight mixer.
// Checks: the dissolve frame is the blend of both clips, title pixels and Fusion text pixels are in the frame, and the
// A1 fader at -12 dB lowers the render's audio by 12 dB.
// Needs the connector running with the generated test media, ffmpeg/ffprobe on PATH and playwright-core where this
// runs from.   node clickthrough.mjs http://127.0.0.1:8972/ ./out
import { createRequire } from "module";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const require = createRequire(process.cwd() + "/");
const { chromium } = require("playwright-core");
const base = (process.argv[2] || "http://127.0.0.1:8972/").replace(/\/?$/, "/");
const out = process.argv[3] || "clickthrough";
fs.mkdirSync(out, { recursive: true });
const HDR = { "X-Web-Editor": "1", "Content-Type": "application/json" };
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`); };

const media = (await (await fetch(base + "api/media")).json()).media.filter((m) => m.state === "ready");
const byName = (s) => media.find((m) => m.name.toLowerCase().includes(s));
const pattern = byName("pattern"), sweep = byName("gradient"), chart = byName("chart");
if (!pattern || !sweep || !chart) { console.error("run `python -m web_editor test-media` first"); process.exit(1); }
const T = { zoom: 1, pan: 0, tilt: 0, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, flipX: false, flipY: false };
const g = { bypass: false, nodes: [{ label: "", enabled: true, lift: [0, 0, 0, 0], gamma: [0, 0, 0, 0], gain: [1, 1, 1, 1], offset: [0, 0, 0, 0], contrast: 1,
  pivot: 0.435, sat: 50, temp: 0, tint: 0, curves: { y: [[0, 0], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] }, lut: null }] };
const editId = `ct${Date.now().toString(36)}`;
// clips with handles on both sides of the cut at frame 120, so the dissolve centers on it
const edit = { version: 2, editId, name: "Click through", timeline: { width: 1920, height: 1080, fps: 30, fit: "fit" },
  deliver: { preset: "youtube-1080p", engine: "ffmpeg", range: "all", fileName: "Click through" }, markers: [], gallery: [], tracks: {},
  clips: [
    { id: "a", media: pattern.id, track: 1, start: 0, in: 30, dur: 120, transform: T, grade: g },
    { id: "b", media: sweep.id, track: 1, start: 120, in: 30, dur: 90, transform: T, grade: g },
    { id: "c", media: chart.id, track: 2, start: 150, in: 0, dur: 45, transform: { ...T, zoom: 0.3, pan: -600, tilt: 300 }, grade: g }] };
await fetch(base + `api/edits/${editId}`, { method: "POST", headers: HDR, body: JSON.stringify(edit) });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const logs = [];
page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") logs.push(`console: ${m.text()}`); });
await page.goto(base + `?edit=${editId}`, { waitUntil: "networkidle" });
await page.waitForFunction((id) => window.webEditor && window.webEditor.state.editId === id && window.webEditor.state.clips.length === 3, editId);
const S = (f) => page.evaluate(f);
const wait = (ms) => page.waitForTimeout(ms);
await page.click("#pagebar [data-page=edit]");
await page.click("[data-act=zoom-fit]");
await wait(400);

// timeline geometry: the screen x of a frame, the y of a track row
const geo = async (sel = "#timeline") => page.evaluate((sel) => {
  const a = window.webEditor;
  const tl = sel === "#timeline" ? a.tl : a.cut.lower;
  const r = tl.body.getBoundingClientRect();
  const rows = Object.fromEntries(tl.tracks().map((t) => [`${t.kind === "video" ? "V" : "A"}${t.n}`, r.top + t.y + t.h / 2 - tl.body.scrollTop]));
  return { left: r.left - tl.body.scrollLeft, ppf: tl.ppf, rows, ruler: r.top + 12 };
}, sel);
const X = (G, f) => G.left + f * G.ppf;
let G = await geo();

// 1. marquee: from empty V2 space before the chart down to A1 past the end
await page.mouse.move(X(G, 20), G.rows.V2 - 10);
await page.mouse.down();
await page.mouse.move(X(G, 120), G.rows.V1, { steps: 4 });
await page.mouse.move(X(G, 230), G.rows.A1, { steps: 6 });
await page.mouse.up();
const sel = await S(() => [...window.webEditor.sel].sort());
check("marquee selects every clip it touches", JSON.stringify(sel) === JSON.stringify(["a", "b", "c"]), sel.join(","));

// 2. group move: drag clip b by 30 frames; all three move, keeping their offsets
const starts = () => S(() => Object.fromEntries(window.webEditor.state.clips.map((c) => [c.id, [c.start, c.track]])));
const before = await starts();
await page.mouse.move(X(G, 165), G.rows.V1);
await page.mouse.down();
await page.mouse.move(X(G, 180), G.rows.V1, { steps: 3 });
await page.mouse.move(X(G, 195), G.rows.V1, { steps: 3 });
await page.mouse.up();
const after = await starts();
const d = after.a[0] - before.a[0];
check("group move keeps relative offsets", d > 0 && after.b[0] - before.b[0] === d && after.c[0] - before.c[0] === d && after.c[1] === 2, `moved ${d} frames`);

// 3. undo puts the whole move back in one step
await page.keyboard.press("Control+z");
await wait(300);
const undone = await starts();
check("one undo reverts the group move", JSON.stringify(undone) === JSON.stringify(before));

// 4. nudge: . moves the selection a frame, Shift+, five back, . four more: back where it was
await S(() => window.webEditor.setSelection(new Set(["c"])));
await page.keyboard.press("Period");
let n = await starts();
const okA = n.c[0] === before.c[0] + 1;
await page.keyboard.press("Shift+Comma");
n = await starts();
const okB = n.c[0] === before.c[0] - 4;
for (let i = 0; i < 4; i++) await page.keyboard.press("Period");
n = await starts();
check("nudge with , and . (Shift for 5)", okA && okB && n.c[0] === before.c[0]);

// 5. a cross dissolve on the cut at 120: click the ruler there, Ctrl+T
G = await geo();
await page.mouse.click(X(G, 121), G.ruler);
await page.keyboard.press("Control+t");
const tIn = await S(() => window.webEditor.clipById("b").tIn);
check("Ctrl+T puts a cross dissolve on the nearest edit", tIn && tIn.kind === "dissolve" && tIn.dur === 30, JSON.stringify(tIn));

// 6. a Text title from the Cut page, edited in the Edit page Inspector
await page.click("#pagebar [data-page=cut]");
await wait(300);
await S(() => window.webEditor.seek(30));
await page.click(".cut-tools [data-cut=title]");
await page.click("#pagebar [data-page=edit]");
await wait(300);
await page.click("#insp-tabs [data-itab=video]");
const ta = page.locator("#inspector textarea");
await ta.fill("CLICK TITLE");
await ta.press("Tab");
await page.locator("#inspector input[type=color]").first().fill("#ff0000");
const ys = page.locator("#inspector .isec .xy .scrub").nth(1);
await ys.dblclick();
await page.keyboard.type("0.8");
await page.keyboard.press("Enter");
const title = await S(() => { const c = window.webEditor.state.clips.find((x) => x.kind === "title"); return c && { ...c.title, start: c.start, dur: c.dur, track: c.track }; });
check("Text title added and edited from the Inspector", title && title.text === "CLICK TITLE" && title.color === "#ff0000" && Math.abs(title.y - 0.8) < 1e-6,
  title ? `V${title.track} at ${title.start}, ${title.dur} frames` : "none");

// 7. a Fusion Text+ node on clip a
await page.mouse.click(X(G, 10), G.ruler);
await page.mouse.click(X(G, 60), G.rows.V1);
await page.click("#pagebar [data-page=fusion]");
await wait(400);
await page.click("[data-fu-add=TextPlus]");
const fta = page.locator("#fu-inspector textarea");
await fta.fill("FUSION TEST");
await fta.press("Tab");
const comp = await S(() => { const c = window.webEditor.clipById("a"); return c.fusion && c.fusion.nodes.map((x) => `${x.id}:${x.type}:${JSON.stringify(x.inputs)}`); });
check("Fusion Text+ node merged over clip a", comp && comp.some((s) => s.startsWith("TextPlus1")) && comp.some((s) => s.includes('"fg":"TextPlus1"')), (comp || []).join(" "));
await page.screenshot({ path: path.join(out, "fusion.png") });

// render through Deliver: engine ffmpeg, Render All, wait, download
async function render(label) {
  await page.click("#pagebar [data-page=deliver]");
  await wait(300);
  await page.selectOption("#render-settings select:not([disabled])", "ffmpeg");
  const prev = (await (await fetch(base + "api/jobs")).json()).jobs.map((j) => j.id);
  await page.click("[data-act=render-all]");
  let job = null;
  for (let i = 0; i < 300 && !(job && ["done", "failed"].includes(job.state)); i++) {
    await wait(1000);
    job = (await (await fetch(base + "api/jobs")).json()).jobs.find((j) => !prev.includes(j.id)) || null;
  }
  if (!job || job.state !== "done") throw new Error(`${label}: ${job ? job.state + " " + job.message : "no job"}`);
  const file = path.join(out, `${label}.mp4`);
  fs.writeFileSync(file, Buffer.from(await (await fetch(base + job.download_url)).arrayBuffer()));
  return file;
}
const r1 = await render("render-fader-0");

// 8. the A1 fader to -12 dB on the Fairlight mixer, then render again
await page.click("#pagebar [data-page=fairlight]");
await wait(500);
await page.evaluate(() => {
  const f = document.querySelector("#app [data-page=fairlight] input[data-fader=A1]");
  f.value = "-12";
  f.dispatchEvent(new Event("input", { bubbles: true }));
  f.dispatchEvent(new Event("change", { bubbles: true }));
});
const fader = await S(() => window.webEditor.trackState("A1").fader);
check("Fairlight fader sets A1 to -12 dB", fader === -12);
await page.screenshot({ path: path.join(out, "fairlight.png") });
const r2 = await render("render-fader-12");
// 9. rubber band in the Media Pool: two clips, dragged onto the timeline together
await page.click("#pagebar [data-page=edit]");
await wait(400);
const pool = "[data-pool-panel=edit] [data-pool]";
const boxes = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} [data-mid]`)].map((e) => { const r = e.getBoundingClientRect(); return { id: e.dataset.mid, l: r.left, t: r.top, r: r.right, b: r.bottom }; }), pool);
const [i1, i2] = boxes;
await page.mouse.move(i2.r - 4, i2.b + 4);
await page.mouse.down();
await page.mouse.move((i1.l + i2.r) / 2, i1.t + 30, { steps: 4 });
await page.mouse.move(i1.l + 6, i1.t + 6, { steps: 4 });
await page.mouse.up();
const pset = await S(() => [...window.webEditor.poolSet].sort());
check("rubber band in the Media Pool selects two clips", JSON.stringify(pset) === JSON.stringify([i1.id, i2.id].sort()), pset.join(","));
const nBefore = await S(() => window.webEditor.state.clips.length);
const endF = await S(() => window.webEditor.endFrame());
G = await geo();
const tb = await page.locator("#timeline .tl-body").boundingBox();
await page.dragAndDrop(`${pool} [data-mid="${i1.id}"]`, "#timeline .tl-body", { targetPosition: { x: Math.min(tb.width - 20, X(G, endF + 5) - tb.x), y: G.rows.V1 - tb.y } });
await wait(500);
const added = await S(() => window.webEditor.state.clips.slice(-2).map((c) => [c.media, c.start, c.dur, c.track]));
const nAfter = await S(() => window.webEditor.state.clips.length);
check("several pool clips drop onto the timeline one after another", nAfter === nBefore + 2 && added[1][1] === added[0][1] + added[0][2] && added[0][3] === 1,
  JSON.stringify(added));
await page.keyboard.press("Control+z");
await wait(300);
check("one undo removes both dropped clips", (await S(() => window.webEditor.state.clips.length)) === nBefore);
await S(() => window.webEditor.seek(120));
await wait(800);
await page.screenshot({ path: path.join(out, "edit.png") });
await browser.close();

// ---- checks on the files ----
const W = 1920, H = 1080;
const frame = (file, t) => execFileSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(4), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
const src = (m, t) => execFileSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(4), "-i", m, "-frames:v", "1", "-vf", `scale=${W}:${H}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
const mediaPath = (m) => execFileSync("python3", ["-c", `import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]]["path"])`, path.join(process.env.WEB_EDITOR_DATA || path.join(process.env.HOME, "web-editor-data"), "media.json"), m.id]).toString().trim();
const region = (buf, x0, y0, x1, y1, fn) => { let n = 0; for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const i = (y * W + x) * 3; if (fn(buf[i], buf[i + 1], buf[i + 2])) n++; } return n; };
const mad = (a, b, x0, y0, x1, y1) => { let s = 0, n = 0; for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) { const i = (y * W + x) * 3; for (let k = 0; k < 3; k++) s += Math.abs(a[i + k] - b[i + k]); n += 3; } return s / n; };
const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", r2]).toString());
check("render has video and audio", probe.streams.some((s) => s.codec_type === "video" && s.width === 1920) && probe.streams.some((s) => s.codec_type === "audio"), `${(+probe.format.duration).toFixed(2)} s`);

// the dissolve: at the cut (frame 120) the picture is half clip a (source frame 30 + 120) and half clip b (30 + 0)
const fps = 30;
const mid = frame(r2, 120.2 / fps);
let A, B;
try {
  A = src(mediaPath(pattern), (30 + 120 + 0.2) / fps);
  B = src(mediaPath(sweep), (30 + 0.2) / fps);
  const blend = Buffer.from(A.map((v, i) => Math.round((v + B[i]) / 2)));
  const box = [200, 120, 1700, 700];
  const eBlend = mad(mid, blend, ...box), eA = mad(mid, A, ...box), eB = mad(mid, B, ...box);
  check("dissolve frame is the blend of both clips", eBlend < eA / 2 && eBlend < eB / 2, `error vs blend ${eBlend.toFixed(1)}, vs a ${eA.toFixed(1)}, vs b ${eB.toFixed(1)}`);
} catch (e) { check("dissolve frame is the blend of both clips", false, String(e.message || e)); }

// the title: red pixels around (0.5, 0.8) while it shows; none before it starts
const tf = frame(r2, (title.start + 40) / fps);
const red = region(tf, 560, 780, 1360, 950, (r, g2, b) => r > 190 && g2 < 70 && b < 70);
const red0 = region(frame(r2, 0.5 / fps), 560, 780, 1360, 950, (r, g2, b) => r > 190 && g2 < 70 && b < 70);
check("title pixels are in the render", red > 300 && red0 < red / 10, `${red} red samples with the title, ${red0} before it`);

// the Fusion Text+: white text in the middle of clip a (the pattern has no white there)
const ff = frame(r2, 20 / fps);
const white = region(ff, 560, 440, 1360, 640, (r, g2, b) => r > 225 && g2 > 225 && b > 225);
check("Fusion Text+ pixels are in the render", white > 300, `${white} white samples`);

// the fader: mean volume of the two renders differs by 12 dB (A1 is the only track with audio)
const mean = (f) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-i", f, "-af", "volumedetect", "-vn", "-f", "null", "-"], { encoding: "utf8" });
  const m = /mean_volume: (-?[\d.]+) dB/.exec(r.stderr);
  return m ? Number(m[1]) : null;
};
const m1 = mean(r1), m2 = mean(r2);
check("A1 fader at -12 dB lowers the audio by 12 dB", m1 != null && m2 != null && Math.abs(m1 - m2 - 12) < 1, `${m1} dB -> ${m2} dB`);

if (logs.length) console.log(logs.join("\n"));
fs.writeFileSync(path.join(out, "results.json"), JSON.stringify({ results, logs }, null, 1));
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
