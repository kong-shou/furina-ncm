import type { MotionTier, WaterTheme, WeatherKind } from "../engine/OceanEngine";

export interface Artist {
  id: number;
  name: string;
}

export interface Track {
  id: number;
  title: string;
  artist: string;
  artist_id?: number;
  artist_ids?: number[];
  artists?: Artist[];
  album: string;
  album_id?: number;
  cover_url?: string;
  duration_ms: number;
  quality_label: string;
  liked: boolean;
  fee?: number;
  /**
   * 当前账号在**该单曲**上真实可播的档位，高 → 低（如 ["hires","lossless","exhigh","standard"]）。
   * 由后端按单曲会员/版权权限计算；缺省表示旧后端未提供。
   */
  playable_qualities?: string[];
  /** 当前账号在该单曲上可播的最高档位；无可播信息时缺省/null。 */
  max_playable_quality?: string | null;
}

export type TrackSummary = Track;

export interface PlaylistSummary {
  id: number;
  name: string;
  cover_url: string;
  track_count: number;
  creator: string;
  description: string;
  subscribed: boolean;
  /** NetEase specialType (5 = "我喜欢的音乐" liked playlist). */
  special_type?: number;
}

/**
 * Identify the user's "我喜欢的音乐" playlist:
 * 1) Prefer NetEase `special_type === 5`
 * 2) Fall back to name regex `/喜欢/` when no playlist carries `special_type === 5`
 */
export function findLikedPlaylist(
  playlists: readonly PlaylistSummary[]
): PlaylistSummary | undefined {
  const bySpecialType = playlists.find((p) => p.special_type === 5);
  if (bySpecialType) return bySpecialType;
  return playlists.find((p) => /喜欢/.test(p.name));
}

export function isLikedPlaylist(
  playlist: PlaylistSummary | null | undefined,
  allPlaylists?: readonly PlaylistSummary[]
): boolean {
  if (!playlist) return false;
  if (playlist.special_type === 5) return true;
  if (allPlaylists && allPlaylists.some((p) => p.special_type === 5)) {
    return false;
  }
  return /喜欢/.test(playlist.name);
}

export interface PlaylistDetail {
  playlist: PlaylistSummary;
  tracks: Track[];
}

export interface DailyRec {
  date: string;
  tracks: Track[];
  from_cache: boolean;
}

export interface PlayHistoryEntry {
  id: number;
  track: Track;
  played_at_ms: number;
  played_secs: number;
  completed: boolean;
  source: "cloud" | "local" | string;
}

export interface PlayHistoryPage {
  items: PlayHistoryEntry[];
  total: number;
  has_more: boolean;
  source: string;
}

export interface PlayRecordRankItem {
  rank: number;
  play_count: number;
  score: number;
  track: Track;
}

export interface PlayRecordRankPage {
  period: "week" | "all" | string;
  items: PlayRecordRankItem[];
  total: number;
}

export interface UserProfile {
  user_id: number;
  nickname: string;
  avatar_url: string;
  vip_type: number;
  signature: string;
}

export interface LyricWord {
  start_ms: number;
  end_ms: number;
  text: string;
  ruby?: string | null;
  romaji?: string | null;
}

export interface LyricLine {
  start_ms: number;
  end_ms: number;
  text: string;
  words: LyricWord[];
  translation: string | null;
  ruby?: string | null;
  romaji?: string | null;
}

export interface LyricData {
  lines: LyricLine[];
  source: "yrc" | "ttml" | "lrc" | "instrumental" | string;
  has_translation: boolean;
  instrumental?: boolean;
  provider?: string;
  has_phonetics?: boolean;
}

export interface LyricUpdatedEvent {
  track_id: number;
  lyric: LyricData;
}

export interface QrSession {
  key: string;
  url: string;
}

export interface QrStatus {
  code: number;
  status: string;
  message: string;
  logged_in: boolean;
  profile: UserProfile | null;
}

export interface SleepTimerSnapshot {
  active: boolean;
  duration_minutes: number;
  finish_current_track: boolean;
  waiting_track_end: boolean;
  target_timestamp_ms: number | null;
  remaining_ms: number;
}

export interface PlayerSnapshot {
  playing: boolean;
  position_ms: number;
  host_timestamp_ms: number;
  duration_ms: number;
  volume: number;
  playback_rate?: number;
  mpv_loaded: boolean;
  current_track: Track | null;
  stream_error?: string | null;
  stream_level?: string | null;
  /**
   * 是否正在准备播放（解析 URL / loadfile）。仅 libmpv 后端有效，旧快照可能缺省（按 false 处理）。
   * 为 true 时快照里的 playing 表示“准备就绪后将要播放”，不代表已经在走时间。
   */
  loading?: boolean;
  /** 当前实际取流返回的码率（bps），切歌/加载中为 0。 */
  stream_br?: number;
  /** 当前实际取流返回的编码类型（如 "mp3" / "flac"）。 */
  stream_encode_type?: string | null;
  /** 当前实际取流返回的采样率（Hz）。 */
  stream_sample_rate?: number | null;
  /** 当前实际取流返回的解码器/格式标识（如 "mp3float"）。 */
  stream_codec?: string | null;
  mode?: "sequential" | "single" | "shuffle";
  queue_kind?: "normal" | "heart";
  sleep_timer?: SleepTimerSnapshot;
  /** 「播完当前曲目后停止」是否开启；一次性停止后后端会复位为 false。 */
  stop_after_current?: boolean;
}

export interface PlayerQueueSnapshot {
  queue: Track[];
  queue_kind: "normal" | "heart";
  mode: "sequential" | "single" | "shuffle";
  /** 「播完当前曲目后停止」标记（队列级，正常/心动队列共用一个开关）。 */
  stop_after_current?: boolean;
}

export type SignalTone = "lossless" | "enhanced" | "resampled" | "degraded";

export interface SignalNode {
  stage: string;
  label: string;
  headline: string;
  detail: string;
  tone: SignalTone;
}

export interface SignalRawMetrics {
  mpv_loaded: boolean;
  playing: boolean;
  has_track: boolean;
  requested_quality: string;
  stream_level: string | null;
  stream_error: string | null;
  codec: string | null;
  bitrate_kbps: number | null;
  in_sample_rate: number | null;
  in_format: string | null;
  in_bit_depth: number | null;
  in_channels: string | null;
  out_sample_rate: number | null;
  out_format: string | null;
  out_bit_depth: number | null;
  out_channels: string | null;
  current_ao: string | null;
  audio_device: string | null;
  audio_device_label: string | null;
  audio_exclusive: boolean;
  fallback_notice?: string | null;
  af_chain: string | null;
  replaygain_mode?: string | null;
  replaygain_preamp_db?: number;
  playback_rate?: number;
  volume_pct: number;
  muted: boolean;
  resampled: boolean;
}

export interface AudioDeviceInfo {
  id: string;
  label: string;
  driver: string;
  is_auto: boolean;
  is_active: boolean;
  is_preferred: boolean;
}

export interface AudioDeviceListSnapshot {
  mpv_loaded: boolean;
  preferred_device: string;
  active_device: string;
  active_device_label: string;
  audio_exclusive: boolean;
  fallback_notice: string | null;
  devices: AudioDeviceInfo[];
}

export type EqFilterType = "peaking" | "low_shelf" | "high_shelf";

export interface EqBand {
  enabled: boolean;
  filter_type: EqFilterType;
  freq_hz: number;
  gain_db: number;
  q: number;
}

export interface EqConfig {
  enabled: boolean;
  preset_id: string;
  preset_name: string;
  preamp_db: number;
  auto_preamp: boolean;
  bands: EqBand[];
}

export interface ApoImportResult {
  config: EqConfig;
  imported_filters: number;
  skipped_lines: number;
  warnings: string[];
}

export type DiagnosticStatus = "ok" | "warning" | "error";

export type DiagnosticAction =
  | "unmute_and_restore_volume"
  | "disable_exclusive"
  | "reset_device_to_auto"
  | "reload_audio_output"
  | "bypass_eq";

export interface DiagnosticCheckItem {
  id: string;
  title: string;
  status: DiagnosticStatus;
  summary: string;
  detail: string;
  action: DiagnosticAction | null;
  action_label: string | null;
}

export interface AudioDiagnosticsReport {
  generated_at: string;
  app_version: string;
  os_info: string;
  overall_status: DiagnosticStatus;
  headline: string;
  mpv_loaded: boolean;
  mpv_dll_path: string | null;
  checks: DiagnosticCheckItem[];
  summary_text: string;
}

export interface AudioSignalPath {
  overall_tone: SignalTone;
  overall_label: string;
  is_idle: boolean;
  summary: string;
  advice: string | null;
  nodes: SignalNode[];
  raw: SignalRawMetrics;
}

export type QualityLevel = "standard" | "exhigh" | "lossless" | "hires" | "jymaster";

export const QUALITY_CYCLE: QualityLevel[] = [
  "standard",
  "exhigh",
  "lossless",
  "hires",
  "jymaster",
];

export const QUALITY_LABEL: Record<QualityLevel, string> = {
  standard: "标准",
  exhigh: "极高",
  lossless: "无损 FLAC",
  hires: "Hi-Res",
  jymaster: "超清母带",
};

export const QUALITY_LEVEL_OF_LABEL: Record<string, QualityLevel> = {
  标准: "standard",
  极高: "exhigh",
  "无损 FLAC": "lossless",
  无损: "lossless",
  "Hi-Res": "hires",
  超清母带: "jymaster",
};

/** Gold border is reserved for lossless-grade badges (DESIGN.md). */
export function isLosslessGrade(label: string): boolean {
  return /无损|FLAC|Hi-?Res|母带/i.test(label);
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function todayLabel(): string {
  const d = new Date();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · ${weekdays[d.getDay()]}`;
}

export function todayISO(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// ---------------------------------------------------------------------------
// M2 models: search, artist pages, follows, downloads, settings
// ---------------------------------------------------------------------------

export const SIDEBAR_MODULE_IDS = [
  "daily",
  "search",
  "following",
  "liked",
  "playlists",
  "history",
  "offline",
  "cloud",
  "settings",
] as const;
export type SidebarModuleId = (typeof SIDEBAR_MODULE_IDS)[number];

export interface ArtistSummary {
  id: number;
  name: string;
  avatar_url: string;
  album_size: number;
  alias: string;
  followed: boolean;
}

export interface ArtistDetail {
  id: number;
  name: string;
  avatar_url: string;
  cover_url: string;
  brief_desc: string;
  alias: string;
  album_size: number;
  music_size: number;
  mv_size: number;
  followed: boolean;
}

export interface AlbumSummary {
  id: number;
  name: string;
  cover_url: string;
  publish_time: number;
  size: number;
  company: string;
}

export interface AlbumDetail {
  id: number;
  name: string;
  cover_url: string;
  artist: string;
  artists?: Artist[];
  publish_time: number;
  size: number;
  company: string;
  description: string;
  sub_type?: string;
  tracks: Track[];
}

export interface AlbumPage {
  albums: AlbumSummary[];
  more: boolean;
  total: number;
}

export type SearchKind = "song" | "artist" | "album" | "playlist";

export interface SearchResult {
  keyword: string;
  kind: string;
  songs: Track[];
  artists: ArtistSummary[];
  albums: AlbumSummary[];
  playlists: PlaylistSummary[];
  song_count: number;
  artist_count: number;
  album_count: number;
  playlist_count: number;
  has_more: boolean;
}

export interface SuggestItem {
  keyword: string;
  /** `keyword` | `artist` | `song` */
  kind: string;
}

export interface ArtistSongsPage {
  songs: Track[];
  total: number;
  more: boolean;
}

export interface FollowedUser {
  user_id: number;
  nickname: string;
  avatar_url: string;
  signature: string;
}

export type DownloadState =
  | "queued"
  | "running"
  | "tagging"
  | "done"
  | "failed"
  | "cancelled";

export interface DownloadTask {
  track_id: number;
  title: string;
  artist: string;
  album: string;
  cover_url: string;
  quality: string;
  state: DownloadState;
  /** 0..1 */
  progress: number;
  bytes: number;
  total_bytes: number;
  path: string;
  error: string | null;
  /** True when a finished local file exists and will be preferred over streaming. */
  local_priority: boolean;
  /** `""` (omitted) = client download / NCM conversion, `"local_scan"` = indexed from a local music folder. */
  origin?: string;
  updated_at: number;
}

/** Origin marker for tracks indexed from a user's local music folders (mirrors Rust `ORIGIN_LOCAL_SCAN`). */
export const LOCAL_SCAN_ORIGIN = "local_scan";

export interface LocalScanItem {
  path: string;
  title: string;
  track_id: number;
  /** `added` | `updated` | `missing` | `skipped` | `failed` */
  status: string;
  reason: string;
}

export interface LocalScanOutcome {
  root: string;
  added: number;
  updated: number;
  unchanged: number;
  missing: number;
  skipped: number;
  failed: number;
  items: LocalScanItem[];
  scan_dirs: string[];
}

export interface CoverPick {
  path: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  data_url: string;
}

export interface OfflineTagsView {
  track_id: number;
  path: string;
  file_exists: boolean;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  track_number: number | null;
  has_lyrics: boolean;
  duration_ms: number;
  bitrate_kbps: number;
  format: string;
  quality_label: string;
  cover_mime: string;
  cover_data_url: string;
  is_local_scan: boolean;
  bytes: number;
}

export interface DuplicateCandidate {
  track_id: number;
  title: string;
  artist: string;
  album: string;
  path: string;
  quality: string;
  bytes: number;
  duration_ms: number;
  origin: string;
  is_local_scan: boolean;
  tier: number;
  score: number;
  recommended: boolean;
}

export interface DuplicateGroup {
  key: string;
  title: string;
  reason: string;
  recommended_track_id: number;
  tracks: DuplicateCandidate[];
}

export interface DuplicateReport {
  scanned: number;
  group_count: number;
  duplicate_count: number;
  groups: DuplicateGroup[];
}

export interface ImportedBackupTrack {
  id: number;
  resolved_track_id: number;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  quality_label: string;
  path: string;
  /** `netease` | `offline` | `local_library` | `local_path` | `missing` */
  kind: string;
  playable: boolean;
}

export interface ImportedPlaylistBackup {
  format: string;
  source_path: string;
  playlist_name: string;
  exported_at: string;
  version: number;
  tracks: ImportedBackupTrack[];
  skipped: number;
  warnings: string[];
  registered_local: number;
}

export interface NcmFileOutcome {
  path: string;
  title: string;
  /** Present when `status === "ok"`. */
  output_path: string;
  /** Track id registered in `downloads` (0 when conversion failed/skipped). */
  track_id: number;
  /** `ok` | `skipped` | `failed` */
  status: string;
  reason: string;
}

export interface NcmBatchOutcome {
  converted: number;
  skipped: number;
  failed: number;
  items: NcmFileOutcome[];
}

export interface HotkeySettings {
  enabled: boolean;
  toggle_play: string;
  prev: string;
  next: string;
  like: string;
}

export type TimePreset = "auto" | "dawn" | "day" | "sunset" | "night";

/** `"flat"` = 扁平二次元芙宁娜主题（白昼剧场 / 星夜独舞）；`"ocean"` = 实时光学水波主题（浅澜 / 深海）。 */
export type VisualStyle = "flat" | "ocean";

export const SALON_MEMBER_IDS = ["usher", "chevalmarin", "crabaletta", "singer"] as const;
export type SalonMemberId = (typeof SALON_MEMBER_IDS)[number];

export type ReplayGainMode = "no" | "track" | "album";

export type LyricPhoneticMode = "off" | "auto" | "ruby" | "romaji";

/** 音频淡入淡出配置（与 Rust `FadeConfig` 字段一致，snake_case）。 */
export interface FadeConfig {
  play_pause_enabled: boolean;
  /** 0..=3000 ms */
  play_pause_ms: number;
  track_switch_enabled: boolean;
  /** 0..=3000 ms */
  track_switch_ms: number;
}

export const DEFAULT_FADE_CONFIG: FadeConfig = {
  play_pause_enabled: true,
  play_pause_ms: 250,
  track_switch_enabled: true,
  track_switch_ms: 400,
};

export interface PlaylistUpdateResult {
  playlist_id: number;
  name: string | null;
  description: string | null;
}

/** Phase 25 audio-reactive visual mode: both / cover ring only / player-bar only / off. */
export type SpectrumMode = "both" | "cover" | "bar" | "off";

/** Spectrum peak-shaping algorithm: linear / power lone-peak / transient punch. */
export type SpectrumAlgorithm = "linear" | "power" | "punch";

/** Spectrum DSP parameters synchronized with Rust `set_spectrum_params` command. */
export interface SpectrumParams {
  spectrum_algorithm: SpectrumAlgorithm;
  /** 0.6 .. 3.2 */
  spectrum_gamma: number;
  /** 0.0 .. 0.30 */
  spectrum_floor: number;
  /** -3.0 .. 4.0 dB/oct */
  spectrum_tilt: number;
  /** 0.0 .. 14.0 dB */
  spectrum_bass_boost: number;
  /** 30 .. 220 ms */
  spectrum_release_ms: number;
  /** 0.6 .. 2.4 */
  spectrum_gain: number;
  spectrum_smooth3tap: boolean;
}

export const DEFAULT_SPECTRUM_PARAMS: SpectrumParams = {
  spectrum_algorithm: "power",
  spectrum_gamma: 1.85,
  spectrum_floor: 0.08,
  spectrum_tilt: 0.0,
  spectrum_bass_boost: 7.0,
  spectrum_release_ms: 75,
  spectrum_gain: 1.25,
  spectrum_smooth3tap: false,
};

export interface AppSettings {
  visual_style: VisualStyle;
  theme: WaterTheme;
  salon_member: SalonMemberId;
  /** `""` = theme default accent; otherwise `#RRGGBB`. */
  accent: string;
  /** 0.55 .. 1.0 */
  panel_alpha: number;
  time_of_day: TimePreset;
  weather: WeatherKind;
  auto_dive: boolean;
  motion: MotionTier;
  freeze_on_blur: boolean;
  /** Cap global rAF animations, spectrum & WebGL loops at 30fps for lower CPU/GPU usage. */
  fps_cap_30: boolean;
  sidebar_modules: SidebarModuleId[];
  quality: QualityLevel;
  audio_exclusive: boolean;
  audio_device: string;
  eq: EqConfig;
  replaygain_mode: ReplayGainMode;
  replaygain_preamp_db: number;
  replaygain_prevent_clip: boolean;
  playback_speed: number;
  keep_speed_on_track_change: boolean;
  continuous_play: boolean;
  fade_play_pause_enabled: boolean;
  fade_play_pause_ms: number;
  fade_track_switch_enabled: boolean;
  fade_track_switch_ms: number;
  lyric_phonetic_mode: LyricPhoneticMode;
  download_dir: string;
  hotkeys: HotkeySettings;
  show_perf_overlay: boolean;
  spectrum_mode: SpectrumMode;
  spectrum_algorithm: SpectrumAlgorithm;
  spectrum_gamma: number;
  spectrum_floor: number;
  spectrum_tilt: number;
  spectrum_bass_boost: number;
  spectrum_release_ms: number;
  spectrum_gain: number;
  spectrum_smooth3tap: boolean;
}

export const DEFAULT_HOTKEYS: HotkeySettings = {
  enabled: true,
  toggle_play: "Ctrl+Alt+Space",
  prev: "Ctrl+Alt+Left",
  next: "Ctrl+Alt+Right",
  like: "Ctrl+Alt+L",
};

export const DEFAULT_EQ_CONFIG: EqConfig = {
  enabled: false,
  preset_id: "flat",
  preset_name: "平直（默认）",
  preamp_db: 0,
  auto_preamp: true,
  bands: [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((freq_hz) => ({
    enabled: true,
    filter_type: "peaking",
    freq_hz,
    gain_db: 0,
    q: 1.41,
  })),
};

export const DEFAULT_SETTINGS: AppSettings = {
  visual_style: "flat",
  theme: "shallows",
  salon_member: "usher",
  accent: "",
  panel_alpha: 0.78,
  time_of_day: "auto",
  weather: "clear",
  auto_dive: true,
  motion: "ripple",
  freeze_on_blur: true,
  fps_cap_30: false,
  sidebar_modules: [...SIDEBAR_MODULE_IDS],
  quality: "jymaster",
  audio_exclusive: false,
  audio_device: "auto",
  eq: {
    ...DEFAULT_EQ_CONFIG,
    bands: DEFAULT_EQ_CONFIG.bands.map((b) => ({ ...b })),
  },
  replaygain_mode: "no",
  replaygain_preamp_db: 0,
  replaygain_prevent_clip: true,
  playback_speed: 1,
  keep_speed_on_track_change: false,
  continuous_play: false,
  fade_play_pause_enabled: DEFAULT_FADE_CONFIG.play_pause_enabled,
  fade_play_pause_ms: DEFAULT_FADE_CONFIG.play_pause_ms,
  fade_track_switch_enabled: DEFAULT_FADE_CONFIG.track_switch_enabled,
  fade_track_switch_ms: DEFAULT_FADE_CONFIG.track_switch_ms,
  lyric_phonetic_mode: "auto",
  download_dir: "",
  hotkeys: { ...DEFAULT_HOTKEYS },
  show_perf_overlay: false,
  spectrum_mode: "both",
  ...DEFAULT_SPECTRUM_PARAMS,
};

// ---------------------------------------------------------------------------
// M3 models: music cloud drive (listing / capacity / match / upload queue)
// ---------------------------------------------------------------------------

export interface CloudTrack {
  song_id: number;
  album_id: number;
  title: string;
  artist: string;
  album: string;
  cover_url: string;
  duration_ms: number;
  file_name: string;
  file_size: number;
  bitrate: number;
  file_type: string;
  quality_label: string;
  /** 官方曲库标签，不覆盖文件 quality_label。 */
  catalog_quality_label?: string;
  matched_song_id: number;
  added_at: number;
  uploaded: boolean;
  simple_song_id: number;
}

export interface CloudPage {
  tracks: CloudTrack[];
  count: number;
  used_bytes: number;
  total_bytes: number;
  has_more: boolean;
  limit: number;
  offset: number;
}

export interface CloudMatchResult {
  cloud_song_id: number;
  matched_song_id: number;
  matched: boolean;
  message: string;
  track: Track | null;
}

export type CloudUploadState =
  | "queued"
  | "hashing"
  | "checking"
  | "uploading"
  | "publishing"
  | "done"
  | "failed"
  | "cancelled";

export interface CloudUploadTask {
  id: string;
  path: string;
  file_name: string;
  file_type: string;
  title: string;
  artist: string;
  album: string;
  file_size: number;
  md5: string;
  bitrate: number;
  duration_ms: number;
  state: CloudUploadState;
  progress: number;
  uploaded_bytes: number;
  total_bytes: number;
  uploaded_chunks: number;
  total_chunks: number;
  /** "" | "instant" (MD5 秒传) | "nos" (NOS 分片上传) */
  mode: string;
  song_id: number;
  error: string | null;
  updated_at: number;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

// ---------------------------------------------------------------------------
// P0 playlist / discover contract (FurinaNCM v0.1.6-demo)
// 字段名全部 snake_case，与 Rust 侧 serde 序列化一致。
// ---------------------------------------------------------------------------

/**
 * 歌单可见性：`public` → wire `0`（普通），`private` → wire `10`（隐私）。
 * 网易云不是 1/0，转换集中在 `services/playlist.ts` 的 `privacyToWire`。
 */
export type PlaylistPrivacy = "public" | "private";

/** 歌单曲目写操作：`add` 加入 / `del` 移出（对应 `/playlist/manipulate/tracks` 的 `op`）。 */
export type PlaylistTrackOp = "add" | "del";

/** 歌单类型（网易云 `type` 字段，缺省 `NORMAL`）。 */
export type PlaylistKind = "NORMAL" | "VIDEO" | "SHARED";

/** P0 歌单行别名：与侧栏/网格里已有的 {@link PlaylistSummary} 是同一结构，仅为读起来更短。 */
export type Playlist = PlaylistSummary;

export interface ToplistEntry {
  id: number;
  name: string;
  cover_url: string;
  update_frequency: string;
  track_count: number;
  play_count: number;
  preview_tracks: Track[];
}

export interface ToplistDetail {
  id: number;
  name: string;
  cover_url: string;
  update_frequency: string;
  description: string;
  track_count: number;
  play_count: number;
  tracks: Track[];
}

export interface PlaylistCreateInput {
  name: string;
  privacy: PlaylistPrivacy;
  kind?: PlaylistKind;
}
