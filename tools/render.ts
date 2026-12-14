// Render HTML to a PNG with headless Chrome. Good for charts, diagrams, tables, cards, mockups.
// Usage: node tools/render.ts <file.html | -> [--out scratch/out.png] [--width 900] [--scale 2]
//                             [--selector "#card"] [--transparent] [--wait 0]
//   Input "-" reads HTML from stdin. Output is cropped to the content (or to --selector).
//   CDN scripts (Chart.js, Mermaid, etc.) work: it waits for the network to go idle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

const argv = process.argv.slice(2);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const input = argv[0];
if (!input) {
  console.error("Usage: node tools/render.ts <file.html | -> [--out path.png] [--width 900] [--scale 2] [--selector css] [--transparent] [--wait ms]");
  process.exit(2);
}

function findChrome(): string {
  const shellDir = path.join(process.env.T3CODE_HOME ?? path.join(os.homedir(), ".t3"), "tools", "chrome-headless-shell", "win64");
  if (fs.existsSync(shellDir)) {
    const versions = fs.readdirSync(shellDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const exe = path.join(shellDir, v, "chrome-headless-shell.exe");
      if (fs.existsSync(exe)) return exe;
    }
  }
  for (const exe of [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ])
    if (fs.existsSync(exe)) return exe;
  throw new Error("No Chrome found to render with.");
}

const ROOT = path.resolve(import.meta.dirname, "..");
const html = input === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(input, "utf8");
const out = path.resolve(ROOT, opt("out") ?? path.join("scratch", `render-${Date.now()}.png`));
fs.mkdirSync(path.dirname(out), { recursive: true });

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ["--allow-file-access-from-files"] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: Number(opt("width") ?? 900), height: 600, deviceScaleFactor: Number(opt("scale") ?? 2) });
  // Load from a file URL so relative paths to local images work.
  const tmp = input === "-" ? path.join(ROOT, "scratch", `render-${Date.now()}.html`) : path.resolve(input);
  if (input === "-") fs.writeFileSync(tmp, html);
  await page.goto(`file:///${tmp.replace(/\\/g, "/")}`, { waitUntil: "networkidle0", timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  if (opt("wait")) await new Promise((r) => setTimeout(r, Number(opt("wait"))));
  const transparent = argv.includes("--transparent");
  const selector = opt("selector");
  if (selector) {
    const el = await page.$(selector);
    if (!el) throw new Error(`No element matches ${selector}`);
    await el.screenshot({ path: out as `${string}.png`, omitBackground: transparent });
  } else {
    await page.screenshot({ path: out as `${string}.png`, fullPage: true, omitBackground: transparent });
  }
  if (input === "-") fs.rmSync(tmp, { force: true });
  console.log(out);
} finally {
  await browser.close();
}
