import { beforeEach, describe, expect, it } from "vitest";
import {
  SPECTRUM_BAND_COUNT,
  getSpectrumView,
  ingestSpectrumFrame,
  resetSpectrumBus,
  setDemoSpectrumParams,
  spectrumBusDebug,
  stepSpectrum,
  subscribeSpectrum,
  synthesizeDemoSpectrum,
} from "./spectrumBus";
import {
  WAVE_FLOW_PARAMS,
  applySpectrumGain,
  computeMonotoneTangents,
  createWaveFlowState,
  lerpRgb,
  poolBandSlice,
  poolPeakBandSlice,
  sampleMonotoneCubic,
  stepWaveFlow,
} from "./spectrumCanvas";
import { DEFAULT_SPECTRUM_PARAMS } from "./models";

function mean(bands: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < bands.length; i += 1) sum += bands[i];
  return sum / bands.length;
}

describe("spectrumBus · demo synthesis", () => {
  it("is deterministic, bounded 0..1, non-trivial and time-varying", () => {
    const a = new Float32Array(SPECTRUM_BAND_COUNT);
    const b = new Float32Array(SPECTRUM_BAND_COUNT);
    const c = new Float32Array(SPECTRUM_BAND_COUNT);
    const sa = synthesizeDemoSpectrum(1.234, a);
    const sb = synthesizeDemoSpectrum(1.234, b);
    synthesizeDemoSpectrum(1.234 + 0.27, c);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(sa.beat).toBeCloseTo(sb.beat, 10);
    expect(mean(a)).toBeGreaterThan(0.08);
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
      expect(a[i]).toBeGreaterThanOrEqual(0);
      expect(a[i]).toBeLessThanOrEqual(1);
    }
    expect(sa.beat).toBeGreaterThanOrEqual(0);
    expect(sa.beat).toBeLessThanOrEqual(1);
    let diff = 0;
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) diff += Math.abs(a[i] - c[i]);
    expect(diff).toBeGreaterThan(0.5);
  });
});

describe("spectrumBus · stepping & live frames", () => {
  beforeEach(() => {
    resetSpectrumBus();
  });

  it("demo mode drives non-zero bands while playing and advances time", () => {
    const start = spectrumBusDebug().demoTimeSec;
    stepSpectrum(1000, true);
    for (let t = 1016; t <= 1400; t += 16) stepSpectrum(t, true);
    const view = getSpectrumView();
    expect(view.playing).toBe(true);
    expect(view.settled).toBe(false);
    expect(view.live).toBe(false);
    expect(mean(view.bands)).toBeGreaterThan(0.05);
    expect(view.beat).toBeGreaterThan(0);
    expect(spectrumBusDebug().demoTimeSec).toBeGreaterThan(start + 0.3);
  });

  it("prefers live frames over demo, then falls back after ~420 ms without frames", () => {
    const bands = new Array(SPECTRUM_BAND_COUNT).fill(255);
    ingestSpectrumFrame(
      { bands, beat: 1, bass: 0.9, mid: 0.8, source: "process", active: true },
      2000
    );
    stepSpectrum(2000, true);
    for (let t = 2016; t <= 2200; t += 16) stepSpectrum(t, true);
    let view = getSpectrumView();
    expect(view.live).toBe(true);
    expect(view.bands[10]).toBeGreaterThan(0.95);
    expect(view.beat).toBeGreaterThan(0.85);
    expect(view.bass).toBeGreaterThan(0.7);
    expect(spectrumBusDebug().liveSource).toBe("process");
    expect(spectrumBusDebug().ingestedFrames).toBe(1);

    // No more live frames → after the timeout the demo synthesis takes over.
    for (let t = 2216; t <= 2800; t += 16) stepSpectrum(t, true);
    view = getSpectrumView();
    expect(view.live).toBe(false);
    expect(view.playing).toBe(true);
    expect(mean(view.bands)).toBeGreaterThan(0.02);
  });

  it("accepts loopback frames as live and treats fallback frames as demo-only", () => {
    const bands = new Array(SPECTRUM_BAND_COUNT).fill(128);
    ingestSpectrumFrame({ bands, beat: 0.4, bass: 0.5, mid: 0.5, source: "loopback", active: true }, 500);
    stepSpectrum(500, true);
    expect(getSpectrumView().live).toBe(true);
    expect(spectrumBusDebug().liveSource).toBe("loopback");

    resetSpectrumBus();
    ingestSpectrumFrame(
      { bands: new Array(SPECTRUM_BAND_COUNT).fill(0), beat: 0, bass: 0, mid: 0, source: "fallback", active: true },
      900
    );
    stepSpectrum(900, true);
    for (let t = 916; t <= 1300; t += 16) stepSpectrum(t, true);
    const view = getSpectrumView();
    expect(view.live).toBe(false);
    expect(mean(view.bands)).toBeGreaterThan(0.02);
  });

  it("rest / inactive frames stop live ingestion", () => {
    const bands = new Array(SPECTRUM_BAND_COUNT).fill(200);
    ingestSpectrumFrame({ bands, beat: 0.9, bass: 0.5, mid: 0.5, source: "process", active: true }, 100);
    stepSpectrum(100, true);
    expect(getSpectrumView().live).toBe(true);
    ingestSpectrumFrame({ bands: new Array(SPECTRUM_BAND_COUNT).fill(0), beat: 0, bass: 0, mid: 0, source: "process", active: false }, 120);
    stepSpectrum(136, true);
    expect(getSpectrumView().live).toBe(false);
  });

  it("deduplicates repeated same-frame stepSpectrum calls across multiple visualizers", () => {
    const bands = new Array(SPECTRUM_BAND_COUNT).fill(255);
    ingestSpectrumFrame(
      { bands, beat: 1, bass: 0.9, mid: 0.8, source: "process", active: true },
      1000
    );
    const first = stepSpectrum(1000, true);
    const snapBand = first.bands[0];
    const snapBeat = first.beat;
    const snapSteps = spectrumBusDebug().stepCount;

    // Simulate 3 other rAF callbacks in the same animation frame (identical or sub-0.5ms timestamps).
    stepSpectrum(1000, true);
    stepSpectrum(1000, true);
    stepSpectrum(1000.2, true);
    const afterSameFrame = getSpectrumView();
    expect(spectrumBusDebug().stepCount).toBe(snapSteps);
    expect(afterSameFrame.bands[0]).toBe(snapBand);
    expect(afterSameFrame.beat).toBe(snapBeat);

    // Next real frame advances once.
    stepSpectrum(1016.67, true);
    expect(spectrumBusDebug().stepCount).toBe(snapSteps + 1);
    expect(getSpectrumView().bands[0]).toBeGreaterThan(snapBand);
  });

  it("uses dt-normalized light interpolation (60Hz vs 120Hz invariance) and direct wire peak pass-through", () => {
    // Run 1: one 16ms release frame after settling at 1.0.
    const full = new Array(SPECTRUM_BAND_COUNT).fill(255);
    const zero = new Array(SPECTRUM_BAND_COUNT).fill(0);
    const wirePeaks = new Array(SPECTRUM_BAND_COUNT).fill(204); // 0.8
    ingestSpectrumFrame({ bands: full, beat: 1, bass: 1, mid: 1, source: "process", active: true }, 1000);
    for (let t = 1000; t <= 1160; t += 16) stepSpectrum(t, true);
    const start60 = getSpectrumView().bands[0];
    expect(start60).toBeGreaterThan(0.99);

    ingestSpectrumFrame(
      { bands: zero, peaks: wirePeaks, beat: 0, bass: 0, mid: 0, source: "process", active: true },
      1176
    );
    stepSpectrum(1176, true);
    const after16msSingle = getSpectrumView().bands[0];
    // Wire peaks pass through directly without secondary heavy smoothing.
    expect(getSpectrumView().peaks[0]).toBeCloseTo(204 / 255, 4);
    // Light release (tau ~ 10ms) drops sharply within a single 16ms frame (< 0.25).
    expect(after16msSingle).toBeLessThan(0.25);

    // Run 2: two 8ms frames covering the same 16ms elapsed interval.
    resetSpectrumBus();
    ingestSpectrumFrame({ bands: full, beat: 1, bass: 1, mid: 1, source: "process", active: true }, 1000);
    for (let t = 1000; t <= 1160; t += 16) stepSpectrum(t, true);
    ingestSpectrumFrame(
      { bands: zero, peaks: wirePeaks, beat: 0, bass: 0, mid: 0, source: "process", active: true },
      1168
    );
    stepSpectrum(1168, true);
    stepSpectrum(1176, true);
    const afterTwo8ms = getSpectrumView().bands[0];
    expect(afterTwo8ms).toBeCloseTo(after16msSingle, 4);
  });

  it("supports native 64 bands and safely resamples legacy 48-band wire frames", () => {
    expect(SPECTRUM_BAND_COUNT).toBe(64);

    // Native 64-band ramp
    const bands64 = Array.from({ length: 64 }, (_, i) => Math.round((i / 63) * 255));
    ingestSpectrumFrame(
      { bands: bands64, beat: 0.5, bass: 0.5, mid: 0.5, source: "process", active: true },
      1000
    );
    for (let t = 1000; t <= 1160; t += 16) stepSpectrum(t, true);
    const v64 = getSpectrumView();
    expect(v64.bands.length).toBe(64);
    expect(v64.bands[0]).toBeCloseTo(0, 2);
    expect(v64.bands[63]).toBeGreaterThan(0.99);

    // Legacy 48-band wire frame + peaks resamples cleanly to 64 bands without crashing
    resetSpectrumBus();
    const bands48 = Array.from({ length: 48 }, (_, i) => Math.round((i / 47) * 255));
    const peaks48 = Array.from({ length: 48 }, () => 230);
    ingestSpectrumFrame(
      { bands: bands48, peaks: peaks48, beat: 0.6, bass: 0.5, mid: 0.5, source: "process", active: true },
      2000
    );
    for (let t = 2000; t <= 2160; t += 16) stepSpectrum(t, true);
    const v48 = getSpectrumView();
    expect(v48.live).toBe(true);
    expect(v48.bands.length).toBe(64);
    expect(v48.bands[0]).toBeCloseTo(0, 2);
    expect(v48.bands[31]).toBeGreaterThan(0.45);
    expect(v48.bands[31]).toBeLessThan(0.55);
    expect(v48.bands[63]).toBeGreaterThan(0.99);
    expect(v48.peaks[10]).toBeCloseTo(230 / 255, 3);
    expect(v48.peaks[63]).toBeGreaterThanOrEqual(v48.bands[63]);
  });

  it("decays to settled zero within ~220 ms after pause", () => {
    stepSpectrum(1000, true);
    for (let t = 1016; t <= 1600; t += 16) stepSpectrum(t, true);
    expect(mean(getSpectrumView().bands)).toBeGreaterThan(0.05);
    let t = 1600;
    let elapsed = 0;
    for (let i = 0; i < 20; i += 1) {
      t += 16;
      elapsed += 16;
      stepSpectrum(t, false);
      if (getSpectrumView().settled) break;
    }
    const view = getSpectrumView();
    expect(view.settled).toBe(true);
    expect(view.playing).toBe(false);
    expect(view.beat).toBe(0);
    expect(view.bass).toBe(0);
    expect(view.mid).toBe(0);
    expect(view.energy).toBe(0);
    expect(mean(view.bands)).toBe(0);
    expect(elapsed).toBeLessThanOrEqual(260);
  });
});

describe("spectrumBus · listeners & reset", () => {
  beforeEach(() => {
    resetSpectrumBus();
  });

  it("notifies subscribers on ingest and supports unsubscribe", () => {
    let calls = 0;
    const off = subscribeSpectrum(() => {
      calls += 1;
    });
    expect(spectrumBusDebug().listenerCount).toBe(1);
    ingestSpectrumFrame(null);
    expect(calls).toBe(0);
    ingestSpectrumFrame({
      bands: new Array(SPECTRUM_BAND_COUNT).fill(10),
      beat: 0.1,
      bass: 0.1,
      mid: 0.1,
      source: "process",
      active: true,
    });
    expect(calls).toBe(1);
    off();
    expect(spectrumBusDebug().listenerCount).toBe(0);
    ingestSpectrumFrame({
      bands: new Array(SPECTRUM_BAND_COUNT).fill(20),
      beat: 0.2,
      bass: 0.2,
      mid: 0.2,
      source: "process",
      active: true,
    });
    expect(calls).toBe(1);
  });

  it("resetSpectrumBus clears state and listeners", () => {
    subscribeSpectrum(() => {});
    ingestSpectrumFrame({
      bands: new Array(SPECTRUM_BAND_COUNT).fill(120),
      beat: 0.5,
      bass: 0.5,
      mid: 0.5,
      source: "process",
      active: true,
    });
    stepSpectrum(300, true);
    resetSpectrumBus();
    const dbg = spectrumBusDebug();
    expect(dbg.listenerCount).toBe(0);
    expect(dbg.ingestedFrames).toBe(0);
    expect(dbg.liveSource).toBe("none");
    expect(dbg.lastStepMs).toBe(0);
    expect(getSpectrumView().settled).toBe(true);
    expect(mean(getSpectrumView().bands)).toBe(0);
    expect(mean(getSpectrumView().peaks)).toBe(0);
    expect(getSpectrumView().kickFast).toBe(0);
    expect(getSpectrumView().kickBody).toBe(0);
  });

  it("parses optional wire peaks, kick_fast, kick_body when provided", () => {
    const bands = new Array(SPECTRUM_BAND_COUNT).fill(100);
    const peaks = new Array(SPECTRUM_BAND_COUNT).fill(220);
    ingestSpectrumFrame(
      {
        bands,
        peaks,
        beat: 0.3,
        bass: 0.4,
        mid: 0.5,
        kick_fast: 0.92,
        kick_body: 0.74,
        source: "process",
        active: true,
      },
      1000
    );
    for (let t = 1000; t <= 1160; t += 16) stepSpectrum(t, true);
    const view = getSpectrumView();
    expect(view.peaks[4]).toBeGreaterThan(0.8);
    expect(view.peaks[4]).toBeGreaterThan(view.bands[4] + 0.3);
    expect(view.kickFast).toBeGreaterThan(0.85);
    expect(view.kickBody).toBeGreaterThan(0.65);
  });

  it("derives peaks with 140ms hold + gravity fall when wire peaks are omitted", () => {
    const high = new Array(SPECTRUM_BAND_COUNT).fill(230);
    const low = new Array(SPECTRUM_BAND_COUNT).fill(20);
    ingestSpectrumFrame(
      { bands: high, beat: 0.8, bass: 0.8, mid: 0.5, source: "process", active: true },
      1000
    );
    for (let t = 1000; t <= 1080; t += 16) stepSpectrum(t, true);
    const peakAtTop = getSpectrumView().peaks[0];
    expect(peakAtTop).toBeGreaterThan(0.8);

    // Drop bands sharply; during the first ~140ms hang, peak stays near top.
    ingestSpectrumFrame(
      { bands: low, beat: 0.05, bass: 0.1, mid: 0.1, source: "process", active: true },
      1096
    );
    for (let t = 1096; t <= 1192; t += 16) stepSpectrum(t, true);
    const duringHold = getSpectrumView();
    expect(duringHold.peaks[0]).toBeCloseTo(peakAtTop, 2);
    expect(duringHold.peaks[0] - duringHold.bands[0]).toBeGreaterThan(0.3);

    // After hold expires (>140ms), gravity drops the peak smoothly toward the band.
    for (let t = 1208; t <= 1520; t += 16) {
      ingestSpectrumFrame(
        { bands: low, beat: 0.05, bass: 0.1, mid: 0.1, source: "process", active: true },
        t
      );
      stepSpectrum(t, true);
    }
    expect(getSpectrumView().peaks[0]).toBeLessThan(peakAtTop - 0.15);
  });
});

describe("spectrumCanvas · DSP helpers", () => {
  it("applySpectrumGain is linear <= 0.90 and soft-shoulders asymptotically below 0.985", () => {
    expect(applySpectrumGain(0.5, 1.0)).toBeCloseTo(0.5, 6);
    expect(applySpectrumGain(0.9, 1.0)).toBeCloseTo(0.9, 6);
    const g1 = applySpectrumGain(0.95, 1.0);
    const g2 = applySpectrumGain(0.95, 1.5);
    const g3 = applySpectrumGain(1.0, 1.8);
    expect(g1).toBeGreaterThan(0.9);
    expect(g2).toBeGreaterThan(g1);
    expect(g3).toBeGreaterThan(g2);
    expect(g3).toBeLessThan(0.985);
  });

  it("poolBandSlice preserves narrow peaks and valleys (0.56*max + 0.44*avg)", () => {
    const src = new Float32Array(SPECTRUM_BAND_COUNT);
    src[0] = 0.95;
    src[1] = 0.6;
    src[2] = 0.6;
    src[3] = 0.6;
    const pooled = poolBandSlice(src, 0, 16); // pools bands 0..4 (64 / 16)
    // 0.56 * 0.95 + 0.44 * ((0.95 + 0.6 + 0.6 + 0.6) / 4) = 0.532 + 0.3025 = 0.8345
    expect(pooled).toBeGreaterThan(0.8);
    expect(pooled).toBeLessThan(0.87);
  });

  it("poolPeakBandSlice preserves sharp lone peaks while keeping quiet valleys flat", () => {
    const src = new Float32Array(SPECTRUM_BAND_COUNT);
    // Sharp lone peak in slice 0 (bands 0..1 when outLen=32)
    src[0] = 0.92;
    src[1] = 0.02;
    // Quiet valley in slice 1 (bands 2..3)
    src[2] = 0.01;
    src[3] = 0.0;
    const peakSlice = poolPeakBandSlice(src, 0, 32);
    const valleySlice = poolPeakBandSlice(src, 1, 32);
    const legacyPeak = poolBandSlice(src, 0, 32);
    expect(peakSlice).toBeGreaterThan(legacyPeak + 0.12);
    expect(peakSlice).toBeGreaterThan(0.84);
    expect(valleySlice).toBeLessThan(0.012);
  });

  it("demo mode honors optional setDemoSpectrumParams without breaking bounds", () => {
    resetSpectrumBus();
    setDemoSpectrumParams({
      ...DEFAULT_SPECTRUM_PARAMS,
      spectrum_algorithm: "power",
      spectrum_gamma: 2.4,
      spectrum_floor: 0.15,
      spectrum_smooth3tap: true,
    });
    stepSpectrum(1000, true);
    for (let t = 1016; t <= 1300; t += 16) stepSpectrum(t, true);
    const v = getSpectrumView();
    expect(v.live).toBe(false);
    for (let i = 0; i < SPECTRUM_BAND_COUNT; i += 1) {
      expect(v.bands[i]).toBeGreaterThanOrEqual(0);
      expect(v.bands[i]).toBeLessThanOrEqual(1);
    }
    resetSpectrumBus();
  });

  it("monotone cubic resampling preserves peaks/valleys without overshoot", () => {
    const src = new Float32Array(SPECTRUM_BAND_COUNT);
    src[0] = 0.2;
    src[1] = 0.95;
    src[2] = 0.1;
    src[3] = 0.1;
    src[4] = 0.8;
    const tangents = computeMonotoneTangents(src, new Float32Array(SPECTRUM_BAND_COUNT));
    // Exact nodal fidelity
    expect(sampleMonotoneCubic(src, tangents, 0)).toBeCloseTo(0.2, 6);
    expect(sampleMonotoneCubic(src, tangents, 1)).toBeCloseTo(0.95, 6);
    expect(sampleMonotoneCubic(src, tangents, 2)).toBeCloseTo(0.1, 6);
    // Strict monotonicity (no overshoot above 0.95 or undershoot below 0.1)
    for (let x = 0; x <= 4; x += 0.1) {
      const y = sampleMonotoneCubic(src, tangents, x);
      expect(y).toBeGreaterThanOrEqual(0.1 - 1e-6);
      expect(y).toBeLessThanOrEqual(0.95 + 1e-6);
    }
    // Flat valley between 2 and 3 stays strictly flat at 0.1
    expect(sampleMonotoneCubic(src, tangents, 2.5)).toBeCloseTo(0.1, 6);
  });

  it("lerpRgb interpolates and clamps endpoints", () => {
    expect(lerpRgb([0, 100, 200], [100, 200, 0], 0.5)).toEqual([50, 150, 100]);
    expect(lerpRgb([10, 20, 30], [40, 50, 60], -1)).toEqual([10, 20, 30]);
    expect(lerpRgb([10, 20, 30], [40, 50, 60], 2)).toEqual([40, 50, 60]);
  });

  it("stepWaveFlow advances phase monotonically with kick rising-edge impulse, refractory, re-arm & smooth decay", () => {
    const state = createWaveFlowState();
    const p0 = state.phase;

    // 1) Calm base flow when kick stays below threshold
    const s1 = stepWaveFlow(state, 50, 100, 0.15, true, true, 1);
    expect(s1.triggered).toBe(false);
    expect(state.speedBoost).toBe(0);
    expect(s1.phase).toBeCloseTo(p0 + 0.05 * WAVE_FLOW_PARAMS.baseSpeedRadPerSec, 6);

    // 2) Rising edge >= 0.42 fires once and boosts speed by kickImpulse (0.72)
    const s2 = stepWaveFlow(state, 16, 116, 0.55, true, true, 1);
    expect(s2.triggered).toBe(true);
    expect(state.kickArmed).toBe(false);
    expect(state.speedBoost).toBeGreaterThan(0.68);
    expect(state.speedBoost).toBeLessThanOrEqual(WAVE_FLOW_PARAMS.maxSpeedBoost);
    expect(s2.phase).toBeGreaterThan(s1.phase);

    // 3) Staying above re-arm threshold (even >= 0.42) must NOT re-trigger
    const s3 = stepWaveFlow(state, 16, 500, 0.65, true, true, 1);
    expect(s3.triggered).toBe(false);

    // 4) Drop < 0.28 re-arms, then immediate spike within < 300ms refractory stays blocked
    const s4 = stepWaveFlow(state, 16, 200, 0.1, true, true, 1);
    expect(state.kickArmed).toBe(true);
    expect(s4.triggered).toBe(false);
    const sBlocked = stepWaveFlow(state, 16, 300, 0.6, true, true, 1);
    expect(sBlocked.triggered).toBe(false);

    // 5) Once past >= 300ms refractory (116 + 300 = 416ms), rising edge triggers and clamps <= 1.1
    const s5 = stepWaveFlow(state, 16, 450, 0.6, true, true, 1);
    expect(s5.triggered).toBe(true);
    expect(state.speedBoost).toBeLessThanOrEqual(WAVE_FLOW_PARAMS.maxSpeedBoost);

    // 6) Exponential decay (tau = 0.50s) brings speedBoost back near base speed, amp stays calm
    let prevPhase = s5.phase;
    let maxAmpJump = 0;
    let prevAmp = s5.amp;
    for (let t = 500; t <= 2500; t += 50) {
      const next = stepWaveFlow(state, 50, t, 0.05, true, true, 1);
      expect(next.phase).toBeGreaterThan(prevPhase);
      maxAmpJump = Math.max(maxAmpJump, Math.abs(next.amp - prevAmp));
      prevPhase = next.phase;
      prevAmp = next.amp;
    }
    expect(state.speedBoost).toBeLessThan(0.05);
    expect(maxAmpJump).toBeLessThan(0.05);

    // 7) Pause with fade = 0 collapses amplitude cleanly to 0
    const sPaused = stepWaveFlow(state, 16, 2600, 0, false, true, 0);
    expect(sPaused.amp).toBe(0);
  });
});