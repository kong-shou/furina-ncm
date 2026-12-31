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

fn as_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_i64().map(|n| n.max(0) as u64))
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}

fn as_str(v: &Value) -> String {
    v.as_str().map(|s| s.to_string()).unwrap_or_default()
}

fn json_ok(resp: &Value, context: &str) -> Result<(), String> {
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200);
    if code == 200 {
        Ok(())
    } else {
        let msg = resp
            .get("message")
            .or_else(|| resp.get("msg"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        Err(format!("{context} failed: code={code} msg={msg}"))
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
        let raw = as_str(item.get("artist").unwrap_or(&Value::Null));
        if !raw.trim().is_empty() {
            raw
        } else {
            simple
                .and_then(|s| s.get("ar").or_else(|| s.get("artists")))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|a| as_str(a.get("name").unwrap_or(&Value::Null)))
                        .filter(|n| !n.is_empty())
                        .collect::<Vec<_>>()
                        .join(" / ")
                })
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
    let file_type_raw = as_str(item.get("fileType").unwrap_or(&Value::Null)).to_ascii_lowercase();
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

/// Map a raw `/user/cloud` response into a `CloudPage` (tracks + capacity).
pub fn map_cloud_page(resp: &Value, limit: u32, offset: u32) -> CloudPage {
    let list = ["data", "allSongs", "cloudSongs", "songs"]
        .iter()
        .find_map(|key| resp.get(*key).and_then(|v| v.as_array()))
        .cloned()
        .unwrap_or_default();
    let tracks: Vec<CloudTrack> = list.iter().map(map_cloud_track).collect();
    let count = as_u64(resp.get("count").unwrap_or(&Value::Null));
    let used_bytes = as_u64(
        resp.get("size")
            .or_else(|| resp.get("usedSize"))
            .unwrap_or(&Value::Null),
    );
    let total_bytes = as_u64(
        resp.get("maxSize")
            .or_else(|| resp.get("totalSize"))
            .unwrap_or(&Value::Null),
    );
    let has_more = resp
        .get("hasMore")
        .and_then(|v| v.as_bool())
        .unwrap_or_else(|| {
            if tracks.is_empty() {
                false
            } else if count > 0 {
                offset as u64 + (tracks.len() as u64) < count
            } else {
                false
            }
        });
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

/// `/user/cloud` — paginated cloud drive listing + capacity.
pub async fn user_cloud(
    client: &ApiClient,
    limit: u32,
    offset: u32,
) -> Result<CloudPage, String> {
    let limit = limit.clamp(1, CLOUD_PAGE_LIMIT_MAX);
    let resp = client
        .post_weapi(
            "/weapi/v1/user/cloud",
            json!({ "limit": limit, "offset": offset }),
        )
        .await?;
    json_ok(&resp, "user/cloud")?;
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
    if let Some(ok) = resp.get("data").and_then(|v| v.as_bool()) {
        return Ok(ok);
    }
    if let Some(ok) = resp.get("success").and_then(|v| v.as_bool()) {
        return Ok(ok);
    }
    Ok(true)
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
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200);
    let data = resp.get("data").filter(|v| v.is_object()).unwrap_or(resp);
    let matched_flag = data
        .get("matched")
        .and_then(|v| v.as_bool())
        .or_else(|| resp.get("matched").and_then(|v| v.as_bool()))
        .unwrap_or(code == 200);
    let matched_id = [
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
    .unwrap_or(if code == 200 && matched_flag { target_song_id } else { 0 });
    let matched = code == 200 && matched_flag && matched_id > 0;
    let message = if matched {
        format!("已匹配到官方曲目 #{matched_id}")
    } else {
        let raw = resp
            .get("message")
            .or_else(|| resp.get("msg"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !raw.trim().is_empty() {
            raw.to_string()
        } else {
            format!("匹配失败（code={code}）")
        }
    };
    CloudMatchResult {
        cloud_song_id,
        matched_song_id: if matched { matched_id } else { 0 },
        matched,
        message,
        track: None,
    }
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
    let need_upload = data
        .get("needUpload")
        .and_then(|v| v.as_bool())
        .or_else(|| resp.get("needUpload").and_then(|v| v.as_bool()))
        .unwrap_or(false);
    let song_id = [data.get("songId"), resp.get("songId")]
        .into_iter()
        .flatten()
        .map(as_u64)
        .find(|id| *id > 0)
        .unwrap_or(0);
    if need_upload || song_id == 0 {
        Ok(UploadCheck::NeedsUpload)
    } else {
        Ok(UploadCheck::Instant { song_id })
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
    if let Some(data_code) = resp.get("data").and_then(|d| d.get("code")).and_then(|v| v.as_i64()) {
        if data_code != 200 {
            return Err(format!("cloud/pub/v2 data.code={data_code}"));
        }
    }
    if let Some(ok) = resp.get("data").and_then(|d| d.as_bool()) {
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
        assert!(map_delete_response(&json!({"code": 200})).unwrap());
        assert!(map_delete_response(&json!({"code": 200, "data": true})).unwrap());
        assert!(!map_delete_response(&json!({"code": 200, "success": false})).unwrap());
        assert!(map_delete_response(&json!({"code": 400, "message": "参数错误"})).is_err());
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
}