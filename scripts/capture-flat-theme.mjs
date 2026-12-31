// Capture real screenshots of prototype/furina-flat-theme.html loaded with the Doubao-drawn
// furina_flat assets (both themes: 白昼剧场 pneuma + 星夜独舞 ousia, plus interactive states).
// Usage: node scripts/capture-flat-theme.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(__dirname, "..");
const HTML = path.join(PROJECT, "prototype", "furina-flat-theme.html");
const OUT = path.join(PROJECT, "visual-checks", "flat_doubao");
fs.mkdirSync(OUT, { recursive: true });

const CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);
const executablePath = CANDIDATES.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error("No Chromium-based browser found.");
  process.exit(1);
}

const EXPECTED = {
  "hero_day.webp": [720, 560],
  "hero_night.webp": [720, 560],
  "chibi_play.webp": [512, 512],
  "chibi_pause.webp": [512, 512],
  "chibi_poke.webp": [512, 512],
  "chibi_peek.webp": [512, 320],
  "chibi_empty.webp": [512, 512],
  "salon_usher.webp": [256, 256],
  "salon_chevalmarin.webp": [256, 256],
  "salon_crabaletta.webp": [256, 256],
  "salon_singer.webp": [256, 256],
};

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--allow-file-access-from-files", "--force-color-profile=srgb", "--hide-scrollbars"],
});
const context = await browser.newContext({
  viewport: { width: 1366, height: 860 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();

const report = { url: pathToFileURL(HTML).href, viewport: [1366, 860], dsf: 2, errors: [], steps: {} };
page.on("console", (m) => { if (m.type() === "error") report.errors.push("console: " + m.text()); });
page.on("pageerror", (e) => report.errors.push("pageerror: " + e.message));
page.on("requestfailed", (r) => report.errors.push("requestfailed: " + r.url()));

const waitImages = async () => {
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll("img")];
    return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  }, null, { timeout: 20000 });
  await page.waitForTimeout(450);
};

const snapshotImgs = async () =>
  await page.evaluate(() =>
    [...document.querySelectorAll("img")].map((i) => {
      const r = i.getBoundingClientRect();
      const cs = getComputedStyle(i);
      const src = i.getAttribute("src") || "";
      const file = src.split("/").pop();
      const out = {
        file,
        parent: i.parentElement ? (i.parentElement.id || i.parentElement.className || i.parentElement.tagName) : "",
        nat: [i.naturalWidth, i.naturalHeight],
        rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        visible: r.width > 0 && r.height > 0 && getComputedStyle(i).visibility !== "hidden",
        fit: cs.objectFit,
        pos: cs.objectPosition,
      };
      return out;
    })
  );

const record = async (step) => {
  const imgs = await snapshotImgs();
  const flat = imgs.filter((i) => i.file in EXPECTED);
  // hidden <img> elements (e.g. #emptyChibiSlot outside the empty state) are expected to have a
  // zero rect; only *visible* mounts are checked for natural size + laid-out box, and every
  // visible <img> on the page (not only furina_flat ones) must have decoded at natural size.
  const bad = flat.filter(
    (i) => i.nat[0] !== EXPECTED[i.file][0] || i.nat[1] !== EXPECTED[i.file][1] || (i.visible && (i.rect[2] < 2 || i.rect[3] < 2))
  );
  const notLoaded = imgs.filter((i) => i.visible && (i.nat[0] === 0 || i.nat[1] === 0));
  report.steps[step] = {
    variant: await page.evaluate(() => document.documentElement.dataset.variant),
    flatImgs: flat.map(({ file, parent, nat, rect, visible }) => ({ file, parent, nat, rect, visible })),
    problemImgs: bad.concat(notLoaded),
    allImgCount: imgs.length,
  };
};

const full = async (name) => { await page.screenshot({ path: path.join(OUT, name), animations: "disabled" }); };
const el = async (selector, name) => { await page.locator(selector).first().screenshot({ path: path.join(OUT, name), animations: "disabled" }); };

// ---------- 1) 白昼剧场 (pneuma) default ----------
await page.goto(pathToFileURL(HTML).href, { waitUntil: "load" });
await waitImages();
await record("day_home");
await full("day_pneuma_home.png");
await el(".hero-banner", "day_pneuma_hero_banner.png");
await el(".player-bar", "day_pneuma_player_salon.png");
await el(".lyric-panel", "day_pneuma_lyric_peek.png");
await el(".chibi-dock", "day_pneuma_chibi_play.png");

// salon members cycle (day starts at singer idx 3 -> usher, chevalmarin, crabaletta)
for (let k = 1; k <= 3; k++) {
  await page.locator("#btnSalonCycle").click();
  await waitImages();
  await record(`day_salon_cycle_${k}`);
  await el(".player-bar", `day_pneuma_player_salon_${k}.png`);
}
// back to singer for the 'home' state? cycle once more would return to idx 3 (singer)
await page.locator("#btnSalonCycle").click();
await waitImages();

// pause chibi (cake) via play/pause button, then resume
await page.locator("#btnPlayPause").click();
await waitImages();
await record("day_chibi_pause");
await el(".chibi-dock", "day_pneuma_chibi_pause.png");
await page.locator("#btnPlayPause").click();
await waitImages();

// poke chibi
await page.locator("#chibiDock").click();
await page.waitForTimeout(500);
await waitImages();
await record("day_chibi_poke");
await el(".chibi-dock", "day_pneuma_chibi_poke.png");
await page.waitForTimeout(2400);

// empty state chibi
await page.locator("#btnToggleEmpty").click();
await page.waitForTimeout(350);
await waitImages();
await record("day_empty");
await full("day_pneuma_empty.png");
await el("#emptyStage", "day_pneuma_empty_stage.png");
await page.locator("#btnLeaveEmpty").click();
await page.waitForTimeout(250);

// ---------- 2) 星夜独舞 (ousia) ----------
await page.locator("#btnOusia").click();
await waitImages();
await page.waitForTimeout(350);
await record("night_home");
await full("night_ousia_home.png");
await el(".hero-banner", "night_ousia_hero_banner.png");
await el(".player-bar", "night_ousia_player_salon.png");
await el(".lyric-panel", "night_ousia_lyric_peek.png");
await el(".chibi-dock", "night_ousia_chibi_play.png");

for (let k = 1; k <= 3; k++) {
  await page.locator("#btnSalonCycle").click();
  await waitImages();
  await record(`night_salon_cycle_${k}`);
  await el(".player-bar", `night_ousia_player_salon_${k}.png`);
}

await page.locator("#btnToggleEmpty").click();
await page.waitForTimeout(350);
await waitImages();
await record("night_empty");
await full("night_ousia_empty.png");
await el("#emptyStage", "night_ousia_empty_stage.png");
await page.locator("#btnLeaveEmpty").click();

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8");
console.log(JSON.stringify({ errors: report.errors, steps: Object.fromEntries(Object.entries(report.steps).map(([k, v]) => [k, { variant: v.variant, files: v.flatImgs.map((i) => `${i.file}@${i.rect.join(",")}`) , problems: v.problemImgs }])) }, null, 2));
await browser.close();
