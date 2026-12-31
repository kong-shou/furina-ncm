import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const BASE = process.env.VISUAL_BASE_URL || "http://127.0.0.1:1420";
const phaseArg = process.argv.find((a) => a.startsWith("--phase="));
const PHASE = phaseArg ? phaseArg.split("=")[1] : process.env.VISUAL_PHASE || "all";
const PHASES = PHASE === "all" ? ["phase1", "phase2", "phase3"] : [PHASE];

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

// ---------- Phase 1: M1 baseline scenes (kept intact) ----------
const PHASE1_SCENES = [
  {
    name: "shallows_day_daily.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=1100",
    waitFor: "canvas",
  },
  {
    name: "shallows_sunset_playlist.png",
    query:
      "?theme=shallows&time=sunset&weather=clear&motion=ripple&nav=playlists&pos=5700",
    waitFor: "canvas",
  },
  {
    name: "deep_night_lyric.png",
    query:
      "?theme=deep&time=night&weather=starry&motion=ripple&nav=liked&pos=11000&playing=1",
    waitFor: "canvas",
  },
  {
    name: "login_modal.png",
    query:
      "?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=1100&playing=0&login=1",
    waitFor: '[role="dialog"] img[alt="网易云音乐登录二维码"]',
  },
];

// ---------- Phase 2: M2 scenes (6 × 1280×800) ----------
const PHASE2_SCENES = [
  {
    name: "search_shallows.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=search&pos=1100",
    waitFor: 'main input[aria-label="搜索关键词"]',
    act: async (page) => {
      const input = page.locator('main input[aria-label="搜索关键词"]');
      await input.click();
      await input.fill("枫丹");
      await page.waitForTimeout(900);
    },
    extra: () =>
      (() => {
        const opts = Array.from(document.querySelectorAll("[role='listbox'] [role='option']")).map(
          (o) => (o.textContent || "").replace(/\s+/g, " ").trim()
        );
        const tabs = Array.from(document.querySelectorAll("main [role='tab']")).map((t) =>
          (t.textContent || "").replace(/\s+/g, " ").trim()
        );
        const main = document.querySelector("main");
        const listbox = document.querySelector("[role='listbox']");
        let listboxRect = null;
        if (listbox) {
          const r = listbox.getBoundingClientRect();
          listboxRect = [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
        }
        return {
          suggestOptions: opts,
          tabs,
          listboxRect,
          hasLaVaguelette: (main?.textContent || "").includes("La Vaguelette"),
          activeTab: (document.querySelector("main [role='tab'][data-active='true']")?.textContent || "")
            .replace(/\s+/g, " ")
            .trim(),
        };
      })(),
    assert: (extra, diag) =>
      extra.suggestOptions.length >= 3 &&
      extra.tabs.length === 4 &&
      extra.hasLaVaguelette &&
      extra.listboxRect !== null &&
      extra.listboxRect[3] <= diag.viewport[1],
  },
  {
    name: "artist_deep.png",
    query:
      "?theme=deep&time=night&weather=starry&motion=ripple&nav=artist&artist=1001&pos=11000",
    waitFor: "main h1",
    extra: () =>
      (() => {
        const h1 = document.querySelector("main h1");
        const rows = document.querySelectorAll("main [role='tab']").length;
        return {
          artistName: (h1?.textContent || "").trim(),
          tabs: rows,
          hasFollowBtn: Boolean(document.querySelector("main button[data-followed]")),
          hasPlayAll: Array.from(document.querySelectorAll("main button")).some((b) =>
            (b.textContent || "").includes("播放热门 50 首")
          ),
          mainScrollH: document.querySelector("main")?.scrollHeight ?? 0,
        };
      })(),
    assert: (extra) =>
      extra.artistName === "HOYO-MiX" && extra.tabs === 3 && extra.hasFollowBtn && extra.hasPlayAll,
  },
  {
    name: "following_shallows.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=following&pos=1100",
    waitFor: "main h1",
    extra: () =>
      (() => {
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        return {
          hasFollowedHeading: txt.includes("收藏的歌手"),
          hasDiscover: txt.includes("发现更多歌手"),
          hasUsers: txt.includes("关注用户"),
          unfollowButtons: document.querySelectorAll("main button[aria-label^='取消关注']").length,
          followButtons: document.querySelectorAll("main button[aria-label^='关注 ']").length,
          artistLinks: document.querySelectorAll("main button[aria-label^='进入 ']").length,
        };
      })(),
    assert: (extra) =>
      extra.hasFollowedHeading &&
      extra.hasDiscover &&
      extra.hasUsers &&
      extra.unfollowButtons >= 1 &&
      extra.followButtons >= 1 &&
      extra.artistLinks >= 1,
  },
  {
    name: "downloads_deep.png",
    query: "?theme=deep&time=night&weather=starry&motion=ripple&nav=offline&pos=11000",
    waitFor: "main [role='progressbar']",
    extra: () =>
      (() => {
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        const badges = Array.from(document.querySelectorAll("main span[data-on='true']"));
        const cards = Array.from(document.querySelectorAll("main section")).map((s) => {
          const r = s.getBoundingClientRect();
          return {
            right: Math.round(r.right),
            bottom: Math.round(r.bottom),
            scrollW: s.scrollWidth,
            clientW: s.clientWidth,
          };
        });
        const mainRect = main?.getBoundingClientRect();
        return {
          progressbars: document.querySelectorAll("main [role='progressbar']").length,
          localBadges: badges.length,
          hasQueueTitle: txt.includes("下载队列"),
          hasOfflineTitle: txt.includes("离线曲库"),
          hasLocalFirstBadge: txt.includes("本地优先"),
          queueRows: document.querySelectorAll("main [data-state]").length,
          cards,
          mainRight: mainRect ? Math.round(mainRect.right) : 0,
          horizontalOverflow: Array.from(document.querySelectorAll("main *")).some((el) => {
            const cs = getComputedStyle(el);
            return (
              el.scrollWidth > el.clientWidth + 2 &&
              /(auto|scroll)/.test(cs.overflowX) &&
              el.clientWidth > 0
            );
          }),
        };
      })(),
    assert: (extra, diag) =>
      extra.progressbars >= 1 &&
      extra.localBadges >= 4 &&
      extra.hasQueueTitle &&
      extra.hasOfflineTitle &&
      extra.hasLocalFirstBadge &&
      extra.cards.every((c) => c.right <= extra.mainRight + 1 && c.bottom <= diag.viewport[1]),
  },
  {
    name: "settings_shallows.png",
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=settings&pos=1100",
    waitFor: "main [role='switch']",
    extra: () =>
      (() => {
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        const footer = main?.querySelector("footer");
        const body = main?.querySelector("div[class*='body']");
        const mainRect = main?.getBoundingClientRect();
        const bodyRect = body?.getBoundingClientRect();
        const footerRect = footer?.getBoundingClientRect();
        const sections = Array.from(main?.querySelectorAll("section") ?? []);
        const clippedSections = sections.filter((s) => {
          const r = s.getBoundingClientRect();
          return r.bottom > (footerRect?.top ?? 1e9) + 1 || r.right > (mainRect?.right ?? 1e9) + 1;
        }).length;
        return {
          switches: main?.querySelectorAll("[role='switch']").length ?? 0,
          textInputs: main?.querySelectorAll("input[type='text']").length ?? 0,
          ranges: main?.querySelectorAll("input[type='range']").length ?? 0,
          modules: main?.querySelectorAll("button[class*='moduleTag']").length ?? 0,
          qualityButtons: main?.querySelectorAll("button[class*='qualityBtn']").length ?? 0,
          bodyScrollH: body?.scrollHeight ?? 0,
          bodyClientH: body?.clientHeight ?? 0,
          mainBottom: mainRect ? Math.round(mainRect.bottom) : 0,
          footerBottom: footerRect ? Math.round(footerRect.bottom) : 0,
          clippedSections,
          hasHotkeys: txt.includes("全局快捷键"),
          hasSave: txt.includes("保存设置"),
        };
      })(),
    assert: (extra, diag) =>
      extra.switches === 5 &&
      extra.textInputs >= 5 &&
      extra.ranges === 1 &&
      extra.modules === 8 &&
      extra.qualityButtons === 5 &&
      extra.clippedSections === 0 &&
      extra.footerBottom <= diag.viewport[1] &&
      extra.hasHotkeys &&
      extra.hasSave,
  },
  {
    name: "playlist_multi_covers.png",
    query:
      "?theme=shallows&time=sunset&weather=clear&motion=ripple&nav=playlists&pos=5700",
    waitFor: "canvas",
    extra: () =>
      (() => {
        const chips = Array.from(document.querySelectorAll("main button img")).map((img) => ({
          src: img.getAttribute("src") || "",
          w: Math.round(img.getBoundingClientRect().width),
          h: Math.round(img.getBoundingClientRect().height),
        }));
        const srcs = Array.from(new Set(chips.map((c) => c.src)));
        const broken = Array.from(document.querySelectorAll("main img")).filter(
          (img) => img.complete && img.naturalWidth === 0
        ).length;
        const rail = document.querySelector("main div[class*='playlistRail']");
        const main = document.querySelector("main");
        return {
          chipCount: chips.length,
          uniqueCovers: srcs,
          brokenImages: broken,
          railScrollW: rail?.scrollWidth ?? 0,
          railClientW: rail?.clientWidth ?? 0,
          mainHasRail: Boolean(rail),
          bodyHasM1: document.body.textContent?.includes("M1") ?? false,
        };
      })(),
    assert: (extra) =>
      extra.chipCount >= 4 &&
      extra.uniqueCovers.length === 4 &&
      extra.brokenImages === 0 &&
      extra.mainHasRail &&
      !extra.bodyHasM1,
  },
];

// ---------- Phase 3: M3 scenes (4 × 1280×800 + 1 × 1024×700) ----------
const PHASE3_SCENES = [
  {
    name: "cloud_shallows.png",
    viewport: { width: 1280, height: 800 },
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=cloud&pos=1100",
    waitFor: "main [role='meter']",
    act: async (page) => {
      // Enqueue the demo sample files (one instant + one chunked) and cancel one queued row
      // so the screenshot shows MD5 秒传 / NOS 分片 / 失败重试 / 已取消 every state.
      await page.locator("main button", { hasText: "上传本地音频" }).first().click();
      await page.waitForTimeout(250);
      const cancelSample = page.locator("main button[aria-label='取消上传 Fontaine Suite（清晨版）']");
      if ((await cancelSample.count()) > 0) await cancelSample.first().click();
      await page.waitForTimeout(1500);
      // Scroll the cloud body so the screenshot shows the lower upload queue states
      // (publishing / failed / instant done) together with the first cloud tracks.
      await page.evaluate(() => {
        const body = document.querySelector("main div[class*='body']");
        if (body) body.scrollTop = 196;
      });
      await page.waitForTimeout(300);
    },
    extra: () =>
      (() => {
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        const mainRect = main?.getBoundingClientRect();
        const uploadRows = Array.from(main?.querySelectorAll("div[class*='uploadRow']") ?? []);
        const uploadStates = uploadRows.map((r) => r.getAttribute("data-state") || "");
        const trackRows = Array.from(main?.querySelectorAll("div[class*='trackRow']") ?? []);
        const meter = main?.querySelector("[role='meter']");
        const cards = Array.from(main?.querySelectorAll("section")).map((s) => {
          const r = s.getBoundingClientRect();
          return {
            right: Math.round(r.right),
            bottom: Math.round(r.bottom),
            scrollW: s.scrollWidth,
            clientW: s.clientWidth,
          };
        });
        const clippedRows = [...uploadRows, ...trackRows].filter((r) => {
          const rr = r.getBoundingClientRect();
          return rr.right > (mainRect?.right ?? 1e9) + 1 || r.scrollWidth > r.clientWidth + 2;
        }).length;
        const bodyEl = main?.querySelector("div[class*='body']");
        const bodyRect = bodyEl?.getBoundingClientRect();
        const visibleTrackRows = trackRows.filter((r) => {
          const rr = r.getBoundingClientRect();
          return Boolean(bodyRect && rr.top >= bodyRect.top - 1 && rr.bottom <= bodyRect.bottom + 1);
        }).length;
        const visibleUploadRows = uploadRows.filter((r) => {
          const rr = r.getBoundingClientRect();
          return Boolean(bodyRect && rr.top >= bodyRect.top - 1 && rr.bottom <= bodyRect.bottom + 1);
        }).length;
        return {
          bodyScrollTop: bodyEl ? Math.round(bodyEl.scrollTop) : 0,
          visibleTrackRows,
          visibleUploadRows,
          meterValue: meter ? Number(meter.getAttribute("aria-valuenow")) : 0,
          hasQuota: txt.includes("60.0 GB") && txt.includes("容量使用"),
          uploadStates,
          uploadRows: uploadRows.length,
          trackRows: trackRows.length,
          hasInstantChip: txt.includes("MD5 秒传"),
          hasNosChip: txt.includes("NOS 分片"),
          hasFailed: uploadStates.includes("failed"),
          hasCancelled: uploadStates.includes("cancelled"),
          hasRetryBtn: Boolean(main?.querySelector("button[aria-label^='重试上传']")),
          hasCancelBtn: Boolean(main?.querySelector("button[aria-label^='取消上传']")),
          qualityTags: ["超清母带", "Hi-Res", "无损 FLAC", "极高"].filter((q) => txt.includes(q)),
          hasMatchedBadge: txt.includes("已匹配 #"),
          hasUnmatchedBadge: txt.includes("未匹配"),
          hasMatchBtn: Boolean(main?.querySelector("button[aria-label^='匹配曲库']")),
          hasDeleteBtn: Boolean(main?.querySelector("button[aria-label^='删除云盘曲目']")),
          dialogs: document.querySelectorAll("[role='dialog']").length,
          cards,
          clippedRows,
          mainRight: mainRect ? Math.round(mainRect.right) : 0,
        };
      })(),
    assert: (extra, diag) =>
      extra.meterValue > 0 &&
      extra.meterValue < 100 &&
      extra.hasQuota &&
      extra.uploadRows >= 5 &&
      extra.trackRows >= 8 &&
      extra.hasInstantChip &&
      extra.hasNosChip &&
      extra.hasFailed &&
      extra.hasCancelled &&
      extra.hasRetryBtn &&
      extra.hasCancelBtn &&
      extra.qualityTags.length >= 3 &&
      extra.hasMatchedBadge &&
      extra.hasUnmatchedBadge &&
      extra.hasMatchBtn &&
      extra.hasDeleteBtn &&
      extra.dialogs === 0 &&
      extra.clippedRows === 0 &&
      extra.bodyScrollTop > 0 &&
      extra.visibleTrackRows >= 3 &&
      extra.visibleUploadRows >= 3 &&
      extra.cards.every((c) => c.right <= extra.mainRight + 1 && c.scrollW <= c.clientW + 2),
  },
  {
    name: "cloud_deep_match_modal.png",
    viewport: { width: 1280, height: 800 },
    query: "?theme=deep&time=night&weather=starry&motion=ripple&nav=cloud&pos=11000",
    waitFor: "main [role='meter']",
    act: async (page) => {
      // Open 匹配曲库 on the first unmatched track, then pick the official candidate.
      const unmatchedRow = page.locator("main div[class*='trackRow']", { hasText: "未匹配" }).first();
      await unmatchedRow.locator("button[aria-label^='匹配曲库']").click();
      await page.waitForSelector("[role='dialog']");
      await page.waitForTimeout(200);
      await page.locator("[role='dialog'] [role='option']", { hasText: "La Vaguelette" }).first().click();
      await page.waitForTimeout(250);
    },
    extra: () =>
      (() => {
        const dialog = document.querySelector("[role='dialog']");
        const txt = (dialog?.textContent || "").replace(/\s+/g, " ");
        const input = dialog?.querySelector("#cloud-match-id");
        const options = Array.from(dialog?.querySelectorAll("[role='option']") ?? []);
        const selected = dialog?.querySelector("[role='option'][aria-selected='true']");
        const confirmBtn = dialog?.querySelector("footer button[class*='primaryBtn']");
        const rect = dialog?.getBoundingClientRect();
        const style = dialog ? getComputedStyle(dialog) : null;
        const unmatchedMatched = dialog?.querySelector("span[class*='matchBadge']")?.textContent || "";
        return {
          dialogVisible: Boolean(dialog),
          hasTitle: txt.includes("匹配曲库") && txt.includes("目标官方曲目 ID"),
          inputValue: input ? input.value : "",
          hasPreview: txt.includes("目标 #"),
          optionCount: options.length,
          optionIds: options.map((o) => {
            const idEl = o.querySelector("span[class*='candidateId']");
            return idEl ? (idEl.textContent || "").trim() : "";
          }),
          selectedText: (selected?.textContent || "").replace(/\s+/g, " ").trim(),
          selectedCount: dialog?.querySelectorAll("[role='option'][aria-selected='true']").length ?? 0,
          confirmEnabled: confirmBtn ? !confirmBtn.disabled : false,
          confirmLabel: (confirmBtn?.textContent || "").trim(),
          modalBadge: unmatchedMatched.trim(),
          dialogRect: rect
            ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.right), Math.round(rect.bottom)]
            : null,
          modalBg: style?.backgroundColor || "",
          theme: document.documentElement.dataset.theme,
        };
      })(),
    assert: (extra, diag) =>
      extra.dialogVisible &&
      extra.hasTitle &&
      extra.inputValue === "1" &&
      extra.hasPreview &&
      extra.optionCount >= 4 &&
      extra.selectedCount === 1 &&
      extra.selectedText.includes("La Vaguelette") &&
      extra.confirmEnabled &&
      extra.confirmLabel.includes("确认匹配") &&
      extra.modalBadge === "未匹配" &&
      extra.theme === "deep" &&
      extra.dialogRect !== null &&
      extra.dialogRect[0] >= 0 &&
      extra.dialogRect[1] >= 0 &&
      extra.dialogRect[2] <= diag.viewport[0] &&
      extra.dialogRect[3] <= diag.viewport[1],
  },
  {
    name: "atmosphere_dawn_rain.png",
    viewport: { width: 1280, height: 800 },
    query: "?theme=shallows&time=dawn&weather=rain&motion=ripple&nav=daily&pos=1100",
    waitFor: "canvas",
    extra: () =>
      (() => {
        const root = document.documentElement;
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        const canvas = document.querySelector("canvas");
        const cr = canvas?.getBoundingClientRect();
        const activeNav = document.querySelector("aside[class*='sidebar'] nav button[data-active='true']");
        const cards = Array.from(main?.querySelectorAll("article, li, [class*='card']")).length;
        const rects = Array.from(main?.children ?? []).map((el) => {
          const r = el.getBoundingClientRect();
          return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
        });
        return {
          theme: root.dataset.theme,
          time: root.dataset.time || "",
          weather: root.dataset.weather || "",
          motion: root.dataset.motion || "",
          hasCanvas: Boolean(canvas && cr && cr.width > 100 && cr.height > 100),
          canvasCss: canvas ? [canvas.clientWidth, canvas.clientHeight] : [0, 0],
          hasDailyHeading: txt.includes("每日推荐") || txt.includes("今日"),
          activeNavText: (activeNav?.textContent || "").trim(),
          dislikeBtns: main?.querySelectorAll("button[aria-label^='不喜欢']").length ?? 0,
          cardCount: cards,
          rects,
          bodyAccent: getComputedStyle(root).getPropertyValue("--accent").trim(),
        };
      })(),
    assert: (extra, diag) =>
      extra.theme === "shallows" &&
      extra.time === "dawn" &&
      extra.weather === "rain" &&
      extra.motion === "ripple" &&
      extra.hasCanvas &&
      extra.hasDailyHeading &&
      extra.dislikeBtns >= 4 &&
      extra.activeNavText.includes("每日推荐") &&
      extra.canvasCss[0] >= diag.viewport[0] - 2 &&
      extra.canvasCss[1] >= diag.viewport[1] - 2,
  },
  {
    name: "settings_deep_custom_accent.png",
    viewport: { width: 1280, height: 800 },
    query: "?theme=deep&time=night&weather=starry&motion=ripple&nav=settings&pos=11000&accent=E08A6A",
    waitFor: "main [role='switch']",
    extra: () =>
      (() => {
        const main = document.querySelector("main");
        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        const moduleTags = Array.from(main?.querySelectorAll("button[class*='moduleTag']") ?? []);
        const footer = main?.querySelector("footer");
        const footerRect = footer?.getBoundingClientRect();
        const mainRect = main?.getBoundingClientRect();
        const sections = Array.from(main?.querySelectorAll("section") ?? []);
        const clippedSections = sections.filter((s) => {
          const r = s.getBoundingClientRect();
          return r.bottom > (footerRect?.top ?? 1e9) + 1 || r.right > (mainRect?.right ?? 1e9) + 1;
        }).length;
        const activeSwatches = main?.querySelectorAll("button[class*='swatch'][data-active='true']").length ?? 0;
        const colorInput = main?.querySelector("input[type='color']");
        const previewText = (main?.querySelector("span[class*='previewText']")?.textContent || "").trim();
        const navCloud = Array.from(document.querySelectorAll("aside[class*='sidebar'] nav button")).some((b) =>
          (b.textContent || "").includes("音乐云盘")
        );
        const root = document.documentElement;
        const cs = getComputedStyle(root);
        return {
          theme: root.dataset.theme,
          accentVar: root.style.getPropertyValue("--user-accent").trim().toUpperCase(),
          accentComputed: cs.getPropertyValue("--accent").trim().toUpperCase(),
          modules: moduleTags.length,
          enabledModules: moduleTags.filter((b) => b.getAttribute("data-active") === "true").length,
          hasAllEightLabel: txt.includes("已启用 8 / 8"),
          moduleLabels: moduleTags.map((b) => (b.textContent || "").replace(/\s+/g, " ").trim()),
          hasCloudLabel: txt.includes("音乐云盘"),
          navCloud,
          colorInputValue: colorInput ? colorInput.value.toUpperCase() : "",
          activeSwatches,
          previewText,
          clippedSections,
          footerBottom: footerRect ? Math.round(footerRect.bottom) : 0,
          footerText: (footer?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
          hasSaveBtn: Boolean(Array.from(main?.querySelectorAll("button") ?? []).find((b) => (b.textContent || "").includes("保存设置"))),
        };
      })(),
    assert: (extra, diag) =>
      extra.theme === "deep" &&
      (extra.accentVar === "#E08A6A" || extra.accentComputed === "#E08A6A") &&
      extra.colorInputValue === "#E08A6A" &&
      extra.previewText.includes("#E08A6A") &&
      extra.modules === 8 &&
      extra.activeSwatches === 0 &&
      extra.enabledModules === 8 &&
      extra.hasAllEightLabel &&
      extra.hasCloudLabel &&
      extra.navCloud &&
      extra.moduleLabels.some((l) => l.includes("音乐云盘")) &&
      extra.clippedSections === 0 &&
      extra.footerBottom <= diag.viewport[1] &&
      extra.hasSaveBtn,
  },
  {
    name: "compact_1024_responsive.png",
    viewport: { width: 1024, height: 700 },
    query: "?theme=shallows&time=day&weather=clear&motion=ripple&nav=playlists&pos=5700",
    waitFor: "canvas",
    extra: () =>
      (() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return {
            l: Math.round(r.left),
            t: Math.round(r.top),
            r: Math.round(r.right),
            b: Math.round(r.bottom),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        };
        const main = document.querySelector("main");
        const sidebar = document.querySelector("aside[class*='sidebar']");
        const lyrics = document.querySelector("aside[class*='panel']");
        const player = document.querySelector("div[class*='shell'] > footer");
        const topbar = document.querySelector("div[class*='shell'] > header");
        const mainRect = rect(main);
        const lyricsRect = rect(lyrics);
        const playerRect = rect(player);
        const sidebarRect = rect(sidebar);
        const topbarRect = rect(topbar);

        const mainOverflow = Array.from(main?.querySelectorAll("*") ?? [])
          .filter((el) => {
            const cs = getComputedStyle(el);
            if (cs.position === "fixed" || cs.position === "absolute") return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            return r.right > mainRect.r + 1 || r.left < mainRect.l - 1;
          })
          .slice(0, 6)
          .map((el) => ({
            tag: el.tagName,
            cls: String(el.className || "").slice(0, 36),
            right: Math.round(el.getBoundingClientRect().right),
          }));

        const playerParts = Array.from(player?.children ?? []).map((c) => ({
          cls: String(c.className || "").slice(0, 26),
          ...rect(c),
        }));
        const overlaps = [];
        for (let i = 0; i < playerParts.length; i += 1) {
          for (let j = i + 1; j < playerParts.length; j += 1) {
            const a = playerParts[i];
            const b = playerParts[j];
            if (a.r > b.l + 1 && b.r > a.l + 1 && a.b > b.t + 1 && b.b > a.t + 1) {
              overlaps.push([a.cls, b.cls]);
            }
          }
        }
        const playerButtons = Array.from(player?.querySelectorAll("button") ?? [])
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((b) => ({ ...rect(b), label: b.getAttribute("aria-label") || "" }));
        const tinyButtons = playerButtons.filter((b) => b.w < 18 || b.h < 18).length;
        const progressSlider = player?.querySelector("[role='slider']");

        const lyricLines = Array.from(document.querySelectorAll("aside p[class*='main']"))
          .map((p) => {
            const r = p.getBoundingClientRect();
            const cs = getComputedStyle(p);
            return { w: Math.round(r.width), h: Math.round(r.height), fs: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight) || 0 };
          })
          .filter((l) => l.w > 0 && l.h > 0);
        const maxLineH = Math.max(0, ...lyricLines.map((l) => l.h));

        const topbarButtons = Array.from(topbar?.querySelectorAll("button") ?? []);
        const topbarOverflow = topbarButtons.some((b) => {
          const r = b.getBoundingClientRect();
          return r.right > topbarRect.r + 1 || r.left < topbarRect.l - 1 || r.width < 16;
        });

        const heroBtns = Array.from(main?.querySelectorAll("button") ?? [])
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top < mainRect.t + 260;
          })
          .map((b) => ({ text: (b.textContent || "").trim().slice(0, 12), ...rect(b) }));
        const heroBtnsOut = heroBtns.filter((b) => b.r > mainRect.r + 1 || b.l < mainRect.l - 1).length;

        const txt = (main?.textContent || "").replace(/\s+/g, " ");
        return {
          viewport: [vw, vh],
          mainRect,
          sidebarRect,
          lyricsRect,
          playerRect,
          topbarRect,
          mainOverflow,
          heroBtnsOut,
          playerParts,
          overlaps,
          playerButtons: playerButtons.length,
          tinyButtons,
          sliderW: progressSlider ? Math.round(progressSlider.getBoundingClientRect().width) : 0,
          lyricLineCount: lyricLines.length,
          maxLineH,
          lyricFs: lyricLines[0]?.fs ?? 0,
          topbarOverflow,
          hasHeroTitle: Boolean(main?.querySelector("h1")),
          heroTitle: (main?.querySelector("h1")?.textContent || "").trim(),
          hasPlaylistText: txt.includes("播放") && (txt.includes("收藏") || txt.includes("随机")),
          hasVirtualRows: (main?.querySelectorAll("[style*='translateY']").length ?? 0) > 0,
        };
      })(),
    assert: (extra, diag) =>
      diag.viewport[0] === 1024 &&
      diag.viewport[1] === 700 &&
      extra.mainOverflow.length === 0 &&
      extra.heroBtnsOut === 0 &&
      extra.overlaps.length === 0 &&
      extra.tinyButtons === 0 &&
      extra.topbarOverflow === false &&
      extra.sliderW >= 100 &&
      extra.lyricLineCount >= 3 &&
      extra.maxLineH <= 74 &&
      extra.lyricsRect.w >= 232 &&
      extra.lyricsRect.r <= diag.viewport[0] &&
      extra.lyricsRect.b <= extra.playerRect.t + 1 &&
      extra.mainRect.r <= extra.lyricsRect.l + 1 &&
      extra.playerRect.b <= diag.viewport[1] &&
      extra.sidebarRect.w >= 150 &&
      extra.hasHeroTitle &&
      extra.heroTitle.length > 0 &&
      extra.hasPlaylistText,
  },
];

// ---------- Shared diagnostics ----------
async function collectDiagnostics(page) {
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
        bottom: Math.round(r.bottom),
        right: Math.round(r.right),
      };
    };
    const canvas = document.querySelector("canvas");
    let glInfo = "no-canvas";
    if (canvas) {
      try {
        const gl = canvas.getContext("webgl2");
        glInfo = gl ? `${gl.getParameter(gl.VERSION)} | ${gl.getParameter(gl.RENDERER)}` : "null-gl";
      } catch (err) {
        glInfo = `err:${String(err)}`;
      }
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isClippedByAncestor = (el) => {
      const r = el.getBoundingClientRect();
      let p = el.parentElement;
      while (p && p !== document.body) {
        const cs = getComputedStyle(p);
        const overflow = `${cs.overflow} ${cs.overflowX} ${cs.overflowY}`;
        if (/(hidden|auto|scroll|clip)/.test(overflow)) {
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
    const shellSel = "div[class*='shell'] > header";
    for (const el of document.querySelectorAll(`${shellSel}, div[class*='shell'] > aside, main, div[class*='shell'] > footer, [role='dialog'], button, h1, input`)) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const outside = r.right > vw + 1 || r.left < -1 || r.bottom > vh + 1 || r.top < -1;
      if (outside && !isClippedByAncestor(el)) {
        offenders.push({
          tag: el.tagName,
          text: (el.textContent || "").trim().slice(0, 24),
          rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
        });
      }
    }
    const topbar = document.querySelector(shellSel);
    const headerOverflow = topbar
      ? Array.from(topbar.querySelectorAll("button")).some((b) => {
          const r = b.getBoundingClientRect();
          const hr = topbar.getBoundingClientRect();
          return r.right > hr.right + 1 || r.left < hr.left - 1;
        })
      : false;

    const activeLine = document.querySelector("aside p[class*='main']");
    const lineHeights = Array.from(document.querySelectorAll("aside p[class*='main']")).map((p) => ({
      text: (p.textContent || "").slice(0, 32),
      h: Math.round(p.getBoundingClientRect().height),
      w: Math.round(p.getBoundingClientRect().width),
      fs: getComputedStyle(p).fontSize,
    }));
    const brandText = (document.querySelector("div[class*='brand']")?.textContent || "")
      .replace(/\s+/g, " ")
      .trim();

    return {
      title: document.title,
      docScroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      viewport: [vw, vh],
      theme: document.documentElement.dataset.theme,
      motion: document.documentElement.dataset.motion,
      brandText,
      brandHasStageTag: /M1|M2|Phase\s*1|Phase\s*2/.test(brandText),
      perfChipVisible: Boolean(topbar?.querySelector("span[title*='WebGL2']")),
      rects: {
        shell: rectOf("div[class*='shell']"),
        topbar: rectOf(shellSel),
        sidebar: rectOf("aside[class*='sidebar']"),
        main: rectOf("main"),
        lyrics: rectOf("aside[class*='panel']"),
        player: rectOf("div[class*='shell'] > footer"),
        dialog: rectOf("[role='dialog']"),
        qrFrame: rectOf("[role='dialog'] img[alt='网易云音乐登录二维码']"),
        canvas: canvas ? { w: canvas.width, h: canvas.height, cssW: canvas.clientWidth, cssH: canvas.clientHeight } : null,
      },
      glInfo,
      headerOverflow,
      offenders: offenders.slice(0, 12),
      lineHeights,
      visibleText: (document.querySelector("main")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
      dialogText: (document.querySelector("[role='dialog']")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
      activeLineVisible: Boolean(activeLine),
      qrVisible: Boolean(document.querySelector("[role='dialog'] img[alt='网易云音乐登录二维码']")),
    };
  });
}

async function collectInteractive(page) {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("main button, footer button, header button"));
    return {
      buttons: buttons.length,
      disabledButtons: buttons.filter((b) => b.disabled).length,
      hasQrImage: Boolean(document.querySelector('[role="dialog"] img[alt="网易云音乐登录二维码"]')),
      canvasCount: document.querySelectorAll("canvas").length,
      virtualRows: document.querySelectorAll("main [style*='translateY']").length,
      brokenImages: Array.from(document.querySelectorAll("img")).filter(
        (img) => img.complete && img.naturalWidth === 0
      ).map((img) => img.getAttribute("src")),
    };
  });
}

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: [
    "--enable-unsafe-swiftshader",
    "--use-angle=swiftshader",
    "--ignore-gpu-blocklist",
    "--hide-scrollbars",
    "--force-color-profile=srgb",
  ],
});

let failed = false;

async function runScenes(outDir, scenes, opts = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const report = { executablePath, base: BASE, phase: opts.phase ?? "phase1", screenshots: [], scenes: [], smoke: null };
  for (const scene of scenes) {
    const viewport = scene.viewport ?? { width: 1280, height: 800 };
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const consoleLogs = [];
    const pageErrors = [];
    const failedRequests = [];
    const badResponses = [];

    page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        consoleLogs.push({ type: msg.type(), text: msg.text() });
      }
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("requestfailed", (req) => {
      failedRequests.push({ url: req.url(), failure: req.failure()?.errorText ?? "failed" });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) badResponses.push({ status: res.status(), url: res.url() });
    });

    const url = `${BASE}/${scene.query}`;
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector(scene.waitFor, { timeout: 15000 });
    await page.evaluate(() => document.fonts.ready);
    if (scene.act) await scene.act(page);
    await page.waitForTimeout(scene.act ? 350 : 1200);

    const diagnostics = await collectDiagnostics(page);
    const extra = scene.extra ? await page.evaluate(scene.extra) : null;
    const interactive = await collectInteractive(page);

    const shotPath = path.join(outDir, scene.name);
    await page.screenshot({ path: shotPath, fullPage: false });
    report.screenshots.push(shotPath);

    const errorLogs = consoleLogs.filter((c) => c.type === "error");
    const sceneReport = {
      name: scene.name,
      url,
      screenshot: shotPath,
      consoleLogs,
      pageErrors,
      failedRequests,
      badResponses,
      diagnostics,
      interactive,
      extra,
    };
    report.scenes.push(sceneReport);

    const sceneSpecificOk =
      scene.name === "login_modal.png"
        ? diagnostics.qrVisible && Boolean(diagnostics.rects.dialog)
        : scene.assert
          ? Boolean(scene.assert(extra, diagnostics))
          : true;
    const ok =
      errorLogs.length === 0 &&
      pageErrors.length === 0 &&
      badResponses.length === 0 &&
      diagnostics.docScroll[0] <= diagnostics.viewport[0] &&
      diagnostics.offenders.length === 0 &&
      !diagnostics.headerOverflow &&
      !diagnostics.brandHasStageTag &&
      !diagnostics.perfChipVisible &&
      interactive.brokenImages.length === 0 &&
      sceneSpecificOk;
    if (!ok) failed = true;
    console.log(
      `${ok ? "PASS" : "CHECK"} ${scene.name} theme=${diagnostics.theme} gl="${diagnostics.glInfo}" scroll=${diagnostics.docScroll} offenders=${diagnostics.offenders.length} consoleErrors=${errorLogs.length} badResponses=${badResponses.length} brokenImages=${interactive.brokenImages.length}`
    );
    if (consoleLogs.length) console.log("  console:", JSON.stringify(consoleLogs));
    if (pageErrors.length) console.log("  pageErrors:", JSON.stringify(pageErrors));
    if (badResponses.length) console.log("  badResponses:", JSON.stringify(badResponses));
    if (diagnostics.offenders.length) console.log("  offenders:", JSON.stringify(diagnostics.offenders));
    if (failedRequests.length) console.log("  failedRequests:", JSON.stringify(failedRequests));
    if (!sceneSpecificOk) console.log("  extra/assert failed:", JSON.stringify(extra));
    if (diagnostics.headerOverflow) console.log("  header overflow detected!");
    if (diagnostics.perfChipVisible) console.log("  perf chip should be hidden by default!");
    if (diagnostics.brandHasStageTag) console.log("  brand still carries a stage tag:", diagnostics.brandText);
    if (interactive.brokenImages.length) console.log("  broken images:", JSON.stringify(interactive.brokenImages));
    await context.close();
  }
  return report;
}

// ---------- Phase 1 smoke (unchanged behaviour) ----------
async function runSmokePhase1() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const smokeErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") smokeErrors.push(m.text());
  });
  page.on("pageerror", (e) => smokeErrors.push(String(e)));
  await page.goto(`${BASE}/?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=1100`, {
    waitUntil: "networkidle",
  });
  await page.waitForSelector("canvas");
  await page.waitForTimeout(500);

  const results = {};

  // 1) Heart toggle on first row.
  const firstHeart = page.locator("main button[aria-label='喜欢'], main button[aria-label='取消喜欢']").first();
  const beforePress = await firstHeart.getAttribute("aria-pressed");
  await firstHeart.click();
  await page.waitForTimeout(120);
  results.heartToggled = (await firstHeart.getAttribute("aria-pressed")) !== beforePress;

  // 2) Play / pause toggle in the player bar.
  const pauseBtn = page.locator("div[class*='shell'] > footer button[aria-label='暂停']");
  await pauseBtn.click();
  await page.waitForTimeout(150);
  results.playPauseToggled = (await page.locator("div[class*='shell'] > footer button[aria-label='播放']").count()) === 1;
  await page.locator("div[class*='shell'] > footer button[aria-label='播放']").click();
  await page.waitForTimeout(120);

  // 3) Playback mode cycles.
  const modeBtn = page.locator("div[class*='shell'] > footer button[data-mode]");
  const modeBefore = await modeBtn.getAttribute("data-mode");
  await modeBtn.click();
  await page.waitForTimeout(80);
  results.modeCycled = (await modeBtn.getAttribute("data-mode")) !== modeBefore;

  // 4) Quality badge cycles.
  const qualityBtn = page.locator("div[class*='shell'] > footer button[aria-label^='音质档位']");
  const qualityBefore = await qualityBtn.textContent();
  await qualityBtn.click();
  await page.waitForTimeout(80);
  results.qualityCycled = (await qualityBtn.textContent()) !== qualityBefore;

  // 5) Seek by clicking the progress slider at ~50%.
  const slider = page.locator("div[class*='shell'] > footer [role='slider']");
  const box = await slider.boundingBox();
  let seekOk = false;
  if (box) {
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
    await page.waitForTimeout(150);
    const val = Number(await slider.getAttribute("aria-valuenow"));
    const max = Number(await slider.getAttribute("aria-valuemax"));
    seekOk = max > 0 && Math.abs(val - max * 0.5) < max * 0.08;
  }
  results.seekOk = seekOk;

  // 6) Theme toggle via topbar (620ms waterline transition).
  const deepBtn = page.locator("div[class*='shell'] > header button", { hasText: "深海" });
  await deepBtn.click();
  await page.waitForTimeout(800);
  results.themeSwitched = (await page.evaluate(() => document.documentElement.dataset.theme)) === "deep";

  // 7) Login modal open via sidebar + close via Escape.
  await page.locator("aside[class*='sidebar'] button[class*='loginBtn']").click();
  await page.waitForSelector("[role='dialog']");
  await page.waitForSelector("[role='dialog'] img[alt='网易云音乐登录二维码']");
  results.modalOpened = true;
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  results.modalClosed = (await page.locator("[role='dialog']").count()) === 0;

  // 8) Switch nav to playlists and ensure virtual rows render.
  await page.locator("aside[class*='sidebar'] nav button", { hasText: "收藏歌单" }).click();
  await page.waitForTimeout(250);
  results.virtualListRows = await page.locator("main [style*='translateY']").count();
  results.smokeErrors = smokeErrors;
  const smokeOk =
    results.heartToggled &&
    results.playPauseToggled &&
    results.modeCycled &&
    results.qualityCycled &&
    results.seekOk &&
    results.themeSwitched &&
    results.modalOpened &&
    results.modalClosed &&
    results.virtualListRows > 0 &&
    smokeErrors.length === 0;
  if (!smokeOk) failed = true;
  console.log(`${smokeOk ? "PASS" : "CHECK"} phase1 smoke`, JSON.stringify(results));
  await context.close();
  return results;
}

// ---------- Phase 2 smoke (M2 interactive flows) ----------
async function runSmokePhase2() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const smokeErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") smokeErrors.push(m.text());
  });
  page.on("pageerror", (e) => smokeErrors.push(String(e)));
  const badResponses = [];
  page.on("response", (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
  });
  const results = {};
  const navClick = async (label) => {
    await page.locator("aside[class*='sidebar'] nav button", { hasText: label }).first().click();
    await page.waitForTimeout(420);
  };
  const bodyText = () => page.evaluate(() => (document.querySelector("main")?.textContent || "").replace(/\s+/g, " "));

  try {
    await page.goto(`${BASE}/?theme=shallows&time=day&weather=clear&motion=ripple&nav=daily&pos=1100`, {
      waitUntil: "networkidle",
    });
    await page.waitForSelector("canvas");
    await page.waitForTimeout(600);

    // 0) Topbar polish: no stage tag, perf chip hidden by default.
    const brand = (await page.locator("div[class*='shell'] > header div[class*='brand']").textContent()) ?? "";
    results.brandClean = brand.includes("FurinaNCM") && brand.includes("枫丹水光") && !/M1|M2/.test(brand);
    results.perfChipHiddenByDefault =
      (await page.locator("div[class*='shell'] > header span[title*='WebGL2']").count()) === 0;

    // 1) Daily dislike removes a card from today's recommendation.
    const dislikeBefore = await page.locator("main button[aria-label^='不喜欢']").count();
    await page.locator("main button[aria-label^='不喜欢']").first().click();
    await page.waitForTimeout(350);
    const dislikeAfter = await page.locator("main button[aria-label^='不喜欢']").count();
    results.dailyDislike = dislikeBefore > 0 && dislikeAfter === dislikeBefore - 1;

    // 2) Search: debounce suggest + tab switch + jump to artist page.
    await navClick("综合搜索");
    const searchInput = page.locator('main input[aria-label="搜索关键词"]');
    await searchInput.click();
    await searchInput.fill("枫丹");
    await page.waitForTimeout(750);
    results.searchSuggestCount = await page.locator("[role='listbox'] [role='option']").count();
    results.searchTabCount = await page.locator("main [role='tab']").count();
    const songText = await bodyText();
    results.searchSongsRendered = songText.includes("La Vaguelette") || songText.includes("扇舞");
    // Clicking outside the search box must close the suggestion overlay (pointerdown capture)
    // so the tabs underneath become clickable on the very next click.
    await page.locator("main h1").click();
    await page.waitForTimeout(200);
    results.suggestClosedOnOutsideClick = (await page.locator("[role='listbox']").count()) === 0;
    await page.locator("main [role='tab']", { hasText: "歌手" }).click();
    await page.waitForTimeout(400);
    const artistTabText = await bodyText();
    results.searchArtistTab = artistTabText.includes("枫丹歌剧院合唱团");
    // Follow from search result card, then verify the button state flips.
    const followCardBtn = page.locator("main div[class*='artistCard'] button[data-followed]").last();
    const followCardBefore = await followCardBtn.getAttribute("data-followed");
    await followCardBtn.click();
    await page.waitForTimeout(200);
    results.searchFollowToggled = (await followCardBtn.getAttribute("data-followed")) !== followCardBefore;
    await followCardBtn.click(); // restore
    await page.waitForTimeout(150);
    await page.locator("main button[aria-label='进入 枫丹歌剧院合唱团 主页']").first().click();
    await page.waitForTimeout(500);
    const artistTitle = ((await page.locator("main h1").textContent()) ?? "").trim();
    results.artistJumped = artistTitle === "枫丹歌剧院合唱团";
    results.artistHeroLoaded = (await bodyText()).includes("热门 50 首");

    // 3) Artist page: follow toggle persists into Following view, tabs switch.
    const followBtn = page.locator("main button[data-followed]").first();
    const followBefore = await followBtn.getAttribute("data-followed");
    await followBtn.click();
    await page.waitForTimeout(250);
    const followAfter = await followBtn.getAttribute("data-followed");
    results.artistFollowToggled = followBefore !== followAfter;
    await page.locator("main [role='tab']", { hasText: "专辑" }).click();
    await page.waitForTimeout(350);
    const albumText = await bodyText();
    results.artistAlbumsTab = albumText.includes("Fontaine") || albumText.includes("Clair de Lune");
    await page.locator("main [role='tab']", { hasText: "热门 50 首" }).click();
    await page.waitForTimeout(300);

    await navClick("关注动态");
    const followingText = await bodyText();
    results.followingPage = followingText.includes("收藏的歌手") && followingText.includes("关注用户");
    const unfollowLoc = page.locator("main button[aria-label='取消关注 枫丹歌剧院合唱团']");
    const followLoc = page.locator("main button[aria-label='关注 枫丹歌剧院合唱团']");
    results.followPersistedIntoFollowing =
      followAfter === "true"
        ? (await unfollowLoc.count()) > 0
        : (await followLoc.count()) > 0;
    // One-click jump from Following to artist page.
    await page.locator("main button[aria-label='进入 HOYO-MiX 主页']").first().click();
    await page.waitForTimeout(450);
    results.followingJumpArtist = ((await page.locator("main h1").textContent()) ?? "").trim() === "HOYO-MiX";
    // Navigate back via sidebar (artist nav isn't in the sidebar; click a module then Following again).
    await navClick("关注动态");
    // Unfollow + refollow toggle on the card list.
    const unfollowBtn = page.locator("main button[aria-label^='取消关注 ']").first();
    if ((await unfollowBtn.count()) > 0) {
      const labelBefore = await unfollowBtn.getAttribute("aria-label");
      await unfollowBtn.click();
      await page.waitForTimeout(200);
      results.followingUnfollowToggle =
        (await page.locator("main button[aria-label='关注 " + labelBefore.replace("取消关注 ", "") + "']").count()) > 0;
      await page.locator("main button[aria-label='关注 " + labelBefore.replace("取消关注 ", "") + "']").first().click();
      await page.waitForTimeout(200);
    } else {
      results.followingUnfollowToggle = false;
    }

    // 4) Downloads: enqueue daily recs, cancel, retry, remove; local-first badges.
    await navClick("离线曲库");
    await page.waitForSelector("main [role='progressbar']");
    const queueBefore = await page.locator("main button[aria-label^='取消下载'], main button[aria-label^='移除任务']").count();
    const enqueueBtn = page.locator("main button", { hasText: "缓存今日推荐" });
    results.enqueueBtnEnabled = (await enqueueBtn.count()) > 0 && !(await enqueueBtn.first().isDisabled());
    if ((await enqueueBtn.count()) > 0) {
      await enqueueBtn.first().click();
      await page.waitForTimeout(350);
    }
    const queueAfter = await page.locator("main button[aria-label^='取消下载'], main button[aria-label^='移除任务']").count();
    results.downloadsEnqueued = queueAfter > queueBefore;
    const cancelBtn = page.locator("main button[aria-label^='取消下载']").first();
    if ((await cancelBtn.count()) > 0) {
      await cancelBtn.click();
      await page.waitForTimeout(250);
      results.downloadCancelled = (await page.locator("main [data-state='cancelled']").count()) >= 1;
      const retryBtn = page.locator("main button[aria-label^='重试下载']").first();
      results.retryBtnVisible = (await retryBtn.count()) > 0;
      if ((await retryBtn.count()) > 0) {
        await retryBtn.click();
        await page.waitForTimeout(300);
        results.downloadRetried = (await page.locator("main [data-state='queued'], main [data-state='running']").count()) >= 1;
      }
    } else {
      results.downloadCancelled = false;
      results.downloadRetried = false;
    }
    const offlineBefore = await page.locator("main button[aria-label^='删除离线']").count();
    const deleteBtn = page.locator("main button[aria-label^='删除离线']").first();
    if ((await deleteBtn.count()) > 0) {
      await deleteBtn.click();
      await page.waitForTimeout(250);
    }
    const offlineAfter = await page.locator("main button[aria-label^='删除离线']").count();
    results.offlineDelete = offlineBefore > 0 && offlineAfter === offlineBefore - 1;
    results.localBadges = await page.locator("main span[data-on='true']").count();
    // Play an offline track (local-first route).
    const playOffline = page.locator("main button[aria-label^='播放离线']").first();
    if ((await playOffline.count()) > 0) {
      await playOffline.click();
      await page.waitForTimeout(300);
      results.offlinePlay = (await page.locator("div[class*='shell'] > footer").textContent() || "").length > 0;
    } else {
      results.offlinePlay = false;
    }

    // 5) Loved playlist: heart-intelligence ghost action.
    await navClick("我喜欢的音乐");
    const heartBtn = page.locator("main button", { hasText: "心动模式" });
    results.heartActionVisible = (await heartBtn.count()) > 0;
    if ((await heartBtn.count()) > 0) {
      await heartBtn.first().click();
      await page.waitForTimeout(450);
      results.heartActionRan = (await bodyText()).includes("心动");
    }

    // 6) Settings: theme switch, accent, motion, perf overlay, alpha, hotkeys, save, module trim.
    await navClick("音频与主题设置");
    await page.waitForSelector("main [role='switch']");
    results.settingsDefaults = {
      theme: await page.evaluate(() => document.documentElement.dataset.theme),
      autoDive: await page.locator("main [role='switch'][aria-label='日落自动潜入深海']").getAttribute("aria-checked"),
    };
    const themeSeg = page.locator("main [role='group'][aria-label='水深主题']");
    await themeSeg.locator("button", { hasText: "深海" }).click();
    await page.waitForTimeout(950);
    results.settingsThemeSwitch = (await page.evaluate(() => document.documentElement.dataset.theme)) === "deep";
    await page.locator("main button[aria-label='主色：晨露青']").click();
    await page.waitForTimeout(150);
    results.accentApplied =
      (await page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--user-accent").trim().toUpperCase()
      )) === "#1B9E8B";
    await page.locator("main [role='group'][aria-label='动效档位'] button", { hasText: "静谧" }).click();
    await page.waitForTimeout(200);
    results.motionApplied = (await page.evaluate(() => document.documentElement.dataset.motion)) === "calm";
    const perfSwitch = page.locator("main [role='switch'][aria-label='显示性能浮标']");
    await perfSwitch.click();
    await page.waitForTimeout(250);
    results.perfOverlayShown =
      (await page.locator("div[class*='shell'] > header span[title*='WebGL2']").count()) === 1;
    await perfSwitch.click();
    await page.waitForTimeout(200);
    results.perfOverlayHiddenAgain =
      (await page.locator("div[class*='shell'] > header span[title*='WebGL2']").count()) === 0;

    const range = page.locator("main input[aria-label='面板透明度']");
    await range.focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(150);
    const alphaAfterRight = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--user-surface-alpha").trim()
    );
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(150);
    const alphaAfterLeft = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--user-surface-alpha").trim()
    );
    results.alphaVarApplied = alphaAfterRight !== "" && alphaAfterLeft === "";

    // Hotkey validation: invalid chord disables save; valid restores and saves.
    const likeInput = page.locator("main input[aria-label='红心快捷键']");
    await likeInput.fill("L");
    await page.waitForTimeout(250);
    const saveBtn = page.locator("main button", { hasText: "保存设置" });
    const footerTextInvalid = (await page.locator("main footer").textContent()) ?? "";
    results.hotkeyInvalidBlocked =
      footerTextInvalid.includes("快捷键待修正") && (await saveBtn.first().isDisabled());
    await likeInput.fill("Ctrl+Alt+L");
    await page.waitForTimeout(250);
    results.hotkeyValidRestored = !(await saveBtn.first().isDisabled());
    await saveBtn.first().click();
    await page.waitForTimeout(350);
    const footerTextSaved = (await page.locator("main footer").textContent()) ?? "";
    results.settingsSaved = footerTextSaved.includes("已保存并应用");

    // Sidebar module trimming hides the nav entry and brings it back.
    const trimTag = page.locator("main button[class*='moduleTag']", { hasText: "关注动态" });
    await trimTag.first().click();
    await page.waitForTimeout(250);
    const navAfterTrim = await page
      .locator("aside[class*='sidebar'] nav button", { hasText: "关注动态" })
      .count();
    await trimTag.first().click();
    await page.waitForTimeout(250);
    const navAfterRestore = await page
      .locator("aside[class*='sidebar'] nav button", { hasText: "关注动态" })
      .count();
    results.sidebarModuleTrim = navAfterTrim === 0 && navAfterRestore === 1;

    // Reset back to defaults so the smoke ends from a clean slate.
    await page.locator("main button", { hasText: "恢复默认" }).first().click();
    await page.waitForTimeout(300);
    results.settingsReset = (await page.evaluate(() => document.documentElement.dataset.theme)) === "shallows";
  } catch (err) {
    smokeErrors.push(`smoke-exception: ${String(err)}`);
  }

  results.smokeErrors = smokeErrors;
  results.badResponses = badResponses;
  const booleanKeys = [
    "brandClean",
    "perfChipHiddenByDefault",
    "dailyDislike",
    "searchSongsRendered",
    "suggestClosedOnOutsideClick",
    "searchArtistTab",
    "searchFollowToggled",
    "artistJumped",
    "artistHeroLoaded",
    "artistFollowToggled",
    "artistAlbumsTab",
    "followingPage",
    "followPersistedIntoFollowing",
    "followingJumpArtist",
    "followingUnfollowToggle",
    "enqueueBtnEnabled",
    "downloadsEnqueued",
    "downloadCancelled",
    "retryBtnVisible",
    "downloadRetried",
    "offlineDelete",
    "offlinePlay",
    "heartActionVisible",
    "heartActionRan",
    "settingsThemeSwitch",
    "accentApplied",
    "motionApplied",
    "perfOverlayShown",
    "perfOverlayHiddenAgain",
    "alphaVarApplied",
    "hotkeyInvalidBlocked",
    "hotkeyValidRestored",
    "settingsSaved",
    "sidebarModuleTrim",
    "settingsReset",
  ];
  const smokeOk =
    booleanKeys.every((k) => results[k] === true) &&
    results.searchSuggestCount >= 3 &&
    results.searchTabCount === 4 &&
    results.localBadges >= 3 &&
    smokeErrors.length === 0 &&
    badResponses.length === 0;
  if (!smokeOk) failed = true;
  console.log(`${smokeOk ? "PASS" : "CHECK"} phase2 smoke`, JSON.stringify(results));
  await context.close();
  return results;
}

// ---------- Phase 3 smoke (M3 cloud drive end-to-end in browser demo mode) ----------
async function runSmokePhase3() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const smokeErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") smokeErrors.push(m.text());
  });
  page.on("pageerror", (e) => smokeErrors.push(String(e)));
  const badResponses = [];
  page.on("response", (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
  });
  const results = {};
  const bodyText = () => page.evaluate(() => (document.querySelector("main")?.textContent || "").replace(/\s+/g, " "));
  const uploadCount = () => page.locator("main div[class*='uploadRow']").count();
  const trackCount = () => page.locator("main div[class*='trackRow']").count();
  const uploadStates = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll("main div[class*='uploadRow']")).map((r) => r.getAttribute("data-state"))
    );
  const uploadRow = (title) => page.locator("main div[class*='uploadRow']", { hasText: title }).first();
  const matchedRows = () => page.locator("main div[class*='trackRow']", { hasText: "已匹配 #" }).count();
  const unmatchedRows = () => page.locator("main div[class*='trackRow']", { hasText: "未匹配" }).count();

  try {
    await page.goto(`${BASE}/?theme=shallows&time=day&weather=clear&motion=ripple&nav=cloud&pos=1100`, {
      waitUntil: "networkidle",
    });
    await page.waitForSelector("main [role='meter']");
    await page.waitForTimeout(450);

    // 0) Sidebar entry + initial demo data (8 tracks, 4 upload tasks, 60 GiB quota).
    const navCloud = page.locator("aside[class*='sidebar'] nav button", { hasText: "音乐云盘" });
    results.sidebarCloudEntry =
      (await navCloud.count()) === 1 && (await navCloud.first().getAttribute("data-active")) === "true";
    results.initialTracks = (await trackCount()) === 8;
    results.initialUploads = (await uploadCount()) === 4;
    const initialText = await bodyText();
    results.quotaShown = initialText.includes("60.0 GB") && initialText.includes("容量使用");
    results.initialMeter = Number(await page.locator("main [role='meter']").getAttribute("aria-valuenow")) > 0;
    results.initialStates = await uploadStates();

    // 1) Cancel the in-flight NOS task and the queued demo task (cancel button on active rows).
    await uploadRow("Théâtre de l'Opéra").locator("button[aria-label^='取消上传']").click();
    await page.waitForTimeout(150);
    await uploadRow("Goutte d'eau（Hi-Res）").locator("button[aria-label^='取消上传']").click();
    await page.waitForTimeout(180);
    results.cancelInFlight = (await uploadRow("Théâtre de l'Opéra").getAttribute("data-state")) === "cancelled";
    results.cancelQueued = (await uploadRow("Goutte d'eau（Hi-Res）").getAttribute("data-state")) === "cancelled";

    // 2) Upload button enqueues sample files (one instant + one chunked NOS).
    await page.locator("main button", { hasText: "上传本地音频" }).first().click();
    await page.waitForTimeout(250);
    results.uploadEnqueued = (await uploadCount()) === 6;
    results.sampleStatesAfterEnqueue = await uploadStates();

    // 3) Cancel the queued chunked sample → retry brings it back to queued.
    const chunkRow = () => uploadRow("Fontaine Suite（清晨版）");
    await chunkRow().locator("button[aria-label^='取消上传']").click();
    await page.waitForTimeout(220);
    results.cancelSampleQueued = (await chunkRow().getAttribute("data-state")) === "cancelled";
    const retrySample = chunkRow().locator("button[aria-label^='重试上传']");
    results.retryBtnShown = (await retrySample.count()) === 1;
    await retrySample.click();
    await page.waitForTimeout(200);
    results.retrySampleRequeued = (await chunkRow().getAttribute("data-state")) === "queued";

    // 4) The 5.4 MB sample finishes via MD5 秒传 and is published into the track list.
    let instantDone = false;
    for (let i = 0; i < 45; i += 1) {
      await page.waitForTimeout(300);
      if ((await uploadRow("La Vaguelette（轻涟）· 单曲").getAttribute("data-state")) === "done") {
        instantDone = true;
        break;
      }
    }
    results.instantUploadDone = instantDone;
    await page.waitForTimeout(200);
    const instantTxt = (await uploadRow("La Vaguelette（轻涟）· 单曲").textContent()) || "";
    results.instantModeChip = instantTxt.includes("MD5 秒传");
    results.trackPublishedByInstant = (await trackCount()) === 9;
    const topRowText = (await page.locator("main div[class*='trackRow']").first().textContent()) || "";
    results.publishedTrackAtTop = topRowText.includes("La Vaguelette（轻涟）· 单曲") && topRowText.includes("未匹配");

    // 5) The 33.6 MB sample goes through NOS 分片 upload with chunk progress, then publishes.
    let sawNosUploading = false;
    for (let i = 0; i < 35; i += 1) {
      await page.waitForTimeout(300);
      const st = await chunkRow().getAttribute("data-state");
      const rowTxt = (await chunkRow().textContent()) || "";
      if (st === "uploading" && rowTxt.includes("分片") && rowTxt.includes("NOS 分片")) {
        sawNosUploading = true;
      }
      if (st === "done") break;
    }
    results.nosChunkUploading = sawNosUploading;
    results.nosUploadDone = (await chunkRow().getAttribute("data-state")) === "done";
    results.trackPublishedByNos = (await trackCount()) === 10;

    // 6) Match modal: unknown ID shows an error and keeps the dialog; choosing a candidate + confirm binds it.
    const matchedBefore = await matchedRows();
    const unmatchedBefore = await unmatchedRows();
    const matchRow = page.locator("main div[class*='trackRow']", { hasText: "未匹配" }).first();
    await matchRow.locator("button[aria-label^='匹配曲库']").click();
    await page.waitForSelector("[role='dialog']");
    results.matchModalOpened = true;
    await page.locator("#cloud-match-id").fill("999999");
    await page.locator("[role='dialog'] button", { hasText: "确认匹配" }).click();
    await page.waitForTimeout(280);
    const errText = (await page.locator("[role='dialog'] [role='alert']").textContent()) || "";
    results.matchRejectsUnknown =
      errText.includes("未找到官方曲目 #999999") && (await page.locator("[role='dialog']").count()) === 1;
    await page.locator("[role='dialog'] [role='option']", { hasText: "La Vaguelette" }).first().click();
    await page.waitForTimeout(200);
    results.candidateFillsInput = (await page.locator("#cloud-match-id").inputValue()) === "1";
    results.candidateSelected = (await page.locator("[role='dialog'] [role='option'][aria-selected='true']").count()) === 1;
    await page.locator("[role='dialog'] button", { hasText: "确认匹配" }).click();
    await page.waitForTimeout(350);
    results.matchModalClosed = (await page.locator("[role='dialog']").count()) === 0;
    results.matchApplied = (await matchedRows()) === matchedBefore + 1 && (await unmatchedRows()) === unmatchedBefore - 1;
    results.matchToast = (await bodyText()).includes("已匹配官方曲目 #1");

    // 7) Delete confirmation removes a cloud track.
    const tracksBeforeDelete = await trackCount();
    await page
      .locator("main div[class*='trackRow']", { hasText: "深海回响（Demo）" })
      .first()
      .locator("button[aria-label^='删除云盘曲目']")
      .click();
    await page.waitForSelector("[role='dialog']");
    results.deleteConfirmOpened = ((await page.locator("[role='dialog']").textContent()) || "").includes("删除云盘曲目？");
    await page.locator("[role='dialog'] button", { hasText: "确认删除" }).click();
    await page.waitForTimeout(300);
    results.deleteRemovedRow =
      (await page.locator("main div[class*='trackRow']", { hasText: "深海回响（Demo）" }).count()) === 0;
    results.deleteCount = (await trackCount()) === tracksBeforeDelete - 1;
    results.deleteToast = (await bodyText()).includes("已从音乐云盘删除");

    // 8) Clicking a row plays the cloud queue in the global player.
    const playRow = page.locator("main div[class*='trackRow']").first();
    const playTitle = ((await playRow.locator("button[class*='trackTitleBtn']").textContent()) || "").trim();
    await playRow.locator("button[class*='trackTitleBtn']").click();
    await page.waitForTimeout(350);
    const footerText = (await page.locator("div[class*='shell'] > footer").textContent()) || "";
    results.playUpdatesPlayer = playTitle.length > 0 && footerText.includes(playTitle);
    results.playMarksCurrent = (await playRow.getAttribute("data-current")) === "true";
    results.playSetsPauseBtn =
      (await page.locator("div[class*='shell'] > footer button[aria-label='暂停']").count()) === 1;

    // 9) Settings: 8/8 sidebar modules incl. 音乐云盘, and trimming it off/on works.
    await page.locator("aside[class*='sidebar'] nav button", { hasText: "音频与主题设置" }).first().click();
    await page.waitForSelector("main [role='switch']");
    await page.waitForTimeout(300);
    const tags = page.locator("main button[class*='moduleTag']");
    results.settingsModuleCount = (await tags.count()) === 8;
    const settingsTxt = await bodyText();
    results.settingsEightOfEight = settingsTxt.includes("已启用 8 / 8") && settingsTxt.includes("音乐云盘");
    const cloudTag = page.locator("main button[class*='moduleTag']", { hasText: "音乐云盘" }).first();
    await cloudTag.click();
    await page.waitForTimeout(260);
    results.cloudTrimmed =
      (await page.locator("aside[class*='sidebar'] nav button", { hasText: "音乐云盘" }).count()) === 0;
    results.settingsSevenOfEight = (await bodyText()).includes("已启用 7 / 8");
    await cloudTag.click();
    await page.waitForTimeout(260);
    results.cloudRestored =
      (await page.locator("aside[class*='sidebar'] nav button", { hasText: "音乐云盘" }).count()) === 1;
    results.settingsEightAgain = (await bodyText()).includes("已启用 8 / 8");
  } catch (err) {
    smokeErrors.push(`smoke-exception: ${String(err)}`);
  }

  results.smokeErrors = smokeErrors;
  results.badResponses = badResponses;
  const booleanKeys = [
    "sidebarCloudEntry",
    "initialTracks",
    "initialUploads",
    "quotaShown",
    "initialMeter",
    "cancelInFlight",
    "cancelQueued",
    "uploadEnqueued",
    "cancelSampleQueued",
    "retryBtnShown",
    "retrySampleRequeued",
    "instantUploadDone",
    "instantModeChip",
    "trackPublishedByInstant",
    "publishedTrackAtTop",
    "nosChunkUploading",
    "nosUploadDone",
    "trackPublishedByNos",
    "matchModalOpened",
    "matchRejectsUnknown",
    "candidateFillsInput",
    "candidateSelected",
    "matchModalClosed",
    "matchApplied",
    "matchToast",
    "deleteConfirmOpened",
    "deleteRemovedRow",
    "deleteCount",
    "deleteToast",
    "playUpdatesPlayer",
    "playMarksCurrent",
    "playSetsPauseBtn",
    "settingsModuleCount",
    "settingsEightOfEight",
    "cloudTrimmed",
    "settingsSevenOfEight",
    "cloudRestored",
    "settingsEightAgain",
  ];
  const smokeOk =
    booleanKeys.every((k) => results[k] === true) && smokeErrors.length === 0 && badResponses.length === 0;
  if (!smokeOk) failed = true;
  console.log(`${smokeOk ? "PASS" : "CHECK"} phase3 smoke`, JSON.stringify(results));
  await context.close();
  return results;
}

for (const phase of PHASES) {
  if (phase === "phase1") {
    const outDir = path.resolve("visual-checks/phase1");
    const report = await runScenes(outDir, PHASE1_SCENES, { phase: "phase1" });
    report.smoke = await runSmokePhase1();
    fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  } else if (phase === "phase2") {
    const outDir = path.resolve("visual-checks/phase2");
    const report = await runScenes(outDir, PHASE2_SCENES, { phase: "phase2" });
    report.smoke = await runSmokePhase2();
    fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  } else if (phase === "phase3") {
    const outDir = path.resolve("visual-checks/phase3");
    const report = await runScenes(outDir, PHASE3_SCENES, { phase: "phase3" });
    report.smoke = await runSmokePhase3();
    fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  } else {
    console.error(`Unknown phase: ${phase}`);
    failed = true;
  }
}

await browser.close();
process.exit(failed ? 2 : 0);
