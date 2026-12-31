//! Real-time audio spectrum capture, DSP and lifecycle host.
//!
//! DSP follows the three owner-approved peak mappings from
//! `prototype/spectrum-peaks-demo.html` (`Linear AE` / `Power Peaks` / `Punch Peaks`):
//! - Analysis-copy time-domain conditioning: DC blocker -> 30 Hz 4th-order Butterworth HPF ->
//!   16 kHz 4th-order Butterworth LPF, per channel.
//! - 64 logarithmic bands (32 Hz–16 kHz). Three-speed Hann STFT lanes keep kick/bass needle-sharp
//!   while preserving snappy air transients: 8192-pt low (≤250 Hz), 4096-pt body (≤1.8 kHz),
//!   and a 2048-sample window zero-padded to 4096 for the high lane.
//! - Stereo complex packing `Z = L*w + i*R*w`, coherent amplitude calibration for full-scale
//!   sines, and anti-phase-safe power merging; mono is duplicated to both channels.
//! - Shared P90 reference taken from per-frame peaks after the fixed default EQ
//!   (Tilt 0 dB/oct + Bass Boost +7 dB, full 32–130 Hz, cosine fade to 0 dB at 320 Hz).
//! - `linear`: fixed default EQ + shared linear P90 reference + 0.02 gate + 0.86–0.92 soft top.
//! - `power` (default): live Tilt/Bass Boost → shared P90 reference → 0.30 power compression →
//!   Floor / Gamma → 0.86–0.92 soft top.
//! - `punch`: power mapping plus a per-band fast/slow positive envelope difference transient
//!   layer injected into remaining headroom; faster release than power.
//! - `release_ms` drives power/punch falling ballistics; `gain` scales sensitivity; optional
//!   3-tap `[0.10, 0.80, 0.10]` single-bar de-burring is applied after mode selection.
//! - Independent time-domain kick impact channel: 3 Butterworth bands + 1024-pt Hann SuperFlux,
//!   80 ms refractory, click branch gated by low-end presence → `K_fast`, `K_body`.
//!
//! Capture constraints (unchanged):
//! - Preferred mode: Windows 10 20348+ process-isolated WASAPI loopback (FurinaNCM's process
//!   tree only); graceful fallback to render-endpoint loopback; last resort `"fallback"` status.
//! - A single lightweight worker thread parks on a `Condvar` whenever capture is inactive
//!   (paused / window hidden / mode off / tray / shutdown): zero CPU, zero polling, zero IPC.

use std::f32::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize};

pub const NUM_BANDS: usize = 64;
/// Reference FFT size used by the radix-2 accuracy test (4096 @ 48 kHz = 11.72 Hz/bin).
pub const FFT_SIZE: usize = 4096;
/// Baseline 60 fps hop @ 48 kHz (~16.67 ms; derived from the actual sample rate).
pub const HOP_SIZE: usize = 800;
pub const MIN_FREQ_HZ: f32 = 32.0;
pub const MAX_FREQ_HZ: f32 = 16_000.0;
/// One emitted frame per 60 fps hop (~16 ms) for real 60 fps UI motion.
pub const EMIT_INTERVAL: Duration = Duration::from_millis(16);
pub const EMIT_EVENT: &str = "furina://audio-spectrum";

// Three-speed log-band STFT + fast SuperFlux transient FFT
pub const FFT_LOW_SIZE: usize = 8192; // 170.7 ms @ 48 kHz, 5.86 Hz/bin (Hann, low lane)
pub const FFT_MID_SIZE: usize = 4096; // 85.3 ms @ 48 kHz, 11.72 Hz/bin (Hann, body lane)
pub const FFT_HIGH_WINDOW_SIZE: usize = 2048; // 42.7 ms window, zero-padded to 4096 (air lane)
pub const FFT_HIGH_SIZE: usize = 4096;
pub const FFT_FLUX_SIZE: usize = 1024; // 21.3 ms @ 48 kHz (SuperFlux 40..150 Hz)
const RING_CAP: usize = 16384; // Power-of-two >= 8192 for fast bitmask indexing
const RING_MASK: usize = RING_CAP - 1;

// 4th-order Butterworth cascaded biquad Q values
const BUTTER4_Q1: f64 = 0.541196100146197;
const BUTTER4_Q2: f64 = 1.3065629648763766;

// Rolling shared-reference history (~8.5 s @ 60 fps) and SuperFlux P95 window.
const REF_HIST_LEN: usize = 512;
const FLUX_HIST_LEN: usize = 240; // ~4.0 s @ 60 fps (P95 SuperFlux normalization)

// Global silence gate: -62 dBFS (~0.0007943) sustained >= 120 ms
const SILENCE_RMS_THRESH: f32 = 0.0007943;
const SILENCE_HOLD_SECS: f32 = 0.120;

// ---- Peak mapping constants (strictly mirrored from spectrum-peaks-demo.html) ----
pub const SPECTRUM_GAMMA_MIN: f32 = 0.6;
pub const SPECTRUM_GAMMA_MAX: f32 = 3.2;
pub const SPECTRUM_GAMMA_DEFAULT: f32 = 1.85;
pub const SPECTRUM_FLOOR_MIN: f32 = 0.0;
pub const SPECTRUM_FLOOR_MAX: f32 = 0.30;
pub const SPECTRUM_FLOOR_DEFAULT: f32 = 0.08;
pub const SPECTRUM_TILT_MIN: f32 = -3.0;
pub const SPECTRUM_TILT_MAX: f32 = 4.0;
pub const SPECTRUM_TILT_DEFAULT: f32 = 0.0;
pub const SPECTRUM_BASS_BOOST_MIN: f32 = 0.0;
pub const SPECTRUM_BASS_BOOST_MAX: f32 = 14.0;
pub const SPECTRUM_BASS_BOOST_DEFAULT: f32 = 7.0;
pub const SPECTRUM_RELEASE_MIN_MS: f32 = 30.0;
pub const SPECTRUM_RELEASE_MAX_MS: f32 = 220.0;
pub const SPECTRUM_RELEASE_DEFAULT_MS: f32 = 75.0;
pub const SPECTRUM_GAIN_MIN: f32 = 0.6;
pub const SPECTRUM_GAIN_MAX: f32 = 2.4;
pub const SPECTRUM_GAIN_DEFAULT: f32 = 1.25;

const BASS_FULL_HZ: f32 = 130.0;
const BASS_FADE_HZ: f32 = 320.0;
const LOW_LANE_MAX_HZ: f32 = 250.0;
const BODY_LANE_MAX_HZ: f32 = 1_800.0;
const REF_PERCENTILE: f32 = 0.90;
const LIN_REF_TARGET: f32 = 0.90;
const POW_REF_TARGET: f32 = 1.00;
const REF_POWER: f32 = 0.30;
const SOFT_KNEE: f32 = 0.86;
const SOFT_CAP: f32 = 0.92;
/// Absolute safety ceiling after the mapped soft shoulder (identity for demo-range outputs).
const ABSOLUTE_CAP: f32 = 0.98;
const LINEAR_GATE: f32 = 0.02;
const LINEAR_SPAN: f32 = 0.98;
const PUNCH_TRANS_SCALE: f32 = 2.4;
const PUNCH_GAIN: f32 = 0.62;
const PUNCH_GATE_SPAN: f32 = 0.32;
const KICK_FAST_GAIN: f32 = 0.10;
const KICK_BODY_GAIN: f32 = 0.05;
pub const PEAK_HOLD_SECS: f32 = 0.140;

// ---------------------------------------------------------------------------
// Mode
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum SpectrumMode {
    Both,
    Cover,
    Bar,
    Off,
}

impl SpectrumMode {
    pub fn from_raw(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "both" => Self::Both,
            "cover" => Self::Cover,
            "bar" => Self::Bar,
            _ => Self::Off,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Both => "both",
            Self::Cover => "cover",
            Self::Bar => "bar",
            Self::Off => "off",
        }
    }

    pub fn is_enabled(self) -> bool {
        !matches!(self, Self::Off)
    }
}

/// Normalize any persisted/JS-supplied spectrum mode string (`"both"` | `"cover"` | `"bar"` | `"off"`).
pub fn sanitize_spectrum_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "both" => "both".to_string(),
        "cover" => "cover".to_string(),
        "bar" => "bar".to_string(),
        "off" => "off".to_string(),
        _ => "both".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Peak mapping parameters (owner-approved demo contract)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SpectrumAlgorithm {
    Linear,
    #[default]
    Power,
    Punch,
}

impl SpectrumAlgorithm {
    pub fn from_raw(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "linear" => Self::Linear,
            "punch" => Self::Punch,
            _ => Self::Power,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Linear => "linear",
            Self::Power => "power",
            Self::Punch => "punch",
        }
    }
}

fn deserialize_algorithm<'de, D>(deserializer: D) -> Result<SpectrumAlgorithm, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    Ok(SpectrumAlgorithm::from_raw(raw.as_deref().unwrap_or("")))
}

/// Normalize any persisted/JS-supplied algorithm string (`"linear"` | `"power"` | `"punch"`).
pub fn sanitize_spectrum_algorithm(raw: &str) -> String {
    SpectrumAlgorithm::from_raw(raw).as_str().to_string()
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SpectrumParams {
    #[serde(
        rename = "spectrum_algorithm",
        alias = "algorithm",
        deserialize_with = "deserialize_algorithm"
    )]
    pub algorithm: SpectrumAlgorithm,
    #[serde(rename = "spectrum_gamma", alias = "gamma")]
    pub gamma: f32,
    #[serde(rename = "spectrum_floor", alias = "floor")]
    pub floor: f32,
    #[serde(rename = "spectrum_tilt", alias = "tilt")]
    pub tilt: f32,
    #[serde(
        rename = "spectrum_bass_boost",
        alias = "bass_boost",
        alias = "bassBoost"
    )]
    pub bass_boost: f32,
    #[serde(
        rename = "spectrum_release_ms",
        alias = "release_ms",
        alias = "releaseMs",
        alias = "release"
    )]
    pub release_ms: f32,
    #[serde(rename = "spectrum_gain", alias = "gain")]
    pub gain: f32,
    #[serde(
        rename = "spectrum_smooth3tap",
        alias = "smooth3tap",
        alias = "smooth3"
    )]
    pub smooth3tap: bool,
}

impl Default for SpectrumParams {
    fn default() -> Self {
        Self {
            algorithm: SpectrumAlgorithm::Power,
            gamma: SPECTRUM_GAMMA_DEFAULT,
            floor: SPECTRUM_FLOOR_DEFAULT,
            tilt: SPECTRUM_TILT_DEFAULT,
            bass_boost: SPECTRUM_BASS_BOOST_DEFAULT,
            release_ms: SPECTRUM_RELEASE_DEFAULT_MS,
            gain: SPECTRUM_GAIN_DEFAULT,
            smooth3tap: false,
        }
    }
}

impl SpectrumParams {
    /// Clamp every slider into its contract range; non-finite values fall back to defaults.
    pub fn sanitize(mut self) -> Self {
        self.gamma = bounded_or_default(
            self.gamma,
            SPECTRUM_GAMMA_DEFAULT,
            SPECTRUM_GAMMA_MIN,
            SPECTRUM_GAMMA_MAX,
        );
        self.floor = bounded_or_default(
            self.floor,
            SPECTRUM_FLOOR_DEFAULT,
            SPECTRUM_FLOOR_MIN,
            SPECTRUM_FLOOR_MAX,
        );
        self.tilt = bounded_or_default(
            self.tilt,
            SPECTRUM_TILT_DEFAULT,
            SPECTRUM_TILT_MIN,
            SPECTRUM_TILT_MAX,
        );
        self.bass_boost = bounded_or_default(
            self.bass_boost,
            SPECTRUM_BASS_BOOST_DEFAULT,
            SPECTRUM_BASS_BOOST_MIN,
            SPECTRUM_BASS_BOOST_MAX,
        );
        self.release_ms = bounded_or_default(
            self.release_ms,
            SPECTRUM_RELEASE_DEFAULT_MS,
            SPECTRUM_RELEASE_MIN_MS,
            SPECTRUM_RELEASE_MAX_MS,
        );
        self.gain = bounded_or_default(
            self.gain,
            SPECTRUM_GAIN_DEFAULT,
            SPECTRUM_GAIN_MIN,
            SPECTRUM_GAIN_MAX,
        );
        self
    }
}

#[inline]
fn bounded_or_default(value: f32, default: f32, lo: f32, hi: f32) -> f32 {
    if value.is_finite() {
        value.clamp(lo, hi)
    } else {
        default
    }
}

// ---------------------------------------------------------------------------
// FFT (radix-2, in-place, no external crates)
// ---------------------------------------------------------------------------

/// Reusable radix-2 plan with precomputed bit-reversal and twiddle tables.
struct FftPlan {
    n: usize,
    bitrev: Vec<u32>,
    tw_re: Vec<f32>,
    tw_im: Vec<f32>,
}

impl FftPlan {
    fn new(n: usize) -> Self {
        debug_assert!(n >= 2 && n.is_power_of_two());
        let logn = n.trailing_zeros();
        let mut bitrev = vec![0u32; n];
        for (i, slot) in bitrev.iter_mut().enumerate() {
            let mut x = i as u32;
            let mut r = 0u32;
            for _ in 0..logn {
                r = (r << 1) | (x & 1);
                x >>= 1;
            }
            *slot = r;
        }
        let half = n / 2;
        let mut tw_re = Vec::with_capacity(half.max(1));
        let mut tw_im = Vec::with_capacity(half.max(1));
        for k in 0..half {
            let angle = -2.0 * std::f64::consts::PI * k as f64 / n as f64;
            tw_re.push(angle.cos() as f32);
            tw_im.push(angle.sin() as f32);
        }
        Self {
            n,
            bitrev,
            tw_re,
            tw_im,
        }
    }

    fn process_split(&self, re: &mut [f32], im: &mut [f32]) {
        let n = self.n;
        if re.len() < n || im.len() < n {
            return;
        }
        for i in 0..n {
            let j = self.bitrev[i] as usize;
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut len = 2usize;
        while len <= n {
            let half = len >> 1;
            let step = n / len;
            let mut start = 0usize;
            while start < n {
                for k in 0..half {
                    let tw_idx = k * step;
                    let wr = self.tw_re[tw_idx];
                    let wi = self.tw_im[tw_idx];
                    let ia = start + k;
                    let ib = ia + half;
                    let br = re[ib];
                    let bi = im[ib];
                    let vr = br * wr - bi * wi;
                    let vi = br * wi + bi * wr;
                    let ur = re[ia];
                    let ui = im[ia];
                    re[ia] = ur + vr;
                    im[ia] = ui + vi;
                    re[ib] = ur - vr;
                    im[ib] = ui - vi;
                }
                start += len;
            }
            len <<= 1;
        }
    }
}

/// In-place forward radix-2 Cooley–Tukey FFT. No-op when lengths mismatch or not power-of-two.
pub fn fft_radix2(re: &mut [f32], im: &mut [f32]) {
    let n = re.len().min(im.len());
    if n < 2 || !n.is_power_of_two() {
        return;
    }
    let plan = FftPlan::new(n);
    plan.process_split(&mut re[..n], &mut im[..n]);
}

// ---------------------------------------------------------------------------
// DSP helpers
// ---------------------------------------------------------------------------

#[inline]
fn exp_alpha(dt: f32, tau: f32) -> f32 {
    if tau <= 1e-5 {
        return 1.0;
    }
    (1.0 - (-dt / tau).exp()).clamp(0.0, 1.0)
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    if (edge1 - edge0).abs() < 1e-6 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn soft_top(u: f32, knee: f32, cap: f32) -> f32 {
    if u <= knee {
        u.max(0.0)
    } else {
        let span = (cap - knee).max(1e-4);
        knee + span * (1.0 - (-(u - knee) / span).exp())
    }
}

#[inline]
fn smooth01(x: f32) -> f32 {
    let t = x.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Smooth low shelf mask: 1.0 at 32–130 Hz, cosine fade 130→320 Hz, 0 above 320 Hz.
#[inline]
fn bass_boost_mask(freq_hz: f32) -> f32 {
    if freq_hz <= BASS_FULL_HZ || freq_hz.is_nan() {
        return 1.0;
    }
    if freq_hz >= BASS_FADE_HZ {
        return 0.0;
    }
    let t = (freq_hz - BASS_FULL_HZ) / (BASS_FADE_HZ - BASS_FULL_HZ);
    0.5 * (1.0 + (PI * t).cos())
}

/// Composite linear EQ gain (Tilt in dB/oct relative to 32 Hz + Bass Boost low shelf in dB).
#[inline]
fn eq_gain_lin(freq_hz: f32, tilt_db_per_oct: f32, bass_boost_db: f32) -> f32 {
    let oct = (freq_hz.max(1e-6) / MIN_FREQ_HZ).log2();
    10.0f32.powf((tilt_db_per_oct * oct + bass_boost_db * bass_boost_mask(freq_hz)) / 20.0)
}

/// Interpolated percentile matching the demo's `rank = pct * (n - 1)` lookup.
fn percentile_interpolated(vals: &[f32], scratch: &mut [f32], pct: f32) -> f32 {
    let n = vals.len();
    if n == 0 {
        return 0.0;
    }
    let dst = &mut scratch[..n];
    dst.copy_from_slice(vals);
    dst.sort_unstable_by(|a, b| a.total_cmp(b));
    let rank = ((n - 1) as f32 * pct.clamp(0.0, 1.0)).max(0.0);
    let r0 = (rank.floor() as usize).min(n - 1);
    let r1 = (r0 + 1).min(n - 1);
    dst[r0] + (dst[r1] - dst[r0]) * (rank - r0 as f32)
}

#[inline]
fn approach(prev: f32, target: f32, attack_alpha: f32, release_alpha: f32) -> f32 {
    prev + (target - prev) * if target > prev { attack_alpha } else { release_alpha }
}

/// 1st-order DC blocker: y[n] = x[n] - x[n-1] + r * y[n-1] (~7.64 Hz @ 48 kHz).
#[derive(Clone, Copy)]
struct DcBlocker {
    r: f64,
    prev_x: f64,
    prev_y: f64,
}

impl DcBlocker {
    fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000) as f64;
        let r = (-2.0 * std::f64::consts::PI * 7.64 / sr).exp();
        Self {
            r,
            prev_x: 0.0,
            prev_y: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = x - self.prev_x + self.r * self.prev_y;
        self.prev_x = x;
        self.prev_y = y;
        y
    }
}

/// Direct Form II Transposed 2nd-order biquad (f64 precision for low-frequency stability).
#[derive(Clone, Copy)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn highpass(sample_rate: u32, cutoff_hz: f64, q: f64) -> Self {
        let sr = sample_rate.max(8_000) as f64;
        let fc = cutoff_hz.clamp(5.0, sr * 0.45);
        let w0 = 2.0 * std::f64::consts::PI * fc / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w0) * 0.5) / a0,
            b1: (-(1.0 + cos_w0)) / a0,
            b2: ((1.0 + cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn lowpass(sample_rate: u32, cutoff_hz: f64, q: f64) -> Self {
        let sr = sample_rate.max(8_000) as f64;
        let fc = cutoff_hz.clamp(5.0, sr * 0.45);
        let w0 = 2.0 * std::f64::consts::PI * fc / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) * 0.5) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// 4th-order Butterworth cascaded filter pair (Q = 0.5412, Q = 1.3066).
#[derive(Clone, Copy)]
struct Butterworth4 {
    s1: Biquad,
    s2: Biquad,
}

impl Butterworth4 {
    fn highpass(sr: u32, fc: f64) -> Self {
        Self {
            s1: Biquad::highpass(sr, fc, BUTTER4_Q1),
            s2: Biquad::highpass(sr, fc, BUTTER4_Q2),
        }
    }

    fn lowpass(sr: u32, fc: f64) -> Self {
        Self {
            s1: Biquad::lowpass(sr, fc, BUTTER4_Q1),
            s2: Biquad::lowpass(sr, fc, BUTTER4_Q2),
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        self.s2.process(self.s1.process(x))
    }
}

/// Per-channel analysis conditioning: DC blocker -> 30 Hz 4th-order HPF -> 16 kHz 4th-order LPF.
#[derive(Clone, Copy)]
struct ChannelConditioner {
    dc: DcBlocker,
    hpf: Butterworth4,
    lpf: Butterworth4,
}

impl ChannelConditioner {
    fn new(sr: u32) -> Self {
        let lpf_cut = 16_000.0f64.min(sr.max(8_000) as f64 * 0.44);
        Self {
            dc: DcBlocker::new(sr),
            hpf: Butterworth4::highpass(sr, 30.0),
            lpf: Butterworth4::lowpass(sr, lpf_cut),
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let d = self.dc.process(x as f64);
        let h = self.hpf.process(d);
        self.lpf.process(h) as f32
    }
}

/// Time-domain 4th-order Butterworth bandpass + fast peak-captured RMS envelope + asymmetric slow ref.
#[derive(Clone, Copy)]
struct KickBandBranch {
    hpf: Butterworth4,
    lpf: Butterworth4,
    env_sq: f64,
    env_alpha: f64,
    slow_ref: f32,
    theta_db: f32,
    range_db: f32,
}

impl KickBandBranch {
    fn new(sr: u32, f_lo: f64, f_hi: f64, env_tau_s: f64, theta_db: f32, range_db: f32) -> Self {
        let sr_f = sr.max(8_000) as f64;
        Self {
            hpf: Butterworth4::highpass(sr, f_lo),
            lpf: Butterworth4::lowpass(sr, f_hi.min(sr_f * 0.44)),
            env_sq: 0.0,
            env_alpha: 1.0 - (-1.0 / (env_tau_s * sr_f)).exp(),
            slow_ref: 0.015,
            theta_db,
            range_db,
        }
    }

    #[inline]
    fn step_sample(&mut self, x: f64) -> f64 {
        let bp = self.lpf.process(self.hpf.process(x));
        self.env_sq += self.env_alpha * (bp * bp - self.env_sq);
        self.env_sq
    }

    fn compute_contrast(&mut self, batch_peak_sq: f64, dt: f32) -> f32 {
        let e = batch_peak_sq.sqrt() as f32;
        // Asymmetric slow reference: slow up (0.90 s) so kick spikes outrun it;
        // faster down (0.30 s) so quiet breaks re-arm the next beat cleanly.
        let tau = if e > self.slow_ref { 0.90 } else { 0.30 };
        self.slow_ref += (e - self.slow_ref) * exp_alpha(dt, tau);
        let ref_v = self.slow_ref.max(0.008);
        let db_ratio = 20.0 * ((e + 1e-6) / ref_v).log10();
        let level_gate = smoothstep(0.004, 0.016, e);
        ((db_ratio - self.theta_db) / self.range_db).clamp(0.0, 1.0) * level_gate
    }

    fn decay_silence(&mut self, dt: f32) {
        self.env_sq *= (-dt as f64 / 0.020).exp();
        self.slow_ref = (self.slow_ref * (-dt / 0.30).exp()).max(0.010);
    }
}

#[derive(Clone, Copy)]
struct BandSpec {
    center_hz: f32,
    /// 0 = 8192-pt low lane, 1 = 4096-pt body lane, 2 = 2048-window/4096-FFT air lane.
    lane: u8,
    bin_lo: usize,
    bin_hi: usize,
    interp: bool,
    k0: usize,
    frac: f32,
    /// Low tonal bands (≤250 Hz) use the strongest bin; wider bands integrate RMS energy.
    energy: bool,
    /// Fixed default EQ for the shared P90 reference (Tilt 0, Bass +7 dB).
    eq_fixed: f32,
    // Kick K_body / K_fast injection weight (diagnostic metadata; kick channel stays independent)
    kick_weight: f32,
    // Peak cap ballistics
    tau_trail: f32,
    peak_gravity: f32,
}

struct BandPlan {
    specs: [BandSpec; NUM_BANDS],
    low_band_count: usize,
    body_band_count: usize,
    max_bin_low: usize,
    max_bin_mid: usize,
    max_bin_high: usize,
}

fn make_band_range(
    edge_lo: f32,
    edge_hi: f32,
    center_hz: f32,
    df: f32,
    max_bin: usize,
) -> (usize, usize, bool, usize, f32) {
    let lo_f = (edge_lo / df - 1e-9).ceil().max(1.0);
    let hi_f = (edge_hi / df + 1e-9).floor().min(max_bin as f32);
    if lo_f <= hi_f && lo_f <= max_bin as f32 {
        (lo_f as usize, hi_f as usize, false, 0, 0.0)
    } else {
        let kf = (center_hz / df).clamp(1.0, (max_bin.saturating_sub(1)).max(1) as f32);
        let k0 = kf.floor() as usize;
        (1, 1, true, k0.min(max_bin.saturating_sub(1)), kf - k0 as f32)
    }
}

fn build_band_plan(sample_rate: u32) -> BandPlan {
    let sr = sample_rate.max(8_000) as f32;
    let max_hz = MAX_FREQ_HZ
        .min(sr * 0.475)
        .max(MIN_FREQ_HZ + 200.0);
    let ratio = max_hz / MIN_FREQ_HZ;
    let mut edges = [0.0f32; NUM_BANDS + 1];
    let mut centers = [0.0f32; NUM_BANDS];
    for (i, edge) in edges.iter_mut().enumerate() {
        *edge = MIN_FREQ_HZ * ratio.powf(i as f32 / NUM_BANDS as f32);
    }
    for b in 0..NUM_BANDS {
        centers[b] = (edges[b] * edges[b + 1]).sqrt();
    }

    let low_band_count = centers.iter().filter(|&&f| f <= LOW_LANE_MAX_HZ).count();
    let body_band_count = centers.iter().filter(|&&f| f <= BODY_LANE_MAX_HZ).count();
    let df_low = sr / FFT_LOW_SIZE as f32;
    let df_mid = sr / FFT_MID_SIZE as f32;
    let df_high = sr / FFT_HIGH_SIZE as f32;
    let max_bin_low = (FFT_LOW_SIZE / 2 - 1)
        .min(2usize.max((edges[low_band_count] / df_low).ceil() as usize + 2));
    let max_bin_mid = (FFT_MID_SIZE / 2 - 1)
        .min(2usize.max((edges[body_band_count] / df_mid).ceil() as usize + 2));
    let max_bin_high = (FFT_HIGH_SIZE / 2 - 1)
        .min(2usize.max((max_hz / df_high).floor() as usize));

    let placeholder = BandSpec {
        center_hz: 100.0,
        lane: 0,
        bin_lo: 1,
        bin_hi: 1,
        interp: false,
        k0: 0,
        frac: 0.0,
        energy: false,
        eq_fixed: 1.0,
        kick_weight: 0.0,
        tau_trail: 0.210,
        peak_gravity: 6.4,
    };
    let mut specs = [placeholder; NUM_BANDS];
    for (b, spec) in specs.iter_mut().enumerate() {
        let center_hz = centers[b];
        let (lane, df, max_bin) = if b < low_band_count {
            (0u8, df_low, max_bin_low)
        } else if b < body_band_count {
            (1u8, df_mid, max_bin_mid)
        } else {
            (2u8, df_high, max_bin_high)
        };
        let (bin_lo, bin_hi, interp, k0, frac) =
            make_band_range(edges[b], edges[b + 1], center_hz, df, max_bin);
        let kick_weight = if center_hz < 100.0 {
            1.0
        } else if center_hz < 200.0 {
            0.60
        } else if center_hz < 400.0 {
            0.25
        } else {
            0.0
        };
        *spec = BandSpec {
            center_hz,
            lane,
            bin_lo,
            bin_hi,
            interp,
            k0,
            frac,
            energy: b >= low_band_count,
            eq_fixed: eq_gain_lin(center_hz, 0.0, SPECTRUM_BASS_BOOST_DEFAULT),
            kick_weight,
            tau_trail: if center_hz < 180.0 { 0.180 } else { 0.210 },
            peak_gravity: if center_hz < 180.0 { 7.6 } else { 6.4 },
        };
    }

    BandPlan {
        specs,
        low_band_count,
        body_band_count,
        max_bin_low,
        max_bin_mid,
        max_bin_high,
    }
}

fn band_amplitude(spec: &BandSpec, amp: &[f32]) -> f32 {
    if spec.interp {
        if amp.len() < 2 {
            return 0.0;
        }
        let k0 = spec.k0.min(amp.len() - 2);
        let a = amp[k0];
        let b = amp[k0 + 1];
        (a + (b - a) * spec.frac).max(0.0)
    } else {
        let hi = spec.bin_hi.min(amp.len().saturating_sub(1));
        let lo = spec.bin_lo.min(hi.max(1));
        if lo > hi {
            return 0.0;
        }
        if spec.energy {
            let mut power = 0.0f32;
            for &v in &amp[lo..=hi] {
                power += v * v;
            }
            power.sqrt()
        } else {
            let mut peak = 0.0f32;
            for &v in &amp[lo..=hi] {
                if v > peak {
                    peak = v;
                }
            }
            peak
        }
    }
}

fn smooth3tap(values: &[f32; NUM_BANDS]) -> [f32; NUM_BANDS] {
    let mut out = [0.0f32; NUM_BANDS];
    out[0] = values[0] * 0.9 + values[1] * 0.1;
    for b in 1..NUM_BANDS - 1 {
        out[b] = values[b - 1] * 0.1 + values[b] * 0.8 + values[b + 1] * 0.1;
    }
    out[NUM_BANDS - 1] = values[NUM_BANDS - 1] * 0.9 + values[NUM_BANDS - 2] * 0.1;
    out
}

/// Single-FFT stereo coherent amplitude: pack `Z[n] = L[n]*w[n] + i*R[n]*w[n]`.
/// `amp[k] = sqrt(|Z[k]|^2 + |Z[N-k]|^2) / sum(w)`, which preserves anti-phase energy and reads
/// a full-scale sine's amplitude for both lanes. `window.len()` may be shorter than the FFT
/// (air lane: 2048-sample Hann zero-padded to 4096).
#[allow(clippy::too_many_arguments)]
fn stereo_amp_fft(
    plan: &FftPlan,
    window: &[f32],
    window_sum: f32,
    fft_n: usize,
    ring_l: &[f32],
    ring_r: &[f32],
    ring_pos: usize,
    re: &mut [f32],
    im: &mut [f32],
    out_amp: &mut [f32],
    max_bin: usize,
) {
    let n = window.len().min(fft_n);
    let start = ring_pos.wrapping_sub(n) & RING_MASK;
    for i in 0..n {
        let idx = (start + i) & RING_MASK;
        let w = window[i];
        re[i] = ring_l[idx] * w;
        im[i] = ring_r[idx] * w;
    }
    for i in n..fft_n {
        re[i] = 0.0;
        im[i] = 0.0;
    }
    plan.process_split(&mut re[..fft_n], &mut im[..fft_n]);

    let inv_sum = 1.0 / window_sum.max(1e-6);
    let max_k = max_bin.min(fft_n / 2 - 1).min(out_amp.len() - 1);
    for k in 1..=max_k {
        let a = re[k] * re[k] + im[k] * im[k];
        let nk = fft_n - k;
        let b = re[nk] * re[nk] + im[nk] * im[nk];
        out_amp[k] = (a + b).sqrt() * inv_sum;
    }
}

// ---------------------------------------------------------------------------
// DSP processor
// ---------------------------------------------------------------------------

pub struct SpectrumProcessor {
    sample_rate: u32,
    hop_len: usize,
    hop_accum: usize,
    params: SpectrumParams,

    fft_low: FftPlan,
    fft_mid: FftPlan,
    fft_high: FftPlan,
    fft_flux: FftPlan,
    win_low: Vec<f32>,
    win_mid: Vec<f32>,
    win_high: Vec<f32>,
    win_flux: Vec<f32>,
    sum_win_low: f32,
    sum_win_mid: f32,
    sum_win_high: f32,
    norm_flux_amp: f32,

    ring_l: Vec<f32>,
    ring_r: Vec<f32>,
    ring_pos: usize,
    scratch_low_re: Vec<f32>,
    scratch_low_im: Vec<f32>,
    scratch_mid_re: Vec<f32>,
    scratch_mid_im: Vec<f32>,
    scratch_high_re: Vec<f32>,
    scratch_high_im: Vec<f32>,
    scratch_flux_re: Vec<f32>,
    scratch_flux_im: Vec<f32>,
    amp_low: Vec<f32>,
    amp_mid: Vec<f32>,
    amp_high: Vec<f32>,
    max_bin_low: usize,
    max_bin_mid: usize,
    max_bin_high: usize,
    flux_prev_log: Vec<f32>,
    flux_lo_bin: usize,
    flux_hi_bin: usize,
    band_specs: [BandSpec; NUM_BANDS],
    low_band_count: usize,
    body_band_count: usize,

    // Pipeline 1: stereo audio pre-conditioning (analysis copy only)
    cond_l: ChannelConditioner,
    cond_r: ChannelConditioner,

    // Per-hop accumulated time-domain kick observables
    hop_energy_acc: f32,
    hop_peak_sub_sq: f64,
    hop_peak_punch_sq: f64,
    hop_peak_click_sq: f64,

    // Shared P90 reference history + per-mode envelope state (all modes advance concurrently so
    // hot algorithm switches are immediate and glitch-free).
    ref_hist: [f32; REF_HIST_LEN],
    ref_hist_pos: usize,
    ref_hist_count: usize,
    last_ref_peak: f32,
    env_lin: [f32; NUM_BANDS],
    env_fast: [f32; NUM_BANDS],
    env_slow: [f32; NUM_BANDS],
    env_pow: [f32; NUM_BANDS],
    env_punch: [f32; NUM_BANDS],
    last_amp: [f32; NUM_BANDS],
    last_calibrated_db: [f32; NUM_BANDS],

    // Pipeline 2: independent low-frequency kick impact channel (K_fast, K_body)
    kick_sub: KickBandBranch,
    kick_punch: KickBandBranch,
    kick_click: KickBandBranch,
    flux_hist: [f32; FLUX_HIST_LEN],
    flux_hist_pos: usize,
    flux_hist_count: usize,
    k_fast: f32,
    k_body: f32,
    beat_refractory: f32,
    beat_armed: bool,

    // Global 20 ms RMS silence gate
    rms_20ms_sq: f32,
    silence_hold_secs: f32,
    silence_gate_gain: f32,
    silence_secs: f32,

    // Output state
    bands: [f32; NUM_BANDS],
    peaks: [f32; NUM_BANDS],
    peak_vel: [f32; NUM_BANDS],
    peak_hang: [f32; NUM_BANDS],
    trails: [f32; NUM_BANDS],
}

impl SpectrumProcessor {
    pub fn new(sample_rate: u32) -> Self {
        Self::new_with_params(sample_rate, SpectrumParams::default())
    }

    pub fn new_with_params(sample_rate: u32, params: SpectrumParams) -> Self {
        let sr = sample_rate.max(8_000);
        let params = params.sanitize();
        let fft_low = FftPlan::new(FFT_LOW_SIZE);
        let fft_mid = FftPlan::new(FFT_MID_SIZE);
        let fft_high = FftPlan::new(FFT_HIGH_SIZE);
        let fft_flux = FftPlan::new(FFT_FLUX_SIZE);

        let hann = |len: usize| -> (Vec<f32>, f32) {
            let mut w = Vec::with_capacity(len);
            let mut sum = 0.0f32;
            for i in 0..len {
                let phi = (2.0 * PI * i as f32) / len as f32;
                let v = 0.5 * (1.0 - phi.cos());
                w.push(v);
                sum += v;
            }
            (w, sum)
        };
        let (win_low, sum_win_low) = hann(FFT_LOW_SIZE);
        let (win_mid, sum_win_mid) = hann(FFT_MID_SIZE);
        let (win_high, sum_win_high) = hann(FFT_HIGH_WINDOW_SIZE);
        let (win_flux, s1_flux) = hann(FFT_FLUX_SIZE);
        let norm_flux_amp = 2.0 / s1_flux.max(1.0);

        let df_flux = sr as f32 / FFT_FLUX_SIZE as f32;
        let flux_lo_bin = ((40.0 / df_flux).floor() as usize).clamp(1, FFT_FLUX_SIZE / 2 - 4);
        let flux_hi_bin =
            ((150.0 / df_flux).ceil() as usize).clamp(flux_lo_bin + 1, FFT_FLUX_SIZE / 2 - 2);

        let hop_len = (sr as usize / 60).max(1);
        let plan = build_band_plan(sr);
        let max_bin_low = plan.max_bin_low;
        let max_bin_mid = plan.max_bin_mid;
        let max_bin_high = plan.max_bin_high;

        Self {
            sample_rate: sr,
            hop_len,
            hop_accum: 0,
            params,
            fft_low,
            fft_mid,
            fft_high,
            fft_flux,
            win_low,
            win_mid,
            win_high,
            win_flux,
            sum_win_low,
            sum_win_mid,
            sum_win_high,
            norm_flux_amp,
            ring_l: vec![0.0; RING_CAP],
            ring_r: vec![0.0; RING_CAP],
            ring_pos: 0,
            scratch_low_re: vec![0.0; FFT_LOW_SIZE],
            scratch_low_im: vec![0.0; FFT_LOW_SIZE],
            scratch_mid_re: vec![0.0; FFT_MID_SIZE],
            scratch_mid_im: vec![0.0; FFT_MID_SIZE],
            scratch_high_re: vec![0.0; FFT_HIGH_SIZE],
            scratch_high_im: vec![0.0; FFT_HIGH_SIZE],
            scratch_flux_re: vec![0.0; FFT_FLUX_SIZE],
            scratch_flux_im: vec![0.0; FFT_FLUX_SIZE],
            amp_low: vec![0.0; max_bin_low + 1],
            amp_mid: vec![0.0; max_bin_mid + 1],
            amp_high: vec![0.0; max_bin_high + 1],
            max_bin_low,
            max_bin_mid,
            max_bin_high,
            flux_prev_log: vec![0.0; FFT_FLUX_SIZE / 2],
            flux_lo_bin,
            flux_hi_bin,
            band_specs: plan.specs,
            low_band_count: plan.low_band_count,
            body_band_count: plan.body_band_count,
            cond_l: ChannelConditioner::new(sr),
            cond_r: ChannelConditioner::new(sr),
            hop_energy_acc: 0.0,
            hop_peak_sub_sq: 0.0,
            hop_peak_punch_sq: 0.0,
            hop_peak_click_sq: 0.0,
            ref_hist: [0.0; REF_HIST_LEN],
            ref_hist_pos: 0,
            ref_hist_count: 0,
            last_ref_peak: 1.0,
            env_lin: [0.0; NUM_BANDS],
            env_fast: [0.0; NUM_BANDS],
            env_slow: [0.0; NUM_BANDS],
            env_pow: [0.0; NUM_BANDS],
            env_punch: [0.0; NUM_BANDS],
            last_amp: [0.0; NUM_BANDS],
            last_calibrated_db: [-120.0; NUM_BANDS],
            kick_sub: KickBandBranch::new(sr, 45.0, 95.0, 0.009, 2.0, 8.0),
            kick_punch: KickBandBranch::new(sr, 95.0, 180.0, 0.008, 2.5, 7.0),
            kick_click: KickBandBranch::new(sr, 2_000.0, 5_000.0, 0.003, 3.0, 8.0),
            flux_hist: [0.0; FLUX_HIST_LEN],
            flux_hist_pos: 0,
            flux_hist_count: 0,
            k_fast: 0.0,
            k_body: 0.0,
            beat_refractory: 0.0,
            beat_armed: true,
            rms_20ms_sq: 0.0,
            silence_hold_secs: SILENCE_HOLD_SECS,
            silence_gate_gain: 0.0,
            silence_secs: 2.5,
            bands: [0.0; NUM_BANDS],
            peaks: [0.0; NUM_BANDS],
            peak_vel: [0.0; NUM_BANDS],
            peak_hang: [0.0; NUM_BANDS],
            trails: [0.0; NUM_BANDS],
        }
    }

    /// Hot-update the active peak mapping. Every slider is sanitized before it can affect DSP.
    pub fn set_params(&mut self, params: SpectrumParams) -> SpectrumParams {
        self.params = params.sanitize();
        self.params
    }

    pub fn params(&self) -> SpectrumParams {
        self.params
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Feed mono samples (compatibility entry): duplicated to L/R, preserving the old signature.
    /// Returns how many analysis frames were computed.
    pub fn push_samples(&mut self, samples: &[f32]) -> u32 {
        self.push_stereo_internal(samples, samples).0
    }

    /// Feed stereo PCM samples. Returns how many analysis frames were computed.
    pub fn push_stereo_samples(&mut self, left: &[f32], right: &[f32]) -> u32 {
        self.push_stereo_internal(left, right).0
    }

    /// Stereo entry returning `(audible, rms)` mirroring lumen-bar's capture API.
    #[allow(dead_code)]
    pub fn push_stereo_samples_with_rms(&mut self, left: &[f32], right: &[f32]) -> (bool, f32) {
        let (_, rms, audible) = self.push_stereo_internal(left, right);
        (audible, rms)
    }

    fn push_stereo_internal(&mut self, left: &[f32], right: &[f32]) -> (u32, f32, bool) {
        let len = left.len().min(right.len());
        if len == 0 {
            return (0, 0.0, false);
        }
        let rms_alpha = 1.0 - (-1.0 / (0.020 * self.sample_rate as f32)).exp();
        let mut computed = 0u32;
        let mut audible_any = false;
        let mut total_energy = 0.0f32;
        let mut offset = 0usize;

        while offset < len {
            let remaining = self.hop_len - self.hop_accum;
            let take = remaining.min(len - offset);
            let end = offset + take;

            for i in offset..end {
                let sl = if left[i].is_finite() {
                    left[i].clamp(-2.0, 2.0)
                } else {
                    0.0
                };
                let sr_s = if right[i].is_finite() {
                    right[i].clamp(-2.0, 2.0)
                } else {
                    0.0
                };

                let cl = self.cond_l.process(sl);
                let cr = self.cond_r.process(sr_s);
                self.ring_l[self.ring_pos] = cl;
                self.ring_r[self.ring_pos] = cr;
                self.ring_pos = (self.ring_pos + 1) & RING_MASK;

                let p_inst = 0.5 * (cl * cl + cr * cr);
                self.hop_energy_acc += p_inst;
                self.rms_20ms_sq += rms_alpha * (p_inst - self.rms_20ms_sq);

                // Independent time-domain kick branches (never go through 4096/8192 FFT or
                // slow AGC). Kick drums sit center-mono; fall back to L if L/R are anti-phase.
                let mono_sum = 0.5 * (cl as f64 + cr as f64);
                let kick_in = if mono_sum * mono_sum < 0.1 * (p_inst as f64) {
                    cl as f64
                } else {
                    mono_sum
                };
                let s_sq = self.kick_sub.step_sample(kick_in);
                let p_sq = self.kick_punch.step_sample(kick_in);
                let c_sq = self.kick_click.step_sample(kick_in);
                if s_sq > self.hop_peak_sub_sq {
                    self.hop_peak_sub_sq = s_sq;
                }
                if p_sq > self.hop_peak_punch_sq {
                    self.hop_peak_punch_sq = p_sq;
                }
                if c_sq > self.hop_peak_click_sq {
                    self.hop_peak_click_sq = c_sq;
                }
            }

            self.hop_accum += take;
            offset = end;
            if self.hop_accum < self.hop_len {
                break;
            }

            // ---- Finalize one analysis hop (60 fps baseline) ----
            let dt_raw = self.hop_len as f32 / self.sample_rate as f32;
            let dt = dt_raw.clamp(0.004, 0.033);
            let energy_acc = std::mem::replace(&mut self.hop_energy_acc, 0.0);
            total_energy += energy_acc;
            let peak_sub_sq = std::mem::replace(&mut self.hop_peak_sub_sq, 0.0);
            let peak_punch_sq = std::mem::replace(&mut self.hop_peak_punch_sq, 0.0);
            let peak_click_sq = std::mem::replace(&mut self.hop_peak_click_sq, 0.0);
            self.hop_accum = 0;

            let rms = (energy_acc / self.hop_len as f32).sqrt();
            let rms_20ms = self.rms_20ms_sq.sqrt();

            // Global silence gate: -62 dBFS sustained >= 120 ms → decay to strict 0.
            if rms_20ms < SILENCE_RMS_THRESH && rms < SILENCE_RMS_THRESH {
                self.silence_hold_secs = (self.silence_hold_secs + dt_raw).min(10.0);
                if self.silence_hold_secs >= SILENCE_HOLD_SECS {
                    self.silence_secs = (self.silence_secs + dt_raw).min(30.0);
                    self.decay_step(dt, rms);
                    continue;
                }
            } else {
                self.silence_hold_secs = 0.0;
                self.silence_secs = 0.0;
            }

            // Smoothly re-open the silence gate on audio resumption.
            self.silence_gate_gain += (1.0 - self.silence_gate_gain) * exp_alpha(dt, 0.015);

            // Independent kick impact (time-domain 3-band + 1024-pt SuperFlux).
            let c_sub = self.kick_sub.compute_contrast(peak_sub_sq, dt);
            let c_punch = self.kick_punch.compute_contrast(peak_punch_sq, dt);
            let c_click = self.kick_click.compute_contrast(peak_click_sq, dt);
            let c_flux = self.compute_superflux();
            self.update_kick_impact(c_sub, c_punch, c_click, c_flux, dt);

            // Main 64-band logarithmic three-speed STFT + approved peak mapping.
            self.compute_spectrum_frame(dt);
            computed += 1;
            audible_any = true;
        }

        let rms_total = (total_energy / len as f32).sqrt();
        let audible = audible_any || rms_total >= SILENCE_RMS_THRESH;
        (computed, rms_total, audible)
    }

    /// Advance zero-padded silence (e.g. pause / WASAPI gap > 25 ms).
    #[allow(dead_code)]
    pub fn step_silence(&mut self) {
        self.step_silence_with_dt(0.016667);
    }

    /// Advance silence by `dt_raw` seconds: zero-pad the ring so stale tail frames never freeze
    /// inside FFT windows, advance the silence gate, and decay output smoothly to strict zero.
    pub fn step_silence_with_dt(&mut self, dt_raw: f32) {
        let dt = dt_raw.clamp(0.004, 0.033);
        let zero_samples = ((self.sample_rate as f32 * dt).round() as usize).min(2048);
        for _ in 0..zero_samples {
            self.ring_l[self.ring_pos] = 0.0;
            self.ring_r[self.ring_pos] = 0.0;
            self.ring_pos = (self.ring_pos + 1) & RING_MASK;
        }
        self.hop_accum = 0;
        self.hop_energy_acc = 0.0;
        self.hop_peak_sub_sq = 0.0;
        self.hop_peak_punch_sq = 0.0;
        self.hop_peak_click_sq = 0.0;
        self.rms_20ms_sq *= (-dt / 0.020).exp();
        self.silence_hold_secs = (self.silence_hold_secs + dt_raw).min(10.0);
        self.silence_secs = (self.silence_secs + dt_raw).min(30.0);
        self.decay_step(dt, 0.0);
    }

    #[allow(dead_code)]
    pub fn is_fully_settled_silent(&self) -> bool {
        self.silence_secs > 2.0
            && self.k_fast == 0.0
            && self.k_body == 0.0
            && self.bands.iter().all(|&v| v == 0.0)
            && self.peaks.iter().all(|&v| v == 0.0)
            && self.trails.iter().all(|&v| v == 0.0)
    }

    fn decay_step(&mut self, dt: f32, rms: f32) {
        // Release to strict 0 within ~300 ms after the silence gate engages.
        self.silence_gate_gain *= (-dt / 0.045).exp();
        let band_mul = (-dt / 0.052).exp();
        let env_mul = (-dt / 0.052).exp();
        let trail_mul = (-dt / 0.110).exp();
        for i in 0..NUM_BANDS {
            self.bands[i] *= band_mul;
            if self.bands[i] < 0.002 {
                self.bands[i] = 0.0;
            }
            self.env_lin[i] *= env_mul;
            self.env_fast[i] *= env_mul;
            self.env_slow[i] *= env_mul;
            self.env_pow[i] *= env_mul;
            self.env_punch[i] *= env_mul;
            if self.env_lin[i] < 0.0005 {
                self.env_lin[i] = 0.0;
            }
            if self.env_fast[i] < 0.0005 {
                self.env_fast[i] = 0.0;
            }
            if self.env_slow[i] < 0.0005 {
                self.env_slow[i] = 0.0;
            }
            if self.env_pow[i] < 0.0005 {
                self.env_pow[i] = 0.0;
            }
            if self.env_punch[i] < 0.0005 {
                self.env_punch[i] = 0.0;
            }
            if self.peak_hang[i] > 0.0 {
                self.peak_hang[i] = (self.peak_hang[i] - dt).max(0.0);
            } else {
                self.peak_vel[i] = (self.peak_vel[i] + 7.2 * dt).min(3.8);
                self.peaks[i] = (self.peaks[i] - self.peak_vel[i] * dt).max(self.bands[i]);
            }
            if self.peaks[i] <= 0.002 {
                self.peaks[i] = 0.0;
                self.peak_vel[i] = 0.0;
                self.peak_hang[i] = 0.0;
            }
            self.trails[i] *= trail_mul;
            if self.trails[i] < 0.002 {
                self.trails[i] = 0.0;
            }
        }
        self.kick_sub.decay_silence(dt);
        self.kick_punch.decay_silence(dt);
        self.kick_click.decay_silence(dt);
        self.k_fast *= (-dt / 0.065).exp();
        self.k_body *= (-dt / 0.095).exp();
        if self.k_fast < 0.002 {
            self.k_fast = 0.0;
        }
        if self.k_body < 0.002 {
            self.k_body = 0.0;
        }
        self.beat_refractory = (self.beat_refractory - dt).max(0.0);
        self.beat_armed = true;
        // Clear the shared reference history during a real pause so the next track/segment
        // immediately re-anchors to its own P90 instead of a stale loud passage.
        self.ref_hist = [0.0; REF_HIST_LEN];
        self.ref_hist_pos = 0;
        self.ref_hist_count = 0;
        self.last_ref_peak = 1.0;
        let _ = rms;
    }

    /// 1024-point Hann SuperFlux over 40..150 Hz with 3-bin frequency max-filter.
    fn compute_superflux(&mut self) -> f32 {
        let n = FFT_FLUX_SIZE;
        let start = self.ring_pos.wrapping_sub(n) & RING_MASK;
        for i in 0..n {
            let idx = (start + i) & RING_MASK;
            let w = self.win_flux[i];
            self.scratch_flux_re[i] = self.ring_l[idx] * w;
            self.scratch_flux_im[i] = self.ring_r[idx] * w;
        }
        self.fft_flux
            .process_split(&mut self.scratch_flux_re, &mut self.scratch_flux_im);

        let half = n / 2;
        let mut cur_log = [0.0f32; FFT_FLUX_SIZE / 2];
        for (k, slot) in cur_log.iter_mut().enumerate().take(half).skip(1) {
            let a = self.scratch_flux_re[k] * self.scratch_flux_re[k]
                + self.scratch_flux_im[k] * self.scratch_flux_im[k];
            let nk = n - k;
            let b = self.scratch_flux_re[nk] * self.scratch_flux_re[nk]
                + self.scratch_flux_im[nk] * self.scratch_flux_im[nk];
            let p = 0.25 * (a + b);
            let mag = p.sqrt() * self.norm_flux_amp;
            *slot = (1.0 + 10.0 * mag).ln();
        }

        // SuperFlux: compare against 3-bin max of previous frame to suppress vibrato / bass slides
        let mut flux_acc = 0.0f32;
        let mut flux_cnt = 0.0f32;
        let lo_bin = self.flux_lo_bin;
        let hi_bin = self.flux_hi_bin;
        for (k, &cur) in cur_log
            .iter()
            .enumerate()
            .take(hi_bin + 1)
            .skip(lo_bin)
        {
            let prev_max = self.flux_prev_log[k - 1]
                .max(self.flux_prev_log[k])
                .max(self.flux_prev_log[k + 1]);
            let diff = (cur - prev_max).max(0.0);
            flux_acc += diff;
            flux_cnt += 1.0;
        }
        self.flux_prev_log.copy_from_slice(&cur_log);

        let flux_now = if flux_cnt > 0.0 {
            flux_acc / flux_cnt
        } else {
            0.0
        };

        self.flux_hist[self.flux_hist_pos] = flux_now;
        self.flux_hist_pos = (self.flux_hist_pos + 1) % FLUX_HIST_LEN;
        if self.flux_hist_count < FLUX_HIST_LEN {
            self.flux_hist_count += 1;
        }

        let mut scratch = [0.0f32; FLUX_HIST_LEN];
        let p95 = percentile_interpolated(
            &self.flux_hist[..self.flux_hist_count],
            &mut scratch,
            0.95,
        )
            .max(0.06);
        (flux_now / p95).clamp(0.0, 1.0)
    }

    fn update_kick_impact(&mut self, c_sub: f32, c_punch: f32, c_click: f32, c_flux: f32, dt: f32) {
        // Gate the click branch by actual low-end presence so 2-5 kHz solo transients never
        // fake-pulse. Use dominant low-branch fusion so deep 60 Hz sub-kicks AND 110 Hz punch
        // kicks both hit hard.
        let click_gated = if c_sub + c_punch > 0.08 { c_click } else { 0.0 };
        let low_lead = c_sub.max(c_punch * 0.92);
        let k_sum =
            (0.68 * low_lead + 0.18 * c_punch + 0.24 * c_flux + 0.08 * click_gated).clamp(0.0, 1.0);
        let k_raw = ((k_sum - 0.08).max(0.0) / 0.92).clamp(0.0, 1.0);

        // Refractory hysteresis prevents rapid double-trigger flutter at high BPM
        self.beat_refractory = (self.beat_refractory - dt).max(0.0);
        if k_raw < 0.27 {
            self.beat_armed = true;
        }
        let fast_target = if self.beat_refractory <= 0.0 && k_raw >= 0.35 && self.beat_armed {
            self.beat_refractory = 0.080; // 80 ms refractory covers up to 220 BPM cleanly
            self.beat_armed = false;
            k_raw
        } else {
            k_raw * 0.85
        };

        // K_fast: 1-frame snap attack, ~90 ms decay (glow / halo / crisp beat flash)
        let decayed_fast = self.k_fast * (-dt / 0.090).exp();
        self.k_fast = fast_target.max(decayed_fast) * self.silence_gate_gain;

        // K_body: 12 ms muscular attack, 165 ms release (low-band physical weight)
        let body_tau = if k_raw > self.k_body { 0.012 } else { 0.165 };
        self.k_body = (self.k_body + (k_raw - self.k_body) * exp_alpha(dt, body_tau))
            * self.silence_gate_gain;
    }

    fn compute_spectrum_frame(&mut self, dt: f32) {
        // 1. Three-speed Hann STFT lanes, complex-packed stereo, coherent amplitude.
        stereo_amp_fft(
            &self.fft_low,
            &self.win_low,
            self.sum_win_low,
            FFT_LOW_SIZE,
            &self.ring_l,
            &self.ring_r,
            self.ring_pos,
            &mut self.scratch_low_re,
            &mut self.scratch_low_im,
            &mut self.amp_low,
            self.max_bin_low,
        );
        stereo_amp_fft(
            &self.fft_mid,
            &self.win_mid,
            self.sum_win_mid,
            FFT_MID_SIZE,
            &self.ring_l,
            &self.ring_r,
            self.ring_pos,
            &mut self.scratch_mid_re,
            &mut self.scratch_mid_im,
            &mut self.amp_mid,
            self.max_bin_mid,
        );
        stereo_amp_fft(
            &self.fft_high,
            &self.win_high,
            self.sum_win_high,
            FFT_HIGH_SIZE,
            &self.ring_l,
            &self.ring_r,
            self.ring_pos,
            &mut self.scratch_high_re,
            &mut self.scratch_high_im,
            &mut self.amp_high,
            self.max_bin_high,
        );

        // 2. 64-band aggregation + per-frame peak after the fixed default EQ.
        let mut raw_amp = [0.0f32; NUM_BANDS];
        let mut frame_peak = 0.0f32;
        for (b, raw_slot) in raw_amp.iter_mut().enumerate() {
            let spec = self.band_specs[b];
            let a = match spec.lane {
                0 => band_amplitude(&spec, &self.amp_low),
                1 => band_amplitude(&spec, &self.amp_mid),
                _ => band_amplitude(&spec, &self.amp_high),
            };
            *raw_slot = a;
            self.last_amp[b] = a;
            self.last_calibrated_db[b] = 20.0 * (a + 1e-9).log10();
            let p = a * spec.eq_fixed;
            if p > frame_peak {
                frame_peak = p;
            }
        }

        // 3. Shared P90 reference (single scalar across all bands, never per-band AGC).
        self.ref_hist[self.ref_hist_pos] = frame_peak;
        self.ref_hist_pos = (self.ref_hist_pos + 1) % REF_HIST_LEN;
        if self.ref_hist_count < REF_HIST_LEN {
            self.ref_hist_count += 1;
        }
        let ref_peak = {
            let n = self.ref_hist_count.max(1);
            let mut scratch = [0.0f32; REF_HIST_LEN];
            let p90 = percentile_interpolated(&self.ref_hist[..n], &mut scratch, REF_PERCENTILE);
            if p90 > 1e-7 {
                p90
            } else if frame_peak > 1e-7 {
                frame_peak
            } else {
                1.0
            }
        };
        self.last_ref_peak = ref_peak;
        let lin_norm = LIN_REF_TARGET / ref_peak;
        let pow_norm = POW_REF_TARGET / ref_peak;

        // 4. Same ballistic coefficients as `rebuildModes` in spectrum-peaks-demo.html.
        let p = self.params;
        let rel = p.release_ms / 1000.0;
        let a_lin_atk = exp_alpha(dt, 0.006);
        let a_lin_rel = exp_alpha(dt, 0.085);
        let a_fast_atk = exp_alpha(dt, 0.006);
        let a_fast_rel = exp_alpha(dt, (rel / 2.6).max(0.012));
        let a_slow_atk = exp_alpha(dt, 0.140);
        let a_slow_rel = exp_alpha(dt, (rel * 2.8).max(0.180));
        let a_pow_atk = exp_alpha(dt, 0.007);
        let a_pow_rel = exp_alpha(dt, (rel / 3.0).max(0.012));
        let a_punch_atk = exp_alpha(dt, 0.004);
        let a_punch_rel = exp_alpha(dt, (rel / 4.2).max(0.010));

        let gain_scale = p.gain / SPECTRUM_GAIN_DEFAULT;
        let inv_span = 1.0 / (1.0 - p.floor);
        let mut selected = [0.0f32; NUM_BANDS];

        for b in 0..NUM_BANDS {
            let spec = self.band_specs[b];
            let a = raw_amp[b];

            // linear — fixed default EQ (Tilt 0 + Bass +7 dB) + shared linear P90 + 0.02 gate.
            let x_lin = ((a * spec.eq_fixed * lin_norm - LINEAR_GATE) / LINEAR_SPAN)
                .clamp(0.0, 1.0);
            let x_lin = soft_top(x_lin, SOFT_KNEE, SOFT_CAP);
            let e1 = approach(self.env_lin[b], x_lin, a_lin_atk, a_lin_rel);
            self.env_lin[b] = e1;

            // power — live Tilt/Bass Boost → P90 reference → 0.30 compression → Floor/Gamma.
            let eq_live = eq_gain_lin(spec.center_hz, p.tilt, p.bass_boost);
            let amp_lin = (a * eq_live * pow_norm * gain_scale).max(0.0);
            let amp = amp_lin.powf(REF_POWER);
            let q = ((amp - p.floor) * inv_span).clamp(0.0, 1.0);
            let base_val = soft_top(q.powf(p.gamma), SOFT_KNEE, SOFT_CAP);

            let ef = approach(self.env_fast[b], q, a_fast_atk, a_fast_rel);
            self.env_fast[b] = ef;
            let es = approach(self.env_slow[b], q, a_slow_atk, a_slow_rel);
            self.env_slow[b] = es;
            let trans = (ef - es).max(0.0);
            let trans_boost = (trans * PUNCH_TRANS_SCALE).min(1.0);

            let ep = approach(self.env_pow[b], base_val, a_pow_atk, a_pow_rel);
            self.env_pow[b] = ep;

            // punch — positive fast/slow envelope difference injected only into remaining headroom.
            let punch_gate = smooth01(base_val / PUNCH_GATE_SPAN);
            let punch_target = soft_top(
                (base_val + (1.0 - base_val) * punch_gate * trans_boost * PUNCH_GAIN).min(1.0),
                SOFT_KNEE,
                SOFT_CAP,
            );
            let eu = approach(self.env_punch[b], punch_target, a_punch_atk, a_punch_rel);
            self.env_punch[b] = eu;

            selected[b] = match p.algorithm {
                SpectrumAlgorithm::Linear => e1,
                SpectrumAlgorithm::Power => ep,
                SpectrumAlgorithm::Punch => eu,
            };
        }

        // 5. Optional 3-tap single-bar de-burring: weights [0.10, 0.80, 0.10], endpoints 0.9/0.1.
        if p.smooth3tap {
            selected = smooth3tap(&selected);
        }

        // 6. Silence gate + floating peak caps / trails.
        let gate = self.silence_gate_gain;
        for (b, &selected_val) in selected.iter().enumerate() {
            let spec = self.band_specs[b];
            let out_val = (selected_val * gate).clamp(0.0, ABSOLUTE_CAP);
            let band_val = if out_val < 0.002 { 0.0 } else { out_val };
            self.bands[b] = band_val;

            if self.bands[b] >= self.peaks[b] {
                self.peaks[b] = self.bands[b];
                self.peak_vel[b] = 0.0;
                self.peak_hang[b] = PEAK_HOLD_SECS;
            } else if self.peak_hang[b] > 0.0 {
                self.peak_hang[b] = (self.peak_hang[b] - dt).max(0.0);
            } else {
                self.peak_vel[b] = (self.peak_vel[b] + spec.peak_gravity * dt).min(3.5);
                self.peaks[b] = (self.peaks[b] - self.peak_vel[b] * dt).max(self.bands[b]);
            }

            if self.bands[b] > self.trails[b] {
                self.trails[b] = self.bands[b];
            } else {
                let trail_mul = (-dt / spec.tau_trail).exp();
                self.trails[b] = (self.trails[b] * trail_mul).max(self.bands[b]);
            }
        }
    }

    pub fn bands_u8(&self) -> Vec<u8> {
        self.bands
            .iter()
            .map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)
            .collect()
    }

    pub fn peaks_u8(&self) -> Vec<u8> {
        self.peaks
            .iter()
            .map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)
            .collect()
    }

    pub fn bands(&self) -> &[f32; NUM_BANDS] {
        &self.bands
    }

    pub fn peaks(&self) -> &[f32; NUM_BANDS] {
        &self.peaks
    }

    pub fn beat(&self) -> f32 {
        self.k_fast.clamp(0.0, 1.0)
    }

    pub fn kick_fast(&self) -> f32 {
        self.k_fast.clamp(0.0, 1.0)
    }

    pub fn kick_body(&self) -> f32 {
        self.k_body.clamp(0.0, 1.0)
    }

    pub fn bass(&self) -> f32 {
        // Low-lane log bands (32 Hz–250 Hz) cover sub-bass, kick body and punch.
        let end = self.low_band_count.clamp(1, NUM_BANDS);
        let slice = &self.bands[..end];
        let rms = (slice.iter().map(|&v| v * v).sum::<f32>() / slice.len() as f32).sqrt();
        let max = slice.iter().copied().fold(0.0f32, f32::max);
        (rms * 0.60 + max * 0.40).clamp(0.0, 1.0)
    }

    pub fn mid(&self) -> f32 {
        let start = self.low_band_count.min(NUM_BANDS - 1);
        let end = self.body_band_count.max(start + 1).min(NUM_BANDS);
        let slice = &self.bands[start..end];
        (slice.iter().sum::<f32>() / slice.len() as f32).clamp(0.0, 1.0)
    }

    pub fn payload(&self, source: &str, active: bool) -> SpectrumFramePayload {
        SpectrumFramePayload {
            bands: self.bands_u8(),
            peaks: self.peaks_u8(),
            beat: self.beat(),
            kick_fast: self.kick_fast(),
            kick_body: self.kick_body(),
            bass: self.bass(),
            mid: self.mid(),
            source: source.to_string(),
            active,
            ts_ms: now_ms(),
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Wire payload
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
pub struct SpectrumFramePayload {
    /// 64 logarithmic normalized bands, 0..=255.
    pub bands: Vec<u8>,
    /// Independent floating peak caps, 0..=255 (same 64-band layout as `bands`).
    pub peaks: Vec<u8>,
    /// Beat pulse envelope, 0..1 (backward-compatible alias of `kick_fast`).
    pub beat: f32,
    /// Independent fast kick impact (K_fast), 0..1.
    pub kick_fast: f32,
    /// Independent kick body envelope (K_body), 0..1.
    pub kick_body: f32,
    pub bass: f32,
    pub mid: f32,
    /// `"process"` (isolated) | `"loopback"` | `"fallback"`.
    pub source: String,
    pub active: bool,
    pub ts_ms: u64,
}

// ---------------------------------------------------------------------------
// Lifecycle host
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct SpectrumHostStatus {
    pub playing: bool,
    pub visible: bool,
    pub mode: String,
    pub active: bool,
    pub parked: bool,
    pub shutdown: bool,
    pub source: String,
    pub emitted_frames: u64,
    pub rest_frames: u64,
    pub fallback_frames: u64,
}

struct HostState {
    playing: bool,
    visible: bool,
    mode: SpectrumMode,
    shutdown: bool,
    /// Bumped only when the logical active flag (or an explicit retry) changes.
    revision: u64,
}

impl HostState {
    fn is_active(&self) -> bool {
        self.playing && self.visible && self.mode.is_enabled() && !self.shutdown
    }
}

struct HostShared {
    app: Option<tauri::AppHandle>,
    state: Mutex<HostState>,
    params: Mutex<SpectrumParams>,
    cv: Condvar,
    parked: AtomicBool,
    source: Mutex<String>,
    emitted: AtomicU64,
    rest_emitted: AtomicU64,
    fallback_emitted: AtomicU64,
    capture_enabled: bool,
}

impl HostShared {
    fn lock_state(&self) -> std::sync::MutexGuard<'_, HostState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_revision_active(&self, revision: u64) -> bool {
        let st = self.lock_state();
        st.revision == revision && st.is_active()
    }

    fn params(&self) -> SpectrumParams {
        self.params
            .lock()
            .map(|g| *g)
            .unwrap_or_else(|poisoned| *poisoned.into_inner())
    }

    fn set_source(&self, source: &str) {
        if let Ok(mut guard) = self.source.lock() {
            *guard = source.to_string();
        }
    }

    fn emit_payload(&self, payload: &SpectrumFramePayload) {
        if let Some(app) = &self.app {
            use tauri::Emitter;
            let _ = app.emit_to("main", EMIT_EVENT, payload);
        }
        self.emitted.fetch_add(1, Ordering::SeqCst);
    }

    fn rest_payload(source: &str) -> SpectrumFramePayload {
        SpectrumFramePayload {
            bands: vec![0u8; NUM_BANDS],
            peaks: vec![0u8; NUM_BANDS],
            beat: 0.0,
            kick_fast: 0.0,
            kick_body: 0.0,
            bass: 0.0,
            mid: 0.0,
            source: source.to_string(),
            active: false,
            ts_ms: now_ms(),
        }
    }

    fn emit_rest_frame(&self) {
        let source = self
            .source
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "fallback".to_string());
        self.emit_payload(&Self::rest_payload(&source));
        self.rest_emitted.fetch_add(1, Ordering::SeqCst);
    }

    fn emit_fallback_frame(&self) {
        self.set_source("fallback");
        let payload = SpectrumFramePayload {
            bands: vec![0u8; NUM_BANDS],
            peaks: vec![0u8; NUM_BANDS],
            beat: 0.0,
            kick_fast: 0.0,
            kick_body: 0.0,
            bass: 0.0,
            mid: 0.0,
            source: "fallback".to_string(),
            active: true,
            ts_ms: now_ms(),
        };
        self.emit_payload(&payload);
        self.fallback_emitted.fetch_add(1, Ordering::SeqCst);
    }
}

/// Process-wide audio spectrum host. Cheap to clone through `Arc` (managed in Tauri state).
pub struct AudioSpectrumHost {
    shared: Arc<HostShared>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl AudioSpectrumHost {
    pub fn new(app: tauri::AppHandle) -> Arc<Self> {
        Self::spawn(Some(app), true)
    }

    /// Capture-disabled host for unit tests and non-audio diagnostics.
    pub fn new_detached() -> Arc<Self> {
        Self::spawn(None, false)
    }

    fn spawn(app: Option<tauri::AppHandle>, capture_enabled: bool) -> Arc<Self> {
        let shared = Arc::new(HostShared {
            app,
            state: Mutex::new(HostState {
                playing: false,
                visible: true,
                mode: SpectrumMode::Both,
                shutdown: false,
                revision: 0,
            }),
            params: Mutex::new(SpectrumParams::default()),
            cv: Condvar::new(),
            parked: AtomicBool::new(true),
            source: Mutex::new("none".to_string()),
            emitted: AtomicU64::new(0),
            rest_emitted: AtomicU64::new(0),
            fallback_emitted: AtomicU64::new(0),
            capture_enabled,
        });
        let worker_shared = shared.clone();
        let handle = thread::Builder::new()
            .name("furina-spectrum".to_string())
            .spawn(move || worker_loop(worker_shared))
            .ok();
        Arc::new(Self {
            shared,
            thread: Mutex::new(handle),
        })
    }

    fn mutate<F: FnOnce(&mut HostState)>(&self, change: F) {
        {
            let mut st = self.shared.lock_state();
            let was_active = st.is_active();
            change(&mut st);
            let now_active = st.is_active();
            if was_active != now_active {
                st.revision = st.revision.wrapping_add(1);
            }
        }
        self.shared.cv.notify_all();
    }

    pub fn set_playing(&self, playing: bool) {
        self.mutate(|st| {
            if st.playing != playing {
                st.playing = playing;
            }
        });
    }

    pub fn set_visible(&self, visible: bool) {
        self.mutate(|st| {
            if st.visible != visible {
                st.visible = visible;
            }
        });
    }

    pub fn set_mode(&self, raw: &str) {
        let mode = SpectrumMode::from_raw(raw);
        self.mutate(|st| {
            if st.mode != mode {
                st.mode = mode;
            }
        });
    }

    /// Hot-update the active peak mapping; returns the sanitized values actually applied.
    pub fn set_params(&self, params: SpectrumParams) -> SpectrumParams {
        let clean = params.sanitize();
        let mut guard = self
            .shared
            .params
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = clean;
        clean
    }

    pub fn params(&self) -> SpectrumParams {
        self.shared.params()
    }

    /// Retry acquisition after audio environment changes (device switch, exclusive mode toggle).
    pub fn retry_capture(&self) {
        self.mutate(|st| {
            st.revision = st.revision.wrapping_add(1);
        });
    }

    pub fn shutdown(&self) {
        {
            let mut st = self.shared.lock_state();
            st.shutdown = true;
            st.revision = st.revision.wrapping_add(1);
        }
        self.shared.cv.notify_all();
        let handle = self.thread.lock().ok().and_then(|mut guard| guard.take());
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }

    pub fn status(&self) -> SpectrumHostStatus {
        let st = self.shared.lock_state();
        SpectrumHostStatus {
            playing: st.playing,
            visible: st.visible,
            mode: st.mode.as_str().to_string(),
            active: st.is_active(),
            parked: self.shared.parked.load(Ordering::SeqCst),
            shutdown: st.shutdown,
            source: self
                .shared
                .source
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default(),
            emitted_frames: self.shared.emitted.load(Ordering::SeqCst),
            rest_frames: self.shared.rest_emitted.load(Ordering::SeqCst),
            fallback_frames: self.shared.fallback_emitted.load(Ordering::SeqCst),
        }
    }
}

enum SessionOutcome {
    Inactive,
    Fallback,
    DeviceLost,
}

fn worker_loop(shared: Arc<HostShared>) {
    #[cfg(windows)]
    let com_initialized = unsafe {
        windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_MULTITHREADED,
        )
        .is_ok()
    };

    let mut was_active = false;
    loop {
        // Phase 1: park on the condvar until logical active or shutdown.
        let (revision, mode) = {
            let mut st = shared.lock_state();
            loop {
                if st.shutdown {
                    shared.parked.store(true, Ordering::SeqCst);
                    #[cfg(windows)]
                    if com_initialized {
                        unsafe {
                            windows::Win32::System::Com::CoUninitialize();
                        }
                    }
                    return;
                }
                if st.is_active() {
                    shared.parked.store(false, Ordering::SeqCst);
                    break (st.revision, st.mode);
                }
                if was_active {
                    was_active = false;
                    let emit_rest = st.visible && st.mode.is_enabled();
                    drop(st);
                    if emit_rest {
                        shared.emit_rest_frame();
                    }
                    st = shared.lock_state();
                    continue;
                }
                shared.parked.store(true, Ordering::SeqCst);
                st = shared
                    .cv
                    .wait(st)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        };
        was_active = true;

        // Phase 2: capture session loop (retries device-lost once before falling back).
        let mut device_lost_count = 0u32;
        loop {
            if !shared.is_revision_active(revision) {
                break;
            }
            match run_active_session(&shared, revision, mode) {
                SessionOutcome::Inactive => break,
                SessionOutcome::Fallback => {
                    shared.emit_fallback_frame();
                    shared.parked.store(true, Ordering::SeqCst);
                    let mut st = shared.lock_state();
                    while st.revision == revision && st.is_active() && !st.shutdown {
                        st = shared
                            .cv
                            .wait(st)
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                    }
                    drop(st);
                    shared.parked.store(false, Ordering::SeqCst);
                    break;
                }
                SessionOutcome::DeviceLost => {
                    device_lost_count += 1;
                    if device_lost_count >= 3 {
                        shared.emit_fallback_frame();
                        shared.parked.store(true, Ordering::SeqCst);
                        let mut st = shared.lock_state();
                        while st.revision == revision && st.is_active() && !st.shutdown {
                            st = shared
                                .cv
                                .wait(st)
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                        }
                        drop(st);
                        shared.parked.store(false, Ordering::SeqCst);
                        break;
                    }
                    // Short bounded backoff while remaining responsive to pause/close.
                    for _ in 0..6 {
                        if !shared.is_revision_active(revision) {
                            break;
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                }
            }
        }
    }
}

fn run_active_session(
    shared: &Arc<HostShared>,
    revision: u64,
    _mode: SpectrumMode,
) -> SessionOutcome {
    #[cfg(windows)]
    {
        if !shared.capture_enabled {
            return SessionOutcome::Fallback;
        }
        if let Some(session) = wasapi::open_process_loopback_session() {
            return pump_session(shared, revision, session, "process");
        }
        if let Some(session) = wasapi::open_render_loopback_session() {
            return pump_session(shared, revision, session, "loopback");
        }
        SessionOutcome::Fallback
    }
    #[cfg(not(windows))]
    {
        let _ = (revision, _mode);
        SessionOutcome::Fallback
    }
}

fn pump_session(
    shared: &Arc<HostShared>,
    revision: u64,
    mut session: wasapi::CaptureSession,
    source: &'static str,
) -> SessionOutcome {
    shared.set_source(source);
    let mut processor =
        SpectrumProcessor::new_with_params(session.sample_rate, shared.params());
    let mut last_emit = Instant::now()
        .checked_sub(EMIT_INTERVAL)
        .unwrap_or_else(Instant::now);
    let mut left: Vec<f32> = Vec::with_capacity(8192);
    let mut right: Vec<f32> = Vec::with_capacity(8192);
    let mut last_data_at = Instant::now();
    loop {
        if !shared.is_revision_active(revision) {
            session.stop();
            return SessionOutcome::Inactive;
        }
        // Hot-update the running processor from persisted/command params without restarting capture.
        let desired = shared.params();
        if desired != processor.params() {
            processor.set_params(desired);
        }
        let mut got_data = false;
        let mut lost = false;
        for _ in 0..16 {
            match session.read_packet_stereo(&mut left, &mut right) {
                wasapi::PacketRead::Data => {
                    got_data = true;
                    processor.push_stereo_samples(&left, &right);
                }
                wasapi::PacketRead::Empty => break,
                wasapi::PacketRead::DeviceLost => {
                    lost = true;
                    break;
                }
                wasapi::PacketRead::Error => {
                    session.stop();
                    return SessionOutcome::Fallback;
                }
            }
        }
        if lost {
            session.stop();
            return SessionOutcome::DeviceLost;
        }
        let now = Instant::now();
        if got_data {
            last_data_at = now;
        } else if now.duration_since(last_data_at) >= Duration::from_millis(25) {
            // Capture gap > 25 ms: zero-pad ring and advance the silence gate so stale tails
            // never freeze inside the analysis windows.
            let elapsed_s = now.duration_since(last_data_at).as_secs_f32();
            processor.step_silence_with_dt(elapsed_s);
            last_data_at = now;
        }
        if last_emit.elapsed() >= EMIT_INTERVAL {
            let desired = shared.params();
            if desired != processor.params() {
                processor.set_params(desired);
            }
            last_emit = Instant::now();
            let payload = processor.payload(source, true);
            shared.emit_payload(&payload);
        }
        if !got_data {
            thread::sleep(Duration::from_millis(6));
        }
    }
}

// ---------------------------------------------------------------------------
// Windows WASAPI capture (process-isolated preferred, render loopback fallback)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod wasapi {
    use super::*;
    use windows::core::GUID;
    use windows::core::{implement, IUnknown, Interface, HRESULT};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};

    const SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const SUBTYPE_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const WAVE_FORMAT_PCM_TAG: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    /// VT_BLOB for PROPVARIANT blob activation params.
    const VT_BLOB: u16 = 65;

    #[derive(Clone, Copy)]
    enum SampleFormat {
        Float32,
        Pcm16,
    }

    pub struct CaptureSession {
        audio_client: IAudioClient,
        capture_client: IAudioCaptureClient,
        sample_format: SampleFormat,
        channels: u32,
        pub sample_rate: u32,
        started: bool,
    }

    pub enum PacketRead {
        Data,
        Empty,
        DeviceLost,
        Error,
    }

    impl CaptureSession {
        fn new(
            audio_client: IAudioClient,
            sample_format: SampleFormat,
            channels: u32,
            sample_rate: u32,
        ) -> Result<Self, String> {
            let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
                .map_err(|e| format!("IAudioCaptureClient 获取失败：{e}"))?;
            unsafe { audio_client.Start() }.map_err(|e| format!("音频采集启动失败：{e}"))?;
            Ok(Self {
                audio_client,
                capture_client,
                sample_format,
                channels: channels.max(1),
                sample_rate: sample_rate.max(8_000),
                started: true,
            })
        }

        pub fn stop(&mut self) {
            if self.started {
                self.started = false;
                unsafe {
                    let _ = self.audio_client.Stop();
                }
            }
        }

        /// Drain one packet into stereo `left` / `right` buffers (cleared first).
        /// ch==1 is duplicated to both channels; multichannel folds center/surround with 0.7071.
        pub fn read_packet_stereo(
            &mut self,
            left: &mut Vec<f32>,
            right: &mut Vec<f32>,
        ) -> PacketRead {
            left.clear();
            right.clear();
            let packet_len = match unsafe { self.capture_client.GetNextPacketSize() } {
                Ok(len) => len,
                Err(err) => {
                    return if err.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                        PacketRead::DeviceLost
                    } else {
                        PacketRead::Error
                    };
                }
            };
            if packet_len == 0 {
                return PacketRead::Empty;
            }
            let mut data_ptr: *mut u8 = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            if let Err(err) = unsafe {
                self.capture_client
                    .GetBuffer(&mut data_ptr, &mut frames, &mut flags, None, None)
            } {
                return if err.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                    PacketRead::DeviceLost
                } else {
                    PacketRead::Error
                };
            }
            let silent = (flags & 0x2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
            let frame_count = frames as usize;
            if frame_count > 0 && (silent || data_ptr.is_null()) {
                left.resize(frame_count, 0.0);
                right.resize(frame_count, 0.0);
            } else if frame_count > 0 {
                let ch = self.channels as usize;
                match self.sample_format {
                    SampleFormat::Float32 => {
                        let slice = unsafe {
                            std::slice::from_raw_parts(data_ptr as *const f32, frame_count * ch)
                        };
                        if ch == 2 {
                            for frame in slice.chunks_exact(2) {
                                left.push(frame[0]);
                                right.push(frame[1]);
                            }
                        } else if ch == 1 {
                            for &s in slice {
                                left.push(s);
                                right.push(s);
                            }
                        } else {
                            for frame in slice.chunks_exact(ch) {
                                let mut l = frame[0];
                                let mut r = frame[1];
                                if ch >= 3 {
                                    let c = frame[2] * std::f32::consts::FRAC_1_SQRT_2;
                                    l += c;
                                    r += c;
                                }
                                if ch >= 6 {
                                    l += frame[4] * std::f32::consts::FRAC_1_SQRT_2;
                                    r += frame[5] * std::f32::consts::FRAC_1_SQRT_2;
                                }
                                left.push(l);
                                right.push(r);
                            }
                        }
                    }
                    SampleFormat::Pcm16 => {
                        let slice = unsafe {
                            std::slice::from_raw_parts(data_ptr as *const i16, frame_count * ch)
                        };
                        if ch == 2 {
                            for frame in slice.chunks_exact(2) {
                                left.push(frame[0] as f32 / 32768.0);
                                right.push(frame[1] as f32 / 32768.0);
                            }
                        } else if ch == 1 {
                            for &v in slice {
                                let s = v as f32 / 32768.0;
                                left.push(s);
                                right.push(s);
                            }
                        } else {
                            for frame in slice.chunks_exact(ch) {
                                let mut l = frame[0] as f32 / 32768.0;
                                let mut r = frame[1] as f32 / 32768.0;
                                if ch >= 3 {
                                    let c = frame[2] as f32 / 32768.0
                                        * std::f32::consts::FRAC_1_SQRT_2;
                                    l += c;
                                    r += c;
                                }
                                if ch >= 6 {
                                    l += frame[4] as f32 / 32768.0
                                        * std::f32::consts::FRAC_1_SQRT_2;
                                    r += frame[5] as f32 / 32768.0
                                        * std::f32::consts::FRAC_1_SQRT_2;
                                }
                                left.push(l);
                                right.push(r);
                            }
                        }
                    }
                }
            }
            let _ = unsafe { self.capture_client.ReleaseBuffer(frames) };
            if left.is_empty() {
                PacketRead::Empty
            } else {
                PacketRead::Data
            }
        }
    }

    impl Drop for CaptureSession {
        fn drop(&mut self) {
            self.stop();
        }
    }

    type ActivationSlot = Arc<(Mutex<Option<(HRESULT, Option<usize>)>>, Condvar)>;

    #[implement(IActivateAudioInterfaceCompletionHandler)]
    struct ActivationHandler {
        slot: ActivationSlot,
    }

    impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
        fn ActivateCompleted(
            &self,
            activateoperation: Option<&IActivateAudioInterfaceAsyncOperation>,
        ) -> windows::core::Result<()> {
            let mut hr = HRESULT(0);
            let mut iface: Option<IUnknown> = None;
            if let Some(op) = activateoperation {
                unsafe {
                    let _ = op.GetActivateResult(&mut hr, &mut iface);
                }
            }
            let raw = iface
                .and_then(|unk| unk.cast::<IAudioClient>().ok())
                .map(|client| client.into_raw() as usize);
            let (lock, cv) = &*self.slot;
            if let Ok(mut guard) = lock.lock() {
                *guard = Some((hr, raw));
                cv.notify_all();
            }
            Ok(())
        }
    }

    /// Preferred path: process-isolated loopback capturing only the FurinaNCM process tree.
    pub fn open_process_loopback_session() -> Option<CaptureSession> {
        let pid = std::process::id();
        let params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: windows::Win32::Media::Audio::AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };
        let slot: ActivationSlot = Arc::new((Mutex::new(None), Condvar::new()));
        let handler: IActivateAudioInterfaceCompletionHandler =
            ActivationHandler { slot: slot.clone() }.into();

        // Build a raw VT_BLOB PROPVARIANT pointing at the stack params. We never wrap it in
        // `windows_core::PROPVARIANT` so its Drop (PropVariantClear → CoTaskMemFree) can't run
        // on stack memory; the async call copies the blob synchronously.
        let raw_prop = unsafe {
            let mut raw: windows_core::imp::PROPVARIANT = std::mem::zeroed();
            raw.Anonymous.Anonymous.vt = VT_BLOB;
            raw.Anonymous.Anonymous.Anonymous.blob = windows_core::imp::BLOB {
                cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                pBlobData: (&params as *const AUDIOCLIENT_ACTIVATION_PARAMS) as *mut u8,
            };
            raw
        };
        let prop_ptr = (&raw_prop as *const windows_core::imp::PROPVARIANT)
            as *const windows_core::PROPVARIANT;
        let iid = IAudioClient::IID;
        let op_result = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &iid,
                Some(prop_ptr),
                &handler,
            )
        };
        let cancel = op_result.ok();
        let (lock, cv) = &*slot;
        let mut guard = lock.lock().ok()?;
        let deadline = Instant::now() + Duration::from_millis(1500);
        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            match cv.wait_timeout(guard, remaining) {
                Ok((g, _)) => guard = g,
                Err(poisoned) => guard = poisoned.into_inner().0,
            }
        }
        let (hr, raw_client) = guard.take()?;
        drop(guard);
        drop(cancel);
        if hr.is_err() {
            return None;
        }
        let client_ptr = raw_client?;
        let audio_client: IAudioClient =
            unsafe { IAudioClient::from_raw(client_ptr as *mut core::ffi::c_void) };

        // Fixed 48 kHz / stereo / 16-bit PCM with system resampling (recommended for process loopback).
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM_TAG,
            nChannels: 2,
            nSamplesPerSec: 48_000,
            nAvgBytesPerSec: 48_000 * 4,
            nBlockAlign: 4,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        let init_res = unsafe {
            audio_client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 400_000, 0, &format, None)
        };
        if init_res.is_err() {
            return None;
        }
        CaptureSession::new(audio_client, SampleFormat::Pcm16, 2, 48_000).ok()
    }

    /// Fallback path: standard render-endpoint WASAPI loopback (all system audio).
    pub fn open_render_loopback_session() -> Option<CaptureSession> {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
            let audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None).ok()?;
            let mix_fmt_ptr = audio_client.GetMixFormat().ok()?;
            if mix_fmt_ptr.is_null() {
                return None;
            }
            let (sample_format, channels, sample_rate) = detect_format(mix_fmt_ptr)?;
            let init_res = audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                400_000,
                0,
                mix_fmt_ptr,
                None,
            );
            CoTaskMemFree(Some(mix_fmt_ptr as *const core::ffi::c_void));
            init_res.ok()?;
            CaptureSession::new(audio_client, sample_format, channels, sample_rate).ok()
        }
    }

    unsafe fn detect_format(fmt: *const WAVEFORMATEX) -> Option<(SampleFormat, u32, u32)> {
        let wfx = &*fmt;
        let channels = wfx.nChannels.max(1) as u32;
        let sample_rate = wfx.nSamplesPerSec.max(8_000);
        let tag = wfx.wFormatTag;
        let bits = wfx.wBitsPerSample;
        if tag == WAVE_FORMAT_IEEE_FLOAT_TAG && bits == 32 {
            return Some((SampleFormat::Float32, channels, sample_rate));
        }
        if tag == WAVE_FORMAT_PCM_TAG && bits == 16 {
            return Some((SampleFormat::Pcm16, channels, sample_rate));
        }
        if tag == WAVE_FORMAT_EXTENSIBLE_TAG && wfx.cbSize as usize >= 22 {
            let ext = fmt as *const WAVEFORMATEXTENSIBLE;
            let sub = std::ptr::addr_of!((*ext).SubFormat).read_unaligned();
            if sub == SUBTYPE_IEEE_FLOAT && bits == 32 {
                return Some((SampleFormat::Float32, channels, sample_rate));
            }
            if sub == SUBTYPE_PCM && bits == 16 {
                return Some((SampleFormat::Pcm16, channels, sample_rate));
            }
        }
        None
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn wait_until(timeout_ms: u64, mut cond: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while Instant::now() < deadline {
            if cond() {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        cond()
    }

    fn feed_sine(proc: &mut SpectrumProcessor, freq: f32, amp: f32, samples: usize) {
        let sr = proc.sample_rate() as f32;
        let mut buf = Vec::with_capacity(HOP_SIZE);
        for i in 0..samples {
            let t = i as f32 / sr;
            buf.push((2.0 * PI * freq * t).sin() * amp);
            if buf.len() == HOP_SIZE {
                proc.push_samples(&buf);
                buf.clear();
            }
        }
        if !buf.is_empty() {
            proc.push_samples(&buf);
        }
    }

    fn params_for(algorithm: SpectrumAlgorithm) -> SpectrumParams {
        SpectrumParams {
            algorithm,
            ..SpectrumParams::default()
        }
    }

    fn band_peak_in_range(proc: &SpectrumProcessor, lo_hz: f32, hi_hz: f32) -> f32 {
        proc.bands()
            .iter()
            .enumerate()
            .filter(|(b, _)| {
                let fc = proc.band_specs[*b].center_hz;
                (lo_hz..=hi_hz).contains(&fc)
            })
            .map(|(_, &v)| v)
            .fold(0.0f32, f32::max)
    }

    fn assert_legal_output(proc: &SpectrumProcessor, label: &str) {
        assert_eq!(proc.bands().len(), NUM_BANDS);
        assert_eq!(proc.peaks().len(), NUM_BANDS);
        for (b, (&bar, &cap)) in proc.bands().iter().zip(proc.peaks().iter()).enumerate() {
            assert!(
                bar.is_finite() && (0.0..=1.0).contains(&bar),
                "{label}: band {b} illegal {bar}"
            );
            assert!(
                cap.is_finite() && cap >= bar && cap <= 1.0,
                "{label}: peak {b} illegal cap={cap}, bar={bar}"
            );
        }
        let payload = proc.payload("process", true);
        assert_eq!(payload.bands.len(), NUM_BANDS);
        assert_eq!(payload.peaks.len(), NUM_BANDS);
        assert!(payload.beat.is_finite() && (0.0..=1.0).contains(&payload.beat));
        assert!(payload.kick_fast.is_finite() && (0.0..=1.0).contains(&payload.kick_fast));
        assert!(payload.kick_body.is_finite() && (0.0..=1.0).contains(&payload.kick_body));
        assert!(payload.bass.is_finite() && (0.0..=1.0).contains(&payload.bass));
        assert!(payload.mid.is_finite() && (0.0..=1.0).contains(&payload.mid));
    }

    #[test]
    fn mode_parsing_is_strict_and_defaults_to_off() {
        assert_eq!(SpectrumMode::from_raw("both"), SpectrumMode::Both);
        assert_eq!(SpectrumMode::from_raw(" COVER "), SpectrumMode::Cover);
        assert_eq!(SpectrumMode::from_raw("bar"), SpectrumMode::Bar);
        assert_eq!(SpectrumMode::from_raw("off"), SpectrumMode::Off);
        assert_eq!(SpectrumMode::from_raw("bogus"), SpectrumMode::Off);
        assert_eq!(SpectrumMode::from_raw(""), SpectrumMode::Off);
        assert!(!SpectrumMode::Off.is_enabled());
        assert!(SpectrumMode::Cover.is_enabled());
        assert_eq!(sanitize_spectrum_mode("cover"), "cover");
        assert_eq!(sanitize_spectrum_mode(" BAR "), "bar");
        assert_eq!(sanitize_spectrum_mode("off"), "off");
        assert_eq!(sanitize_spectrum_mode("bogus"), "both");
        assert_eq!(sanitize_spectrum_mode(""), "both");
    }

    #[test]
    fn params_defaults_clamp_and_serde_aliases() {
        let d = SpectrumParams::default();
        assert_eq!(d.algorithm, SpectrumAlgorithm::Power);
        assert!((d.gamma - 1.85).abs() < 1e-6);
        assert!((d.floor - 0.08).abs() < 1e-6);
        assert!((d.tilt - 0.0).abs() < 1e-6);
        assert!((d.bass_boost - 7.0).abs() < 1e-6);
        assert!((d.release_ms - 75.0).abs() < 1e-6);
        assert!((d.gain - 1.25).abs() < 1e-6);
        assert!(!d.smooth3tap);

        let low = SpectrumParams {
            algorithm: SpectrumAlgorithm::Linear,
            gamma: -9.0,
            floor: -1.0,
            tilt: -99.0,
            bass_boost: -4.0,
            release_ms: 0.0,
            gain: 0.0,
            smooth3tap: true,
        }
        .sanitize();
        assert!((low.gamma - 0.6).abs() < 1e-6);
        assert!((low.floor - 0.0).abs() < 1e-6);
        assert!((low.tilt - (-3.0)).abs() < 1e-6);
        assert!((low.bass_boost - 0.0).abs() < 1e-6);
        assert!((low.release_ms - 30.0).abs() < 1e-6);
        assert!((low.gain - 0.6).abs() < 1e-6);

        let high = SpectrumParams {
            algorithm: SpectrumAlgorithm::Punch,
            gamma: 99.0,
            floor: 99.0,
            tilt: 99.0,
            bass_boost: 99.0,
            release_ms: 999.0,
            gain: 99.0,
            smooth3tap: false,
        }
        .sanitize();
        assert!((high.gamma - 3.2).abs() < 1e-6);
        assert!((high.floor - 0.30).abs() < 1e-6);
        assert!((high.tilt - 4.0).abs() < 1e-6);
        assert!((high.bass_boost - 14.0).abs() < 1e-6);
        assert!((high.release_ms - 220.0).abs() < 1e-6);
        assert!((high.gain - 2.4).abs() < 1e-6);

        let dirty = SpectrumParams {
            algorithm: SpectrumAlgorithm::Power,
            gamma: f32::NAN,
            floor: f32::INFINITY,
            tilt: f32::NEG_INFINITY,
            bass_boost: f32::NAN,
            release_ms: f32::NAN,
            gain: f32::NEG_INFINITY,
            smooth3tap: true,
        }
        .sanitize();
        assert!((dirty.gamma - SPECTRUM_GAMMA_DEFAULT).abs() < 1e-6);
        assert!((dirty.floor - SPECTRUM_FLOOR_DEFAULT).abs() < 1e-6);
        assert!((dirty.tilt - SPECTRUM_TILT_DEFAULT).abs() < 1e-6);
        assert!((dirty.bass_boost - SPECTRUM_BASS_BOOST_DEFAULT).abs() < 1e-6);
        assert!((dirty.release_ms - SPECTRUM_RELEASE_DEFAULT_MS).abs() < 1e-6);
        assert!((dirty.gain - SPECTRUM_GAIN_DEFAULT).abs() < 1e-6);
        assert!(dirty.smooth3tap);

        // Dirty / shorthand JSON shapes still clamp and fall back instead of failing.
        let parsed: SpectrumParams = serde_json::from_str::<SpectrumParams>(
            r#"{
                "spectrum_algorithm": "bogus",
                "spectrum_gamma": 99,
                "spectrum_floor": -1,
                "spectrum_tilt": 99,
                "spectrum_bass_boost": 99,
                "spectrum_release_ms": 1,
                "spectrum_gain": 99,
                "spectrum_smooth3tap": true
            }"#,
        )
        .unwrap()
        .sanitize();
        assert_eq!(parsed.algorithm, SpectrumAlgorithm::Power);
        assert!((parsed.gamma - 3.2).abs() < 1e-6);
        assert!((parsed.floor - 0.0).abs() < 1e-6);
        assert!((parsed.tilt - 4.0).abs() < 1e-6);
        assert!((parsed.bass_boost - 14.0).abs() < 1e-6);
        assert!((parsed.release_ms - 30.0).abs() < 1e-6);
        assert!((parsed.gain - 2.4).abs() < 1e-6);
        assert!(parsed.smooth3tap);

        let alias: SpectrumParams = serde_json::from_str::<SpectrumParams>(
            r#"{"algorithm":"punch","gamma":2.0,"bassBoost":6.5,"releaseMs":120,"smooth3":true}"#,
        )
        .unwrap();
        assert_eq!(alias.algorithm, SpectrumAlgorithm::Punch);
        assert!((alias.gamma - 2.0).abs() < 1e-6);
        assert!((alias.bass_boost - 6.5).abs() < 1e-6);
        assert!((alias.release_ms - 120.0).abs() < 1e-6);
        assert!(alias.smooth3tap);
        assert!((alias.floor - 0.08).abs() < 1e-6);
        let null_algo: SpectrumParams =
            serde_json::from_str(r#"{"algorithm":null,"gamma":1.2}"#).unwrap();
        assert_eq!(null_algo.algorithm, SpectrumAlgorithm::Power);
        assert!((null_algo.gamma - 1.2).abs() < 1e-6);
        // The command return / wire shape uses the exact frontend contract field names.
        let wire = serde_json::to_value(SpectrumParams::default()).unwrap();
        for key in [
            "spectrum_algorithm",
            "spectrum_gamma",
            "spectrum_floor",
            "spectrum_tilt",
            "spectrum_bass_boost",
            "spectrum_release_ms",
            "spectrum_gain",
            "spectrum_smooth3tap",
        ] {
            assert!(wire.get(key).is_some(), "missing wire field {key}");
        }
        assert_eq!(wire["spectrum_algorithm"], "power");
        assert_eq!(sanitize_spectrum_algorithm(" LINEAR "), "linear");
        assert_eq!(sanitize_spectrum_algorithm("punch"), "punch");
        assert_eq!(sanitize_spectrum_algorithm("nope"), "power");
    }

    #[test]
    fn log_band_plan_has_64_bands_and_three_speed_lanes() {
        let plan = build_band_plan(48_000);
        assert_eq!(NUM_BANDS, 64);
        assert_eq!(plan.specs.len(), 64);
        assert_eq!(plan.low_band_count, 21);
        assert_eq!(plan.body_band_count, 42);
        assert_eq!(plan.specs.iter().filter(|s| s.lane == 0).count(), 21);
        assert_eq!(plan.specs.iter().filter(|s| s.lane == 1).count(), 21);
        assert_eq!(plan.specs.iter().filter(|s| s.lane == 2).count(), 22);
        for b in 0..NUM_BANDS - 1 {
            assert!(plan.specs[b].center_hz < plan.specs[b + 1].center_hz);
        }
        assert!(plan.specs[0].center_hz > 32.0 && plan.specs[0].center_hz < 40.0);
        assert!(plan.specs[63].center_hz > 12_000.0 && plan.specs[63].center_hz < 16_000.0);
        assert!(plan.max_bin_low > 2 && plan.max_bin_mid > 2 && plan.max_bin_high > 2);

        assert_eq!(bass_boost_mask(65.0), 1.0);
        assert_eq!(bass_boost_mask(130.0), 1.0);
        assert!((bass_boost_mask(225.0) - 0.5).abs() < 1e-6);
        assert_eq!(bass_boost_mask(320.0), 0.0);
        assert_eq!(bass_boost_mask(4000.0), 0.0);
        let low_gain = eq_gain_lin(65.0, 0.0, 7.0);
        assert!((low_gain - 10.0f32.powf(7.0 / 20.0)).abs() < 1e-4);
        assert!((eq_gain_lin(1000.0, 0.0, 7.0) - 1.0).abs() < 1e-6);
        let tilt_gain = eq_gain_lin(64.0, 4.0, 0.0);
        assert!((tilt_gain - 10.0f32.powf(4.0 / 20.0)).abs() < 1e-4);

        assert_eq!(soft_top(0.5, SOFT_KNEE, SOFT_CAP), 0.5);
        let cap = soft_top(1.0, SOFT_KNEE, SOFT_CAP);
        assert!(cap > 0.90 && cap < SOFT_CAP);
    }

    #[test]
    fn fft_radix2_finds_exact_bin_and_roundtrips_tone() {
        let n = FFT_SIZE;
        let bin = 20usize;
        let freq = bin as f32 * 48_000.0 / n as f32;
        let mut re: Vec<f32> = (0..n)
            .map(|i| (2.0 * PI * freq * i as f32 / 48_000.0).sin())
            .collect();
        let mut im = vec![0.0f32; n];
        fft_radix2(&mut re, &mut im);
        let mut peak_bin = 0usize;
        let mut peak_mag = 0.0f32;
        for k in 0..n / 2 {
            let mag = (re[k] * re[k] + im[k] * im[k]).sqrt();
            if mag > peak_mag {
                peak_mag = mag;
                peak_bin = k;
            }
        }
        assert_eq!(peak_bin, bin);
        assert!(peak_mag > 100.0);
        let left = (re[5] * re[5] + im[5] * im[5]).sqrt();
        let right = (re[n - 5] * re[n - 5] + im[n - 5] * im[n - 5]).sqrt();
        assert!((left - right).abs() < 1e-2);
    }

    #[test]
    fn fft_rejects_non_power_of_two_without_panicking() {
        let mut re = vec![1.0, 2.0, 3.0];
        let mut im = vec![0.0; 3];
        fft_radix2(&mut re, &mut im);
        assert_eq!(re, vec![1.0, 2.0, 3.0]);
    }

    #[test]
    fn processor_maps_tone_to_expected_band_and_decays_to_silence() {
        let mut proc = SpectrumProcessor::new(48_000);
        feed_sine(&mut proc, 440.0, 0.7, 48_000 * 3 / 10);
        let bands = *proc.bands();
        assert!(bands
            .iter()
            .all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
        let peak_idx = bands
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.partial_cmp(b.1).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(i, _)| i)
            .unwrap_or(0);
        let plan = build_band_plan(48_000);
        assert!(
            (350.0..=560.0).contains(&plan.specs[peak_idx].center_hz),
            "peak band {} center {} Hz should sit near 440 Hz",
            peak_idx,
            plan.specs[peak_idx].center_hz
        );
        assert!(bands[peak_idx] > 0.25);
        assert!(proc.mid() > 0.05);

        proc.push_samples(&vec![0.0f32; 48_000 * 4 / 10]);
        assert!(
            proc.bands().iter().all(|&v| v < 0.08),
            "bands must decay during silence, got {:?}",
            proc.bands()
        );
        assert!(proc.bands_u8().iter().all(|&v| v < 24));
    }

    #[test]
    fn full_scale_sines_normalize_to_demo_peak_range() {
        let sr = 48_000usize;
        for &(freq, label) in &[(92.0f32, "low lane 92 Hz"), (1050.0f32, "body lane 1.05 kHz")] {
            let mut proc = SpectrumProcessor::new(sr as u32);
            let mut buf = Vec::with_capacity(16384);
            for i in 0..16384 {
                let t = i as f32 / sr as f32;
                buf.push((2.0 * PI * freq * t).sin());
            }
            for chunk in buf.chunks(800) {
                proc.push_samples(chunk);
            }
            let peak = proc.bands().iter().copied().fold(0.0f32, f32::max);
            let peak_idx = proc
                .bands()
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(b.1))
                .map(|(i, _)| i)
                .unwrap();
            assert!(
                (0.85..=SOFT_CAP).contains(&peak),
                "{label}: full-scale sine should land in the unstretched peak range, got {peak:.3}"
            );
            assert!(
                (proc.band_specs[peak_idx].center_hz - freq).abs() < 120.0,
                "{label}: peak landed at {} Hz",
                proc.band_specs[peak_idx].center_hz
            );
        }
    }

    #[test]
    fn stereo_antiphase_signal_does_not_cancel_out() {
        let sr = 48_000usize;
        let mut proc = SpectrumProcessor::new(sr as u32);
        let mut left = Vec::with_capacity(16_384);
        let mut right = Vec::with_capacity(16_384);
        for i in 0..16_384 {
            let t = i as f32 / sr as f32;
            let v = (2.0 * PI * 440.0 * t).sin() * 0.7;
            left.push(v);
            right.push(-v);
        }
        for c in (0..16_384).step_by(800) {
            let e = (c + 800).min(16_384);
            proc.push_stereo_samples_with_rms(&left[c..e], &right[c..e]);
        }
        let peak = proc.bands().iter().copied().fold(0.0f32, f32::max);
        assert!(
            peak >= 0.70,
            "anti-phase stereo 440 Hz should preserve power via complex-packed FFT, got {peak:.3}"
        );
    }

    #[test]
    fn linear_mode_uses_fixed_default_eq_and_shared_p90() {
        let mut a = SpectrumProcessor::new_with_params(48_000, params_for(SpectrumAlgorithm::Linear));
        let mut b = SpectrumProcessor::new_with_params(
            48_000,
            SpectrumParams {
                algorithm: SpectrumAlgorithm::Linear,
                gamma: 0.7,
                floor: 0.25,
                tilt: 3.5,
                bass_boost: 1.0,
                release_ms: 200.0,
                gain: 2.2,
                smooth3tap: false,
            },
        );
        let sr = 48_000usize;
        let signal = |idx: usize| -> f32 {
            let t = idx as f32 / sr as f32;
            let tb = t % 0.5;
            let kick = (2.0 * PI * (55.0 + 40.0 * (-tb / 0.03).exp()) * tb).sin()
                * 0.75
                * (-tb / 0.12).exp();
            kick + (2.0 * PI * 880.0 * t).sin() * 0.05
        };
        for c in 0..120 {
            let mut buf = Vec::with_capacity(HOP_SIZE);
            for k in 0..HOP_SIZE {
                buf.push(signal(c * HOP_SIZE + k).clamp(-1.0, 1.0));
            }
            a.push_samples(&buf);
            b.push_samples(&buf);
        }
        assert_eq!(a.bands(), b.bands(), "linear must ignore live slider params");
        assert_eq!(a.peaks(), b.peaks());
        assert!((a.last_ref_peak - b.last_ref_peak).abs() < 1e-6);

        // A lone full-scale 92 Hz sine through the fixed +7 dB low shelf lands at ~0.898.
        let mut lone = SpectrumProcessor::new_with_params(
            48_000,
            params_for(SpectrumAlgorithm::Linear),
        );
        feed_sine(&mut lone, 92.0, 1.0, 16_384);
        let peak = lone.bands().iter().copied().fold(0.0f32, f32::max);
        assert!(
            (0.86..=0.92).contains(&peak),
            "linear lone low peak should sit just under the soft shoulder, got {peak:.3}"
        );
    }

    fn kick_with_weak_valley(sr: usize, idx: usize) -> f32 {
        let t = idx as f32 / sr as f32;
        let tb = t % 0.5;
        let env = (tb / 0.0015).min(1.0) * (-tb / 0.085).exp();
        let kick = (2.0 * PI * (55.0 + 50.0 * (1.0 - (-tb / 0.025).exp())) * tb).sin()
            * 0.78
            * env;
        let weak = (2.0 * PI * 4200.0 * t).sin() * 0.035 + (2.0 * PI * 8200.0 * t).sin() * 0.02;
        kick + weak
    }

    #[test]
    fn three_algorithms_are_legal_and_keep_low_peak_over_weak_valley() {
        let sr = 48_000usize;
        for algorithm in [
            SpectrumAlgorithm::Linear,
            SpectrumAlgorithm::Power,
            SpectrumAlgorithm::Punch,
        ] {
            let label = algorithm.as_str();
            let mut proc = SpectrumProcessor::new_with_params(48_000, params_for(algorithm));
            let mut low_peak = 0.0f32;
            let mut valley_peak = 0.0f32;
            let mut valley_sum = 0.0f32;
            let mut collected = 0usize;
            for c in 0..240 {
                let mut buf = Vec::with_capacity(HOP_SIZE);
                for k in 0..HOP_SIZE {
                    buf.push(kick_with_weak_valley(sr, c * HOP_SIZE + k).clamp(-1.0, 1.0));
                }
                proc.push_samples(&buf);
                if c >= 60 {
                    let bands = *proc.bands();
                    let plan = build_band_plan(48_000);
                    for (b, &v) in bands.iter().enumerate() {
                        let fc = plan.specs[b].center_hz;
                        if fc <= 250.0 {
                            low_peak = low_peak.max(v);
                        } else if fc >= 5_000.0 {
                            valley_peak = valley_peak.max(v);
                            valley_sum += v;
                            collected += 1;
                        }
                    }
                }
            }
            assert_legal_output(&proc, label);
            let valley_mean = valley_sum / collected.max(1) as f32;
            println!(
                "DIAG {label}: low_peak={low_peak:.3} valley_peak={valley_peak:.3} valley_mean={valley_mean:.3}"
            );
            assert!(
                low_peak >= 0.55,
                "{label}: low kick/bass peak should dominate, got {low_peak:.3}"
            );
            assert!(
                low_peak >= valley_peak * 2.0 && valley_mean <= 0.18,
                "{label}: weak high valley should stay low: low={low_peak:.3}, valley_peak={valley_peak:.3}, valley_mean={valley_mean:.3}"
            );
        }
    }

    fn transient_program(sr: usize, idx: usize) -> f32 {
        let t = idx as f32 / sr as f32;
        let phase = t % 0.5;
        if phase < 0.11 {
            let tb = phase;
            (2.0 * PI * 62.0 * tb).sin() * 0.55 * (tb / 0.001).min(1.0) * (-tb / 0.06).exp()
        } else {
            (2.0 * PI * 330.0 * t).sin() * 0.18
                + (2.0 * PI * 990.0 * t).sin() * 0.06
        }
    }

    #[test]
    fn punch_adds_transient_layer_and_release_ms_controls_fall() {
        let sr = 48_000usize;
        let mut power = SpectrumProcessor::new_with_params(48_000, params_for(SpectrumAlgorithm::Power));
        let mut punch = SpectrumProcessor::new_with_params(48_000, params_for(SpectrumAlgorithm::Punch));
        let mut power_sum = 0.0f32;
        let mut punch_sum = 0.0f32;
        let mut power_peak = 0.0f32;
        let mut punch_peak = 0.0f32;
        let mut power_frames = Vec::new();
        let mut punch_frames = Vec::new();
        for c in 0..360 {
            let mut buf = Vec::with_capacity(HOP_SIZE);
            for k in 0..HOP_SIZE {
                buf.push(transient_program(sr, c * HOP_SIZE + k).clamp(-1.0, 1.0));
            }
            power.push_samples(&buf);
            punch.push_samples(&buf);
            if c >= 60 {
                let pv = power.bands().iter().copied().fold(0.0f32, f32::max);
                let uv = punch.bands().iter().copied().fold(0.0f32, f32::max);
                power_peak = power_peak.max(pv);
                punch_peak = punch_peak.max(uv);
                power_sum += pv;
                punch_sum += uv;
                power_frames.push(pv);
                punch_frames.push(uv);
            }
        }
        assert_legal_output(&power, "power");
        assert_legal_output(&punch, "punch");
        let frame_count = power_frames.len();
        let p_mean = power_sum / frame_count as f32;
        let u_mean = punch_sum / frame_count as f32;
        power_frames.sort_by(|a, b| a.total_cmp(b));
        punch_frames.sort_by(|a, b| a.total_cmp(b));
        let p90_idx = ((frame_count - 1) as f32 * 0.90) as usize;
        let p90_power = power_frames[p90_idx];
        let p90_punch = punch_frames[p90_idx];
        println!(
            "DIAG power/punch peaks={power_peak:.3}/{punch_peak:.3} p90={p90_power:.3}/{p90_punch:.3} means={p_mean:.3}/{u_mean:.3}"
        );
        assert!(
            punch_peak >= power_peak - 0.01,
            "punch should stay within the same soft-capped peak band: power={power_peak:.3}, punch={punch_peak:.3}"
        );
        assert!(
            p90_punch >= p90_power - 0.003,
            "punch upper envelope should stay at least level with power: power={p90_power:.3}, punch={p90_punch:.3}"
        );
        assert!(
            u_mean > p_mean + 0.01,
            "punch transient layer should visibly lift the envelope mean: power={p_mean:.3}, punch={u_mean:.3}"
        );

        // Release slider: after a strong low tone switches to a floor-level bed, the short
        // release setting must be back near zero noticeably earlier than the long setting.
        let mut fast = SpectrumProcessor::new_with_params(
            48_000,
            SpectrumParams {
                algorithm: SpectrumAlgorithm::Power,
                release_ms: 30.0,
                ..SpectrumParams::default()
            },
        );
        let mut slow = SpectrumProcessor::new_with_params(
            48_000,
            SpectrumParams {
                algorithm: SpectrumAlgorithm::Power,
                release_ms: 220.0,
                ..SpectrumParams::default()
            },
        );
        for c in 0..80 {
            let amp = if c < 60 { 0.7 } else { 0.004 };
            let mut buf = Vec::with_capacity(HOP_SIZE);
            for k in 0..HOP_SIZE {
                let t = (c * HOP_SIZE + k) as f32 / sr as f32;
                buf.push((2.0 * PI * 55.0 * t).sin() * amp);
            }
            fast.push_samples(&buf);
            slow.push_samples(&buf);
        }
        let low_count = build_band_plan(48_000).low_band_count;
        let fast_low = fast.bands()[0..low_count]
            .iter()
            .copied()
            .fold(0.0f32, f32::max);
        let slow_low = slow.bands()[0..low_count]
            .iter()
            .copied()
            .fold(0.0f32, f32::max);
        println!("DIAG release fast={fast_low:.3} slow={slow_low:.3}");
        assert!(
            fast_low < slow_low * 0.6 && slow_low > 0.05,
            "release_ms must control falling ballistic: fast={fast_low:.3}, slow={slow_low:.3}"
        );
    }

    #[test]
    fn light_music_does_not_fabricate_fake_bass() {
        let sr = 48_000usize;
        let notes = [440.0f32, 659.25, 880.0, 1318.5, 587.33, 783.99];
        let signal = move |idx: usize| -> f32 {
            let t = idx as f32 / sr as f32;
            let note_len = 0.75f32;
            let note_idx = (t / note_len).floor() as usize;
            let tn = t - note_idx as f32 * note_len;
            let f = notes[note_idx % notes.len()];
            let attack = (tn / 0.012).min(1.0);
            let env = attack * (-tn / 0.38).exp();
            let mut v = 0.0f32;
            for k in 1..=4u32 {
                let kf = k as f32;
                v += (2.0 * PI * f * kf * t).sin() * env / kf.powf(1.5);
            }
            v * 0.24 + (2.0 * PI * 1760.0 * t).sin() * 0.012
        };
        for algorithm in [
            SpectrumAlgorithm::Linear,
            SpectrumAlgorithm::Power,
            SpectrumAlgorithm::Punch,
        ] {
            let label = algorithm.as_str();
            let mut proc = SpectrumProcessor::new_with_params(48_000, params_for(algorithm));
            let mut low_peak = 0.0f32;
            let mut low_sum = 0.0f32;
            let mut low_cnt = 0usize;
            let mut mid_peak = 0.0f32;
            let plan = build_band_plan(48_000);
            for c in 0..300 {
                let mut buf = Vec::with_capacity(HOP_SIZE);
                for k in 0..HOP_SIZE {
                    buf.push(signal(c * HOP_SIZE + k).clamp(-1.0, 1.0));
                }
                proc.push_samples(&buf);
                if c >= 90 {
                    low_peak = low_peak.max(band_peak_in_range(&proc, 32.0, 250.0));
                    for (b, &v) in proc.bands().iter().enumerate() {
                        if plan.specs[b].center_hz <= 250.0 {
                            low_sum += v;
                            low_cnt += 1;
                        }
                    }
                    mid_peak = mid_peak.max(band_peak_in_range(&proc, 350.0, 1_800.0));
                }
            }
            let low_mean = low_sum / low_cnt.max(1) as f32;
            println!("DIAG light {label}: low_peak={low_peak:.4} low_mean={low_mean:.4} mid_peak={mid_peak:.3}");
            assert_legal_output(&proc, label);
            assert!(
                low_peak < 0.05 && low_mean < 0.01,
                "{label}: light music must not fabricate low bass: low_peak={low_peak:.4}, low_mean={low_mean:.4}"
            );
            assert!(
                mid_peak >= 0.35,
                "{label}: real mid notes must remain visible, got {mid_peak:.3}"
            );
        }
    }

    #[test]
    fn pause_silence_gate_recovers_to_strict_zero_for_all_algorithms() {
        let sr = 48_000usize;
        for algorithm in [
            SpectrumAlgorithm::Linear,
            SpectrumAlgorithm::Power,
            SpectrumAlgorithm::Punch,
        ] {
            let label = algorithm.as_str();
            let mut proc = SpectrumProcessor::new_with_params(48_000, params_for(algorithm));
            for c in 0..20usize {
                let mut buf = Vec::with_capacity(800);
                for k in 0..800 {
                    let t = (c * 800 + k) as f32 / sr as f32;
                    buf.push(
                        (2.0 * PI * 90.0 * t).sin() * 0.6
                            + (2.0 * PI * 1000.0 * t).sin() * 0.4,
                    );
                }
                proc.push_samples(&buf);
            }
            assert!(proc.bands().iter().copied().fold(0.0f32, f32::max) > 0.5);

            for _ in 0..18 {
                proc.step_silence();
            }
            let max_band = proc.bands().iter().copied().fold(0.0f32, f32::max);
            let pulse = proc.kick_fast();
            assert!(
                max_band < 0.05 && pulse < 0.05,
                "{label}: expected near-zero display within 300 ms of pause: max_band={max_band:.3}, pulse={pulse:.3}"
            );

            for _ in 0..150 {
                proc.step_silence();
            }
            assert!(
                proc.is_fully_settled_silent(),
                "{label}: expected fully settled silent state"
            );
            assert!(proc.bands().iter().all(|&v| v == 0.0));
            assert!(proc.peaks().iter().all(|&v| v == 0.0));
            assert_eq!(proc.kick_fast(), 0.0);
            assert_eq!(proc.kick_body(), 0.0);
            let payload = proc.payload("process", true);
            assert!(payload.bands.iter().all(|&v| v == 0));
            assert!(payload.peaks.iter().all(|&v| v == 0));
        }
    }

    #[test]
    fn smooth3tap_matches_demo_weights_and_processor_toggle() {
        let mut v = [0.0f32; NUM_BANDS];
        v[10] = 1.0;
        v[20] = 0.25;
        v[21] = 0.6;
        let out = smooth3tap(&v);
        assert!((out[0] - (v[0] * 0.9 + v[1] * 0.1)).abs() < 1e-7);
        for b in 1..NUM_BANDS - 1 {
            let expect = v[b - 1] * 0.1 + v[b] * 0.8 + v[b + 1] * 0.1;
            assert!((out[b] - expect).abs() < 1e-7, "band {b}");
        }
        assert!(
            (out[NUM_BANDS - 1] - (v[NUM_BANDS - 1] * 0.9 + v[NUM_BANDS - 2] * 0.1)).abs()
                < 1e-7
        );
        assert!((out[10] - 0.8).abs() < 1e-7);
        assert!((out[9] - 0.1).abs() < 1e-7);
        assert!((out[11] - 0.1).abs() < 1e-7);

        let sr = 48_000usize;
        let mut off = SpectrumProcessor::new_with_params(48_000, params_for(SpectrumAlgorithm::Power));
        let mut on = SpectrumProcessor::new_with_params(
            48_000,
            SpectrumParams {
                smooth3tap: true,
                ..params_for(SpectrumAlgorithm::Power)
            },
        );
        let mut max_diff = 0.0f32;
        for c in 0..120 {
            let mut buf = Vec::with_capacity(HOP_SIZE);
            for k in 0..HOP_SIZE {
                buf.push(kick_with_weak_valley(sr, c * HOP_SIZE + k).clamp(-1.0, 1.0));
            }
            off.push_samples(&buf);
            on.push_samples(&buf);
            if c >= 80 {
                for b in 0..NUM_BANDS {
                    max_diff = max_diff.max((off.bands()[b] - on.bands()[b]).abs());
                }
            }
        }
        assert_legal_output(&on, "smooth3tap");
        assert!(max_diff > 0.0001, "smooth3tap toggle must alter the mapped bars");
        assert!(max_diff <= 0.31, "3-tap must stay local and light, got {max_diff:.3}");
    }

    #[test]
    fn hot_update_processor_and_host_params_are_clamped() {
        let dirty = SpectrumParams {
            algorithm: SpectrumAlgorithm::Punch,
            gamma: 99.0,
            floor: -5.0,
            tilt: 99.0,
            bass_boost: 99.0,
            release_ms: 999.0,
            gain: 0.01,
            smooth3tap: true,
        };
        let mut proc = SpectrumProcessor::new(48_000);
        assert_eq!(proc.params().algorithm, SpectrumAlgorithm::Power);
        let applied = proc.set_params(dirty);
        assert_eq!(applied.algorithm, SpectrumAlgorithm::Punch);
        assert!((applied.gamma - 3.2).abs() < 1e-6);
        assert_eq!(applied.floor, 0.0);
        assert!((applied.tilt - 4.0).abs() < 1e-6);
        assert!((applied.bass_boost - 14.0).abs() < 1e-6);
        assert!((applied.release_ms - 220.0).abs() < 1e-6);
        assert!((applied.gain - 0.6).abs() < 1e-6);
        assert!(applied.smooth3tap);
        assert_eq!(proc.params(), applied);

        feed_sine(&mut proc, 55.0, 0.7, 48_000 / 2);
        proc.set_params(params_for(SpectrumAlgorithm::Power));
        feed_sine(&mut proc, 55.0, 0.7, 48_000 / 4);
        assert_legal_output(&proc, "hot-switch");

        let host = AudioSpectrumHost::new_detached();
        assert_eq!(host.params(), SpectrumParams::default());
        let host_applied = host.set_params(dirty);
        assert_eq!(host_applied, applied);
        assert_eq!(host.params(), applied);
        host.shutdown();
    }

    #[test]
    fn beat_detector_pulses_on_low_frequency_bursts_and_decays() {
        let mut proc = SpectrumProcessor::new(48_000);
        let sr = 48_000usize;
        let mut max_beat = 0.0f32;
        for burst in 0..4 {
            for i in 0..sr * 120 / 1000 {
                let t = (burst * sr / 2 + i) as f32 / sr as f32;
                let s = (2.0 * PI * 60.0 * t).sin() * 0.85;
                proc.push_samples(&[s]);
                if i % 512 == 0 {
                    max_beat = max_beat.max(proc.beat());
                }
            }
            let after_burst = proc.beat();
            for i in 0..sr * 320 / 1000 {
                let t = (burst * sr / 2 + sr * 120 / 1000 + i) as f32 / sr as f32;
                let s = (2.0 * PI * 60.0 * t).sin() * 0.02;
                proc.push_samples(&[s]);
            }
            let decayed = proc.beat();
            if burst == 1 {
                assert!(
                    after_burst > 0.35,
                    "beat should trigger on kick, got {after_burst}"
                );
                assert!(
                    decayed < after_burst,
                    "beat should decay in gap ({after_burst} -> {decayed})"
                );
            }
        }
        assert!(
            max_beat > 0.7,
            "kick bursts should reach a strong pulse, got {max_beat}"
        );
    }

    #[test]
    fn bass_pulse_rejects_high_frequency_only_transients() {
        let sr = 48_000usize;
        let mut proc = SpectrumProcessor::new(sr as u32);
        let mut max_pulse = 0.0f32;
        for chunk_idx in 0..48 {
            let mut buf = Vec::with_capacity(800);
            let burst = if chunk_idx % 8 < 2 { 0.65 } else { 0.05 };
            for k in 0..800 {
                let t = (chunk_idx * 800 + k) as f32 / sr as f32;
                buf.push((2.0 * PI * 2800.0 * t).sin() * burst);
            }
            proc.push_samples(&buf);
            max_pulse = max_pulse.max(proc.kick_fast());
        }
        assert!(
            max_pulse < 0.12,
            "2800Hz-only transient bursts must not trigger fake bass_pulse, got {max_pulse:.3}"
        );
    }

    #[test]
    fn payload_serializes_contract_fields() {
        let proc = SpectrumProcessor::new(48_000);
        let payload = proc.payload("process", true);
        assert_eq!(NUM_BANDS, 64);
        assert_eq!(payload.bands.len(), 64);
        assert_eq!(payload.peaks.len(), 64);
        assert_eq!(payload.source, "process");
        assert!(payload.active);
        let json = serde_json::to_value(&payload).expect("payload serializes");
        let mut keys: Vec<&str> = json
            .as_object()
            .expect("payload is a JSON object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "active",
                "bands",
                "bass",
                "beat",
                "kick_body",
                "kick_fast",
                "mid",
                "peaks",
                "source",
                "ts_ms",
            ],
            "payload field set must stay byte-for-byte contract compatible"
        );
        for key in [
            "bands",
            "peaks",
            "beat",
            "kick_fast",
            "kick_body",
            "bass",
            "mid",
            "source",
            "active",
            "ts_ms",
        ] {
            assert!(json.get(key).is_some(), "missing field {key}");
        }
    }

    #[test]
    fn host_parks_when_inactive_and_only_active_while_playing_visible_and_enabled() {
        let host = AudioSpectrumHost::new_detached();
        assert!(wait_until(800, || host.status().parked));
        let s = host.status();
        assert!(!s.active && s.parked);
        assert_eq!(s.emitted_frames, 0);
        host.set_playing(true);
        assert!(wait_until(800, || {
            let st = host.status();
            st.active && st.parked
        }));
        assert!(wait_until(800, || host.status().fallback_frames >= 1));
        assert!(host.status().emitted_frames >= 1);
        assert_eq!(host.status().source, "fallback");

        let rest_before = host.status().rest_frames;
        host.set_playing(false);
        assert!(wait_until(800, || {
            let st = host.status();
            !st.active && st.parked && st.rest_frames == rest_before + 1
        }));

        host.set_playing(true);
        assert!(wait_until(800, || host.status().active));
        let rest_before = host.status().rest_frames;
        host.set_visible(false);
        assert!(wait_until(800, || {
            let st = host.status();
            !st.active && st.parked
        }));
        thread::sleep(Duration::from_millis(60));
        assert_eq!(host.status().rest_frames, rest_before);

        host.set_visible(true);
        assert!(wait_until(800, || host.status().active));
        host.set_mode("off");
        assert!(wait_until(800, || {
            let st = host.status();
            !st.active && st.parked
        }));
        let emitted = host.status().emitted_frames;
        thread::sleep(Duration::from_millis(80));
        assert_eq!(
            host.status().emitted_frames,
            emitted,
            "parked host must not emit"
        );

        host.set_mode("cover");
        host.set_playing(true);
        assert!(wait_until(800, || host.status().active));
        host.shutdown();
        let st = host.status();
        assert!(st.shutdown && !st.active && st.parked);
        let emitted_after = st.emitted_frames;
        thread::sleep(Duration::from_millis(60));
        assert_eq!(host.status().emitted_frames, emitted_after);
    }

    #[test]
    fn host_rest_frame_payload_is_zeroed() {
        let payload = HostShared::rest_payload("loopback");
        assert_eq!(payload.bands, vec![0u8; NUM_BANDS]);
        assert_eq!(payload.peaks, vec![0u8; NUM_BANDS]);
        assert_eq!(payload.beat, 0.0);
        assert_eq!(payload.kick_fast, 0.0);
        assert_eq!(payload.kick_body, 0.0);
        assert_eq!(payload.bass, 0.0);
        assert_eq!(payload.mid, 0.0);
        assert_eq!(payload.source, "loopback");
        assert!(!payload.active);
    }
}
