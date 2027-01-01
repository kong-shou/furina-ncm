import { useCallback, useEffect, useRef } from "react";
import type { WaterTheme } from "../engine/OceanEngine";
import { registerThemeSwitchHandler } from "../lib/themeTransition";
import { useUiStore } from "../stores/ui";
import styles from "./ArkheCurtain.module.css";

const SWEEP_MS = 520;
const SWAP_AT_MS = 220;

/**
 * 扁平二次元「白昼剧场 / 星夜独舞」切换时的始基力水刃扫幕过渡（520ms，纯 CSS + WAAPI，零 WebGL 开销）。
 */
export function ArkheCurtain() {
  const curtainRef = useRef<HTMLDivElement | null>(null);
  const timersRef = useRef<number[]>([]);
  const animRef = useRef<Animation | null>(null);
  const pendingRef = useRef<WaterTheme | null>(null);

  const clear = useCallback(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
    animRef.current?.cancel();
    animRef.current = null;
    pendingRef.current = null;
    const el = curtainRef.current;
    if (el) {
      el.style.opacity = "0";
      el.style.transform = "translateX(-115%)";
    }
  }, []);

  const runSwitch = useCallback(
    (target: WaterTheme) => {
      const ui = useUiStore.getState();
      if (pendingRef.current === target) return;
      clear();
      if (target === ui.theme) return;

      const el = curtainRef.current;
      const reduced =
        ui.motion === "calm" ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (!el || reduced) {
        ui.setTheme(target);
        return;
      }

      const sweepMs = ui.motion === "vivid" ? 560 : SWEEP_MS;
      const swapAtMs = ui.motion === "vivid" ? 235 : SWAP_AT_MS;
      pendingRef.current = target;
      animRef.current = el.animate(
        [
          { opacity: 0.92, transform: "translateX(-110%)" },
          { opacity: 0.84, transform: "translateX(0%)" },
          { opacity: 0, transform: "translateX(115%)" },
        ],
        { duration: sweepMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
      );
      timersRef.current.push(
        window.setTimeout(() => {
          useUiStore.getState().setTheme(target);
          pendingRef.current = null;
        }, swapAtMs),
        window.setTimeout(() => {
          clear();
        }, sweepMs + 30)
      );
    },
    [clear]
  );

  useEffect(() => {
    const unregister = registerThemeSwitchHandler(runSwitch);
    return () => {
      unregister();
      clear();
    };
  }, [runSwitch, clear]);

  return <div ref={curtainRef} className={styles.curtain} aria-hidden="true" />;
}
