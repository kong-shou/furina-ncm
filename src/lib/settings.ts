import type { MotionTier, TimeOfDay, WaterTheme, WeatherKind } from "../engine/OceanEngine";
import { sanitizeEqConfig } from "./eq";
import { clampLyricOffset } from "./lyricOffset";
import {
  DEFAULT_FADE_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_SPECTRUM_PARAMS,
  QUALITY_CYCLE,
  SALON_MEMBER_IDS,
  SIDEBAR_MODULE_IDS,
  type AppSettings,
  type FadeConfig,
  type HotkeySettings,
  type LyricPhoneticMode,
  type QualityLevel,
  type ReplayGainMode,
  type SalonMemberId,
  type SidebarModuleId,
  type SpectrumAlgorithm,
  type SpectrumMode,
  type SpectrumParams,
  type TimePreset,
  type VisualStyle,
} from "./models";

/** Resolve the automatic time-of-day preset from the local wall clock. */
export function resolveAutoTime(now: Date = new Date()): TimeOfDay {
  const h = now.getHours();
  if (h < 5) return "night";
  if (h < 8) return "dawn";
  if (h < 17) return "day";
  if (h < 19) return "sunset";
  return "night";
}

export function effectiveTimeOfDay(settings: AppSettings, now: Date = new Date()): TimeOfDay {
  return settings.time_of_day === "auto" ? resolveAutoTime(now) : settings.time_of_day;
}

/**
 * Auto-dive: when time follows the clock (`auto`) and `auto_dive` is on, sunset/night
 * automatically submerge into the deep theme; otherwise the explicit theme wins.
 */
export function effectiveTheme(settings: AppSettings, now: Date = new Date()): WaterTheme {
  if (settings.auto_dive && settings.time_of_day === "auto") {
    const t = resolveAutoTime(now);
    if (t === "sunset" || t === "night") return "deep";
  }
  return settings.theme === "deep" ? "deep" : "shallows";
}

/** Accepts `#RRGGBB` / `RRGGBB`; returns canonical uppercase `#RRGGBB` or `""`. */
export function normalizeAccent(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const hex = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-fA-F]{6}$/.test(hex)) return `#${hex.toUpperCase()}`;
  return "";
}

export function clampPanelAlpha(value: number): number {
  if (!Number.isFinite(value)) return 0.78;
  return Math.min(1, Math.max(0.55, Math.round(value * 100) / 100));
}

export const PLAYBACK_SPEED_PRESETS = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5] as const;

export function clampPlaybackSpeed(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1.0;
  return Math.round(Math.min(2.0, Math.max(0.5, value)) * 100) / 100;
}

export function clampReplayGainPreamp(value: number): number {
  if (!Number.isFinite(value)) return 0.0;
  return Math.round(Math.min(12.0, Math.max(-12.0, value)) * 10) / 10;
}

export const FADE_MS_MIN = 0;
export const FADE_MS_MAX = 3000;

export function clampFadeMs(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(FADE_MS_MAX, Math.max(FADE_MS_MIN, value)));
}

export function extractFadeConfig(
  settings: Pick<
    AppSettings,
    | "fade_play_pause_enabled"
    | "fade_play_pause_ms"
    | "fade_track_switch_enabled"
    | "fade_track_switch_ms"
  >
): FadeConfig {
  return {
    play_pause_enabled: Boolean(settings.fade_play_pause_enabled),
    play_pause_ms: clampFadeMs(settings.fade_play_pause_ms, DEFAULT_FADE_CONFIG.play_pause_ms),
    track_switch_enabled: Boolean(settings.fade_track_switch_enabled),
    track_switch_ms: clampFadeMs(
      settings.fade_track_switch_ms,
      DEFAULT_FADE_CONFIG.track_switch_ms
    ),
  };
}

export function fadeConfigEqual(a: FadeConfig, b: FadeConfig): boolean {
  return (
    a.play_pause_enabled === b.play_pause_enabled &&
    a.play_pause_ms === b.play_pause_ms &&
    a.track_switch_enabled === b.track_switch_enabled &&
    a.track_switch_ms === b.track_switch_ms
  );
}

export function formatPlaybackSpeed(rate: number): string {
  const clean = clampPlaybackSpeed(rate);
  if (Math.abs(clean - Math.round(clean * 10) / 10) < 0.001) {
    return `${clean.toFixed(1)}x`;
  }
  return `${clean.toFixed(2)}x`;
}

/**
 * 歌词全局偏移归一化入口（复用 `clampLyricOffset`）。
 *
 * `lyricOffsetMs` **不进** `AppSettings` payload：后端 Settings 的归一化是显式字段白名单，
 * `sanitizeSettings` 同样是白名单，任何混进 Settings 的 `lyricOffsetMs` 都会被丢弃。
 * 真值存放在 player store + localStorage，这个函数只给需要防御性清洗的调用方复用。
 */
export function normalizeLyricOffsetMs(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return clampLyricOffset(num);
}

/** Normalize untrusted audio output device ID (mirrors Rust `normalize_audio_device_id`). */
export function normalizeAudioDeviceId(input: string | null | undefined): string {
  const raw = String(input ?? "");
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return "auto";
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto" || trimmed.length > 256) {
    return "auto";
  }
  return trimmed;
}

const MODIFIER_CANON: Record<string, string> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  win: "Win",
  super: "Win",
  meta: "Win",
};

const NAMED_KEYS: Record<string, string> = {
  space: "Space",
  spacebar: "Space",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
  delete: "Delete",
  backspace: "Backspace",
  escape: "Escape",
  esc: "Escape",
};

/**
 * Parse & canonicalize a global hotkey chord such as `"ctrl+alt+space"` →
 * `"Ctrl+Alt+Space"`. Requires at least one modifier and exactly one main key.
 * Returns `null` for invalid input.
 */
export function normalizeHotkeyChord(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const mods: string[] = [];
  let key: string | null = null;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const lower = part.toLowerCase();
    const mod = MODIFIER_CANON[lower];
    if (mod) {
      if (i === parts.length - 1) return null; // modifier cannot be the main key
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    // Main key must be the final token, only one allowed.
    if (i !== parts.length - 1 || key !== null) return null;
    const named = NAMED_KEYS[lower];
    if (named) {
      key = named;
    } else if (/^[a-z]$/.test(lower)) {
      key = lower.toUpperCase();
    } else if (/^[0-9]$/.test(lower)) {
      key = lower;
    } else if (/^f([1-9]|1[0-2])$/.test(lower)) {
      key = lower.toUpperCase();
    } else {
      return null;
    }
  }

  if (mods.length === 0 || !key) return null;
  const order = ["Ctrl", "Alt", "Shift", "Win"];
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...mods, key].join("+");
}

export type HotkeyField = "toggle_play" | "prev" | "next" | "like";

export const HOTKEY_FIELDS: { key: HotkeyField; label: string; hint: string }[] = [
  { key: "toggle_play", label: "播放 / 暂停", hint: "全局切换播放状态" },
  { key: "prev", label: "上一首", hint: "切换到队列上一首" },
  { key: "next", label: "下一首", hint: "切换到队列下一首" },
  { key: "like", label: "红心", hint: "切换当前曲目喜欢状态" },
];

export interface HotkeyValidation {
  ok: boolean;
  field?: HotkeyField;
  error?: string;
  normalized?: HotkeySettings;
}

/** Validate all four bindings + detect duplicate chords. */
export function validateHotkeys(bindings: HotkeySettings): HotkeyValidation {
  const normalized: HotkeySettings = { ...bindings };
  const seen = new Map<string, HotkeyField>();
  for (const field of HOTKEY_FIELDS) {
    const value = bindings[field.key];
    if (!bindings.enabled && !value.trim()) {
      normalized[field.key] = "";
      continue;
    }
    if (!value.trim()) {
      return { ok: false, field: field.key, error: `${field.label}快捷键不能为空` };
    }
    const canon = normalizeHotkeyChord(value);
    if (!canon) {
      return {
        ok: false,
        field: field.key,
        error: `${field.label}格式无效，需至少一个修饰键 + 主键（如 Ctrl+Alt+Space）`,
      };
    }
    const dup = seen.get(canon);
    if (dup) {
      return { ok: false, field: field.key, error: `${field.label}与「${HOTKEY_FIELDS.find((f) => f.key === dup)?.label}」快捷键冲突` };
    }
    seen.set(canon, field.key);
    normalized[field.key] = canon;
  }
  return { ok: true, normalized };
}

export const ACCENT_PRESETS: { name: string; value: string }[] = [
  { name: "枫丹蓝", value: "#1677E6" },
  { name: "海渊青", value: "#1F8FA8" },
  { name: "晨露青", value: "#1B9E8B" },
  { name: "蔷薇红", value: "#C9587A" },
  { name: "香槟金", value: "#A8823F" },
];

const VALID_STYLES = ["flat", "ocean"] as const;
const VALID_THEMES = ["shallows", "deep"] as const;
const VALID_TIMES: TimePreset[] = ["auto", "dawn", "day", "sunset", "night"];
const VALID_WEATHERS: WeatherKind[] = ["clear", "cloudy", "rain", "starry"];
const VALID_MOTIONS: MotionTier[] = ["calm", "ripple", "vivid"];
const VALID_REPLAYGAIN: ReplayGainMode[] = ["no", "track", "album"];
const VALID_PHONETIC_MODES: LyricPhoneticMode[] = ["off", "auto", "ruby", "romaji"];
const VALID_SPECTRUM_MODES: SpectrumMode[] = ["both", "cover", "bar", "off"];
const VALID_SPECTRUM_ALGORITHMS: SpectrumAlgorithm[] = ["linear", "power", "punch"];

function clampFloat(
  value: number,
  min: number,
  max: number,
  fallback: number,
  decimals: number
): number {
  if (!Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(clamped * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clampSpectrumGamma(value: number): number {
  return clampFloat(value, 0.6, 3.2, DEFAULT_SPECTRUM_PARAMS.spectrum_gamma, 2);
}

export function clampSpectrumFloor(value: number): number {
  return clampFloat(value, 0.0, 0.3, DEFAULT_SPECTRUM_PARAMS.spectrum_floor, 2);
}

export function clampSpectrumTilt(value: number): number {
  return clampFloat(value, -3.0, 4.0, DEFAULT_SPECTRUM_PARAMS.spectrum_tilt, 1);
}

export function clampSpectrumBassBoost(value: number): number {
  return clampFloat(value, 0.0, 14.0, DEFAULT_SPECTRUM_PARAMS.spectrum_bass_boost, 1);
}

export function clampSpectrumReleaseMs(value: number): number {
  return clampFloat(value, 30, 220, DEFAULT_SPECTRUM_PARAMS.spectrum_release_ms, 0);
}

export function clampSpectrumGain(value: number): number {
  return clampFloat(value, 0.6, 2.4, DEFAULT_SPECTRUM_PARAMS.spectrum_gain, 2);
}

export function sanitizeSpectrumParams(input: Partial<SpectrumParams>): SpectrumParams {
  const merged: SpectrumParams = { ...DEFAULT_SPECTRUM_PARAMS, ...input };
  const spectrum_algorithm: SpectrumAlgorithm = VALID_SPECTRUM_ALGORITHMS.includes(
    merged.spectrum_algorithm
  )
    ? merged.spectrum_algorithm
    : DEFAULT_SPECTRUM_PARAMS.spectrum_algorithm;
  return {
    spectrum_algorithm,
    spectrum_gamma: clampSpectrumGamma(merged.spectrum_gamma),
    spectrum_floor: clampSpectrumFloor(merged.spectrum_floor),
    spectrum_tilt: clampSpectrumTilt(merged.spectrum_tilt),
    spectrum_bass_boost: clampSpectrumBassBoost(merged.spectrum_bass_boost),
    spectrum_release_ms: clampSpectrumReleaseMs(merged.spectrum_release_ms),
    spectrum_gain: clampSpectrumGain(merged.spectrum_gain),
    spectrum_smooth3tap: Boolean(merged.spectrum_smooth3tap),
  };
}

export function extractSpectrumParams(
  settings: Pick<AppSettings, keyof SpectrumParams>
): SpectrumParams {
  return sanitizeSpectrumParams({
    spectrum_algorithm: settings.spectrum_algorithm,
    spectrum_gamma: settings.spectrum_gamma,
    spectrum_floor: settings.spectrum_floor,
    spectrum_tilt: settings.spectrum_tilt,
    spectrum_bass_boost: settings.spectrum_bass_boost,
    spectrum_release_ms: settings.spectrum_release_ms,
    spectrum_gain: settings.spectrum_gain,
    spectrum_smooth3tap: settings.spectrum_smooth3tap,
  });
}

export function spectrumParamsEqual(a: SpectrumParams, b: SpectrumParams): boolean {
  return (
    a.spectrum_algorithm === b.spectrum_algorithm &&
    a.spectrum_gamma === b.spectrum_gamma &&
    a.spectrum_floor === b.spectrum_floor &&
    a.spectrum_tilt === b.spectrum_tilt &&
    a.spectrum_bass_boost === b.spectrum_bass_boost &&
    a.spectrum_release_ms === b.spectrum_release_ms &&
    a.spectrum_gain === b.spectrum_gain &&
    a.spectrum_smooth3tap === b.spectrum_smooth3tap
  );
}

/** Validate + normalize untrusted settings input (mirrors Rust `AppSettings::sanitize`). */
export function sanitizeSettings(input: Partial<AppSettings>): AppSettings {
  const merged: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...input,
    hotkeys: { ...DEFAULT_SETTINGS.hotkeys, ...(input.hotkeys ?? {}) },
  };
  const visual_style: VisualStyle = (VALID_STYLES as readonly string[]).includes(merged.visual_style)
    ? merged.visual_style
    : "flat";
  const theme: WaterTheme = (VALID_THEMES as readonly string[]).includes(merged.theme)
    ? merged.theme
    : "shallows";
  const salon_member: SalonMemberId = (SALON_MEMBER_IDS as readonly string[]).includes(
    merged.salon_member
  )
    ? merged.salon_member
    : "usher";
  const time_of_day: TimePreset = VALID_TIMES.includes(merged.time_of_day) ? merged.time_of_day : "auto";
  const weather: WeatherKind = VALID_WEATHERS.includes(merged.weather) ? merged.weather : "clear";
  const motion: MotionTier = VALID_MOTIONS.includes(merged.motion) ? merged.motion : "ripple";
  const quality: QualityLevel = QUALITY_CYCLE.includes(merged.quality)
    ? merged.quality
    : "jymaster";
  const replaygain_mode: ReplayGainMode = VALID_REPLAYGAIN.includes(merged.replaygain_mode)
    ? merged.replaygain_mode
    : "no";
  const lyric_phonetic_mode: LyricPhoneticMode = VALID_PHONETIC_MODES.includes(
    merged.lyric_phonetic_mode
  )
    ? merged.lyric_phonetic_mode
    : "auto";
  const spectrum_mode: SpectrumMode = VALID_SPECTRUM_MODES.includes(merged.spectrum_mode)
    ? merged.spectrum_mode
    : "both";
  const spectrum_params = sanitizeSpectrumParams(merged);
  const modules = Array.from(new Set(merged.sidebar_modules ?? [])).filter(
    (m): m is SidebarModuleId => (SIDEBAR_MODULE_IDS as readonly string[]).includes(m)
  );
  const canonical = SIDEBAR_MODULE_IDS.filter((m) => modules.includes(m));
  const sidebar_modules: SidebarModuleId[] =
    canonical.length > 0 ? canonical : [...SIDEBAR_MODULE_IDS];
  return {
    visual_style,
    theme,
    salon_member,
    accent: normalizeAccent(merged.accent),
    panel_alpha: clampPanelAlpha(merged.panel_alpha),
    time_of_day,
    weather,
    auto_dive: Boolean(merged.auto_dive),
    motion,
    freeze_on_blur: Boolean(merged.freeze_on_blur),
    fps_cap_30: Boolean(merged.fps_cap_30),
    sidebar_modules,
    quality,
    audio_exclusive: Boolean(merged.audio_exclusive),
    audio_device: normalizeAudioDeviceId(merged.audio_device),
    eq: sanitizeEqConfig(merged.eq),
    replaygain_mode,
    replaygain_preamp_db: clampReplayGainPreamp(merged.replaygain_preamp_db),
    replaygain_prevent_clip: merged.replaygain_prevent_clip !== false,
    playback_speed: clampPlaybackSpeed(merged.playback_speed),
    keep_speed_on_track_change: Boolean(merged.keep_speed_on_track_change),
    continuous_play: Boolean(merged.continuous_play),
    fade_play_pause_enabled: merged.fade_play_pause_enabled !== false,
    fade_play_pause_ms: clampFadeMs(merged.fade_play_pause_ms, DEFAULT_FADE_CONFIG.play_pause_ms),
    fade_track_switch_enabled: merged.fade_track_switch_enabled !== false,
    fade_track_switch_ms: clampFadeMs(
      merged.fade_track_switch_ms,
      DEFAULT_FADE_CONFIG.track_switch_ms
    ),
    lyric_phonetic_mode,
    download_dir: String(merged.download_dir ?? "").trim(),
    hotkeys: {
      enabled: Boolean(merged.hotkeys.enabled),
      toggle_play: String(merged.hotkeys.toggle_play ?? "").trim(),
      prev: String(merged.hotkeys.prev ?? "").trim(),
      next: String(merged.hotkeys.next ?? "").trim(),
      like: String(merged.hotkeys.like ?? "").trim(),
    },
    show_perf_overlay: Boolean(merged.show_perf_overlay),
    spectrum_mode,
    ...spectrum_params,
  };
}

/** Apply appearance-related settings to the DOM (CSS custom properties). Safe in Node tests. */
export function applyAppearanceToDocument(settings: Pick<AppSettings, "accent" | "panel_alpha">): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const accent = normalizeAccent(settings.accent);
  if (accent) root.style.setProperty("--user-accent", accent);
  else root.style.removeProperty("--user-accent");
  // panel_alpha 0.78 is the token default → let each theme keep its own resting alpha.
  if (Math.abs(settings.panel_alpha - 0.78) < 0.005) {
    root.style.removeProperty("--user-surface-alpha");
  } else {
    root.style.setProperty("--user-surface-alpha", String(clampPanelAlpha(settings.panel_alpha)));
  }
}
