import { useEffect, useRef } from "react";
import { registerRafTask } from "../lib/rafScheduler";
import { spatialMotionAllowed } from "../lib/spectrumCanvas";
import { useUiStore } from "../stores/ui";
import styles from "./PlayingBars.module.css";

interface PlayingBarsProps {
  playing: boolean;
  /** Compact variant for dense list index columns. */
  size?: "sm" | "md";
  className?: string;
}

const REST_SCALES: readonly [number, number, number] = [0.28, 0.46, 0.32];
const CALM_SCALES: readonly [number, number, number] = [0.65, 0.95, 0.5];
const BAR_FREQ_RAD_MS: readonly [number, number, number] = [
  (Math.PI * 2) / 920,
  (Math.PI * 2) / 760,
  (Math.PI * 2) / 1040,
];
const BAR_PHASE: readonly [number, number, number] = [0, 1.15, 2.35];
const BAR_MIN: readonly [number, number, number] = [0.26, 0.34, 0.32];
const BAR_SPAN: readonly [number, number, number] = [0.62, 0.66, 0.62];

/**
 * Restrained three-bar GPU-only equalizer indicator driven via the shared
 * `rafScheduler` at 18fps (zero infinite CSS `@keyframes`, eliminating 240Hz
 * RecalcStyle overhead). Strictly 0 rAF when paused, hidden, calm, occluded by
 * the immersive page, or unmounted.
 */
export function PlayingBars({ playing, size = "sm", className }: PlayingBarsProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const bar0Ref = useRef<HTMLSpanElement | null>(null);
  const bar1Ref = useRef<HTMLSpanElement | null>(null);
  const bar2Ref = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const bars = [bar0Ref.current, bar1Ref.current, bar2Ref.current];
    const lastScales = [-1, -1, -1];
    let disposed = false;

    const writeBars = (s0: number, s1: number, s2: number) => {
      const next = [s0, s1, s2];
      for (let i = 0; i < 3; i += 1) {
        const el = bars[i];
        if (!el) continue;
        if (Math.abs(next[i] - lastScales[i]) >= 0.008) {
          lastScales[i] = next[i];
          el.style.transform = `scaleY(${next[i].toFixed(3)})`;
        }
      }
    };

    const isOccludedByImmersive = () => {
      const ui = useUiStore.getState();
      if (!ui.immersiveOpen || ui.immersivePhase === "exiting") return false;
      return Boolean(hostRef.current?.closest("main"));
    };

    const step = (now: number) => {
      if (disposed) return false;
      const hidden = typeof document !== "undefined" && document.hidden;
      if (!playing || hidden || isOccludedByImmersive()) {
        writeBars(REST_SCALES[0], REST_SCALES[1], REST_SCALES[2]);
        return false;
      }
      const motion = useUiStore.getState().motion;
      if (!spatialMotionAllowed(motion)) {
        writeBars(CALM_SCALES[0], CALM_SCALES[1], CALM_SCALES[2]);
        return false;
      }
      const s0 = BAR_MIN[0] + BAR_SPAN[0] * (0.5 - 0.5 * Math.cos(now * BAR_FREQ_RAD_MS[0] + BAR_PHASE[0]));
      const s1 = BAR_MIN[1] + BAR_SPAN[1] * (0.5 - 0.5 * Math.cos(now * BAR_FREQ_RAD_MS[1] + BAR_PHASE[1]));
      const s2 = BAR_MIN[2] + BAR_SPAN[2] * (0.5 - 0.5 * Math.cos(now * BAR_FREQ_RAD_MS[2] + BAR_PHASE[2]));
      writeBars(s0, s1, s2);
      return true;
    };

    const rafTask = registerRafTask(step, { maxFps: 18 });

    const sync = () => {
      if (disposed) return;
      const hidden = typeof document !== "undefined" && document.hidden;
      if (!playing || hidden || isOccludedByImmersive()) {
        writeBars(REST_SCALES[0], REST_SCALES[1], REST_SCALES[2]);
        return;
      }
      const motion = useUiStore.getState().motion;
      if (!spatialMotionAllowed(motion)) {
        writeBars(CALM_SCALES[0], CALM_SCALES[1], CALM_SCALES[2]);
        return;
      }
      rafTask.wake();
    };

    sync();
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (
        state.motion !== prev.motion ||
        state.immersiveOpen !== prev.immersiveOpen ||
        state.immersivePhase !== prev.immersivePhase
      ) {
        sync();
      }
    });
    document.addEventListener("visibilitychange", sync);

    return () => {
      disposed = true;
      rafTask.dispose();
      unsubUi();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [playing]);

  return (
    <span
      ref={hostRef}
      className={className ? `${styles.bars} ${className}` : styles.bars}
      data-playing={playing ? "true" : "false"}
      data-size={size}
      aria-hidden="true"
    >
      <span ref={bar0Ref} className={styles.bar} />
      <span ref={bar1Ref} className={styles.bar} />
      <span ref={bar2Ref} className={styles.bar} />
    </span>
  );
}
