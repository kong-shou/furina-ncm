//! Lightweight sleep timer state machine driven by the resident 250ms engine tick.
//!
//! Supports preset / custom minute countdowns, live extension, and an optional
//! "finish current track before pausing" mode so playback never cuts abruptly
//! mid-song when desired.

use serde::{Deserialize, Serialize};

pub const SLEEP_TIMER_MIN_MINUTES: u32 = 1;
pub const SLEEP_TIMER_MAX_MINUTES: u32 = 720;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct SleepTimerSnapshot {
    pub active: bool,
    /// Configured countdown length in minutes (`0` when in pure end-of-track mode).
    pub duration_minutes: u32,
    /// When true, reaching 0 waits for the current track's EOF before pausing.
    pub finish_current_track: bool,
    /// True once countdown has elapsed (or direct end-of-track mode was selected)
    /// and playback will pause right before advancing/repeating at EOF.
    pub waiting_track_end: bool,
    /// Wall-clock deadline in Unix epoch milliseconds (`None` if inactive or waiting for EOF).
    pub target_timestamp_ms: Option<u64>,
    /// Remaining countdown milliseconds at snapshot time (`0` when inactive or waiting for EOF).
    pub remaining_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SleepTimerOutcome {
    None,
    /// Countdown hit 0 while a track is playing and `finish_current_track` is enabled.
    EnteredWaitingTrackEnd,
    /// Countdown hit 0 (or `finish_current_track` was disabled while already waiting) -> pause now.
    PauseNow,
    /// Countdown hit 0 while already paused/idle -> timer simply cleared.
    ExpiredWhileIdle,
}

#[derive(Debug, Clone, Default)]
pub struct SleepTimerState {
    active: bool,
    duration_minutes: u32,
    finish_current_track: bool,
    waiting_track_end: bool,
    target_timestamp_ms: Option<u64>,
}

pub fn clamp_sleep_minutes(minutes: u32) -> u32 {
    minutes.clamp(SLEEP_TIMER_MIN_MINUTES, SLEEP_TIMER_MAX_MINUTES)
}

impl SleepTimerState {
    pub fn cancel(&mut self) {
        self.active = false;
        self.duration_minutes = 0;
        self.finish_current_track = false;
        self.waiting_track_end = false;
        self.target_timestamp_ms = None;
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn finish_current_track(&self) -> bool {
        self.finish_current_track
    }

    pub fn is_waiting_track_end(&self) -> bool {
        self.active && self.waiting_track_end
    }

    pub fn target_timestamp_ms(&self) -> Option<u64> {
        if self.active && !self.waiting_track_end {
            self.target_timestamp_ms
        } else {
            None
        }
    }

    /// Start or replace the sleep timer.
    /// - `minutes == 0 && finish_current_track`: pause right after the current track ends.
    /// - `minutes == 0 && !finish_current_track`: cancel the timer.
    /// - `minutes > 0`: countdown for `minutes` (clamped to `1..=720`).
    pub fn start_minutes(&mut self, minutes: u32, finish_current_track: bool, now_ms: u64) {
        if minutes == 0 {
            if finish_current_track {
                self.active = true;
                self.duration_minutes = 0;
                self.finish_current_track = true;
                self.waiting_track_end = true;
                self.target_timestamp_ms = None;
            } else {
                self.cancel();
            }
            return;
        }
        let clamped = clamp_sleep_minutes(minutes);
        let delta_ms = u64::from(clamped).saturating_mul(60_000);
        self.active = true;
        self.duration_minutes = clamped;
        self.finish_current_track = finish_current_track;
        self.waiting_track_end = false;
        self.target_timestamp_ms = Some(now_ms.saturating_add(delta_ms));
    }

    /// Extend the active timer by `extra_minutes`, or start a fresh timer if inactive.
    pub fn extend_minutes(&mut self, extra_minutes: u32, now_ms: u64) {
        let extra = clamp_sleep_minutes(extra_minutes);
        let max_ms = u64::from(SLEEP_TIMER_MAX_MINUTES).saturating_mul(60_000);
        let extra_ms = u64::from(extra).saturating_mul(60_000);

        if !self.active {
            self.start_minutes(extra, false, now_ms);
            return;
        }

        if self.waiting_track_end {
            let keep_finish = self.finish_current_track;
            self.start_minutes(extra, keep_finish, now_ms);
            return;
        }

        let current_rem = self
            .target_timestamp_ms
            .map(|t| t.saturating_sub(now_ms))
            .unwrap_or(0);
        let next_rem = current_rem.saturating_add(extra_ms).min(max_ms);
        self.target_timestamp_ms = Some(now_ms.saturating_add(next_rem));
        self.duration_minutes = self
            .duration_minutes
            .saturating_add(extra)
            .min(SLEEP_TIMER_MAX_MINUTES);
        self.waiting_track_end = false;
    }

    /// Toggle whether the timer waits for the current track to finish.
    /// If the countdown had already elapsed and was waiting for EOF, disabling
    /// `finish_current_track` triggers an immediate pause.
    pub fn set_finish_current_track(
        &mut self,
        finish: bool,
        is_playing_track: bool,
    ) -> SleepTimerOutcome {
        if !self.active {
            if finish {
                self.active = true;
                self.duration_minutes = 0;
                self.finish_current_track = true;
                self.waiting_track_end = true;
                self.target_timestamp_ms = None;
            }
            return SleepTimerOutcome::None;
        }
        self.finish_current_track = finish;
        if self.waiting_track_end && !finish {
            self.cancel();
            return if is_playing_track {
                SleepTimerOutcome::PauseNow
            } else {
                SleepTimerOutcome::ExpiredWhileIdle
            };
        }
        SleepTimerOutcome::None
    }

    /// Evaluate wall-clock deadline on each tick.
    pub fn evaluate(&mut self, now_ms: u64, is_playing_track: bool) -> SleepTimerOutcome {
        if !self.active || self.waiting_track_end {
            return SleepTimerOutcome::None;
        }
        let Some(target) = self.target_timestamp_ms else {
            return SleepTimerOutcome::None;
        };
        if now_ms < target {
            return SleepTimerOutcome::None;
        }

        if self.finish_current_track && is_playing_track {
            self.waiting_track_end = true;
            self.target_timestamp_ms = None;
            return SleepTimerOutcome::EnteredWaitingTrackEnd;
        }

        self.cancel();
        if is_playing_track {
            SleepTimerOutcome::PauseNow
        } else {
            SleepTimerOutcome::ExpiredWhileIdle
        }
    }

    /// Called at track EOF right before advancing/repeating.
    /// Returns `true` when playback should pause instead of switching tracks.
    pub fn consume_track_end(&mut self) -> bool {
        if self.active && self.waiting_track_end {
            self.cancel();
            true
        } else {
            false
        }
    }

    pub fn snapshot(&self, now_ms: u64) -> SleepTimerSnapshot {
        let remaining_ms = if self.active && !self.waiting_track_end {
            self.target_timestamp_ms
                .map(|t| t.saturating_sub(now_ms))
                .unwrap_or(0)
        } else {
            0
        };
        SleepTimerSnapshot {
            active: self.active,
            duration_minutes: self.duration_minutes,
            finish_current_track: self.finish_current_track,
            waiting_track_end: self.waiting_track_end,
            target_timestamp_ms: self.target_timestamp_ms(),
            remaining_ms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn countdown_expires_immediately_when_finish_track_disabled() {
        let mut st = SleepTimerState::default();
        st.start_minutes(15, false, 10_000);
        let snap = st.snapshot(10_000 + 5 * 60_000);
        assert!(snap.active);
        assert!(!snap.waiting_track_end);
        assert_eq!(snap.remaining_ms, 10 * 60_000);
        assert_eq!(st.evaluate(10_000 + 14 * 60_000, true), SleepTimerOutcome::None);

        assert_eq!(
            st.evaluate(10_000 + 15 * 60_000, true),
            SleepTimerOutcome::PauseNow
        );
        assert!(!st.snapshot(10_000 + 15 * 60_000).active);
    }

    #[test]
    fn countdown_transitions_to_waiting_track_end_and_consumes_at_eof() {
        let mut st = SleepTimerState::default();
        st.start_minutes(1, true, 1_000);
        assert_eq!(
            st.evaluate(61_000, true),
            SleepTimerOutcome::EnteredWaitingTrackEnd
        );
        let snap = st.snapshot(62_000);
        assert!(snap.active);
        assert!(snap.waiting_track_end);
        assert_eq!(snap.remaining_ms, 0);
        assert_eq!(snap.target_timestamp_ms, None);

        assert!(st.consume_track_end());
        assert!(!st.is_active());
        assert!(!st.consume_track_end());
    }

    #[test]
    fn direct_end_of_track_mode_arms_immediately_and_can_extend() {
        let mut st = SleepTimerState::default();
        st.start_minutes(0, true, 5_000);
        let snap = st.snapshot(5_000);
        assert!(snap.active);
        assert_eq!(snap.duration_minutes, 0);
        assert!(snap.waiting_track_end);
        assert!(snap.finish_current_track);

        // Extending switches from waiting-EOF back into a timed countdown keeping finish_current_track
        st.extend_minutes(15, 6_000);
        let extended = st.snapshot(6_000);
        assert!(extended.active);
        assert!(!extended.waiting_track_end);
        assert!(extended.finish_current_track);
        assert_eq!(extended.remaining_ms, 15 * 60_000);
    }

    #[test]
    fn disabling_finish_track_while_waiting_pauses_immediately() {
        let mut st = SleepTimerState::default();
        st.start_minutes(0, true, 1_000);
        assert_eq!(
            st.set_finish_current_track(false, true),
            SleepTimerOutcome::PauseNow
        );
        assert!(!st.is_active());
    }

    #[test]
    fn expires_cleanly_while_idle_without_waiting() {
        let mut st = SleepTimerState::default();
        st.start_minutes(1, true, 1_000);
        assert_eq!(
            st.evaluate(62_000, false),
            SleepTimerOutcome::ExpiredWhileIdle
        );
        assert!(!st.is_active());
    }

    #[test]
    fn minutes_are_clamped_to_safe_bounds() {
        let mut st = SleepTimerState::default();
        st.start_minutes(9999, false, 1_000);
        assert_eq!(st.snapshot(1_000).duration_minutes, SLEEP_TIMER_MAX_MINUTES);
        assert_eq!(
            st.snapshot(1_000).remaining_ms,
            u64::from(SLEEP_TIMER_MAX_MINUTES) * 60_000
        );
    }
}
