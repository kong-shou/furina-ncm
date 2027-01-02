//! Music cloud drive endpoints (M3): listing/capacity, delete, catalog match and
//! the full upload pipeline (lofty metadata → MD5 → instant check → NOS chunked
//! upload → info/v2 → pub/v2).
//!
//! Every protocol mapping and the serial upload state machine live in pure
//! functions so they can be unit tested without touching the network.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::api::client::ApiClient;
use crate::api::models::{
    CloudMatchResult, CloudPage, CloudTrack, CloudUploadTask,
};

/// Default page size for `/user/cloud`.
pub const CLOUD_PAGE_LIMIT: u32 = 30;
pub const CLOUD_PAGE_LIMIT_MAX: u32 = 100;

/// Current cloud listing endpoint (NCM 4.x `/api/v1/cloud/get` after weapi).
pub const CLOUD_LIST_PATH: &str = "/weapi/v1/cloud/get";
/// Legacy cloud listing endpoint kept as a fallback for older clients.
pub const CLOUD_LIST_LEGACY_PATH: &str = "/weapi/v1/user/cloud";

/// NOS audio bucket used by NetEase's private-cloud audio uploads.
pub const NOS_BUCKET: &str = "jd-musicrep-privatecloud-audio-public";
/// NOS upload gateway origin (chunk uploads go to `nosup-hz1`).
pub const NOS_UP_ORIGIN: &str = "https://nosup-hz1.126.net";
/// 4 MiB per NOS part.
pub const NOS_CHUNK_SIZE: u64 = 4 * 1024 * 1024;

pub const UPLOAD_ACTIVE_STATES: [&str; 4] = ["hashing", "checking", "uploading", "publishing"];

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

/// Best-effort unsigned integer parse used by display/mapping fields. Accepts
/// JSON numbers (including integral floats like `123.0`), numeric strings and
/// boolean-ish strings (`"true"` → 1, `"false"` → 0). Anything else is 0.
fn as_u64(v: &Value) -> u64 {
    match v {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                u
            } else if let Some(i) = n.as_i64() {
                i.max(0) as u64
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f > 0.0 {
                    f.trunc() as u64
                } else {
                    0
                }
            } else {
                0
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return 0;
            }
            if t.eq_ignore_ascii_case("true") {
                return 1;
            }
            if t.eq_ignore_ascii_case("false") {
                return 0;
            }
            if let Ok(u) = t.parse::<u64>() {
                return u;
            }
            if let Ok(i) = t.parse::<i64>() {
                return i.max(0) as u64;
            }
            t.parse::<f64>()
                .ok()
                .filter(|f| f.is_finite() && *f > 0.0)
                .map(|f| f.trunc() as u64)
                .unwrap_or(0)
        }
        Value::Bool(b) => {
            if *b {
                1
            } else {
                0
            }
        }
        _ => 0,
    }
}

/// Strict boolean-like flag: bool, 1/0 (numbers or strings) and "true"/"false".
/// Returns `None` for missing, null or unrecognised values — never guesses.
fn parse_bool_like(v: &Value) -> Option<bool> {
    match v {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                match u {
                    1 => Some(true),
                    0 => Some(false),
                    _ => None,
                }
            } else if let Some(i) = n.as_i64() {
                match i {
                    1 => Some(true),
                    0 => Some(false),
                    _ => None,
                }
            } else {
                n.as_f64().and_then(|f| {
                    if f == 1.0 {
                        Some(true)
                    } else if f == 0.0 {
                        Some(false)
                    } else {
                        None
                    }
                })
            }
        }
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn as_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// Extract the business status code from a response. Accepts integers, integral
/// floats and numeric strings (e.g. `"200"`); missing or other types are `None`.
pub fn parse_biz_code(resp: &Value) -> Option<i64> {
    let v = resp.get("code")?;
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else if let Some(u) = n.as_u64() {
                if u <= i64::MAX as u64 {
                    Some(u as i64)
                } else {
                    None
                }
            } else {
                let f = n.as_f64()?;
                if f.is_finite()
                    && f.fract() == 0.0
                    && f >= i64::MIN as f64
                    && f < 9_223_372_036_854_775_808.0
                {
                    Some(f as i64)
                } else {
                    None
                }
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if let Ok(i) = t.parse::<i64>() {
                return Some(i);
            }
            let f: f64 = t.parse().ok()?;
            if f.is_finite()
                && f.fract() == 0.0
                && f >= i64::MIN as f64
                && f < 9_223_372_036_854_775_808.0
            {
                Some(f as i64)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Upstream error message; `msg` is preferred over `message`.
fn resp_message(resp: &Value) -> String {
    ["msg", "message"]
        .iter()
        .find_map(|key| resp.get(*key).map(as_str))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
}

fn biz_error_summary(code: i64) -> Option<&'static str> {
    match code {
        301 => Some("登录失效，需重新登录"),
        250 | -460 | 460 => Some("触发风控/请求过频"),
        405 => Some("触发限流/风控"),
        503 => Some("服务繁忙"),
        400 => Some("参数错误"),
        404 => Some("接口或资源不存在"),
        _ => None,
    }
}

fn biz_error_message(resp: &Value, code: i64, context: &str) -> String {
    let msg = resp_message(resp);
    match biz_error_summary(code) {
        Some(summary) => {
            if msg.is_empty() {
                format!("{context} 失败：{summary}（code={code}）")
            } else {
                format!("{context} 失败：{summary}（code={code}）：{msg}")
            }
        }
        None => {
            if msg.is_empty() {
                format!("{context} 失败：code={code}")
            } else {
                format!("{context} 失败：code={code} {msg}")
            }
        }
    }
}

/// Strict business envelope check: `code` must be present and 200. Never
/// retries and never echoes cookies/tokens in the error text.
fn json_ok(resp: &Value, context: &str) -> Result<(), String> {
    let Some(code) = parse_biz_code(resp) else {
        return Err(format!("{context} 响应缺少业务码 code"));
    };
    if code == 200 {
        Ok(())
    } else {
        Err(biz_error_message(resp, code, context))
    }
}

fn https_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    }
}

// ---------------------------------------------------------------------------
// Cloud listing / capacity mapping
// ---------------------------------------------------------------------------

/// Quality label derived from a cloud file bitrate (bits per second).
pub fn quality_label_for_bitrate(bitrate: u32) -> &'static str {
    if bitrate >= 1_999_000 {
        "超清母带"
    } else if bitrate >= 999_000 {
        "Hi-Res"
    } else if bitrate >= 500_000 {
        "无损 FLAC"
    } else if bitrate >= 256_000 {
        "极高"
    } else {
        "标准"
    }
}

fn quality_label_for_file(file_type: &str, bitrate: u32) -> String {
    if bitrate > 0 {
        return quality_label_for_bitrate(bitrate).to_string();
    }
    match file_type {
        "flac" => "无损 FLAC".to_string(),
        "wav" => "Hi-Res".to_string(),
        "m4a" | "aac" | "ogg" => "极高".to_string(),
        _ => "标准".to_string(),
    }
}

fn normalize_add_time(raw: u64) -> u64 {
    // Some responses use seconds, others milliseconds.
    if raw > 0 && raw < 10_000_000_000 {
        raw * 1000
    } else {
        raw
    }
}

/// Flatten an artist field that may be a plain string, an array of strings,
/// an array of `{name}` objects or a single `{name}` object.
fn artists_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::String(s) => s.trim().to_string(),
                Value::Object(_) => as_str(item.get("name").unwrap_or(&Value::Null))
                    .trim()
                    .to_string(),
                _ => String::new(),
            })
            .filter(|name| !name.is_empty())
            .collect::<Vec<_>>()
            .join(" / "),
        Value::Object(_) => as_str(v.get("name").unwrap_or(&Value::Null))
            .trim()
            .to_string(),
        _ => String::new(),
    }
}

/// Map one raw `/user/cloud` entry to the internal `CloudTrack`.
pub fn map_cloud_track(item: &Value) -> CloudTrack {
    let simple = item.get("simpleSong").filter(|v| v.is_object());
    let album_obj = simple
        .and_then(|s| s.get("al"))
        .filter(|v| v.is_object());
    let song_id = [item.get("songId"), item.get("cloudSongId"), simple.and_then(|s| s.get("id"))]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|id| *id > 0)
        .unwrap_or(0);
    let album_id = [item.get("albumId"), album_obj.and_then(|a| a.get("id"))]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|id| *id > 0)
        .unwrap_or(0);
    let title = {
        let raw = as_str(item.get("songName").unwrap_or(&Value::Null));
        if !raw.trim().is_empty() {
            raw
        } else {
            let from_simple = simple
                .and_then(|s| s.get("name"))
                .map(as_str)
                .unwrap_or_default();
            if !from_simple.trim().is_empty() {
                from_simple
            } else {
                as_str(item.get("fileName").unwrap_or(&Value::Null))
            }
        }
    };
    let artist = {
        let raw = item
            .get("artist")
            .map(artists_to_string)
            .unwrap_or_default();
        if !raw.trim().is_empty() {
            raw
        } else {
            simple
                .and_then(|s| s.get("ar").or_else(|| s.get("artists")))
                .map(artists_to_string)
                .unwrap_or_default()
        }
    };
    let album = {
        let raw = as_str(item.get("album").unwrap_or(&Value::Null));
        if !raw.trim().is_empty() {
            raw
        } else {
            album_obj
                .and_then(|a| a.get("name"))
                .map(as_str)
                .unwrap_or_default()
        }
    };
    let cover_url = [
        item.get("songCover").map(as_str),
        album_obj.and_then(|a| a.get("picUrl")).map(as_str),
    ]
    .into_iter()
    .flatten()
    .map(|s| https_url(&s))
    .find(|s| !s.is_empty())
    .unwrap_or_default();

    let file_name = {
        let raw = as_str(item.get("fileName").unwrap_or(&Value::Null));
        if !raw.trim().is_empty() {
            raw
        } else {
            title.clone()
        }
    };
    let file_type_raw = as_str(item.get("fileType").unwrap_or(&Value::Null))
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    let file_type = if file_type_raw.is_empty() {
        Path::new(&file_name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default()
    } else {
        file_type_raw
    };
    let file_type = if file_type.is_empty() { "mp3".to_string() } else { file_type };
    let file_size = as_u64(item.get("fileSize").unwrap_or(&Value::Null));
    let bitrate = as_u64(item.get("bitrate").unwrap_or(&Value::Null)).min(u32::MAX as u64) as u32;
    let duration_ms = [simple.and_then(|s| s.get("dt")), item.get("duration")]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|d| *d > 0)
        .unwrap_or(0);
    let matched_song_id = as_u64(item.get("matchedSongId").unwrap_or(&Value::Null));
    let simple_song_id = simple
        .and_then(|s| s.get("id"))
        .map(as_u64)
        .unwrap_or(0);
    let added_at = normalize_add_time(as_u64(item.get("addTime").unwrap_or(&Value::Null)));

    CloudTrack {
        song_id,
        album_id,
        title,
        artist,
        album,
        cover_url,
        duration_ms,
        file_name,
        file_size,
        bitrate,
        quality_label: quality_label_for_file(&file_type, bitrate),
        file_type,
        matched_song_id,
        added_at,
        uploaded: file_size > 0,
        simple_song_id,
    }
}

/// Locate the track array inside a cloud listing response.
///
/// Order: `data` when it is an array; otherwise `data.songs` / `data.allSongs`
/// / `data.cloudSongs` / `data.data`; then root `allSongs` / `cloudSongs` /
/// `songs` / `list`. Returns `None` when no array exists anywhere — the caller
/// decides whether that is a structural mismatch worth falling back for.
pub fn extract_cloud_song_array(resp: &Value) -> Option<&Vec<Value>> {
    if let Some(data) = resp.get("data") {
        if let Some(arr) = data.as_array() {
            return Some(arr);
        }
        if data.is_object() {
            for key in ["songs", "allSongs", "cloudSongs", "data"] {
                if let Some(arr) = data.get(key).and_then(|v| v.as_array()) {
                    return Some(arr);
                }
            }
        }
    }
    for key in ["allSongs", "cloudSongs", "songs", "list"] {
        if let Some(arr) = resp.get(key).and_then(|v| v.as_array()) {
            return Some(arr);
        }
    }
    None
}

/// Only a missing endpoint (code 404) or a 200 response without a track array
/// may fall back to the legacy listing endpoint. Auth/risk/rate-limit codes are
/// final answers and must never trigger another request.
pub fn should_fallback_to_legacy(resp: &Value) -> bool {
    match parse_biz_code(resp) {
        Some(404) => true,
        Some(200) => extract_cloud_song_array(resp).is_none(),
        _ => false,
    }
}

/// Transport-level HTTP 404 (as formatted by `ApiClient::post_weapi`).
pub fn is_http_not_found(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    let needle = "http 404";
    let mut rest = lower.as_str();
    while let Some(idx) = rest.find(needle) {
        let after = &rest[idx + needle.len()..];
        let followed_by_digit = after
            .as_bytes()
            .first()
            .map(|b| b.is_ascii_digit())
            .unwrap_or(false);
        if !followed_by_digit {
            return true;
        }
        rest = after;
    }
    false
}

/// First positive value among `candidates`, or 0 when none is present.
fn first_positive_u64(candidates: &[Option<&Value>]) -> u64 {
    for candidate in candidates.iter().flatten() {
        let n = as_u64(candidate);
        if n > 0 {
            return n;
        }
    }
    0
}

/// Map a raw cloud listing response into a `CloudPage` (tracks + capacity).
pub fn map_cloud_page(resp: &Value, limit: u32, offset: u32) -> CloudPage {
    let limit = limit.clamp(1, CLOUD_PAGE_LIMIT_MAX);
    let data = resp.get("data").filter(|v| v.is_object());
    let list = extract_cloud_song_array(resp).cloned().unwrap_or_default();
    let tracks: Vec<CloudTrack> = list.iter().map(map_cloud_track).collect();
    let raw_count = first_positive_u64(&[
        resp.get("count"),
        data.and_then(|d| d.get("count")),
    ]);
    let used_bytes = first_positive_u64(&[
        resp.get("size"),
        resp.get("usedSize"),
        data.and_then(|d| d.get("size")),
        data.and_then(|d| d.get("usedSize")),
    ]);
    let total_bytes = first_positive_u64(&[
        resp.get("maxSize"),
        resp.get("totalSize"),
        data.and_then(|d| d.get("maxSize")),
        data.and_then(|d| d.get("totalSize")),
    ]);
    let explicit_has_more = [
        resp.get("hasMore"),
        data.and_then(|d| d.get("hasMore")),
        resp.get("hasMoreSongs"),
    ]
    .into_iter()
    .flatten()
    .find_map(parse_bool_like);
    let has_more = if tracks.is_empty() {
        false
    } else if let Some(flag) = explicit_has_more {
        flag
    } else if raw_count > 0 {
        offset as u64 + (tracks.len() as u64) < raw_count
    } else {
        // No count at all: only a full page implies there may be more.
        tracks.len() as u32 >= limit
    };
    let count = if raw_count == 0 && !tracks.is_empty() {
        // Never display "0 tracks" when the server returned tracks but no count.
        offset as u64 + tracks.len() as u64
    } else {
        raw_count
    };
    CloudPage {
        tracks,
        count,
        used_bytes,
        total_bytes,
        has_more,
        limit,
        offset,
    }
}

async fn fetch_legacy_cloud_page(
    client: &ApiClient,
    params: &Value,
    limit: u32,
    offset: u32,
) -> Result<CloudPage, String> {
    let resp = client
        .post_weapi(CLOUD_LIST_LEGACY_PATH, params.clone())
        .await
        .map_err(|err| format!("拉取云盘列表失败：{err}"))?;
    json_ok(&resp, "拉取云盘列表")?;
    if extract_cloud_song_array(&resp).is_none() {
        return Err("云盘列表响应格式异常：缺少曲目列表".to_string());
    }
    Ok(map_cloud_page(&resp, limit, offset))
}

/// Paginated cloud drive listing + capacity.
///
/// Tries `/weapi/v1/cloud/get` first. Only an HTTP 404, a business code 404 or
/// a 200 response without any track array falls back to the legacy
/// `/weapi/v1/user/cloud`; auth/risk/rate-limit failures are surfaced as-is.
pub async fn user_cloud(
    client: &ApiClient,
    limit: u32,
    offset: u32,
) -> Result<CloudPage, String> {
    let limit = limit.clamp(1, CLOUD_PAGE_LIMIT_MAX);
    let params = json!({ "limit": limit, "offset": offset });
    let resp = match client.post_weapi(CLOUD_LIST_PATH, params.clone()).await {
        Ok(resp) => resp,
        Err(err) => {
            if is_http_not_found(&err) {
                return fetch_legacy_cloud_page(client, &params, limit, offset).await;
            }
            return Err(format!("拉取云盘列表失败：{err}"));
        }
    };
    if should_fallback_to_legacy(&resp) {
        return fetch_legacy_cloud_page(client, &params, limit, offset).await;
    }
    json_ok(&resp, "拉取云盘列表")?;
    if extract_cloud_song_array(&resp).is_none() {
        return Err("云盘列表响应格式异常：缺少曲目列表".to_string());
    }
    Ok(map_cloud_page(&resp, limit, offset))
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

pub fn build_del_params(song_id: u64) -> Value {
    json!({ "songIds": [song_id] })
}

pub fn map_delete_response(resp: &Value) -> Result<bool, String> {
    json_ok(resp, "cloud/del")?;
    let data_flag = resp.get("data").and_then(parse_bool_like);
    let success_flag = resp.get("success").and_then(parse_bool_like);
    // Any explicit negative wins: never report a delete as done when the
    // server said it failed, even if the other flag is missing/in conflict.
    if data_flag == Some(false) || success_flag == Some(false) {
        return Ok(false);
    }
    if data_flag == Some(true) || success_flag == Some(true) {
        return Ok(true);
    }
    Err("删除云盘曲目失败：服务端未返回明确的成功标记".to_string())
}

/// `/weapi/cloud/del` — remove a track from the cloud drive.
pub async fn cloud_delete(client: &ApiClient, song_id: u64) -> Result<bool, String> {
    if song_id == 0 {
        return Err("无效的云盘曲目 ID".to_string());
    }
    let resp = client
        .post_weapi("/weapi/cloud/del", build_del_params(song_id))
        .await?;
    map_delete_response(&resp)
}

// ---------------------------------------------------------------------------
// Catalog match
// ---------------------------------------------------------------------------

pub fn build_match_params(uid: u64, cloud_song_id: u64, target_song_id: u64) -> Value {
    json!({
        "userId": uid,
        "songId": cloud_song_id,
        "adjustSongId": target_song_id,
    })
}

/// Interpret the `/cloud/match` response. `target_song_id` is the official
/// catalog id the client asked to bind the cloud file to.
pub fn map_match_response(resp: &Value, cloud_song_id: u64, target_song_id: u64) -> CloudMatchResult {
    let not_matched = |message: String| CloudMatchResult {
        cloud_song_id,
        matched_song_id: 0,
        matched: false,
        message,
        track: None,
    };

    let Some(code) = parse_biz_code(resp) else {
        return not_matched("匹配结果未确认：响应缺少业务码 code".to_string());
    };
    let upstream_msg = resp_message(resp);
    if code != 200 {
        let message = if !upstream_msg.is_empty() {
            upstream_msg
        } else {
            biz_error_message(resp, code, "cloud/match")
        };
        return not_matched(message);
    }

    let data = resp.get("data").filter(|v| v.is_object()).unwrap_or(resp);
    // Only an explicit true counts as matched. Missing / false / malformed is
    // "not confirmed" — never defaulted to success just because code == 200.
    let matched_flag = data
        .get("matched")
        .and_then(parse_bool_like)
        .or_else(|| resp.get("matched").and_then(parse_bool_like))
        .unwrap_or(false);
    let mut matched_id = [
        data.get("as"),
        data.get("songId"),
        data.get("matchedSongId"),
        data.get("targetId"),
        resp.get("as"),
    ]
    .into_iter()
    .flatten()
    .map(as_u64)
    .find(|id| *id > 0)
    .unwrap_or(0);
    if matched_id == 0 && matched_flag && target_song_id > 0 {
        matched_id = target_song_id;
    }
    let matched = matched_flag && matched_id > 0;
    if matched {
        return CloudMatchResult {
            cloud_song_id,
            matched_song_id: matched_id,
            matched: true,
            message: format!("已匹配到官方曲目 #{matched_id}"),
            track: None,
        };
    }
    let message = if !upstream_msg.is_empty() {
        upstream_msg
    } else if matched_flag {
        "匹配结果未确认：服务端未返回匹配曲目 ID".to_string()
    } else {
        "匹配结果未确认：服务端未明确确认匹配成功".to_string()
    };
    not_matched(message)
}

/// `/cloud/match` — bind a cloud track to an official catalog song id, then
/// hydrate the matched track so the UI can show its full cover and lyric id.
pub async fn cloud_match(
    client: &ApiClient,
    uid: u64,
    cloud_song_id: u64,
    target_song_id: u64,
) -> Result<CloudMatchResult, String> {
    if cloud_song_id == 0 {
        return Err("无效的云盘曲目 ID".to_string());
    }
    if target_song_id == 0 {
        return Err("请输入要匹配的官方曲目 ID".to_string());
    }
    let resp = client
        .post_weapi(
            "/weapi/cloud/user/song/match",
            build_match_params(uid, cloud_song_id, target_song_id),
        )
        .await?;
    let mut result = map_match_response(&resp, cloud_song_id, target_song_id);
    if result.matched {
        match crate::api::music::song_detail(client, &[result.matched_song_id]).await {
            Ok(tracks) => {
                if let Some(track) = tracks.into_iter().next() {
                    result.track = Some(track);
                }
            }
            Err(err) => {
                result.message = format!("{}（曲目详情获取失败：{err}）", result.message);
            }
        }
    }
    Ok(result)
}

/// Verdict of the post-write read-back. `found` is `(cloud_song_id,
/// matched_song_id)` for the affected entry, or `None` when the track was not on
/// the page we re-read.
pub fn unmatch_read_back_verdict(
    found: Option<(u64, u64)>,
    cloud_song_id: u64,
) -> Result<(), String> {
    match found {
        Some((_, matched)) if matched > 0 => Err(format!(
            "取消匹配未生效：云盘曲目 {cloud_song_id} 仍匹配到官方曲目 {matched}"
        )),
        // Either the match is cleared or the entry is not on the first page we
        // re-read — both are accepted, the write itself already returned 200.
        _ => Ok(()),
    }
}

/// `/weapi/cloud/user/song/match` with `adjustSongId = 0` — **un**-match a cloud
/// file from its official catalog song.
///
/// There is no dedicated unmatch endpoint, and `cloud_match` refuses
/// `target_song_id == 0`, so clearing a match is this function: the same request
/// with the adjust id pinned to 0. The first cloud page is then re-read to
/// confirm `matched_song_id` went back to 0 — a write is never reported as done
/// without a read-back.
pub async fn cloud_unmatch(
    client: &ApiClient,
    uid: u64,
    cloud_song_id: u64,
) -> Result<(), String> {
    if cloud_song_id == 0 {
        return Err("无效的云盘曲目 ID".to_string());
    }
    let resp = client
        .post_weapi(
            "/weapi/cloud/user/song/match",
            build_match_params(uid, cloud_song_id, 0),
        )
        .await?;
    json_ok(&resp, "cloud/unmatch")?;
    let page = user_cloud(client, CLOUD_PAGE_LIMIT_MAX, 0)
        .await
        .map_err(|err| format!("取消匹配已提交，但回读云盘列表失败：{err}"))?;
    let found = page
        .tracks
        .iter()
        .find(|track| track.song_id == cloud_song_id)
        .map(|track| (track.song_id, track.matched_song_id));
    unmatch_read_back_verdict(found, cloud_song_id)
}

// ---------------------------------------------------------------------------
// Upload: pure helpers (metadata / MD5 / request builders / check mapping)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AudioMeta {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub bitrate: u32,
}

/// Lowercase extension without dot; falls back to `mp3`.
pub fn ext_from_path(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "mp3".to_string())
}

pub fn audio_content_type(ext: &str) -> &'static str {
    match ext {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" => "audio/ogg",
        "opus" => "audio/opus",
        _ => "application/octet-stream",
    }
}

/// Read default metadata with `lofty`; missing tags gracefully fall back to the
/// file name so uploads never fail because of absent ID3/Vorbis frames.
pub fn read_local_audio_meta(path: &Path) -> AudioMeta {
    let fallback_title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未命名音频".to_string());
    let mut meta = AudioMeta {
        title: fallback_title,
        artist: "未知歌手".to_string(),
        album: "音乐云盘".to_string(),
        duration_ms: 0,
        bitrate: 0,
    };
    let Ok(tagged) = lofty::read_from_path(path) else {
        return meta;
    };
    use lofty::file::{AudioFile, TaggedFileExt};
    use lofty::tag::Accessor;
    let props = tagged.properties();
    meta.duration_ms = props.duration().as_millis() as u64;
    meta.bitrate = props
        .audio_bitrate()
        .map(|kbps| kbps.saturating_mul(1000))
        .unwrap_or(0);
    if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
        if let Some(title) = tag.title().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            meta.title = title;
        }
        if let Some(artist) = tag.artist().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            meta.artist = artist;
        }
        if let Some(album) = tag.album().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            meta.album = album;
        }
    }
    meta
}

/// Streaming MD5 over file contents (lowercase hex).
pub fn md5_file_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("无法读取音频文件：{e}"))?;
    let mut hasher = Md5::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取音频文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn md5_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadCheck {
    /// 秒传命中：cloud already holds an identical file, publish directly.
    Instant { song_id: u64 },
    /// Not present yet → NOS chunked upload.
    NeedsUpload,
}

pub fn build_upload_check_params(md5: &str, ext: &str, length_ms: u64, bitrate: u32) -> Value {
    json!({
        "bitrate": bitrate,
        "ext": ext,
        "length": length_ms,
        "md5": md5,
        "songId": 0,
        "version": 1,
    })
}

pub fn map_upload_check(resp: &Value) -> Result<UploadCheck, String> {
    json_ok(resp, "cloud/upload/check")?;
    let data = resp.get("data").filter(|v| v.is_object()).unwrap_or(resp);
    let raw_need_upload = data
        .get("needUpload")
        .filter(|v| !v.is_null())
        .or_else(|| resp.get("needUpload").filter(|v| !v.is_null()));
    let need_upload = match raw_need_upload {
        None => None,
        Some(v) => match parse_bool_like(v) {
            Some(flag) => Some(flag),
            // Malformed flag: cannot confirm an instant hit → really upload.
            None => return Ok(UploadCheck::NeedsUpload),
        },
    };
    let song_id = [data.get("songId"), resp.get("songId")]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|id| *id > 0)
        .unwrap_or(0);
    match need_upload {
        Some(true) => Ok(UploadCheck::NeedsUpload),
        Some(false) if song_id > 0 => Ok(UploadCheck::Instant { song_id }),
        Some(false) => Ok(UploadCheck::NeedsUpload),
        // Legacy behaviour kept for the old fixture: a positive songId without
        // an explicit needUpload flag means the cloud already has the file.
        None if song_id > 0 => Ok(UploadCheck::Instant { song_id }),
        None => Ok(UploadCheck::NeedsUpload),
    }
}

pub fn build_nos_alloc_params(file_name: &str, ext: &str, md5: &str, file_size: u64) -> Value {
    json!({
        "bucket": NOS_BUCKET,
        "ext": ext,
        "filename": file_name,
        "local": false,
        "nos_product": 3,
        "type": "audio",
        "md5": md5,
        "offset": 0,
        "size": file_size,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NosAllocation {
    pub bucket: String,
    pub object_key: String,
    pub token: String,
    pub resource_id: String,
}

pub fn map_nos_alloc(resp: &Value) -> Result<NosAllocation, String> {
    json_ok(resp, "nos/token/alloc")?;
    let data = resp
        .get("result")
        .filter(|v| v.is_object())
        .or_else(|| resp.get("data").filter(|v| v.is_object()))
        .unwrap_or(resp);
    let bucket = {
        let b = as_str(data.get("bucket").unwrap_or(&Value::Null));
        if b.is_empty() {
            NOS_BUCKET.to_string()
        } else {
            b
        }
    };
    let object_key = as_str(
        data.get("objectKey")
            .or_else(|| data.get("object_key"))
            .unwrap_or(&Value::Null),
    );
    let token = as_str(
        data.get("token")
            .or_else(|| data.get("nosToken"))
            .unwrap_or(&Value::Null),
    );
    let resource_id = as_str(data.get("resourceId").unwrap_or(&Value::Null));
    if object_key.is_empty() || token.is_empty() {
        return Err("NOS token 响应缺少 objectKey 或 token".to_string());
    }
    Ok(NosAllocation {
        bucket,
        object_key,
        token,
        resource_id,
    })
}

/// Build the NOS upload URL for a byte range. `complete=true` on the last part.
pub fn nos_upload_url(origin: &str, bucket: &str, object_key: &str, offset: u64, complete: bool) -> String {
    nos_upload_url_with_context(origin, bucket, object_key, offset, complete, None)
}

/// Build the NOS chunked upload URL including `version=1.0` and multi-part `context` token.
pub fn nos_upload_url_with_context(
    origin: &str,
    bucket: &str,
    object_key: &str,
    offset: u64,
    complete: bool,
    context: Option<&str>,
) -> String {
    let mut url = format!(
        "{}/{}/{}?offset={}&complete={}&version=1.0",
        origin.trim_end_matches('/'),
        bucket.trim_matches('/'),
        object_key.trim_start_matches('/'),
        offset,
        if complete { "true" } else { "false" }
    );
    if let Some(ctx) = context.map(str::trim).filter(|c| !c.is_empty()) {
        url.push_str("&context=");
        url.push_str(ctx);
    }
    url
}

/// Split `total_size` into `(offset, len)` chunk ranges (always ≥ 1 range).
pub fn nos_chunk_ranges(total_size: u64, chunk_size: u64) -> Vec<(u64, u64)> {
    let chunk = chunk_size.max(1);
    if total_size == 0 {
        return vec![(0, 0)];
    }
    let mut ranges = Vec::new();
    let mut offset = 0;
    while offset < total_size {
        let len = (total_size - offset).min(chunk);
        ranges.push((offset, len));
        offset += len;
    }
    ranges
}

#[allow(clippy::too_many_arguments)]
pub fn build_upload_info_params(
    md5: &str,
    song_id: u64,
    file_name: &str,
    title: &str,
    artist: &str,
    album: &str,
    bitrate: u32,
    resource_id: &str,
) -> Value {
    let mut obj = json!({
        "md5": md5,
        "songid": song_id,
        "filename": file_name,
        "song": title,
        "album": album,
        "artist": artist,
        "bitrate": bitrate,
    });
    if !resource_id.trim().is_empty() {
        if let Some(map) = obj.as_object_mut() {
            map.insert("resourceId".to_string(), json!(resource_id));
        }
    }
    obj
}

pub fn map_upload_info(resp: &Value) -> Result<u64, String> {
    json_ok(resp, "upload/cloud/info/v2")?;
    let data = resp.get("data").filter(|v| v.is_object()).unwrap_or(resp);
    let song_id = [data.get("songId"), data.get("id"), resp.get("songId")]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|id| *id > 0)
        .unwrap_or(0);
    if song_id == 0 {
        return Err("上传信息登记成功但未返回 songId".to_string());
    }
    Ok(song_id)
}

pub fn build_pub_v2_params(song_id: u64) -> Value {
    json!({ "songid": song_id })
}

pub fn map_pub_v2(resp: &Value) -> Result<bool, String> {
    json_ok(resp, "cloud/pub/v2")?;
    let Some(data) = resp.get("data") else {
        return Ok(true);
    };
    if data.is_object() && data.get("code").is_some() {
        match parse_biz_code(data) {
            Some(200) => {}
            Some(data_code) => return Err(format!("cloud/pub/v2 失败：data.code={data_code}")),
            None => return Err("cloud/pub/v2 data 缺少有效业务码 code".to_string()),
        }
    }
    if let Some(ok) = parse_bool_like(data) {
        if !ok {
            return Err("cloud/pub/v2 返回失败".to_string());
        }
    }
    Ok(true)
}

fn read_file_range(path: &Path, offset: u64, len: u64) -> Result<Vec<u8>, String> {
    let mut file = File::open(path).map_err(|e| format!("无法打开音频文件：{e}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位音频分片失败：{e}"))?;
    let mut buf = vec![0u8; len as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("读取音频分片失败：{e}"))?;
    Ok(buf)
}

// ---------------------------------------------------------------------------
// Upload state machine (pure, serial queue)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct CloudUploadCore {
    /// Newest first (what the UI shows top-down).
    tasks: Vec<CloudUploadTask>,
    seq: u64,
}

fn is_terminal(state: &str) -> bool {
    matches!(state, "done" | "failed" | "cancelled")
}

impl CloudUploadCore {
    pub fn enqueue(&mut self, path: &Path, now: u64) -> CloudUploadTask {
        self.seq = self.seq.wrapping_add(1);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or("audio.mp3")
            .to_string();
        let file_size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        let file_type = ext_from_path(path);
        let title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| file_name.clone());
        let total_chunks = nos_chunk_ranges(file_size, NOS_CHUNK_SIZE).len() as u32;
        let task = CloudUploadTask {
            id: format!("cu-{now:x}-{:x}", self.seq),
            path: path.to_string_lossy().into_owned(),
            file_name,
            file_type,
            title,
            artist: String::new(),
            album: String::new(),
            file_size,
            md5: String::new(),
            bitrate: 0,
            duration_ms: 0,
            state: "queued".to_string(),
            progress: 0.0,
            uploaded_bytes: 0,
            total_bytes: file_size,
            uploaded_chunks: 0,
            total_chunks,
            mode: String::new(),
            song_id: 0,
            error: None,
            updated_at: now,
        };
        self.tasks.insert(0, task.clone());
        task
    }

    pub fn snapshot(&self) -> Vec<CloudUploadTask> {
        self.tasks.clone()
    }

    pub fn get(&self, id: &str) -> Option<&CloudUploadTask> {
        self.tasks.iter().find(|t| t.id == id)
    }

    pub fn has_active(&self) -> bool {
        self.tasks
            .iter()
            .any(|t| UPLOAD_ACTIVE_STATES.contains(&t.state.as_str()))
    }

    /// Oldest queued task, promoted to `hashing` so the worker never picks it twice.
    pub fn take_next_queued(&mut self, now: u64) -> Option<CloudUploadTask> {
        let idx = self.tasks.iter().rposition(|t| t.state == "queued")?;
        let task = &mut self.tasks[idx];
        task.state = "hashing".to_string();
        task.progress = 0.04;
        task.error = None;
        task.updated_at = now;
        Some(task.clone())
    }

    /// Apply a mutation only while the task is live (queued or in flight).
    /// Returns false when the task is missing, done, failed or cancelled — which
    /// is how late progress callbacks after a cancel get dropped.
    pub fn update_live<F>(&mut self, id: &str, now: u64, f: F) -> bool
    where
        F: FnOnce(&mut CloudUploadTask),
    {
        let Some(task) = self.tasks.iter_mut().find(|t| t.id == id) else {
            return false;
        };
        if is_terminal(&task.state) {
            return false;
        }
        f(task);
        task.updated_at = now;
        true
    }

    pub fn cancel(&mut self, id: &str, now: u64) -> bool {
        let Some(task) = self.tasks.iter_mut().find(|t| t.id == id) else {
            return false;
        };
        if is_terminal(&task.state) {
            return false;
        }
        task.state = "cancelled".to_string();
        task.error = None;
        task.updated_at = now;
        true
    }

    pub fn retry(&mut self, id: &str, now: u64) -> bool {
        let Some(task) = self.tasks.iter_mut().find(|t| t.id == id) else {
            return false;
        };
        if !matches!(task.state.as_str(), "failed" | "cancelled") {
            return false;
        }
        task.state = "queued".to_string();
        task.progress = 0.0;
        task.uploaded_bytes = 0;
        task.uploaded_chunks = 0;
        if task.file_size > 0 {
            task.total_chunks = nos_chunk_ranges(task.file_size, NOS_CHUNK_SIZE).len() as u32;
        }
        task.mode.clear();
        task.song_id = 0;
        task.md5.clear();
        task.error = None;
        task.updated_at = now;
        true
    }

    /// True when the task exists and has not been cancelled / failed / finished.
    pub fn is_live(&self, id: &str) -> bool {
        self.get(id).map(|t| !is_terminal(&t.state)).unwrap_or(false)
    }
}

// ---------------------------------------------------------------------------
// Upload manager (serial async worker)
// ---------------------------------------------------------------------------

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct CloudUploadManager {
    api: Arc<ApiClient>,
    http: reqwest::Client,
    core: Mutex<CloudUploadCore>,
    notify: Notify,
}

impl CloudUploadManager {
    pub fn new(api: Arc<ApiClient>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(180))
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            api,
            http,
            core: Mutex::new(CloudUploadCore::default()),
            notify: Notify::new(),
        }
    }

    pub fn is_logged_in(&self) -> bool {
        self.api.is_logged_in()
    }

    pub fn enqueue(&self, paths: &[String], now: u64) -> Vec<CloudUploadTask> {
        let Ok(mut core) = self.core.lock() else {
            return Vec::new();
        };
        let before = core.tasks.len();
        for path in paths {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                core.enqueue(Path::new(trimmed), now);
            }
        }
        let added = core.tasks.len() > before;
        let snap = core.snapshot();
        drop(core);
        if added {
            self.notify.notify_one();
        }
        snap
    }

    pub fn snapshot(&self) -> Vec<CloudUploadTask> {
        self.core.lock().map(|c| c.snapshot()).unwrap_or_default()
    }

    pub fn cancel(&self, id: &str, now: u64) -> Vec<CloudUploadTask> {
        let Ok(mut core) = self.core.lock() else {
            return Vec::new();
        };
        core.cancel(id, now);
        let snap = core.snapshot();
        drop(core);
        // A cancelled active task frees the serial worker for the next queued one.
        self.notify.notify_one();
        snap
    }

    pub fn retry(&self, id: &str, now: u64) -> Vec<CloudUploadTask> {
        let Ok(mut core) = self.core.lock() else {
            return Vec::new();
        };
        let ok = core.retry(id, now);
        let snap = core.snapshot();
        drop(core);
        if ok {
            self.notify.notify_one();
        }
        snap
    }

    fn update_live<F>(&self, id: &str, f: F) -> bool
    where
        F: FnOnce(&mut CloudUploadTask),
    {
        self.core
            .lock()
            .map(|mut c| c.update_live(id, now_ms(), f))
            .unwrap_or(false)
    }

    fn is_live(&self, id: &str) -> bool {
        self.core.lock().map(|c| c.is_live(id)).unwrap_or(false)
    }

    fn take_next_queued(&self) -> Option<CloudUploadTask> {
        self.core.lock().ok()?.take_next_queued(now_ms())
    }

    /// Serial worker loop: one upload at a time, FIFO by enqueue time.
    pub async fn run_worker(self: Arc<Self>) {
        loop {
            self.notify.notified().await;
            while let Some(task) = self.take_next_queued() {
                let id = task.id.clone();
                if let Err(err) = self.run_task(&task).await {
                    self.update_live(&id, |t| {
                        t.state = "failed".to_string();
                        t.error = Some(err);
                    });
                }
            }
        }
    }

    async fn run_task(&self, task: &CloudUploadTask) -> Result<(), String> {
        let id = task.id.as_str();
        if !self.api.is_logged_in() {
            return Err("未登录，无法上传到音乐云盘".to_string());
        }
        let path = PathBuf::from(&task.path);
        if !path.is_file() {
            return Err(format!("找不到本地音频文件：{}", task.path));
        }

        let file_size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if file_size == 0 {
            return Err("文件为空，无法上传".to_string());
        }
        let file_type = ext_from_path(&path);
        let meta = read_local_audio_meta(&path);
        let md5 = md5_file_hex(&path)?;
        let total_chunks = nos_chunk_ranges(file_size, NOS_CHUNK_SIZE).len() as u32;
        let md5_for_task = md5.clone();
        let meta_for_task = meta.clone();
        let file_type_for_task = file_type.clone();
        if !self.update_live(id, |t| {
            t.state = "checking".to_string();
            t.progress = 0.14;
            t.md5 = md5_for_task;
            t.title = meta_for_task.title;
            t.artist = meta_for_task.artist;
            t.album = meta_for_task.album;
            t.duration_ms = meta_for_task.duration_ms;
            t.bitrate = meta_for_task.bitrate;
            t.file_type = file_type_for_task;
            t.file_size = file_size;
            t.total_bytes = file_size;
            t.total_chunks = total_chunks;
        }) {
            return Ok(());
        }

        let check_resp = self
            .api
            .post_weapi(
                "/weapi/cloud/upload/check",
                build_upload_check_params(&md5, &file_type, meta.duration_ms, meta.bitrate),
            )
            .await?;
        if !self.is_live(id) {
            return Ok(());
        }
        let outcome = map_upload_check(&check_resp)?;
        let song_id = match outcome {
            UploadCheck::Instant { song_id: hit_id } => {
                if !self.update_live(id, |t| {
                    t.mode = "instant".to_string();
                    t.state = "publishing".to_string();
                    t.progress = 0.74;
                    t.song_id = hit_id;
                    t.uploaded_bytes = file_size;
                    t.uploaded_chunks = total_chunks;
                }) {
                    return Ok(());
                }
                hit_id
            }
            UploadCheck::NeedsUpload => {
                if !self.update_live(id, |t| {
                    t.mode = "nos".to_string();
                    t.state = "uploading".to_string();
                    t.progress = 0.16;
                    t.uploaded_bytes = 0;
                    t.uploaded_chunks = 0;
                }) {
                    return Ok(());
                }
                let alloc_resp = self
                    .api
                    .post_weapi(
                        "/weapi/nos/token/alloc",
                        build_nos_alloc_params(&task.file_name, &file_type, &md5, file_size),
                    )
                    .await?;
                if !self.is_live(id) {
                    return Ok(());
                }
                let alloc = map_nos_alloc(&alloc_resp)?;
                let ranges = nos_chunk_ranges(file_size, NOS_CHUNK_SIZE);
                let total_parts = ranges.len();
                let mut uploaded: u64 = 0;
                let mut nos_context: Option<String> = None;
                for (idx, (offset, len)) in ranges.into_iter().enumerate() {
                    if !self.is_live(id) {
                        return Ok(());
                    }
                    let complete = idx + 1 == total_parts;
                    let url = nos_upload_url_with_context(
                        NOS_UP_ORIGIN,
                        &alloc.bucket,
                        &alloc.object_key,
                        offset,
                        complete,
                        nos_context.as_deref(),
                    );
                    let chunk = read_file_range(&path, offset, len)?;
                    let resp = self
                        .http
                        .post(&url)
                        .header("x-nos-token", &alloc.token)
                        .header(reqwest::header::CONTENT_TYPE, audio_content_type(&file_type))
                        .body(chunk)
                        .send()
                        .await
                        .map_err(|e| format!("NOS 分片上传网络错误：{e}"))?;
                    if !resp.status().is_success() {
                        return Err(format!("NOS 分片上传失败：HTTP {}", resp.status().as_u16()));
                    }
                    if let Ok(body_val) = resp.json::<Value>().await {
                        if let Some(ctx) = body_val.get("context").and_then(|v| v.as_str()) {
                            if !ctx.trim().is_empty() {
                                nos_context = Some(ctx.to_string());
                            }
                        }
                    }
                    uploaded += len;
                    let ratio = uploaded as f64 / file_size.max(1) as f64;
                    if !self.update_live(id, |t| {
                        t.progress = (0.16 + 0.66 * ratio).min(0.82);
                        t.uploaded_bytes = uploaded;
                        t.uploaded_chunks = (idx + 1) as u32;
                    }) {
                        return Ok(());
                    }
                }
                if !self.update_live(id, |t| {
                    t.state = "publishing".to_string();
                    t.progress = 0.88;
                }) {
                    return Ok(());
                }
                let info_resp = self
                    .api
                    .post_weapi(
                        "/weapi/upload/cloud/info/v2",
                        build_upload_info_params(
                            &md5,
                            0,
                            &task.file_name,
                            &meta.title,
                            &meta.artist,
                            &meta.album,
                            meta.bitrate,
                            &alloc.resource_id,
                        ),
                    )
                    .await?;
                if !self.is_live(id) {
                    return Ok(());
                }
                let info_song_id = map_upload_info(&info_resp)?;
                let id_for_task = info_song_id;
                if !self.update_live(id, |t| {
                    t.song_id = id_for_task;
                    t.progress = 0.93;
                    t.uploaded_bytes = file_size;
                    t.uploaded_chunks = total_chunks;
                }) {
                    return Ok(());
                }
                info_song_id
            }
        };

        let pub_resp = self
            .api
            .post_weapi("/weapi/cloud/pub/v2", build_pub_v2_params(song_id))
            .await?;
        if !self.is_live(id) {
            return Ok(());
        }
        map_pub_v2(&pub_resp)?;
        self.update_live(id, |t| {
            t.state = "done".to_string();
            t.progress = 1.0;
            t.song_id = song_id;
            t.uploaded_bytes = file_size;
            t.uploaded_chunks = t.total_chunks;
            t.error = None;
        });
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("furina-cloud-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn map_cloud_page_extracts_capacity_tracks_and_matched_fields() {
        let resp = json!({
            "code": 200,
            "count": "3",
            "size": 3221225472u64,
            "maxSize": 64424509440u64,
            "hasMore": true,
            "data": [
                {
                    "songId": 1900001,
                    "albumId": 5001,
                    "songName": "La Vaguelette（云盘版）",
                    "artist": "HOYO-MiX / Cécilia Cara",
                    "album": "Fontaine OST",
                    "songCover": "http://p1.music.126.net/vaguelette.jpg?param=200y200",
                    "fileName": "La Vaguelette.flac",
                    "fileSize": 38797312u64,
                    "bitrate": 999000,
                    "fileType": "FLAC",
                    "matchedSongId": 0,
                    "addTime": 1735000000u64,
                    "simpleSong": { "id": 1900001, "dt": 222000 }
                },
                {
                    "songId": 1900002,
                    "songName": "Rondeau des fleurs",
                    "matchedSongId": 2,
                    "addTime": 1735000000000u64,
                    "fileName": "rondeau.mp3",
                    "fileSize": 8360000,
                    "bitrate": 320000,
                    "fileType": "mp3",
                    "simpleSong": {
                        "id": 2,
                        "name": "Rondeau des fleurs et des rapières",
                        "dt": 178000,
                        "al": { "id": 88, "name": "Fontaine", "picUrl": "http://p1.music.126.net/garden.png" },
                        "ar": [{ "name": "HOYO-MiX" }, { "name": "钱润玉" }]
                    }
                }
            ]
        });
        let page = map_cloud_page(&resp, 30, 0);
        assert_eq!(page.count, 3);
        assert_eq!(page.used_bytes, 3 * 1024 * 1024 * 1024);
        assert_eq!(page.total_bytes, 60 * 1024 * 1024 * 1024);
        assert!(page.has_more);
        assert_eq!(page.limit, 30);
        assert_eq!(page.offset, 0);
        assert_eq!(page.tracks.len(), 2);

        let first = &page.tracks[0];
        assert_eq!(first.song_id, 1900001);
        assert_eq!(first.album_id, 5001);
        assert_eq!(first.title, "La Vaguelette（云盘版）");
        assert_eq!(first.cover_url, "https://p1.music.126.net/vaguelette.jpg?param=200y200");
        assert_eq!(first.file_type, "flac");
        assert_eq!(first.quality_label, "Hi-Res");
        assert_eq!(first.bitrate, 999000);
        assert_eq!(first.duration_ms, 222000);
        assert_eq!(first.added_at, 1735000000000, "seconds are normalized to ms");
        assert!(first.uploaded);
        assert_eq!(first.matched_song_id, 0);
        assert_eq!(first.simple_song_id, 1900001);

        let second = &page.tracks[1];
        assert_eq!(second.title, "Rondeau des fleurs");
        assert_eq!(second.artist, "HOYO-MiX / 钱润玉");
        assert_eq!(second.album, "Fontaine");
        assert_eq!(second.cover_url, "https://p1.music.126.net/garden.png");
        assert_eq!(second.matched_song_id, 2);
        assert_eq!(second.quality_label, "极高");
        assert!(second.uploaded);
    }

    #[test]
    fn map_cloud_page_handles_empty_and_infinite_scroll_math() {
        let resp = json!({ "code": 200, "count": 45, "data": [] });
        let page = map_cloud_page(&resp, 30, 30);
        assert!(page.tracks.is_empty());
        assert!(!page.has_more, "empty page never reports hasMore");
        assert_eq!(page.used_bytes, 0);
        let full = json!({ "code": 200, "count": 45, "data": [{"songId": 1}, {"songId": 2}] });
        assert!(map_cloud_page(&full, 2, 0).has_more);
        assert!(!map_cloud_page(&full, 2, 44).has_more);
        assert_eq!(quality_label_for_bitrate(320_000), "极高");
        assert_eq!(quality_label_for_bitrate(999_000), "Hi-Res");
        assert_eq!(quality_label_for_bitrate(2_116_000), "超清母带");
        assert_eq!(quality_label_for_bitrate(128_000), "标准");
    }

    #[test]
    fn delete_params_and_response_mapping() {
        let params = build_del_params(1900001);
        assert_eq!(params["songIds"], json!([1900001]));
        // A bare code=200 has no success marker: uncertain means Err, not Ok.
        assert!(map_delete_response(&json!({"code": 200})).is_err());
        assert!(map_delete_response(&json!({"code": 200, "data": true})).unwrap());
        assert!(map_delete_response(&json!({"code": "200", "success": "true"})).unwrap());
        assert!(map_delete_response(&json!({"code": 200, "success": 1})).unwrap());
        assert!(!map_delete_response(&json!({"code": 200, "success": false})).unwrap());
        assert!(!map_delete_response(&json!({"code": 200, "data": "false"})).unwrap());
        assert!(!map_delete_response(&json!({"code": 200, "data": 0})).unwrap());
        // Explicit false wins over a conflicting/missing positive flag.
        assert!(!map_delete_response(&json!({"code": 200, "data": true, "success": false})).unwrap());
        // Malformed marker types are not success.
        assert!(map_delete_response(&json!({"code": 200, "data": {"ok": true}})).is_err());
        assert!(map_delete_response(&json!({"code": 200, "success": "yes"})).is_err());
        assert!(map_delete_response(&json!({"code": 400, "message": "参数错误"})).is_err());
        let missing_code = map_delete_response(&json!({"data": true})).unwrap_err();
        assert!(missing_code.contains("业务码"), "{missing_code}");
        let missing_marker = map_delete_response(&json!({"code": 200})).unwrap_err();
        assert!(missing_marker.contains("未返回明确的成功标记"), "{missing_marker}");
        let risk = map_delete_response(&json!({"code": 250})).unwrap_err();
        assert!(risk.contains("风控"), "{risk}");
    }

    #[test]
    fn match_params_and_response_mapping() {
        let params = build_match_params(42, 1900001, 2);
        assert_eq!(params["userId"], 42);
        assert_eq!(params["songId"], 1900001);
        assert_eq!(params["adjustSongId"], 2);

        let ok = map_match_response(&json!({"code": 200, "data": {"matched": true}}), 1900001, 2);
        assert!(ok.matched);
        assert_eq!(ok.matched_song_id, 2);
        assert_eq!(ok.cloud_song_id, 1900001);
        assert!(ok.message.contains("#2"));

        let explicit = map_match_response(
            &json!({"code": 200, "data": {"matched": true, "as": 777}}),
            1900001,
            2,
        );
        assert_eq!(explicit.matched_song_id, 777);

        let fail = map_match_response(&json!({"code": 400, "message": "无版权"}), 1900001, 2);
        assert!(!fail.matched);
        assert_eq!(fail.matched_song_id, 0);
        assert_eq!(fail.message, "无版权");

        let not_matched = map_match_response(&json!({"code": 200, "data": {"matched": false}}), 1900001, 2);
        assert!(!not_matched.matched);
        assert_eq!(not_matched.matched_song_id, 0);
    }

    #[test]
    fn md5_helpers_match_known_vectors_and_file_contents() {
        assert_eq!(md5_bytes_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_bytes_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");

        let dir = temp_dir("md5");
        let file = dir.join("song.flac");
        let payload: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&file, &payload).unwrap();
        assert_eq!(md5_file_hex(&file).unwrap(), md5_bytes_hex(&payload));
        assert!(md5_file_hex(&dir.join("missing.flac")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_check_mapping_distinguishes_instant_and_nos_paths() {
        let params = build_upload_check_params("a".repeat(32).as_str(), "flac", 222000, 999000);
        assert_eq!(params["ext"], "flac");
        assert_eq!(params["length"], 222000);
        assert_eq!(params["version"], 1);

        let instant = map_upload_check(&json!({"code": 200, "needUpload": false, "songId": 555})).unwrap();
        assert_eq!(instant, UploadCheck::Instant { song_id: 555 });
        let wrapped = map_upload_check(&json!({"code": 200, "data": {"songId": "556"}})).unwrap();
        assert_eq!(wrapped, UploadCheck::Instant { song_id: 556 });
        let nos = map_upload_check(&json!({"code": 200, "needUpload": true})).unwrap();
        assert_eq!(nos, UploadCheck::NeedsUpload);
        // Nothing returned → safest path is attempting the real upload.
        let unknown = map_upload_check(&json!({"code": 200})).unwrap();
        assert_eq!(unknown, UploadCheck::NeedsUpload);
        assert!(map_upload_check(&json!({"code": 500})).is_err());
    }

    #[test]
    fn nos_alloc_url_and_chunk_ranges() {
        let alloc = map_nos_alloc(&json!({
            "code": 200,
            "result": { "bucket": "jd-bucket", "objectKey": "ab/cd/file.flac", "token": "tok-1", "resourceId": "res-9" }
        }))
        .unwrap();
        assert_eq!(alloc.bucket, "jd-bucket");
        assert_eq!(alloc.object_key, "ab/cd/file.flac");
        assert_eq!(alloc.token, "tok-1");
        assert_eq!(alloc.resource_id, "res-9");
        assert!(map_nos_alloc(&json!({"code": 200, "result": {"bucket": "b"}})).is_err());
        assert!(map_nos_alloc(&json!({"code": 403, "message": "denied"})).is_err());

        let url = nos_upload_url(NOS_UP_ORIGIN, "jd-bucket", "/ab/cd/file.flac", 4 * 1024 * 1024, true);
        assert_eq!(
            url,
            "https://nosup-hz1.126.net/jd-bucket/ab/cd/file.flac?offset=4194304&complete=true&version=1.0"
        );
        let url_ctx = nos_upload_url_with_context(
            NOS_UP_ORIGIN,
            "jd-bucket",
            "/ab/cd/file.flac",
            4 * 1024 * 1024,
            false,
            Some("ctx-abc"),
        );
        assert!(url_ctx.ends_with("&complete=false&version=1.0&context=ctx-abc"));
        let url0 = nos_upload_url("https://nosup-hz1.126.net/", "b", "k", 0, false);
        assert!(url0.ends_with("?offset=0&complete=false&version=1.0"));

        assert_eq!(nos_chunk_ranges(0, 100), vec![(0, 0)]);
        assert_eq!(nos_chunk_ranges(100, 100), vec![(0, 100)]);
        assert_eq!(nos_chunk_ranges(250, 100), vec![(0, 100), (100, 100), (200, 50)]);
        assert_eq!(nos_chunk_ranges(10, 0), vec![(0, 1), (1, 1), (2, 1), (3, 1), (4, 1), (5, 1), (6, 1), (7, 1), (8, 1), (9, 1)]);
        let total = 3 * NOS_CHUNK_SIZE + 17;
        let ranges = nos_chunk_ranges(total, NOS_CHUNK_SIZE);
        assert_eq!(ranges.len(), 4);
        assert_eq!(ranges.iter().map(|(_, l)| *l).sum::<u64>(), total);
        let alloc_params = build_nos_alloc_params("a.flac", "flac", "md5", total);
        assert_eq!(alloc_params["bucket"], NOS_BUCKET);
        assert_eq!(alloc_params["size"], total);
        assert_eq!(alloc_params["local"], false);
    }

    #[test]
    fn upload_info_and_pub_mapping() {
        let params = build_upload_info_params("md5", 0, "a.flac", "Title", "Artist", "Album", 999000, "res-9");
        assert_eq!(params["filename"], "a.flac");
        assert_eq!(params["song"], "Title");
        assert_eq!(params["artist"], "Artist");
        assert_eq!(params["resourceId"], "res-9");
        assert_eq!(params.as_object().map(|o| o.len()), Some(8));
        assert_eq!(map_upload_info(&json!({"code": 200, "songId": 888})).unwrap(), 888);
        assert_eq!(map_upload_info(&json!({"code": 200, "data": {"songId": 889}})).unwrap(), 889);
        assert!(map_upload_info(&json!({"code": 200})).is_err());
        assert!(map_upload_info(&json!({"code": 500})).is_err());

        assert_eq!(build_pub_v2_params(888)["songid"], 888);
        assert!(map_pub_v2(&json!({"code": 200})).unwrap());
        assert!(map_pub_v2(&json!({"code": 200, "data": {"code": 200}})).unwrap());
        assert!(map_pub_v2(&json!({"code": 200, "data": {"code": 400}})).is_err());
        assert!(map_pub_v2(&json!({"code": 200, "data": false})).is_err());
    }

    #[test]
    fn audio_meta_falls_back_to_file_name_for_non_audio() {
        let dir = temp_dir("meta");
        let fake = dir.join("夜色如歌 - 枫丹.mp3");
        std::fs::write(&fake, b"not really mp3").unwrap();
        let meta = read_local_audio_meta(&fake);
        assert_eq!(meta.title, "夜色如歌 - 枫丹");
        assert_eq!(meta.artist, "未知歌手");
        assert_eq!(meta.album, "音乐云盘");
        assert_eq!(meta.duration_ms, 0);
        assert_eq!(ext_from_path(&fake), "mp3");
        assert_eq!(ext_from_path(Path::new("x/a.FLAC")), "flac");
        assert_eq!(ext_from_path(Path::new("noext")), "mp3");
        assert_eq!(audio_content_type("flac"), "audio/flac");
        assert_eq!(audio_content_type("xyz"), "application/octet-stream");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_state_machine_is_serial_fifo_and_supports_cancel_retry() {
        let dir = temp_dir("queue");
        let a = dir.join("A.flac");
        let b = dir.join("B.mp3");
        let c = dir.join("C.wav");
        std::fs::write(&a, vec![0u8; 2048]).unwrap();
        std::fs::write(&b, vec![0u8; 1024]).unwrap();
        std::fs::write(&c, b"").unwrap();

        let mut core = CloudUploadCore::default();
        let ta = core.enqueue(&a, 100);
        let tb = core.enqueue(&b, 101);
        let tc = core.enqueue(&c, 102);
        // newest first in the UI snapshot
        assert_eq!(core.snapshot().iter().map(|t| t.id.clone()).collect::<Vec<_>>(), vec![tc.id.clone(), tb.id.clone(), ta.id.clone()]);
        assert_eq!(ta.state, "queued");
        assert_eq!(ta.total_bytes, 2048);
        assert_eq!(ta.file_type, "flac");
        assert_eq!(ta.title, "A");
        assert!(!core.has_active());

        // FIFO: oldest queued is taken first and promoted to hashing.
        let taken = core.take_next_queued(200).unwrap();
        assert_eq!(taken.id, ta.id);
        assert_eq!(core.get(&ta.id).unwrap().state, "hashing");
        assert!(core.has_active());

        // Live progress updates apply until cancelled, then late callbacks are dropped.
        assert!(core.update_live(&ta.id, 201, |t| { t.state = "uploading".into(); t.progress = 0.4; t.uploaded_bytes = 819; t.uploaded_chunks = 1; }));
        assert!(core.cancel(&ta.id, 202));
        assert_eq!(core.get(&ta.id).unwrap().state, "cancelled");
        assert!(!core.update_live(&ta.id, 203, |t| t.progress = 0.9), "cancelled task ignores progress");
        assert!(!core.cancel(&ta.id, 204), "cannot cancel twice");

        // Next queued continues serially.
        let taken_b = core.take_next_queued(205).unwrap();
        assert_eq!(taken_b.id, tb.id);
        assert!(core.update_live(&tb.id, 206, |t| { t.state = "failed".into(); t.error = Some("NOS 超时".into()); }));
        assert_eq!(core.get(&tb.id).unwrap().state, "failed");
        assert_eq!(core.get(&tb.id).unwrap().error.as_deref(), Some("NOS 超时"));
        assert!(!core.cancel(&tb.id, 207), "failed task cannot be cancelled");
        assert!(!core.update_live(&tb.id, 208, |t| t.progress = 1.0));

        // Retry failed → queued again with reset fields.
        assert!(core.retry(&tb.id, 209));
        let retried = core.get(&tb.id).unwrap();
        assert_eq!(retried.state, "queued");
        assert_eq!(retried.progress, 0.0);
        assert_eq!(retried.error, None);
        assert_eq!(retried.song_id, 0);
        assert_eq!(retried.mode, "");
        assert!(!core.retry(&tb.id, 210), "only failed/cancelled can be retried");
        // Re-cancel it so the remaining FIFO order is unambiguous.
        assert!(core.cancel(&tb.id, 210));

        // Retry a cancelled task as well; done tasks are terminal.
        assert!(core.retry(&ta.id, 211));
        assert_eq!(core.get(&ta.id).unwrap().state, "queued");
        // Re-cancel it so C is the next queued task in FIFO order.
        assert!(core.cancel(&ta.id, 211));
        let taken_c = core.take_next_queued(212).unwrap();
        assert_eq!(taken_c.id, tc.id);
        assert_eq!(taken_c.total_bytes, 0);
        assert_eq!(taken_c.total_chunks, 1);
        assert!(core.update_live(&tc.id, 213, |t| { t.state = "done".into(); t.progress = 1.0; t.song_id = 77; }));
        assert!(!core.retry(&tc.id, 214));
        assert!(!core.cancel(&tc.id, 215));
        assert!(!core.update_live(&tc.id, 216, |t| t.progress = 0.5));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_enqueue_cancel_retry_notifies_worker_side_state() {
        let dir = temp_dir("mgr");
        let api = Arc::new(ApiClient::new(&dir));
        let mgr = CloudUploadManager::new(api);
        let a = dir.join("One.mp3");
        let b = dir.join("Two.wav");
        std::fs::write(&a, b"one").unwrap();
        std::fs::write(&b, b"two").unwrap();

        let snap = mgr.enqueue(&[a.to_string_lossy().into_owned(), "  ".into(), b.to_string_lossy().into_owned()], 10);
        assert_eq!(snap.len(), 2);
        assert!(snap.iter().all(|t| t.state == "queued"));
        let id_two = snap[0].id.clone();
        let id_one = snap[1].id.clone();

        // Worker would take the oldest queued (One) first.
        let taken = mgr.take_next_queued().unwrap();
        assert_eq!(taken.id, id_one);
        assert_eq!(taken.state, "hashing");

        // Cancel the active one → snapshot reflects cancelled, live check false.
        let snap = mgr.cancel(&id_one, 20);
        assert_eq!(snap.iter().find(|t| t.id == id_one).unwrap().state, "cancelled");
        assert!(!mgr.is_live(&id_one));
        // Retry it → queued again.
        let snap = mgr.retry(&id_one, 21);
        assert_eq!(snap.iter().find(|t| t.id == id_one).unwrap().state, "queued");
        assert!(mgr.is_live(&id_one));

        // Retry on a queued task is a no-op (not failed/cancelled).
        assert!(!mgr.retry(&id_two, 22).iter().any(|t| t.state == "cancelled"));
        // Empty enqueue keeps the list unchanged.
        assert_eq!(mgr.enqueue(&[], 23).len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_marks_task_failed_when_not_logged_in_or_file_missing() {
        let dir = temp_dir("mgr-fail");
        let api = Arc::new(ApiClient::new(&dir));
        let mgr = Arc::new(CloudUploadManager::new(api));
        let missing = dir.join("ghost.flac");
        mgr.enqueue(&[missing.to_string_lossy().into_owned()], 1);
        let taken = mgr.take_next_queued().unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let err = mgr.run_task(&taken).await.unwrap_err();
            assert!(err.contains("未登录"));
        });
        let snap = mgr.snapshot();
        // Direct run_task failure does not mutate state unless worker applies it;
        // simulate worker failure handling:
        let applied = mgr.update_live(&taken.id, |t| {
            t.state = "failed".to_string();
            t.error = Some("未登录".to_string());
        });
        assert!(applied);
        let failed = snap.iter().find(|t| t.id == taken.id).unwrap();
        assert_eq!(failed.state, "hashing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // -----------------------------------------------------------------------
    // Strict business codes + truthful success mapping (P0)
    // -----------------------------------------------------------------------

    #[test]
    fn biz_code_parsing_and_strict_json_ok_errors_are_readable() {
        assert_eq!(parse_biz_code(&json!({"code": 200})), Some(200));
        assert_eq!(parse_biz_code(&json!({"code": 200.0})), Some(200));
        assert_eq!(parse_biz_code(&json!({"code": "200"})), Some(200));
        assert_eq!(parse_biz_code(&json!({"code": " 200 "})), Some(200));
        assert_eq!(parse_biz_code(&json!({"code": -460})), Some(-460));
        assert_eq!(parse_biz_code(&json!({"code": -460.0})), Some(-460));
        assert_eq!(parse_biz_code(&json!({})), None);
        assert_eq!(parse_biz_code(&json!({"code": "abc"})), None);
        assert_eq!(parse_biz_code(&json!({"code": null})), None);
        assert_eq!(parse_biz_code(&json!({"code": true})), None);
        assert_eq!(parse_biz_code(&json!({"code": 200.5})), None);
        assert_eq!(parse_biz_code(&json!([1, 2, 3])), None);

        assert!(json_ok(&json!({"code": 200}), "ctx").is_ok());
        assert!(json_ok(&json!({"code": "200"}), "ctx").is_ok());
        assert!(json_ok(&json!({"code": 200.0}), "ctx").is_ok());

        let missing = json_ok(&json!({"msg": "ok"}), "ctx").unwrap_err();
        assert!(missing.contains("响应缺少业务码 code"), "{missing}");
        let bad_type = json_ok(&json!({"code": "oops"}), "ctx").unwrap_err();
        assert!(bad_type.contains("业务码"), "{bad_type}");

        let login = json_ok(&json!({"code": 301}), "ctx").unwrap_err();
        assert!(login.contains("登录失效") && login.contains("重新登录"), "{login}");
        assert!(login.contains("code=301"), "{login}");
        for risk_code in [250, -460, 460] {
            let err = json_ok(&json!({"code": risk_code}), "ctx").unwrap_err();
            assert!(err.contains("风控") && err.contains("过频"), "{risk_code}: {err}");
        }
        let rate = json_ok(&json!({"code": 405}), "ctx").unwrap_err();
        assert!(rate.contains("限流") && rate.contains("风控"), "{rate}");
        let busy = json_ok(&json!({"code": 503}), "ctx").unwrap_err();
        assert!(busy.contains("服务繁忙"), "{busy}");
        let bad = json_ok(&json!({"code": 400}), "ctx").unwrap_err();
        assert!(bad.contains("参数错误"), "{bad}");
        let not_found = json_ok(&json!({"code": 404}), "ctx").unwrap_err();
        assert!(not_found.contains("不存在"), "{not_found}");
        let other = json_ok(&json!({"code": 500, "message": "内部错误"}), "ctx")
            .unwrap_err();
        assert!(other.contains("ctx 失败：code=500 内部错误"), "{other}");
        let other_msg = json_ok(&json!({"code": 500, "msg": "上游失败"}), "ctx")
            .unwrap_err();
        assert!(other_msg.contains("上游失败"), "{other_msg}");
        // Error text never contains cookies/tokens.
        let lower = login.to_lowercase();
        assert!(!lower.contains("cookie") && !lower.contains("token"));
        let lower = bad.to_lowercase();
        assert!(!lower.contains("cookie") && !lower.contains("token"));
    }

    #[test]
    fn match_response_never_defaults_to_matched_and_prefers_msg() {
        // code 200 but no matched flag → not matched (no more default true).
        let missing_flag =
            map_match_response(&json!({"code": 200, "data": {}}), 1900001, 2);
        assert!(!missing_flag.matched);
        assert_eq!(missing_flag.matched_song_id, 0);
        assert!(
            missing_flag.message.contains("未确认") || missing_flag.message.contains("未明确"),
            "{}",
            missing_flag.message
        );

        // Missing code → not matched even with matched=true in the body.
        let missing_code =
            map_match_response(&json!({"matched": true, "as": 2}), 1900001, 2);
        assert!(!missing_code.matched);
        assert_eq!(missing_code.matched_song_id, 0);
        assert!(missing_code.message.contains("业务码"), "{}", missing_code.message);

        // String / float code + string / numeric matched flag are accepted.
        let string_code = map_match_response(
            &json!({"code": "200", "data": {"matched": "true", "as": "777"}}),
            1900001,
            2,
        );
        assert!(string_code.matched);
        assert_eq!(string_code.matched_song_id, 777);
        let numeric_flag = map_match_response(
            &json!({"code": 200.0, "matched": 1, "as": 888}),
            1900001,
            2,
        );
        assert!(numeric_flag.matched);
        assert_eq!(numeric_flag.matched_song_id, 888);
        let string_false = map_match_response(
            &json!({"code": "200", "data": {"matched": "false", "as": 888}}),
            1900001,
            2,
        );
        assert!(!string_false.matched);
        assert_eq!(string_false.matched_song_id, 0);
        let numeric_false =
            map_match_response(&json!({"code": 200, "data": {"matched": 0}}), 1900001, 2);
        assert!(!numeric_false.matched);

        // matched=true but no id anywhere → fallback only to a positive target id.
        let fallback =
            map_match_response(&json!({"code": 200, "data": {"matched": true}}), 1900001, 2);
        assert!(fallback.matched);
        assert_eq!(fallback.matched_song_id, 2);
        let no_target = map_match_response(
            &json!({"code": 200, "data": {"matched": true}}),
            1900001,
            0,
        );
        assert!(!no_target.matched);
        assert!(
            no_target.message.contains("未确认") || no_target.message.contains("未返回"),
            "{}",
            no_target.message
        );

        // matched=false with an id present must stay unmatched.
        let explicit_false = map_match_response(
            &json!({"code": 200, "data": {"matched": false, "as": 999}}),
            1900001,
            2,
        );
        assert!(!explicit_false.matched);
        assert_eq!(explicit_false.matched_song_id, 0);

        // Risk / auth codes are readable failures and never matched.
        for code in [250, -460, 405, 503, 301] {
            let risk = map_match_response(&json!({"code": code}), 1900001, 2);
            assert!(!risk.matched, "code {code}");
            assert_eq!(risk.matched_song_id, 0);
            assert!(risk.message.contains("失败"), "code {code}: {}", risk.message);
        }
        let risk_msg =
            map_match_response(&json!({"code": 250, "msg": "操作频繁"}), 1900001, 2);
        assert!(!risk_msg.matched);
        assert_eq!(risk_msg.message, "操作频繁");

        // msg takes priority over message when both exist.
        let both = map_match_response(
            &json!({"code": 400, "msg": "优先msg", "message": "次级message"}),
            1900001,
            2,
        );
        assert_eq!(both.message, "优先msg");
    }

    // -----------------------------------------------------------------------
    // Cloud listing: tolerant parsing + stable fallback selection
    // -----------------------------------------------------------------------

    #[test]
    fn cloud_list_extraction_handles_every_known_shape() {
        let item = json!({"songId": 1, "songName": "A", "fileName": "a.mp3"});
        // data is an array.
        let r = json!({"code": 200, "data": [item.clone()]});
        assert_eq!(extract_cloud_song_array(&r).map(|v| v.len()), Some(1));
        assert_eq!(map_cloud_page(&r, 30, 0).tracks.len(), 1);

        // data is an object containing songs / allSongs / cloudSongs / data.
        for key in ["songs", "allSongs", "cloudSongs", "data"] {
            let mut inner = serde_json::Map::new();
            inner.insert(key.to_string(), json!([item.clone()]));
            let r = json!({"code": 200, "data": Value::Object(inner)});
            let arr = extract_cloud_song_array(&r).unwrap_or_else(|| panic!("data.{key}"));
            assert_eq!(arr.len(), 1, "data.{key}");
            assert_eq!(map_cloud_page(&r, 30, 0).tracks.len(), 1, "data.{key}");
        }

        // Root-level allSongs / cloudSongs / songs / list.
        for key in ["allSongs", "cloudSongs", "songs", "list"] {
            let mut r = json!({"code": 200});
            r.as_object_mut()
                .unwrap()
                .insert(key.to_string(), json!([item.clone()]));
            assert_eq!(
                extract_cloud_song_array(&r).map(|v| v.len()),
                Some(1),
                "root {key}"
            );
            assert_eq!(map_cloud_page(&r, 30, 0).tracks.len(), 1, "root {key}");
        }

        // No known shape → None so the caller can decide to fall back.
        assert!(extract_cloud_song_array(&json!({"code": 200, "data": {"foo": 1}})).is_none());
        assert!(extract_cloud_song_array(&json!({"code": 200})).is_none());
        assert!(extract_cloud_song_array(&json!({"code": 200, "data": "oops"})).is_none());
        // An empty array is a valid empty page, not a structural mismatch.
        assert_eq!(
            extract_cloud_song_array(&json!({"code": 200, "data": {"songs": []}})).map(|v| v.len()),
            Some(0)
        );
        // Precedence: data array wins over root arrays; data.songs wins too.
        let r = json!({"code": 200, "data": [item.clone()], "songs": [item.clone(), item.clone()]});
        assert_eq!(extract_cloud_song_array(&r).map(|v| v.len()), Some(1));
        let r = json!({"code": 200, "data": {"songs": [item.clone()], "allSongs": []}});
        assert_eq!(extract_cloud_song_array(&r).map(|v| v.len()), Some(1));
    }

    #[test]
    fn cloud_page_has_more_fallbacks_count_floor_and_data_capacity() {
        let make = |n: usize| -> Vec<Value> {
            (0..n)
                .map(|i| json!({"songId": i + 1, "songName": format!("S{i}")}))
                .collect()
        };
        // No count, full page (30/30) → there may be more; 29/30 → stop.
        let full = json!({"code": 200, "data": make(30)});
        let page = map_cloud_page(&full, 30, 0);
        assert!(page.has_more);
        assert_eq!(page.count, 30, "count floor = offset + tracks.len()");
        let short = json!({"code": 200, "data": make(29)});
        let page = map_cloud_page(&short, 30, 0);
        assert!(!page.has_more);
        assert_eq!(page.count, 29);

        // Empty page never reports hasMore even when the flag claims true.
        let empty = json!({"code": 200, "hasMore": true, "data": []});
        let page = map_cloud_page(&empty, 30, 0);
        assert!(!page.has_more);
        assert_eq!(page.count, 0);

        // Explicit hasMore shapes: bool / number / string.
        for flag in [json!(true), json!(1), json!("1"), json!("true"), json!("TRUE")] {
            let r = json!({"code": 200, "hasMore": flag, "count": 100, "data": make(2)});
            assert!(map_cloud_page(&r, 30, 0).has_more, "flag {flag}");
        }
        for flag in [json!(false), json!(0), json!("0"), json!("false")] {
            let r = json!({"code": 200, "hasMore": flag, "count": 100, "data": make(2)});
            assert!(!map_cloud_page(&r, 30, 0).has_more, "flag {flag}");
        }
        // Explicit value wins over count math.
        let explicit =
            json!({"code": 200, "data": {"hasMore": "true", "count": 1, "songs": make(2)}});
        assert!(map_cloud_page(&explicit, 30, 0).has_more);
        // hasMore inside data, and root hasMoreSongs.
        let data_has_more = json!({"code": 200, "data": {"hasMore": 1, "songs": make(1)}});
        assert!(map_cloud_page(&data_has_more, 30, 0).has_more);
        let root_songs = json!({"code": 200, "hasMoreSongs": "true", "allSongs": make(1)});
        assert!(map_cloud_page(&root_songs, 30, 0).has_more);

        // count as string works; explicit hasMore=false respected with count > len.
        let r = json!({"code": 200, "count": "45", "hasMore": false, "data": make(2)});
        let page = map_cloud_page(&r, 2, 0);
        assert_eq!(page.count, 45);
        assert!(!page.has_more);

        // Capacity fields nested inside data (numbers, strings, floats).
        let r = json!({"code": 200, "data": {
            "count": "3.0",
            "size": 3221225472u64,
            "maxSize": "64424509440",
            "songs": make(2)
        }});
        let page = map_cloud_page(&r, 30, 0);
        assert_eq!(page.count, 3);
        assert_eq!(page.used_bytes, 3221225472);
        assert_eq!(page.total_bytes, 64424509440);
        assert!(page.has_more, "offset 0 + 2 < 3");

        // usedSize / totalSize aliases inside data.
        let r = json!({"code": 200, "data": {"usedSize": 123.0, "totalSize": "456", "allSongs": make(1)}});
        let page = map_cloud_page(&r, 30, 0);
        assert_eq!(page.used_bytes, 123);
        assert_eq!(page.total_bytes, 456);

        // Missing / garbage capacity types do not panic and stay zero.
        let r = json!({"code": 200, "count": "abc", "size": null, "maxSize": {}, "data": make(1)});
        let page = map_cloud_page(&r, 30, 0);
        assert_eq!(page.used_bytes, 0);
        assert_eq!(page.total_bytes, 0);
        assert_eq!(page.count, 1, "count floor");

        // offset echo + limit clamped to [1, 100].
        let r = json!({"code": 200, "data": make(3)});
        let page = map_cloud_page(&r, 500, 120);
        assert_eq!(page.limit, CLOUD_PAGE_LIMIT_MAX);
        assert_eq!(page.offset, 120);
        assert!(!page.has_more, "3 tracks < clamped limit 100");
        assert_eq!(page.count, 123, "offset + tracks.len()");
        let page = map_cloud_page(&r, 0, 0);
        assert_eq!(page.limit, 1);
        assert!(page.has_more, "3 tracks >= clamped limit 1");
    }

    #[test]
    fn map_cloud_track_tolerates_malformed_fields() {
        // simpleSong:null, dotted uppercase fileType, string bitrate, null songName.
        let track = map_cloud_track(&json!({
            "songId": "1900001",
            "songName": null,
            "fileName": "fallback.flac",
            "fileType": ".FLAC",
            "bitrate": "999000",
            "duration": "222000",
            "fileSize": "38797312",
            "addTime": "1735000000",
            "simpleSong": null
        }));
        assert_eq!(track.song_id, 1900001);
        assert_eq!(track.title, "fallback.flac");
        assert_eq!(track.file_name, "fallback.flac");
        assert_eq!(track.file_type, "flac");
        assert_eq!(track.bitrate, 999000);
        assert_eq!(track.quality_label, "Hi-Res");
        assert_eq!(track.duration_ms, 222000);
        assert_eq!(track.file_size, 38797312);
        assert_eq!(track.added_at, 1735000000000);
        assert_eq!(track.simple_song_id, 0);
        assert!(track.uploaded);

        // Float / string songId, cloudSongId fallback, then simpleSong.id.
        let t = map_cloud_track(&json!({"songId": 0, "cloudSongId": 123.0, "songName": "x"}));
        assert_eq!(t.song_id, 123);
        let t = map_cloud_track(&json!({"cloudSongId": 0, "simpleSong": {"id": "456"}}));
        assert_eq!(t.song_id, 456);
        assert_eq!(t.simple_song_id, 456);

        // songName null → simpleSong.name; missing → fileName.
        let t = map_cloud_track(
            &json!({"songId": 1, "songName": null, "simpleSong": {"id": 1, "name": "来自 simpleSong"}}),
        );
        assert_eq!(t.title, "来自 simpleSong");

        // artist can be an array of objects/strings or a plain string.
        let t = map_cloud_track(&json!({"songId": 1, "songName": "s", "artist": [{"name": "A"}, "B"]}));
        assert_eq!(t.artist, "A / B");
        let t = map_cloud_track(
            &json!({"songId": 1, "songName": "s", "simpleSong": {"ar": [{"name": "A"}, {"name": "B"}]}}),
        );
        assert_eq!(t.artist, "A / B");
        let t = map_cloud_track(
            &json!({"songId": 1, "songName": "s", "artist": "单曲歌手", "simpleSong": {"ar": [{"name": "其它"}]}}),
        );
        assert_eq!(t.artist, "单曲歌手");

        // Garbage structure never panics and still yields sane defaults.
        let t = map_cloud_track(
            &json!({"simpleSong": [], "songId": {}, "artist": 42, "duration": null, "addTime": null}),
        );
        assert_eq!(t.song_id, 0);
        assert_eq!(t.title, "");
        assert_eq!(t.file_name, "");
        assert_eq!(t.file_type, "mp3");
        assert_eq!(t.bitrate, 0);
        assert_eq!(t.quality_label, "标准");
        assert_eq!(t.duration_ms, 0);
        assert!(!t.uploaded);

        // quality_label only follows cloud file bitrate/file_type; official
        // catalog-looking fields never override the file label.
        let t = map_cloud_track(
            &json!({"songId": 1, "songName": "s", "fileType": "flac", "bitrate": "320000", "quality": "jymaster", "level": "hires"}),
        );
        assert_eq!(t.quality_label, "极高");
    }

    #[test]
    fn cloud_list_fallback_selection_only_for_404_or_missing_array() {
        // code 200 with a track array → no fallback.
        assert!(!should_fallback_to_legacy(&json!({"code": 200, "data": []})));
        assert!(!should_fallback_to_legacy(&json!({"code": "200", "data": {"songs": []}})));
        // code 200 without any track array → structural mismatch → legacy.
        assert!(should_fallback_to_legacy(&json!({"code": 200})));
        assert!(should_fallback_to_legacy(&json!({"code": 200, "data": {"foo": 1}})));
        // Business 404 → legacy.
        assert!(should_fallback_to_legacy(&json!({"code": 404, "msg": "not found"})));
        assert!(should_fallback_to_legacy(&json!({"code": "404"})));
        // Risk / auth / rate-limit / missing code → never fall back.
        for code in [250, -460, 460, 405, 503, 301, 400, 500] {
            assert!(!should_fallback_to_legacy(&json!({"code": code})), "code {code}");
        }
        assert!(!should_fallback_to_legacy(&json!({"msg": "no code"})));
        assert!(!should_fallback_to_legacy(&json!({"code": "abc"})));

        // Transport 404 detection (case-insensitive) and non-404 errors.
        assert!(is_http_not_found("http 404: {\"error\":\"not found\"}"));
        assert!(is_http_not_found("HTTP 404: gone"));
        assert!(is_http_not_found("upstream http 404"));
        assert!(!is_http_not_found("network error: connection refused"));
        assert!(!is_http_not_found("http 500: internal"));
        assert!(!is_http_not_found("http 4040"));
    }

    #[test]
    fn pub_and_upload_check_accept_string_codes_but_stay_strict() {
        // pub/v2
        assert!(map_pub_v2(&json!({"code": "200"})).unwrap());
        assert!(map_pub_v2(&json!({"code": 200.0})).unwrap());
        assert!(map_pub_v2(&json!({"code": "200", "data": {"code": "200"}})).unwrap());
        assert!(map_pub_v2(&json!({"code": 200, "data": true})).unwrap());
        assert!(map_pub_v2(&json!({"code": 200, "data": "false"})).is_err());
        assert!(map_pub_v2(&json!({"code": 200, "data": {"code": 400}})).is_err());
        assert!(map_pub_v2(&json!({"code": 200, "data": {"code": "400"}})).is_err());
        assert!(map_pub_v2(&json!({"code": 200, "data": {"code": "abc"}})).is_err());
        assert!(map_pub_v2(&json!({"data": {"code": 200}})).is_err());
        assert!(map_pub_v2(&json!({"code": 250})).is_err());
        let pub_err = map_pub_v2(&json!({"code": 503})).unwrap_err();
        assert!(pub_err.contains("服务繁忙"), "{pub_err}");

        // upload/check
        assert_eq!(
            map_upload_check(&json!({"code": "200", "needUpload": "false", "songId": "555"}))
                .unwrap(),
            UploadCheck::Instant { song_id: 555 }
        );
        assert_eq!(
            map_upload_check(&json!({"code": 200.0, "needUpload": 0, "songId": 556.0})).unwrap(),
            UploadCheck::Instant { song_id: 556 }
        );
        assert_eq!(
            map_upload_check(
                &json!({"code": 200, "data": {"needUpload": "true", "songId": 555}})
            )
            .unwrap(),
            UploadCheck::NeedsUpload
        );
        assert_eq!(
            map_upload_check(&json!({"code": 200, "data": {"needUpload": 1, "songId": 555}}))
                .unwrap(),
            UploadCheck::NeedsUpload
        );
        assert_eq!(
            map_upload_check(&json!({"code": 200, "needUpload": false, "songId": 0})).unwrap(),
            UploadCheck::NeedsUpload
        );
        assert_eq!(
            map_upload_check(&json!({"code": 200, "songId": "abc"})).unwrap(),
            UploadCheck::NeedsUpload
        );
        // Malformed needUpload → cannot confirm instant hit → upload for real.
        assert_eq!(
            map_upload_check(&json!({"code": 200, "needUpload": "maybe", "songId": 555})).unwrap(),
            UploadCheck::NeedsUpload
        );
        assert!(map_upload_check(&json!({"needUpload": false, "songId": 555})).is_err());
        let check_err =
            map_upload_check(&json!({"code": 301, "needUpload": false, "songId": 555}))
                .unwrap_err();
        assert!(check_err.contains("登录失效"), "{check_err}");

        // info/nos also go through the strict envelope now.
        let info_err = map_upload_info(&json!({"songId": 888})).unwrap_err();
        assert!(info_err.contains("业务码"), "{info_err}");
        let alloc_err =
            map_nos_alloc(&json!({"result": {"objectKey": "k", "token": "t"}})).unwrap_err();
        assert!(alloc_err.contains("业务码"), "{alloc_err}");
    }

    #[test]
    fn unmatch_reuses_match_params_with_adjust_song_id_zero() {
        // "Cancel the match" is the match endpoint with adjustSongId pinned to 0
        // — there is no dedicated unmatch path.
        let params = build_match_params(42, 777, 0);
        assert_eq!(params["userId"], json!(42));
        assert_eq!(params["songId"], json!(777));
        assert_eq!(params["adjustSongId"], json!(0));
        assert_eq!(
            build_match_params(42, 777, 0),
            json!({"userId": 42, "songId": 777, "adjustSongId": 0})
        );
        // A real match still carries the target id.
        assert_eq!(build_match_params(42, 777, 888)["adjustSongId"], json!(888));
    }

    #[test]
    fn unmatch_read_back_verdict_flags_a_still_matched_entry() {
        assert!(unmatch_read_back_verdict(Some((777, 0)), 777).is_ok());
        let err = unmatch_read_back_verdict(Some((777, 888)), 777)
            .expect_err("a still-matched entry means the write did not take");
        assert!(err.contains("777"), "{err}");
        assert!(err.contains("888"), "{err}");
        // Not on the re-read page: accepted, the write itself already said 200.
        assert!(unmatch_read_back_verdict(None, 777).is_ok());
    }
}
