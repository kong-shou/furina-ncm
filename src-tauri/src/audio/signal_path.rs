//! Real-time audio signal path snapshot (Roon-style 5-stage pipeline).
//!
//! Reads live `libmpv` properties strictly on demand (zero background polling)
//! and classifies the active chain into four visual tiers:
//! - `lossless`  — bit-perfect / lossless passthrough
//! - `enhanced`  — DSP filter or software volume gain active without resampling
//! - `resampled` — OS shared mixer or sample-rate conversion detected
//! - `degraded`  — stream error, muted/zero volume, missing libmpv, or quality downgrade

use serde::{Deserialize, Serialize};

use super::devices::{parse_mpv_device_list, resolve_device_display_label};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalTone {
    Lossless,
    Enhanced,
    Resampled,
    Degraded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalNode {
    pub stage: String,
    pub label: String,
    pub headline: String,
    pub detail: String,
    pub tone: SignalTone,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SignalRawMetrics {
    pub mpv_loaded: bool,
    pub playing: bool,
    pub has_track: bool,
    pub requested_quality: String,
    pub stream_level: Option<String>,
    pub stream_error: Option<String>,
    pub codec: Option<String>,
    pub bitrate_kbps: Option<u32>,
    pub in_sample_rate: Option<u32>,
    pub in_format: Option<String>,
    pub in_bit_depth: Option<u8>,
    pub in_channels: Option<String>,
    pub out_sample_rate: Option<u32>,
    pub out_format: Option<String>,
    pub out_bit_depth: Option<u8>,
    pub out_channels: Option<String>,
    pub current_ao: Option<String>,
    pub audio_device: Option<String>,
    pub audio_device_label: Option<String>,
    pub audio_exclusive: bool,
    #[serde(default)]
    pub fallback_notice: Option<String>,
    pub af_chain: Option<String>,
    #[serde(default)]
    pub replaygain_mode: Option<String>,
    #[serde(default)]
    pub replaygain_preamp_db: f64,
    #[serde(default = "default_signal_rate")]
    pub playback_rate: f64,
    pub volume_pct: u32,
    pub muted: bool,
    pub resampled: bool,
}

fn default_signal_rate() -> f64 {
    1.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioSignalPath {
    pub overall_tone: SignalTone,
    pub overall_label: String,
    pub is_idle: bool,
    pub summary: String,
    pub advice: Option<String>,
    pub nodes: Vec<SignalNode>,
    pub raw: SignalRawMetrics,
}

/// Collected inputs from `PlayerEngine` + live `libmpv` properties.
#[derive(Debug, Clone, Default)]
pub struct SignalPathInput {
    pub mpv_loaded: bool,
    pub playing: bool,
    pub has_track: bool,
    pub track_title: Option<String>,
    pub requested_quality: String,
    pub stream_level: Option<String>,
    pub stream_error: Option<String>,
    pub codec: Option<String>,
    pub bitrate_bps: Option<f64>,
    pub in_sample_rate: Option<u32>,
    pub in_format: Option<String>,
    pub in_channels: Option<String>,
    pub out_sample_rate: Option<u32>,
    pub out_format: Option<String>,
    pub out_channels: Option<String>,
    pub current_ao: Option<String>,
    pub audio_device: Option<String>,
    pub device_list_json: Option<String>,
    pub audio_exclusive: bool,
    pub fallback_notice: Option<String>,
    pub af_chain: Option<String>,
    pub eq_summary: Option<String>,
    pub replaygain_mode: Option<String>,
    pub replaygain_preamp_db: f64,
    pub playback_rate: f64,
    pub volume_pct: u32,
    pub muted: bool,
}

pub fn format_sample_rate(hz: u32) -> String {
    if hz >= 1000 {
        let khz = hz as f64 / 1000.0;
        if hz % 1000 == 0 {
            format!("{} kHz", hz / 1000)
        } else {
            format!("{khz:.1} kHz")
        }
    } else {
        format!("{hz} Hz")
    }
}

pub fn parse_mpv_sample_format(fmt: &str) -> (Option<u8>, String) {
    let lower = fmt.trim().to_ascii_lowercase();
    match lower.as_str() {
        "u8" | "u8p" => (Some(8), "8-bit PCM".to_string()),
        "s16" | "s16p" => (Some(16), "16-bit PCM".to_string()),
        "s24" | "s24p" => (Some(24), "24-bit PCM".to_string()),
        "s32" | "s32p" => (Some(32), "32-bit PCM".to_string()),
        "float" | "floatp" => (Some(32), "32-bit Float".to_string()),
        "double" | "doublep" => (Some(64), "64-bit Float".to_string()),
        "" => (None, "未知格式".to_string()),
        _ => (None, fmt.trim().to_string()),
    }
}

fn format_channels(ch: Option<&str>) -> Option<String> {
    let raw = ch?.trim();
    if raw.is_empty() {
        return None;
    }
    let label = match raw.to_ascii_lowercase().as_str() {
        "mono" | "1" => "单声道".to_string(),
        "stereo" | "2" => "立体声 2.0".to_string(),
        "5.1" | "5.1(side)" => "5.1 环绕".to_string(),
        "7.1" => "7.1 环绕".to_string(),
        _ => raw.to_string(),
    };
    Some(label)
}

pub fn resolve_device_label(
    audio_device: Option<&str>,
    device_list_json: Option<&str>,
) -> String {
    let dev = audio_device.map(str::trim).unwrap_or("");
    let devices = parse_mpv_device_list(device_list_json, dev, dev);
    resolve_device_display_label(dev, &devices)
}

fn clean_opt(value: Option<String>) -> Option<String> {
    value.and_then(|v| {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn is_lossless_codec(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "flac" | "alac" | "wav" | "pcm_s16le" | "pcm_s24le" | "pcm_s32le" | "pcm_f32le" | "ape" | "wavpack"
    )
}

fn is_lossless_level(level: &str) -> bool {
    matches!(level, "lossless" | "hires" | "jymaster")
}

fn level_display_name(level: &str) -> &'static str {
    match level {
        "local" => "本地离线文件",
        "jymaster" => "超清母带",
        "hires" => "Hi-Res 无损",
        "lossless" => "FLAC 无损",
        "exhigh" => "极高音质",
        "standard" => "标准音质",
        _ => "在线音频流",
    }
}

fn quality_rank(level: &str) -> u8 {
    match level {
        "standard" => 1,
        "exhigh" => 2,
        "lossless" => 3,
        "hires" => 4,
        "jymaster" => 5,
        _ => 0,
    }
}

fn format_ao_name(ao: Option<&str>) -> String {
    match ao.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("wasapi") => "WASAPI".to_string(),
        Some("openal") => "OpenAL".to_string(),
        Some("sdl") => "SDL Audio".to_string(),
        Some("null") => "空输出（Null）".to_string(),
        Some(other) if !other.is_empty() => other.to_ascii_uppercase(),
        _ => "WASAPI".to_string(),
    }
}

/// Pure function assembling the 5-stage Roon-style signal path and diagnostics.
pub fn build_audio_signal_path(input: SignalPathInput) -> AudioSignalPath {
    let codec = clean_opt(input.codec);
    let stream_level = clean_opt(input.stream_level);
    let stream_error = clean_opt(input.stream_error);
    let in_format = clean_opt(input.in_format);
    let out_format = clean_opt(input.out_format);
    let in_channels = clean_opt(input.in_channels);
    let out_channels = clean_opt(input.out_channels);
    let current_ao = clean_opt(input.current_ao);
    let audio_device = clean_opt(input.audio_device);
    let fallback_notice = clean_opt(input.fallback_notice);
    let af_chain = clean_opt(input.af_chain).filter(|s| !s.eq_ignore_ascii_case("none"));
    let eq_summary = clean_opt(input.eq_summary);
    let replaygain_mode = clean_opt(input.replaygain_mode)
        .map(|m| m.to_ascii_lowercase())
        .filter(|m| matches!(m.as_str(), "track" | "album"));
    let replaygain_preamp_db = if input.replaygain_preamp_db.is_finite() {
        (input.replaygain_preamp_db.clamp(-12.0, 12.0) * 10.0).round() / 10.0
    } else {
        0.0
    };
    let playback_rate = if input.playback_rate.is_finite() && input.playback_rate > 0.0 {
        (input.playback_rate.clamp(0.5, 2.0) * 100.0).round() / 100.0
    } else {
        1.0
    };
    let has_replaygain = replaygain_mode.is_some();
    let has_speed_change = (playback_rate - 1.0).abs() > 0.005;
    let bitrate_kbps = input
        .bitrate_bps
        .filter(|b| b.is_finite() && *b > 0.0)
        .map(|b| (b / 1000.0).round() as u32);
    let (in_bit_depth, in_fmt_label) = in_format
        .as_deref()
        .map(parse_mpv_sample_format)
        .unwrap_or((None, String::new()));
    let (out_bit_depth, out_fmt_label) = out_format
        .as_deref()
        .map(parse_mpv_sample_format)
        .unwrap_or((None, String::new()));
    let device_label = resolve_device_label(
        audio_device.as_deref(),
        input.device_list_json.as_deref(),
    );

    let is_idle = !input.has_track;
    let resampled = match (input.in_sample_rate, input.out_sample_rate) {
        (Some(i), Some(o)) if i > 0 && o > 0 => i != o,
        _ => false,
    };

    let lossless_source = codec
        .as_deref()
        .map(is_lossless_codec)
        .unwrap_or_else(|| {
            stream_level
                .as_deref()
                .map(is_lossless_level)
                .unwrap_or(false)
        });

    let quality_downgraded = match stream_level.as_deref() {
        Some(actual) if actual != "local" => {
            let req = quality_rank(&input.requested_quality);
            let got = quality_rank(actual);
            req >= 3 && got > 0 && got < 3
        }
        _ => false,
    };

    // 1) Source node
    let source_node = if let Some(err) = stream_error.as_ref() {
        SignalNode {
            stage: "source".to_string(),
            label: "音源".to_string(),
            headline: "音源加载异常".to_string(),
            detail: err.clone(),
            tone: SignalTone::Degraded,
        }
    } else if is_idle {
        SignalNode {
            stage: "source".to_string(),
            label: "音源".to_string(),
            headline: "待机空闲".to_string(),
            detail: "尚未选择播放曲目".to_string(),
            tone: SignalTone::Degraded,
        }
    } else {
        let level_tag = stream_level
            .as_deref()
            .map(level_display_name)
            .unwrap_or_else(|| level_display_name(&input.requested_quality));
        let mut headline_parts = vec![level_tag.to_string()];
        if let Some(c) = codec.as_deref() {
            headline_parts.push(c.to_ascii_uppercase());
        }
        let mut detail_parts = Vec::new();
        if stream_level.as_deref() == Some("local") {
            detail_parts.push("本地离线曲库直读".to_string());
        } else {
            detail_parts.push("网易云官方音源流".to_string());
        }
        if let Some(kbps) = bitrate_kbps {
            detail_parts.push(format!("{kbps} kbps"));
        }
        if quality_downgraded {
            detail_parts.push(format!(
                "偏好 {}，已自动回退",
                level_display_name(&input.requested_quality)
            ));
        }
        let tone = if quality_downgraded {
            SignalTone::Degraded
        } else if lossless_source {
            SignalTone::Lossless
        } else {
            SignalTone::Enhanced
        };
        SignalNode {
            stage: "source".to_string(),
            label: "音源".to_string(),
            headline: headline_parts.join(" · "),
            detail: detail_parts.join(" · "),
            tone,
        }
    };

    // 2) Decode node
    let decode_node = if !input.mpv_loaded {
        SignalNode {
            stage: "decode".to_string(),
            label: "解码".to_string(),
            headline: "WebAudio 兜底解码".to_string(),
            detail: "未检测到 libmpv-2.dll，已回退浏览器音频管线".to_string(),
            tone: SignalTone::Degraded,
        }
    } else if let Some(in_sr) = input.in_sample_rate.filter(|v| *v > 0) {
        let mut spec = vec![format_sample_rate(in_sr)];
        if !in_fmt_label.is_empty() {
            spec.push(in_fmt_label.clone());
        }
        if let Some(ch) = format_channels(in_channels.as_deref()) {
            spec.push(ch);
        }
        let codec_desc = codec
            .as_deref()
            .map(|c| format!("libmpv / FFmpeg（{} 解码）", c.to_ascii_uppercase()))
            .unwrap_or_else(|| "libmpv / FFmpeg 硬件无关软解".to_string());
        SignalNode {
            stage: "decode".to_string(),
            label: "解码".to_string(),
            headline: spec.join(" / "),
            detail: codec_desc,
            tone: if lossless_source {
                SignalTone::Lossless
            } else {
                SignalTone::Enhanced
            },
        }
    } else {
        SignalNode {
            stage: "decode".to_string(),
            label: "解码".to_string(),
            headline: if is_idle {
                "libmpv 解码器就绪".to_string()
            } else {
                "等待起播读取流格式".to_string()
            },
            detail: "按需读取 libmpv 解码参数（零常驻轮询）".to_string(),
            tone: if is_idle {
                SignalTone::Lossless
            } else {
                SignalTone::Enhanced
            },
        }
    };

    // 3) DSP node
    let has_dsp_filter = af_chain.is_some() || has_replaygain || has_speed_change;
    let volume_attenuated = !input.muted && input.volume_pct > 0 && input.volume_pct < 100;
    let dsp_node = if input.muted || input.volume_pct == 0 {
        SignalNode {
            stage: "dsp".to_string(),
            label: "DSP 处理".to_string(),
            headline: if input.muted {
                "当前已静音".to_string()
            } else {
                "应用音量为 0%".to_string()
            },
            detail: "音频输出被静音或增益归零，请调高应用音量".to_string(),
            tone: SignalTone::Degraded,
        }
    } else if has_dsp_filter {
        let mut head_parts: Vec<String> = Vec::new();
        let mut detail_parts: Vec<String> = Vec::new();
        if let Some(af) = af_chain.as_ref() {
            if let Some(summary) = eq_summary.as_ref() {
                head_parts.push(summary.clone());
                detail_parts.push("libmpv 内置 libavfilter 参数均衡".to_string());
            } else {
                head_parts.push("DSP 滤镜处理中".to_string());
                detail_parts.push(format!("滤镜链：{af}"));
            }
        }
        if let Some(rg) = replaygain_mode.as_deref() {
            let rg_label = if rg == "album" {
                "ReplayGain 专辑均衡"
            } else {
                "ReplayGain 单曲均衡"
            };
            head_parts.push(rg_label.to_string());
            if replaygain_preamp_db.abs() >= 0.05 {
                detail_parts.push(format!("响度前置 {replaygain_preamp_db:+.1} dB"));
            } else {
                detail_parts.push("按曲目响度标签自动平衡音量".to_string());
            }
        }
        if has_speed_change {
            head_parts.push(format!("倍速 {:.2}x", playback_rate));
            detail_parts.push("libmpv 变速播放中（保持音调）".to_string());
        }
        if volume_attenuated {
            detail_parts.push(format!("应用音量 {}%", input.volume_pct));
        }
        SignalNode {
            stage: "dsp".to_string(),
            label: "DSP 处理".to_string(),
            headline: head_parts.join(" · "),
            detail: detail_parts.join(" · "),
            tone: SignalTone::Enhanced,
        }
    } else if volume_attenuated {
        SignalNode {
            stage: "dsp".to_string(),
            label: "DSP 处理".to_string(),
            headline: format!("软件音量调节（{}%）", input.volume_pct),
            detail: "EQ / 音效滤镜已旁通；音量 100% 时可完全直通".to_string(),
            tone: SignalTone::Enhanced,
        }
    } else {
        SignalNode {
            stage: "dsp".to_string(),
            label: "DSP 处理".to_string(),
            headline: "直通旁通（无增益衰减）".to_string(),
            detail: "应用音量 100% · 无音频滤镜介入".to_string(),
            tone: SignalTone::Lossless,
        }
    };

    // 4) Resample detection node
    let resample_node = if !input.mpv_loaded {
        SignalNode {
            stage: "resample".to_string(),
            label: "重采样检测".to_string(),
            headline: "由浏览器与系统混音器接管".to_string(),
            detail: "WebAudio 兜底模式无法绕过系统重采样".to_string(),
            tone: SignalTone::Degraded,
        }
    } else if resampled {
        let in_sr = input.in_sample_rate.unwrap_or(0);
        let out_sr = input.out_sample_rate.unwrap_or(0);
        let direction = if out_sr < in_sr { "降频重采样" } else { "升频重采样" };
        SignalNode {
            stage: "resample".to_string(),
            label: "重采样检测".to_string(),
            headline: format!(
                "{} → {}（{}）",
                format_sample_rate(in_sr),
                format_sample_rate(out_sr),
                direction
            ),
            detail: if input.audio_exclusive {
                "当前输出设备不支持原始采样率，libmpv 已自动重采样匹配".to_string()
            } else {
                "Windows 共享模式按系统默认格式混音，导致采样率转换".to_string()
            },
            tone: SignalTone::Resampled,
        }
    } else if let Some(out_sr) = input.out_sample_rate.filter(|v| *v > 0) {
        if input.audio_exclusive {
            SignalNode {
                stage: "resample".to_string(),
                label: "重采样检测".to_string(),
                headline: format!("采样率直通（{}）", format_sample_rate(out_sr)),
                detail: "解码与输出采样率完全一致，绕过系统混音器".to_string(),
                tone: SignalTone::Lossless,
            }
        } else {
            SignalNode {
                stage: "resample".to_string(),
                label: "重采样检测".to_string(),
                headline: format!("采样率一致（{} · 系统共享混音）", format_sample_rate(out_sr)),
                detail: "未发生采样率变化，但音频仍经过 Windows 共享混音器".to_string(),
                tone: SignalTone::Resampled,
            }
        }
    } else {
        SignalNode {
            stage: "resample".to_string(),
            label: "重采样检测".to_string(),
            headline: "等待输出格式协商".to_string(),
            detail: if input.audio_exclusive {
                "已开启 WASAPI 独占模式，起播后将尝试源码直通".to_string()
            } else {
                "当前为 Windows 共享输出，起播后自动检测采样率是否被重采样".to_string()
            },
            tone: if input.audio_exclusive {
                SignalTone::Lossless
            } else {
                SignalTone::Resampled
            },
        }
    };

    // 5) Output device node
    let ao_label = format_ao_name(current_ao.as_deref());
    let output_node = if !input.mpv_loaded {
        SignalNode {
            stage: "output".to_string(),
            label: "输出设备".to_string(),
            headline: "系统默认输出（WebAudio）".to_string(),
            detail: "放置 64 位 libmpv-2.dll 后可启用 WASAPI 独占直通".to_string(),
            tone: SignalTone::Degraded,
        }
    } else {
        let mode_str = if input.audio_exclusive {
            "独占直通"
        } else {
            "共享模式"
        };
        let mut out_spec = Vec::new();
        if let Some(sr) = input.out_sample_rate.filter(|v| *v > 0) {
            out_spec.push(format_sample_rate(sr));
        }
        if !out_fmt_label.is_empty() {
            out_spec.push(out_fmt_label.clone());
        }
        if let Some(ch) = format_channels(out_channels.as_deref()) {
            out_spec.push(ch);
        }
        let detail = if out_spec.is_empty() {
            device_label.clone()
        } else {
            format!("{device_label} · {}", out_spec.join(" / "))
        };
        SignalNode {
            stage: "output".to_string(),
            label: "输出设备".to_string(),
            headline: format!("{ao_label} · {mode_str}"),
            detail,
            tone: if input.audio_exclusive {
                SignalTone::Lossless
            } else {
                SignalTone::Resampled
            },
        }
    };

    // Overall tone & plain-Chinese diagnosis
    let has_degraded = !input.mpv_loaded
        || stream_error.is_some()
        || input.muted
        || input.volume_pct == 0
        || quality_downgraded;

    let (overall_tone, overall_label) = if has_degraded {
        (SignalTone::Degraded, "降级异常".to_string())
    } else if is_idle {
        let tone = if input.audio_exclusive {
            SignalTone::Lossless
        } else {
            SignalTone::Resampled
        };
        (tone, "待机就绪".to_string())
    } else if resampled || !input.audio_exclusive {
        (SignalTone::Resampled, "共享重采样".to_string())
    } else if has_dsp_filter || volume_attenuated || !lossless_source {
        (SignalTone::Enhanced, "DSP 增强".to_string())
    } else {
        (SignalTone::Lossless, "无损直通".to_string())
    };

    let advice = if let Some(err) = stream_error.as_ref() {
        Some(format!("当前音源异常：{err}，可尝试切换曲目或调整音质档位。"))
    } else if !input.mpv_loaded {
        Some("未加载 libmpv-2.dll，正使用 WebAudio 兜底；放入 64 位 libmpv-2.dll 即可解锁 WASAPI 源码输出。".to_string())
    } else if input.muted || input.volume_pct == 0 {
        Some("检测到当前已静音或应用音量为 0%，点击音量按钮恢复出声。".to_string())
    } else if let Some(notice) = fallback_notice.as_ref() {
        Some(notice.clone())
    } else if resampled && !input.audio_exclusive {
        Some("检测到 Windows 共享混音重采样，可在「设置 → 音频」开启 WASAPI 独占模式实现源码直通。".to_string())
    } else if resampled && input.audio_exclusive {
        Some("当前输出设备硬件不支持该原始采样率，libmpv 已自动匹配最接近的硬件规格。".to_string())
    } else if !input.audio_exclusive && lossless_source && !is_idle {
        Some("当前走 Windows 共享混音器；若连接了外置 DAC 或追求源码直通，可在「设置 → 音频」开启 WASAPI 独占。".to_string())
    } else if quality_downgraded {
        Some("当前曲目无更高无损母带或账号权限不足，已自动回退到可用音质流。".to_string())
    } else if volume_attenuated && input.audio_exclusive && lossless_source && !has_dsp_filter {
        Some("WASAPI 独占已生效；将应用音量调至 100% 并用解码器/功放控音可进入纯无损直通。".to_string())
    } else {
        None
    };

    let summary = if is_idle {
        format!(
            "{} · {}",
            ao_label,
            if input.audio_exclusive {
                "独占模式已就绪"
            } else {
                "共享模式已就绪"
            }
        )
    } else if let (Some(in_sr), Some(out_sr)) = (
        input.in_sample_rate.filter(|v| *v > 0),
        input.out_sample_rate.filter(|v| *v > 0),
    ) {
        if in_sr != out_sr {
            format!(
                "{} → {} · {ao_label}",
                format_sample_rate(in_sr),
                format_sample_rate(out_sr)
            )
        } else {
            format!(
                "{} · {ao_label} {}",
                format_sample_rate(out_sr),
                if input.audio_exclusive { "独占" } else { "共享" }
            )
        }
    } else {
        format!(
            "{} · {ao_label} {}",
            stream_level
                .as_deref()
                .map(level_display_name)
                .unwrap_or_else(|| level_display_name(&input.requested_quality)),
            if input.audio_exclusive { "独占" } else { "共享" }
        )
    };

    AudioSignalPath {
        overall_tone,
        overall_label,
        is_idle,
        summary,
        advice,
        nodes: vec![
            source_node,
            decode_node,
            dsp_node,
            resample_node,
            output_node,
        ],
        raw: SignalRawMetrics {
            mpv_loaded: input.mpv_loaded,
            playing: input.playing,
            has_track: input.has_track,
            requested_quality: input.requested_quality,
            stream_level,
            stream_error,
            codec,
            bitrate_kbps,
            in_sample_rate: input.in_sample_rate,
            in_format,
            in_bit_depth,
            in_channels,
            out_sample_rate: input.out_sample_rate,
            out_format,
            out_bit_depth,
            out_channels,
            current_ao,
            audio_device,
            audio_device_label: Some(device_label),
            audio_exclusive: input.audio_exclusive,
            fallback_notice,
            af_chain,
            replaygain_mode,
            replaygain_preamp_db,
            playback_rate,
            volume_pct: input.volume_pct,
            muted: input.muted,
            resampled,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_input() -> SignalPathInput {
        SignalPathInput {
            mpv_loaded: true,
            playing: true,
            has_track: true,
            track_title: Some("La Vaguelette".to_string()),
            requested_quality: "hires".to_string(),
            stream_level: Some("hires".to_string()),
            stream_error: None,
            codec: Some("flac".to_string()),
            bitrate_bps: Some(2_860_000.0),
            in_sample_rate: Some(96_000),
            in_format: Some("s32p".to_string()),
            in_channels: Some("stereo".to_string()),
            out_sample_rate: Some(96_000),
            out_format: Some("s32".to_string()),
            out_channels: Some("stereo".to_string()),
            current_ao: Some("wasapi".to_string()),
            audio_device: Some("wasapi/{dac-1}".to_string()),
            device_list_json: Some(
                r#"[{"name":"auto","description":"Autoselect device"},{"name":"wasapi/{dac-1}","description":"FiiO KA13 USB DAC"}]"#
                    .to_string(),
            ),
            audio_exclusive: true,
            fallback_notice: None,
            af_chain: None,
            eq_summary: None,
            replaygain_mode: None,
            replaygain_preamp_db: 0.0,
            playback_rate: 1.0,
            volume_pct: 100,
            muted: false,
        }
    }

    #[test]
    fn lossless_passthrough_when_exclusive_and_rates_match() {
        let path = build_audio_signal_path(base_input());
        assert_eq!(path.overall_tone, SignalTone::Lossless);
        assert_eq!(path.overall_label, "无损直通");
        assert!(!path.raw.resampled);
        assert!(path.advice.is_none());
        assert_eq!(path.nodes.len(), 5);
        assert_eq!(
            path.raw.audio_device_label.as_deref(),
            Some("FiiO KA13 USB DAC")
        );
        assert_eq!(path.raw.bitrate_kbps, Some(2860));
        assert!(path.nodes[4].detail.contains("FiiO KA13 USB DAC"));
    }

    #[test]
    fn enhanced_when_af_filter_active_in_exclusive_mode() {
        let mut inp = base_input();
        inp.af_chain = Some("lavfi=[equalizer=f=1000:t=q:w=1.4:g=2.5]".to_string());
        let path = build_audio_signal_path(inp);
        assert_eq!(path.overall_tone, SignalTone::Enhanced);
        assert_eq!(path.overall_label, "DSP 增强");
        assert_eq!(path.nodes[2].tone, SignalTone::Enhanced);
        assert!(path.nodes[2].detail.contains("equalizer"));
    }

    #[test]
    fn resampled_detects_os_shared_downsampling_and_suggests_exclusive() {
        let mut inp = base_input();
        inp.audio_exclusive = false;
        inp.out_sample_rate = Some(48_000);
        let path = build_audio_signal_path(inp);
        assert_eq!(path.overall_tone, SignalTone::Resampled);
        assert_eq!(path.overall_label, "共享重采样");
        assert!(path.raw.resampled);
        assert!(path.nodes[3].headline.contains("96 kHz → 48 kHz"));
        assert!(path
            .advice
            .as_deref()
            .unwrap_or("")
            .contains("WASAPI 独占"));
    }

    #[test]
    fn degraded_when_muted_or_stream_error_or_quality_downgraded() {
        let mut muted_inp = base_input();
        muted_inp.muted = true;
        let muted = build_audio_signal_path(muted_inp);
        assert_eq!(muted.overall_tone, SignalTone::Degraded);
        assert_eq!(muted.nodes[2].tone, SignalTone::Degraded);

        let mut downgraded_inp = base_input();
        downgraded_inp.stream_level = Some("exhigh".to_string());
        downgraded_inp.codec = Some("mp3".to_string());
        let downgraded = build_audio_signal_path(downgraded_inp);
        assert_eq!(downgraded.overall_tone, SignalTone::Degraded);
        assert_eq!(downgraded.nodes[0].tone, SignalTone::Degraded);

        let mut no_mpv = base_input();
        no_mpv.mpv_loaded = false;
        let fallback = build_audio_signal_path(no_mpv);
        assert_eq!(fallback.overall_tone, SignalTone::Degraded);
        assert!(fallback.advice.as_deref().unwrap_or("").contains("libmpv-2.dll"));

        let mut dev_fallback = base_input();
        dev_fallback.audio_exclusive = false;
        dev_fallback.audio_device = Some("auto".to_string());
        dev_fallback.fallback_notice = Some("已保存的输出设备当前未连接，已自动回退到系统默认设备。".to_string());
        let fb_path = build_audio_signal_path(dev_fallback);
        assert_eq!(
            fb_path.raw.fallback_notice.as_deref(),
            Some("已保存的输出设备当前未连接，已自动回退到系统默认设备。")
        );
        assert!(fb_path.advice.as_deref().unwrap_or("").contains("已自动回退到系统默认设备"));
    }

    #[test]
    fn sample_rate_and_device_label_formatting() {
        assert_eq!(format_sample_rate(44_100), "44.1 kHz");
        assert_eq!(format_sample_rate(48_000), "48 kHz");
        assert_eq!(format_sample_rate(192_000), "192 kHz");
        assert_eq!(
            resolve_device_label(Some("auto"), None),
            "系统默认音频设备（自动）"
        );
        assert_eq!(parse_mpv_sample_format("s24p"), (Some(24), "24-bit PCM".to_string()));
        assert_eq!(
            parse_mpv_sample_format("floatp"),
            (Some(32), "32-bit Float".to_string())
        );
    }
}
