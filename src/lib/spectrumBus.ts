/**
 * Phase 25 — Audio spectrum bus.
 *
 * Single source of truth shared by the album cover ring, player-bar spectrum,
 * play-button beat ripple and wave ribbons. Pure TypeScript (no DOM / Tauri
 * imports at module scope) so unit tests can exercise it in Node.
 *
 * - Live frames from Rust (`furina://audio-spectrum`) are converted to 0..1 bands.
 * - When playing but no live WASAPI frames have arrived for ~420 ms (exclusive
 *   mode / browser preview / headless visual checks), a deterministic, musical,
 *   beat-aware demo spectrum is synthesized purely as a function of time.
 * - When paused / hidden, all energy decays smoothly to zero within ~220 ms and
 *   `settled` becomes true so every canvas can clear itself and stop its rAF loop.
 */

import type { SpectrumParams } from "./models";

export const SPECTRUM_BAND_COUNT = 64;

export type SpectrumSource = "process" | "loopback" | "fallback" | "none";

export interface SpectrumWireFrame {
  bands: number[];
  /** Optional 0..255 per-band peak-hold caps from DSP backend. */
  peaks?: number[];
  beat: number;
  bass: number;
  mid: number;
  /** Optional fast kick transient 0..1 from DSP backend. */
  kick_fast?: number;
  /** Optional kick body envelope 0..1 from DSP backend. */
  kick_body?: number;
  source: string;
  active: boolean;
  ts_ms?: number;
}

export interface SpectrumView {
  /** Smoothed 0..1 band amplitudes (shared buffer, treat as read-only). */
  bands: Float32Array;
  /** Smoothed/held 0..1 peak-cap amplitudes (shared buffer, treat as read-only). */
  peaks: Float32Array;
  /** Beat pulse envelope 0..1. */
  beat: number;
  bass: number;
  mid: number;
  /** Fast kick transient 0..1 (for chrome/bloom/pulse, never multiplies bars). */
  kickFast: number;
  /** Kick body envelope 0..1. */
  kickBody: number;
  /** Mean band energy 0..1. */
  energy: number;
  /** True while real WASAPI frames are driving the spectrum. */
  live: boolean;
  /** True while playback is active. */
  playing: boolean;
  /** True once paused energy has fully decayed to rest. */
  settled: boolean;
}

const DEMO_BPM = 116;
const DEMO_BEAT_PERIOD = 60 / DEMO_BPM; // ~0.517 s
const LIVE_TIMEOUT_MS = 420;
const FRAME_DEDUP_EPS_MS = 0.5;
const LIVE_BAND_ATTACK_TAU_MS = 8;
const LIVE_BAND_RELEASE_TAU_MS = 10;
const LIVE_KICK_ATTACK_TAU_MS = 6;
const LIVE_KICK_RELEASE_TAU_MS = 10;
const LIVE_AUX_TAU_MS = 9;
const PEAK_HOLD_SEC = 0.14;
const PEAK_GRAVITY = 7.0;
const PEAK_VMAX = 3.5;

const targetBands = new Float32Array(SPECTRUM_BAND_COUNT);
const currentBands = new Float32Array(SPECTRUM_BAND_COUNT);
const demoBands = new Float32Array(SPECTRUM_BAND_COUNT);
const demoSmoothBuf = new Float32Array(SPECTRUM_BAND_COUNT);
const targetPeaks = new Float32Array(SPECTRUM_BAND_COUNT);
const currentPeaks = new Float32Array(SPECTRUM_BAND_COUNT);
const peakHoldSec = new Float32Array(SPECTRUM_BAND_COUNT);
const peakVel = new Float32Array(SPECTRUM_BAND_COUNT);

let demoParams: SpectrumParams | null = null;

/** Configure optional DSP shaping for demo-mode synthetic spectrum (never affects live WASAPI frames). */
export function setDemoSpectrumParams(params: SpectrumParams | null): void {
  demoParams = params ? { ...params } : null;
}

let targetBeat = 0;
let targetBass = 0;
let targetMid = 0;
let targetKickFast = 0;
let targetKickBody = 0;
let hasWirePeaks = false;
let hasWireKickFast = false;
let hasWireKickBody = false;

let liveAtMs = -1e12;
let liveSource: SpectrumSource = "none";
let demoTimeSec = 0.36;
let hasStepped = false;
let lastStepMs = 0;
let lastStepPlaying = false;
let stepCount = 0;
let lastLiveFrameAtMs = -1e12;
let ingestedFrames = 0;

const listeners = new Set<() => void>();

const view: SpectrumView = {
  bands: currentBands,
  peaks: currentPeaks,
  beat: 0,
  bass: 0,
  mid: 0,
  kickFast: 0,
  kickBody: 0,
  energy: 0,
  live: false,
  playing: false,
  settled: true,
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function expAlphaMs(dtMs: number, tauMs: number): number {
  if (dtMs <= 0) return 0;
  if (tauMs <= 0.01) return 1;
  return 1 - Math.exp(-dtMs / tauMs);
}

/**
 * Copy a 0..255 wire array into a 0..1 destination Float32Array.
 * Supports 64-band native frames directly and safely resamples legacy 48-band
 * (or any other length) frames without out-of-bounds reads.
 */
function resampleWireArray(src: number[], dst: Float32Array): void {
  const srcLen = src.length;
  const dstLen = dst.length;
  if (srcLen <= 0) {
    dst.fill(0);
    return;
  }
  if (srcLen === dstLen) {
    for (let i = 0; i < dstLen; i += 1) {
      const raw = Number(src[i] ?? 0);
      dst[i] = clamp01(Number.isFinite(raw) ? raw / 255 : 0);
    }
    return;
  }
  if (srcLen === 1) {
    const raw = Number(src[0] ?? 0);
    dst.fill(clamp01(Number.isFinite(raw) ? raw / 255 : 0));
    return;
  }
  const scale = (srcLen - 1) / (dstLen - 1);
  for (let i = 0; i < dstLen; i += 1) {
    const pos = i * scale;
    const i0 = Math.floor(pos);
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const f = pos - i0;
    const r0 = Number(src[i0] ?? 0);
    const r1 = Number(src[i1] ?? 0);
    const v0 = clamp01(Number.isFinite(r0) ? r0 / 255 : 0);
    const v1 = clamp01(Number.isFinite(r1) ? r1 / 255 : 0);
    dst[i] = v0 + (v1 - v0) * f;
  }
}

export function spectrumNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function isLiveSource(source: string): boolean {
  return source === "process" || source === "loopback";
}

function normalizeSource(raw: unknown): SpectrumSource {
  if (raw === "process" || raw === "loopback" || raw === "fallback" || raw === "none") {
    return raw;
  }
  return "none";
}

function notify(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // A faulty listener must never break the spectrum bus.
    }
  });
}

/** Subscribe to transport-level updates (frame ingestion, rest, reset). Returns unsubscribe. */
export function subscribeSpectrum(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Ingest one wire payload from Rust. Zero bands during pause make the frontend
 * decay smoothly even if it misses the rest frame while hidden.
 */
export function ingestSpectrumFrame(
  frame: Partial<SpectrumWireFrame> | null | undefined,
  nowMs: number = spectrumNowMs()
): void {
  if (!frame || !Array.isArray(frame.bands)) return;
  ingestedFrames += 1;
  const source = normalizeSource(frame.source);
  const active = Boolean(frame.active);
  if (active && isLiveSource(source)) {
    resampleWireArray(frame.bands, targetBands);
    if (Array.isArray(frame.peaks) && frame.peaks.length > 0) {
      hasWirePeaks = true;
      resampleWireArray(frame.peaks, targetPeaks);
      for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
        if (targetPeaks[i] < targetBands[i]) targetPeaks[i] = targetBands[i];
      }
    } else {
      hasWirePeaks = false;
    }
    targetBeat = clamp01(Number(frame.beat ?? 0));
    targetBass = clamp01(Number(frame.bass ?? 0));
    targetMid = clamp01(Number(frame.mid ?? 0));
    if (typeof frame.kick_fast === "number" && Number.isFinite(frame.kick_fast)) {
      hasWireKickFast = true;
      targetKickFast = clamp01(frame.kick_fast);
    } else {
      hasWireKickFast = false;
      targetKickFast = targetBeat;
    }
    if (typeof frame.kick_body === "number" && Number.isFinite(frame.kick_body)) {
      hasWireKickBody = true;
      targetKickBody = clamp01(frame.kick_body);
    } else {
      hasWireKickBody = false;
      targetKickBody = clamp01(targetBass * 0.72 + targetBeat * 0.28);
    }
    liveAtMs = nowMs;
    lastLiveFrameAtMs = nowMs;
    liveSource = source;
  } else if (active && source === "fallback") {
    // Rust has no audio capture backend: keep demo synthesis in charge.
    liveAtMs = -1e12;
    liveSource = "fallback";
    hasWirePeaks = false;
    hasWireKickFast = false;
    hasWireKickBody = false;
  } else {
    // Rest frame (paused / disabled): decay targets to zero.
    zeroTargets();
    liveAtMs = -1e12;
    liveSource = source === "none" ? "none" : source;
  }
  notify();
}

function zeroTargets(): void {
  targetBands.fill(0);
  targetPeaks.fill(0);
  targetBeat = 0;
  targetBass = 0;
  targetMid = 0;
  targetKickFast = 0;
  targetKickBody = 0;
  hasWirePeaks = false;
  hasWireKickFast = false;
  hasWireKickBody = false;
}

function stepDerivedPeaks(dtSec: number): void {
  for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
    const b = currentBands[i];
    if (b >= currentPeaks[i]) {
      currentPeaks[i] = b;
      peakHoldSec[i] = PEAK_HOLD_SEC;
      peakVel[i] = 0;
    } else if (peakHoldSec[i] > 0) {
      peakHoldSec[i] = Math.max(0, peakHoldSec[i] - dtSec);
    } else {
      peakVel[i] = Math.min(PEAK_VMAX, peakVel[i] + PEAK_GRAVITY * dtSec);
      const next = currentPeaks[i] - peakVel[i] * dtSec;
      currentPeaks[i] = next <= b ? b : next;
      if (currentPeaks[i] < 0.0015) currentPeaks[i] = 0;
    }
  }
}

/**
 * Deterministic, musical demo spectrum used only while `playing === true` and no
 * live WASAPI frames have arrived. Pure function of `timeSec`.
 */
export function synthesizeDemoSpectrum(
  timeSec: number,
  out: Float32Array = demoBands
): { beat: number; bass: number; mid: number } {
  const t = Number.isFinite(timeSec) ? timeSec : 0;
  const period = DEMO_BEAT_PERIOD;
  const beatPhase = ((t % period) + period) % period;
  const kick = Math.exp(-beatPhase * 7.2);
  const offPhase = (t + period * 0.5) % period;
  const offKick = Math.exp(-offPhase * 10.5);
  const slowSwell = 0.5 + 0.5 * Math.sin(t * 0.85 + 0.4);
  const breathe = 0.88 + 0.12 * Math.sin(t * 1.9 + 0.7);
  const n = Math.min(out.length, SPECTRUM_BAND_COUNT);
  let bassSum = 0;
  let bassCount = 0;
  let midSum = 0;
  let midCount = 0;
  for (let i = 0; i < n; i += 1) {
    const p = i / (SPECTRUM_BAND_COUNT - 1); // 0 low → 1 high
    const profile = Math.exp(-p * 1.7);
    const w1 = 0.5 + 0.5 * Math.sin(t * (3.4 + p * 8.5) + i * 0.73);
    const w2 = 0.5 + 0.5 * Math.sin(t * (10.7 - p * 3.8) + i * 1.91 + 0.6);
    const w3 = 0.5 + 0.5 * Math.sin(t * (18.5 + i * 0.21) + i * 0.37);
    const lowKick = profile * (0.46 * kick + 0.09);
    const midBody =
      Math.exp(-Math.pow((p - 0.38) / 0.24, 2)) * (0.16 + 0.30 * w1) * (0.65 + 0.35 * slowSwell);
    const midAccent = Math.exp(-Math.pow((p - 0.54) / 0.2, 2)) * 0.2 * offKick * w2;
    const highs =
      Math.pow(p, 1.35) * (0.08 + 0.22 * w2 * (0.55 + 0.45 * slowSwell)) + 0.06 * w3 * p;
    let v = (0.03 + lowKick + midBody + midAccent + highs) * breathe;
    v += 0.03 * Math.sin(t * (7 + i * 0.61) + i * 2.17) * (0.4 + 0.6 * p);
    const band = clamp01(v);
    out[i] = band;
    if (p <= 0.22) {
      bassSum += band;
      bassCount += 1;
    } else if (p <= 0.62) {
      midSum += band;
      midCount += 1;
    }
  }
  const beat = clamp01(Math.pow(kick, 1.25) * (0.8 + 0.2 * (1 - offKick * 0.5)));
  const bass = clamp01(bassCount > 0 ? bassSum / bassCount : 0);
  const mid = clamp01(midCount > 0 ? midSum / midCount : 0);
  return { beat, bass, mid };
}

/**
 * Advance the spectrum state at most once per animation frame across all
 * mounted visualizers (timestamp-deduplicated). Live frames use dt-normalized
 * ultra-light interpolation (tau ~ 8-10 ms) with direct peak pass-through so
 * backend ballistics stay crisp across 60/120/240 Hz displays.
 */
export function stepSpectrum(nowMs: number, playing: boolean): SpectrumView {
  const safeNow = Number.isFinite(nowMs) ? nowMs : spectrumNowMs();
  if (
    hasStepped &&
    playing === lastStepPlaying &&
    safeNow - lastStepMs < FRAME_DEDUP_EPS_MS
  ) {
    return view;
  }

  const rawDt = !hasStepped ? 16.67 : safeNow - lastStepMs;
  const dt = Math.min(Math.max(rawDt, 0), 100);
  hasStepped = true;
  lastStepMs = playing === lastStepPlaying ? safeNow : Math.max(lastStepMs, safeNow);
  lastStepPlaying = playing;
  stepCount += 1;
  view.playing = playing;

  if (!playing) {
    view.live = false;
    const kBand = Math.exp(-dt / 34);
    const kBeat = Math.exp(-dt / 34);
    let maxBand = 0;
    let maxPeak = 0;
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
      let v = currentBands[i] * kBand;
      if (v < 0.0015) v = 0;
      currentBands[i] = v;
      if (v > maxBand) maxBand = v;
      let p = currentPeaks[i] * kBand;
      if (p < 0.0015) p = 0;
      currentPeaks[i] = p;
      if (p > maxPeak) maxPeak = p;
      peakHoldSec[i] = 0;
      peakVel[i] = 0;
    }
    view.beat = view.beat * kBeat < 0.003 ? 0 : view.beat * kBeat;
    view.bass = view.bass * kBeat < 0.003 ? 0 : view.bass * kBeat;
    view.mid = view.mid * kBeat < 0.003 ? 0 : view.mid * kBeat;
    view.kickFast = view.kickFast * kBeat < 0.003 ? 0 : view.kickFast * kBeat;
    view.kickBody = view.kickBody * kBeat < 0.003 ? 0 : view.kickBody * kBeat;
    view.energy = maxBand;
    view.settled =
      maxBand <= 0 &&
      maxPeak <= 0 &&
      view.beat <= 0 &&
      view.bass <= 0 &&
      view.mid <= 0 &&
      view.kickFast <= 0 &&
      view.kickBody <= 0;
    zeroTargets();
    liveAtMs = -1e12;
    return view;
  }

  view.settled = false;
  const live = liveSource !== "fallback" && safeNow - liveAtMs < LIVE_TIMEOUT_MS && liveAtMs > 0;
  view.live = live;
  const dtSec = dt / 1000;

  if (live) {
    const kAttack = expAlphaMs(dt, LIVE_BAND_ATTACK_TAU_MS);
    const kRelease = expAlphaMs(dt, LIVE_BAND_RELEASE_TAU_MS);
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
      const cur = currentBands[i];
      const tgt = targetBands[i];
      const k = tgt > cur ? kAttack : kRelease;
      currentBands[i] = cur + (tgt - cur) * k;
    }
    if (hasWirePeaks) {
      for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
        currentPeaks[i] = Math.max(currentBands[i], targetPeaks[i]);
      }
    } else {
      stepDerivedPeaks(dtSec);
    }
    const kKickAttack = expAlphaMs(dt, LIVE_KICK_ATTACK_TAU_MS);
    const kKickRelease = expAlphaMs(dt, LIVE_KICK_RELEASE_TAU_MS);
    const kAux = expAlphaMs(dt, LIVE_AUX_TAU_MS);
    view.beat += (targetBeat - view.beat) * (targetBeat > view.beat ? kKickAttack : kKickRelease);
    view.bass += (targetBass - view.bass) * kAux;
    view.mid += (targetMid - view.mid) * kAux;
    const kfTgt = hasWireKickFast ? targetKickFast : view.beat;
    const kbTgt = hasWireKickBody ? targetKickBody : clamp01(view.bass * 0.72 + view.beat * 0.28);
    view.kickFast += (kfTgt - view.kickFast) * (kfTgt > view.kickFast ? kKickAttack : kKickRelease);
    view.kickBody += (kbTgt - view.kickBody) * (kbTgt > view.kickBody ? kAttack : kRelease);
  } else {
    demoTimeSec += dtSec;
    const synth = synthesizeDemoSpectrum(demoTimeSec, demoBands);
    if (demoParams) {
      const pCfg = demoParams;
      const gainScale = pCfg.spectrum_gain / 1.25;
      const bassDeltaDb = pCfg.spectrum_bass_boost - 7.0;
      const denom = Math.max(0.1, 1 - pCfg.spectrum_floor);
      for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
        const normPos = i / (SPECTRUM_BAND_COUNT - 1);
        const bassWeight = Math.exp(-Math.pow(normPos / 0.22, 2));
        const bassMul = Math.pow(10, (bassDeltaDb * bassWeight) / 20);
        const tiltMul = Math.pow(10, (pCfg.spectrum_tilt * (normPos - 0.35) * 2.2) / 20);
        let v = clamp01(demoBands[i] * gainScale * bassMul * tiltMul);
        v = clamp01((v - pCfg.spectrum_floor) / denom);
        if (pCfg.spectrum_algorithm === "power") {
          v = Math.pow(v, pCfg.spectrum_gamma);
        } else if (pCfg.spectrum_algorithm === "punch") {
          const punchBoost = 0.72 + 0.56 * synth.beat;
          v = clamp01(Math.pow(v, Math.max(0.6, pCfg.spectrum_gamma * 0.85)) * punchBoost);
        }
        demoBands[i] = clamp01(v);
      }
      if (pCfg.spectrum_smooth3tap) {
        for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
          const prev = i > 0 ? demoBands[i - 1] : demoBands[i];
          const next = i < SPECTRUM_BAND_COUNT - 1 ? demoBands[i + 1] : demoBands[i];
          demoSmoothBuf[i] = clamp01(prev * 0.25 + demoBands[i] * 0.5 + next * 0.25);
        }
        demoBands.set(demoSmoothBuf);
      }
    }
    const releaseTau = demoParams ? demoParams.spectrum_release_ms : 85;
    const attack = 1 - Math.exp(-dt / 26);
    const release = 1 - Math.exp(-dt / Math.max(15, releaseTau));
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
      const cur = currentBands[i];
      const tgt = demoBands[i];
      const k = tgt > cur ? attack : release;
      const next = cur + (tgt - cur) * k;
      currentBands[i] = next < 0.0015 ? 0 : next;
    }
    stepDerivedPeaks(dtSec);
    const beatK = 1 - Math.exp(-dt / 22);
    view.beat += (synth.beat - view.beat) * beatK;
    view.bass += (synth.bass - view.bass) * attack;
    view.mid += (synth.mid - view.mid) * attack;
    const kfTgt = synth.beat;
    const kbTgt = clamp01(synth.bass * 0.72 + synth.beat * 0.28);
    view.kickFast += (kfTgt - view.kickFast) * (kfTgt > view.kickFast ? 0.78 : 0.34);
    view.kickBody += (kbTgt - view.kickBody) * (kbTgt > view.kickBody ? 0.5 : 0.22);
  }

  let sum = 0;
  for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) sum += currentBands[i];
  view.energy = clamp01(sum / SPECTRUM_BAND_COUNT);
  view.beat = clamp01(view.beat);
  view.bass = clamp01(view.bass);
  view.mid = clamp01(view.mid);
  view.kickFast = clamp01(view.kickFast);
  view.kickBody = clamp01(view.kickBody);
  return view;
}

export function getSpectrumView(): SpectrumView {
  return view;
}

/** Debug snapshot for unit tests / visual checks. */
export function spectrumBusDebug(): {
  live: boolean;
  liveSource: SpectrumSource;
  lastLiveFrameAtMs: number;
  demoTimeSec: number;
  lastStepMs: number;
  stepCount: number;
  ingestedFrames: number;
  listenerCount: number;
} {
  return {
    live: view.live,
    liveSource,
    lastLiveFrameAtMs,
    demoTimeSec,
    lastStepMs,
    stepCount,
    ingestedFrames,
    listenerCount: listeners.size,
  };
}

/** Reset all bus state (tests / hot reload). */
export function resetSpectrumBus(): void {
  zeroTargets();
  currentBands.fill(0);
  demoBands.fill(0);
  demoSmoothBuf.fill(0);
  demoParams = null;
  currentPeaks.fill(0);
  peakHoldSec.fill(0);
  peakVel.fill(0);
  liveAtMs = -1e12;
  lastLiveFrameAtMs = -1e12;
  liveSource = "none";
  demoTimeSec = 0.36;
  hasStepped = false;
  lastStepMs = 0;
  lastStepPlaying = false;
  stepCount = 0;
  ingestedFrames = 0;
  view.beat = 0;
  view.bass = 0;
  view.mid = 0;
  view.kickFast = 0;
  view.kickBody = 0;
  view.energy = 0;
  view.live = false;
  view.playing = false;
  view.settled = true;
  listeners.clear();
}