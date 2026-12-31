import { clamp, lerpRgb, readSpectrumPalette, type Rgb } from "./spectrumCanvas";

export interface CoverColorTriplet {
  /** Calm base color (bar root / left anchor). */
  a: Rgb;
  /** Primary accent color (bar body / mid). */
  b: Rgb;
  /** Luminous highlight color (tall bar tips & peak caps). */
  c: Rgb;
  /** Restrained halo/bloom tint. */
  glow: Rgb;
}

interface ExtractedHues {
  primaryH: number;
  primaryS: number;
  primaryL: number;
  secondaryH: number;
  secondaryS: number;
  highlightH: number;
  highlightS: number;
}

interface CacheEntry {
  status: "loading" | "ready" | "fallback";
  hues: ExtractedHues | null;
  darkTriplet?: CoverColorTriplet;
  lightTriplet?: CoverColorTriplet;
}

const SAMPLE_SIZE = 32;
const HUE_BINS = 24;
const BIN_DEG = 360 / HUE_BINS;
const MAX_CACHE_ENTRIES = 64;
export const PALETTE_TRANSITION_MS = 450;

const cache = new Map<string, CacheEntry>();
const paletteListeners = new Set<() => void>();

/** Subscribe to async cover palette extraction readiness (used by ImmersiveBackdrop). */
export function subscribeCoverPalette(listener: () => void): () => void {
  paletteListeners.add(listener);
  return () => {
    paletteListeners.delete(listener);
  };
}

function notifyPaletteListeners(): void {
  paletteListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [((h % 360) + 360) % 360, clamp(s, 0, 1), clamp(l, 0, 1)];
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hn = (((h % 360) + 360) % 360) / 360;
  const sn = clamp(s, 0, 1);
  const ln = clamp(l, 0, 1);
  if (sn < 1e-6) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  return [
    Math.round(clamp(hue2rgb(hn + 1 / 3), 0, 1) * 255),
    Math.round(clamp(hue2rgb(hn), 0, 1) * 255),
    Math.round(clamp(hue2rgb(hn - 1 / 3), 0, 1) * 255),
  ];
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

function wrapHue(h: number): number {
  return ((h % 360) + 360) % 360;
}

/**
 * Extract raw dominant & harmonious hue anchors from RGBA pixel data using
 * weighted hue bucketing. Returns `null` for near-monochrome or empty inputs.
 */
export function extractHuesFromRgba(
  rgbaData: ArrayLike<number>
): ExtractedHues | null {
  const len = rgbaData.length;
  if (len < 4) return null;

  const binWeight = new Float64Array(HUE_BINS);
  const binSin = new Float64Array(HUE_BINS);
  const binCos = new Float64Array(HUE_BINS);
  const binSat = new Float64Array(HUE_BINS);
  const binLight = new Float64Array(HUE_BINS);

  let totalWeight = 0;
  let validPixels = 0;

  for (let i = 0; i + 3 < len; i += 4) {
    const a = Number(rgbaData[i + 3] ?? 0);
    if (a < 128) continue;
    validPixels += 1;
    const [h, s, l] = rgbToHsl(
      Number(rgbaData[i] ?? 0),
      Number(rgbaData[i + 1] ?? 0),
      Number(rgbaData[i + 2] ?? 0)
    );
    // Reject near-black, near-white, and desaturated gray pixels.
    if (s < 0.12 || l < 0.08 || l > 0.94) continue;
    const midLightWeight = 1 - Math.abs(l - 0.52) * 1.35;
    const w = Math.pow(s, 1.35) * Math.max(0.2, midLightWeight) * (a / 255);
    const bin = Math.min(HUE_BINS - 1, Math.floor(h / BIN_DEG));
    const rad = (h * Math.PI) / 180;
    binWeight[bin] += w;
    binSin[bin] += Math.sin(rad) * w;
    binCos[bin] += Math.cos(rad) * w;
    binSat[bin] += s * w;
    binLight[bin] += l * w;
    totalWeight += w;
  }

  if (validPixels === 0 || totalWeight < Math.max(0.6, validPixels * 0.008)) {
    return null;
  }

  // Smooth bin energy slightly across adjacent bins to find stable hue peaks.
  const smoothWeight = new Float64Array(HUE_BINS);
  for (let b = 0; b < HUE_BINS; b += 1) {
    const prev = (b + HUE_BINS - 1) % HUE_BINS;
    const next = (b + 1) % HUE_BINS;
    smoothWeight[b] = binWeight[b] * 0.62 + (binWeight[prev] + binWeight[next]) * 0.19;
  }

  const clusterStats = (centerBin: number) => {
    let wSum = 0;
    let sinSum = 0;
    let cosSum = 0;
    let sSum = 0;
    let lSum = 0;
    for (let off = -1; off <= 1; off += 1) {
      const idx = (centerBin + off + HUE_BINS) % HUE_BINS;
      const factor = off === 0 ? 1 : 0.45;
      wSum += binWeight[idx] * factor;
      sinSum += binSin[idx] * factor;
      cosSum += binCos[idx] * factor;
      sSum += binSat[idx] * factor;
      lSum += binLight[idx] * factor;
    }
    const hue =
      wSum > 0
        ? wrapHue((Math.atan2(sinSum, cosSum) * 180) / Math.PI)
        : centerBin * BIN_DEG + BIN_DEG * 0.5;
    return {
      hue,
      sat: wSum > 0 ? clamp(sSum / wSum, 0.25, 0.95) : 0.6,
      light: wSum > 0 ? clamp(lSum / wSum, 0.2, 0.8) : 0.5,
    };
  };

  let primaryBin = 0;
  for (let b = 1; b < HUE_BINS; b += 1) {
    if (smoothWeight[b] > smoothWeight[primaryBin]) primaryBin = b;
  }
  const primary = clusterStats(primaryBin);

  // Look for a distinct secondary hue peak (>= 28 deg away, >= 14% of primary weight).
  let secondaryBin = -1;
  let bestSecScore = 0;
  for (let b = 0; b < HUE_BINS; b += 1) {
    if (smoothWeight[b] < smoothWeight[primaryBin] * 0.14) continue;
    const candidate = clusterStats(b);
    const dist = hueDistance(primary.hue, candidate.hue);
    if (dist < 28 || dist > 155) continue;
    const score = smoothWeight[b] * (dist <= 95 ? 1.15 : 0.92);
    if (score > bestSecScore) {
      bestSecScore = score;
      secondaryBin = b;
    }
  }

  // Look for an optional accent highlight peak distinct from both primary and secondary.
  let highlightBin = -1;
  let bestHiScore = 0;
  const secHue = secondaryBin >= 0 ? clusterStats(secondaryBin).hue : wrapHue(primary.hue - 26);
  for (let b = 0; b < HUE_BINS; b += 1) {
    if (smoothWeight[b] < smoothWeight[primaryBin] * 0.1) continue;
    const candidate = clusterStats(b);
    const d1 = hueDistance(primary.hue, candidate.hue);
    const d2 = hueDistance(secHue, candidate.hue);
    if (d1 < 30 || d2 < 24) continue;
    if (smoothWeight[b] > bestHiScore) {
      bestHiScore = smoothWeight[b];
      highlightBin = b;
    }
  }

  const secondary =
    secondaryBin >= 0
      ? clusterStats(secondaryBin)
      : { hue: wrapHue(primary.hue - 26), sat: primary.sat * 0.88, light: primary.light };
  const highlight =
    highlightBin >= 0
      ? clusterStats(highlightBin)
      : { hue: wrapHue(primary.hue + 28), sat: clamp(primary.sat * 1.04, 0.45, 0.92), light: primary.light };

  return {
    primaryH: primary.hue,
    primaryS: primary.sat,
    primaryL: primary.light,
    secondaryH: secondary.hue,
    secondaryS: secondary.sat,
    highlightH: highlight.hue,
    highlightS: highlight.sat,
  };
}

/**
 * Adapt extracted hue anchors to `deep` (dark) or `shallows` (light) themes
 * with saturation/lightness guardrails so colors stay crisp without washing out
 * or glaring.
 */
export function buildThemeTriplet(hues: ExtractedHues, dark: boolean): CoverColorTriplet {
  if (dark) {
    const aSat = clamp(hues.secondaryS * 0.86, 0.46, 0.78);
    const aLight = clamp(0.45 + (hues.primaryL - 0.5) * 0.14, 0.42, 0.54);
    const bSat = clamp(hues.primaryS * 0.98, 0.58, 0.88);
    const bLight = clamp(0.60 + (hues.primaryL - 0.5) * 0.12, 0.56, 0.68);
    const cSat = clamp(hues.highlightS * 0.92, 0.54, 0.84);
    const cLight = clamp(0.76 + (hues.primaryL - 0.5) * 0.1, 0.72, 0.84);
    const a = hslToRgb(hues.secondaryH, aSat, aLight);
    const b = hslToRgb(hues.primaryH, bSat, bLight);
    const c = hslToRgb(hues.highlightH, cSat, cLight);
    const glow = hslToRgb(hues.primaryH, clamp(bSat * 0.92, 0.52, 0.82), clamp(bLight + 0.02, 0.58, 0.7));
    return { a, b, c, glow };
  }

  // Light theme (`shallows`): slightly deeper lightness, controlled rich chroma.
  const aSat = clamp(hues.secondaryS * 0.88, 0.5, 0.8);
  const aLight = clamp(0.39 + (hues.primaryL - 0.5) * 0.1, 0.34, 0.45);
  const bSat = clamp(hues.primaryS * 0.95, 0.58, 0.84);
  const bLight = clamp(0.49 + (hues.primaryL - 0.5) * 0.1, 0.44, 0.55);
  const cSat = clamp(hues.highlightS * 0.92, 0.54, 0.82);
  const cLight = clamp(0.61 + (hues.primaryL - 0.5) * 0.1, 0.56, 0.67);
  const a = hslToRgb(hues.secondaryH, aSat, aLight);
  const b = hslToRgb(hues.primaryH, bSat, bLight);
  const c = hslToRgb(hues.highlightH, cSat, cLight);
  const glow = hslToRgb(hues.primaryH, clamp(bSat * 0.88, 0.48, 0.76), clamp(bLight + 0.04, 0.48, 0.6));
  return { a, b, c, glow };
}

/** Pure pixel-to-triplet entry point (used by canvas extraction & unit tests). */
export function extractPaletteFromRgba(
  rgbaData: ArrayLike<number>,
  dark: boolean
): CoverColorTriplet | null {
  const hues = extractHuesFromRgba(rgbaData);
  if (!hues) return null;
  return buildThemeTriplet(hues, dark);
}

let darkThemeCached: boolean | null = null;
let darkThemeRoot: HTMLElement | null = null;
let darkThemeObserver: MutationObserver | null = null;

/** Synchronously update the cached dark-theme flag (called by UI store on theme switch). */
export function syncDarkThemeCache(dark?: boolean): boolean {
  if (typeof dark === "boolean") {
    darkThemeCached = dark;
    if (typeof document !== "undefined") {
      darkThemeRoot = document.documentElement;
    }
    return dark;
  }
  if (typeof document === "undefined") {
    darkThemeCached = false;
    return false;
  }
  darkThemeRoot = document.documentElement;
  darkThemeCached = darkThemeRoot.dataset.theme === "deep";
  return darkThemeCached;
}

/** Cached `data-theme="deep"` check backed by a single MutationObserver on `<html>`. */
export function isDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  if (darkThemeCached !== null && darkThemeRoot === root) {
    return darkThemeCached;
  }
  darkThemeRoot = root;
  darkThemeCached = root.dataset.theme === "deep";
  if (typeof MutationObserver !== "undefined") {
    darkThemeObserver?.disconnect();
    darkThemeObserver = new MutationObserver(() => {
      darkThemeCached = root.dataset.theme === "deep";
    });
    darkThemeObserver.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
  return darkThemeCached;
}

let cachedFallbackKey = "";
let cachedFallbackTriplet: CoverColorTriplet | null = null;

export function fallbackCoverTriplet(el?: Element | null): CoverColorTriplet {
  const base = readSpectrumPalette(el);
  if (cachedFallbackTriplet && cachedFallbackKey === base.key) {
    return cachedFallbackTriplet;
  }
  cachedFallbackKey = base.key;
  cachedFallbackTriplet = {
    a: base.a,
    b: base.b,
    c: base.c,
    glow: lerpRgb(base.b, base.c, 0.32),
  };
  return cachedFallbackTriplet;
}

function setCacheEntry(url: string, entry: CacheEntry): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(url)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, entry);
  if (entry.status === "ready") {
    notifyPaletteListeners();
  }
}

function startImageExtraction(url: string): void {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    setCacheEntry(url, { status: "fallback", hues: null });
    return;
  }
  setCacheEntry(url, { status: "loading", hues: null });

  const img = new Image();
  img.crossOrigin = "anonymous";
  img.decoding = "async";

  img.onload = () => {
    try {
      const off = document.createElement("canvas");
      off.width = SAMPLE_SIZE;
      off.height = SAMPLE_SIZE;
      const ctx = off.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        setCacheEntry(url, { status: "fallback", hues: null });
        return;
      }
      ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
      const hues = extractHuesFromRgba(data);
      setCacheEntry(url, hues ? { status: "ready", hues } : { status: "fallback", hues: null });
    } catch {
      // Tainted canvas (CORS) or decode error -> fall back to CSS theme palette.
      setCacheEntry(url, { status: "fallback", hues: null });
    }
  };

  img.onerror = () => {
    setCacheEntry(url, { status: "fallback", hues: null });
  };

  img.src = url;
}

/** Resolve the current target triplet for a cover URL (triggers async fetch on cache miss). */
export function resolveCoverTriplet(
  coverUrl: string | null | undefined,
  el?: Element | null,
  dark: boolean = isDarkTheme()
): CoverColorTriplet {
  const url = (coverUrl ?? "").trim();
  if (!url) return fallbackCoverTriplet(el);

  const entry = cache.get(url);
  if (!entry) {
    startImageExtraction(url);
    return fallbackCoverTriplet(el);
  }
  if (entry.status === "ready" && entry.hues) {
    if (dark) {
      if (!entry.darkTriplet) entry.darkTriplet = buildThemeTriplet(entry.hues, true);
      return entry.darkTriplet;
    }
    if (!entry.lightTriplet) entry.lightTriplet = buildThemeTriplet(entry.hues, false);
    return entry.lightTriplet;
  }
  return fallbackCoverTriplet(el);
}

function rgbEqual(x: Rgb, y: Rgb): boolean {
  return (
    Math.abs(x[0] - y[0]) < 0.5 &&
    Math.abs(x[1] - y[1]) < 0.5 &&
    Math.abs(x[2] - y[2]) < 0.5
  );
}

function tripletEqual(x: CoverColorTriplet, y: CoverColorTriplet): boolean {
  return (
    rgbEqual(x.a, y.a) &&
    rgbEqual(x.b, y.b) &&
    rgbEqual(x.c, y.c) &&
    rgbEqual(x.glow, y.glow)
  );
}

export function lerpTriplet(
  from: CoverColorTriplet,
  to: CoverColorTriplet,
  t: number
): CoverColorTriplet {
  const u = clamp(t, 0, 1);
  // Smoothstep easing for gentle, flicker-free track switches.
  const eased = u * u * (3 - 2 * u);
  return {
    a: lerpRgb(from.a, to.a, eased),
    b: lerpRgb(from.b, to.b, eased),
    c: lerpRgb(from.c, to.c, eased),
    glow: lerpRgb(from.glow, to.glow, eased),
  };
}

export interface CoverPaletteAnimator {
  sample: (target: CoverColorTriplet, nowMs: number) => CoverColorTriplet;
  reset: () => void;
}

/**
 * Smooth ~450 ms RGB lerp transition controller so cover switches and async
 * palette readiness never cause jarring color flashes.
 */
export function createCoverPaletteAnimator(
  durationMs: number = PALETTE_TRANSITION_MS
): CoverPaletteAnimator {
  const dur = Math.max(1, durationMs);
  let initialized = false;
  let from: CoverColorTriplet | null = null;
  let target: CoverColorTriplet | null = null;
  let current: CoverColorTriplet | null = null;
  let startedAt = 0;

  return {
    sample(nextTarget: CoverColorTriplet, nowMs: number): CoverColorTriplet {
      if (!initialized || !current || !target || !from) {
        initialized = true;
        from = nextTarget;
        target = nextTarget;
        current = nextTarget;
        startedAt = nowMs;
        return current;
      }

      if (!tripletEqual(target, nextTarget)) {
        from = current;
        target = nextTarget;
        startedAt = nowMs;
      }

      const elapsed = Math.max(0, nowMs - startedAt);
      if (elapsed >= dur) {
        current = target;
        from = target;
        return current;
      }

      current = lerpTriplet(from, target, elapsed / dur);
      return current;
    },
    reset() {
      initialized = false;
      from = null;
      target = null;
      current = null;
      startedAt = 0;
    },
  };
}

/** Test helper: inject a pre-extracted cache entry or clear the URL cache. */
export function resetCoverPaletteCache(): void {
  cache.clear();
  cachedFallbackKey = "";
  cachedFallbackTriplet = null;
  darkThemeObserver?.disconnect();
  darkThemeObserver = null;
  darkThemeCached = null;
  darkThemeRoot = null;
}
