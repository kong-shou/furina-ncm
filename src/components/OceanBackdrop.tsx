import { useCallback, useEffect, useRef } from "react";
import { OceanEngine, type MainRectNorm, type WaterTheme } from "../engine/OceanEngine";
import { registerThemeSwitchHandler, requestThemeSwitch } from "../lib/themeTransition";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";
import styles from "./OceanBackdrop.module.css";

export { requestThemeSwitch };

/** 水线过渡总时长（ms），与 DESIGN.md 的 550–700ms 区间对齐 */
const TRANSITION_MS = 620;
/** 水线扫过约 40% 行程时翻转主题（DOM tokens + WebGL uniform 同步切换） */
const SWAP_AT_MS = 240;
const BUBBLE_COUNT = 5;

function measureMainRect(): MainRectNorm | null {
  const mainEl = document.querySelector("main");
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (!mainEl || w <= 0 || h <= 0) return null;
  const r = mainEl.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return {
    left: Math.max(0, Math.min(1, r.left / w)),
    top: Math.max(0, Math.min(1, r.top / h)),
    right: Math.max(0, Math.min(1, r.right / w)),
    bottom: Math.max(0, Math.min(1, r.bottom / h)),
  };
}

/**
 * 独立海景背景层：
 * - 挂载唯一 OceanEngine（WebGL2 高清双场景采样 + 实时微浪折射 / 光束呼吸），完全脱离 React 渲染周期；
 * - 自动同步 `<main>` 区域矩形，使浅澜晴空白云与 20% 玻璃水切面精准落位中央主画布，外框清澈干净；
 * - 潜水 / 上浮水线过渡直接操作 DOM + Web Animations API，零 React 重渲染。
 */
export function OceanBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<OceanEngine | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const waveRef = useRef<HTMLDivElement | null>(null);
  const bubbleLayerRef = useRef<HTMLDivElement | null>(null);
  const timersRef = useRef<number[]>([]);
  const animRef = useRef<Animation | null>(null);
  const pendingTargetRef = useRef<WaterTheme | null>(null);

  const theme = useUiStore((s) => s.theme);
  const timeOfDay = useUiStore((s) => s.timeOfDay);
  const weather = useUiStore((s) => s.weather);
  const motion = useUiStore((s) => s.motion);
  const freezeOnBlur = useUiStore((s) => s.freezeOnBlur);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const initial = useUiStore.getState();
    const engine = new OceanEngine(canvas, {
      theme: initial.theme,
      timeOfDay: initial.timeOfDay,
      weather: initial.weather,
      motion: initial.motion,
      autoFreeze: initial.freezeOnBlur,
      mainRect: measureMainRect() ?? undefined,
      onStats: (stats) => {
        if (useSettingsStore.getState().show_perf_overlay) {
          useUiStore.getState().setStats(stats);
        }
      },
    });
    engineRef.current = engine;

    const syncMainRect = () => {
      const rect = measureMainRect();
      if (rect) engine.setMainRect(rect);
    };
    const rafSync = requestAnimationFrame(syncMainRect);
    window.addEventListener("resize", syncMainRect);

    let ro: ResizeObserver | null = null;
    const mainEl = document.querySelector("main");
    if (mainEl && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncMainRect);
      ro.observe(mainEl);
    }

    return () => {
      cancelAnimationFrame(rafSync);
      window.removeEventListener("resize", syncMainRect);
      ro?.disconnect();
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setState({ theme, timeOfDay, weather, motion, autoFreeze: freezeOnBlur });
  }, [theme, timeOfDay, weather, motion, freezeOnBlur]);

  const clearTransition = useCallback(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
    animRef.current?.cancel();
    animRef.current = null;
    pendingTargetRef.current = null;
    bubbleLayerRef.current?.replaceChildren();
    const overlay = overlayRef.current;
    if (overlay) {
      delete overlay.dataset.active;
      delete overlay.dataset.dir;
    }
  }, []);

  const runThemeTransition = useCallback(
    (target: WaterTheme) => {
      const ui = useUiStore.getState();
      const current = ui.theme;
      if (pendingTargetRef.current === target) return;
      clearTransition();
      if (target === current) return;

      const overlay = overlayRef.current;
      const wave = waveRef.current;
      const bubbleLayer = bubbleLayerRef.current;
      const reducedMotion =
        ui.motion === "calm" ||
        Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

      if (!overlay || !wave || !bubbleLayer || reducedMotion) {
        ui.setTheme(target);
        return;
      }

      const durationMs = ui.motion === "vivid" ? 650 : TRANSITION_MS;
      const swapAtMs = ui.motion === "vivid" ? 255 : SWAP_AT_MS;
      pendingTargetRef.current = target;
      const isDive = target === "deep";
      overlay.dataset.dir = isDive ? "dive" : "surface";
      overlay.dataset.active = "true";

      if (isDive) {
        for (let i = 0; i < BUBBLE_COUNT; i += 1) {
          const bubble = document.createElement("span");
          const size = 7 + Math.random() * 12;
          bubble.className = styles.diveBubble;
          bubble.style.width = `${size.toFixed(1)}px`;
          bubble.style.height = `${size.toFixed(1)}px`;
          bubble.style.left = `${(18 + Math.random() * 64).toFixed(1)}%`;
          bubble.style.top = `${(54 + Math.random() * 30).toFixed(1)}%`;
          bubble.style.animationDelay = `${Math.round(Math.random() * 90)}ms`;
          bubbleLayer.appendChild(bubble);
        }
      }

      // Pure GPU compositor translation (replaces layout-triggering `top` animation)
      const fromTransform = isDive
        ? "translate3d(0, 88vh, 0) translateY(-50%) rotate(-3.5deg)"
        : "translate3d(0, -12vh, 0) translateY(-50%) rotate(-3.5deg)";
      const toTransform = isDive
        ? "translate3d(0, -14vh, 0) translateY(-50%) rotate(-3.5deg)"
        : "translate3d(0, 86vh, 0) translateY(-50%) rotate(-3.5deg)";
      animRef.current = wave.animate(
        [
          { transform: fromTransform, opacity: 0.94 },
          { transform: toTransform, opacity: 0.25 },
        ],
        { duration: durationMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
      );

      timersRef.current.push(
        window.setTimeout(() => {
          useUiStore.getState().setTheme(target);
          pendingTargetRef.current = null;
        }, swapAtMs),
        window.setTimeout(() => {
          clearTransition();
        }, durationMs + 20)
      );
    },
    [clearTransition]
  );

  useEffect(() => {
    const unregister = registerThemeSwitchHandler(runThemeTransition);
    return () => {
      unregister();
      clearTransition();
    };
  }, [runThemeTransition, clearTransition]);

  return (
    <>
      <div className={styles.backdrop} aria-hidden="true">
        <canvas ref={canvasRef} className={styles.canvas} />
      </div>
      <div ref={overlayRef} className={styles.diveOverlay} aria-hidden="true">
        <div ref={waveRef} className={styles.diveWave} />
        <div ref={bubbleLayerRef} className={styles.bubbleLayer} />
      </div>
    </>
  );
}
