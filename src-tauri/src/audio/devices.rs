//! WASAPI audio output device enumeration, label cleanup, preference normalization,
//! and graceful fallback resolution on top of `libmpv`'s `audio-device-list` JSON.

use serde::{Deserialize, Serialize};

pub const AUTO_AUDIO_DEVICE: &str = "auto";
pub const AUTO_AUDIO_DEVICE_LABEL: &str = "系统默认音频设备（自动）";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    /// Raw libmpv device identifier (`"auto"` or e.g. `"wasapi/{guid}"`).
    pub id: String,
    /// Human-friendly cleaned display label.
    pub label: String,
    /// Audio backend driver (`"auto"`, `"wasapi"`, etc.).
    pub driver: String,
    pub is_auto: bool,
    pub is_active: bool,
    pub is_preferred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDeviceListSnapshot {
    pub mpv_loaded: bool,
    /// User-selected preferred device persisted in SQLite (`"auto"` or device ID).
    pub preferred_device: String,
    /// Effective device currently applied to `libmpv`.
    pub active_device: String,
    pub active_device_label: String,
    pub audio_exclusive: bool,
    /// Non-empty when the preferred device was unavailable or exclusive mode fell back.
    pub fallback_notice: Option<String>,
    pub devices: Vec<AudioDeviceInfo>,
}

#[derive(Debug, Deserialize)]
struct MpvDeviceItem {
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
}

/// Normalize untrusted or persisted `audio_device` values.
/// Empty, whitespace-only, `"auto"` (any case), control-char, or oversized values become `"auto"`.
pub fn normalize_audio_device_id(raw: &str) -> String {
    if raw.chars().any(|c| c.is_control()) {
        return AUTO_AUDIO_DEVICE.to_string();
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case(AUTO_AUDIO_DEVICE)
        || trimmed.len() > 256
    {
        AUTO_AUDIO_DEVICE.to_string()
    } else {
        trimmed.to_string()
    }
}

fn extract_driver(id: &str) -> String {
    if id.eq_ignore_ascii_case(AUTO_AUDIO_DEVICE) {
        return AUTO_AUDIO_DEVICE.to_string();
    }
    if let Some((prefix, _)) = id.split_once('/') {
        let drv = prefix.trim().to_ascii_lowercase();
        if !drv.is_empty() {
            return drv;
        }
    }
    id.trim().to_ascii_lowercase()
}

/// Strip noisy driver prefixes and normalize libmpv's default autoselect label.
pub fn clean_device_label(id: &str, raw_description: &str) -> String {
    if id.eq_ignore_ascii_case(AUTO_AUDIO_DEVICE) {
        return AUTO_AUDIO_DEVICE_LABEL.to_string();
    }
    let mut desc = raw_description.trim();
    for prefix in ["WASAPI: ", "wasapi: ", "WASAPI - ", "wasapi - "] {
        if let Some(rest) = desc.strip_prefix(prefix) {
            desc = rest.trim();
        }
    }
    if desc.is_empty() || desc.eq_ignore_ascii_case("Autoselect device") {
        if id.eq_ignore_ascii_case("wasapi") {
            "WASAPI 默认设备".to_string()
        } else {
            id.to_string()
        }
    } else {
        desc.to_string()
    }
}

/// Parse `libmpv`'s `audio-device-list` JSON into a deduplicated, WASAPI-prioritized list
/// with a guaranteed `"auto"` entry first.
pub fn parse_mpv_device_list(
    json: Option<&str>,
    active_device: &str,
    preferred_device: &str,
) -> Vec<AudioDeviceInfo> {
    let active_norm = normalize_audio_device_id(active_device);
    let preferred_norm = normalize_audio_device_id(preferred_device);

    let raw_items: Vec<MpvDeviceItem> = json
        .and_then(|raw| serde_json::from_str::<Vec<MpvDeviceItem>>(raw).ok())
        .unwrap_or_default();

    let has_wasapi_endpoints = raw_items.iter().any(|item| {
        let name = item.name.trim();
        name.to_ascii_lowercase().starts_with("wasapi/")
    });

    let mut seen_ids: Vec<String> = vec![AUTO_AUDIO_DEVICE.to_string()];
    let mut devices = vec![AudioDeviceInfo {
        id: AUTO_AUDIO_DEVICE.to_string(),
        label: AUTO_AUDIO_DEVICE_LABEL.to_string(),
        driver: AUTO_AUDIO_DEVICE.to_string(),
        is_auto: true,
        is_active: active_norm == AUTO_AUDIO_DEVICE,
        is_preferred: preferred_norm == AUTO_AUDIO_DEVICE,
    }];

    for item in raw_items {
        let id = item.name.trim();
        if id.is_empty() || id.eq_ignore_ascii_case(AUTO_AUDIO_DEVICE) {
            continue;
        }
        let driver = extract_driver(id);
        if driver == "null" {
            continue;
        }
        // On Windows, libmpv may list duplicate openal/sdl entries alongside WASAPI endpoints.
        // Keep WASAPI endpoints whenever available (unless the user already pinned a non-wasapi ID).
        if has_wasapi_endpoints
            && driver != "wasapi"
            && id != active_norm
            && id != preferred_norm
        {
            continue;
        }
        // Skip bare `"wasapi"` alias when concrete `"wasapi/{guid}"` endpoints exist
        // because `"auto"` already maps to Windows' default WASAPI endpoint.
        if has_wasapi_endpoints
            && id.eq_ignore_ascii_case("wasapi")
            && id != active_norm
            && id != preferred_norm
        {
            continue;
        }
        if seen_ids.iter().any(|existing| existing.eq_ignore_ascii_case(id)) {
            continue;
        }
        seen_ids.push(id.to_string());
        let label = clean_device_label(id, &item.description);
        devices.push(AudioDeviceInfo {
            id: id.to_string(),
            label,
            driver,
            is_auto: false,
            is_active: id == active_norm,
            is_preferred: id == preferred_norm,
        });
    }

    devices
}

/// Resolve a friendly display label for `device_id` from a parsed device list.
pub fn resolve_device_display_label(device_id: &str, devices: &[AudioDeviceInfo]) -> String {
    let norm = normalize_audio_device_id(device_id);
    if norm == AUTO_AUDIO_DEVICE {
        return AUTO_AUDIO_DEVICE_LABEL.to_string();
    }
    if let Some(found) = devices.iter().find(|d| d.id == norm) {
        return found.label.clone();
    }
    norm
}

/// Check whether `device_id` is currently available in the enumerated `devices`.
pub fn device_is_present(device_id: &str, devices: &[AudioDeviceInfo]) -> bool {
    let norm = normalize_audio_device_id(device_id);
    if norm == AUTO_AUDIO_DEVICE {
        return true;
    }
    devices.iter().any(|d| d.id == norm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rejects_empty_auto_and_control_chars() {
        assert_eq!(normalize_audio_device_id(""), "auto");
        assert_eq!(normalize_audio_device_id("   "), "auto");
        assert_eq!(normalize_audio_device_id("AUTO"), "auto");
        assert_eq!(normalize_audio_device_id("wasapi/{abc}\n"), "auto");
        assert_eq!(
            normalize_audio_device_id("  wasapi/{dac-01}  "),
            "wasapi/{dac-01}"
        );
    }

    #[test]
    fn parse_filters_to_wasapi_deduplicates_and_cleans_labels() {
        let json = r#"[
            {"name":"auto","description":"Autoselect device"},
            {"name":"wasapi","description":"Default (wasapi)"},
            {"name":"wasapi/{dac-1}","description":"WASAPI: FiiO KA13 USB DAC"},
            {"name":"wasapi/{dac-1}","description":"Duplicate entry"},
            {"name":"wasapi/{hp-1}","description":"耳机 (XISEM-H1 Pro)"},
            {"name":"openal/OpenAL Soft on FiiO KA13","description":"FiiO KA13"},
            {"name":"sdl/default","description":"SDL Default"}
        ]"#;
        let list = parse_mpv_device_list(Some(json), "wasapi/{dac-1}", "wasapi/{dac-1}");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, "auto");
        assert_eq!(list[0].label, AUTO_AUDIO_DEVICE_LABEL);
        assert!(list[0].is_auto);
        assert!(!list[0].is_active);

        assert_eq!(list[1].id, "wasapi/{dac-1}");
        assert_eq!(list[1].label, "FiiO KA13 USB DAC");
        assert_eq!(list[1].driver, "wasapi");
        assert!(list[1].is_active);
        assert!(list[1].is_preferred);

        assert_eq!(list[2].id, "wasapi/{hp-1}");
        assert_eq!(list[2].label, "耳机 (XISEM-H1 Pro)");
        assert!(!list[2].is_active);
    }

    #[test]
    fn parse_handles_missing_json_and_presence_check() {
        let list = parse_mpv_device_list(None, "auto", "wasapi/{unplugged}");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "auto");
        assert!(list[0].is_active);
        assert!(!list[0].is_preferred);
        assert!(device_is_present("auto", &list));
        assert!(!device_is_present("wasapi/{unplugged}", &list));
        assert_eq!(resolve_device_display_label("auto", &list), AUTO_AUDIO_DEVICE_LABEL);
    }
}
