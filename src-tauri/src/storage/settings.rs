//! Settings persistence helpers: map `AppSettings` to/from SQLite `settings` rows.
//!
//! Each setting is stored under its own key as JSON (`"deep"`, `0.78`, `true`, `{...}`)
//! so partial rows or older schemas still load with defaults filled in.

use serde_json::Value;

use crate::api::models::{default_sidebar_modules, normalize_hex_accent, AppSettings, HotkeySettings};
use crate::storage::db::Db;

pub const SETTING_KEYS: &[&str] = &[
    "visual_style",
    "theme",
    "salon_member",
    "accent",
    "panel_alpha",
    "time_of_day",
    "weather",
    "auto_dive",
    "motion",
    "freeze_on_blur",
    "sidebar_modules",
    "sidebar_schema",
    "quality",
    "audio_exclusive",
    "audio_device",
    "eq",
    "replaygain_mode",
    "replaygain_preamp_db",
    "replaygain_prevent_clip",
    "playback_speed",
    "keep_speed_on_track_change",
    "continuous_play",
    "lyric_phonetic_mode",
    "download_dir",
    "hotkeys",
    "show_perf_overlay",
    "spectrum_mode",
    "spectrum_algorithm",
    "spectrum_gamma",
    "spectrum_floor",
    "spectrum_tilt",
    "spectrum_bass_boost",
    "spectrum_release_ms",
    "spectrum_gain",
    "spectrum_smooth3tap",
    "fps_cap_30",
    "fade_play_pause_enabled",
    "fade_play_pause_ms",
    "fade_track_switch_enabled",
    "fade_track_switch_ms",
];

/// Schema marker for `sidebar_modules`:
/// - Version 1: 7 modules (pre-M3, no `cloud`, no `history`)
/// - Version 2: 8 modules (M3, adds `cloud`)
/// - Version 3: 9 modules (P1 #7, adds `history`)
///
/// Old unmodified defaults upgrade once; custom user-trimmed subsets and edits
/// saved under the latest schema are always preserved verbatim.
pub const SIDEBAR_SCHEMA_KEY: &str = "sidebar_schema";
pub const SIDEBAR_SCHEMA_VERSION: u32 = 3;

/// The exact 7-module default shipped in M1/M2.
pub const LEGACY_SIDEBAR_MODULES_V1: [&str; 7] = [
    "daily", "search", "following", "liked", "playlists", "offline", "settings",
];

/// The exact 8-module default shipped in M3.
pub const LEGACY_SIDEBAR_MODULES_V2: [&str; 8] = [
    "daily", "search", "following", "liked", "playlists", "offline", "cloud", "settings",
];

fn legacy_sidebar_modules() -> Vec<String> {
    LEGACY_SIDEBAR_MODULES_V1
        .iter()
        .map(|s| s.to_string())
        .collect()
}

fn legacy_sidebar_modules_v2() -> Vec<String> {
    LEGACY_SIDEBAR_MODULES_V2
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// Upgrade an unmodified legacy default sidebar list in place; custom lists stay untouched.
pub fn upgrade_legacy_sidebar(modules: &mut Vec<String>, stored_schema: u32) -> bool {
    if stored_schema < 2 && modules.as_slice() == legacy_sidebar_modules().as_slice() {
        *modules = default_sidebar_modules();
        return true;
    }
    if stored_schema < 3 && modules.as_slice() == legacy_sidebar_modules_v2().as_slice() {
        *modules = default_sidebar_modules();
        return true;
    }
    false
}

/// Serialize settings into `(key, json_value)` pairs ready for `Db::set_settings_bulk`.
pub fn settings_to_kv(settings: &AppSettings) -> Vec<(String, String)> {
    let pairs: Vec<(&str, Value)> = vec![
        ("visual_style", Value::from(settings.visual_style.clone())),
        ("theme", Value::from(settings.theme.clone())),
        ("salon_member", Value::from(settings.salon_member.clone())),
        ("accent", Value::from(settings.accent.clone())),
        ("panel_alpha", Value::from(settings.panel_alpha)),
        ("time_of_day", Value::from(settings.time_of_day.clone())),
        ("weather", Value::from(settings.weather.clone())),
        ("auto_dive", Value::from(settings.auto_dive)),
        ("motion", Value::from(settings.motion.clone())),
        ("freeze_on_blur", Value::from(settings.freeze_on_blur)),
        (
            "sidebar_modules",
            serde_json::to_value(&settings.sidebar_modules).unwrap_or(Value::Null),
        ),
        ("sidebar_schema", Value::from(SIDEBAR_SCHEMA_VERSION)),
        ("quality", Value::from(settings.quality.clone())),
        ("audio_exclusive", Value::from(settings.audio_exclusive)),
        ("audio_device", Value::from(settings.audio_device.clone())),
        ("eq", serde_json::to_value(&settings.eq).unwrap_or(Value::Null)),
        ("replaygain_mode", Value::from(settings.replaygain_mode.clone())),
        ("replaygain_preamp_db", Value::from(settings.replaygain_preamp_db)),
        ("replaygain_prevent_clip", Value::from(settings.replaygain_prevent_clip)),
        ("playback_speed", Value::from(settings.playback_speed)),
        ("keep_speed_on_track_change", Value::from(settings.keep_speed_on_track_change)),
        ("continuous_play", Value::from(settings.continuous_play)),
        ("lyric_phonetic_mode", Value::from(settings.lyric_phonetic_mode.clone())),
        ("download_dir", Value::from(settings.download_dir.clone())),
        (
            "hotkeys",
            serde_json::to_value(&settings.hotkeys).unwrap_or(Value::Null),
        ),
        ("show_perf_overlay", Value::from(settings.show_perf_overlay)),
        ("spectrum_mode", Value::from(settings.spectrum_mode.clone())),
        (
            "spectrum_algorithm",
            Value::from(settings.spectrum_algorithm.clone()),
        ),
        ("spectrum_gamma", Value::from(settings.spectrum_gamma)),
        ("spectrum_floor", Value::from(settings.spectrum_floor)),
        ("spectrum_tilt", Value::from(settings.spectrum_tilt)),
        (
            "spectrum_bass_boost",
            Value::from(settings.spectrum_bass_boost),
        ),
        (
            "spectrum_release_ms",
            Value::from(settings.spectrum_release_ms),
        ),
        ("spectrum_gain", Value::from(settings.spectrum_gain)),
        (
            "spectrum_smooth3tap",
            Value::from(settings.spectrum_smooth3tap),
        ),
        ("fps_cap_30", Value::from(settings.fps_cap_30)),
        (
            "fade_play_pause_enabled",
            Value::from(settings.fade_play_pause_enabled),
        ),
        ("fade_play_pause_ms", Value::from(settings.fade_play_pause_ms)),
        (
            "fade_track_switch_enabled",
            Value::from(settings.fade_track_switch_enabled),
        ),
        (
            "fade_track_switch_ms",
            Value::from(settings.fade_track_switch_ms),
        ),
    ];
    pairs
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// Apply persisted key/value rows onto `base` (defaults already filled).
pub fn apply_settings_kv(base: &mut AppSettings, rows: &[(String, String)]) {
    for (key, raw) in rows {
        let Ok(value) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        match key.as_str() {
            "visual_style" => {
                if let Some(s) = value.as_str() {
                    base.visual_style = s.to_string();
                }
            }
            "theme" => {
                if let Some(s) = value.as_str() {
                    base.theme = s.to_string();
                }
            }
            "salon_member" => {
                if let Some(s) = value.as_str() {
                    base.salon_member = s.to_string();
                }
            }
            "accent" => {
                if let Some(s) = value.as_str() {
                    base.accent = s.to_string();
                }
            }
            "panel_alpha" => {
                if let Some(n) = value.as_f64() {
                    base.panel_alpha = n;
                }
            }
            "time_of_day" => {
                if let Some(s) = value.as_str() {
                    base.time_of_day = s.to_string();
                }
            }
            "weather" => {
                if let Some(s) = value.as_str() {
                    base.weather = s.to_string();
                }
            }
            "auto_dive" => {
                if let Some(b) = value.as_bool() {
                    base.auto_dive = b;
                }
            }
            "motion" => {
                if let Some(s) = value.as_str() {
                    base.motion = s.to_string();
                }
            }
            "freeze_on_blur" => {
                if let Some(b) = value.as_bool() {
                    base.freeze_on_blur = b;
                }
            }
            "sidebar_modules" => {
                if let Ok(list) = serde_json::from_value::<Vec<String>>(value) {
                    base.sidebar_modules = list;
                }
            }
            "quality" => {
                if let Some(s) = value.as_str() {
                    base.quality = s.to_string();
                }
            }
            "audio_exclusive" => {
                if let Some(b) = value.as_bool() {
                    base.audio_exclusive = b;
                }
            }
            "audio_device" => {
                if let Some(s) = value.as_str() {
                    base.audio_device = s.to_string();
                }
            }
            "eq" => {
                if let Ok(eq) = serde_json::from_value::<crate::audio::eq::EqConfig>(value) {
                    base.eq = eq;
                }
            }
            "replaygain_mode" => {
                if let Some(s) = value.as_str() {
                    base.replaygain_mode = s.to_string();
                }
            }
            "replaygain_preamp_db" => {
                if let Some(n) = value.as_f64() {
                    base.replaygain_preamp_db = n;
                }
            }
            "replaygain_prevent_clip" => {
                if let Some(b) = value.as_bool() {
                    base.replaygain_prevent_clip = b;
                }
            }
            "playback_speed" => {
                if let Some(n) = value.as_f64() {
                    base.playback_speed = n;
                }
            }
            "keep_speed_on_track_change" => {
                if let Some(b) = value.as_bool() {
                    base.keep_speed_on_track_change = b;
                }
            }
            "continuous_play" => {
                if let Some(b) = value.as_bool() {
                    base.continuous_play = b;
                }
            }
            "lyric_phonetic_mode" => {
                if let Some(s) = value.as_str() {
                    base.lyric_phonetic_mode = s.to_string();
                }
            }
            "download_dir" => {
                if let Some(s) = value.as_str() {
                    base.download_dir = s.to_string();
                }
            }
            "hotkeys" => {
                if let Ok(h) = serde_json::from_value::<HotkeySettings>(value) {
                    base.hotkeys = h;
                }
            }
            "show_perf_overlay" => {
                if let Some(b) = value.as_bool() {
                    base.show_perf_overlay = b;
                }
            }
            "spectrum_mode" => {
                if let Some(s) = value.as_str() {
                    base.spectrum_mode = s.to_string();
                }
            }
            "spectrum_algorithm" => {
                if let Some(s) = value.as_str() {
                    base.spectrum_algorithm = s.to_string();
                }
            }
            "spectrum_gamma" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_gamma = n;
                }
            }
            "spectrum_floor" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_floor = n;
                }
            }
            "spectrum_tilt" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_tilt = n;
                }
            }
            "spectrum_bass_boost" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_bass_boost = n;
                }
            }
            "spectrum_release_ms" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_release_ms = n;
                }
            }
            "spectrum_gain" => {
                if let Some(n) = value.as_f64() {
                    base.spectrum_gain = n;
                }
            }
            "spectrum_smooth3tap" => {
                if let Some(b) = value.as_bool() {
                    base.spectrum_smooth3tap = b;
                }
            }
            "fps_cap_30" => {
                if let Some(b) = value.as_bool() {
                    base.fps_cap_30 = b;
                }
            }
            "fade_play_pause_enabled" => {
                if let Some(b) = value.as_bool() {
                    base.fade_play_pause_enabled = b;
                }
            }
            "fade_play_pause_ms" => {
                if let Some(n) = value.as_u64() {
                    base.fade_play_pause_ms = crate::audio::fade::clamp_fade_ms(
                        n.min(u32::MAX as u64) as u32,
                    );
                }
            }
            "fade_track_switch_enabled" => {
                if let Some(b) = value.as_bool() {
                    base.fade_track_switch_enabled = b;
                }
            }
            "fade_track_switch_ms" => {
                if let Some(n) = value.as_u64() {
                    base.fade_track_switch_ms = crate::audio::fade::clamp_fade_ms(
                        n.min(u32::MAX as u64) as u32,
                    );
                }
            }
            _ => {}
        }
    }
}

/// Load settings from the SQLite `settings` table, falling back to defaults for missing keys.
pub fn load_settings(db: &Db) -> Result<AppSettings, String> {
    let rows = db.list_settings()?;
    let stored_schema = rows
        .iter()
        .find(|(key, _)| key == SIDEBAR_SCHEMA_KEY)
        .and_then(|(_, raw)| serde_json::from_str::<u32>(raw).ok())
        .unwrap_or(0);
    let mut settings = AppSettings::default();
    apply_settings_kv(&mut settings, &rows);
    if stored_schema < SIDEBAR_SCHEMA_VERSION {
        upgrade_legacy_sidebar(&mut settings.sidebar_modules, stored_schema);
    }
    Ok(settings.sanitize())
}

/// Sanitize then persist every setting key.
pub fn save_settings(db: &Db, settings: AppSettings) -> Result<AppSettings, String> {
    let clean = settings.sanitize();
    let pairs = settings_to_kv(&clean);
    db.set_settings_bulk(&pairs)?;
    Ok(clean)
}

/// Default download directory (`<Music>/FurinaNCM` on Windows, `~/Music/FurinaNCM` elsewhere).
pub fn default_download_dir() -> String {
    let base = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from);
    match base {
        Some(home) => home.join("Music").join("FurinaNCM").to_string_lossy().into_owned(),
        None => "FurinaNCM-Downloads".to_string(),
    }
}

/// Resolve the effective download directory: explicit setting, else platform default.
pub fn resolve_download_dir(settings: &AppSettings) -> std::path::PathBuf {
    if settings.download_dir.trim().is_empty() {
        std::path::PathBuf::from(default_download_dir())
    } else {
        std::path::PathBuf::from(settings.download_dir.trim())
    }
}

/// Convenience: accent color fallback for normalization tests / callers.
pub fn normalized_accent_or_empty(raw: &str) -> String {
    normalize_hex_accent(raw).unwrap_or_default()
}

/// Canonical default sidebar module list re-exported for tests/commands.
pub fn canonical_sidebar_modules() -> Vec<String> {
    default_sidebar_modules()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_sane() {
        let s = AppSettings::default();
        assert_eq!(s.visual_style, "flat");
        assert_eq!(s.theme, "shallows");
        assert_eq!(s.salon_member, "usher");
        assert_eq!(s.motion, "ripple");
        assert_eq!(s.quality, "jymaster");
        assert!(s.auto_dive);
        assert!(s.freeze_on_blur);
        assert!(!s.show_perf_overlay);
        assert!(!s.audio_exclusive);
        assert_eq!(s.audio_device, "auto");
        assert_eq!(s.replaygain_mode, "no");
        assert!((s.replaygain_preamp_db - 0.0).abs() < 1e-9);
        assert!(s.replaygain_prevent_clip);
        assert!((s.playback_speed - 1.0).abs() < 1e-9);
        assert!(!s.keep_speed_on_track_change);
        assert!(!s.continuous_play);
        assert_eq!(s.sidebar_modules, canonical_sidebar_modules());
        assert_eq!(s.hotkeys.toggle_play, "Ctrl+Alt+Space");
        assert!(s.hotkeys.enabled);
        assert_eq!(s.spectrum_mode, "both");
        assert_eq!(s.spectrum_algorithm, "power");
        assert!((s.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((s.spectrum_floor - 0.08).abs() < 1e-9);
        assert!((s.spectrum_tilt - 0.0).abs() < 1e-9);
        assert!((s.spectrum_bass_boost - 7.0).abs() < 1e-9);
        assert!((s.spectrum_release_ms - 75.0).abs() < 1e-9);
        assert!((s.spectrum_gain - 1.25).abs() < 1e-9);
        assert!(!s.spectrum_smooth3tap);
        assert!(!s.fps_cap_30);
    }

    #[test]
    fn kv_roundtrip_preserves_all_m2_fields() {
        let s = AppSettings {
            visual_style: "ocean".into(),
            theme: "deep".into(),
            salon_member: "singer".into(),
            accent: "#3fa9f5".into(),
            panel_alpha: 0.64,
            time_of_day: "sunset".into(),
            weather: "starry".into(),
            auto_dive: false,
            motion: "vivid".into(),
            freeze_on_blur: false,
            sidebar_modules: vec!["daily".into(), "settings".into(), "search".into()],
            quality: "lossless".into(),
            audio_exclusive: true,
            audio_device: "wasapi/{dac-1}".into(),
            eq: crate::audio::eq::EqConfig {
                enabled: true,
                preset_id: "vocal".into(),
                preset_name: "人声清晰".into(),
                preamp_db: -1.5,
                auto_preamp: true,
                bands: crate::audio::eq::default_ten_bands(),
            },
            replaygain_mode: "album".into(),
            replaygain_preamp_db: 2.5,
            replaygain_prevent_clip: false,
            playback_speed: 1.25,
            keep_speed_on_track_change: true,
            continuous_play: true,
            lyric_phonetic_mode: "ruby".into(),
            download_dir: "D:/Music/Furina".into(),
            hotkeys: HotkeySettings {
                enabled: false,
                like: "Ctrl+Shift+H".into(),
                ..HotkeySettings::default()
            },
            show_perf_overlay: true,
            spectrum_mode: "cover".into(),
            spectrum_algorithm: "punch".into(),
            spectrum_gamma: 2.4,
            spectrum_floor: 0.12,
            spectrum_tilt: 1.5,
            spectrum_bass_boost: 9.5,
            spectrum_release_ms: 110.0,
            spectrum_gain: 1.6,
            spectrum_smooth3tap: true,
            fps_cap_30: true,
            fade_play_pause_enabled: false,
            fade_play_pause_ms: 120,
            fade_track_switch_enabled: true,
            fade_track_switch_ms: 650,
        };

        let db = Db::open_in_memory().unwrap();
        let saved = save_settings(&db, s.clone()).unwrap();
        assert_eq!(saved.theme, "deep");
        assert_eq!(saved.accent, "#3FA9F5");
        // sidebar order is canonicalized
        assert_eq!(saved.sidebar_modules, vec!["daily", "search", "settings"]);

        let loaded = load_settings(&db).unwrap();
        assert_eq!(loaded.visual_style, "ocean");
        assert_eq!(loaded.theme, "deep");
        assert_eq!(loaded.salon_member, "singer");
        assert_eq!(loaded.accent, "#3FA9F5");
        assert!((loaded.panel_alpha - 0.64).abs() < 1e-9);
        assert_eq!(loaded.time_of_day, "sunset");
        assert_eq!(loaded.weather, "starry");
        assert!(!loaded.auto_dive);
        assert_eq!(loaded.motion, "vivid");
        assert!(!loaded.freeze_on_blur);
        assert_eq!(loaded.sidebar_modules, vec!["daily", "search", "settings"]);
        assert_eq!(loaded.quality, "lossless");
        assert!(loaded.audio_exclusive);
        assert_eq!(loaded.audio_device, "wasapi/{dac-1}");
        assert!(loaded.eq.enabled);
        assert_eq!(loaded.eq.preset_id, "vocal");
        assert!((loaded.eq.preamp_db - (-1.5)).abs() < 1e-6);
        assert_eq!(loaded.replaygain_mode, "album");
        assert!((loaded.replaygain_preamp_db - 2.5).abs() < 1e-6);
        assert!(!loaded.replaygain_prevent_clip);
        assert!((loaded.playback_speed - 1.25).abs() < 1e-6);
        assert!(loaded.keep_speed_on_track_change);
        assert!(loaded.continuous_play);
        assert_eq!(loaded.lyric_phonetic_mode, "ruby");
        assert_eq!(loaded.download_dir, "D:/Music/Furina");
        assert!(!loaded.hotkeys.enabled);
        assert_eq!(loaded.hotkeys.like, "Ctrl+Shift+H");
        assert_eq!(loaded.hotkeys.toggle_play, "Ctrl+Alt+Space");
        assert!(loaded.show_perf_overlay);
        assert_eq!(loaded.spectrum_mode, "cover");
        assert_eq!(loaded.spectrum_algorithm, "punch");
        assert!((loaded.spectrum_gamma - 2.4).abs() < 1e-9);
        assert!((loaded.spectrum_floor - 0.12).abs() < 1e-9);
        assert!((loaded.spectrum_tilt - 1.5).abs() < 1e-9);
        assert!((loaded.spectrum_bass_boost - 9.5).abs() < 1e-9);
        assert!((loaded.spectrum_release_ms - 110.0).abs() < 1e-9);
        assert!((loaded.spectrum_gain - 1.6).abs() < 1e-9);
        assert!(loaded.spectrum_smooth3tap);
        assert!(loaded.fps_cap_30);
        assert!(!loaded.fade_play_pause_enabled);
        assert_eq!(loaded.fade_play_pause_ms, 120);
        assert!(loaded.fade_track_switch_enabled);
        assert_eq!(loaded.fade_track_switch_ms, 650);
    }

    #[test]
    fn missing_keys_fall_back_to_defaults() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting("theme", "\"deep\"").unwrap();
        db.set_setting("panel_alpha", "0.7").unwrap();
        let mut loaded = load_settings(&db).unwrap();
        assert_eq!(loaded.theme, "deep");
        assert!((loaded.panel_alpha - 0.7).abs() < 1e-9);
        assert_eq!(loaded.motion, "ripple");
        assert_eq!(loaded.quality, "jymaster");
        // Legacy config with no peak-mapping rows still loads the owner-approved defaults.
        assert_eq!(loaded.spectrum_algorithm, "power");
        assert!((loaded.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((loaded.spectrum_floor - 0.08).abs() < 1e-9);
        assert!((loaded.spectrum_tilt - 0.0).abs() < 1e-9);
        assert!((loaded.spectrum_bass_boost - 7.0).abs() < 1e-9);
        assert!((loaded.spectrum_release_ms - 75.0).abs() < 1e-9);
        assert!((loaded.spectrum_gain - 1.25).abs() < 1e-9);
        assert!(!loaded.spectrum_smooth3tap);
        assert!(!loaded.fps_cap_30);
        // Corrupted rows are ignored rather than fatal.
        let mut s = AppSettings::default();
        apply_settings_kv(
            &mut s,
            &[("panel_alpha".into(), "not-json".into()), ("unknown".into(), "1".into())],
        );
        loaded = s;
        assert_eq!(loaded.theme, "shallows");
    }

    #[test]
    fn legacy_spectrum_mode_config_fills_missing_peak_fields_with_defaults() {
        let db = Db::open_in_memory().unwrap();
        // Old install persisted only spectrum_mode + unrelated theme rows.
        db.set_setting("spectrum_mode", "\"bar\"").unwrap();
        db.set_setting("theme", "\"deep\"").unwrap();
        let loaded = load_settings(&db).unwrap();
        assert_eq!(loaded.spectrum_mode, "bar");
        assert_eq!(loaded.spectrum_algorithm, "power");
        assert!((loaded.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((loaded.spectrum_floor - 0.08).abs() < 1e-9);
        assert!((loaded.spectrum_tilt - 0.0).abs() < 1e-9);
        assert!((loaded.spectrum_bass_boost - 7.0).abs() < 1e-9);
        assert!((loaded.spectrum_release_ms - 75.0).abs() < 1e-9);
        assert!((loaded.spectrum_gain - 1.25).abs() < 1e-9);
        assert!(!loaded.spectrum_smooth3tap);
        // Missing/wrong-typed partial rows do not clobber defaults.
        db.set_setting("spectrum_gamma", "\"dirty\"").unwrap();
        db.set_setting("spectrum_release_ms", "9999").unwrap();
        let clamped = load_settings(&db).unwrap();
        assert!((clamped.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((clamped.spectrum_release_ms - 220.0).abs() < 1e-9);
    }

    #[test]
    fn legacy_settings_json_missing_peak_fields_uses_owner_defaults() {
        let legacy: AppSettings = serde_json::from_str(
            r#"{"theme":"deep","spectrum_mode":"cover","spectrum_algorithm":"linear"}"#,
        )
        .unwrap();
        assert_eq!(legacy.theme, "deep");
        assert_eq!(legacy.spectrum_mode, "cover");
        assert_eq!(legacy.spectrum_algorithm, "linear");
        assert!((legacy.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((legacy.spectrum_floor - 0.08).abs() < 1e-9);
        assert!((legacy.spectrum_tilt - 0.0).abs() < 1e-9);
        assert!((legacy.spectrum_bass_boost - 7.0).abs() < 1e-9);
        assert!((legacy.spectrum_release_ms - 75.0).abs() < 1e-9);
        assert!((legacy.spectrum_gain - 1.25).abs() < 1e-9);
        assert!(!legacy.spectrum_smooth3tap);
        assert!(!legacy.fps_cap_30);
    }

    #[test]
    fn fps_cap_30_defaults_false_roundtrips_and_legacy_missing_key_is_false() {
        assert!(!AppSettings::default().fps_cap_30);
        assert!(SETTING_KEYS.contains(&"fps_cap_30"));

        // Legacy DB rows without fps_cap_30 fall back safely to false.
        let db = Db::open_in_memory().unwrap();
        db.set_setting("theme", "\"deep\"").unwrap();
        db.set_setting("freeze_on_blur", "false").unwrap();
        let legacy = load_settings(&db).unwrap();
        assert_eq!(legacy.theme, "deep");
        assert!(!legacy.freeze_on_blur);
        assert!(!legacy.fps_cap_30);

        // true is written as its own key and round-trips through SQLite.
        let enabled = AppSettings {
            fps_cap_30: true,
            ..AppSettings::default()
        };
        let kv = settings_to_kv(&enabled);
        assert!(kv.iter().any(|(k, v)| k == "fps_cap_30" && v == "true"));
        let saved = save_settings(&db, enabled).unwrap();
        assert!(saved.fps_cap_30);
        assert!(load_settings(&db).unwrap().fps_cap_30);

        // Saving false persists the toggle back off and loads false.
        let saved_off = save_settings(&db, AppSettings::default()).unwrap();
        assert!(!saved_off.fps_cap_30);
        assert!(!load_settings(&db).unwrap().fps_cap_30);

        // Wrong-typed/malformed row is ignored, keeping the field unchanged.
        let mut s = AppSettings::default();
        apply_settings_kv(&mut s, &[("fps_cap_30".into(), "\"yes\"".into())]);
        assert!(!s.fps_cap_30);

        // Legacy settings JSON missing the new field defaults to false; explicit true parses.
        let missing_json: AppSettings =
            serde_json::from_str(r#"{"theme":"deep"}"#).unwrap();
        assert!(!missing_json.fps_cap_30);
        let explicit_true: AppSettings =
            serde_json::from_str(r#"{"theme":"deep","fps_cap_30":true}"#).unwrap();
        assert!(explicit_true.fps_cap_30);
    }

    #[test]
    fn sanitize_rejects_bad_values() {
        let s = AppSettings {
            visual_style: "cyberpunk".into(),
            theme: "neon".into(),
            salon_member: "paimon".into(),
            accent: "not-a-color".into(),
            panel_alpha: 5.0,
            time_of_day: "midnight".into(),
            weather: "lava".into(),
            motion: "chaos".into(),
            quality: "ultra".into(),
            audio_device: "   ".into(),
            sidebar_modules: vec!["daily".into(), "bogus".into(), "daily".into()],
            hotkeys: HotkeySettings {
                like: "  Ctrl+Shift+L  ".into(),
                ..HotkeySettings::default()
            },
            ..AppSettings::default()
        };
        let clean = s.sanitize();
        assert_eq!(clean.visual_style, "flat");
        assert_eq!(clean.theme, "shallows");
        assert_eq!(clean.salon_member, "usher");
        assert_eq!(clean.accent, "");
        assert_eq!(clean.panel_alpha, 1.0);
        assert_eq!(clean.time_of_day, "auto");
        assert_eq!(clean.weather, "clear");
        assert_eq!(clean.motion, "ripple");
        assert_eq!(clean.quality, "jymaster");
        assert_eq!(clean.audio_device, "auto");
        assert_eq!(clean.sidebar_modules, vec!["daily"]);
        assert_eq!(clean.hotkeys.like, "Ctrl+Shift+L");
        assert_eq!(clean.spectrum_algorithm, "power");

        let dirty_spectrum = AppSettings {
            spectrum_algorithm: "bogus".into(),
            spectrum_gamma: 99.0,
            spectrum_floor: -1.0,
            spectrum_tilt: -99.0,
            spectrum_bass_boost: 99.0,
            spectrum_release_ms: 0.0,
            spectrum_gain: 99.0,
            spectrum_smooth3tap: true,
            ..AppSettings::default()
        }
        .sanitize();
        assert_eq!(dirty_spectrum.spectrum_algorithm, "power");
        assert!((dirty_spectrum.spectrum_gamma - 3.2).abs() < 1e-9);
        assert!((dirty_spectrum.spectrum_floor - 0.0).abs() < 1e-9);
        assert!((dirty_spectrum.spectrum_tilt - (-3.0)).abs() < 1e-9);
        assert!((dirty_spectrum.spectrum_bass_boost - 14.0).abs() < 1e-9);
        assert!((dirty_spectrum.spectrum_release_ms - 30.0).abs() < 1e-9);
        assert!((dirty_spectrum.spectrum_gain - 2.4).abs() < 1e-9);
        assert!(dirty_spectrum.spectrum_smooth3tap);

        let nan_spectrum = AppSettings {
            spectrum_gamma: f64::NAN,
            spectrum_floor: f64::INFINITY,
            spectrum_tilt: f64::NEG_INFINITY,
            spectrum_bass_boost: f64::NAN,
            spectrum_release_ms: f64::NAN,
            spectrum_gain: f64::INFINITY,
            ..AppSettings::default()
        }
        .sanitize();
        assert!((nan_spectrum.spectrum_gamma - 1.85).abs() < 1e-9);
        assert!((nan_spectrum.spectrum_floor - 0.08).abs() < 1e-9);
        assert!((nan_spectrum.spectrum_tilt - 0.0).abs() < 1e-9);
        assert!((nan_spectrum.spectrum_bass_boost - 7.0).abs() < 1e-9);
        assert!((nan_spectrum.spectrum_release_ms - 75.0).abs() < 1e-9);
        assert!((nan_spectrum.spectrum_gain - 1.25).abs() < 1e-9);

        let low = AppSettings {
            panel_alpha: 0.1,
            ..AppSettings::default()
        };
        assert_eq!(low.sanitize().panel_alpha, 0.55);

        let nan = AppSettings {
            panel_alpha: f64::NAN,
            ..AppSettings::default()
        };
        assert!((nan.sanitize().panel_alpha - 0.78).abs() < 1e-9);

        let empty_sidebar = AppSettings {
            sidebar_modules: vec![],
            ..AppSettings::default()
        };
        assert_eq!(empty_sidebar.sanitize().sidebar_modules, canonical_sidebar_modules());

        assert_eq!(normalized_accent_or_empty(" 3fa9f5 "), "#3FA9F5");
        assert_eq!(normalized_accent_or_empty("#zzzzzz"), "");
        assert_eq!(normalized_accent_or_empty(""), "");
    }

    #[test]
    fn download_dir_resolution() {
        let mut s = AppSettings::default();
        assert!(resolve_download_dir(&s).ends_with("FurinaNCM"));
        s.download_dir = "  D:/Music/Furina  ".into();
        assert_eq!(resolve_download_dir(&s), std::path::PathBuf::from("D:/Music/Furina"));
    }

    #[test]
    fn default_sidebar_includes_history_and_cloud_in_canonical_order() {
        let modules = default_sidebar_modules();
        assert_eq!(modules.len(), 9);
        assert!(modules.contains(&"history".to_string()));
        assert!(modules.contains(&"cloud".to_string()));
        let cloud_idx = modules.iter().position(|m| m == "cloud").unwrap();
        let settings_idx = modules.iter().position(|m| m == "settings").unwrap();
        assert_eq!(cloud_idx + 1, settings_idx, "cloud sits right before settings");
        assert_eq!(modules[cloud_idx - 1], "offline");
        assert_eq!(AppSettings::default().sidebar_modules, modules);
        assert!(SETTING_KEYS.contains(&SIDEBAR_SCHEMA_KEY));
    }

    #[test]
    fn legacy_default_config_upgrades_to_v3_once_and_stays_trimmable() {
        let db = Db::open_in_memory().unwrap();
        let legacy_json = serde_json::to_string(&legacy_sidebar_modules()).unwrap();
        db.set_setting("sidebar_modules", &legacy_json).unwrap();
        db.set_setting("theme", "\"deep\"").unwrap();

        // No schema marker + legacy 7-module default → upgraded to v3 (cloud + history).
        let loaded = load_settings(&db).unwrap();
        assert_eq!(loaded.theme, "deep");
        assert_eq!(loaded.sidebar_modules, canonical_sidebar_modules());
        assert!(loaded.sidebar_modules.contains(&"cloud".to_string()));
        assert!(loaded.sidebar_modules.contains(&"history".to_string()));

        // Schema v2 8-module default → upgraded once to include history.
        let db_v2 = Db::open_in_memory().unwrap();
        let v2_json = serde_json::to_string(&legacy_sidebar_modules_v2()).unwrap();
        db_v2.set_setting("sidebar_modules", &v2_json).unwrap();
        db_v2.set_setting(SIDEBAR_SCHEMA_KEY, "2").unwrap();
        let loaded_v2 = load_settings(&db_v2).unwrap();
        assert_eq!(loaded_v2.sidebar_modules, canonical_sidebar_modules());

        // User trims cloud & history away and saves: schema v3 is written, removals stick.
        let mut trimmed = loaded.clone();
        trimmed
            .sidebar_modules
            .retain(|m| m != "cloud" && m != "history");
        let saved = save_settings(&db, trimmed).unwrap();
        assert_eq!(saved.sidebar_modules.len(), 7);
        assert!(!saved.sidebar_modules.contains(&"cloud".to_string()));
        assert!(!saved.sidebar_modules.contains(&"history".to_string()));
        let reloaded = load_settings(&db).unwrap();
        assert_eq!(reloaded.sidebar_modules, saved.sidebar_modules);
        assert!(!reloaded.sidebar_modules.contains(&"history".to_string()));

        // Sanitize still accepts history & cloud and keeps canonical order.
        let custom = AppSettings {
            sidebar_modules: vec![
                "cloud".into(),
                "history".into(),
                "daily".into(),
                "settings".into(),
                "bogus".into(),
            ],
            ..AppSettings::default()
        };
        assert_eq!(
            custom.sanitize().sidebar_modules,
            vec!["daily", "history", "cloud", "settings"]
        );
    }

    #[test]
    fn legacy_custom_subset_is_not_forced_to_include_cloud() {
        let db = Db::open_in_memory().unwrap();
        let subset = vec!["daily".to_string(), "playlists".to_string()];
        db.set_setting("sidebar_modules", &serde_json::to_string(&subset).unwrap())
            .unwrap();
        let loaded = load_settings(&db).unwrap();
        assert_eq!(loaded.sidebar_modules, subset);
    }
}
