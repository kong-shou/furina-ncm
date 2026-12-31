import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, "dist");
const OUT_DIR = path.join(ROOT, "visual-checks", "redesign");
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

const SCENES = [
  {
    name: "shallows_main.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=6200&playing=1",
    waitFor: "canvas",
  },
  {
    name: "deep_main.png",
    query: "?theme=deep&time=night&weather=starry&motion=ripple&nav=daily&pos=6200&playing=1",
    waitFor: "canvas",
  },
  {
    name: "login_modal.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=6200&playing=0&login=1",
    waitFor: '[role="dialog"] img[alt="网易云音乐登录二维码"]',
  },
];

async function collectDiag(page) {
  return page.evaluate(() => {
    const rectOf = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height),
        r: Math.round(r.right),
        b: Math.round(r.bottom),
      };
    };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isClippedByAncestor = (el) => {
      const r = el.getBoundingClientRect();
      let p = el.parentElement;
      while (p && p !== document.body) {
        const cs = getComputedStyle(p);
        const ov = `${cs.overflow} ${cs.overflowX} ${cs.overflowY}`;
        if (/(hidden|auto|scroll|clip)/.test(ov)) {
          const pr = p.getBoundingClientRect();
          if (r.bottom > pr.bottom + 1 || r.right > pr.right + 1 || r.top < pr.top - 1 || r.left < pr.left - 1) {
            return true;
          }
        }
        p = p.parentElement;
      }
      return false;
    };
    const offenders = [];
    for (const el of document.querySelectorAll("div[class*='shell'] > *, [role='dialog'], button, h1, input")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if ((r.right > vw + 1 || r.left < -1 || r.bottom > vh + 1 || r.top < -1) && !isClippedByAncestor(el)) {
        offenders.push({
          tag: el.tagName,
          text: (el.textContent || "").trim().slice(0, 28),
          rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
        });
      }
    }
    const brokenImages = Array.from(document.querySelectorAll("img")).filter(
      (img) => img.complete && img.naturalWidth === 0
    ).length;

    const sidebar = document.querySelector("aside[class*='sidebar']");
    const topbar = document.querySelector("header[class*='topbar']");
    const lyricPanel = document.querySelector("aside[class*='panel']");
    const playerBar = document.querySelector("footer[class*='bar']");
    const main = document.querySelector("main");

    const hasBackdropFilter = Array.from(document.querySelectorAll("*")).some((el) => {
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || "none";
      return bf !== "none" && bf !== "";
    });

    const navButtons = Array.from(sidebar?.querySelectorAll("nav button") ?? []).map((b) =>
      (b.textContent || "").trim()
    );
    const themeBtns = Array.from(sidebar?.querySelectorAll("div[class*='themeCapsule'] button") ?? []).map((b) =>
      (b.textContent || "").trim()
    );
    const coverImg = lyricPanel?.querySelector("img");
    const coverRect = coverImg ? coverImg.getBoundingClientRect() : null;
    const rows = Array.from(main?.querySelectorAll("div[class*='row']") ?? []);
    const rowBg = rows[0] ? getComputedStyle(rows[0]).backgroundColor : "";

    return {
      viewport: [vw, vh],
      theme: document.documentElement.dataset.theme,
      motion: document.documentElement.dataset.motion,
      brokenImages,
      hasBackdropFilter,
      offenders: offenders.slice(0, 10),
      rects: {
        shell: rectOf("div[class*='shell']"),
        sidebar: rectOf("aside[class*='sidebar']"),
        topbar: rectOf("header[class*='topbar']"),
        main: rectOf("main"),
        lyrics: rectOf("aside[class*='panel']"),
        player: rectOf("footer[class*='bar']"),
        dialog: rectOf("[role='dialog']"),
      },
      navButtons,
      themeBtns,
      sidebarHasGuestCard: (sidebar?.textContent || "").includes("演示访客"),
      lyricPanelTitle: (lyricPanel?.querySelector("header")?.textContent || "").trim(),
      lyricCoverSize: coverRect ? [Math.round(coverRect.width), Math.round(coverRect.height)] : [0, 0],
      dailyTitle: (main?.querySelector("h1")?.textContent || "").trim(),
      rowCount: rows.length,
      rowBg,
      hasWindowControls: Boolean(topbar?.querySelector("button[aria-label='最小化窗口']")) &&
        Boolean(topbar?.querySelector("button[aria-label='关闭窗口并退居系统托盘']")),
      hasQualitySpec: (playerBar?.textContent || "").includes("24bit/96kHz"),
      hasQueueBtn: Boolean(playerBar?.querySelector("button[aria-label='播放列表']")),
    };
  });
}

async function main() {
  const { server, baseUrl } = await startStaticServer();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });

  const report = { generatedAt: new Date().toISOString(), scenes: [], smoke: {} };
  let failed = false;

  try {
    for (const scene of SCENES) {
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

      await page.goto(`${baseUrl}/${scene.query}`, { waitUntil: "networkidle" });
      await page.waitForSelector(scene.waitFor, { timeout: 10000 });
      await page.waitForTimeout(700);

      const diag = await collectDiag(page);
      const outPath = path.join(OUT_DIR, scene.name);
      await page.screenshot({ path: outPath });

      const ok =
        consoleErrors.length === 0 &&
        badResponses.length === 0 &&
        diag.brokenImages === 0 &&
        diag.hasBackdropFilter === false &&
        diag.offenders.length === 0 &&
        diag.rects.sidebar?.w >= 190 &&
        diag.rects.sidebar?.w <= 215 &&
        diag.rects.topbar?.h >= 48 &&
        diag.rects.topbar?.h <= 56 &&
        diag.rects.lyrics?.w >= 290 &&
        diag.rects.lyrics?.w <= 315 &&
        diag.rects.player?.h >= 68 &&
        diag.rects.player?.h <= 76 &&
        !diag.sidebarHasGuestCard &&
        diag.themeBtns.length === 2 &&
        diag.lyricPanelTitle === "正在播放" &&
        diag.lyricCoverSize[0] >= 190 &&
        diag.hasWindowControls &&
        diag.hasQualitySpec &&
        diag.hasQueueBtn &&
        (scene.name === "login_modal.png" ? Boolean(diag.rects.dialog) : diag.dailyTitle === "每日歌曲推荐" && diag.rowCount >= 8);

      if (!ok) failed = true;
      report.scenes.push({ name: scene.name, ok, consoleErrors, badResponses, diag });
      await page.close();
    }

    // Interactive smoke test for redesigned shell controls
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const smokeErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") smokeErrors.push(msg.text());
    });
    page.on("pageerror", (err) => smokeErrors.push(String(err)));

    await page.goto(`${baseUrl}/?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=5000`, {
      waitUntil: "networkidle",
    });
    await page.waitForTimeout(450);

    // 1) Theme switch via bottom-left capsule
    await page.locator("aside[class*='sidebar'] button", { hasText: "深海" }).click();
    await page.waitForTimeout(800);
    const themeSwitchedDeep = (await page.evaluate(() => document.documentElement.dataset.theme)) === "deep";

    // 2) Atmosphere popover opens & closes on Esc
    await page.locator("header button[aria-label='时间天气与动效氛围']").click();
    await page.waitForTimeout(150);
    const atmosOpened = (await page.locator("[aria-label='氛围快捷调节']").count()) === 1;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    const atmosClosed = (await page.locator("[aria-label='氛围快捷调节']").count()) === 0;

    // 3) Top search jumps to Search view, Back arrow returns to Daily
    await page.locator("header input[aria-label='顶栏搜索']").fill("枫丹");
    await page.waitForTimeout(300);
    const jumpedToSearch = (await page.locator("main input[aria-label='搜索关键词']").count()) === 1;
    await page.locator("header button[aria-label='后退']").click();
    await page.waitForTimeout(200);
    const backToDaily = (await page.locator("main h1", { hasText: "每日歌曲推荐" }).count()) === 1;

    // 4) Queue popover opens from bottom-right button
    await page.locator("footer button[aria-label='播放列表']").click();
    await page.waitForTimeout(150);
    const queueOpened = (await page.locator("[aria-label='当前播放列表']").count()) === 1;
    await page.keyboard.press("Escape");

    // 5) Avatar button opens login modal
    await page.locator("header button[aria-label*='登录']").click();
    await page.waitForSelector('[role="dialog"] img[alt="网易云音乐登录二维码"]');
    const loginModalOpened = (await page.locator("[role='dialog']").count()) === 1;

    const smokeOk =
      smokeErrors.length === 0 &&
      themeSwitchedDeep &&
      atmosOpened &&
      atmosClosed &&
      jumpedToSearch &&
      backToDaily &&
      queueOpened &&
      loginModalOpened;
    if (!smokeOk) failed = true;
    report.smoke = {
      ok: smokeOk,
      smokeErrors,
      themeSwitchedDeep,
      atmosOpened,
      atmosClosed,
      jumpedToSearch,
      backToDaily,
      queueOpened,
      loginModalOpened,
    };
    await page.close();
  } finally {
    await browser.close();
    server.close();
  }

  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
