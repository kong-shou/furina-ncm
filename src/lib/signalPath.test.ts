import { describe, expect, it } from "vitest";
import { buildDemoSignalPath, formatSampleRateHz, SIGNAL_TONE_META } from "./signalPath";

describe("signalPath helpers", () => {
  it("formats sample rates cleanly", () => {
    expect(formatSampleRateHz(44100)).toBe("44.1 kHz");
    expect(formatSampleRateHz(48000)).toBe("48 kHz");
    expect(formatSampleRateHz(96000)).toBe("96 kHz");
    expect(formatSampleRateHz(192000)).toBe("192 kHz");
    expect(formatSampleRateHz(null)).toBe("未知");
  });

  it("reports lossless passthrough for Hi-Res + WASAPI exclusive + 100% volume", () => {
    const path = buildDemoSignalPath({
      playing: true,
      hasTrack: true,
      quality: "hires",
      streamLevel: "hires",
      streamError: null,
      volume: 1,
      mpvLoaded: true,
      audioExclusive: true,
    });
    expect(path.overall_tone).toBe("lossless");
    expect(path.overall_label).toBe(SIGNAL_TONE_META.lossless.label);
    expect(path.raw.resampled).toBe(false);
    expect(path.nodes).toHaveLength(5);
    expect(path.advice).toBeNull();
  });

  it("reports enhanced when DSP filter or software volume attenuation is active in exclusive mode", () => {
    const path = buildDemoSignalPath({
      playing: true,
      hasTrack: true,
      quality: "hires",
      streamLevel: "hires",
      streamError: null,
      volume: 0.72,
      mpvLoaded: true,
      audioExclusive: true,
    });
    expect(path.overall_tone).toBe("enhanced");
    expect(path.nodes[2].tone).toBe("enhanced");
    expect(path.nodes[2].headline).toContain("72%");
  });

  it("detects shared resampling and provides WASAPI exclusive suggestion", () => {
    const path = buildDemoSignalPath({
      playing: true,
      hasTrack: true,
      quality: "hires",
      streamLevel: "hires",
      streamError: null,
      volume: 0.85,
      mpvLoaded: true,
      audioExclusive: false,
    });
    expect(path.overall_tone).toBe("resampled");
    expect(path.raw.resampled).toBe(true);
    expect(path.nodes[3].headline).toContain("96 kHz → 48 kHz");
    expect(path.advice).toContain("WASAPI 独占");
  });

  it("reports degraded when muted or stream fails", () => {
    const muted = buildDemoSignalPath({
      playing: true,
      hasTrack: true,
      quality: "lossless",
      streamLevel: "lossless",
      streamError: null,
      volume: 0,
      mpvLoaded: true,
      audioExclusive: true,
    });
    expect(muted.overall_tone).toBe("degraded");
    expect(muted.advice).toContain("0%");

    const errored = buildDemoSignalPath({
      playing: false,
      hasTrack: true,
      quality: "lossless",
      streamLevel: null,
      streamError: "版权受限",
      volume: 0.85,
      mpvLoaded: true,
      audioExclusive: true,
    });
    expect(errored.overall_tone).toBe("degraded");
    expect(errored.nodes[0].detail).toBe("版权受限");

    const fallback = buildDemoSignalPath({
      playing: true,
      hasTrack: true,
      quality: "hires",
      streamLevel: "hires",
      streamError: null,
      volume: 0.85,
      mpvLoaded: true,
      audioExclusive: false,
      audioDevice: "wasapi/{demo-dac}",
      audioDeviceLabel: "耳机 (FiiO KA13 USB DAC)",
      fallbackNotice: "未检测到所选音频输出设备（可能已拔出），已自动回退到系统默认设备。",
    });
    expect(fallback.raw.audio_device_label).toBe("耳机 (FiiO KA13 USB DAC)");
    expect(fallback.nodes[4].detail).toContain("耳机 (FiiO KA13 USB DAC)");
    expect(fallback.advice).toContain("已自动回退到系统默认设备");
  });
});
