//! M2 settings persistence + side-effect application (quality, WASAPI exclusive,
//! download directory, global hotkeys).

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::api::models::{AppSettings, HotkeySettings};
use crate::audio::devices::{AudioDeviceListSnapshot, AUTO_AUDIO_DEVICE};
use crate::audio::diagnostics::{AudioDiagnosticsReport, DiagnosticAction};
use crate::audio::engine::PlayerEngine;
use crate::audio::eq::{parse_equalizer_apo_preset, ApoImportResult, EqConfig};
use crate::audio::spectrum::{AudioSpectrumHost, SpectrumParams};
use crate::download::manager::DownloadManager;
use crate::state::AppState;
use crate::storage::settings::{resolve_download_dir, save_settings as persist_settings};
use crate::system::hotkeys::{self, HotkeyAction, HotkeyManager};

/// Runtime subsystems that may need re-applying after a settings change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SettingsEffectDiff {
    /// Stream quality / WASAPI device / exclusive / EQ / ReplayGain / speed / continuous play.
    pub audio: bool,
    /// Download directory changed → update the manager's target directory.
    pub download_dir: bool,
    /// Hotkey chords or enabled flag changed → rebuild the global hotkey thread.
    pub hotkeys: bool,
    /// Phase 25 `spectrum_mode` changed → only notify the spectrum host (never audio/hotkeys).
    pub spectrum: bool,
}

impl SettingsEffectDiff {
    pub fn all() -> Self {
        Self {
            audio: true,
            download_dir: true,
            hotkeys: true,
            spectrum: true,
        }
    }
}

/// Keep the applied-settings snapshot in sync when a command persists a partial
/// settings change (EQ / audio device / diagnostics fix / speed) that it already
/// applied to the engine. Otherwise a later `save_settings` or `reset_settings`
/// diff compares against a stale snapshot and may skip re-applying audio state.
pub(crate) fn remember_applied_settings(state: &AppState, settings: &AppSettings) {
    if let Ok(mut guard) = state.applied_settings.lock() {
        *guard = Some(settings.clone());
    }
}

fn clear_applied_settings(state: &AppState) {
    if let Ok(mut guard) = state.applied_settings.lock() {
        *guard = None;
    }
}

/// Compare the previously applied settings snapshot with the next one so that
/// visual-only edits (theme, accent, panel alpha, lyric phonetics, overlay…)
/// never rebuild global hotkeys, re-enumerate audio devices, or touch the
/// offline library.
pub fn diff_settings(prev: Option<&AppSettings>, next: &AppSettings) -> SettingsEffectDiff {
    let Some(prev) = prev else {
        return SettingsEffectDiff::all();
    };
    let audio = prev.quality != next.quality
        || prev.audio_exclusive != next.audio_exclusive
        || prev.audio_device != next.audio_device
        || prev.eq != next.eq
        || prev.replaygain_mode != next.replaygain_mode
        || prev.replaygain_preamp_db.to_bits() != next.replaygain_preamp_db.to_bits()
        || prev.replaygain_prevent_clip != next.replaygain_prevent_clip
        || prev.playback_speed.to_bits() != next.playback_speed.to_bits()
        || prev.keep_speed_on_track_change != next.keep_speed_on_track_change
        || prev.continuous_play != next.continuous_play
        || prev.fade_play_pause_enabled != next.fade_play_pause_enabled
        || prev.fade_play_pause_ms != next.fade_play_pause_ms
        || prev.fade_track_switch_enabled != next.fade_track_switch_enabled
        || prev.fade_track_switch_ms != next.fade_track_switch_ms;
    let download_dir = resolve_download_dir(prev) != resolve_download_dir(next);
    let hotkeys = prev.hotkeys != next.hotkeys;
    let spectrum = prev.spectrum_mode != next.spectrum_mode
        || prev.spectrum_algorithm != next.spectrum_algorithm
        || prev.spectrum_gamma.to_bits() != next.spectrum_gamma.to_bits()
        || prev.spectrum_floor.to_bits() != next.spectrum_floor.to_bits()
        || prev.spectrum_tilt.to_bits() != next.spectrum_tilt.to_bits()
        || prev.spectrum_bass_boost.to_bits() != next.spectrum_bass_boost.to_bits()
        || prev.spectrum_release_ms.to_bits() != next.spectrum_release_ms.to_bits()
        || prev.spectrum_gain.to_bits() != next.spectrum_gain.to_bits()
        || prev.spectrum_smooth3tap != next.spectrum_smooth3tap;
    SettingsEffectDiff {
        audio,
        download_dir,
        hotkeys,
        spectrum,
    }
}

pub(crate) fn apply_effects(
    app: &AppHandle,
    engine: &PlayerEngine,
    manager: &DownloadManager,
    hotkeys_slot: &Mutex<Option<HotkeyManager>>,
    settings: &AppSettings,
) -> Result<(), String> {
    let previous = app.try_state::<AppState>().and_then(|state| {
        state
            .applied_settings
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    });
    let diff = diff_settings(previous.as_ref(), settings);

    // 1) stream quality + WASAPI output device & exclusive mode (only when audio inputs changed)
    if diff.audio {
        let applied = engine.set_quality(&settings.quality);
        if applied != settings.quality {
            eprintln!(
                "[settings] quality '{}' normalized to '{}'",
                settings.quality, applied
            );
        }
        engine.set_audio_exclusive(settings.audio_exclusive);
        engine.set_audio_device(&settings.audio_device);
        engine.set_eq_config(&settings.eq);
        engine.set_replaygain(
            &settings.replaygain_mode,
            settings.replaygain_preamp_db,
            settings.replaygain_prevent_clip,
        );
        engine.apply_settings_speed(settings.playback_speed, settings.keep_speed_on_track_change);
        engine.set_continuous_play(settings.continuous_play);
        engine.set_fade_config(settings.fade_config());
        if let Some(host) = app.try_state::<Arc<AudioSpectrumHost>>() {
            host.retry_capture();
        }
    }

    // 1b) Phase 25 audio spectrum visual mode (only notifies the capture host).
    if diff.spectrum {
        if let Some(host) = app.try_state::<Arc<AudioSpectrumHost>>() {
            host.set_mode(&settings.spectrum_mode);
            host.set_params(settings.spectrum_params());
        }
    }

    // 2) download directory (never re-stat the offline library unless the dir changed)
    if diff.download_dir {
        manager.set_dir(resolve_download_dir(settings));
    }

    // 3) global hotkeys (rebind atomically only when the hotkey config changed)
    if diff.hotkeys {
        if let Ok(mut guard) = hotkeys_slot.lock() {
            *guard = None;
        }
        let app_cb = app.clone();
        let callback: Arc<dyn Fn(HotkeyAction) + Send + Sync> = Arc::new(move |action| match action {
            HotkeyAction::TogglePlay => {
                if let Some(engine) = app_cb.try_state::<Arc<PlayerEngine>>() {
                    if let Some(state) = app_cb.try_state::<AppState>() {
                        let snap = engine.toggle_play();
                        if snap.playing {
                            crate::commands::player::ensure_playback_started(
                                &app_cb, &state, &engine,
                            );
                        } else {
                            state.cancel_pending_resolve();
                        }
                        let snap = engine.snapshot();
                        crate::commands::player::emit_player_state(&app_cb, &snap);
                        crate::commands::player::save_player_memory(&app_cb, &engine);
                    } else {
                        let snap = engine.toggle_play();
                        crate::commands::player::emit_player_state(&app_cb, &snap);
                    }
                }
            }
            HotkeyAction::Prev | HotkeyAction::Next => {
                let (Some(engine), Some(state)) = (
                    app_cb.try_state::<Arc<PlayerEngine>>(),
                    app_cb.try_state::<AppState>(),
                ) else {
                    return;
                };
                state.clear_consumed();
                let snap = if action == HotkeyAction::Next {
                    engine.next_track()
                } else {
                    engine.prev_track()
                };
                if let Some(track) = snap.current_track.as_ref() {
                    crate::commands::player::consume_play_source(&app_cb, &state, &engine, track.id);
                }
                crate::commands::player::emit_player_state(&app_cb, &snap);
            }
            HotkeyAction::Like => {
                // The frontend owns the liked-state store; it toggles the current track's red heart.
                let _ = app_cb.emit("furina://hotkey", action.id());
            }
        });
        let started = HotkeyManager::start(&settings.hotkeys, callback)?;
        if let Ok(mut guard) = hotkeys_slot.lock() {
            *guard = Some(started);
        }
    }

    if let Some(state) = app.try_state::<AppState>() {
        remember_applied_settings(&state, settings);
    }
    Ok(())
}

/// Load persisted settings (defaults filled for missing rows).
#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.settings()
}

/// Validate, persist and apply the full M2 settings payload.
#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    manager: State<'_, Arc<DownloadManager>>,
    hotkeys_slot: State<'_, Mutex<Option<HotkeyManager>>>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let candidate = settings.sanitize();
    if candidate.hotkeys.enabled {
        hotkeys::build_bindings(&candidate.hotkeys)?;
    }
    let saved = persist_settings(&state.db, candidate)?;
    apply_effects(&app, &engine, &manager, &hotkeys_slot, &saved)?;
    eprintln!(
        "[settings] saved theme={} quality={} exclusive={} device={} hotkeys={} spectrum={}",
        saved.theme,
        saved.quality,
        saved.audio_exclusive,
        saved.audio_device,
        saved.hotkeys.enabled,
        saved.spectrum_mode
    );
    Ok(saved)
}

/// Read the currently applied volume fade configuration.
#[tauri::command]
pub fn get_fade_config(engine: State<'_, Arc<PlayerEngine>>) -> crate::audio::fade::FadeConfig {
    engine.fade_config()
}

/// Hot-update the volume fade configuration (clamped to `0..=3000` ms), apply it
/// live to the engine and persist it into SQLite settings. Returns the sanitized
/// values that were actually applied.
#[tauri::command]
pub fn set_fade_config(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    play_pause_enabled: bool,
    play_pause_ms: u32,
    track_switch_enabled: bool,
    track_switch_ms: u32,
) -> Result<crate::audio::fade::FadeConfig, String> {
    let applied = engine.set_fade_config(crate::audio::fade::FadeConfig {
        play_pause_enabled,
        play_pause_ms,
        track_switch_enabled,
        track_switch_ms,
    });
    let mut next = state.try_settings()?;
    next.fade_play_pause_enabled = applied.play_pause_enabled;
    next.fade_play_pause_ms = applied.play_pause_ms;
    next.fade_track_switch_enabled = applied.track_switch_enabled;
    next.fade_track_switch_ms = applied.track_switch_ms;
    let saved = persist_settings(&state.db, next)?;
    remember_applied_settings(&state, &saved);
    Ok(applied)
}

/// Phase 25: report main-window visibility to the spectrum capture host so it parks
/// (zero CPU / zero IPC) when the window is hidden, minimized or destroyed to tray.
#[tauri::command]
pub fn set_spectrum_visible(host: State<'_, Arc<AudioSpectrumHost>>, visible: bool) {
    host.set_visible(visible);
}

/// Hot-update the running spectrum processor's peak mapping. Every parameter is clamped and the
/// sanitized values actually applied are returned so the UI can reconcile its sliders.
pub(crate) fn apply_spectrum_params_live(
    host: &AudioSpectrumHost,
    params: SpectrumParams,
) -> SpectrumParams {
    host.set_params(params)
}

#[tauri::command]
pub fn set_spectrum_params(
    host: State<'_, Arc<AudioSpectrumHost>>,
    params: SpectrumParams,
) -> SpectrumParams {
    apply_spectrum_params_live(&host, params)
}

/// Enumerate available Windows WASAPI audio output devices via `libmpv` on demand.
#[tauri::command]
pub fn list_audio_devices(engine: State<'_, Arc<PlayerEngine>>) -> AudioDeviceListSnapshot {
    engine.list_audio_devices()
}

/// Hot-switch the WASAPI audio output device and persist the user's preference to SQLite.
#[tauri::command]
pub fn set_audio_device(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    device_id: String,
) -> Result<AudioDeviceListSnapshot, String> {
    let snap = engine.set_audio_device(&device_id);
    let mut next = state.try_settings()?;
    next.audio_device = snap.preferred_device.clone();
    let saved = persist_settings(&state.db, next)?;
    remember_applied_settings(&state, &saved);
    Ok(snap)
}

/// Apply parametric EQ configuration live to `libmpv` and persist to SQLite `settings`
/// without restarting global hotkeys or reloading audio devices.
#[tauri::command]
pub fn set_eq_config(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    eq: EqConfig,
) -> Result<EqConfig, String> {
    let applied = engine.set_eq_config(&eq);
    let mut next = state.try_settings()?;
    next.eq = applied.clone();
    let saved = persist_settings(&state.db, next)?;
    remember_applied_settings(&state, &saved);
    Ok(applied)
}

/// Parse an Equalizer APO / AutoEQ `.txt` text block, apply live to `libmpv` and persist.
#[tauri::command]
pub fn import_eq_apo_text(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    raw: String,
    name: Option<String>,
) -> Result<ApoImportResult, String> {
    let mut res = parse_equalizer_apo_preset(&raw, name.as_deref())?;
    let applied = engine.set_eq_config(&res.config);
    let mut next = state.try_settings()?;
    next.eq = applied.clone();
    let saved = persist_settings(&state.db, next)?;
    remember_applied_settings(&state, &saved);
    res.config = applied;
    Ok(res)
}

/// Open a native Windows file picker for an Equalizer APO / AutoEQ `.txt` preset,
/// parse, apply live to `libmpv`, and persist to SQLite. Returns `None` if cancelled.
#[tauri::command]
pub fn import_eq_apo_file(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
) -> Result<Option<ApoImportResult>, String> {
    #[cfg(windows)]
    let picked = win_eq_dialog::pick_apo_preset_file();
    #[cfg(not(windows))]
    let picked: Option<std::path::PathBuf> = None;

    let Some(path) = picked else {
        return Ok(None);
    };
    let meta = std::fs::metadata(&path).map_err(|e| format!("无法读取预设文件：{e}"))?;
    if meta.len() > 256 * 1024 {
        return Err("预设文件超过 256 KiB 上限，请确认选择的是 Equalizer APO / AutoEQ 文本预设。".to_string());
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取预设文件失败（请确认为 UTF-8 文本）：{e}"))?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut res = parse_equalizer_apo_preset(&raw, stem)?;
    let applied = engine.set_eq_config(&res.config);
    let mut next = state.try_settings()?;
    next.eq = applied.clone();
    let saved = persist_settings(&state.db, next)?;
    remember_applied_settings(&state, &saved);
    res.config = applied;
    Ok(Some(res))
}

#[cfg(windows)]
mod win_eq_dialog {
    use std::path::PathBuf;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, GetSaveFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_HIDEREADONLY,
        OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    pub fn pick_apo_preset_file() -> Option<PathBuf> {
        let filter: Vec<u16> =
            "Equalizer APO / AutoEQ 预设 (*.txt)\0*.txt\0所有文件 (*.*)\0*.*\0\0"
                .encode_utf16()
                .collect();
        let title: Vec<u16> = "导入 Equalizer APO / AutoEQ 耳机补偿预设\0"
            .encode_utf16()
            .collect();
        let mut buffer = vec![0u16; 32768];
        let mut ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            Flags: OFN_EXPLORER
                | OFN_FILEMUSTEXIST
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_HIDEREADONLY,
            ..Default::default()
        };
        let ok = unsafe { GetOpenFileNameW(&mut ofn).as_bool() };
        if !ok {
            return None;
        }
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        let path_str = String::from_utf16_lossy(&buffer[..end]);
        let trimmed = path_str.trim();
        (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
    }

    pub fn pick_diagnostics_save_path() -> Option<PathBuf> {
        let filter: Vec<u16> = "诊断文本文件 (*.txt)\0*.txt\0所有文件 (*.*)\0*.*\0\0"
            .encode_utf16()
            .collect();
        let title: Vec<u16> = "导出脱敏音频诊断日志\0".encode_utf16().collect();
        let def_ext: Vec<u16> = "txt\0".encode_utf16().collect();
        let mut buffer = vec![0u16; 32768];
        let default_name: Vec<u16> = "FurinaNCM-Audio-Diagnostics.txt\0"
            .encode_utf16()
            .collect();
        buffer[..default_name.len()].copy_from_slice(&default_name);

        let mut ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            lpstrDefExt: PCWSTR(def_ext.as_ptr()),
            Flags: OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
            ..Default::default()
        };
        let ok = unsafe { GetSaveFileNameW(&mut ofn).as_bool() };
        if !ok {
            return None;
        }
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        let path_str = String::from_utf16_lossy(&buffer[..end]);
        let trimmed = path_str.trim();
        (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
    }
}

/// Return an on-demand audio troubleshooting & redacted diagnostics report (zero polling).
#[tauri::command]
pub fn get_audio_diagnostics(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
) -> AudioDiagnosticsReport {
    let settings = state.settings();
    engine.diagnostics_report(&settings, state.api.is_logged_in())
}

/// Apply one-click remediation from the no-sound troubleshooting wizard, persist any
/// setting adjustments, and return a freshly evaluated diagnostics report.
#[tauri::command]
pub fn apply_audio_diagnostic_fix(
    app: AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    action: DiagnosticAction,
) -> Result<AudioDiagnosticsReport, String> {
    let mut settings = state.try_settings()?;
    let mut persisted = false;
    match action {
        DiagnosticAction::UnmuteAndRestoreVolume => {
            let snap = engine.unmute_and_restore_volume(0.80);
            crate::commands::player::emit_player_state(&app, &snap);
            crate::commands::player::save_player_memory(&app, &engine);
        }
        DiagnosticAction::DisableExclusive => {
            engine.set_audio_exclusive(false);
            settings.audio_exclusive = false;
            settings = persist_settings(&state.db, settings)?;
            persisted = true;
        }
        DiagnosticAction::ResetDeviceToAuto => {
            let _ = engine.set_audio_device(AUTO_AUDIO_DEVICE);
            settings.audio_device = AUTO_AUDIO_DEVICE.to_string();
            settings = persist_settings(&state.db, settings)?;
            persisted = true;
        }
        DiagnosticAction::ReloadAudioOutput => {
            let _ = engine.reload_audio_output_now();
        }
        DiagnosticAction::BypassEq => {
            settings.eq.enabled = false;
            let applied = engine.set_eq_config(&settings.eq);
            settings.eq = applied;
            settings = persist_settings(&state.db, settings)?;
            persisted = true;
        }
    }
    if persisted {
        remember_applied_settings(&state, &settings);
    }
    Ok(engine.diagnostics_report(&settings, state.api.is_logged_in()))
}

/// Open a native Windows Save dialog and export the redacted diagnostics summary as `.txt`.
/// Returns the saved path or `None` if the user cancelled.
#[tauri::command]
pub fn export_audio_diagnostics_file(
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
) -> Result<Option<String>, String> {
    let settings = state.settings();
    let report = engine.diagnostics_report(&settings, state.api.is_logged_in());

    #[cfg(windows)]
    let picked = win_eq_dialog::pick_diagnostics_save_path();
    #[cfg(not(windows))]
    let picked: Option<std::path::PathBuf> = None;

    let Some(path) = picked else {
        return Ok(None);
    };
    std::fs::write(&path, report.summary_text.as_bytes())
        .map_err(|e| format!("导出诊断日志失败：{e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Restore defaults, persist and apply them.
#[tauri::command]
pub fn reset_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    manager: State<'_, Arc<DownloadManager>>,
    hotkeys_slot: State<'_, Mutex<Option<HotkeyManager>>>,
    keep_directory: Option<bool>,
) -> Result<AppSettings, String> {
    let mut next = AppSettings::default();
    if keep_directory.unwrap_or(false) {
        next.download_dir = state.try_settings()?.download_dir;
    }
    let saved = persist_settings(&state.db, next)?;
    // "Restore defaults" must always re-apply audio/dir/hotkeys, even when a
    // previous snapshot happens to equal defaults after a stale partial update.
    clear_applied_settings(&state);
    apply_effects(&app, &engine, &manager, &hotkeys_slot, &saved)?;
    Ok(saved)
}

/// Live registration state of the global hotkey thread (for friendly conflict hints).
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyRuntimeStatus {
    pub requested: usize,
    pub registered: usize,
    pub conflicts: Vec<String>,
}

/// Report how many global chords are actually registered and which ones were taken.
#[tauri::command]
pub fn get_hotkey_status(
    hotkeys_slot: State<'_, Mutex<Option<HotkeyManager>>>,
) -> HotkeyRuntimeStatus {
    let empty = HotkeyRuntimeStatus {
        requested: 0,
        registered: 0,
        conflicts: Vec::new(),
    };
    let Ok(guard) = hotkeys_slot.lock() else {
        return empty;
    };
    match guard.as_ref() {
        Some(mgr) => HotkeyRuntimeStatus {
            requested: mgr.requested_count(),
            registered: mgr.active_count(),
            conflicts: mgr.conflicts().to_vec(),
        },
        None => empty,
    }
}

/// Normalize a single hotkey chord for the settings page (`"ctrl+alt+space"` → `"Ctrl+Alt+Space"`).
#[tauri::command]
pub fn validate_hotkey_input(input: String) -> Result<String, String> {
    hotkeys::validate_hotkey(&input)
}

/// Validate a full hotkey set and return canonical strings in action order.
#[tauri::command]
pub fn validate_hotkeys(bindings: HotkeySettings) -> Result<Vec<String>, String> {
    if !bindings.enabled {
        return Ok(Vec::new());
    }
    let resolved = hotkeys::build_bindings(&bindings)?;
    Ok(resolved.iter().map(|(_, s)| s.canonical()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_diff_skips_hotkeys_audio_and_dir_for_visual_only_edits() {
        let base = AppSettings::default();
        // First application (no previous snapshot) applies every effect.
        assert_eq!(diff_settings(None, &base), SettingsEffectDiff::all());

        let mut visual = base.clone();
        visual.theme = "opera".into();
        visual.accent = "#7fd6ff".into();
        visual.panel_alpha = 0.42;
        visual.lyric_phonetic_mode = "ruby".into();
        visual.show_perf_overlay = true;
        visual.sidebar_modules = vec!["daily".into(), "downloads".into()];
        visual.visual_style = "ocean".into();
        visual.motion = "lively".into();
        assert_eq!(
            diff_settings(Some(&base), &visual),
            SettingsEffectDiff::default(),
            "theme/accent/alpha/lyric/overlay changes must not rebuild hotkeys, audio or dir"
        );

        // Phase 25: spectrum_mode edit only notifies the spectrum host (no audio/hotkey rebuild).
        let mut spectrum = base.clone();
        spectrum.spectrum_mode = "cover".into();
        let d = diff_settings(Some(&base), &spectrum);
        assert!(d.spectrum && !d.audio && !d.hotkeys && !d.download_dir);

        // Any persisted peak-mapping slider also stays isolated to the spectrum host.
        let mut mapping = base.clone();
        mapping.spectrum_algorithm = "punch".into();
        mapping.spectrum_gamma = 2.4;
        mapping.spectrum_smooth3tap = true;
        let d = diff_settings(Some(&base), &mapping);
        assert!(d.spectrum && !d.audio && !d.hotkeys && !d.download_dir);
        assert_eq!(
            diff_settings(Some(&base), &base),
            SettingsEffectDiff::default()
        );

        let mut cleaned = base.clone();
        cleaned.spectrum_mode = "nonsense".into();
        assert_eq!(cleaned.sanitize().spectrum_mode, "both");
        let mut explicit_off = base.clone();
        explicit_off.spectrum_mode = "off".into();
        assert_eq!(explicit_off.sanitize().spectrum_mode, "off");

        // Hotkey change only rebuilds hotkeys.
        let mut keys = base.clone();
        keys.hotkeys.toggle_play = "Ctrl+Alt+P".into();
        let d = diff_settings(Some(&base), &keys);
        assert!(d.hotkeys && !d.audio && !d.download_dir);

        // Audio parameter change only re-applies audio params.
        let mut eq = base.clone();
        eq.eq.preamp_db += 1.5;
        let d = diff_settings(Some(&base), &eq);
        assert!(d.audio && !d.hotkeys && !d.download_dir);

        let mut quality = base.clone();
        quality.quality = "lossless".into();
        let d = diff_settings(Some(&base), &quality);
        assert!(d.audio && !d.hotkeys && !d.download_dir);

        let mut speed = base.clone();
        speed.playback_speed = 1.25;
        let d = diff_settings(Some(&base), &speed);
        assert!(d.audio && !d.hotkeys && !d.download_dir);

        // Download directory change only updates the target dir.
        let mut dir = base.clone();
        dir.download_dir = "D:/Music/Offline".into();
        let d = diff_settings(Some(&base), &dir);
        assert!(d.download_dir && !d.audio && !d.hotkeys);

        // Identical snapshot is a no-op.
        assert_eq!(diff_settings(Some(&base), &base), SettingsEffectDiff::default());
    }

    #[test]
    fn set_spectrum_params_command_hot_updates_and_is_registered() {
        use crate::audio::spectrum::SpectrumAlgorithm;

        let host = AudioSpectrumHost::new_detached();
        let applied = apply_spectrum_params_live(
            &host,
            SpectrumParams {
                algorithm: SpectrumAlgorithm::Punch,
                gamma: 99.0,
                floor: -1.0,
                tilt: -99.0,
                bass_boost: 99.0,
                release_ms: 999.0,
                gain: 0.01,
                smooth3tap: true,
            },
        );
        assert_eq!(applied.algorithm, SpectrumAlgorithm::Punch);
        assert!((applied.gamma - 3.2).abs() < 1e-6);
        assert_eq!(applied.floor, 0.0);
        assert!((applied.tilt - (-3.0)).abs() < 1e-6);
        assert!((applied.bass_boost - 14.0).abs() < 1e-6);
        assert!((applied.release_ms - 220.0).abs() < 1e-6);
        assert!((applied.gain - 0.6).abs() < 1e-6);
        assert!(applied.smooth3tap);
        assert_eq!(host.params(), applied);
        assert!(include_str!("../main.rs").contains("set_spectrum_params"));
        host.shutdown();
    }

    #[test]
    fn partial_mutations_refresh_applied_snapshot_and_reset_always_reapplies() {
        // BUG-02: side-channel commands (EQ / device / speed / diagnostic fix)
        // must keep `applied_settings` in sync, and reset must clear the snapshot
        // so audio defaults are re-applied even if the stale snapshot looked equal.
        let dir = std::env::temp_dir().join(format!(
            "furina-settings-snapshot-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let covers = std::sync::Arc::new(crate::storage::cover_cache::CoverCache::new(
            &dir.join("covers"),
            1024 * 1024,
        ));
        let state = crate::state::AppState::new(dir.clone(), covers).unwrap();

        let base = AppSettings::default();
        remember_applied_settings(&state, &base);

        // Simulate `set_eq_config` persisting a custom EQ without a full save_settings.
        let mut custom_eq = base.clone();
        custom_eq.eq.enabled = !base.eq.enabled;
        remember_applied_settings(&state, &custom_eq);
        let prev = state.applied_settings.lock().unwrap().clone();
        let reset_diff = diff_settings(prev.as_ref(), &AppSettings::default());
        assert!(
            reset_diff.audio,
            "reset diff must see the custom EQ from the refreshed snapshot"
        );

        // Even if the snapshot somehow matches defaults, reset clears it first.
        remember_applied_settings(&state, &AppSettings::default());
        clear_applied_settings(&state);
        assert!(state.applied_settings.lock().unwrap().is_none());
        let forced = diff_settings(
            state.applied_settings.lock().unwrap().as_ref(),
            &AppSettings::default(),
        );
        assert_eq!(forced, SettingsEffectDiff::all());

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
