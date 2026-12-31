//! Direct Tier 1 native lyric & clock feed to LumenBar (`\\.\pipe\LumenBar.NativeLyricFeed.v1`).
//!
//! Sends parsed official NetEase YRC word-level lyrics (with LRC fallback and `ytlrc`/`tlyric`
//! translations) alongside millisecond `libmpv` playback clock anchors over a local-only
//! Windows Named Pipe so LumenBar renders 60fps true KTV karaoke sweeps and progress sync
//! without redundant HTTP lyric fetches or UIA scraping.
//!
//! Zero idle overhead:
//! - When no track is active, the writer thread parks completely on a `Condvar`.
//! - When LumenBar is not running, pipe reconnect probes are throttled to once every 2s.
//! - Uses `Arc<LyricData>` + revision numbers so steady 250ms ticks perform zero lyric clones.

use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::audio::engine::PlayerSnapshot;
use crate::lyric::parser::LyricData;

/// Well-known local-only Windows Named Pipe matching `lumen-bar`'s Tier 1 receiver.
pub const LUMEN_PIPE_NAME: &str = r"\\.\pipe\LumenBar.NativeLyricFeed.v1";

const SOURCE_NAME: &str = "FurinaNCM";
const APP_ID: &str = "furina-ncm";
const DEFAULT_TTL_MS: u64 = 12_000;
const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(2_500);
const RECONNECT_INTERVAL: Duration = Duration::from_millis(2_000);
const CLOCK_DRIFT_THRESHOLD_MS: u64 = 120;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WireLyricWord {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ruby: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub romaji: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WireLyricLine {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ruby: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub romaji: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<WireLyricWord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NativeFeedMessage {
    Track {
        v: u8,
        source_name: String,
        app_id: String,
        track_id: String,
        title: String,
        artist: String,
        album: String,
        duration_ms: u64,
        position_ms: u64,
        host_timestamp_ms: u64,
        playing: bool,
        playback_rate: f64,
        lyric_format: String,
        has_lyrics: bool,
        #[serde(default)]
        instrumental: bool,
        lines: Vec<WireLyricLine>,
        ttl_ms: u64,
    },
    Clock {
        v: u8,
        track_id: String,
        position_ms: u64,
        duration_ms: u64,
        host_timestamp_ms: u64,
        playing: bool,
        playback_rate: f64,
        ttl_ms: u64,
    },
    Clear {
        v: u8,
    },
}

pub fn convert_lyric_lines(data: &LyricData) -> Vec<WireLyricLine> {
    if data.instrumental && data.lines.is_empty() {
        return Vec::new();
    }
    data.lines
        .iter()
        .filter(|line| !line.text.trim().is_empty())
        .map(|line| {
            let words = line
                .words
                .iter()
                .filter(|w| !w.text.is_empty())
                .map(|w| WireLyricWord {
                    start_ms: w.start_ms,
                    end_ms: w.end_ms.max(w.start_ms),
                    text: w.text.clone(),
                    ruby: w
                        .ruby
                        .as_ref()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty()),
                    romaji: w
                        .romaji
                        .as_ref()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty()),
                })
                .collect();
            WireLyricLine {
                start_ms: line.start_ms,
                end_ms: line.end_ms.max(line.start_ms),
                text: line.text.trim().to_string(),
                translation: line
                    .translation
                    .as_ref()
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty()),
                ruby: line
                    .ruby
                    .as_ref()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                romaji: line
                    .romaji
                    .as_ref()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                words,
            }
        })
        .collect()
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sanitize_rate(rate: f64) -> f64 {
    if rate.is_finite() && rate > 0.0 {
        rate.clamp(0.5, 2.0)
    } else {
        1.0
    }
}

#[derive(Debug, Clone)]
struct DesiredTrack {
    track_id: u64,
    title: String,
    artist: String,
    album: String,
    duration_ms: u64,
    position_ms: u64,
    host_timestamp_ms: u64,
    playing: bool,
    playback_rate: f64,
    lyric_rev: u64,
    lyric_loaded: bool,
    lyric: Option<Arc<LyricData>>,
}

impl DesiredTrack {
    fn extrapolated_position_ms(&self, now_ms: u64) -> u64 {
        let rate = sanitize_rate(self.playback_rate);
        let pos = if self.playing && now_ms > self.host_timestamp_ms {
            let delta = (now_ms - self.host_timestamp_ms).min(5_000);
            let scaled = ((delta as f64) * rate).round() as u64;
            self.position_ms.saturating_add(scaled)
        } else {
            self.position_ms
        };
        if self.duration_ms > 0 {
            pos.min(self.duration_ms)
        } else {
            pos
        }
    }

    fn build_track_message(&self, now_ms: u64) -> NativeFeedMessage {
        let (lyric_format, instrumental, lines) = match self.lyric.as_ref() {
            Some(data) => (
                data.source.clone(),
                data.instrumental,
                convert_lyric_lines(data),
            ),
            None => (String::new(), false, Vec::new()),
        };
        NativeFeedMessage::Track {
            v: 1,
            source_name: SOURCE_NAME.to_string(),
            app_id: APP_ID.to_string(),
            track_id: self.track_id.to_string(),
            title: self.title.clone(),
            artist: self.artist.clone(),
            album: self.album.clone(),
            duration_ms: self.duration_ms,
            position_ms: self.extrapolated_position_ms(now_ms),
            host_timestamp_ms: now_ms,
            playing: self.playing,
            playback_rate: sanitize_rate(self.playback_rate),
            lyric_format,
            has_lyrics: self.lyric_loaded || !lines.is_empty(),
            instrumental,
            lines,
            ttl_ms: DEFAULT_TTL_MS,
        }
    }

    fn build_clock_message(&self, now_ms: u64) -> NativeFeedMessage {
        NativeFeedMessage::Clock {
            v: 1,
            track_id: self.track_id.to_string(),
            position_ms: self.extrapolated_position_ms(now_ms),
            duration_ms: self.duration_ms,
            host_timestamp_ms: now_ms,
            playing: self.playing,
            playback_rate: sanitize_rate(self.playback_rate),
            ttl_ms: DEFAULT_TTL_MS,
        }
    }
}

#[derive(Debug)]
struct SentAnchor {
    track_id: Option<u64>,
    lyric_rev: u64,
    lyric_loaded: bool,
    playing: bool,
    playback_rate: f64,
    duration_ms: u64,
    position_ms: u64,
    sent_at: Option<Instant>,
}

impl Default for SentAnchor {
    fn default() -> Self {
        Self {
            track_id: None,
            lyric_rev: 0,
            lyric_loaded: false,
            playing: false,
            playback_rate: 1.0,
            duration_ms: 0,
            position_ms: 0,
            sent_at: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendDecision {
    None,
    Track,
    Clock,
}

impl SentAnchor {
    fn reset(&mut self) {
        self.track_id = None;
        self.lyric_rev = 0;
        self.lyric_loaded = false;
        self.playing = false;
        self.playback_rate = 1.0;
        self.duration_ms = 0;
        self.position_ms = 0;
        self.sent_at = None;
    }

    fn decide(&self, desired: &DesiredTrack, now_inst: Instant, now_ms: u64) -> SendDecision {
        if self.track_id != Some(desired.track_id)
            || self.lyric_rev != desired.lyric_rev
            || self.lyric_loaded != desired.lyric_loaded
        {
            return SendDecision::Track;
        }
        let desired_rate = sanitize_rate(desired.playback_rate);
        if self.playing != desired.playing
            || self.duration_ms != desired.duration_ms
            || (self.playback_rate - desired_rate).abs() > 0.005
        {
            return SendDecision::Clock;
        }
        let Some(prev_at) = self.sent_at else {
            return SendDecision::Track;
        };
        let elapsed_inst = now_inst.saturating_duration_since(prev_at);
        if elapsed_inst >= HEARTBEAT_INTERVAL {
            return SendDecision::Clock;
        }
        let expected_pos = if self.playing {
            let scaled = (elapsed_inst.as_secs_f64() * 1000.0 * self.playback_rate).round() as u64;
            self.position_ms.saturating_add(scaled)
        } else {
            self.position_ms
        };
        let cur_pos = desired.extrapolated_position_ms(now_ms);
        if cur_pos.abs_diff(expected_pos) > CLOCK_DRIFT_THRESHOLD_MS {
            return SendDecision::Clock;
        }
        SendDecision::None
    }

    fn record(&mut self, desired: &DesiredTrack, now_inst: Instant, now_ms: u64) {
        self.track_id = Some(desired.track_id);
        self.lyric_rev = desired.lyric_rev;
        self.lyric_loaded = desired.lyric_loaded;
        self.playing = desired.playing;
        self.playback_rate = sanitize_rate(desired.playback_rate);
        self.duration_ms = desired.duration_ms;
        self.position_ms = desired.extrapolated_position_ms(now_ms);
        self.sent_at = Some(now_inst);
    }
}

#[derive(Default)]
struct SharedFeedState {
    desired: Option<DesiredTrack>,
    version: u64,
    shutdown: bool,
}

/// Asynchronous non-blocking LumenBar native lyric & clock feed producer.
pub struct LumenFeedHost {
    shared: Arc<(Mutex<SharedFeedState>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl LumenFeedHost {
    pub fn spawn() -> Arc<Self> {
        Self::spawn_for_pipe(LUMEN_PIPE_NAME.to_string())
    }

    pub fn spawn_for_pipe(pipe_name: String) -> Arc<Self> {
        let shared = Arc::new((Mutex::new(SharedFeedState::default()), Condvar::new()));
        let shared_bg = Arc::clone(&shared);
        let handle = thread::Builder::new()
            .name("furina-lumen-feed".to_string())
            .spawn(move || {
                run_writer_loop(pipe_name, shared_bg);
            })
            .ok();
        Arc::new(Self {
            shared,
            worker: Mutex::new(handle),
        })
    }

    /// Push the latest `PlayerSnapshot` + optional cached `Arc<LyricData>` (with monotonic `lyric_rev`).
    pub fn sync_snapshot(
        &self,
        snap: &PlayerSnapshot,
        lyric: Option<(u64, Arc<LyricData>)>,
    ) {
        let (lock, cvar) = &*self.shared;
        let Ok(mut state) = lock.lock() else {
            return;
        };
        if state.shutdown {
            return;
        }
        let next = snap.current_track.as_ref().and_then(|t| {
            let title = t.title.trim();
            if title.is_empty() {
                return None;
            }
            let (lyric_rev, lyric_loaded, lyric_arc) = match lyric {
                Some((rev, arc)) => (rev, true, Some(arc)),
                None => (0, false, None),
            };
            Some(DesiredTrack {
                track_id: t.id,
                title: title.to_string(),
                artist: t.artist.trim().to_string(),
                album: t.album.trim().to_string(),
                duration_ms: snap.duration_ms.max(t.duration_ms),
                position_ms: snap.position_ms,
                host_timestamp_ms: if snap.host_timestamp_ms > 0 {
                    snap.host_timestamp_ms
                } else {
                    now_unix_ms()
                },
                playing: snap.playing,
                playback_rate: sanitize_rate(snap.playback_rate),
                lyric_rev,
                lyric_loaded,
                lyric: lyric_arc,
            })
        });

        let should_wake = match (&state.desired, &next) {
            (None, None) => false,
            (Some(_), None) | (None, Some(_)) => true,
            (Some(prev), Some(curr)) => {
                if prev.track_id != curr.track_id
                    || prev.playing != curr.playing
                    || (prev.playback_rate - curr.playback_rate).abs() > 0.005
                    || prev.duration_ms != curr.duration_ms
                    || prev.lyric_rev != curr.lyric_rev
                    || prev.lyric_loaded != curr.lyric_loaded
                {
                    true
                } else {
                    // Wake immediately on seek / buffering drift > threshold
                    let expected = prev.extrapolated_position_ms(curr.host_timestamp_ms);
                    curr.position_ms.abs_diff(expected) > CLOCK_DRIFT_THRESHOLD_MS
                }
            }
        };

        state.desired = next;
        if should_wake {
            state.version = state.version.wrapping_add(1);
            cvar.notify_one();
        }
    }

    /// Wake immediately when `lyric_new` finishes hydrating lyrics for the currently playing track.
    pub fn notify_lyric_ready(&self, track_id: u64, lyric_rev: u64, data: Arc<LyricData>) {
        let (lock, cvar) = &*self.shared;
        let Ok(mut state) = lock.lock() else {
            return;
        };
        if state.shutdown {
            return;
        }
        if let Some(ref mut desired) = state.desired {
            if desired.track_id == track_id {
                desired.lyric_rev = lyric_rev;
                desired.lyric_loaded = true;
                desired.lyric = Some(data);
                state.version = state.version.wrapping_add(1);
                cvar.notify_one();
            }
        }
    }

    /// Send `Clear` to LumenBar (if connected) and cleanly stop the writer thread.
    pub fn shutdown(&self) {
        {
            let (lock, cvar) = &*self.shared;
            if let Ok(mut state) = lock.lock() {
                state.shutdown = true;
                state.desired = None;
                state.version = state.version.wrapping_add(1);
                cvar.notify_one();
            }
        }
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}

impl Drop for LumenFeedHost {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(windows)]
fn write_ndjson_line(file: &mut std::fs::File, msg: &NativeFeedMessage) -> bool {
    use std::io::Write;
    let Ok(mut json) = serde_json::to_string(msg) else {
        return true;
    };
    json.push('\n');
    file.write_all(json.as_bytes()).is_ok() && file.flush().is_ok()
}

#[cfg(windows)]
fn run_writer_loop(pipe_name: String, shared: Arc<(Mutex<SharedFeedState>, Condvar)>) {
    use std::fs::{File, OpenOptions};

    let (lock, cvar) = &*shared;
    let mut pipe: Option<File> = None;
    let mut sent = SentAnchor::default();
    let mut last_connect_try: Option<Instant> = None;

    loop {
        let (desired, shutdown, seen_version) = {
            let Ok(guard) = lock.lock() else {
                return;
            };
            (guard.desired.clone(), guard.shutdown, guard.version)
        };

        if shutdown {
            if let Some(mut f) = pipe.take() {
                let _ = write_ndjson_line(&mut f, &NativeFeedMessage::Clear { v: 1 });
            }
            return;
        }

        let Some(track) = desired else {
            if sent.track_id.is_some() {
                if let Some(ref mut f) = pipe {
                    if !write_ndjson_line(f, &NativeFeedMessage::Clear { v: 1 }) {
                        pipe = None;
                    }
                }
                sent.reset();
            }
            // Idle: park completely on condvar (0% CPU)
            if let Ok(mut guard) = lock.lock() {
                while !guard.shutdown && guard.desired.is_none() && guard.version == seen_version {
                    match cvar.wait(guard) {
                        Ok(g) => guard = g,
                        Err(_) => return,
                    }
                }
            }
            continue;
        };

        // Ensure pipe connection (throttled when LumenBar is not running)
        if pipe.is_none() {
            let now = Instant::now();
            let can_try = last_connect_try
                .map(|t| now.saturating_duration_since(t) >= RECONNECT_INTERVAL)
                .unwrap_or(true);
            if can_try {
                last_connect_try = Some(now);
                if let Ok(file) = OpenOptions::new().write(true).open(&pipe_name) {
                    pipe = Some(file);
                    sent.reset();
                }
            }
        }

        if let Some(ref mut f) = pipe {
            let now_inst = Instant::now();
            let now_ms = now_unix_ms();
            let decision = sent.decide(&track, now_inst, now_ms);
            let write_ok = match decision {
                SendDecision::None => true,
                SendDecision::Track => {
                    let msg = track.build_track_message(now_ms);
                    let ok = write_ndjson_line(f, &msg);
                    if ok {
                        sent.record(&track, now_inst, now_ms);
                    }
                    ok
                }
                SendDecision::Clock => {
                    let msg = track.build_clock_message(now_ms);
                    let ok = write_ndjson_line(f, &msg);
                    if ok {
                        sent.record(&track, now_inst, now_ms);
                    }
                    ok
                }
            };
            if !write_ok {
                pipe = None;
                sent.reset();
                last_connect_try = Some(Instant::now());
            }
        }

        let wait_dur = if pipe.is_some() {
            HEARTBEAT_INTERVAL
        } else {
            RECONNECT_INTERVAL
        };
        if let Ok(guard) = lock.lock() {
            if !guard.shutdown && guard.version == seen_version {
                let _ = cvar.wait_timeout(guard, wait_dur);
            }
        }
    }
}

#[cfg(not(windows))]
fn run_writer_loop(_pipe_name: String, shared: Arc<(Mutex<SharedFeedState>, Condvar)>) {
    let (lock, cvar) = &*shared;
    if let Ok(mut guard) = lock.lock() {
        while !guard.shutdown {
            match cvar.wait(guard) {
                Ok(g) => guard = g,
                Err(_) => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyric::parser::parse_lyric;

    #[test]
    fn wire_conversion_preserves_yrc_words_and_translations() {
        let yrc = "[1000,3000](1000,1000,0)Si (2000,1000,0)je (3000,1000,0)suis\n";
        let tlyric = "[00:01.00]若我化作\n";
        let data = parse_lyric(Some(yrc), "", Some(tlyric));
        let wire = convert_lyric_lines(&data);
        assert_eq!(wire.len(), 1);
        assert_eq!(wire[0].start_ms, 1000);
        assert_eq!(wire[0].end_ms, 4000);
        assert_eq!(wire[0].text, "Si je suis");
        assert_eq!(wire[0].translation.as_deref(), Some("若我化作"));
        assert_eq!(wire[0].words.len(), 3);
        assert_eq!(wire[0].words[1].start_ms, 2000);
        assert_eq!(wire[0].words[1].end_ms, 3000);
    }

    #[test]
    fn sent_anchor_decisions_handle_track_lyric_seek_pause_and_heartbeat() {
        let t0 = Instant::now();
        let mut sent = SentAnchor::default();
        let mut desired = DesiredTrack {
            track_id: 100,
            title: "轻涟".to_string(),
            artist: "HOYO-MiX".to_string(),
            album: "枫丹".to_string(),
            duration_ms: 200_000,
            position_ms: 10_000,
            host_timestamp_ms: 1_000_000,
            playing: true,
            playback_rate: 1.0,
            lyric_rev: 0,
            lyric_loaded: false,
            lyric: None,
        };

        // First push sends full Track
        assert_eq!(sent.decide(&desired, t0, 1_000_000), SendDecision::Track);
        sent.record(&desired, t0, 1_000_000);

        // Steady playback +250ms -> no redundant packet
        desired.position_ms = 10_250;
        desired.host_timestamp_ms = 1_000_250;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(250), 1_000_250),
            SendDecision::None
        );

        // Seek jump +15s -> immediate Clock packet
        desired.position_ms = 25_250;
        desired.host_timestamp_ms = 1_000_300;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(300), 1_000_300),
            SendDecision::Clock
        );
        sent.record(&desired, t0 + Duration::from_millis(300), 1_000_300);

        // Lyric arrives -> immediate full Track packet
        desired.lyric_rev = 1;
        desired.lyric_loaded = true;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(400), 1_000_400),
            SendDecision::Track
        );
        sent.record(&desired, t0 + Duration::from_millis(400), 1_000_400);

        // Heartbeat after 2.6s -> Clock packet
        desired.position_ms = 27_950;
        desired.host_timestamp_ms = 1_003_000;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(3_000), 1_003_000),
            SendDecision::Clock
        );

        // Pause -> immediate Clock packet
        sent.record(&desired, t0 + Duration::from_millis(3_000), 1_003_000);
        desired.playing = false;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(3_050), 1_003_050),
            SendDecision::Clock
        );

        // Speed change to 1.5x -> immediate Clock packet & rate-scaled extrapolation
        desired.playing = true;
        desired.playback_rate = 1.5;
        desired.position_ms = 28_000;
        desired.host_timestamp_ms = 1_003_100;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(3_100), 1_003_100),
            SendDecision::Clock
        );
        sent.record(&desired, t0 + Duration::from_millis(3_100), 1_003_100);
        // 400ms real time at 1.5x -> +600ms song time -> no drift packet
        desired.position_ms = 28_600;
        desired.host_timestamp_ms = 1_003_500;
        assert_eq!(
            sent.decide(&desired, t0 + Duration::from_millis(3_500), 1_003_500),
            SendDecision::None
        );
    }

    #[test]
    fn wire_messages_serialize_to_expected_ndjson_tags() {
        let desired = DesiredTrack {
            track_id: 7,
            title: "La Vaguelette".to_string(),
            artist: "HOYO-MiX".to_string(),
            album: "Fontaine".to_string(),
            duration_ms: 180_000,
            position_ms: 5_000,
            host_timestamp_ms: 100_000,
            playing: true,
            playback_rate: 1.25,
            lyric_rev: 1,
            lyric_loaded: true,
            lyric: Some(Arc::new(parse_lyric(
                Some("[5000,2000](5000,1000,0)La (6000,1000,0)mer\n"),
                "",
                Some("[00:05.00]大海\n"),
            ))),
        };
        let track_json = serde_json::to_string(&desired.build_track_message(100_080)).unwrap();
        assert!(track_json.contains("\"type\":\"track\""));
        assert!(track_json.contains("\"source_name\":\"FurinaNCM\""));
        assert!(track_json.contains("\"lyric_format\":\"yrc\""));
        assert!(track_json.contains("\"playback_rate\":1.25"));
        // 80ms * 1.25x = +100ms
        assert!(track_json.contains("\"position_ms\":5100"));

        let clock_json = serde_json::to_string(&desired.build_clock_message(100_160)).unwrap();
        assert!(clock_json.contains("\"type\":\"clock\""));
        assert!(clock_json.contains("\"playback_rate\":1.25"));
        assert!(clock_json.contains("\"position_ms\":5200"));

        let clear_json = serde_json::to_string(&NativeFeedMessage::Clear { v: 1 }).unwrap();
        assert!(clear_json.contains("\"type\":\"clear\""));
    }

    #[test]
    fn wire_messages_serialize_instrumental_and_phonetics_matching_lumenbar() {
        let inst = DesiredTrack {
            track_id: 9,
            title: "Fontaine Theme".to_string(),
            artist: "HOYO-MiX".to_string(),
            album: "Fontaine".to_string(),
            duration_ms: 120_000,
            position_ms: 1_000,
            host_timestamp_ms: 100_000,
            playing: true,
            playback_rate: 1.0,
            lyric_rev: 2,
            lyric_loaded: true,
            lyric: Some(Arc::new(LyricData::instrumental("netease"))),
        };
        let inst_json = serde_json::to_string(&inst.build_track_message(100_000)).unwrap();
        assert!(inst_json.contains("\"instrumental\":true"));
        assert!(inst_json.contains("\"lyric_format\":\"instrumental\""));
        assert!(inst_json.contains("\"lines\":[]"));

        let jp = crate::lyric::parser::parse_lyric_full(
            Some("[1000,2000](1000,1000,0)星(2000,1000,0)海\n"),
            "",
            Some("[00:01.00]星海\n"),
            Some("[1000,2000](1000,1000,0)hoshi (2000,1000,0)umi\n"),
            false,
        );
        let wire = convert_lyric_lines(&jp);
        assert_eq!(wire[0].romaji.as_deref(), Some("hoshi umi"));
        assert_eq!(wire[0].words[0].romaji.as_deref(), Some("hoshi"));
        assert_eq!(wire[0].words[1].romaji.as_deref(), Some("umi"));
    }
}
