import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { resolveCoverTriplet, subscribeCoverPalette } from "../lib/coverPalette";
import {
  computeOriginPointFromRect,
  getLastImmersiveOriginPoint,
  IMMERSIVE_TIMINGS,
  resolveCollapseTarget,
  type ImmersiveOrigin,
} from "../lib/immersive";
import { isSpatialMotionDisabled } from "../lib/motion";
import { registerRafTask } from "../lib/rafScheduler";
import { rgba, spatialMotionAllowed } from "../lib/spectrumCanvas";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./ImmersiveBackdrop.module.css";

interface ImmersiveBackdropProps {
  phase: "entering" | "open" | "exiting";
  flipSeq: number;
  origin: ImmersiveOrigin;
}

/**
 * Translucent fluid ambient wash driven by the active album cover's extracted 3-color
 * palette (`coverPalette.ts`). Lets the native 4 theme backdrops (WebGL2 OceanBackdrop
 * or Flat Anime sky canvas) shine directly through with zero opaque solid fill, zero
 * real-time `backdrop-filter`, and zero `filter: blur()`.
 *
 * Expands radially from the clicked cover center via WAAPI `clip-path: circle(...)`
 * and reverses back to the origin anchor on collapse (degrades cleanly to a 120ms
 * opacity crossfade in `calm` mode or `prefers-reduced-motion`).
 */
export function ImmersiveBackdrop({ phase, flipSeq, origin }: ImmersiveBackdropProps) {
  const coverUrl = usePlayerStore((s) => s.currentTrack.cover_url);
  const playing = usePlayerStore((s) => s.playing);
  const theme = useUiStore((s) => s.theme);
  const visualStyle = useUiStore((s) => s.visualStyle);
  const motion = useUiStore((s) => s.motion);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const orb1Ref = useRef<HTMLSpanElement | null>(null);
  const orb2Ref = useRef<HTMLSpanElement | null>(null);
  const orb3Ref = useRef<HTMLSpanElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const [paletteTick, setPaletteTick] = useState(0);

  useEffect(() => {
    return subscribeCoverPalette(() => setPaletteTick((n) => n + 1));
  }, []);

  // Gentle 12fps ambient orb drift via shared rafScheduler (eliminates 240Hz infinite CSS @keyframes
  // on 78vmax layers in immersive mode; strictly 0 rAF when paused, hidden, or calm).
  useEffect(() => {
    let disposed = false;

    const resetOrbs = () => {
      for (const el of [orb1Ref.current, orb2Ref.current, orb3Ref.current]) {
        if (!el) continue;
        el.style.transform = "";
        el.style.opacity = "";
      }
    };

    const shouldDrift = () =>
      playing &&
      (typeof document === "undefined" || !document.hidden) &&
      spatialMotionAllowed(useUiStore.getState().motion);

    const step = (now: number) => {
      if (disposed || !shouldDrift()) {
        return false;
      }
      const o1 = orb1Ref.current;
      const o2 = orb2Ref.current;
      const o3 = orb3Ref.current;
      if (!o1 && !o2 && !o3) return false;

      if (o1) {
        const w1 = 0.5 - 0.5 * Math.cos((now * Math.PI) / 20000);
        o1.style.transform = `translate3d(${(5 * w1).toFixed(2)}vmax, ${(3.5 * w1).toFixed(2)}vmax, 0) scale(${(1 + 0.09 * w1).toFixed(4)})`;
        o1.style.opacity = (0.88 + 0.12 * w1).toFixed(3);
      }
      if (o2) {
        const w2 = 0.5 - 0.5 * Math.cos((now * Math.PI) / 24000);
        o2.style.transform = `translate3d(${(-4.5 * w2).toFixed(2)}vmax, ${(-3.2 * w2).toFixed(2)}vmax, 0) scale(${(1.04 - 0.09 * w2).toFixed(4)})`;
        o2.style.opacity = (0.82 + 0.18 * w2).toFixed(3);
      }
      if (o3) {
        const w3 = 0.5 - 0.5 * Math.cos((now * Math.PI) / 17000);
        o3.style.transform = `translate3d(${(-3 * w3).toFixed(2)}vmax, ${(4 * w3).toFixed(2)}vmax, 0) scale(${(0.96 + 0.12 * w3).toFixed(4)})`;
        o3.style.opacity = (0.72 + 0.24 * w3).toFixed(3);
      }
      return true;
    };

    const rafTask = registerRafTask(step, { maxFps: 12 });
    const sync = () => {
      if (disposed) return;
      if (shouldDrift()) {
        rafTask.wake();
      } else if (!spatialMotionAllowed(useUiStore.getState().motion)) {
        resetOrbs();
      }
    };

    sync();
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (state.motion !== prev.motion) sync();
    });
    document.addEventListener("visibilitychange", sync);

    return () => {
      disposed = true;
      rafTask.dispose();
      unsubUi();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [playing, motion]);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    animRef.current?.cancel();
    animRef.current = null;
    el.style.clipPath = "";
    el.style.opacity = "";

    if (phase !== "entering" && phase !== "exiting") return;

    const reduced = isSpatialMotionDisabled(motion);
    const canAnimate = typeof el.animate === "function";

    if (reduced || !canAnimate) {
      if (canAnimate) {
        const anim = el.animate(
          phase === "entering" ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }],
          {
            duration: IMMERSIVE_TIMINGS.calmFadeMs,
            easing: "ease",
            fill: phase === "exiting" ? "forwards" : "none",
          }
        );
        animRef.current = anim;
        anim.onfinish = () => {
          if (animRef.current === anim) animRef.current = null;
        };
      } else if (phase === "exiting") {
        el.style.opacity = "0";
      }
      return () => {
        animRef.current?.cancel();
        animRef.current = null;
        el.style.clipPath = "";
        el.style.opacity = "";
      };
    }

    const snap = useUiStore.getState().immersiveSnapshot;
    const point =
      phase === "entering"
        ? (snap?.originPoint ??
          computeOriginPointFromRect(snap?.coverRect, window.innerWidth, window.innerHeight))
        : (() => {
            const target = resolveCollapseTarget(origin);
            if (target.rect) {
              return computeOriginPointFromRect(
                target.rect,
                window.innerWidth,
                window.innerHeight
              );
            }
            return (
              snap?.originPoint ??
              getLastImmersiveOriginPoint() ??
              computeOriginPointFromRect(null, window.innerWidth, window.innerHeight)
            );
          })();

    const fromClip =
      phase === "entering"
        ? `circle(0px at ${point.x}px ${point.y}px)`
        : `circle(150vmax at ${point.x}px ${point.y}px)`;
    const toClip =
      phase === "entering"
        ? `circle(150vmax at ${point.x}px ${point.y}px)`
        : `circle(0px at ${point.x}px ${point.y}px)`;

    const anim = el.animate(
      phase === "entering"
        ? [
            { clipPath: fromClip, opacity: 0.45 },
            { clipPath: toClip, opacity: 1 },
          ]
        : [
            { clipPath: fromClip, opacity: 1 },
            { clipPath: toClip, opacity: 0 },
          ],
      {
        duration:
          phase === "entering"
            ? IMMERSIVE_TIMINGS.backdropExpandMs
            : IMMERSIVE_TIMINGS.backdropCollapseMs,
        easing: IMMERSIVE_TIMINGS.easing,
        fill: phase === "exiting" ? "forwards" : "none",
      }
    );
    animRef.current = anim;
    anim.onfinish = () => {
      if (animRef.current === anim) animRef.current = null;
      if (phase === "entering") {
        el.style.clipPath = "";
        el.style.opacity = "";
      }
    };

    return () => {
      animRef.current?.cancel();
      animRef.current = null;
      el.style.clipPath = "";
      el.style.opacity = "";
    };
  }, [phase, flipSeq, origin, motion]);

  const dark = theme === "deep";
  const triplet = resolveCoverTriplet(coverUrl, hostRef.current, dark);
  void paletteTick;

  const orb1Alpha = dark ? 0.22 : 0.16;
  const orb2Alpha = dark ? 0.17 : 0.13;
  const orb3Alpha = dark ? 0.12 : 0.1;

  const vars = {
    "--imm-orb-1": rgba(triplet.b, orb1Alpha),
    "--imm-orb-2": rgba(triplet.a, orb2Alpha),
    "--imm-orb-3": rgba(triplet.c, orb3Alpha),
    "--imm-glow": rgba(triplet.glow, dark ? 0.2 : 0.14),
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className={styles.backdrop}
      style={vars}
      data-phase={phase}
      data-playing={playing ? "true" : "false"}
      data-theme={theme}
      data-style={visualStyle}
      data-motion={motion}
      aria-hidden="true"
    >
      <span ref={orb1Ref} className={`${styles.orb} ${styles.orbPrimary}`} />
      <span ref={orb2Ref} className={`${styles.orb} ${styles.orbSecondary}`} />
      <span ref={orb3Ref} className={`${styles.orb} ${styles.orbAccent}`} />
      <span className={styles.veil} />
    </div>
  );
}
