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
import { rgba } from "../lib/spectrumCanvas";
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
  const theme = useUiStore((s) => s.theme);
  const visualStyle = useUiStore((s) => s.visualStyle);
  const motion = useUiStore((s) => s.motion);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const [paletteTick, setPaletteTick] = useState(0);

  useEffect(() => {
    return subscribeCoverPalette(() => setPaletteTick((n) => n + 1));
  }, []);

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
      data-theme={theme}
      data-style={visualStyle}
      data-motion={motion}
      aria-hidden="true"
    >
      <span className={`${styles.orb} ${styles.orbPrimary}`} />
      <span className={`${styles.orb} ${styles.orbSecondary}`} />
      <span className={`${styles.orb} ${styles.orbAccent}`} />
      <span className={styles.veil} />
    </div>
  );
}
