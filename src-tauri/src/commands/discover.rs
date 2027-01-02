//! M2 discovery / artist / follow IPC commands.
//! Public discovery commands (`search_cloud`, `search_suggest`, `search_hot`,
//! `artist_detail`, `artist_top_songs`, `artist_songs`, `artist_albums`) work
//! directly against NetEase even before logging in; account-scoped actions
//! (`intelligence_list`, `artist_sublist`, `user_follows`, `toggle_follow`,
//! `daily_dislike`) require an active login session.

use tauri::State;

use crate::api::models::{
    AlbumDetail, AlbumPage, ArtistDetail, ArtistSongsPage, ArtistSummary, FollowedUser, Playlist,
    SearchResult, SuggestItem, ToplistDetail, ToplistEntry, Track,
};
use crate::api::music;
use crate::state::AppState;

/// Default page size for `simi_songs`.
const SIMI_SONGS_LIMIT: u32 = 30;

fn require_login(state: &AppState) -> Result<(), String> {
    if state.api.is_logged_in() {
        Ok(())
    } else {
        Err("请先扫码登录网易云音乐".to_string())
    }
}

#[tauri::command]
pub async fn intelligence_list(
    state: State<'_, AppState>,
    current_track_id: u64,
    playlist_id: u64,
) -> Result<Vec<Track>, String> {
    require_login(&state)?;
    music::intelligence_list(&state.api, current_track_id, playlist_id).await
}

#[tauri::command]
pub async fn search_cloud(
    state: State<'_, AppState>,
    keywords: String,
    kind: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<SearchResult, String> {
    music::cloud_search(
        &state.api,
        &keywords,
        &kind,
        limit.unwrap_or(20),
        offset.unwrap_or(0),
    )
    .await
}

#[tauri::command]
pub async fn search_suggest(
    state: State<'_, AppState>,
    keywords: String,
) -> Result<Vec<SuggestItem>, String> {
    music::search_suggest(&state.api, &keywords).await
}

#[tauri::command]
pub async fn search_hot(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    music::search_hot(&state.api).await
}

#[tauri::command]
pub async fn artist_detail(state: State<'_, AppState>, id: u64) -> Result<ArtistDetail, String> {
    music::artist_detail(&state.api, id).await
}

#[tauri::command]
pub async fn artist_top_songs(
    state: State<'_, AppState>,
    id: u64,
    limit: Option<u32>,
) -> Result<Vec<Track>, String> {
    music::artist_top_songs(&state.api, id, limit).await
}

#[tauri::command]
pub async fn artist_songs(
    state: State<'_, AppState>,
    id: u64,
    limit: Option<u32>,
    offset: Option<u32>,
    order: Option<String>,
) -> Result<ArtistSongsPage, String> {
    music::artist_songs(
        &state.api,
        id,
        limit.unwrap_or(50),
        offset.unwrap_or(0),
        order.as_deref().unwrap_or("time"),
    )
    .await
}

#[tauri::command]
pub async fn artist_albums(
    state: State<'_, AppState>,
    id: u64,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<AlbumPage, String> {
    music::artist_albums(&state.api, id, limit.unwrap_or(30), offset.unwrap_or(0)).await
}

#[tauri::command]
pub async fn get_album_detail(
    state: State<'_, AppState>,
    album_id: u64,
) -> Result<AlbumDetail, String> {
    music::album_detail(&state.api, album_id).await
}

#[tauri::command]
pub async fn artist_sublist(state: State<'_, AppState>) -> Result<Vec<ArtistSummary>, String> {
    require_login(&state)?;
    music::artist_sublist(&state.api).await
}

#[tauri::command]
pub async fn user_follows(
    state: State<'_, AppState>,
    uid: Option<u64>,
) -> Result<Vec<FollowedUser>, String> {
    require_login(&state)?;
    let uid = uid.or_else(|| state.api.user_id()).ok_or_else(|| "缺少用户 ID".to_string())?;
    music::user_follows(&state.api, uid).await
}

#[tauri::command]
pub async fn toggle_follow(
    state: State<'_, AppState>,
    artist_id: u64,
    follow: bool,
) -> Result<bool, String> {
    require_login(&state)?;
    music::toggle_artist_follow(&state.api, artist_id, follow).await
}

#[tauri::command]
pub async fn daily_dislike(state: State<'_, AppState>, track_id: u64) -> Result<bool, String> {
    require_login(&state)?;
    music::dislike_daily(&state.api, track_id).await?;
    // Keep today's cached daily list in sync so a refresh doesn't resurrect the track.
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    if let Some(mut tracks) = state.db.get_daily(&date)? {
        let before = tracks.len();
        tracks.retain(|t| t.id != track_id);
        if tracks.len() != before {
            let _ = state.db.save_daily(&date, &tracks);
        }
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// Discovery: daily recommended playlists, toplists, similar songs (P0)
// ---------------------------------------------------------------------------

/// `POST /weapi/v1/discovery/recommend/resource` — the 30 daily recommended
/// playlists (server-side fixed count, no limit / offset). Requires login: an
/// anonymous call returns `301` or an empty `data`.
#[tauri::command]
pub async fn daily_recommend_resource(
    state: State<'_, AppState>,
) -> Result<Vec<Playlist>, String> {
    require_login(&state)?;
    music::daily_recommend_resource(&state.api).await
}

/// `POST /weapi/toplist` — the public toplist directory.
///
/// Deliberately **not** login-gated: toplists are anonymous-readable, and the
/// user has to be able to open them before logging in. Toplist ids are never
/// hardcoded — they are fetched at runtime every call.
#[tauri::command]
pub async fn toplists(state: State<'_, AppState>) -> Result<Vec<ToplistEntry>, String> {
    music::toplists(&state.api).await
}

/// `POST /weapi/toplist/detail` — metadata plus preview tracks of one toplist.
///
/// Returns metadata + the server preview only (`first` / `second`). The complete
/// track list is **not** expanded here: a toplist is a playlist, so the frontend
/// reuses `library_playlist_detail(id)` for the full list.
#[tauri::command]
pub async fn toplist_detail(
    state: State<'_, AppState>,
    id: u64,
) -> Result<ToplistDetail, String> {
    music::toplist_detail(&state.api, id).await
}

/// `POST /weapi/v1/discovery/simiSong` — similar songs for a track. `limit`
/// defaults to 30 and is clamped to `1..=50` by the API layer (an id of `0`
/// yields an empty list rather than an error, matching the API contract).
#[tauri::command]
pub async fn simi_songs(
    state: State<'_, AppState>,
    song_id: u64,
    limit: Option<u32>,
) -> Result<Vec<Track>, String> {
    music::simi_songs(&state.api, song_id, limit.unwrap_or(SIMI_SONGS_LIMIT)).await
}
