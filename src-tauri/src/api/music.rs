//! NetEase Cloud Music endpoints used in M1, mapped to internal domain models.
//!
//! All multi-track fetches run strictly sequentially in small batches through the
//! client's rate gate — never concurrently.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::api::client::ApiClient;
pub use crate::api::models::{
    account_membership, canonical_quality_level, quality_from_bitrate, quality_rank,
    resolve_request_level, MembershipTier, QUALITY_LEVELS,
};
// 会员档位与可播档位的这两个入口只在测试里直接使用（正常构建经 models 内部路径调用），
// 用 cfg(test) 门控，避免正常构建出现 unused_imports 警告。
#[cfg(test)]
use crate::api::models::{highest_playable_level, set_account_membership};
use crate::api::models::{
    level_display, quality_label, AlbumDetail, AlbumPage, AlbumSummary, ArtistDetail, ArtistRef,
    ArtistSongsPage, ArtistSummary, FollowedUser, PlayHistoryEntry, PlayRecordRankItem,
    PlayRecordRankPage, Playlist, PlaylistDetail, SearchResult, SuggestItem, ToplistDetail,
    ToplistEntry, Track, TrackUrl,
};
use crate::lyric::parser::{parse_lyric_full, LyricData};

pub fn fallback_levels(requested: &str) -> Vec<&'static str> {
    let normalized = requested.trim().to_ascii_lowercase();
    let start = QUALITY_LEVELS
        .iter()
        .position(|l| *l == normalized)
        .unwrap_or(QUALITY_LEVELS.len() - 1);
    QUALITY_LEVELS[start..].to_vec()
}

fn as_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_i64().map(|n| n.max(0) as u64))
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}

fn as_i64(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_u64().map(|n| n as i64))
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}

fn as_str(v: &Value) -> String {
    v.as_str().map(|s| s.to_string()).unwrap_or_default()
}

/// Count-style fields (`playCount`, `trackCount`, `size`, ...) tolerate plain
/// integers, floats, integral strings and scientific-notation strings such as
/// `"1.2E7"` (NetEase sends the latter for large play counts). Anything
/// negative / non-finite / unparsable degrades to `0` instead of failing.
fn as_count_u64(v: &Value) -> u64 {
    if let Some(n) = v.as_u64() {
        return n;
    }
    if let Some(n) = v.as_i64() {
        return n.max(0) as u64;
    }
    if let Some(f) = v.as_f64() {
        return count_from_f64(f);
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if let Ok(n) = t.parse::<u64>() {
            return n;
        }
        if let Ok(f) = t.parse::<f64>() {
            return count_from_f64(f);
        }
    }
    0
}

fn count_from_f64(f: f64) -> u64 {
    if f.is_finite() && f > 0.0 {
        if f >= u64::MAX as f64 {
            u64::MAX
        } else {
            f as u64
        }
    } else {
        0
    }
}

fn https_url(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        url.to_string()
    }
}

fn pic_url(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        if !s.is_empty() {
            return https_url(s);
        }
    }
    let candidate = v
        .get("picUrl")
        .or_else(|| v.get("coverImgUrl"))
        .or_else(|| v.get("img1v1Url"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    https_url(candidate)
}

/// Pick the higher-quality of two optional canonical levels.
fn higher_level(a: Option<&'static str>, b: Option<&'static str>) -> Option<&'static str> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if quality_rank(x) <= quality_rank(y) { x } else { y }),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

/// `h`/`m`/`l`/`sq`/`hr` 这类字段：非零数字、`true`、非空数字字符串或带正 `br` 的对象都算「该档存在」。
fn privilege_flag_present(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_u64().map(|n| n > 0).unwrap_or_else(|| n.as_f64().map(|f| f > 0.0).unwrap_or(false)),
        Some(Value::String(s)) => s.trim().parse::<u64>().map(|n| n > 0).unwrap_or(false),
        Some(Value::Object(o)) => o.get("br").map(as_u64).unwrap_or(0) > 0,
        _ => false,
    }
}

fn level_from_name_field(p: &Value, key: &str) -> Option<&'static str> {
    p.get(key)
        .and_then(|v| v.as_str())
        .and_then(canonical_quality_level)
}

fn level_from_br_field(p: &Value, key: &str) -> Option<&'static str> {
    let br = p.get(key).map(as_u64).unwrap_or(0);
    (br > 0).then(|| quality_from_bitrate(br))
}

/// Privilege summary needed to compute honest per-track playable qualities.
struct PrivilegeInfo {
    /// Highest quality the track itself has (maxBrLevel / maxbr / flags).
    track_max: Option<&'static str>,
    /// Highest quality this account may play according to privilege (playMaxBrLevel / playMaxbr / flags).
    play_max: Option<&'static str>,
    /// Current play level for this account (plLevel / pl).
    pl_level: Option<&'static str>,
    pl_raw: u64,
    fee: Option<i64>,
    st: i64,
    has_quality_info: bool,
}

fn parse_privilege(p: &Value) -> PrivilegeInfo {
    let track_name = level_from_name_field(p, "maxBrLevel");
    let track_br = level_from_br_field(p, "maxbr");
    let play_name = level_from_name_field(p, "playMaxBrLevel");
    let play_br = level_from_br_field(p, "playMaxbr");
    let pl_raw = p.get("pl").map(as_u64).unwrap_or(0);
    let pl_name = level_from_name_field(p, "plLevel")
        .or_else(|| (pl_raw > 0).then(|| quality_from_bitrate(pl_raw)));
    let dl_br = p.get("dl").map(as_u64).unwrap_or(0);
    let fl_br = p.get("fl").map(as_u64).unwrap_or(0);

    let mut flags_max: Option<&'static str> = None;
    let mut has_flag = false;
    for (key, level) in [
        ("h", "exhigh"),
        ("sq", "lossless"),
        ("hr", "hires"),
        ("m", "standard"),
        ("l", "standard"),
    ] {
        if privilege_flag_present(p.get(key)) {
            has_flag = true;
            flags_max = higher_level(flags_max, Some(level));
        }
    }

    // Download bitrates are only used as evidence that the track has at least these tiers;
    // they never cap playback (dl/fl are usually lower than the playback level).
    let dl_level = (dl_br > 0).then(|| quality_from_bitrate(dl_br));
    let fl_level = (fl_br > 0).then(|| quality_from_bitrate(fl_br));

    let track_max = higher_level(higher_level(track_name, track_br), flags_max);
    let play_max = higher_level(play_name, play_br).or(flags_max);
    let has_quality_info = track_max.is_some()
        || play_max.is_some()
        || pl_name.is_some()
        || dl_level.is_some()
        || fl_level.is_some()
        || has_flag;

    PrivilegeInfo {
        track_max,
        play_max,
        pl_level: pl_name,
        pl_raw,
        fee: p.get("fee").map(as_i64),
        st: p.get("st").map(as_i64).unwrap_or(0),
        has_quality_info,
    }
}

/// Compute the canonical descending list of qualities this account can actually play
/// for a track. Never advertises a tier that the privilege data does not prove.
pub fn playable_qualities_for(
    privilege: Option<&Value>,
    song_fee: i64,
    tier: MembershipTier,
) -> Vec<&'static str> {
    let Some(p) = privilege else {
        return vec!["standard"];
    };
    let info = parse_privilege(p);
    if !info.has_quality_info {
        return vec!["standard"];
    }

    let fee = info.fee.unwrap_or(song_fee);
    let free_vip_only = matches!(fee, 1 | 4)
        && tier == MembershipTier::Free
        && info.pl_raw == 0
        && info.play_max.is_none();
    if info.st < 0 || free_vip_only {
        // Clearly not playable at high tiers: keep only the conservative list-level floor.
        return vec!["standard"];
    }

    // cap index = the lowest (largest rank) among track max, privilege playback cap,
    // current play level and the account tier cap.
    let mut cap = quality_rank(tier.cap_level());
    for level in [info.track_max, info.play_max, info.pl_level].into_iter().flatten() {
        cap = cap.max(quality_rank(level));
    }
    QUALITY_LEVELS[cap..].to_vec()
}

fn legacy_artist_name(song: &Value) -> String {
    match song.get("artist") {
        Some(Value::String(name)) => name.clone(),
        Some(artist @ Value::Object(_)) => as_str(artist.get("name").unwrap_or(&Value::Null)),
        _ => String::new(),
    }
}

fn legacy_artist_id(song: &Value) -> u64 {
    song.get("artist_id")
        .or_else(|| song.get("artistId"))
        .map(as_u64)
        .or_else(|| {
            song.get("artist")
                .filter(|artist| artist.is_object())
                .and_then(|artist| artist.get("id"))
                .map(as_u64)
        })
        .unwrap_or(0)
}

fn map_artists(song: &Value) -> Vec<ArtistRef> {
    for key in ["ar", "artists"] {
        let Some(arr) = song.get(key).and_then(|v| v.as_array()) else {
            continue;
        };
        let artists: Vec<ArtistRef> = arr
            .iter()
            .filter_map(|a| {
                let name = as_str(a.get("name").unwrap_or(&Value::Null));
                let name = name.trim();
                if name.is_empty() {
                    return None;
                }
                Some(ArtistRef {
                    id: as_u64(a.get("id").unwrap_or(&Value::Null)),
                    name: name.to_string(),
                })
            })
            .collect();
        if !artists.is_empty() {
            return artists;
        }
    }

    // Legacy / single-artist payload with no usable `ar` / `artists` array.
    let name = legacy_artist_name(song);
    let name = name.trim();
    let id = legacy_artist_id(song);
    if name.is_empty() || id == 0 {
        Vec::new()
    } else {
        vec![ArtistRef {
            id,
            name: name.to_string(),
        }]
    }
}

/// Map a raw song using the currently known account membership tier.
pub fn map_track(song: &Value, privilege: Option<&Value>, liked: bool) -> Track {
    map_track_with_tier(song, privilege, liked, account_membership())
}

/// Pure variant of [`map_track`] with an explicit membership tier (testable).
pub fn map_track_with_tier(
    song: &Value,
    privilege: Option<&Value>,
    liked: bool,
    tier: MembershipTier,
) -> Track {
    let artists = map_artists(song);
    let artist_name = if artists.is_empty() {
        legacy_artist_name(song)
    } else {
        artists
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(" / ")
    };
    let artist_id = artists
        .first()
        .map(|a| a.id)
        .unwrap_or_else(|| legacy_artist_id(song));
    let album_obj = song
        .get("al")
        .filter(|v| v.is_object())
        .or_else(|| song.get("album").filter(|v| v.is_object()));
    let album_name = album_obj
        .and_then(|a| a.get("name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            song.get("album")
                .filter(|v| v.is_string())
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default();
    let album_id = album_obj
        .map(|a| as_u64(a.get("id").unwrap_or(&Value::Null)))
        .filter(|id| *id > 0)
        .or_else(|| {
            song.get("album_id")
                .or_else(|| song.get("albumId"))
                .map(as_u64)
                .filter(|id| *id > 0)
        })
        .unwrap_or(0);
    let cover = album_obj
        .map(|a| pic_url(a.get("picUrl").unwrap_or(a)))
        .unwrap_or_default();
    let duration_ms = song
        .get("dt")
        .or_else(|| song.get("duration"))
        .map(as_u64)
        .unwrap_or(0);
    let song_fee_raw = song.get("fee").map(as_i64).unwrap_or(0);
    let fee = song_fee_raw.max(0) as u32;
    let playable = playable_qualities_for(privilege, song_fee_raw, tier);
    let max_playable = playable.first().copied().unwrap_or("standard");

    Track {
        id: as_u64(song.get("id").unwrap_or(&Value::Null)),
        title: as_str(song.get("name").unwrap_or(&Value::Null)),
        artist: artist_name,
        artist_id,
        artists,
        album: album_name,
        album_id,
        cover_url: cover,
        duration_ms,
        quality_label: quality_label(max_playable).to_string(),
        playable_qualities: playable.iter().map(|q| q.to_string()).collect(),
        max_playable_quality: Some(max_playable.to_string()),
        liked,
        fee,
    }
}

pub fn map_playlist(p: &Value) -> Playlist {
    let creator = p
        .get("creator")
        .and_then(|c| {
            c.get("nickname")
                .and_then(|n| n.as_str())
                .or_else(|| c.as_str())
        })
        .unwrap_or("")
        .to_string();
    Playlist {
        id: as_u64(p.get("id").unwrap_or(&Value::Null)),
        name: as_str(p.get("name").unwrap_or(&Value::Null)),
        cover_url: pic_url(p),
        track_count: as_u64(p.get("trackCount").unwrap_or(&Value::Null)),
        creator,
        description: as_str(p.get("description").unwrap_or(&Value::Null)),
        subscribed: p.get("subscribed").and_then(|v| v.as_bool()).unwrap_or(false),
        special_type: p
            .get("specialType")
            .map(as_i64)
            .unwrap_or(0)
            .clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        update_time: p.get("updateTime").map(as_u64).unwrap_or(0),
    }
}

fn ensure_ok(resp: &Value, context: &str) -> Result<(), String> {
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200);
    if code == 200 {
        Ok(())
    } else {
        Err(format!(
            "{context} failed: code={code} msg={}",
            resp.get("message").and_then(|v| v.as_str()).unwrap_or("")
        ))
    }
}

/// Strict variant of [`ensure_ok`]: a response without an integer `code` is a
/// failure, never an implicit success. Used by playlist/song detail reads and
/// (via [`validate_like_response`]) by red-heart writes.
fn ensure_strict_ok(resp: &Value, context: &str) -> Result<(), String> {
    match resp.get("code").and_then(|v| v.as_i64()) {
        Some(200) => Ok(()),
        Some(code) => Err(format!(
            "{context} failed: code={code} msg={}",
            resp.get("message")
                .or_else(|| resp.get("msg"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
        )),
        None => Err(format!(
            "{context} failed: response missing integer code: {}",
            truncate_json(resp, 160)
        )),
    }
}

fn truncate_json(v: &Value, max: usize) -> String {
    let s = v.to_string();
    if s.chars().count() <= max {
        s
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/// `/user/playlist`
pub async fn user_playlists(client: &ApiClient, uid: u64) -> Result<Vec<Playlist>, String> {
    let resp = client
        .post_weapi(
            "/weapi/user/playlist",
            json!({ "uid": uid, "limit": 1000, "offset": 0, "includeVideo": true }),
        )
        .await?;
    ensure_ok(&resp, "user/playlist")?;
    let list = resp
        .get("playlist")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(list.iter().map(map_playlist).collect())
}

/// Maximum number of ids sent to one `/v3/song/detail` request. NetEase caps
/// playlist detail `tracks`, so large playlists must be assembled from the
/// complete `trackIds` list in bounded batches (500 ids is safely under the
/// server-side limit and avoids oversized encrypted payloads).
const SONG_DETAIL_BATCH_SIZE: usize = 500;

fn song_detail_c_param(chunk: &[u64]) -> Result<String, String> {
    serde_json::to_string(
        &chunk
            .iter()
            .map(|id| json!({"id": id}))
            .collect::<Vec<_>>(),
    )
    .map_err(|e| e.to_string())
}

/// Parse one `/v3/song/detail` response for `chunk`, returning tracks in the
/// exact order of `chunk` (the server may return songs in any order). The
/// `privileges` array is positional with respect to the response `songs`
/// array, so each privilege is paired before reordering by requested id.
fn parse_song_detail_batch_with_tier(
    chunk: &[u64],
    resp: &Value,
    tier: MembershipTier,
) -> Result<Vec<Track>, String> {
    ensure_strict_ok(resp, "song/detail")?;
    let songs = resp
        .get("songs")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let privileges = resp
        .get("privileges")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    // Prefer pairing by privilege.id when present (robust against the server
    // returning `songs` and `privileges` in different orders); otherwise fall
    // back to the documented positional pairing.
    let mut privilege_by_id: std::collections::HashMap<u64, &Value> =
        std::collections::HashMap::with_capacity(privileges.len());
    for p in privileges {
        if let Some(id) = p.get("id").map(as_u64).filter(|id| *id > 0) {
            privilege_by_id.insert(id, p);
        }
    }
    let mut by_id: std::collections::HashMap<u64, Track> =
        std::collections::HashMap::with_capacity(songs.len());
    for (i, song) in songs.iter().enumerate() {
        let song_id = as_u64(song.get("id").unwrap_or(&Value::Null));
        let privilege = privilege_by_id
            .get(&song_id)
            .copied()
            .or_else(|| privileges.get(i));
        let track = map_track_with_tier(song, privilege, false, tier);
        if track.id > 0 {
            by_id.entry(track.id).or_insert(track);
        }
    }
    let mut out = Vec::with_capacity(chunk.len());
    for id in chunk {
        match by_id.get(id) {
            Some(track) => out.push(track.clone()),
            None => eprintln!("[music] song/detail response omitted track {id}"),
        }
    }
    Ok(out)
}

fn parse_song_detail_batch(chunk: &[u64], resp: &Value) -> Result<Vec<Track>, String> {
    parse_song_detail_batch_with_tier(chunk, resp, account_membership())
}

/// `/song/detail` — large playlists are fetched in sequential batches of at
/// most 500 ids, each batch reordered to the requested id order.
pub async fn song_detail(client: &ApiClient, ids: &[u64]) -> Result<Vec<Track>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut all: Vec<Track> = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(SONG_DETAIL_BATCH_SIZE) {
        let c = song_detail_c_param(chunk)?;
        let resp = client
            .post_weapi("/weapi/v3/song/detail", json!({ "c": c }))
            .await?;
        all.extend(parse_song_detail_batch(chunk, &resp)?);
    }
    Ok(all)
}

/// Read the complete, ordered `playlist.trackIds` list from a
/// `/v6/playlist/detail` payload. `tracks` may be truncated by the server and
/// is never trusted as the source of truth when `trackIds` is present.
fn extract_playlist_track_ids(p: &Value) -> Result<Vec<u64>, String> {
    if let Some(arr) = p.get("trackIds").and_then(|v| v.as_array()) {
        return Ok(arr
            .iter()
            .map(|item| as_u64(item.get("id").unwrap_or(item)))
            .filter(|id| *id > 0)
            .collect());
    }
    // Compatibility for tiny playlists whose payload has no `trackIds` at all.
    let fallback: Vec<u64> = p
        .get("tracks")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|t| as_u64(t.get("id").unwrap_or(&Value::Null)))
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default();
    let expected = p.get("trackCount").map(as_u64).unwrap_or(0) as usize;
    if expected > fallback.len() {
        return Err(format!(
            "playlist/detail missing trackIds: trackCount={expected} but only {} tracks were returned",
            fallback.len()
        ));
    }
    Ok(fallback)
}

/// Core of [`playlist_detail`], generic over the transport so the full
/// >1000-track batching and ordering behavior can be unit-tested offline.
async fn playlist_detail_with<F, Fut>(id: u64, mut fetch: F) -> Result<PlaylistDetail, String>
where
    F: FnMut(&'static str, Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let resp = fetch(
        "/weapi/v6/playlist/detail",
        json!({ "id": id, "n": 100000, "s": 8 }),
    )
    .await?;
    ensure_strict_ok(&resp, "playlist/detail")?;
    let p = resp
        .get("playlist")
        .ok_or_else(|| "playlist/detail response missing playlist".to_string())?;
    let mut playlist = map_playlist(p);
    let ids = extract_playlist_track_ids(p)?;
    if ids.is_empty() {
        playlist.track_count = 0;
        return Ok(PlaylistDetail {
            playlist,
            tracks: Vec::new(),
            from_cache: false,
        });
    }
    let mut tracks: Vec<Track> = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(SONG_DETAIL_BATCH_SIZE) {
        let c = song_detail_c_param(chunk)?;
        let batch = fetch("/weapi/v3/song/detail", json!({ "c": c })).await?;
        tracks.extend(parse_song_detail_batch(chunk, &batch)?);
    }
    // The official count comes from the complete trackIds list, never from a
    // server-truncated `tracks` array (that is the classic "1000 首" bug).
    playlist.track_count = ids.len() as u64;
    Ok(PlaylistDetail {
        playlist,
        tracks,
        from_cache: false,
    })
}

/// `/playlist/detail` + batched `/song/detail` by the complete `trackIds`.
pub async fn playlist_detail(client: &ApiClient, id: u64) -> Result<PlaylistDetail, String> {
    playlist_detail_with(id, |path, params| async move {
        client.post_weapi(path, params).await
    })
    .await
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LikeFailure {
    message: String,
}

impl std::fmt::Display for LikeFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Parameters for the web client's current red-heart endpoint
/// (`/weapi/song/like`). NetEase's web bundle sends every field as a string.
fn like_song_params(track_id: u64, like: bool) -> Value {
    json!({
        "trackId": track_id.to_string(),
        "like": if like { "true" } else { "false" },
        "time": "3",
    })
}

/// Strictly validate a red-heart write response. Only an explicit integer
/// `code == 200` (and not `data == false`) confirms that NetEase persisted the
/// change. Missing codes and business errors are surfaced as real failures.
fn validate_like_response(resp: &Value) -> Result<(), LikeFailure> {
    let code_value = match resp.get("code") {
        Some(v) => v,
        None => {
            return Err(LikeFailure {
                message: "网易云响应缺少 code，无法确认红心是否写入".to_string(),
            })
        }
    };
    let Some(code) = code_value.as_i64() else {
        return Err(LikeFailure {
            message: format!("网易云响应 code 非整数：{code_value}"),
        });
    };
    if code != 200 {
        let msg = resp
            .get("message")
            .or_else(|| resp.get("msg"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Err(LikeFailure {
            message: if msg.is_empty() {
                format!("网易云返回 code={code}")
            } else {
                format!("网易云返回 code={code}：{msg}")
            },
        });
    }
    if resp.get("data").and_then(|v| v.as_bool()) == Some(false) {
        return Err(LikeFailure {
            message: "网易云返回 code=200 但 data=false，红心未确认".to_string(),
        });
    }
    Ok(())
}

async fn like_track_with<F, Fut>(
    track_id: u64,
    like: bool,
    mut post: F,
) -> Result<bool, String>
where
    F: FnMut(&'static str, Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    const PRIMARY: &str = "/weapi/song/like";
    // There is deliberately no second endpoint: the private-FM love endpoint
    // has different semantics and its hearts get silently revoked, so a 404 on
    // the web red-heart endpoint is reported as a real failure.
    let failure = match post(PRIMARY, like_song_params(track_id, like)).await {
        Ok(resp) => validate_like_response(&resp)
            .err()
            .map(|err| err.to_string()),
        Err(err) => Some(err),
    };
    match failure {
        None => Ok(like),
        Some(err) => Err(format!(
            "红心同步失败（trackId={track_id}, like={like}）：{err}"
        )),
    }
}

/// `/song/like` — like / unlike a track.
///
/// Only the web red-heart endpoint is used; private-FM love is a different
/// semantic (NetEase may silently drop those hearts), so a missing endpoint is
/// surfaced as an error instead of being papered over by another write.
/// Success is only returned on strict code 200.
pub async fn like_track(client: &ApiClient, track_id: u64, like: bool) -> Result<bool, String> {
    like_track_with(track_id, like, |path, params| async move {
        client.post_weapi(path, params).await
    })
    .await
}

/// `/likelist`
pub async fn likelist(client: &ApiClient, uid: u64) -> Result<Vec<u64>, String> {
    let resp = client
        .post_weapi("/weapi/song/like/get", json!({ "uid": uid }))
        .await?;
    ensure_ok(&resp, "likelist")?;
    Ok(resp
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(as_u64).filter(|id| *id > 0).collect())
        .unwrap_or_default())
}

/// `/recommend/songs`
pub async fn recommend_songs(client: &ApiClient) -> Result<Vec<Track>, String> {
    let resp = client
        .post_weapi(
            "/weapi/v3/discovery/recommend/songs",
            json!({ "limit": 30, "offset": 0, "total": true, "n": 1000 }),
        )
        .await?;
    ensure_ok(&resp, "recommend/songs")?;
    let data = resp.get("data").unwrap_or(&resp);
    let list = data
        .get("dailySongs")
        .or_else(|| data.get("recommend"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let privileges = data
        .get("privileges")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(list
        .iter()
        .enumerate()
        .map(|(i, s)| map_track(s, privileges.get(i), false))
        .collect())
}

/// Parse one entry of `/song/enhance/player/url(/v1)` into a [`TrackUrl`].
///
/// The actual level is always the server-reported one (canonicalized) when present;
/// otherwise it is derived from the returned `br`, and only as a last resort from the
/// candidate we requested. The requested level is never reported as the actual level
/// unless the server gave us no better information. Returns `None` when the entry has
/// no non-empty `url`.
pub fn parse_url_item(
    item: &Value,
    id: u64,
    candidate: &str,
    requested: &str,
) -> Option<TrackUrl> {
    let url = item
        .get("url")
        .and_then(|u| u.as_str())
        .filter(|u| !u.is_empty())?;
    let br = as_u64(item.get("br").unwrap_or(&Value::Null)).min(u32::MAX as u64) as u32;
    let level = item
        .get("level")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .and_then(canonical_quality_level)
        .or_else(|| (br > 0).then(|| quality_from_bitrate(br as u64)))
        .unwrap_or_else(|| canonical_quality_level(candidate).unwrap_or("standard"));
    let encode_type = item
        .get("type")
        .or_else(|| item.get("encodeType"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let item_id = as_u64(item.get("id").unwrap_or(&Value::Null));
    Some(TrackUrl {
        id: if item_id > 0 { item_id } else { id },
        url: Some(https_url(url)),
        level: level.to_string(),
        br,
        size: as_u64(item.get("size").unwrap_or(&Value::Null)),
        md5: as_str(item.get("md5").unwrap_or(&Value::Null)),
        fallback_from: if candidate != requested {
            Some(requested.to_string())
        } else {
            None
        },
        encode_type,
    })
}

/// `/song/url/v1` — request the preferred quality, automatically falling back
/// (jymaster → hires → lossless → exhigh → standard) until a non-empty URL is returned.
///
/// Callers should pass a level already clamped to the track via
/// [`resolve_request_level`] (or use [`song_url_v1_for_track`]).
pub async fn song_url_v1(client: &ApiClient, id: u64, level: &str) -> Result<TrackUrl, String> {
    let requested = canonical_quality_level(level)
        .map(str::to_string)
        .unwrap_or_else(|| level.trim().to_ascii_lowercase());
    let levels = fallback_levels(&requested);
    let mut last_error: Option<String> = None;

    for candidate in &levels {
        let encode_type = if matches!(*candidate, "lossless" | "hires" | "jymaster") {
            "flac"
        } else {
            "mp3"
        };
        let resp = match client
            .post_weapi(
                "/weapi/song/enhance/player/url/v1",
                json!({
                    "ids": format!("[{id}]"),
                    "level": candidate,
                    "encodeType": encode_type,
                }),
            )
            .await
        {
            Ok(v) => v,
            Err(err) => {
                // A transport error on one tier must not abort the downgrade chain.
                last_error = Some(err);
                continue;
            }
        };
        if let Err(err) = ensure_ok(&resp, "song/url/v1") {
            last_error = Some(err);
            continue;
        }
        let item = resp
            .get("data")
            .and_then(|d| d.as_array())
            .and_then(|arr| arr.first())
            .cloned()
            .unwrap_or(Value::Null);
        if let Some(parsed) = parse_url_item(&item, id, candidate, &requested) {
            return Ok(parsed);
        }
    }

    // Legacy official fallback: `/weapi/song/enhance/player/url` (br-based)
    for (br, level_name) in [
        (999_000u32, "lossless"),
        (320_000u32, "exhigh"),
        (128_000u32, "standard"),
    ] {
        let resp = match client
            .post_weapi(
                "/weapi/song/enhance/player/url",
                json!({
                    "ids": format!("[{id}]"),
                    "br": br,
                }),
            )
            .await
        {
            Ok(v) => v,
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        };
        if let Err(err) = ensure_ok(&resp, "song/url") {
            last_error = Some(err);
            continue;
        }
        let item = resp
            .get("data")
            .and_then(|d| d.as_array())
            .and_then(|arr| arr.first())
            .cloned()
            .unwrap_or(Value::Null);
        if let Some(parsed) = parse_url_item(&item, id, level_name, &requested) {
            return Ok(parsed);
        }
    }

    if let Some(err) = last_error {
        eprintln!("[music] song/url/v1 + fallback failed for {id}: {err}");
    }
    Ok(TrackUrl {
        id,
        url: None,
        level: requested,
        br: 0,
        size: 0,
        md5: String::new(),
        fallback_from: None,
        encode_type: None,
    })
}

/// Convenience wrapper for the playback layer: clamp `preferred` to what this track
/// actually allows (never mutating the global preference), then fetch its stream info.
pub async fn song_url_v1_for_track(
    client: &ApiClient,
    id: u64,
    preferred: &str,
    track: &Track,
) -> Result<TrackUrl, String> {
    let level = resolve_request_level(preferred, track);
    song_url_v1(client, id, &level).await
}

/// Parsed NetEase lyric response together with raw translation/romanization tracks
/// so fallback providers (local sidecar / AMLL TTML) can inherit NetEase translations
/// when their own payload lacks them.
#[derive(Debug, Clone)]
pub struct NeteaseLyricBundle {
    pub data: LyricData,
    pub tlyric: Option<String>,
    pub romalrc: Option<String>,
    pub explicit_instrumental: bool,
}

fn non_empty_lyric<'a>(resp: &'a Value, key: &str) -> Option<&'a str> {
    resp.get(key)
        .and_then(|v| v.get("lyric"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
}

pub fn map_netease_lyric_response(resp: &Value) -> NeteaseLyricBundle {
    let explicit_instrumental = resp
        .get("nolyric")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || resp
            .get("pureMusic")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

    let yrc = non_empty_lyric(resp, "yrc");
    let lrc = non_empty_lyric(resp, "lrc").unwrap_or("");
    let ytlrc = non_empty_lyric(resp, "ytlrc");
    let tlyric = non_empty_lyric(resp, "tlyric");
    let yromalrc = non_empty_lyric(resp, "yromalrc");
    let romalrc = non_empty_lyric(resp, "romalrc");

    let preferred_tr = if yrc.is_some() {
        ytlrc.or(tlyric)
    } else {
        tlyric.or(ytlrc)
    };
    let preferred_roma = if yrc.is_some() {
        yromalrc.or(romalrc)
    } else {
        romalrc.or(yromalrc)
    };

    let data = parse_lyric_full(yrc, lrc, preferred_tr, preferred_roma, explicit_instrumental);
    NeteaseLyricBundle {
        explicit_instrumental: explicit_instrumental || data.instrumental,
        data,
        tlyric: preferred_tr.map(|s| s.to_string()),
        romalrc: preferred_roma.map(|s| s.to_string()),
    }
}

/// `/lyric/new` — returns YRC-preferred lyrics with LRC fallback, translations,
/// romanization, and explicit instrumental flags.
pub async fn lyric_new_bundle(client: &ApiClient, id: u64) -> Result<NeteaseLyricBundle, String> {
    let resp = client
        .post_weapi(
            "/weapi/song/lyric/v1",
            json!({
                "id": id,
                "cp": false,
                "lv": 0,
                "kv": 0,
                "tv": 0,
                "rv": 0,
                "yv": 0,
                "ytv": 0,
                "yrv": 0,
            }),
        )
        .await;
    if let Ok(resp) = resp {
        if ensure_ok(&resp, "lyric/new").is_ok() {
            let bundle = map_netease_lyric_response(&resp);
            if bundle.explicit_instrumental || !bundle.data.lines.is_empty() {
                return Ok(bundle);
            }
        }
    }
    // Legacy official fallback `/weapi/song/lyric`
    let legacy = client
        .post_weapi(
            "/weapi/song/lyric",
            json!({
                "id": id,
                "lv": -1,
                "kv": -1,
                "tv": -1,
            }),
        )
        .await?;
    ensure_ok(&legacy, "song/lyric")?;
    Ok(map_netease_lyric_response(&legacy))
}

/// `/lyric/new` — convenience entry returning just `LyricData`.
pub async fn lyric_new(client: &ApiClient, id: u64) -> Result<LyricData, String> {
    lyric_new_bundle(client, id).await.map(|b| b.data)
}

/// `/scrobble` — report real listened seconds on track switch / completion.
pub async fn scrobble(
    client: &ApiClient,
    track_id: u64,
    source_id: u64,
    time_secs: u64,
) -> Result<(), String> {
    let logs = serde_json::to_string(&json!([{
        "action": "play",
        "json": {
            "download": 0,
            "end": "playend",
            "id": track_id,
            "sourceId": source_id,
            "time": time_secs,
            "type": "song",
            "wifi": 0,
            "source": "list",
            "mainsite": 1,
            "content": "",
        }
    }]))
    .map_err(|e| e.to_string())?;
    let resp = client
        .post_weapi("/weapi/feedback/weblog", json!({ "logs": logs }))
        .await?;
    ensure_ok(&resp, "scrobble")
}

/// Map NetEase `/weapi/play-record/song/list` response into sorted multi-device recent plays.
pub fn map_recent_songs(resp: &Value, liked_ids: &HashSet<u64>) -> Vec<PlayHistoryEntry> {
    let list = resp
        .get("data")
        .and_then(|d| d.get("list"))
        .and_then(|l| l.as_array())
        .or_else(|| resp.get("list").and_then(|l| l.as_array()));
    let Some(items) = list else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let raw_ts = item
            .get("playTime")
            .or_else(|| item.get("play_time"))
            .map(as_u64)
            .unwrap_or(0);
        // Normalize second timestamps if server ever returns 10-digit epoch seconds.
        let played_at_ms = if raw_ts > 0 && raw_ts < 10_000_000_000 {
            raw_ts.saturating_mul(1000)
        } else {
            raw_ts
        };
        let song = item
            .get("data")
            .or_else(|| item.get("song"))
            .unwrap_or(item);
        let id = as_u64(song.get("id").unwrap_or(&Value::Null));
        if id == 0 {
            continue;
        }
        let track = map_track(song, song.get("privilege"), liked_ids.contains(&id));
        if track.title.is_empty() {
            continue;
        }
        out.push(PlayHistoryEntry {
            id: 0,
            track,
            played_at_ms,
            played_secs: 0,
            completed: false,
            source: "cloud".to_string(),
        });
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.played_at_ms));
    out
}

/// Official multi-device synced recent songs (`/weapi/play-record/song/list`, max 300).
pub async fn recent_songs(
    client: &ApiClient,
    limit: u32,
    liked_ids: &HashSet<u64>,
) -> Result<Vec<PlayHistoryEntry>, String> {
    let clamped = limit.clamp(1, 300);
    let resp = client
        .post_weapi("/weapi/play-record/song/list", json!({ "limit": clamped }))
        .await?;
    ensure_ok(&resp, "play-record/song/list")?;
    Ok(map_recent_songs(&resp, liked_ids))
}

/// Map NetEase `/weapi/v1/play/record` listening rank response (`weekData` / `allData`).
pub fn map_user_play_record(
    resp: &Value,
    period: &str,
    liked_ids: &HashSet<u64>,
) -> PlayRecordRankPage {
    let norm_period = if period.eq_ignore_ascii_case("all") {
        "all"
    } else {
        "week"
    };
    let arr = if norm_period == "week" {
        resp.get("weekData")
            .and_then(|v| v.as_array())
            .or_else(|| resp.get("allData").and_then(|v| v.as_array()))
    } else {
        resp.get("allData")
            .and_then(|v| v.as_array())
            .or_else(|| resp.get("weekData").and_then(|v| v.as_array()))
    };
    let Some(list) = arr else {
        return PlayRecordRankPage {
            period: norm_period.to_string(),
            items: Vec::new(),
            total: 0,
        };
    };
    let mut items = Vec::with_capacity(list.len());
    for (idx, row) in list.iter().enumerate() {
        let Some(song) = row.get("song") else {
            continue;
        };
        let id = as_u64(song.get("id").unwrap_or(&Value::Null));
        if id == 0 {
            continue;
        }
        let track = map_track(song, song.get("privilege"), liked_ids.contains(&id));
        if track.title.is_empty() {
            continue;
        }
        let play_count = row.get("playCount").map(as_u64).unwrap_or(0);
        let score = row.get("score").map(as_u64).unwrap_or(0).min(100) as u32;
        items.push(PlayRecordRankItem {
            rank: (idx + 1) as u32,
            play_count,
            score,
            track,
        });
    }
    let total = items.len();
    PlayRecordRankPage {
        period: norm_period.to_string(),
        items,
        total,
    }
}

/// Official multi-device synced listening ranking (`/weapi/v1/play/record`).
/// `period`: `"week"` (`type=1`) or `"all"` (`type=0`).
pub async fn user_play_record(
    client: &ApiClient,
    uid: u64,
    period: &str,
    liked_ids: &HashSet<u64>,
) -> Result<PlayRecordRankPage, String> {
    let record_type = if period.eq_ignore_ascii_case("all") { 0 } else { 1 };
    let resp = client
        .post_weapi(
            "/weapi/v1/play/record",
            json!({ "uid": uid, "type": record_type }),
        )
        .await?;
    ensure_ok(&resp, "v1/play/record")?;
    Ok(map_user_play_record(&resp, period, liked_ids))
}

/// Map NetEase `/weapi/v1/discovery/simiSong` similar songs response.
pub fn map_simi_songs(resp: &Value) -> Vec<Track> {
    let Some(arr) = resp.get("songs").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|song| {
            let id = as_u64(song.get("id").unwrap_or(&Value::Null));
            if id == 0 {
                return None;
            }
            let track = map_track(song, song.get("privilege"), false);
            (!track.title.is_empty()).then_some(track)
        })
        .collect()
}

/// Official NetEase similar songs endpoint (`/weapi/v1/discovery/simiSong`).
pub async fn simi_songs(client: &ApiClient, song_id: u64, limit: u32) -> Result<Vec<Track>, String> {
    if song_id == 0 {
        return Ok(Vec::new());
    }
    let clamped = limit.clamp(1, 50);
    let resp = client
        .post_weapi(
            "/weapi/v1/discovery/simiSong",
            json!({
                "songid": song_id,
                "limit": clamped,
                "offset": 0,
            }),
        )
        .await?;
    ensure_ok(&resp, "discovery/simiSong")?;
    Ok(map_simi_songs(&resp))
}

/// Deduplicate and diversify continuous-play candidates against the active queue and
/// recent play cooldown set, keeping artist variety without stalling short lists.
pub fn select_continuous_recommendations(
    candidates: Vec<Track>,
    excluded_ids: &HashSet<u64>,
    max_count: usize,
) -> Vec<Track> {
    if max_count == 0 {
        return Vec::new();
    }
    let mut seen_ids = excluded_ids.clone();
    let mut seen_artists: HashSet<String> = HashSet::new();
    let mut primary = Vec::with_capacity(max_count);
    let mut overflow = Vec::new();

    for track in candidates {
        if track.id == 0 || track.title.trim().is_empty() || !seen_ids.insert(track.id) {
            continue;
        }
        let artist_key = track.artist.trim().to_ascii_lowercase();
        if !artist_key.is_empty() && !seen_artists.insert(artist_key) {
            overflow.push(track);
            continue;
        }
        primary.push(track);
        if primary.len() >= max_count {
            return primary;
        }
    }

    for track in overflow {
        if primary.len() >= max_count {
            break;
        }
        primary.push(track);
    }
    primary
}

// ---------------------------------------------------------------------------
// M2: heart mode, search, artist pages, follows, daily dislike
// ---------------------------------------------------------------------------

fn alias_of(v: &Value) -> String {
    match v.get("alias").or_else(|| v.get("aliases")) {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" / "),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

fn bool_of(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        _ => false,
    }
}

/// Map a raw artist object (search result / sublist entry / detail payload).
pub fn map_artist_summary(raw: &Value) -> ArtistSummary {
    let avatar = raw
        .get("avatar")
        .or_else(|| raw.get("picUrl"))
        .or_else(|| raw.get("img1v1Url"))
        .or_else(|| raw.get("cover"))
        .map(pic_url)
        .unwrap_or_default();
    ArtistSummary {
        id: as_u64(raw.get("id").or_else(|| raw.get("artistId")).unwrap_or(&Value::Null)),
        name: as_str(raw.get("name").unwrap_or(&Value::Null)),
        avatar_url: avatar,
        album_size: as_u64(raw.get("albumSize").unwrap_or(&Value::Null)) as u32,
        alias: alias_of(raw),
        followed: bool_of(raw.get("followed")),
    }
}

/// Map `/artist/head/info/get` (or legacy `/v1/artist/{id}`) responses.
pub fn map_artist_detail(resp: &Value) -> ArtistDetail {
    let data = resp.get("data").unwrap_or(resp);
    let raw = data
        .get("artist")
        .or_else(|| resp.get("artist"))
        .unwrap_or(data);
    let avatar = raw
        .get("avatar")
        .or_else(|| raw.get("picUrl"))
        .or_else(|| raw.get("img1v1Url"))
        .map(pic_url)
        .unwrap_or_default();
    let cover = raw
        .get("cover")
        .map(pic_url)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| avatar.clone());
    let brief = raw
        .get("briefDesc")
        .or_else(|| raw.get("description"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    ArtistDetail {
        id: as_u64(raw.get("id").unwrap_or(&Value::Null)),
        name: as_str(raw.get("name").unwrap_or(&Value::Null)),
        avatar_url: avatar,
        cover_url: cover,
        brief_desc: brief,
        alias: alias_of(raw),
        album_size: as_u64(raw.get("albumSize").unwrap_or(&Value::Null)) as u32,
        music_size: as_u64(raw.get("musicSize").unwrap_or(&Value::Null)) as u32,
        mv_size: as_u64(raw.get("mvSize").unwrap_or(&Value::Null)) as u32,
        followed: bool_of(data.get("followed").or_else(|| raw.get("followed")))
            || bool_of(raw.get("followed")),
    }
}

pub fn map_album(raw: &Value) -> AlbumSummary {
    AlbumSummary {
        id: as_u64(raw.get("id").unwrap_or(&Value::Null)),
        name: as_str(raw.get("name").unwrap_or(&Value::Null)),
        cover_url: pic_url(raw.get("picUrl").unwrap_or(raw)),
        publish_time: as_i64(raw.get("publishTime").unwrap_or(&Value::Null)),
        size: as_u64(raw.get("size").unwrap_or(&Value::Null)) as u32,
        company: as_str(raw.get("company").unwrap_or(&Value::Null)),
    }
}

pub fn map_album_page(resp: &Value) -> AlbumPage {
    let list = resp
        .get("hotAlbums")
        .or_else(|| resp.get("albums"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let albums: Vec<AlbumSummary> = list.iter().map(map_album).collect();
    let total = as_u64(resp.get("total").unwrap_or(&Value::Null)) as u32;
    let more = resp
        .get("more")
        .and_then(|v| v.as_bool())
        .unwrap_or((albums.len() as u32) < total);
    AlbumPage {
        albums,
        more,
        total: if total > 0 { total } else { 0 },
    }
}

/// Map `/weapi/v1/album/{id}` responses. Missing album/artist/song fields degrade
/// to empty values instead of failing deserialization.
pub fn map_album_detail(resp: &Value) -> AlbumDetail {
    let container = resp
        .get("album")
        .filter(|v| v.is_object())
        .unwrap_or(resp);
    let id = as_u64(container.get("id").unwrap_or(&Value::Null));
    let name = as_str(container.get("name").unwrap_or(&Value::Null));
    let cover_url = pic_url(container.get("picUrl").unwrap_or(container));
    let artists = map_artists(container);
    let publish_time = as_i64(container.get("publishTime").unwrap_or(&Value::Null));
    let description = container
        .get("description")
        .or_else(|| container.get("briefDesc"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let company = as_str(container.get("company").unwrap_or(&Value::Null));
    let songs = resp
        .get("songs")
        .or_else(|| container.get("songs"))
        .and_then(|v| v.as_array());
    let privileges = resp
        .get("privileges")
        .or_else(|| container.get("privileges"))
        .and_then(|v| v.as_array());
    let tracks = songs
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(i, song)| {
                    let mut track = map_track(song, privileges.and_then(|p| p.get(i)), false);
                    // Album songs occasionally omit `al`; fill it from the parent album.
                    if track.album_id == 0 {
                        track.album_id = id;
                    }
                    if track.album.is_empty() {
                        track.album = name.clone();
                    }
                    if track.cover_url.is_empty() {
                        track.cover_url = cover_url.clone();
                    }
                    track
                })
                .collect()
        })
        .unwrap_or_default();
    AlbumDetail {
        id,
        name,
        cover_url,
        artists,
        publish_time,
        description,
        company,
        tracks,
    }
}

fn songs_with_privileges(container: &Value, resp: &Value) -> Vec<Track> {
    let songs = container
        .get("songs")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let privileges = resp
        .get("privileges")
        .or_else(|| container.get("privileges"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    songs
        .iter()
        .enumerate()
        .map(|(i, s)| map_track(s, privileges.get(i), false))
        .collect()
}

/// Map `/cloudsearch` responses (songs / artists / albums / playlists tabs).
pub fn map_search_response(resp: &Value, keyword: &str, kind: &str) -> SearchResult {
    let result = resp.get("result").unwrap_or(resp);
    let songs = songs_with_privileges(result, resp);
    let artists = result
        .get("artists")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(map_artist_summary).collect::<Vec<_>>())
        .unwrap_or_default();
    let albums = result
        .get("albums")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(map_album).collect::<Vec<_>>())
        .unwrap_or_default();
    let playlists = result
        .get("playlists")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(map_playlist).collect::<Vec<_>>())
        .unwrap_or_default();
    let count = |key: &str, fallback: usize| -> u32 {
        result
            .get(key)
            .and_then(|v| v.as_u64())
            .map(|n| n as u32)
            .unwrap_or(fallback as u32)
    };
    SearchResult {
        keyword: keyword.to_string(),
        kind: kind.to_string(),
        song_count: count("songCount", songs.len()),
        artist_count: count("artistCount", artists.len()),
        album_count: count("albumCount", albums.len()),
        playlist_count: count("playlistCount", playlists.len()),
        songs,
        artists,
        albums,
        playlists,
        has_more: false,
    }
}

/// Map `/search/suggest` responses into deduplicated keyword hints.
pub fn map_suggest_response(resp: &Value) -> Vec<SuggestItem> {
    let result = resp.get("result").unwrap_or(resp);
    let mut out: Vec<SuggestItem> = Vec::new();
    let mut push = |keyword: String, kind: &str| {
        let keyword = keyword.trim().to_string();
        if keyword.is_empty() || out.iter().any(|i| i.keyword == keyword) {
            return;
        }
        out.push(SuggestItem {
            keyword,
            kind: kind.to_string(),
        });
    };
    if let Some(arr) = result.get("allMatch").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(k) = item.get("keyword").and_then(|v| v.as_str()) {
                push(k.to_string(), "keyword");
            }
        }
    }
    if let Some(arr) = result.get("artists").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(k) = item.get("name").and_then(|v| v.as_str()) {
                push(k.to_string(), "artist");
            }
        }
    }
    if let Some(arr) = result.get("songs").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(k) = item.get("name").and_then(|v| v.as_str()) {
                push(k.to_string(), "song");
            }
        }
    }
    out.truncate(10);
    out
}

/// Map `/playmode/intelligence/list` responses.
pub fn map_intelligence_response(resp: &Value) -> Vec<Track> {
    let arr = resp
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    arr.iter()
        .filter_map(|item| {
            let song = item
                .get("songInfo")
                .filter(|info| info.is_object())
                .unwrap_or(item);
            let priv_obj = item.get("privilege").or_else(|| song.get("privilege"));
            let track = map_track(song, priv_obj, false);
            if track.id == 0 {
                None
            } else {
                Some(track)
            }
        })
        .collect()
}

pub fn map_artist_songs_page(resp: &Value) -> ArtistSongsPage {
    let songs = songs_with_privileges(resp, resp);
    let total = as_u64(resp.get("total").unwrap_or(&Value::Null)) as u32;
    let more = resp
        .get("more")
        .and_then(|v| v.as_bool())
        .unwrap_or((songs.len() as u32) < total);
    ArtistSongsPage { songs, total, more }
}

pub fn map_user_follows(resp: &Value) -> Vec<FollowedUser> {
    let arr = resp
        .get("follow")
        .or_else(|| resp.get("follows"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    arr.iter()
        .map(|u| {
            let avatar = u
                .get("avatarUrl")
                .or_else(|| u.get("avatar_url"))
                .or_else(|| u.get("picUrl"))
                .and_then(|v| v.as_str())
                .map(https_url)
                .unwrap_or_default();
            FollowedUser {
                user_id: as_u64(
                    u.get("userId")
                        .or_else(|| u.get("user_id"))
                        .or_else(|| u.get("id"))
                        .unwrap_or(&Value::Null),
                ),
                nickname: as_str(u.get("nickname").unwrap_or(&Value::Null)),
                avatar_url: avatar,
                signature: as_str(u.get("signature").unwrap_or(&Value::Null)),
            }
        })
        .collect()
}

/// Build the official weapi body for `/playmode/intelligence/list`.
/// `start_song_id` defaults to `song_id` when omitted.
pub fn intelligence_request_body(
    song_id: u64,
    playlist_id: u64,
    start_song_id: Option<u64>,
    count: u32,
) -> Value {
    let start_song_id = start_song_id.unwrap_or(song_id);
    json!({
        "songId": song_id,
        "type": "fromPlayOne",
        "playlistId": playlist_id,
        "startMusicId": start_song_id,
        "count": count,
    })
}

/// `/playmode/intelligence/list` — heart-mode queue anchored at the current track.
pub async fn intelligence_list(
    client: &ApiClient,
    current_track_id: u64,
    playlist_id: u64,
) -> Result<Vec<Track>, String> {
    let body = intelligence_request_body(current_track_id, playlist_id, None, 20);
    let resp = client
        .post_weapi("/weapi/playmode/intelligence/list", body)
        .await?;
    ensure_ok(&resp, "playmode/intelligence/list")?;
    Ok(map_intelligence_response(&resp))
}

fn search_type_code(kind: &str) -> u32 {
    match kind {
        "artist" => 100,
        "album" => 10,
        "playlist" => 1000,
        _ => 1,
    }
}

/// Compact Traditional → Simplified Chinese pair table (2 chars per pair) used as a
/// lightweight fallback when a Traditional keyword returns no results.
/// Kept in sync with `src/lib/searchNormalize.ts`.
const TRAD_TO_SIMP_PAIRS: &str = concat!(
    "愛爱礙碍襖袄壩坝罷罢擺摆敗败辦办闆板絆绊幫帮綁绑鎊镑謗谤剝剥飽饱寶宝報报幣币閉闭邊边變变標标錶表別别賓宾濱滨餅饼撥拨缽钵駁驳補补佈布",
    "財财參参蠶蚕慚惭慘惨燦灿倉仓艙舱層层攙搀讒谗饞馋纏缠產产闡阐顫颤場场嘗尝長长償偿腸肠廠厂暢畅鈔钞車车徹彻塵尘陳陈襯衬稱称",
    "懲惩誠诚騁骋癡痴遲迟沖冲蟲虫寵宠疇畴躊踌籌筹綢绸醜丑櫥橱廚厨鋤锄雛雏礎础處处觸触傳传瘡疮闖闯創创鎚锤純纯綽绰辭辞詞词賜赐聰聪叢丛",
    "湊凑竄窜錯错達达帶带貸贷擔担單单膽胆彈弹當当擋挡黨党蕩荡檔档搗捣島岛禱祷導导盜盗燈灯鄧邓敵敌滌涤遞递締缔顛颠點点墊垫電电澱淀釣钓",
    "調调諜谍疊叠釘钉頂顶訂订東东動动凍冻棟栋鬥斗獨独讀读賭赌鍛锻斷断緞缎兌兑隊队對对噸吨鈍钝頓顿墮堕鵝鹅額额訛讹惡恶餓饿兒儿爾尔餌饵貳贰",
    "發发罰罚閥阀煩烦範范販贩飯饭訪访紡纺飛飞廢废費费紛纷墳坟奮奋憤愤糞粪豐丰風风瘋疯鋒锋馮冯縫缝諷讽鳳凤膚肤輻辐撫抚輔辅賦赋復复複复負负",
    "訃讣婦妇該该鈣钙蓋盖乾干幹干趕赶岡冈剛刚崗岗綱纲鋼钢個个給给龔龚宮宫鞏巩貢贡溝沟構构購购夠够蠱蛊顧顾剮剐關关觀观館馆慣惯貫贯廣广規规",
    "歸归龜龟閨闺軌轨櫃柜貴贵劊刽輥辊滾滚鍋锅國国過过駭骇韓韩漢汉號号闔阖賀贺鶴鹤轟轰紅红後后壺壶護护滬沪戶户畫画劃划話话懷怀壞坏歡欢環环",
    "還还換换喚唤煥焕渙涣黃黄謊谎揮挥輝辉毀毁匯汇會会賄贿穢秽繪绘葷荤渾浑夥伙獲获貨货禍祸擊击機机積积饑饥譏讥雞鸡績绩緝缉極极輯辑級级擠挤",
    "幾几薊蓟劑剂濟济計计記记際际繼继紀纪夾夹莢荚頰颊賈贾鉀钾價价駕驾殲歼監监堅坚箋笺間间艱艰緘缄繭茧檢检鹼碱揀拣撿捡簡简儉俭減减薦荐檻槛",
    "鑒鉴踐践賤贱見见鍵键艦舰劍剑餞饯漸渐濺溅澗涧將将漿浆蔣蒋槳桨獎奖講讲醬酱膠胶澆浇驕骄嬌娇攪搅鉸铰矯矫僥侥腳脚餃饺繳缴絞绞階阶節节傑杰",
    "潔洁結结誡诫屆届緊紧錦锦僅仅謹谨進进晉晋燼烬盡尽儘尽勁劲荊荆莖茎鯨鲸驚惊經经頸颈靜静鏡镜糾纠廄厩舊旧駒驹舉举據据鋸锯懼惧劇剧鵑鹃絹绢",
    "絕绝鈞钧軍军駿骏開开凱凯顆颗殼壳課课墾垦懇恳摳抠庫库褲裤誇夸塊块儈侩寬宽礦矿曠旷況况虧亏巋岿窺窥潰溃擴扩闊阔蠟蜡臘腊來来萊莱賴赖蘭兰",
    "攔拦欄栏爛烂濫滥藍蓝灘滩壇坛嘆叹歎叹湯汤濤涛謄誊騰腾體体題题屜屉條条鐵铁廳厅聽听銅铜統统頭头圖图塗涂團团頹颓蛻蜕脫脱鴕鸵馱驮駝驼橢椭",
    "窪洼襪袜彎弯灣湾頑顽萬万網网韋韦違违圍围為为濰潍維维偉伟偽伪緯纬謂谓衛卫溫温聞闻紋纹穩稳問问甕瓮撾挝蝸蜗渦涡窩窝臥卧嗚呜誣诬無无蕪芜",
    "吳吴塢坞霧雾務务誤误錫锡犧牺襲袭習习銑铣戲戏細细蝦虾轄辖峽峡俠侠狹狭廈厦嚇吓鮮鲜纖纤鹹咸賢贤銜衔閑闲閒闲顯显險险現现獻献縣县餡馅羨羡",
    "憲宪線线鄉乡詳详響响項项蕭萧銷销曉晓嘯啸協协挾挟攜携脅胁諧谐寫写瀉泻謝谢鋅锌釁衅興兴洶汹鏽锈繡绣虛虚噓嘘鬚须須须許许敘叙緒绪續续軒轩",
    "懸悬選选癬癣絢绚學学勳勋詢询尋寻馴驯訓训訊讯遜逊壓压鴉鸦鴨鸭啞哑亞亚訝讶煙烟鹽盐嚴严顏颜閻阎豔艳艷艳厭厌硯砚彥彦諺谚驗验鴦鸯楊杨揚扬",
    "瘍疡陽阳癢痒養养樣样謠谣搖摇遙遥瑤瑶藥药爺爷頁页業业葉叶醫医頤颐遺遗儀仪蟻蚁藝艺億亿憶忆義义詣诣議议誼谊譯译異异陰阴銀银飲饮隱隐櫻樱嬰婴",
    "鷹鹰應应纓缨瑩莹螢萤營营熒荧蠅蝇贏赢穎颖喲哟擁拥傭佣踴踊優优憂忧郵邮鈾铀猶犹遊游輿舆魚鱼漁渔娛娱與与嶼屿語语籲吁禦御獄狱譽誉預预鴛鸳淵渊",
    "轅辕園园員员圓圆緣缘遠远願愿約约躍跃鑰钥嶽岳粵粤悅悦閱阅雲云鄖郧勻匀隕陨運运蘊蕴韻韵雜杂災灾載载攢攒暫暂贊赞讚赞髒脏臟脏鑿凿棗枣竈灶擇择",
    "則则澤泽賊贼贈赠紮扎軋轧鍘铡閘闸詐诈齋斋債债氈毡盞盏斬斩嶄崭棧栈戰战綻绽張张漲涨帳帐賬账脹胀趙赵蟄蛰轍辙這这偵侦幀帧癥症爭争掙挣睜睁猙狰",
    "鉦钲證证織织職职執执紙纸摯挚擲掷幟帜質质滯滞鐘钟鍾钟終终種种腫肿眾众謅诌軸轴皺皱晝昼驟骤豬猪諸诸誅诛燭烛囑嘱貯贮鑄铸築筑註注駐驻專专磚砖",
    "轉转賺赚樁桩莊庄裝装妝妆壯壮狀状錐锥贅赘墜坠綴缀諄谆準准濁浊茲兹資资漬渍蹤踪綜综總总縱纵鄒邹詛诅組组鑽钻",
    "戀恋衝冲聲声樂乐誰谁讓让傷伤淚泪離离從从麼么嗎吗買买賣卖歲岁華华麗丽難难雖虽隨随齡龄濕湿熱热鬧闹禮礼樓楼樹树橋桥權权槍枪殺杀殘残氣气",
    "滅灭滿满潛潜漣涟瀾澜靈灵訴诉說说討讨論论貧贫窮穷輕轻辯辩農农適适釋释釀酿鈴铃鐺铛閃闪順顺頻频颯飒飄飘餘余馳驰驅驱罵骂驛驿魯鲁鱗鳞鴻鸿麥麦麵面",
    "龐庞兩两臨临審审屬属帥帅師师憐怜撲扑掃扫損损攝摄數数療疗確确簽签納纳縮缩羅罗聯联係系繫系夢梦喬乔",
    "時时們们馬马鳥鸟龍龙門门覺觉視视書书筆笔請请認认識识裡里於于賽赛輸输勝胜綠绿錢钱針针臉脸髮发雙双隻只碼码絡络絲丝練练編编鳴鸣齒齿領领類类颱台",
    "榮荣勞劳慶庆祕秘灑洒濃浓測测湧涌淨净媽妈設设詩诗試试談谈謎谜責责貪贪貼贴貿贸賞赏賠赔趨趋跡迹軟软較较輛辆輪轮連连遼辽邁迈鄰邻銘铭鎮镇鑑鉴閣阁闢辟陸陆",
    "飢饥飾饰駛驶鬆松齊齐楓枫嵐岚嶺岭",
);

fn trad_to_simp_map() -> &'static std::collections::HashMap<char, char> {
    static MAP: std::sync::OnceLock<std::collections::HashMap<char, char>> = std::sync::OnceLock::new();
    MAP.get_or_init(|| {
        let chars: Vec<char> = TRAD_TO_SIMP_PAIRS.chars().collect();
        let mut map = std::collections::HashMap::with_capacity(chars.len() / 2);
        for pair in chars.chunks_exact(2) {
            map.insert(pair[0], pair[1]);
        }
        map
    })
}

/// Convert Traditional Chinese characters to Simplified (unknown chars kept as-is).
pub fn simplify_traditional(input: &str) -> String {
    let map = trad_to_simp_map();
    input
        .chars()
        .map(|ch| *map.get(&ch).unwrap_or(&ch))
        .collect()
}

/// Candidate search keywords: the trimmed original first, then its Simplified
/// variant when it differs (Traditional Chinese fallback).
pub fn search_query_variants(keyword: &str) -> Vec<String> {
    let original = keyword.trim().to_string();
    if original.is_empty() {
        return Vec::new();
    }
    let simplified = simplify_traditional(&original);
    if simplified != original {
        vec![original, simplified]
    } else {
        vec![original]
    }
}

/// True when a mapped search result has no items for the requested kind.
pub fn search_result_is_empty(result: &SearchResult, kind: &str) -> bool {
    match kind {
        "artist" => result.artists.is_empty(),
        "album" => result.albums.is_empty(),
        "playlist" => result.playlists.is_empty(),
        _ => result.songs.is_empty(),
    }
}

/// `/cloudsearch` — per-tab paged search (song / artist / album / playlist).
/// Uses official `/weapi/cloudsearch/pc` first, with `/weapi/search/get/web` and
/// `/eapi/cloudsearch/pc` fallbacks for maximum resilience against anti-bot codes (e.g. 50000005).
pub async fn cloud_search(
    client: &ApiClient,
    keywords: &str,
    kind: &str,
    limit: u32,
    offset: u32,
) -> Result<SearchResult, String> {
    let variants = search_query_variants(keywords);
    let Some(first_keyword) = variants.first() else {
        return Ok(SearchResult {
            keyword: String::new(),
            kind: kind.to_string(),
            ..Default::default()
        });
    };
    let limit = limit.clamp(1, 50);
    let mut chosen = cloud_search_once(client, first_keyword, kind, limit, offset).await?;
    if variants.len() > 1 && search_result_is_empty(&chosen, kind) {
        for variant in &variants[1..] {
            match cloud_search_once(client, variant, kind, limit, offset).await {
                Ok(res) if !search_result_is_empty(&res, kind) => {
                    chosen = res;
                    break;
                }
                Ok(_) => {}
                Err(err) => {
                    eprintln!("[search] simplified fallback failed for {variant:?}: {err}");
                }
            }
        }
    }
    // Keep the original keyword so UI staleness checks (`result.keyword === query`) still match.
    chosen.keyword = keywords.trim().to_string();
    Ok(chosen)
}

async fn cloud_search_once(
    client: &ApiClient,
    keywords: &str,
    kind: &str,
    limit: u32,
    offset: u32,
) -> Result<SearchResult, String> {
    let payload = json!({
        "s": keywords,
        "type": search_type_code(kind),
        "limit": limit,
        "offset": offset,
        "total": true,
    });
    let mut last_err = String::new();
    let mut ok_resp: Option<Value> = None;

    for path in ["/weapi/cloudsearch/pc", "/weapi/search/get/web"] {
        match client.post_weapi(path, payload.clone()).await {
            Ok(resp) => {
                if let Err(err) = ensure_ok(&resp, path) {
                    last_err = err;
                } else {
                    ok_resp = Some(resp);
                    break;
                }
            }
            Err(err) => {
                last_err = err;
            }
        }
    }

    if ok_resp.is_none() {
        match client.post_eapi("/eapi/cloudsearch/pc", payload).await {
            Ok(resp) => {
                if let Err(err) = ensure_ok(&resp, "/eapi/cloudsearch/pc") {
                    last_err = err;
                } else {
                    ok_resp = Some(resp);
                }
            }
            Err(err) => {
                last_err = err;
            }
        }
    }

    let resp = ok_resp.ok_or_else(|| {
        if last_err.is_empty() {
            "cloudsearch failed".to_string()
        } else {
            last_err
        }
    })?;
    let mut mapped = map_search_response(&resp, keywords, kind);
    let (total, got) = match kind {
        "artist" => (mapped.artist_count, mapped.artists.len()),
        "album" => (mapped.album_count, mapped.albums.len()),
        "playlist" => (mapped.playlist_count, mapped.playlists.len()),
        _ => (mapped.song_count, mapped.songs.len()),
    };
    mapped.has_more = got > 0 && offset + (got as u32) < total;
    Ok(mapped)
}

/// `/search/suggest` — lightweight keyword autocomplete (with Simplified fallback).
pub async fn search_suggest(client: &ApiClient, keywords: &str) -> Result<Vec<SuggestItem>, String> {
    let variants = search_query_variants(keywords);
    let Some(first_keyword) = variants.first() else {
        return Ok(Vec::new());
    };
    let first = search_suggest_once(client, first_keyword).await?;
    if first.is_empty() && variants.len() > 1 {
        for variant in &variants[1..] {
            match search_suggest_once(client, variant).await {
                Ok(items) if !items.is_empty() => return Ok(items),
                Ok(_) => {}
                Err(err) => {
                    eprintln!("[suggest] simplified fallback failed for {variant:?}: {err}");
                }
            }
        }
    }
    Ok(first)
}

async fn search_suggest_once(client: &ApiClient, keywords: &str) -> Result<Vec<SuggestItem>, String> {
    let resp = client
        .post_weapi(
            "/weapi/search/suggest/web",
            json!({ "s": keywords, "limit": 10 }),
        )
        .await?;
    ensure_ok(&resp, "search/suggest")?;
    Ok(map_suggest_response(&resp))
}

/// `/weapi/search/hot/detail` (with `/weapi/search/hot` fallback) — real NetEase trending search keywords.
pub async fn search_hot(client: &ApiClient) -> Result<Vec<String>, String> {
    if let Ok(resp) = client
        .post_weapi("/weapi/search/hot/detail", json!({}))
        .await
    {
        if ensure_ok(&resp, "search/hot/detail").is_ok() {
            let words: Vec<String> = resp
                .get("data")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            item.get("searchWord")
                                .or_else(|| item.get("first"))
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string())
                        })
                        .take(10)
                        .collect()
                })
                .unwrap_or_default();
            if !words.is_empty() {
                return Ok(words);
            }
        }
    }
    let resp = client
        .post_weapi("/weapi/search/hot", json!({ "type": 1111 }))
        .await?;
    ensure_ok(&resp, "search/hot")?;
    let words: Vec<String> = resp
        .get("result")
        .and_then(|r| r.get("hots"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("first")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                })
                .take(10)
                .collect()
        })
        .unwrap_or_default();
    Ok(words)
}

/// `/artist/detail` (head info) with legacy endpoint fallback.
pub async fn artist_detail(client: &ApiClient, id: u64) -> Result<ArtistDetail, String> {
    match client
        .post_weapi("/weapi/artist/head/info/get", json!({ "id": id }))
        .await
    {
        Ok(resp) if resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200) == 200 => {
            let detail = map_artist_detail(&resp);
            if detail.id != 0 {
                return Ok(detail);
            }
        }
        Ok(_) => {}
        Err(err) => eprintln!("[music] artist/head/info/get failed, fallback: {err}"),
    }
    let legacy = client
        .post_weapi(&format!("/weapi/v1/artist/{id}"), json!({}))
        .await?;
    ensure_ok(&legacy, "artist/detail")?;
    Ok(map_artist_detail(&legacy))
}

/// `/artist/top/song` — the artist's hottest tracks (default 50).
pub async fn artist_top_songs(
    client: &ApiClient,
    id: u64,
    limit: Option<u32>,
) -> Result<Vec<Track>, String> {
    let resp = client
        .post_weapi("/weapi/artist/top/song", json!({ "id": id }))
        .await?;
    ensure_ok(&resp, "artist/top/song")?;
    let mut songs = songs_with_privileges(&resp, &resp);
    let limit = limit.unwrap_or(50).clamp(1, 100) as usize;
    songs.truncate(limit);
    Ok(songs)
}

/// `/artist/songs` — full artist catalogue, paged.
pub async fn artist_songs(
    client: &ApiClient,
    id: u64,
    limit: u32,
    offset: u32,
    order: &str,
) -> Result<ArtistSongsPage, String> {
    let order = if order == "hot" { "hot" } else { "time" };
    let resp = client
        .post_weapi(
            "/weapi/v1/artist/songs",
            json!({
                "id": id,
                "offset": offset,
                "limit": limit.clamp(1, 100),
                "order": order,
                "private_cloud": true,
                "work_type": 1,
            }),
        )
        .await?;
    ensure_ok(&resp, "artist/songs")?;
    Ok(map_artist_songs_page(&resp))
}

/// `/artist/album` — paged artist albums.
pub async fn artist_albums(
    client: &ApiClient,
    id: u64,
    limit: u32,
    offset: u32,
) -> Result<AlbumPage, String> {
    let resp = client
        .post_weapi(
            &format!("/weapi/artist/albums/{id}"),
            json!({ "limit": limit.clamp(1, 100), "offset": offset, "total": true }),
        )
        .await?;
    ensure_ok(&resp, "artist/albums")?;
    Ok(map_album_page(&resp))
}

/// `/weapi/v1/album/{id}` — album header plus every track with multi-artist refs.
pub async fn album_detail(client: &ApiClient, album_id: u64) -> Result<AlbumDetail, String> {
    if album_id == 0 {
        return Err("album_id must be greater than 0".to_string());
    }
    let resp = client
        .post_weapi(&format!("/weapi/v1/album/{album_id}"), json!({}))
        .await?;
    ensure_ok(&resp, "v1/album")?;
    if resp.get("album").filter(|v| v.is_object()).is_none() && resp.get("songs").is_none() {
        return Err("v1/album response missing album".to_string());
    }
    Ok(map_album_detail(&resp))
}

/// `/artist/sublist` — artists the current user has subscribed to.
pub async fn artist_sublist(client: &ApiClient) -> Result<Vec<ArtistSummary>, String> {
    let resp = client
        .post_weapi(
            "/weapi/artist/sublist",
            json!({ "limit": 200, "offset": 0, "total": true }),
        )
        .await?;
    ensure_ok(&resp, "artist/sublist")?;
    let arr = resp
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(arr
        .iter()
        .map(|raw| {
            let mut a = map_artist_summary(raw);
            a.followed = true;
            a
        })
        .collect())
}

/// `/user/getfollows/{uid}` — users followed by `uid`.
pub async fn user_follows(client: &ApiClient, uid: u64) -> Result<Vec<FollowedUser>, String> {
    let resp = client
        .post_weapi(
            &format!("/weapi/user/getfollows/{uid}"),
            json!({ "limit": 100, "offset": 0, "order": true }),
        )
        .await?;
    ensure_ok(&resp, "user/follows")?;
    Ok(map_user_follows(&resp))
}

/// `/follow` — subscribe / unsubscribe an artist (weapi `/artist/sub` / `/artist/unsub`).
pub async fn toggle_artist_follow(
    client: &ApiClient,
    artist_id: u64,
    follow: bool,
) -> Result<bool, String> {
    let path = if follow {
        "/weapi/artist/sub"
    } else {
        "/weapi/artist/unsub"
    };
    let resp = client
        .post_weapi(
            path,
            json!({
                "artistId": artist_id,
                "artistIds": format!("[{artist_id}]"),
            }),
        )
        .await?;
    ensure_ok(&resp, "follow")?;
    Ok(follow)
}

/// `/recommend/dislike` — remove a track from today's daily recommendation.
pub async fn dislike_daily(client: &ApiClient, track_id: u64) -> Result<bool, String> {
    let resp = client
        .post_weapi(
            "/weapi/v2/discovery/recommend/dislike",
            json!({
                "resId": track_id,
                "resType": 4,
                "sceneType": 1,
            }),
        )
        .await?;
    ensure_ok(&resp, "recommend/dislike")?;
    Ok(true)
}

/// Expose the resolved quality label for frontends / tests.
pub fn track_quality_label(level: &str) -> String {
    level_display(level)
}

// ---------------------------------------------------------------------------
// Playlist writes (P0) — docs/research-essential-music-apis.md §3.2 / §3.3
// ---------------------------------------------------------------------------

/// Longest playlist name NetEase accepts (about 40 characters). Longer input is
/// **truncated** rather than rejected so a pasted paragraph still creates a
/// playlist — this is the documented choice of the "truncate or reject" fork.
pub const PLAYLIST_NAME_MAX_CHARS: usize = 40;

/// Trim and validate a playlist name. `Err` only when it is all whitespace.
pub fn normalize_playlist_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("歌单名不能为空".to_string());
    }
    Ok(trimmed.chars().take(PLAYLIST_NAME_MAX_CHARS).collect())
}

/// `privacy` only knows `0` (public) and `10` (private) — **not** `1` / `0`.
/// Any other value is normalized to `0`.
pub fn normalize_playlist_privacy(privacy: u8) -> u8 {
    if privacy == 10 {
        10
    } else {
        0
    }
}

/// `type` is `NORMAL` / `VIDEO` / `SHARED`; anything else becomes `NORMAL`.
pub fn normalize_playlist_kind(kind: &str) -> &'static str {
    match kind.trim().to_ascii_uppercase().as_str() {
        "VIDEO" => "VIDEO",
        "SHARED" => "SHARED",
        _ => "NORMAL",
    }
}

/// Body for `POST /weapi/playlist/create`. `privacy` is sent as a **string**
/// (`"0"` / `"10"`), which is how the upstream proxy serializes the field.
pub fn playlist_create_params(name: &str, privacy: u8, kind: &str) -> Value {
    json!({
        "name": name,
        "privacy": normalize_playlist_privacy(privacy).to_string(),
        "type": normalize_playlist_kind(kind),
    })
}

/// Three-level fallback for the id of a freshly created playlist:
/// `id` → `playlistId` → `playlist.id` (plus the same fields under `data`).
pub fn extract_created_playlist_id(resp: &Value) -> Option<u64> {
    [
        resp.get("id"),
        resp.get("playlistId"),
        resp.get("playlist").and_then(|p| p.get("id")),
        resp.get("data").and_then(|d| d.get("id")),
        resp.get("data").and_then(|d| d.get("playlistId")),
        resp
            .get("data")
            .and_then(|d| d.get("playlist"))
            .and_then(|p| p.get("id")),
    ]
    .into_iter()
    .flatten()
    .map(as_u64)
    .find(|id| *id > 0)
}

/// `POST /weapi/playlist/create` — create a playlist owned by the current user.
///
/// The response only echoes the new id, so the returned [`Playlist`] is
/// partially hydrated: `name` is what we sent, `track_count` is `0`, and
/// creator / cover / description stay empty until the caller re-reads it.
/// [`Playlist`] has no `privacy` field, so the normalized privacy is not
/// round-tripped to the frontend.
pub async fn playlist_create(
    client: &ApiClient,
    name: &str,
    privacy: u8,
    kind: &str,
) -> Result<Playlist, String> {
    let name = normalize_playlist_name(name)?;
    let privacy = normalize_playlist_privacy(privacy);
    let kind = normalize_playlist_kind(kind);
    let resp = client
        .post_weapi(
            "/weapi/playlist/create",
            playlist_create_params(&name, privacy, kind),
        )
        .await?;
    ensure_strict_ok(&resp, "playlist/create")?;
    let id = extract_created_playlist_id(&resp).ok_or_else(|| {
        format!(
            "playlist/create 响应里取不到新歌单 id：{}",
            truncate_json(&resp, 160)
        )
    })?;
    let echoed = resp.get("playlist").filter(|p| p.is_object());
    Ok(Playlist {
        id,
        name: echoed
            .map(|p| as_str(p.get("name").unwrap_or(&Value::Null)))
            .filter(|s| !s.is_empty())
            .unwrap_or(name),
        cover_url: echoed.map(pic_url).unwrap_or_default(),
        track_count: 0,
        creator: echoed
            .and_then(|p| p.get("creator"))
            .map(|c| {
                c.get("nickname")
                    .and_then(|n| n.as_str())
                    .or_else(|| c.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .unwrap_or_default(),
        description: String::new(),
        subscribed: false,
        special_type: 0,
        update_time: 0,
    })
}

/// Longest playlist description accepted by the edit endpoint (chars).
pub const PLAYLIST_DESC_MAX_CHARS: usize = 1000;

/// Trim and truncate a playlist description (empty string is allowed to clear it).
pub fn normalize_playlist_desc(desc: &str) -> String {
    desc.trim().chars().take(PLAYLIST_DESC_MAX_CHARS).collect()
}

/// `ids` for `/weapi/playlist/remove` is a **string** holding a JSON array of
/// plain integers (`"[123]"`), not a JSON array value.
pub fn playlist_remove_ids_string(ids: &[u64]) -> String {
    let joined = ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    format!("[{joined}]")
}

/// Body for `POST /weapi/playlist/remove`.
pub fn playlist_remove_params(ids: &[u64]) -> Value {
    json!({ "ids": playlist_remove_ids_string(ids) })
}

/// `POST /weapi/playlist/remove` — delete playlists owned by the current user.
///
/// Deleting somebody else's playlist can still return `code = 200` without
/// doing anything; the caller must gate ownership (`special_type != 5`, owned
/// by the logged-in user) before calling.
pub async fn playlist_delete(client: &ApiClient, pid: u64) -> Result<(), String> {
    if pid == 0 {
        return Err("歌单 id 无效".to_string());
    }
    let resp = client
        .post_weapi_write("/weapi/playlist/remove", playlist_remove_params(&[pid]))
        .await?;
    ensure_strict_ok(&resp, "playlist/remove")
}

/// Body for `POST /weapi/playlist/update/name`.
pub fn playlist_update_name_params(pid: u64, name: &str) -> Result<Value, String> {
    if pid == 0 {
        return Err("歌单 id 无效".to_string());
    }
    let name = normalize_playlist_name(name)?;
    Ok(json!({ "id": pid, "name": name }))
}

/// `POST /weapi/playlist/update/name` — rename a playlist. Returns the
/// normalized name that was sent.
pub async fn playlist_update_name(
    client: &ApiClient,
    pid: u64,
    name: &str,
) -> Result<String, String> {
    let params = playlist_update_name_params(pid, name)?;
    let normalized = params
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let resp = client
        .post_weapi_write("/weapi/playlist/update/name", params)
        .await?;
    ensure_strict_ok(&resp, "playlist/update/name")?;
    Ok(normalized)
}

/// Body for `POST /weapi/playlist/desc/update`.
pub fn playlist_update_desc_params(pid: u64, desc: &str) -> Result<Value, String> {
    if pid == 0 {
        return Err("歌单 id 无效".to_string());
    }
    Ok(json!({ "id": pid, "desc": normalize_playlist_desc(desc) }))
}

/// `POST /weapi/playlist/desc/update` — update a playlist's description.
/// Returns the normalized description that was sent.
pub async fn playlist_update_desc(
    client: &ApiClient,
    pid: u64,
    desc: &str,
) -> Result<String, String> {
    let params = playlist_update_desc_params(pid, desc)?;
    let normalized = params
        .get("desc")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let resp = client
        .post_weapi_write("/weapi/playlist/desc/update", params)
        .await?;
    ensure_strict_ok(&resp, "playlist/desc/update")?;
    Ok(normalized)
}

/// Target operation for `/weapi/playlist/manipulate/tracks`.
///
/// The official client only accepts `add` / `del` / `update` and reads any
/// other `op` value (including an empty string) as a delete, so the operation
/// is a closed enum instead of a free-form string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaylistTrackOp {
    Add,
    Del,
}

impl PlaylistTrackOp {
    /// Wire value (`add` / `del`).
    pub fn as_str(self) -> &'static str {
        match self {
            PlaylistTrackOp::Add => "add",
            PlaylistTrackOp::Del => "del",
        }
    }

    /// Parse a wire value. Unknown strings are rejected: a mistyped or empty
    /// `op` must never reach the server, where it can be read as a delete.
    pub fn from_wire(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "add" => Ok(PlaylistTrackOp::Add),
            "del" => Ok(PlaylistTrackOp::Del),
            other => Err(format!("未知的歌单曲目操作：{other}（只允许 add / del）")),
        }
    }
}

impl std::fmt::Display for PlaylistTrackOp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// `trackIds` is a **string** holding a JSON array of quoted ids
/// (`"[\"347231\",\"347232\"]"`), never a JSON array value.
pub fn track_ids_json_string(ids: &[u64]) -> String {
    let joined = ids
        .iter()
        .map(|id| format!("\"{id}\""))
        .collect::<Vec<_>>()
        .join(",");
    format!("[{joined}]")
}

/// Doubled form used for the single `code == 512` replay: every id appears
/// twice while the value stays a valid JSON-array string.
pub fn doubled_track_ids_json_string(ids: &[u64]) -> String {
    let doubled = ids.iter().chain(ids.iter()).copied().collect::<Vec<_>>();
    track_ids_json_string(&doubled)
}

/// Body for `POST /weapi/playlist/manipulate/tracks` (note `pid`, not `id`).
pub fn playlist_manipulate_params(pid: u64, track_ids: &[u64], op: PlaylistTrackOp) -> Value {
    json!({
        "op": op.as_str(),
        "pid": pid,
        "trackIds": track_ids_json_string(track_ids),
        "imme": "true",
    })
}

/// The business `code` of a response, when it is a plain integer.
fn response_code(resp: &Value) -> Option<i64> {
    resp.get("code").and_then(|v| v.as_i64())
}

async fn playlist_tracks_with<F, Fut>(
    pid: u64,
    track_ids: &[u64],
    op: PlaylistTrackOp,
    mut post: F,
) -> Result<(), String>
where
    F: FnMut(&'static str, Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    const PATH: &str = "/weapi/playlist/manipulate/tracks";
    const CONTEXT: &str = "playlist/manipulate/tracks";
    if pid == 0 {
        return Err("歌单 id 无效".to_string());
    }
    if track_ids.is_empty() {
        return Err("曲目列表为空".to_string());
    }
    let resp = post(PATH, playlist_manipulate_params(pid, track_ids, op)).await?;
    match response_code(&resp) {
        // 512 asks for the request again with the ids doubled — retried once.
        Some(512) => {
            let retry = post(
                PATH,
                json!({
                    "op": op.as_str(),
                    "pid": pid,
                    "trackIds": doubled_track_ids_json_string(track_ids),
                    "imme": "true",
                }),
            )
            .await?;
            match response_code(&retry) {
                // On add, 502 means the tracks are already there = desired state.
                Some(502) if op == PlaylistTrackOp::Add => Ok(()),
                _ => ensure_strict_ok(&retry, CONTEXT),
            }
        }
        // 502 on add = "already exists", which is the state the caller wanted.
        Some(502) if op == PlaylistTrackOp::Add => Ok(()),
        _ => ensure_strict_ok(&resp, CONTEXT),
    }
}

/// `POST /weapi/playlist/manipulate/tracks` — add / remove tracks.
///
/// * `code == 512` → exactly one replay with the doubled `trackIds` string.
/// * `code == 502` on `add` → "already present", treated as success.
/// * Removing an id that is not in the playlist returns `200` → also success
///   (idempotent; the caller re-reads the playlist for authoritative state).
pub async fn playlist_tracks(
    client: &ApiClient,
    pid: u64,
    track_ids: &[u64],
    op: PlaylistTrackOp,
) -> Result<(), String> {
    playlist_tracks_with(pid, track_ids, op, |path, params| async move {
        client.post_weapi(path, params).await
    })
    .await
}

/// `/weapi/playlist/subscribe` (on) vs `/weapi/playlist/unsubscribe` (off).
pub fn playlist_subscribe_path(on: bool) -> &'static str {
    if on {
        "/weapi/playlist/subscribe"
    } else {
        "/weapi/playlist/unsubscribe"
    }
}

/// Body for the playlist subscribe / unsubscribe pair (`id` = playlist id).
pub fn playlist_subscribe_params(pid: u64) -> Value {
    json!({ "id": pid })
}

/// `POST /weapi/playlist/subscribe` + `/weapi/playlist/unsubscribe` — collect
/// or drop somebody else's playlist. The path forks, there is no `t` parameter.
pub async fn playlist_subscribe(client: &ApiClient, pid: u64, on: bool) -> Result<(), String> {
    if pid == 0 {
        return Err("歌单 id 无效".to_string());
    }
    let resp = client
        .post_weapi(playlist_subscribe_path(on), playlist_subscribe_params(pid))
        .await?;
    ensure_strict_ok(
        &resp,
        if on {
            "playlist/subscribe"
        } else {
            "playlist/unsubscribe"
        },
    )
}

// ---------------------------------------------------------------------------
// Album collection (P0) — §4.1
// ---------------------------------------------------------------------------

/// `/weapi/album/sub` (on) vs `/weapi/album/unsub` (off) — a path fork, **not**
/// a `t` parameter.
pub fn album_sub_path(on: bool) -> &'static str {
    if on {
        "/weapi/album/sub"
    } else {
        "/weapi/album/unsub"
    }
}

/// Body for the album subscribe pair. `id` is the **album** id (same domain as
/// `/weapi/v1/album/{id}`), not a song id.
pub fn album_sub_params(album_id: u64) -> Value {
    json!({ "id": album_id })
}

/// `POST /weapi/album/sub` + `/weapi/album/unsub` — collect / drop an album.
/// The response carries no `subscribed` echo, only `code`.
pub async fn album_sub(client: &ApiClient, album_id: u64, on: bool) -> Result<(), String> {
    if album_id == 0 {
        return Err("专辑 id 无效".to_string());
    }
    let resp = client
        .post_weapi(album_sub_path(on), album_sub_params(album_id))
        .await?;
    ensure_strict_ok(&resp, if on { "album/sub" } else { "album/unsub" })
}

/// Map `/weapi/album/sublist` → `subs[]` (reuses [`map_album`]).
pub fn map_album_sublist(resp: &Value) -> Vec<AlbumSummary> {
    let subs = resp
        .get("subs")
        .or_else(|| resp.get("data"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    subs.iter().map(map_album).collect()
}

/// `POST /weapi/album/sublist` — albums the current user has collected.
/// `limit` is clamped to `1..=100`.
pub async fn album_sublist(
    client: &ApiClient,
    limit: u32,
    offset: u32,
) -> Result<Vec<AlbumSummary>, String> {
    let limit = limit.clamp(1, 100);
    let resp = client
        .post_weapi(
            "/weapi/album/sublist",
            json!({ "limit": limit, "offset": offset, "total": true }),
        )
        .await?;
    ensure_ok(&resp, "album/sublist")?;
    Ok(map_album_sublist(&resp))
}

// ---------------------------------------------------------------------------
// Discovery: daily recommended playlists + toplists (P0) — §4.4 / §4.5
// ---------------------------------------------------------------------------

/// Map `/weapi/v1/discovery/recommend/resource` → the daily recommended
/// playlists. The container is `data`, with `recommend` as the fallback.
pub fn map_recommend_resource(resp: &Value) -> Vec<Playlist> {
    let list = ["data", "recommend"]
        .iter()
        .find_map(|key| {
            resp.get(*key)
                .and_then(|v| v.as_array())
                .filter(|arr| !arr.is_empty())
        })
        .cloned()
        .unwrap_or_default();
    list.iter().map(map_playlist).collect()
}

/// `POST /weapi/v1/discovery/recommend/resource` — the 30 daily recommended
/// playlists. Empty body: the server fixes the count (no limit / offset).
pub async fn daily_recommend_resource(client: &ApiClient) -> Result<Vec<Playlist>, String> {
    let resp = client
        .post_weapi("/weapi/v1/discovery/recommend/resource", json!({}))
        .await?;
    ensure_ok(&resp, "discovery/recommend/resource")?;
    Ok(map_recommend_resource(&resp))
}

/// Entries of `/weapi/toplist` and `/weapi/toplist/detail`: container `list`,
/// falling back to `data.list` then `data`.
fn toplist_items(resp: &Value) -> Vec<Value> {
    resp.get("list")
        .or_else(|| resp.get("data").and_then(|d| d.get("list")))
        .or_else(|| resp.get("data"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

/// Preview tracks of a toplist entry. `first` / `second` may each be a single
/// track object or an array of tracks; `third` / `tracks` act as fallbacks. At
/// most three previews are kept, deduplicated by track id.
fn toplist_preview_tracks(item: &Value) -> Vec<Track> {
    let mut out: Vec<Track> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    for key in ["first", "second", "third", "tracks"] {
        let Some(value) = item.get(key) else {
            continue;
        };
        let candidates: Vec<&Value> = if let Some(arr) = value.as_array() {
            arr.iter().collect()
        } else if value.is_object() {
            vec![value]
        } else {
            Vec::new()
        };
        for raw in candidates {
            let track = map_track(raw, None, false);
            if track.id == 0 || !seen.insert(track.id) {
                continue;
            }
            out.push(track);
            if out.len() == 3 {
                return out;
            }
        }
    }
    out
}

/// Tolerant mapper for one toplist entry. Every numeric field is optional and
/// may arrive as a string (`playCount` is often scientific notation).
pub fn map_toplist_entry(raw: &Value) -> ToplistEntry {
    ToplistEntry {
        id: as_u64(raw.get("id").unwrap_or(&Value::Null)),
        name: as_str(raw.get("name").unwrap_or(&Value::Null)),
        cover_url: pic_url(raw),
        update_frequency: raw
            .get("updateFrequency")
            .map(as_str)
            .unwrap_or_default(),
        track_count: raw.get("trackCount").map(as_count_u64).unwrap_or(0),
        play_count: raw.get("playCount").map(as_count_u64).unwrap_or(0),
        preview_tracks: toplist_preview_tracks(raw),
    }
}

/// Map a `/weapi/toplist` body into entries.
pub fn map_toplists(resp: &Value) -> Vec<ToplistEntry> {
    toplist_items(resp).iter().map(map_toplist_entry).collect()
}

/// Map one raw toplist object into a [`ToplistDetail`]. `tracks` only carries
/// the server preview (`first` / `second`), never a full `trackIds` expansion.
pub fn map_toplist_detail(raw: &Value) -> ToplistDetail {
    let entry = map_toplist_entry(raw);
    ToplistDetail {
        id: entry.id,
        name: entry.name,
        cover_url: entry.cover_url,
        update_frequency: entry.update_frequency,
        description: raw.get("description").map(as_str).unwrap_or_default(),
        track_count: entry.track_count,
        play_count: entry.play_count,
        tracks: entry.preview_tracks,
    }
}

/// `POST /weapi/toplist` — the public toplist directory (anonymous read).
///
/// The plaintext `/api/toplist` channel is deliberately **not** implemented:
/// this repo never rewrites paths and adds no plaintext transport. Only if the
/// weapi variant is proven dead during live testing should that channel be
/// added as a fallback.
pub async fn toplists(client: &ApiClient) -> Result<Vec<ToplistEntry>, String> {
    let resp = client.post_weapi("/weapi/toplist", json!({})).await?;
    ensure_ok(&resp, "toplist")?;
    Ok(map_toplists(&resp))
}

/// `POST /weapi/toplist/detail` — metadata plus preview tracks of one toplist.
///
/// A toplist **is** a playlist: `id` is the playlist id, so the complete track
/// list is resolved by the existing `playlist_detail` /
/// `library_playlist_detail(id)` path. This function therefore never expands
/// `trackIds`; it returns the server-provided preview only.
pub async fn toplist_detail(client: &ApiClient, id: u64) -> Result<ToplistDetail, String> {
    if id == 0 {
        return Err("榜单 id 无效".to_string());
    }
    let resp = client
        .post_weapi("/weapi/toplist/detail", json!({}))
        .await?;
    ensure_ok(&resp, "toplist/detail")?;
    let items = toplist_items(&resp);
    let raw = items
        .iter()
        .find(|item| as_u64(item.get("id").unwrap_or(&Value::Null)) == id)
        .ok_or_else(|| {
            format!("榜单列表里没有 id={id} 的榜单（榜单 id 会随改版变化，请重新拉取榜单列表）")
        })?;
    let mut detail = map_toplist_detail(raw);
    detail.id = id;
    Ok(detail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, MutexGuard};

    /// Serializes every test that reads or writes the process-wide account
    /// membership tier (`set_account_membership` / `account_membership`).
    ///
    /// `cargo test` runs tests in parallel threads, and the tier is a global, so
    /// without this lock `maps_album_detail_fields_and_complete_tracks` and
    /// friends fail intermittently when a neighbouring test flips the tier.
    /// Writers hold the lock for their whole body **and** restore `Free` before
    /// releasing it, which makes it a read lock too: any test that takes it is
    /// guaranteed to observe the default `Free` tier.
    static TIER_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// Lock the tier without changing it. A poisoned mutex (some other test
    /// already panicked while holding it) is recovered instead of failing every
    /// later test.
    fn tier_test_lock() -> MutexGuard<'static, ()> {
        TIER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Holds [`TIER_TEST_LOCK`] for the lifetime of the guard and restores the
    /// default tier on drop, so `let _tier = tier_scope(...)` is correct as is.
    struct TierScope {
        _guard: MutexGuard<'static, ()>,
    }

    impl Drop for TierScope {
        fn drop(&mut self) {
            // Leave the process in the same state as a logged-out app; this runs
            // *before* `_guard` is released, so readers never see a stale tier.
            set_account_membership(0, 0);
        }
    }

    fn tier_scope(tier: MembershipTier) -> TierScope {
        let guard = tier_test_lock();
        match tier {
            MembershipTier::Free => set_account_membership(0, 0),
            MembershipTier::Vip => set_account_membership(11, 0),
            MembershipTier::Svip => set_account_membership(11, 1),
        }
        TierScope { _guard: guard }
    }

    fn track_with_playable(playable: &[&str]) -> Track {
        Track {
            id: 1,
            title: "t".into(),
            artist: String::new(),
            artist_id: 0,
            artists: Vec::new(),
            album: String::new(),
            album_id: 0,
            cover_url: String::new(),
            duration_ms: 0,
            quality_label: String::new(),
            playable_qualities: playable.iter().map(|s| s.to_string()).collect(),
            max_playable_quality: playable.first().map(|s| s.to_string()),
            liked: false,
            fee: 0,
        }
    }

    #[test]
    fn fallback_levels_descends_from_requested() {
        assert_eq!(
            fallback_levels("jymaster"),
            vec!["jymaster", "hires", "lossless", "exhigh", "standard"]
        );
        assert_eq!(fallback_levels("lossless"), vec!["lossless", "exhigh", "standard"]);
        assert_eq!(fallback_levels("exhigh"), vec!["exhigh", "standard"]);
        assert_eq!(fallback_levels("unknown"), vec!["standard"]);
    }

    #[test]
    fn maps_raw_song_to_internal_track() {
        let raw = json!({
            "id": 347230,
            "name": "La Vaguelette",
            "ar": [{"id": 1, "name": "HOYO-MiX"}, {"id": 2, "name": "Cécilia Cara"}],
            "al": {"id": 99, "name": "Fontaine OST", "picUrl": "http://p1.music.126.net/cover.jpg"},
            "dt": 222000,
            "fee": 1
        });
        let privilege = json!({"maxbr": 999000, "pl": 0});
        let track = map_track_with_tier(&raw, Some(&privilege), true, MembershipTier::Svip);
        assert_eq!(track.id, 347230);
        assert_eq!(track.title, "La Vaguelette");
        assert_eq!(track.artist, "HOYO-MiX / Cécilia Cara");
        assert_eq!(track.artist_id, 1);
        assert_eq!(track.artists.len(), 2);
        assert_eq!(
            track.artists[0],
            ArtistRef {
                id: 1,
                name: "HOYO-MiX".to_string()
            }
        );
        assert_eq!(
            track.artists[1],
            ArtistRef {
                id: 2,
                name: "Cécilia Cara".to_string()
            }
        );
        assert_eq!(track.album, "Fontaine OST");
        assert_eq!(track.album_id, 99);
        assert_eq!(track.cover_url, "https://p1.music.126.net/cover.jpg");
        assert_eq!(track.duration_ms, 222000);
        // 999_000 bps is lossless (FLAC), not Hi-Res; with Svip the track's own max applies.
        assert_eq!(track.quality_label, "无损 FLAC");
        assert_eq!(track.max_playable_quality.as_deref(), Some("lossless"));
        assert_eq!(
            track.playable_qualities,
            vec!["lossless", "exhigh", "standard"]
        );
        assert!(track.liked);
        assert_eq!(track.fee, 1);
    }

    #[test]
    fn quality_bitrate_thresholds_and_labels() {
        assert_eq!(quality_from_bitrate(4_000_000), "jymaster");
        assert_eq!(quality_from_bitrate(1_999_000), "hires");
        assert_eq!(quality_from_bitrate(1_500_000), "hires");
        assert_eq!(quality_from_bitrate(999_000), "lossless");
        assert_eq!(quality_from_bitrate(900_000), "lossless");
        assert_eq!(quality_from_bitrate(320_000), "exhigh");
        assert_eq!(quality_from_bitrate(300_000), "exhigh");
        assert_eq!(quality_from_bitrate(128_000), "standard");
        assert_eq!(quality_from_bitrate(0), "standard");

        assert_eq!(quality_label("jymaster"), "超清母带");
        assert_eq!(quality_label("hires"), "Hi-Res");
        assert_eq!(quality_label("lossless"), "无损 FLAC");
        assert_eq!(quality_label("exhigh"), "极高");
        assert_eq!(quality_label("standard"), "标准");
    }

    #[test]
    fn canonical_quality_levels_cover_aliases_and_chinese_labels() {
        for raw in ["jymaster", "sky", "jyeffect", "超清母带", " JYMaster "] {
            assert_eq!(canonical_quality_level(raw), Some("jymaster"), "{raw}");
        }
        for raw in ["hires", "hr", "hi-res", "Hi-Res", "高解析"] {
            assert_eq!(canonical_quality_level(raw), Some("hires"), "{raw}");
        }
        for raw in ["lossless", "sq", "无损", "无损 FLAC", "无损flac"] {
            assert_eq!(canonical_quality_level(raw), Some("lossless"), "{raw}");
        }
        for raw in ["exhigh", "h", "higher", "极高"] {
            assert_eq!(canonical_quality_level(raw), Some("exhigh"), "{raw}");
        }
        for raw in ["standard", "m", "l", "128k", "标准"] {
            assert_eq!(canonical_quality_level(raw), Some("standard"), "{raw}");
        }
        for raw in ["", "  ", "unknown", "320k", "flac-lossless"] {
            assert_eq!(canonical_quality_level(raw), None, "{raw}");
        }
    }

    #[test]
    fn maps_raw_playlist() {
        let raw = json!({
            "id": 1001,
            "name": "我喜欢的音乐",
            "coverImgUrl": "http://p2.music.126.net/pl.jpg",
            "trackCount": 42,
            "creator": {"nickname": "Furina"},
            "description": "hydro archive",
            "subscribed": false,
            "specialType": 5
        });
        let pl = map_playlist(&raw);
        assert_eq!(pl.id, 1001);
        assert_eq!(pl.name, "我喜欢的音乐");
        assert_eq!(pl.cover_url, "https://p2.music.126.net/pl.jpg");
        assert_eq!(pl.track_count, 42);
        assert_eq!(pl.creator, "Furina");
        assert!(!pl.subscribed);
        assert_eq!(pl.special_type, 5);

        let no_flag = map_playlist(&json!({"id": 1002, "name": "普通歌单"}));
        assert_eq!(no_flag.special_type, 0);

        // Old cached playlist payloads have no `special_type` key.
        let legacy: Playlist = serde_json::from_value(json!({
            "id": 1003,
            "name": "旧缓存歌单",
            "cover_url": "",
            "track_count": 0,
            "creator": "",
            "description": "",
            "subscribed": false
        }))
        .unwrap();
        assert_eq!(legacy.special_type, 0);
    }

    #[test]
    fn track_deserializes_from_frontend_summary_json() {
        // Frontend PlayerBar passes a minimal TrackSummary; serde defaults fill extras.
        let json = json!({
            "id": 1, "title": "t", "artist": "a", "album": "b",
            "duration_ms": 1000, "quality_label": "Hi-Res", "liked": false
        });
        let track: Track = serde_json::from_value(json).unwrap();
        assert_eq!(track.id, 1);
        assert!(track.cover_url.is_empty());
        assert!(track.artists.is_empty());
        assert_eq!(track.artist_id, 0);
    }

    #[test]
    fn maps_multi_artist_arrays_and_filters_blank_names() {
        let from_ar = json!({
            "id": 1,
            "name": "Ar Track",
            "ar": [
                {"id": 11, "name": "HOYO-MiX"},
                {"id": 12, "name": "   "},
                {"id": 13, "name": "Cécilia Cara"},
                {"id": 14, "name": ""}
            ]
        });
        let track = map_track(&from_ar, None, false);
        assert_eq!(
            track.artists,
            vec![
                ArtistRef { id: 11, name: "HOYO-MiX".to_string() },
                ArtistRef { id: 13, name: "Cécilia Cara".to_string() },
            ]
        );
        assert_eq!(track.artist_id, 11);
        assert_eq!(track.artist, "HOYO-MiX / Cécilia Cara");

        let from_artists_alias = json!({
            "id": 2,
            "name": "Artists Track",
            "artists": [
                {"id": 21, "name": "A"},
                {"id": 22, "name": " B "}
            ]
        });
        let track = map_track(&from_artists_alias, None, false);
        assert_eq!(
            track.artists,
            vec![
                ArtistRef { id: 21, name: "A".to_string() },
                ArtistRef { id: 22, name: "B".to_string() },
            ]
        );
        assert_eq!(track.artist_id, 21);
        assert_eq!(track.artist, "A / B");

        // Empty `ar` falls through to the `artists` field when both exist.
        let fallback_alias = json!({
            "id": 3,
            "name": "Fallback Alias",
            "ar": [],
            "artists": [{"id": 31, "name": "Alias Artist"}]
        });
        let track = map_track(&fallback_alias, None, false);
        assert_eq!(
            track.artists,
            vec![ArtistRef { id: 31, name: "Alias Artist".to_string() }]
        );
        assert_eq!(track.artist_id, 31);
    }

    #[test]
    fn maps_legacy_single_artist_fields_without_arrays() {
        let legacy = json!({
            "id": 4,
            "name": "Legacy Track",
            "artist": "Legacy Singer",
            "artist_id": 44
        });
        let track = map_track(&legacy, None, false);
        assert_eq!(
            track.artists,
            vec![ArtistRef { id: 44, name: "Legacy Singer".to_string() }]
        );
        assert_eq!(track.artist_id, 44);
        assert_eq!(track.artist, "Legacy Singer");

        // No artist id -> keep the joined legacy string but expose no fake artist link.
        let only_name = json!({
            "id": 5,
            "name": "Name Only",
            "artist": "Unknown Id"
        });
        let track = map_track(&only_name, None, false);
        assert!(track.artists.is_empty());
        assert_eq!(track.artist_id, 0);
        assert_eq!(track.artist, "Unknown Id");

        // An `ar` containing only blank names also falls back to legacy fields.
        let blank_ar = json!({
            "id": 6,
            "name": "Blank Ar",
            "ar": [{"id": 61, "name": " "}],
            "artist": "Legacy Fallback",
            "artist_id": 62
        });
        let track = map_track(&blank_ar, None, false);
        assert_eq!(
            track.artists,
            vec![ArtistRef { id: 62, name: "Legacy Fallback".to_string() }]
        );
        assert_eq!(track.artist_id, 62);
    }

    #[test]
    fn old_cached_track_without_artists_or_artist_id_still_deserializes() {
        let legacy_cached = json!({
            "id": 1,
            "title": "旧缓存",
            "artist": "HOYO-MiX / 早見沙織",
            "album": "旧专辑",
            "album_id": 9,
            "cover_url": "https://example.com/cover.jpg",
            "duration_ms": 200000,
            "quality_label": "Hi-Res",
            "liked": true,
            "fee": 0
        });
        let track: Track = serde_json::from_value(legacy_cached).unwrap();
        assert_eq!(track.artist, "HOYO-MiX / 早見沙織");
        assert_eq!(track.artist_id, 0);
        assert!(track.artists.is_empty());

        // New payloads serialize full artist references and round-trip cleanly.
        let raw = json!({
            "id": 7,
            "name": "Roundtrip",
            "ar": [{"id": 71, "name": "Singer One"}, {"id": 72, "name": "Singer Two"}]
        });
        let mapped = map_track(&raw, None, false);
        let encoded = serde_json::to_value(&mapped).unwrap();
        assert_eq!(encoded["artist_id"], json!(71));
        assert_eq!(encoded["artists"][0], json!({"id": 71, "name": "Singer One"}));
        assert_eq!(encoded["artists"][1], json!({"id": 72, "name": "Singer Two"}));
        let decoded: Track = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, mapped);
    }

    // ---------------- M2 mapping tests ----------------

    #[test]
    fn maps_heart_mode_intelligence_list() {
        let _tier = tier_scope(MembershipTier::Svip);
        let resp = json!({
            "code": 200,
            "data": [
                {
                    "id": 101, "name": "Heart A",
                    "ar": [{"id": 7, "name": "Furina"}],
                    "al": {"id": 3, "name": "Deep", "picUrl": "http://p1.music.126.net/a.jpg"},
                    "dt": 200000,
                    "privilege": {"maxbr": 999000, "pl": 0}
                },
                {
                    "songInfo": {
                        "id": 102, "name": "Heart B",
                        "ar": [{"id": 8, "name": "Neuvillette"}],
                        "al": {"id": 4, "name": "Tide"},
                        "dt": 180000
                    },
                    "privilege": {"maxbr": 1999000, "pl": 0}
                },
                { "name": "broken without id" }
            ]
        });
        let tracks = map_intelligence_response(&resp);
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].id, 101);
        assert_eq!(tracks[0].title, "Heart A");
        // maxbr 999_000 -> lossless; maxbr 1_999_000 -> hires (never 超清母带).
        assert_eq!(tracks[0].quality_label, "无损 FLAC");
        assert_eq!(tracks[1].id, 102);
        assert_eq!(tracks[1].artist, "Neuvillette");
        assert_eq!(tracks[1].quality_label, "Hi-Res");
    }

    #[test]
    fn heart_mode_request_body_uses_official_weapi_fields() {
        let body = intelligence_request_body(12345, 67890, None, 20);
        let obj = body.as_object().expect("body should be a JSON object");
        assert_eq!(obj.get("songId"), Some(&json!(12345)));
        assert_eq!(obj.get("type"), Some(&json!("fromPlayOne")));
        assert_eq!(obj.get("playlistId"), Some(&json!(67890)));
        assert_eq!(obj.get("startMusicId"), Some(&json!(12345)));
        assert_eq!(obj.get("count"), Some(&json!(20)));
        assert!(obj.get("id").is_none());
        assert!(obj.get("pid").is_none());
        assert!(obj.get("sid").is_none());
        assert_eq!(obj.len(), 5);

        let explicit_start = intelligence_request_body(12345, 67890, Some(54321), 7);
        assert_eq!(explicit_start["songId"], json!(12345));
        assert_eq!(explicit_start["type"], json!("fromPlayOne"));
        assert_eq!(explicit_start["playlistId"], json!(67890));
        assert_eq!(explicit_start["startMusicId"], json!(54321));
        assert_eq!(explicit_start["count"], json!(7));
    }

    #[test]
    fn maps_cloudsearch_songs_artists_albums_playlists() {
        let _tier = tier_scope(MembershipTier::Svip);
        let songs_resp = json!({
            "code": 200,
            "result": {
                "songCount": 120,
                "songs": [
                    {"id": 1, "name": "S1", "ar": [{"id": 2, "name": "A1"}], "al": {"id": 3, "name": "AL1", "picUrl": "http://p1.music.126.net/c.jpg"}, "dt": 1000}
                ],
                "privileges": [{"maxbr": 999000}]
            }
        });
        let songs = map_search_response(&songs_resp, "furina", "song");
        assert_eq!(songs.kind, "song");
        assert_eq!(songs.song_count, 120);
        assert_eq!(songs.songs.len(), 1);
        assert_eq!(songs.songs[0].quality_label, "无损 FLAC");
        assert!(!songs.songs[0].liked);

        let artists_resp = json!({
            "result": {
                "artistCount": 5,
                "artists": [
                    {"id": 9, "name": "HOYO-MiX", "img1v1Url": "http://p1.music.126.net/ar.jpg", "albumSize": 42, "alias": ["米哈游"], "followed": true}
                ]
            }
        });
        let artists = map_search_response(&artists_resp, "hoyo", "artist");
        assert_eq!(artists.artist_count, 5);
        assert_eq!(artists.artists[0].id, 9);
        assert_eq!(artists.artists[0].alias, "米哈游");
        assert_eq!(artists.artists[0].album_size, 42);
        assert!(artists.artists[0].followed);
        assert!(artists.artists[0].avatar_url.starts_with("https://"));

        let albums_resp = json!({
            "result": {
                "albumCount": 2,
                "albums": [
                    {"id": 77, "name": "Fontaine OST", "picUrl": "http://p1.music.126.net/al.jpg", "publishTime": 1700000000000i64, "size": 24, "company": "HOYO-MiX"}
                ]
            }
        });
        let albums = map_search_response(&albums_resp, "fontaine", "album");
        assert_eq!(albums.albums.len(), 1);
        assert_eq!(albums.albums[0].id, 77);
        assert_eq!(albums.albums[0].size, 24);
        assert_eq!(albums.albums[0].publish_time, 1700000000000);

        let pl_resp = json!({
            "result": {
                "playlistCount": 8,
                "playlists": [
                    {"id": 88, "name": "Night", "coverImgUrl": "http://p2.music.126.net/pl.jpg", "trackCount": 12, "creator": {"nickname": "Furina"}, "subscribed": true}
                ]
            }
        });
        let pls = map_search_response(&pl_resp, "night", "playlist");
        assert_eq!(pls.playlist_count, 8);
        assert_eq!(pls.playlists[0].id, 88);
        assert!(pls.playlists[0].subscribed);
        assert_eq!(pls.playlists[0].creator, "Furina");
    }

    #[test]
    fn maps_search_suggest_dedup_and_limit() {
        let resp = json!({
            "code": 200,
            "result": {
                "allMatch": [
                    {"keyword": "furina"},
                    {"keyword": "furina ost"},
                    {"keyword": "furina"}
                ],
                "artists": [{"name": "furina"}, {"name": "Furina Chen"}],
                "songs": [{"name": "furina theme"}, {"name": "另一个"}]
            }
        });
        let items = map_suggest_response(&resp);
        let keywords: Vec<&str> = items.iter().map(|i| i.keyword.as_str()).collect();
        assert_eq!(keywords, vec!["furina", "furina ost", "Furina Chen", "furina theme", "另一个"]);
        assert_eq!(items[0].kind, "keyword");
        assert_eq!(items[2].kind, "artist");
        assert_eq!(items[3].kind, "song");
        assert!(map_suggest_response(&json!({"result": {}})).is_empty());
    }

    #[test]
    fn maps_artist_detail_top_songs_songs_and_albums() {
        // Reads the global membership tier through `map_track`, so it must run
        // while no other test holds a non-Free tier.
        let _tier = tier_test_lock();
        let detail_resp = json!({
            "code": 200,
            "data": {
                "artist": {
                    "id": 12, "name": "Cécilia Cara",
                    "avatar": "http://p1.music.126.net/av.jpg",
                    "cover": "http://p1.music.126.net/cv.jpg",
                    "briefDesc": "French singer",
                    "alias": ["塞西莉亚"],
                    "albumSize": 9, "musicSize": 55, "mvSize": 3
                },
                "followed": true
            }
        });
        let detail = map_artist_detail(&detail_resp);
        assert_eq!(detail.id, 12);
        assert_eq!(detail.name, "Cécilia Cara");
        assert_eq!(detail.avatar_url, "https://p1.music.126.net/av.jpg");
        assert_eq!(detail.cover_url, "https://p1.music.126.net/cv.jpg");
        assert_eq!(detail.brief_desc, "French singer");
        assert_eq!(detail.alias, "塞西莉亚");
        assert_eq!(detail.music_size, 55);
        assert!(detail.followed);

        let legacy = json!({"artist": {"id": 13, "name": "Legacy", "picUrl": "http://x/a.jpg", "briefDesc": "old"}});
        let legacy_detail = map_artist_detail(&legacy);
        assert_eq!(legacy_detail.id, 13);
        assert_eq!(legacy_detail.cover_url, "https://x/a.jpg");
        assert!(!legacy_detail.followed);

        let top = json!({"code": 200, "songs": [{"id": 1, "name": "T", "ar": [], "al": {}}], "privileges": [{"maxbr": 500000}]});
        let songs = songs_with_privileges(&top, &top);
        assert_eq!(songs.len(), 1);
        // 500_000 bps is below the 900_000 lossless threshold -> exhigh ("极高").
        assert_eq!(songs[0].quality_label, "极高");
        assert_eq!(songs[0].max_playable_quality.as_deref(), Some("exhigh"));

        let page_resp = json!({
            "songs": [{"id": 5, "name": "S", "ar": [{"id": 1, "name": "A"}], "al": {"id": 2, "name": "B"}}],
            "privileges": [{"maxbr": 320000}],
            "total": 30, "more": true
        });
        let page = map_artist_songs_page(&page_resp);
        assert_eq!(page.total, 30);
        assert!(page.more);
        assert_eq!(page.songs[0].id, 5);

        let album_resp = json!({
            "hotAlbums": [
                {"id": 1, "name": "A1", "picUrl": "http://p/a.jpg", "publishTime": 1710000000000i64, "size": 10, "company": "X"}
            ],
            "more": true, "total": 25
        });
        let albums = map_album_page(&album_resp);
        assert_eq!(albums.albums.len(), 1);
        assert!(albums.more);
        assert_eq!(albums.total, 25);
        assert_eq!(albums.albums[0].publish_time, 1710000000000);
        let no_more = map_album_page(&json!({"hotAlbums": [], "more": false}));
        assert!(!no_more.more);
        assert!(no_more.albums.is_empty());
    }

    #[test]
    fn maps_album_detail_fields_and_complete_tracks() {
        let _tier = tier_scope(MembershipTier::Svip);
        let resp = json!({
            "code": 200,
            "album": {
                "id": 4001,
                "name": "Fontaine OST",
                "picUrl": "http://p1.music.126.net/album.jpg",
                "publishTime": 1700000000000i64,
                "description": "Original soundtrack",
                "company": "HOYO-MiX",
                "artists": [
                    {"id": 11, "name": "HOYO-MiX"},
                    {"id": 12, "name": "Cécilia Cara"}
                ]
            },
            "songs": [
                {
                    "id": 101,
                    "name": "La Vaguelette",
                    "ar": [{"id": 11, "name": "HOYO-MiX"}, {"id": 12, "name": "Cécilia Cara"}],
                    "al": {"id": 4001, "name": "Fontaine OST", "picUrl": "http://p1.music.126.net/album.jpg"},
                    "dt": 222000
                },
                {
                    "id": 102,
                    "name": "Missing Album Block",
                    "ar": [{"id": 11, "name": "HOYO-MiX"}],
                    "dt": 180000
                }
            ],
            "privileges": [{"maxbr": 999000}, {"maxbr": 320000}]
        });
        let detail = map_album_detail(&resp);
        assert_eq!(detail.id, 4001);
        assert_eq!(detail.name, "Fontaine OST");
        assert_eq!(detail.cover_url, "https://p1.music.126.net/album.jpg");
        assert_eq!(detail.publish_time, 1700000000000);
        assert_eq!(detail.description, "Original soundtrack");
        assert_eq!(detail.company, "HOYO-MiX");
        assert_eq!(
            detail.artists,
            vec![
                ArtistRef { id: 11, name: "HOYO-MiX".to_string() },
                ArtistRef { id: 12, name: "Cécilia Cara".to_string() },
            ]
        );
        assert_eq!(detail.tracks.len(), 2);
        let first = &detail.tracks[0];
        assert_eq!(first.album, "Fontaine OST");
        assert_eq!(first.album_id, 4001);
        assert_eq!(first.artists.len(), 2);
        assert_eq!(first.artists[1], ArtistRef { id: 12, name: "Cécilia Cara".to_string() });
        assert_eq!(first.artist, "HOYO-MiX / Cécilia Cara");
        assert_eq!(first.quality_label, "无损 FLAC");
        let second = &detail.tracks[1];
        assert_eq!(second.album, "Fontaine OST");
        assert_eq!(second.album_id, 4001);
        assert_eq!(second.cover_url, "https://p1.music.126.net/album.jpg");
        assert_eq!(second.artists, vec![ArtistRef { id: 11, name: "HOYO-MiX".to_string() }]);
        assert_eq!(second.quality_label, "极高");
    }

    #[test]
    fn album_detail_tolerates_missing_fields_and_legacy_artist() {
        let empty = map_album_detail(&json!({}));
        assert_eq!(empty, AlbumDetail::default());
        assert!(empty.tracks.is_empty());
        assert!(empty.artists.is_empty());

        let partial = map_album_detail(&json!({
            "album": {"id": 9, "name": "Partial", "artist": {"id": 7, "name": "Solo"}},
            "songs": [{"id": 1, "name": "Only Title"}]
        }));
        assert_eq!(partial.id, 9);
        assert_eq!(partial.artists, vec![ArtistRef { id: 7, name: "Solo".to_string() }]);
        assert_eq!(partial.cover_url, "");
        assert_eq!(partial.publish_time, 0);
        assert_eq!(partial.description, "");
        assert_eq!(partial.company, "");
        assert_eq!(partial.tracks.len(), 1);
        assert_eq!(partial.tracks[0].album, "Partial");
        assert_eq!(partial.tracks[0].album_id, 9);
        assert!(partial.tracks[0].artists.is_empty());

        // Legacy Track payload still exposes album_id fallbacks and survives serde defaults.
        let legacy_track = map_track(
            &json!({"id": 2, "name": "Legacy", "album": "Old Album", "albumId": 55}),
            None,
            false,
        );
        assert_eq!(legacy_track.album, "Old Album");
        assert_eq!(legacy_track.album_id, 55);

        let decoded: AlbumDetail = serde_json::from_value(json!({"id": 3, "name": "Min"}))
            .expect("missing optional album fields should deserialize");
        assert_eq!(decoded.id, 3);
        assert!(decoded.artists.is_empty());
        assert!(decoded.tracks.is_empty());
    }

    #[test]
    fn maps_artist_sublist_and_user_follows() {
        let sub = json!({
            "code": 200,
            "data": [
                {"id": 1, "name": "HOYO-MiX", "picUrl": "http://p/a.jpg", "albumSize": 10},
                {"id": 2, "name": "Furina", "img1v1Url": "http://p/f.jpg", "alias": ["芙宁娜"]}
            ]
        });
        let arr = sub.get("data").and_then(|v| v.as_array()).unwrap();
        let artists: Vec<ArtistSummary> = arr
            .iter()
            .map(|raw| {
                let mut a = map_artist_summary(raw);
                a.followed = true;
                a
            })
            .collect();
        assert_eq!(artists.len(), 2);
        assert_eq!(artists[0].name, "HOYO-MiX");
        assert!(artists[0].followed);
        assert!(artists[0].avatar_url.starts_with("https://"));
        assert_eq!(artists[1].alias, "芙宁娜");

        let follows = json!({
            "follow": [
                {"userId": 42, "nickname": "Neuvillette", "avatarUrl": "http://p/n.jpg", "signature": "Iudex"},
                {"user_id": 43, "nickname": "Clorinde", "signature": ""}
            ]
        });
        let users = map_user_follows(&follows);
        assert_eq!(users.len(), 2);
        assert_eq!(users[0].user_id, 42);
        assert_eq!(users[0].nickname, "Neuvillette");
        assert_eq!(users[0].avatar_url, "https://p/n.jpg");
        assert_eq!(users[0].signature, "Iudex");
        assert_eq!(users[1].user_id, 43);
        assert!(users[1].avatar_url.is_empty());
    }

    #[test]
    fn search_type_codes_match_netcategory() {
        assert_eq!(search_type_code("song"), 1);
        assert_eq!(search_type_code("album"), 10);
        assert_eq!(search_type_code("artist"), 100);
        assert_eq!(search_type_code("playlist"), 1000);
        assert_eq!(search_type_code("anything"), 1);
    }

    #[test]
    fn maps_cloud_recent_songs_and_user_play_record() {
        let _tier = tier_scope(MembershipTier::Svip);
        let mut liked = HashSet::new();
        liked.insert(101);

        let recent_resp = json!({
            "code": 200,
            "data": {
                "total": 2,
                "list": [
                    {
                        "resourceId": "102",
                        "playTime": 1735500000000u64,
                        "data": {
                            "id": 102,
                            "name": "Older Song",
                            "ar": [{"id": 2, "name": "Artist B"}],
                            "al": {"id": 20, "name": "Album B", "picUrl": "http://p/b.jpg"},
                            "dt": 210000
                        }
                    },
                    {
                        "resourceId": "101",
                        "playTime": 1735503600u64,
                        "data": {
                            "id": 101,
                            "name": "La Vaguelette",
                            "ar": [{"id": 1, "name": "HOYO-MiX"}],
                            "al": {"id": 10, "name": "Fontaine", "picUrl": "http://p/a.jpg"},
                            "dt": 222000,
                            "privilege": {"maxbr": 999000}
                        }
                    }
                ]
            }
        });
        let recent = map_recent_songs(&recent_resp, &liked);
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].track.id, 101);
        assert_eq!(recent[0].played_at_ms, 1735503600000);
        assert!(recent[0].track.liked);
        assert_eq!(recent[0].track.quality_label, "无损 FLAC");
        assert_eq!(recent[0].source, "cloud");
        assert_eq!(recent[1].track.id, 102);

        let rank_resp = json!({
            "code": 200,
            "weekData": [
                {
                    "playCount": 18,
                    "score": 100,
                    "song": {
                        "id": 101,
                        "name": "La Vaguelette",
                        "ar": [{"id": 1, "name": "HOYO-MiX"}],
                        "al": {"id": 10, "name": "Fontaine", "picUrl": "http://p/a.jpg"},
                        "dt": 222000
                    }
                }
            ]
        });
        let rank = map_user_play_record(&rank_resp, "week", &liked);
        assert_eq!(rank.period, "week");
        assert_eq!(rank.total, 1);
        assert_eq!(rank.items[0].rank, 1);
        assert_eq!(rank.items[0].play_count, 18);
        assert_eq!(rank.items[0].score, 100);
        assert!(rank.items[0].track.liked);
    }

    #[test]
    fn maps_simi_songs_and_deduplicates_with_artist_diversity() {
        let resp = json!({
            "code": 200,
            "songs": [
                {"id": 10, "name": "Already Played", "artists": [{"id": 1, "name": "A"}], "album": {"id": 1, "name": "Al", "picUrl": "http://p/1.jpg"}, "duration": 200000},
                {"id": 11, "name": "Fresh A1", "artists": [{"id": 1, "name": "HOYO-MiX"}], "album": {"id": 2, "name": "Al", "picUrl": "http://p/2.jpg"}, "duration": 210000},
                {"id": 12, "name": "Fresh A2", "artists": [{"id": 1, "name": "HOYO-MiX"}], "album": {"id": 2, "name": "Al", "picUrl": "http://p/2.jpg"}, "duration": 220000},
                {"id": 13, "name": "Fresh B1", "artists": [{"id": 2, "name": "Yu-Peng Chen"}], "album": {"id": 3, "name": "Al", "picUrl": "http://p/3.jpg"}, "duration": 230000},
                {"id": 11, "name": "Dup A1", "artists": [{"id": 1, "name": "HOYO-MiX"}], "album": {"id": 2, "name": "Al"}, "duration": 210000}
            ]
        });
        let raw = map_simi_songs(&resp);
        assert_eq!(raw.len(), 5);

        let mut excluded = HashSet::new();
        excluded.insert(10);
        let picked = select_continuous_recommendations(raw, &excluded, 2);
        // Should pick diverse artists first (11 and 13), skipping excluded 10 and duplicate 11
        assert_eq!(picked.iter().map(|t| t.id).collect::<Vec<_>>(), vec![11, 13]);
    }

    #[test]
    fn maps_netease_lyric_response_instrumental_and_romalrc() {
        let inst = json!({
            "code": 200,
            "nolyric": true,
            "lrc": { "lyric": "[00:00.00]纯音乐，请欣赏\n" }
        });
        let inst_bundle = map_netease_lyric_response(&inst);
        assert!(inst_bundle.explicit_instrumental);
        assert!(inst_bundle.data.instrumental);
        assert!(inst_bundle.data.lines.is_empty());

        let vocal = json!({
            "code": 200,
            "yrc": { "lyric": "[1000,2000](1000,800,0)星(1800,1200,0)海\n" },
            "ytlrc": { "lyric": "[00:01.00]星海\n" },
            "yromalrc": { "lyric": "[1000,2000](1000,800,0)hoshi (1800,1200,0)umi\n" }
        });
        let vocal_bundle = map_netease_lyric_response(&vocal);
        assert!(!vocal_bundle.explicit_instrumental);
        assert_eq!(vocal_bundle.data.source, "yrc");
        assert!(vocal_bundle.data.has_translation);
        assert!(vocal_bundle.data.has_phonetics);
        assert_eq!(vocal_bundle.data.lines[0].romaji.as_deref(), Some("hoshi umi"));
    }

    #[test]
    fn trad_to_simp_table_is_well_formed_and_simplifies_keywords() {
        let chars: Vec<char> = TRAD_TO_SIMP_PAIRS.chars().collect();
        assert_eq!(chars.len() % 2, 0);
        assert!(chars.len() >= 1800, "compact table should cover common glyphs");
        let mut seen = HashSet::new();
        for pair in chars.chunks_exact(2) {
            assert_ne!(pair[0], pair[1]);
            assert!(seen.insert(pair[0]), "duplicate traditional key: {:?}", pair[0]);
        }
        assert_eq!(simplify_traditional("愛戀夢時光"), "爱恋梦时光");
        assert_eq!(simplify_traditional("楓丹庭院的午後"), "枫丹庭院的午后");
        assert_eq!(simplify_traditional("風起時"), "风起时");
        assert_eq!(simplify_traditional("La Vaguelette（輕漣）"), "La Vaguelette（轻涟）");
        // Simplified / Latin text passes through unchanged.
        assert_eq!(simplify_traditional("风起时 hoshi 123"), "风起时 hoshi 123");
    }

    #[test]
    fn search_query_variants_add_simplified_fallback_only_when_different() {
        assert!(search_query_variants("   ").is_empty());
        assert_eq!(search_query_variants("爱恋"), vec!["爱恋"]);
        assert_eq!(search_query_variants(" 愛戀 "), vec!["愛戀", "爱恋"]);
        assert_eq!(search_query_variants("楓丹 1"), vec!["楓丹 1", "枫丹 1"]);
    }

    #[test]
    fn search_result_is_empty_checks_requested_kind_only() {
        let mut res = SearchResult {
            keyword: "愛戀".into(),
            kind: "song".into(),
            song_count: 1,
            ..Default::default()
        };
        assert!(search_result_is_empty(&res, "song"));
        res.songs.push(crate::api::models::Track {
            id: 1,
            title: "星夜独舞".into(),
            artist: String::new(),
            artist_id: 0,
            artists: Vec::new(),
            album: String::new(),
            album_id: 0,
            cover_url: String::new(),
            duration_ms: 0,
            quality_label: String::new(),
            playable_qualities: Vec::new(),
            max_playable_quality: None,
            liked: false,
            fee: 0,
        });
        assert!(!search_result_is_empty(&res, "song"));
        // Other kinds remain empty even though songs are present.
        assert!(search_result_is_empty(&res, "artist"));
        assert!(search_result_is_empty(&res, "album"));
        assert!(search_result_is_empty(&res, "playlist"));
        res.artists.push(Default::default());
        assert!(!search_result_is_empty(&res, "artist"));
        res.albums.push(Default::default());
        res.playlists.push(Default::default());
        assert!(!search_result_is_empty(&res, "album"));
        assert!(!search_result_is_empty(&res, "playlist"));
    }

    // ---------------- honest quality-tier tests ----------------

    #[test]
    fn membership_tier_from_vip_and_cap_levels() {
        assert_eq!(MembershipTier::from_vip(0, 0), MembershipTier::Free);
        assert_eq!(MembershipTier::from_vip(-1, 5), MembershipTier::Free);
        assert_eq!(MembershipTier::from_vip(11, 0), MembershipTier::Vip);
        assert_eq!(MembershipTier::from_vip(1, 0), MembershipTier::Vip);
        assert_eq!(MembershipTier::from_vip(11, 1), MembershipTier::Svip);
        assert_eq!(MembershipTier::from_vip(1, 3), MembershipTier::Svip);
        assert_eq!(MembershipTier::Free.cap_level(), "exhigh");
        assert_eq!(MembershipTier::Vip.cap_level(), "hires");
        assert_eq!(MembershipTier::Svip.cap_level(), "jymaster");
    }

    #[test]
    fn jymaster_track_is_clamped_by_membership_tier() {
        let raw = json!({"id": 1, "name": "Master", "fee": 0});
        let privilege = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "jymaster",
            "plLevel": "jymaster",
            "maxbr": 4_000_000,
            "playMaxbr": 4_000_000,
            "pl": 4_000_000,
            "fee": 0,
            "st": 0,
            "payed": 0
        });

        let free = map_track_with_tier(&raw, Some(&privilege), false, MembershipTier::Free);
        assert_eq!(free.max_playable_quality.as_deref(), Some("exhigh"));
        assert_eq!(free.playable_qualities, vec!["exhigh", "standard"]);
        assert_eq!(free.quality_label, "极高");

        let vip = map_track_with_tier(&raw, Some(&privilege), false, MembershipTier::Vip);
        assert_eq!(vip.max_playable_quality.as_deref(), Some("hires"));
        assert_eq!(
            vip.playable_qualities,
            vec!["hires", "lossless", "exhigh", "standard"]
        );
        assert_eq!(vip.quality_label, "Hi-Res");

        let svip = map_track_with_tier(&raw, Some(&privilege), false, MembershipTier::Svip);
        assert_eq!(svip.max_playable_quality.as_deref(), Some("jymaster"));
        assert_eq!(
            svip.playable_qualities,
            vec!["jymaster", "hires", "lossless", "exhigh", "standard"]
        );
        assert_eq!(svip.quality_label, "超清母带");
    }

    #[test]
    fn privilege_play_caps_override_membership_tier() {
        let raw = json!({"id": 2, "name": "Capped", "fee": 0});

        // playMaxBrLevel limits what the account may play on this track.
        let p_play = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "lossless",
            "plLevel": "jymaster"
        });
        let t = map_track_with_tier(&raw, Some(&p_play), false, MembershipTier::Svip);
        assert_eq!(t.max_playable_quality.as_deref(), Some("lossless"));
        assert_eq!(t.playable_qualities, vec!["lossless", "exhigh", "standard"]);
        assert_eq!(t.quality_label, "无损 FLAC");

        // plLevel further limits playback below playMaxBrLevel.
        let p_pl = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "jymaster",
            "plLevel": "exhigh"
        });
        let t = map_track_with_tier(&raw, Some(&p_pl), false, MembershipTier::Svip);
        assert_eq!(t.max_playable_quality.as_deref(), Some("exhigh"));
        assert_eq!(t.playable_qualities, vec!["exhigh", "standard"]);
        assert_eq!(t.quality_label, "极高");

        // The track's own max caps what an Svip account can get.
        let p_track = json!({
            "maxBrLevel": "lossless",
            "playMaxBrLevel": "jymaster",
            "plLevel": "jymaster"
        });
        let t = map_track_with_tier(&raw, Some(&p_track), false, MembershipTier::Svip);
        assert_eq!(t.max_playable_quality.as_deref(), Some("lossless"));

        // Bitrate-only privileges follow the same thresholds (1_999_000 is hires).
        let p_br = json!({"maxbr": 1_999_000, "playMaxbr": 1_999_000, "pl": 1_999_000});
        let t = map_track_with_tier(&raw, Some(&p_br), false, MembershipTier::Svip);
        assert_eq!(t.max_playable_quality.as_deref(), Some("hires"));
        assert_eq!(t.quality_label, "Hi-Res");
        assert_ne!(t.quality_label, "超清母带");
    }

    #[test]
    fn standard_only_and_exhigh_only_tracks_never_advertise_higher_tiers() {
        let raw = json!({"id": 3, "name": "Old", "fee": 0});
        let p_std = json!({
            "maxBrLevel": "standard",
            "maxbr": 128_000,
            "playMaxBrLevel": "standard",
            "plLevel": "standard"
        });
        let t = map_track_with_tier(&raw, Some(&p_std), false, MembershipTier::Svip);
        assert_eq!(t.playable_qualities, vec!["standard"]);
        assert_eq!(t.max_playable_quality.as_deref(), Some("standard"));
        assert_eq!(t.quality_label, "标准");

        let p_ex = json!({
            "maxBrLevel": "exhigh",
            "maxbr": 320_000,
            "playMaxBrLevel": "exhigh",
            "plLevel": "exhigh"
        });
        let t = map_track_with_tier(&raw, Some(&p_ex), false, MembershipTier::Svip);
        assert_eq!(t.playable_qualities, vec!["exhigh", "standard"]);
        assert_eq!(t.max_playable_quality.as_deref(), Some("exhigh"));
        assert_eq!(t.quality_label, "极高");
        assert!(!t
            .playable_qualities
            .iter()
            .any(|q| matches!(q.as_str(), "jymaster" | "hires" | "lossless")));
        assert!(!t.quality_label.contains("无损"));
        assert!(!t.quality_label.contains("Hi-Res"));
        assert!(!t.quality_label.contains("母带"));
    }

    #[test]
    fn missing_or_uninformative_privilege_is_conservative_standard() {
        let raw = json!({"id": 4, "name": "Unknown", "fee": 0});
        for tier in [MembershipTier::Free, MembershipTier::Vip, MembershipTier::Svip] {
            let t = map_track_with_tier(&raw, None, false, tier);
            assert_eq!(t.playable_qualities, vec!["standard"], "{tier:?}");
            assert_eq!(t.max_playable_quality.as_deref(), Some("standard"));
            assert_eq!(t.quality_label, "标准");
        }
        // Privilege with only fee/st and no quality information at all.
        let t = map_track_with_tier(
            &raw,
            Some(&json!({"fee": 0, "st": 0, "payed": 0})),
            false,
            MembershipTier::Svip,
        );
        assert_eq!(t.playable_qualities, vec!["standard"]);
        assert_eq!(t.max_playable_quality.as_deref(), Some("standard"));
        assert_eq!(t.quality_label, "标准");
    }

    #[test]
    fn highest_tier_labels_follow_canonical_levels() {
        let raw = json!({"id": 5, "name": "Labels", "fee": 0});
        let cases = [
            (json!({"maxBrLevel": "lossless"}), "lossless", "无损 FLAC"),
            (json!({"maxBrLevel": "hires"}), "hires", "Hi-Res"),
            (json!({"maxBrLevel": "jymaster"}), "jymaster", "超清母带"),
            (json!({"maxBrLevel": "sky"}), "jymaster", "超清母带"),
            (json!({"maxBrLevel": "sq"}), "lossless", "无损 FLAC"),
            (json!({"maxBrLevel": "hr"}), "hires", "Hi-Res"),
            (json!({"maxbr": 999_000}), "lossless", "无损 FLAC"),
            (json!({"maxbr": 1_999_000}), "hires", "Hi-Res"),
            (json!({"maxbr": 4_000_000}), "jymaster", "超清母带"),
        ];
        for (privilege, expected_level, expected_label) in cases {
            let t = map_track_with_tier(&raw, Some(&privilege), false, MembershipTier::Svip);
            assert_eq!(t.max_playable_quality.as_deref(), Some(expected_level), "{privilege}");
            assert_eq!(t.quality_label, expected_label, "{privilege}");
            assert_eq!(
                t.playable_qualities.first().map(String::as_str),
                Some(expected_level),
                "{privilege}"
            );
        }
        // Legacy mislabels: these must never be reported as 超清母带.
        let lossless = map_track_with_tier(&raw, Some(&json!({"maxbr": 999_000})), false, MembershipTier::Svip);
        assert_ne!(lossless.quality_label, "超清母带");
        let hires = map_track_with_tier(&raw, Some(&json!({"maxbr": 1_999_000})), false, MembershipTier::Svip);
        assert_eq!(hires.quality_label, "Hi-Res");
        assert_ne!(hires.quality_label, "超清母带");
    }

    #[test]
    fn privilege_flags_are_accepted_as_tier_evidence() {
        let raw = json!({"id": 6, "name": "Flags", "fee": 0});
        let t = map_track_with_tier(
            &raw,
            Some(&json!({"sq": 999000, "h": true, "m": 128000})),
            false,
            MembershipTier::Svip,
        );
        assert_eq!(t.max_playable_quality.as_deref(), Some("lossless"));
        assert_eq!(t.quality_label, "无损 FLAC");

        let t = map_track_with_tier(
            &raw,
            Some(&json!({"hr": 1_999_000, "h": 320000})),
            false,
            MembershipTier::Svip,
        );
        assert_eq!(t.max_playable_quality.as_deref(), Some("hires"));
        assert_eq!(t.quality_label, "Hi-Res");

        // m/l alone only prove standard.
        let t = map_track_with_tier(
            &raw,
            Some(&json!({"m": true, "l": 128000})),
            false,
            MembershipTier::Svip,
        );
        assert_eq!(t.max_playable_quality.as_deref(), Some("standard"));
        assert_eq!(t.quality_label, "标准");
        // Explicit false/0/absent flags prove nothing -> conservative standard.
        let t = map_track_with_tier(
            &raw,
            Some(&json!({"sq": false, "hr": 0, "h": null})),
            false,
            MembershipTier::Svip,
        );
        assert_eq!(t.playable_qualities, vec!["standard"]);
    }

    #[test]
    fn unplayable_tracks_only_expose_conservative_standard() {
        let raw = json!({"id": 7, "name": "Vip Only", "fee": 1});
        // st < 0 marks the track as unavailable.
        let p_st = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "jymaster",
            "plLevel": "jymaster",
            "st": -200
        });
        let t = map_track_with_tier(&raw, Some(&p_st), false, MembershipTier::Svip);
        assert_eq!(t.playable_qualities, vec!["standard"]);
        assert_eq!(t.max_playable_quality.as_deref(), Some("standard"));
        assert_eq!(t.quality_label, "标准");

        // Free account, VIP-only fee, pl == 0 and no playMaxBrLevel -> not playable.
        let p_free = json!({"maxBrLevel": "jymaster", "maxbr": 4_000_000, "fee": 1, "st": 0, "pl": 0});
        let t = map_track_with_tier(&raw, Some(&p_free), false, MembershipTier::Free);
        assert_eq!(t.playable_qualities, vec!["standard"]);
        assert_eq!(t.quality_label, "标准");

        // Same privilege for Vip: pl > 0 and playMaxBrLevel present -> real cap applies.
        let p_vip = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "jymaster",
            "pl": 999_000,
            "fee": 1
        });
        let t = map_track_with_tier(&raw, Some(&p_vip), false, MembershipTier::Vip);
        assert_eq!(t.max_playable_quality.as_deref(), Some("lossless"));
        assert_eq!(t.playable_qualities, vec!["lossless", "exhigh", "standard"]);
    }

    #[test]
    fn map_track_uses_global_account_membership() {
        let raw = json!({"id": 8, "name": "Global", "fee": 0});
        let p = json!({
            "maxBrLevel": "jymaster",
            "playMaxBrLevel": "jymaster",
            "plLevel": "jymaster"
        });
        {
            let _tier = tier_scope(MembershipTier::Free);
            assert_eq!(account_membership(), MembershipTier::Free);
            let t = map_track(&raw, Some(&p), false);
            assert_eq!(t.max_playable_quality.as_deref(), Some("exhigh"));
        }
        {
            let _tier = tier_scope(MembershipTier::Vip);
            assert_eq!(account_membership(), MembershipTier::Vip);
            let t = map_track(&raw, Some(&p), false);
            assert_eq!(t.max_playable_quality.as_deref(), Some("hires"));
        }
        {
            let _tier = tier_scope(MembershipTier::Svip);
            assert_eq!(account_membership(), MembershipTier::Svip);
            let t = map_track(&raw, Some(&p), false);
            assert_eq!(t.max_playable_quality.as_deref(), Some("jymaster"));
            assert_eq!(t.quality_label, "超清母带");
        }
    }

    #[test]
    fn resolve_request_level_clamps_preference_without_mutating_inputs() {
        let limited = track_with_playable(&["exhigh", "standard"]);
        let snapshot = limited.clone();
        assert_eq!(resolve_request_level("jymaster", &limited), "exhigh");
        assert_eq!(resolve_request_level("hires", &limited), "exhigh");
        assert_eq!(resolve_request_level("lossless", &limited), "exhigh");
        assert_eq!(resolve_request_level("exhigh", &limited), "exhigh");
        assert_eq!(resolve_request_level("standard", &limited), "standard");
        // Pure: the track and the preferred string are untouched.
        assert_eq!(limited, snapshot);
        let preferred = String::from("jymaster");
        let _ = resolve_request_level(&preferred, &limited);
        assert_eq!(preferred, "jymaster");

        let full = track_with_playable(&["jymaster", "hires", "lossless", "exhigh", "standard"]);
        assert_eq!(resolve_request_level("jymaster", &full), "jymaster");
        assert_eq!(resolve_request_level("超清母带", &full), "jymaster");
        assert_eq!(resolve_request_level("hires", &full), "hires");
        assert_eq!(resolve_request_level("lossless", &full), "lossless");
        assert_eq!(resolve_request_level("exhigh", &full), "exhigh");
        // Preference lower than the track max must win.
        assert_eq!(resolve_request_level("standard", &full), "standard");

        let lossless_max = track_with_playable(&["lossless", "exhigh", "standard"]);
        assert_eq!(resolve_request_level("jymaster", &lossless_max), "lossless");

        // Empty playable list (old cached data) -> canonical preferred, no guessing.
        let unknown = track_with_playable(&[]);
        assert_eq!(resolve_request_level("jymaster", &unknown), "jymaster");
        assert_eq!(resolve_request_level("sky", &unknown), "jymaster");
        assert_eq!(resolve_request_level("lossless", &unknown), "lossless");
        assert_eq!(resolve_request_level("garbage", &unknown), "standard");
        assert_eq!(resolve_request_level("", &unknown), "standard");
    }

    #[test]
    fn highest_playable_level_reads_real_track_cap() {
        assert_eq!(highest_playable_level(&track_with_playable(&["exhigh", "standard"])), Some("exhigh"));
        assert_eq!(
            highest_playable_level(&track_with_playable(&["jymaster", "hires", "lossless", "exhigh", "standard"])),
            Some("jymaster")
        );
        assert_eq!(highest_playable_level(&track_with_playable(&["standard"])), Some("standard"));
        assert_eq!(highest_playable_level(&track_with_playable(&[])), None);

        let raw = json!({"id": 9, "name": "Real", "fee": 0});
        let p = json!({"maxBrLevel": "lossless", "playMaxBrLevel": "hires", "plLevel": "exhigh"});
        let t = map_track_with_tier(&raw, Some(&p), false, MembershipTier::Svip);
        assert_eq!(highest_playable_level(&t), Some("exhigh"));
    }

    #[test]
    fn parse_url_item_reports_actual_server_level_and_encoding() {
        let item = json!({
            "id": 77,
            "url": "http://m7.music.126.net/a.mp3",
            "level": "standard",
            "br": 128000,
            "type": "mp3",
            "size": 4096,
            "md5": "abc"
        });
        let parsed = parse_url_item(&item, 5, "lossless", "lossless").unwrap();
        assert_eq!(parsed.id, 77);
        assert_eq!(parsed.url.as_deref(), Some("https://m7.music.126.net/a.mp3"));
        assert_eq!(parsed.level, "standard");
        assert_eq!(parsed.encode_type.as_deref(), Some("mp3"));
        assert_eq!(parsed.br, 128000);
        assert_eq!(parsed.size, 4096);
        assert_eq!(parsed.md5, "abc");
        assert_eq!(parsed.fallback_from, None);

        let flac = json!({
            "id": 77,
            "url": "https://x/a.flac",
            "level": "lossless",
            "br": 999000,
            "type": "FLAC"
        });
        let parsed = parse_url_item(&flac, 5, "lossless", "jymaster").unwrap();
        assert_eq!(parsed.level, "lossless");
        assert_eq!(parsed.encode_type.as_deref(), Some("flac"));
        assert_eq!(parsed.fallback_from.as_deref(), Some("jymaster"));

        // camelCase encodeType is accepted too.
        let camel = json!({
            "url": "https://x/a.flac",
            "level": "hires",
            "br": 1999000,
            "encodeType": "flac"
        });
        let parsed = parse_url_item(&camel, 5, "hires", "hires").unwrap();
        assert_eq!(parsed.level, "hires");
        assert_eq!(parsed.encode_type.as_deref(), Some("flac"));
        assert_eq!(parsed.id, 5);

        // Server downgraded below the request: report the server level, not `candidate`.
        let downgraded = json!({
            "url": "https://x/a.mp3",
            "level": "standard",
            "br": 128000,
            "type": "mp3"
        });
        let parsed = parse_url_item(&downgraded, 5, "hires", "hires").unwrap();
        assert_eq!(parsed.level, "standard");
        assert_eq!(parsed.encode_type.as_deref(), Some("mp3"));
    }

    #[test]
    fn parse_url_item_derives_level_from_br_and_handles_missing_url() {
        let no_level = json!({"url": "https://x/a.flac", "br": 1999000, "type": "flac"});
        let parsed = parse_url_item(&no_level, 9, "jymaster", "jymaster").unwrap();
        assert_eq!(parsed.level, "hires");
        assert_eq!(parsed.encode_type.as_deref(), Some("flac"));

        let lossless_br = json!({"url": "https://x/a.flac", "br": 999000, "type": "flac"});
        assert_eq!(
            parse_url_item(&lossless_br, 9, "hires", "hires").unwrap().level,
            "lossless"
        );
        let master_br = json!({"url": "https://x/a.flac", "br": 4000000, "type": "flac"});
        assert_eq!(
            parse_url_item(&master_br, 9, "jymaster", "jymaster").unwrap().level,
            "jymaster"
        );

        // Unrecognized level text + no br -> normalized candidate is the last resort.
        let unknown = json!({"url": "https://x/a.mp3", "level": "weird", "br": 0, "type": "mp3"});
        let parsed = parse_url_item(&unknown, 9, "exhigh", "jymaster").unwrap();
        assert_eq!(parsed.level, "exhigh");
        assert_eq!(parsed.encode_type.as_deref(), Some("mp3"));
        assert_eq!(parsed.fallback_from.as_deref(), Some("jymaster"));

        // No url -> None (caller keeps the placeholder structure with encode_type None).
        assert!(parse_url_item(
            &json!({"id": 1, "url": "", "level": "standard", "br": 128000, "type": "mp3"}),
            1,
            "standard",
            "standard"
        )
        .is_none());
        assert!(parse_url_item(
            &json!({"id": 1, "br": 128000, "type": "mp3"}),
            1,
            "standard",
            "standard"
        )
        .is_none());
        assert!(parse_url_item(&Value::Null, 1, "standard", "standard").is_none());
    }

    #[test]
    fn parse_song_detail_batch_keeps_requested_order_and_pairs_privileges() {
        let _scope = tier_scope(MembershipTier::Svip);
        // Response order differs from the requested chunk; privileges are
        // positional with the response songs and must follow their own song.
        let chunk = [103u64, 101, 102];
        let resp = json!({
            "code": 200,
            "songs": [
                {"id": 101, "name": "exhigh-only", "ar": [], "al": {}, "dt": 1000, "fee": 0},
                {"id": 102, "name": "lossless", "ar": [], "al": {}, "dt": 1000, "fee": 0},
                {"id": 103, "name": "master", "ar": [], "al": {}, "dt": 1000, "fee": 0}
            ],
            "privileges": [
                {"maxbr": 320000},
                {"maxbr": 999000},
                {"maxbr": 4000000}
            ]
        });
        let tracks = parse_song_detail_batch_with_tier(&chunk, &resp, MembershipTier::Svip)
            .expect("batch should parse");
        assert_eq!(
            tracks.iter().map(|t| t.id).collect::<Vec<_>>(),
            vec![103, 101, 102]
        );
        assert_eq!(tracks[0].quality_label, "超清母带");
        assert_eq!(tracks[1].quality_label, "极高");
        assert_eq!(tracks[2].quality_label, "无损 FLAC");

        // Missing ids in a response are skipped, never fabricated or reordered.
        let partial = json!({
            "code": 200,
            "songs": [{"id": 101, "name": "only-one", "ar": [], "al": {}}],
            "privileges": [{"maxbr": 320000}]
        });
        let tracks =
            parse_song_detail_batch_with_tier(&[999, 101], &partial, MembershipTier::Svip)
                .unwrap();
        assert_eq!(tracks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![101]);
    }

    #[test]
    fn extract_playlist_track_ids_keeps_all_1005_and_ignores_truncated_tracks() {
        let ordered: Vec<u64> = (0..1005u64).map(|i| 900_000 + ((i * 37) % 1005)).collect();
        let payload = json!({
            "id": 500,
            "name": "我喜欢的音乐",
            "trackCount": 1005,
            "updateTime": 12345,
            "trackIds": ordered
                .iter()
                .map(|id| json!({"id": id, "v": 1}))
                .collect::<Vec<_>>(),
            // Server-side truncated `tracks`: only the first 1000, old order.
            "tracks": ordered
                .iter()
                .take(1000)
                .map(|id| json!({"id": id}))
                .collect::<Vec<_>>()
        });
        let ids = extract_playlist_track_ids(&payload).unwrap();
        assert_eq!(ids.len(), 1005);
        assert_eq!(ids, ordered);
        let playlist = map_playlist(&payload);
        assert_eq!(playlist.track_count, 1005);
        assert_eq!(playlist.update_time, 12345);

        // No trackIds + a truncated tracks array must not be silently accepted.
        let truncated = json!({"trackCount": 1005, "tracks": [{"id": 1}]});
        assert!(extract_playlist_track_ids(&truncated).is_err());
    }

    #[tokio::test]
    async fn playlist_detail_fetches_1005_tracks_in_batches_and_preserves_track_ids_order() {
        let total = 1005u64;
        // A permutation of 1005 unique ids (gcd(37, 1005) == 1).
        let ordered: Vec<u64> = (0..total).map(|i| 900_000 + ((i * 37) % total)).collect();
        let batch_sizes: std::cell::RefCell<Vec<usize>> = std::cell::RefCell::new(Vec::new());
        let detail_resp = json!({
            "code": 200,
            "playlist": {
                "id": 500,
                "name": "我喜欢的音乐",
                "trackCount": 1005,
                "updateTime": 777,
                "specialType": 5,
                "creator": {"nickname": "Furina"},
                "trackIds": ordered.iter().map(|id| json!({"id": id})).collect::<Vec<_>>(),
                // Only 1000 truncated tracks are returned in the detail response.
                "tracks": ordered.iter().take(1000).map(|id| json!({"id": id, "name": "old"})).collect::<Vec<_>>()
            }
        });
        let detail = playlist_detail_with(500, |path, params| {
            let resp = if path == "/weapi/v6/playlist/detail" {
                assert_eq!(params.get("id").and_then(|v| v.as_u64()), Some(500));
                detail_resp.clone()
            } else {
                assert_eq!(path, "/weapi/v3/song/detail");
                let c = params
                    .get("c")
                    .and_then(|v| v.as_str())
                    .expect("song/detail must carry c");
                let wanted: Vec<Value> = serde_json::from_str(c).unwrap();
                let ids: Vec<u64> = wanted
                    .iter()
                    .map(|it| it.get("id").and_then(|v| v.as_u64()).unwrap())
                    .collect();
                batch_sizes.borrow_mut().push(ids.len());
                // Respond in reverse order; the parser must restore `trackIds`
                // order and keep privileges aligned with each song.
                let mut songs = Vec::new();
                let mut privileges = Vec::new();
                for id in ids.iter().rev() {
                    songs.push(json!({
                        "id": id,
                        "name": format!("song-{id}"),
                        "ar": [],
                        "al": {},
                        "dt": 1000,
                        "fee": 0
                    }));
                    privileges.push(json!({"maxbr": 999000}));
                }
                json!({"code": 200, "songs": songs, "privileges": privileges})
            };
            async move { Ok::<Value, String>(resp) }
        })
        .await
        .expect("playlist detail should assemble all 1005 tracks");

        assert_eq!(batch_sizes.into_inner(), vec![500, 500, 5]);
        assert_eq!(detail.tracks.len(), 1005);
        assert_eq!(
            detail.tracks.iter().map(|t| t.id).collect::<Vec<_>>(),
            ordered
        );
        assert_eq!(detail.playlist.track_count, 1005);
        assert_eq!(detail.playlist.update_time, 777);
        assert_eq!(detail.playlist.special_type, 5);
        assert!(!detail.from_cache);
    }

    #[tokio::test]
    async fn like_uses_web_song_like_string_params_and_strict_code_200() {
        let calls: std::cell::RefCell<Vec<(String, Value)>> =
            std::cell::RefCell::new(Vec::new());
        let result = like_track_with(3408803371, true, |path, params| {
            calls.borrow_mut().push((path.to_string(), params));
            async move { Ok::<Value, String>(json!({"code": 200, "data": true})) }
        })
        .await;
        assert_eq!(result.unwrap(), true);
        let calls = calls.into_inner();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "/weapi/song/like");
        assert_eq!(
            calls[0].1,
            json!({"trackId": "3408803371", "like": "true", "time": "3"})
        );

        let calls: std::cell::RefCell<Vec<(String, Value)>> =
            std::cell::RefCell::new(Vec::new());
        let result = like_track_with(42, false, |path, params| {
            calls.borrow_mut().push((path.to_string(), params));
            async move { Ok::<Value, String>(json!({"code": 200})) }
        })
        .await;
        assert_eq!(result.unwrap(), false);
        let calls = calls.into_inner();
        assert_eq!(calls[0].0, "/weapi/song/like");
        assert_eq!(
            calls[0].1,
            json!({"trackId": "42", "like": "false", "time": "3"})
        );
    }

    #[tokio::test]
    async fn like_rejects_non_200_missing_code_and_data_false_without_fake_success() {
        for bad in [
            json!({"code": 301}),
            json!({"code": 250}),
            json!({"code": -460, "message": "风控"}),
            json!({"code": 405}),
            json!({"code": 502}),
            json!({}),
            json!({"data": true}),
            json!({"code": "200"}),
            json!({"code": 200, "data": false}),
        ] {
            let calls = std::cell::RefCell::new(0usize);
            let result = like_track_with(7, true, |_path, _params| {
                *calls.borrow_mut() += 1;
                let resp = bad.clone();
                async move { Ok::<Value, String>(resp) }
            })
            .await;
            let err = result.expect_err(&format!("{bad} must be rejected"));
            assert_eq!(
                *calls.borrow(),
                1,
                "non-404 failures must not silently fall back: {bad}"
            );
            assert!(
                err.contains("code") || err.contains("data") || err.contains("红心同步失败"),
                "error should expose the real reason for {bad}: {err}"
            );
        }
    }

    #[tokio::test]
    async fn like_404_is_a_real_error_and_issues_no_second_request() {
        let calls: std::cell::RefCell<Vec<(String, Value)>> =
            std::cell::RefCell::new(Vec::new());
        let result = like_track_with(7, false, |path, params| {
            calls.borrow_mut().push((path.to_string(), params));
            async move { Ok::<Value, String>(json!({"code": 404, "message": "接口未找到！"})) }
        })
        .await;
        let err = result.expect_err("a missing red-heart endpoint must be reported");
        assert!(err.contains("404"), "{err}");
        assert!(err.contains("红心同步失败"), "{err}");
        let calls = calls.into_inner();
        assert_eq!(calls.len(), 1, "no degraded endpoint may be written to");
        assert_eq!(calls[0].0, "/weapi/song/like");
    }

    // -----------------------------------------------------------------------
    // P0 playlist writes / album collection / discovery mappers
    // -----------------------------------------------------------------------

    #[test]
    fn playlist_create_params_normalize_privacy_kind_and_name() {
        // privacy only knows 0 / 10 — never 1 / 2 / 255.
        assert_eq!(normalize_playlist_privacy(0), 0);
        assert_eq!(normalize_playlist_privacy(10), 10);
        for other in [1, 2, 9, 11, 255] {
            assert_eq!(normalize_playlist_privacy(other), 0, "{other}");
        }

        // type is closed to NORMAL / VIDEO / SHARED, default NORMAL.
        assert_eq!(normalize_playlist_kind("NORMAL"), "NORMAL");
        assert_eq!(normalize_playlist_kind(" video "), "VIDEO");
        assert_eq!(normalize_playlist_kind("Shared"), "SHARED");
        assert_eq!(normalize_playlist_kind(""), "NORMAL");
        assert_eq!(normalize_playlist_kind("playlist"), "NORMAL");

        // name: trimmed, blank rejected, longer than 40 chars truncated.
        assert_eq!(normalize_playlist_name("  我的歌单  ").unwrap(), "我的歌单");
        assert!(normalize_playlist_name("   ").is_err());
        let long = "字".repeat(55);
        let cut = normalize_playlist_name(&long).unwrap();
        assert_eq!(cut.chars().count(), PLAYLIST_NAME_MAX_CHARS);

        let params = playlist_create_params("夜跑", 10, "video");
        assert_eq!(params["name"], json!("夜跑"));
        assert_eq!(params["privacy"], json!("10"));
        assert_eq!(params["privacy"].as_str(), Some("10"), "privacy is a string");
        assert_eq!(params["type"], json!("VIDEO"));
        assert_eq!(playlist_create_params("x", 1, "")["privacy"], json!("0"));
    }

    #[test]
    fn playlist_remove_and_update_params_are_strings_and_validated() {
        // /weapi/playlist/remove: ids is a JSON-array string of plain integers.
        let remove = playlist_remove_params(&[123]);
        assert_eq!(remove["ids"], json!("[123]"));
        assert!(remove["ids"].is_string());
        let multi = playlist_remove_params(&[1, 2]);
        assert_eq!(multi["ids"], json!("[1,2]"));

        // Rename: id + normalized name.
        assert!(playlist_update_name_params(0, "x").is_err());
        assert!(playlist_update_name_params(5, "   ").is_err());
        let name_params = playlist_update_name_params(5, "  新名字  ").unwrap();
        assert_eq!(name_params["id"], json!(5));
        assert_eq!(name_params["name"], json!("新名字"));

        // Description: trimmed, truncated to 1000 chars, empty allowed to clear.
        assert!(playlist_update_desc_params(0, "desc").is_err());
        let desc_params = playlist_update_desc_params(5, "  简介  ").unwrap();
        assert_eq!(desc_params["id"], json!(5));
        assert_eq!(desc_params["desc"], json!("简介"));
        assert_eq!(
            playlist_update_desc_params(5, "   ").unwrap()["desc"],
            json!("")
        );
        let long = "字".repeat(1200);
        assert_eq!(
            normalize_playlist_desc(&long).chars().count(),
            PLAYLIST_DESC_MAX_CHARS
        );
    }

    #[test]
    fn created_playlist_id_has_three_level_fallback() {
        assert_eq!(extract_created_playlist_id(&json!({"id": 7})), Some(7));
        assert_eq!(extract_created_playlist_id(&json!({"playlistId": 8})), Some(8));
        assert_eq!(
            extract_created_playlist_id(&json!({"playlist": {"id": 9}})),
            Some(9)
        );
        assert_eq!(extract_created_playlist_id(&json!({"id": "10"})), Some(10));
        assert_eq!(
            extract_created_playlist_id(&json!({"data": {"playlist": {"id": 11}}})),
            Some(11)
        );
        assert_eq!(extract_created_playlist_id(&json!({"code": 200})), None);
        assert_eq!(extract_created_playlist_id(&json!({"id": 0})), None);
    }

    #[test]
    fn playlist_manipulate_params_use_pid_and_string_track_ids() {
        let params = playlist_manipulate_params(502173, &[347231, 347232], PlaylistTrackOp::Add);
        assert_eq!(params["op"], json!("add"));
        assert_eq!(params["pid"], json!(502173), "the field is pid, not id");
        assert!(params.get("id").is_none());
        assert_eq!(params["imme"], json!("true"));
        assert!(
            params["trackIds"].is_string(),
            "trackIds must be a string, not a JSON array"
        );
        assert_eq!(params["trackIds"], json!("[\"347231\",\"347232\"]"));

        assert_eq!(
            playlist_manipulate_params(1, &[9], PlaylistTrackOp::Del)["op"],
            json!("del")
        );
        assert_eq!(
            doubled_track_ids_json_string(&[347231, 347232]),
            "[\"347231\",\"347232\",\"347231\",\"347232\"]"
        );

        // op is a closed enum: unknown values never reach the server.
        assert_eq!(PlaylistTrackOp::from_wire("add").unwrap(), PlaylistTrackOp::Add);
        assert_eq!(PlaylistTrackOp::from_wire(" DEL ").unwrap(), PlaylistTrackOp::Del);
        assert!(PlaylistTrackOp::from_wire("update").is_err());
        assert!(PlaylistTrackOp::from_wire("").is_err());
        assert_eq!(PlaylistTrackOp::Add.as_str(), "add");
        assert_eq!(PlaylistTrackOp::Del.to_string(), "del");
    }

    #[tokio::test]
    async fn playlist_tracks_512_replays_once_with_doubled_ids() {
        let calls: std::cell::RefCell<Vec<(String, Value)>> =
            std::cell::RefCell::new(Vec::new());
        let result = playlist_tracks_with(
            9,
            &[347231, 347232],
            PlaylistTrackOp::Add,
            |path, params| {
                let is_first = {
                    let mut calls = calls.borrow_mut();
                    calls.push((path.to_string(), params.clone()));
                    calls.len() == 1
                };
                let resp = if is_first {
                    json!({"code": 512})
                } else {
                    json!({"code": 200})
                };
                async move { Ok::<Value, String>(resp) }
            },
        )
        .await;
        assert!(result.is_ok(), "{result:?}");
        let calls = calls.into_inner();
        assert_eq!(calls.len(), 2, "512 is replayed exactly once");
        assert_eq!(calls[0].0, "/weapi/playlist/manipulate/tracks");
        assert_eq!(calls[0].1["trackIds"], json!("[\"347231\",\"347232\"]"));
        assert_eq!(calls[0].1["pid"], json!(9));
        assert_eq!(
            calls[1].1["trackIds"],
            json!("[\"347231\",\"347232\",\"347231\",\"347232\"]"),
            "the replay doubles the ids"
        );
        assert_eq!(calls[1].1["op"], json!("add"));
    }

    #[tokio::test]
    async fn playlist_tracks_512_does_not_retry_a_third_time() {
        let calls = std::cell::RefCell::new(0usize);
        let result = playlist_tracks_with(9, &[1], PlaylistTrackOp::Add, |_path, _params| {
            *calls.borrow_mut() += 1;
            async move { Ok::<Value, String>(json!({"code": 512})) }
        })
        .await;
        assert!(result.is_err(), "a second 512 must fail, not loop");
        assert_eq!(*calls.borrow(), 2);
    }

    #[tokio::test]
    async fn playlist_tracks_treats_502_as_success_only_for_add() {
        let added = playlist_tracks_with(9, &[1], PlaylistTrackOp::Add, |_path, _params| async move {
            Ok::<Value, String>(json!({"code": 502, "message": "已存在"}))
        })
        .await;
        assert!(added.is_ok(), "502 on add = already present = success");

        let removed =
            playlist_tracks_with(9, &[1], PlaylistTrackOp::Del, |_path, _params| async move {
                Ok::<Value, String>(json!({"code": 502, "message": "参数错误"}))
            })
            .await;
        let err = removed.expect_err("502 on del is a real failure");
        assert!(err.contains("502"), "{err}");
    }

    #[tokio::test]
    async fn playlist_tracks_validates_inputs_and_accepts_idempotent_del() {
        let hits = std::cell::RefCell::new(0usize);
        let zero_pid = playlist_tracks_with(0, &[1], PlaylistTrackOp::Del, |_path, _params| {
            *hits.borrow_mut() += 1;
            async move { Ok::<Value, String>(json!({"code": 200})) }
        })
        .await;
        assert!(zero_pid.is_err());

        let empty = playlist_tracks_with(9, &[], PlaylistTrackOp::Del, |_path, _params| {
            *hits.borrow_mut() += 1;
            async move { Ok::<Value, String>(json!({"code": 200})) }
        })
        .await;
        assert!(empty.is_err());
        assert_eq!(
            *hits.borrow(),
            0,
            "rejected inputs must never reach the network"
        );

        let idempotent =
            playlist_tracks_with(9, &[123], PlaylistTrackOp::Del, |_path, _params| async move {
                Ok::<Value, String>(json!({"code": 200}))
            })
            .await;
        assert!(
            idempotent.is_ok(),
            "removing an absent id answers 200 and counts as success"
        );
    }

    #[test]
    fn subscribe_endpoints_fork_on_path_not_on_a_t_parameter() {
        assert_eq!(album_sub_path(true), "/weapi/album/sub");
        assert_eq!(album_sub_path(false), "/weapi/album/unsub");
        assert_eq!(album_sub_params(1234), json!({"id": 1234}));

        assert_eq!(playlist_subscribe_path(true), "/weapi/playlist/subscribe");
        assert_eq!(playlist_subscribe_path(false), "/weapi/playlist/unsubscribe");
        assert_eq!(playlist_subscribe_params(88), json!({"id": 88}));
    }

    #[test]
    fn album_sublist_maps_subs_and_tolerates_missing_fields() {
        let resp = json!({
            "code": 200,
            "subs": [
                {"id": 1, "name": "A", "picUrl": "http://p1.music.126.net/a.jpg", "size": 12},
                {"id": 2, "subTime": 1700000000000u64}
            ]
        });
        let albums = map_album_sublist(&resp);
        assert_eq!(albums.len(), 2);
        assert_eq!(albums[0].id, 1);
        assert_eq!(albums[0].name, "A");
        assert!(albums[0].cover_url.ends_with("a.jpg"));
        assert_eq!(albums[0].size, 12);
        assert_eq!(albums[1].id, 2);
        assert_eq!(albums[1].name, "");

        // Container fallback to `data` and a missing container both stay empty.
        assert_eq!(
            map_album_sublist(&json!({"data": [{"id": 3, "name": "C"}]}))
                .first()
                .map(|a| a.id),
            Some(3)
        );
        assert!(map_album_sublist(&json!({"code": 200})).is_empty());
    }

    #[test]
    fn recommend_resource_reads_data_then_recommend() {
        let from_data = map_recommend_resource(&json!({
            "code": 200,
            "data": [{"id": 1, "name": "晨间", "trackCount": 30}]
        }));
        assert_eq!(from_data.len(), 1);
        assert_eq!(from_data[0].id, 1);
        assert_eq!(from_data[0].name, "晨间");
        assert_eq!(from_data[0].track_count, 30);

        let from_recommend = map_recommend_resource(&json!({
            "code": 200,
            "recommend": [{"id": 2, "name": "夜间"}]
        }));
        assert_eq!(from_recommend.len(), 1);
        assert_eq!(from_recommend[0].id, 2);

        // An empty `data` still lets `recommend` through.
        let empty_data = map_recommend_resource(&json!({
            "data": [],
            "recommend": [{"id": 3, "name": "通勤"}]
        }));
        assert_eq!(empty_data.len(), 1);
        assert_eq!(empty_data[0].id, 3);

        assert!(map_recommend_resource(&json!({"code": 200, "data": []})).is_empty());
    }

    #[test]
    fn count_fields_tolerate_scientific_and_string_numbers() {
        assert_eq!(as_count_u64(&json!(1200)), 1200);
        assert_eq!(as_count_u64(&json!("1200")), 1200);
        assert_eq!(as_count_u64(&json!(" 1200 ")), 1200);
        assert_eq!(as_count_u64(&json!("1.2E7")), 12_000_000);
        assert_eq!(as_count_u64(&json!("1.2e7")), 12_000_000);
        assert_eq!(as_count_u64(&json!(1.5e3)), 1500);
        assert_eq!(as_count_u64(&json!(3.9)), 3);
        assert_eq!(as_count_u64(&json!(-5)), 0);
        assert_eq!(as_count_u64(&json!("-5")), 0);
        assert_eq!(as_count_u64(&json!(null)), 0);
        assert_eq!(as_count_u64(&json!("abc")), 0);
    }

    #[test]
    fn toplist_entry_mapper_tolerates_missing_and_string_fields() {
        let entry = map_toplist_entry(&json!({
            "id": "3778678",
            "name": "热歌榜",
            "coverImgUrl": "http://p1.music.126.net/top.jpg",
            "updateFrequency": "每周更新",
            "trackCount": "200",
            "playCount": "1.2E7"
        }));
        assert_eq!(entry.id, 3778678);
        assert_eq!(entry.name, "热歌榜");
        assert!(entry.cover_url.ends_with("top.jpg"));
        assert_eq!(entry.update_frequency, "每周更新");
        assert_eq!(entry.track_count, 200);
        assert_eq!(entry.play_count, 12_000_000);
        assert!(entry.preview_tracks.is_empty());

        // Every field missing: defaults, no panic.
        let bare = map_toplist_entry(&json!({}));
        assert_eq!(bare.id, 0);
        assert_eq!(bare.name, "");
        assert_eq!(bare.cover_url, "");
        assert_eq!(bare.update_frequency, "");
        assert_eq!(bare.track_count, 0);
        assert_eq!(bare.play_count, 0);
        assert!(bare.preview_tracks.is_empty());

        // picUrl wins over coverImgUrl.
        let both = map_toplist_entry(&json!({
            "picUrl": "http://p1.music.126.net/pic.jpg",
            "coverImgUrl": "http://p1.music.126.net/cover.jpg"
        }));
        assert!(both.cover_url.ends_with("pic.jpg"));
    }

    #[test]
    fn toplists_read_list_then_data_container() {
        let from_list = map_toplists(&json!({
            "code": 200,
            "list": [{"id": 1, "name": "飙升榜"}, {"id": 2, "name": "新歌榜"}]
        }));
        assert_eq!(
            from_list.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![1, 2]
        );

        let from_data_list = map_toplists(&json!({
            "data": {"list": [{"id": 3, "name": "原创榜"}]}
        }));
        assert_eq!(from_data_list.len(), 1);
        assert_eq!(from_data_list[0].name, "原创榜");

        // Top-level `data` array is the last resort.
        assert_eq!(map_toplists(&json!({"data": [{"id": 4}]}))[0].id, 4);
        assert!(map_toplists(&json!({"code": 200})).is_empty());
    }

    #[test]
    fn toplist_detail_collects_preview_tracks_from_first_and_second() {
        let detail = map_toplist_detail(&json!({
            "id": 19723756,
            "name": "飙升榜",
            "coverImgUrl": "http://p1.music.126.net/soar.jpg",
            "updateFrequency": "每天更新",
            "description": "每天更新 100 首",
            "trackCount": 100,
            "playCount": "999999",
            "first": {"id": 101, "name": "曲一", "ar": [{"name": "歌手A"}]},
            "second": [{"id": 102, "name": "曲二", "ar": [{"name": "歌手B"}]}]
        }));
        assert_eq!(detail.id, 19723756);
        assert_eq!(detail.name, "飙升榜");
        assert!(detail.cover_url.ends_with("soar.jpg"));
        assert_eq!(detail.update_frequency, "每天更新");
        assert_eq!(detail.description, "每天更新 100 首");
        assert_eq!(detail.track_count, 100);
        assert_eq!(detail.play_count, 999_999);
        assert_eq!(
            detail.tracks.iter().map(|t| t.id).collect::<Vec<_>>(),
            vec![101, 102]
        );

        // No preview at all: still a valid detail payload.
        let bare = map_toplist_detail(&json!({"id": 5, "name": "空榜"}));
        assert_eq!(bare.id, 5);
        assert!(bare.tracks.is_empty());
    }
}
