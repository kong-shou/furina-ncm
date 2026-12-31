//! On-demand audio troubleshooting wizard & sanitized diagnostics export.
//!
//! Strictly read-on-demand (zero background polling) and privacy-safe:
//! - Never reads cookies, `MUSIC_U`, `__csrf`, or session payloads.
//! - Redacts any credential-like key/value patterns and local OS usernames
//!   before returning the exportable diagnostic summary text.

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::api::models::AppSettings;
use crate::audio::devices::{device_is_present, AudioDeviceListSnapshot, AUTO_AUDIO_DEVICE};
use crate::audio::eq::{active_band_count_ref, effective_preamp_db};
use crate::audio::signal_path::{format_sample_rate, AudioSignalPath};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticStatus {
    Ok,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticAction {
    UnmuteAndRestoreVolume,
    DisableExclusive,
    ResetDeviceToAuto,
    ReloadAudioOutput,
    BypassEq,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticCheckItem {
    pub id: String,
    pub title: String,
    pub status: DiagnosticStatus,
    pub summary: String,
    pub detail: String,
    pub action: Option<DiagnosticAction>,
    pub action_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDiagnosticsReport {
    pub generated_at: String,
    pub app_version: String,
    pub os_info: String,
    pub overall_status: DiagnosticStatus,
    pub headline: String,
    pub mpv_loaded: bool,
    pub mpv_dll_path: Option<String>,
    pub checks: Vec<DiagnosticCheckItem>,
    pub summary_text: String,
}

pub struct DiagnosticsInput<'a> {
    pub app_version: &'a str,
    pub os_info: &'a str,
    pub mpv_dll_path: Option<String>,
    pub logged_in: bool,
    pub settings: &'a AppSettings,
    pub signal: &'a AudioSignalPath,
    pub devices: &'a AudioDeviceListSnapshot,
    pub requested_exclusive: bool,
    pub exclusive_fallback: bool,
}

/// Scrub credential-like tokens and local Windows profile usernames from diagnostic strings.
pub fn redact_sensitive_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for (idx, line) in raw.lines().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&redact_line(line));
    }
    out
}

fn redact_line(line: &str) -> String {
    let mut s = redact_user_paths(line);
    // 1) Redact specific token values first (e.g. `Bearer <tok>`, `MUSIC_U=<tok>`)
    const TOKEN_KEYS: &[&str] = &[
        "music_u",
        "__csrf",
        "bearer",
        "session_token",
        "encseckey",
        "password",
        "secret",
    ];
    for key in TOKEN_KEYS {
        s = redact_key_occurrences(&s, key, false);
    }
    // 2) Redact full header values for Cookie / Set-Cookie / Authorization
    const HEADER_KEYS: &[&str] = &["set-cookie", "cookie", "authorization"];
    for key in HEADER_KEYS {
        s = redact_key_occurrences(&s, key, true);
    }
    s
}

fn redact_user_paths(input: &str) -> String {
    let mut result = input.to_string();
    for marker in ["\\Users\\", "/Users/", "\\users\\", "/users/"] {
        let mut search_from = 0usize;
        while let Some(rel) = result[search_from..].find(marker) {
            let start = search_from + rel + marker.len();
            let rest = &result[start..];
            let sep_len = rest
                .find(['\\', '/', ' ', '"', '\'', ';', ','])
                .unwrap_or(rest.len());
            if sep_len > 0 && &rest[..sep_len] != "<user>" {
                result.replace_range(start..start + sep_len, "<user>");
                search_from = start + "<user>".len();
            } else {
                search_from = start;
            }
            if search_from >= result.len() {
                break;
            }
        }
    }
    result
}

fn redact_key_occurrences(input: &str, key_lower: &str, to_eol: bool) -> String {
    let mut current = input.to_string();
    let mut cursor = 0usize;
    while cursor < current.len() {
        let lower = current.to_ascii_lowercase();
        let Some(rel) = lower[cursor..].find(key_lower) else {
            break;
        };
        let key_start = cursor + rel;
        let after_key = key_start + key_lower.len();
        let tail = &current[after_key..];
        let trimmed = tail.trim_start();
        let sep_offset = tail.len() - trimmed.len();
        if let Some(first_ch) = trimmed.chars().next() {
            let sep_ok = if to_eol {
                matches!(first_ch, ':' | '=')
            } else {
                matches!(first_ch, '=' | ':' | ' ')
            };
            if sep_ok {
                let val_start = after_key + sep_offset + first_ch.len_utf8();
                let val_tail = &current[val_start..];
                let lead_ws = val_tail.len() - val_tail.trim_start().len();
                let v_begin = val_start + lead_ws;
                let v_rest = &current[v_begin..];
                let v_len = if to_eol {
                    v_rest.find(['\r', '\n']).unwrap_or(v_rest.len())
                } else {
                    v_rest
                        .find([';', '&', '\r', '\n', '"', '\'', ' '])
                        .unwrap_or(v_rest.len())
                };
                if v_len > 0 && &v_rest[..v_len] != "<REDACTED>" {
                    current.replace_range(v_begin..v_begin + v_len, "<REDACTED>");
                    cursor = v_begin + "<REDACTED>".len();
                    continue;
                }
            }
        }
        cursor = after_key;
    }
    current
}

/// Pure builder assembling structured troubleshooting checks and a redacted summary report.
pub fn build_audio_diagnostics(input: DiagnosticsInput<'_>) -> AudioDiagnosticsReport {
    let raw = &input.signal.raw;
    let mut checks: Vec<DiagnosticCheckItem> = Vec::with_capacity(6);

    // 1) libmpv-2.dll & backend health
    let dll_redacted = input.mpv_dll_path.as_deref().map(redact_sensitive_text);
    if !raw.mpv_loaded {
        checks.push(DiagnosticCheckItem {
            id: "mpv_engine".to_string(),
            title: "libmpv 音频内核".to_string(),
            status: DiagnosticStatus::Error,
            summary: "未加载 libmpv-2.dll，已回退 WebAudio 兜底".to_string(),
            detail: "请确认安装目录或 libs/ 下存在 64 位 libmpv-2.dll；缺失时无法使用 WASAPI 独占、参数 EQ 与 ReplayGain。".to_string(),
            action: None,
            action_label: None,
        });
    } else {
        let ao_empty = raw
            .current_ao
            .as_deref()
            .map(|s| s.trim().is_empty() || s.eq_ignore_ascii_case("null"))
            .unwrap_or(false);
        if raw.playing && ao_empty && raw.out_sample_rate.unwrap_or(0) == 0 {
            checks.push(DiagnosticCheckItem {
                id: "mpv_engine".to_string(),
                title: "libmpv 音频内核".to_string(),
                status: DiagnosticStatus::Error,
                summary: "播放中但音频后端未成功打开（current-ao 为空）".to_string(),
                detail: "libmpv 已加载，但未能打开 Windows 音频输出驱动，可能是设备被占用或已失效。".to_string(),
                action: Some(DiagnosticAction::ReloadAudioOutput),
                action_label: Some("重载音频输出".to_string()),
            });
        } else {
            let ao = raw.current_ao.as_deref().unwrap_or("wasapi");
            let dll_info = dll_redacted
                .as_deref()
                .map(|p| format!("DLL：{p}"))
                .unwrap_or_else(|| "已就绪".to_string());
            checks.push(DiagnosticCheckItem {
                id: "mpv_engine".to_string(),
                title: "libmpv 音频内核".to_string(),
                status: DiagnosticStatus::Ok,
                summary: format!("libmpv 已加载 · 后端 {}", ao.to_ascii_uppercase()),
                detail: dll_info,
                action: None,
                action_label: None,
            });
        }
    }

    // 2) Application volume & mute state
    if raw.muted || raw.volume_pct == 0 {
        checks.push(DiagnosticCheckItem {
            id: "volume_mute".to_string(),
            title: "应用音量与静音状态".to_string(),
            status: DiagnosticStatus::Error,
            summary: if raw.muted {
                "应用当前处于静音状态（mute=yes）".to_string()
            } else {
                "应用音量当前为 0%".to_string()
            },
            detail: "静音或音量为 0% 会直接导致无声；点击右侧按钮可立即取消静音并恢复至 80% 音量。".to_string(),
            action: Some(DiagnosticAction::UnmuteAndRestoreVolume),
            action_label: Some("恢复 80% 音量".to_string()),
        });
    } else if raw.volume_pct <= 8 {
        checks.push(DiagnosticCheckItem {
            id: "volume_mute".to_string(),
            title: "应用音量与静音状态".to_string(),
            status: DiagnosticStatus::Warning,
            summary: format!("应用音量偏低（{}%）", raw.volume_pct),
            detail: "当前应用音量较低，若同时开启了负向前置增益可能导致几乎听不到声音。".to_string(),
            action: Some(DiagnosticAction::UnmuteAndRestoreVolume),
            action_label: Some("恢复 80% 音量".to_string()),
        });
    } else {
        checks.push(DiagnosticCheckItem {
            id: "volume_mute".to_string(),
            title: "应用音量与静音状态".to_string(),
            status: DiagnosticStatus::Ok,
            summary: format!("未静音 · 应用音量 {}%", raw.volume_pct),
            detail: "如仍无声，请同时检查 Windows 系统音量合成器是否将 FurinaNCM 单独静音。".to_string(),
            action: None,
            action_label: None,
        });
    }

    // 3) WASAPI output device validity
    let pref_dev = input.devices.preferred_device.as_str();
    let pref_present = device_is_present(pref_dev, &input.devices.devices);
    let device_count = input
        .devices
        .devices
        .iter()
        .filter(|d| !d.is_auto)
        .count();
    if !pref_present && pref_dev != AUTO_AUDIO_DEVICE {
        checks.push(DiagnosticCheckItem {
            id: "output_device".to_string(),
            title: "WASAPI 输出设备".to_string(),
            status: DiagnosticStatus::Warning,
            summary: format!(
                "偏好设备未连接，当前已回退至「{}」",
                input.devices.active_device_label
            ),
            detail: "外接 USB DAC、蓝牙或耳机拔出后会自动回退默认设备；也可一键将偏好重置为系统默认。".to_string(),
            action: Some(DiagnosticAction::ResetDeviceToAuto),
            action_label: Some("切回系统默认".to_string()),
        });
    } else if raw.mpv_loaded && device_count == 0 {
        checks.push(DiagnosticCheckItem {
            id: "output_device".to_string(),
            title: "WASAPI 输出设备".to_string(),
            status: DiagnosticStatus::Error,
            summary: "未枚举到任何可用 Windows WASAPI 音频设备".to_string(),
            detail: "请检查 Windows 音频服务（Audiosrv）是否运行，或耳机/声卡驱动是否正常启用。".to_string(),
            action: Some(DiagnosticAction::ReloadAudioOutput),
            action_label: Some("重试重载输出".to_string()),
        });
    } else {
        checks.push(DiagnosticCheckItem {
            id: "output_device".to_string(),
            title: "WASAPI 输出设备".to_string(),
            status: DiagnosticStatus::Ok,
            summary: format!(
                "{}（已识别 {} 个硬件端点）",
                input.devices.active_device_label, device_count
            ),
            detail: if let Some(notice) = input.devices.fallback_notice.as_deref() {
                notice.to_string()
            } else {
                "输出设备在线可用；更换插口或蓝牙重连后可点击重载音频输出刷新。".to_string()
            },
            action: if input.devices.active_device != AUTO_AUDIO_DEVICE {
                Some(DiagnosticAction::ResetDeviceToAuto)
            } else {
                None
            },
            action_label: if input.devices.active_device != AUTO_AUDIO_DEVICE {
                Some("切回默认设备".to_string())
            } else {
                None
            },
        });
    }

    // 4) WASAPI exclusive conflict check
    let exclusive_notice = input
        .devices
        .fallback_notice
        .as_deref()
        .is_some_and(|n| n.contains("独占"));
    if input.exclusive_fallback || exclusive_notice {
        checks.push(DiagnosticCheckItem {
            id: "wasapi_exclusive".to_string(),
            title: "WASAPI 独占冲突检测".to_string(),
            status: DiagnosticStatus::Warning,
            summary: "检测到 WASAPI 独占冲突，已自动降级到共享模式".to_string(),
            detail: "其他播放器、游戏或 DAW 正占用声卡独占权限，或当前设备不支持独占直通；建议关闭独占开关以稳定出声。".to_string(),
            action: Some(DiagnosticAction::DisableExclusive),
            action_label: Some("关闭独占模式".to_string()),
        });
    } else if input.requested_exclusive {
        if raw.playing && raw.out_sample_rate.unwrap_or(0) == 0 {
            checks.push(DiagnosticCheckItem {
                id: "wasapi_exclusive".to_string(),
                title: "WASAPI 独占冲突检测".to_string(),
                status: DiagnosticStatus::Error,
                summary: "WASAPI 独占已开启，但输出采样率未协商成功".to_string(),
                detail: "设备可能拒绝了当前采样率或被其他程序占用，建议关闭 WASAPI 独占切回 Windows 共享模式。".to_string(),
                action: Some(DiagnosticAction::DisableExclusive),
                action_label: Some("切回共享模式".to_string()),
            });
        } else {
            checks.push(DiagnosticCheckItem {
                id: "wasapi_exclusive".to_string(),
                title: "WASAPI 独占冲突检测".to_string(),
                status: DiagnosticStatus::Ok,
                summary: "WASAPI 独占直通正常".to_string(),
                detail: "若切换其他应用导致无声，可随时点击右侧按钮一键退回共享模式。".to_string(),
                action: Some(DiagnosticAction::DisableExclusive),
                action_label: Some("退回共享模式".to_string()),
            });
        }
    } else {
        checks.push(DiagnosticCheckItem {
            id: "wasapi_exclusive".to_string(),
            title: "WASAPI 独占冲突检测".to_string(),
            status: DiagnosticStatus::Ok,
            summary: "当前为 Windows 共享输出模式（兼容性最佳）".to_string(),
            detail: "不会与其他软件产生独占冲突。".to_string(),
            action: None,
            action_label: None,
        });
    }

    // 5) DSP / EQ / ReplayGain attenuation check
    let eq_cfg = &input.settings.eq;
    let eq_active_bands = active_band_count_ref(eq_cfg);
    let eff_preamp = effective_preamp_db(eq_cfg);
    if eq_cfg.enabled && eff_preamp <= -15.0 {
        checks.push(DiagnosticCheckItem {
            id: "dsp_chain".to_string(),
            title: "EQ / 响度增益链路".to_string(),
            status: DiagnosticStatus::Warning,
            summary: format!("EQ 前置衰减较大（{eff_preamp:+.1} dB）"),
            detail: "过大的负向 Preamp 或极端 AutoEQ 曲线会显著降低音量，可尝试一键旁通 EQ 对比听感。".to_string(),
            action: Some(DiagnosticAction::BypassEq),
            action_label: Some("一键旁通 EQ".to_string()),
        });
    } else if eq_cfg.enabled && eq_active_bands > 0 {
        checks.push(DiagnosticCheckItem {
            id: "dsp_chain".to_string(),
            title: "EQ / 响度增益链路".to_string(),
            status: DiagnosticStatus::Ok,
            summary: format!(
                "参数 EQ 已启用（{} · {} 段 · 前置 {:+.1} dB）",
                eq_cfg.preset_name, eq_active_bands, eff_preamp
            ),
            detail: "如怀疑滤波器异常，可随时一键旁通 EQ。".to_string(),
            action: Some(DiagnosticAction::BypassEq),
            action_label: Some("旁通 EQ".to_string()),
        });
    } else {
        let rg_desc = match input.settings.replaygain_mode.as_str() {
            "track" => "ReplayGain 单曲均衡",
            "album" => "ReplayGain 专辑均衡",
            _ => "无滤镜介入（直通）",
        };
        checks.push(DiagnosticCheckItem {
            id: "dsp_chain".to_string(),
            title: "EQ / 响度增益链路".to_string(),
            status: DiagnosticStatus::Ok,
            summary: format!("参数 EQ 已旁通 · {rg_desc}"),
            detail: "DSP 环节正常，无额外衰减风险。".to_string(),
            action: None,
            action_label: None,
        });
    }

    // 6) Active stream & sample-rate status
    if let Some(err) = raw.stream_error.as_deref() {
        checks.push(DiagnosticCheckItem {
            id: "stream_state".to_string(),
            title: "当前音源流状态".to_string(),
            status: DiagnosticStatus::Error,
            summary: "音源加载异常".to_string(),
            detail: redact_sensitive_text(err),
            action: None,
            action_label: None,
        });
    } else if !raw.has_track {
        checks.push(DiagnosticCheckItem {
            id: "stream_state".to_string(),
            title: "当前音源流状态".to_string(),
            status: DiagnosticStatus::Ok,
            summary: "当前处于待机空闲状态".to_string(),
            detail: "请先播放任意一首曲目后再复查采样率与输出链路。".to_string(),
            action: None,
            action_label: None,
        });
    } else {
        let in_sr = raw
            .in_sample_rate
            .map(format_sample_rate)
            .unwrap_or_else(|| "待读取".to_string());
        let out_sr = raw
            .out_sample_rate
            .map(format_sample_rate)
            .unwrap_or_else(|| "待协商".to_string());
        checks.push(DiagnosticCheckItem {
            id: "stream_state".to_string(),
            title: "当前音源流状态".to_string(),
            status: DiagnosticStatus::Ok,
            summary: format!(
                "{} · 解码 {} → 输出 {}",
                if raw.playing { "正在播放" } else { "已暂停" },
                in_sr,
                out_sr
            ),
            detail: format!(
                "偏好音质：{} · 实际流：{} · 倍速：{:.2}x",
                raw.requested_quality,
                raw.stream_level.as_deref().unwrap_or("未解析"),
                raw.playback_rate
            ),
            action: None,
            action_label: None,
        });
    }

    let err_count = checks
        .iter()
        .filter(|c| c.status == DiagnosticStatus::Error)
        .count();
    let warn_count = checks
        .iter()
        .filter(|c| c.status == DiagnosticStatus::Warning)
        .count();

    let (overall_status, headline) = if err_count > 0 {
        (
            DiagnosticStatus::Error,
            format!("发现 {err_count} 项可能导致无声的异常，建议按下方按钮一键修复"),
        )
    } else if warn_count > 0 {
        (
            DiagnosticStatus::Warning,
            format!("发现 {warn_count} 项音频输出提醒，可按需一键调整"),
        )
    } else {
        (
            DiagnosticStatus::Ok,
            "音频管线全部正常；若仍听不到声音，请检查系统音量合成器或物理耳机线材".to_string(),
        )
    };

    let generated_at = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let mut lines = vec![
        "=== FurinaNCM Audio Diagnostics Report (Redacted) ===".to_string(),
        format!("Generated At : {generated_at}"),
        format!("App Version  : {}", input.app_version),
        format!("OS / Arch    : {}", input.os_info),
        format!(
            "Account State: {}",
            if input.logged_in {
                "Logged-in (credentials omitted)"
            } else {
                "Guest (not logged in)"
            }
        ),
        format!("Overall      : {:?} — {headline}", overall_status),
        String::new(),
        "[Audio Pipeline Snapshot]".to_string(),
        format!(
            "libmpv Loaded: {} ({})",
            raw.mpv_loaded,
            dll_redacted.as_deref().unwrap_or("none")
        ),
        format!(
            "Output Device: preferred={} | active={} ({})",
            input.devices.preferred_device,
            input.devices.active_device,
            input.devices.active_device_label
        ),
        format!(
            "WASAPI Mode  : requested_exclusive={} | effective_exclusive={} | current_ao={}",
            input.requested_exclusive,
            raw.audio_exclusive,
            raw.current_ao.as_deref().unwrap_or("none")
        ),
        format!(
            "Volume / Mute: volume={}% | muted={} | speed={:.2}x",
            raw.volume_pct, raw.muted, raw.playback_rate
        ),
        format!(
            "Sample Format: in={} ({:?}) -> out={} ({:?}) | resampled={}",
            raw.in_sample_rate
                .map(format_sample_rate)
                .unwrap_or_else(|| "n/a".to_string()),
            raw.in_format.as_deref().unwrap_or("n/a"),
            raw.out_sample_rate
                .map(format_sample_rate)
                .unwrap_or_else(|| "n/a".to_string()),
            raw.out_format.as_deref().unwrap_or("n/a"),
            raw.resampled
        ),
        format!(
            "EQ / Replay  : eq_enabled={} (preset={}, active_bands={}, eff_preamp={:+.1}dB) | replaygain={} ({:+.1}dB, prevent_clip={})",
            eq_cfg.enabled,
            eq_cfg.preset_id,
            eq_active_bands,
            eff_preamp,
            input.settings.replaygain_mode,
            input.settings.replaygain_preamp_db,
            input.settings.replaygain_prevent_clip
        ),
        String::new(),
        "[Checks]".to_string(),
    ];

    for c in &checks {
        let tag = match c.status {
            DiagnosticStatus::Ok => "OK  ",
            DiagnosticStatus::Warning => "WARN",
            DiagnosticStatus::Error => "ERR ",
        };
        lines.push(format!("- [{tag}] {}: {} | {}", c.title, c.summary, c.detail));
    }

    lines.push(String::new());
    lines.push("Privacy Notice: Cookies, MUSIC_U, CSRF tokens, and session secrets are never included.".to_string());

    let summary_text = redact_sensitive_text(&lines.join("\n"));

    AudioDiagnosticsReport {
        generated_at,
        app_version: input.app_version.to_string(),
        os_info: input.os_info.to_string(),
        overall_status,
        headline,
        mpv_loaded: raw.mpv_loaded,
        mpv_dll_path: dll_redacted,
        checks,
        summary_text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::devices::AudioDeviceInfo;
    use crate::audio::signal_path::{build_audio_signal_path, SignalPathInput};

    fn healthy_signal() -> AudioSignalPath {
        build_audio_signal_path(SignalPathInput {
            mpv_loaded: true,
            playing: true,
            has_track: true,
            requested_quality: "hires".to_string(),
            stream_level: Some("hires".to_string()),
            codec: Some("flac".to_string()),
            in_sample_rate: Some(96_000),
            out_sample_rate: Some(96_000),
            current_ao: Some("wasapi".to_string()),
            audio_device: Some("auto".to_string()),
            audio_exclusive: false,
            playback_rate: 1.0,
            volume_pct: 85,
            muted: false,
            ..SignalPathInput::default()
        })
    }

    fn sample_devices() -> AudioDeviceListSnapshot {
        AudioDeviceListSnapshot {
            mpv_loaded: true,
            preferred_device: "auto".to_string(),
            active_device: "auto".to_string(),
            active_device_label: "系统默认音频设备（自动）".to_string(),
            audio_exclusive: false,
            fallback_notice: None,
            devices: vec![
                AudioDeviceInfo {
                    id: "auto".to_string(),
                    label: "系统默认音频设备（自动）".to_string(),
                    driver: "auto".to_string(),
                    is_auto: true,
                    is_active: true,
                    is_preferred: true,
                },
                AudioDeviceInfo {
                    id: "wasapi/{hp-1}".to_string(),
                    label: "耳机 (XISEM-H1 Pro)".to_string(),
                    driver: "wasapi".to_string(),
                    is_auto: false,
                    is_active: false,
                    is_preferred: false,
                },
            ],
        }
    }

    #[test]
    fn detects_muted_volume_and_offers_one_click_restore() {
        let mut sig = healthy_signal();
        sig.raw.muted = true;
        sig.raw.volume_pct = 0;
        let settings = AppSettings::default();
        let devices = sample_devices();
        let report = build_audio_diagnostics(DiagnosticsInput {
            app_version: "0.1.0",
            os_info: "windows x86_64",
            mpv_dll_path: Some(r"C:\Users\alice\AppData\Local\FurinaNCM\libmpv-2.dll".to_string()),
            logged_in: true,
            settings: &settings,
            signal: &sig,
            devices: &devices,
            requested_exclusive: false,
            exclusive_fallback: false,
        });
        assert_eq!(report.overall_status, DiagnosticStatus::Error);
        let vol_check = report.checks.iter().find(|c| c.id == "volume_mute").unwrap();
        assert_eq!(vol_check.status, DiagnosticStatus::Error);
        assert_eq!(vol_check.action, Some(DiagnosticAction::UnmuteAndRestoreVolume));
        assert!(!report.summary_text.contains("alice"), "OS username must be redacted");
        assert!(report.summary_text.contains("<user>"));
    }

    #[test]
    fn detects_exclusive_conflict_and_unplugged_device() {
        let sig = healthy_signal();
        let settings = AppSettings {
            audio_exclusive: true,
            audio_device: "wasapi/{missing-dac}".to_string(),
            ..AppSettings::default()
        };
        let mut devices = sample_devices();
        devices.preferred_device = "wasapi/{missing-dac}".to_string();
        devices.fallback_notice = Some("WASAPI 独占被其他程序占用，已回退共享模式。".to_string());

        let report = build_audio_diagnostics(DiagnosticsInput {
            app_version: "0.1.0",
            os_info: "windows x86_64",
            mpv_dll_path: Some(r"C:\Program Files\FurinaNCM\libmpv-2.dll".to_string()),
            logged_in: false,
            settings: &settings,
            signal: &sig,
            devices: &devices,
            requested_exclusive: true,
            exclusive_fallback: true,
        });
        assert_eq!(report.overall_status, DiagnosticStatus::Warning);
        let dev_check = report.checks.iter().find(|c| c.id == "output_device").unwrap();
        assert_eq!(dev_check.action, Some(DiagnosticAction::ResetDeviceToAuto));
        let exc_check = report
            .checks
            .iter()
            .find(|c| c.id == "wasapi_exclusive")
            .unwrap();
        assert_eq!(exc_check.action, Some(DiagnosticAction::DisableExclusive));
    }

    #[test]
    fn redacts_music_u_cookies_and_user_paths() {
        let leaky = "Cookie: MUSIC_U=deadbeef1234567890; __csrf=9876543210abcdef\nAuthorization: Bearer secret_jwt_token\nPath=C:\\Users\\alice\\Music\\a.flac";
        let clean = redact_sensitive_text(leaky);
        assert!(!clean.contains("deadbeef1234567890"));
        assert!(!clean.contains("9876543210abcdef"));
        assert!(!clean.contains("secret_jwt_token"));
        assert!(!clean.contains("alice"));
        assert!(clean.contains("<REDACTED>"));
        assert!(clean.contains("<user>"));
    }
}
