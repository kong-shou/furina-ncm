// Phase 21 — 4-theme visual review harness (before / after screenshots for 白昼剧场 / 星夜独舞 / 浅澜 / 深海).
// Usage: node scripts/visual-phase21.mjs --out=phase21_before [--themes=flat-shallows,ocean-deep] [--scenes=daily,offline]
import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const outArg = process.argv.find((a) => a.startsWith("--out="));
const OUT_NAME = outArg ? outArg.split("=")[1] : "phase21_before";
const OUT = path.join(ROOT, "visual-checks", OUT_NAME);
fs.mkdirSync(OUT, { recursive: true });

const themesArg = process.argv.find((a) => a.startsWith("--themes="));
const scenesArg = process.argv.find((a) => a.startsWith("--scenes="));
const ONLY_THEMES = themesArg ? themesArg.split("=")[1].split(",").filter(Boolean) : null;
const ONLY_SCENES = scenesArg ? new Set(scenesArg.split("=")[1].split(",").filter(Boolean)) : null;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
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
  { key: "flat-shallows", style: "flat", theme: "shallows", time: "day", weather: "clear" },
  { key: "flat-deep", style: "flat", theme: "deep", time: "night", weather: "starry" },
  { key: "ocean-shallows", style: "ocean", theme: "shallows", time: "day", weather: "clear" },
  { key: "ocean-deep", style: "ocean", theme: "deep", time: "night", weather: "starry" },
].filter((t) => !ONLY_THEMES || ONLY_THEMES.includes(t.key));

const browser = await chromium.launch({
  executablePath: exe,
  headless: true,
  args: ["--force-color-profile=srgb", "--hide-scrollbars", "--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"],
});

const report = { generatedAt: new Date().toISOString(), out: OUT_NAME, errors: [], scenes: {} };

function baseQuery(t) {
  return `style=${t.style}&theme=${t.theme}&time=${t.time}&weather=${t.weather}&motion=ripple`;
}

async function prepPage(page, url, settle = 460) {
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(settle);
  await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll("img")];
    await Promise.all(
      imgs.map((i) =>
        i.complete
          ? Promise.resolve()
          : new Promise((res) => {
              i.onload = res;
              i.onerror = res;
              setTimeout(res, 1500);
            })
      )
    );
  });
  await page.waitForTimeout(160);
}

async function snap(page, name) {
  await page.screenshot({ path: path.join(OUT, name), animations: "disabled" });
}

async function metrics(page) {
  return page.evaluate(() => {
    const out = { overflowX: [], smallTargets: [], wrapped: [] };
    const scope = [...document.querySelectorAll("main *, footer *, aside[aria-label='正在播放与歌词'] *")];
    for (const el of scope) {
      if (!(el instanceof HTMLElement)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || el.closest("[role='dialog']")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // Visible horizontal overflow where the element clips text without ellipsis
      if (el.scrollWidth > el.clientWidth + 2 && cs.overflowX === "visible" && el.children.length === 0) {
        out.overflowX.push({ cls: el.className?.toString?.().slice(0, 50), text: (el.textContent || "").slice(0, 30), sw: el.scrollWidth, cw: el.clientWidth });
      }
      if (el.tagName === "BUTTON" && r.height > 40 && (el.textContent || "").trim().length > 0 && el.closest("main")) {
        // Buttons taller than 40px inside main are suspicious unless they are cards / big CTAs
        const cls = el.className?.toString?.() || "";
        if (!/Card|cover|hero|playAll|primaryBtn|salon|qualityOption|empty/i.test(cls)) {
          out.wrapped.push({ cls: cls.slice(0, 60), text: (el.textContent || "").trim().slice(0, 36), h: Math.round(r.height), w: Math.round(r.width) });
        }
      }
    }
    return out;
  });
}

const SCENES = {
  daily: async (page, t) => {
    const f = `${t.key}--01-daily.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=daily`, t.style === "ocean" ? 700 : 460);
    await snap(page, f);
    return [f];
  },
  playlists: async (page, t) => {
    const f = `${t.key}--02-playlists.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=playlists`, t.style === "ocean" ? 700 : 460);
    await snap(page, f);
    return [f];
  },
  liked: async (page, t) => {
    const f = `${t.key}--03-liked-detail.png`;
    const f2 = `${t.key}--04-liked-backup-modal.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=liked`, t.style === "ocean" ? 700 : 460);
    await snap(page, f);
    await page.locator("main button", { hasText: "备份 / 恢复" }).first().click();
    await page.waitForTimeout(360);
    await snap(page, f2);
    return [f, f2];
  },
  playlistDetail: async (page, t) => {
    const f = `${t.key}--05-playlist-detail.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=playlists`, t.style === "ocean" ? 700 : 460);
    await page.locator("main div[class*='playlistCard']").nth(1).click();
    await page.waitForTimeout(520);
    await snap(page, f);
    return [f];
  },
  history: async (page, t) => {
    const files = [];
    const fCloud = `${t.key}--06-history-cloud.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=history`, t.style === "ocean" ? 700 : 520);
    await snap(page, fCloud);
    files.push(fCloud);
    await page.locator("main [role='tab']", { hasText: "听歌排行" }).first().click();
    await page.waitForTimeout(520);
    const fRank = `${t.key}--07-history-rank.png`;
    await snap(page, fRank);
    files.push(fRank);
    await page.locator("main [role='tab']", { hasText: "本机记录" }).first().click();
    await page.waitForTimeout(520);
    const fLocal = `${t.key}--08-history-local.png`;
    await snap(page, fLocal);
    files.push(fLocal);
    return files;
  },
  search: async (page, t) => {
    const f = `${t.key}--09-search.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=search`, t.style === "ocean" ? 700 : 460);
    const input = page.locator('main input[aria-label="搜索关键词"]');
    await input.click();
    await input.fill("枫丹");
    await page.waitForTimeout(260);
    await page.locator('main button[aria-label="搜索"]').first().click();
    await page.waitForTimeout(1300);
    await snap(page, f);
    return [f];
  },
  cloud: async (page, t) => {
    const f = `${t.key}--10-cloud.png`;
    const f2 = `${t.key}--11-cloud-match-modal.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=cloud`, t.style === "ocean" ? 700 : 460);
    await page.locator("main button", { hasText: "上传本地音频" }).first().click();
    await page.waitForTimeout(1400);
    await snap(page, f);
    await page.locator("main button[aria-label^='匹配曲库']").first().click();
    await page.waitForTimeout(420);
    await snap(page, f2);
    return [f, f2];
  },
  offline: async (page, t) => {
    const files = [];
    const f = `${t.key}--12-offline.png`;
    const f2 = `${t.key}--13-offline-dupes-modal.png`;
    const f3 = `${t.key}--14-offline-tagedit-modal.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=offline&demoLocal=1`, t.style === "ocean" ? 760 : 560);
    await page.locator('main [aria-label^="编辑标签"]').first().waitFor({ timeout: 8000 });
    await snap(page, f);
    files.push(f);
    await page.locator("main button", { hasText: /^查重$/ }).first().click();
    await page.waitForTimeout(520);
    await snap(page, f2);
    files.push(f2);
    await page.locator("button[aria-label='关闭重复曲目检测弹窗']").first().click();
    await page.waitForTimeout(220);
    await page.locator('main [aria-label^="编辑标签"]').first().click();
    await page.waitForTimeout(460);
    await snap(page, f3);
    files.push(f3);
    return files;
  },
  settings: async (page, t) => {
    const files = [];
    const fTop = `${t.key}--15-settings-top.png`;
    const fMid = `${t.key}--16-settings-eq.png`;
    const fEnd = `${t.key}--17-settings-bottom.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=settings`, t.style === "ocean" ? 760 : 520);
    await snap(page, fTop);
    files.push(fTop);
    await page.evaluate(() => {
      const eq = document.querySelector("main [aria-label*='EQ 频响曲线预览']");
      const body = document.querySelector("main div[class*='body']");
      if (eq && body) {
        const top = eq.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
        body.scrollTop = Math.max(0, top - 310);
      }
    });
    await page.waitForTimeout(300);
    await snap(page, fMid);
    files.push(fMid);
    await page.evaluate(() => {
      const body = document.querySelector("main div[class*='body']");
      if (body) body.scrollTop = body.scrollHeight;
    });
    await page.waitForTimeout(300);
    await snap(page, fEnd);
    files.push(fEnd);
    return files;
  },
  popovers: async (page, t) => {
    const files = [];
    const specs = [
      { label: "睡眠定时器", file: "18-popover-sleep.png" },
      { label: "播放倍速", file: "19-popover-speed.png" },
      { label: "音质档位", file: "20-popover-quality.png" },
      { label: "音频信号链路", file: "21-popover-signal.png" },
      { label: "播放列表", file: "22-popover-queue.png" },
    ];
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=daily`, t.style === "ocean" ? 700 : 460);
    for (const spec of specs) {
      const btn = page.locator(`footer button[aria-label^='${spec.label}']`).first();
      await btn.click();
      await page.waitForTimeout(320);
      const f = `${t.key}--${spec.file}`;
      await snap(page, f);
      files.push(f);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(120);
    }
    return files;
  },
  lyricStates: async (page, t) => {
    const files = [];
    const fJp = `${t.key}--23-lyric-jp.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=daily&demoLyric=jp`, t.style === "ocean" ? 700 : 460);
    await snap(page, fJp);
    files.push(fJp);
    const fInst = `${t.key}--24-lyric-instrumental.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=daily&demoLyric=instrumental`, t.style === "ocean" ? 700 : 460);
    await snap(page, fInst);
    files.push(fInst);
    const fLogin = `${t.key}--25-login-modal.png`;
    await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=0&nav=daily&login=1`, 520);
    await page.locator('[role="dialog"] img[alt="网易云音乐登录二维码"]').waitFor({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(320);
    await snap(page, fLogin);
    files.push(fLogin);
    return files;
  },
};

const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const pageErrors = [];
page.on("console", (m) => {
  if (m.type() === "error") pageErrors.push(m.text());
});
page.on("pageerror", (e) => pageErrors.push(String(e)));

for (const t of THEMES) {
  for (const [scene, fn] of Object.entries(SCENES)) {
    if (ONLY_SCENES && !ONLY_SCENES.has(scene)) continue;
    const before = pageErrors.length;
    try {
      const files = await fn(page, t);
      const m = await metrics(page);
      report.scenes[`${t.key}/${scene}`] = { files, errors: pageErrors.slice(before), ...m };
    } catch (err) {
      report.scenes[`${t.key}/${scene}`] = { error: String(err), errors: pageErrors.slice(before) };
      console.error(`FAILED ${t.key}/${scene}: ${err}`);
    }
  }
}

// Narrow 1024×720 spot checks
if (!ONLY_SCENES || ONLY_SCENES.has("narrow")) {
  await page.setViewportSize({ width: 1024, height: 720 });
  for (const t of THEMES) {
    const checks = [
      { name: "n1-daily", q: `&pos=6200&playing=1&nav=daily` },
      { name: "n2-liked", q: `&pos=6200&playing=1&nav=liked` },
      { name: "n3-offline", q: `&pos=6200&playing=1&nav=offline&demoLocal=1` },
      { name: "n4-settings", q: `&pos=6200&playing=1&nav=settings` },
    ];
    for (const c of checks) {
      try {
        await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}${c.q}`, t.style === "ocean" ? 760 : 520);
        if (c.name === "n3-offline") {
          await page.locator('main [aria-label^="编辑标签"]').first().waitFor({ timeout: 8000 }).catch(() => {});
        }
        const f = `${t.key}--${c.name}-1024.png`;
        await snap(page, f);
        const m = await metrics(page);
        report.scenes[`${t.key}/${c.name}`] = { files: [f], ...m };
      } catch (err) {
        report.scenes[`${t.key}/${c.name}`] = { error: String(err) };
        console.error(`FAILED narrow ${t.key}/${c.name}: ${err}`);
      }
    }
    // narrow queue popover check
    try {
      await prepPage(page, `http://127.0.0.1:${port}/?${baseQuery(t)}&pos=6200&playing=1&nav=daily`, t.style === "ocean" ? 760 : 520);
      await page.locator("footer button[aria-label='播放列表']").first().click();
      await page.waitForTimeout(300);
      const f = `${t.key}--n5-queue-1024.png`;
      await snap(page, f);
      report.scenes[`${t.key}/n5-queue`] = { files: [f] };
    } catch (err) {
      report.scenes[`${t.key}/n5-queue`] = { error: String(err) };
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

report.errors = pageErrors;
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(`Captured ${Object.keys(report.scenes).length} scene groups → ${OUT}`);
if (pageErrors.length) console.log("PAGE ERRORS:", pageErrors.slice(0, 10));

await browser.close();
server.close();