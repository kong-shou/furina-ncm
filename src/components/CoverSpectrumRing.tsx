import { useEffect, useRef, type RefObject } from "react";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import { registerRafTask } from "../lib/rafScheduler";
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
    let lastPulseScale = 1;
    let pulseHasInline = false;
    const bandTangents = new Float32Array(SPECTRUM_BAND_COUNT);
    const paletteAnim = createCoverPaletteAnimator();

    // Cached bar geometry + preallocated batched segment buffers (0 per-frame allocations)
    const MAX_BARS = 168;
    let geomBarCount = 0;
    let geomIsCircle = true;
    let geomBarW = 1.5;
    let geomMaxLen = 24;
    let geomEdgeMargin = 3.2;
    const geomNx = new Float32Array(MAX_BARS);
    const geomNy = new Float32Array(MAX_BARS);
    const geomBaseX = new Float32Array(MAX_BARS);
    const geomBaseY = new Float32Array(MAX_BARS);
    const geomBandPos = new Float32Array(MAX_BARS);
    const geomMaxSpan = new Float32Array(MAX_BARS);
    const segX1 = new Float32Array(MAX_BARS);
    const segY1 = new Float32Array(MAX_BARS);
    const segX2 = new Float32Array(MAX_BARS);
    const segY2 = new Float32Array(MAX_BARS);
    const segBucket = new Uint8Array(MAX_BARS);
    const segHalo = new Uint8Array(MAX_BARS);
    const BAR_BUCKET_ALPHAS = [0.63, 0.75, 0.88, 0.99] as const;

    // Cached gradients (rebuilt only when geometry or quantized palette changes)
    let bloomGradKey = "";
    let bloomGrad: CanvasGradient | null = null;
    let barGradKey = "";
    let barGrad: CanvasGradient | null = null;
    let haloColorKey = "";
    let haloColor = "";

    const paletteKeyOf = (p: CoverColorTriplet, dark: boolean) =>
      `${dark ? 1 : 0}|${Math.round(p.a[0])},${Math.round(p.a[1])},${Math.round(p.a[2])}|${Math.round(p.b[0])},${Math.round(p.b[1])},${Math.round(p.b[2])}|${Math.round(p.c[0])},${Math.round(p.c[1])},${Math.round(p.c[2])}|${Math.round(p.glow[0])},${Math.round(p.glow[1])},${Math.round(p.glow[2])}`;

    const rebuildGeometry = () => {
      if (drawW < 4 || drawH < 4) {
        geomBarCount = 0;
        return;
      }
      const minHalf = Math.min(halfW, halfH);
      geomIsCircle = Math.abs(halfW - halfH) <= 2 && coverCornerR >= minHalf * 0.92;
      const baseOff = 2.6;
      const baseCircleR = minHalf + baseOff;
      const ringHalfW = halfW + baseOff;
      const ringHalfH = halfH + baseOff;
      const cornerR = clamp(coverCornerR + baseOff, 2, Math.min(ringHalfW, ringHalfH));
      const sw = Math.max(0.01, ringHalfW - cornerR);
      const sh = Math.max(0.01, ringHalfH - cornerR);
      const perimeter = geomIsCircle ? TAU * baseCircleR : 4 * sw + 4 * sh + TAU * cornerR;
      const barCount = clamp(Math.round(perimeter / 5.2 / 4) * 4, 128, MAX_BARS);
      const pitch = perimeter / barCount;
      geomBarCount = barCount;
      geomBarW = clamp(pitch * 0.3, 1.35, 1.75);
      geomMaxLen = clamp(pad - 6.0, 16, 44);
      geomEdgeMargin = geomBarW * 0.85 + 2.0;

      for (let i = 0; i < barCount; i += 1) {
        let sx: number;
        let sy: number;
        let nx: number;
        let ny: number;
        if (geomIsCircle) {
          const angle = -Math.PI / 2 + ((i + 0.5) / barCount) * TAU;
          nx = Math.cos(angle);
          ny = Math.sin(angle);
          sx = nx * baseCircleR;
          sy = ny * baseCircleR;
        } else {
          const dist = ((i + 0.5) / barCount) * perimeter;
          const sample = roundedRectPoint(ringHalfW, ringHalfH, cornerR, dist);
          sx = sample.x;
          sy = sample.y;
          nx = sample.nx;
          ny = sample.ny;
        }
        const t = Math.acos(clamp(-ny, -1, 1)) / Math.PI;
        const tSoft = t * 0.96 + (0.5 - 0.5 * Math.cos(Math.PI * t)) * 0.04;
        const envelope = 1 - 0.34 * Math.pow(t, 1.85);
        const x1 = cx + sx;
        const y1 = cy + sy;
        const room = rayRoomToBox(x1, y1, nx, ny, drawW, drawH, geomEdgeMargin);
        geomNx[i] = nx;
        geomNy[i] = ny;
        geomBaseX[i] = x1;
        geomBaseY[i] = y1;
        geomBandPos[i] = tSoft * (SPECTRUM_BAND_COUNT - 1);
        geomMaxSpan[i] = Math.min(geomMaxLen * envelope, room);
      }
      bloomGradKey = "";
      barGradKey = "";
    };

    const measure = () => {
      if (freezeResizeRef.current) return;
      const cRect = canvas.getBoundingClientRect();
      drawW = Math.max(1, cRect.width);
      drawH = Math.max(1, cRect.height);
      dpr = Math.min(1.5, Math.max(1, window.devicePixelRatio || 1));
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
      rebuildGeometry();
    };

    const resetPulse = () => {
      const pulseEl = pulseRef.current;
      if (pulseEl && pulseHasInline) {
        pulseEl.style.transform = "";
        pulseHasInline = false;
      }
      lastPulseScale = 1;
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
      if (drawW < 4 || drawH < 4 || geomBarCount === 0) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, drawW, drawH);

      const kickFast = spatial ? view.kickFast : 0;
      const energy = clamp(view.energy * 1.8 + kickFast * 0.25, 0, 1);
      const minHalf = Math.min(halfW, halfH);
      const baseHalf = Math.max(halfW, halfH);
      const extraOff = kickFast * 1.35;
      const pKey = paletteKeyOf(palette, dark);

      // 1) Restrained thin bloom hugging the cover edge (single cached RadialGradient + globalAlpha).
      const bloomInner = (geomIsCircle ? minHalf : baseHalf) * 0.94;
      const bloomOuter = (geomIsCircle ? minHalf : baseHalf) + Math.min(pad * 0.72, 30);
      const bloomAlpha = dark
        ? 0.08 + kickFast * 0.15 + energy * 0.05
        : 0.05 + kickFast * 0.1 + energy * 0.035;
      const nextBloomKey = `${pKey}|${Math.round(cx)}|${Math.round(cy)}|${Math.round(bloomInner)}|${Math.round(bloomOuter)}`;
      if (!bloomGrad || bloomGradKey !== nextBloomKey) {
        const g = ctx.createRadialGradient(cx, cy, bloomInner, cx, cy, bloomOuter);
        g.addColorStop(0, rgba(palette.glow, 0));
        g.addColorStop(0.36, rgba(palette.glow, 1));
        g.addColorStop(0.76, rgba(palette.b, 0.32));
        g.addColorStop(1, rgba(palette.b, 0));
        bloomGrad = g;
        bloomGradKey = nextBloomKey;
      }
      ctx.globalAlpha = bloomAlpha;
      ctx.fillStyle = bloomGrad;
      ctx.fillRect(0, 0, drawW, drawH);
      ctx.globalAlpha = 1;

      // 2) High-density slender rounded radial bars using ONE cached radial gradient instead of 168/frame.
      const barInnerR = (geomIsCircle ? minHalf : baseHalf) + 2.6;
      const barOuterR = barInnerR + geomMaxLen * 0.92;
      const nextBarKey = `${pKey}|${Math.round(cx)}|${Math.round(cy)}|${Math.round(barInnerR)}|${Math.round(barOuterR)}`;
      if (!barGrad || barGradKey !== nextBarKey) {
        const g = ctx.createRadialGradient(cx, cy, barInnerR, cx, cy, barOuterR);
        g.addColorStop(0, rgba(palette.a, dark ? 0.88 : 0.82));
        g.addColorStop(0.48, rgba(palette.b, 0.96));
        g.addColorStop(0.84, rgba(palette.c, 1));
        barGrad = g;
        barGradKey = nextBarKey;
      }
      if (haloColorKey !== pKey) {
        haloColor = rgba(palette.glow, 1);
        haloColorKey = pKey;
      }

      computeMonotoneTangents(view.bands, bandTangents);
      ctx.lineCap = "round";

      const barW = geomBarW;
      const haloW = barW * 1.65;
      const barCount = geomBarCount;
      let activeCount = 0;
      let haloMask = 0;
      let barMask = 0;

      for (let i = 0; i < barCount; i += 1) {
        const span = geomMaxSpan[i] - extraOff;
        if (span < 1.5) continue;
        const rawBar = applySpectrumGain(
          sampleMonotoneCubic(view.bands, bandTangents, geomBandPos[i]),
          1.0
        );
        if (rawBar < 0.014) continue;

        const nx = geomNx[i];
        const ny = geomNy[i];
        const x1 = geomBaseX[i] + nx * extraOff;
        const y1 = geomBaseY[i] + ny * extraOff;
        const barLen = clamp(0.6 + rawBar * (span - 0.6), 0.6, span);
        segX1[activeCount] = x1;
        segY1[activeCount] = y1;
        segX2[activeCount] = x1 + nx * barLen;
        segY2[activeCount] = y1 + ny * barLen;

        const bIdx = rawBar < 0.25 ? 0 : rawBar < 0.5 ? 1 : rawBar < 0.75 ? 2 : 3;
        segBucket[activeCount] = bIdx;
        barMask |= 1 << bIdx;

        const hIdx = rawBar > 0.65 ? 2 : rawBar > 0.34 ? 1 : 0;
        segHalo[activeCount] = hIdx;
        if (hIdx > 0) haloMask |= 1 << hIdx;

        activeCount += 1;
      }

      // Batched micro-halo pass (at most 2 stroke calls per frame instead of ~80)
      if (haloMask !== 0) {
        ctx.strokeStyle = haloColor;
        ctx.lineWidth = haloW;
        for (let hb = 1; hb <= 2; hb += 1) {
          if ((haloMask & (1 << hb)) === 0) continue;
          ctx.globalAlpha =
            hb === 2
              ? dark ? 0.17 : 0.115
              : dark ? 0.13 : 0.085;
          ctx.beginPath();
          for (let j = 0; j < activeCount; j += 1) {
            if (segHalo[j] !== hb) continue;
            ctx.moveTo(segX1[j], segY1[j]);
            ctx.lineTo(segX2[j], segY2[j]);
          }
          ctx.stroke();
        }
      }

      // Batched bar pass (at most 4 stroke calls per frame instead of 138-168)
      if (barMask !== 0) {
        ctx.strokeStyle = barGrad;
        ctx.lineWidth = barW;
        for (let b = 0; b < 4; b += 1) {
          if ((barMask & (1 << b)) === 0) continue;
          ctx.globalAlpha = BAR_BUCKET_ALPHAS[b];
          ctx.beginPath();
          for (let j = 0; j < activeCount; j += 1) {
            if (segBucket[j] !== b) continue;
            ctx.moveTo(segX1[j], segY1[j]);
            ctx.lineTo(segX2[j], segY2[j]);
          }
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    };

    const applyPulse = (kickFast: number, spatial: boolean, motion: string) => {
      const pulseEl = pulseRef.current;
      if (!pulseEl) return;
      const factor = Math.min(0.03, coverPulseFactor(motion));
      if (!spatial || factor <= 0) {
        resetPulse();
        return;
      }
      const scale = 1 + clamp(kickFast, 0, 1) * factor;
      if (Math.abs(scale - lastPulseScale) < 0.002) return;
      lastPulseScale = scale;
      pulseHasInline = true;
      pulseEl.style.transform = `scale(${scale.toFixed(4)})`;
    };

    const stepAndDraw = (now: number) => {
      if (disposed) return false;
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
          if (canvas.dataset.state !== "idle") canvas.dataset.state = "idle";
          return false;
        }
        if (canvas.dataset.state !== "settling") canvas.dataset.state = "settling";
        drawFrame(view, palette, dark, spatial);
        applyPulse(view.kickFast, spatial, motion);
        if (view.kickFast <= 0.004) resetPulse();
        return true;
      }
      if (canvas.dataset.state !== "active") canvas.dataset.state = "active";
      drawFrame(view, palette, dark, spatial);
      applyPulse(view.kickFast, spatial, motion);
      return true;
    };

    const fpsForMotion = (m: string) => (m === "vivid" ? 45 : 30);
    const rafTask = registerRafTask(stepAndDraw, {
      maxFps: fpsForMotion(useUiStore.getState().motion),
    });
    const schedule = () => {
      if (!disposed) rafTask.wake();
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

    const unsubPlayer = usePlayerStore.subscribe((state, prev) => {
      if (
        state.playing !== prev.playing ||
        state.currentTrack.cover_url !== prev.currentTrack.cover_url
      ) {
        schedule();
      }
    });
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (state.motion !== prev.motion) {
        rafTask.setMaxFps(fpsForMotion(state.motion));
        schedule();
      } else if (state.theme !== prev.theme || state.visualStyle !== prev.visualStyle) {
        schedule();
      }
    });
    const onVisibility = () => schedule();
    document.addEventListener("visibilitychange", onVisibility);

    if (usePlayerStore.getState().playing && !document.hidden) {
      schedule();
    }

    return () => {
      disposed = true;
      remeasureRef.current = null;
      rafTask.dispose();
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
