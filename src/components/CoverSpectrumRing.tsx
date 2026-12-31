import { useEffect, useRef, type RefObject } from "react";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import { SPECTRUM_BAND_COUNT, stepSpectrum, type SpectrumView } from "../lib/spectrumBus";
import {
  applySpectrumGain,
  clamp,
  computeMonotoneTangents,
  coverPulseFactor,
  rgba,
  sampleMonotoneCubic,
  spatialMotionAllowed,
} from "../lib/spectrumCanvas";
import {
  createCoverPaletteAnimator,
  isDarkTheme,
  resolveCoverTriplet,
  type CoverColorTriplet,
} from "../lib/coverPalette";
import styles from "./CoverSpectrumRing.module.css";

const TAU = Math.PI * 2;

interface PointSample {
  x: number;
  y: number;
  nx: number;
  ny: number;
}

/** Sample a clockwise position and outward unit normal on a rounded rectangle centered at (0,0). */
function roundedRectPoint(halfW: number, halfH: number, cr: number, distance: number): PointSample {
  const radius = clamp(cr, 0.01, Math.min(halfW, halfH));
  const sw = Math.max(0.01, halfW - radius);
  const sh = Math.max(0.01, halfH - radius);
  const arc = (Math.PI / 2) * radius;
  const segs = [2 * sw, arc, 2 * sh, arc, 2 * sw, arc, 2 * sh, arc];
  const total = 4 * sw + 4 * sh + TAU * radius;
  let d = ((distance % total) + total) % total;
  let seg = 0;
  while (seg < segs.length - 1 && d > segs[seg]) {
    d -= segs[seg];
    seg += 1;
  }
  const frac = segs[seg] > 0 ? clamp(d / segs[seg], 0, 1) : 0;
  switch (seg) {
    case 0:
      return { x: -sw + frac * 2 * sw, y: -halfH, nx: 0, ny: -1 };
    case 1: {
      const ang = -Math.PI / 2 + frac * (Math.PI / 2);
      const nx = Math.cos(ang);
      const ny = Math.sin(ang);
      return { x: sw + radius * nx, y: -sh + radius * ny, nx, ny };
    }
    case 2:
      return { x: halfW, y: -sh + frac * 2 * sh, nx: 1, ny: 0 };
    case 3: {
      const ang = frac * (Math.PI / 2);
      const nx = Math.cos(ang);
      const ny = Math.sin(ang);
      return { x: sw + radius * nx, y: sh + radius * ny, nx, ny };
    }
    case 4:
      return { x: sw - frac * 2 * sw, y: halfH, nx: 0, ny: 1 };
    case 5: {
      const ang = Math.PI / 2 + frac * (Math.PI / 2);
      const nx = Math.cos(ang);
      const ny = Math.sin(ang);
      return { x: -sw + radius * nx, y: sh + radius * ny, nx, ny };
    }
    case 6:
      return { x: -halfW, y: sh - frac * 2 * sh, nx: -1, ny: 0 };
    default: {
      const ang = Math.PI + frac * (Math.PI / 2);
      const nx = Math.cos(ang);
      const ny = Math.sin(ang);
      return { x: -sw + radius * nx, y: -sh + radius * ny, nx, ny };
    }
  }
}

function rayRoomToBox(
  x: number,
  y: number,
  nx: number,
  ny: number,
  w: number,
  h: number,
  margin: number
): number {
  let room = 1e6;
  if (nx > 1e-4) room = Math.min(room, (w - margin - x) / nx);
  else if (nx < -1e-4) room = Math.min(room, (x - margin) / -nx);
  if (ny > 1e-4) room = Math.min(room, (h - margin - y) / ny);
  else if (ny < -1e-4) room = Math.min(room, (y - margin) / -ny);
  return Math.max(0, room);
}

interface CoverSpectrumRingProps {
  stageRef: RefObject<HTMLDivElement | null>;
  frameRef: RefObject<HTMLDivElement | null>;
  pulseRef: RefObject<HTMLDivElement | null>;
  /** Freeze ResizeObserver & canvas reallocation while FLIP transitions are in-flight. */
  freezeResize?: boolean;
}

/**
 * Album cover outer spectrum ring (canvas, DPR-aware):
 * - hugs the real computed border-radius of `frameRef` seamlessly,
 * - high-density 128-168 slender rounded bars with clear negative space,
 * - radial inner-to-outer album 3-color gradient (calm base a -> primary b -> highlight tip c),
 * - left-right 2-fold mirror symmetry (bass at 12 o'clock crown -> mids at 3/9 -> highs at 6 o'clock),
 * - restrained cover-hugging bloom driven by kickFast (clean bars only, no peak dots or stardust),
 * - decays cleanly on pause, clears canvas and stops rAF for zero idle overhead.
 */
export function CoverSpectrumRing({
  stageRef,
  frameRef,
  pulseRef,
  freezeResize = false,
}: CoverSpectrumRingProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const freezeResizeRef = useRef(freezeResize);
  const remeasureRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const prev = freezeResizeRef.current;
    freezeResizeRef.current = freezeResize;
    if (prev && !freezeResize) {
      remeasureRef.current?.();
    }
  }, [freezeResize]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let disposed = false;
    let rafId = 0;
    let drawW = 0;
    let drawH = 0;
    let dpr = 1;
    let cx = 0;
    let cy = 0;
    let halfW = 96;
    let halfH = 96;
    let coverCornerR = 18;
    let pad = 26;
    let canvasRectLeft = 0;
    let canvasRectTop = 0;
    const bandTangents = new Float32Array(SPECTRUM_BAND_COUNT);
    const paletteAnim = createCoverPaletteAnimator();

    const measure = () => {
      if (freezeResizeRef.current) return;
      const cRect = canvas.getBoundingClientRect();
      drawW = Math.max(1, cRect.width);
      drawH = Math.max(1, cRect.height);
      dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const bw = Math.max(1, Math.round(drawW * dpr));
      const bh = Math.max(1, Math.round(drawH * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      canvasRectLeft = cRect.left;
      canvasRectTop = cRect.top;
      const frame = frameRef.current;
      const fRect = frame ? frame.getBoundingClientRect() : null;
      if (fRect && fRect.width > 2 && fRect.height > 2) {
        cx = fRect.left - canvasRectLeft + fRect.width / 2;
        cy = fRect.top - canvasRectTop + fRect.height / 2;
        halfW = fRect.width / 2;
        halfH = fRect.height / 2;
        const minHalf = Math.min(halfW, halfH);
        if (typeof getComputedStyle === "function") {
          const rawR = getComputedStyle(frame!).borderTopLeftRadius.trim();
          if (rawR.endsWith("%")) {
            const pct = parseFloat(rawR);
            coverCornerR = Number.isFinite(pct)
              ? clamp((pct / 100) * minHalf * 2, 0, minHalf)
              : minHalf;
          } else {
            const parsedR = parseFloat(rawR);
            coverCornerR = Number.isFinite(parsedR)
              ? clamp(parsedR, 0, minHalf)
              : clamp(minHalf * 0.16, 4, 24);
          }
        }
      } else {
        cx = drawW / 2;
        cy = drawH / 2;
        const guessPad = Math.max(10, drawW * 0.11);
        halfW = drawW / 2 - guessPad;
        halfH = drawH / 2 - guessPad;
        coverCornerR = clamp(Math.min(halfW, halfH) * 0.16, 4, 24);
      }
      pad = Math.max(8, Math.min(cx - halfW, cy - halfH, drawW - (cx + halfW), drawH - (cy + halfH)));
    };

    const resetPulse = () => {
      const pulseEl = pulseRef.current;
      if (pulseEl) {
        pulseEl.style.transform = "";
        delete pulseEl.dataset.beatPulse;
      }
    };

    const clearCanvas = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    const drawFrame = (
      view: SpectrumView,
      palette: CoverColorTriplet,
      dark: boolean,
      spatial: boolean
    ) => {
      if (drawW < 4 || drawH < 4) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, drawW, drawH);

      const kickFast = spatial ? view.kickFast : 0;
      const energy = clamp(view.energy * 1.8 + kickFast * 0.25, 0, 1);
      const minHalf = Math.min(halfW, halfH);
      const baseHalf = Math.max(halfW, halfH);
      const isCircle = Math.abs(halfW - halfH) <= 2 && coverCornerR >= minHalf * 0.92;
      const off = 2.6 + kickFast * 1.35;
      const circleR = minHalf + off;
      const ringHalfW = halfW + off;
      const ringHalfH = halfH + off;
      const cornerR = clamp(coverCornerR + off, 2, Math.min(ringHalfW, ringHalfH));

      // 1) Restrained thin bloom hugging the cover edge, breathing with kickFast.
      const bloomInner = (isCircle ? minHalf : baseHalf) * 0.94;
      const bloomOuter = (isCircle ? minHalf : baseHalf) + Math.min(pad * 0.72, 30);
      const bloomAlpha = dark
        ? 0.08 + kickFast * 0.15 + energy * 0.05
        : 0.05 + kickFast * 0.1 + energy * 0.035;
      const bloom = ctx.createRadialGradient(cx, cy, bloomInner, cx, cy, bloomOuter);
      bloom.addColorStop(0, rgba(palette.glow, 0));
      bloom.addColorStop(0.36, rgba(palette.glow, bloomAlpha));
      bloom.addColorStop(0.76, rgba(palette.b, bloomAlpha * 0.32));
      bloom.addColorStop(1, rgba(palette.b, 0));
      ctx.fillStyle = bloom;
      ctx.fillRect(0, 0, drawW, drawH);

      // 2) High-density slender rounded radial bars (128-168) hugging the exact cover contour.
      const sw = Math.max(0.01, ringHalfW - cornerR);
      const sh = Math.max(0.01, ringHalfH - cornerR);
      const perimeter = isCircle ? TAU * circleR : 4 * sw + 4 * sh + TAU * cornerR;
      const barCount = clamp(Math.round(perimeter / 5.2 / 4) * 4, 128, 168);
      const pitch = perimeter / barCount;
      const barW = clamp(pitch * 0.3, 1.35, 1.75);
      const maxLen = clamp(pad - 6.0, 16, 44);
      const edgeMargin = barW * 0.85 + 2.0;

      // Precompute Fritsch-Carlson monotone cubic tangents once per frame for sharp,
      // overshoot-free near-1:1 resampling of 64 bands onto 64-84 semicircle bars.
      computeMonotoneTangents(view.bands, bandTangents);

      ctx.lineCap = "round";

      for (let i = 0; i < barCount; i += 1) {
        let sx: number;
        let sy: number;
        let nx: number;
        let ny: number;
        if (isCircle) {
          const angle = -Math.PI / 2 + ((i + 0.5) / barCount) * TAU;
          nx = Math.cos(angle);
          ny = Math.sin(angle);
          sx = nx * circleR;
          sy = ny * circleR;
        } else {
          const dist = ((i + 0.5) / barCount) * perimeter;
          const sample = roundedRectPoint(ringHalfW, ringHalfH, cornerR, dist);
          sx = sample.x;
          sy = sample.y;
          nx = sample.nx;
          ny = sample.ny;
        }

        // Left-right 2-fold mirror symmetry about vertical centerline:
        // t = 0 at 12 o'clock (bass crown) -> 0.5 at 3/9 o'clock (mids) -> 1 at 6 o'clock (highs).
        const t = Math.acos(clamp(-ny, -1, 1)) / Math.PI;
        // Light 0.04 seam softening at 12 & 6 o'clock without flattening crown peaks.
        const tSoft = t * 0.96 + (0.5 - 0.5 * Math.cos(Math.PI * t)) * 0.04;
        const bandPos = tSoft * (SPECTRUM_BAND_COUNT - 1);
        const rawBar = applySpectrumGain(
          sampleMonotoneCubic(view.bands, bandTangents, bandPos),
          1.0
        );
        if (rawBar < 0.014) continue;

        // Expansive bass crown at top & full mids on sides, tapering gently toward bottom title side.
        const envelope = 1 - 0.34 * Math.pow(t, 1.85);
        const x1 = cx + sx;
        const y1 = cy + sy;
        const room = rayRoomToBox(x1, y1, nx, ny, drawW, drawH, edgeMargin);
        const span = Math.min(maxLen * envelope, room);
        if (span < 1.5) continue;

        const barLen = clamp(0.6 + rawBar * (span - 0.6), 0.6, span);
        const x2 = x1 + nx * barLen;
        const y2 = y1 + ny * barLen;

        // Radial (inner base -> outer tip) album 3-color gradient anchored to full span,
        // so short bars stay in a -> b and only tall peaks reveal highlight c at their tips.
        const grad = ctx.createLinearGradient(
          x1,
          y1,
          x1 + nx * span,
          y1 + ny * span
        );
        grad.addColorStop(0, rgba(palette.a, dark ? 0.88 : 0.82));
        grad.addColorStop(0.48, rgba(palette.b, 0.96));
        grad.addColorStop(0.84, rgba(palette.c, 1));

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);

        // Ultra-restrained micro-halo on taller bars only (no thick blurry glow sticks).
        if (rawBar > 0.34) {
          ctx.strokeStyle = rgba(palette.glow, dark ? 0.09 + rawBar * 0.1 : 0.06 + rawBar * 0.07);
          ctx.lineWidth = barW * 1.65;
          ctx.stroke();
        }

        ctx.strokeStyle = grad;
        ctx.globalAlpha = 0.56 + rawBar * 0.44;
        ctx.lineWidth = barW;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    };

    const applyPulse = (kickFast: number, spatial: boolean, motion: string) => {
      const pulseEl = pulseRef.current;
      if (!pulseEl) return;
      const factor = Math.min(0.03, coverPulseFactor(motion));
      if (!spatial || factor <= 0) {
        pulseEl.style.transform = "";
        delete pulseEl.dataset.beatPulse;
        return;
      }
      const scale = 1 + clamp(kickFast, 0, 1) * factor;
      pulseEl.style.transform = `scale(${scale.toFixed(4)})`;
      pulseEl.dataset.beatPulse = kickFast.toFixed(3);
    };

    const stepAndDraw = (now: number) => {
      const playerState = usePlayerStore.getState();
      const player = playerState.playing && !document.hidden;
      const view = stepSpectrum(now, player);
      const motion = useUiStore.getState().motion;
      const spatial = spatialMotionAllowed(motion);
      const dark = isDarkTheme();
      const targetPalette = resolveCoverTriplet(playerState.currentTrack.cover_url, canvas, dark);
      const palette = paletteAnim.sample(targetPalette, now);

      if (!player) {
        if (view.settled) {
          clearCanvas();
          resetPulse();
          canvas.dataset.state = "idle";
          return false;
        }
        canvas.dataset.state = "settling";
        drawFrame(view, palette, dark, spatial);
        applyPulse(view.kickFast, spatial, motion);
        if (pulseRef.current && view.kickFast <= 0.004) {
          pulseRef.current.style.transform = "";
          delete pulseRef.current.dataset.beatPulse;
        }
        return true;
      }
      canvas.dataset.state = "active";
      canvas.dataset.beat = view.kickFast.toFixed(3);
      drawFrame(view, palette, dark, spatial);
      applyPulse(view.kickFast, spatial, motion);
      return true;
    };

    const loop = (now: number) => {
      rafId = 0;
      if (disposed) return;
      const keepGoing = stepAndDraw(now);
      if (keepGoing && !disposed) {
        rafId = window.requestAnimationFrame(loop);
      }
    };

    const schedule = () => {
      if (disposed || rafId !== 0) return;
      rafId = window.requestAnimationFrame(loop);
    };

    remeasureRef.current = () => {
      measure();
      schedule();
    };
    measure();
    canvas.dataset.state = "idle";
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!freezeResizeRef.current) measure();
          })
        : null;
    if (ro) {
      if (stageRef.current) ro.observe(stageRef.current);
      if (frameRef.current) ro.observe(frameRef.current);
    }
    const onWinResize = () => {
      if (!freezeResizeRef.current) measure();
    };
    window.addEventListener("resize", onWinResize);

    const unsubPlayer = usePlayerStore.subscribe(schedule);
    const unsubUi = useUiStore.subscribe(schedule);
    const onVisibility = () => schedule();
    document.addEventListener("visibilitychange", onVisibility);

    schedule();

    return () => {
      disposed = true;
      remeasureRef.current = null;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      unsubPlayer();
      unsubUi();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", onWinResize);
      ro?.disconnect();
      clearCanvas();
      resetPulse();
    };
  }, [frameRef, pulseRef, stageRef]);

  return (
    <canvas
      ref={canvasRef}
      className={styles.ringCanvas}
      data-spectrum-canvas="ring"
      data-spectrum-view="cover"
      aria-hidden="true"
    />
  );
}
