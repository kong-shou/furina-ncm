import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "visual-checks", "phase12_flat");
fs.mkdirSync(OUT, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  let fp = path.join(DIST, urlPath === "/" ? "index.html" : urlPath);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    fp = path.join(DIST, "index.html");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream" });
  fs.createReadStream(fp).pipe(res);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const exe = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean).find((p) => fs.existsSync(p));

if (!exe) {
  console.error("No Chromium browser found.");
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

function measureGeometry(p) {
  return p.evaluate(() => {
    const r = (sel) => document.querySelector(sel)?.getBoundingClientRect() ?? null;
    const panel = r("aside[aria-label='正在播放与歌词']");
    const head = r("aside[aria-label='正在播放与歌词'] header");
    const hat = r("svg[class*='miniHatPin']");
    const vinyl = r("div[class*='vinylPeek']");
    const tools = document.querySelector("footer[class*='bar'] div[class*='tools']");
    const toolsRect = tools?.getBoundingClientRect() ?? null;
    const firstToolKid = tools?.firstElementChild?.getBoundingClientRect() ?? null;
    const salonGroup = r("div[role='group'][aria-label='进度条沙龙伙伴']");
    const salonParent = document.querySelector("div[role='group'][aria-label='进度条沙龙伙伴']")?.parentElement?.getBoundingClientRect() ?? null;
    return {
      hatOverlapHead: hat && head ? Math.round(head.bottom - hat.top) : 0,
      vinylClipRight: vinyl && panel ? Math.round(vinyl.right - panel.right) : 0,
      toolsLeftSpill: toolsRect && firstToolKid ? Math.round(toolsRect.left - firstToolKid.left) : 0,
      salonOverflowRight: salonGroup && salonParent ? Math.round(salonGroup.right - salonParent.right) : 0,
    };
  });
}

// 1. 白昼剧场 (flat + shallows + day)
await page.goto(`http://127.0.0.1:${port}/?style=flat&theme=shallows&time=day&pos=6200&playing=1`, { waitUntil: "networkidle" });
await page.waitForTimeout(380);
await page.screenshot({ path: path.join(OUT, "flat_daylight.png") });

const dayCheck = await page.evaluate(() => ({
  style: document.documentElement.dataset.style,
  theme: document.documentElement.dataset.theme,
  // Phase 25: 2D audio-spectrum canvases (data-spectrum-canvas) are allowed in flat
  // themes; still assert there are no WebGL/ambient ocean canvases on the flat page.
  canvases: document.querySelectorAll("canvas:not([data-spectrum-canvas])").length,
  brokenImages: [...document.querySelectorAll("img")].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src),
  hasBackdropFilter: [...document.querySelectorAll("*")].some((el) => {
    const cs = getComputedStyle(el);
    return (cs.backdropFilter && cs.backdropFilter !== "none") || (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== "none");
  }),
  heroSrc: document.querySelector("img[alt*='白昼剧场']")?.getAttribute("src") || "",
  chibiSrc: document.querySelector("img[alt='Q版芙宁娜']")?.getAttribute("src") || "",
  peekSrc: document.querySelector("button[aria-label*='偷偷听歌'] img")?.getAttribute("src") || "",
  salonSrc: document.querySelector("div[class*='salonRider'] img")?.getAttribute("src") || "",
}));
const dayGeo = await measureGeometry(page);

// 2. Interactive checks: poke chibi, click portrait, cycle salon member
await page.locator("div[aria-label*='Q版芙宁娜互动区']").click();
await page.waitForTimeout(120);
const chibiAfterPoke = (await page.locator("div[aria-label*='Q版芙宁娜互动区']").textContent()) || "";
const chibiPokeSrc = (await page.locator("img[alt='Q版芙宁娜']").getAttribute("src")) || "";

await page.locator("div[aria-label='点击与芙宁娜立绘互动']").click();
await page.waitForTimeout(120);
const quoteVisible = await page.locator("div[class*='heroQuotePill']").getAttribute("data-visible");

await page.locator("button[aria-label*='当前沙龙伙伴']").click();
await page.waitForTimeout(120);
const salonAfterCycle = (await page.locator("div[class*='salonRider'] img").getAttribute("src")) || "";

// 3. Switch to 星夜独舞 via topbar arkheChip (520ms water-blade sweep)
await page.locator("button[aria-label='切换白昼剧场或星夜独舞']").click();
await page.waitForTimeout(680);
await page.screenshot({ path: path.join(OUT, "flat_midnight.png") });
const nightCheck = await page.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  heroSrc: document.querySelector("img[alt*='星夜独舞']")?.getAttribute("src") || "",
  brokenImages: [...document.querySelectorAll("img")].filter((i) => !i.complete || i.naturalWidth === 0).length,
}));

// 4. Settings view + salon 2x2 grid check + live switch back to 实时水波光学
await page.goto(`http://127.0.0.1:${port}/?style=flat&theme=shallows&time=day&nav=settings`, { waitUntil: "networkidle" });
await page.waitForTimeout(260);
const settingsGeo = await measureGeometry(page);
await page.screenshot({ path: path.join(OUT, "flat_settings.png") });
await page.locator("button", { hasText: "实时水波光学" }).first().click();
await page.waitForTimeout(360);
const oceanCheck = await page.evaluate(() => ({
  style: document.documentElement.dataset.style,
  canvases: document.querySelectorAll("canvas").length,
}));

// 5. Narrow 1080x700 geometry check
await page.setViewportSize({ width: 1080, height: 700 });
await page.goto(`http://127.0.0.1:${port}/?style=flat&theme=shallows&time=day&pos=6200&playing=1`, { waitUntil: "networkidle" });
await page.waitForTimeout(280);
const narrowGeo = await measureGeometry(page);

const report = {
  generatedAt: new Date().toISOString(),
  errors,
  dayCheck,
  dayGeo,
  interactions: {
    chibiPoked: chibiAfterPoke.includes("傲娇互动中"),
    chibiPokeSrc,
    quoteVisible: quoteVisible === "true",
    salonAfterCycle,
  },
  nightCheck,
  settingsGeo,
  narrowGeo,
  oceanCheck,
};
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

await browser.close();
server.close();

const ok =
  errors.length === 0 &&
  dayCheck.style === "flat" &&
  dayCheck.theme === "shallows" &&
  dayCheck.canvases === 0 &&
  dayCheck.brokenImages.length === 0 &&
  !dayCheck.hasBackdropFilter &&
  dayCheck.heroSrc.includes("hero_day.webp") &&
  dayGeo.hatOverlapHead <= 0 &&
  dayGeo.vinylClipRight <= 0 &&
  dayGeo.toolsLeftSpill <= 0 &&
  settingsGeo.salonOverflowRight <= 0 &&
  narrowGeo.hatOverlapHead <= 0 &&
  narrowGeo.vinylClipRight <= 0 &&
  report.interactions.chibiPoked &&
  chibiPokeSrc.includes("chibi_poke.webp") &&
  report.interactions.quoteVisible &&
  salonAfterCycle.includes("salon_chevalmarin.webp") &&
  nightCheck.theme === "deep" &&
  nightCheck.heroSrc.includes("hero_night.webp") &&
  nightCheck.brokenImages === 0 &&
  oceanCheck.style === "ocean" &&
  oceanCheck.canvases >= 1;

if (!ok) process.exit(1);
