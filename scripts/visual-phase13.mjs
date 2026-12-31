import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "visual-checks", "phase13_ux");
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

// 1. DailyRec (白昼剧场): verify transparent icon, topbar drag bar absolute center, double-click play, quick/batch download, heart info
await page.goto(`http://127.0.0.1:${port}/?style=flat&theme=shallows&time=day&nav=daily&pos=6200&playing=1`, { waitUntil: "networkidle" });
await page.waitForTimeout(350);

const topCheck = await page.evaluate(() => {
  const header = document.querySelector("header")?.getBoundingClientRect();
  const dragBar = document.querySelector("span[class*='dragBar']")?.getBoundingClientRect();
  const edgeGlow = document.querySelector("span[class*='topbarEdgeGlow']")?.getBoundingClientRect();
  const brandIcon = document.querySelector("span[class*='brandIcon']");
  const brandImg = brandIcon?.querySelector("img");
  const iconBg = brandIcon ? getComputedStyle(brandIcon).backgroundColor : "";
  const headerCenter = header ? header.left + header.width / 2 : 0;
  const barCenter = dragBar ? dragBar.left + dragBar.width / 2 : 0;
  const glowCenter = edgeGlow ? edgeGlow.left + edgeGlow.width / 2 : 0;
  return {
    dragCenterDeltaPx: Math.round(Math.abs(headerCenter - barCenter)),
    glowBarDeltaPx: Math.round(Math.abs(glowCenter - barCenter)),
    iconSrc: brandImg?.getAttribute("src") || "",
    iconLoaded: Boolean(brandImg && brandImg.complete && brandImg.naturalWidth > 0),
    iconTransparentBg: iconBg === "rgba(0, 0, 0, 0)" || iconBg === "transparent",
  };
});

// Single-click row 0 song cell should select it WITHOUT changing currently playing track (initially demo track index 2)
const beforeTitle = (await page.locator("footer span[class*='title']").first().textContent())?.trim() || "";
const firstRow = page.locator("div[class*='tableBody'] > div[class*='row']").first();
const firstRowTitle = firstRow.locator("span[class*='songTitle']");
await firstRowTitle.click();
await page.waitForTimeout(100);
const afterSingleClickTitle = (await page.locator("footer span[class*='title']").first().textContent())?.trim() || "";
const rowSelectedAfterClick = await firstRow.getAttribute("data-selected");

// Double-click row 0 song cell should play it
await firstRowTitle.dblclick();
await page.waitForTimeout(120);
const afterDoubleClickTitle = (await page.locator("footer span[class*='title']").first().textContent())?.trim() || "";

// Heart mode info toggle
await page.locator("button[aria-label='心动模式来源说明']").click();
await page.waitForTimeout(100);
const heartInfoVisible = (await page.locator("div[role='note']").count()) > 0;

// Quick download + batch mode toggle
await firstRow.locator("button[class*='dlBtn']").click();
await page.waitForTimeout(100);
const dlBtnStateAfter = await firstRow.locator("button[class*='dlBtn']").getAttribute("data-state");
await page.locator("button", { hasText: "多选" }).first().click();
await page.waitForTimeout(100);
const batchBarVisible = (await page.locator("div[aria-label='日推批量下载工具栏']").count()) === 1;
await page.screenshot({ path: path.join(OUT, "daily_batch_and_heart_info.png") });

// 2. Multi-playlist grid overview & detail view
await page.goto(`http://127.0.0.1:${port}/?style=flat&theme=deep&time=night&nav=playlists`, { waitUntil: "networkidle" });
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(OUT, "playlists_grid_midnight.png") });
const gridCheck = await page.evaluate(() => {
  const cards = [...document.querySelectorAll("div[class*='playlistCard']")];
  const minW = cards.length ? Math.min(...cards.map((c) => Math.round(c.getBoundingClientRect().width))) : 0;
  return { cardCount: cards.length, minCardWidth: minW };
});

await page.locator("div[class*='playlistCard']").first().click();
await page.waitForTimeout(250);
await page.screenshot({ path: path.join(OUT, "playlists_detail_midnight.png") });
const detailCheck = await page.evaluate(() => {
  const chips = [...document.querySelectorAll("button[class*='playlistChip']")];
  const minChipW = chips.length ? Math.min(...chips.map((c) => Math.round(c.getBoundingClientRect().width))) : 0;
  return { chipCount: chips.length, minChipWidth: minChipW };
});

const report = {
  generatedAt: new Date().toISOString(),
  errors,
  topCheck,
  dailyInteractions: {
    beforeTitle,
    afterSingleClickTitle,
    singleClickDidNotPlay: beforeTitle === afterSingleClickTitle,
    rowSelectedAfterClick: rowSelectedAfterClick === "true",
    afterDoubleClickTitle,
    doubleClickChangedTrack: beforeTitle !== afterDoubleClickTitle,
    heartInfoVisible,
    dlBtnStateAfter,
    batchBarVisible,
  },
  gridCheck,
  detailCheck,
};
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

await browser.close();
server.close();

const ok =
  errors.length === 0 &&
  topCheck.dragCenterDeltaPx <= 2 &&
  topCheck.glowBarDeltaPx <= 2 &&
  topCheck.iconLoaded &&
  topCheck.iconTransparentBg &&
  report.dailyInteractions.singleClickDidNotPlay &&
  report.dailyInteractions.rowSelectedAfterClick &&
  report.dailyInteractions.doubleClickChangedTrack &&
  heartInfoVisible &&
  (dlBtnStateAfter === "active" || dlBtnStateAfter === "done") &&
  batchBarVisible &&
  gridCheck.cardCount >= 4 &&
  gridCheck.minCardWidth >= 150 &&
  detailCheck.chipCount >= 4 &&
  detailCheck.minChipWidth >= 180;

if (!ok) process.exit(1);
