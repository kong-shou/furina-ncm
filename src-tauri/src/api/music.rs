//! NetEase Cloud Music endpoints used in M1, mapped to internal domain models.
//!
//! All multi-track fetches run strictly sequentially in small batches through the
//! client's rate gate — never concurrently.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::api::client::ApiClient;
use crate::api::models::{
    level_display, AlbumDetail, AlbumPage, AlbumSummary, ArtistDetail, ArtistRef, ArtistSongsPage,
    ArtistSummary, FollowedUser, PlayHistoryEntry, PlayRecordRankItem, PlayRecordRankPage,
    Playlist, PlaylistDetail, SearchResult, SuggestItem, Track, TrackUrl, QUALITY_LEVELS,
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

fn quality_from_privilege(priv_obj: Option<&Value>) -> String {
    let Some(p) = priv_obj else {
        return "极高".to_string();
    };
    let max_br = as_u64(p.get("maxbr").unwrap_or(&Value::Null));
    let pl = as_u64(p.get("pl").unwrap_or(&Value::Null));
    if pl > 0 && max_br == 0 {
        return "超清母带".to_string();
    }
    if max_br >= 1_999_000 {
        "超清母带".to_string()
    } else if max_br >= 999_000 {
        "Hi-Res".to_string()
    } else if max_br >= 500_000 {
        "无损 FLAC".to_string()
    } else if max_br >= 320_000 {
        "极高".to_string()
    } else {
        "标准".to_string()
    }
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

pub fn map_track(song: &Value, privilege: Option<&Value>, liked: bool) -> Track {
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
    let fee = song.get("fee").map(as_i64).unwrap_or(0).max(0) as u32;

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
        quality_label: quality_from_privilege(privilege),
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

/// `/song/detail` — large playlists are fetched in sequential batches of 200 ids.
pub async fn song_detail(client: &ApiClient, ids: &[u64]) -> Result<Vec<Track>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut all: Vec<Track> = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(200) {
        let c = serde_json::to_string(
            &chunk
                .iter()
                .map(|id| json!({"id": id}))
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let resp = client
            .post_weapi("/weapi/v3/song/detail", json!({ "c": c }))
            .await?;
        ensure_ok(&resp, "song/detail")?;
        let songs = resp
            .get("songs")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let privileges = resp
            .get("privileges")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        // Preserve requested order.
        let mut mapped: Vec<Track> = songs
            .iter()
            .enumerate()
            .map(|(i, s)| map_track(s, privileges.get(i), false))
            .collect();
        mapped.sort_by_key(|t| chunk.iter().position(|id| *id == t.id).unwrap_or(usize::MAX));
        all.extend(mapped);
    }
    Ok(all)
}

/// `/playlist/detail` + batched `/song/detail` by `trackIds`.
pub async fn playlist_detail(client: &ApiClient, id: u64) -> Result<PlaylistDetail, String> {
    let resp = client
        .post_weapi(
            "/weapi/v6/playlist/detail",
            json!({ "id": id, "n": 100000, "s": 8 }),
        )
        .await?;
    ensure_ok(&resp, "playlist/detail")?;
    let p = resp
        .get("playlist")
        .ok_or_else(|| "playlist/detail response missing playlist".to_string())?;
    let playlist = map_playlist(p);

    let mut ids: Vec<u64> = p
        .get("trackIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| as_u64(item.get("id").unwrap_or(item)))
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        ids = p
            .get("tracks")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|t| as_u64(t.get("id").unwrap_or(&Value::Null)))
                    .filter(|id| *id > 0)
                    .collect()
            })
            .unwrap_or_default();
    }
    let tracks = song_detail(client, &ids).await?;
    Ok(PlaylistDetail { playlist, tracks })
}

/// `/like` — like / unlike a track.
pub async fn like_track(client: &ApiClient, track_id: u64, like: bool) -> Result<bool, String> {
    let resp = client
        .post_weapi(
            "/weapi/radio/like",
            json!({
                "alg": "itembased",
                "trackId": track_id,
                "like": like,
                "time": 3,
            }),
        )
        .await?;
    ensure_ok(&resp, "like")?;
    Ok(like)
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

/// `/song/url/v1` — request the preferred quality, automatically falling back
/// (jymaster → hires → lossless → exhigh → standard) until a non-empty URL is returned.
pub async fn song_url_v1(client: &ApiClient, id: u64, level: &str) -> Result<TrackUrl, String> {
    let requested = level.trim().to_ascii_lowercase();
    let levels = fallback_levels(&requested);
    let mut last_error: Option<String> = None;

    for candidate in &levels {
        let encode_type = if matches!(*candidate, "lossless" | "hires" | "jymaster") {
            "flac"
        } else {
            "mp3"
        };
        let resp = client
            .post_weapi(
                "/weapi/song/enhance/player/url/v1",
                json!({
                    "ids": format!("[{id}]"),
                    "level": candidate,
                    "encodeType": encode_type,
                }),
            )
            .await?;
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
        let url = item
            .get("url")
            .and_then(|u| u.as_str())
            .filter(|u| !u.is_empty())
            .map(|u| u.to_string());
        if let Some(url) = url {
            let actual = item
                .get("level")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| (*candidate).to_string());
            return Ok(TrackUrl {
                id: if as_u64(item.get("id").unwrap_or(&Value::Null)) > 0 {
                    as_u64(item.get("id").unwrap_or(&Value::Null))
                } else {
                    id
                },
                url: Some(https_url(&url)),
                level: actual,
                br: as_u64(item.get("br").unwrap_or(&Value::Null)) as u32,
                size: as_u64(item.get("size").unwrap_or(&Value::Null)),
                md5: as_str(item.get("md5").unwrap_or(&Value::Null)),
                fallback_from: if *candidate != requested {
                    Some(requested.clone())
                } else {
                    None
                },
            });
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
        if let Some(url) = item
            .get("url")
            .and_then(|u| u.as_str())
            .filter(|u| !u.is_empty())
        {
            return Ok(TrackUrl {
                id: if as_u64(item.get("id").unwrap_or(&Value::Null)) > 0 {
                    as_u64(item.get("id").unwrap_or(&Value::Null))
                } else {
                    id
                },
                url: Some(https_url(url)),
                level: level_name.to_string(),
                br: as_u64(item.get("br").unwrap_or(&Value::Null)) as u32,
                size: as_u64(item.get("size").unwrap_or(&Value::Null)),
                md5: as_str(item.get("md5").unwrap_or(&Value::Null)),
                fallback_from: if level_name != requested {
                    Some(requested.clone())
                } else {
                    None
                },
            });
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
    })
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

#[cfg(test)]
mod tests {
    use super::*;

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
        let track = map_track(&raw, Some(&privilege), true);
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
        assert_eq!(track.quality_label, "Hi-Res");
        assert!(track.liked);
        assert_eq!(track.fee, 1);
    }

    #[test]
    fn quality_label_thresholds() {
        assert_eq!(quality_from_privilege(Some(&json!({"maxbr": 320000}))), "极高");
        assert_eq!(quality_from_privilege(Some(&json!({"maxbr": 999000}))), "Hi-Res");
        assert_eq!(quality_from_privilege(Some(&json!({"maxbr": 1999000}))), "超清母带");
        assert_eq!(quality_from_privilege(Some(&json!({"maxbr": 128000}))), "标准");
        assert_eq!(quality_from_privilege(None), "极高");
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
        assert_eq!(tracks[0].quality_label, "Hi-Res");
        assert_eq!(tracks[1].id, 102);
        assert_eq!(tracks[1].artist, "Neuvillette");
        assert_eq!(tracks[1].quality_label, "超清母带");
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
        assert_eq!(songs.songs[0].quality_label, "Hi-Res");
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
        assert_eq!(songs[0].quality_label, "无损 FLAC");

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
        assert_eq!(first.quality_label, "Hi-Res");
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
        assert_eq!(recent[0].track.quality_label, "Hi-Res");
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
}
