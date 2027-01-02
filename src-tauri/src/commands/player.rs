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
///
/// Whether playback must (re)acquire a source. Pure so all entry points
/// (IPC / tray / SMTC / global hotkey) share one decision.
pub fn needs_source_start(is_consumed: bool, has_active_media: bool, loading: bool) -> bool {
    !is_consumed || !has_active_media || loading
}

/// Unified "ensure playback actually starts" helper used by every play/resume entry point.
/// Returns the fresh snapshot when a source acquisition was initiated (or failed), `None`
/// when there was nothing to do (not playing, or media is already loaded and playing).
pub fn ensure_playback_started<R: Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    engine: &Arc<PlayerEngine>,
) -> Option<PlayerSnapshot> {
    let snap = engine.snapshot();
    if !snap.playing {
        return None;
    }
    let track = snap.current_track.as_ref()?;
    if track.id == 0 {
        return None;
    }
    if !needs_source_start(
        state.is_consumed(track.id),
        engine.has_active_media(),
        snap.loading,
    ) {
        return None;
    }
    // Same track already resolving on demand: do not spawn a duplicate request.
    if state.is_resolving(track.id) {
        return Some(engine.snapshot());
    }
    state.clear_consumed();
    let started = consume_play_source_at(app, state, engine, track.id, snap.position_ms);
    if !started && !engine.mpv_loaded() {
        if let Some(failed) = engine.fail_stream(track.id, "音频引擎不可用".to_string()) {
            emit_player_state(app, &failed);
            return Some(failed);
        }
    }
    Some(engine.snapshot())
}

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
    if track_id == 0 {
        return false;
    }
    match state.resolve_play_source(track_id) {
        Some(PlaySource::Local { path }) => {
            state.cancel_pending_resolve();
            let token = state.bump_play_seq();
            let rc = engine.open_url_at(&path, start_pos_ms);
            eprintln!("[player] local-first track={track_id} path={path} mpv_rc={rc}");
            if rc >= 0 {
                state.mark_consumed(track_id);
                if let Some(snap) =
                    engine.mark_stream_ready(track_id, "local".to_string(), 0, None)
                {
                    emit_player_state(app, &snap);
                }
                true
            } else {
                state.finish_resolve(track_id, token);
                state.clear_consumed();
                if let Some(snap) =
                    engine.fail_stream(track_id, format!("音频引擎加载失败（rc={rc}）"))
                {
                    emit_player_state(app, &snap);
                }
                false
            }
        }
        Some(PlaySource::Preload(stream)) => {
            // Preload was resolved in this process (or eager next-track preload); reuse its
            // URL at any start offset. A cold start simply never has a preload entry.
            state.cancel_pending_resolve();
            let token = state.bump_play_seq();
            let rc = engine.open_url_at(&stream.url, start_pos_ms);
            eprintln!(
                "[player] consumed preloaded stream track={} level={} start_ms={start_pos_ms} mpv_rc={rc}",
                track_id, stream.level
            );
            if rc >= 0 {
                state.mark_consumed(track_id);
                if let Some(snap) = engine.mark_stream_ready(
                    track_id,
                    stream.level,
                    stream.br,
                    stream.encode_type,
                ) {
                    emit_player_state(app, &snap);
                }
                true
            } else {
                state.finish_resolve(track_id, token);
                state.clear_consumed();
                if let Some(snap) =
                    engine.fail_stream(track_id, format!("音频引擎加载失败（rc={rc}）"))
                {
                    emit_player_state(app, &snap);
                }
                false
            }
        }
        None => {
            if !engine.mpv_loaded() {
                return false;
            }
            // A resolve for this same track is already in flight: reuse it.
            if state.is_resolving(track_id) {
                return true;
            }
            // New generation: any older in-flight resolve becomes stale.
            state.clear_consumed();
            let token = state.bump_play_seq();
            if !state.try_begin_resolve(track_id) {
                return true;
            }
            let api = state.api.clone();
            let engine = engine.clone();
            let quality = engine.quality();
            // Per-track target: never request tiers this track cannot offer (or this account
            // cannot play); the global preferred quality itself stays untouched.
            let request_level = engine
                .current_track()
                .map(|t| music::resolve_request_level(&quality, &t))
                .unwrap_or_else(|| quality.clone());
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let result = music::song_url_v1(&api, track_id, &request_level).await;
                let Some(st) = app_handle.try_state::<AppState>() else {
                    return;
                };
                let still_current = st.current_play_seq() == token
                    && engine
                        .current_track()
                        .map(|t| t.id == track_id)
                        .unwrap_or(false);
                if !still_current {
                    st.finish_resolve(track_id, token);
                    return;
                }
                match result {
                    Ok(track_url) => {
                        if let Some(url) = track_url.url {
                            // While loading, engine.snapshot().position_ms is frozen at the
                            // real resume position (restored progress / current playback).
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
                                st.mark_consumed(track_id);
                                if let Some(snap) = engine.mark_stream_ready(
                                    track_id,
                                    track_url.level,
                                    track_url.br,
                                    track_url.encode_type,
                                ) {
                                    emit_player_state(&app_handle, &snap);
                                }
                            } else {
                                st.finish_resolve(track_id, token);
                                st.clear_consumed();
                                if let Some(snap) = engine.fail_stream(
                                    track_id,
                                    format!("音频引擎加载流失败（rc={rc}）"),
                                ) {
                                    emit_player_state(&app_handle, &snap);
                                }
                            }
                        } else {
                            let msg = "版权受限或当前账号无权播放该曲目".to_string();
                            eprintln!(
                                "[player] no playable url returned for track={track_id} level={request_level}"
                            );
                            st.finish_resolve(track_id, token);
                            st.clear_consumed();
                            if let Some(snap) = engine.fail_stream(track_id, msg) {
                                emit_player_state(&app_handle, &snap);
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[player] on-demand url resolve failed for track={track_id}: {err}");
                        st.finish_resolve(track_id, token);
                        st.clear_consumed();
                        if let Some(snap) =
                            engine.fail_stream(track_id, format!("音源获取失败：{err}"))
                        {
                            emit_player_state(&app_handle, &snap);
                        }
                    }
                }
            });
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
        ensure_playback_started(&app, &state, &engine);
    } else {
        // Pausing cancels any in-flight on-demand resolve.
        state.cancel_pending_resolve();
    }
    let snap = engine.snapshot();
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
    state: State<'_, AppState>,
    kind: String,
) -> PlayerSnapshot {
    let kind = if kind.eq_ignore_ascii_case("heart") {
        QueueKind::Heart
    } else {
        QueueKind::Normal
    };
    state.clear_consumed();
    let snap = engine.set_active_queue(kind);
    if snap.playing {
        if let Some(track) = snap.current_track.as_ref() {
            if track.id > 0 {
                consume_play_source(&app, &state, &engine, track.id);
            }
        }
    }
    let snap = engine.snapshot();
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
                    state.cancel_pending_resolve();
                    // A preload resolved at the old quality must not be reused.
                    let _ = state.take_preload(track.id);
                    state.clear_consumed();
                    state.bump_play_seq();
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
    state: State<'_, AppState>,
    position_ms: u64,
) -> PlayerSnapshot {
    // A manual seek supersedes any pending resume target / in-flight resolve.
    state.cancel_pending_resolve();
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

/// Insert tracks right after the currently playing one ("下一首播放").
/// Deduplicates by track ID and never interrupts playback.
#[tauri::command]
pub fn player_insert_next(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    tracks: Vec<Track>,
) -> PlayerQueueSnapshot {
    let (queue_snap, inserted) = engine.play_next(tracks);
    if inserted > 0 {
        save_player_memory(&app, &engine);
    }
    queue_snap
}

/// Remove a single track from the active queue.
#[tauri::command]
pub fn player_remove_from_queue(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    track_id: u64,
) -> PlayerQueueSnapshot {
    let queue_snap = engine.remove_from_queue(track_id);
    save_player_memory(&app, &engine);
    queue_snap
}

/// Drop every track from the active queue.
#[tauri::command]
pub fn player_clear_queue(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
) -> PlayerQueueSnapshot {
    let queue_snap = engine.clear_queue();
    save_player_memory(&app, &engine);
    queue_snap
}

/// Arm / disarm "stop after the current track" (one-shot, engine-reset on natural finish).
#[tauri::command]
pub fn player_set_stop_after_current(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    on: bool,
) -> PlayerSnapshot {
    let snap = engine.set_stop_after_current(on);
    emit_player_state(&app, &snap);
    save_player_memory(&app, &engine);
    snap
}

/// Relative seek (fast-forward / rewind), clamped to the track bounds.
#[tauri::command]
pub fn player_seek_by(
    app: AppHandle,
    engine: State<'_, Arc<PlayerEngine>>,
    state: State<'_, AppState>,
    delta_sec: f64,
) -> PlayerSnapshot {
    // A manual seek supersedes any pending resume target / in-flight resolve.
    state.cancel_pending_resolve();
    let snap = engine.seek_by(delta_sec);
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

/// Set the global lyric offset (±10s, runtime-only; the frontend persists its own copy).
/// Returns the clamped value that was actually stored.
#[tauri::command]
pub fn player_set_lyric_offset(state: State<'_, AppState>, offset_ms: i64) -> i64 {
    state.set_lyric_offset_ms(offset_ms)
}

#[tauri::command]
pub fn player_get_lyric_offset(state: State<'_, AppState>) -> i64 {
    state.lyric_offset_ms()
}

#[cfg(test)]
mod volume_gate_tests {
    use super::*;

    #[test]
    fn needs_source_start_matrix() {
        // Cold start: restored paused session, nothing handed to mpv yet.
        assert!(needs_source_start(false, false, true));
        assert!(needs_source_start(false, false, false));
        // Media gone even though a previous open was marked consumed.
        assert!(needs_source_start(true, false, true));
        // Not yet consumed for this track.
        assert!(needs_source_start(false, true, false));
        // Already loaded, consumed and playing: loaded-pause resume must NOT reopen.
        assert!(!needs_source_start(true, true, false));
    }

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
