//! 10-band parametric EQ, built-in tuning presets, Equalizer APO / AutoEQ `.txt`
//! importer, RBJ biquad headroom estimator, and `libmpv` `af=lavfi=[...]` builder.
//!
//! Zero extra DSP threads: all filtering runs inside libmpv's native FFmpeg
//! `libavfilter` audio pipeline (`volume`, `equalizer`, `lowshelf`, `highshelf`).

use serde::{Deserialize, Serialize};
use std::f64::consts::PI;

pub const MAX_EQ_BANDS: usize = 24;
pub const MIN_FREQ_HZ: f64 = 20.0;
pub const MAX_FREQ_HZ: f64 = 20_000.0;
pub const MIN_GAIN_DB: f64 = -24.0;
pub const MAX_GAIN_DB: f64 = 24.0;
pub const MIN_PREAMP_DB: f64 = -24.0;
pub const MAX_PREAMP_DB: f64 = 12.0;
pub const MIN_Q: f64 = 0.1;
pub const MAX_Q: f64 = 18.0;
pub const DEFAULT_Q: f64 = 1.41;
pub const DEFAULT_SHELF_Q: f64 = 0.71;

/// Standard 10-band ISO graphic/parametric center frequencies (Hz).
pub const DEFAULT_BAND_FREQS: [f64; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum EqFilterType {
    #[default]
    Peaking,
    LowShelf,
    HighShelf,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct EqBand {
    pub enabled: bool,
    pub filter_type: EqFilterType,
    pub freq_hz: f64,
    pub gain_db: f64,
    pub q: f64,
}

impl Default for EqBand {
    fn default() -> Self {
        Self {
            enabled: true,
            filter_type: EqFilterType::Peaking,
            freq_hz: 1000.0,
            gain_db: 0.0,
            q: DEFAULT_Q,
        }
    }
}

impl EqBand {
    pub fn peaking(freq_hz: f64, gain_db: f64, q: f64) -> Self {
        Self {
            enabled: true,
            filter_type: EqFilterType::Peaking,
            freq_hz,
            gain_db,
            q,
        }
    }

    pub fn sanitize(mut self) -> Self {
        if !self.freq_hz.is_finite() {
            self.freq_hz = 1000.0;
        }
        self.freq_hz = round_to(self.freq_hz.clamp(MIN_FREQ_HZ, MAX_FREQ_HZ), 10.0);

        if !self.gain_db.is_finite() {
            self.gain_db = 0.0;
        }
        self.gain_db = round_to(self.gain_db.clamp(MIN_GAIN_DB, MAX_GAIN_DB), 100.0);

        let fallback_q = match self.filter_type {
            EqFilterType::Peaking => DEFAULT_Q,
            EqFilterType::LowShelf | EqFilterType::HighShelf => DEFAULT_SHELF_Q,
        };
        if !self.q.is_finite() || self.q <= 0.0 {
            self.q = fallback_q;
        }
        self.q = round_to(self.q.clamp(MIN_Q, MAX_Q), 1000.0);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct EqConfig {
    pub enabled: bool,
    pub preset_id: String,
    pub preset_name: String,
    pub preamp_db: f64,
    /// When enabled, automatically adds negative headroom when combined band boost
    /// exceeds 0 dBFS to prevent digital clipping.
    pub auto_preamp: bool,
    pub bands: Vec<EqBand>,
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            preset_id: "flat".to_string(),
            preset_name: "平直（默认）".to_string(),
            preamp_db: 0.0,
            auto_preamp: true,
            bands: default_ten_bands(),
        }
    }
}

impl EqConfig {
    pub fn sanitize(mut self) -> Self {
        let pid = self.preset_id.trim();
        self.preset_id = if pid.is_empty() || pid.len() > 64 {
            "custom".to_string()
        } else {
            pid.to_string()
        };
        let pname = self.preset_name.trim();
        self.preset_name = if pname.is_empty() {
            preset_label_by_id(&self.preset_id).to_string()
        } else {
            pname.chars().take(64).collect()
        };
        if !self.preamp_db.is_finite() {
            self.preamp_db = 0.0;
        }
        self.preamp_db = round_to(self.preamp_db.clamp(MIN_PREAMP_DB, MAX_PREAMP_DB), 100.0);

        if self.bands.is_empty() {
            self.bands = default_ten_bands();
        } else {
            self.bands = self
                .bands
                .into_iter()
                .take(MAX_EQ_BANDS)
                .map(EqBand::sanitize)
                .collect();
        }
        self
    }

    pub fn active_band_count(&self) -> usize {
        self.bands
            .iter()
            .filter(|b| b.enabled && b.gain_db.abs() >= 0.05)
            .count()
    }
}

pub fn active_band_count_ref(cfg: &EqConfig) -> usize {
    cfg.active_band_count()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApoImportResult {
    pub config: EqConfig,
    pub imported_filters: usize,
    pub skipped_lines: usize,
    pub warnings: Vec<String>,
}

pub fn default_ten_bands() -> Vec<EqBand> {
    DEFAULT_BAND_FREQS
        .iter()
        .map(|&f| EqBand::peaking(f, 0.0, DEFAULT_Q))
        .collect()
}

pub fn preset_label_by_id(id: &str) -> &'static str {
    match id {
        "flat" => "平直（默认）",
        "warm_hifi" => "温暖耐听",
        "vocal" => "人声清晰",
        "bass_boost" => "低频下潜",
        "acg" => "二次元 / ACG",
        "classical" => "古典厅堂",
        "treble_sparkle" => "通透高音",
        "apo_import" => "AutoEQ / APO 导入",
        _ => "自定义曲线",
    }
}

fn round_to(val: f64, scale: f64) -> f64 {
    (val * scale).round() / scale
}

/// Evaluate the magnitude response in dB of a single second-order RBJ biquad filter
/// at frequency `freq_hz` (reference sample rate `fs_hz = 48_000.0`).
pub fn band_magnitude_db(band: &EqBand, freq_hz: f64, fs_hz: f64) -> f64 {
    if !band.enabled || band.gain_db.abs() < 0.01 {
        return 0.0;
    }
    let f0 = band.freq_hz.clamp(MIN_FREQ_HZ, (fs_hz * 0.49).min(MAX_FREQ_HZ));
    let w0 = 2.0 * PI * f0 / fs_hz;
    let cos_w0 = w0.cos();
    let sin_w0 = w0.sin();
    let q = band.q.clamp(MIN_Q, MAX_Q);
    let a = 10.0_f64.powf(band.gain_db / 40.0);
    let alpha = sin_w0 / (2.0 * q);

    let (b0, b1, b2, a0, a1, a2) = match band.filter_type {
        EqFilterType::Peaking => (
            1.0 + alpha * a,
            -2.0 * cos_w0,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos_w0,
            1.0 - alpha / a,
        ),
        EqFilterType::LowShelf => {
            let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
            (
                a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0),
                a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0),
                (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
            )
        }
        EqFilterType::HighShelf => {
            let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
            (
                a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0),
                a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                2.0 * ((a - 1.0) - (a + 1.0) * cos_w0),
                (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
            )
        }
    };

    if a0.abs() < 1e-12 {
        return 0.0;
    }
    let b0 = b0 / a0;
    let b1 = b1 / a0;
    let b2 = b2 / a0;
    let a1 = a1 / a0;
    let a2 = a2 / a0;

    let w = 2.0 * PI * freq_hz.clamp(10.0, fs_hz * 0.495) / fs_hz;
    let cw = w.cos();
    let sw = w.sin();
    let c2w = (2.0 * w).cos();
    let s2w = (2.0 * w).sin();

    // H(e^jw) = (b0 + b1*e^-jw + b2*e^-j2w) / (1 + a1*e^-jw + a2*e^-j2w)
    let num_re = b0 + b1 * cw + b2 * c2w;
    let num_im = -b1 * sw - b2 * s2w;
    let den_re = 1.0 + a1 * cw + a2 * c2w;
    let den_im = -a1 * sw - a2 * s2w;

    let num_sq = num_re * num_re + num_im * num_im;
    let den_sq = (den_re * den_re + den_im * den_im).max(1e-24);
    10.0 * (num_sq / den_sq).max(1e-12).log10()
}

/// Estimate peak positive boost across 20 Hz – 20 kHz (in dB) for headroom protection.
pub fn estimate_peak_boost_db(bands: &[EqBand]) -> f64 {
    let active: Vec<&EqBand> = bands
        .iter()
        .filter(|b| b.enabled && b.gain_db.abs() >= 0.05)
        .collect();
    if active.is_empty() {
        return 0.0;
    }
    let fs = 48_000.0;
    let steps = 96usize;
    let log_min = MIN_FREQ_HZ.ln();
    let log_max = MAX_FREQ_HZ.ln();
    let mut peak = 0.0_f64;

    for i in 0..=steps {
        let t = i as f64 / steps as f64;
        let freq = (log_min + (log_max - log_min) * t).exp();
        let mut total_db = 0.0;
        for b in &active {
            total_db += band_magnitude_db(b, freq, fs);
        }
        if total_db > peak {
            peak = total_db;
        }
    }
    // Also sample each active band's exact center frequency for narrow high-Q peaks.
    for target in &active {
        let mut total_db = 0.0;
        for b in &active {
            total_db += band_magnitude_db(b, target.freq_hz, fs);
        }
        if total_db > peak {
            peak = total_db;
        }
    }
    round_to(peak.max(0.0), 100.0)
}

/// Effective preamp applied to libmpv after applying optional anti-clipping headroom.
pub fn effective_preamp_db(cfg: &EqConfig) -> f64 {
    let base = cfg.preamp_db.clamp(MIN_PREAMP_DB, MAX_PREAMP_DB);
    if !cfg.auto_preamp {
        return round_to(base, 100.0);
    }
    let peak = estimate_peak_boost_db(&cfg.bands);
    let max_safe_preamp = -(peak + 0.3);
    let eff = if base + peak > 0.0 {
        base.min(max_safe_preamp)
    } else {
        base
    };
    round_to(eff.clamp(MIN_PREAMP_DB, MAX_PREAMP_DB), 100.0)
}

/// Build the `libmpv` `af` property string (`lavfi=[...]`).
/// Returns `None` when EQ is disabled or effectively flat (bypass).
pub fn build_mpv_af_chain(cfg: &EqConfig) -> Option<String> {
    if !cfg.enabled {
        return None;
    }
    let clean = cfg.clone().sanitize();
    let active_bands: Vec<&EqBand> = clean
        .bands
        .iter()
        .filter(|b| b.enabled && b.gain_db.abs() >= 0.05)
        .collect();
    let eff_preamp = effective_preamp_db(&clean);

    if active_bands.is_empty() && eff_preamp.abs() < 0.05 {
        return None;
    }

    let mut nodes: Vec<String> = Vec::with_capacity(active_bands.len() + 1);
    if eff_preamp.abs() >= 0.05 {
        nodes.push(format!("volume={eff_preamp:.2}dB"));
    }
    for b in active_bands {
        let filter_name = match b.filter_type {
            EqFilterType::Peaking => "equalizer",
            EqFilterType::LowShelf => "lowshelf",
            EqFilterType::HighShelf => "highshelf",
        };
        nodes.push(format!(
            "{filter_name}=f={:.1}:t=q:w={:.3}:g={:.2}",
            b.freq_hz, b.q, b.gain_db
        ));
    }

    Some(format!("lavfi=[{}]", nodes.join(",")))
}

/// Human-friendly single-line summary for SignalPathPopover's DSP node.
pub fn describe_eq_for_signal_path(cfg: &EqConfig) -> Option<String> {
    if !cfg.enabled {
        return None;
    }
    let active = cfg.active_band_count();
    let eff_preamp = effective_preamp_db(cfg);
    if active == 0 && eff_preamp.abs() < 0.05 {
        return None;
    }
    let mut parts = vec![format!("参数 EQ · {}", cfg.preset_name)];
    if active > 0 {
        parts.push(format!("{active} 段生效"));
    }
    if eff_preamp.abs() >= 0.05 {
        parts.push(format!("前置 {eff_preamp:+.1} dB"));
    }
    Some(parts.join(" · "))
}

/// Convert Equalizer APO `BW Oct` (bandwidth in octaves) to quality factor `Q`.
fn bw_oct_to_q(bw_oct: f64) -> f64 {
    let bw = bw_oct.clamp(0.05, 8.0);
    let two_bw = 2.0_f64.powf(bw);
    let denom = (two_bw - 1.0).max(1e-6);
    (two_bw.sqrt() / denom).clamp(MIN_Q, MAX_Q)
}

/// Parse an Equalizer APO / AutoEQ `.txt` text block into a validated `EqConfig`.
///
/// Supported directives:
/// - `Preamp: -5.4 dB`
/// - `Filter N: ON|OFF PK|PEQ|LSC|LS|LSQ|HSC|HS|HSQ Fc <Hz> [Hz] Gain <dB> [dB] [Q <q> | BW Oct <bw>]`
pub fn parse_equalizer_apo_preset(
    raw: &str,
    preset_name: Option<&str>,
) -> Result<ApoImportResult, String> {
    if raw.len() > 256 * 1024 {
        return Err("预设文本过大（上限 256 KiB），请确认导入的是 Equalizer APO / AutoEQ 文本文件。".to_string());
    }

    let mut preamp_db: f64 = 0.0;
    let mut has_preamp = false;
    let mut bands: Vec<EqBand> = Vec::new();
    let mut skipped_lines = 0usize;
    let mut warnings: Vec<String> = Vec::new();

    for (line_idx, raw_line) in raw.lines().enumerate() {
        let stripped = raw_line.trim_start_matches('\u{feff}').trim();
        let line = match stripped.split_once('#') {
            Some((head, _)) => head.trim(),
            None => stripped,
        };
        if line.is_empty() {
            continue;
        }

        let lower = line.to_ascii_lowercase();
        if lower.starts_with("preamp:") {
            let val_part = line[7..].trim();
            if let Some(num) = parse_leading_f64(val_part) {
                preamp_db = num.clamp(MIN_PREAMP_DB, MAX_PREAMP_DB);
                has_preamp = true;
            } else {
                skipped_lines += 1;
                warnings.push(format!("第 {} 行 Preamp 数值无法识别，已忽略", line_idx + 1));
            }
            continue;
        }

        if lower.starts_with("filter") {
            let Some((_, rhs)) = line.split_once(':') else {
                skipped_lines += 1;
                continue;
            };
            let tokens: Vec<&str> = rhs.split_whitespace().collect();
            if tokens.len() < 2 {
                skipped_lines += 1;
                continue;
            }

            let mut idx = 0usize;
            let enabled = match tokens[idx].to_ascii_uppercase().as_str() {
                "ON" => {
                    idx += 1;
                    true
                }
                "OFF" => {
                    idx += 1;
                    false
                }
                _ => true,
            };
            if idx >= tokens.len() {
                skipped_lines += 1;
                continue;
            }

            let type_tok = tokens[idx].to_ascii_uppercase();
            idx += 1;
            let filter_type = match type_tok.as_str() {
                "PK" | "PEQ" => EqFilterType::Peaking,
                "LSC" | "LS" | "LSQ" => EqFilterType::LowShelf,
                "HSC" | "HS" | "HSQ" => EqFilterType::HighShelf,
                "NONE" => {
                    skipped_lines += 1;
                    continue;
                }
                other => {
                    skipped_lines += 1;
                    if warnings.len() < 6 {
                        warnings.push(format!(
                            "第 {} 行滤波器类型 {} 暂不支持，已跳过",
                            line_idx + 1,
                            other
                        ));
                    }
                    continue;
                }
            };

            let mut freq_hz: Option<f64> = None;
            let mut gain_db: Option<f64> = None;
            let mut q: Option<f64> = None;

            while idx < tokens.len() {
                let key = tokens[idx].to_ascii_uppercase();
                match key.as_str() {
                    "FC" => {
                        if let Some(val) = tokens.get(idx + 1).and_then(|s| parse_leading_f64(s)) {
                            freq_hz = Some(val);
                            idx += 2;
                            if tokens
                                .get(idx)
                                .is_some_and(|u| u.eq_ignore_ascii_case("hz"))
                            {
                                idx += 1;
                            }
                            continue;
                        }
                    }
                    "GAIN" => {
                        if let Some(val) = tokens.get(idx + 1).and_then(|s| parse_leading_f64(s)) {
                            gain_db = Some(val);
                            idx += 2;
                            if tokens
                                .get(idx)
                                .is_some_and(|u| u.eq_ignore_ascii_case("db"))
                            {
                                idx += 1;
                            }
                            continue;
                        }
                    }
                    "Q" => {
                        if let Some(val) = tokens.get(idx + 1).and_then(|s| parse_leading_f64(s)) {
                            q = Some(val);
                            idx += 2;
                            continue;
                        }
                    }
                    "BW" if tokens
                        .get(idx + 1)
                        .is_some_and(|u| u.eq_ignore_ascii_case("oct")) =>
                    {
                        if let Some(bw) = tokens.get(idx + 2).and_then(|s| parse_leading_f64(s)) {
                            q = Some(bw_oct_to_q(bw));
                            idx += 3;
                            continue;
                        }
                    }
                    _ => {}
                }
                idx += 1;
            }

            let (Some(f), Some(g)) = (freq_hz, gain_db) else {
                skipped_lines += 1;
                if warnings.len() < 6 {
                    warnings.push(format!("第 {} 行缺少 Fc 或 Gain 参数，已跳过", line_idx + 1));
                }
                continue;
            };

            if bands.len() >= MAX_EQ_BANDS {
                skipped_lines += 1;
                if warnings.len() < 6 {
                    warnings.push(format!(
                        "超出最大 {MAX_EQ_BANDS} 段限制，已忽略多余频段"
                    ));
                }
                continue;
            }

            let default_q = match filter_type {
                EqFilterType::Peaking => DEFAULT_Q,
                EqFilterType::LowShelf | EqFilterType::HighShelf => DEFAULT_SHELF_Q,
            };
            bands.push(
                EqBand {
                    enabled,
                    filter_type,
                    freq_hz: f,
                    gain_db: g,
                    q: q.unwrap_or(default_q),
                }
                .sanitize(),
            );
            continue;
        }

        // Non-filter Equalizer APO directives (Channel, GraphicEQ, Include...) are ignored softly.
        skipped_lines += 1;
    }

    if bands.is_empty() && !has_preamp {
        return Err(
            "未识别到有效的 Equalizer APO / AutoEQ 频段（示例：Preamp: -4.5 dB / Filter 1: ON PK Fc 105 Hz Gain 3.2 dB Q 0.71）。"
                .to_string(),
        );
    }

    let imported_filters = bands.len();
    if bands.is_empty() {
        bands = default_ten_bands();
    } else {
        bands.sort_by(|a, b| {
            a.freq_hz
                .partial_cmp(&b.freq_hz)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }

    let clean_name = preset_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("AutoEQ / APO 导入");

    let config = EqConfig {
        enabled: true,
        preset_id: "apo_import".to_string(),
        preset_name: clean_name.chars().take(64).collect(),
        preamp_db: round_to(preamp_db, 100.0),
        auto_preamp: !has_preamp,
        bands,
    }
    .sanitize();

    Ok(ApoImportResult {
        config,
        imported_filters,
        skipped_lines,
        warnings,
    })
}

fn parse_leading_f64(token: &str) -> Option<f64> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Strip trailing units like "Hz" or "dB" attached without spaces (e.g. "105Hz", "-4.2dB")
    let end = trimmed
        .char_indices()
        .find(|&(i, c)| !(c.is_ascii_digit() || c == '.' || ((c == '+' || c == '-') && i == 0)))
        .map(|(i, _)| i)
        .unwrap_or(trimmed.len());
    if end == 0 {
        return None;
    }
    let val = trimmed[..end].parse::<f64>().ok()?;
    val.is_finite().then_some(val)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_or_flat_eq_produces_bypass_af_chain() {
        let off = EqConfig::default();
        assert!(build_mpv_af_chain(&off).is_none());
        assert!(describe_eq_for_signal_path(&off).is_none());

        let flat_on = EqConfig {
            enabled: true,
            ..EqConfig::default()
        };
        assert!(build_mpv_af_chain(&flat_on).is_none());
    }

    #[test]
    fn active_eq_builds_valid_lavfi_chain_with_auto_headroom() {
        let mut cfg = EqConfig {
            enabled: true,
            preset_id: "bass_boost".to_string(),
            preset_name: "低频下潜".to_string(),
            preamp_db: 0.0,
            auto_preamp: true,
            bands: default_ten_bands(),
        };
        cfg.bands[0].gain_db = 5.0; // 31 Hz
        cfg.bands[1].gain_db = 4.0; // 62 Hz

        let peak = estimate_peak_boost_db(&cfg.bands);
        assert!(peak >= 5.0, "combined bass boost should reach at least 5 dB, got {peak}");

        let eff = effective_preamp_db(&cfg);
        assert!(eff <= -5.0, "auto_preamp must add negative headroom, got {eff}");

        let af = build_mpv_af_chain(&cfg).expect("active EQ must build lavfi chain");
        assert!(af.starts_with("lavfi=[volume=-"));
        assert!(af.contains("equalizer=f=31.0:t=q:w=1.410:g=5.00"));
        assert!(af.contains("equalizer=f=62.0:t=q:w=1.410:g=4.00"));
        assert!(!af.contains("f=1000.0"), "zero-gain bands should be omitted");

        let desc = describe_eq_for_signal_path(&cfg).unwrap();
        assert!(desc.contains("低频下潜"));
        assert!(desc.contains("2 段生效"));
    }

    #[test]
    fn parses_real_world_autoeq_equalizer_apo_text() {
        let sample = "\
# Sennheiser HD 650 AutoEQ
Preamp: -6.4 dB
Filter 1: ON LSC Fc 105 Hz Gain 5.8 dB Q 0.70
Filter 2: ON PK Fc 220 Hz Gain -2.1 dB Q 1.15
Filter 3: ON PK Fc 3450 Hz Gain 2.4 dB Q 2.60
Filter 4: ON HSC Fc 10000 Hz Gain 1.5 dB Q 0.70
Filter 5: OFF PK Fc 6000 Hz Gain -3.0 dB Q 4.00
Filter 6: ON PK Fc 800 Hz Gain 1.2 dB BW Oct 1.0
";
        let res = parse_equalizer_apo_preset(sample, Some("HD 650 AutoEQ")).unwrap();
        assert_eq!(res.imported_filters, 6);
        assert_eq!(res.skipped_lines, 0);
        assert!(res.config.enabled);
        assert_eq!(res.config.preset_id, "apo_import");
        assert_eq!(res.config.preset_name, "HD 650 AutoEQ");
        assert!((res.config.preamp_db - (-6.4)).abs() < 1e-6);
        assert!(!res.config.auto_preamp, "explicit Preamp in APO file is respected");
        assert_eq!(res.config.bands.len(), 6);
        assert_eq!(res.config.bands[0].filter_type, EqFilterType::LowShelf);
        assert_eq!(res.config.bands[0].freq_hz, 105.0);
        assert!(!res.config.bands[4].enabled);
        assert_eq!(res.config.bands[5].filter_type, EqFilterType::HighShelf);

        let af = build_mpv_af_chain(&res.config).unwrap();
        assert!(af.contains("volume=-6.40dB"));
        assert!(af.contains("lowshelf=f=105.0:t=q:w=0.700:g=5.80"));
        assert!(af.contains("highshelf=f=10000.0:t=q:w=0.700:g=1.50"));
        assert!(!af.contains("f=6000.0"), "OFF filter must not enter af chain");
    }

    #[test]
    fn rejects_empty_or_garbage_apo_text() {
        assert!(parse_equalizer_apo_preset("# only comment\n   ", None).is_err());
        assert!(parse_equalizer_apo_preset("hello world", None).is_err());
    }
}
