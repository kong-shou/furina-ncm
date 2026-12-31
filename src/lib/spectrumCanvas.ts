/** Shared canvas helpers for Phase 25 audio spectrum visuals. */

export type Rgb = [number, number, number];

export interface SpectrumPalette {
  a: Rgb;
  b: Rgb;
  c: Rgb;
  /** Theme key the palette was read for. */
  key: string;
}

const FALLBACK_LIGHT: Omit<SpectrumPalette, "key"> = {
  a: [46, 155, 255],
  b: [62, 200, 245],
  c: [223, 186, 106],
};

const FALLBACK_DARK: Omit<SpectrumPalette, "key"> = {
  a: [92, 216, 255],
  b: [91, 155, 255],
  c: [169, 123, 255],
};

let cachedPalette: SpectrumPalette | null = null;

export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Linear interpolation between two RGB triples (`t` clamped to 0..1). */
export function lerpRgb(from: Rgb, to: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return [
    from[0] + (to[0] - from[0]) * k,
    from[1] + (to[1] - from[1]) * k,
    from[2] + (to[2] - from[2]) * k,
  ];
}

/**
 * Soft-shoulder sensitivity mapping (audio-visualizer-dsp spec):
 * linear for x <= 0.90, smooth exponential asymptote toward 0.985 above 0.90
 * so high gain never hard-clips bars into a flat 1.0 wall.
 */
export function applySpectrumGain(value: number, sens = 1.0): number {
  const x = clamp(value, 0, 1) * clamp(sens, 0.5, 1.8);
  if (x <= 0.9) return clamp(x, 0, 1);
  return 0.9 + 0.085 * (1 - Math.exp(-(x - 0.9) / 0.085));
}

/**
 * Range-pooled band downsampling (`0.56 * max + 0.44 * avg`) so narrow kick/snare
 * peaks survive when `outLen < src.length` while preserving valleys.
 */
export function poolBandSlice(
  src: ArrayLike<number>,
  outIdx: number,
  outLen: number
): number {
  const srcLen = src.length;
  if (srcLen <= 0) return 0;
  const n = clamp(Math.floor(outLen), 1, srcLen);
  const idx = clamp(Math.floor(outIdx), 0, n - 1);
  const start = Math.floor((idx * srcLen) / n);
  const end = Math.min(srcLen, Math.max(start + 1, Math.floor(((idx + 1) * srcLen) / n)));
  let sum = 0;
  let maxV = 0;
  for (let i = start; i < end; i += 1) {
    const v = clamp(Number(src[i] ?? 0), 0, 1);
    sum += v;
    if (v > maxV) maxV = v;
  }
  const avg = sum / (end - start);
  return clamp(maxV * 0.56 + avg * 0.44, 0, 1);
}

/**
 * Peak-biased band pooling (`maxWeight * max + (1 - maxWeight) * avg`, default 0.86)
 * for crisp lone-peak mountain silhouettes on slender horizontal bar spectra:
 * narrow instrument/kick peaks survive downsampling nearly intact while quiet
 * valleys remain glued to the baseline.
 */
export function poolPeakBandSlice(
  src: ArrayLike<number>,
  outIdx: number,
  outLen: number,
  maxWeight = 0.86
): number {
  const srcLen = src.length;
  if (srcLen <= 0) return 0;
  const n = clamp(Math.floor(outLen), 1, srcLen);
  const idx = clamp(Math.floor(outIdx), 0, n - 1);
  const start = Math.floor((idx * srcLen) / n);
  const end = Math.min(srcLen, Math.max(start + 1, Math.floor(((idx + 1) * srcLen) / n)));
  if (end - start <= 1) {
    return clamp(Number(src[start] ?? 0), 0, 1);
  }
  let sum = 0;
  let maxV = 0;
  for (let i = start; i < end; i += 1) {
    const v = clamp(Number(src[i] ?? 0), 0, 1);
    sum += v;
    if (v > maxV) maxV = v;
  }
  const avg = sum / (end - start);
  const wMax = clamp(maxWeight, 0.5, 1.0);
  return clamp(maxV * wMax + avg * (1 - wMax), 0, 1);
}

/**
 * Compute Fritsch-Carlson monotone cubic (PCHIP) tangents for a uniform-grid
 * spectrum array. Zero-slope at local extrema eliminates overshoot/ringing so
 * narrow instrument peaks stay sharp and valleys stay clean.
 */
export function computeMonotoneTangents(
  values: ArrayLike<number>,
  out: Float32Array
): Float32Array {
  const n = Math.min(values.length, out.length);
  if (n <= 0) return out;
  if (n === 1) {
    out[0] = 0;
    return out;
  }
  if (n === 2) {
    const d = values[1] - values[0];
    out[0] = d;
    out[1] = d;
    return out;
  }

  // Interior tangents: harmonic mean of adjacent secants when strictly monotonic,
  // strictly 0 at peaks/valleys to guarantee zero overshoot.
  for (let i = 1; i < n - 1; i += 1) {
    const dPrev = values[i] - values[i - 1];
    const dNext = values[i + 1] - values[i];
    if (dPrev * dNext <= 0) {
      out[i] = 0;
    } else {
      out[i] = (2 * dPrev * dNext) / (dPrev + dNext);
    }
  }

  // One-sided endpoint tangents clamped to Fritsch-Carlson monotonicity bounds.
  const d0 = values[1] - values[0];
  const d1 = values[2] - values[1];
  let m0 = 1.5 * d0 - 0.5 * d1;
  if (m0 * d0 <= 0) m0 = 0;
  else if (Math.abs(m0) > 3 * Math.abs(d0)) m0 = 3 * d0;
  out[0] = m0;

  const dn = values[n - 1] - values[n - 2];
  const dnPrev = values[n - 2] - values[n - 3];
  let mn = 1.5 * dn - 0.5 * dnPrev;
  if (mn * dn <= 0) mn = 0;
  else if (Math.abs(mn) > 3 * Math.abs(dn)) mn = 3 * dn;
  out[n - 1] = mn;

  return out;
}

/**
 * Evaluate Fritsch-Carlson piecewise monotone cubic spline at continuous index
 * `position` in `[0, n - 1]` using precomputed tangents from `computeMonotoneTangents`.
 */
export function sampleMonotoneCubic(
  values: ArrayLike<number>,
  tangents: ArrayLike<number>,
  position: number
): number {
  const n = values.length;
  if (n <= 0) return 0;
  if (n === 1) return clamp(values[0], 0, 1);
  const p = clamp(position, 0, n - 1);
  const i0 = Math.floor(p);
  if (i0 >= n - 1) return clamp(values[n - 1], 0, 1);
  const u = p - i0;
  if (u <= 1e-6) return clamp(values[i0], 0, 1);
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  const y =
    h00 * values[i0] +
    h10 * tangents[i0] +
    h01 * values[i0 + 1] +
    h11 * tangents[i0 + 1];
  return clamp(y, 0, 1);
}

export function parseRgb(input: string): Rgb | null {
  const raw = input.trim();
  if (!raw) return null;
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  const rgbMatch = raw.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (rgbMatch) {
    return [
      clamp(Number(rgbMatch[1]), 0, 255),
      clamp(Number(rgbMatch[2]), 0, 255),
      clamp(Number(rgbMatch[3]), 0, 255),
    ];
  }
  return null;
}

export function rgba(rgb: Rgb, alpha: number): string {
  const a = clamp(alpha, 0, 1);
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${a.toFixed(3)})`;
}

function themeKey(): string {
  if (typeof document === "undefined") return "shallows";
  const root = document.documentElement;
  return `${root.dataset.style ?? "flat"}:${root.dataset.theme ?? "shallows"}`;
}

/** Read the active theme's spectrum palette (cached per style/theme pair). */
export function readSpectrumPalette(el?: Element | null): SpectrumPalette {
  const key = themeKey();
  if (cachedPalette && cachedPalette.key === key) return cachedPalette;
  const dark = key.endsWith(":deep");
  const fallback = dark ? FALLBACK_DARK : FALLBACK_LIGHT;
  let a = fallback.a;
  let b = fallback.b;
  let c = fallback.c;
  if (el && typeof getComputedStyle === "function") {
    try {
      const cs = getComputedStyle(el);
      a = parseRgb(cs.getPropertyValue("--spectrum-a")) ?? a;
      b = parseRgb(cs.getPropertyValue("--spectrum-b")) ?? b;
      c = parseRgb(cs.getPropertyValue("--spectrum-c")) ?? c;
    } catch {
      // Fall back to built-in palettes.
    }
  }
  cachedPalette = { a, b, c, key };
  return cachedPalette;
}

let reducedMotionCached: boolean | null = null;
let reducedMotionMatchMediaRef: typeof window.matchMedia | null = null;
let reducedMotionMql: MediaQueryList | null = null;
let reducedMotionListener: ((event: MediaQueryListEvent) => void) | null = null;

/**
 * Cached OS `prefers-reduced-motion: reduce` reader.
 * Subscribes once to a single MediaQueryList `change` event instead of invoking
 * `window.matchMedia(...)` on every animation frame (~14.75ms/5s at 240Hz).
 */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (reducedMotionCached !== null && reducedMotionMatchMediaRef === window.matchMedia) {
    return reducedMotionCached;
  }
  try {
    if (reducedMotionMql && reducedMotionListener) {
      if (typeof reducedMotionMql.removeEventListener === "function") {
        reducedMotionMql.removeEventListener("change", reducedMotionListener);
      } else if (typeof reducedMotionMql.removeListener === "function") {
        reducedMotionMql.removeListener(reducedMotionListener);
      }
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionMatchMediaRef = window.matchMedia;
    reducedMotionMql = mql;
    reducedMotionCached = Boolean(mql.matches);
    reducedMotionListener = (event: MediaQueryListEvent) => {
      reducedMotionCached = Boolean(event.matches);
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", reducedMotionListener);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(reducedMotionListener);
    }
    return reducedMotionCached;
  } catch {
    return false;
  }
}

/** Test helper: detach cached MediaQueryList listener and clear cached reduced-motion state. */
export function resetReducedMotionCache(): void {
  if (reducedMotionMql && reducedMotionListener) {
    try {
      if (typeof reducedMotionMql.removeEventListener === "function") {
        reducedMotionMql.removeEventListener("change", reducedMotionListener);
      } else if (typeof reducedMotionMql.removeListener === "function") {
        reducedMotionMql.removeListener(reducedMotionListener);
      }
    } catch {
      // ignore cleanup errors in mock environments
    }
  }
  reducedMotionCached = null;
  reducedMotionMatchMediaRef = null;
  reducedMotionMql = null;
  reducedMotionListener = null;
}

/** Deterministic PRNG so stardust stays consistent across reloads. */
export function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Whether spatial motion (bounce / drift / ripple / glide) is allowed right now. */
export function spatialMotionAllowed(motion: string): boolean {
  return motion !== "calm" && !prefersReducedMotion();
}

/** Cover beat-pulse scale amplitude by motion tier (0 for calm / reduced motion). */
export function coverPulseFactor(motion: string): number {
  if (!spatialMotionAllowed(motion)) return 0;
  return motion === "vivid" ? 0.044 : 0.03;
}

/**
 * Tuned flow parameters for PlayerBarWave:
 * calm constant drift + single restrained velocity impulse on kick rising edges.
 */
export const WAVE_FLOW_PARAMS = {
  baseSpeedRadPerSec: 0.36,
  kickTriggerThreshold: 0.42,
  kickRearmThreshold: 0.28,
  kickRefractoryMs: 300,
  kickImpulse: 0.72,
  maxSpeedBoost: 1.1,
  boostDecayTauSec: 0.5,
  pauseDecayTauSec: 0.35,
  baseAmpPx: 3.2,
  ampBreathPx: 0.36,
  staticPhaseRad: 0.85,
} as const;

export interface WaveFlowState {
  phase: number;
  speedBoost: number;
  kickArmed: boolean;
  lastTriggerMs: number;
}

export interface WaveFlowSample {
  phase: number;
  amp: number;
  triggered: boolean;
}

export function createWaveFlowState(): WaveFlowState {
  return {
    phase: WAVE_FLOW_PARAMS.staticPhaseRad,
    speedBoost: 0,
    kickArmed: true,
    lastTriggerMs: -1e12,
  };
}

/**
 * Advance monotonic wave phase & kick-edge speed boost for PlayerBarWave:
 * - steady slow base flow (`0.36 rad/s`) so ribbons never jitter or reverse;
 * - Schmitt rising-edge detector on `kickFast` (`>= 0.42`, re-arm `< 0.28`,
 *   refractory `>= 300 ms`) adds one restrained impulse (`+0.72`, capped `1.1`)
 *   that decays exponentially (`tau = 0.50 s`) back to base speed;
 * - amplitude stays calm and smooth, collapsing cleanly to 0 with `fade` on pause.
 */
export function stepWaveFlow(
  state: WaveFlowState,
  dtMs: number,
  nowMs: number,
  kickFast: number,
  playing: boolean,
  spatial: boolean,
  fade: number
): WaveFlowSample {
  const dtSec = clamp(dtMs, 0, 100) / 1000;
  const safeFade = clamp(fade, 0, 1);
  const kick = clamp(kickFast, 0, 1);
  let triggered = false;

  if (playing) {
    if (!state.kickArmed && kick < WAVE_FLOW_PARAMS.kickRearmThreshold) {
      state.kickArmed = true;
    }
    if (
      state.kickArmed &&
      kick >= WAVE_FLOW_PARAMS.kickTriggerThreshold &&
      nowMs - state.lastTriggerMs >= WAVE_FLOW_PARAMS.kickRefractoryMs
    ) {
      state.speedBoost = Math.min(
        WAVE_FLOW_PARAMS.maxSpeedBoost,
        state.speedBoost + WAVE_FLOW_PARAMS.kickImpulse
      );
      state.kickArmed = false;
      state.lastTriggerMs = nowMs;
      triggered = true;
    }
  } else {
    state.kickArmed = true;
  }

  if (state.speedBoost > 0) {
    const tau = playing
      ? WAVE_FLOW_PARAMS.boostDecayTauSec
      : WAVE_FLOW_PARAMS.pauseDecayTauSec;
    state.speedBoost *= Math.exp(-dtSec / tau);
    if (state.speedBoost < 0.001) state.speedBoost = 0;
  }

  if (spatial) {
    const flowMul = playing ? 1 : 0.45 * safeFade;
    const speed = (WAVE_FLOW_PARAMS.baseSpeedRadPerSec + state.speedBoost) * flowMul;
    state.phase += dtSec * speed;
    // Wrap at an exact multiple of TAU * 500 so secondary harmonic (0.6 * phase -> 300 * TAU) stays seamless.
    const wrap = Math.PI * 2 * 500;
    if (state.phase >= wrap) state.phase -= wrap;
  }

  const phase = spatial ? state.phase : WAVE_FLOW_PARAMS.staticPhaseRad;
  const breath = spatial ? Math.sin(phase * 0.42) * WAVE_FLOW_PARAMS.ampBreathPx : 0;
  const amp = (WAVE_FLOW_PARAMS.baseAmpPx + breath) * safeFade;
  return { phase, amp, triggered };
}