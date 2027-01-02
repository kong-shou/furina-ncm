//! Playback volume fade controller pure logic + config.
//!
//! The engine owns a monotonic generation token (`AtomicU64`) so any fade
//! thread can be cancelled instantaneously when a newer user action arrives
//! (rapid play/pause, track switch, manual volume drag). Fades are computed
//! from elapsed wall time with a smoothstep curve to avoid clicks.

use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// Default duration for play/pause fades (ms).
pub const FADE_PLAY_PAUSE_DEFAULT_MS: u32 = 250;
/// Default duration for track-switch fades (ms).
pub const FADE_TRACK_SWITCH_DEFAULT_MS: u32 = 400;
/// Minimum allowed fade duration (ms).
pub const FADE_MS_MIN: u32 = 0;
/// Maximum allowed fade duration (ms).
pub const FADE_MS_MAX: u32 = 3000;

/// Persisted fade configuration (stored as individual keys in `settings`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct FadeConfig {
    /// Enable fade-in on play/resume and fade-out on pause.
    pub play_pause_enabled: bool,
    /// Play/pause fade duration in milliseconds (`0..=3000`).
    pub play_pause_ms: u32,
    /// Enable fade-out on old track + fade-in on new track.
    pub track_switch_enabled: bool,
    /// Track-switch fade duration in milliseconds (`0..=3000`).
    pub track_switch_ms: u32,
}

impl Default for FadeConfig {
    fn default() -> Self {
        Self {
            play_pause_enabled: true,
            play_pause_ms: FADE_PLAY_PAUSE_DEFAULT_MS,
            track_switch_enabled: true,
            track_switch_ms: FADE_TRACK_SWITCH_DEFAULT_MS,
        }
    }
}

/// Clamp a duration into the supported `0..=3000` ms range.
pub fn clamp_fade_ms(ms: u32) -> u32 {
    ms.clamp(FADE_MS_MIN, FADE_MS_MAX)
}

impl FadeConfig {
    /// Validate and normalize all fields (never trust JS / persisted input).
    pub fn sanitize(mut self) -> Self {
        self.play_pause_ms = clamp_fade_ms(self.play_pause_ms);
        self.track_switch_ms = clamp_fade_ms(self.track_switch_ms);
        self
    }

    /// Effective play/pause fade duration (`0` disables the fade).
    pub fn effective_play_pause_ms(self) -> u32 {
        if self.play_pause_enabled {
            clamp_fade_ms(self.play_pause_ms)
        } else {
            0
        }
    }

    /// Effective track-switch fade duration (`0` disables the fade).
    pub fn effective_track_switch_ms(self) -> u32 {
        if self.track_switch_enabled {
            clamp_fade_ms(self.track_switch_ms)
        } else {
            0
        }
    }
}

/// Monotonic token allocation for cancellation. Each new fade bumps the token;
/// a running fade only continues while its captured token is still current.
pub fn next_generation(token: &AtomicU64) -> u64 {
    token.fetch_add(1, Ordering::SeqCst) + 1
}

/// Cancel any in-flight fade by advancing the generation token.
pub fn cancel_generation(token: &AtomicU64) -> u64 {
    token.fetch_add(1, Ordering::SeqCst) + 1
}

/// Whether a fade captured at `captured` is still the active generation.
pub fn is_current(token: &AtomicU64, captured: u64) -> bool {
    token.load(Ordering::SeqCst) == captured
}

/// Smoothstep ease-in-out gain (`0.0..=1.0`) for `elapsed_ms / duration_ms`.
pub fn fade_gain(elapsed_ms: u32, duration_ms: u32) -> f32 {
    if duration_ms == 0 || elapsed_ms >= duration_ms {
        return 1.0;
    }
    if elapsed_ms == 0 {
        return 0.0;
    }
    let t = (elapsed_ms as f32 / duration_ms as f32).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Interpolate volume from `from` to `to` for a fade at `elapsed_ms`.
/// Always clamped to the valid `0.0..=1.0` range and monotonic.
pub fn fade_volume(from: f32, to: f32, elapsed_ms: u32, duration_ms: u32) -> f32 {
    let from = if from.is_finite() { from.clamp(0.0, 1.0) } else { 0.0 };
    let to = if to.is_finite() { to.clamp(0.0, 1.0) } else { 0.0 };
    let gain = fade_gain(elapsed_ms, duration_ms);
    (from + (to - from) * gain).clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_contract() {
        let cfg = FadeConfig::default();
        assert!(cfg.play_pause_enabled);
        assert_eq!(cfg.play_pause_ms, 250);
        assert!(cfg.track_switch_enabled);
        assert_eq!(cfg.track_switch_ms, 400);
        assert_eq!(cfg, FadeConfig::default().sanitize());
    }

    #[test]
    fn sanitize_clamps_and_effective_respects_toggle() {
        let dirty = FadeConfig {
            play_pause_enabled: true,
            play_pause_ms: 99_999,
            track_switch_enabled: false,
            track_switch_ms: 5_000,
        }
        .sanitize();
        assert_eq!(dirty.play_pause_ms, FADE_MS_MAX);
        assert_eq!(dirty.track_switch_ms, FADE_MS_MAX);
        assert_eq!(dirty.effective_play_pause_ms(), 3000);
        assert_eq!(dirty.effective_track_switch_ms(), 0);

        let off = FadeConfig {
            play_pause_enabled: false,
            play_pause_ms: 250,
            track_switch_enabled: true,
            track_switch_ms: 0,
        }
        .sanitize();
        assert_eq!(off.effective_play_pause_ms(), 0);
        assert_eq!(off.effective_track_switch_ms(), 0);
    }

    #[test]
    fn serde_roundtrip_and_missing_fields_use_defaults() {
        let cfg = FadeConfig {
            play_pause_enabled: false,
            play_pause_ms: 100,
            track_switch_enabled: true,
            track_switch_ms: 600,
        };
        let json = serde_json::to_string(&cfg).unwrap();
        let back: FadeConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(back, cfg);
        let partial: FadeConfig = serde_json::from_str(r#"{"play_pause_ms":500}"#).unwrap();
        assert!(partial.play_pause_enabled);
        assert_eq!(partial.play_pause_ms, 500);
        assert_eq!(partial.track_switch_ms, 400);
    }

    #[test]
    fn generation_token_cancels_previous_fade() {
        let token = AtomicU64::new(0);
        let first = next_generation(&token);
        assert!(is_current(&token, first));
        let second = next_generation(&token);
        assert_ne!(first, second);
        assert!(!is_current(&token, first));
        assert!(is_current(&token, second));
        let cancelled = cancel_generation(&token);
        assert_eq!(cancelled, second + 1);
        assert!(!is_current(&token, second));
    }

    #[test]
    fn curve_endpoints_and_monotonicity() {
        assert_eq!(fade_gain(0, 250), 0.0);
        assert_eq!(fade_gain(125, 250), 0.5);
        assert_eq!(fade_gain(250, 250), 1.0);
        assert_eq!(fade_gain(999, 250), 1.0);
        // Zero duration is an instant jump.
        assert_eq!(fade_volume(0.2, 0.9, 0, 0), 0.9);
        // Fade in from silence reaches target at the end.
        assert_eq!(fade_volume(0.0, 0.8, 0, 400), 0.0);
        assert_eq!(fade_volume(0.0, 0.8, 400, 400), 0.8);
        // Fade out reaches zero.
        assert_eq!(fade_volume(0.8, 0.0, 400, 400), 0.0);
        let mut prev = 0.0_f32;
        for t in 0..=400 {
            let v = fade_volume(0.0, 1.0, t, 400);
            assert!(v >= prev - 1e-6, "curve must be monotonic at {t}ms");
            assert!((0.0..=1.0).contains(&v));
            prev = v;
        }
    }

    #[test]
    fn fade_volume_handles_bad_inputs() {
        assert_eq!(fade_volume(f32::NAN, 0.5, 100, 200), fade_volume(0.0, 0.5, 100, 200));
        assert_eq!(fade_volume(0.5, f32::INFINITY, 100, 200), fade_volume(0.5, 0.0, 100, 200));
        assert_eq!(fade_volume(-2.0, 3.0, 200, 200), 1.0);
    }
}
