import { describe, expect, it } from "vitest";
import {
  bandMagnitudeDb,
  buildDemoEqAfChain,
  computeEqCurveSvg,
  createDefaultEqConfig,
  createPresetEqConfig,
  effectivePreampDb,
  estimatePeakBoostDb,
  formatFreqHz,
  parseEqualizerApoPreset,
  sanitizeEqConfig,
} from "./eq";

describe("eq · 参数均衡器与 AutoEQ 解析", () => {
  it("builds flat bypass by default and computes positive headroom protection", () => {
    const off = createDefaultEqConfig();
    expect(off.enabled).toBe(false);
    expect(off.bands).toHaveLength(10);
    expect(buildDemoEqAfChain(off)).toBeNull();

    const bass = createPresetEqConfig("bass_boost", true, true);
    expect(bass.enabled).toBe(true);
    expect(estimatePeakBoostDb(bass.bands)).toBeGreaterThanOrEqual(4.8);
    expect(effectivePreampDb(bass)).toBeLessThanOrEqual(-5.0);
    expect(buildDemoEqAfChain(bass)).toContain("低频下潜");
  });

  it("evaluates RBJ biquad peaking and shelf filter magnitudes accurately", () => {
    const pk = {
      enabled: true,
      filter_type: "peaking" as const,
      freq_hz: 1000,
      gain_db: 6,
      q: 1.41,
    };
    expect(bandMagnitudeDb(pk, 1000)).toBeCloseTo(6, 1);
    expect(Math.abs(bandMagnitudeDb(pk, 20))).toBeLessThan(0.2);

    const ls = {
      enabled: true,
      filter_type: "low_shelf" as const,
      freq_hz: 105,
      gain_db: 5,
      q: 0.71,
    };
    expect(bandMagnitudeDb(ls, 25)).toBeGreaterThan(4.5);
    expect(Math.abs(bandMagnitudeDb(ls, 10000))).toBeLessThan(0.1);
  });

  it("generates SVG curve geometry and formats frequencies", () => {
    expect(formatFreqHz(62)).toBe("62");
    expect(formatFreqHz(1000)).toBe("1k");
    expect(formatFreqHz(2500)).toBe("2.5k");

    const cfg = createPresetEqConfig("acg", true, true);
    const svg = computeEqCurveSvg(cfg);
    expect(svg.linePath.startsWith("M")).toBe(true);
    expect(svg.areaPath.endsWith("Z")).toBe(true);
    expect(svg.nodes).toHaveLength(10);
    expect(svg.gridX).toHaveLength(5);
  });

  it("parses Equalizer APO / AutoEQ presets and sanitizes untrusted inputs", () => {
    const apo = `
# Moondrop Aria AutoEQ
Preamp: -5.2 dB
Filter 1: ON LSC Fc 105 Hz Gain 4.0 dB Q 0.70
Filter 2: ON PK Fc 2400 Hz Gain -2.5 dB Q 2.10
Filter 3: ON HSC Fc 10000 Hz Gain 1.8 dB Q 0.70
Filter 4: OFF PK Fc 500 Hz Gain 2.0 dB Q 1.00
`;
    const parsed = parseEqualizerApoPreset(apo, "Moondrop Aria");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.result.imported_filters).toBe(4);
      expect(parsed.result.config.preset_name).toBe("Moondrop Aria");
      expect(parsed.result.config.preamp_db).toBe(-5.2);
      expect(parsed.result.config.auto_preamp).toBe(false);
      expect(parsed.result.config.bands[0]?.filter_type).toBe("low_shelf");
      expect(parsed.result.config.bands[1]?.enabled).toBe(false);
      expect(parsed.result.config.bands[3]?.filter_type).toBe("high_shelf");
    }

    const bad = parseEqualizerApoPreset("just some random text");
    expect(bad.ok).toBe(false);

    const sanitized = sanitizeEqConfig({
      enabled: true,
      preamp_db: 99,
      bands: [{ enabled: true, filter_type: "peaking", freq_hz: 999999, gain_db: -80, q: 0 }],
    });
    expect(sanitized.preamp_db).toBe(12);
    expect(sanitized.bands[0]?.freq_hz).toBe(20000);
    expect(sanitized.bands[0]?.gain_db).toBe(-24);
    expect(sanitized.bands[0]?.q).toBe(1.41);
  });
});
