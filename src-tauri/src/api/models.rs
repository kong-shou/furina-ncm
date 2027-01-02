//! Internal domain models. Raw NetEase JSON is mapped to these types inside `api/`
//! and never forwarded to the frontend.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct UserProfile {
    pub user_id: u64,
    pub nickname: String,
    pub avatar_url: String,
    pub vip_type: i32,
    pub signature: String,
    /// 黑胶/SVIP 等级（来自 `vipRights.redVipLevel` / `redVipLevel`，0 表示未知）。
    #[serde(default)]
    pub red_vip_level: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArtistRef {
    pub id: u64,
    pub name: String,
}

/// Backwards-compatible alias for the previous artist reference type.
pub type Artist = ArtistRef;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Track {
    pub id: u64,
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub artist_id: u64,
    #[serde(default)]
    pub artists: Vec<ArtistRef>,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub album_id: u64,
    #[serde(default)]
    pub cover_url: String,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub quality_label: String,
    /// 当前账号在该曲目上真实可播放的音质档位（降序，由曲目自身音质元数据 × privilege × 会员分级计算）。
    #[serde(default)]
    pub playable_qualities: Vec<String>,
    /// 当前账号在该曲目上真实可播放的最高档位（`playable_qualities` 的首项；未知时为 `None`）。
    #[serde(default)]
    pub max_playable_quality: Option<String>,
    #[serde(default)]
    pub liked: bool,
    #[serde(default)]
    pub fee: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct Playlist {
    pub id: u64,
    pub name: String,
    pub cover_url: String,
    pub track_count: u64,
    pub creator: String,
    pub description: String,
    pub subscribed: bool,
    /// NetEase playlist `specialType` (`5` = "我喜欢的音乐").
    #[serde(default)]
    pub special_type: i32,
    /// NetEase playlist `updateTime` (Unix epoch milliseconds, 0 when unknown).
    /// Used together with the ordered track id list to decide whether the
    /// local cache still matches the cloud playlist.
    #[serde(default)]
    pub update_time: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlaylistDetail {
    pub playlist: Playlist,
    pub tracks: Vec<Track>,
    /// `true` when this detail was served from the local SQLite snapshot.
    /// The frontend uses this as the signal to revalidate in the background.
    #[serde(default)]
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DailyRec {
    pub date: String,
    pub tracks: Vec<Track>,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlayHistoryEntry {
    /// Local SQLite row ID (`0` for NetEase cloud multi-device recent entries).
    pub id: i64,
    pub track: Track,
    /// Unix epoch milliseconds when this track was played.
    pub played_at_ms: u64,
    /// Listened duration in seconds (populated for local SQLite entries).
    #[serde(default)]
    pub played_secs: u64,
    /// True when played through to completion (local SQLite entries).
    #[serde(default)]
    pub completed: bool,
    /// `"cloud"` | `"local"`
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct PlayHistoryPage {
    pub items: Vec<PlayHistoryEntry>,
    pub total: usize,
    pub has_more: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlayRecordRankItem {
    pub rank: u32,
    pub play_count: u64,
    pub score: u32,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct PlayRecordRankPage {
    /// `"week"` | `"all"`
    pub period: String,
    pub items: Vec<PlayRecordRankItem>,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrackUrl {
    pub id: u64,
    pub url: Option<String>,
    pub level: String,
    pub br: u32,
    pub size: u64,
    pub md5: String,
    pub fallback_from: Option<String>,
    /// 实际返回的编码类型（`type` / `encodeType`，如 `flac` / `mp3`）。
    #[serde(default)]
    pub encode_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QrSession {
    pub key: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QrStatus {
    pub code: i32,
    pub status: String,
    pub message: String,
    pub logged_in: bool,
    pub profile: Option<UserProfile>,
}

/// A playable stream/preload resolved for a track.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvedStream {
    pub track_id: u64,
    pub url: String,
    pub level: String,
    pub br: u32,
    #[serde(default)]
    pub encode_type: Option<String>,
}

// ---------------------------------------------------------------------------
// M2 models: search, artist pages, follows, downloads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ArtistSummary {
    pub id: u64,
    pub name: String,
    pub avatar_url: String,
    pub album_size: u32,
    pub alias: String,
    pub followed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ArtistDetail {
    pub id: u64,
    pub name: String,
    pub avatar_url: String,
    pub cover_url: String,
    pub brief_desc: String,
    pub alias: String,
    pub album_size: u32,
    pub music_size: u32,
    pub mv_size: u32,
    pub followed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct AlbumSummary {
    pub id: u64,
    pub name: String,
    pub cover_url: String,
    pub publish_time: i64,
    pub size: u32,
    pub company: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct AlbumPage {
    pub albums: Vec<AlbumSummary>,
    pub more: bool,
    pub total: u32,
}

/// Full album detail (`/weapi/v1/album/{id}`) exposed to the frontend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct AlbumDetail {
    pub id: u64,
    pub name: String,
    pub cover_url: String,
    pub artists: Vec<ArtistRef>,
    /// NetEase `publishTime` in unix milliseconds (`0` when unavailable).
    pub publish_time: i64,
    pub description: String,
    pub company: String,
    pub tracks: Vec<Track>,
}

/// One entry of the public toplist directory (`/weapi/toplist`).
///
/// A toplist *is* a playlist: `id` can be fed straight to
/// `library_playlist_detail` / `playlist_detail` for the full track list, so no
/// dedicated track pipeline exists for toplists.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ToplistEntry {
    /// Playlist id of the toplist (`0` when NetEase omits it).
    pub id: u64,
    pub name: String,
    pub cover_url: String,
    /// Human-readable refresh cadence, e.g. `"每天更新"`.
    pub update_frequency: String,
    pub track_count: u64,
    /// `playCount` may arrive as a scientific-notation string (`"1.2E7"`).
    pub play_count: u64,
    /// Preview tracks taken from `first` / `second` (may be empty).
    pub preview_tracks: Vec<Track>,
}

/// One toplist with its metadata and preview tracks (`/weapi/toplist/detail`).
///
/// `tracks` only holds the server-provided preview (`first` / `second`), never a
/// full `trackIds` expansion — the UI resolves the complete list through
/// `library_playlist_detail(id)`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ToplistDetail {
    pub id: u64,
    pub name: String,
    pub cover_url: String,
    pub update_frequency: String,
    pub description: String,
    pub track_count: u64,
    pub play_count: u64,
    /// Server-provided preview tracks (up to 3).
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct SearchResult {
    pub keyword: String,
    pub kind: String,
    pub songs: Vec<Track>,
    pub artists: Vec<ArtistSummary>,
    pub albums: Vec<AlbumSummary>,
    pub playlists: Vec<Playlist>,
    pub song_count: u32,
    pub artist_count: u32,
    pub album_count: u32,
    pub playlist_count: u32,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct SuggestItem {
    pub keyword: String,
    /// `keyword` | `artist` | `song`
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ArtistSongsPage {
    pub songs: Vec<Track>,
    pub total: u32,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct FollowedUser {
    pub user_id: u64,
    pub nickname: String,
    pub avatar_url: String,
    pub signature: String,
}

/// A download task as exposed to the frontend and persisted in SQLite `downloads`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct DownloadTask {
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: String,
    pub quality: String,
    /// `queued` | `running` | `tagging` | `done` | `failed` | `cancelled`
    pub state: String,
    pub progress: f64,
    pub bytes: u64,
    pub total_bytes: u64,
    pub path: String,
    pub error: Option<String>,
    /// True when a finished local file exists and will be preferred over streaming.
    pub local_priority: bool,
    /// `""` = client download / NCM conversion, `"local_scan"` = indexed from a local music folder.
    #[serde(default)]
    pub origin: String,
    pub updated_at: u64,
}

/// Application settings persisted to the SQLite `settings` table.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct HotkeySettings {
    pub enabled: bool,
    pub toggle_play: String,
    pub prev: String,
    pub next: String,
    pub like: String,
}

impl Default for HotkeySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            toggle_play: "Ctrl+Alt+Space".to_string(),
            prev: "Ctrl+Alt+Left".to_string(),
            next: "Ctrl+Alt+Right".to_string(),
            like: "Ctrl+Alt+L".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppSettings {
    /// Visual style engine: `"flat"` (白昼剧场 / 星夜独舞) or `"ocean"` (浅澜 / 深海 WebGL2).
    pub visual_style: String,
    pub theme: String,
    /// Salon Solitaire mascot riding the progress bar in flat theme:
    /// `"usher"` | `"chevalmarin"` | `"crabaletta"` | `"singer"`.
    pub salon_member: String,
    pub accent: String,
    pub panel_alpha: f64,
    pub time_of_day: String,
    pub weather: String,
    pub auto_dive: bool,
    pub motion: String,
    pub freeze_on_blur: bool,
    pub sidebar_modules: Vec<String>,
    pub quality: String,
    pub audio_exclusive: bool,
    pub audio_device: String,
    pub eq: crate::audio::eq::EqConfig,
    /// ReplayGain mode passed to libmpv: `"no"` | `"track"` | `"album"`.
    pub replaygain_mode: String,
    /// ReplayGain preamp adjustment in dB (`-12.0..=12.0`).
    pub replaygain_preamp_db: f64,
    /// Prevent clipping when applying ReplayGain (`replaygain-clip=no` when true).
    pub replaygain_prevent_clip: bool,
    /// Preferred playback speed (`0.5..=2.0`, default `1.0`).
    pub playback_speed: f64,
    /// Whether to preserve playback speed across track switches.
    pub keep_speed_on_track_change: bool,
    /// Auto-append NetEase similar/heart recommendations near the end of the last queued track.
    #[serde(default)]
    pub continuous_play: bool,
    /// Japanese lyric phonetic display mode: `"off"` | `"auto"` | `"ruby"` | `"romaji"`.
    #[serde(default = "default_lyric_phonetic_mode")]
    pub lyric_phonetic_mode: String,
    pub download_dir: String,
    pub hotkeys: HotkeySettings,
    pub show_perf_overlay: bool,
    /// Phase 25 audio spectrum visuals: `"both"` | `"cover"` | `"bar"` | `"off"`.
    #[serde(default = "default_spectrum_mode")]
    pub spectrum_mode: String,
    /// Owner-approved peak mapping: `"linear"` | `"power"` (default) | `"punch"`.
    #[serde(default = "default_spectrum_algorithm")]
    pub spectrum_algorithm: String,
    /// Power/Punch gamma contrast expansion (`0.6..=3.2`, default `1.85`).
    pub spectrum_gamma: f64,
    /// Power/Punch floor cut (`0.0..=0.30`, default `0.08`).
    pub spectrum_floor: f64,
    /// Live spectral tilt in dB/oct relative to 32 Hz (`-3.0..=4.0`, default `0.0`).
    pub spectrum_tilt: f64,
    /// Live low-shelf boost in dB, full 32–130 Hz with cosine fade to 0 dB at 320 Hz
    /// (`0.0..=14.0`, default `7.0`).
    pub spectrum_bass_boost: f64,
    /// Power/Punch falling ballistic nominal 95% release (`30..=220 ms`, default `75`).
    pub spectrum_release_ms: f64,
    /// Power/Punch sensitivity multiplier (`0.6..=2.4`, default `1.25`).
    pub spectrum_gain: f64,
    /// Optional 3-tap single-bar smoothing (`[0.10, 0.80, 0.10]`, default `false`).
    pub spectrum_smooth3tap: bool,
    /// Frontend 30fps power-saving frame cap (`fps_cap_30`, default `false`).
    #[serde(default)]
    pub fps_cap_30: bool,
    /// Enable play/resume fade-in and pause fade-out (default `true`).
    #[serde(default = "default_fade_enabled")]
    pub fade_play_pause_enabled: bool,
    /// Play/pause fade duration in ms (`0..=3000`, default `250`).
    #[serde(default = "default_fade_play_pause_ms")]
    pub fade_play_pause_ms: u32,
    /// Enable track-switch fade-out + fade-in (default `true`).
    #[serde(default = "default_fade_enabled")]
    pub fade_track_switch_enabled: bool,
    /// Track-switch fade duration in ms (`0..=3000`, default `400`).
    #[serde(default = "default_fade_track_switch_ms")]
    pub fade_track_switch_ms: u32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            visual_style: "flat".to_string(),
            theme: "shallows".to_string(),
            salon_member: "usher".to_string(),
            accent: String::new(),
            panel_alpha: 0.78,
            time_of_day: "auto".to_string(),
            weather: "clear".to_string(),
            auto_dive: true,
            motion: "ripple".to_string(),
            freeze_on_blur: true,
            sidebar_modules: default_sidebar_modules(),
            quality: "jymaster".to_string(),
            audio_exclusive: false,
            audio_device: crate::audio::devices::AUTO_AUDIO_DEVICE.to_string(),
            eq: crate::audio::eq::EqConfig::default(),
            replaygain_mode: "no".to_string(),
            replaygain_preamp_db: 0.0,
            replaygain_prevent_clip: true,
            playback_speed: 1.0,
            keep_speed_on_track_change: false,
            continuous_play: false,
            lyric_phonetic_mode: default_lyric_phonetic_mode(),
            download_dir: String::new(),
            hotkeys: HotkeySettings::default(),
            show_perf_overlay: false,
            spectrum_mode: default_spectrum_mode(),
            spectrum_algorithm: default_spectrum_algorithm(),
            spectrum_gamma: 1.85,
            spectrum_floor: 0.08,
            spectrum_tilt: 0.0,
            spectrum_bass_boost: 7.0,
            spectrum_release_ms: 75.0,
            spectrum_gain: 1.25,
            spectrum_smooth3tap: false,
            fps_cap_30: false,
            fade_play_pause_enabled: true,
            fade_play_pause_ms: crate::audio::fade::FADE_PLAY_PAUSE_DEFAULT_MS,
            fade_track_switch_enabled: true,
            fade_track_switch_ms: crate::audio::fade::FADE_TRACK_SWITCH_DEFAULT_MS,
        }
    }
}

fn default_fade_enabled() -> bool {
    true
}

fn default_fade_play_pause_ms() -> u32 {
    crate::audio::fade::FADE_PLAY_PAUSE_DEFAULT_MS
}

fn default_fade_track_switch_ms() -> u32 {
    crate::audio::fade::FADE_TRACK_SWITCH_DEFAULT_MS
}

fn default_spectrum_mode() -> String {
    "both".to_string()
}

fn default_spectrum_algorithm() -> String {
    "power".to_string()
}

pub fn default_sidebar_modules() -> Vec<String> {
    vec![
        "daily", "search", "following", "liked", "playlists", "history", "offline", "cloud",
        "settings",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

impl AppSettings {
    /// Validate and normalize user supplied values (never trust persisted/JS input).
    pub fn sanitize(mut self) -> Self {
        if !matches!(self.visual_style.as_str(), "flat" | "ocean") {
            self.visual_style = "flat".to_string();
        }
        if self.theme != "deep" {
            self.theme = "shallows".to_string();
        }
        if !matches!(
            self.salon_member.as_str(),
            "usher" | "chevalmarin" | "crabaletta" | "singer"
        ) {
            self.salon_member = "usher".to_string();
        }
        self.accent = normalize_hex_accent(&self.accent).unwrap_or_default();
        if !self.panel_alpha.is_finite() {
            self.panel_alpha = 0.78;
        }
        self.panel_alpha = self.panel_alpha.clamp(0.55, 1.0);
        if !matches!(self.time_of_day.as_str(), "auto" | "dawn" | "day" | "sunset" | "night") {
            self.time_of_day = "auto".to_string();
        }
        if !matches!(self.weather.as_str(), "clear" | "cloudy" | "rain" | "starry") {
            self.weather = "clear".to_string();
        }
        if !matches!(self.motion.as_str(), "calm" | "ripple" | "vivid") {
            self.motion = "ripple".to_string();
        }
        if !QUALITY_LEVELS.contains(&self.quality.as_str()) {
            self.quality = "jymaster".to_string();
        }
        let known = default_sidebar_modules();
        let mut seen = Vec::new();
        for m in self.sidebar_modules {
            if known.contains(&m) && !seen.contains(&m) {
                seen.push(m);
            }
        }
        if seen.is_empty() {
            seen = known;
        }
        // Keep stable canonical order regardless of input order.
        let mut canonical = default_sidebar_modules();
        canonical.retain(|m| seen.contains(m));
        self.sidebar_modules = canonical;
        self.hotkeys.toggle_play = self.hotkeys.toggle_play.trim().to_string();
        self.hotkeys.prev = self.hotkeys.prev.trim().to_string();
        self.hotkeys.next = self.hotkeys.next.trim().to_string();
        self.hotkeys.like = self.hotkeys.like.trim().to_string();
        self.audio_device = crate::audio::devices::normalize_audio_device_id(&self.audio_device);
        self.eq = self.eq.sanitize();
        let rg = self.replaygain_mode.trim().to_ascii_lowercase();
        self.replaygain_mode = match rg.as_str() {
            "track" | "album" => rg,
            _ => "no".to_string(),
        };
        if !self.replaygain_preamp_db.is_finite() {
            self.replaygain_preamp_db = 0.0;
        }
        self.replaygain_preamp_db = (self.replaygain_preamp_db.clamp(-12.0, 12.0) * 10.0).round() / 10.0;
        if !self.playback_speed.is_finite() || self.playback_speed <= 0.0 {
            self.playback_speed = 1.0;
        }
        self.playback_speed = (self.playback_speed.clamp(0.5, 2.0) * 100.0).round() / 100.0;
        let pm = self.lyric_phonetic_mode.trim().to_ascii_lowercase();
        self.lyric_phonetic_mode = match pm.as_str() {
            "off" | "auto" | "ruby" | "romaji" => pm,
            _ => "auto".to_string(),
        };
        self.download_dir = self.download_dir.trim().to_string();
        self.spectrum_mode = crate::audio::spectrum::sanitize_spectrum_mode(&self.spectrum_mode);
        self.spectrum_algorithm =
            crate::audio::spectrum::sanitize_spectrum_algorithm(&self.spectrum_algorithm);
        let clamp_f64 = |value: f64, default: f64, lo: f64, hi: f64| -> f64 {
            if value.is_finite() {
                value.clamp(lo, hi)
            } else {
                default
            }
        };
        self.spectrum_gamma = clamp_f64(self.spectrum_gamma, 1.85, 0.6, 3.2);
        self.spectrum_floor = clamp_f64(self.spectrum_floor, 0.08, 0.0, 0.30);
        self.spectrum_tilt = clamp_f64(self.spectrum_tilt, 0.0, -3.0, 4.0);
        self.spectrum_bass_boost = clamp_f64(self.spectrum_bass_boost, 7.0, 0.0, 14.0);
        self.spectrum_release_ms = clamp_f64(self.spectrum_release_ms, 75.0, 30.0, 220.0);
        self.spectrum_gain = clamp_f64(self.spectrum_gain, 1.25, 0.6, 2.4);
        self.fade_play_pause_ms = crate::audio::fade::clamp_fade_ms(self.fade_play_pause_ms);
        self.fade_track_switch_ms = crate::audio::fade::clamp_fade_ms(self.fade_track_switch_ms);
        self
    }

    /// Fade configuration snapshot derived from persisted settings.
    pub fn fade_config(&self) -> crate::audio::fade::FadeConfig {
        crate::audio::fade::FadeConfig {
            play_pause_enabled: self.fade_play_pause_enabled,
            play_pause_ms: crate::audio::fade::clamp_fade_ms(self.fade_play_pause_ms),
            track_switch_enabled: self.fade_track_switch_enabled,
            track_switch_ms: crate::audio::fade::clamp_fade_ms(self.fade_track_switch_ms),
        }
    }

    /// Typed DSP params for boot-time / hot-apply wiring.
    pub fn spectrum_params(&self) -> crate::audio::spectrum::SpectrumParams {
        crate::audio::spectrum::SpectrumParams {
            algorithm: crate::audio::spectrum::SpectrumAlgorithm::from_raw(
                &self.spectrum_algorithm,
            ),
            gamma: self.spectrum_gamma as f32,
            floor: self.spectrum_floor as f32,
            tilt: self.spectrum_tilt as f32,
            bass_boost: self.spectrum_bass_boost as f32,
            release_ms: self.spectrum_release_ms as f32,
            gain: self.spectrum_gain as f32,
            smooth3tap: self.spectrum_smooth3tap,
        }
        .sanitize()
    }
}

fn default_lyric_phonetic_mode() -> String {
    "auto".to_string()
}

/// Accepts `#RRGGBB` (with or without leading `#`); anything else yields `None`.
pub fn normalize_hex_accent(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(format!("#{}", hex.to_ascii_uppercase()))
    } else {
        None
    }
}

/// Quality levels in descending order (VIP privilege ladder).
pub const QUALITY_LEVELS: &[&str] = &["jymaster", "hires", "lossless", "exhigh", "standard"];

/// 把网易云返回的各种音质写法（英文档位、简写、中文标签）规范化为内部档位。
/// 未知写法返回 `None`（调用方必须保守处理，不能猜高档）。
pub fn canonical_quality_level(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "jymaster" | "sky" | "jyeffect" | "超清母带" => Some("jymaster"),
        "hires" | "hi-res" | "hi_res" | "hr" | "高解析" => Some("hires"),
        "lossless" | "sq" | "flac" | "无损" | "无损 flac" | "无损flac" => Some("lossless"),
        "exhigh" | "h" | "higher" | "极高" => Some("exhigh"),
        "standard" | "m" | "l" | "128k" | "128" | "标准" => Some("standard"),
        _ => None,
    }
}

/// 档位在 `QUALITY_LEVELS` 中的位次（越小音质越高）。未知档位按最低档处理。
pub fn quality_rank(level: &str) -> usize {
    QUALITY_LEVELS
        .iter()
        .position(|l| *l == level)
        .unwrap_or(QUALITY_LEVELS.len() - 1)
}

/// 码率兜底阈值（单位 bps）。注意 1_999_000 属于 hires，而不是超清母带。
pub fn quality_from_bitrate(bitrate: u64) -> &'static str {
    if bitrate >= 4_000_000 {
        "jymaster"
    } else if bitrate >= 1_500_000 {
        "hires"
    } else if bitrate >= 900_000 {
        "lossless"
    } else if bitrate >= 300_000 {
        "exhigh"
    } else {
        "standard"
    }
}

/// 账号会员等级（仅由 profile 的 `vipType` / `redVipLevel` 推导）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MembershipTier {
    Free,
    Vip,
    Svip,
}

impl MembershipTier {
    /// `vip_type <= 0` → Free；否则 `red_vip_level >= 1` → Svip；否则 Vip。
    pub fn from_vip(vip_type: i32, red_vip_level: i32) -> Self {
        if vip_type <= 0 {
            MembershipTier::Free
        } else if red_vip_level >= 1 {
            MembershipTier::Svip
        } else {
            MembershipTier::Vip
        }
    }

    /// 该会员等级理论上能请求的最高档位（还要再和曲目自身的 privilege 取较低者）。
    pub fn cap_level(self) -> &'static str {
        match self {
            MembershipTier::Free => "exhigh",
            MembershipTier::Vip => "hires",
            MembershipTier::Svip => "jymaster",
        }
    }

    fn code(self) -> u8 {
        match self {
            MembershipTier::Free => 0,
            MembershipTier::Vip => 1,
            MembershipTier::Svip => 2,
        }
    }

    fn from_code(code: u8) -> Self {
        match code {
            2 => MembershipTier::Svip,
            1 => MembershipTier::Vip,
            _ => MembershipTier::Free,
        }
    }
}

/// 当前进程内最近一次 `set_profile` 所确定的账号会员等级（默认 Free）。
static ACCOUNT_TIER: AtomicU8 = AtomicU8::new(0);

/// 由登录态 profile 更新全局账号会员等级（`ApiClient::set_profile` 调用）。
pub fn set_account_membership(vip_type: i32, red_vip_level: i32) {
    ACCOUNT_TIER.store(
        MembershipTier::from_vip(vip_type, red_vip_level).code(),
        Ordering::Relaxed,
    );
}

/// 读取当前全局账号会员等级。
pub fn account_membership() -> MembershipTier {
    MembershipTier::from_code(ACCOUNT_TIER.load(Ordering::Relaxed))
}

/// 曲目当前账号真实可播的最高档位（`playable_qualities` 严格降序的首项）。
pub fn highest_playable_level(track: &Track) -> Option<&str> {
    track
        .playable_qualities
        .iter()
        .filter_map(|q| canonical_quality_level(q))
        .min_by_key(|q| quality_rank(q))
        .or_else(|| {
            track
                .max_playable_quality
                .as_deref()
                .and_then(canonical_quality_level)
        })
}

/// 纯函数：给定全局偏好 `preferred` 和曲目实际可播档位，返回本次应该请求的档位。
/// 规则：在曲目中选「质量不高于 preferred」的最高档；若 `playable_qualities` 为空
/// （老数据/未知）则直接回落到 `canonical(preferred)`；绝不修改任何全局偏好。
pub fn resolve_request_level(preferred: &str, track: &Track) -> String {
    let pref = canonical_quality_level(preferred).unwrap_or("standard");
    let pref_rank = quality_rank(pref);
    let mut best: Option<&'static str> = None;
    for raw in &track.playable_qualities {
        let Some(level) = canonical_quality_level(raw) else {
            continue;
        };
        let r = quality_rank(level);
        // 只接受质量不高于偏好的档位（位次 >= 偏好位次），在其中选位次最小（最高）的。
        if r >= pref_rank && best.map_or(true, |b| r < quality_rank(b)) {
            best = Some(level);
        }
    }
    match best {
        Some(level) => level.to_string(),
        None => {
            if track.playable_qualities.is_empty() {
                pref.to_string()
            } else {
                // 曲目可播列表里没有不高于偏好的已知档位（异常数据）：保守给最低档。
                "standard".to_string()
            }
        }
    }
}

pub fn quality_label(level: &str) -> &'static str {
    match level {
        "jymaster" => "超清母带",
        "hires" => "Hi-Res",
        "lossless" => "无损 FLAC",
        "exhigh" => "极高",
        _ => "标准",
    }
}

/// Convert API quality level into the label shown on tracks that did not carry one.
pub fn level_display(level: &str) -> String {
    quality_label(level).to_string()
}

// ---------------------------------------------------------------------------
// M3 models: music cloud drive (listing / capacity / match / upload pipeline)
// ---------------------------------------------------------------------------

/// A track stored in the user's NetEase music cloud drive.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CloudTrack {
    /// Cloud song id used by `/user/cloud/del` and `/cloud/match`.
    pub song_id: u64,
    pub album_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: String,
    pub duration_ms: u64,
    pub file_name: String,
    pub file_size: u64,
    /// Bitrate in bits per second (e.g. 320000 / 999000).
    pub bitrate: u32,
    /// Lowercase container extension: `mp3` | `flac` | `wav` | `m4a` ...
    pub file_type: String,
    pub quality_label: String,
    /// Official catalog song id resolved by `/cloud/match` (0 = not matched).
    pub matched_song_id: u64,
    /// Upload timestamp in unix milliseconds.
    pub added_at: u64,
    /// True when a real audio file lives in the cloud drive.
    pub uploaded: bool,
    /// Official `simpleSong` id referenced by matched entries (0 for raw uploads).
    pub simple_song_id: u64,
}

/// One page of the cloud drive plus account capacity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CloudPage {
    pub tracks: Vec<CloudTrack>,
    pub count: u64,
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub has_more: bool,
    pub limit: u32,
    pub offset: u32,
}

/// Outcome of matching a cloud track against the official catalog.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CloudMatchResult {
    pub cloud_song_id: u64,
    pub matched_song_id: u64,
    pub matched: bool,
    pub message: String,
    /// Official catalog track (full cover + lyric metadata) when matched.
    pub track: Option<Track>,
}

/// A queued/running cloud upload as exposed to the frontend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct CloudUploadTask {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub file_type: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub file_size: u64,
    pub md5: String,
    pub bitrate: u32,
    pub duration_ms: u64,
    /// `queued` | `hashing` | `checking` | `uploading` | `publishing` | `done` | `failed` | `cancelled`
    pub state: String,
    /// 0.0 – 1.0 overall progress.
    pub progress: f64,
    pub uploaded_bytes: u64,
    pub total_bytes: u64,
    pub uploaded_chunks: u32,
    pub total_chunks: u32,
    /// Empty until resolved; then `instant` (MD5 秒传) or `nos` (NOS 分片上传).
    pub mode: String,
    /// Cloud song id once known (check hit / published).
    pub song_id: u64,
    pub error: Option<String>,
    pub updated_at: u64,
}

// ---------------------------------------------------------------------------
// Read-only comments (song / playlist / album)
// ---------------------------------------------------------------------------
// JSON contract for the TS frontend uses camelCase field names; enums use
// snake_case string values ("song" / "playlist" / "album", "recommend" / ...).

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CommentResourceKind {
    Song,
    Playlist,
    Album,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CommentSort {
    Recommend,
    Hot,
    Latest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentUser {
    pub user_id: u64,
    pub nickname: String,
    pub avatar_url: String,
    pub vip_type: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentBeReplied {
    pub comment_id: u64,
    pub user_id: u64,
    pub nickname: String,
    pub content: String,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentItem {
    pub comment_id: u64,
    pub content: String,
    pub time: i64,
    pub time_str: String,
    pub liked_count: u32,
    pub liked: bool,
    pub reply_count: u32,
    pub ip_location: String,
    pub user: CommentUser,
    pub be_replied: Vec<CommentBeReplied>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentPage {
    pub total_count: u64,
    pub has_more: bool,
    pub cursor: Option<String>,
    pub comments: Vec<CommentItem>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fps_cap_30_defaults_false_and_serde_roundtrips() {
        assert!(!AppSettings::default().fps_cap_30);

        // Missing field (legacy frontend payload / persisted config) deserializes as false.
        let missing: AppSettings = serde_json::from_str(r#"{"theme":"deep"}"#).unwrap();
        assert!(!missing.fps_cap_30);

        // Explicit true survives serialization and deserialization under the exact key name.
        let enabled = AppSettings {
            fps_cap_30: true,
            ..AppSettings::default()
        };
        let json = serde_json::to_value(&enabled).unwrap();
        assert_eq!(json.get("fps_cap_30").and_then(|v| v.as_bool()), Some(true));
        let parsed: AppSettings = serde_json::from_value(json).unwrap();
        assert!(parsed.fps_cap_30);
        assert_eq!(parsed, enabled);
    }
}
