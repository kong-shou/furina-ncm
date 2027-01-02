//! Resident playback engine: state machine + isolated queues + ~15s next-track
//! preload + `/scrobble` reporting on track switch / completion.
//!
//! The engine keeps an authoritative playback clock extrapolated from
//! `host_timestamp_ms`, mirroring play/pause/volume to libmpv when the DLL is
//! available and degrading gracefully when it is not.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use super::devices::{
    device_is_present, normalize_audio_device_id, parse_mpv_device_list,
    resolve_device_display_label, AudioDeviceListSnapshot, AUTO_AUDIO_DEVICE,
};
use super::diagnostics::{build_audio_diagnostics, AudioDiagnosticsReport, DiagnosticsInput};
use super::eq::{build_mpv_af_chain, describe_eq_for_signal_path, EqConfig};
use super::fade::{cancel_generation, fade_volume, is_current, next_generation, FadeConfig};
use super::mpv_ffi::{Mpv, MpvLoader};
use super::queue::{PlayMode, PlayQueue, QueueKind};
use super::signal_path::{build_audio_signal_path, AudioSignalPath, SignalPathInput};
use super::sleep_timer::{SleepTimerOutcome, SleepTimerSnapshot, SleepTimerState};
use crate::api::models::{AppSettings, Track, QUALITY_LEVELS};

/// Trigger next-track preload when remaining playback time reaches ~15 seconds.
pub const PRELOAD_THRESHOLD_MS: u64 = 15_000;
/// Maximum number of tracks persisted per queue in SQLite playback memory.
pub const MAX_PERSISTED_QUEUE_TRACKS: usize = 400;
/// 断点续播落点容差：mpv 位置达到 target 或距 target ≤ 该值即视为已落点。
const RESUME_LAND_TOLERANCE_MS: u64 = 800;
/// 加载超时/早期 EOF 时展示给用户的流错误文案。
pub const STREAM_LOAD_FAILED_MSG: &str = "音源加载失败，请重试";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerSnapshot {
    pub playing: bool,
    /// 显式加载态：发起切歌/冷启动起播/解析 URL/mpv loadfile 起为 true；
    /// mpv 真正开始出声（file-loaded 且非 paused-for-cache）或暂停/出错/取消时回到 false。
    #[serde(default)]
    pub loading: bool,
    pub position_ms: u64,
    pub host_timestamp_ms: u64,
    pub duration_ms: u64,
    pub volume: f32,
    #[serde(default = "default_playback_rate")]
    pub playback_rate: f64,
    pub mpv_loaded: bool,
    pub current_track: Option<Track>,
    #[serde(default)]
    pub stream_error: Option<String>,
    #[serde(default)]
    pub stream_level: Option<String>,
    /// 实际取流返回的码率（bps；`0` 表示未知 / 本地文件）。
    #[serde(default)]
    pub stream_br: u32,
    /// 实际取流返回的编码类型（`flac` / `mp3` 等）。
    #[serde(default)]
    pub stream_encode_type: Option<String>,
    /// mpv 实测采样率（Hz）。
    #[serde(default)]
    pub stream_sample_rate: Option<u32>,
    /// mpv 实测音频编码（如 `flac` / `mp3float`）。
    #[serde(default)]
    pub stream_codec: Option<String>,
    #[serde(default)]
    pub mode: PlayMode,
    #[serde(default)]
    pub queue_kind: QueueKind,
    /// 播完当前曲目后停止（一次性开关）：由 `player_set_stop_after_current` 置位，
    /// 引擎在「自然播完」时消费并自动复位为 false。
    #[serde(default)]
    pub stop_after_current: bool,
    #[serde(default)]
    pub sleep_timer: SleepTimerSnapshot,
}

fn default_playback_rate() -> f64 {
    1.0
}

fn normalize_playback_speed(speed: f64) -> f64 {
    if !speed.is_finite() || speed <= 0.0 {
        return 1.0;
    }
    (speed.clamp(0.5, 2.0) * 100.0).round() / 100.0
}

fn normalize_replaygain_mode(mode: &str) -> String {
    match mode.trim().to_ascii_lowercase().as_str() {
        "track" => "track".to_string(),
        "album" => "album".to_string(),
        _ => "no".to_string(),
    }
}

fn normalize_replaygain_preamp(db: f64) -> f64 {
    if !db.is_finite() {
        return 0.0;
    }
    (db.clamp(-12.0, 12.0) * 10.0).round() / 10.0
}

/// Resolve a relative seek into an absolute millisecond target.
///
/// - a `delta_sec` that is not finite (NaN / ±Inf) counts as 0, i.e. "stay where we are";
/// - the result is clamped to `0..=duration_ms`, so an unknown duration (`0`) clamps to `0`
///   and a bad delta can never hand an out-of-range position to libmpv.
fn seek_delta_target_ms(position_ms: u64, duration_ms: u64, delta_sec: f64) -> u64 {
    let upper = duration_ms;
    let base = position_ms.min(upper) as i64;
    let delta_ms = if delta_sec.is_finite() {
        // Keep the addition far away from i64 overflow even for absurd inputs.
        (delta_sec * 1000.0)
            .round()
            .clamp(-(u32::MAX as f64), u32::MAX as f64) as i64
    } else {
        0
    };
    let target = base.saturating_add(delta_ms);
    if target <= 0 {
        0
    } else {
        (target as u64).min(upper)
    }
}

fn scale_elapsed_ms(elapsed_ms: u64, rate: f64) -> u64 {
    let r = normalize_playback_speed(rate);
    if (r - 1.0).abs() < 1e-6 {
        elapsed_ms
    } else {
        ((elapsed_ms as f64) * r).round() as u64
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerQueueSnapshot {
    pub queue: Vec<Track>,
    pub queue_kind: QueueKind,
    pub mode: PlayMode,
    /// 队列级「播完停止」开关（与 `PlayerSnapshot::stop_after_current` 同源）。
    #[serde(default)]
    pub stop_after_current: bool,
}

/// Persisted playback memory restored across app restarts (always restored paused).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlaybackMemory {
    #[serde(default)]
    pub normal_tracks: Vec<Track>,
    #[serde(default)]
    pub normal_cursor: Option<usize>,
    #[serde(default)]
    pub heart_tracks: Vec<Track>,
    #[serde(default)]
    pub heart_cursor: Option<usize>,
    #[serde(default)]
    pub active_queue: QueueKind,
    #[serde(default)]
    pub mode: PlayMode,
    #[serde(default = "default_memory_volume")]
    pub volume: f32,
    #[serde(default)]
    pub current_track: Option<Track>,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub stream_level: Option<String>,
    #[serde(default)]
    pub saved_at_ms: u64,
}

fn default_memory_volume() -> f32 {
    0.85
}

/// Hooks implemented by the IPC layer to perform network & local persistence side effects.
pub trait EngineEvents: Send + Sync {
    /// Report real listened seconds on track switch or completion (local history + NetEase scrobble).
    fn on_scrobble(&self, track: &Track, played_secs: u64, completed: bool);
    /// Preload/resolve the next track's stream URL about 15s before it starts.
    fn on_preload(&self, next: &Track, quality: &str);
    /// Fetch and append continuous-play recommendations near the end of the last queued track.
    fn on_queue_tail_recommend(&self, _seed: &Track, _existing_ids: Vec<u64>) {}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlaybackState {
    Idle,
    Playing,
    Paused,
}

struct PlaybackMachine {
    state: PlaybackState,
    position_ms: u64,
    anchor_ms: u64,
    duration_ms: u64,
    volume: f32,
    playback_rate: f64,
    current_track: Option<Track>,
    /// 显式加载态：从发起切歌/冷启动起播/解析 URL/loadfile 开始为 true；
    /// mpv 真正出声（file-loaded 且非 paused-for-cache）或暂停/出错/取消/超时后回到 false。
    /// loading 期间时钟冻结，snapshot 不做墙钟外推。
    loading: bool,
    /// Real played milliseconds for the current track (used by scrobble).
    played_ms: u64,
    /// Last playback / stream error for the current track (cleared on switch or success).
    stream_error: Option<String>,
    /// Resolved audio quality level (e.g. `local`, `hires`, `exhigh`).
    stream_level: Option<String>,
    /// Actual bitrate returned by song/url (bps; 0 = unknown / local file).
    stream_br: u32,
    /// Actual encode type returned by song/url (flac / mp3 ...).
    stream_encode_type: Option<String>,
    /// mpv measured sample rate (Hz) for the current media.
    stream_sample_rate: Option<u32>,
    /// mpv measured audio codec name.
    stream_codec: Option<String>,
}

struct CoreState {
    machine: PlaybackMachine,
    queue: PlayQueue,
    quality: String,
    keep_speed_on_track_change: bool,
    continuous_play: bool,
    preload_done_for: Option<u64>,
    continuous_requested_for: Option<(u64, usize)>,
    sleep_timer: SleepTimerState,
    /// Set by natural auto-advance inside `tick_locked`; consumed by the engine
    /// to arm the fade-in on the newly loaded track.
    track_change_fade_pending: bool,
}

enum Action {
    Scrobble {
        track: Track,
        seconds: u64,
        completed: bool,
    },
    Preload {
        next: Track,
        quality: String,
    },
    QueueTailRecommend {
        seed: Track,
        existing_ids: Vec<u64>,
    },
}

struct AudioOutputState {
    preferred_device: String,
    effective_device: String,
    fallback_notice: Option<String>,
}

impl Default for AudioOutputState {
    fn default() -> Self {
        Self {
            preferred_device: AUTO_AUDIO_DEVICE.to_string(),
            effective_device: AUTO_AUDIO_DEVICE.to_string(),
            fallback_notice: None,
        }
    }
}

#[derive(Default)]
struct EqRuntimeState {
    config: EqConfig,
    applied_af: Option<String>,
}

struct ReplayGainRuntimeState {
    mode: String,
    preamp_db: f64,
    prevent_clip: bool,
    configured_speed: f64,
}

impl Default for ReplayGainRuntimeState {
    fn default() -> Self {
        Self {
            mode: "no".to_string(),
            preamp_db: 0.0,
            prevent_clip: true,
            configured_speed: 1.0,
        }
    }
}

pub struct PlayerEngine {
    loader: MpvLoader,
    mpv: Arc<Mutex<Option<Mpv>>>,
    core: Mutex<CoreState>,
    fade_generation: Arc<AtomicU64>,
    fade_config: Mutex<FadeConfig>,
    pending_track_fade_in: AtomicBool,
    events: Mutex<Option<Arc<dyn EngineEvents>>>,
    audio_exclusive: AtomicBool,
    exclusive_runtime_fallback: AtomicBool,
    audio_output: Mutex<AudioOutputState>,
    eq_state: Mutex<EqRuntimeState>,
    replaygain_state: Mutex<ReplayGainRuntimeState>,
    ao_health_checked_for_load_ms: AtomicU64,
    mpv_media_active: AtomicBool,
    mpv_loaded_at_ms: AtomicU64,
    mpv_seen_pos: AtomicBool,
    /// 当前 loadfile 是否已经收到 mpv 的 FILE_LOADED / PLAYBACK_RESTART 事件。
    /// 用于区分「新流尚未加载」与「已加载后再次 paused-for-cache」。
    mpv_file_loaded: AtomicBool,
    /// Target resume offset (ms) when `open_url_at` starts a track mid-way.
    /// Held until libmpv loads the stream and lands near the target (with explicit seek fallback).
    pending_resume_ms: AtomicU64,
    pending_resume_seek_sent: AtomicBool,
    pending_resume_deadline_ms: AtomicU64,
    /// Set whenever the sleep timer transitions playback to paused so the tick loop
    /// immediately persists playback memory to SQLite.
    sleep_timer_paused_dirty: AtomicBool,
}

impl PlayerEngine {
    pub fn new() -> Self {
        let loader = MpvLoader::try_load();
        let mpv = loader.create_player();
        if let Some(player) = mpv.as_ref() {
            player.set_volume(0.85);
            player.observe_property(1, "time-pos", super::mpv_ffi::MPV_FORMAT_DOUBLE);
            player.observe_property(2, "duration", super::mpv_ffi::MPV_FORMAT_DOUBLE);
            player.observe_property(3, "pause", super::mpv_ffi::MPV_FORMAT_FLAG);
        }
        let dll = loader
            .dll_path()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "<none>".to_string());
        eprintln!("[engine] init: mpv_loaded={} dll={dll}", mpv.is_some());
        Self {
            loader,
            mpv: Arc::new(Mutex::new(mpv)),
            core: Mutex::new(CoreState {
                machine: PlaybackMachine {
                    state: PlaybackState::Idle,
                    position_ms: 0,
                    anchor_ms: now_ms(),
                    duration_ms: 0,
                    volume: 0.85,
                    playback_rate: 1.0,
                    current_track: None,
                    loading: false,
                    played_ms: 0,
                    stream_error: None,
                    stream_level: None,
                    stream_br: 0,
                    stream_encode_type: None,
                    stream_sample_rate: None,
                    stream_codec: None,
                },
                queue: PlayQueue::new(),
                quality: "exhigh".to_string(),
                keep_speed_on_track_change: false,
                continuous_play: false,
                preload_done_for: None,
                continuous_requested_for: None,
                sleep_timer: SleepTimerState::default(),
                track_change_fade_pending: false,
            }),
            fade_generation: Arc::new(AtomicU64::new(0)),
            fade_config: Mutex::new(FadeConfig::default()),
            pending_track_fade_in: AtomicBool::new(false),
            events: Mutex::new(None),
            audio_exclusive: AtomicBool::new(false),
            exclusive_runtime_fallback: AtomicBool::new(false),
            audio_output: Mutex::new(AudioOutputState::default()),
            eq_state: Mutex::new(EqRuntimeState::default()),
            replaygain_state: Mutex::new(ReplayGainRuntimeState::default()),
            ao_health_checked_for_load_ms: AtomicU64::new(0),
            mpv_media_active: AtomicBool::new(false),
            mpv_loaded_at_ms: AtomicU64::new(0),
            mpv_seen_pos: AtomicBool::new(false),
            mpv_file_loaded: AtomicBool::new(false),
            pending_resume_ms: AtomicU64::new(0),
            pending_resume_seek_sent: AtomicBool::new(false),
            pending_resume_deadline_ms: AtomicU64::new(0),
            sleep_timer_paused_dirty: AtomicBool::new(false),
        }
    }

    /// Toggle WASAPI exclusive output (mpv `audio-exclusive`). Applies immediately when
    /// libmpv is loaded (and reloads active AO only when the setting actually changed);
    /// falls back gracefully on error.
    pub fn set_audio_exclusive(&self, enabled: bool) -> bool {
        let prev = self.audio_exclusive.swap(enabled, Ordering::SeqCst);
        let had_fallback = self
            .exclusive_runtime_fallback
            .swap(false, Ordering::SeqCst);
        let changed = prev != enabled || had_fallback;
        let value = if enabled { "yes" } else { "no" };
        let media_active = self.mpv_media_active.load(Ordering::SeqCst);
        let mut rc = 0;
        if changed {
            self.with_mpv(|player| {
                rc = player.set_property_string("audio-exclusive", value);
                if rc < 0 && enabled {
                    let _ = player.set_property_string("audio-exclusive", "no");
                } else if media_active {
                    let _ = player.reload_audio_output();
                }
            });
            self.ao_health_checked_for_load_ms
                .store(0, Ordering::SeqCst);
        } else {
            self.with_mpv(|player| {
                rc = player.set_property_string("audio-exclusive", value);
            });
        }
        if rc < 0 && enabled {
            self.exclusive_runtime_fallback
                .store(true, Ordering::SeqCst);
            if let Ok(mut out) = self.audio_output.lock() {
                out.fallback_notice = Some(
                    "WASAPI 独占开启失败（可能被其他程序占用或设备不支持），已自动回退到共享模式。"
                        .to_string(),
                );
            }
        } else if !enabled {
            if let Ok(mut out) = self.audio_output.lock() {
                if out
                    .fallback_notice
                    .as_deref()
                    .is_some_and(|n| n.contains("WASAPI 独占"))
                {
                    out.fallback_notice = None;
                }
            }
        }
        self.ao_health_checked_for_load_ms
            .store(0, Ordering::SeqCst);
        eprintln!("[engine] audio-exclusive={value} mpv_rc={rc}");
        enabled
    }

    pub fn audio_exclusive(&self) -> bool {
        self.audio_exclusive.load(Ordering::SeqCst)
    }

    pub fn effective_audio_exclusive(&self) -> bool {
        self.audio_exclusive.load(Ordering::SeqCst)
            && !self.exclusive_runtime_fallback.load(Ordering::SeqCst)
    }

    /// Enumerate live Windows WASAPI audio output devices via `libmpv` on demand.
    /// Automatically detects unplugged preferred devices (falling back to `auto`) or
    /// reconnected preferred devices (restoring cleanly).
    pub fn list_audio_devices(&self) -> AudioDeviceListSnapshot {
        let mpv_loaded = self.mpv_loaded();
        let (preferred, mut effective, mut notice) = self
            .audio_output
            .lock()
            .map(|o| {
                (
                    o.preferred_device.clone(),
                    o.effective_device.clone(),
                    o.fallback_notice.clone(),
                )
            })
            .unwrap_or_else(|_| (AUTO_AUDIO_DEVICE.to_string(), AUTO_AUDIO_DEVICE.to_string(), None));

        let mut device_list_json: Option<String> = None;
        let mut mpv_active_dev: Option<String> = None;
        self.with_mpv(|player| {
            device_list_json = player.audio_device_list_json();
            mpv_active_dev = player.get_property_string("audio-device");
        });

        if let Some(dev) = mpv_active_dev.as_deref() {
            effective = normalize_audio_device_id(dev);
        }

        let mut devices = parse_mpv_device_list(device_list_json.as_deref(), &effective, &preferred);

        if mpv_loaded && preferred != AUTO_AUDIO_DEVICE {
            if !device_is_present(&preferred, &devices) {
                if effective != AUTO_AUDIO_DEVICE {
                    self.with_mpv(|player| {
                        let _ = player.set_audio_device(AUTO_AUDIO_DEVICE);
                    });
                    effective = AUTO_AUDIO_DEVICE.to_string();
                }
                notice = Some(
                    "已保存的输出设备当前未连接（可能已拔出），已自动回退到系统默认设备。"
                        .to_string(),
                );
                if let Ok(mut out) = self.audio_output.lock() {
                    out.effective_device = effective.clone();
                    out.fallback_notice = notice.clone();
                }
                devices = parse_mpv_device_list(device_list_json.as_deref(), &effective, &preferred);
            } else if effective == AUTO_AUDIO_DEVICE {
                // Preferred device reconnected: seamlessly restore it.
                let mut rc = -1;
                self.with_mpv(|player| {
                    rc = player.set_audio_device(&preferred);
                });
                if rc >= 0 {
                    effective = preferred.clone();
                    notice = None;
                    if let Ok(mut out) = self.audio_output.lock() {
                        out.effective_device = effective.clone();
                        out.fallback_notice = None;
                    }
                    devices =
                        parse_mpv_device_list(device_list_json.as_deref(), &effective, &preferred);
                }
            }
        }

        let active_device_label = resolve_device_display_label(&effective, &devices);
        AudioDeviceListSnapshot {
            mpv_loaded,
            preferred_device: preferred,
            active_device: effective,
            active_device_label,
            audio_exclusive: self.effective_audio_exclusive(),
            fallback_notice: notice,
            devices,
        }
    }

    /// Hot-switch WASAPI audio output device immediately (even during playback).
    /// Falls back gracefully to `"auto"` with a clear notice if the target is unavailable.
    pub fn set_audio_device(&self, device_id: &str) -> AudioDeviceListSnapshot {
        let target = normalize_audio_device_id(device_id);
        let unchanged_and_healthy = self
            .audio_output
            .lock()
            .map(|o| {
                o.preferred_device == target
                    && o.effective_device == target
                    && o.fallback_notice.is_none()
            })
            .unwrap_or(false);
        if unchanged_and_healthy && !self.exclusive_runtime_fallback.load(Ordering::SeqCst) {
            return self.list_audio_devices();
        }
        self.exclusive_runtime_fallback
            .store(false, Ordering::SeqCst);
        self.ao_health_checked_for_load_ms
            .store(0, Ordering::SeqCst);

        let mpv_loaded = self.mpv_loaded();
        let mut device_list_json: Option<String> = None;
        self.with_mpv(|player| {
            device_list_json = player.audio_device_list_json();
        });

        let parsed = parse_mpv_device_list(device_list_json.as_deref(), &target, &target);
        let (effective, notice) = if !mpv_loaded {
            (target.clone(), None)
        } else if target != AUTO_AUDIO_DEVICE && !device_is_present(&target, &parsed) {
            self.with_mpv(|player| {
                let _ = player.set_audio_device(AUTO_AUDIO_DEVICE);
            });
            (
                AUTO_AUDIO_DEVICE.to_string(),
                Some("未检测到所选音频输出设备（可能已拔出），已自动回退到系统默认设备。".to_string()),
            )
        } else {
            let mut rc = -1;
            let want_exclusive = self.audio_exclusive.load(Ordering::SeqCst);
            self.with_mpv(|player| {
                if want_exclusive {
                    let _ = player.set_property_string("audio-exclusive", "yes");
                }
                rc = player.set_audio_device(&target);
                if rc < 0 && target != AUTO_AUDIO_DEVICE {
                    let _ = player.set_audio_device(AUTO_AUDIO_DEVICE);
                }
            });
            if rc < 0 && target != AUTO_AUDIO_DEVICE {
                (
                    AUTO_AUDIO_DEVICE.to_string(),
                    Some("切换音频输出设备失败，已自动回退到系统默认设备。".to_string()),
                )
            } else {
                (target.clone(), None)
            }
        };

        if let Ok(mut out) = self.audio_output.lock() {
            out.preferred_device = target.clone();
            out.effective_device = effective.clone();
            out.fallback_notice = notice.clone();
        }

        let devices = parse_mpv_device_list(device_list_json.as_deref(), &effective, &target);
        let active_device_label = resolve_device_display_label(&effective, &devices);
        eprintln!(
            "[engine] audio-device preferred={target} effective={effective} fallback={}",
            notice.is_some()
        );
        AudioDeviceListSnapshot {
            mpv_loaded,
            preferred_device: target,
            active_device: effective,
            active_device_label,
            audio_exclusive: self.effective_audio_exclusive(),
            fallback_notice: notice,
            devices,
        }
    }

    pub fn audio_device(&self) -> String {
        self.audio_output
            .lock()
            .map(|o| o.preferred_device.clone())
            .unwrap_or_else(|_| AUTO_AUDIO_DEVICE.to_string())
    }

    /// Apply parametric EQ configuration live to `libmpv` via `af=lavfi=[...]`.
    /// Passing a disabled or flat config clears `af` immediately so the signal path
    /// returns to pure bypass with zero extra DSP overhead.
    pub fn set_eq_config(&self, cfg: &EqConfig) -> EqConfig {
        let clean = cfg.clone().sanitize();
        let next_af = build_mpv_af_chain(&clean);
        let needs_mpv_update = self
            .eq_state
            .lock()
            .map(|mut st| {
                let changed = st.applied_af != next_af;
                st.config = clean.clone();
                st.applied_af = next_af.clone();
                changed
            })
            .unwrap_or(true);

        if needs_mpv_update {
            let af_value = next_af.as_deref().unwrap_or("");
            let mut rc = 0;
            self.with_mpv(|player| {
                rc = player.set_property_string("af", af_value);
            });
            eprintln!(
                "[engine] eq enabled={} preset={} bands={} af_active={} mpv_rc={rc}",
                clean.enabled,
                clean.preset_id,
                clean.active_band_count(),
                next_af.is_some()
            );
        }
        clean
    }

    pub fn eq_config(&self) -> EqConfig {
        self.eq_state
            .lock()
            .map(|st| st.config.clone())
            .unwrap_or_default()
    }

    /// Configure libmpv ReplayGain (`replaygain`, `replaygain-preamp`, `replaygain-clip`).
    pub fn set_replaygain(&self, mode: &str, preamp_db: f64, prevent_clip: bool) {
        let mode = normalize_replaygain_mode(mode);
        let preamp = normalize_replaygain_preamp(preamp_db);
        let changed = self
            .replaygain_state
            .lock()
            .map(|mut st| {
                let diff = st.mode != mode
                    || (st.preamp_db - preamp).abs() > 0.01
                    || st.prevent_clip != prevent_clip;
                st.mode = mode.clone();
                st.preamp_db = preamp;
                st.prevent_clip = prevent_clip;
                diff
            })
            .unwrap_or(true);

        if changed {
            let preamp_str = format!("{preamp:.1}");
            let clip_str = if prevent_clip { "no" } else { "yes" };
            let mut rc = 0;
            self.with_mpv(|player| {
                rc = player.set_property_string("replaygain", &mode);
                let _ = player.set_property_string("replaygain-preamp", &preamp_str);
                let _ = player.set_property_string("replaygain-clip", clip_str);
            });
            eprintln!(
                "[engine] replaygain={mode} preamp={preamp_str}dB clip={clip_str} mpv_rc={rc}"
            );
        }
    }

    /// Update whether playback speed persists across track switches.
    pub fn set_keep_speed_on_track_change(&self, keep: bool) {
        if let Ok(mut core) = self.core.lock() {
            core.keep_speed_on_track_change = keep;
        }
    }

    /// Enable or disable queue-tail continuous recommendation auto-append.
    pub fn set_continuous_play(&self, enabled: bool) {
        if let Ok(mut core) = self.core.lock() {
            core.continuous_play = enabled;
            if !enabled {
                core.continuous_requested_for = None;
            }
        }
    }

    pub fn continuous_play(&self) -> bool {
        self.core
            .lock()
            .map(|c| c.continuous_play)
            .unwrap_or(false)
    }

    /// Apply configured playback speed from Settings without clobbering a temporary
    /// PlayerBar speed change when the configured setting value itself did not change.
    pub fn apply_settings_speed(&self, configured_speed: f64, keep_on_switch: bool) {
        self.set_keep_speed_on_track_change(keep_on_switch);
        let speed = normalize_playback_speed(configured_speed);
        let changed = self
            .replaygain_state
            .lock()
            .map(|mut st| {
                let diff = (st.configured_speed - speed).abs() > 0.005;
                st.configured_speed = speed;
                diff
            })
            .unwrap_or(true);
        if changed || (keep_on_switch && (self.playback_speed() - speed).abs() > 0.005) {
            let _ = self.set_playback_speed(speed);
        }
    }

    pub fn playback_speed(&self) -> f64 {
        self.core
            .lock()
            .map(|c| c.machine.playback_rate)
            .unwrap_or(1.0)
    }

    /// Update live playback speed (`0.5x..=2.0x`), preserving exact position anchor and
    /// immediately applying libmpv's `speed` property.
    pub fn set_playback_speed(&self, speed: f64) -> PlayerSnapshot {
        self.set_playback_speed_at(speed, now_ms())
    }

    fn set_playback_speed_at(&self, speed: f64, now: u64) -> PlayerSnapshot {
        let rate = normalize_playback_speed(speed);
        let (snapshot, actions, sleep_paused) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let (actions, sleep_paused) = tick_locked(&mut core, now);
            core.machine.playback_rate = rate;
            core.machine.anchor_ms = now;
            (snapshot_from(&core, now, self.mpv_loaded()), actions, sleep_paused)
        };
        let rate_str = format!("{rate:.2}");
        self.with_mpv(|player| {
            let _ = player.set_property_string("speed", &rate_str);
            if sleep_paused {
                player.pause(true);
            }
        });
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
        }
        self.dispatch(actions);
        snapshot
    }

    pub fn sleep_timer_snapshot(&self) -> SleepTimerSnapshot {
        let now = now_ms();
        self.core
            .lock()
            .map(|c| c.sleep_timer.snapshot(now))
            .unwrap_or_default()
    }

    /// Consume the one-shot flag indicating the sleep timer just paused playback.
    pub fn take_sleep_timer_paused(&self) -> bool {
        self.sleep_timer_paused_dirty.swap(false, Ordering::SeqCst)
    }

    /// Configure, extend, update, or cancel the sleep timer.
    pub fn set_sleep_timer(
        &self,
        enabled: bool,
        minutes: Option<u32>,
        finish_current_track: Option<bool>,
        extend_minutes: Option<u32>,
    ) -> PlayerSnapshot {
        self.set_sleep_timer_at(enabled, minutes, finish_current_track, extend_minutes, now_ms())
    }

    fn set_sleep_timer_at(
        &self,
        enabled: bool,
        minutes: Option<u32>,
        finish_current_track: Option<bool>,
        extend_minutes: Option<u32>,
        now: u64,
    ) -> PlayerSnapshot {
        let (snapshot, actions, sleep_paused) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let (actions, mut sleep_paused) = tick_locked(&mut core, now);
            let is_playing_track = core.machine.state == PlaybackState::Playing
                && core.machine.current_track.is_some();

            if !enabled {
                core.sleep_timer.cancel();
            } else if let Some(extra) = extend_minutes {
                core.sleep_timer.extend_minutes(extra, now);
                if let Some(finish) = finish_current_track {
                    if core.sleep_timer.set_finish_current_track(finish, is_playing_track)
                        == SleepTimerOutcome::PauseNow
                    {
                        core.machine.state = PlaybackState::Paused;
                        core.machine.loading = false;
                        core.machine.anchor_ms = now;
                        sleep_paused = true;
                    }
                }
            } else if let Some(mins) = minutes {
                let finish = finish_current_track
                    .unwrap_or_else(|| core.sleep_timer.finish_current_track());
                core.sleep_timer.start_minutes(mins, finish, now);
            } else if let Some(finish) = finish_current_track {
                if core.sleep_timer.set_finish_current_track(finish, is_playing_track)
                    == SleepTimerOutcome::PauseNow
                {
                    core.machine.state = PlaybackState::Paused;
                    core.machine.loading = false;
                    core.machine.anchor_ms = now;
                    sleep_paused = true;
                }
            }
            (snapshot_from(&core, now, self.mpv_loaded()), actions, sleep_paused)
        };
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
            self.with_mpv(|p| {
                let _ = p.pause(true);
            });
        }
        self.dispatch(actions);
        snapshot
    }

    /// Build a live 5-stage Roon-style audio signal path snapshot strictly on demand
    /// (zero background polling). Reads live `libmpv` parameters only when invoked.
    pub fn signal_path_snapshot(&self) -> AudioSignalPath {
        let fallback_notice = self
            .audio_output
            .lock()
            .ok()
            .and_then(|o| o.fallback_notice.clone());
        let (eq_summary, applied_af) = self
            .eq_state
            .lock()
            .map(|st| (describe_eq_for_signal_path(&st.config), st.applied_af.clone()))
            .unwrap_or((None, None));
        let (rg_mode, rg_preamp) = self
            .replaygain_state
            .lock()
            .map(|st| (Some(st.mode.clone()), st.preamp_db))
            .unwrap_or((None, 0.0));
        let mut input = SignalPathInput {
            mpv_loaded: self.mpv_loaded(),
            audio_exclusive: self.effective_audio_exclusive(),
            fallback_notice,
            eq_summary,
            replaygain_mode: rg_mode,
            replaygain_preamp_db: rg_preamp,
            playback_rate: self.playback_speed(),
            ..SignalPathInput::default()
        };

        if let Ok(core) = self.core.lock() {
            input.playing = core.machine.state == PlaybackState::Playing;
            input.has_track = core.machine.current_track.is_some();
            input.track_title = core.machine.current_track.as_ref().map(|t| t.title.clone());
            input.requested_quality = core.quality.clone();
            input.stream_level = core.machine.stream_level.clone();
            input.stream_error = core.machine.stream_error.clone();
            input.volume_pct = (core.machine.volume.clamp(0.0, 1.0) * 100.0).round() as u32;
        }

        self.with_mpv(|player| {
            input.codec = player.get_property_string("audio-codec-name");
            input.bitrate_bps = player.get_property_f64("audio-bitrate");
            input.in_sample_rate = player
                .get_property_i64("audio-params/samplerate")
                .and_then(|v| u32::try_from(v).ok());
            input.in_format = player.get_property_string("audio-params/format");
            input.in_channels = player.get_property_string("audio-params/channels");
            input.out_sample_rate = player
                .get_property_i64("audio-out-params/samplerate")
                .and_then(|v| u32::try_from(v).ok());
            input.out_format = player.get_property_string("audio-out-params/format");
            input.out_channels = player.get_property_string("audio-out-params/channels");
            input.current_ao = player.get_property_string("current-ao");
            input.audio_device = player.get_property_string("audio-device");
            input.device_list_json = player.get_property_string("audio-device-list");
            input.af_chain = player.get_property_string("af").or(applied_af.clone());
            if let Some(m) = player.get_property_flag("mute") {
                input.muted = m;
            }
            if let Some(vol) = player.get_property_f64("volume") {
                if vol.is_finite() && vol >= 0.0 {
                    input.volume_pct = vol.round().clamp(0.0, 100.0) as u32;
                }
            }
        });

        build_audio_signal_path(input)
    }

    pub fn set_events(&self, events: Arc<dyn EngineEvents>) {
        if let Ok(mut guard) = self.events.lock() {
            *guard = Some(events);
        }
    }

    pub fn mpv_loaded(&self) -> bool {
        let _ = &self.loader;
        self.mpv.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    pub fn mpv_dll_path(&self) -> Option<String> {
        self.loader.dll_path().map(|p| p.display().to_string())
    }

    /// Unmute libmpv and ensure volume is at least `min_volume` (used by no-sound quick fix).
    pub fn unmute_and_restore_volume(&self, min_volume: f32) -> PlayerSnapshot {
        let floor = min_volume.clamp(0.2, 1.0);
        let cur_vol = self
            .core
            .lock()
            .map(|c| c.machine.volume)
            .unwrap_or(floor);
        let next_vol = if cur_vol < floor { floor } else { cur_vol };
        self.with_mpv(|player| {
            let _ = player.set_property_string("mute", "no");
        });
        self.set_volume(next_vol)
    }

    /// Trigger an immediate `ao-reload` in libmpv (used by no-sound quick fix).
    pub fn reload_audio_output_now(&self) -> bool {
        let mut ok = false;
        self.with_mpv(|player| {
            ok = player.reload_audio_output() >= 0;
        });
        self.ao_health_checked_for_load_ms
            .store(0, Ordering::SeqCst);
        ok
    }

    /// Assemble an on-demand, privacy-redacted audio troubleshooting & diagnostics report.
    pub fn diagnostics_report(
        &self,
        settings: &AppSettings,
        logged_in: bool,
    ) -> AudioDiagnosticsReport {
        let signal = self.signal_path_snapshot();
        let devices = self.list_audio_devices();
        let os_info = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
        build_audio_diagnostics(DiagnosticsInput {
            app_version: env!("CARGO_PKG_VERSION"),
            os_info: &os_info,
            mpv_dll_path: self.mpv_dll_path(),
            logged_in,
            settings,
            signal: &signal,
            devices: &devices,
            requested_exclusive: self.audio_exclusive(),
            exclusive_fallback: self.exclusive_runtime_fallback.load(Ordering::SeqCst),
        })
    }

    // ------------------------------------------------------------------
    // Public clock-driven API
    // ------------------------------------------------------------------

    pub fn snapshot(&self) -> PlayerSnapshot {
        self.snapshot_at(now_ms())
    }

    /// Background heartbeat: sync real libmpv clock/EOF when loaded, and drive
    /// preload / auto-next / scrobble even while the main window is closed.
    pub fn tick(&self) -> PlayerSnapshot {
        let now = now_ms();
        if self.mpv_loaded() && self.mpv_media_active.load(Ordering::SeqCst) {
            let mut mpv_pos_ms: Option<u64> = None;
            let mut mpv_dur_ms: Option<u64> = None;
            let mut mpv_eof = false;
            let mut mpv_idle = false;
            let mut mpv_cache_stall = false;
            let mut saw_file_loaded = false;
            let mut saw_end_file = false;
            let mut suppress_mpv_pos = false;
            let mut pending_failed = false;
            let mut pending_landed_target: Option<u64> = None;
            let mut mpv_sample_rate: Option<u32> = None;
            let mut mpv_codec: Option<String> = None;
            let pending_target = self.pending_resume_ms.load(Ordering::SeqCst);
            self.with_mpv(|player| {
                // Non-blocking drain keeps libmpv's internal event queue from filling up.
                for _ in 0..32 {
                    match player.wait_event(0.0) {
                        Some(ev) => {
                            if ev.event_id == super::mpv_ffi::MPV_EVENT_FILE_LOADED
                                || ev.event_id == super::mpv_ffi::MPV_EVENT_PLAYBACK_RESTART
                            {
                                saw_file_loaded = true;
                            } else if ev.event_id == super::mpv_ffi::MPV_EVENT_END_FILE {
                                saw_end_file = true;
                            }
                        }
                        None => break,
                    }
                }
                if saw_file_loaded {
                    self.mpv_file_loaded.store(true, Ordering::SeqCst);
                }
                if let Some(pos) = player.get_property_f64("time-pos") {
                    if pos.is_finite() && pos >= 0.0 {
                        mpv_pos_ms = Some((pos * 1000.0) as u64);
                    }
                }
                if let Some(dur) = player.get_property_f64("duration") {
                    if dur.is_finite() && dur > 0.5 {
                        mpv_dur_ms = Some((dur * 1000.0) as u64);
                    }
                }
                mpv_eof = player.get_property_flag("eof-reached").unwrap_or(false);
                mpv_idle = player.get_property_flag("idle-active").unwrap_or(false);
                mpv_cache_stall = player.get_property_flag("paused-for-cache").unwrap_or(false);

                // 断点续播：`open_url_at` 一律用 `start=none`，这里等文件真正加载/出现 time-pos 后
                // 发一次显式绝对 seek，把位置钉在 target，直到 mpv 落点（容差 ~800ms）。
                // 超时或加载早期 END_FILE/EOF 视为加载失败，交给 core 置错暂停（不自动切歌）。
                if pending_target > 0 {
                    let deadline = self.pending_resume_deadline_ms.load(Ordering::SeqCst);
                    let loaded_at = self.mpv_loaded_at_ms.load(Ordering::SeqCst);
                    // 刚 loadfile 的一小段时间里 eof-reached / 残留事件可能来自上一首，先忽略。
                    let early_eof = now.saturating_sub(loaded_at) >= 800
                        && (mpv_eof || saw_end_file);
                    let file_ready =
                        (saw_file_loaded || mpv_pos_ms.is_some()) && !mpv_idle;
                    let landed = file_ready
                        && mpv_pos_ms.is_some_and(|p| {
                            p >= pending_target
                                || pending_target.saturating_sub(p) <= RESUME_LAND_TOLERANCE_MS
                        });
                    if early_eof && !landed {
                        pending_failed = true;
                        self.pending_resume_ms.store(0, Ordering::SeqCst);
                        self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
                        self.pending_resume_deadline_ms.store(0, Ordering::SeqCst);
                        suppress_mpv_pos = true;
                    } else if file_ready {
                        if landed {
                            self.pending_resume_ms.store(0, Ordering::SeqCst);
                            self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
                            self.pending_resume_deadline_ms.store(0, Ordering::SeqCst);
                            pending_landed_target = Some(pending_target);
                        } else if now >= deadline {
                            pending_failed = true;
                            self.pending_resume_ms.store(0, Ordering::SeqCst);
                            self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
                            self.pending_resume_deadline_ms.store(0, Ordering::SeqCst);
                            suppress_mpv_pos = true;
                        } else {
                            if !self.pending_resume_seek_sent.swap(true, Ordering::SeqCst) {
                                let _ = player.seek_seconds(pending_target as f64 / 1000.0);
                                self.pending_resume_deadline_ms
                                    .store(now.saturating_add(4_000), Ordering::SeqCst);
                            }
                            suppress_mpv_pos = true;
                        }
                    } else if now < deadline {
                        suppress_mpv_pos = true;
                    } else {
                        pending_failed = true;
                        self.pending_resume_ms.store(0, Ordering::SeqCst);
                        self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
                        self.pending_resume_deadline_ms.store(0, Ordering::SeqCst);
                        suppress_mpv_pos = true;
                    }
                }
                // Measured audio parameters from mpv itself (only once the new media is
                // actually loaded and its position is trusted).
                let loaded_evidence =
                    self.mpv_file_loaded.load(Ordering::SeqCst) || saw_file_loaded;
                if loaded_evidence && !suppress_mpv_pos {
                    if let Some(sr) = player.get_property_i64("audio-params/samplerate") {
                        if sr > 0 {
                            mpv_sample_rate = Some(sr as u32);
                        }
                    }
                    if let Some(codec) = player.get_property_string("audio-codec-name") {
                        let trimmed = codec.trim();
                        if !trimmed.is_empty() {
                            mpv_codec = Some(trimmed.to_string());
                        }
                    }
                }
            });
            let file_loaded_evidence =
                self.mpv_file_loaded.load(Ordering::SeqCst) || saw_file_loaded;
            if mpv_pos_ms.is_some() && !suppress_mpv_pos {
                self.mpv_seen_pos.store(true, Ordering::SeqCst);
            }
            let loaded_at = self.mpv_loaded_at_ms.load(Ordering::SeqCst);
            let past_grace = now.saturating_sub(loaded_at) > 2500;
            // One-shot AO health check after stream settles: if selected device was unplugged or
            // WASAPI exclusive is occupied by another app, recover seamlessly to default/shared.
            if !suppress_mpv_pos
                && !mpv_eof
                && !mpv_idle
                && now.saturating_sub(loaded_at) > 1500
                && self.ao_health_checked_for_load_ms.load(Ordering::SeqCst) != loaded_at
            {
                let is_playing_now = self
                    .core
                    .lock()
                    .map(|c| c.machine.state == PlaybackState::Playing)
                    .unwrap_or(false);
                if is_playing_now {
                    self.ao_health_checked_for_load_ms
                        .store(loaded_at, Ordering::SeqCst);
                    let mut current_ao: Option<String> = None;
                    let mut out_sr: Option<i64> = None;
                    self.with_mpv(|player| {
                        current_ao = player.get_property_string("current-ao");
                        out_sr = player.get_property_i64("audio-out-params/samplerate");
                    });
                    let ao_failed = current_ao
                        .as_deref()
                        .map(|s| s.trim().is_empty() || s.eq_ignore_ascii_case("null"))
                        .unwrap_or(true)
                        && out_sr.unwrap_or(0) <= 0;
                    if ao_failed {
                        let cur_eff = self
                            .audio_output
                            .lock()
                            .map(|o| o.effective_device.clone())
                            .unwrap_or_else(|_| AUTO_AUDIO_DEVICE.to_string());
                        if cur_eff != AUTO_AUDIO_DEVICE {
                            self.with_mpv(|player| {
                                let _ = player.set_audio_device(AUTO_AUDIO_DEVICE);
                                let _ = player.reload_audio_output();
                            });
                            if let Ok(mut out) = self.audio_output.lock() {
                                out.effective_device = AUTO_AUDIO_DEVICE.to_string();
                                out.fallback_notice = Some(
                                    "当前音频输出设备不可用或已断开，已自动回退到系统默认设备。"
                                        .to_string(),
                                );
                            }
                            self.ao_health_checked_for_load_ms.store(0, Ordering::SeqCst);
                        } else if self.audio_exclusive.load(Ordering::SeqCst)
                            && !self.exclusive_runtime_fallback.load(Ordering::SeqCst)
                        {
                            self.exclusive_runtime_fallback
                                .store(true, Ordering::SeqCst);
                            self.with_mpv(|player| {
                                let _ = player.set_property_string("audio-exclusive", "no");
                                let _ = player.reload_audio_output();
                            });
                            if let Ok(mut out) = self.audio_output.lock() {
                                out.fallback_notice = Some(
                                    "WASAPI 独占被其他程序占用或当前设备不支持，已临时回退到共享模式出声。"
                                        .to_string(),
                                );
                            }
                        }
                    }
                }
            }
            let real_eof = !suppress_mpv_pos
                && !pending_failed
                && (mpv_eof
                    || (mpv_idle && self.mpv_seen_pos.load(Ordering::SeqCst) && past_grace));

            let (snapshot, actions, sleep_paused, load_failed) = {
                let Ok(mut core) = self.core.lock() else {
                    return self.fallback_snapshot();
                };
                if let Some(dur) = mpv_dur_ms {
                    core.machine.duration_ms = dur;
                }
                apply_loading_transition(
                    &mut core.machine,
                    now,
                    // mpv truly producing audio: file loaded, time-pos available,
                    // not idle and not EOF (paused-for-cache handled inside).
                    file_loaded_evidence && mpv_pos_ms.is_some() && !mpv_idle && !mpv_eof,
                    mpv_cache_stall,
                );
                if let Some(sr) = mpv_sample_rate {
                    core.machine.stream_sample_rate = Some(sr);
                }
                if let Some(codec) = mpv_codec {
                    core.machine.stream_codec = Some(codec);
                }
                let load_failed = pending_failed || (real_eof && core.machine.loading);
                if load_failed {
                    // 加载早期失败/超时：不要自动切下一首（会跳过整首），暂停并给出可重试错误。
                    core.machine.state = PlaybackState::Paused;
                    core.machine.loading = false;
                    core.machine.stream_error = Some(STREAM_LOAD_FAILED_MSG.to_string());
                    core.machine.stream_level = None;
                    core.machine.stream_br = 0;
                    core.machine.stream_encode_type = None;
                    core.machine.stream_sample_rate = None;
                    core.machine.stream_codec = None;
                    core.machine.anchor_ms = now;
                    (
                        snapshot_from(&core, now, true),
                        Vec::new(),
                        false,
                        true,
                    )
                } else if suppress_mpv_pos && pending_target > 0 {
                    core.machine.position_ms = if core.machine.duration_ms > 0 {
                        pending_target.min(core.machine.duration_ms)
                    } else {
                        pending_target
                    };
                    core.machine.anchor_ms = now;
                    let (actions, sleep_paused) = tick_locked_after_position(&mut core, now);
                    (
                        snapshot_from(&core, now, true),
                        actions,
                        sleep_paused,
                        false,
                    )
                } else if let Some(pos) = mpv_pos_ms {
                    let pos = pending_landed_target
                        .map(|target| pos.max(target))
                        .unwrap_or(pos);
                    if core.machine.state == PlaybackState::Playing {
                        let prev = core.machine.position_ms;
                        if pos > prev {
                            let step = (pos - prev).min(2000);
                            core.machine.played_ms = core.machine.played_ms.saturating_add(step);
                        }
                    }
                    core.machine.position_ms = pos;
                    core.machine.anchor_ms = now;
                    if real_eof && core.machine.state == PlaybackState::Playing {
                        self.mpv_media_active.store(false, Ordering::SeqCst);
                        self.mpv_seen_pos.store(false, Ordering::SeqCst);
                        self.mpv_file_loaded.store(false, Ordering::SeqCst);
                        self.clear_pending_resume();
                        if core.machine.duration_ms > 0 {
                            core.machine.position_ms = core.machine.duration_ms;
                            core.machine.anchor_ms = now;
                        } else {
                            core.machine.duration_ms = core.machine.position_ms.max(1);
                        }
                        let (actions, sleep_paused) = tick_locked(&mut core, now);
                        (
                            snapshot_from(&core, now, true),
                            actions,
                            sleep_paused,
                            false,
                        )
                    } else {
                        let (actions, sleep_paused) =
                            tick_locked_after_position(&mut core, now);
                        (
                            snapshot_from(&core, now, true),
                            actions,
                            sleep_paused,
                            false,
                        )
                    }
                } else if real_eof && core.machine.state == PlaybackState::Playing {
                    self.mpv_media_active.store(false, Ordering::SeqCst);
                    self.mpv_seen_pos.store(false, Ordering::SeqCst);
                    self.mpv_file_loaded.store(false, Ordering::SeqCst);
                    self.clear_pending_resume();
                    if core.machine.duration_ms > 0 {
                        core.machine.position_ms = core.machine.duration_ms;
                    } else {
                        core.machine.duration_ms = core.machine.position_ms.max(1);
                    }
                    let (actions, sleep_paused) = tick_locked(&mut core, now);
                    (
                        snapshot_from(&core, now, true),
                        actions,
                        sleep_paused,
                        false,
                    )
                } else if core.machine.state == PlaybackState::Playing {
                    // Stream is still connecting/buffering in libmpv: hold the anchor instead
                    // of ticking a fake wall-clock ahead of real audio.
                    core.machine.anchor_ms = now;
                    let (actions, sleep_paused) =
                        tick_locked_after_position(&mut core, now);
                    (
                        snapshot_from(&core, now, true),
                        actions,
                        sleep_paused,
                        false,
                    )
                } else {
                    let (actions, sleep_paused) =
                        tick_locked_after_position(&mut core, now);
                    (
                        snapshot_from(&core, now, true),
                        actions,
                        sleep_paused,
                        false,
                    )
                }
            };
            let advanced = self
                .core
                .lock()
                .map(|mut c| std::mem::take(&mut c.track_change_fade_pending))
                .unwrap_or(false);
            if advanced {
                self.arm_natural_advance_fade_in();
            }
            if load_failed {
                self.mpv_media_active.store(false, Ordering::SeqCst);
                self.mpv_seen_pos.store(false, Ordering::SeqCst);
                self.mpv_file_loaded.store(false, Ordering::SeqCst);
                self.clear_pending_resume();
                self.with_mpv(|p| {
                    let _ = p.stop();
                });
                self.dispatch(actions);
                return snapshot;
            }
            if sleep_paused {
                self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
                self.with_mpv(|p| {
                let _ = p.pause(true);
            });
            }
            self.dispatch(actions);
            return snapshot;
        }
        self.with_mpv(|player| {
            for _ in 0..32 {
                if player.wait_event(0.0).is_none() {
                    break;
                }
            }
        });
        if self.mpv_loaded() {
            // While waiting for async stream URL resolution before `open_url_at` runs,
            // hold the anchor so restored or newly started tracks don't drift on fake wall time.
            let idle_result = self.core.lock().ok().map(|mut core| {
                core.machine.anchor_ms = now;
                let is_playing_track = core.machine.state == PlaybackState::Playing
                    && core.machine.current_track.is_some();
                let sleep_paused = match core.sleep_timer.evaluate(now, is_playing_track) {
                    SleepTimerOutcome::PauseNow => {
                        core.machine.state = PlaybackState::Paused;
                        core.machine.loading = false;
                        true
                    }
                    SleepTimerOutcome::EnteredWaitingTrackEnd
                    | SleepTimerOutcome::ExpiredWhileIdle
                    | SleepTimerOutcome::None => false,
                };
                (snapshot_from(&core, now, true), sleep_paused)
            });
            if let Some((snap, sleep_paused)) = idle_result {
                if sleep_paused {
                    self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
                    self.with_mpv(|p| {
                let _ = p.pause(true);
            });
                }
                return snap;
            }
        }
        self.snapshot_at(now)
    }

    pub fn has_active_media(&self) -> bool {
        self.mpv_media_active.load(Ordering::SeqCst)
    }

    pub fn toggle_play(&self) -> PlayerSnapshot {
        self.toggle_play_at(now_ms())
    }

    pub fn select_track(&self, track: Track) -> PlayerSnapshot {
        self.select_track_at(track, now_ms())
    }

    pub fn play_tracks(&self, tracks: Vec<Track>, start_index: usize) -> PlayerSnapshot {
        self.play_tracks_at(tracks, start_index, now_ms())
    }

    pub fn play_heart(&self, tracks: Vec<Track>, current_track_id: Option<u64>) -> PlayerSnapshot {
        self.play_heart_at(tracks, current_track_id, now_ms())
    }

    pub fn next_track(&self) -> PlayerSnapshot {
        self.next_track_at(now_ms())
    }

    pub fn prev_track(&self) -> PlayerSnapshot {
        self.prev_track_at(now_ms())
    }

    pub fn seek(&self, position_ms: u64) -> PlayerSnapshot {
        self.seek_at(position_ms, now_ms())
    }

    pub fn set_volume(&self, volume: f32) -> PlayerSnapshot {
        self.set_volume_at(volume, now_ms())
    }

    pub fn set_mode(&self, mode: PlayMode) -> PlayerSnapshot {
        if let Ok(mut core) = self.core.lock() {
            core.queue.set_mode(mode);
            core.preload_done_for = None;
        }
        self.snapshot()
    }

    pub fn set_active_queue(&self, kind: QueueKind) -> PlayerSnapshot {
        let snapshot = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            core.queue.set_active(kind);
            let now = now_ms();
            if let Some(track) = core.queue.current().cloned() {
                activate_locked(&mut core, track, now);
            }
            snapshot_from(&core, now, self.mpv_loaded())
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        snapshot
    }

    pub fn set_quality(&self, quality: &str) -> String {
        let normalized = normalize_quality(quality);
        if let Ok(mut core) = self.core.lock() {
            core.quality = normalized.clone();
            // Force next preload to re-resolve at the new quality.
            core.preload_done_for = None;
        }
        normalized
    }

    pub fn quality(&self) -> String {
        self.core
            .lock()
            .map(|c| c.quality.clone())
            .unwrap_or_else(|_| "exhigh".to_string())
    }

    pub fn current_track(&self) -> Option<Track> {
        self.core
            .lock()
            .ok()
            .and_then(|c| c.machine.current_track.clone())
    }

    /// Read the raw play/pause state without advancing any clock or side effects.
    pub fn is_playing(&self) -> bool {
        self.core
            .lock()
            .map(|c| c.machine.state == PlaybackState::Playing)
            .unwrap_or(false)
    }

    /// Keep the in-memory playback mirror (current track + both queues) in sync after
    /// the library confirms a like/unlike. Without this, periodic `player-state` /
    /// `queue-updated` snapshots keep carrying the stale `liked` value captured when
    /// the track entered the queue and revert the frontend's optimistic heart state.
    /// Returns the fresh snapshot plus whether any live copy actually changed.
    pub fn set_track_liked(&self, track_id: u64, liked: bool) -> (PlayerSnapshot, bool) {
        let now = now_ms();
        let Ok(mut core) = self.core.lock() else {
            return (self.fallback_snapshot(), false);
        };
        let mut changed = core.queue.set_track_liked(track_id, liked);
        if let Some(track) = core.machine.current_track.as_mut() {
            if track.id == track_id && track.liked != liked {
                track.liked = liked;
                changed = true;
            }
        }
        let snapshot = snapshot_from(&core, now, self.mpv_loaded());
        (snapshot, changed)
    }

    pub fn queue_snapshot(&self) -> PlayerQueueSnapshot {
        self.core
            .lock()
            .map(|c| PlayerQueueSnapshot {
                queue: c.queue.active_tracks(),
                queue_kind: c.queue.active_kind(),
                mode: c.queue.mode(),
                stop_after_current: c.queue.stop_after_current(),
            })
            .unwrap_or(PlayerQueueSnapshot {
                queue: Vec::new(),
                queue_kind: QueueKind::Normal,
                mode: PlayMode::Sequential,
                stop_after_current: false,
            })
    }

    /// Append tracks to the active queue without interrupting the current track.
    pub fn append_to_queue(&self, tracks: Vec<Track>) -> (PlayerQueueSnapshot, usize) {
        let added = self
            .core
            .lock()
            .map(|mut c| {
                let n = c.queue.append_tracks(tracks);
                if n > 0 {
                    c.preload_done_for = None;
                    c.continuous_requested_for = None;
                }
                n
            })
            .unwrap_or(0);
        (self.queue_snapshot(), added)
    }

    /// Insert tracks right after the currently playing one ("play next").
    ///
    /// Never interrupts playback: only the upcoming order changes, so the ~15s preload
    /// bookkeeping is invalidated and recomputed on the next tick.
    pub fn play_next(&self, tracks: Vec<Track>) -> (PlayerQueueSnapshot, usize) {
        let added = self
            .core
            .lock()
            .map(|mut c| {
                let n = c.queue.insert_next(tracks);
                if n > 0 {
                    c.preload_done_for = None;
                    c.continuous_requested_for = None;
                }
                n
            })
            .unwrap_or(0);
        (self.queue_snapshot(), added)
    }

    /// Remove one track from the active queue (playback of the current track is untouched;
    /// removing the current track simply advances the queue cursor to its successor).
    pub fn remove_from_queue(&self, track_id: u64) -> PlayerQueueSnapshot {
        if let Ok(mut c) = self.core.lock() {
            if c.queue.remove_track(track_id) {
                c.preload_done_for = None;
                c.continuous_requested_for = None;
            }
        }
        self.queue_snapshot()
    }

    /// Drop every track from the active queue. The current media keeps playing until it
    /// reaches its natural end (there is nothing left to advance to).
    pub fn clear_queue(&self) -> PlayerQueueSnapshot {
        if let Ok(mut c) = self.core.lock() {
            c.queue.clear();
            c.preload_done_for = None;
            c.continuous_requested_for = None;
        }
        self.queue_snapshot()
    }

    /// Arm / disarm "stop after the current track" (one-shot; consumed on natural finish).
    pub fn set_stop_after_current(&self, on: bool) -> PlayerSnapshot {
        let now = now_ms();
        let Ok(mut core) = self.core.lock() else {
            return self.fallback_snapshot();
        };
        core.queue.set_stop_after_current(on);
        snapshot_from(&core, now, self.mpv_loaded())
    }

    /// Seek relative to the current position, clamped to `0..=duration_ms`.
    pub fn seek_by(&self, delta_sec: f64) -> PlayerSnapshot {
        self.seek_by_at(delta_sec, now_ms())
    }

    /// Flush the current active listen on app exit so local history records long listens
    /// even if the user quits before switching tracks.
    pub fn flush_active_listen_on_exit(&self) {
        let now = now_ms();
        let actions = {
            let Ok(mut core) = self.core.lock() else {
                return;
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            actions
        };
        self.dispatch(actions);
    }

    /// Export full playback memory (active/heart queues, current track, extrapolated position,
    /// play mode, and volume) for persistence in SQLite.
    pub fn export_memory(&self) -> PlaybackMemory {
        let now = now_ms();
        // Refresh position directly from live libmpv clock when playing so pause/quit saves exact ms.
        if self.mpv_loaded()
            && self.mpv_media_active.load(Ordering::SeqCst)
            && self.pending_resume_ms.load(Ordering::SeqCst) == 0
        {
            let mut live_pos: Option<u64> = None;
            self.with_mpv(|player| {
                if let Some(pos) = player.get_property_f64("time-pos") {
                    if pos.is_finite() && pos >= 0.0 {
                        live_pos = Some((pos * 1000.0) as u64);
                    }
                }
            });
            if let Some(pos) = live_pos {
                if let Ok(mut core) = self.core.lock() {
                    core.machine.position_ms = if core.machine.duration_ms > 0 {
                        pos.min(core.machine.duration_ms)
                    } else {
                        pos
                    };
                    core.machine.anchor_ms = now;
                }
            }
        }
        self.export_memory_at(now)
    }

    pub fn export_memory_at(&self, now: u64) -> PlaybackMemory {
        let Ok(core) = self.core.lock() else {
            return PlaybackMemory {
                normal_tracks: Vec::new(),
                normal_cursor: None,
                heart_tracks: Vec::new(),
                heart_cursor: None,
                active_queue: QueueKind::Normal,
                mode: PlayMode::Sequential,
                volume: 0.85,
                current_track: None,
                position_ms: 0,
                duration_ms: 0,
                stream_level: None,
                saved_at_ms: now,
            };
        };
        let (normal_tracks, normal_cursor, heart_tracks, heart_cursor, active_queue, mode) =
            core.queue.export_bounded(MAX_PERSISTED_QUEUE_TRACKS);
        let snap = snapshot_from(&core, now, self.mpv_loaded());
        PlaybackMemory {
            normal_tracks,
            normal_cursor,
            heart_tracks,
            heart_cursor,
            active_queue,
            mode,
            volume: snap.volume.clamp(0.0, 1.0),
            current_track: snap.current_track,
            position_ms: snap.position_ms,
            duration_ms: snap.duration_ms,
            stream_level: snap.stream_level,
            saved_at_ms: now,
        }
    }

    /// Restore previously persisted playback memory on startup in paused state so the user
    /// sees their last song, queue, progress, mode, and volume and can resume immediately.
    pub fn restore_memory(&self, mem: PlaybackMemory) -> PlayerSnapshot {
        let now = now_ms();
        let vol = if mem.volume.is_finite() {
            mem.volume.clamp(0.0, 1.0)
        } else {
            0.85
        };
        let snapshot = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            core.queue.restore_state(
                mem.normal_tracks,
                mem.normal_cursor,
                mem.heart_tracks,
                mem.heart_cursor,
                mem.active_queue,
                mem.mode,
            );
            let track = mem
                .current_track
                .filter(|t| t.id > 0)
                .or_else(|| core.queue.current().cloned().filter(|t| t.id > 0));
            core.machine.volume = vol;
            core.machine.played_ms = 0;
            core.machine.loading = false;
            core.machine.stream_error = None;
            core.preload_done_for = None;
            if let Some(t) = track {
                let dur = mem.duration_ms.max(t.duration_ms);
                // If saved right at the end (within 2s of EOF), reset position to 0 for clean replay.
                let raw_pos = if dur > 3_000 && mem.position_ms.saturating_add(2_000) >= dur {
                    0
                } else if dur > 0 {
                    mem.position_ms.min(dur)
                } else {
                    mem.position_ms
                };
                core.machine.current_track = Some(t);
                core.machine.duration_ms = dur;
                core.machine.position_ms = raw_pos;
                core.machine.anchor_ms = now;
                core.machine.state = PlaybackState::Paused;
                core.machine.stream_level = mem.stream_level;
                core.machine.stream_br = 0;
                core.machine.stream_encode_type = None;
                core.machine.stream_sample_rate = None;
                core.machine.stream_codec = None;
            } else {
                core.machine.current_track = None;
                core.machine.duration_ms = 0;
                core.machine.position_ms = 0;
                core.machine.anchor_ms = now;
                core.machine.state = PlaybackState::Idle;
                core.machine.stream_level = None;
                core.machine.stream_br = 0;
                core.machine.stream_encode_type = None;
                core.machine.stream_sample_rate = None;
                core.machine.stream_codec = None;
            }
            snapshot_from(&core, now, self.mpv_loaded())
        };
        self.cancel_fade();
        self.pending_track_fade_in.store(false, Ordering::SeqCst);
        self.mpv_media_active.store(false, Ordering::SeqCst);
        self.mpv_seen_pos.store(false, Ordering::SeqCst);
        self.clear_pending_resume();
        self.with_mpv(|p| {
            p.set_volume(vol);
            p.pause(true);
        });
        snapshot
    }

    fn clear_pending_resume(&self) {
        self.pending_resume_ms.store(0, Ordering::SeqCst);
        self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
        self.pending_resume_deadline_ms.store(0, Ordering::SeqCst);
    }

    #[cfg(test)]
    fn pending_resume_target(&self) -> u64 {
        self.pending_resume_ms.load(Ordering::SeqCst)
    }

    /// Test-only: simulate that mpv has really started producing audio for the
    /// currently playing track (clears loading and re-anchors the clock at `now`).
    #[cfg(test)]
    fn test_mark_media_started_at(&self, now: u64) {
        if let Ok(mut core) = self.core.lock() {
            if core.machine.state == PlaybackState::Playing {
                core.machine.loading = false;
                core.machine.anchor_ms = now;
            }
        }
    }

    /// Release libmpv when the user explicitly quits the application.
    pub fn shutdown(&self) {
        self.cancel_fade();
        self.pending_track_fade_in.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.mpv.lock() {
            if let Some(player) = guard.take() {
                player.stop();
                drop(player);
            }
        }
    }

    /// Hand a resolved stream URL to libmpv (no-op when DLL is absent).
    pub fn open_url(&self, url: &str) -> i32 {
        self.open_url_at(url, 0)
    }

    /// Hand a resolved stream URL to libmpv and optionally resume at `start_pos_ms`
    /// (used for playback memory resume and seamless in-place quality switching).
    pub fn open_url_at(&self, url: &str, start_pos_ms: u64) -> i32 {
        let now = now_ms();
        let (playing, volume, playback_rate, effective_start_ms) = self
            .core
            .lock()
            .map(|mut c| {
                let dur = c.machine.duration_ms;
                let clamped = if dur > 0 {
                    start_pos_ms.min(dur)
                } else {
                    start_pos_ms
                };
                // A resume target at/after (duration - 1500ms) is effectively EOF: replay from 0.
                let effective = if dur > 0 && clamped >= dur.saturating_sub(1_500) {
                    0
                } else {
                    clamped
                };
                if effective > 500 {
                    c.machine.position_ms = effective;
                    c.machine.anchor_ms = now;
                }
                (
                    c.machine.state == PlaybackState::Playing,
                    c.machine.volume,
                    c.machine.playback_rate,
                    effective,
                )
            })
            .unwrap_or((true, 0.85, 1.0, start_pos_ms));
        let mut rc = -1;
        let speed_str = format!("{:.2}", normalize_playback_speed(playback_rate));
        // Track-switch fade-in: start the new stream at 0 then ramp up to the
        // logical target; otherwise apply the target immediately.
        let fade_cfg = self.fade_config();
        let fade_in_ms = fade_cfg.effective_track_switch_ms();
        let pending_fade_in = self.pending_track_fade_in.swap(false, Ordering::SeqCst);
        let want_fade_in = pending_fade_in && fade_in_ms > 0 && playing && volume > 0.0;
        self.cancel_fade();
        let initial_volume = if want_fade_in { 0.0 } else { volume };
        // Reset per-load observation flags before issuing loadfile.
        self.mpv_file_loaded.store(false, Ordering::SeqCst);
        self.mpv_seen_pos.store(false, Ordering::SeqCst);
        self.with_mpv(|player| {
            let _ = player.set_property_string("mute", "no");
            let _ = player.set_volume(initial_volume);
            let _ = player.set_property_string("speed", &speed_str);
            // Always load from the beginning and let `tick()` issue one explicit absolute
            // seek once the file is actually loaded. Never rely on the legacy `start` option.
            let _ = player.set_property_string("start", "none");
            rc = player.load_file(url);
            if rc >= 0 {
                player.pause(!playing);
            }
        });
        if rc >= 0 {
            self.mpv_media_active.store(true, Ordering::SeqCst);
            self.mpv_loaded_at_ms.store(now, Ordering::SeqCst);
            if want_fade_in {
                self.spawn_fade(0.0, volume, fade_in_ms, FadeEnd::Hold);
            }
            self.ao_health_checked_for_load_ms
                .store(0, Ordering::SeqCst);
            if effective_start_ms > 500 {
                self.pending_resume_ms.store(effective_start_ms, Ordering::SeqCst);
                self.pending_resume_seek_sent.store(false, Ordering::SeqCst);
                self.pending_resume_deadline_ms
                    .store(now.saturating_add(6_000), Ordering::SeqCst);
            } else {
                self.clear_pending_resume();
            }
            if let Ok(mut core) = self.core.lock() {
                core.machine.loading = true;
                core.machine.anchor_ms = now;
            }
        } else {
            // Load failed: do not claim any active media.
            self.mpv_media_active.store(false, Ordering::SeqCst);
            self.clear_pending_resume();
        }
        rc
    }

    /// Record real stream metadata returned by the resolver (actual level / bitrate /
    /// encode type) and clear error. Never call this with an "expected" quality - only
    /// with what the provider actually returned for this track.
    pub fn mark_stream_ready(
        &self,
        track_id: u64,
        level: String,
        br: u32,
        encode_type: Option<String>,
    ) -> Option<PlayerSnapshot> {
        let now = now_ms();
        let Ok(mut core) = self.core.lock() else {
            return None;
        };
        if core.machine.current_track.as_ref().map(|t| t.id) != Some(track_id) {
            return None;
        }
        core.machine.stream_error = None;
        core.machine.stream_level = Some(level);
        core.machine.stream_br = br;
        core.machine.stream_encode_type = encode_type;
        // mpv-measured params belong to the previous load; re-sampled once the new
        // media is actually loaded.
        core.machine.stream_sample_rate = None;
        core.machine.stream_codec = None;
        Some(snapshot_from(&core, now, self.mpv_loaded()))
    }

    /// Surface a real playback/stream failure (copyright restricted / network error)
    /// and pause cleanly so the UI never fakes silent progress.
    pub fn fail_stream(&self, track_id: u64, reason: String) -> Option<PlayerSnapshot> {
        let now = now_ms();
        let snapshot = {
            let Ok(mut core) = self.core.lock() else {
                return None;
            };
            if core.machine.current_track.as_ref().map(|t| t.id) != Some(track_id) {
                return None;
            }
            core.machine.state = PlaybackState::Paused;
            core.machine.loading = false;
            core.machine.anchor_ms = now;
            core.machine.stream_error = Some(reason);
            core.machine.stream_level = None;
            core.machine.stream_br = 0;
            core.machine.stream_encode_type = None;
            core.machine.stream_sample_rate = None;
            core.machine.stream_codec = None;
            snapshot_from(&core, now, self.mpv_loaded())
        };
        self.cancel_fade();
        self.pending_track_fade_in.store(false, Ordering::SeqCst);
        self.mpv_media_active.store(false, Ordering::SeqCst);
        self.mpv_seen_pos.store(false, Ordering::SeqCst);
        self.mpv_file_loaded.store(false, Ordering::SeqCst);
        self.clear_pending_resume();
        self.with_mpv(|p| {
            let _ = p.stop();
        });
        Some(snapshot)
    }

    // ------------------------------------------------------------------
    // Deterministic `_at(now)` variants (also used by unit tests)
    // ------------------------------------------------------------------

    fn snapshot_at(&self, now: u64) -> PlayerSnapshot {
        let (snapshot, actions, sleep_paused, advanced) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let (actions, sleep_paused) = tick_locked(&mut core, now);
            let advanced = std::mem::take(&mut core.track_change_fade_pending);
            (
                snapshot_from(&core, now, self.mpv_loaded()),
                actions,
                sleep_paused,
                advanced,
            )
        };
        if advanced {
            self.arm_natural_advance_fade_in();
        }
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
            self.with_mpv(|p| {
                let _ = p.pause(true);
            });
        }
        self.dispatch(actions);
        snapshot
    }

    fn toggle_play_at(&self, now: u64) -> PlayerSnapshot {
        let (snapshot, actions, mpv_pause, sleep_paused) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let (actions, sleep_paused) = tick_locked(&mut core, now);
            let mut mpv_pause = None;
            match core.machine.state {
                PlaybackState::Idle => {}
                PlaybackState::Playing => {
                    core.machine.state = PlaybackState::Paused;
                    core.machine.loading = false;
                    core.machine.anchor_ms = now;
                    mpv_pause = Some(true);
                }
                PlaybackState::Paused => {
                    core.machine.state = PlaybackState::Playing;
                    if !self.mpv_media_active.load(Ordering::SeqCst) {
                        // No real mpv media loaded (cold start / restored memory): enter loading
                        // until the source is resolved and mpv actually starts producing audio.
                        core.machine.loading = true;
                        core.machine.stream_error = None;
                        // Stale persisted metadata must not pose as the current playing quality
                        // while the fresh resolution is still in flight.
                        core.machine.stream_level = None;
                        core.machine.stream_br = 0;
                        core.machine.stream_encode_type = None;
                        core.machine.stream_sample_rate = None;
                        core.machine.stream_codec = None;
                    }
                    core.machine.anchor_ms = now;
                    mpv_pause = Some(false);
                }
            }
            (
                snapshot_from(&core, now, self.mpv_loaded()),
                actions,
                mpv_pause,
                sleep_paused,
            )
        };
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
        }
        match mpv_pause {
            Some(true) => self.begin_pause_fade(),
            Some(false) => self.begin_resume_fade(),
            None => {}
        }
        self.dispatch(actions);
        snapshot
    }

    fn select_track_at(&self, track: Track, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            // 手动换歌等于取消「播完停止」这次语义（一次性开关）。
            core.queue.set_stop_after_current(false);
            if !core.queue.select_track_in_active(track.id) {
                core.queue.set_normal(vec![track.clone()], Some(0));
            }
            activate_locked(&mut core, track, now);
            core.track_change_fade_pending = false;
            (snapshot_from(&core, now, self.mpv_loaded()), actions)
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        self.begin_track_switch_out();
        self.dispatch(actions);
        snapshot
    }

    fn play_tracks_at(&self, tracks: Vec<Track>, start_index: usize, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            core.queue.set_normal(tracks, Some(start_index));
            if let Some(track) = core.queue.current().cloned() {
                activate_locked(&mut core, track, now);
            } else {
                core.machine.state = PlaybackState::Idle;
                core.machine.current_track = None;
                core.machine.position_ms = 0;
                core.machine.duration_ms = 0;
                core.machine.played_ms = 0;
            }
            core.track_change_fade_pending = false;
            (snapshot_from(&core, now, self.mpv_loaded()), actions)
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        self.begin_track_switch_out();
        self.dispatch(actions);
        snapshot
    }

    fn play_heart_at(&self, tracks: Vec<Track>, current_track_id: Option<u64>, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            core.queue.set_heart(tracks, current_track_id);
            if let Some(track) = core.queue.current().cloned() {
                activate_locked(&mut core, track, now);
            }
            core.track_change_fade_pending = false;
            (snapshot_from(&core, now, self.mpv_loaded()), actions)
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        self.begin_track_switch_out();
        self.dispatch(actions);
        snapshot
    }

    fn next_track_at(&self, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            // 手动换歌等于取消「播完停止」这次语义（一次性开关）。
            core.queue.set_stop_after_current(false);
            match core.queue.advance() {
                Some(track) => activate_locked(&mut core, track, now),
                None => {
                    core.machine.state = PlaybackState::Idle;
                }
            }
            core.track_change_fade_pending = false;
            (snapshot_from(&core, now, self.mpv_loaded()), actions)
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        self.begin_track_switch_out();
        self.dispatch(actions);
        snapshot
    }

    fn prev_track_at(&self, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let mut actions = Vec::new();
            flush_for_manual_switch(&mut core, now, &mut actions);
            // 手动换歌等于取消「播完停止」这次语义（一次性开关）。
            core.queue.set_stop_after_current(false);
            match core.queue.go_prev() {
                Some(track) => activate_locked(&mut core, track, now),
                None => {
                    core.machine.state = PlaybackState::Idle;
                }
            }
            core.track_change_fade_pending = false;
            (snapshot_from(&core, now, self.mpv_loaded()), actions)
        };
        self.with_mpv(|p| {
            p.pause(false);
        });
        self.begin_track_switch_out();
        self.dispatch(actions);
        snapshot
    }

    fn seek_at(&self, position_ms: u64, now: u64) -> PlayerSnapshot {
        self.clear_pending_resume();
        let (snapshot, actions, target_ms, sleep_paused) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            let (actions, sleep_paused) = tick_locked(&mut core, now);
            let m = &mut core.machine;
            let max = if m.duration_ms > 0 { m.duration_ms } else { position_ms };
            let target = position_ms.min(max);
            m.position_ms = target;
            m.anchor_ms = now;
            (
                snapshot_from(&core, now, self.mpv_loaded()),
                actions,
                target,
                sleep_paused,
            )
        };
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
        }
        self.with_mpv(|p| {
            p.seek_seconds(target_ms as f64 / 1000.0);
            if sleep_paused {
                p.pause(true);
            }
        });
        self.dispatch(actions);
        snapshot
    }

    /// Relative seek: target = extrapolated position + `delta_sec * 1000`, clamped to
    /// `0..=duration_ms`, then delegated to the absolute `seek_at` path so mpv sync,
    /// `loading` semantics and pending-resume cancellation stay identical to a manual seek.
    fn seek_by_at(&self, delta_sec: f64, now: u64) -> PlayerSnapshot {
        let target_ms = {
            let Ok(core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            // Pure extrapolated snapshot (no tick side effects) so the delta is applied to a
            // position that already advanced since the last anchor.
            let position_ms = snapshot_from(&core, now, self.mpv_loaded()).position_ms;
            seek_delta_target_ms(position_ms, core.machine.duration_ms, delta_sec)
        };
        self.seek_at(target_ms, now)
    }

    fn set_volume_at(&self, volume: f32, now: u64) -> PlayerSnapshot {
        let v = volume.clamp(0.0, 1.0);
        let (snapshot, actions, sleep_paused, paused) = {
            let Ok(mut core) = self.core.lock() else {
                return self.fallback_snapshot();
            };
            core.machine.volume = v;
            let (actions, sleep_paused) = tick_locked(&mut core, now);
            let paused = core.machine.state == PlaybackState::Paused;
            (
                snapshot_from(&core, now, self.mpv_loaded()),
                actions,
                sleep_paused,
                paused,
            )
        };
        // A manual volume change always cancels any in-flight fade so the new
        // target takes effect immediately (never left stuck at 0).
        self.cancel_fade();
        self.pending_track_fade_in.store(false, Ordering::SeqCst);
        if sleep_paused {
            self.sleep_timer_paused_dirty.store(true, Ordering::SeqCst);
        }
        self.with_mpv(|p| {
            p.set_volume(v);
            if sleep_paused || paused {
                p.pause(true);
            }
        });
        self.dispatch(actions);
        snapshot
    }

    // ------------------------------------------------------------------
    // Volume fade controller
    // ------------------------------------------------------------------

    /// Update the runtime fade configuration (already sanitized here as well).
    pub fn set_fade_config(&self, cfg: FadeConfig) -> FadeConfig {
        let clean = cfg.sanitize();
        if let Ok(mut guard) = self.fade_config.lock() {
            *guard = clean;
        }
        clean
    }

    pub fn fade_config(&self) -> FadeConfig {
        self.fade_config
            .lock()
            .map(|g| *g)
            .unwrap_or_default()
    }

    /// Cancel any in-flight fade (a later generation wins).
    fn cancel_fade(&self) {
        cancel_generation(&self.fade_generation);
    }

    fn target_volume(&self) -> f32 {
        self.core
            .lock()
            .map(|c| c.machine.volume.clamp(0.0, 1.0))
            .unwrap_or(0.85)
    }

    fn current_mpv_volume(&self) -> f32 {
        let mut read: Option<f32> = None;
        self.with_mpv(|player| {
            read = player
                .get_property_f64("volume")
                .map(|v| (v / 100.0) as f32)
                .filter(|v| v.is_finite());
        });
        read.unwrap_or_else(|| self.target_volume())
    }

    /// Spawn a cancellable volume ramp on `mpv`. The thread exits as soon as the
    /// generation token advances (new user action / newer fade).
    fn spawn_fade(&self, from: f32, to: f32, duration_ms: u32, end: FadeEnd) {
        // Without a live libmpv instance there is no audible volume to ramp.
        if !self.mpv_loaded() {
            return;
        }
        let token = next_generation(&self.fade_generation);
        let gen = self.fade_generation.clone();
        let mpv = self.mpv.clone();
        let from = if from.is_finite() { from.clamp(0.0, 1.0) } else { 0.0 };
        let to = if to.is_finite() { to.clamp(0.0, 1.0) } else { 0.0 };
        set_mpv_volume(&mpv, from);
        if duration_ms == 0 {
            finish_fade(&mpv, to, end);
            return;
        }
        let _ = std::thread::Builder::new()
            .name("furina-fade".into())
            .spawn(move || {
                let start = std::time::Instant::now();
                loop {
                    if !is_current(&gen, token) {
                        return;
                    }
                    let elapsed = start.elapsed().as_millis().min(u32::MAX as u128) as u32;
                    let v = fade_volume(from, to, elapsed, duration_ms);
                    set_mpv_volume(&mpv, v);
                    if elapsed >= duration_ms {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(8));
                }
                if !is_current(&gen, token) {
                    return;
                }
                finish_fade(&mpv, to, end);
            });
    }

    /// Task 1: pause fades current volume to 0 then pauses mpv and restores the
    /// logical target volume so resume/volume drags never stick at 0.
    fn begin_pause_fade(&self) {
        let cfg = self.fade_config();
        let duration = cfg.effective_play_pause_ms();
        let target = self.target_volume();
        if duration == 0 || target <= 0.0 {
            self.cancel_fade();
            self.with_mpv(|p| {
                p.pause(true);
                let _ = p.set_volume(target);
            });
            return;
        }
        let from = self.current_mpv_volume();
        self.spawn_fade(from, 0.0, duration, FadeEnd::PauseRestore(target));
    }

    /// Task 1: resume/play fades in from 0 to the logical target volume.
    fn begin_resume_fade(&self) {
        let cfg = self.fade_config();
        let duration = cfg.effective_play_pause_ms();
        let target = self.target_volume();
        self.with_mpv(|p| {
            let _ = p.pause(false);
        });
        if duration == 0 {
            self.cancel_fade();
            set_mpv_volume(&self.mpv, target);
            return;
        }
        self.spawn_fade(0.0, target, duration, FadeEnd::Hold);
    }

    /// Task 1: track switch fades out the old track and arms the fade-in on the
    /// next `open_url_at` load.
    fn begin_track_switch_out(&self) {
        let cfg = self.fade_config();
        let duration = cfg.effective_track_switch_ms();
        if duration == 0 {
            self.pending_track_fade_in.store(false, Ordering::SeqCst);
            self.cancel_fade();
            return;
        }
        self.pending_track_fade_in.store(true, Ordering::SeqCst);
        let from = self.current_mpv_volume();
        self.spawn_fade(from, 0.0, duration, FadeEnd::Hold);
    }

    /// Natural auto-advance (old track already ended): only arm the fade-in.
    fn arm_natural_advance_fade_in(&self) {
        let cfg = self.fade_config();
        let enabled = cfg.effective_track_switch_ms() > 0;
        self.pending_track_fade_in.store(enabled, Ordering::SeqCst);
    }

    // ------------------------------------------------------------------
    // Internal helpers
    // ------------------------------------------------------------------

    fn with_mpv(&self, f: impl FnOnce(&Mpv)) {
        if let Ok(guard) = self.mpv.lock() {
            if let Some(player) = guard.as_ref() {
                f(player);
            }
        }
    }

    fn dispatch(&self, actions: Vec<Action>) {
        if actions.is_empty() {
            return;
        }
        let events = self
            .events
            .lock()
            .ok()
            .and_then(|g| g.clone());
        let Some(events) = events else {
            // Without hooks (standalone tests / early boot), log the intent so the
            // behavior is still observable in logs.
            for action in actions {
                match action {
                    Action::Scrobble {
                        track, seconds, ..
                    } => eprintln!("[engine] scrobble track={} seconds={seconds}", track.id),
                    Action::Preload { next, quality } => {
                        eprintln!("[engine] preload next={} quality={quality}", next.id)
                    }
                    Action::QueueTailRecommend { seed, .. } => {
                        eprintln!("[engine] queue-tail recommend seed={}", seed.id)
                    }
                }
            }
            return;
        };
        for action in actions {
            match action {
                Action::Scrobble {
                    track,
                    seconds,
                    completed,
                } => events.on_scrobble(&track, seconds, completed),
                Action::Preload { next, quality } => events.on_preload(&next, &quality),
                Action::QueueTailRecommend { seed, existing_ids } => {
                    events.on_queue_tail_recommend(&seed, existing_ids)
                }
            }
        }
    }

    fn fallback_snapshot(&self) -> PlayerSnapshot {
        PlayerSnapshot {
            playing: false,
            loading: false,
            position_ms: 0,
            host_timestamp_ms: now_ms(),
            duration_ms: 0,
            volume: 0.85,
            playback_rate: 1.0,
            mpv_loaded: self.mpv_loaded(),
            current_track: None,
            stream_error: None,
            stream_level: None,
            stream_br: 0,
            stream_encode_type: None,
            stream_sample_rate: None,
            stream_codec: None,
            mode: PlayMode::Sequential,
            queue_kind: QueueKind::Normal,
            stop_after_current: false,
            sleep_timer: SleepTimerSnapshot::default(),
        }
    }
}

impl Drop for PlayerEngine {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Clone, Copy)]
enum FadeEnd {
    /// Leave mpv volume at the fade target.
    Hold,
    /// Pause mpv then restore the logical target volume so playback never sticks at 0.
    PauseRestore(f32),
}

fn set_mpv_volume(mpv: &Arc<Mutex<Option<Mpv>>>, volume: f32) {
    let v = if volume.is_finite() { volume.clamp(0.0, 1.0) } else { 0.0 };
    if let Ok(guard) = mpv.lock() {
        if let Some(player) = guard.as_ref() {
            let _ = player.set_volume(v);
        }
    }
}

fn finish_fade(mpv: &Arc<Mutex<Option<Mpv>>>, to: f32, end: FadeEnd) {
    match end {
        FadeEnd::Hold => set_mpv_volume(mpv, to),
        FadeEnd::PauseRestore(restore) => {
            if let Ok(guard) = mpv.lock() {
                if let Some(player) = guard.as_ref() {
                    let _ = player.pause(true);
                    let _ = player.set_volume(restore.clamp(0.0, 1.0));
                }
            }
        }
    }
}

fn activate_locked(core: &mut CoreState, track: Track, now: u64) {
    let m = &mut core.machine;
    m.current_track = Some(track.clone());
    m.duration_ms = track.duration_ms;
    m.position_ms = 0;
    m.anchor_ms = now;
    m.played_ms = 0;
    if !core.keep_speed_on_track_change {
        m.playback_rate = 1.0;
    }
    m.state = PlaybackState::Playing;
    m.loading = true;
    m.stream_error = None;
    m.stream_level = None;
    m.stream_br = 0;
    m.stream_encode_type = None;
    m.stream_sample_rate = None;
    m.stream_codec = None;
    core.preload_done_for = None;
    core.continuous_requested_for = None;
}

fn collect_preload_or_tail_actions(core: &mut CoreState, actions: &mut Vec<Action>) {
    if core.sleep_timer.is_waiting_track_end()
        || core.machine.state != PlaybackState::Playing
        || core.machine.duration_ms == 0
    {
        return;
    }
    let remaining = core
        .machine
        .duration_ms
        .saturating_sub(core.machine.position_ms);
    if remaining > PRELOAD_THRESHOLD_MS {
        return;
    }
    let Some(cur) = core.machine.current_track.clone() else {
        return;
    };

    // Queue-tail continuous recommendation: fetch similar tracks ahead of EOF so the queue
    // extends seamlessly instead of wrapping back to track 0.
    if core.continuous_play && core.queue.is_at_tail() {
        let key = (cur.id, core.queue.active_len());
        if core.continuous_requested_for != Some(key) {
            core.continuous_requested_for = Some(key);
            actions.push(Action::QueueTailRecommend {
                seed: cur,
                existing_ids: core.queue.active_track_ids(),
            });
        }
        return;
    }

    if let Some(next) = core.queue.peek_next().cloned() {
        if next.id != cur.id && core.preload_done_for != Some(cur.id) {
            core.preload_done_for = Some(cur.id);
            actions.push(Action::Preload {
                next,
                quality: core.quality.clone(),
            });
        }
    }
}

fn tick_locked_preload_only(core: &mut CoreState) -> Vec<Action> {
    let mut actions = Vec::new();
    collect_preload_or_tail_actions(core, &mut actions);
    actions
}

/// Post-position bookkeeping: sleep-timer evaluation + next-track preload only.
fn tick_locked_after_position(core: &mut CoreState, now: u64) -> (Vec<Action>, bool) {
    let is_playing_track =
        core.machine.state == PlaybackState::Playing && core.machine.current_track.is_some();
    let sleep_paused = match core.sleep_timer.evaluate(now, is_playing_track) {
        SleepTimerOutcome::PauseNow => {
            core.machine.state = PlaybackState::Paused;
            core.machine.loading = false;
            core.machine.anchor_ms = now;
            true
        }
        SleepTimerOutcome::EnteredWaitingTrackEnd
        | SleepTimerOutcome::ExpiredWhileIdle
        | SleepTimerOutcome::None => false,
    };
    let actions = if sleep_paused || core.sleep_timer.is_waiting_track_end() {
        Vec::new()
    } else {
        tick_locked_preload_only(core)
    };
    (actions, sleep_paused)
}

/// Explicit loading-state transitions driven by mpv observations (pure, unit-testable).
/// - after the file is loaded, `paused-for-cache` while playing => loading=true (freeze clock)
/// - file loaded and no longer cache-stalled => loading=false
/// - during the initial loadfile phase (file_loaded=false) leave loading as set by callers.
fn apply_loading_transition(
    m: &mut PlaybackMachine,
    now: u64,
    file_loaded: bool,
    paused_for_cache: bool,
) {
    if m.state != PlaybackState::Playing {
        return;
    }
    if paused_for_cache {
        if file_loaded && !m.loading {
            m.loading = true;
            m.anchor_ms = now;
        }
    } else if file_loaded && m.loading {
        m.loading = false;
        m.anchor_ms = now;
    }
}

/// Advance clock for normal ticking; handles completion (scrobble + auto-next),
/// sleep timer deadlines/end-of-track pause, 「播完停止」 (stop after current) and the
/// ~15s preload trigger.
/// Returns `(actions, wants_mpv_pause)`: the flag is true for both the sleep timer and
/// 「播完停止」, i.e. whenever the clock stopped without the user asking for it.
fn tick_locked(core: &mut CoreState, now: u64) -> (Vec<Action>, bool) {
    let mut actions = Vec::new();
    let mut finished = false;
    let mut paused_by_sleep = false;
    let track_before = core.machine.current_track.as_ref().map(|t| t.id);

    let immediate_deadline = if core.machine.state == PlaybackState::Playing
        && core.machine.current_track.is_some()
        && !core.sleep_timer.finish_current_track()
    {
        core.sleep_timer
            .target_timestamp_ms()
            .filter(|&target| now >= target)
    } else {
        None
    };
    let advance_until = immediate_deadline
        .map(|target| target.max(core.machine.anchor_ms).min(now))
        .unwrap_or(now);

    {
        let m = &mut core.machine;
        if m.state == PlaybackState::Playing {
            if m.loading {
                // Loading/buffering: freeze the clock, never advance a fake wall clock.
                m.anchor_ms = now;
            } else {
                let wall_elapsed = advance_until.saturating_sub(m.anchor_ms);
                m.anchor_ms = advance_until;
                if wall_elapsed > 0 {
                    let song_delta = scale_elapsed_ms(wall_elapsed, m.playback_rate);
                    m.position_ms = m.position_ms.saturating_add(song_delta);
                    m.played_ms = m.played_ms.saturating_add(wall_elapsed);
                }
                if m.duration_ms > 0 && m.position_ms >= m.duration_ms {
                    m.position_ms = m.duration_ms;
                    finished = true;
                }
            }
        }
    }

    let is_playing_track =
        core.machine.state == PlaybackState::Playing && core.machine.current_track.is_some();
    match core.sleep_timer.evaluate(now, is_playing_track) {
        SleepTimerOutcome::PauseNow => {
            core.machine.state = PlaybackState::Paused;
            core.machine.loading = false;
            core.machine.anchor_ms = now;
            paused_by_sleep = true;
            if !finished {
                return (actions, true);
            }
        }
        SleepTimerOutcome::EnteredWaitingTrackEnd
        | SleepTimerOutcome::ExpiredWhileIdle
        | SleepTimerOutcome::None => {}
    }

    if finished {
        if let Some(track) = core.machine.current_track.clone() {
            actions.push(Action::Scrobble {
                track,
                seconds: core.machine.played_ms / 1000,
                completed: true,
            });
        }
        core.machine.played_ms = 0;

        if paused_by_sleep || core.sleep_timer.consume_track_end() {
            core.machine.state = PlaybackState::Paused;
            core.machine.loading = false;
            core.machine.position_ms = 0;
            core.machine.anchor_ms = now;
            core.preload_done_for = None;
            return (actions, true);
        }

        // 播完停止：自然播完后不切歌，停在曲末并让标记一次性失效（返回的 true 让调用方
        // 交给 mpv 的 pause(true) 生效）。手动 next/prev/select_track 不走这里，那些入口
        // 会主动清掉标记，所以两者语义互不干扰。
        if core.queue.stop_after_current() {
            core.queue.set_stop_after_current(false);
            core.machine.state = PlaybackState::Paused;
            core.machine.loading = false;
            core.machine.position_ms = core.machine.duration_ms;
            core.machine.anchor_ms = now;
            core.preload_done_for = None;
            return (actions, true);
        }

        if core.queue.mode() == PlayMode::Single {
            if core.machine.current_track.is_some() {
                core.machine.position_ms = 0;
                core.machine.anchor_ms = now;
                core.machine.state = PlaybackState::Playing;
                core.preload_done_for = None;
            } else {
                core.machine.state = PlaybackState::Idle;
                core.machine.loading = false;
            }
        } else if let Some(next) = core.queue.advance() {
            activate_locked(core, next, now);
        } else if let Some(cur) = core.machine.current_track.clone() {
            // Queue disappeared unexpectedly: loop the same track cleanly.
            activate_locked(core, cur, now);
        } else {
            core.machine.state = PlaybackState::Idle;
            core.machine.loading = false;
        }
        if core.machine.current_track.as_ref().map(|t| t.id) != track_before {
            core.track_change_fade_pending = true;
        }
        return (actions, false);
    }

    collect_preload_or_tail_actions(core, &mut actions);
    (actions, paused_by_sleep)
}

/// Manual switch (select/next/prev/set queue): bank the played seconds into a
/// scrobble event without triggering completion auto-advance.
fn flush_for_manual_switch(core: &mut CoreState, now: u64, actions: &mut Vec<Action>) {
    {
        let m = &mut core.machine;
        if m.state == PlaybackState::Playing && !m.loading {
            let wall_elapsed = now.saturating_sub(m.anchor_ms);
            m.anchor_ms = now;
            if wall_elapsed > 0 {
                let song_elapsed = scale_elapsed_ms(wall_elapsed, m.playback_rate);
                let cap = if m.duration_ms > 0 {
                    m.duration_ms.saturating_sub(m.position_ms)
                } else {
                    song_elapsed
                };
                let delta = song_elapsed.min(cap);
                m.position_ms = m.position_ms.saturating_add(delta);
                m.played_ms = m.played_ms.saturating_add(wall_elapsed);
            }
        }
    }
    if let Some(track) = core.machine.current_track.clone() {
        if core.machine.played_ms > 0 {
            actions.push(Action::Scrobble {
                track,
                seconds: core.machine.played_ms / 1000,
                completed: false,
            });
        }
    }
    core.machine.played_ms = 0;
}

fn snapshot_from(core: &CoreState, now: u64, mpv_loaded: bool) -> PlayerSnapshot {
    let m = &core.machine;
    let mut position_ms = m.position_ms;
    if m.state == PlaybackState::Playing && !m.loading {
        let delta = scale_elapsed_ms(now.saturating_sub(m.anchor_ms), m.playback_rate);
        position_ms = position_ms.saturating_add(delta);
    }
    if m.duration_ms > 0 {
        position_ms = position_ms.min(m.duration_ms);
    }
    PlayerSnapshot {
        playing: m.state == PlaybackState::Playing,
        loading: m.loading,
        position_ms,
        host_timestamp_ms: now,
        duration_ms: m.duration_ms,
        volume: m.volume,
        playback_rate: m.playback_rate,
        mpv_loaded,
        current_track: m.current_track.clone(),
        stream_error: m.stream_error.clone(),
        stream_level: m.stream_level.clone(),
        stream_br: m.stream_br,
        stream_encode_type: m.stream_encode_type.clone(),
        stream_sample_rate: m.stream_sample_rate,
        stream_codec: m.stream_codec.clone(),
        mode: core.queue.mode(),
        queue_kind: core.queue.active_kind(),
        stop_after_current: core.queue.stop_after_current(),
        sleep_timer: core.sleep_timer.snapshot(now),
    }
}

fn normalize_quality(input: &str) -> String {
    let trimmed = input.trim();
    let lower = trimmed.to_ascii_lowercase();
    if QUALITY_LEVELS.contains(&lower.as_str()) {
        return lower;
    }
    match trimmed {
        "超清母带" => "jymaster",
        "Hi-Res" | "HIRES" | "hi-res" => "hires",
        "无损 FLAC" | "无损" | "FLAC" => "lossless",
        "极高" => "exhigh",
        _ => "standard",
    }
    .to_string()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: u64, duration_ms: u64) -> Track {
        Track {
            id,
            title: format!("Track {id}"),
            artist: "HOYO-MiX".into(),
            artist_id: 0,
            artists: vec![],
            album: "Fontaine".into(),
            album_id: 9000 + id,
            cover_url: String::new(),
            duration_ms,
            quality_label: "Hi-Res".into(),
            playable_qualities: vec!["hires".into(), "lossless".into(), "exhigh".into(), "standard".into()],
            max_playable_quality: Some("hires".into()),
            liked: false,
            fee: 0,
        }
    }

    fn track_with_qualities(id: u64, duration_ms: u64, qualities: &[&str]) -> Track {
        let mut t = track(id, duration_ms);
        t.playable_qualities = qualities.iter().map(|q| q.to_string()).collect();
        t.max_playable_quality = qualities.first().map(|q| q.to_string());
        t
    }

    #[test]
    fn set_track_liked_updates_current_track_and_both_queues() {
        let engine = PlayerEngine::new();
        let t = 30_000_000;
        engine.play_tracks_at(vec![track(1, 100_000), track(2, 100_000)], 0, t);

        let (snap, changed) = engine.set_track_liked(1, true);
        assert!(changed);
        assert!(snap.current_track.as_ref().unwrap().liked);
        let q = engine.queue_snapshot();
        assert!(q.queue.iter().find(|x| x.id == 1).unwrap().liked);
        assert!(!q.queue.iter().find(|x| x.id == 2).unwrap().liked);
        // Repeating the same value must not report a change.
        let (_, unchanged) = engine.set_track_liked(1, true);
        assert!(!unchanged);

        // A queued (not current) track is updated in the mirror too, so advancing
        // playback keeps the correct liked flag.
        let (snap2, changed2) = engine.set_track_liked(2, true);
        assert!(changed2);
        assert_eq!(snap2.current_track.as_ref().unwrap().id, 1);
        let next = engine.next_track_at(t + 1_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 2);
        assert!(next.current_track.as_ref().unwrap().liked);

        // Heart-mode queue copies are kept in sync as well.
        engine.play_heart_at(vec![track(7, 60_000)], Some(7), t + 2_000);
        let (heart_snap, changed3) = engine.set_track_liked(7, true);
        assert!(changed3);
        assert!(heart_snap.current_track.as_ref().unwrap().liked);
        assert!(engine.queue_snapshot().queue[0].liked);
    }

    #[test]
    fn playback_speed_scales_clock_and_respects_keep_on_track_change() {
        let engine = PlayerEngine::new();
        engine.play_tracks_at(vec![track(1, 100_000), track(2, 100_000)], 0, 1_000);
        engine.test_mark_media_started_at(1_000);
        let s1 = engine.set_playback_speed_at(1.5, 2_000);
        assert!((s1.playback_rate - 1.5).abs() < 1e-6);
        assert_eq!(s1.position_ms, 1_000);

        // 2s wall time at 1.5x -> +3000ms song time -> 4000ms
        let s2 = engine.snapshot_at(4_000);
        assert_eq!(s2.position_ms, 4_000);

        // Default keep_speed_on_track_change=false resets to 1.0x on next track
        let s3 = engine.next_track_at(5_000);
        assert_eq!(s3.current_track.as_ref().unwrap().id, 2);
        assert!((s3.playback_rate - 1.0).abs() < 1e-6);

        // With keep_speed_on_track_change=true, speed survives track switches
        engine.set_keep_speed_on_track_change(true);
        let s4 = engine.set_playback_speed_at(0.75, 6_000);
        assert!((s4.playback_rate - 0.75).abs() < 1e-6);
        let s5 = engine.prev_track_at(7_000);
        assert!((s5.playback_rate - 0.75).abs() < 1e-6);

        // ReplayGain and speed reflect in signal_path_snapshot DSP node
        engine.set_replaygain("album", 1.5, true);
        let sig = engine.signal_path_snapshot();
        assert_eq!(sig.raw.replaygain_mode.as_deref(), Some("album"));
        assert!((sig.raw.replaygain_preamp_db - 1.5).abs() < 1e-6);
        assert!((sig.raw.playback_rate - 0.75).abs() < 1e-6);
        assert!(sig.nodes[2].headline.contains("ReplayGain 专辑均衡"));
        assert!(sig.nodes[2].headline.contains("倍速 0.75x"));
    }

    #[derive(Default)]
    struct Recorder {
        scrobbles: Mutex<Vec<(u64, u64, u64)>>,
        preloads: Mutex<Vec<(u64, String)>>,
        tail_recommends: Mutex<Vec<(u64, Vec<u64>)>>,
    }

    impl EngineEvents for Recorder {
        fn on_scrobble(&self, track: &Track, played_secs: u64, _completed: bool) {
            self.scrobbles
                .lock()
                .unwrap()
                .push((track.id, track.album_id, played_secs));
        }
        fn on_preload(&self, next: &Track, quality: &str) {
            self.preloads
                .lock()
                .unwrap()
                .push((next.id, quality.to_string()));
        }
        fn on_queue_tail_recommend(&self, seed: &Track, existing_ids: Vec<u64>) {
            self.tail_recommends
                .lock()
                .unwrap()
                .push((seed.id, existing_ids));
        }
    }

    fn engine_with_recorder() -> (PlayerEngine, Arc<Recorder>) {
        let engine = PlayerEngine::new();
        let rec = Arc::new(Recorder::default());
        engine.set_events(rec.clone());
        (engine, rec)
    }

    #[test]
    fn initial_state_is_idle_paused() {
        let engine = PlayerEngine::new();
        let snap = engine.snapshot();
        assert!(!snap.playing);
        assert_eq!(snap.position_ms, 0);
        assert!(snap.current_track.is_none());
        assert!((snap.volume - 0.85).abs() < 0.001);
    }

    #[test]
    fn play_pause_toggle_freezes_clock() {
        let engine = PlayerEngine::new();
        let t = 1_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 50_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let s = engine.toggle_play_at(t + 5_000);
        assert!(!s.playing);
        assert_eq!(s.position_ms, 5_000);
        let s2 = engine.snapshot_at(t + 20_000);
        assert_eq!(s2.position_ms, 5_000); // paused: no progression
        let s3 = engine.toggle_play_at(t + 20_000);
        assert!(s3.playing);
        engine.test_mark_media_started_at(t + 20_000);
        let s4 = engine.snapshot_at(t + 23_000);
        assert_eq!(s4.position_ms, 8_000);
    }

    #[test]
    fn preloads_next_track_when_remaining_hits_15s() {
        let (engine, rec) = engine_with_recorder();
        let t = 2_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 50_000)], 0, t);
        engine.test_mark_media_started_at(t);
        // at 44_000 played => remaining 16s: no preload yet
        engine.snapshot_at(t + 44_000);
        assert!(rec.preloads.lock().unwrap().is_empty());
        // at 45_500 played => remaining 14.5s: preload fires exactly once
        engine.snapshot_at(t + 45_500);
        engine.snapshot_at(t + 46_000);
        let preloads = rec.preloads.lock().unwrap();
        assert_eq!(preloads.len(), 1);
        assert_eq!(preloads[0].0, 2);
        assert_eq!(preloads[0].1, "exhigh");
    }

    #[test]
    fn scrobbles_on_manual_switch_with_real_seconds() {
        let (engine, rec) = engine_with_recorder();
        let t = 3_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 50_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let snap = engine.next_track_at(t + 12_400);
        assert_eq!(snap.current_track.as_ref().unwrap().id, 2);
        let scrobbles = rec.scrobbles.lock().unwrap();
        assert_eq!(scrobbles.len(), 1);
        assert_eq!(scrobbles[0], (1, 9001, 12));
    }

    #[test]
    fn finishing_track_scrobbles_and_advances_automatically() {
        let (engine, rec) = engine_with_recorder();
        let t = 4_000_000;
        engine.play_tracks_at(vec![track(1, 20_000), track(2, 30_000)], 0, t);
        engine.test_mark_media_started_at(t);
        // Jump past end: completion triggers scrobble + auto-next.
        let snap = engine.snapshot_at(t + 20_500);
        assert_eq!(snap.current_track.as_ref().unwrap().id, 2);
        assert!(snap.playing);
        assert_eq!(snap.position_ms, 0);
        assert_eq!(snap.duration_ms, 30_000);
        let scrobbles = rec.scrobbles.lock().unwrap();
        assert_eq!(scrobbles.len(), 1);
        assert_eq!(scrobbles[0], (1, 9001, 20));
    }

    #[test]
    fn single_mode_repeats_and_scrobbles_on_completion() {
        let (engine, rec) = engine_with_recorder();
        let t = 5_000_000;
        engine.play_tracks_at(vec![track(1, 10_000), track(2, 30_000)], 0, t);
        engine.test_mark_media_started_at(t);
        engine.set_mode(PlayMode::Single);
        let snap = engine.snapshot_at(t + 10_200);
        assert_eq!(snap.current_track.as_ref().unwrap().id, 1);
        assert!(snap.playing);
        assert_eq!(snap.position_ms, 0);
        assert_eq!(rec.scrobbles.lock().unwrap().len(), 1);
    }

    #[test]
    fn prev_track_wraps_and_scrobbles_switch() {
        let (engine, rec) = engine_with_recorder();
        let t = 6_000_000;
        engine.play_tracks_at(vec![track(1, 10_000), track(2, 30_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let snap = engine.prev_track_at(t + 3_000);
        assert_eq!(snap.current_track.as_ref().unwrap().id, 2);
        assert_eq!(rec.scrobbles.lock().unwrap()[0], (1, 9001, 3));
    }

    #[test]
    fn heart_queue_isolated_from_normal_queue() {
        let engine = PlayerEngine::new();
        let t = 7_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 60_000)], 0, t);
        let snap = engine.play_heart_at(
            vec![track(10, 60_000), track(20, 60_000)],
            Some(20),
            t + 1_000,
        );
        assert_eq!(snap.current_track.as_ref().unwrap().id, 20);
        {
            let core = engine.core.lock().unwrap();
            assert_eq!(core.queue.normal_len(), 2);
            assert_eq!(core.queue.heart_len(), 2);
            assert_eq!(core.queue.active_kind(), QueueKind::Heart);
        }
        let back = engine.set_active_queue(QueueKind::Normal);
        assert_eq!(back.current_track.as_ref().unwrap().id, 1);
    }

    #[test]
    fn quality_switch_resets_preload_and_normalizes() {
        let engine = PlayerEngine::new();
        assert_eq!(engine.set_quality("超清母带"), "jymaster");
        assert_eq!(engine.set_quality("lossless"), "lossless");
        assert_eq!(engine.set_quality("unknown"), "standard");
        let (engine2, rec) = engine_with_recorder();
        engine2.set_quality("lossless");
        let t = 8_000_000;
        engine2.play_tracks_at(vec![track(1, 30_000), track(2, 30_000)], 0, t);
        engine2.test_mark_media_started_at(t);
        engine2.snapshot_at(t + 16_000); // remaining 14s -> preload with lossless
        assert_eq!(rec.preloads.lock().unwrap()[0], (2, "lossless".to_string()));
    }

    #[test]
    fn seek_and_volume_update_snapshot() {
        let engine = PlayerEngine::new();
        let t = 9_000_000;
        engine.play_tracks_at(vec![track(1, 100_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let s = engine.seek_at(42_000, t + 1_000);
        // seek keeps the stream loaded (no loading state in this scenario)
        assert_eq!(s.position_ms, 42_000);
        let s2 = engine.snapshot_at(t + 2_000);
        assert_eq!(s2.position_ms, 43_000);
        let s3 = engine.set_volume_at(1.7, t + 2_000);
        assert!((s3.volume - 1.0).abs() < 0.001);
        let s4 = engine.set_volume_at(-0.5, t + 2_000);
        assert!((s4.volume - 0.0).abs() < 0.001);
    }

    #[test]
    fn playback_memory_exports_and_restores_queues_position_mode_volume_paused() {
        let engine = PlayerEngine::new();
        let t = 10_000_000;
        engine.set_mode(PlayMode::Shuffle);
        engine.play_tracks_at(
            vec![track(1, 180_000), track(2, 200_000), track(3, 210_000)],
            1,
            t,
        );
        engine.test_mark_media_started_at(t);
        engine.set_volume_at(0.62, t);
        engine.seek_at(74_500, t + 500);
        let mem = engine.export_memory_at(t + 1_500);
        assert_eq!(mem.current_track.as_ref().unwrap().id, 2);
        assert_eq!(mem.position_ms, 75_500);
        assert_eq!(mem.mode, PlayMode::Shuffle);
        assert_eq!(mem.active_queue, QueueKind::Normal);
        assert!((mem.volume - 0.62).abs() < 0.001);
        assert_eq!(mem.normal_tracks.len(), 3);
        assert_eq!(mem.normal_cursor, Some(1));

        // Roundtrip through JSON (mirrors SQLite user_config persistence)
        let json = serde_json::to_string(&mem).unwrap();
        let decoded: PlaybackMemory = serde_json::from_str(&json).unwrap();

        let fresh = PlayerEngine::new();
        let restored = fresh.restore_memory(decoded);
        assert!(!restored.playing, "restored session must start paused");
        assert_eq!(restored.current_track.as_ref().unwrap().id, 2);
        assert_eq!(restored.position_ms, 75_500);
        assert_eq!(restored.mode, PlayMode::Shuffle);
        assert_eq!(restored.queue_kind, QueueKind::Normal);
        assert!((restored.volume - 0.62).abs() < 0.001);
        let qsnap = fresh.queue_snapshot();
        assert_eq!(qsnap.queue.len(), 3);
        assert_eq!(qsnap.mode, PlayMode::Shuffle);

        // Near-EOF memory resets position to 0 for clean replay
        let mut eof_mem = mem;
        eof_mem.position_ms = 199_200;
        let restored_eof = fresh.restore_memory(eof_mem);
        assert_eq!(restored_eof.position_ms, 0);

        // Restoring mid-track and calling tick() while resolving keeps exact position without drift
        let mid_mem = PlaybackMemory {
            normal_tracks: vec![track(9, 200_000)],
            normal_cursor: Some(0),
            heart_tracks: Vec::new(),
            heart_cursor: None,
            active_queue: QueueKind::Normal,
            mode: PlayMode::Sequential,
            volume: 0.7,
            current_track: Some(track(9, 200_000)),
            position_ms: 112_340,
            duration_ms: 200_000,
            stream_level: Some("lossless".into()),
            saved_at_ms: t,
        };
        let r_mid = fresh.restore_memory(mid_mem);
        assert_eq!(r_mid.position_ms, 112_340);
        let toggled = fresh.toggle_play();
        assert!(toggled.playing);
        assert_eq!(toggled.position_ms, 112_340);
        if fresh.mpv_loaded() {
            let held = fresh.tick();
            assert_eq!(held.position_ms, 112_340);
            let _ = fresh.open_url_at("https://127.0.0.1:1/nonexistent.mp3", 112_340);
            assert_eq!(fresh.pending_resume_target(), 112_340);
            // Manual seek immediately supersedes pending resume
            let sought = fresh.seek(45_000);
            assert_eq!(sought.position_ms, 45_000);
            assert_eq!(fresh.pending_resume_target(), 0);
        }
    }

    #[test]
    fn cold_start_restored_then_toggle_play_holds_position_until_audio_starts() {
        let engine = PlayerEngine::new();
        let base = now_ms();
        let mem = PlaybackMemory {
            normal_tracks: vec![track(1, 200_000), track(2, 180_000)],
            normal_cursor: Some(0),
            heart_tracks: Vec::new(),
            heart_cursor: None,
            active_queue: QueueKind::Normal,
            mode: PlayMode::Sequential,
            volume: 0.8,
            current_track: Some(track(1, 200_000)),
            position_ms: 112_340,
            duration_ms: 200_000,
            stream_level: Some("lossless".into()),
            saved_at_ms: base,
        };
        let restored = engine.restore_memory(mem);
        assert!(!restored.playing);
        assert!(!restored.loading);
        assert_eq!(restored.position_ms, 112_340);

        let toggled = engine.toggle_play_at(base + 10);
        assert!(toggled.playing);
        assert!(toggled.loading);
        assert_eq!(toggled.position_ms, 112_340);

        if engine.mpv_loaded() {
            let rc = engine.open_url_at("https://127.0.0.1:1/nonexistent.mp3", 112_340);
            if rc >= 0 {
                assert_eq!(engine.pending_resume_target(), 112_340);
            }
        }

        // During loading the position stays frozen at the restored progress (no drift, no jump).
        let held = engine.snapshot_at(base + 5_000);
        assert!(held.loading);
        assert_eq!(held.position_ms, 112_340);
        let held2 = engine.snapshot_at(base + 9_000);
        assert!(held2.loading);
        assert_eq!(held2.position_ms, 112_340);

        // Simulated audio start clears loading and the clock advances from the restored point.
        engine.test_mark_media_started_at(base + 9_000);
        let moving = engine.snapshot_at(base + 11_000);
        assert!(!moving.loading);
        assert_eq!(moving.position_ms, 114_340);

        // Manual seek supersedes the pending resume target.
        let sought = engine.seek_at(45_000, base + 11_000);
        assert_eq!(sought.position_ms, 45_000);
        assert_eq!(engine.pending_resume_target(), 0);
    }

    #[test]
    fn track_switch_enters_loading_and_freezes_until_audio_started() {
        let engine = PlayerEngine::new();
        let t = 70_000_000;
        let snap = engine.play_tracks_at(vec![track(1, 60_000), track(2, 60_000)], 0, t);
        assert!(snap.playing);
        assert!(snap.loading);
        let frozen = engine.snapshot_at(t + 4_000);
        assert!(frozen.loading);
        assert_eq!(frozen.position_ms, 0);

        engine.test_mark_media_started_at(t + 4_000);
        let moving = engine.snapshot_at(t + 6_000);
        assert!(!moving.loading);
        assert_eq!(moving.position_ms, 2_000);

        let next = engine.next_track_at(t + 6_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 2);
        assert!(next.loading);
        assert_eq!(next.position_ms, 0);
        let frozen2 = engine.snapshot_at(t + 10_000);
        assert!(frozen2.loading);
        assert_eq!(frozen2.position_ms, 0);

        engine.test_mark_media_started_at(t + 10_000);
        let moving2 = engine.snapshot_at(t + 11_000);
        assert!(!moving2.loading);
        assert_eq!(moving2.position_ms, 1_000);
    }

    #[test]
    fn paused_for_cache_reenters_loading_freezes_then_resumes() {
        let engine = PlayerEngine::new();
        let t = 80_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 60_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let playing = engine.snapshot_at(t + 3_000);
        assert!(!playing.loading);
        assert_eq!(playing.position_ms, 3_000);

        // Simulate mpv reporting paused-for-cache after the file was already loaded.
        {
            let mut core = engine.core.lock().unwrap();
            apply_loading_transition(&mut core.machine, t + 3_000, true, true);
        }
        let stalled = engine.snapshot_at(t + 6_000);
        assert!(stalled.loading);
        assert_eq!(stalled.position_ms, 3_000);
        let still = engine.snapshot_at(t + 9_000);
        assert!(still.loading);
        assert_eq!(still.position_ms, 3_000);

        // Cache recovers: loading clears and the clock resumes from the frozen position.
        {
            let mut core = engine.core.lock().unwrap();
            apply_loading_transition(&mut core.machine, t + 9_000, true, false);
        }
        let resumed = engine.snapshot_at(t + 11_000);
        assert!(!resumed.loading);
        assert_eq!(resumed.position_ms, 5_000);
    }

    #[test]
    fn pause_error_and_restore_clear_loading_and_keep_position() {
        let engine = PlayerEngine::new();
        let t = 90_000_000;
        engine.play_tracks_at(vec![track(1, 60_000), track(2, 60_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let playing = engine.snapshot_at(t + 2_000);
        assert!(!playing.loading);
        assert_eq!(playing.position_ms, 2_000);

        // toggle pause -> loading=false, position kept
        let paused = engine.toggle_play_at(t + 2_000);
        assert!(!paused.playing);
        assert!(!paused.loading);
        assert_eq!(paused.position_ms, 2_000);

        // toggle resume without real media -> loading=true and position frozen
        let resumed = engine.toggle_play_at(t + 4_000);
        assert!(resumed.playing);
        assert!(resumed.loading);
        assert_eq!(resumed.position_ms, 2_000);
        let held = engine.snapshot_at(t + 7_000);
        assert_eq!(held.position_ms, 2_000);

        // fail_stream -> loading=false, paused, error surfaced, position kept
        let failed = engine.fail_stream(1, "boom".to_string()).unwrap();
        assert!(!failed.playing);
        assert!(!failed.loading);
        assert_eq!(failed.position_ms, 2_000);
        assert_eq!(failed.stream_error.as_deref(), Some("boom"));

        // restore_memory -> loading=false, paused, restored position preserved
        let mem = PlaybackMemory {
            normal_tracks: vec![track(1, 60_000)],
            normal_cursor: Some(0),
            heart_tracks: Vec::new(),
            heart_cursor: None,
            active_queue: QueueKind::Normal,
            mode: PlayMode::Sequential,
            volume: 0.7,
            current_track: Some(track(1, 60_000)),
            position_ms: 55_000,
            duration_ms: 60_000,
            stream_level: None,
            saved_at_ms: t,
        };
        let restored = engine.restore_memory(mem);
        assert!(!restored.playing);
        assert!(!restored.loading);
        assert_eq!(restored.position_ms, 55_000);
        assert_eq!(restored.current_track.as_ref().unwrap().id, 1);
    }

    #[test]
    fn sleep_timer_pauses_immediately_at_deadline_without_overshooting() {
        let engine = PlayerEngine::new();
        let t = 20_000_000;
        engine.play_tracks_at(vec![track(1, 180_000), track(2, 180_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let armed = engine.set_sleep_timer_at(true, Some(1), Some(false), None, t + 5_000);
        assert!(armed.sleep_timer.active);
        assert!(!armed.sleep_timer.waiting_track_end);
        assert_eq!(armed.sleep_timer.remaining_ms, 60_000);
        assert_eq!(armed.position_ms, 5_000);

        // Before deadline: still playing, countdown ticking
        let mid = engine.snapshot_at(t + 35_000);
        assert!(mid.playing);
        assert_eq!(mid.position_ms, 35_000);
        assert_eq!(mid.sleep_timer.remaining_ms, 30_000);
        assert!(!engine.take_sleep_timer_paused());

        // Past deadline (deadline = t + 65_000): freezes at 65_000, paused, timer cleared
        let expired = engine.snapshot_at(t + 72_000);
        assert!(!expired.playing);
        assert_eq!(expired.position_ms, 65_000);
        assert_eq!(expired.current_track.as_ref().unwrap().id, 1);
        assert!(!expired.sleep_timer.active);
        assert!(engine.take_sleep_timer_paused());
        assert!(!engine.take_sleep_timer_paused());
    }

    #[test]
    fn sleep_timer_finish_current_track_pauses_before_eof_switch_and_skips_preload() {
        let (engine, rec) = engine_with_recorder();
        let t = 30_000_000;
        engine.play_tracks_at(vec![track(1, 90_000), track(2, 90_000)], 0, t);
        engine.test_mark_media_started_at(t);
        let armed = engine.set_sleep_timer_at(true, Some(1), Some(true), None, t);
        assert!(armed.sleep_timer.active);
        assert!(armed.sleep_timer.finish_current_track);

        // Countdown hits 0 at t + 60_000: enters waiting_track_end, track 1 keeps playing
        let waiting = engine.snapshot_at(t + 65_000);
        assert!(waiting.playing);
        assert!(waiting.sleep_timer.active);
        assert!(waiting.sleep_timer.waiting_track_end);
        assert_eq!(waiting.sleep_timer.remaining_ms, 0);
        assert!(!engine.take_sleep_timer_paused());

        // Within 15s preload window while waiting_track_end: no wasted preload
        engine.snapshot_at(t + 80_000);
        assert!(rec.preloads.lock().unwrap().is_empty());

        // At EOF (t + 90_500): scrobbles track 1, pauses BEFORE advancing to track 2
        let ended = engine.snapshot_at(t + 90_500);
        assert!(!ended.playing);
        assert_eq!(ended.current_track.as_ref().unwrap().id, 1);
        assert_eq!(ended.position_ms, 0);
        assert!(!ended.sleep_timer.active);
        assert!(engine.take_sleep_timer_paused());
        assert_eq!(rec.scrobbles.lock().unwrap().len(), 1);
        assert_eq!(rec.scrobbles.lock().unwrap()[0].0, 1);
    }

    #[test]
    fn sleep_timer_end_of_track_beats_single_repeat_and_supports_extend_cancel() {
        let engine = PlayerEngine::new();
        let t = 40_000_000;
        engine.set_mode(PlayMode::Single);
        engine.play_tracks_at(vec![track(1, 20_000), track(2, 20_000)], 0, t);
        engine.test_mark_media_started_at(t);

        // Direct "finish current track" mode (minutes = 0, finish_current_track = true)
        let armed = engine.set_sleep_timer_at(true, Some(0), Some(true), None, t + 2_000);
        assert!(armed.sleep_timer.active);
        assert!(armed.sleep_timer.waiting_track_end);

        // Extend by 15 min -> switches back to countdown
        let ext = engine.set_sleep_timer_at(true, None, None, Some(15), t + 3_000);
        assert!(ext.sleep_timer.active);
        assert!(!ext.sleep_timer.waiting_track_end);
        assert_eq!(ext.sleep_timer.remaining_ms, 15 * 60_000);

        // Switch back to direct end-of-track, then hit EOF even in Single repeat mode -> pauses!
        engine.set_sleep_timer_at(true, Some(0), Some(true), None, t + 4_000);
        let ended = engine.snapshot_at(t + 21_000);
        assert!(!ended.playing);
        assert_eq!(ended.current_track.as_ref().unwrap().id, 1);
        assert!(!ended.sleep_timer.active);
        assert!(engine.take_sleep_timer_paused());
    }

    #[test]
    fn continuous_play_triggers_at_tail_window_appends_and_preloads_seamlessly() {
        let (engine, rec) = engine_with_recorder();
        let t = 50_000_000;
        engine.set_continuous_play(true);
        engine.play_tracks_at(vec![track(1, 30_000), track(2, 30_000)], 1, t);
        engine.test_mark_media_started_at(t);

        // Before 15s remaining window: no tail recommendation yet
        engine.snapshot_at(t + 10_000);
        assert!(rec.tail_recommends.lock().unwrap().is_empty());

        // Inside 15s window on the last track: fires tail recommendation once, skips wrap preload
        engine.snapshot_at(t + 16_000);
        engine.snapshot_at(t + 17_000);
        {
            let calls = rec.tail_recommends.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0, 2);
            assert_eq!(calls[0].1, vec![1, 2]);
        }
        assert!(rec.preloads.lock().unwrap().is_empty());

        // Appending a recommended track clears tail status -> next tick preloads track 99
        let (_, added) = engine.append_to_queue(vec![track(99, 40_000)]);
        assert_eq!(added, 1);
        engine.snapshot_at(t + 18_000);
        assert_eq!(rec.preloads.lock().unwrap().len(), 1);
        assert_eq!(rec.preloads.lock().unwrap()[0].0, 99);

        // Reaching EOF advances smoothly to recommended track 99 instead of wrapping to track 1
        let next = engine.snapshot_at(t + 31_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 99);
        assert!(next.playing);
    }

    #[test]
    fn continuous_play_skips_when_disabled_single_mode_or_sleep_waiting() {
        let (engine, rec) = engine_with_recorder();
        let t = 60_000_000;
        // Disabled by default
        engine.play_tracks_at(vec![track(1, 20_000)], 0, t);
        engine.test_mark_media_started_at(t);
        engine.snapshot_at(t + 10_000);
        assert!(rec.tail_recommends.lock().unwrap().is_empty());

        // Enabled, but Single repeat mode
        engine.set_continuous_play(true);
        engine.set_mode(PlayMode::Single);
        engine.snapshot_at(t + 12_000);
        assert!(rec.tail_recommends.lock().unwrap().is_empty());

        // Sequential mode, but sleep timer waiting for track end -> skip
        engine.set_mode(PlayMode::Sequential);
        engine.set_sleep_timer_at(true, Some(0), Some(true), None, t + 13_000);
        engine.snapshot_at(t + 14_000);
        assert!(rec.tail_recommends.lock().unwrap().is_empty());
    }

    #[test]
    fn stream_quality_snapshot_reflects_provider_result_and_clears_on_track_switch() {
        let t = 80_000_000;
        let engine = PlayerEngine::new();
        let a = track_with_qualities(
            1,
            200_000,
            &["jymaster", "hires", "lossless", "exhigh", "standard"],
        );
        let b = track_with_qualities(2, 200_000, &["exhigh", "standard"]);
        engine.set_quality("jymaster");
        engine.play_tracks_at(vec![a, b], 0, t);
        let loading = engine.snapshot_at(t + 100);
        assert!(loading.loading);
        assert_eq!(loading.stream_level, None);
        assert_eq!(loading.stream_br, 0);
        assert_eq!(loading.stream_encode_type, None);
        assert_eq!(loading.stream_sample_rate, None);
        assert_eq!(loading.stream_codec, None);

        // Actual provider result lower than the requested tier: report exactly what came back.
        let resolved = engine
            .mark_stream_ready(1, "exhigh".into(), 320_000, Some("mp3".into()))
            .unwrap();
        assert_eq!(resolved.stream_level.as_deref(), Some("exhigh"));
        assert_eq!(resolved.stream_br, 320_000);
        assert_eq!(resolved.stream_encode_type.as_deref(), Some("mp3"));
        assert!(resolved.loading, "metadata arrival alone must not clear loading");
        assert!(engine
            .mark_stream_ready(2, "jymaster".into(), 4_999_000, Some("flac".into()))
            .is_none());

        engine.test_mark_media_started_at(t + 1_000);
        let playing = engine.snapshot_at(t + 2_000);
        assert!(!playing.loading);
        assert_eq!(playing.stream_level.as_deref(), Some("exhigh"));
        assert_eq!(playing.stream_br, 320_000);
        assert_eq!(playing.stream_encode_type.as_deref(), Some("mp3"));
        assert_eq!(engine.quality(), "jymaster");

        // Track switch clears the previous track's actual quality immediately.
        let next = engine.next_track_at(t + 2_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 2);
        assert!(next.loading);
        assert_eq!(next.stream_level, None);
        assert_eq!(next.stream_br, 0);
        assert_eq!(next.stream_encode_type, None);
        assert_eq!(next.stream_sample_rate, None);
        assert_eq!(next.stream_codec, None);

        let resolved_b = engine
            .mark_stream_ready(2, "standard".into(), 128_000, Some("mp3".into()))
            .unwrap();
        assert_eq!(resolved_b.stream_level.as_deref(), Some("standard"));
        assert_eq!(resolved_b.stream_br, 128_000);
        assert_eq!(resolved_b.stream_encode_type.as_deref(), Some("mp3"));
        assert_eq!(engine.quality(), "jymaster");

        // Failure clears actual stream metadata and loading.
        let failed = engine.fail_stream(2, "版权受限".into()).unwrap();
        assert!(!failed.loading);
        assert_eq!(failed.stream_level, None);
        assert_eq!(failed.stream_br, 0);
        assert_eq!(failed.stream_encode_type, None);
    }

    #[test]
    fn per_track_request_level_falls_back_without_polluting_global_preference() {
        let engine = PlayerEngine::new();
        assert_eq!(engine.set_quality("jymaster"), "jymaster");
        let master =
            track_with_qualities(1, 180_000, &["jymaster", "hires", "lossless", "exhigh", "standard"]);
        let ex_only = track_with_qualities(2, 180_000, &["exhigh", "standard"]);
        let std_only = track_with_qualities(3, 180_000, &["standard"]);
        let hires_max = track_with_qualities(4, 180_000, &["hires", "lossless", "exhigh", "standard"]);

        // High -> exhigh-only -> standard-only -> master: each track resolves independently,
        // while the global preferred quality stays at its highest setting.
        for (tr, expected) in [
            (&master, "jymaster"),
            (&ex_only, "exhigh"),
            (&std_only, "standard"),
            (&hires_max, "hires"),
            (&master, "jymaster"),
        ] {
            assert_eq!(
                crate::api::models::resolve_request_level(&engine.quality(), tr),
                expected
            );
            assert_eq!(
                engine.quality(),
                "jymaster",
                "per-track fallback must never overwrite the global preference"
            );
        }

        engine.play_tracks_at(
            vec![master.clone(), ex_only.clone(), std_only.clone(), hires_max.clone()],
            0,
            1,
        );
        let q = engine.queue_snapshot();
        assert_eq!(q.queue[1].playable_qualities, vec!["exhigh", "standard"]);
        assert_eq!(q.queue[2].playable_qualities, vec!["standard"]);
        assert_eq!(q.queue[2].max_playable_quality.as_deref(), Some("standard"));
        assert_eq!(q.queue[3].max_playable_quality.as_deref(), Some("hires"));
        assert_eq!(q.queue[0].max_playable_quality.as_deref(), Some("jymaster"));

        // Lowering the global preference still caps what gets requested for a master track.
        engine.set_quality("standard");
        assert_eq!(
            crate::api::models::resolve_request_level(&engine.quality(), &master),
            "standard"
        );
        assert_eq!(engine.quality(), "standard");
    }

    #[test]
    fn seek_delta_target_clamps_to_track_bounds() {
        // Negative deltas stop at the very beginning.
        assert_eq!(seek_delta_target_ms(2_000, 60_000, -30.0), 0);
        assert_eq!(seek_delta_target_ms(2_000, 60_000, -2.0), 0);
        // Overshooting clamps to the duration.
        assert_eq!(seek_delta_target_ms(2_000, 60_000, 900.0), 60_000);
        // In-range deltas land exactly, fractional seconds included.
        assert_eq!(seek_delta_target_ms(2_000, 60_000, 1.5), 3_500);
        assert_eq!(seek_delta_target_ms(2_000, 60_000, 0.0), 2_000);
        // NaN / ±Inf behave like a zero delta instead of poisoning the position.
        assert_eq!(seek_delta_target_ms(7_000, 60_000, f64::NAN), 7_000);
        assert_eq!(seek_delta_target_ms(7_000, 60_000, f64::INFINITY), 7_000);
        assert_eq!(seek_delta_target_ms(7_000, 60_000, f64::NEG_INFINITY), 7_000);
        // Absurd but finite deltas stay clamped instead of overflowing.
        assert_eq!(seek_delta_target_ms(0, 60_000, 1e18), 60_000);
        assert_eq!(seek_delta_target_ms(1_000, 60_000, -1e18), 0);
        // Unknown duration (0) pins the target to 0 so libmpv never gets a stray position.
        assert_eq!(seek_delta_target_ms(0, 0, 5.0), 0);
        assert_eq!(seek_delta_target_ms(9_000, 0, 5.0), 0);
    }

    #[test]
    fn seek_by_moves_relative_to_current_position_and_clamps() {
        let engine = PlayerEngine::new();
        let t = 6_000_000;
        engine.play_tracks_at(vec![track(1, 60_000)], 0, t);
        engine.test_mark_media_started_at(t);

        let fwd = engine.seek_by_at(10.0, t + 5_000);
        assert_eq!(fwd.position_ms, 15_000);
        assert_eq!(fwd.duration_ms, 60_000);
        assert_eq!(fwd.current_track.as_ref().unwrap().id, 1);

        // NaN behaves like a no-op seek (stays at the extrapolated position).
        let nan = engine.seek_by_at(f64::NAN, t + 5_000);
        assert_eq!(nan.position_ms, 15_000);
        assert_eq!(nan.current_track.as_ref().unwrap().id, 1);

        // Rewinding past 0 clamps to 0.
        let back = engine.seek_by_at(-30.0, t + 5_000);
        assert_eq!(back.position_ms, 0);

        // Forward past the end clamps to the duration and never goes beyond it.
        // (Landing exactly on the duration then follows the normal end-of-track path.)
        let far = engine.seek_by_at(600.0, t + 5_000);
        assert_eq!(far.duration_ms, 60_000);
        assert!(far.position_ms <= 60_000);
    }

    #[test]
    fn seek_by_with_unknown_duration_pins_to_zero() {
        let engine = PlayerEngine::new();
        let t = 7_000_000;
        engine.play_tracks_at(vec![track(1, 0)], 0, t);
        engine.test_mark_media_started_at(t);
        let snap = engine.seek_by_at(20.0, t + 3_000);
        assert_eq!(snap.duration_ms, 0);
        assert_eq!(snap.position_ms, 0);
    }

    #[test]
    fn play_next_inserts_after_current_and_reports_added_count() {
        let engine = PlayerEngine::new();
        let t = 8_000_000;
        engine.play_tracks_at(vec![track(1, 20_000), track(2, 20_000)], 0, t);
        engine.test_mark_media_started_at(t);

        let (q, added) = engine.play_next(vec![track(9, 20_000), track(2, 20_000)]);
        assert_eq!(added, 1, "already queued track must be skipped");
        assert_eq!(q.queue.iter().map(|x| x.id).collect::<Vec<_>>(), vec![1, 9, 2]);
        assert_eq!(q.queue_kind, QueueKind::Normal);
        // Playback is untouched: still on track 1.
        assert_eq!(engine.current_track().map(|x| x.id), Some(1));

        let next = engine.next_track_at(t + 1_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 9);
    }

    #[test]
    fn queue_remove_and_clear_keep_snapshot_consistent() {
        let engine = PlayerEngine::new();
        let t = 9_000_000;
        engine.play_tracks_at(
            vec![track(1, 20_000), track(2, 20_000), track(3, 20_000)],
            0,
            t,
        );
        engine.test_mark_media_started_at(t);

        let q = engine.remove_from_queue(3);
        assert_eq!(q.queue.iter().map(|x| x.id).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(engine.queue_snapshot().queue.len(), 2);
        // Removing an unknown id changes nothing.
        let q = engine.remove_from_queue(42);
        assert_eq!(q.queue.len(), 2);
        // The playing track keeps playing after its queue entry is gone.
        let q = engine.remove_from_queue(1);
        assert_eq!(q.queue.iter().map(|x| x.id).collect::<Vec<_>>(), vec![2]);
        assert_eq!(
            engine.snapshot_at(t + 500).current_track.as_ref().unwrap().id,
            1
        );

        let q = engine.clear_queue();
        assert!(q.queue.is_empty());
        assert!(!q.stop_after_current);
        assert_eq!(q.queue_kind, QueueKind::Normal);
        assert!(engine.queue_snapshot().queue.is_empty());
        // Nothing left to advance to.
        let snap = engine.next_track_at(t + 1_000);
        assert!(!snap.playing);
    }

    #[test]
    fn stop_after_current_pauses_at_track_end_and_resets_once() {
        let (engine, rec) = engine_with_recorder();
        let t = 10_000_000;
        engine.play_tracks_at(vec![track(1, 20_000), track(2, 30_000)], 0, t);
        engine.test_mark_media_started_at(t);

        let armed = engine.set_stop_after_current(true);
        assert!(armed.stop_after_current);
        assert!(engine.queue_snapshot().stop_after_current);

        // Reaching the end pauses instead of auto-advancing.
        let snap = engine.snapshot_at(t + 20_500);
        assert_eq!(snap.current_track.as_ref().unwrap().id, 1);
        assert!(!snap.playing);
        assert_eq!(snap.position_ms, 20_000);
        assert_eq!(snap.duration_ms, 20_000);
        assert!(!snap.stop_after_current, "the switch is one-shot");
        // The completed play is still scrobbled.
        assert_eq!(rec.scrobbles.lock().unwrap().len(), 1);

        // Resuming continues into the next track: the flag was already consumed.
        let resumed = engine.toggle_play_at(t + 21_000);
        assert!(resumed.playing);
        engine.test_mark_media_started_at(t + 21_000);
        let advanced = engine.snapshot_at(t + 22_000);
        assert_eq!(advanced.current_track.as_ref().unwrap().id, 2);
        assert!(advanced.playing);
    }

    #[test]
    fn manual_next_and_select_cancel_stop_after_current() {
        let engine = PlayerEngine::new();
        let t = 11_000_000;
        engine.play_tracks_at(vec![track(1, 20_000), track(2, 20_000)], 0, t);
        engine.test_mark_media_started_at(t);

        engine.set_stop_after_current(true);
        let next = engine.next_track_at(t + 1_000);
        assert_eq!(next.current_track.as_ref().unwrap().id, 2);
        assert!(!next.stop_after_current);

        engine.set_stop_after_current(true);
        let picked = engine.select_track_at(track(1, 20_000), t + 2_000);
        assert_eq!(picked.current_track.as_ref().unwrap().id, 1);
        assert!(!picked.stop_after_current);

        engine.set_stop_after_current(true);
        let prev = engine.prev_track_at(t + 3_000);
        assert_eq!(prev.current_track.as_ref().unwrap().id, 2);
        assert!(!prev.stop_after_current);
    }
}
