import { describe, expect, it } from "vitest";
import { DEFAULT_HOTKEYS, DEFAULT_SETTINGS, DEFAULT_SPECTRUM_PARAMS } from "./models";
import {
  applyAppearanceToDocument,
  clampPanelAlpha,
  clampPlaybackSpeed,
  clampReplayGainPreamp,
  clampSpectrumBassBoost,
  clampSpectrumFloor,
  clampSpectrumGain,
  clampSpectrumGamma,
  clampSpectrumReleaseMs,
  clampSpectrumTilt,
  effectiveTheme,
  effectiveTimeOfDay,
  extractSpectrumParams,
  formatPlaybackSpeed,
  normalizeAccent,
  normalizeAudioDeviceId,
  normalizeHotkeyChord,
  resolveAutoTime,
  sanitizeSettings,
  sanitizeSpectrumParams,
  spectrumParamsEqual,
  validateHotkeys,
} from "./settings";

function at(hour: number): Date {
  return new Date(2026, 11, 29, hour, 30, 0);
}

describe("settings · 自动时间与日落自动潜入深海", () => {
  it("resolveAutoTime maps local hours to dawn / day / sunset / night", () => {
    expect(resolveAutoTime(at(2))).toBe("night");
    expect(resolveAutoTime(at(5))).toBe("dawn");
    expect(resolveAutoTime(at(7))).toBe("dawn");
    expect(resolveAutoTime(at(8))).toBe("day");
    expect(resolveAutoTime(at(16))).toBe("day");
    expect(resolveAutoTime(at(17))).toBe("sunset");
    expect(resolveAutoTime(at(18))).toBe("sunset");
    expect(resolveAutoTime(at(19))).toBe("night");
    expect(resolveAutoTime(at(23))).toBe("night");
  });

  it("effectiveTimeOfDay honours manual presets and auto clock", () => {
    expect(effectiveTimeOfDay({ ...DEFAULT_SETTINGS, time_of_day: "auto" }, at(18))).toBe("sunset");
    expect(effectiveTimeOfDay({ ...DEFAULT_SETTINGS, time_of_day: "day" }, at(18))).toBe("day");
  });

  it("auto-dive dives into deep theme at sunset/night only when time is auto and auto_dive is on", () => {
    const base = { ...DEFAULT_SETTINGS, theme: "shallows" as const, time_of_day: "auto" as const, auto_dive: true };
    expect(effectiveTheme(base, at(18))).toBe("deep");
    expect(effectiveTheme(base, at(2))).toBe("deep");
    expect(effectiveTheme(base, at(12))).toBe("shallows");
    // auto_dive off keeps manual theme
    expect(effectiveTheme({ ...base, auto_dive: false }, at(21))).toBe("shallows");
    // explicit daytime preset never auto-dives
    expect(effectiveTheme({ ...base, time_of_day: "day" }, at(21))).toBe("shallows");
    // manual deep theme survives noon
    expect(effectiveTheme({ ...base, theme: "deep" }, at(12))).toBe("deep");
  });
});

describe("settings · 主色 / 透明度校验", () => {
  it("normalizeAccent accepts #RRGGBB with or without hash", () => {
    expect(normalizeAccent("#1677e6")).toBe("#1677E6");
    expect(normalizeAccent("abcdef")).toBe("#ABCDEF");
    expect(normalizeAccent("  #4fa8ff ")).toBe("#4FA8FF");
    expect(normalizeAccent("")).toBe("");
    expect(normalizeAccent("red")).toBe("");
    expect(normalizeAccent("#12345")).toBe("");
    expect(normalizeAccent("#1234567")).toBe("");
  });

  it("clampPanelAlpha clamps to 0.55..1.0 and snaps to 2 decimals", () => {
    expect(clampPanelAlpha(0.3)).toBe(0.55);
    expect(clampPanelAlpha(1.4)).toBe(1);
    expect(clampPanelAlpha(Number.NaN)).toBe(0.78);
    expect(clampPanelAlpha(0.823)).toBe(0.82);
  });

  it("applyAppearanceToDocument is safe without a DOM (Node tests)", () => {
    expect(() => applyAppearanceToDocument({ accent: "#1677E6", panel_alpha: 0.9 })).not.toThrow();
  });
});

describe("settings · 全局热键解析", () => {
  it("canonicalizes modifier order and key names", () => {
    expect(normalizeHotkeyChord("ctrl+alt+space")).toBe("Ctrl+Alt+Space");
    expect(normalizeHotkeyChord("alt + ctrl + left")).toBe("Ctrl+Alt+Left");
    expect(normalizeHotkeyChord("shift+ctrl+f5")).toBe("Ctrl+Shift+F5");
    expect(normalizeHotkeyChord("super+l")).toBe("Win+L");
    expect(normalizeHotkeyChord("Ctrl+Alt+7")).toBe("Ctrl+Alt+7");
  });

  it("rejects chords without modifier, missing key or extra main keys", () => {
    expect(normalizeHotkeyChord("")).toBeNull();
    expect(normalizeHotkeyChord("space")).toBeNull();
    expect(normalizeHotkeyChord("ctrl+alt")).toBeNull();
    expect(normalizeHotkeyChord("ctrl")).toBeNull();
    expect(normalizeHotkeyChord("ctrl+a+b")).toBeNull();
    expect(normalizeHotkeyChord("ctrl+alt+banana")).toBeNull();
    expect(normalizeHotkeyChord("ctrl+alt+space+a")).toBeNull();
  });

  it("validateHotkeys accepts the defaults and normalizes them", () => {
    const res = validateHotkeys({ ...DEFAULT_HOTKEYS, toggle_play: "ctrl+alt+space" });
    expect(res.ok).toBe(true);
    expect(res.normalized?.toggle_play).toBe("Ctrl+Alt+Space");
    expect(res.normalized?.like).toBe("Ctrl+Alt+L");
  });

  it("validateHotkeys pinpoints invalid fields and duplicate chords", () => {
    const bad = validateHotkeys({ ...DEFAULT_HOTKEYS, prev: "Ctrl+Alt" });
    expect(bad.ok).toBe(false);
    expect(bad.field).toBe("prev");
    expect(bad.error).toContain("格式无效");

    const dup = validateHotkeys({ ...DEFAULT_HOTKEYS, like: "ctrl+alt+right" });
    expect(dup.ok).toBe(false);
    expect(dup.field).toBe("like");
    expect(dup.error).toContain("下一首");
    expect(dup.error).toContain("冲突");
  });

  it("disabled hotkeys tolerate empty bindings but still reject malformed chords", () => {
    const empty = validateHotkeys({
      enabled: false,
      toggle_play: "",
      prev: "",
      next: "",
      like: "",
    });
    expect(empty.ok).toBe(true);

    const malformed = validateHotkeys({ ...DEFAULT_HOTKEYS, enabled: false, like: "L" });
    expect(malformed.ok).toBe(false);
    expect(malformed.field).toBe("like");
  });
});

describe("settings · sanitizeSettings", () => {
  it("sanitizes untrusted input back to canonical form", () => {
    const clean = sanitizeSettings({
      visual_style: "ocean",
      theme: "deep",
      salon_member: "singer",
      accent: "#12ab34",
      panel_alpha: 0.2,
      time_of_day: "sunset",
      weather: "starry",
      auto_dive: false,
      motion: "vivid",
      freeze_on_blur: false,
      sidebar_modules: ["settings", "daily", "daily", "bogus" as never],
      quality: "lossless",
      audio_exclusive: true,
      audio_device: "  wasapi/{dac-1}  ",
      replaygain_mode: "album",
      replaygain_preamp_db: 2.5,
      replaygain_prevent_clip: false,
      playback_speed: 1.25,
      keep_speed_on_track_change: true,
      continuous_play: true,
      lyric_phonetic_mode: "ruby",
      spectrum_mode: "bar",
      download_dir: "  D:\\Music\\FNCM  ",
      hotkeys: { enabled: false, toggle_play: " ctrl+alt+space ", prev: "Ctrl+Alt+Left", next: "Ctrl+Alt+Right", like: "Ctrl+Alt+L" },
      show_perf_overlay: true,
    });
    expect(clean.visual_style).toBe("ocean");
    expect(clean.theme).toBe("deep");
    expect(clean.salon_member).toBe("singer");
    expect(clean.accent).toBe("#12AB34");
    expect(clean.panel_alpha).toBe(0.55);
    expect(clean.sidebar_modules).toEqual(["daily", "settings"]);
    expect(clean.download_dir).toBe("D:\\Music\\FNCM");
    expect(clean.hotkeys.enabled).toBe(false);
    expect(clean.hotkeys.toggle_play).toBe("ctrl+alt+space");
    expect(clean.audio_exclusive).toBe(true);
    expect(clean.audio_device).toBe("wasapi/{dac-1}");
    expect(clean.lyric_phonetic_mode).toBe("ruby");
    expect(clean.spectrum_mode).toBe("bar");
    expect(DEFAULT_SETTINGS.spectrum_mode).toBe("both");
    expect(sanitizeSettings({ lyric_phonetic_mode: "invalid" as never }).lyric_phonetic_mode).toBe("auto");
    expect(sanitizeSettings({ spectrum_mode: "pulse" as never }).spectrum_mode).toBe("both");
    expect(sanitizeSettings({ spectrum_mode: "cover" }).spectrum_mode).toBe("cover");
    expect(sanitizeSettings({ spectrum_mode: "off" }).spectrum_mode).toBe("off");
    expect(sanitizeSettings({}).spectrum_mode).toBe("both");
    expect(clean.replaygain_mode).toBe("album");
    expect(clean.replaygain_preamp_db).toBe(2.5);
    expect(clean.replaygain_prevent_clip).toBe(false);
    expect(clean.playback_speed).toBe(1.25);
    expect(clean.keep_speed_on_track_change).toBe(true);
    expect(clean.continuous_play).toBe(true);
    expect(clean.show_perf_overlay).toBe(true);
    expect(normalizeAudioDeviceId("AUTO")).toBe("auto");
    expect(normalizeAudioDeviceId("  ")).toBe("auto");
    expect(normalizeAudioDeviceId("wasapi/{bad}\n")).toBe("auto");
    expect(clampPlaybackSpeed(0.2)).toBe(0.5);
    expect(clampPlaybackSpeed(3.0)).toBe(2.0);
    expect(clampPlaybackSpeed(Number.NaN)).toBe(1.0);
    expect(clampReplayGainPreamp(20)).toBe(12.0);
    expect(clampReplayGainPreamp(-18)).toBe(-12.0);
    expect(formatPlaybackSpeed(1.0)).toBe("1.0x");
    expect(formatPlaybackSpeed(1.25)).toBe("1.25x");
  });

  it("falls back to defaults for invalid enums and empty module lists", () => {
    const clean = sanitizeSettings({
      visual_style: "glass3d" as never,
      theme: "neon" as never,
      salon_member: "paimon" as never,
      accent: "not-a-color",
      panel_alpha: Number.NaN,
      time_of_day: "midnight" as never,
      weather: "snow" as never,
      motion: "turbo" as never,
      spectrum_mode: "strobe" as never,
      quality: "8k" as never,
      sidebar_modules: [],
    });
    expect(clean.visual_style).toBe("flat");
    expect(clean.theme).toBe("shallows");
    expect(clean.salon_member).toBe("usher");
    expect(clean.accent).toBe("");
    expect(clean.panel_alpha).toBe(0.78);
    expect(clean.time_of_day).toBe("auto");
    expect(clean.weather).toBe("clear");
    expect(clean.motion).toBe("ripple");
    expect(clean.spectrum_mode).toBe("both");
    expect(clean.quality).toBe("jymaster");
    expect(clean.sidebar_modules).toEqual(DEFAULT_SETTINGS.sidebar_modules);
  });

  it("validates, clamps and defaults all 8 spectrum DSP parameters", () => {
    // Missing legacy fields fall back to exact contract defaults
    const legacy = sanitizeSettings({});
    expect(extractSpectrumParams(legacy)).toEqual(DEFAULT_SPECTRUM_PARAMS);
    expect(DEFAULT_SPECTRUM_PARAMS).toEqual({
      spectrum_algorithm: "power",
      spectrum_gamma: 1.85,
      spectrum_floor: 0.08,
      spectrum_tilt: 0.0,
      spectrum_bass_boost: 7.0,
      spectrum_release_ms: 75,
      spectrum_gain: 1.25,
      spectrum_smooth3tap: false,
    });

    // Boundary clamps & NaN fallbacks
    expect(clampSpectrumGamma(0.1)).toBe(0.6);
    expect(clampSpectrumGamma(5.0)).toBe(3.2);
    expect(clampSpectrumGamma(Number.NaN)).toBe(1.85);

    expect(clampSpectrumFloor(-0.2)).toBe(0.0);
    expect(clampSpectrumFloor(0.9)).toBe(0.3);
    expect(clampSpectrumFloor(Number.NaN)).toBe(0.08);

    expect(clampSpectrumTilt(-10)).toBe(-3.0);
    expect(clampSpectrumTilt(9.9)).toBe(4.0);
    expect(clampSpectrumTilt(-0)).toBe(0);
    expect(clampSpectrumTilt(Number.NaN)).toBe(0.0);

    expect(clampSpectrumBassBoost(-2)).toBe(0.0);
    expect(clampSpectrumBassBoost(25)).toBe(14.0);
    expect(clampSpectrumBassBoost(Number.NaN)).toBe(7.0);

    expect(clampSpectrumReleaseMs(5)).toBe(30);
    expect(clampSpectrumReleaseMs(500)).toBe(220);
    expect(clampSpectrumReleaseMs(84.6)).toBe(85);
    expect(clampSpectrumReleaseMs(Number.NaN)).toBe(75);

    expect(clampSpectrumGain(0.1)).toBe(0.6);
    expect(clampSpectrumGain(9.0)).toBe(2.4);
    expect(clampSpectrumGain(Number.NaN)).toBe(1.25);

    const custom = sanitizeSpectrumParams({
      spectrum_algorithm: "punch",
      spectrum_gamma: 2.35,
      spectrum_floor: 0.12,
      spectrum_tilt: 1.5,
      spectrum_bass_boost: 10.5,
      spectrum_release_ms: 95,
      spectrum_gain: 1.6,
      spectrum_smooth3tap: true,
    });
    expect(custom).toEqual({
      spectrum_algorithm: "punch",
      spectrum_gamma: 2.35,
      spectrum_floor: 0.12,
      spectrum_tilt: 1.5,
      spectrum_bass_boost: 10.5,
      spectrum_release_ms: 95,
      spectrum_gain: 1.6,
      spectrum_smooth3tap: true,
    });
    expect(spectrumParamsEqual(custom, { ...custom })).toBe(true);
    expect(spectrumParamsEqual(custom, DEFAULT_SPECTRUM_PARAMS)).toBe(false);

    // Invalid enum falls back to "power"
    expect(
      sanitizeSpectrumParams({ spectrum_algorithm: "wavelet" as never }).spectrum_algorithm
    ).toBe("power");
    expect(sanitizeSpectrumParams({ spectrum_algorithm: "linear" }).spectrum_algorithm).toBe(
      "linear"
    );
  });

  it("defaults, falls back, and sanitizes fps_cap_30 boolean", () => {
    expect(DEFAULT_SETTINGS.fps_cap_30).toBe(false);
    expect(sanitizeSettings({}).fps_cap_30).toBe(false);
    expect(sanitizeSettings({ fps_cap_30: undefined }).fps_cap_30).toBe(false);
    expect(sanitizeSettings({ fps_cap_30: true }).fps_cap_30).toBe(true);
    expect(sanitizeSettings({ fps_cap_30: false }).fps_cap_30).toBe(false);
    expect(sanitizeSettings({ fps_cap_30: 1 as never }).fps_cap_30).toBe(true);
    expect(sanitizeSettings({ fps_cap_30: 0 as never }).fps_cap_30).toBe(false);
  });
});
