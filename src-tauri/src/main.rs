#![allow(dead_code)]
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod audio;
mod commands;
mod download;
mod lyric;
mod state;
mod storage;
mod system;

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

use api::cloud::CloudUploadManager;
use api::models::{Playlist, ResolvedStream, Track};
use audio::engine::{EngineEvents, PlayerEngine};
use audio::spectrum::AudioSpectrumHost;
use commands::auth::{auth_logout, auth_profile, auth_qr_check, auth_qr_create};
use commands::cloud::{
    cloud_delete, cloud_list, cloud_match, cloud_pick_audio_files, cloud_unmatch,
    cloud_upload_cancel, cloud_upload_enqueue, cloud_upload_list, cloud_upload_retry,
};
use commands::comment::{comment_floor, comment_list};
use commands::discover::{
    artist_albums, artist_detail, artist_songs, artist_sublist, artist_top_songs, daily_dislike,
    daily_recommend_resource, get_album_detail, intelligence_list, search_cloud, search_hot,
    search_suggest, simi_songs, toggle_follow, toplist_detail, toplists, user_follows,
};
use commands::downloads::{
    download_cancel, download_enqueue, download_list, download_remove, download_remove_many,
    download_retry,
    local_list_scan_dirs, local_pick_folder, local_scan_folder, ncm_convert_files,
    ncm_pick_files, offline_edit_tags, offline_find_duplicates, offline_pick_cover_image,
    offline_read_tags, playlist_export_backup, playlist_import_backup_pick,
};
use commands::library::{
    cached_cover_path, cover_cache_remote, daily_recommend, get_lyric, get_song_url,
    history_cloud_recent, history_local_clear, history_local_delete, history_local_list,
    history_play_record, library_playlist_detail, library_playlists, liked_ids, scrobble_track,
    toggle_like,
};
use commands::player::{
    get_audio_signal_path, get_player_queue, get_player_snapshot, player_append_to_queue,
    player_clear_queue, player_get_lyric_offset, player_get_sleep_timer, player_insert_next,
    player_next_track, player_play_heart, player_play_tracks, player_prev_track,
    player_remove_from_queue, player_seek, player_seek_by, player_select_track,
    player_set_active_queue, player_set_lyric_offset, player_set_mode, player_set_quality,
    player_set_sleep_timer, player_set_speed, player_set_stop_after_current, player_set_volume,
    player_toggle_play,
};
use commands::playlist::{
    album_sub, album_sublist, playlist_create, playlist_delete, playlist_list_created,
    playlist_subscribe, playlist_tracks_add, playlist_tracks_del, playlist_update,
};
use commands::settings::{
    apply_audio_diagnostic_fix, export_audio_diagnostics_file, get_audio_diagnostics,
    get_fade_config, get_settings, import_eq_apo_file, import_eq_apo_text, list_audio_devices,
    reset_settings, save_settings, set_fade_config,
    get_hotkey_status,
    set_audio_device, set_eq_config, set_spectrum_params, set_spectrum_visible,
    validate_hotkey_input, validate_hotkeys,
};
use download::manager::{local_offline_path, DownloadManager};
use state::AppState;
use storage::settings::{load_settings, resolve_download_dir};
use system::hotkeys::HotkeyManager;
use system::lumen_feed::LumenFeedHost;
use system::smtc::{HiddenSmtcHost, SmtcButton, SmtcMetadata, SmtcTimeline};
use system::tray::{create_tray, TrayHandle};

/// Pick the canonical "我喜欢的音乐" playlist for Heart Mode. `special_type == 5`
/// is authoritative; legacy cached rows without it fall back to the old name check.
fn heart_mode_playlist_id(playlists: &[Playlist]) -> Option<u64> {
    playlists
        .iter()
        .find(|p| p.special_type == 5)
        .or_else(|| playlists.iter().find(|p| p.name.contains("喜欢")))
        .or_else(|| playlists.first())
        .map(|p| p.id)
}

/// Bridges engine hooks (scrobble / preload) to async NetEase API calls.
struct CoreEvents {
    app: AppHandle,
}

impl EngineEvents for CoreEvents {
    fn on_scrobble(&self, track: &Track, played_secs: u64, completed: bool) {
        if track.id == 0 {
            return;
        }
        let should_record_local =
            completed || played_secs >= storage::db::MIN_HISTORY_PLAYED_SECS;
        if should_record_local {
            if let Some(state) = self.app.try_state::<AppState>() {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if let Err(err) = state
                    .db
                    .record_play_history(track, played_secs, completed, now)
                {
                    eprintln!("[history] record failed track={}: {err}", track.id);
                } else {
                    let _ = self.app.emit("furina://history-updated", track.id);
                }
            }
        }
        if played_secs == 0 {
            return;
        }
        let track_id = track.id;
        let source_id = track.album_id;
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            let api = state.api.clone();
            if !api.is_logged_in() {
                return;
            }
            if let Err(err) =
                api::music::scrobble(&api, track_id, source_id, played_secs).await
            {
                eprintln!("[scrobble] track={track_id} failed: {err}");
            }
        });
    }

    fn on_preload(&self, next: &Track, quality: &str) {
        let app = self.app.clone();
        let id = next.id;
        // Per-track target: ask only for a tier this track/account can really play,
        // without touching the global preferred quality.
        let request_level = api::music::resolve_request_level(quality, next);
        tauri::async_runtime::spawn(async move {
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            // Local-first: a finished offline file needs no network resolution.
            if let Some(path) = local_offline_path(&state.db, id) {
                state.store_preload(ResolvedStream {
                    track_id: id,
                    url: path,
                    level: "local".to_string(),
                    br: 0,
                    encode_type: None,
                });
                return;
            }
            let api = state.api.clone();
            match api::music::song_url_v1(&api, id, &request_level).await {
                Ok(track_url) => {
                    if let Some(url) = track_url.url {
                        state.store_preload(ResolvedStream {
                            track_id: id,
                            url,
                            level: track_url.level,
                            br: track_url.br,
                            encode_type: track_url.encode_type,
                        });
                    }
                }
                Err(err) => eprintln!("[preload] track={id} failed: {err}"),
            }
        });
    }

    fn on_queue_tail_recommend(&self, seed: &Track, existing_ids: Vec<u64>) {
        if seed.id == 0 {
            return;
        }
        let app = self.app.clone();
        let seed_id = seed.id;
        tauri::async_runtime::spawn(async move {
            let (Some(state), Some(engine)) = (
                app.try_state::<AppState>(),
                app.try_state::<Arc<PlayerEngine>>(),
            ) else {
                return;
            };
            if !engine.continuous_play() {
                return;
            }

            let mut excluded: std::collections::HashSet<u64> = existing_ids.into_iter().collect();
            excluded.insert(seed_id);
            if let Ok(recent_ids) = state.db.recent_history_track_ids(60) {
                excluded.extend(recent_ids);
            }

            let api = state.api.clone();
            let mut candidates = match api::music::simi_songs(&api, seed_id, 30).await {
                Ok(list) => list,
                Err(err) => {
                    eprintln!("[continuous] simi_songs seed={seed_id} failed: {err}");
                    Vec::new()
                }
            };
            let mut picked =
                api::music::select_continuous_recommendations(candidates.clone(), &excluded, 5);

            // Fallback to Heart Mode / intelligence list when simi_songs returned too few fresh tracks.
            if picked.len() < 2 && api.is_logged_in() {
                if let Ok(playlists) = state.db.list_playlists() {
                    if let Some(pid) = heart_mode_playlist_id(&playlists) {
                        if let Ok(heart) =
                            api::music::intelligence_list(&api, seed_id, pid).await
                        {
                            candidates.extend(heart);
                            picked = api::music::select_continuous_recommendations(
                                candidates, &excluded, 5,
                            );
                        }
                    }
                }
            }

            if picked.is_empty() {
                return;
            }
            let (queue_snap, added) = engine.append_to_queue(picked);
            if added > 0 {
                eprintln!("[continuous] appended {added} tracks after seed={seed_id}");
                crate::commands::player::save_player_memory(&app, &engine);
                let _ = app.emit("furina://queue-updated", &queue_snap);
            }
        });
    }
}

/// Media buttons pressed on the Windows SMTC overlay / hardware keys.
fn handle_smtc_button(app: &AppHandle, button: SmtcButton) {
    let Some(engine) = app.try_state::<Arc<PlayerEngine>>() else {
        return;
    };
    match button {
        SmtcButton::Play => {
            if !engine.is_playing() {
                let snap = engine.toggle_play();
                if snap.playing {
                    if let Some(state) = app.try_state::<AppState>() {
                        crate::commands::player::ensure_playback_started(app, &state, &engine);
                    }
                }
                let snap = engine.snapshot();
                crate::commands::player::emit_player_state(app, &snap);
                crate::commands::player::save_player_memory(app, &engine);
            }
        }
        SmtcButton::Pause | SmtcButton::Stop => {
            if engine.is_playing() {
                engine.toggle_play();
                if let Some(state) = app.try_state::<AppState>() {
                    state.cancel_pending_resolve();
                }
                let snap = engine.snapshot();
                crate::commands::player::emit_player_state(app, &snap);
                crate::commands::player::save_player_memory(app, &engine);
            }
        }
        SmtcButton::Toggle => {
            let snap = engine.toggle_play();
            if snap.playing {
                if let Some(state) = app.try_state::<AppState>() {
                    crate::commands::player::ensure_playback_started(app, &state, &engine);
                }
            } else if let Some(state) = app.try_state::<AppState>() {
                state.cancel_pending_resolve();
            }
            let snap = engine.snapshot();
            crate::commands::player::emit_player_state(app, &snap);
            crate::commands::player::save_player_memory(app, &engine);
        }
        SmtcButton::Seek(pos_ms) => {
            // SMTC 会把请求位置钳到「最后一次发布的时长」内。首帧 sync_timeline 之前
            // 时长未知（上限 0），任何 seek 都会被钳成 0，直接忽略，避免把正在播放的
            // 曲目打回开头。
            if pos_ms == 0 && engine.snapshot().duration_ms == 0 {
                return;
            }
            if let Some(state) = app.try_state::<AppState>() {
                state.cancel_pending_resolve();
            }
            let snap = engine.seek(pos_ms);
            crate::commands::player::emit_player_state(app, &snap);
            crate::commands::player::save_player_memory(app, &engine);
            if let Some(smtc) = app.try_state::<Arc<HiddenSmtcHost>>() {
                smtc.sync_timeline(SmtcTimeline {
                    position_ms: snap.position_ms,
                    duration_ms: snap.duration_ms,
                    playing: snap.playing && snap.current_track.is_some(),
                });
            }
        }
        SmtcButton::Next | SmtcButton::Previous => {
            if let Some(state) = app.try_state::<AppState>() {
                state.clear_consumed();
            }
            let snap = if button == SmtcButton::Next {
                engine.next_track()
            } else {
                engine.prev_track()
            };
            if let (Some(state), Some(track)) =
                (app.try_state::<AppState>(), snap.current_track.as_ref())
            {
                crate::commands::player::consume_play_source(app, &state, &engine, track.id);
            }
            crate::commands::player::emit_player_state(app, &snap);
            crate::commands::player::save_player_memory(app, &engine);
        }
    }
}

fn main() {
    let explicit_exit = Arc::new(AtomicBool::new(false));
    let exit_flag_for_setup = explicit_exit.clone();
    let exit_flag_for_run = explicit_exit.clone();

    let data_dir = api::client::default_data_dir();
    // Single shared CoverCache instance for both the `cover://` protocol handler and
    // AppState / background workers, eliminating dual-instance `.lru.json` write races.
    let shared_covers = Arc::new(storage::cover_cache::CoverCache::new(
        &data_dir.join("covers"),
        64 * 1024 * 1024,
    ));
    let covers_for_protocol = shared_covers.clone();

    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("cover", move |_ctx, request| {
            let response = covers_for_protocol.handle_protocol(request.uri().path());
            tauri::http::Response::builder()
                .status(response.status)
                .header("Content-Type", response.content_type)
                .header("Cache-Control", "public, max-age=86400")
                .body(Cow::Owned(response.body))
                .unwrap_or_else(|_| tauri::http::Response::new(Cow::Borrowed(&[] as &[u8])))
        })
        .setup(move |app| {
            // 1) Shared state: API session + SQLite + the singleton cover cache.
            let state = AppState::new(data_dir.clone(), shared_covers.clone())
                .map_err(|e| format!("failed to init app state: {e}"))?;
            app.manage(state);

            // 2) Hidden Win32 HWND host keeps Windows SMTC alive independently of WebView2.
            let app_for_smtc = app.handle().clone();
            let smtc_host = Arc::new(HiddenSmtcHost::create(Arc::new(move |button| {
                handle_smtc_button(&app_for_smtc, button);
            })));
            eprintln!("[boot] smtc host hwnd=0x{:x}", smtc_host.hwnd());
            app.manage(smtc_host.clone());

            // 2b) Tier 1 direct Named Pipe feed to LumenBar (YRC word-level lyrics + libmpv clock).
            let lumen_feed = LumenFeedHost::spawn();
            app.manage(lumen_feed.clone());

            // 2c) Phase 25 real-time audio spectrum host (WASAPI process loopback; parked when idle).
            let spectrum_host = AudioSpectrumHost::new(app.handle().clone());
            app.manage(spectrum_host.clone());

            // 3) Resident Rust audio kernel (degrades gracefully when libmpv-2.dll is absent).
            let engine = Arc::new(PlayerEngine::new());
            engine.set_events(Arc::new(CoreEvents {
                app: app.handle().clone(),
            }));
            eprintln!("[boot] mpv_loaded={}", engine.mpv_loaded());
            app.manage(engine.clone());

            // 4) Persisted M2 settings: quality, WASAPI exclusive, download dir, hotkeys.
            let boot_settings = load_settings(&app.state::<AppState>().db).unwrap_or_default();
            // Apply the persisted peak mapping before any capture session can start.
            spectrum_host.set_mode(&boot_settings.spectrum_mode);
            spectrum_host.set_params(boot_settings.spectrum_params());
            engine.set_quality(&boot_settings.quality);
            engine.set_audio_exclusive(boot_settings.audio_exclusive);
            engine.set_audio_device(&boot_settings.audio_device);
            engine.set_eq_config(&boot_settings.eq);
            engine.set_replaygain(
                &boot_settings.replaygain_mode,
                boot_settings.replaygain_preamp_db,
                boot_settings.replaygain_prevent_clip,
            );
            engine.set_keep_speed_on_track_change(boot_settings.keep_speed_on_track_change);
            engine.set_continuous_play(boot_settings.continuous_play);
            if boot_settings.keep_speed_on_track_change {
                engine.apply_settings_speed(boot_settings.playback_speed, true);
            }
            // 4a) Restore persisted playback memory (last track, queues, progress, mode, volume; paused).
            if let Ok(Some(mem)) = app.state::<AppState>().db.load_playback_memory() {
                let restored = engine.restore_memory(mem);
                if let Some(t) = restored.current_track.as_ref() {
                    eprintln!(
                        "[boot] restored playback memory: track={} ({}) pos_ms={} vol={:.2}",
                        t.id, t.title, restored.position_ms, restored.volume
                    );
                }
            }
            let manager = Arc::new(DownloadManager::new(
                app.state::<AppState>().db.clone(),
                app.state::<AppState>().api.clone(),
                resolve_download_dir(&boot_settings),
            ));
            app.manage(manager.clone());
            tauri::async_runtime::spawn(manager.clone().run_worker());
            // 4b) M3 music cloud drive: serial upload queue (check → NOS → info/v2 → pub/v2).
            let cloud_uploads = Arc::new(CloudUploadManager::new(
                app.state::<AppState>().api.clone(),
            ));
            app.manage(cloud_uploads.clone());
            tauri::async_runtime::spawn(cloud_uploads.run_worker());
            app.manage(Mutex::new(None::<HotkeyManager>));
            {
                let slot = app.state::<Mutex<Option<HotkeyManager>>>();
                if let Err(err) = commands::settings::apply_effects(
                    app.handle(),
                    &engine,
                    &manager,
                    &slot,
                    &boot_settings,
                ) {
                    eprintln!("[boot] hotkey init failed: {err}");
                }
            }

            // 5) Background heartbeat: drives ~15s preload, auto-next, scrobble,
            //    local-first stream handoff, SMTC metadata and tray state even while
            //    the main window is destroyed in the tray.
            let monitor_engine = engine.clone();
            let tick_app = app.handle().clone();
            let smtc_for_tick = smtc_host.clone();
            let lumen_for_tick = lumen_feed.clone();
            let _ = std::thread::Builder::new()
                .name("furina-engine-tick".into())
                .spawn(move || {
                    let mut last_track_id: Option<u64> =
                        monitor_engine.current_track().map(|t| t.id);
                    let mut last_playing = false;
                    let mut last_loading = false;
                    let mut last_err: Option<String> = None;
                    let mut last_dur: u64 = 0;
                    let mut last_stream_level: Option<String> = None;
                    let mut last_stream_br: u32 = 0;
                    let mut last_stream_encode_type: Option<String> = None;
                    let mut last_stream_sample_rate: Option<u32> = None;
                    let mut last_stream_codec: Option<String> = None;
                    let mut last_sleep_key: (bool, bool, bool, Option<u64>) =
                        (false, false, false, None);
                    let mut tick_count: u64 = 0;
                    // Cached cover resolution + SMTC snapshot so idle/paused ticks do zero
                    // filesystem probing and no metadata construction/cloning.
                    let mut cover_track_id: Option<u64> = None;
                    let mut cover_url = String::new();
                    let mut cover_path: Option<String> = None;
                    let mut cover_probe_tick: u64 = 0;
                    let mut meta_initialized = false;
                    let mut last_meta_track_id: Option<u64> = None;
                    let mut last_meta_playing = false;
                    let mut last_meta_lyric: Option<String> = None;
                    let mut last_meta_cover: Option<String> = None;
                    loop {
                        std::thread::sleep(Duration::from_millis(250));
                        tick_count = tick_count.wrapping_add(1);
                        let snap = monitor_engine.tick();
                        let sleep_paused = monitor_engine.take_sleep_timer_paused();
                        let sleep_key = (
                            snap.sleep_timer.active,
                            snap.sleep_timer.waiting_track_end,
                            snap.sleep_timer.finish_current_track,
                            snap.sleep_timer.target_timestamp_ms,
                        );
                        let sleep_changed = sleep_key != last_sleep_key;
                        let current_id = snap.current_track.as_ref().map(|t| t.id);
                        let track_changed = current_id != last_track_id;
                        if track_changed {
                            match current_id {
                                Some(id) if snap.playing => match tick_app.try_state::<AppState>() {
                                    Some(state) if state.is_consumed(id) => last_track_id = Some(id),
                                    Some(state) => {
                                        if crate::commands::player::consume_play_source_at(
                                            &tick_app,
                                            &state,
                                            &monitor_engine,
                                            id,
                                            snap.position_ms,
                                        ) {
                                            last_track_id = Some(id);
                                        }
                                    }
                                    None => last_track_id = Some(id),
                                },
                                Some(id) => last_track_id = Some(id),
                                None => last_track_id = None,
                            }
                        }
                        if track_changed || sleep_paused {
                            crate::commands::player::save_player_memory(&tick_app, &monitor_engine);
                        } else if snap.playing && tick_count % 8 == 0 {
                            crate::commands::player::save_player_position(&tick_app, &snap);
                        }
                        // Ensure active track lyrics & cover artwork are hydrated in Rust core so
                        // Windows SMTC and LumenBar display real-time lyrics even when minimized to tray.
                        if let Some(track) = snap.current_track.as_ref() {
                            // Resolve the cached cover path only on track/URL change or at a
                            // throttled re-probe cadence while a remote fetch is still pending.
                            let cover_switched =
                                cover_track_id != Some(track.id) || cover_url != track.cover_url;
                            if cover_switched {
                                cover_track_id = Some(track.id);
                                cover_url.clear();
                                cover_url.push_str(&track.cover_url);
                                cover_path = if track.cover_url.trim().is_empty() {
                                    None
                                } else {
                                    tick_app
                                        .try_state::<AppState>()
                                        .and_then(|st| st.covers.lookup_url(&track.cover_url))
                                        .map(|p| p.to_string_lossy().into_owned())
                                };
                                cover_probe_tick = tick_count;
                            } else if cover_path.is_none()
                                && !track.cover_url.trim().is_empty()
                                && tick_count.wrapping_sub(cover_probe_tick) >= 8
                            {
                                cover_probe_tick = tick_count;
                                cover_path = tick_app
                                    .try_state::<AppState>()
                                    .and_then(|st| st.covers.lookup_url(&track.cover_url))
                                    .map(|p| p.to_string_lossy().into_owned());
                            }
                        } else {
                            cover_track_id = None;
                            cover_url.clear();
                            cover_path = None;
                        }
                        if let (Some(track), Some(state)) =
                            (snap.current_track.as_ref(), tick_app.try_state::<AppState>())
                        {
                            if track.id > 0
                                && !state.has_lyric_for(track.id)
                                && !state.is_lyric_inflight(track.id)
                            {
                                let app_for_lyric = tick_app.clone();
                                let query = crate::lyric::fallback::LyricQuery {
                                    track_id: track.id,
                                    title: track.title.clone(),
                                    artist: track.artist.clone(),
                                    album: track.album.clone(),
                                    duration_ms: snap.duration_ms.max(track.duration_ms),
                                    local_audio_path: local_offline_path(&state.db, track.id),
                                };
                                tauri::async_runtime::spawn(async move {
                                    if let Some(st) = app_for_lyric.try_state::<AppState>() {
                                        let _ = commands::library::resolve_and_publish_lyric(
                                            &app_for_lyric,
                                            &st,
                                            query,
                                        )
                                        .await;
                                    }
                                });
                            }
                            if (track_changed || tick_count == 1)
                                && !track.cover_url.trim().is_empty()
                                && cover_path.is_none()
                            {
                                let covers = state.covers.clone();
                                let url = track.cover_url.clone();
                                tauri::async_runtime::spawn(async move {
                                    let _ = storage::cover_cache::fetch_remote_cover(&covers, &url)
                                        .await;
                                });
                            }
                        }
                        // Push state to frontend on track/play/duration/error change or every 4s while playing
                        // so UI progress & lyrics stay tightly locked to libmpv's real clock.
                        let state_changed = track_changed
                            || snap.playing != last_playing
                            || snap.loading != last_loading
                            || snap.stream_error != last_err
                            || snap.duration_ms != last_dur
                            || snap.stream_level != last_stream_level
                            || snap.stream_br != last_stream_br
                            || snap.stream_encode_type != last_stream_encode_type
                            || snap.stream_sample_rate != last_stream_sample_rate
                            || snap.stream_codec != last_stream_codec
                            || sleep_changed
                            || sleep_paused
                            || (snap.playing && tick_count % 16 == 0);
                        if state_changed {
                            last_playing = snap.playing;
                            last_loading = snap.loading;
                            last_err = snap.stream_error.clone();
                            last_dur = snap.duration_ms;
                            last_stream_level = snap.stream_level.clone();
                            last_stream_br = snap.stream_br;
                            last_stream_encode_type = snap.stream_encode_type.clone();
                            last_stream_sample_rate = snap.stream_sample_rate;
                            last_stream_codec = snap.stream_codec.clone();
                            last_sleep_key = sleep_key;
                            crate::commands::player::emit_player_state(&tick_app, &snap);
                        }
                        let lumen_lyric = snap.current_track.as_ref().and_then(|t| {
                            tick_app
                                .try_state::<AppState>()
                                .and_then(|st| st.active_lyric_arc(t.id))
                        });
                        lumen_for_tick.sync_snapshot(&snap, lumen_lyric);
                        // Build & sync SMTC/tray metadata only when the visible state actually
                        // changes; paused idle ticks skip all construction, cloning and probes.
                        let current_meta_id = snap.current_track.as_ref().map(|t| t.id);
                        let meta_trigger = current_meta_id != last_meta_track_id
                            || snap.playing != last_meta_playing;
                        let need_lyric = meta_trigger || snap.playing;
                        let lyric_line = if need_lyric {
                            // 歌词行匹配用「播放位置 + 全局歌词偏移」，真实播放进度与
                            // 进度条不受影响（§5.4：偏移只作用于时间轴消费点）。
                            match snap.current_track.as_ref() {
                                Some(t) if t.id > 0 => tick_app
                                    .try_state::<AppState>()
                                    .and_then(|st| {
                                        let offset = st.lyric_offset_ms();
                                        let lyric_pos = snap.position_ms.saturating_add_signed(offset);
                                        st.active_lyric_line(t.id, lyric_pos)
                                    }),
                                _ => None,
                            }
                        } else {
                            None
                        };
                        let lyric_changed = need_lyric && lyric_line != last_meta_lyric;
                        let cover_changed = cover_path != last_meta_cover;
                        if !meta_initialized || meta_trigger || lyric_changed || cover_changed {
                            meta_initialized = true;
                            last_meta_track_id = current_meta_id;
                            last_meta_playing = snap.playing;
                            if need_lyric {
                                last_meta_lyric = lyric_line.clone();
                            }
                            last_meta_cover = cover_path.clone();
                            let final_lyric = if need_lyric {
                                lyric_line
                            } else {
                                last_meta_lyric.clone()
                            };
                            let meta = match snap.current_track.as_ref() {
                                Some(t) => {
                                    SmtcMetadata::for_track(&t.title, &t.artist, &t.album, snap.playing)
                                        .with_lyric(final_lyric)
                                        .with_cover(
                                            cover_path.clone(),
                                            (!t.cover_url.trim().is_empty())
                                                .then(|| t.cover_url.clone()),
                                        )
                                }
                                None => SmtcMetadata::idle(),
                            };
                            smtc_for_tick.sync(meta.clone());
                            if let Some(tray) =
                                tick_app.try_state::<Arc<TrayHandle<tauri::Wry>>>()
                            {
                                tray.sync(&meta);
                            }
                        }
                        smtc_for_tick.sync_timeline(SmtcTimeline {
                            position_ms: snap.position_ms,
                            duration_ms: snap.duration_ms,
                            playing: snap.playing && snap.current_track.is_some(),
                        });
                    }
                });

            // 6) System tray keeps the app reachable even with no window open.
            let tray = create_tray(&app.handle().clone(), exit_flag_for_setup.clone())?;
            app.manage(tray);
            eprintln!("[boot] tray ready");
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // RED LINE: never hide the window on close. Destroy the WebviewWindow
                    // so the WebView2 renderer process is fully released to save RAM.
                    api.prevent_close();
                    // Phase 25: park the spectrum capture host before destroying the WebviewWindow.
                    if let Some(host) = window.app_handle().try_state::<Arc<AudioSpectrumHost>>() {
                        host.set_visible(false);
                    }
                    if let Some(engine) = window.app_handle().try_state::<Arc<PlayerEngine>>() {
                        crate::commands::player::save_player_memory(window.app_handle(), &engine);
                    }
                    if let Some(win) = window.app_handle().get_webview_window("main") {
                        match win.destroy() {
                            Ok(()) => {
                                eprintln!("[win] main WebviewWindow destroyed (close-to-tray)")
                            }
                            Err(err) => eprintln!("[win] destroy main failed: {err}"),
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            auth_qr_create,
            auth_qr_check,
            auth_profile,
            auth_logout,
            library_playlists,
            library_playlist_detail,
            daily_recommend,
            toggle_like,
            liked_ids,
            get_lyric,
            get_song_url,
            scrobble_track,
            cached_cover_path,
            cover_cache_remote,
            history_cloud_recent,
            history_play_record,
            history_local_list,
            history_local_delete,
            history_local_clear,
            cloud_list,
            cloud_delete,
            cloud_match,
            cloud_upload_enqueue,
            cloud_upload_list,
            cloud_upload_cancel,
            cloud_upload_retry,
            cloud_pick_audio_files,
            comment_list,
            comment_floor,
            intelligence_list,
            search_cloud,
            search_suggest,
            search_hot,
            artist_detail,
            artist_top_songs,
            artist_songs,
            artist_albums,
            get_album_detail,
            artist_sublist,
            user_follows,
            toggle_follow,
            daily_dislike,
            download_enqueue,
            download_list,
            download_cancel,
            download_retry,
            download_remove,
            download_remove_many,
            ncm_pick_files,
            ncm_convert_files,
            local_pick_folder,
            local_scan_folder,
            local_list_scan_dirs,
            offline_pick_cover_image,
            offline_read_tags,
            offline_edit_tags,
            offline_find_duplicates,
            playlist_export_backup,
            playlist_import_backup_pick,
            get_settings,
            save_settings,
            reset_settings,
            get_fade_config,
            set_fade_config,
            set_spectrum_visible,
            set_spectrum_params,
            get_hotkey_status,
            list_audio_devices,
            set_audio_device,
            set_eq_config,
            import_eq_apo_text,
            import_eq_apo_file,
            get_audio_diagnostics,
            apply_audio_diagnostic_fix,
            export_audio_diagnostics_file,
            validate_hotkey_input,
            validate_hotkeys,
            get_player_snapshot,
            get_player_queue,
            player_append_to_queue,
            get_audio_signal_path,
            player_toggle_play,
            player_select_track,
            player_play_tracks,
            player_play_heart,
            player_next_track,
            player_prev_track,
            player_set_mode,
            player_set_active_queue,
            player_set_quality,
            player_set_speed,
            player_get_sleep_timer,
            player_set_sleep_timer,
            player_set_volume,
            player_seek,
            player_seek_by,
            player_insert_next,
            player_remove_from_queue,
            player_clear_queue,
            player_set_stop_after_current,
            player_set_lyric_offset,
            player_get_lyric_offset,
            playlist_create,
            playlist_list_created,
            playlist_update,
            playlist_delete,
            playlist_tracks_add,
            playlist_tracks_del,
            playlist_subscribe,
            album_sub,
            album_sublist,
            daily_recommend_resource,
            toplists,
            toplist_detail,
            simi_songs,
            cloud_unmatch,
        ])
        .build(tauri::generate_context!())
        .expect("error while building FurinaNCM");

    app.run(move |app_handle, event| match event {
        // RED LINE: stay resident in tray unless the user explicitly chose quit.
        RunEvent::ExitRequested { api, code, .. } => {
            if code.is_none() && !exit_flag_for_run.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.covers.flush_index();
            }
            if let Some(engine) = app_handle.try_state::<Arc<PlayerEngine>>() {
                engine.flush_active_listen_on_exit();
                crate::commands::player::save_player_memory(app_handle, &engine);
                if let Some(lumen) = app_handle.try_state::<Arc<LumenFeedHost>>() {
                    lumen.shutdown();
                }
                engine.shutdown();
            } else if let Some(lumen) = app_handle.try_state::<Arc<LumenFeedHost>>() {
                lumen.shutdown();
            }
            if let Some(host) = app_handle.try_state::<Arc<AudioSpectrumHost>>() {
                host.shutdown();
            }
            eprintln!("[boot] FurinaNCM exited");
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn playlist(id: u64, name: &str, special_type: i32) -> Playlist {
        Playlist {
            id,
            name: name.to_string(),
            special_type,
            ..Default::default()
        }
    }

    #[test]
    fn heart_mode_playlist_prefers_special_type_five_over_name_match() {
        let playlists = vec![
            playlist(10, "我的喜欢精选", 0),
            playlist(20, "我喜欢的音乐", 5),
            playlist(30, "更多喜欢", 0),
        ];
        assert_eq!(heart_mode_playlist_id(&playlists), Some(20));
    }

    #[test]
    fn heart_mode_playlist_falls_back_to_name_then_first() {
        let legacy = vec![
            playlist(10, "枫丹精选", 0),
            playlist(20, "我的喜欢合集", 0),
            playlist(30, "我喜欢的音乐", 0),
        ];
        assert_eq!(heart_mode_playlist_id(&legacy), Some(20));
        assert_eq!(heart_mode_playlist_id(&legacy[..1]), Some(10));
        assert_eq!(heart_mode_playlist_id(&[]), None);
    }
}
