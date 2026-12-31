import { useEffect, useRef } from "react";
import { interpolatePositionMs } from "../lib/lyric";
import { registerRafTask } from "../lib/rafScheduler";
import { stepSpectrum, type SpectrumView } from "../lib/spectrumBus";
import {
  applySpectrumGain,
  clamp,
  createWaveFlowState,
  lerpRgb,
  poolPeakBandSlice,
  rgba,
  spatialMotionAllowed,
  stepWaveFlow,
} from "../lib/spectrumCanvas";
import {
  createCoverPaletteAnimator,
  isDarkTheme,
  resolveCoverTriplet,
  type CoverColorTriplet,
} from "../lib/coverPalette";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./PlayerBarSpectrum.module.css";

const TAU = Math.PI * 2;
const PEAK_GAP_THRESHOLD = 0.024;
const BAR_FLOOR_CUTOFF = 0.018;
const PEAK_FLOOR_CUTOFF = 0.03;
const WAVE_STEPS = 34;
const WAVE_T = Float32Array.from({ length: WAVE_STEPS + 1 }, (_, i) => i / WAVE_STEPS);
const WAVE_ENV = Float32Array.from({ length: WAVE_STEPS + 1 }, (_, i) =>
  Math.sin((Math.PI * i) / WAVE_STEPS)
);

function paletteSignature(p: CoverColorTriplet, dark: boolean): string {
  return `${dark ? 1 : 0}|${Math.round(p.a[0])},${Math.round(p.a[1])},${Math.round(p.a[2])}|${Math.round(p.b[0])},${Math.round(p.b[1])},${Math.round(p.b[2])}|${Math.round(p.c[0])},${Math.round(p.c[1])},${Math.round(p.c[2])}`;
}

function addCapsuleSubpath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const r = Math.min(w / 2, h / 2);
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/**
 * Fine vertical spectrum bars sitting directly above the progress track:
 * - 48 bars on narrow viewports, 64-76 slender rounded bars on wide desktop viewports,
 * - mirrored around the track center (bass kick full at center -> crisp mids & highs outward)
 *   using peak-biased pooling (0.86*max + 0.14*avg) with no edge-squashing envelope so lone
 *   mountain peaks stay sharp and quiet valleys sit flush on the baseline,
 * - album-extracted 3-color gradient (bright on played side, softly translucent ahead),
 * - delicate floating peak caps drawn only when peak - bar > 0.024,
 * - paused: bars decay to zero within ~220 ms, canvas clears, rAF stops completely.
 */
export function PlayerBarSpectrum() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let disposed = false;
    let w = 0;
    let h = 0;
    let dpr = 1;
    let barGradKey = "";
    let barGrad: CanvasGradient | null = null;
    let capColorKey = "";
    let capPlayedColor = "";
    let capUpcomingColor = "";
    const MAX_SLOTS = 76;
    const drawBarX = new Float32Array(MAX_SLOTS);
    const drawBarY = new Float32Array(MAX_SLOTS);
    const drawBarH = new Float32Array(MAX_SLOTS);
    const drawBarPlayed = new Uint8Array(MAX_SLOTS);
    const drawCapX = new Float32Array(MAX_SLOTS);
    const drawCapY = new Float32Array(MAX_SLOTS);
    const drawCapPlayed = new Uint8Array(MAX_SLOTS);
    const paletteAnim = createCoverPaletteAnimator();

    const measure = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(1, rect.width);
      h = Math.max(1, rect.height);
      dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const bw = Math.max(1, Math.round(w * dpr));
      const bh = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      barGradKey = "";
    };

    const clearCanvas = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    const draw = (view: SpectrumView, palette: CoverColorTriplet, dark: boolean) => {
      if (w < 4 || h < 4) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const state = usePlayerStore.getState();
      const pos = interpolatePositionMs(
        {
          playing: state.playing,
          positionMs: state.positionMs,
          hostTimestampMs: state.hostTimestampMs,
          durationMs: state.durationMs,
          playbackRate: state.playbackRate,
        },
        Date.now()
      );
      const ratio = state.durationMs > 0 ? clamp(pos / state.durationMs, 0, 1) : 0;
      const playheadX = ratio * w;

      const pKey = paletteSignature(palette, dark);
      const nextGradKey = `${pKey}|${Math.round(w)}`;
      if (!barGrad || barGradKey !== nextGradKey) {
        const g = ctx.createLinearGradient(0, 0, w, 0);
        g.addColorStop(0, rgba(palette.a, 1));
        g.addColorStop(0.52, rgba(palette.b, 1));
        g.addColorStop(1, rgba(palette.c, 1));
        barGrad = g;
        barGradKey = nextGradKey;
      }
      if (capColorKey !== pKey) {
        const capColor = dark ? lerpRgb(palette.c, [255, 255, 255], 0.25) : palette.c;
        capPlayedColor = rgba(capColor, 0.9);
        capUpcomingColor = rgba(capColor, 0.26);
        capColorKey = pKey;
      }

      const barCount =
        w < 300 ? 48 : w < 440 ? 56 : clamp(Math.round(w / 8.2 / 2) * 2, 64, 76);
      const halfBars = barCount / 2;
      const padX = 2;
      const usable = Math.max(1, w - padX * 2);
      const slot = usable / barCount;
      const barW = clamp(slot * 0.42, 1.35, 2.35);
      const capH = 1.3;
      const maxH = Math.max(4, h - 1.8);

      let bCount = 0;
      let cCount = 0;
      let hasPlayedBar = false;
      let hasUpcomingBar = false;
      let hasPlayedCap = false;
      let hasUpcomingCap = false;

      for (let i = 0; i < barCount; i += 1) {
        const distFromCenter = Math.abs(i + 0.5 - halfBars);
        const halfIdx = Math.min(halfBars - 1, Math.floor(distFromCenter));
        const bandVal = applySpectrumGain(poolPeakBandSlice(view.bands, halfIdx, halfBars), 1.0);
        const peakVal = Math.max(
          bandVal,
          applySpectrumGain(poolPeakBandSlice(view.peaks, halfIdx, halfBars, 0.94), 1.0)
        );
        if (bandVal < BAR_FLOOR_CUTOFF && peakVal < PEAK_FLOOR_CUTOFF) continue;

        const x = padX + i * slot + (slot - barW) / 2;
        const barCenter = x + barW / 2;
        const played = barCenter <= playheadX ? 1 : 0;

        if (bandVal >= BAR_FLOOR_CUTOFF && bCount < MAX_SLOTS) {
          const barH = clamp(bandVal * maxH, 0.9, maxH);
          drawBarX[bCount] = x;
          drawBarY[bCount] = h - 0.8 - barH;
          drawBarH[bCount] = barH;
          drawBarPlayed[bCount] = played;
          if (played) hasPlayedBar = true;
          else hasUpcomingBar = true;
          bCount += 1;
        }

        const gap = peakVal - bandVal;
        if (peakVal >= PEAK_FLOOR_CUTOFF && gap > PEAK_GAP_THRESHOLD && cCount < MAX_SLOTS) {
          const peakH = clamp(peakVal * maxH, 0.9, maxH);
          drawCapX[cCount] = x;
          drawCapY[cCount] = Math.max(0.4, h - 0.8 - peakH - capH * 0.5);
          drawCapPlayed[cCount] = played;
          if (played) hasPlayedCap = true;
          else hasUpcomingCap = true;
          cCount += 1;
        }
      }

      // Batched fills: at most 4 ctx.fill() calls per frame instead of ~100.
      ctx.fillStyle = barGrad;
      if (hasPlayedBar) {
        ctx.globalAlpha = 0.96;
        ctx.beginPath();
        for (let i = 0; i < bCount; i += 1) {
          if (drawBarPlayed[i] === 1) {
            addCapsuleSubpath(ctx, drawBarX[i], drawBarY[i], barW, drawBarH[i]);
          }
        }
        ctx.fill();
      }
      if (hasUpcomingBar) {
        ctx.globalAlpha = 0.26;
        ctx.beginPath();
        for (let i = 0; i < bCount; i += 1) {
          if (drawBarPlayed[i] === 0) {
            addCapsuleSubpath(ctx, drawBarX[i], drawBarY[i], barW, drawBarH[i]);
          }
        }
        ctx.fill();
      }

      ctx.globalAlpha = 1;
      if (hasPlayedCap) {
        ctx.fillStyle = capPlayedColor;
        ctx.beginPath();
        for (let i = 0; i < cCount; i += 1) {
          if (drawCapPlayed[i] === 1) {
            addCapsuleSubpath(ctx, drawCapX[i], drawCapY[i], barW, capH);
          }
        }
        ctx.fill();
      }
      if (hasUpcomingCap) {
        ctx.fillStyle = capUpcomingColor;
        ctx.beginPath();
        for (let i = 0; i < cCount; i += 1) {
          if (drawCapPlayed[i] === 0) {
            addCapsuleSubpath(ctx, drawCapX[i], drawCapY[i], barW, capH);
          }
        }
        ctx.fill();
      }
    };

    const step = (now: number) => {
      if (disposed) return false;
      const state = usePlayerStore.getState();
      const playing = state.playing && !document.hidden;
      const view = stepSpectrum(now, playing);
      const dark = isDarkTheme();
      const palette = paletteAnim.sample(
        resolveCoverTriplet(state.currentTrack.cover_url, canvas, dark),
        now
      );
      if (!playing) {
        if (view.settled) {
          clearCanvas();
          if (canvas.dataset.state !== "idle") canvas.dataset.state = "idle";
          return false;
        }
        if (canvas.dataset.state !== "settling") canvas.dataset.state = "settling";
        draw(view, palette, dark);
        return true;
      }
      if (canvas.dataset.state !== "active") canvas.dataset.state = "active";
      draw(view, palette, dark);
      return true;
    };

    const fpsForMotion = (m: string) => (m === "vivid" ? 45 : 30);
    const rafTask = registerRafTask(step, {
      maxFps: fpsForMotion(useUiStore.getState().motion),
    });
    const schedule = () => {
      if (!disposed) rafTask.wake();
    };

    measure();
    canvas.dataset.state = "idle";
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;
    if (ro) ro.observe(canvas);
    window.addEventListener("resize", measure);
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
    document.addEventListener("visibilitychange", schedule);
    if (usePlayerStore.getState().playing && !document.hidden) schedule();

    return () => {
      disposed = true;
      rafTask.dispose();
      unsubPlayer();
      unsubUi();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("resize", measure);
      ro?.disconnect();
      clearCanvas();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className={styles.spectrumCanvas}
      data-spectrum-canvas="playerbar"
      aria-hidden="true"
    />
  );
}

/**
 * Ultra-delicate translucent dual sine ribbons gliding along the left & right lower
 * edge of the PlayerBar (behind all controls, pointer-events: none):
 * - monotonic steady slow drift (`0.36 rad/s`) with a single gentle speed impulse on
 *   kickFast rising edges (`>= 0.42`, re-arm `< 0.28`, refractory `>= 300 ms`) decaying
 *   smoothly back (`tau = 0.50 s`),
 * - serene, non-jittering amplitude; smoothly collapses to zero and stops rAF on pause.
 */
export function PlayerBarWave() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let disposed = false;
    let w = 0;
    let h = 0;
    let dpr = 1;
    let fade = 0;
    let lastNow = 0;
    let ribbonGradKey = "";
    let ribbonGrads: [CanvasGradient, CanvasGradient, CanvasGradient, CanvasGradient] | null = null;
    const flow = createWaveFlowState();
    const paletteAnim = createCoverPaletteAnimator();

    const measure = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(1, rect.width);
      h = Math.max(1, rect.height);
      dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const bw = Math.max(1, Math.round(w * dpr));
      const bh = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      ribbonGradKey = "";
    };

    const clearCanvas = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    const makeRibbonGrad = (
      x0: number,
      x1: number,
      color: [number, number, number],
      alpha: number
    ) => {
      const grad = ctx.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, rgba(color, 0));
      grad.addColorStop(0.22, rgba(color, alpha));
      grad.addColorStop(0.78, rgba(color, alpha));
      grad.addColorStop(1, rgba(color, 0));
      return grad;
    };

    const ribbon = (
      x0: number,
      x1: number,
      baseY: number,
      amp: number,
      phase: number,
      grad: CanvasGradient,
      dir: 1 | -1
    ) => {
      const width = x1 - x0;
      if (width < 12) return;
      ctx.fillStyle = grad;
      ctx.beginPath();
      const k1 = TAU * 1.15 * dir;
      const k2 = TAU * 2.3 * dir;
      const p2 = phase * 0.6;
      for (let i = 0; i <= WAVE_STEPS; i += 1) {
        const t = WAVE_T[i];
        const env = WAVE_ENV[i];
        const y =
          baseY +
          Math.sin(t * k1 + phase) * amp * env +
          Math.sin(t * k2 - p2) * amp * 0.34 * env;
        const x = x0 + t * width;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = WAVE_STEPS; i >= 0; i -= 1) {
        const t = WAVE_T[i];
        const env = WAVE_ENV[i];
        const y = baseY + 2.2 + Math.sin(t * k1 + phase + 0.55) * amp * 0.7 * env;
        ctx.lineTo(x0 + t * width, y);
      }
      ctx.closePath();
      ctx.fill();
    };

    const draw = (phase: number, amp: number, nowMs: number) => {
      if (w < 40 || h < 10) return;
      const coverUrl = usePlayerStore.getState().currentTrack.cover_url;
      const dark = isDarkTheme();
      const palette = paletteAnim.sample(resolveCoverTriplet(coverUrl, canvas, dark), nowMs);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const baseY = h - 8;
      const leftStart = 10;
      const leftEnd = w * 0.27;
      const rightStart = w * 0.73;
      const rightEnd = w - 10;

      const nextKey = `${paletteSignature(palette, dark)}|${Math.round(w)}`;
      if (!ribbonGrads || ribbonGradKey !== nextKey) {
        ribbonGrads = [
          makeRibbonGrad(leftStart, leftEnd, palette.b, 0.2),
          makeRibbonGrad(leftStart + 6, leftEnd - 6, palette.a, 0.13),
          makeRibbonGrad(rightStart, rightEnd, palette.a, 0.18),
          makeRibbonGrad(rightStart + 6, rightEnd - 6, palette.c, 0.12),
        ];
        ribbonGradKey = nextKey;
      }

      ctx.globalAlpha = fade;
      ribbon(leftStart, leftEnd, baseY, amp, phase, ribbonGrads[0], 1);
      ribbon(leftStart + 6, leftEnd - 6, baseY - 2.6, amp * 0.48, phase + 1.1, ribbonGrads[1], 1);
      ribbon(rightStart, rightEnd, baseY, amp, phase + 0.9, ribbonGrads[2], -1);
      ribbon(rightStart + 6, rightEnd - 6, baseY - 2.6, amp * 0.46, phase + 1.9, ribbonGrads[3], -1);
      ctx.globalAlpha = 1;
    };

    const step = (now: number) => {
      if (disposed) return false;
      const dt = lastNow > 0 ? clamp(now - lastNow, 0, 100) : 33.33;
      lastNow = now;
      const playing = usePlayerStore.getState().playing && !document.hidden;
      const view = stepSpectrum(now, playing);
      const motion = useUiStore.getState().motion;
      const spatial = spatialMotionAllowed(motion);
      if (!playing) {
        fade = Math.max(0, fade - dt / 240);
        const sample = stepWaveFlow(flow, dt, now, 0, false, spatial, fade);
        if (view.settled && fade <= 0.008) {
          clearCanvas();
          if (canvas.dataset.state !== "idle") canvas.dataset.state = "idle";
          fade = 0;
          flow.speedBoost = 0;
          flow.kickArmed = true;
          lastNow = 0;
          return false;
        }
        if (canvas.dataset.state !== "settling") canvas.dataset.state = "settling";
        draw(sample.phase, sample.amp, now);
        return true;
      }
      fade = spatial ? Math.min(1, fade + dt / 200) : 1;
      const sample = stepWaveFlow(flow, dt, now, view.kickFast, true, spatial, fade);
      if (canvas.dataset.state !== "active") canvas.dataset.state = "active";
      draw(sample.phase, sample.amp, now);
      if (!spatial) {
        lastNow = 0;
        return false;
      }
      return true;
    };

    // Gentle 0.36 rad/s ribbons are silky smooth at 24fps while cutting CPU overhead further.
    const rafTask = registerRafTask(step, { maxFps: 24 });
    const schedule = () => {
      if (!disposed) rafTask.wake();
    };

    measure();
    canvas.dataset.state = "idle";
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;
    if (ro) ro.observe(canvas);
    window.addEventListener("resize", measure);
    const unsubPlayer = usePlayerStore.subscribe((state, prev) => {
      if (
        state.playing !== prev.playing ||
        state.currentTrack.cover_url !== prev.currentTrack.cover_url
      ) {
        schedule();
      }
    });
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (
        state.motion !== prev.motion ||
        state.theme !== prev.theme ||
        state.visualStyle !== prev.visualStyle
      ) {
        schedule();
      }
    });
    document.addEventListener("visibilitychange", schedule);
    if (usePlayerStore.getState().playing && !document.hidden) schedule();

    return () => {
      disposed = true;
      rafTask.dispose();
      unsubPlayer();
      unsubUi();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("resize", measure);
      ro?.disconnect();
      clearCanvas();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className={styles.waveCanvas}
      data-spectrum-canvas="bar-wave"
      aria-hidden="true"
    />
  );
}

/**
 * Concentric beat ripple rings around the center Play/Pause button.
 * Silent on pause / calm / prefers-reduced-motion; DOM transform + opacity only.
 */
export function BeatRipple() {
  const ring1Ref = useRef<HTMLSpanElement | null>(null);
  const ring2Ref = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const r1 = ring1Ref.current;
    const r2 = ring2Ref.current;
    if (!r1 || !r2) return;
    let disposed = false;
    let lastNow = 0;
    let pulse1 = 0;
    let pulse2 = 0;
    let prevBeat = 0;
    let hidden = true;
    let lastOp1 = 0;
    let lastOp2 = 0;
    let lastS1 = 1;
    let lastS2 = 1;

    const apply = (p1: number, p2: number, beat: number) => {
      hidden = false;
      const op1 = p1 * 0.72;
      const op2 = p2 * 0.46;
      const s1 = 1.02 + (1 - p1) * 0.4 + beat * 0.035;
      const s2 = 1.04 + (1 - p2) * 0.62 + beat * 0.05;
      if (Math.abs(op1 - lastOp1) >= 0.008) {
        lastOp1 = op1;
        r1.style.opacity = op1.toFixed(3);
      }
      if (Math.abs(s1 - lastS1) >= 0.008) {
        lastS1 = s1;
        r1.style.transform = `scale(${s1.toFixed(4)})`;
      }
      if (Math.abs(op2 - lastOp2) >= 0.008) {
        lastOp2 = op2;
        r2.style.opacity = op2.toFixed(3);
      }
      if (Math.abs(s2 - lastS2) >= 0.008) {
        lastS2 = s2;
        r2.style.transform = `scale(${s2.toFixed(4)})`;
      }
    };

    const hide = () => {
      if (hidden) return;
      hidden = true;
      lastOp1 = 0;
      lastOp2 = 0;
      lastS1 = 1;
      lastS2 = 1;
      r1.style.opacity = "0";
      r1.style.transform = "scale(1)";
      r2.style.opacity = "0";
      r2.style.transform = "scale(1)";
    };

    const step = (now: number) => {
      if (disposed) return false;
      const dt = lastNow > 0 ? clamp(now - lastNow, 0, 100) : 33.33;
      lastNow = now;
      const playing = usePlayerStore.getState().playing && !document.hidden;
      const view = stepSpectrum(now, playing);
      const motion = useUiStore.getState().motion;
      const spatial = spatialMotionAllowed(motion);
      if (!spatial) {
        pulse1 = 0;
        pulse2 = 0;
        prevBeat = 0;
        hide();
        lastNow = 0;
        return false;
      }
      if (!playing) {
        pulse1 *= Math.exp(-dt / 90);
        pulse2 *= Math.exp(-dt / 120);
        if (pulse1 < 0.01 && pulse2 < 0.01) {
          hide();
          lastNow = 0;
          return false;
        }
        apply(pulse1, pulse2, 0);
        return true;
      }
      if (view.beat > prevBeat + 0.04 && view.beat > 0.16) {
        pulse1 = 1;
        pulse2 = 1;
      }
      prevBeat = view.beat;
      pulse1 *= Math.exp(-dt / 110);
      pulse2 *= Math.exp(-dt / 185);
      if (pulse1 < 0.008 && pulse2 < 0.008 && view.beat < 0.01) {
        hide();
      } else {
        apply(pulse1, pulse2, view.beat);
      }
      return true;
    };

    const rafTask = registerRafTask(step, { maxFps: 30 });
    const schedule = () => {
      if (!disposed) rafTask.wake();
    };

    r1.style.opacity = "0";
    r2.style.opacity = "0";
    const unsubPlayer = usePlayerStore.subscribe((state, prev) => {
      if (state.playing !== prev.playing) schedule();
    });
    const unsubUi = useUiStore.subscribe((state, prev) => {
      if (state.motion !== prev.motion) schedule();
    });
    document.addEventListener("visibilitychange", schedule);
    if (usePlayerStore.getState().playing && !document.hidden) schedule();

    return () => {
      disposed = true;
      rafTask.dispose();
      unsubPlayer();
      unsubUi();
      document.removeEventListener("visibilitychange", schedule);
      hide();
    };
  }, []);

  return (
    <span className={styles.playRipple} aria-hidden="true">
      <span ref={ring1Ref} className={styles.playRippleRing} />
      <span ref={ring2Ref} className={styles.playRippleRing} data-thin="true" />
    </span>
  );
}


