import { useEffect, useRef } from "react";
import { interpolatePositionMs } from "../lib/lyric";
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

function capsulePath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const r = Math.min(w / 2, h / 2);
  ctx.beginPath();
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
    let rafId = 0;
    let w = 0;
    let h = 0;
    let dpr = 1;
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

      const bright = ctx.createLinearGradient(0, 0, w, 0);
      bright.addColorStop(0, rgba(palette.a, 1));
      bright.addColorStop(0.52, rgba(palette.b, 1));
      bright.addColorStop(1, rgba(palette.c, 1));

      const barCount =
        w < 300 ? 48 : w < 440 ? 56 : clamp(Math.round(w / 8.2 / 2) * 2, 64, 76);
      const halfBars = barCount / 2;
      const padX = 2;
      const usable = Math.max(1, w - padX * 2);
      const slot = usable / barCount;
      const barW = clamp(slot * 0.42, 1.35, 2.35);
      const capH = 1.3;
      const maxH = Math.max(4, h - 1.8);
      const capColor = dark ? lerpRgb(palette.c, [255, 255, 255], 0.25) : palette.c;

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
        const played = barCenter <= playheadX;

        if (bandVal >= BAR_FLOOR_CUTOFF) {
          // Height scales cleanly from zero so low valleys hug the baseline while
          // lone peaks stretch to full bar headroom without edge attenuation.
          const barH = clamp(bandVal * maxH, 0.9, maxH);
          const y = h - 0.8 - barH;
          ctx.fillStyle = bright;
          ctx.globalAlpha = played ? 0.96 : 0.26;
          capsulePath(ctx, x, y, barW, barH);
          ctx.fill();
        }

        // Delicate floating peak cap (drawn only when peak clearly separates from bar).
        const gap = peakVal - bandVal;
        if (peakVal >= PEAK_FLOOR_CUTOFF && gap > PEAK_GAP_THRESHOLD) {
          const peakH = clamp(peakVal * maxH, 0.9, maxH);
          const capY = Math.max(0.4, h - 0.8 - peakH - capH * 0.5);
          ctx.fillStyle = rgba(capColor, played ? 0.9 : 0.26);
          ctx.globalAlpha = 1;
          capsulePath(ctx, x, capY, barW, capH);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    };

    const loop = (now: number) => {
      rafId = 0;
      if (disposed) return;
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
          canvas.dataset.state = "idle";
          return;
        }
        canvas.dataset.state = "settling";
        draw(view, palette, dark);
        rafId = window.requestAnimationFrame(loop);
        return;
      }
      canvas.dataset.state = "active";
      canvas.dataset.beat = view.kickFast.toFixed(3);
      draw(view, palette, dark);
      rafId = window.requestAnimationFrame(loop);
    };

    const schedule = () => {
      if (disposed || rafId !== 0) return;
      rafId = window.requestAnimationFrame(loop);
    };

    measure();
    canvas.dataset.state = "idle";
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;
    if (ro) ro.observe(canvas);
    window.addEventListener("resize", measure);
    const unsubPlayer = usePlayerStore.subscribe(schedule);
    const unsubUi = useUiStore.subscribe(schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();

    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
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
    let rafId = 0;
    let w = 0;
    let h = 0;
    let dpr = 1;
    let fade = 0;
    let lastNow = 0;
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
    };

    const clearCanvas = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    const ribbon = (
      x0: number,
      x1: number,
      baseY: number,
      amp: number,
      phase: number,
      color: [number, number, number],
      alpha: number,
      dir: 1 | -1
    ) => {
      const width = x1 - x0;
      if (width < 12) return;
      const grad = ctx.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, rgba(color, 0));
      grad.addColorStop(0.22, rgba(color, alpha));
      grad.addColorStop(0.78, rgba(color, alpha));
      grad.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = grad;
      ctx.beginPath();
      const steps = 34;
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const env = Math.sin(Math.PI * t);
        const y =
          baseY +
          Math.sin(t * TAU * 1.15 * dir + phase) * amp * env +
          Math.sin(t * TAU * 2.3 * dir - phase * 0.6) * amp * 0.34 * env;
        const x = x0 + t * width;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = steps; i >= 0; i -= 1) {
        const t = i / steps;
        const env = Math.sin(Math.PI * t);
        const y =
          baseY +
          2.2 +
          Math.sin(t * TAU * 1.15 * dir + phase + 0.55) * amp * 0.7 * env;
        ctx.lineTo(x0 + t * width, y);
      }
      ctx.closePath();
      ctx.fill();
    };

    const draw = (phase: number, amp: number, nowMs: number) => {
      if (w < 40 || h < 10) return;
      const coverUrl = usePlayerStore.getState().currentTrack.cover_url;
      const palette = paletteAnim.sample(resolveCoverTriplet(coverUrl, canvas), nowMs);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const baseY = h - 8;
      const leftStart = 10;
      const leftEnd = w * 0.27;
      const rightStart = w * 0.73;
      const rightEnd = w - 10;

      ctx.globalAlpha = fade;
      // Left lower-edge ribbon — primary + trailing whisper ribbon.
      ribbon(leftStart, leftEnd, baseY, amp, phase, palette.b, 0.2, 1);
      ribbon(leftStart + 6, leftEnd - 6, baseY - 2.6, amp * 0.48, phase + 1.1, palette.a, 0.13, 1);
      // Right lower-edge ribbon — mirrored phase.
      ribbon(rightStart, rightEnd, baseY, amp, phase + 0.9, palette.a, 0.18, -1);
      ribbon(rightStart + 6, rightEnd - 6, baseY - 2.6, amp * 0.46, phase + 1.9, palette.c, 0.12, -1);
      ctx.globalAlpha = 1;
    };

    const loop = (now: number) => {
      rafId = 0;
      if (disposed) return;
      const dt = lastNow > 0 ? clamp(now - lastNow, 0, 100) : 16.67;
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
          canvas.dataset.state = "idle";
          fade = 0;
          flow.speedBoost = 0;
          flow.kickArmed = true;
          lastNow = 0;
          return;
        }
        canvas.dataset.state = "settling";
        draw(sample.phase, sample.amp, now);
        rafId = window.requestAnimationFrame(loop);
        return;
      }
      fade = spatial ? Math.min(1, fade + dt / 200) : 1;
      const sample = stepWaveFlow(flow, dt, now, view.kickFast, true, spatial, fade);
      canvas.dataset.state = "active";
      draw(sample.phase, sample.amp, now);
      if (!spatial) {
        // Calm / reduced-motion: render one static ribbon frame, no continuous rAF.
        lastNow = 0;
        return;
      }
      rafId = window.requestAnimationFrame(loop);
    };

    const schedule = () => {
      if (disposed || rafId !== 0) return;
      rafId = window.requestAnimationFrame(loop);
    };

    measure();
    canvas.dataset.state = "idle";
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;
    if (ro) ro.observe(canvas);
    window.addEventListener("resize", measure);
    const unsubPlayer = usePlayerStore.subscribe(schedule);
    const unsubUi = useUiStore.subscribe(schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();

    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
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
    let rafId = 0;
    let lastNow = 0;
    let pulse1 = 0;
    let pulse2 = 0;
    let prevBeat = 0;

    const apply = (p1: number, p2: number, beat: number) => {
      const s1 = 1.02 + (1 - p1) * 0.4 + beat * 0.035;
      const s2 = 1.04 + (1 - p2) * 0.62 + beat * 0.05;
      r1.style.opacity = (p1 * 0.72).toFixed(3);
      r1.style.transform = `scale(${s1.toFixed(4)})`;
      r2.style.opacity = (p2 * 0.46).toFixed(3);
      r2.style.transform = `scale(${s2.toFixed(4)})`;
    };

    const hide = () => {
      r1.style.opacity = "0";
      r1.style.transform = "scale(1)";
      r2.style.opacity = "0";
      r2.style.transform = "scale(1)";
      delete r1.dataset.ripple;
    };

    const loop = (now: number) => {
      rafId = 0;
      if (disposed) return;
      const dt = lastNow > 0 ? clamp(now - lastNow, 0, 100) : 16.67;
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
        return;
      }
      if (!playing) {
        pulse1 *= Math.exp(-dt / 90);
        pulse2 *= Math.exp(-dt / 120);
        if (pulse1 < 0.01 && pulse2 < 0.01) {
          hide();
          lastNow = 0;
          return;
        }
        apply(pulse1, pulse2, 0);
        rafId = window.requestAnimationFrame(loop);
        return;
      }
      if (view.beat > prevBeat + 0.04 && view.beat > 0.16) {
        pulse1 = 1;
        pulse2 = 1;
      }
      prevBeat = view.beat;
      pulse1 *= Math.exp(-dt / 110);
      pulse2 *= Math.exp(-dt / 185);
      apply(pulse1, pulse2, view.beat);
      r1.dataset.ripple = pulse1.toFixed(3);
      rafId = window.requestAnimationFrame(loop);
    };

    const schedule = () => {
      if (disposed || rafId !== 0) return;
      rafId = window.requestAnimationFrame(loop);
    };

    hide();
    const unsubPlayer = usePlayerStore.subscribe(schedule);
    const unsubUi = useUiStore.subscribe(schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();

    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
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


