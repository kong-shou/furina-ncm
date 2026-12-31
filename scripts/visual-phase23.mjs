import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "visual-checks", "phase23");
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
const report = { generatedAt: new Date().toISOString(), combos: {}, interactions: {}, errors: [] };

function baseQuery(t, extra = "") {
  return `/?style=${t.style}&theme=${t.theme}&time=${t.time}${extra ? `&${extra}` : ""}`;
}

async function openPage(size) {
  const context = await browser.newContext({ viewport: { width: size.w, height: size.h } });
  const page = await context.newPage();
  const errs = [];
  page.on("console", (m) => {
    if (m.type() === "error") errs.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => errs.push(`pageerror: ${String(e)}`));
  return { context, page, errs };
}

function inspectActiveLyric(page) {
  return page.evaluate(() => {
    const hasClass = (el, name) => (el.getAttribute("class") || "").split(/\s+/).some((c) => c.includes(name));
    const line = document.querySelector("[class*='line'][data-state='active']");
    if (!line) return { found: false };
    const main = [...line.querySelectorAll("p")].find((p) => hasClass(p, "main"));
    if (!main) return { found: false };
    const words = [...main.querySelectorAll("[class*='word']")];
    const notes = [...line.querySelectorAll("[class*='note']")].filter((n) => n.getBoundingClientRect().width > 0);
    const mainRect = main.getBoundingClientRect();
    const wordInfo = words.map((w) => {
      const r = w.getBoundingClientRect();
      const chars = [...w.querySelectorAll("span")].filter((s) => !hasClass(s, "note"));
      const charRects = chars.map((c) => c.getBoundingClientRect());
      const tops = charRects.map((cr) => Math.round(cr.top * 10) / 10);
      const maxTopSpread = tops.length ? Math.max(...tops) - Math.min(...tops) : 0;
      return {
        kind: w.dataset.tokenKind || "",
        text: w.textContent || "",
        rectCount: w.getClientRects().length,
        width: Math.round(r.width * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        left: Math.round(r.left * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        maxTopSpread: Math.round(maxTopSpread * 10) / 10,
        insideMain: r.left >= mainRect.left - 1.5 && r.right <= mainRect.right + 1.5,
      };
    });
    const noteInfo = notes.map((n) => {
      const nr = n.getBoundingClientRect();
      const word = n.closest("[class*='word']");
      const wr = word?.getBoundingClientRect();
      return {
        text: n.textContent || "",
        width: Math.round(nr.width * 10) / 10,
        height: Math.round(nr.height * 10) / 10,
        top: Math.round(nr.top * 10) / 10,
        bottom: Math.round(nr.bottom * 10) / 10,
        left: Math.round(nr.left * 10) / 10,
        right: Math.round(nr.right * 10) / 10,
        insideWord: !!word && nr.left >= wr.left - 1.5 && nr.right <= wr.right + 1.5,
        wordIndex: word ? words.indexOf(word) : -1,
        sameTopAsWord: !!word && Math.abs(nr.top - wr.top) <= 6,
        withinWordBottom: !!word && nr.bottom <= wr.bottom + 1.5,
      };
    });
    const distinctTops = [...new Set(wordInfo.map((w) => Math.round(w.top)))];
    return {
      found: true,
      text: (main.textContent || "").replace(/\u00a0/g, " ").trim(),
      lineHeight: Math.round(mainRect.height * 10) / 10,
      wordCount: words.length,
      wrapLines: distinctTops.length,
      wordsSplit: wordInfo.filter((w) => w.maxTopSpread > 1.5 || !w.insideMain),
      wordInfo,
      noteInfo,
      mainRect: {
        left: Math.round(mainRect.left),
        right: Math.round(mainRect.right),
        top: Math.round(mainRect.top),
        bottom: Math.round(mainRect.bottom),
      },
    };
  });
}

async function globalCheck(page) {
  return page.evaluate(() => {
    const brokenImages = [...document.querySelectorAll("img")]
      .filter((i) => !i.complete || i.naturalWidth === 0)
      .map((i) => i.currentSrc || i.src);
    const backdrop = [...document.querySelectorAll("*")]
      .filter((el) => {
        const cs = getComputedStyle(el);
        return (
          (cs.backdropFilter && cs.backdropFilter !== "none") ||
          (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== "none")
        );
      })
      .map((el) => `${el.tagName}.${String(el.className).slice(0, 40)}`);
    const rootOverflow = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth;
    const wraps = [...document.querySelectorAll("[class*='wrap']")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          cls: String(el.className).slice(0, 40),
          overflowX: Math.round(el.scrollWidth - el.clientWidth),
          left: Math.round(r.left),
          right: Math.round(r.right - window.innerWidth),
        };
      })
      .filter((x) => x.overflowX > 1 || x.right > 2 || x.left < -2);
    const footer = document.querySelector("footer");
    const footerRect = footer?.getBoundingClientRect() ?? null;
    const footerOut = footerRect
      ? {
          left: Math.round(footerRect.left),
          right: Math.round(footerRect.right - window.innerWidth),
          bottom: Math.round(footerRect.bottom - window.innerHeight),
        }
      : null;
    return { brokenImages, backdrop, rootOverflow, wraps, footerOut };
  });
}

for (const t of THEMES) {
  for (const size of SIZES) {
    const key = `${t.id}@${size.w}x${size.h}`;
      const { context, page, errs } = await openPage(size);
      const combo = { errors: errs, lyricFr: null, lyricJp: null, lyricInstrumental: null, global: null };

      // --- BUG-01 French active line (pos=6200 lands on "Ah, si je pouvais vivre dans l'eau")
      await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=6200&playing=1")}`, {
        waitUntil: "networkidle",
      });
      await page.waitForTimeout(420);
      combo.lyricFr = await inspectActiveLyric(page);
      await page.screenshot({ path: path.join(OUT, `bug01_fr_${t.id}_${size.w}x${size.h}.png`) });
      combo.global = await globalCheck(page);

      // --- Japanese ruby line
      await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=2000&playing=1&demoLyric=jp")}`, {
        waitUntil: "networkidle",
      });
      await page.waitForTimeout(360);
      combo.lyricJp = await inspectActiveLyric(page);
      combo.lyricJpPhonetic = await page.evaluate(() => {
        const line = document.querySelector("[class*='line'][data-state='active']");
        const ph = line?.querySelector("[class*='phonetic']");
        return { text: ph?.textContent || "", visible: !!ph && ph.getBoundingClientRect().height > 0 };
      });
      if (size.w === 1280) {
        await page.screenshot({ path: path.join(OUT, `lyric_jp_${t.id}_${size.w}x${size.h}.png`) });
      }

      // --- Instrumental line
      await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=2000&playing=1&demoLyric=instrumental")}`, {
        waitUntil: "networkidle",
      });
      await page.waitForTimeout(260);
      combo.lyricInstrumental = await page.evaluate(() => ({
        text: document.body.innerText.includes("纯音乐，请欣赏"),
        emptyCard: !!document.querySelector("[class*='instrumentalCard']"),
      }));

      report.combos[key] = combo;
      await context.close();
    }
  }

// ---- interaction checks (run on every theme at both sizes) ----
async function navByText(page, text) {
  await page.locator("nav[aria-label='主导航'] button", { hasText: text }).first().click();
}

async function currentTitle(page) {
  return page.evaluate(() => {
    const el = document.querySelector("footer [class*='nowPlaying'] [class*='title']");
    return el?.textContent?.trim() || "";
  });
}

async function runInteractions(t, size) {
  const key = `${t.id}@${size.w}x${size.h}`;
  const { context, page, errs } = await openPage(size);
  const out = { errors: errs };

  // 1) Playlist: scroll to bottom, filter -> double-click plays clicked track; batch Enter toggles not plays; filter reset on switch.
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "nav=playlists")}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(240);
  await page.locator("[class*='playlistCard']", { hasText: "水线之上的微风" }).first().click();
  await page.waitForTimeout(220);
  const viewport = page.locator("[class*='viewport']").first();
  await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(200);
  const filterInput = page.locator("input[aria-label='筛选歌单内曲目']");
  await filterInput.fill("Adieu");
  await page.waitForTimeout(320);
  const playlistRow = page.locator("[class*='row'][tabindex='0']").first();
  out.playlistFilteredText = (await playlistRow.textContent())?.trim() || "";
  out.playlistFilteredVisible = await playlistRow.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const vp = el.closest("[class*='viewport']")?.getBoundingClientRect();
    return !!vp && r.top >= vp.top - 1 && r.bottom <= vp.bottom + 1 && r.height > 0;
  });
  await playlistRow.dblclick();
  await page.waitForTimeout(220);
  out.playlistAfterDblClickTitle = await currentTitle(page);

  // Batch mode Enter on focused row must toggle checkbox, not start playback.
  await page.locator("button", { hasText: "多选下载" }).first().click();
  await page.waitForTimeout(120);
  const beforeBatchTitle = await currentTitle(page);
  const batchRow = page.locator("[class*='row'][data-batch='true']").first();
  await batchRow.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(120);
  out.playlistBatchCheckbox = await batchRow.locator("input[type='checkbox']").isChecked();
  out.playlistBatchTitleUnchanged = (await currentTitle(page)) === beforeBatchTitle;
  // Enter while focused on inner play button must not duplicate row action; just verify no crash and player title stable.
  // Switch away to liked then back to playlists: filter state must reset.
  await navByText(page, "我喜欢");
  await page.waitForTimeout(160);
  await navByText(page, "收藏夹");
  await page.waitForTimeout(220);
  if ((await page.locator("[class*='playlistCard']").count()) > 0) {
    await page.locator("[class*='playlistCard']", { hasText: "水线之上的微风" }).first().click();
    await page.waitForTimeout(220);
  }
  out.playlistFilterReset = (await page.locator("input[aria-label='筛选歌单内曲目']").inputValue()) === "";
  out.playlistBatchReset = (await page.locator("[class*='row'][data-batch='true']").count()) === 0;

  // 2) Offline virtualized list: bulk fixture 120 rows, scroll bottom, filter to one, verify visible & double-click plays right track.
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, "nav=offline&demoOffline=120&demoLocal=1")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(320);
  const offlineVp = page.locator("[class*='offlineViewport']");
  out.offlineRowCountTotal = await page.locator("[class*='offlineVirtualRow']").count();
  await offlineVp.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(260);
  out.offlineScrolledRowsMounted = await page.locator("[class*='offlineVirtualRow']").count();
  const offlineInput = page.locator("input[aria-label='筛选离线曲目']");
  await offlineInput.fill("073");
  await page.waitForTimeout(320);
  const offlineRows = page.locator("[class*='offlineVirtualRow']");
  out.offlineFilteredRows = await offlineRows.count();
  out.offlineFilteredText = (await offlineRows.first().textContent())?.trim() || "";
  out.offlineFilteredVisible = await offlineRows.first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const vp = el.closest("[class*='offlineViewport']")?.getBoundingClientRect();
    return !!vp && r.top >= vp.top - 1 && r.bottom <= vp.bottom + 1 && r.height > 0;
  });
  await offlineRows.first().dblclick();
  await page.waitForTimeout(240);
  out.offlineAfterDblClickTitle = await currentTitle(page);
  await offlineInput.fill("不存在的曲目xyz");
  await page.waitForTimeout(180);
  out.offlineEmptyState = (await page.locator("[class*='empty']").filter({ hasText: "没有匹配的离线曲目" }).count()) > 0;
  await offlineInput.fill("");
  await page.waitForTimeout(280);
  out.offlineRowsAfterClear = await page.locator("[class*='offlineVirtualRow']").count();

  // Saving a tag edit from a scrolled virtual list must keep the scroll offset
  // and update the row in place (no jump-to-top, no stale title/height).
  await offlineVp.evaluate((el) => {
    el.scrollTop = 420;
  });
  await page.waitForTimeout(260);
  const offlineScrollBeforeEdit = await offlineVp.evaluate((el) => el.scrollTop);
  // Pick a row that is actually visible inside the viewport (not an overscan row
  // above it) so Playwright's auto-scroll cannot mask or cause a scroll jump.
  const markedVisible = await page.evaluate(() => {
    const vp = document.querySelector("[class*='offlineViewport']");
    if (!vp) return false;
    const v = vp.getBoundingClientRect();
    const rows = [...document.querySelectorAll("[class*='offlineVirtualRow']")];
    const target = rows.find((row) => {
      const r = row.getBoundingClientRect();
      return r.top >= v.top + 4 && r.bottom <= v.bottom - 4;
    });
    const btn = target?.querySelector("button[aria-label^='编辑标签']");
    if (!btn) return false;
    target.setAttribute("data-phase23-target-row", "1");
    btn.setAttribute("data-phase23-edit-target", "1");
    return true;
  });
  const rowEditTarget = page.locator("button[data-phase23-edit-target='1']").first();
  const rowHeightBeforeEdit = (await page.locator("[data-phase23-target-row='1']").boundingBox())?.height || 0;
  await rowEditTarget.click();
  const tagDialog = page.locator("[role='dialog'][aria-labelledby='offline-tag-modal-title']");
  await tagDialog.waitFor();
  await page.waitForFunction(() => {
    const input = document.querySelector("[role='dialog'] input");
    return input && !input.disabled && input.value.length > 0;
  });
  const titleInput = tagDialog.locator("input").first();
  const origOfflineTitle = await titleInput.inputValue();
  await titleInput.fill(`${origOfflineTitle} 加固`);
  await tagDialog.locator("button", { hasText: "保存标签" }).click();
  await page.waitForFunction(() => !document.querySelector("[role='dialog'][aria-labelledby='offline-tag-modal-title']"));
  await page.waitForTimeout(240);
  const savedRow = page.locator("[class*='offlineVirtualRow']", { hasText: `${origOfflineTitle} 加固` });
  await savedRow.first().waitFor({ timeout: 3000 });
  out.offlineTagSave = {
    markedVisible,
    rowStillPresent: await savedRow.count(),
    noticeShown: await page.locator("[role='status']", { hasText: "已写回标签" }).count() > 0,
    scrollBefore: offlineScrollBeforeEdit,
    scrollAfter: await offlineVp.evaluate((el) => el.scrollTop),
    heightBefore: rowHeightBeforeEdit,
    heightAfter: (await savedRow.first().boundingBox())?.height || 0,
    textUpdated: (await savedRow.first().innerText()).includes("加固"),
  };

  // Lazy modals: tag edit (Esc + backdrop), duplicates (Esc + backdrop), playlist backup (Esc + backdrop)
  const editBtn = page.locator("button[aria-label^='编辑标签']").first();
  await editBtn.click();
  await page.waitForSelector("[role='dialog']");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(160);
  out.tagModalEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await editBtn.click();
  await page.waitForSelector("[role='dialog']");
  const tagOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
  await tagOverlay.click({ position: { x: 4, y: 4 } });
  await page.waitForTimeout(160);
  out.tagModalBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;

  await page.locator("button", { hasText: "查重" }).first().click();
  const dupDialog = page.locator("[role='dialog']").filter({ hasText: "重复曲目" });
  await dupDialog.waitFor({ timeout: 5000 });
  await page.waitForTimeout(220);
  out.duplicatesOpen = await dupDialog.count();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  out.duplicatesEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await page.locator("button", { hasText: "查重" }).first().click();
  await dupDialog.waitFor({ timeout: 5000 });
  await page.waitForTimeout(220);
  const dupOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
  await dupOverlay.click({ position: { x: 4, y: 4 } });
  await page.waitForTimeout(180);
  out.duplicatesBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;

  await navByText(page, "收藏夹");
  await page.waitForTimeout(200);
  await page.locator("[class*='playlistCard']", { hasText: "水线之上的微风" }).first().click();
  await page.waitForTimeout(220);
  await page.locator("button", { hasText: "备份 / 恢复" }).first().click();
  await page.waitForSelector("[role='dialog']");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(180);
  out.backupEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await page.locator("button", { hasText: "备份 / 恢复" }).first().click();
  await page.waitForSelector("[role='dialog']");
  const backupOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
  await backupOverlay.click({ position: { x: 4, y: 4 } });
  await page.waitForTimeout(180);
  out.backupBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;

  // 2b) LyricPanel rAF gating: paused seek, paused delayed lyric-updated, speed change while playing, vocal<->instrumental
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=1000&playing=0")}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(360);
  out.rafPausedInitialLine = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    return line?.textContent?.trim() || "";
  });
  const progress = page.locator("[role='slider'][aria-label^='播放进度']");
  const progressBox = await progress.boundingBox();
  if (progressBox) {
    await progress.click({ position: { x: Math.max(2, progressBox.width * 0.1), y: progressBox.height / 2 } });
  }
  await page.waitForTimeout(420);
  out.rafPausedSeekLine = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    return line?.textContent?.trim() || "";
  });
  out.rafPausedSeekActiveCount = await page.locator("[class*='line'][data-state='active']").count();

  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=1000&playing=0&lateLyric=jp")}`, {
    waitUntil: "networkidle",
  });
  await page.waitForTimeout(980);
  out.rafPausedLateLyric = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    const ph = line?.querySelector("[class*='phonetic']");
    const ch = line?.querySelector("[class*='ch']");
    return {
      text: line?.textContent?.trim() || "",
      phonetic: ph?.textContent || "",
      firstFill: ch?.style.getPropertyValue("--p") || "",
    };
  });

  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=6200&playing=1")}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(320);
  out.rafSpeedBeforeLine = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    return line?.textContent?.trim() || "";
  });
  await page.locator("button[aria-label^='播放倍速']").click();
  await page.waitForTimeout(120);
  const speedOption = page.locator("[role='dialog'][aria-label='调整播放倍速'] [role='option']", { hasText: "1.5" }).first();
  if ((await speedOption.count()) > 0) {
    await speedOption.click();
  } else {
    await page.locator("[role='dialog'][aria-label='调整播放倍速'] [role='option']").nth(1).click();
  }
  await page.waitForTimeout(180);
  out.rafSpeedLabel = await page.locator("button[aria-label^='播放倍速']").getAttribute("aria-label");
  const sweepSum = () =>
    page.evaluate(() => {
      const line = document.querySelector("[class*='line'][data-state='active']");
      if (!line) return { text: "", sum: 0 };
      const chs = [...line.querySelectorAll("[class*='ch']")];
      const sum = chs.reduce((acc, el) => acc + (parseFloat(el.style.getPropertyValue("--p")) || 0), 0);
      return { text: line.textContent?.trim() || "", sum: Math.round(sum * 100) / 100 };
    });
  const fillA = await sweepSum();
  await page.waitForTimeout(360);
  const fillB = await sweepSum();
  out.rafSpeedAdvanced = { before: fillA.sum, after: fillB.sum, text: fillB.text };
  await page.keyboard.press("Escape");

  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=1000&playing=1&demoLyric=instrumental")}`, {
    waitUntil: "networkidle",
  });
  await page.waitForTimeout(320);
  out.rafInstrumentalCard = await page.locator("[class*='instrumentalCard']").count();
  await page.locator("button[aria-label='下一首']").click();
  await page.waitForTimeout(1200);
  out.rafVocalAfterSwitch = await page.evaluate(() => {
    const line = document.querySelector("[class*='line'][data-state='active']");
    return {
      card: document.querySelectorAll("[class*='instrumentalCard']").length,
      line: line?.textContent?.trim() || "",
    };
  });

  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "pos=2000&playing=1&demoLyric=jp&lateLyric=instrumental")}`, {
    waitUntil: "networkidle",
  });
  await page.waitForTimeout(1000);
  out.rafLateInstrumental = {
    card: await page.locator("[class*='instrumentalCard']").count(),
    activeLines: await page.locator("[class*='line'][data-state='active']").count(),
  };

  // 3) Player popovers: signal path lazy popover, sleep timer; Esc / outside click closes.
  await page.locator("button[aria-label^='音频信号链路']").click();
  await page.waitForSelector("[role='dialog'][aria-label='音频信号链路']", { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(260);
  out.signalPopoverOpen = await page.locator("[role='dialog']").filter({ hasText: "音频信号链路" }).count();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(140);
  out.signalPopoverEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await page.locator("button[aria-label^='睡眠定时器']").click();
  await page.waitForTimeout(160);
  out.sleepPopoverOpen = await page.locator("[role='dialog'][aria-label='睡眠定时器']").count();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(140);
  out.sleepPopoverEscClosed = (await page.locator("[role='dialog'][aria-label='睡眠定时器']").count()) === 0;

  // 4) Lazy login modal via URL, Esc + backdrop close
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "login=1")}`, { waitUntil: "networkidle" });
  await page.waitForSelector("[role='dialog'][aria-label='扫码登录网易云音乐']");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(160);
  out.loginEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "login=1")}`, { waitUntil: "networkidle" });
  await page.waitForSelector("[role='dialog'][aria-label='扫码登录网易云音乐']");
  const loginOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
  const loginOverlayBox = await loginOverlay.boundingBox();
  if (loginOverlayBox && loginOverlayBox.width > 20) {
    await loginOverlay.click({ position: { x: 4, y: 4 } });
  } else {
    await page.keyboard.press("Escape");
  }
  await page.waitForTimeout(180);
  out.loginBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;

  // 4b) Cloud drive match modal (Esc + backdrop) and rapid sidebar module switching.
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "nav=cloud")}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(320);
  const cloudMatchBtn = page.locator("button[aria-label^='匹配曲库']").first();
  out.cloudMatchButtonCount = await page.locator("button[aria-label^='匹配曲库']").count();
  if ((await cloudMatchBtn.count()) > 0) {
    await cloudMatchBtn.click();
    await page.waitForSelector("[role='dialog'][aria-label='匹配曲库']", { timeout: 4000 });
    await page.waitForTimeout(220);
    out.cloudMatchEscClosed = false;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(180);
    out.cloudMatchEscClosed = (await page.locator("[role='dialog']").count()) === 0;
    await cloudMatchBtn.click();
    await page.waitForSelector("[role='dialog'][aria-label='匹配曲库']");
    const cloudOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
    await cloudOverlay.click({ position: { x: 4, y: 4 } });
    await page.waitForTimeout(180);
    out.cloudMatchBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;
  }
  const navLabels = ["我喜欢", "收藏夹", "最近播放", "下载管理", "音乐云盘", "搜索", "个性化", "每日推荐"];
  for (const label of navLabels) {
    await navByText(page, label);
  }
  await page.waitForTimeout(280);
  out.rapidNavFinalActive = (await page.locator("nav[aria-label='主导航'] button[data-active='true']").textContent())?.trim() || "";
  out.rapidNavOverlayCount = await page.locator("[role='dialog']").count();

  // 5) Settings: open lazy audio diagnostics (Esc + backdrop), reset defaults restores several fields.
  await page.goto(`http://127.0.0.1:${port}${baseQuery(t, "nav=settings")}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(320);
  const diagTrigger = page.locator("button", { hasText: "打开排查向导" }).first();
  await diagTrigger.scrollIntoViewIfNeeded();
  await diagTrigger.click();
  await page.waitForSelector("[role='dialog'][aria-label='音频无声快速排查与诊断导出']", { timeout: 4000 });
  await page.waitForTimeout(220);
  out.diagOpen = await page.locator("[role='dialog'][aria-label='音频无声快速排查与诊断导出']").count();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(160);
  out.diagEscClosed = (await page.locator("[role='dialog']").count()) === 0;
  await diagTrigger.click();
  await page.waitForSelector("[role='dialog'][aria-label='音频无声快速排查与诊断导出']");
  const diagOverlay = page.locator("[class*='overlay']").filter({ has: page.locator("[role='dialog']") }).first();
  await diagOverlay.click({ position: { x: 4, y: 4 } });
  await page.waitForTimeout(160);
  out.diagBackdropClosed = (await page.locator("[role='dialog']").count()) === 0;

  // Mutate settings via real controls (switch to ocean + deep theme), then Reset must restore flat/shallows.
  const styleNow = await page.evaluate(() => document.documentElement.dataset.style || "");
  if (styleNow !== "ocean") {
    await page.locator("[role='group'][aria-label='视觉风格'] button", { hasText: "实时水波光学" }).click();
    await page.waitForTimeout(220);
  }
  const themeGroup = page.locator("[role='group'][aria-label='水深主题']");
  if (await themeGroup.count()) {
    await themeGroup.locator("button", { hasText: "深海" }).click();
    await page.waitForTimeout(220);
  }
  const themeBeforeReset = await page.evaluate(() => document.documentElement.dataset.theme || "");
  const styleBeforeReset = await page.evaluate(() => document.documentElement.dataset.style || "");
  await page.locator("footer button", { hasText: "恢复默认" }).first().click();
  await page.waitForTimeout(320);
  out.resetTheme = await page.evaluate(() => document.documentElement.dataset.theme || "");
  out.resetStyle = await page.evaluate(() => document.documentElement.dataset.style || "");
  out.beforeReset = { theme: themeBeforeReset, style: styleBeforeReset };
  out.resetFooter = (await page.locator("footer [class*='footerStatus']").first().textContent())?.trim() || "";

  // 6) Search anti-duplicate: submit then switch tab and back within 1.2s must still render song results.
  await navByText(page, "搜索");
  await page.waitForTimeout(220);
  const searchInput = page.locator("input[aria-label='搜索关键词']").first();
  await searchInput.fill("枫丹");
  await searchInput.press("Enter");
  await page.waitForTimeout(360);
  const tabs = page.locator("[role='tab']");
  await tabs.nth(1).click();
  await page.waitForTimeout(120);
  await tabs.nth(0).click();
  await page.waitForTimeout(420);
  out.searchSongRowsAfterTabFlip = await page.locator("[class*='songRow'], [class*='resultRow'], [class*='trackRow']").count();
  out.searchTextAfterTabFlip = (await page.locator("main").first().innerText()).slice(0, 180);

  // 7) Ocean <-> flat repeated toggle: no console errors, exactly expected canvases.
  await navByText(page, "个性化");
  await page.waitForTimeout(260);
  const oceanBtn = page.locator("button", { hasText: "实时水波光学" }).first();
  const flatBtn = page.locator("button", { hasText: "扁平二次元" }).first();
  out.oceanToggleCanvases = [];
  for (let i = 0; i < 4; i += 1) {
    await oceanBtn.click();
    await page.waitForTimeout(260);
    out.oceanToggleCanvases.push(await page.locator("canvas").count());
    await flatBtn.click();
    await page.waitForTimeout(220);
    out.oceanToggleCanvases.push(await page.locator("canvas").count());
  }
  out.finalGlobal = await globalCheck(page);
  await page.screenshot({ path: path.join(OUT, `interactions_${key}.png`) });

  report.interactions[key] = out;
  await context.close();
}

for (const t of THEMES) {
  for (const size of SIZES) {
    await runInteractions(t, size);
  }
}

for (const [key, combo] of Object.entries(report.combos)) {
  if (combo.errors.length) report.errors.push(`${key}: ${combo.errors.join(" | ")}`);
}
for (const [key, inter] of Object.entries(report.interactions)) {
  if (inter.errors.length) report.errors.push(`${key}: ${inter.errors.join(" | ")}`);
}

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ errors: report.errors, comboSummary: Object.fromEntries(Object.entries(report.combos).map(([k, v]) => [k, { fr: v.lyricFr?.text, wrap: v.lyricFr?.wrapLines, split: v.lyricFr?.wordsSplit?.length, notes: v.lyricFr?.noteInfo, global: v.global }])), interactionSummary: report.interactions }, null, 2));

await browser.close();
server.close();
process.exit(report.errors.length ? 1 : 0);