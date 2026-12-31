import { chromium } from "playwright-core";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "visual-checks", "phase25");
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
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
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
// ~30% progress on the demo track so played / unplayed bar split is visible like the reference.
const PLAY_QUERY = "pos=68000&playing=1&motion=ripple";

const browser = await chromium.launch({ executablePath: exe, headless: true });
const report = {
  generatedAt: new Date().toISOString(),
  matrix: {},
  pause: {},
  gating: {},
  settingsRow: {},
  motionTiers: {},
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
    const brokenImages = [...document.querySelectorAll("img")].filter(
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

/** Non-transparent pixel statistics for a spectrum canvas (getImageData). */
async function canvasStats(page, selector) {
  return page.evaluate((sel) => {
    const c = document.querySelector(sel);
    if (!c) return { present: false };
    const ctx = c.getContext("2d");
    if (!ctx || c.width === 0 || c.height === 0) return { present: true, drawn: false };
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let visible = 0;
    let strong = 0;
    for (let i = 3; i < data.length; i += 4) {
      const a = data[i];
      if (a > 3) visible += 1;
      if (a > 120) strong += 1;
    }
    return {
      present: true,
      drawn: visible > 20,
      visiblePixels: visible,
      strongPixels: strong,
      width: c.width,
      height: c.height,
      state: c.dataset.state || "",
    };
  }, selector);
}

/** Footprint / geometry of all Phase 25 spectrum surfaces relative to their hosts. */
async function spectrumGeometry(page) {
  return page.evaluate(() => {
    const round = (n) => Math.round(n * 10) / 10;
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    const panel = document.querySelector("aside[aria-label='正在播放与歌词']");
    const stage = document.querySelector("aside [class*='coverStage']");
    const pulse = document.querySelector("aside [class*='coverPulse']");
    const frame = document.querySelector("aside [class*='coverFrame']");
    const title = document.querySelector("aside [class*='trackTitle']");
    const ring = document.querySelector("canvas[data-spectrum-canvas='ring']");
    const footer = document.querySelector("footer[data-spectrum]");
    const transport = document.querySelector("footer[data-spectrum] [class*='transport']");
    const trackWrap = document.querySelector("footer[data-spectrum] [class*='progressTrackWrap']");
    const track = document.querySelector("footer[data-spectrum] [class*='progressTrack']:not([class*='progressTrackWrap'])");
    const bar = document.querySelector("canvas[data-spectrum-canvas='playerbar']");
    const wave = document.querySelector("canvas[data-spectrum-canvas='bar-wave']");
    const playBtn = document.querySelector("button[aria-label='暂停'], button[aria-label='播放']");
    const rings = playBtn ? [...playBtn.querySelectorAll("[class*='playRippleRing']")] : [];

    const p = rect(panel);
    const s = rect(stage);
    const f = rect(frame);
    const t = rect(title);
    const r = rect(ring);
    const ft = rect(footer);
    const tr = rect(transport);
    const w = rect(trackWrap);
    const tk = rect(track);
    const lineTop = tk && track ? tk.top + (track.dataset.flat === "true" ? 9 : 5.5) : 0;
    const b = rect(bar);
    const wv = rect(wave);
    const pb = rect(playBtn);

    const within = (inner, outer, pad = 0.6) =>
      !!inner &&
      !!outer &&
      inner.left >= outer.left - pad &&
      inner.right <= outer.right + pad &&
      inner.top >= outer.top - pad &&
      inner.bottom <= outer.bottom + pad;

    const ringCanvas = {
      present: !!ring,
      rect: r,
      stageRect: s,
      frameRect: f,
      insidePanel: within(r, p),
      insideStage: within(r, s),
      clearOfTitle: !!(r && t) && r.bottom <= t.top + 0.5,
      frameCenteredInStage:
        !!(f && s) &&
        Math.abs((f.left + f.right) / 2 - (s.left + s.right) / 2) <= 1 &&
        Math.abs((f.top + f.bottom) / 2 - (s.top + s.bottom) / 2) <= 1,
      paddingLeft: f && r ? round(f.left - r.left) : 0,
      paddingTop: f && r ? round(f.top - r.top) : 0,
      pulsePresent: !!pulse,
    };

    const barCanvas = {
      present: !!bar,
      rect: b,
      trackRect: tk,
      wrapRect: w,
      insideFooter: within(b, ft),
      insideTransport: within(b, tr),
      spansTrackWidth:
        !!(b && tk) && Math.abs(b.left - tk.left) <= 1.2 && Math.abs(b.right - tk.right) <= 1.2,
      lineTop: round(lineTop),
      sitsDirectlyAboveLine: !!(b && tk) && b.bottom <= lineTop + 1.2 && b.bottom >= lineTop - 1.5,
      clearOfButtons: !!(b && pb) && b.top >= pb.bottom - 1 || (b && tr && b.top >= tr.top),
    };

    const waveCanvas = {
      present: !!wave,
      rect: wv,
      insideFooter: within(wv, ft),
      coversFooter: !!(wv && ft) && Math.abs(wv.width - ft.width) <= 1.5 && Math.abs(wv.height - ft.height) <= 1.5,
    };

    return {
      ringCanvas,
      barCanvas,
      waveCanvas,
      playRippleRings: rings.length,
      footerSpectrumMode: footer?.dataset.spectrum || "",
      pulseTransform: pulse?.style.transform || "",
      pulseBeat: pulse?.dataset.beatPulse || "",
      stageMarginTop: s && p ? round(s.top - p.top) : 0,
    };
  });
}

/** Poll DOM-driven animations (cover pulse, beat ripple rings) for 700 ms. */
async function sampleDynamics(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const pulse = document.querySelector("aside [class*='coverPulse']");
        const playBtn = document.querySelector("button[aria-label='暂停'], button[aria-label='播放']");
        const rings = playBtn ? [...playBtn.querySelectorAll("[class*='playRippleRing']")] : [];
        const transforms = new Set();
        let maxScale = 1;
        let ringMaxOpacity = 0;
        let ringMaxScale = 1;
        let ringSamples = 0;
        const start = performance.now();
        const tick = () => {
          if (pulse) {
            const tr = pulse.style.transform || "";
            if (tr) transforms.add(tr);
            const m = tr.match(/scale\(([\d.]+)\)/);
            if (m) maxScale = Math.max(maxScale, parseFloat(m[1]));
          }
          for (const ring of rings) {
            const cs = getComputedStyle(ring);
            const op = parseFloat(cs.opacity || "0");
            ringMaxOpacity = Math.max(ringMaxOpacity, op);
            if (op > 0.02) ringSamples += 1;
            const m = (cs.transform || "").match(/matrix\(([\d.-]+)/);
            if (m) ringMaxScale = Math.max(ringMaxScale, parseFloat(m[1]));
          }
          if (performance.now() - start < 720) requestAnimationFrame(tick);
          else {
            resolve({
              distinctPulseTransforms: transforms.size,
              maxPulseScale: Math.round(maxScale * 10000) / 10000,
              ringMaxOpacity: Math.round(ringMaxOpacity * 1000) / 1000,
              ringMaxScale: Math.round(ringMaxScale * 1000) / 1000,
              ringSamples,
            });
          }
        };
        requestAnimationFrame(tick);
      })
  );
}

// 1) Matrix sweep: 4 themes x 2 viewports
for (const t of THEMES) {
  for (const size of SIZES) {
    const key = `${t.id}_${size.w}x${size.h}`;
    const { context, page, errs } = await openPage(size);
    await page.goto(`http://127.0.0.1:${port}${baseQuery(t, PLAY_QUERY)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForTimeout(560);
    const g = await globalCheck(page);
    const geo = await spectrumGeometry(page);
    const ringPixels = await canvasStats(page, "canvas[data-spectrum-canvas='ring']");
    const barPixels = await canvasStats(page, "canvas[data-spectrum-canvas='playerbar']");
    const wavePixels = await canvasStats(page, "canvas[data-spectrum-canvas='bar-wave']");
    const dynamics = await sampleDynamics(page);
    // Capture after dynamics sampling so the beat pulse is likely near a kick.
    await page.waitForTimeout(60);
    await page.screenshot({ path: path.join(OUT, `matrix_${key}.png`) });

    report.matrix[key] = { ...g, geo, ringPixels, barPixels, wavePixels, dynamics, errors: errs };
    const fail = (msg) => report.errors.push(`matrix/${key}: ${msg}`);
    if (errs.length) fail(errs.join(" | "));
    if (g.hasBackdropFilter) fail("dynamic backdrop-filter detected");
    if (g.rootOverflow > 0) fail(`rootOverflow=${g.rootOverflow}`);
    if (g.brokenImages > 0) fail(`brokenImages=${g.brokenImages}`);
    if (g.forbiddenHits > 0) fail("forbidden copy detected");
    if (geo.footerSpectrumMode !== "both") fail(`footerSpectrumMode=${geo.footerSpectrumMode}`);
    if (!geo.ringCanvas.present || !geo.ringCanvas.insidePanel || !geo.ringCanvas.insideStage)
      fail(`ring canvas clipped ${JSON.stringify(geo.ringCanvas)}`);
    if (!geo.ringCanvas.frameCenteredInStage) fail("cover frame not centered in halo stage");
    if (!geo.ringCanvas.clearOfTitle) fail("ring canvas overlaps track title");
    if (geo.ringCanvas.paddingLeft < 20 || geo.ringCanvas.paddingTop < 20)
      fail(`halo padding too small L=${geo.ringCanvas.paddingLeft} T=${geo.ringCanvas.paddingTop}`);
    if (!geo.barCanvas.present || !geo.barCanvas.insideFooter || !geo.barCanvas.insideTransport)
      fail(`bar canvas clipped ${JSON.stringify(geo.barCanvas)}`);
    if (!geo.barCanvas.spansTrackWidth) fail(`bar canvas misaligned with track ${JSON.stringify(geo.barCanvas)}`);
    if (!geo.barCanvas.sitsDirectlyAboveLine) fail(`bar canvas not directly above progress line ${JSON.stringify(geo.barCanvas)}`);
    if (!geo.waveCanvas.present || !geo.waveCanvas.insideFooter || !geo.waveCanvas.coversFooter)
      fail(`wave canvas geometry ${JSON.stringify(geo.waveCanvas)}`);
    if (geo.playRippleRings !== 2) fail(`play ripple rings=${geo.playRippleRings}`);
    if (!ringPixels.drawn || ringPixels.strongPixels < 80) fail(`ring canvas not drawn ${JSON.stringify(ringPixels)}`);
    if (!barPixels.drawn || barPixels.strongPixels < 40) fail(`bar canvas not drawn ${JSON.stringify(barPixels)}`);
    if (!wavePixels.drawn) fail(`wave canvas not drawn ${JSON.stringify(wavePixels)}`);
    if (dynamics.distinctPulseTransforms < 2 || dynamics.maxPulseScale <= 1.012)
      fail(`cover pulse not animating ${JSON.stringify(dynamics)}`);
    if (dynamics.ringMaxOpacity < 0.04 || dynamics.ringMaxScale <= 1.04)
      fail(`play ripple not animating ${JSON.stringify(dynamics)}`);
    await context.close();
  }
}

// 1b) Paused-state matrix screenshots + rest checks: 4 themes x 2 viewports
report.pausedMatrix = {};
for (const t of THEMES) {
  for (const size of SIZES) {
    const key = `${t.id}_${size.w}x${size.h}`;
    const { context, page, errs } = await openPage(size);
    const motion = t.style === "ocean" ? "calm" : "ripple";
    await page.goto(
      `http://127.0.0.1:${port}${baseQuery(t, `pos=68000&playing=0&motion=${motion}`)}`,
      { waitUntil: "networkidle" }
    );
    await page.waitForTimeout(460);
    const ringPx = await canvasStats(page, "canvas[data-spectrum-canvas='ring']");
    const barPx = await canvasStats(page, "canvas[data-spectrum-canvas='playerbar']");
    const wavePx = await canvasStats(page, "canvas[data-spectrum-canvas='bar-wave']");
    const geo = await spectrumGeometry(page);
    const ringOpacities = await page.evaluate(() => {
      const btn = document.querySelector("button[aria-label='播放']");
      const rings = btn ? [...btn.querySelectorAll("[class*='playRippleRing']")] : [];
      return rings.map((r) => parseFloat(getComputedStyle(r).opacity || "0"));
    });
    await page.screenshot({ path: path.join(OUT, `paused_${key}.png`) });
    report.pausedMatrix[key] = {
      ringPx,
      barPx,
      wavePx,
      pulseTransform: geo.pulseTransform,
      ringOpacities,
      errors: errs,
    };
    const fail = (msg) => report.errors.push(`pausedMatrix/${key}: ${msg}`);
    if (errs.length) fail(errs.join(" | "));
    if (ringPx.visiblePixels !== 0 || barPx.visiblePixels !== 0 || wavePx.visiblePixels !== 0)
      fail(`canvases not cleared ${JSON.stringify({ ringPx, barPx, wavePx })}`);
    if (geo.pulseTransform !== "") fail(`cover pulse not at rest (${geo.pulseTransform})`);
    if (ringOpacities.some((o) => o > 0.01)) fail(`ripple visible ${ringOpacities}`);
    await context.close();
  }
}

// 2) Pause convergence, zero rAF, and resume (flat-shallows ripple + ocean-deep calm)
for (const t of [THEMES[0], THEMES[3]]) {
  const calm = t.style === "ocean";
  const { context, page, errs } = await openPage(SIZES[0]);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, `pos=68000&playing=1&motion=${calm ? "calm" : "ripple"}`)}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(520);
  const before = await spectrumGeometry(page);

  // Pause via the real play/pause button.
  await page.locator("button[aria-label='暂停']").first().click();
  await page.waitForTimeout(520);
  const pausedGeo = await spectrumGeometry(page);
  const ringPaused = await canvasStats(page, "canvas[data-spectrum-canvas='ring']");
  const barPaused = await canvasStats(page, "canvas[data-spectrum-canvas='playerbar']");
  const wavePaused = await canvasStats(page, "canvas[data-spectrum-canvas='bar-wave']");
  const ringsAfterPause = await page.evaluate(() => {
    const playBtn = document.querySelector("button[aria-label='播放']");
    const rings = playBtn ? [...playBtn.querySelectorAll("[class*='playRippleRing']")] : [];
    return rings.map((r) => parseFloat(getComputedStyle(r).opacity || "0"));
  });

  // Measure rAF calls over 500 ms once fully settled.
  const rafCount = await page.evaluate(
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

  // Resume and verify the spectrum comes back alive.
  await page.locator("button[aria-label='播放']").first().click();
  await page.waitForTimeout(420);
  const resumedPixels = await canvasStats(page, "canvas[data-spectrum-canvas='ring']");
  const resumedDyn = await sampleDynamics(page);

  report.pause[t.id] = {
    before: { pulseTransform: before.pulseTransform, pulseBeat: before.pulseBeat },
    paused: {
      pulseTransform: pausedGeo.pulseTransform,
      ring: ringPaused,
      bar: barPaused,
      wave: wavePaused,
      ringOpacities: ringsAfterPause,
      rafCount,
    },
    resumed: { ring: resumedPixels, dynamics: resumedDyn },
    errors: errs,
  };
  const fail = (msg) => report.errors.push(`pause/${t.id}: ${msg}`);
  if (errs.length) fail(errs.join(" | "));
  if (ringPaused.visiblePixels !== 0 || barPaused.visiblePixels !== 0 || wavePaused.visiblePixels !== 0)
    fail(`canvases not cleared after pause ${JSON.stringify({ ringPaused, barPaused, wavePaused })}`);
  if (pausedGeo.pulseTransform !== "" || pausedGeo.pulseBeat !== "")
    fail(`cover pulse not reset after pause (${pausedGeo.pulseTransform})`);
  if (ringsAfterPause.some((o) => o > 0.01)) fail(`ripple rings visible after pause ${ringsAfterPause}`);
  if (rafCount !== 0) fail(`rAF still ticking after pause: ${rafCount}`);
  if (!resumedPixels.drawn) fail(`ring canvas did not resume: ${JSON.stringify(resumedPixels)}`);
  if (!calm && (resumedDyn.distinctPulseTransforms < 2 || resumedDyn.maxPulseScale <= 1.012))
    fail(`cover pulse did not resume ${JSON.stringify(resumedDyn)}`);
  if (calm && resumedDyn.maxPulseScale > 1.0005)
    fail(`calm tier should not bounce cover ${JSON.stringify(resumedDyn)}`);
  await context.close();
}

// 3) Mode gating via ?spectrum= both / cover / bar / off
for (const mode of ["both", "cover", "bar", "off"]) {
  const { context, page, errs } = await openPage(SIZES[0]);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(THEMES[0], `${PLAY_QUERY}&spectrum=${mode}`)}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(520);
  const counts = await page.evaluate(() => ({
    ring: document.querySelectorAll("canvas[data-spectrum-canvas='ring']").length,
    bar: document.querySelectorAll("canvas[data-spectrum-canvas='playerbar']").length,
    wave: document.querySelectorAll("canvas[data-spectrum-canvas='bar-wave']").length,
    ripples: document.querySelectorAll("[class*='playRippleRing']").length,
    footerMode: document.querySelector("footer[data-spectrum]")?.dataset.spectrum || "",
    pulseTransform: document.querySelector("aside [class*='coverPulse']")?.style.transform || "",
    stageSpectrum: document.querySelector("aside [class*='coverStage']")?.dataset.spectrum || "",
  }));
  const dyn = await sampleDynamics(page);
  report.gating[mode] = { ...counts, dynamics: dyn, errors: errs };
  const fail = (msg) => report.errors.push(`gating/${mode}: ${msg}`);
  if (errs.length) fail(errs.join(" | "));
  if (counts.footerMode !== mode) fail(`footer data-spectrum=${counts.footerMode}`);
  if (counts.stageSpectrum !== mode) fail(`coverStage data-spectrum=${counts.stageSpectrum}`);
  const expectRing = mode === "both" || mode === "cover" ? 1 : 0;
  const expectBar = mode === "both" || mode === "bar" ? 1 : 0;
  if (counts.ring !== expectRing) fail(`ring canvases=${counts.ring}, expected ${expectRing}`);
  if (counts.bar !== expectBar || counts.wave !== expectBar)
    fail(`bar/wave canvases=${counts.bar}/${counts.wave}, expected ${expectBar}`);
  if (counts.ripples !== (expectBar ? 2 : 0)) fail(`ripple rings=${counts.ripples}`);
  if (!expectRing && counts.pulseTransform !== "") fail(`pulse should be reset (${counts.pulseTransform})`);
  if (expectRing && (dyn.distinctPulseTransforms < 2 || dyn.maxPulseScale <= 1.012))
    fail(`cover pulse inert while ring enabled ${JSON.stringify(dyn)}`);
  if (expectBar && dyn.ringMaxOpacity < 0.04) fail(`ripple inert while bar enabled ${JSON.stringify(dyn)}`);
  if (mode === "off" && dyn.ringMaxOpacity > 0.01) fail(`ripple active while off`);
  if (mode === "cover") {
    await page.screenshot({ path: path.join(OUT, "gate_cover.png") });
  }
  if (mode === "bar") {
    await page.screenshot({ path: path.join(OUT, "gate_bar.png") });
  }
  await context.close();
}

// 4) Settings row: 音频频谱动效 (all four options, live effect, narrow overflow)
{
  const { context, page, errs } = await openPage(SIZES[0]);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(THEMES[0], "nav=settings&pos=68000&playing=1")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(420);
  const rowInfo = await page.evaluate(() => {
    const row = document.querySelector("[data-setting='spectrum-mode']");
    if (!row) return { found: false };
    const seg = row.querySelector("[role='group'], [class*='seg']");
    const card = row.closest("section");
    const rr = row.getBoundingClientRect();
    const sr = seg?.getBoundingClientRect();
    const cr = card?.getBoundingClientRect();
    const buttons = [...row.querySelectorAll("button")].map((b) => ({
      text: b.textContent?.trim() || "",
      pressed: b.getAttribute("aria-pressed") === "true",
      label: b.getAttribute("aria-label") || "",
    }));
    return {
      found: true,
      labelText: row.textContent || "",
      buttons,
      rowOverflow: Math.round(Math.max(0, row.scrollWidth - row.clientWidth)),
      segOverflowRight: sr && cr ? Math.round(sr.right - cr.right) : 0,
      segWidth: sr ? Math.round(sr.width) : 0,
      rowHeight: Math.round(rr.height),
    };
  });
  await page.screenshot({ path: path.join(OUT, "settings_row_flat_shallows.png") });

  const clickSeg = async (label) => {
    await page.locator("[data-setting='spectrum-mode'] button", { hasText: label }).first().click();
    await page.waitForTimeout(360);
  };
  await clickSeg("仅专辑圆环");
  const afterCover = await page.evaluate(() => ({
    footerMode: document.querySelector("footer[data-spectrum]")?.dataset.spectrum || "",
    ring: document.querySelectorAll("canvas[data-spectrum-canvas='ring']").length,
    bar: document.querySelectorAll("canvas[data-spectrum-canvas='playerbar']").length,
    pressed: [...document.querySelectorAll("[data-setting='spectrum-mode'] button")].map(
      (b) => `${b.textContent?.trim()}:${b.getAttribute("aria-pressed")}`
    ),
  }));
  await clickSeg("仅播放条");
  const afterBar = await page.evaluate(() => ({
    footerMode: document.querySelector("footer[data-spectrum]")?.dataset.spectrum || "",
    ring: document.querySelectorAll("canvas[data-spectrum-canvas='ring']").length,
    bar: document.querySelectorAll("canvas[data-spectrum-canvas='playerbar']").length,
    pulse: document.querySelector("aside [class*='coverPulse']")?.style.transform || "",
  }));
  await clickSeg("关闭");
  const afterOff = await page.evaluate(() => ({
    footerMode: document.querySelector("footer[data-spectrum]")?.dataset.spectrum || "",
    canvases: document.querySelectorAll("[data-spectrum-canvas]").length,
  }));
  await clickSeg("全部开启");
  await page.locator("nav[aria-label='主导航'] button", { hasText: "每日推荐" }).first().click();
  await page.waitForTimeout(380);
  const afterNav = await page.evaluate(() => ({
    footerMode: document.querySelector("footer[data-spectrum]")?.dataset.spectrum || "",
    ring: document.querySelectorAll("canvas[data-spectrum-canvas='ring']").length,
    bar: document.querySelectorAll("canvas[data-spectrum-canvas='playerbar']").length,
  }));

  report.settingsRow = {
    rowInfo,
    afterCover,
    afterBar,
    afterOff,
    afterNav,
    errors: errs,
  };
  const fail = (msg) => report.errors.push(`settings: ${msg}`);
  if (errs.length) fail(errs.join(" | "));
  if (!rowInfo.found) fail("spectrum-mode row missing");
  if (rowInfo.found) {
    if (rowInfo.rowOverflow > 0) fail(`row horizontal overflow ${rowInfo.rowOverflow}`);
    if (rowInfo.segOverflowRight > 0) fail(`seg spills card ${rowInfo.segOverflowRight}`);
    const texts = rowInfo.buttons.map((b) => b.text).join("|");
    if (texts !== "全部开启|仅专辑圆环|仅播放条|关闭") fail(`option labels=${texts}`);
  }
  if (afterCover.footerMode !== "cover" || afterCover.ring !== 1 || afterCover.bar !== 0)
    fail(`cover switch failed ${JSON.stringify(afterCover)}`);
  if (afterBar.footerMode !== "bar" || afterBar.ring !== 0 || afterBar.bar !== 1)
    fail(`bar switch failed ${JSON.stringify(afterBar)}`);
  if (afterOff.footerMode !== "off" || afterOff.canvases !== 0)
    fail(`off switch failed ${JSON.stringify(afterOff)}`);
  if (afterNav.footerMode !== "both" || afterNav.ring !== 1 || afterNav.bar !== 1)
    fail(`settings restore/nav failed ${JSON.stringify(afterNav)}`);
  await context.close();
}

// 5) Motion tiers: calm & OS reduced-motion keep static ring/ripple, no cover bounce
for (const cfg of [
  { id: "calm", motion: "calm", reduced: false },
  { id: "reduced", motion: "ripple", reduced: true },
]) {
  const { context, page, errs } = await openPage(SIZES[0], cfg.reduced);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(THEMES[0], `pos=68000&playing=1&motion=${cfg.motion}`)}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(500);
  const dyn = await sampleDynamics(page);
  const geo = await spectrumGeometry(page);
  const ringPx = await canvasStats(page, "canvas[data-spectrum-canvas='ring']");
  const barPx = await canvasStats(page, "canvas[data-spectrum-canvas='playerbar']");
  const wavePx = await canvasStats(page, "canvas[data-spectrum-canvas='bar-wave']");
  report.motionTiers[cfg.id] = {
    dynamics: dyn,
    pulseTransform: geo.pulseTransform,
    ringPx,
    barPx,
    wavePx,
    errors: errs,
  };
  const fail = (msg) => report.errors.push(`motionTier/${cfg.id}: ${msg}`);
  if (errs.length) fail(errs.join(" | "));
  if (geo.pulseTransform !== "") fail(`cover should not bounce (${geo.pulseTransform})`);
  if (dyn.ringMaxOpacity > 0.01) fail(`ripple should stay silent (${dyn.ringMaxOpacity})`);
  if (!ringPx.drawn || !barPx.drawn) fail("spectrum bars should still render when playing in calm/reduced tier");
  if (!wavePx.drawn) fail("static wave ribbon missing");
  await context.close();
}

// 6) BUG-01 regression across all four themes: active lyric words never split across lines
report.bug01 = {};
for (const t of THEMES) {
  const { context, page, errs } = await openPage(SIZES[0]);
  await page.goto(
    `http://127.0.0.1:${port}${baseQuery(t, "pos=600&playing=1&motion=ripple")}`,
    { waitUntil: "networkidle" }
  );
  await page.waitForTimeout(340);
  const info = await page.evaluate(() => {
    const hasClass = (el, name) =>
      (el.getAttribute("class") || "").split(/\s+/).some((c) => c.includes(name));
    const line = document.querySelector("[class*='line'][data-state='active']");
    if (!line) return { found: false, wordsSplit: 0 };
    const main = [...line.querySelectorAll("p")].find((p) => hasClass(p, "main"));
    if (!main) return { found: false, wordsSplit: 0 };
    const words = [...main.querySelectorAll("[class*='word']")];
    let wordsSplit = 0;
    for (const w of words) {
      if (w.dataset.tokenKind === "latin" && w.getClientRects().length > 1) wordsSplit += 1;
    }
    return { found: true, wordsSplit, text: line.textContent?.trim() || "" };
  });
  report.bug01[t.id] = { ...info, errors: errs };
  if (errs.length) report.errors.push(`bug01/${t.id}: ${errs.join(" | ")}`);
  if (info.wordsSplit !== 0) {
    report.errors.push(`bug01/${t.id}: wordsSplit=${info.wordsSplit} (${info.text})`);
  }
  await context.close();
}

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8");
await browser.close();
server.close();

console.log(JSON.stringify(report, null, 2));
if (report.errors.length > 0) {
  console.error(`Phase 25 verification FAILED with ${report.errors.length} error(s).`);
  process.exit(1);
}
console.log("Phase 25 verification PASSED (0 errors).");
