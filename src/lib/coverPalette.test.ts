import { beforeEach, describe, expect, it } from "vitest";
import {
  PALETTE_TRANSITION_MS,
  createCoverPaletteAnimator,
  extractHuesFromRgba,
  extractPaletteFromRgba,
  hslToRgb,
  resetCoverPaletteCache,
  resolveCoverTriplet,
  rgbToHsl,
  type CoverColorTriplet,
} from "./coverPalette";

function makeSolidRgba(r: number, g: number, b: number, count = 64, a = 255): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i += 1) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = a;
  }
  return buf;
}

describe("coverPalette · extraction & theme guardrails", () => {
  beforeEach(() => {
    resetCoverPaletteCache();
  });

  it("round-trips RGB <-> HSL accurately", () => {
    const [h, s, l] = rgbToHsl(46, 155, 255);
    expect(h).toBeGreaterThan(200);
    expect(h).toBeLessThan(215);
    expect(s).toBeGreaterThan(0.9);
    const back = hslToRgb(h, s, l);
    expect(Math.abs(back[0] - 46)).toBeLessThanOrEqual(2);
    expect(Math.abs(back[1] - 155)).toBeLessThanOrEqual(2);
    expect(Math.abs(back[2] - 255)).toBeLessThanOrEqual(2);
  });

  it("extracts harmonious triplet from a colorful cover and adapts to deep vs shallows", () => {
    // 75% vivid crimson-rose + 25% warm amber
    const pixels = new Uint8ClampedArray(100 * 4);
    for (let i = 0; i < 100; i += 1) {
      const [r, g, b] = i < 75 ? [220, 48, 86] : [240, 178, 52];
      pixels[i * 4] = r;
      pixels[i * 4 + 1] = g;
      pixels[i * 4 + 2] = b;
      pixels[i * 4 + 3] = 255;
    }

    const deep = extractPaletteFromRgba(pixels, true);
    const shallows = extractPaletteFromRgba(pixels, false);
    expect(deep).not.toBeNull();
    expect(shallows).not.toBeNull();

    const [, sDeepB, lDeepB] = rgbToHsl(...deep!.b);
    const [, sDeepC, lDeepC] = rgbToHsl(...deep!.c);
    const [, sLightB, lLightB] = rgbToHsl(...shallows!.b);
    const [, sLightA, lLightA] = rgbToHsl(...shallows!.a);

    // Deep theme stays luminous without glaring white; highlight > body lightness.
    expect(sDeepB).toBeGreaterThanOrEqual(0.55);
    expect(lDeepB).toBeGreaterThanOrEqual(0.54);
    expect(lDeepB).toBeLessThanOrEqual(0.7);
    expect(lDeepC).toBeGreaterThan(lDeepB);
    expect(sDeepC).toBeGreaterThanOrEqual(0.5);

    // Shallows theme stays deeper and crisp against light backgrounds (not washed out).
    expect(lLightB).toBeLessThan(lDeepB);
    expect(lLightA).toBeGreaterThanOrEqual(0.32);
    expect(lLightA).toBeLessThanOrEqual(0.47);
    expect(sLightA).toBeGreaterThanOrEqual(0.48);
    expect(sLightB).toBeGreaterThanOrEqual(0.55);
  });

  it("returns null for near-monochrome / transparent covers so CSS fallback is used", () => {
    expect(extractHuesFromRgba(makeSolidRgba(128, 128, 128))).toBeNull();
    expect(extractHuesFromRgba(makeSolidRgba(12, 12, 12))).toBeNull();
    expect(extractHuesFromRgba(makeSolidRgba(248, 248, 248))).toBeNull();
    expect(extractHuesFromRgba(makeSolidRgba(255, 0, 0, 64, 0))).toBeNull();
  });

  it("falls back to theme palette safely in headless / Node environment without crashing", () => {
    const fallbackDark = resolveCoverTriplet("https://example.com/cover.jpg", null, true);
    const fallbackLight = resolveCoverTriplet("", null, false);
    expect(fallbackDark.a).toHaveLength(3);
    expect(fallbackDark.glow).toHaveLength(3);
    expect(fallbackLight.b).toHaveLength(3);
  });
});

describe("coverPalette · smooth ~450ms RGB transition", () => {
  it("interpolates smoothly from old triplet to new triplet over 450ms", () => {
    const anim = createCoverPaletteAnimator(PALETTE_TRANSITION_MS);
    const t1: CoverColorTriplet = {
      a: [20, 40, 200],
      b: [40, 120, 240],
      c: [120, 200, 255],
      glow: [60, 140, 245],
    };
    const t2: CoverColorTriplet = {
      a: [200, 40, 60],
      b: [240, 100, 80],
      c: [255, 210, 120],
      glow: [245, 130, 90],
    };

    const init = anim.sample(t1, 1000);
    expect(init.a).toEqual(t1.a);

    // Switch target at t = 1100
    const start = anim.sample(t2, 1100);
    expect(start.a[0]).toBeCloseTo(20, 2);

    // Halfway (~225ms later): smoothstep(0.5) === 0.5
    const mid = anim.sample(t2, 1100 + PALETTE_TRANSITION_MS / 2);
    expect(mid.a[0]).toBeCloseTo(110, 1);
    expect(mid.b[0]).toBeCloseTo(140, 1);

    // Complete at >= 450ms
    const done = anim.sample(t2, 1100 + PALETTE_TRANSITION_MS);
    expect(done.a).toEqual(t2.a);
    expect(done.c).toEqual(t2.c);
    expect(done.glow).toEqual(t2.glow);
  });
});
