import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "visual-checks", "phase24");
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
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream",
  });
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
]
  .filter(Boolean)
  .find((p) => fs.existsSync(p));
if (!exe) {
  console.error("No Chromium browser found.");
  process.exit(1);
}

const THEMES = [
  { id: "flat-shallows", style: "flat", theme: "shallows", time: "day" },
  { id: "flat-deep", style: "flat", theme: "deep", time: "night" },
  { id: "ocean-shallows", style: "ocean", theme: "shallows", time: "day" },
  { id: "ocean-deep", style: "ocean", theme: "deep", time: "night" },
];
const SIZES = [
  { w: 1280, h: 800 },
  { w: 1024, h: 720 },
];

const browser = await chromium.launch({ executablePath: exe, headless: true });
const report = {
  generatedAt: new Date().toISOString(),
  matrix: {},
  stress: {},
  tiers: {},
  errors: [],
};

function baseQuery(t, extra = "") {
  return `/?style=${t.style}&theme=${t.theme}&time=${t.time}${extra ? `&${extra}` : ""}`;
}

async function openPage(size, reducedMotion = false) {
  const context = await browser.newContext({
    viewport: { width: size.w, height: size.h },
    reducedMotion: reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  const errs = [];
  page.on("console", (m) => {
    if (m.type() === "error") errs.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => errs.push(`pageerror: ${String(e)}`));
  return { context, page, errs };
}

async function globalCheck(page) {
  return page.evaluate(() => {
    const docEl = document.documentElement;
    const rootOverflow = Math.max(
      0,
      docEl.scrollWidth - docEl.clientWidth,
      docEl.scrollHeight - docEl.clientHeight
    );
    let hasBackdropFilter = false;
    for (const el of document.querySelectorAll("*")) {
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || "none";
      if (bf && bf !== "none") {
        hasBackdropFilter = true;
        break;
      }
    }
    const imgs = [...document.querySelectorAll("img")];
    const brokenImages = imgs.filter(
      (img) => img.complete && img.naturalWidth === 0
    ).length;
    const bodyText = document.body.innerText || "";
    const forbiddenHits = (bodyText.match(/[荒芒]/g) || []).length;
    return {
      rootOverflow,
      hasBackdropFilter,
      brokenImages,
      forbiddenHits,
      style: docEl.dataset.style || "",
      theme: docEl.dataset.theme || "",
      motion: docEl.dataset.motion || "",
    };
  });
}

async function navByText(page, label) {
  await page.locator("nav[aria-label='主导航'] button", { hasText: label }).first().click();
}

function inspectActiveLyric(page) {
  return page.evaluate(() => {
    const hasClass = (el, name) =>
      (el.getAttribute("class") || "").split(/\s+/).some((c) => c.includes(name));
    const line = document.querySelector("[class*='line'][data-state='active']");
    if (!line) return { found: false, wordsSplit: 0 };
    const main = [...line.querySelectorAll("p")].find((p) => hasClass(p, "main"));
    if (!main) return { found: false, wordsSplit: 0 };
    const words = [...main.querySelectorAll("[class*='word']")];
    let wordsSplit = 0;
    for (const w of words) {
      if (w.dataset.tokenKind === "latin" && w.getClientRects().length > 1) {
        wordsSplit += 1;
      }
    }
    return { found: true, wordsSplit, text: line.textContent?.trim() || "" };
  });
}

// 1) Matrix sweep: 4 themes x 2 viewports (baseline visual + indicator alignment + zero backdrop-filter)
for (const t of THEMES) {
  for (const size of SIZES) {
    const key = `${t.id}_${size.w}x${size.h}`;
    const { context, page, errs } = await openPage(size);
    await page.goto(
      `http://127.0.0.1:${port}${baseQuery(t, "pos=2800&playing=0&motion=ripple")}`,
      { waitUntil: "networkidle" }
    );
    await page.waitForTimeout(320);

    const g = await globalCheck(page);
    const indicatorCheck = await page.evaluate(() => {
      const nav = document.querySelector("nav[aria-label='主导航']");
      const activeBtn = nav?.querySelector("button[data-active='true']");
      const indicator = nav?.querySelector("[data-sliding-indicator='true']");
      if (!nav || !activeBtn || !indicator) return { aligned: false, deltaY: 999 };
      const br = activeBtn.getBoundingClientRect();
      const ir = indicator.getBoundingClientRect();
      const deltaY = Math.abs((ir.top + ir.height / 2) - (br.top + br.height / 2));
      return {
        aligned: deltaY <= 4 && ir.height > 10,
        deltaY: Math.round(deltaY * 10) / 10,
        ready: indicator.getAttribute("data-ready"),
      };
    });

    await page.screenshot({ path: path.join(OUT, `matrix_${key}.png`) });
    report.matrix[key] = { ...g, indicatorCheck, errors: errs };

    if (errs.length) report.errors.push(`matrix/${key}: ${errs.join(" | ")}`);
    if (g.hasBackdropFilter) report.errors.push(`matrix/${key}: dynamic backdrop-filter detected`);
    if (g.rootOverflow > 0) report.errors.push(`matrix/${key}: rootOverflow=${g.rootOverflow}`);
    if (g.brokenImages > 0) report.errors.push(`matrix/${key}: brokenImages=${g.brokenImages}`);
    if (g.forbiddenHits > 0) report.errors.push(`matrix/${key}: forbidden copy detected`);
    if (!indicatorCheck.aligned) {
      report.errors.push(`matrix/${key}: sidebar indicator misaligned (deltaY=${indicatorCheck.deltaY})`);
    }
    await context.close();
  }
}

// 2) Deep Stress Suite (1280x800, flat-shallows & ocean-deep)
for (const t of [THEMES[0], THEMES[3]]) {
  const { context, page, errs } = await openPage(SIZES[0]);
  const s = {};

  // 2a) Rapid sidebar navigation (12 fast switches) + indicator alignment + zero duplicate view stages
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, "pos=2800&playing=0&motion=ripple")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(280);
  const rapidSeq = [
    "我喜欢",
    "收藏夹",
    "最近播放",
    "关注",
    "搜索",
    "下载管理",
    "音乐云盘",
    "个性化",
    "每日推荐",
    "最近播放",
    "搜索",
    "收藏夹",
  ];
  for (const label of rapidSeq) {
    await navByText(page, label);
    await page.waitForTimeout(45);
  }
  await page.waitForTimeout(380);
  s.rapidNav = await page.evaluate(() => {
    const nav = document.querySelector("nav[aria-label='主导航']");
    const activeBtn = nav?.querySelector("button[data-active='true']");
    const indicator = nav?.querySelector("[data-sliding-indicator='true']");
    const stages = document.querySelectorAll("[class*='viewStage']");
    const br = activeBtn?.getBoundingClientRect();
    const ir = indicator?.getBoundingClientRect();
    const deltaY = br && ir ? Math.abs((ir.top + ir.height / 2) - (br.top + br.height / 2)) : 999;
    return {
      activeText: activeBtn?.textContent?.trim() || "",
      stageCount: stages.length,
      dir: stages[0]?.getAttribute("data-dir") || "",
      indicatorAligned: deltaY <= 4 && (ir?.height || 0) > 10,
      deltaY: Math.round(deltaY * 10) / 10,
    };
  });

  // 2b) Rapid PlayerBar popover open/close/mutual-switch (zero dual overlap, zero pointer-event blocking)
  const popTriggers = [
    "button[aria-label^='睡眠定时器']",
    "button[aria-label^='播放倍速']",
    "button[aria-label^='音频信号链路']",
    "button[aria-label^='音质档位']",
    "button[aria-label='播放列表']",
  ];
  let maxConcurrentOpenPopovers = 0;
  let closingPointerBlocked = false;
  for (let round = 0; round < 2; round += 1) {
    for (const sel of popTriggers) {
      await page.locator(sel).first().click();
      await page.waitForTimeout(60);
      const snap = await page.evaluate(() => {
        const pops = [
          ...document.querySelectorAll(
            "[class*='sleepPopover'], [class*='speedPopover'], [class*='qualityPopover'], [class*='queuePopover'], [role='dialog'][aria-label='音频信号链路']"
          ),
        ];
        const openCount = pops.filter((el) => el.getAttribute("data-state") !== "closing").length;
        const closingBlocked = pops.some(
          (el) => el.getAttribute("data-state") === "closing" && getComputedStyle(el).pointerEvents !== "none"
        );
        return { openCount, closingBlocked };
      });
      if (snap.openCount > maxConcurrentOpenPopovers) maxConcurrentOpenPopovers = snap.openCount;
      if (snap.closingBlocked) closingPointerBlocked = true;
    }
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(220);
  const popoversAfterEsc = await page.evaluate(
    () =>
      document.querySelectorAll(
        "[class*='sleepPopover'], [class*='speedPopover'], [class*='qualityPopover'], [class*='queuePopover'], [role='dialog'][aria-label='音频信号链路']"
      ).length
  );
  // Outside click check
  await page.locator("button[aria-label^='睡眠定时器']").first().click();
  await page.waitForTimeout(140);
  await page.mouse.click(260, 120);
  await page.waitForTimeout(220);
  const popoversAfterOutside = await page.locator("[class*='sleepPopover']").count();
  s.rapidPopovers = {
    maxConcurrentOpenPopovers,
    closingPointerBlocked,
    popoversAfterEsc,
    popoversAfterOutside,
  };

  // 2c) Rapid Modal open -> close -> reopen mid-exit -> Esc close (LoginModal & Cloud Match)
  const avatarBtn = page.locator("button[class*='avatarBtn']").first();
  await avatarBtn.click();
  await page.waitForSelector("[role='dialog'][aria-label='扫码登录网易云音乐']", { timeout: 4000 });
  await page.waitForTimeout(80);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(45); // Mid-exit!
  await avatarBtn.click(); // Reopen mid-exit!
  await page.waitForTimeout(180);
  const loginReopenedAlive = await page
    .locator("[role='dialog'][aria-label='扫码登录网易云音乐']")
    .count();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(220);
  const loginAfterFinalEsc = await page
    .locator("[role='dialog'][aria-label='扫码登录网易云音乐']")
    .count();
  s.rapidModal = { loginReopenedAlive, loginAfterFinalEsc };

  // 2d) Track-change cover crossfade (5 rapid Next clicks -> no residual stacked images, stable height)
  await navByText(page, "每日推荐");
  await page.waitForTimeout(240);
  const nextBtn = page.locator("button[aria-label='下一首']").first();
  const coverHeightBefore =
    (await page.locator("aside [class*='coverFrame']").first().boundingBox())?.height || 0;
  for (let i = 0; i < 5; i += 1) {
    await nextBtn.click();
    await page.waitForTimeout(70);
  }
  await page.waitForTimeout(360);
  const coverStats = await page.evaluate(() => {
    const pbImgs = document.querySelectorAll("footer [class*='coverFrame'] img").length;
    const lpImgs = document.querySelectorAll("aside [class*='coverFrame'] img").length;
    const lpHeight =
      document.querySelector("aside [class*='coverFrame']")?.getBoundingClientRect().height || 0;
    return { pbImgs, lpImgs, lpHeight };
  });
  s.coverCrossfade = {
    ...coverStats,
    heightStable: Math.abs(coverStats.lpHeight - coverHeightBefore) <= 1.5,
  };

  // 2e) 120-item virtual scroll in Downloads + tag edit preserves scrollTop
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, "nav=offline&demoOffline=120&demoLocal=1")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(300);
  const offlineVp = page.locator("[class*='offlineViewport']");
  await offlineVp.evaluate((el) => {
    el.scrollTop = 480;
  });
  await page.waitForTimeout(220);
  const scrollBefore = await offlineVp.evaluate((el) => el.scrollTop);
  await page.evaluate(() => {
    const vp = document.querySelector("[class*='offlineViewport']");
    if (!vp) return;
    const v = vp.getBoundingClientRect();
    const rows = [...document.querySelectorAll("[class*='offlineVirtualRow']")];
    const target = rows.find((row) => {
      const r = row.getBoundingClientRect();
      return r.top >= v.top + 4 && r.bottom <= v.bottom - 4;
    });
    const btn = target?.querySelector("button[aria-label^='编辑标签']");
    if (btn) btn.setAttribute("data-p24-edit", "1");
  });
  await page.locator("button[data-p24-edit='1']").first().click();
  const tagDlg = page.locator("[role='dialog'][aria-labelledby='offline-tag-modal-title']");
  await tagDlg.waitFor({ timeout: 4000 });
  await page.waitForFunction(() => {
    const input = document.querySelector("[role='dialog'] input");
    return input && !input.disabled && input.value.length > 0;
  });
  const titleInput = tagDlg.locator("input").first();
  const origTitle = await titleInput.inputValue();
  await titleInput.fill(`${origTitle} P24`);
  await tagDlg.locator("button", { hasText: "保存标签" }).click();
  await page.waitForFunction(
    () => !document.querySelector("[role='dialog'][aria-labelledby='offline-tag-modal-title']")
  );
  await page.waitForTimeout(220);
  const scrollAfter = await offlineVp.evaluate((el) => el.scrollTop);
  s.virtualScrollTagEdit = {
    scrollBefore,
    scrollAfter,
    preserved: Math.abs(scrollAfter - scrollBefore) <= 2,
  };

  // 2f) LyricPanel paused state: strictly 0 rAF ticks over 500ms after settling
  // (flat uses motion=ripple; ocean uses motion=calm so WebGL ocean loop is also idle)
  const pausedMotion = t.style === "ocean" ? "calm" : "ripple";
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, `pos=4800&playing=0&motion=${pausedMotion}`)}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(450);
  const pausedRafCount = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const orig = window.requestAnimationFrame.bind(window);
        let calls = 0;
        window.requestAnimationFrame = (cb) => {
          calls += 1;
          return orig(cb);
        };
        setTimeout(() => {
          window.requestAnimationFrame = orig;
          resolve(calls);
        }, 500);
      })
  );
  const bug01Paused = await inspectActiveLyric(page);

  // Playing at 1.5x speed: start near line onset (pos=600) so word-fill reliably advances & BUG-01 wordsSplit = 0
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, "pos=600&playing=1&motion=ripple")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(200);
  await page.locator("button[aria-label^='播放倍速']").first().click();
  await page.waitForTimeout(120);
  await page.locator("[role='option']", { hasText: "1.5x" }).first().click();
  await page.waitForTimeout(120);
  const fillA = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    if (!line) return 0;
    return [...line.querySelectorAll("[class*='ch']")].reduce(
      (sum, el) => sum + (parseFloat(el.style.getPropertyValue("--p")) || 0),
      0
    );
  });
  await page.waitForTimeout(380);
  const fillB = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    if (!line) return 0;
    return [...line.querySelectorAll("[class*='ch']")].reduce(
      (sum, el) => sum + (parseFloat(el.style.getPropertyValue("--p")) || 0),
      0
    );
  });
  const bug01Playing = await inspectActiveLyric(page);
  s.lyricCheck = {
    pausedRafCount,
    bug01PausedWordsSplit: bug01Paused.wordsSplit,
    bug01PlayingWordsSplit: bug01Playing.wordsSplit,
    speedFillBefore: Math.round(fillA * 10) / 10,
    speedFillAfter: Math.round(fillB * 10) / 10,
    advanced: fillB > fillA,
  };

  s.finalGlobal = await globalCheck(page);
  s.errors = errs;
  report.stress[t.id] = s;

  if (errs.length) report.errors.push(`stress/${t.id}: ${errs.join(" | ")}`);
  if (!s.rapidNav.indicatorAligned || s.rapidNav.stageCount !== 1) {
    report.errors.push(`stress/${t.id}: rapidNav failed ${JSON.stringify(s.rapidNav)}`);
  }
  if (
    s.rapidPopovers.maxConcurrentOpenPopovers > 1 ||
    s.rapidPopovers.closingPointerBlocked ||
    s.rapidPopovers.popoversAfterEsc !== 0 ||
    s.rapidPopovers.popoversAfterOutside !== 0
  ) {
    report.errors.push(`stress/${t.id}: rapidPopovers failed ${JSON.stringify(s.rapidPopovers)}`);
  }
  if (s.rapidModal.loginReopenedAlive !== 1 || s.rapidModal.loginAfterFinalEsc !== 0) {
    report.errors.push(`stress/${t.id}: rapidModal failed ${JSON.stringify(s.rapidModal)}`);
  }
  if (
    s.coverCrossfade.pbImgs !== 1 ||
    s.coverCrossfade.lpImgs !== 1 ||
    !s.coverCrossfade.heightStable
  ) {
    report.errors.push(`stress/${t.id}: coverCrossfade failed ${JSON.stringify(s.coverCrossfade)}`);
  }
  if (!s.virtualScrollTagEdit.preserved) {
    report.errors.push(
      `stress/${t.id}: virtualScrollTagEdit scroll jumped ${JSON.stringify(s.virtualScrollTagEdit)}`
    );
  }
  if (
    s.lyricCheck.pausedRafCount !== 0 ||
    s.lyricCheck.bug01PausedWordsSplit !== 0 ||
    s.lyricCheck.bug01PlayingWordsSplit !== 0 ||
    !s.lyricCheck.advanced
  ) {
    report.errors.push(`stress/${t.id}: lyricCheck failed ${JSON.stringify(s.lyricCheck)}`);
  }

  await context.close();
}

// 3) Motion tiers comparison: calm / ripple / vivid + OS prefers-reduced-motion: reduce
for (const cfg of [
  { id: "calm", motion: "calm", reduced: false },
  { id: "ripple", motion: "ripple", reduced: false },
  { id: "vivid", motion: "vivid", reduced: false },
  { id: "os-reduced", motion: "vivid", reduced: true },
]) {
  const { context, page, errs } = await openPage(SIZES[0], cfg.reduced);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(THEMES[0], `motion=${cfg.motion}&pos=2800&playing=0`)}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(260);
  const tokens = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      motion: document.documentElement.dataset.motion || "",
      durView: cs.getPropertyValue("--dur-view").trim(),
      durExit: cs.getPropertyValue("--dur-exit").trim(),
      durIndicator: cs.getPropertyValue("--dur-indicator").trim(),
      viewShift: cs.getPropertyValue("--motion-view-shift").trim(),
      press: cs.getPropertyValue("--motion-press").trim(),
    };
  });
  report.tiers[cfg.id] = { ...tokens, errors: errs };
  if (errs.length) report.errors.push(`tier/${cfg.id}: ${errs.join(" | ")}`);
  if (cfg.id === "calm" && tokens.viewShift !== "0px") {
    report.errors.push(`tier/calm: expected --motion-view-shift=0px, got ${tokens.viewShift}`);
  }
  if (cfg.id === "os-reduced" && tokens.durView !== "0ms") {
    report.errors.push(`tier/os-reduced: expected --dur-view=0ms, got ${tokens.durView}`);
  }
  await context.close();
}

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8");
await browser.close();
server.close();

console.log(JSON.stringify(report, null, 2));
if (report.errors.length > 0) {
  console.error(`Phase 24 verification FAILED with ${report.errors.length} error(s).`);
  process.exit(1);
}
console.log("Phase 24 verification PASSED (0 errors).");
