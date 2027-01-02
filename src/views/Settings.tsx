import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { isTauri } from "../lib/env";
import { MOTION_DURATIONS } from "../lib/motion";
const AudioDiagnosticsModal = lazy(() =>
  import("../components/AudioDiagnosticsModal").then((m) => ({ default: m.AudioDiagnosticsModal }))
);
import { EqEditor } from "../components/EqEditor";
import { InlineCollapse } from "../components/InlineCollapse";
import type { MotionTier, WaterTheme, WeatherKind } from "../engine/OceanEngine";
import { SALON_MEMBERS } from "../lib/furinaFlat";
import {
  DEFAULT_SPECTRUM_PARAMS,
  QUALITY_CYCLE,
  QUALITY_LABEL,
  SIDEBAR_MODULE_IDS,
  type HotkeySettings,
  type LyricPhoneticMode,
  type QualityLevel,
  type ReplayGainMode,
  type SidebarModuleId,
  type SpectrumAlgorithm,
  type SpectrumMode,
  type TimePreset,
  type VisualStyle,
} from "../lib/models";
import {
  ACCENT_PRESETS,
  FADE_MS_MAX,
  FADE_MS_MIN,
  HOTKEY_FIELDS,
  PLAYBACK_SPEED_PRESETS,
  formatPlaybackSpeed,
  spectrumParamsEqual,
  validateHotkeys,
  type HotkeyField,
} from "../lib/settings";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useSettingsStore } from "../stores/settings";
import styles from "./Settings.module.css";

const MODULE_LABEL: Record<SidebarModuleId, string> = {
  daily: "每日推荐",
  search: "综合搜索",
  following: "关注动态",
  liked: "我喜欢的音乐",
  playlists: "收藏歌单",
  history: "最近播放",
  offline: "离线曲库",
  cloud: "音乐云盘",
  settings: "音频与主题设置",
};

const STYLE_OPTIONS: { id: VisualStyle; label: string }[] = [
  { id: "flat", label: "扁平二次元" },
  { id: "ocean", label: "实时水波光学" },
];

const FLAT_THEME_OPTIONS: { id: WaterTheme; label: string }[] = [
  { id: "shallows", label: "白昼剧场" },
  { id: "deep", label: "星夜独舞" },
];

const OCEAN_THEME_OPTIONS: { id: WaterTheme; label: string }[] = [
  { id: "shallows", label: "浅澜" },
  { id: "deep", label: "深海" },
];

const TIME_OPTIONS: { id: TimePreset; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "dawn", label: "晨曦" },
  { id: "day", label: "晴昼" },
  { id: "sunset", label: "落日" },
  { id: "night", label: "星夜" },
];

const WEATHER_OPTIONS: { id: WeatherKind; label: string }[] = [
  { id: "clear", label: "晴朗" },
  { id: "cloudy", label: "多云" },
  { id: "rain", label: "微雨" },
  { id: "starry", label: "星晴" },
];

const MOTION_OPTIONS: { id: MotionTier; label: string }[] = [
  { id: "calm", label: "静谧" },
  { id: "ripple", label: "轻涟" },
  { id: "vivid", label: "灵动" },
];

const SPECTRUM_MODE_OPTIONS: { id: SpectrumMode; label: string }[] = [
  { id: "both", label: "全部开启" },
  { id: "cover", label: "仅专辑圆环" },
  { id: "bar", label: "仅播放条" },
  { id: "off", label: "关闭" },
];

const SPECTRUM_ALGORITHM_OPTIONS: { id: SpectrumAlgorithm; label: string }[] = [
  { id: "linear", label: "线性山峰" },
  { id: "power", label: "幂次孤峰" },
  { id: "punch", label: "瞬态爆发" },
];

const SPECTRUM_ALGORITHM_HINT: Record<SpectrumAlgorithm, string> = {
  linear: "忠实呈现频段能量比例，山峰层次自然平稳",
  power: "幂次拉开峰谷反差，低谷贴地、主峰挺拔（推荐）",
  punch: "强化鼓点与瞬态起振，节奏冲击力更鲜明",
};

const REPLAYGAIN_OPTIONS: { id: ReplayGainMode; label: string }[] = [
  { id: "no", label: "关闭" },
  { id: "track", label: "单曲 Track" },
  { id: "album", label: "专辑 Album" },
];

const PHONETIC_OPTIONS: { id: LyricPhoneticMode; label: string }[] = [
  { id: "off", label: "关闭" },
  { id: "auto", label: "自动" },
  { id: "ruby", label: "假名" },
  { id: "romaji", label: "罗马音" },
];

const QUALITY_DISPLAY: QualityLevel[] = [...QUALITY_CYCLE].reverse();

type SettingsCategory = "appearance" | "audio" | "lyrics" | "downloads" | "about";

const CATEGORY_OPTIONS: { id: SettingsCategory; label: string }[] = [
  { id: "appearance", label: "外观与动效" },
  { id: "audio", label: "播放与音频" },
  { id: "lyrics", label: "歌词与显示" },
  { id: "downloads", label: "下载与快捷键" },
  { id: "about", label: "关于与状态" },
];

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={styles.switch}
      data-on={checked ? "true" : "false"}
      onClick={() => onChange(!checked)}
    >
      <span className={styles.switchKnob} />
    </button>
  );
}

function Seg<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { id: T; label: string }[];
  onChange: (next: T) => void;
}) {
  const segRef = useRef<HTMLDivElement | null>(null);
  const indicator = useSlidingIndicator(segRef, value, {
    orientation: "horizontal",
    deps: [options.map((o) => `${o.id}:${o.label}`).join(",")],
  });

  return (
    <div ref={segRef} className={styles.seg} role="group" aria-label={label}>
      <span
        className={styles.segIndicator}
        data-sliding-indicator="true"
        data-ready={indicator.ready ? "true" : "false"}
        style={indicator.style}
        aria-hidden="true"
      />
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            className={styles.segBtn}
            data-indicator-key={opt.id}
            data-active={active ? "true" : "false"}
            aria-pressed={active}
            onClick={() => onChange(opt.id)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className={styles.card}>
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>{title}</h2>
        {note ? <span className={styles.cardNote}>{note}</span> : null}
      </div>
      {children}
    </section>
  );
}

export function Settings() {
  const [hotkeyStatus, setHotkeyStatus] = useState<{
    requested: number;
    registered: number;
    conflicts: string[];
  } | null>(null);
  const demoMode = useLibraryStore((s) => s.demoMode);

  const visualStyle = useSettingsStore((s) => s.visual_style);
  const theme = useSettingsStore((s) => s.theme);
  const salonMember = useSettingsStore((s) => s.salon_member);
  const accent = useSettingsStore((s) => s.accent);
  const panelAlpha = useSettingsStore((s) => s.panel_alpha);
  const timeOfDay = useSettingsStore((s) => s.time_of_day);
  const weather = useSettingsStore((s) => s.weather);
  const autoDive = useSettingsStore((s) => s.auto_dive);
  const motion = useSettingsStore((s) => s.motion);
  const spectrumMode = useSettingsStore((s) => s.spectrum_mode);
  const spectrumAlgorithm = useSettingsStore((s) => s.spectrum_algorithm);
  const spectrumGamma = useSettingsStore((s) => s.spectrum_gamma);
  const spectrumFloor = useSettingsStore((s) => s.spectrum_floor);
  const spectrumTilt = useSettingsStore((s) => s.spectrum_tilt);
  const spectrumBassBoost = useSettingsStore((s) => s.spectrum_bass_boost);
  const spectrumReleaseMs = useSettingsStore((s) => s.spectrum_release_ms);
  const spectrumGain = useSettingsStore((s) => s.spectrum_gain);
  const spectrumSmooth3tap = useSettingsStore((s) => s.spectrum_smooth3tap);
  const spectrumParamsAtDefault = spectrumParamsEqual(
    {
      spectrum_algorithm: spectrumAlgorithm,
      spectrum_gamma: spectrumGamma,
      spectrum_floor: spectrumFloor,
      spectrum_tilt: spectrumTilt,
      spectrum_bass_boost: spectrumBassBoost,
      spectrum_release_ms: spectrumReleaseMs,
      spectrum_gain: spectrumGain,
      spectrum_smooth3tap: spectrumSmooth3tap,
    },
    DEFAULT_SPECTRUM_PARAMS
  );
  const freezeOnBlur = useSettingsStore((s) => s.freeze_on_blur);
  const fpsCap30 = useSettingsStore((s) => s.fps_cap_30);
  const sidebarModules = useSettingsStore((s) => s.sidebar_modules);
  const quality = useSettingsStore((s) => s.quality);
  const audioExclusive = useSettingsStore((s) => s.audio_exclusive);
  const audioDevice = useSettingsStore((s) => s.audio_device);
  const audioDevices = useSettingsStore((s) => s.audioDevices);
  const activeAudioDevice = useSettingsStore((s) => s.activeAudioDevice);
  const activeAudioDeviceLabel = useSettingsStore((s) => s.activeAudioDeviceLabel);
  const audioFallbackNotice = useSettingsStore((s) => s.audioFallbackNotice);
  const audioDevicesLoading = useSettingsStore((s) => s.audioDevicesLoading);
  const refreshAudioDevices = useSettingsStore((s) => s.refreshAudioDevices);
  const selectAudioDevice = useSettingsStore((s) => s.selectAudioDevice);
  const eq = useSettingsStore((s) => s.eq);
  const eqBusy = useSettingsStore((s) => s.eqBusy);
  const eqImportMessage = useSettingsStore((s) => s.eqImportMessage);
  const eqImportError = useSettingsStore((s) => s.eqImportError);
  const updateEq = useSettingsStore((s) => s.updateEq);
  const importEqApoFile = useSettingsStore((s) => s.importEqApoFile);
  const importEqApoText = useSettingsStore((s) => s.importEqApoText);
  const replaygainMode = useSettingsStore((s) => s.replaygain_mode);
  const replaygainPreampDb = useSettingsStore((s) => s.replaygain_preamp_db);
  const replaygainPreventClip = useSettingsStore((s) => s.replaygain_prevent_clip);
  const playbackSpeed = useSettingsStore((s) => s.playback_speed);
  const keepSpeedOnTrackChange = useSettingsStore((s) => s.keep_speed_on_track_change);
  const continuousPlay = useSettingsStore((s) => s.continuous_play);
  const fadePlayPauseEnabled = useSettingsStore((s) => s.fade_play_pause_enabled);
  const fadePlayPauseMs = useSettingsStore((s) => s.fade_play_pause_ms);
  const fadeTrackSwitchEnabled = useSettingsStore((s) => s.fade_track_switch_enabled);
  const fadeTrackSwitchMs = useSettingsStore((s) => s.fade_track_switch_ms);
  const setFadeConfig = useSettingsStore((s) => s.setFadeConfig);
  const lyricPhoneticMode = useSettingsStore((s) => s.lyric_phonetic_mode);
  const livePlaybackRate = usePlayerStore((s) => s.playbackRate);
  const downloadDir = useSettingsStore((s) => s.download_dir);
  const hotkeys = useSettingsStore((s) => s.hotkeys);
  const showPerfOverlay = useSettingsStore((s) => s.show_perf_overlay);
  const saving = useSettingsStore((s) => s.saving);
  const savedAt = useSettingsStore((s) => s.savedAt);
  const storeError = useSettingsStore((s) => s.error);
  const update = useSettingsStore((s) => s.update);
  const save = useSettingsStore((s) => s.save);
  const reset = useSettingsStore((s) => s.reset);

  const [hotkeyDraft, setHotkeyDraft] = useState<HotkeySettings>(hotkeys);
  const [dirDraft, setDirDraft] = useState(downloadDir);
  const [diagOpen, setDiagOpen] = useState(false);
  const [category, setCategory] = useState<SettingsCategory>("appearance");
  const catTabsRef = useRef<HTMLDivElement | null>(null);
  const catIndicator = useSlidingIndicator(catTabsRef, category, {
    orientation: "horizontal",
    deps: [CATEGORY_OPTIONS.length],
  });
  const diagPresence = useAnimatedPresence(diagOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });

  // Keep drafts in sync when store values change from outside (hydrate / reset).
  useEffect(() => {
    setHotkeyDraft(hotkeys);
  }, [hotkeys.enabled, hotkeys.toggle_play, hotkeys.prev, hotkeys.next, hotkeys.like]);

  // Poll the live hotkey thread registration state after boot / every save so
  // chords already owned by other apps are surfaced as a friendly inline hint.
  useEffect(() => {
    if (!isTauri()) {
      setHotkeyStatus(null);
      return;
    }
    let alive = true;
    void invoke<{ requested: number; registered: number; conflicts: string[] }>("get_hotkey_status")
      .then((status) => {
        if (alive) setHotkeyStatus(status);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [
    savedAt,
    hotkeys.enabled,
    hotkeys.toggle_play,
    hotkeys.prev,
    hotkeys.next,
    hotkeys.like,
  ]);

  useEffect(() => {
    setDirDraft(downloadDir);
  }, [downloadDir]);

  useEffect(() => {
    void refreshAudioDevices();
  }, [refreshAudioDevices]);

  const audioDeviceMissing =
    audioDevice !== "auto" && !audioDevices.some((d) => d.id === audioDevice);

  const hotkeyCheck = useMemo(() => validateHotkeys(hotkeyDraft), [hotkeyDraft]);
  const hotkeyErrorFor = (field: HotkeyField): string | null =>
    !hotkeyCheck.ok && hotkeyCheck.field === field ? hotkeyCheck.error ?? "格式无效" : null;

  const applyHotkeyField = (field: HotkeyField, value: string) => {
    const next = { ...hotkeyDraft, [field]: value };
    setHotkeyDraft(next);
    const check = validateHotkeys(next);
    if (check.ok && check.normalized) {
      update({ hotkeys: check.normalized }, { skipRuntime: true });
    }
  };

  const commitHotkeyField = () => {
    const check = validateHotkeys(hotkeyDraft);
    if (check.ok && check.normalized) {
      setHotkeyDraft(check.normalized);
      update({ hotkeys: check.normalized }, { skipRuntime: true });
    }
  };

  const toggleHotkeysEnabled = (enabled: boolean) => {
    const next = { ...hotkeyDraft, enabled };
    setHotkeyDraft(next);
    update({ hotkeys: next }, { skipRuntime: true });
  };

  const commitDir = () => {
    if (dirDraft.trim() !== downloadDir) {
      update({ download_dir: dirDraft.trim() }, { skipRuntime: true });
    }
  };

  const handleSave = async () => {
    const check = validateHotkeys(hotkeyDraft);
    if (hotkeyDraft.enabled && !check.ok) return;
    const patch: Parameters<typeof update>[0] = {
      download_dir: dirDraft.trim(),
    };
    if (check.ok && check.normalized) patch.hotkeys = check.normalized;
    update(patch, { skipRuntime: true });
    await save();
  };

  const handleReset = async () => {
    await reset(false);
    const state = useSettingsStore.getState();
    setHotkeyDraft(state.hotkeys);
    setDirDraft(state.download_dir);
  };

  const toggleModule = (id: SidebarModuleId) => {
    const enabled = sidebarModules.includes(id);
    if (enabled && sidebarModules.length <= 1) return; // keep at least one module
    const next = enabled
      ? sidebarModules.filter((m) => m !== id)
      : SIDEBAR_MODULE_IDS.filter((m) => m === id || sidebarModules.includes(m));
    update({ sidebar_modules: [...next] });
  };

  const pickTheme = (next: WaterTheme) => {
    // Manual theme choice overrides sunset auto-dive; animate with the 620ms waterline.
    update({ theme: next, auto_dive: false }, { animateTheme: true });
  };

  const pickQuality = (next: QualityLevel) => {
    update({ quality: next }, { skipRuntime: true });
    void usePlayerStore.getState().setQuality(next);
  };

  const effectiveAccent = accent || (theme === "deep" ? "#4FA8FF" : "#1677E6");
  const savedLabel = savedAt
    ? `已保存并应用 · ${new Date(savedAt).toLocaleTimeString("zh-CN", { hour12: false })}`
    : "尚未保存";

  return (
    <div className={styles.wrap}>
      <section className={styles.head}>
        <div>
          <div className={styles.eyebrow}>PREFERENCES · 个性化设置</div>
          <h1 className={styles.title}>音频与主题设置</h1>
        </div>
        <div className={styles.headBadges}>
          <span className={styles.badgeAccent}>实时预览</span>
          <span className={styles.badgeSoft}>
            {demoMode ? "演示模式 · 会话内生效" : "SQLite settings 持久化"}
          </span>
        </div>
      </section>

      <div className={styles.catTabsWrap}>
        <div ref={catTabsRef} className={styles.catTabs} role="tablist" aria-label="设置分类">
          <span
            className={styles.catIndicator}
            data-sliding-indicator="true"
            data-ready={catIndicator.ready ? "true" : "false"}
            style={catIndicator.style}
            aria-hidden="true"
          />
          {CATEGORY_OPTIONS.map((opt) => {
            const active = opt.id === category;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={styles.catTab}
                data-indicator-key={opt.id}
                data-active={active ? "true" : "false"}
                onClick={() => setCategory(opt.id)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.body}>
        <div className={styles.col}>
          {category === "appearance" ? (
            <div className={styles.catGroup}>
          <Section title="外观 · 主题与主色" note="切换即预览">
            <div className={styles.row}>
              <span className={styles.label}>
                视觉风格
                <span className={styles.hint}>
                  扁平二次元零 WebGL 开销；实时水波光学启用 OceanEngine V3
                </span>
              </span>
              <Seg
                label="视觉风格"
                value={visualStyle}
                options={STYLE_OPTIONS}
                onChange={(v) => update({ visual_style: v })}
              />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                {visualStyle === "flat" ? "剧场主题" : "水深主题"}
              </span>
              <Seg
                label={visualStyle === "flat" ? "剧场主题" : "水深主题"}
                value={theme}
                options={visualStyle === "flat" ? FLAT_THEME_OPTIONS : OCEAN_THEME_OPTIONS}
                onChange={pickTheme}
              />
            </div>
            {visualStyle === "flat" ? (
              <div className={styles.salonRow}>
                <span className={styles.label}>
                  进度条沙龙伙伴
                  <span className={styles.hint}>在底部播放条领跑的沙龙孤品成员</span>
                </span>
                <div className={styles.salonGrid} role="group" aria-label="进度条沙龙伙伴">
                  {SALON_MEMBERS.map((m) => {
                    const active = salonMember === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={styles.salonCard}
                        data-active={active ? "true" : "false"}
                        aria-pressed={active}
                        title={m.desc}
                        onClick={() => update({ salon_member: m.id })}
                      >
                        <img className={styles.salonIcon} src={m.asset} alt="" draggable={false} />
                        <span className={styles.salonName}>{m.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
            <div className={styles.row}>
              <span className={styles.label}>自定义主色</span>
              <div className={styles.swatchRow}>
                {ACCENT_PRESETS.map((preset) => {
                  const active = accent.toUpperCase() === preset.value.toUpperCase();
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      className={styles.swatch}
                      data-active={active ? "true" : "false"}
                      style={{ background: preset.value }}
                      title={`${preset.name} ${preset.value}`}
                      aria-label={`主色：${preset.name}`}
                      onClick={() => update({ accent: preset.value })}
                    />
                  );
                })}
                <label className={styles.colorPick} title="自定义颜色">
                  <input
                    type="color"
                    aria-label="自定义主色"
                    value={effectiveAccent}
                    onChange={(event) => update({ accent: event.target.value.toUpperCase() })}
                  />
                </label>
                <button
                  type="button"
                  className={styles.miniGhost}
                  disabled={!accent}
                  onClick={() => update({ accent: "" })}
                >
                  默认
                </button>
              </div>
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                面板透明度 <span className={styles.value}>{Math.round(panelAlpha * 100)}%</span>
              </span>
              <input
                type="range"
                className={styles.range}
                min={55}
                max={100}
                step={1}
                value={Math.round(panelAlpha * 100)}
                aria-label="面板透明度"
                onChange={(event) => update({ panel_alpha: Number(event.target.value) / 100 })}
              />
            </div>
            <div className={styles.previewStrip} aria-hidden="true">
              <span className={styles.previewDot} />
              <span className={styles.previewText}>实时预览：主色 {effectiveAccent}</span>
              <span className={styles.previewChip}>按钮</span>
            </div>
          </Section>

          <Section title="时间 · 天气 · 动效" note="与水深主题正交">
            <div className={styles.row}>
              <span className={styles.label}>时间预设</span>
              <Seg label="时间预设" value={timeOfDay} options={TIME_OPTIONS} onChange={(v) => update({ time_of_day: v })} />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>天气</span>
              <Seg label="天气" value={weather} options={WEATHER_OPTIONS} onChange={(v) => update({ weather: v })} />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                日落自动潜入深海
                <span className={styles.hint}>时间设为「自动」时，落日与星夜自动切到深海</span>
              </span>
              <Switch
                label="日落自动潜入深海"
                checked={autoDive}
                onChange={(v) => update({ auto_dive: v })}
              />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>动效档位</span>
              <Seg label="动效档位" value={motion} options={MOTION_OPTIONS} onChange={(v) => update({ motion: v })} />
            </div>
            <div className={`${styles.row} ${styles.rowWrap}`} data-setting="spectrum-mode">
              <span className={styles.label}>
                音频频谱动效
                <span className={styles.hint}>专辑圆环与播放条实时律动</span>
              </span>
              <Seg
                label="音频频谱动效"
                value={spectrumMode}
                options={SPECTRUM_MODE_OPTIONS}
                onChange={(v) => update({ spectrum_mode: v }, { skipRuntime: true })}
              />
            </div>
            <InlineCollapse open={spectrumMode !== "off"}>
              <div className={styles.spectrumPanel} data-setting="spectrum-tuning">
                <div className={styles.spectrumHead}>
                  <span className={styles.spectrumTitle}>频谱算法与调参</span>
                  <button
                    type="button"
                    className={styles.miniGhost}
                    disabled={spectrumParamsAtDefault}
                    onClick={() => update({ ...DEFAULT_SPECTRUM_PARAMS }, { skipRuntime: true })}
                  >
                    恢复默认
                  </button>
                </div>

                <div className={styles.spectrumAlgoRow} data-setting="spectrum-algorithm">
                  <span className={styles.label}>
                    孤峰算法
                    <span className={styles.hint}>{SPECTRUM_ALGORITHM_HINT[spectrumAlgorithm]}</span>
                  </span>
                  <Seg
                    label="频谱算法"
                    value={spectrumAlgorithm}
                    options={SPECTRUM_ALGORITHM_OPTIONS}
                    onChange={(v) => update({ spectrum_algorithm: v }, { skipRuntime: true })}
                  />
                </div>

                <div className={styles.spectrumGrid}>
                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Gamma 对比度</span>
                      <span className={styles.spectrumSliderVal}>{spectrumGamma.toFixed(2)}</span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={0.6}
                      max={3.2}
                      step={0.05}
                      value={spectrumGamma}
                      aria-label="Gamma 对比度"
                      onChange={(e) =>
                        update({ spectrum_gamma: Number(e.target.value) }, { skipRuntime: true })
                      }
                    />
                  </label>

                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Floor 底噪削平</span>
                      <span className={styles.spectrumSliderVal}>{spectrumFloor.toFixed(2)}</span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={0}
                      max={0.3}
                      step={0.01}
                      value={spectrumFloor}
                      aria-label="Floor 底噪削平"
                      onChange={(e) =>
                        update({ spectrum_floor: Number(e.target.value) }, { skipRuntime: true })
                      }
                    />
                  </label>

                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Tilt 高频倾斜</span>
                      <span className={styles.spectrumSliderVal}>
                        {spectrumTilt >= 0 ? `+${spectrumTilt.toFixed(1)}` : spectrumTilt.toFixed(1)} dB/oct
                      </span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={-3.0}
                      max={4.0}
                      step={0.1}
                      value={spectrumTilt}
                      aria-label="Tilt 高频倾斜"
                      onChange={(e) =>
                        update({ spectrum_tilt: Number(e.target.value) }, { skipRuntime: true })
                      }
                    />
                  </label>

                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Bass Boost 低频托举</span>
                      <span className={styles.spectrumSliderVal}>
                        +{spectrumBassBoost.toFixed(1)} dB
                      </span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={0}
                      max={14.0}
                      step={0.5}
                      value={spectrumBassBoost}
                      aria-label="Bass Boost 低频托举"
                      onChange={(e) =>
                        update(
                          { spectrum_bass_boost: Number(e.target.value) },
                          { skipRuntime: true }
                        )
                      }
                    />
                  </label>

                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Release 下落</span>
                      <span className={styles.spectrumSliderVal}>
                        {Math.round(spectrumReleaseMs)} ms
                      </span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={30}
                      max={220}
                      step={5}
                      value={spectrumReleaseMs}
                      aria-label="Release 下落速度"
                      onChange={(e) =>
                        update(
                          { spectrum_release_ms: Number(e.target.value) },
                          { skipRuntime: true }
                        )
                      }
                    />
                  </label>

                  <label className={styles.spectrumSliderCell}>
                    <span className={styles.spectrumSliderMeta}>
                      <span className={styles.spectrumSliderLabel}>Gain 灵敏度</span>
                      <span className={styles.spectrumSliderVal}>{spectrumGain.toFixed(2)}x</span>
                    </span>
                    <input
                      type="range"
                      className={styles.spectrumRange}
                      min={0.6}
                      max={2.4}
                      step={0.05}
                      value={spectrumGain}
                      aria-label="Gain 灵敏度"
                      onChange={(e) =>
                        update({ spectrum_gain: Number(e.target.value) }, { skipRuntime: true })
                      }
                    />
                  </label>
                </div>

                <div className={styles.spectrumSwitchRow}>
                  <span className={styles.label}>
                    3-tap 去毛刺
                    <span className={styles.hint}>相邻频段轻量三点平滑，减少孤峰边缘抖动</span>
                  </span>
                  <Switch
                    label="3-tap 去毛刺"
                    checked={spectrumSmooth3tap}
                    onChange={(v) => update({ spectrum_smooth3tap: v }, { skipRuntime: true })}
                  />
                </div>
              </div>
            </InlineCollapse>
            <div className={styles.row} data-setting="fps-cap-30">
              <span className={styles.label}>
                限制 30 fps
                <span className={styles.hint}>
                  将频谱与界面动效上限锁定为 30 fps，进一步降低高刷屏 CPU 与 GPU 占用
                </span>
              </span>
              <Switch
                label="限制 30 fps"
                checked={fpsCap30}
                onChange={(v) => update({ fps_cap_30: v })}
              />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                失焦 3 秒自动冻结
                <span className={styles.hint}>窗口失焦后暂停 WebGL 渲染，保留静态帧</span>
              </span>
              <Switch
                label="失焦自动冻结"
                checked={freezeOnBlur}
                onChange={(v) => update({ freeze_on_blur: v })}
              />
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                显示性能浮标
                <span className={styles.hint}>在顶栏显示倍率 / 分辨率 / FPS（默认隐藏）</span>
              </span>
              <Switch
                label="显示性能浮标"
                checked={showPerfOverlay}
                onChange={(v) => update({ show_perf_overlay: v })}
              />
            </div>
          </Section>
            </div>
          ) : null}

          {category === "audio" ? (
            <div className={`${styles.catGroup} ${styles.orderAudioSub}`}>
          <Section title="参数均衡器 · AutoEQ" note="10 段 / APO 耳机补偿">
            <EqEditor
              eq={eq}
              busy={eqBusy}
              importMessage={eqImportMessage}
              importError={eqImportError}
              onChange={updateEq}
              onImportApoFile={importEqApoFile}
              onImportApoText={importEqApoText}
            />
          </Section>
            </div>
          ) : null}

        </div>

        <div className={styles.col}>
          {category === "audio" ? (
            <div className={`${styles.catGroup} ${styles.orderAudioMain}`}>
          <Section title="音质与播放" note="WASAPI 独占 · 设备热切换">
            <div className={styles.qualityRow}>
              {QUALITY_DISPLAY.map((q) => {
                const active = quality === q;
                return (
                  <button
                    key={q}
                    type="button"
                    className={styles.qualityBtn}
                    data-active={active ? "true" : "false"}
                    aria-pressed={active}
                    onClick={() => pickQuality(q)}
                  >
                    {QUALITY_LABEL[q]}
                  </button>
                );
              })}
            </div>
            <div className={styles.deviceBlock}>
              <div className={styles.deviceHead}>
                <span className={styles.label}>
                  音频输出设备
                  <span className={styles.hint}>
                    播放中可直接热切换扬声器、耳机或 USB DAC，拔出时自动回退默认设备
                  </span>
                </span>
                <button
                  type="button"
                  className={styles.miniGhost}
                  disabled={audioDevicesLoading}
                  onClick={() => void refreshAudioDevices()}
                >
                  {audioDevicesLoading ? "刷新中…" : "刷新设备"}
                </button>
              </div>
              <select
                className={styles.deviceSelect}
                aria-label="音频输出设备"
                value={audioDeviceMissing ? activeAudioDevice : audioDevice}
                disabled={audioDevicesLoading}
                onChange={(event) => void selectAudioDevice(event.target.value)}
              >
                {audioDevices.map((dev) => (
                  <option key={dev.id} value={dev.id}>
                    {dev.label}
                  </option>
                ))}
              </select>
              {audioFallbackNotice ? (
                <div className={styles.deviceNotice} role="status">
                  {audioFallbackNotice}
                </div>
              ) : null}
            </div>
            <div className={styles.row}>
              <span className={styles.label}>
                WASAPI 独占输出
                <span className={styles.hint}>
                  独占声卡源码直通；被其他程序占用时自动回退共享模式出声
                </span>
              </span>
              <Switch
                label="WASAPI 独占输出"
                checked={audioExclusive}
                onChange={(v) => update({ audio_exclusive: v })}
              />
            </div>

            <div className={styles.subDivider} />
            <div className={styles.row}>
              <span className={styles.label}>
                ReplayGain 响度均衡
                <span className={styles.hint}>
                  读取音频响度标签自动拉平不同年代曲目音量落差
                </span>
              </span>
              <Seg
                label="ReplayGain 模式"
                value={replaygainMode}
                options={REPLAYGAIN_OPTIONS}
                onChange={(v) => update({ replaygain_mode: v }, { skipRuntime: true })}
              />
            </div>
            {replaygainMode !== "no" ? (
              <>
                <div className={styles.row}>
                  <span className={styles.label}>
                    响度前置增益{" "}
                    <span className={styles.value}>
                      {replaygainPreampDb >= 0 ? "+" : ""}
                      {replaygainPreampDb.toFixed(1)} dB
                    </span>
                  </span>
                  <input
                    type="range"
                    className={styles.range}
                    min={-12}
                    max={12}
                    step={0.5}
                    value={replaygainPreampDb}
                    aria-label="ReplayGain 前置增益"
                    onChange={(event) =>
                      update(
                        { replaygain_preamp_db: Number(event.target.value) },
                        { skipRuntime: true }
                      )
                    }
                  />
                </div>
                <div className={styles.row}>
                  <span className={styles.label}>
                    防削波保护（replaygain-clip=no）
                    <span className={styles.hint}>限制过高正向增益避免响度补偿爆音</span>
                  </span>
                  <Switch
                    label="ReplayGain 防削波保护"
                    checked={replaygainPreventClip}
                    onChange={(v) => update({ replaygain_prevent_clip: v }, { skipRuntime: true })}
                  />
                </div>
              </>
            ) : null}

            <div className={styles.subDivider} />
            <div className={styles.speedBlock}>
              <div className={styles.deviceHead}>
                <span className={styles.label}>
                  播放倍速
                  <span className={styles.hint}>
                    当前生效 {formatPlaybackSpeed(livePlaybackRate)} · 进度条与 LumenBar 歌词时钟实时同步
                  </span>
                </span>
                <button
                  type="button"
                  className={styles.miniGhost}
                  disabled={Math.abs(livePlaybackRate - 1.0) < 0.005 && Math.abs(playbackSpeed - 1.0) < 0.005}
                  onClick={() => {
                    update({ playback_speed: 1.0 }, { skipRuntime: true });
                    void usePlayerStore.getState().setPlaybackRate(1.0);
                  }}
                >
                  恢复 1.0x
                </button>
              </div>
              <div className={styles.qualityRow}>
                {PLAYBACK_SPEED_PRESETS.map((rate) => {
                  const active = Math.abs(livePlaybackRate - rate) < 0.01;
                  return (
                    <button
                      key={rate}
                      type="button"
                      className={styles.qualityBtn}
                      data-active={active ? "true" : "false"}
                      aria-pressed={active}
                      onClick={() => {
                        update({ playback_speed: rate }, { skipRuntime: true });
                        void usePlayerStore.getState().setPlaybackRate(rate);
                      }}
                    >
                      {formatPlaybackSpeed(rate)}
                    </button>
                  );
                })}
              </div>
              <div className={styles.row}>
                <span className={styles.label}>
                  切歌时保持当前倍速
                  <span className={styles.hint}>关闭时切换下一首自动恢复 1.0x 原速</span>
                </span>
                <Switch
                  label="切歌时保持当前倍速"
                  checked={keepSpeedOnTrackChange}
                  onChange={(v) =>
                    update(
                      {
                        keep_speed_on_track_change: v,
                        playback_speed: v ? livePlaybackRate : 1.0,
                      },
                      { skipRuntime: true }
                    )
                  }
                />
              </div>
              <div className={styles.row}>
                <span className={styles.label}>
                  队尾自动推荐续播
                  <span className={styles.hint}>
                    播到队列最后一首（非单曲循环）最后 15 秒自动拉取网易云相似歌曲并去重追加到队尾
                  </span>
                </span>
                <Switch
                  label="队尾自动推荐续播"
                  checked={continuousPlay}
                  onChange={(v) => update({ continuous_play: v }, { skipRuntime: true })}
                />
              </div>
            </div>

            <div className={styles.subDivider} />
            <div className={styles.fadeBlock} data-setting="fade">
              <div className={styles.fadeHead}>
                <span className={styles.fadeTitle}>音频淡入淡出</span>
                <span className={styles.fadeBadge}>
                  即时生效 · {FADE_MS_MIN}–{FADE_MS_MAX} ms
                </span>
              </div>

              <div className={styles.fadeItem}>
                <div className={styles.fadeItemHead}>
                  <span className={styles.label}>
                    播放 / 暂停淡变
                    <span className={styles.hint}>
                      播放与恢复时平滑淡入，暂停时平滑淡出（默认 250 ms）
                    </span>
                  </span>
                  <Switch
                    label="播放/暂停淡入淡出"
                    checked={fadePlayPauseEnabled}
                    onChange={(v) => void setFadeConfig({ fade_play_pause_enabled: v })}
                  />
                </div>
                <div className={styles.fadeControlRow} data-disabled={!fadePlayPauseEnabled ? "true" : "false"}>
                  <input
                    type="range"
                    className={styles.fadeRange}
                    min={FADE_MS_MIN}
                    max={FADE_MS_MAX}
                    step={10}
                    value={fadePlayPauseMs}
                    disabled={!fadePlayPauseEnabled}
                    aria-label="播放/暂停淡变时长"
                    onChange={(event) =>
                      void setFadeConfig({ fade_play_pause_ms: Number(event.target.value) })
                    }
                  />
                  <input
                    type="number"
                    className={styles.fadeNumber}
                    min={FADE_MS_MIN}
                    max={FADE_MS_MAX}
                    step={10}
                    value={fadePlayPauseMs}
                    disabled={!fadePlayPauseEnabled}
                    aria-label="播放/暂停淡变时长（毫秒）"
                    onChange={(event) => {
                      const n = Number(event.target.value);
                      if (Number.isFinite(n)) void setFadeConfig({ fade_play_pause_ms: n });
                    }}
                  />
                  <span className={styles.fadeUnit}>ms</span>
                </div>
              </div>

              <div className={styles.fadeDivider} />

              <div className={styles.fadeItem}>
                <div className={styles.fadeItemHead}>
                  <span className={styles.label}>
                    切歌淡变
                    <span className={styles.hint}>
                      切歌 / 上下一首 / 自然播完切换时旧曲淡出、新曲淡入（默认 400 ms）
                    </span>
                  </span>
                  <Switch
                    label="切歌淡入淡出"
                    checked={fadeTrackSwitchEnabled}
                    onChange={(v) => void setFadeConfig({ fade_track_switch_enabled: v })}
                  />
                </div>
                <div className={styles.fadeControlRow} data-disabled={!fadeTrackSwitchEnabled ? "true" : "false"}>
                  <input
                    type="range"
                    className={styles.fadeRange}
                    min={FADE_MS_MIN}
                    max={FADE_MS_MAX}
                    step={10}
                    value={fadeTrackSwitchMs}
                    disabled={!fadeTrackSwitchEnabled}
                    aria-label="切歌淡变时长"
                    onChange={(event) =>
                      void setFadeConfig({ fade_track_switch_ms: Number(event.target.value) })
                    }
                  />
                  <input
                    type="number"
                    className={styles.fadeNumber}
                    min={FADE_MS_MIN}
                    max={FADE_MS_MAX}
                    step={10}
                    value={fadeTrackSwitchMs}
                    disabled={!fadeTrackSwitchEnabled}
                    aria-label="切歌淡变时长（毫秒）"
                    onChange={(event) => {
                      const n = Number(event.target.value);
                      if (Number.isFinite(n)) void setFadeConfig({ fade_track_switch_ms: n });
                    }}
                  />
                  <span className={styles.fadeUnit}>ms</span>
                </div>
              </div>
            </div>

            <div className={styles.subDivider} />
            <div className={styles.row}>
              <span className={styles.label}>
                无声快速排查与诊断导出
                <span className={styles.hint}>
                  一键检查静音、WASAPI 独占冲突、设备状态与 libmpv，支持脱敏导出
                </span>
              </span>
              <button
                type="button"
                className={styles.miniGhost}
                onClick={() => setDiagOpen(true)}
              >
                打开排查向导
              </button>
            </div>
          </Section>
            </div>
          ) : null}

          {category === "lyrics" ? (
            <div className={`${styles.catGroup} ${styles.orderLyrics}`}>
          <Section title="歌词 · 注音与显示" note="日语歌词注音">
            <div className={styles.row}>
              <span className={styles.label}>
                日语歌词注音
                <span className={styles.hint}>
                  自动识别日文歌词并补充假名注音 / 罗马音，同时通过本机管道同步推送至 LumenBar
                </span>
              </span>
              <Seg
                label="日语歌词注音"
                value={lyricPhoneticMode}
                options={PHONETIC_OPTIONS}
                onChange={(v) => update({ lyric_phonetic_mode: v }, { skipRuntime: true })}
              />
            </div>
          </Section>

          <Section title="侧边栏模块裁剪" note={`已启用 ${sidebarModules.length} / ${SIDEBAR_MODULE_IDS.length}`}>
            <div className={styles.moduleTags}>
              {SIDEBAR_MODULE_IDS.map((id) => {
                const enabled = sidebarModules.includes(id);
                const lastOne = enabled && sidebarModules.length <= 1;
                return (
                  <button
                    key={id}
                    type="button"
                    className={styles.moduleTag}
                    data-active={enabled ? "true" : "false"}
                    aria-pressed={enabled}
                    disabled={lastOne}
                    title={lastOne ? "至少保留一个侧边栏模块" : undefined}
                    onClick={() => toggleModule(id)}
                  >
                    <span className={styles.moduleTick} aria-hidden="true">
                      {enabled ? "✓" : "＋"}
                    </span>
                    {MODULE_LABEL[id]}
                  </button>
                );
              })}
            </div>
            <p className={styles.smallNote}>关闭的模块会从左侧导航隐藏；若当前正在查看被隐藏的页面会自动返回可用模块。</p>
          </Section>
            </div>
          ) : null}

          {category === "downloads" ? (
            <div className={styles.catGroup}>
          <Section title="下载目录" note="离线缓存根目录">
            <div className={styles.dirRow}>
              <input
                className={styles.textInput}
                type="text"
                value={dirDraft}
                placeholder="默认：%USERPROFILE%\Music\FurinaNCM"
                aria-label="下载目录"
                spellCheck={false}
                onChange={(event) => setDirDraft(event.target.value)}
                onBlur={commitDir}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitDir();
                }}
              />
              <button
                type="button"
                className={styles.miniGhost}
                disabled={!downloadDir && !dirDraft}
                onClick={() => {
                  setDirDraft("");
                  update({ download_dir: "" }, { skipRuntime: true });
                }}
              >
                默认目录
              </button>
            </div>
            <p className={styles.smallNote}>
              留空使用默认目录；离线文件落盘后立即写入 lofty 标签并登记 SQLite downloads 表。
            </p>
          </Section>

          <Section
            title="全局快捷键"
            note={
              hotkeys.enabled
                ? hotkeyStatus
                  ? hotkeyStatus.conflicts.length > 0
                    ? `${hotkeyStatus.registered}/${hotkeyStatus.requested} 组生效 · 有冲突`
                    : `${hotkeyStatus.registered} 组已生效`
                  : "4 组已启用"
                : "已关闭"
            }
          >
            <div className={styles.row}>
              <span className={styles.label}>
                启用全局热键
                <span className={styles.hint}>窗口失焦或最小化到托盘时依然响应</span>
              </span>
              <Switch label="启用全局热键" checked={hotkeyDraft.enabled} onChange={toggleHotkeysEnabled} />
            </div>
            <div className={styles.hotkeyList}>
              {HOTKEY_FIELDS.map((field) => {
                const err = hotkeyDraft.enabled ? hotkeyErrorFor(field.key) : null;
                return (
                  <div key={field.key} className={styles.hotkeyRow}>
                    <span className={styles.hotkeyLabel}>
                      {field.label}
                      <span className={styles.hint}>{field.hint}</span>
                    </span>
                    <div className={styles.hotkeyInputWrap}>
                      <input
                        className={styles.hotkeyInput}
                        type="text"
                        value={hotkeyDraft[field.key]}
                        aria-label={`${field.label}快捷键`}
                        data-invalid={err ? "true" : "false"}
                        spellCheck={false}
                        onChange={(event) => applyHotkeyField(field.key, event.target.value)}
                        onBlur={() => commitHotkeyField()}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") commitHotkeyField();
                        }}
                      />
                      {err ? <span className={styles.hotkeyError}>{err}</span> : null}
                    </div>
                  </div>
                );
              })}
            </div>
            {hotkeys.enabled && hotkeyStatus && hotkeyStatus.conflicts.length > 0 ? (
              <p className={styles.hotkeyError} role="status">
                以下快捷键已被其他程序占用，可改用其它组合：{hotkeyStatus.conflicts.join("；")}
              </p>
            ) : null}
          </Section>
            </div>
          ) : null}

          {category === "about" ? (
            <div className={styles.catGroup}>
          <Section title="关于 FurinaNCM" note="v0.1.6 · 音频与主题设置">
            <div className={styles.aboutGrid}>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>运行模式</span>
                <span className={styles.aboutValue}>
                  {demoMode ? "演示模式（会话内生效）" : "桌面端 · SQLite settings 持久化"}
                </span>
              </div>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>保存状态</span>
                <span className={styles.aboutValue}>
                  {storeError ? `未保存：${storeError}` : savedLabel}
                </span>
              </div>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>全局快捷键</span>
                <span className={styles.aboutValue}>
                  {hotkeys.enabled
                    ? hotkeyStatus
                      ? hotkeyStatus.conflicts.length > 0
                        ? `${hotkeyStatus.registered}/${hotkeyStatus.requested} 组生效 · 有冲突`
                        : `${hotkeyStatus.registered} 组已生效`
                      : "已启用"
                    : "已关闭"}
                </span>
              </div>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>音频输出设备</span>
                <span className={styles.aboutValue}>{activeAudioDeviceLabel}</span>
              </div>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>当前音质档位</span>
                <span className={styles.aboutValue}>{QUALITY_LABEL[quality]}</span>
              </div>
              <div className={styles.aboutItem}>
                <span className={styles.aboutLabel}>ReplayGain / 均衡器</span>
                <span className={styles.aboutValue}>
                  {REPLAYGAIN_OPTIONS.find((o) => o.id === replaygainMode)?.label ?? "关闭"}
                  {" · "}
                  {eq.enabled ? eq.preset_name || "已启用" : "均衡器关闭"}
                </span>
              </div>
            </div>
            <div className={styles.subDivider} />
            <div className={styles.row}>
              <span className={styles.label}>
                音频诊断与故障排查
                <span className={styles.hint}>
                  检查静音、WASAPI 独占冲突、设备状态与 libmpv，支持脱敏导出
                </span>
              </span>
              <button
                type="button"
                className={styles.miniGhost}
                onClick={() => setDiagOpen(true)}
              >
                打开排查向导
              </button>
            </div>
            <p className={styles.smallNote}>
              设置修改后自动保存到本地；点击底栏「保存设置」可立即落盘并应用。音频淡入淡出与歌单管理接口详见 IPC_CONTRACT_016。
            </p>
          </Section>
            </div>
          ) : null}
        </div>
      </div>

      <footer className={styles.footer}>
        <span className={styles.footerStatus} data-error={storeError ? "true" : "false"}>
          {storeError
            ? `设置未保存：${storeError}`
            : !hotkeyCheck.ok && hotkeyDraft.enabled
              ? `快捷键待修正：${hotkeyCheck.error}`
              : `${savedLabel} · ${demoMode ? "演示会话内生效" : "已写入 SQLite settings 表"}`}
        </span>
        <div className={styles.footerActions}>
          <button type="button" className={styles.ghostBtn} onClick={() => void handleReset()}>
            恢复默认
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={saving || (hotkeyDraft.enabled && !hotkeyCheck.ok)}
            onClick={() => void handleSave()}
          >
            {saving ? "正在保存…" : "保存设置"}
          </button>
        </div>
      </footer>

      {diagPresence.mounted ? (
        <Suspense fallback={null}>
          <AudioDiagnosticsModal
            open={diagOpen}
            presenceState={diagPresence.state}
            onTransitionEnd={diagPresence.onExitTransitionEnd}
            onClose={() => setDiagOpen(false)}
            onAfterFix={() => void refreshAudioDevices()}
          />
        </Suspense>
      ) : null}
    </div>
  );
}