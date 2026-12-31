import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, "dist");
const OUT_DIR = path.join(ROOT, "visual-checks", "water_v2");
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      let filePath = path.join(DIST_DIR, urlPath === "/" ? "index.html" : urlPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(DIST_DIR, "index.html");
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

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

/**
 * Pixel-level optical verification inside Chromium using an offscreen 2D canvas
 * loaded from the captured PNG screenshot data URL:
 * - Shallows: verifies smooth sky, crisp bright meniscus crest tilted left-high -> right-low,
 *   and LOW high-frequency horizontal/vertical speckle variance in the underwater region.
 * - Deep: verifies velvet-smooth abyssal blue in the middle/lower background with ultra-low
 *   high-frequency spiderweb variance (no sharp caustic grid!).
 */
async function analyzeImagePixels(page, pngBuffer, mode) {
  const dataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;
  return page.evaluate(
    ({ src, modeName }) =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const { data, width, height } = ctx.getImageData(0, 0, img.width, img.height);
          const lum = (x, y) => {
            const i = (y * width + x) * 4;
            return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          };
          const rgb = (x, y) => {
            const i = (y * width + x) * 4;
            return [data[i], data[i + 1], data[i + 2]];
          };

          if (modeName === "shallows") {
            // Find vertical luminance peak (bright white-cyan meniscus crest) across main pane columns
            const findCrestY = (x) => {
              let bestY = 600;
              let bestVal = -1;
              for (let y = 575; y <= 695; y += 1) {
                const l = lum(x, y);
                if (l > bestVal) {
                  bestVal = l;
                  bestY = y;
                }
              }
              return { x, y: bestY, lum: Math.round(bestVal) };
            };
            const leftCrest = findCrestY(240);
            const midCrest = findCrestY(580);
            const rightCrest = findCrestY(920);

            // Check underwater smoothness just below meniscus in clear gap between rows (avoid text pixels)
            // Sample horizontal neighbor diffs across y=690..720, x=460..540 (typically open gap area)
            let hfSum = 0;
            let hfCount = 0;
            let meanR = 0;
            let meanG = 0;
            let meanB = 0;
            for (let y = 692; y <= 718; y += 2) {
              for (let x = 470; x <= 550; x += 2) {
                const [r, g, b] = rgb(x, y);
                meanR += r;
                meanG += g;
                meanB += b;
                const d = Math.abs(lum(x, y) - lum(x + 2, y));
                hfSum += d;
                hfCount += 1;
              }
            }
            const avgHfDiff = hfSum / Math.max(1, hfCount);
            resolve({
              leftCrest,
              midCrest,
              rightCrest,
              tiltsLeftHighToRightLow: rightCrest.y > leftCrest.y + 12,
              underwaterAvgRgb: [
                Math.round(meanR / hfCount),
                Math.round(meanG / hfCount),
                Math.round(meanB / hfCount),
              ],
              underwaterHfDiff: Number(avgHfDiff.toFixed(2)),
              cleanUnderwater: avgHfDiff < 8.0,
            });
          } else {
            // Deep sea: inspect the rendered WebGL canvas directly in the middle/lower half
            // (avoiding table text pixels) to verify velvet smoothness and zero spiderweb noise.
            const bgCanvas = document.querySelector("canvas");
            const bgC = document.createElement("canvas");
            bgC.width = bgCanvas ? bgCanvas.width : 1;
            bgC.height = bgCanvas ? bgCanvas.height : 1;
            const bgCtx = bgC.getContext("2d");
            if (bgCanvas) bgCtx.drawImage(bgCanvas, 0, 0);
            const bgData = bgCtx.getImageData(0, 0, bgC.width, bgC.height).data;
            const bgLum = (x, y) => {
              const i = (y * bgC.width + x) * 4;
              return 0.299 * bgData[i] + 0.587 * bgData[i + 1] + 0.114 * bgData[i + 2];
            };
            const bgRgb = (x, y) => {
              const i = (y * bgC.width + x) * 4;
              return [bgData[i], bgData[i + 1], bgData[i + 2]];
            };
            let hfSum = 0;
            let hfCount = 0;
            let topB = 0;
            let botB = 0;
            let topCount = 0;
            let botCount = 0;
            const yStart = Math.floor(bgC.height * 0.48);
            const yEnd = Math.floor(bgC.height * 0.94);
            for (let y = yStart; y < yEnd - 1; y += 1) {
              for (let x = 20; x < bgC.width - 20; x += 2) {
                const d = Math.abs(bgLum(x, y) - bgLum(x + 1, y)) + Math.abs(bgLum(x, y) - bgLum(x, y + 1));
                hfSum += d * 0.5;
                hfCount += 1;
              }
            }
            for (let x = 20; x < bgC.width - 20; x += 4) {
              topB += bgRgb(x, Math.floor(bgC.height * 0.08))[2];
              topCount += 1;
              botB += bgRgb(x, Math.floor(bgC.height * 0.88))[2];
              botCount += 1;
            }
            const avgHfDiff = hfSum / Math.max(1, hfCount);
            resolve({
              lowerDeepHfDiff: Number(avgHfDiff.toFixed(3)),
              cleanNoSpiderweb: avgHfDiff < 2.5,
              topBlueMean: Math.round(topB / topCount),
              botBlueMean: Math.round(botB / botCount),
              topBrighterThanBottom: topB / topCount > botB / botCount + 15,
            });
          }
        };
        img.onerror = reject;
        img.src = src;
      }),
    { src: dataUrl, modeName: mode }
  );
}

async function run() {
  const { server, baseUrl } = await startStaticServer();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });

  const report = { generatedAt: new Date().toISOString(), scenes: [] };
  let failed = false;

  const scenes = [
    {
      name: "shallows_main.png",
      mode: "shallows",
      query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=6200&playing=1",
    },
    {
      name: "deep_main.png",
      mode: "deep",
      query: "?theme=deep&time=night&weather=starry&motion=ripple&nav=daily&pos=6200&playing=1",
    },
  ];

  try {
    for (const s of scenes) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const consoleErrors = [];
      const badResponses = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(String(err)));
      page.on("response", (res) => {
        if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
      });

      await page.goto(`${baseUrl}/${s.query}`, { waitUntil: "networkidle" });
      await page.waitForSelector("canvas", { timeout: 10000 });
      await page.waitForTimeout(750);

      const domCheck = await page.evaluate(() => {
        const hasBackdropFilter = Array.from(document.querySelectorAll("*")).some((el) => {
          const cs = getComputedStyle(el);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || "none";
          return bf !== "none" && bf !== "";
        });
        const brokenImages = Array.from(document.querySelectorAll("img")).filter(
          (img) => img.complete && img.naturalWidth === 0
        ).length;
        const activeLyric = document.querySelector("aside div[data-state='active'] p");
        const activeLyricRect = activeLyric ? activeLyric.getBoundingClientRect() : null;
        const activeLyricLines = activeLyricRect
          ? Math.round(activeLyricRect.height / (parseFloat(getComputedStyle(activeLyric).lineHeight) || 22))
          : 0;
        const meniscusSvg = document.querySelector("svg[class*='shallowsMeniscus']");
        const bannerSvg = document.querySelector("svg[class*='bannerCausticsSvg']");
        return {
          theme: document.documentElement.dataset.theme,
          hasBackdropFilter,
          brokenImages,
          hasMeniscusSvg: Boolean(meniscusSvg),
          hasBannerCausticsSvg: Boolean(bannerSvg),
          activeLyricHeight: activeLyricRect ? Math.round(activeLyricRect.height) : 0,
          activeLyricLines,
        };
      });

      const outPath = path.join(OUT_DIR, s.name);
      const buf = await page.screenshot({ path: outPath });
      const pixels = await analyzeImagePixels(page, buf, s.mode);

      const ok =
        consoleErrors.length === 0 &&
        badResponses.length === 0 &&
        domCheck.brokenImages === 0 &&
        domCheck.hasBackdropFilter === false &&
        domCheck.hasMeniscusSvg &&
        domCheck.hasBannerCausticsSvg &&
        domCheck.activeLyricLines <= 2 &&
        (s.mode === "shallows"
          ? pixels.tiltsLeftHighToRightLow && pixels.cleanUnderwater
          : pixels.cleanNoSpiderweb && pixels.topBrighterThanBottom);

      if (!ok) failed = true;
      report.scenes.push({ name: s.name, ok, consoleErrors, badResponses, domCheck, pixels });
      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
