//! Playback IPC commands exposed to the React frontend.

use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::api::models::{Track, QUALITY_LEVELS};
use crate::api::music;
use crate::audio::engine::{PlayerEngine, PlayerQueueSnapshot, PlayerSnapshot};
use crate::audio::queue::{PlayMode, QueueKind};
use crate::audio::signal_path::AudioSignalPath;
use crate::audio::sleep_timer::SleepTimerSnapshot;
use crate::audio::spectrum::AudioSpectrumHost;
use crate::state::{AppState, PlaySource};

/// Minimum spacing between full `playback_memory` writes triggered by the volume slider.
pub const VOLUME_SAVE_THROTTLE: Duration = Duration::from_millis(700);

/// Throttle state for volume persistence (leading edge + one trailing save).
#[derive(Debug, Default)]
pub struct VolumeSaveGate {
    last_saved: Option<Instant>,
    scheduled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolumeSaveDecision {
    /// Persist immediately (first event or cooldown elapsed).
    SaveNow,
    /// Coalesced into the already-scheduled trailing save.
    Skip,
    /// Persist once after `Duration` so the final slider value is always flushed.
    ScheduleAfter(Duration),
}

/// Pure throttle decision so slider drags coalesce into at most ~1 write/sec
/// plus one guaranteed trailing save. `engine.set_volume` itself is never delayed.
pub fn decide_volume_save(gate: &mut VolumeSaveGate, now: Instant) -> VolumeSaveDecision {
    match gate.last_saved {
        None => {
            gate.last_saved = Some(now);
            gate.scheduled = false;
            VolumeSaveDecision::SaveNow
        }
        Some(last) if now.saturating_duration_since(last) >= VOLUME_SAVE_THROTTLE => {
            gate.last_saved = Some(now);
            gate.scheduled = false;
            VolumeSaveDecision::SaveNow
        }
        Some(_) if gate.scheduled => VolumeSaveDecision::Skip,
        Some(last) => {
            gate.scheduled = true;
            VolumeSaveDecision::ScheduleAfter(
                VOLUME_SAVE_THROTTLE.saturating_sub(now.saturating_duration_since(last)),
            )
        }
    }
}

/// Persist the latest playback memory (queues, track, position, mode, volume) into SQLite.
pub(crate) fn save_player_memory<R: Runtime>(app: &AppHandle<R>, engine: &PlayerEngine) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let mem = engine.export_memory();
    if let Err(err) = state.db.save_playback_memory(&mem) {
        eprintln!("[player] save_playback_memory failed: {err}");
    }
}

/// Lightweight 2s position-only checkpoint into SQLite's single `playback_position` key.
pub(crate) fn save_player_position<R: Runtime>(app: &AppHandle<R>, snap: &PlayerSnapshot) {
    let Some(track) = snap.current_track.as_ref() else {
        return;
    };
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    if let Err(err) = state.db.save_playback_position(
        track.id,
        snap.position_ms,
        snap.duration_ms.max(track.duration_ms),
        snap.host_timestamp_ms,
    ) {
        eprintln!("[player] save_playback_position failed: {err}");
    }
}

/// Sync the latest playback snapshot + cached lyrics to LumenBar's Tier 1 Named Pipe feed.
pub(crate) fn sync_lumen_feed<R: Runtime>(app: &AppHandle<R>, snap: &PlayerSnapshot) {
    let Some(lumen) = app.try_state::<Arc<crate::system::lumen_feed::LumenFeedHost>>() else {
        return;
    };
    let lyric = snap
        .current_track
        .as_ref()
        .and_then(|t| app.try_state::<AppState>().and_then(|st| st.active_lyric_arc(t.id)));
    lumen.sync_snapshot(snap, lyric);
}

/// Broadcast the latest playback snapshot to any open WebviewWindow and sync LumenBar feed.
pub(crate) fn emit_player_state<R: Runtime>(app: &AppHandle<R>, snap: &PlayerSnapshot) {
    let _ = app.emit("furina://player-state", snap);
    // Phase 25: start/stop WASAPI spectrum capture in lockstep with playback state.
    if let Some(host) = app.try_state::<Arc<AudioSpectrumHost>>() {
        host.set_playing(snap.playing);
    }
    sync_lumen_feed(app, snap);
}

/// Hand the best available source to libmpv:
/// 1. Finished offline download on disk (local-first);
/// 2. Pre-resolved stream from the ~15s preload hook;
/// 3. On-demand async resolution via `/weapi/song/enhance/player/url/v1` (with legacy `/url` fallback).
pub(crate) fn consume_play_source<R: Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    engine: &Arc<PlayerEngine>,
    track_id: u64,
) -> bool {
    consume_play_source_at(app, state, engine, track_id, 0)
}

pub(crate) fn consume_play_source_at<R: Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    engine: &Arc<PlayerEngine>,
    track_id: u64,
    start_pos_ms: u64,
) -> bool {
    match state.resolve_play_source(track_id) {
        Some(PlaySource::Local { path }) => {
            let rc = engine.open_url_at(&path, start_pos_ms);
            state.mark_consumed(track_id);
            eprintln!("[player] local-first track={track_id} path={path} mpv_rc={rc}");
            if let Some(snap) = engine.mark_stream_ready(track_id, "local".to_string()) {
                emit_player_state(app, &snap);
            }
            true
        }
        Some(PlaySource::Preload(stream)) if start_pos_ms == 0 => {
            let rc = engine.open_url_at(&stream.url, 0);
            state.mark_consumed(track_id);
            eprintln!(
                "[player] consumed preloaded stream track={} level={} mpv_rc={rc}",
                track_id, stream.level
            );
            if let Some(snap) = engine.mark_stream_ready(track_id, stream.level) {
                emit_player_state(app, &snap);
            }
            true
        }
        Some(PlaySource::Preload(_)) | None => {
            if !engine.mpv_loaded() || track_id == 0 {
                return false;
            }
            if !state.try_begin_resolve(track_id) {
                return false;
            }
            let api = state.api.clone();
            let engine = engine.clone();
            let quality = engine.quality();
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                match music::song_url_v1(&api, track_id, &quality).await {
                    Ok(track_url) => {
                        if let Some(url) = track_url.url {
                            let still_current = engine
                                .current_track()
                                .map(|t| t.id == track_id)
                                .unwrap_or(false);
                            if still_current {
                                let resume_ms = if start_pos_ms > 0 {
                                    engine.snapshot().position_ms
                                } else {
                                    0
                                };
                                let rc = engine.open_url_at(&url, resume_ms);
                                eprintln!(
                                    "[player] on-demand stream track={track_id} level={} br={} start_ms={resume_ms} mpv_rc={rc}",
                                    track_url.level, track_url.br
                                );
                                if rc >= 0 {
                                    if let Some(snap) =
                                        engine.mark_stream_ready(track_id, track_url.level)
                                    {
                                        emit_player_state(&app_handle, &snap);
                                    }
                                } else if let Some(snap) = engine.fail_stream(
                                    track_id,
                                    format!("音频引擎加载流失败（rc={rc}）"),
                                ) {
                                    emit_player_state(&app_handle, &snap);
                                }
                            }
                        } else {
                            let msg = "版权受限或当前账号无权播放该曲目".to_string();
                            eprintln!(
                                "[player] no playable url returned for track={track_id} level={quality}"
                            );
                            if let Some(snap) = engine.fail_stream(track_id, msg) {
                                emit_player_state(&app_handle, &snap);
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[player] on-demand url resolve failed for track={track_id}: {err}");
                        if let Some(snap) =
                            engine.fail_stream(track_id, format!("音源获取失败：{err}"))
                        {
                            emit_player_state(&app_handle, &snap);
                        }
                    }
                }
            });
            state.mark_consumed(track_id);
            true
        }
    }
}

fn parse_mode(mode: &str) -> PlayMode {
    match mode.trim().to_ascii_lowercase().as_str() {
        "single" => PlayMode::Single,
        "shuffle" => PlayMode::Shuffle,
        _ => PlayMode::Sequential,
    }
}

#[tauri::command]
pub fn get_player_snapshot(engine: State<'_, Arc<PlayerEngine>>) -> PlayerSnapshot {
    engine.snapshot()
}

#[tauri::command]
pub fn get_player_queue(engine: State<'_, Arc<PlayerEngine>>) -> PlayerQueueSnapshot {
    engine.queue_snapshot()
}

#[tauri::command]
pub fn player_append_to_queue(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    tracks: Vec<Track>,
) -> PlayerQueueSnapshot {
    let (queue_snap, added) = engine.append_to_queue(tracks);
    if added > 0 {
        save_player_memory(&app, &engine);
    }
    queue_snap
}

#[tauri::command]
pub fn get_audio_signal_path(engine: State<'_, Arc<PlayerEngine>>) -> AudioSignalPath {
    engine.signal_path_snapshot()
}

#[tauri::command]
pub fn player_toggle_play(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
) -> PlayerSnapshot {
    let snap = engine.toggle_play();
    if snap.playing {
        if let Some(track) = snap.current_track.as_ref() {
            if !state.is_consumed(track.id) || !engine.has_active_media() {
                state.clear_consumed();
                consume_play_source_at(&app, &state, &engine, track.id, snap.position_ms);
            }
        }
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_select_track(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
    track: Track,
) -> PlayerSnapshot {
    let track_id = track.id;
    state.clear_consumed();
    let snap = engine.select_track(track);
    consume_play_source(&app, &state, &engine, track_id);
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_play_tracks(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
    tracks: Vec<Track>,
    start_index: Option<usize>,
) -> PlayerSnapshot {
    let start = start_index.unwrap_or(0);
    state.clear_consumed();
    engine.set_active_queue(QueueKind::Normal);
    let snap = engine.play_tracks(tracks, start);
    if let Some(track) = snap.current_track.as_ref() {
        consume_play_source(&app, &state, &engine, track.id);
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_play_heart(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
    tracks: Vec<Track>,
    current_track_id: Option<u64>,
) -> PlayerSnapshot {
    state.clear_consumed();
    let snap = engine.play_heart(tracks, current_track_id);
    if let Some(track) = snap.current_track.as_ref() {
        consume_play_source(&app, &state, &engine, track.id);
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_next_track(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
) -> PlayerSnapshot {
    state.clear_consumed();
    let snap = engine.next_track();
    if let Some(track) = snap.current_track.as_ref() {
        consume_play_source(&app, &state, &engine, track.id);
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_prev_track(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
) -> PlayerSnapshot {
    state.clear_consumed();
    let snap = engine.prev_track();
    if let Some(track) = snap.current_track.as_ref() {
        consume_play_source(&app, &state, &engine, track.id);
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_set_mode(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    mode: String,
) -> PlayerSnapshot {
    let snap = engine.set_mode(parse_mode(&mode));
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_set_active_queue(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    kind: String,
) -> PlayerSnapshot {
    let kind = if kind.eq_ignore_ascii_case("heart") {
        QueueKind::Heart
    } else {
        QueueKind::Normal
    };
    let snap = engine.set_active_queue(kind);
    save_player_memory(&app, &engine);
    snap
}

#[tauri::command]
pub fn player_set_quality(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
    quality: String,
) -> String {
    let prev_quality = engine.quality();
    let normalized = engine.set_quality(&quality);
    if !QUALITY_LEVELS.contains(&normalized.as_str()) {
        return "standard".to_string();
    }
    // If the user explicitly changed quality while a non-local track is actively playing/loaded,
    // re-resolve the stream seamlessly at the current playback position.
    if prev_quality != normalized {
        let snap = engine.snapshot();
        if snap.playing || engine.has_active_media() {
            if let Some(track) = snap.current_track.as_ref() {
                if track.id > 0 && snap.stream_level.as_deref() != Some("local") {
                    state.clear_consumed();
                    consume_play_source_at(&app, &state, &engine, track.id, snap.position_ms);
                }
            }
        }
    }
    normalized
}

#[tauri::command]
pub fn player_set_volume(
    app: AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    volume: f32,
) -> PlayerSnapshot {
    // libmpv volume is updated immediately for a smooth slider; the full
    // PlaybackMemory (up to 800 queued tracks) is persisted on a leading+trailing
    // throttle instead of on every `input` event.
    let snap = engine.set_volume(volume);
    let decision = {
        let mut gate = state
            .volume_save_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        decide_volume_save(&mut gate, Instant::now())
    };
    match decision {
        VolumeSaveDecision::SaveNow => save_player_memory(&app, &engine),
        VolumeSaveDecision::ScheduleAfter(delay) => {
            let app_cb = app.clone();
            let engine_cb = engine.inner().clone();
            tauri::async_runtime::spawn_blocking(move || {
                std::thread::sleep(delay);
                if let Some(st) = app_cb.try_state::<AppState>() {
                    if let Ok(mut gate) = st.volume_save_gate.lock() {
                        gate.scheduled = false;
                        gate.last_saved = Some(Instant::now());
                    }
                }
                save_player_memory(&app_cb, &engine_cb);
            });
        }
        VolumeSaveDecision::Skip => {}
    }
    snap
}

#[tauri::command]
pub fn player_set_speed(
    app: AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    speed: f64,
) -> PlayerSnapshot {
    let snap = engine.set_playback_speed(speed);
    if let Ok(mut cfg) = state.try_settings() {
        if cfg.keep_speed_on_track_change {
            cfg.playback_speed = snap.playback_rate;
            if let Ok(saved) = crate::storage::settings::save_settings(&state.db, cfg) {
                crate::commands::settings::remember_applied_settings(&state, &saved);
            }
        }
    }
    emit_player_state(&app, &snap);
    snap
}

#[tauri::command]
pub fn player_get_sleep_timer(engine: State<'_, Arc<PlayerEngine>>) -> SleepTimerSnapshot {
    engine.sleep_timer_snapshot()
}

#[tauri::command]
pub fn player_set_sleep_timer(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    enabled: bool,
    minutes: Option<u32>,
    finish_current_track: Option<bool>,
    extend_minutes: Option<u32>,
) -> PlayerSnapshot {
    let snap = engine.set_sleep_timer(enabled, minutes, finish_current_track, extend_minutes);
    if engine.take_sleep_timer_paused() {
        save_player_memory(&app, &engine);
    }
    emit_player_state(&app, &snap);
    snap
}

#[tauri::command]
pub fn player_seek(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    position_ms: u64,
) -> PlayerSnapshot {
    let snap = engine.seek(position_ms);
    if let Some(smtc) = app.try_state::<Arc<crate::system::smtc::HiddenSmtcHost>>() {
        smtc.sync_timeline(crate::system::smtc::SmtcTimeline {
            position_ms: snap.position_ms,
            duration_ms: snap.duration_ms,
            playing: snap.playing && snap.current_track.is_some(),
        });
    }
    sync_lumen_feed(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}
#[cfg(test)]
mod volume_gate_tests {
    use super::*;

    #[test]
    fn volume_save_gate_throttles_drag_bursts_with_trailing_save() {
        let mut gate = VolumeSaveGate::default();
        let t0 = Instant::now();
        // Leading edge persists immediately.
        assert_eq!(decide_volume_save(&mut gate, t0), VolumeSaveDecision::SaveNow);
        // Rapid drag events within the window are coalesced.
        assert!(matches!(
            decide_volume_save(&mut gate, t0 + Duration::from_millis(50)),
            VolumeSaveDecision::ScheduleAfter(_)
        ));
        assert_eq!(
            decide_volume_save(&mut gate, t0 + Duration::from_millis(120)),
            VolumeSaveDecision::Skip
        );
        assert_eq!(
            decide_volume_save(&mut gate, t0 + Duration::from_millis(300)),
            VolumeSaveDecision::Skip
        );
        // After the throttle window the next event persists again immediately.
        let later = t0 + VOLUME_SAVE_THROTTLE + Duration::from_millis(1);
        assert_eq!(decide_volume_save(&mut gate, later), VolumeSaveDecision::SaveNow);
        // And the cycle repeats.
        let sched = decide_volume_save(&mut gate, later + Duration::from_millis(10));
        match sched {
            VolumeSaveDecision::ScheduleAfter(delay) => {
                assert!(delay <= VOLUME_SAVE_THROTTLE && delay > Duration::ZERO)
            }
            other => panic!("expected trailing schedule, got {other:?}"),
        }
    }
}
