// Opens the editor in headless Chrome with ?selftest=<edit>, which renders the edit's first frame at full size and
// posts the pixels to the connector. Needs puppeteer-core installed where this runs from (the working directory) and
// Chrome or Chromium (CHROME_PATH).
//   node selftest.mjs "http://127.0.0.1:8972/?selftest=colorcheck"
import { createRequire } from "module";
const require = createRequire(process.cwd() + "/");
const puppeteer = require("puppeteer-core");
const url = process.argv[2];
const chrome = process.env.CHROME_PATH || (process.platform === "win32"
  ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");
const browser = await puppeteer.launch({ executablePath: chrome, headless: "new",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--window-size=1280,800"] });
const page = await browser.newPage();
const logs = [];
page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
await page.goto(url, { waitUntil: "networkidle2" });
await page.waitForFunction(() => /selftest (done|failed)|error/.test(document.title), { timeout: 120000 });
console.log(await page.title());
if (logs.length) console.log(logs.join("\n"));
await browser.close();
