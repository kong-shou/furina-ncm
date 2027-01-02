//! Library / music IPC commands (playlists, daily recommendations, likes, lyrics,
//! stream URLs, scrobbling). All responses use internal domain models.

use std::collections::HashSet;
use std::sync::Arc;

use serde::Serialize;
use tauri::{Emitter, Manager, State};

use crate::api::models::{
    DailyRec, PlayHistoryPage, PlayRecordRankPage, Playlist, PlaylistDetail, TrackUrl,
};
use crate::api::music;
use crate::audio::engine::PlayerEngine;
use crate::lyric::fallback::{resolve_track_lyric, LyricQuery};
use crate::lyric::parser::LyricData;
use crate::state::{AppState, LyricFlight};

fn today_local() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn cached_playlist_detail(state: &AppState, id: u64) -> Result<Option<PlaylistDetail>, String> {
    let playlists = state.db.list_playlists()?;
    let Some(playlist) = playlists.into_iter().find(|p| p.id == id) else {
        return Ok(None);
    };
    let ids = state.db.get_playlist_track_ids(id)?;
    if ids.is_empty() {
        return Ok(None);
    }
    // A truncated snapshot (e.g. the old "1000 首" cache while the playlist
    // already has 1005) is not a usable placeholder: treat it as a miss so the
    // command falls through to the cloud.
    if ids.len() < playlist.track_count as usize {
        return Ok(None);
    }
    let tracks = state.db.get_tracks_by_ids(&ids)?;
    if tracks.len() != ids.len() {
        return Ok(None);
    }
    Ok(Some(PlaylistDetail {
        playlist,
        tracks,
        from_cache: true,
    }))
}

#[tauri::command]
pub async fn library_playlists(state: State<'_, AppState>) -> Result<Vec<Playlist>, String> {
    if state.api.is_logged_in() {
        if let Some(uid) = state.api.user_id() {
            match music::user_playlists(&state.api, uid).await {
                Ok(list) => {
                    let _ = state.db.save_playlists(&list);
                    return Ok(list);
                }
                Err(err) => {
                    eprintln!("[library] user_playlists network error: {err}");
                    let cached = state.db.list_playlists()?;
                    if !cached.is_empty() {
                        return Ok(cached);
                    }
                    return Err(err);
                }
            }
        }
    }
    let cached = state.db.list_playlists()?;
    if cached.is_empty() {
        Err("未登录且没有本地歌单缓存".to_string())
    } else {
        Ok(cached)
    }
}

#[tauri::command]
pub async fn library_playlist_detail(
    state: State<'_, AppState>,
    id: u64,
    force: Option<bool>,
) -> Result<PlaylistDetail, String> {
    let force = force.unwrap_or(false);
    if !force {
        if let Some(detail) = cached_playlist_detail(&state, id)? {
            return Ok(detail);
        }
    }
    // Public playlists — and toplists, which *are* playlists — are readable
    // without a login session, so the network attempt is deliberately not gated
    // on `is_logged_in()`. Order stays: cache → network → cache → error.
    match music::playlist_detail(&state.api, id).await {
        Ok(detail) => {
            // One atomic transaction: metadata + track payloads + ordered
            // playlist_tracks mapping (delete old rows, rewrite positions
            // in the exact cloud `trackIds` order).
            if let Err(err) = state
                .db
                .save_playlist_snapshot(&detail.playlist, &detail.tracks)
            {
                eprintln!("[library] save_playlist_snapshot({id}) failed: {err}");
            }
            Ok(detail)
        }
        Err(err) => {
            if let Some(detail) = cached_playlist_detail(&state, id)? {
                return Ok(detail);
            }
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn daily_recommend(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<DailyRec, String> {
    let force = force.unwrap_or(false);
    let date = today_local();
    if !force {
        if let Some(tracks) = state.db.get_daily(&date)? {
            return Ok(DailyRec {
                date,
                tracks,
                from_cache: true,
            });
        }
    }
    if state.api.is_logged_in() {
        match music::recommend_songs(&state.api).await {
            Ok(tracks) => {
                let _ = state.db.save_daily(&date, &tracks);
                return Ok(DailyRec {
                    date,
                    tracks,
                    from_cache: false,
                });
            }
            Err(err) => {
                if let Some(tracks) = state.db.get_daily(&date)? {
                    return Ok(DailyRec {
                        date,
                        tracks,
                        from_cache: true,
                    });
                }
                return Err(err);
            }
        }
    }
    Err("未登录，无法获取每日推荐".to_string())
}

#[tauri::command]
pub async fn toggle_like(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    track_id: u64,
    liked: bool,
) -> Result<bool, String> {
    if !state.api.is_logged_in() {
        return Err("未登录，无法同步红心".to_string());
    }
    let result = music::like_track(&state.api, track_id, liked).await?;
    if let Err(err) = state.db.set_track_liked(track_id, result) {
        eprintln!("[library] set_track_liked({track_id}, {result}) failed: {err}");
    }
    // Keep the cached "我喜欢的音乐" mapping/count in sync with the confirmed
    // cloud write, so reopening the playlist never shows stale membership.
    match state.db.find_liked_playlist() {
        Ok(Some(liked_playlist)) => {
            if let Err(err) = state
                .db
                .sync_liked_playlist_toggle(liked_playlist.id, track_id, result)
            {
                eprintln!(
                    "[library] sync_liked_playlist_toggle({}, {track_id}, {result}) failed: {err}",
                    liked_playlist.id
                );
            }
        }
        Ok(None) => {}
        Err(err) => eprintln!("[library] find_liked_playlist failed: {err}"),
    }
    // Keep the live playback mirror (current track + normal/heart queues) in sync
    // with the confirmed like state. Otherwise the periodic `player-state` /
    // `queue-updated` snapshots keep carrying the old `liked` value and flip the
    // freshly lit heart back off in the UI even though the like was persisted.
    let (snapshot, changed) = engine.set_track_liked(track_id, result);
    if changed {
        crate::commands::player::emit_player_state(&app, &snapshot);
        let queue_snapshot = engine.queue_snapshot();
        let _ = app.emit("furina://queue-updated", &queue_snapshot);
        crate::commands::player::save_player_memory(&app, &engine);
    }
    Ok(result)
}

#[tauri::command]
pub async fn liked_ids(state: State<'_, AppState>) -> Result<Vec<u64>, String> {
    if !state.api.is_logged_in() {
        return Err("未登录".to_string());
    }
    let uid = state.api.user_id().ok_or_else(|| "缺少用户 ID".to_string())?;
    music::likelist(&state.api, uid).await
}

#[derive(Debug, Clone, Serialize)]
pub struct LyricUpdatedEvent {
    pub track_id: u64,
    pub lyric: LyricData,
}

/// Shared single-flight lyric resolution used by both the background tick loop and `get_lyric` IPC.
/// Guarantees at most one concurrent network fetch per track and publishes the result to
/// `AppState.active_lyric`, `LumenFeedHost`, and the frontend via `furina://lyric-updated`.
pub async fn resolve_and_publish_lyric(
    app: &tauri::AppHandle,
    state: &AppState,
    query: LyricQuery,
) -> LyricData {
    let tid = query.track_id;
    if tid > 0 {
        if let Some((_, arc)) = state.active_lyric_arc(tid) {
            return (*arc).clone();
        }
    }

    match state.acquire_lyric_flight(tid) {
        LyricFlight::Follower(mut rx) => {
            loop {
                if let Some(arc) = rx.borrow().as_ref().cloned() {
                    return (*arc).clone();
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
            if let Some((_, arc)) = state.active_lyric_arc(tid) {
                return (*arc).clone();
            }
            LyricData::default()
        }
        LyricFlight::Leader(tx) => {
            let data = resolve_track_lyric(&state.api, &state.db, &query).await;
            let (rev, arc) = state.set_active_lyric(tid, data.clone());
            if let Some(lumen) = app.try_state::<Arc<crate::system::lumen_feed::LumenFeedHost>>() {
                lumen.notify_lyric_ready(tid, rev, Arc::clone(&arc));
            }
            let _ = app.emit(
                "furina://lyric-updated",
                &LyricUpdatedEvent {
                    track_id: tid,
                    lyric: data.clone(),
                },
            );
            let _ = tx.send(Some(arc));
            state.finish_lyric_flight(tid);

            // Non-blocking background Kanji→Kana furigana enrichment for Japanese tracks:
            // never delays initial lyric display; updates SQLite cache, UI, and LumenBar if matched.
            if tid > 0 && crate::lyric::phonetics::needs_remote_kana_ruby(&data) {
                let app_bg = app.clone();
                let query_bg = query.clone();
                let mut enriched = data.clone();
                tauri::async_runtime::spawn(async move {
                    if crate::lyric::phonetics::enrich_japanese_phonetics_remote(
                        &query_bg,
                        &mut enriched,
                    )
                    .await
                    {
                        if let Some(st) = app_bg.try_state::<AppState>() {
                            let fp = crate::lyric::fallback::lyric_cache_fingerprint(
                                query_bg.local_audio_path.as_deref(),
                            );
                            let _ = st.db.save_cached_lyric(tid, &fp, &enriched);
                            if st.has_lyric_for(tid) {
                                let (rev2, arc2) = st.set_active_lyric(tid, enriched.clone());
                                if let Some(lumen) = app_bg
                                    .try_state::<Arc<crate::system::lumen_feed::LumenFeedHost>>()
                                {
                                    lumen.notify_lyric_ready(tid, rev2, arc2);
                                }
                                let _ = app_bg.emit(
                                    "furina://lyric-updated",
                                    &LyricUpdatedEvent {
                                        track_id: tid,
                                        lyric: enriched,
                                    },
                                );
                            }
                        }
                    }
                });
            }

            data
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_lyric(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    engine: State<'_, Arc<PlayerEngine>>,
    track_id: u64,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_ms: Option<u64>,
) -> Result<LyricData, String> {
    if let Some((_, arc)) = state.active_lyric_arc(track_id) {
        return Ok((*arc).clone());
    }

    let fallback_track = engine
        .current_track()
        .filter(|t| t.id == track_id)
        .or_else(|| {
            state
                .db
                .get_tracks_by_ids(&[track_id])
                .ok()
                .and_then(|mut list| list.pop())
        });

    let query = LyricQuery {
        track_id,
        title: title
            .filter(|s| !s.trim().is_empty())
            .or_else(|| fallback_track.as_ref().map(|t| t.title.clone()))
            .unwrap_or_default(),
        artist: artist
            .filter(|s| !s.trim().is_empty())
            .or_else(|| fallback_track.as_ref().map(|t| t.artist.clone()))
            .unwrap_or_default(),
        album: album
            .filter(|s| !s.trim().is_empty())
            .or_else(|| fallback_track.as_ref().map(|t| t.album.clone()))
            .unwrap_or_default(),
        duration_ms: duration_ms
            .filter(|&d| d > 0)
            .or_else(|| fallback_track.as_ref().map(|t| t.duration_ms))
            .unwrap_or(0),
        local_audio_path: crate::download::manager::local_offline_path(&state.db, track_id),
    };

    Ok(resolve_and_publish_lyric(&app, &state, query).await)
}

#[tauri::command]
pub async fn get_song_url(
    state: State<'_, AppState>,
    track_id: u64,
    level: String,
) -> Result<TrackUrl, String> {
    // Local-first routing: finished offline downloads bypass the network entirely.
    if let Some(path) = crate::download::manager::local_offline_path(&state.db, track_id) {
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        return Ok(TrackUrl {
            id: track_id,
            url: Some(path),
            level: "local".to_string(),
            br: 0,
            size,
            md5: String::new(),
            fallback_from: None,
            encode_type: None,
        });
    }
    music::song_url_v1(&state.api, track_id, &level).await
}

#[tauri::command]
pub async fn scrobble_track(
    state: State<'_, AppState>,
    track_id: u64,
    source_id: u64,
    seconds: u64,
) -> Result<bool, String> {
    music::scrobble(&state.api, track_id, source_id, seconds).await?;
    Ok(true)
}

#[tauri::command]
pub fn cached_cover_path(state: State<'_, AppState>, url: String) -> Option<String> {
    state
        .covers
        .lookup_url(&url)
        .map(|p| p.to_string_lossy().into_owned())
}

/// Download a remote cover URL into the local LRU cache (M3) and return the
/// cached file path. Cache hits never touch the network.
#[tauri::command]
pub async fn cover_cache_remote(state: State<'_, AppState>, url: String) -> Result<String, String> {
    let path = crate::storage::cover_cache::fetch_remote_cover(&state.covers, &url).await?;
    Ok(path.to_string_lossy().into_owned())
}

/// Multi-device synced NetEase Cloud Music recent songs (`/weapi/play-record/song/list`).
#[tauri::command]
pub async fn history_cloud_recent(
    state: State<'_, AppState>,
    limit: Option<u32>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
    keyword: Option<String>,
) -> Result<PlayHistoryPage, String> {
    if !state.api.is_logged_in() {
        return Err("请先扫码登录网易云账号以同步多端最近播放".to_string());
    }
    let liked = HashSet::new();
    let mut items = music::recent_songs(&state.api, limit.unwrap_or(200), &liked).await?;
    let kw = keyword
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    items.retain(|entry| {
        if let Some(from) = from_ms {
            if entry.played_at_ms > 0 && entry.played_at_ms < from {
                return false;
            }
        }
        if let Some(to) = to_ms {
            if entry.played_at_ms > 0 && entry.played_at_ms >= to {
                return false;
            }
        }
        if let Some(ref q) = kw {
            let hit = entry.track.title.to_lowercase().contains(q)
                || entry.track.artist.to_lowercase().contains(q)
                || entry.track.album.to_lowercase().contains(q);
            if !hit {
                return false;
            }
        }
        true
    });
    let total = items.len();
    Ok(PlayHistoryPage {
        items,
        total,
        has_more: false,
        source: "cloud".to_string(),
    })
}

/// Multi-device synced NetEase Cloud Music listening rank (`/weapi/v1/play/record`).
#[tauri::command]
pub async fn history_play_record(
    state: State<'_, AppState>,
    period: Option<String>,
) -> Result<PlayRecordRankPage, String> {
    if !state.api.is_logged_in() {
        return Err("请先扫码登录网易云账号以查看听歌排行".to_string());
    }
    let uid = state.api.user_id().ok_or_else(|| "缺少用户 ID".to_string())?;
    let liked = HashSet::new();
    let p = period.as_deref().unwrap_or("week");
    music::user_play_record(&state.api, uid, p, &liked).await
}

/// Local SQLite play history (`furina.db`, rolling 2000-row cap, works offline/logged-out).
#[tauri::command]
pub fn history_local_list(
    state: State<'_, AppState>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
    keyword: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<PlayHistoryPage, String> {
    state.db.list_play_history(
        from_ms,
        to_ms,
        keyword.as_deref(),
        limit.unwrap_or(200),
        offset.unwrap_or(0),
    )
}

#[tauri::command]
pub fn history_local_delete(state: State<'_, AppState>, entry_id: i64) -> Result<bool, String> {
    state.db.delete_play_history(entry_id)
}

#[tauri::command]
pub fn history_local_clear(state: State<'_, AppState>) -> Result<usize, String> {
    state.db.clear_play_history()
}
