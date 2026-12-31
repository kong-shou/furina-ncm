import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type MouseEvent } from "react";
import { CoverSpectrumRing } from "./CoverSpectrumRing";
import { CrossfadeCover } from "./CrossfadeCover";
import { ImmersiveBackdrop } from "./ImmersiveBackdrop";
import { isTauri } from "../lib/env";
import { FLAT_ASSETS, spawnFlatSparkles } from "../lib/furinaFlat";
import {
  computeCoverFlipDelta,
  computeTranslateOnlyFlip,
  IMMERSIVE_TIMINGS,
  isRectVisible,
  registerImmersiveAnchor,
  resolveCollapseTarget,
  setWindowFullscreen,
} from "../lib/immersive";
import { isLosslessGrade, QUALITY_LABEL } from "../lib/models";
import { isSpatialMotionDisabled } from "../lib/motion";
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
  const openArtist = useUiStore((s) => s.openArtist);
  const immersiveOpen = useUiStore((s) => s.immersiveOpen);
  const immersivePhase = useUiStore((s) => s.immersivePhase);
  const immersiveOrigin = useUiStore((s) => s.immersiveOrigin);
  const immersiveFlipSeq = useUiStore((s) => s.immersiveFlipSeq);
  const immersiveAnimating = useUiStore((s) => s.immersiveAnimating);
  const isFullscreen = useUiStore((s) => s.isFullscreen);
  const immersiveChromeHidden = useUiStore((s) => s.immersiveChromeHidden);
  const openImmersive = useUiStore((s) => s.openImmersive);
  const beginCollapseImmersive = useUiStore((s) => s.beginCollapseImmersive);
  const finishImmersiveEnter = useUiStore((s) => s.finishImmersiveEnter);
  const finishImmersiveCollapse = useUiStore((s) => s.finishImmersiveCollapse);
  const setFullscreen = useUiStore((s) => s.setFullscreen);

  const lines = useMemo(() => lyric.lines, [lyric]);
  const tokenizedLines = useMemo(
    () =>
      lines.map((line) => {
        const tokens = splitLyricLineTokens(line.text);
        const firstWord = tokens.findIndex((token) => token.kind !== "space");
        let lastWord = -1;
        for (let i = tokens.length - 1; i >= 0; i -= 1) {
          if (tokens[i]!.kind !== "space") {
            lastWord = i;
            break;
          }
        }
        return { tokens, firstWord, lastWord };
      }),
    [lines]
  );
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLDivElement | null>>([]);
  const charRefs = useRef<Array<Array<HTMLSpanElement | null>>>([]);

  useEffect(() => {
    lineRefs.current.length = lines.length;
    charRefs.current.length = lines.length;
    let rafId = 0;
    let lastActive = -1;
    let hasCenteredOnce = false;
    const lastFill = new WeakMap<HTMLSpanElement, number>();

    const tick = () => {
      rafId = 0;
      const s = usePlayerStore.getState();
      const t = interpolatePositionMs(
        {
          playing: s.playing,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        Date.now()
      );

      const active = findActiveLineIndex(lines, t);

      if (active !== lastActive) {
        lastActive = active;
        for (let i = 0; i < lines.length; i += 1) {
          const el = lineRefs.current[i];
          if (!el) continue;
          const dist = Math.abs(i - active);
          const state = i === active ? "active" : i < active ? "passed" : "upcoming";
          const proximity = dist === 0 ? "0" : dist === 1 ? "1" : dist === 2 ? "2" : "far";
          if (el.dataset.state !== state) el.dataset.state = state;
          if (el.dataset.prox !== proximity) el.dataset.prox = proximity;
        }
        const activeEl = lineRefs.current[active];
        const box = viewportRef.current;
        if (activeEl && box && box.scrollHeight > box.clientHeight + 8) {
          const targetTop = Math.max(
            0,
            activeEl.offsetTop - (box.clientHeight - activeEl.offsetHeight) / 2
          );
          const useSmooth = hasCenteredOnce && !isSpatialMotionDisabled();
          box.scrollTo({ top: targetTop, behavior: useSmooth ? "smooth" : "auto" });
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

      // Keep animating only while audio is advancing, document is visible, and lines exist.
      // Paused / lyric-less playback draws one aligned frame and then stays at 0 rAF.
      if (s.playing && lines.length > 0 && !document.hidden) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const schedule = () => {
      if (rafId === 0) rafId = requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        schedule();
      }
    };

    // Align once with the current store state (covers initial mount & lyric swaps).
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribe = usePlayerStore.subscribe((state, prev) => {
      if (
        state.playing !== prev.playing ||
        state.positionMs !== prev.positionMs ||
        state.hostTimestampMs !== prev.hostTimestampMs ||
        state.durationMs !== prev.durationMs ||
        state.playbackRate !== prev.playbackRate ||
        state.currentTrack.id !== prev.currentTrack.id
      ) {
        schedule();
      }
    });

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribe();
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [lines]);

  const firstArtist = currentTrack.artists?.[0];
  const openSearch = useUiStore((s) => s.openSearch);
  const visualStyle = useUiStore((s) => s.visualStyle);
  const theme = useUiStore((s) => s.theme);
  const motion = useUiStore((s) => s.motion);
  const playing = usePlayerStore((s) => s.playing);
  const demoMode = useLibraryStore((s) => s.demoMode);
  const phoneticMode = useSettingsStore((s) => s.lyric_phonetic_mode);
  const updateSettings = useSettingsStore((s) => s.update);
  const spectrumMode = useSettingsStore((s) => s.spectrum_mode);
  const showCoverSpectrum = spectrumMode === "both" || spectrumMode === "cover";
  const panelRef = useRef<HTMLElement | null>(null);
  const coverStageRef = useRef<HTMLDivElement | null>(null);
  const coverFrameRef = useRef<HTMLDivElement | null>(null);
  const coverClipRef = useRef<HTMLDivElement | null>(null);
  const coverPulseRef = useRef<HTMLDivElement | null>(null);
  const hatRef = useRef<SVGSVGElement | null>(null);
  const metaRef = useRef<HTMLDivElement | null>(null);
  const topControlsRef = useRef<HTMLDivElement | null>(null);
  const activeLineIndexRef = useRef(-1);

  const useImmersiveShell =
    immersivePhase === "entering" ||
    immersivePhase === "open" ||
    (immersivePhase === "exiting" && immersiveOrigin === "playerbar-cover");
  const exitingToDocked = immersivePhase === "exiting" && immersiveOrigin === "lyric-cover";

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

  // Re-center active lyric line smoothly after layout shifts between docked & immersive.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const box = viewportRef.current;
      if (!box || lines.length === 0) return;
      const s = usePlayerStore.getState();
      const t = interpolatePositionMs(
        {
          playing: s.playing,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        Date.now()
      );
      const idx = findActiveLineIndex(lines, t);
      activeLineIndexRef.current = idx;
      const activeEl = lineRefs.current[idx];
      if (activeEl && box.scrollHeight > box.clientHeight + 8) {
        const targetTop = Math.max(
          0,
          activeEl.offsetTop - (box.clientHeight - activeEl.offsetHeight) / 2
        );
        box.scrollTo({
          top: targetTop,
          behavior: isSpatialMotionDisabled(motion) ? "auto" : "smooth",
        });
      }
    }, 110);
    return () => window.clearTimeout(timer);
  }, [useImmersiveShell, lines, motion]);

  // Real non-linear FLIP choreography (expand & reverse-collapse) on the single mounted DOM tree.
  useLayoutEffect(() => {
    if (immersivePhase !== "entering" && immersivePhase !== "exiting") return;

    const panelEl = panelRef.current;
    const stageEl = coverStageRef.current;
    const frameEl = coverFrameRef.current;
    const clipEl = coverClipRef.current;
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
      if (frameEl) {
        frameEl.style.transition = "";
        frameEl.style.borderRadius = "";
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
      const fromSquare = snap?.coverRoundPct === 18;

      if (stageEl && coverDelta) {
        stageEl.style.transition = "none";
        stageEl.style.transform = `translate3d(${coverDelta.dx}px, ${coverDelta.dy}px, 0) scale(${coverDelta.scale})`;
      }
      if (fromSquare && clipEl && frameEl) {
        clipEl.style.transition = "none";
        clipEl.style.clipPath = "inset(0% round 18%)";
        frameEl.style.transition = "none";
        frameEl.style.borderRadius = "18%";
        if (hatEl) {
          hatEl.style.transition = "none";
          hatEl.style.opacity = "0";
        }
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

      void panelEl?.offsetWidth;

      if (stageEl && coverDelta) {
        stageEl.style.transition = `transform ${IMMERSIVE_TIMINGS.coverDurationMs}ms ${ease}`;
        stageEl.style.transform = "translate3d(0, 0, 0) scale(1)";
      }
      if (fromSquare && clipEl && frameEl) {
        clipEl.style.transition = `clip-path ${IMMERSIVE_TIMINGS.coverDurationMs}ms ${ease}`;
        clipEl.style.clipPath = "inset(0% round 50%)";
        frameEl.style.transition = `border-radius ${IMMERSIVE_TIMINGS.coverDurationMs}ms ${ease}`;
        frameEl.style.borderRadius = "50%";
        if (hatEl) {
          hatEl.style.transition = "opacity 260ms ease 140ms";
          hatEl.style.opacity = "1";
        }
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

    // Exiting (reverse FLIP back to original entry, or playerbar-cover if original is hidden)
    if (reduced) {
      if (panelEl && useImmersiveShell) {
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

    if (useImmersiveShell) {
      // Returning to bottom-left PlayerBar square mini cover (50% circle -> 18% rounded square)
      const bigRect = frameEl ? frameEl.getBoundingClientRect() : null;
      const target = resolveCollapseTarget("playerbar-cover");
      const delta = computeCoverFlipDelta(target.rect, bigRect);
      void panelEl?.offsetWidth;
      if (stageEl && delta) {
        stageEl.style.transition = `transform 420ms ${ease}`;
        stageEl.style.transform = `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.scale})`;
      }
      if (clipEl && frameEl) {
        clipEl.style.transition = `clip-path 420ms ${ease}`;
        clipEl.style.clipPath = "inset(0% round 18%)";
        frameEl.style.transition = `border-radius 420ms ${ease}`;
        frameEl.style.borderRadius = "18%";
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
    } else {
      // Returning to docked right LyricPanel circular cover (live post-resize rect!)
      const dockedCover = frameEl ? frameEl.getBoundingClientRect() : null;
      const validDocked = isRectVisible(dockedCover);
      if (validDocked && snap?.coverRect) {
        const delta = computeCoverFlipDelta(snap.coverRect, dockedCover);
        if (stageEl && delta) {
          stageEl.style.transition = "none";
          stageEl.style.transform = `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.scale})`;
        }
        if (metaEl) {
          const md = computeTranslateOnlyFlip(snap.metaRect, metaEl.getBoundingClientRect(), 220);
          if (md) {
            metaEl.style.transition = "none";
            metaEl.style.transform = `translate3d(${md.dx}px, ${md.dy}px, 0)`;
            metaEl.style.opacity = "0.25";
          }
        }
        if (linesEl) {
          const ld = computeTranslateOnlyFlip(snap.linesRect, linesEl.getBoundingClientRect(), 140);
          if (ld) {
            linesEl.style.transition = "none";
            linesEl.style.transform = `translate3d(${ld.dx}px, ${ld.dy}px, 0)`;
            linesEl.style.opacity = "0.25";
          }
        }
        void panelEl?.offsetWidth;
        if (stageEl && delta) {
          stageEl.style.transition = `transform 420ms ${ease}`;
          stageEl.style.transform = "translate3d(0, 0, 0) scale(1)";
        }
        if (metaEl) {
          metaEl.style.transition = `transform 380ms ${ease}, opacity 280ms ease`;
          metaEl.style.transform = "translate3d(0, 0, 0)";
          metaEl.style.opacity = "1";
        }
        if (linesEl) {
          linesEl.style.transition = `transform 400ms ${ease}, opacity 300ms ease`;
          linesEl.style.transform = "translate3d(0, 0, 0)";
          linesEl.style.opacity = "1";
        }
      }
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
    useImmersiveShell,
    motion,
    finishImmersiveEnter,
    finishImmersiveCollapse,
  ]);

  const hasTrack = currentTrack.id > 0;
  const isFlat = visualStyle === "flat";
  const isInstrumental = Boolean(lyric.instrumental || lyric.source === "instrumental");
  const sourceBadge = hasTrack ? lyricSourceBadge(lyric) : null;
  const hasPhonetics = hasTrack && lyricHasPhonetics(lyric);
  const qualityText = currentTrack.quality_label || QUALITY_LABEL[quality];
  const goldQuality = isLosslessGrade(qualityText);
  const peekRef = useRef<HTMLButtonElement | null>(null);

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

  const handleCoverClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!hasTrack || immersiveOpen) return;
    openImmersive("lyric-cover", event.currentTarget);
  };

  const handleCoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!hasTrack || immersiveOpen) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openImmersive("lyric-cover", event.currentTarget);
    }
  };

  const handleArtistClick = () => {
    if (!hasTrack) return;
    if (immersiveOpen) {
      if (isFullscreen) {
        void setWindowFullscreen(false).then(setFullscreen);
      }
      beginCollapseImmersive();
    }
    if (firstArtist?.id) openArtist(firstArtist.id, firstArtist.name);
    else if (demoMode) openArtist(1001, currentTrack.artist);
    else openSearch(currentTrack.artist);
  };

  return (
    <>
      {exitingToDocked ? (
        <div className={styles.exitingScrim} aria-hidden="true">
          <ImmersiveBackdrop phase="exiting" />
        </div>
      ) : null}
      <aside
        ref={panelRef}
        className={styles.panel}
        data-flat={isFlat ? "true" : "false"}
        data-immersive={useImmersiveShell ? "true" : "false"}
        data-phase={immersivePhase}
        data-exiting-docked={exitingToDocked ? "true" : "false"}
        data-fullscreen={isFullscreen ? "true" : "false"}
        aria-label={useImmersiveShell ? "沉浸播放页" : "正在播放与歌词"}
      >
        {useImmersiveShell ? (
          <ImmersiveBackdrop
            phase={immersivePhase === "exiting" ? "exiting" : immersivePhase === "entering" ? "entering" : "open"}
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
              {isFlat ? (
                <span className={styles.operaSeal}>
                  {theme === "deep" ? "星夜独舞" : "白昼剧场"}
                </span>
              ) : null}
              {sourceBadge ? <span className={styles.sourceBadge}>{sourceBadge}</span> : null}
            </div>
            <div ref={topControlsRef} className={styles.immersiveTopRight}>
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
              {isFlat ? (
                <span className={styles.operaSeal}>
                  {theme === "deep" ? "星夜独舞" : "白昼剧场"}
                </span>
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
              {isFlat ? (
                <div
                  className={styles.vinylWrap}
                  data-active={playing && hasTrack ? "true" : "false"}
                  aria-hidden="true"
                >
                  <div
                    className={styles.vinylPeek}
                    data-spinning={playing && hasTrack && motion !== "calm" ? "true" : "false"}
                  />
                </div>
              ) : null}
              <div className={styles.coverPulse} ref={coverPulseRef}>
                <div
                  className={styles.coverFrame}
                  ref={coverFrameRef}
                  data-clickable={hasTrack && !immersiveOpen ? "true" : "false"}
                  role={hasTrack && !immersiveOpen ? "button" : undefined}
                  tabIndex={hasTrack && !immersiveOpen ? 0 : undefined}
                  aria-label={hasTrack && !immersiveOpen ? "展开沉浸播放页" : undefined}
                  title={hasTrack && !immersiveOpen ? "点击展开沉浸播放页" : undefined}
                  onClick={handleCoverClick}
                  onKeyDown={handleCoverKeyDown}
                >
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
                <button
                  type="button"
                  className={styles.trackArtist}
                  disabled={!hasTrack}
                  title={hasTrack ? `查看歌手：${currentTrack.artist}` : currentTrack.artist}
                  onClick={handleArtistClick}
                >
                  {currentTrack.artist}
                </button>
                {useImmersiveShell && hasTrack && qualityText ? (
                  <span
                    className={styles.immersiveQuality}
                    data-gold={goldQuality ? "true" : "false"}
                  >
                    {qualityText}
                  </span>
                ) : null}
              </div>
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
                <span className={styles.instrumentalGlyph} aria-hidden="true">
                  ♫
                </span>
                <span className={styles.instrumentalTitle}>纯音乐，请欣赏</span>
                <span className={styles.instrumentalSub}>器乐曲目 · 无填词</span>
              </div>
            ) : (
              <>
                <span className={styles.emptyGlyph}>♪</span>
                <span>{hasTrack ? "暂无歌词" : "选择一首歌曲开始聆听"}</span>
              </>
            )}
          </div>
        ) : (
          lines.map((line, li) => {
            const phonetic = resolveLinePhonetic(line, phoneticMode);
            const { tokens, firstWord, lastWord } = tokenizedLines[li] ?? {
              tokens: [],
              firstWord: -1,
              lastWord: -1,
            };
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
                    const bindStartNote = ti === firstWord;
                    const bindEndNote = ti === lastWord;
                    return (
                      <span
                        key={`w-${ti}`}
                        className={styles.word}
                        data-token-kind={token.kind}
                      >
                        {bindStartNote ? (
                          <span className={styles.note} aria-hidden="true">
                            {"♪\u00A0"}
                          </span>
                        ) : null}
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
                        {bindEndNote ? (
                          <span className={styles.note} aria-hidden="true">
                            {"\u00A0♪"}
                          </span>
                        ) : null}
                      </span>
                    );
                  })}
                </p>
                {line.translation ? <p className={styles.tr}>{line.translation}</p> : null}
              </div>
            );
          })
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
      </aside>
    </>
  );
}
