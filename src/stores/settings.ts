import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { requestThemeSwitch } from "../components/OceanBackdrop";
import { isTauri } from "../lib/env";
import {
  DEFAULT_SETTINGS,
  type ApoImportResult,
  type AppSettings,
  type AudioDeviceInfo,
  type AudioDeviceListSnapshot,
  type EqConfig,
  type FadeConfig,
  type HotkeySettings,
} from "../lib/models";
import { parseEqualizerApoPreset, sanitizeEqConfig } from "../lib/eq";
import {
  applyAppearanceToDocument,
  clampFadeMs,
  effectiveTheme,
  effectiveTimeOfDay,
  extractFadeConfig,
  extractSpectrumParams,
  normalizeAudioDeviceId,
  sanitizeSettings,
  spectrumParamsEqual,
  validateHotkeys,
} from "../lib/settings";
import { pushSpectrumParams } from "../lib/spectrumBridge";
import { setGlobalMaxFps } from "../lib/rafScheduler";
import { useUiStore } from "./ui";

const DEMO_DEVICE_CATALOG: { id: string; label: string; driver: string; is_auto: boolean }[] = [
  { id: "auto", label: "系统默认音频设备（自动）", driver: "auto", is_auto: true },
  {
    id: "wasapi/{demo-speakers}",
    label: "扬声器 (Realtek(R) Audio)",
    driver: "wasapi",
    is_auto: false,
  },
  {
    id: "wasapi/{demo-dac}",
    label: "耳机 (FiiO KA13 USB DAC)",
    driver: "wasapi",
    is_auto: false,
  },
];

function buildDemoDeviceSnapshot(
  preferredRaw: string,
  audioExclusive: boolean
): AudioDeviceListSnapshot {
  const preferred = normalizeAudioDeviceId(preferredRaw);
  const exists = DEMO_DEVICE_CATALOG.some((d) => d.id === preferred);
  const active = exists ? preferred : "auto";
  const notice = exists
    ? null
    : "未检测到所选音频输出设备（可能已拔出），已自动回退到系统默认设备。";
  const devices: AudioDeviceInfo[] = DEMO_DEVICE_CATALOG.map((d) => ({
    ...d,
    is_active: d.id === active,
    is_preferred: d.id === preferred,
  }));
  const activeLabel =
    devices.find((d) => d.id === active)?.label ?? "系统默认音频设备（自动）";
  return {
    mpv_loaded: false,
    preferred_device: preferred,
    active_device: active,
    active_device_label: activeLabel,
    audio_exclusive: audioExclusive,
    fallback_notice: notice,
    devices,
  };
}

interface SettingsState extends AppSettings {
  hydrated: boolean;
  saving: boolean;
  /** Local-clock ms of last successful save; 0 = not saved this session. */
  savedAt: number;
  error: string | null;
  audioDevices: AudioDeviceInfo[];
  activeAudioDevice: string;
  activeAudioDeviceLabel: string;
  audioFallbackNotice: string | null;
  audioDevicesLoading: boolean;
  eqBusy: boolean;
  eqImportMessage: string | null;
  eqImportError: string | null;
  hydrate: () => Promise<void>;
  update: (
    patch: Partial<AppSettings>,
    opts?: { animateTheme?: boolean; skipRuntime?: boolean }
  ) => void;
  save: () => Promise<boolean>;
  reset: (keepDirectory?: boolean) => Promise<void>;
  refreshAudioDevices: () => Promise<AudioDeviceListSnapshot | null>;
  selectAudioDevice: (deviceId: string) => Promise<AudioDeviceListSnapshot | null>;
  updateEq: (next: EqConfig, opts?: { immediate?: boolean }) => void;
  importEqApoFile: () => Promise<void>;
  importEqApoText: (raw: string, name?: string) => Promise<boolean>;
  setFadeConfig: (
    patch: Partial<
      Pick<
        AppSettings,
        | "fade_play_pause_enabled"
        | "fade_play_pause_ms"
        | "fade_track_switch_enabled"
        | "fade_track_switch_ms"
      >
    >
  ) => Promise<void>;
}

function settingsPayload(state: SettingsState): AppSettings {
  return {
    visual_style: state.visual_style,
    theme: state.theme,
    salon_member: state.salon_member,
    accent: state.accent,
    panel_alpha: state.panel_alpha,
    time_of_day: state.time_of_day,
    weather: state.weather,
    auto_dive: state.auto_dive,
    motion: state.motion,
    freeze_on_blur: state.freeze_on_blur,
    fps_cap_30: state.fps_cap_30,
    sidebar_modules: [...state.sidebar_modules],
    quality: state.quality,
    audio_exclusive: state.audio_exclusive,
    audio_device: state.audio_device,
    eq: sanitizeEqConfig(state.eq),
    replaygain_mode: state.replaygain_mode,
    replaygain_preamp_db: state.replaygain_preamp_db,
    replaygain_prevent_clip: state.replaygain_prevent_clip,
    playback_speed: state.playback_speed,
    keep_speed_on_track_change: state.keep_speed_on_track_change,
    continuous_play: state.continuous_play,
    fade_play_pause_enabled: state.fade_play_pause_enabled,
    fade_play_pause_ms: state.fade_play_pause_ms,
    fade_track_switch_enabled: state.fade_track_switch_enabled,
    fade_track_switch_ms: state.fade_track_switch_ms,
    lyric_phonetic_mode: state.lyric_phonetic_mode,
    download_dir: state.download_dir,
    hotkeys: { ...state.hotkeys },
    show_perf_overlay: state.show_perf_overlay,
    spectrum_mode: state.spectrum_mode,
    spectrum_algorithm: state.spectrum_algorithm,
    spectrum_gamma: state.spectrum_gamma,
    spectrum_floor: state.spectrum_floor,
    spectrum_tilt: state.spectrum_tilt,
    spectrum_bass_boost: state.spectrum_bass_boost,
    spectrum_release_ms: state.spectrum_release_ms,
    spectrum_gain: state.spectrum_gain,
    spectrum_smooth3tap: state.spectrum_smooth3tap,
  };
}

function mergeLoaded(raw: Partial<AppSettings> | null | undefined): AppSettings {
  if (!raw) return { ...DEFAULT_SETTINGS, hotkeys: { ...DEFAULT_SETTINGS.hotkeys } };
  return sanitizeSettings(raw);
}

/** Apply runtime side effects (CSS vars + ocean/UI store mirrors). */
export function applySettingsRuntime(
  settings: AppSettings,
  opts: { animateTheme?: boolean } = {}
): void {
  applyAppearanceToDocument(settings);
  const ui = useUiStore.getState();
  const time = effectiveTimeOfDay(settings);
  const theme = effectiveTheme(settings);
  ui.setVisualStyle(settings.visual_style);
  ui.setSalonMember(settings.salon_member);
  ui.setFreezeOnBlur(settings.freeze_on_blur);
  ui.setTimeOfDay(time);
  ui.setWeather(settings.weather);
  ui.setMotion(settings.motion);
  setGlobalMaxFps(settings.fps_cap_30 ? 30 : null);
  if (opts.animateTheme && ui.theme !== theme) {
    requestThemeSwitch(theme);
  } else {
    ui.setTheme(theme);
  }
}

let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let eqPushTimer: ReturnType<typeof setTimeout> | null = null;
// Bumped on reset so responses from saves/EQ pushes started before the reset
// cannot overwrite the freshly restored defaults in the store.
let settingsEpoch = 0;

function clearPendingSettingsTimers(): void {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  if (eqPushTimer) {
    clearTimeout(eqPushTimer);
    eqPushTimer = null;
  }
}

function scheduleAutoSave(getState: () => SettingsState): void {
  if (!isTauri()) return;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    void getState().save();
  }, 450);
}

export const useSettingsStore = create<SettingsState>((set, get) => {
  const initialDemoSnap = buildDemoDeviceSnapshot(
    DEFAULT_SETTINGS.audio_device,
    DEFAULT_SETTINGS.audio_exclusive
  );
  return {
    ...DEFAULT_SETTINGS,
    hotkeys: { ...DEFAULT_SETTINGS.hotkeys },
    hydrated: false,
    saving: false,
    savedAt: 0,
    error: null,
    audioDevices: initialDemoSnap.devices,
    activeAudioDevice: initialDemoSnap.active_device,
    activeAudioDeviceLabel: initialDemoSnap.active_device_label,
    audioFallbackNotice: null,
    audioDevicesLoading: false,
    eqBusy: false,
    eqImportMessage: null,
    eqImportError: null,

    hydrate: async () => {
      if (isTauri()) {
        try {
          const loaded = await invoke<AppSettings>("get_settings");
          const merged = mergeLoaded(loaded);
          set({ ...merged, hydrated: true, error: null });
          applySettingsRuntime(merged);
          void pushSpectrumParams(extractSpectrumParams(merged));
          void get().refreshAudioDevices();
          return;
        } catch {
          // fall through to defaults (browser-like preview)
        }
      }
      const payload = settingsPayload(get());
      const demoSnap = buildDemoDeviceSnapshot(payload.audio_device, payload.audio_exclusive);
      set({
        hydrated: true,
        audioDevices: demoSnap.devices,
        activeAudioDevice: demoSnap.active_device,
        activeAudioDeviceLabel: demoSnap.active_device_label,
        audioFallbackNotice: demoSnap.fallback_notice,
      });
      applySettingsRuntime(payload);
      void pushSpectrumParams(extractSpectrumParams(payload));
    },

    update: (patch, opts = {}) => {
      const prevState = get();
      const prevSpectrum = prevState.spectrum_mode;
      const prevSpectrumParams = extractSpectrumParams(prevState);
      const next = sanitizeSettings({ ...settingsPayload(prevState), ...patch });
      const nextSpectrumParams = extractSpectrumParams(next);
      set({ ...next, error: null });
      if (!opts.skipRuntime) {
        applySettingsRuntime(next, { animateTheme: opts.animateTheme });
      }
      if (!spectrumParamsEqual(prevSpectrumParams, nextSpectrumParams)) {
        void pushSpectrumParams(nextSpectrumParams);
      }
      // Phase 25: apply spectrum mode changes to the Rust capture host right away
      // (persisted through the normal save_settings path) instead of waiting for debounce.
      if (isTauri() && next.spectrum_mode !== prevSpectrum) {
        if (autoSaveTimer) {
          clearTimeout(autoSaveTimer);
          autoSaveTimer = null;
        }
        void get().save();
      } else {
        scheduleAutoSave(get);
      }
    },

    save: async () => {
      const state = get();
      const epoch = settingsEpoch;
      const payload = sanitizeSettings(settingsPayload(state));
      // Hotkeys must be valid when enabled; when disabled, blank bindings are tolerated.
      const check = validateHotkeys(payload.hotkeys);
      if (payload.hotkeys.enabled && !check.ok) {
        set({ error: check.error ?? "快捷键设置有误" });
        return false;
      }
      if (check.ok && check.normalized) {
        payload.hotkeys = check.normalized;
      }
      set({ saving: true, error: null });
      if (isTauri()) {
        try {
          const saved = await invoke<AppSettings>("save_settings", { settings: payload });
          if (epoch !== settingsEpoch) return true;
          const merged = mergeLoaded(saved);
          set({ ...merged, saving: false, savedAt: Date.now() });
          applyAppearanceToDocument(merged);
          setGlobalMaxFps(merged.fps_cap_30 ? 30 : null);
          return true;
        } catch (err) {
          if (epoch !== settingsEpoch) return false;
          const message = typeof err === "string" ? err : err instanceof Error ? err.message : "保存失败";
          set({ saving: false, error: message });
          return false;
        }
      }
      // Browser preview / demo mode: settings apply live for this session only.
      set({ ...payload, saving: false, savedAt: Date.now() });
      applySettingsRuntime(payload);
      return true;
    },

    reset: async (keepDirectory = false) => {
      // Drop any debounced save/EQ push captured before the reset, and invalidate
      // in-flight responses so they cannot resurrect pre-reset values.
      clearPendingSettingsTimers();
      settingsEpoch += 1;
      const epoch = settingsEpoch;
      set({ saving: false, eqBusy: false, eqImportError: null, eqImportMessage: null, error: null });
      if (isTauri()) {
        try {
          const defaults = await invoke<AppSettings>("reset_settings", { keepDirectory });
          if (epoch !== settingsEpoch) return;
          const merged = mergeLoaded(defaults);
          set({ ...merged, savedAt: Date.now(), error: null });
          applySettingsRuntime(merged);
          void pushSpectrumParams(extractSpectrumParams(merged));
          void get().refreshAudioDevices();
          return;
        } catch (err) {
          if (epoch !== settingsEpoch) return;
          const message = typeof err === "string" ? err : "恢复默认失败";
          set({ error: message });
          return;
        }
      }
      const currentDir = get().download_dir;
      const defaults: AppSettings = {
        ...DEFAULT_SETTINGS,
        hotkeys: { ...DEFAULT_SETTINGS.hotkeys },
        download_dir: keepDirectory ? currentDir : "",
      };
      const demoSnap = buildDemoDeviceSnapshot(defaults.audio_device, defaults.audio_exclusive);
      set({
        ...defaults,
        savedAt: Date.now(),
        error: null,
        audioDevices: demoSnap.devices,
        activeAudioDevice: demoSnap.active_device,
        activeAudioDeviceLabel: demoSnap.active_device_label,
        audioFallbackNotice: demoSnap.fallback_notice,
      });
      applySettingsRuntime(defaults);
      void pushSpectrumParams(extractSpectrumParams(defaults));
    },

    refreshAudioDevices: async () => {
      const epoch = settingsEpoch;
      if (!isTauri()) {
        const s = get();
        const snap = buildDemoDeviceSnapshot(s.audio_device, s.audio_exclusive);
        set({
          audioDevices: snap.devices,
          activeAudioDevice: snap.active_device,
          activeAudioDeviceLabel: snap.active_device_label,
          audioFallbackNotice: snap.fallback_notice,
          audioDevicesLoading: false,
        });
        return snap;
      }
      set({ audioDevicesLoading: true });
      try {
        const snap = await invoke<AudioDeviceListSnapshot>("list_audio_devices");
        if (epoch !== settingsEpoch) return null;
        set({
          audioDevices: snap.devices,
          activeAudioDevice: snap.active_device,
          activeAudioDeviceLabel: snap.active_device_label,
          audioFallbackNotice: snap.fallback_notice,
          audioDevicesLoading: false,
        });
        return snap;
      } catch {
        if (epoch === settingsEpoch) set({ audioDevicesLoading: false });
        return null;
      }
    },

    selectAudioDevice: async (deviceId: string) => {
      const epoch = settingsEpoch;
      const normalized = normalizeAudioDeviceId(deviceId);
      if (!isTauri()) {
        const snap = buildDemoDeviceSnapshot(normalized, get().audio_exclusive);
        set({
          audio_device: snap.preferred_device,
          audioDevices: snap.devices,
          activeAudioDevice: snap.active_device,
          activeAudioDeviceLabel: snap.active_device_label,
          audioFallbackNotice: snap.fallback_notice,
          savedAt: Date.now(),
        });
        return snap;
      }
      set({ audioDevicesLoading: true, error: null });
      try {
        const snap = await invoke<AudioDeviceListSnapshot>("set_audio_device", {
          deviceId: normalized,
        });
        if (epoch !== settingsEpoch) return null;
        set({
          audio_device: snap.preferred_device,
          audioDevices: snap.devices,
          activeAudioDevice: snap.active_device,
          activeAudioDeviceLabel: snap.active_device_label,
          audioFallbackNotice: snap.fallback_notice,
          audioDevicesLoading: false,
          savedAt: Date.now(),
        });
        return snap;
      } catch (err) {
        if (epoch !== settingsEpoch) return null;
        const message =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : "切换音频设备失败";
        set({ audioDevicesLoading: false, error: message });
        return null;
      }
    },

    updateEq: (next: EqConfig, opts = {}) => {
      const epoch = settingsEpoch;
      const clean = sanitizeEqConfig(next);
      set({ eq: clean, eqImportError: null, error: null });
      if (!isTauri()) {
        set({ savedAt: Date.now() });
        return;
      }
      const push = async () => {
        try {
          const applied = await invoke<EqConfig>("set_eq_config", { eq: clean });
          if (epoch !== settingsEpoch) return;
          set({ eq: sanitizeEqConfig(applied), savedAt: Date.now() });
        } catch (err) {
          if (epoch !== settingsEpoch) return;
          const message =
            typeof err === "string"
              ? err
              : err instanceof Error
                ? err.message
                : "应用 EQ 设置失败";
          set({ eqImportError: message });
        }
      };
      if (eqPushTimer) {
        clearTimeout(eqPushTimer);
        eqPushTimer = null;
      }
      if (opts.immediate) {
        void push();
      } else {
        eqPushTimer = setTimeout(() => {
          eqPushTimer = null;
          void push();
        }, 90);
      }
    },

    setFadeConfig: async (patch) => {
      const prev = get();
      const next = sanitizeSettings({ ...settingsPayload(prev), ...patch });
      set({ ...next, error: null });
      if (!isTauri()) {
        set({ savedAt: Date.now() });
        return;
      }
      const epoch = settingsEpoch;
      const fade = extractFadeConfig(next);
      try {
        const applied = await invoke<FadeConfig>("set_fade_config", {
          playPauseEnabled: fade.play_pause_enabled,
          playPauseMs: fade.play_pause_ms,
          trackSwitchEnabled: fade.track_switch_enabled,
          trackSwitchMs: fade.track_switch_ms,
        });
        if (epoch !== settingsEpoch) return;
        if (applied && typeof applied === "object") {
          set({
            fade_play_pause_enabled: Boolean(applied.play_pause_enabled),
            fade_play_pause_ms: clampFadeMs(applied.play_pause_ms, fade.play_pause_ms),
            fade_track_switch_enabled: Boolean(applied.track_switch_enabled),
            fade_track_switch_ms: clampFadeMs(applied.track_switch_ms, fade.track_switch_ms),
            savedAt: Date.now(),
          });
        }
      } catch (err) {
        if (epoch !== settingsEpoch) return;
        const message =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : "应用淡入淡出配置失败";
        set({ error: message });
      }
    },

    importEqApoFile: async () => {
      const epoch = settingsEpoch;
      if (!isTauri()) return;
      set({ eqBusy: true, eqImportError: null, eqImportMessage: null });
      try {
        const res = await invoke<ApoImportResult | null>("import_eq_apo_file");
        if (epoch !== settingsEpoch) return;
        if (!res) {
          set({ eqBusy: false });
          return;
        }
        const warnTail =
          res.warnings.length > 0 ? `（${res.warnings[0]}）` : "";
        set({
          eq: sanitizeEqConfig(res.config),
          eqBusy: false,
          eqImportMessage: `已导入「${res.config.preset_name}」：共 ${res.imported_filters} 个频段，已即时生效${warnTail}`,
          eqImportError: null,
          savedAt: Date.now(),
        });
      } catch (err) {
        if (epoch !== settingsEpoch) return;
        const message =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : "导入 AutoEQ / APO 预设失败";
        set({ eqBusy: false, eqImportError: message });
      }
    },

    importEqApoText: async (raw: string, name?: string) => {
      const epoch = settingsEpoch;
      set({ eqBusy: true, eqImportError: null, eqImportMessage: null });
      if (!isTauri()) {
        const parsed = parseEqualizerApoPreset(raw, name);
        if (!parsed.ok) {
          set({ eqBusy: false, eqImportError: parsed.error });
          return false;
        }
        const res = parsed.result;
        const warnTail =
          res.warnings.length > 0 ? `（${res.warnings[0]}）` : "";
        set({
          eq: res.config,
          eqBusy: false,
          eqImportMessage: `已导入「${res.config.preset_name}」：共 ${res.imported_filters} 个频段（预览模式）${warnTail}`,
          eqImportError: null,
          savedAt: Date.now(),
        });
        return true;
      }
      try {
        const res = await invoke<ApoImportResult>("import_eq_apo_text", {
          raw,
          name: name ?? null,
        });
        if (epoch !== settingsEpoch) return false;
        const warnTail =
          res.warnings.length > 0 ? `（${res.warnings[0]}）` : "";
        set({
          eq: sanitizeEqConfig(res.config),
          eqBusy: false,
          eqImportMessage: `已导入「${res.config.preset_name}」：共 ${res.imported_filters} 个频段，已即时生效${warnTail}`,
          eqImportError: null,
          savedAt: Date.now(),
        });
        return true;
      } catch (err) {
        if (epoch !== settingsEpoch) return false;
        const message =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : "解析 AutoEQ / APO 文本失败";
        set({ eqBusy: false, eqImportError: message });
        return false;
      }
    },
  };
});

export type { HotkeySettings };