//! Playlist write IPC commands (P0): create a playlist, add / remove tracks,
//! collect or drop somebody else's playlist, and album collection.
//!
//! Everything here is an account-scoped write, so the login gate runs before the
//! network call; error strings from the API layer are passed through verbatim so
//! the frontend can treat `301` / `-460` / `-447` / `502` / `512` as distinct
//! states instead of a generic failure.
//!
//! None of these commands mutate the local SQLite snapshot: the frontend re-reads
//! via `library_playlist_detail(force = true)` (or `cloud_list` for the cloud
//! entry) after a successful write, which is the authoritative state.

use tauri::State;

use serde::Serialize;

use crate::api::models::{AlbumSummary, Playlist};
use crate::api::music::{self, PlaylistTrackOp};
use crate::state::AppState;

/// Default page size for `album_sublist` — matches the NetEase web client.
const ALBUM_SUBLIST_LIMIT: u32 = 25;

fn require_login(state: &AppState) -> Result<(), String> {
    if state.api.is_logged_in() {
        Ok(())
    } else {
        Err("请先扫码登录网易云音乐".to_string())
    }
}

/// `POST /weapi/playlist/create` — create a playlist.
///
/// `privacy` only accepts `0` (public) / `10` (private); anything else, including
/// the `None` default, is normalized to `0`. `kind` is `NORMAL` / `VIDEO` /
/// `SHARED` and defaults to `NORMAL`. A name longer than 40 characters is
/// truncated rather than rejected.
#[tauri::command]
pub async fn playlist_create(
    state: State<'_, AppState>,
    name: String,
    privacy: Option<u8>,
    kind: Option<String>,
) -> Result<Playlist, String> {
    require_login(&state)?;
    let kind = kind.unwrap_or_else(|| "NORMAL".to_string());
    music::playlist_create(&state.api, &name, privacy.unwrap_or(0), &kind).await
}

/// List playlists **created** by the current user (`subscribed == false`),
/// including the special "我喜欢的音乐" (`special_type == 5`).
/// Reuses `/weapi/user/playlist` and updates the local SQLite snapshot.
#[tauri::command]
pub async fn playlist_list_created(
    state: State<'_, AppState>,
) -> Result<Vec<Playlist>, String> {
    require_login(&state)?;
    let uid = state
        .api
        .user_id()
        .ok_or_else(|| "无法获取当前用户 uid，请重新登录".to_string())?;
    let list = music::user_playlists(&state.api, uid).await?;
    let _ = state.db.save_playlists(&list);
    Ok(list.into_iter().filter(|p| !p.subscribed).collect())
}

/// Result of a partial playlist metadata update (normalized values actually sent).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PlaylistUpdateResult {
    pub playlist_id: u64,
    pub name: Option<String>,
    pub description: Option<String>,
}

/// Rename a playlist and/or update its description.
///
/// Both fields are optional, but at least one must be provided. Each provided
/// field is sent to its dedicated endpoint sequentially (`/weapi/playlist/update/name`,
/// `/weapi/playlist/desc/update`). Returns the normalized values that were applied.
#[tauri::command]
pub async fn playlist_update(
    state: State<'_, AppState>,
    playlist_id: u64,
    name: Option<String>,
    description: Option<String>,
) -> Result<PlaylistUpdateResult, String> {
    require_login(&state)?;
    if playlist_id == 0 {
        return Err("歌单 id 无效".to_string());
    }
    if name.is_none() && description.is_none() {
        return Err("没有需要更新的字段（name / description 至少提供一个）".to_string());
    }
    // Validate both fields before sending so a bad description does not leave
    // the rename applied halfway.
    let mut applied_name = None;
    if let Some(raw) = name.as_deref() {
        let normalized = music::normalize_playlist_name(raw)?;
        applied_name = Some(normalized);
    }
    let mut applied_desc = None;
    if let Some(raw) = description.as_deref() {
        applied_desc = Some(music::normalize_playlist_desc(raw));
    }
    if let Some(n) = applied_name.as_deref() {
        music::playlist_update_name(&state.api, playlist_id, n).await?;
    }
    if let Some(d) = applied_desc.as_deref() {
        music::playlist_update_desc(&state.api, playlist_id, d).await?;
    }
    Ok(PlaylistUpdateResult {
        playlist_id,
        name: applied_name,
        description: applied_desc,
    })
}

/// Delete a playlist owned by the current user (`POST /weapi/playlist/remove`).
/// The frontend must gate ownership (never call for `special_type == 5` or
/// subscribed/他人 playlists) and re-read `library_playlists` afterwards.
#[tauri::command]
pub async fn playlist_delete(state: State<'_, AppState>, playlist_id: u64) -> Result<(), String> {
    require_login(&state)?;
    music::playlist_delete(&state.api, playlist_id).await
}

/// `POST /weapi/playlist/manipulate/tracks` with `op = "add"`.
#[tauri::command]
pub async fn playlist_tracks_add(
    state: State<'_, AppState>,
    playlist_id: u64,
    track_ids: Vec<u64>,
) -> Result<(), String> {
    require_login(&state)?;
    music::playlist_tracks(&state.api, playlist_id, &track_ids, PlaylistTrackOp::Add).await
}

/// `POST /weapi/playlist/manipulate/tracks` with `op = "del"` (idempotent: a
/// track that is not in the playlist returns `200` and counts as success).
#[tauri::command]
pub async fn playlist_tracks_del(
    state: State<'_, AppState>,
    playlist_id: u64,
    track_ids: Vec<u64>,
) -> Result<(), String> {
    require_login(&state)?;
    music::playlist_tracks(&state.api, playlist_id, &track_ids, PlaylistTrackOp::Del).await
}

/// `POST /weapi/playlist/subscribe` (`subscribed = true`) or
/// `/weapi/playlist/unsubscribe` (`false`) — somebody else's playlist.
#[tauri::command]
pub async fn playlist_subscribe(
    state: State<'_, AppState>,
    playlist_id: u64,
    subscribed: bool,
) -> Result<(), String> {
    require_login(&state)?;
    music::playlist_subscribe(&state.api, playlist_id, subscribed).await
}

/// `POST /weapi/album/sub` (`subscribed = true`) or `/weapi/album/unsub`
/// (`false`) — collect / drop an album. `album_id` is the album id, not a song.
#[tauri::command]
pub async fn album_sub(
    state: State<'_, AppState>,
    album_id: u64,
    subscribed: bool,
) -> Result<(), String> {
    require_login(&state)?;
    music::album_sub(&state.api, album_id, subscribed).await
}

/// `POST /weapi/album/sublist` — albums the current user has collected.
/// `limit` defaults to 25 and is clamped to `1..=100` in the API layer.
#[tauri::command]
pub async fn album_sublist(
    state: State<'_, AppState>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<AlbumSummary>, String> {
    require_login(&state)?;
    music::album_sublist(
        &state.api,
        limit.unwrap_or(ALBUM_SUBLIST_LIMIT),
        offset.unwrap_or(0),
    )
    .await
}
