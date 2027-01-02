import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { AlbumLink } from "./AlbumLink";
import { AnchoredPopoverPortal } from "./AnchoredPopoverPortal";
import { ArtistLinks } from "./ArtistLinks";
import { CoverSpectrumRing } from "./CoverSpectrumRing";
import { CrossfadeCover } from "./CrossfadeCover";
import { ImmersiveBackdrop } from "./ImmersiveBackdrop";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { isTauri } from "../lib/env";
import { FLAT_ASSETS, spawnFlatSparkles } from "../lib/furinaFlat";
import {
  computeCoverFlipDelta,
  computeTranslateOnlyFlip,
  IMMERSIVE_TIMINGS,
  registerImmersiveAnchor,
  resolveCollapseTarget,
  setWindowFullscreen,
} from "../lib/immersive";
import {
  effectivePositionMs,
  formatLyricOffset,
  LYRIC_OFFSET_MAX,
  LYRIC_OFFSET_MIN,
} from "../lib/lyricOffset";
import { isLosslessGrade, QUALITY_LABEL, type QualityLevel } from "../lib/models";
import { isOsReducedMotion, isSpatialMotionDisabled, MOTION_DURATIONS } from "../lib/motion";
import { registerRafTask } from "../lib/rafScheduler";
import {
  computeCharFills,
  findActiveLineIndex,
  interpolatePositionMs,
  lyricHasPhonetics,
  lyricSourceBadge,
  nextPhoneticMode,
  phoneticModeChipLabel,
  resolveLinePhonetic,
  splitLyricLineTokens,
} from "../lib/lyric";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";
import styles from "./LyricPanel.module.css";

function IconCollapse() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function IconFullscreen({ active }: { active: boolean }) {
  return active ? (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M4 15h4a1 1 0 0 1 1 1v4M15 20v-4a1 1 0 0 1 1-1h4" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" />
    </svg>
  );
}

/**
 * 右侧「正在播放」栏 & 独占沉浸播放页（单实例复用，零重复 Canvas / 歌词挂载）：
 * 顶部标题 / 沉浸顶栏 + 大圆形香槟金饰边专辑封面 + 皇冠孤峰频谱环 + 1:30 小帽子 + 逐字歌词。
 * 播放头在本地 rAF 内插值，逐字扫光进度通过 CSS `--p` 直写字符 span —— 零高频 React 重渲染与 IPC。
 */
export function LyricPanel() {
  const lyric = useLibraryStore((s) => s.lyric);
  const lyricTrackId = useLibraryStore((s) => s.lyricTrackId);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const quality = usePlayerStore((s) => s.quality);
  const loading = usePlayerStore((s) => s.loading);
  const streamLevel = usePlayerStore((s) => s.streamLevel);
  const streamBr = usePlayerStore((s) => s.streamBr);
  const streamSampleRate = usePlayerStore((s) => s.streamSampleRate);
  const streamEncodeType = usePlayerStore((s) => s.streamEncodeType);
  const lyricOffsetMs = usePlayerStore((s) => s.lyricOffsetMs);
  const nudgeLyricOffset = usePlayerStore((s) => s.nudgeLyricOffset);
  const resetLyricOffset = usePlayerStore((s) => s.resetLyricOffset);
  const immersiveOpen = useUiStore((s) => s.immersiveOpen);
  const immersivePhase = useUiStore((s) => s.immersivePhase);
  const immersiveOrigin = useUiStore((s) => s.immersiveOrigin);
  const immersiveFlipSeq = useUiStore((s) => s.immersiveFlipSeq);
  const immersiveAnimating = useUiStore((s) => s.immersiveAnimating);
  const isFullscreen = useUiStore((s) => s.isFullscreen);
  const immersiveChromeHidden = useUiStore((s) => s.immersiveChromeHidden);
  const beginCollapseImmersive = useUiStore((s) => s.beginCollapseImmersive);
  const finishImmersiveEnter = useUiStore((s) => s.finishImmersiveEnter);
  const finishImmersiveCollapse = useUiStore((s) => s.finishImmersiveCollapse);
  const setFullscreen = useUiStore((s) => s.setFullscreen);

  const lines = useMemo(() => lyric.lines, [lyric]);
  const tokenizedLines = useMemo(
    () => lines.map((line) => splitLyricLineTokens(line.text)),
    [lines]
  );
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLDivElement | null>>([]);
  const charRefs = useRef<Array<Array<HTMLSpanElement | null>>>([]);
  const activeLineIndexRef = useRef(-1);

  const centerLineInViewport = (idx: number, smooth: boolean) => {
    const box = viewportRef.current;
    const activeEl = idx >= 0 ? lineRefs.current[idx] : null;
    if (!box || !activeEl || box.clientHeight <= 0) return;
    const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight);
    const targetTop = Math.min(
      maxScroll,
      Math.max(0, activeEl.offsetTop - (box.clientHeight - activeEl.offsetHeight) / 2)
    );
    if (typeof box.scrollTo === "function") {
      box.scrollTo({ top: targetTop, behavior: smooth ? "smooth" : "auto" });
    } else {
      box.scrollTop = targetTop;
    }
  };

  useEffect(() => {
    lineRefs.current.length = lines.length;
    charRefs.current.length = lines.length;
    let lastActive = -1;
    let hasCenteredOnce = false;
    const lastFill = new WeakMap<HTMLSpanElement, number>();
    const hasWordTiming = lines.some((l) => l.words && l.words.length > 0);

    const tick = () => {
      const s = usePlayerStore.getState();
      const rawMs = interpolatePositionMs(
        {
          playing: s.playing,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        Date.now()
      );
      const t = effectivePositionMs(rawMs, s.lyricOffsetMs);

      const active = findActiveLineIndex(lines, t);

      if (active !== lastActive) {
        lastActive = active;
        activeLineIndexRef.current = active;
        for (let i = 0; i < lines.length; i += 1) {
          const el = lineRefs.current[i];
          if (!el) continue;
          const dist = Math.abs(i - active);
          const state = i === active ? "active" : i < active ? "passed" : "upcoming";
          const proximity = dist === 0 ? "0" : dist === 1 ? "1" : dist === 2 ? "2" : "far";
          if (el.dataset.state !== state) el.dataset.state = state;
          if (el.dataset.prox !== proximity) el.dataset.prox = proximity;
        }
        if (active >= 0) {
          const useSmooth = hasCenteredOnce && !isSpatialMotionDisabled();
          centerLineInViewport(active, useSmooth);
          hasCenteredOnce = true;
        }
      }

      const line = lines[active];
      const chars = charRefs.current[active];
      if (line && chars) {
        const fills = computeCharFills(line, t);
        for (let ci = 0; ci < chars.length; ci += 1) {
          const span = chars[ci];
          if (!span) continue;
          const f = fills[ci] ?? 0;
          const prev = lastFill.get(span) ?? -1;
          if (Math.abs(f - prev) > 0.006) {
            lastFill.set(span, f);
            span.style.setProperty("--p", `${(f * 100).toFixed(1)}%`);
          }
        }
      }

      return s.playing && lines.length > 0 && !document.hidden;
    };

    // Word-level YRC/TTML sweeps at 30fps (45fps in vivid); pure line-level LRC ticks at 15fps.
    const wordFps = () => (useUiStore.getState().motion === "vivid" ? 45 : 30);
    const rafTask = registerRafTask(tick, { maxFps: hasWordTiming ? wordFps() : 15 });
    const schedule = () => {
      rafTask.wake();
    };

    const onVisibility = () => {
      if (!document.hidden) schedule();
    };

    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribe = usePlayerStore.subscribe((state, prev) => {
      if (
        state.playing !== prev.playing ||
        state.positionMs !== prev.positionMs ||
        state.hostTimestampMs !== prev.hostTimestampMs ||
        state.durationMs !== prev.durationMs ||
        state.playbackRate !== prev.playbackRate ||
        state.lyricOffsetMs !== prev.lyricOffsetMs ||
        state.currentTrack.id !== prev.currentTrack.id
      ) {
        schedule();
      }
    });

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribe();
      rafTask.dispose();
    };
  }, [lines]);

  const visualStyle = useUiStore((s) => s.visualStyle);
  const motion = useUiStore((s) => s.motion);
  const phoneticMode = useSettingsStore((s) => s.lyric_phonetic_mode);
  const updateSettings = useSettingsStore((s) => s.update);
  const spectrumMode = useSettingsStore((s) => s.spectrum_mode);
  const showCoverSpectrum = spectrumMode === "both" || spectrumMode === "cover";
  const panelRef = useRef<HTMLElement | null>(null);
  const coverStageRef = useRef<HTMLDivElement | null>(null);
  const coverFrameRef = useRef<HTMLDivElement | null>(null);
  const coverClipRef = useRef<HTMLDivElement | null>(null);
  const coverPulseRef = useRef<HTMLDivElement | null>(null);
  const flyingCoverRef = useRef<HTMLDivElement | null>(null);
  const dockExitGhostRef = useRef<HTMLDivElement | null>(null);
  const hatRef = useRef<SVGSVGElement | null>(null);
  const metaRef = useRef<HTMLDivElement | null>(null);
  const topControlsRef = useRef<HTMLDivElement | null>(null);
  const wasDockedRef = useRef(immersivePhase === "docked");
  const dockExitActiveRef = useRef(false);
  const pendingDockEntranceRef = useRef(false);
  const dockEnterAnimRef = useRef<Animation | null>(null);
  const dockExitAnimRef = useRef<Animation | null>(null);

  const useImmersiveShell =
    immersivePhase === "entering" ||
    immersivePhase === "open" ||
    immersivePhase === "exiting";
  const osReduced = isOsReducedMotion();
  const reducedMotion = isSpatialMotionDisabled(motion);
  const showFlyingCoverPortal =
    (immersivePhase === "entering" || immersivePhase === "exiting") &&
    !reducedMotion &&
    typeof document !== "undefined";

  // Track phase transitions cleanly across StrictMode double-invocations.
  if (immersivePhase === "docked") {
    wasDockedRef.current = true;
    dockExitActiveRef.current = false;
  } else if (immersivePhase === "entering") {
    if (wasDockedRef.current) {
      dockExitActiveRef.current = true;
    }
    pendingDockEntranceRef.current = false;
  } else if (immersivePhase === "exiting") {
    wasDockedRef.current = false;
    dockExitActiveRef.current = false;
    pendingDockEntranceRef.current = true;
  } else {
    wasDockedRef.current = false;
    dockExitActiveRef.current = false;
    pendingDockEntranceRef.current = false;
  }

  const showDockExitGhost =
    immersivePhase === "entering" && dockExitActiveRef.current && !osReduced;

  useEffect(() => {
    registerImmersiveAnchor("lyric-cover", coverFrameRef.current);
    registerImmersiveAnchor("lyric-meta", metaRef.current);
    registerImmersiveAnchor("lyric-lines", viewportRef.current);
    return () => {
      registerImmersiveAnchor("lyric-cover", null);
      registerImmersiveAnchor("lyric-meta", null);
      registerImmersiveAnchor("lyric-lines", null);
    };
  }, [useImmersiveShell, lyricTrackId, lines.length]);

  useEffect(() => {
    if (!showCoverSpectrum) {
      const el = coverPulseRef.current;
      if (el) {
        el.style.transform = "";
        delete el.dataset.beatPulse;
      }
    }
  }, [showCoverSpectrum]);

  // Keep symmetric 50% top/bottom spacers synced to viewport height so the active
  // line (first, middle, or last) always stays dead-center on mount, resize, fullscreen, and mode switches.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (!box || lines.length === 0) return;

    const resolveActiveIndex = () => {
      const s = usePlayerStore.getState();
      const rawMs = interpolatePositionMs(
        {
          playing: s.playing,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        Date.now()
      );
      const t = effectivePositionMs(rawMs, s.lyricOffsetMs);
      const idx = findActiveLineIndex(lines, t);
      activeLineIndexRef.current = idx;
      return idx;
    };

    const syncSpacerAndCenter = (smooth: boolean) => {
      const h = box.clientHeight;
      if (h <= 0) return;
      const halfPad = `${Math.ceil(h / 2)}px`;
      if (box.style.getPropertyValue("--lyric-center-pad") !== halfPad) {
        box.style.setProperty("--lyric-center-pad", halfPad);
      }
      const idx =
        activeLineIndexRef.current >= 0 ? activeLineIndexRef.current : resolveActiveIndex();
      centerLineInViewport(idx >= 0 ? idx : 0, smooth);
    };

    syncSpacerAndCenter(false);
    const raf = window.requestAnimationFrame(() => syncSpacerAndCenter(false));
    const timer = window.setTimeout(() => {
      resolveActiveIndex();
      syncSpacerAndCenter(!isSpatialMotionDisabled(motion));
    }, 120);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        syncSpacerAndCenter(false);
      });
      ro.observe(box);
    }

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      ro?.disconnect();
    };
  }, [
    useImmersiveShell,
    immersivePhase,
    isFullscreen,
    lyricTrackId,
    lyric.source,
    lyric.provider,
    lines,
    motion,
  ]);

  // Real non-linear FLIP choreography (expand & reverse-collapse):
  // The flying circular album cover is rendered in a top-level document.body portal
  // (`position: fixed; z-index: 9999; pointer-events: none`) so it ALWAYS glides strictly
  // above PlayerBar (z-index: 80) in both open and close directions without any clipping or dimming.
  useLayoutEffect(() => {
    if (immersivePhase !== "entering" && immersivePhase !== "exiting") return;

    const panelEl = panelRef.current;
    const stageEl = coverStageRef.current;
    const frameEl = coverFrameRef.current;
    const clipEl = coverClipRef.current;
    const pulseEl = coverPulseRef.current;
    const flyingEl = flyingCoverRef.current;
    const hatEl = hatRef.current;
    const metaEl = metaRef.current;
    const linesEl = viewportRef.current;
    const topEl = topControlsRef.current;

    const clearInline = () => {
      if (panelEl) {
        panelEl.style.transition = "";
        panelEl.style.opacity = "";
      }
      if (stageEl) {
        stageEl.style.transition = "";
        stageEl.style.transform = "";
      }
      if (pulseEl) {
        pulseEl.style.visibility = "";
      }
      if (flyingEl) {
        flyingEl.style.transition = "";
        flyingEl.style.transform = "";
        flyingEl.style.opacity = "0";
      }
      if (frameEl) {
        frameEl.style.transition = "";
        frameEl.style.borderRadius = "";
        frameEl.style.visibility = "";
      }
      if (clipEl) {
        clipEl.style.transition = "";
        clipEl.style.clipPath = "";
      }
      if (hatEl) {
        hatEl.style.transition = "";
        hatEl.style.opacity = "";
      }
      if (metaEl) {
        metaEl.style.transition = "";
        metaEl.style.transform = "";
        metaEl.style.opacity = "";
      }
      if (linesEl) {
        linesEl.style.transition = "";
        linesEl.style.transform = "";
        linesEl.style.opacity = "";
      }
      if (topEl) {
        topEl.style.transition = "";
        topEl.style.transform = "";
        topEl.style.opacity = "";
      }
    };

    clearInline();
    const reduced = isSpatialMotionDisabled(motion);
    const snap = useUiStore.getState().immersiveSnapshot;
    const ease = IMMERSIVE_TIMINGS.easing;
    let timer = 0;

    if (immersivePhase === "entering") {
      if (reduced) {
        if (panelEl) {
          panelEl.style.transition = "none";
          panelEl.style.opacity = "0";
          void panelEl.offsetWidth;
          panelEl.style.transition = `opacity ${IMMERSIVE_TIMINGS.calmFadeMs}ms ease`;
          panelEl.style.opacity = "1";
        }
        timer = window.setTimeout(() => {
          clearInline();
          finishImmersiveEnter();
        }, IMMERSIVE_TIMINGS.calmFadeMs + 20);
        return () => {
          window.clearTimeout(timer);
          clearInline();
        };
      }

      const finalCover = frameEl ? frameEl.getBoundingClientRect() : null;
      const coverDelta = computeCoverFlipDelta(snap?.coverRect, finalCover);
      const usePortalFlight = Boolean(flyingEl && finalCover && coverDelta);

      if (usePortalFlight && flyingEl && finalCover && coverDelta) {
        // Hide only the in-place cover frame so `.miniHatPin` can smoothly fade in
        // before landing instead of popping abruptly at animation cleanup.
        if (frameEl) frameEl.style.visibility = "hidden";
        flyingEl.style.transition = "none";
        flyingEl.style.left = `${finalCover.left}px`;
        flyingEl.style.top = `${finalCover.top}px`;
        flyingEl.style.width = `${finalCover.width}px`;
        flyingEl.style.height = `${finalCover.height}px`;
        flyingEl.style.transform = `translate3d(${coverDelta.dx}px, ${coverDelta.dy}px, 0) scale(${coverDelta.scale})`;
        flyingEl.style.opacity = "1";
      } else if (stageEl && coverDelta) {
        stageEl.style.transition = "none";
        stageEl.style.transform = `translate3d(${coverDelta.dx}px, ${coverDelta.dy}px, 0) scale(${coverDelta.scale})`;
      }
      if (hatEl) {
        hatEl.style.transition = "none";
        hatEl.style.opacity = "0";
      }
      if (metaEl) {
        const md = computeTranslateOnlyFlip(snap?.metaRect, metaEl.getBoundingClientRect(), 220) ?? {
          dx: 0,
          dy: 22,
        };
        metaEl.style.transition = "none";
        metaEl.style.transform = `translate3d(${md.dx}px, ${md.dy}px, 0)`;
        metaEl.style.opacity = "0.1";
      }
      if (linesEl) {
        const ld = computeTranslateOnlyFlip(snap?.linesRect, linesEl.getBoundingClientRect(), 120) ?? {
          dx: 28,
          dy: 0,
        };
        linesEl.style.transition = "none";
        linesEl.style.transform = `translate3d(${ld.dx}px, ${ld.dy}px, 0)`;
        linesEl.style.opacity = "0";
      }
      if (topEl) {
        topEl.style.transition = "none";
        topEl.style.transform = "translate3d(0, -10px, 0)";
        topEl.style.opacity = "0";
      }

      void (flyingEl ?? panelEl)?.offsetWidth;

      if (usePortalFlight && flyingEl) {
        flyingEl.style.transition = `transform ${IMMERSIVE_TIMINGS.coverDurationMs}ms ${ease}`;
        flyingEl.style.transform = "translate3d(0, 0, 0) scale(1)";
      } else if (stageEl && coverDelta) {
        stageEl.style.transition = `transform ${IMMERSIVE_TIMINGS.coverDurationMs}ms ${ease}`;
        stageEl.style.transform = "translate3d(0, 0, 0) scale(1)";
      }
      if (hatEl) {
        hatEl.style.transition = "opacity 240ms ease 260ms";
        hatEl.style.opacity = "1";
      }
      if (metaEl) {
        metaEl.style.transition = `transform ${IMMERSIVE_TIMINGS.metaDurationMs}ms ${ease} ${IMMERSIVE_TIMINGS.metaDelayMs}ms, opacity 320ms ease ${IMMERSIVE_TIMINGS.metaDelayMs}ms`;
        metaEl.style.transform = "translate3d(0, 0, 0)";
        metaEl.style.opacity = "1";
      }
      if (linesEl) {
        linesEl.style.transition = `transform ${IMMERSIVE_TIMINGS.linesDurationMs}ms ${ease} ${IMMERSIVE_TIMINGS.linesDelayMs}ms, opacity 360ms ease ${IMMERSIVE_TIMINGS.linesDelayMs}ms`;
        linesEl.style.transform = "translate3d(0, 0, 0)";
        linesEl.style.opacity = "1";
      }
      if (topEl) {
        topEl.style.transition = `transform ${IMMERSIVE_TIMINGS.chromeDurationMs}ms ${ease} ${IMMERSIVE_TIMINGS.chromeDelayMs}ms, opacity 280ms ease ${IMMERSIVE_TIMINGS.chromeDelayMs}ms`;
        topEl.style.transform = "translate3d(0, 0, 0)";
        topEl.style.opacity = "1";
      }

      timer = window.setTimeout(() => {
        clearInline();
        finishImmersiveEnter();
      }, IMMERSIVE_TIMINGS.totalEnterMs);
      return () => {
        window.clearTimeout(timer);
        clearInline();
      };
    }

    // Exiting (reverse FLIP flies cleanly via body portal z-index: 9999 back to bottom-left circular mini cover)
    if (reduced) {
      if (panelEl) {
        panelEl.style.transition = `opacity ${IMMERSIVE_TIMINGS.calmFadeMs}ms ease`;
        panelEl.style.opacity = "0";
      }
      timer = window.setTimeout(() => {
        clearInline();
        finishImmersiveCollapse();
      }, IMMERSIVE_TIMINGS.calmFadeMs + 20);
      return () => {
        window.clearTimeout(timer);
        clearInline();
      };
    }

    const bigRect = frameEl ? frameEl.getBoundingClientRect() : null;
    const target = resolveCollapseTarget("playerbar-cover");
    const delta = computeCoverFlipDelta(target.rect, bigRect);
    const usePortalFlight = Boolean(flyingEl && bigRect && delta);

    if (usePortalFlight && flyingEl && bigRect) {
      if (frameEl) frameEl.style.visibility = "hidden";
      flyingEl.style.transition = "none";
      flyingEl.style.left = `${bigRect.left}px`;
      flyingEl.style.top = `${bigRect.top}px`;
      flyingEl.style.width = `${bigRect.width}px`;
      flyingEl.style.height = `${bigRect.height}px`;
      flyingEl.style.transform = "translate3d(0, 0, 0) scale(1)";
      flyingEl.style.opacity = "1";
    }

    void (flyingEl ?? panelEl)?.offsetWidth;

    if (usePortalFlight && flyingEl && delta) {
      flyingEl.style.transition = `transform 420ms ${ease}`;
      flyingEl.style.transform = `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.scale})`;
    } else if (stageEl && delta) {
      stageEl.style.transition = `transform 420ms ${ease}`;
      stageEl.style.transform = `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.scale})`;
    }
    if (hatEl) {
      hatEl.style.transition = "opacity 160ms ease";
      hatEl.style.opacity = "0";
    }
    if (metaEl) {
      metaEl.style.transition = "transform 240ms cubic-bezier(0.4, 0, 1, 1), opacity 210ms ease";
      metaEl.style.transform = "translate3d(0, 14px, 0)";
      metaEl.style.opacity = "0";
    }
    if (linesEl) {
      linesEl.style.transition = "transform 240ms cubic-bezier(0.4, 0, 1, 1), opacity 210ms ease";
      linesEl.style.transform = "translate3d(20px, 0, 0)";
      linesEl.style.opacity = "0";
    }
    if (topEl) {
      topEl.style.transition = "opacity 160ms ease";
      topEl.style.opacity = "0";
    }

    timer = window.setTimeout(() => {
      clearInline();
      finishImmersiveCollapse();
    }, IMMERSIVE_TIMINGS.totalExitMs);
    return () => {
      window.clearTimeout(timer);
      clearInline();
    };
  }, [
    immersivePhase,
    immersiveFlipSeq,
    motion,
    finishImmersiveEnter,
    finishImmersiveCollapse,
  ]);

  // Smooth GPU water-glide entrance for the docked right-hand LyricPanel when returning
  // from immersive collapse (`exiting` -> `docked`), eliminating the abrupt flash-in.
  // Pure `translate3d` + `opacity` (scale invariant for CoverSpectrumRing & zero layout shift),
  // safe under React 19 StrictMode double-effect invocation.
  useLayoutEffect(() => {
    const panelEl = panelRef.current;
    let fallbackTimer = 0;

    const cancelDockEnter = () => {
      window.clearTimeout(fallbackTimer);
      if (dockEnterAnimRef.current) {
        try {
          dockEnterAnimRef.current.cancel();
        } catch {
          // ignore
        }
        dockEnterAnimRef.current = null;
      }
      if (panelEl) {
        delete panelEl.dataset.dockEntering;
      }
    };

    if (immersivePhase !== "docked") {
      cancelDockEnter();
      return;
    }

    if (!pendingDockEntranceRef.current || !panelEl) return;
    if (isOsReducedMotion()) {
      pendingDockEntranceRef.current = false;
      return;
    }

    cancelDockEnter();

    const calm = isSpatialMotionDisabled(motion);
    const vivid = !calm && motion === "vivid";
    const shiftX = vivid ? 28 : 20;
    const duration = calm ? 130 : vivid ? 320 : 280;
    const delay = calm ? 0 : 18;
    const easing = calm ? "cubic-bezier(0.22, 1, 0.36, 1)" : "cubic-bezier(0.2, 0.9, 0.25, 1)";

    if (typeof panelEl.animate === "function") {
      panelEl.dataset.dockEntering = "true";
      const keyframes: Keyframe[] = calm
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(${shiftX}px, 0, 0)` },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ];
      const anim = panelEl.animate(keyframes, {
        duration,
        delay,
        easing,
        fill: "backwards",
      });
      dockEnterAnimRef.current = anim;
      const onFinish = () => {
        window.clearTimeout(fallbackTimer);
        if (dockEnterAnimRef.current === anim) {
          dockEnterAnimRef.current = null;
        }
        delete panelEl.dataset.dockEntering;
        pendingDockEntranceRef.current = false;
      };
      anim.onfinish = onFinish;
      anim.oncancel = () => {
        window.clearTimeout(fallbackTimer);
        if (dockEnterAnimRef.current === anim) {
          dockEnterAnimRef.current = null;
        }
        delete panelEl.dataset.dockEntering;
      };
      fallbackTimer = window.setTimeout(onFinish, duration + delay + 60);
    } else {
      pendingDockEntranceRef.current = false;
    }

    return cancelDockEnter;
  }, [immersivePhase, immersiveFlipSeq, motion]);

  // Smooth GPU water-exit for the docked right-hand ghost when opening immersive mode
  // (`docked` -> `entering`), harmonized with sidebar/topbar/main fade-out so the right slot never snaps blank.
  useLayoutEffect(() => {
    const ghostEl = dockExitGhostRef.current;
    let fallbackTimer = 0;

    const cancelDockExit = () => {
      window.clearTimeout(fallbackTimer);
      if (dockExitAnimRef.current) {
        try {
          dockExitAnimRef.current.cancel();
        } catch {
          // ignore
        }
        dockExitAnimRef.current = null;
      }
      if (ghostEl) {
        ghostEl.style.visibility = "";
        delete ghostEl.dataset.dockExiting;
      }
    };

    if (!showDockExitGhost || !ghostEl) {
      cancelDockExit();
      return;
    }

    cancelDockExit();

    const calm = isSpatialMotionDisabled(motion);
    const vivid = !calm && motion === "vivid";
    const shiftX = vivid ? 26 : 18;
    const duration = calm ? 120 : vivid ? 250 : 220;
    const easing = "cubic-bezier(0.4, 0, 1, 1)";

    if (typeof ghostEl.animate === "function") {
      ghostEl.dataset.dockExiting = "true";
      ghostEl.style.visibility = "visible";
      const keyframes: Keyframe[] = calm
        ? [{ opacity: 1 }, { opacity: 0 }]
        : [
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: `translate3d(${shiftX}px, 0, 0)` },
          ];
      const anim = ghostEl.animate(keyframes, {
        duration,
        easing,
        fill: "forwards",
      });
      dockExitAnimRef.current = anim;
      const onFinish = () => {
        window.clearTimeout(fallbackTimer);
        if (dockExitAnimRef.current === anim) {
          dockExitAnimRef.current = null;
        }
        ghostEl.style.visibility = "hidden";
        delete ghostEl.dataset.dockExiting;
      };
      anim.onfinish = onFinish;
      fallbackTimer = window.setTimeout(onFinish, duration + 50);
    }

    return cancelDockExit;
  }, [showDockExitGhost, immersiveFlipSeq, motion]);

  const hasTrack = currentTrack.id > 0;
  const isFlat = visualStyle === "flat";
  const isInstrumental = Boolean(lyric.instrumental || lyric.source === "instrumental");
  const sourceBadge = hasTrack ? lyricSourceBadge(lyric) : null;
  const hasPhonetics = hasTrack && lyricHasPhonetics(lyric);
  const streamMetricParts: string[] = [];
  if (!loading && streamEncodeType && streamEncodeType.trim()) {
    streamMetricParts.push(streamEncodeType.trim().toUpperCase());
  }
  if (!loading && streamSampleRate && Number.isFinite(streamSampleRate) && streamSampleRate > 0) {
    streamMetricParts.push(
      `${(streamSampleRate / 1000).toFixed(streamSampleRate % 1000 === 0 ? 0 : 1)}kHz`
    );
  }
  if (!loading && streamBr > 0) {
    streamMetricParts.push(`${Math.round(streamBr / 1000)}kbps`);
  }
  const streamDetailStr = streamMetricParts.join(" · ");
  const hasActualStreamLevel = Boolean(
    !loading && streamLevel && (streamLevel === "local" || streamLevel in QUALITY_LABEL)
  );
  const actualLevelLabel = loading
    ? "加载中…"
    : streamLevel === "local"
      ? "本地离线"
      : streamLevel && streamLevel in QUALITY_LABEL
        ? QUALITY_LABEL[streamLevel as QualityLevel]
        : currentTrack.max_playable_quality && currentTrack.max_playable_quality in QUALITY_LABEL
          ? QUALITY_LABEL[currentTrack.max_playable_quality as QualityLevel]
          : currentTrack.quality_label || QUALITY_LABEL[quality];
  const qualityText =
    hasActualStreamLevel && streamDetailStr
      ? `${actualLevelLabel} · ${streamDetailStr}`
      : actualLevelLabel;
  const goldQuality = loading
    ? false
    : streamLevel === "local"
      ? Boolean(
          (streamEncodeType && /flac|alac|wav|ape/i.test(streamEncodeType)) ||
            isLosslessGrade(currentTrack.quality_label)
        )
      : isLosslessGrade(actualLevelLabel);
  const peekRef = useRef<HTMLButtonElement | null>(null);
  const [offsetOpen, setOffsetOpen] = useState(false);
  const offsetAnchorRef = useRef<HTMLDivElement | null>(null);
  const offsetPopoverRef = useRef<HTMLDivElement | null>(null);
  const offsetPresence = useAnimatedPresence(offsetOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
  });

  useEffect(() => {
    setOffsetOpen(false);
  }, [immersiveOpen, currentTrack.id]);

  useEffect(() => {
    if (!offsetOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (
        offsetAnchorRef.current &&
        !offsetAnchorRef.current.contains(target) &&
        !offsetPopoverRef.current?.contains(target)
      ) {
        setOffsetOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOffsetOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [offsetOpen]);

  const showOffsetControl = hasTrack && lines.length > 0;
  const offsetAtMin = lyricOffsetMs <= LYRIC_OFFSET_MIN;
  const offsetAtMax = lyricOffsetMs >= LYRIC_OFFSET_MAX;

  const renderOffsetTrigger = () =>
    showOffsetControl ? (
      <div ref={offsetAnchorRef} className={styles.offsetAnchor}>
        <button
          type="button"
          className={styles.offsetChip}
          data-active={lyricOffsetMs !== 0 || offsetOpen ? "true" : "false"}
          aria-expanded={offsetOpen}
          aria-haspopup="dialog"
          title={`歌词全局偏移：${formatLyricOffset(lyricOffsetMs)}（仅影响歌词行匹配，不影响进度条）`}
          onClick={() => setOffsetOpen((v) => !v)}
        >
          {lyricOffsetMs !== 0 ? formatLyricOffset(lyricOffsetMs) : "偏移"}
        </button>
        {offsetPresence.mounted ? (
          <AnchoredPopoverPortal
            anchorRef={offsetAnchorRef}
            popoverRef={offsetPopoverRef}
            fallbackWidth={236}
            placement="bottom"
            align="right"
            gap={6}
            className={styles.offsetPopover}
            presenceState={offsetPresence.state}
            role="dialog"
            ariaLabel="歌词时间偏移微调"
            onTransitionEnd={offsetPresence.onExitTransitionEnd}
          >
            <div className={styles.offsetPopHead}>
              <span className={styles.offsetPopTitle}>歌词偏移</span>
              <span
                className={styles.offsetPopVal}
                data-active={lyricOffsetMs !== 0 ? "true" : "false"}
              >
                {formatLyricOffset(lyricOffsetMs)}
              </span>
            </div>
            <div className={styles.offsetBtnRow} role="group" aria-label="快捷偏移步进">
              <button
                type="button"
                className={styles.offsetBtn}
                disabled={offsetAtMin}
                title="歌词延后 500ms"
                onClick={() => nudgeLyricOffset("large-down")}
              >
                -500
              </button>
              <button
                type="button"
                className={styles.offsetBtn}
                disabled={offsetAtMin}
                title="歌词延后 200ms"
                onClick={() => nudgeLyricOffset("small-down")}
              >
                -200
              </button>
              <button
                type="button"
                className={styles.offsetBtn}
                data-reset="true"
                disabled={lyricOffsetMs === 0}
                title="重置偏移为 0ms"
                onClick={resetLyricOffset}
              >
                0
              </button>
              <button
                type="button"
                className={styles.offsetBtn}
                disabled={offsetAtMax}
                title="歌词提前 200ms"
                onClick={() => nudgeLyricOffset("small-up")}
              >
                +200
              </button>
              <button
                type="button"
                className={styles.offsetBtn}
                disabled={offsetAtMax}
                title="歌词提前 500ms"
                onClick={() => nudgeLyricOffset("large-up")}
              >
                +500
              </button>
            </div>
          </AnchoredPopoverPortal>
        ) : null}
      </div>
    ) : null;

  const handleToggleFullscreen = async () => {
    const next = await setWindowFullscreen(!isFullscreen);
    setFullscreen(next);
  };

  const handleImmersiveDragMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0 || isFullscreen || !isTauri()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, a, [role='button']")) return;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
      .catch(() => {});
  };

  const handleImmersiveDoubleClick = (event: MouseEvent<HTMLElement>) => {
    if (isFullscreen || !isTauri()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, a, [role='button']")) return;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().toggleMaximize())
      .catch(() => {});
  };

  const handleBeforeArtistNavigate = () => {
    if (immersiveOpen) {
      if (isFullscreen) {
        void setWindowFullscreen(false).then(setFullscreen);
      }
      beginCollapseImmersive();
    }
  };

  const ghostActiveIdx = activeLineIndexRef.current >= 0 ? activeLineIndexRef.current : 0;
  const ghostLineStart = Math.max(0, ghostActiveIdx - 2);
  const ghostLines = showDockExitGhost ? lines.slice(ghostLineStart, ghostLineStart + 5) : [];

  return (
    <>
      {showDockExitGhost ? (
        <div
          ref={dockExitGhostRef}
          className={`${styles.panel} ${styles.dockExitGhost}`}
          data-flat={isFlat ? "true" : "false"}
          data-immersive="false"
          aria-hidden="true"
        >
          <div className={styles.head}>
            <div className={styles.headLeft}>
              <span className={styles.headLabel}>正在播放</span>
              {sourceBadge ? <span className={styles.sourceBadge}>{sourceBadge}</span> : null}
            </div>
            <div className={styles.headRight}>
              {hasPhonetics ? (
                <span
                  className={styles.phoneticChip}
                  data-active={phoneticMode !== "off" ? "true" : "false"}
                >
                  {phoneticModeChipLabel(phoneticMode)}
                </span>
              ) : null}
            </div>
          </div>
          <div className={styles.stageBody}>
            <div className={styles.artworkSection}>
              <div className={styles.coverStage}>
                <div className={styles.coverPulse}>
                  <div className={styles.coverFrame}>
                    <div className={styles.coverClip}>
                      <img
                        className={styles.cover}
                        src={currentTrack.cover_url || "/assets/default_cover.webp"}
                        alt=""
                        draggable={false}
                      />
                    </div>
                  </div>
                  {isFlat ? (
                    <svg className={styles.miniHatPin} viewBox="0 0 64 52" aria-hidden="true">
                      <ellipse cx="32" cy="40" rx="28" ry="8" fill="#1C3F7A" stroke="#C9A55C" strokeWidth="2" />
                      <path d="M16 38 L20 12 Q32 6 44 12 L48 38 Z" fill="#183464" stroke="#C9A55C" strokeWidth="2" />
                      <path d="M18 30 Q32 35 46 30" fill="none" stroke="#4AA8FF" strokeWidth="4" />
                      <circle cx="43" cy="28" r="5" fill="#7FD4FF" stroke="#FFFFFF" strokeWidth="1.5" />
                      <path d="M31 19 l3-6 l3 6 l-3 3 z" fill="#DEC07C" />
                    </svg>
                  ) : null}
                </div>
              </div>
              <div className={styles.trackMeta}>
                <div className={styles.trackTitle}>{currentTrack.title}</div>
                <div className={styles.trackSubRow}>
                  <span className={styles.trackArtist}>{currentTrack.artist}</span>
                </div>
                {hasTrack && currentTrack.album ? (
                  <div className={styles.trackAlbumRow}>
                    <span className={styles.trackAlbum}>{currentTrack.album}</span>
                  </div>
                ) : null}
              </div>
            </div>
            <div className={`${styles.lines} ${styles.ghostLines}`}>
              {ghostLines.length === 0 ? (
                <div className={styles.emptyLyric}>
                  {hasTrack && isInstrumental ? (
                    <div className={styles.instrumentalCard}>
                      <span className={styles.instrumentalTitle}>纯音乐，请欣赏</span>
                      <span className={styles.instrumentalSub}>器乐曲目 · 无填词</span>
                    </div>
                  ) : (
                    <span>{hasTrack ? "暂无歌词" : "选择一首歌曲开始聆听"}</span>
                  )}
                </div>
              ) : (
                ghostLines.map((line, gi) => {
                  const realIdx = ghostLineStart + gi;
                  const dist = Math.abs(realIdx - ghostActiveIdx);
                  const state =
                    realIdx === ghostActiveIdx
                      ? "active"
                      : realIdx < ghostActiveIdx
                        ? "passed"
                        : "upcoming";
                  const prox = dist === 0 ? "0" : dist === 1 ? "1" : dist === 2 ? "2" : "far";
                  return (
                    <div
                      key={`${line.start_ms}-${realIdx}`}
                      className={styles.line}
                      data-state={state}
                      data-prox={prox}
                    >
                      <p className={styles.main}>{line.text}</p>
                      {line.translation ? <p className={styles.tr}>{line.translation}</p> : null}
                    </div>
                  );
                })
              )}
            </div>
          </div>
          {isFlat ? (
            <div className={styles.peekingChibi} aria-hidden="true">
              <img src={FLAT_ASSETS.chibiPeek} alt="" draggable={false} />
            </div>
          ) : null}
        </div>
      ) : null}

      <aside
      ref={panelRef}
      className={styles.panel}
      data-flat={isFlat ? "true" : "false"}
      data-immersive={useImmersiveShell ? "true" : "false"}
      data-phase={immersivePhase}
      data-fullscreen={isFullscreen ? "true" : "false"}
      aria-label={useImmersiveShell ? "沉浸播放页" : "正在播放与歌词"}
    >
      {useImmersiveShell ? (
        <ImmersiveBackdrop
          phase={immersivePhase === "exiting" ? "exiting" : immersivePhase === "entering" ? "entering" : "open"}
          flipSeq={immersiveFlipSeq}
          origin={immersiveOrigin}
        />
      ) : null}

        {useImmersiveShell ? (
          <header
            className={styles.immersiveTop}
            data-chrome-hidden={immersiveChromeHidden ? "true" : "false"}
            data-tauri-drag-region={!isFullscreen ? "" : undefined}
            onMouseDown={handleImmersiveDragMouseDown}
            onDoubleClick={handleImmersiveDoubleClick}
          >
            <div className={styles.immersiveTopLeft}>
              {sourceBadge ? <span className={styles.sourceBadge}>{sourceBadge}</span> : null}
            </div>
            <div ref={topControlsRef} className={styles.immersiveTopRight}>
              {renderOffsetTrigger()}
              {hasPhonetics ? (
                <button
                  type="button"
                  className={styles.phoneticChip}
                  data-active={phoneticMode !== "off" ? "true" : "false"}
                  title="点击切换日文歌词注音模式（自动 / 假名 / 罗马音 / 关闭）"
                  onClick={() =>
                    updateSettings(
                      { lyric_phonetic_mode: nextPhoneticMode(phoneticMode) },
                      { skipRuntime: true }
                    )
                  }
                >
                  {phoneticModeChipLabel(phoneticMode)}
                </button>
              ) : null}
              <button
                type="button"
                className={styles.immersiveActionBtn}
                data-active={isFullscreen ? "true" : "false"}
                aria-label={isFullscreen ? "退出全屏" : "进入全屏"}
                aria-pressed={isFullscreen}
                title={isFullscreen ? "退出全屏 (F11 / Esc)" : "进入全屏 (F11)"}
                onClick={() => void handleToggleFullscreen()}
              >
                <IconFullscreen active={isFullscreen} />
                <span>{isFullscreen ? "退出全屏" : "全屏"}</span>
              </button>
              <button
                type="button"
                className={styles.immersiveActionBtn}
                aria-label="收起播放页"
                title="收起播放页 (Esc)"
                onClick={() => {
                  if (isFullscreen) {
                    void setWindowFullscreen(false).then(setFullscreen);
                  }
                  beginCollapseImmersive();
                }}
              >
                <IconCollapse />
                <span>收起</span>
              </button>
            </div>
          </header>
        ) : (
          <header className={styles.head}>
            <div className={styles.headLeft}>
              <span className={styles.headLabel}>正在播放</span>
              {sourceBadge ? <span className={styles.sourceBadge}>{sourceBadge}</span> : null}
            </div>
            <div className={styles.headRight}>
              {renderOffsetTrigger()}
              {hasPhonetics ? (
                <button
                  type="button"
                  className={styles.phoneticChip}
                  data-active={phoneticMode !== "off" ? "true" : "false"}
                  title="点击切换日文歌词注音模式（自动 / 假名 / 罗马音 / 关闭）"
                  onClick={() =>
                    updateSettings(
                      { lyric_phonetic_mode: nextPhoneticMode(phoneticMode) },
                      { skipRuntime: true }
                    )
                  }
                >
                  {phoneticModeChipLabel(phoneticMode)}
                </button>
              ) : null}
            </div>
          </header>
        )}

        <div className={styles.stageBody}>
          <div className={styles.artworkSection}>
            <div className={styles.coverStage} ref={coverStageRef} data-spectrum={spectrumMode}>
              {showCoverSpectrum ? (
                <CoverSpectrumRing
                  stageRef={coverStageRef}
                  frameRef={coverFrameRef}
                  pulseRef={coverPulseRef}
                  freezeResize={immersiveAnimating}
                />
              ) : null}
              <div className={styles.coverPulse} ref={coverPulseRef}>
                <div className={styles.coverFrame} ref={coverFrameRef}>
                  <div className={styles.coverClip} ref={coverClipRef}>
                    <CrossfadeCover
                      className={styles.cover}
                      src={currentTrack.cover_url || "/assets/default_cover.webp"}
                      alt={currentTrack.title}
                    />
                  </div>
                </div>
                {isFlat ? (
                  <svg
                    ref={hatRef}
                    className={styles.miniHatPin}
                    viewBox="0 0 64 52"
                    aria-hidden="true"
                  >
                    <ellipse cx="32" cy="40" rx="28" ry="8" fill="#1C3F7A" stroke="#C9A55C" strokeWidth="2" />
                    <path d="M16 38 L20 12 Q32 6 44 12 L48 38 Z" fill="#183464" stroke="#C9A55C" strokeWidth="2" />
                    <path d="M18 30 Q32 35 46 30" fill="none" stroke="#4AA8FF" strokeWidth="4" />
                    <circle cx="43" cy="28" r="5" fill="#7FD4FF" stroke="#FFFFFF" strokeWidth="1.5" />
                    <path d="M31 19 l3-6 l3 6 l-3 3 z" fill="#DEC07C" />
                  </svg>
                ) : null}
              </div>
            </div>
            <div ref={metaRef} className={styles.trackMeta}>
              <div className={styles.trackTitle} title={currentTrack.title}>
                {currentTrack.title}
              </div>
              <div className={styles.trackSubRow}>
                <ArtistLinks
                  track={currentTrack}
                  disabled={!hasTrack}
                  className={styles.trackArtist}
                  onBeforeNavigate={handleBeforeArtistNavigate}
                />
                {useImmersiveShell && hasTrack && qualityText ? (
                  <span
                    className={styles.immersiveQuality}
                    data-gold={goldQuality ? "true" : "false"}
                  >
                    {qualityText}
                  </span>
                ) : null}
              </div>
              {hasTrack && (currentTrack.album || (currentTrack.album_id ?? 0) > 0) ? (
                <div className={styles.trackAlbumRow}>
                  <AlbumLink track={currentTrack} className={styles.trackAlbum} />
                </div>
              ) : null}
            </div>
          </div>

          <div
            ref={viewportRef}
            className={styles.lines}
            key={`${lyricTrackId}-${lyric.source}-${lyric.provider ?? ""}-${lines.length}`}
          >
        {lines.length === 0 ? (
          <div className={styles.emptyLyric}>
            {hasTrack && isInstrumental ? (
              <div className={styles.instrumentalCard}>
                <span className={styles.instrumentalTitle}>纯音乐，请欣赏</span>
                <span className={styles.instrumentalSub}>器乐曲目 · 无填词</span>
              </div>
            ) : (
              <span>{hasTrack ? "暂无歌词" : "选择一首歌曲开始聆听"}</span>
            )}
          </div>
        ) : (
          <>
            <div className={styles.lyricSpacer} aria-hidden="true" />
            {lines.map((line, li) => {
              const phonetic = resolveLinePhonetic(line, phoneticMode);
              const tokens = tokenizedLines[li] ?? [];
              return (
                <div
                  key={`${line.start_ms}-${li}`}
                  ref={(el) => {
                    lineRefs.current[li] = el;
                  }}
                  className={styles.line}
                  data-state="upcoming"
                  data-prox="far"
                >
                  {phonetic ? <p className={styles.phonetic}>{phonetic}</p> : null}
                  <p className={styles.main}>
                    {tokens.map((token, ti) => {
                      const tokenChars = Array.from(token.text);
                      if (token.kind === "space") {
                        // Real (breakable) spaces let long lines wrap between word units while
                        // keeping every char span indexed for the per-char sweep.
                        return tokenChars.map((ch, k) => (
                          <span
                            key={`s-${ti}-${k}`}
                            ref={(el) => {
                              const ci = token.start + k;
                              if (!charRefs.current[li]) charRefs.current[li] = [];
                              charRefs.current[li][ci] = el;
                            }}
                            className={styles.ch}
                          >
                            {ch}
                          </span>
                        ));
                      }
                      return (
                        <span
                          key={`w-${ti}`}
                          className={styles.word}
                          data-token-kind={token.kind}
                        >
                          {tokenChars.map((ch, k) => {
                            const ci = token.start + k;
                            return (
                              <span
                                key={`c-${ti}-${k}`}
                                ref={(el) => {
                                  if (!charRefs.current[li]) charRefs.current[li] = [];
                                  charRefs.current[li][ci] = el;
                                }}
                                className={styles.ch}
                              >
                                {ch}
                              </span>
                            );
                          })}
                        </span>
                      );
                    })}
                  </p>
                  {line.translation ? <p className={styles.tr}>{line.translation}</p> : null}
                </div>
              );
            })}
            <div className={styles.lyricSpacer} aria-hidden="true" />
          </>
        )}
          </div>
        </div>

        {isFlat && !useImmersiveShell ? (
          <button
            ref={peekRef}
            type="button"
            className={styles.peekingChibi}
            aria-label="偷偷听歌的Q版芙宁娜"
            title="偷偷听歌的芙芙"
            onClick={() => spawnFlatSparkles(peekRef.current, ["♪", "♥", "✦"])}
          >
            <img src={FLAT_ASSETS.chibiPeek} alt="" draggable={false} />
          </button>
        ) : null}

        {showFlyingCoverPortal
          ? createPortal(
              <div
                ref={flyingCoverRef}
                className={styles.flyingCoverPortal}
                data-flat={isFlat ? "true" : "false"}
                aria-hidden="true"
              >
                <div className={styles.flyingCoverClip}>
                  <img
                    className={styles.flyingCoverImg}
                    src={currentTrack.cover_url || "/assets/default_cover.webp"}
                    alt=""
                    draggable={false}
                  />
                </div>
              </div>,
              document.body
            )
          : null}
      </aside>
    </>
  );
}
