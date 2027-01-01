//! M2 offline download IPC commands: enqueue, list, cancel, retry, remove,
//! plus local NetEase `.ncm` decryption / conversion.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;
use tauri::State;

use crate::api::models::{DownloadTask, Track, QUALITY_LEVELS};
use crate::download::manager::{DownloadManager, DownloadSpec};
use crate::download::{duplicates, local_library, ncm_decrypt, tagger};
use crate::state::AppState;
use crate::storage::db::{Db, DownloadRow};
use crate::storage::playlist_backup::{
    self, BackupFormat, ParsedBackup, PlaylistBackupTrack,
};
use crate::storage::settings::resolve_download_dir;

const UNKNOWN_ARTIST: &str = "未知歌手";

#[tauri::command(async)]
pub fn download_enqueue(
    state: State<'_, AppState>,
    manager: State<'_, Arc<DownloadManager>>,
    tracks: Vec<Track>,
    quality: Option<String>,
) -> Vec<DownloadTask> {
    let settings = state.settings();
    manager.set_dir(resolve_download_dir(&settings));
    let quality = quality
        .filter(|q| QUALITY_LEVELS.contains(&q.as_str()))
        .unwrap_or(settings.quality);
    let specs: Vec<DownloadSpec> = tracks
        .iter()
        .map(|t| DownloadSpec::from_track(t, &quality))
        .collect();
    manager.enqueue(specs)
}

#[tauri::command(async)]
pub fn download_list(manager: State<'_, Arc<DownloadManager>>) -> Vec<DownloadTask> {
    manager.snapshot()
}

#[tauri::command(async)]
pub fn download_cancel(
    manager: State<'_, Arc<DownloadManager>>,
    track_id: u64,
) -> Vec<DownloadTask> {
    manager.cancel(track_id)
}

#[tauri::command(async)]
pub fn download_retry(
    manager: State<'_, Arc<DownloadManager>>,
    track_id: u64,
) -> Vec<DownloadTask> {
    manager.retry(track_id)
}

#[tauri::command(async)]
pub fn download_remove(
    manager: State<'_, Arc<DownloadManager>>,
    track_id: u64,
) -> Vec<DownloadTask> {
    manager.remove(track_id)
}

/// Remove many offline tasks in one IPC call (single DB transaction, single
/// in-memory queue pass, single scan-index rewrite).
#[tauri::command(async)]
pub fn download_remove_many(
    manager: State<'_, Arc<DownloadManager>>,
    track_ids: Vec<u64>,
) -> Vec<DownloadTask> {
    manager.remove_many(&track_ids)
}

// ---------------------------------------------------------------------------
// Local NetEase `.ncm` decryption / conversion
// ---------------------------------------------------------------------------

/// Per-file outcome of an `.ncm` conversion batch (`status`: ok / skipped / failed).
#[derive(Debug, Clone, Serialize)]
pub struct NcmItemOutcome {
    pub path: String,
    pub title: String,
    pub output_path: String,
    pub track_id: u64,
    pub status: String,
    pub reason: String,
}

/// Aggregate result of a batch conversion, consumed by the Downloads view.
#[derive(Debug, Clone, Serialize)]
pub struct NcmBatchOutcome {
    pub converted: usize,
    pub skipped: usize,
    pub failed: usize,
    pub items: Vec<NcmItemOutcome>,
}

impl NcmBatchOutcome {
    fn empty() -> Self {
        Self {
            converted: 0,
            skipped: 0,
            failed: 0,
            items: Vec::new(),
        }
    }
}

fn skipped_item(raw: &str, title: String, reason: &str) -> NcmItemOutcome {
    NcmItemOutcome {
        path: raw.to_string(),
        title,
        output_path: String::new(),
        track_id: 0,
        status: "skipped".to_string(),
        reason: reason.to_string(),
    }
}

fn convert_ncm_batch_inner(
    db: &Db,
    out_dir: &Path,
    paths: &[String],
    on_converted: &dyn Fn(&DownloadRow),
) -> NcmBatchOutcome {
    let mut outcome = NcmBatchOutcome::empty();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            outcome.skipped += 1;
            outcome.items.push(skipped_item(raw, String::new(), "路径为空"));
            continue;
        }
        let path = Path::new(trimmed);
        let fallback_title = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let is_ncm = path
            .extension()
            .map(|ext| ext.eq_ignore_ascii_case("ncm"))
            .unwrap_or(false);
        if !is_ncm {
            outcome.skipped += 1;
            outcome
                .items
                .push(skipped_item(raw, fallback_title, "不是 .ncm 文件"));
            continue;
        }
        let dedupe_key = trimmed.replace('\\', "/").to_lowercase();
        if !seen.insert(dedupe_key) {
            outcome.skipped += 1;
            outcome
                .items
                .push(skipped_item(raw, fallback_title, "重复文件已跳过"));
            continue;
        }
        if !path.is_file() {
            outcome.failed += 1;
            outcome.items.push(NcmItemOutcome {
                path: raw.clone(),
                title: fallback_title,
                output_path: String::new(),
                track_id: 0,
                status: "failed".to_string(),
                reason: "文件不存在或无法访问".to_string(),
            });
            continue;
        }
        match ncm_decrypt::convert_ncm_file(db, path, out_dir) {
            Ok(converted) => {
                outcome.converted += 1;
                on_converted(&converted.row);
                outcome.items.push(NcmItemOutcome {
                    path: raw.clone(),
                    title: converted.title,
                    output_path: converted.output_path,
                    track_id: converted.track_id,
                    status: "ok".to_string(),
                    reason: String::new(),
                });
            }
            Err(err) => {
                outcome.failed += 1;
                outcome.items.push(NcmItemOutcome {
                    path: raw.clone(),
                    title: fallback_title,
                    output_path: String::new(),
                    track_id: 0,
                    status: "failed".to_string(),
                    reason: err,
                });
            }
        }
    }
    outcome
}

/// Pure batch conversion helper (unit-testable without Tauri state).
pub fn convert_ncm_paths(db: &Db, out_dir: &Path, paths: &[String]) -> NcmBatchOutcome {
    convert_ncm_batch_inner(db, out_dir, paths, &|_| {})
}

/// Native multi-select dialog restricted to NetEase `.ncm` containers.
/// Returns absolute paths (empty when the user cancels).
#[tauri::command]
pub fn ncm_pick_files() -> Vec<String> {
    #[cfg(windows)]
    {
        win_dialog::pick_ncm_files()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Decrypt the picked `.ncm` files into the configured download directory,
/// tag them, register them in `furina.db` + the resident download queue.
#[tauri::command]
pub async fn ncm_convert_files(
    state: State<'_, AppState>,
    manager: State<'_, Arc<DownloadManager>>,
    paths: Vec<String>,
) -> Result<NcmBatchOutcome, String> {
    let settings = state.settings();
    let out_dir = resolve_download_dir(&settings);
    let db = state.db.clone();
    let manager = manager.inner().clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let outcome = convert_ncm_batch_inner(&db, &out_dir, &paths, &|row| {
            manager.register_completed(row);
        });
        let _ = tx.send(outcome);
    });
    rx.await.map_err(|_| "NCM 转换任务意外中断".to_string())
}

// ---------------------------------------------------------------------------
// Phase 20 — local music folder scan, offline tag editing, duplicate cleanup
// and playlist backup export / restore.
// ---------------------------------------------------------------------------

/// Preview payload returned after picking a local cover image.
#[derive(Debug, Clone, Serialize)]
pub struct CoverPick {
    pub path: String,
    pub file_name: String,
    pub mime: String,
    pub size_bytes: u64,
    pub data_url: String,
}

/// Complete tag view of one offline track for the tag editor modal.
#[derive(Debug, Clone, Serialize)]
pub struct OfflineTagsView {
    pub track_id: u64,
    pub path: String,
    pub file_exists: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub track_number: Option<u32>,
    pub has_lyrics: bool,
    pub duration_ms: u64,
    pub bitrate_kbps: u32,
    pub format: String,
    pub quality_label: String,
    pub cover_mime: String,
    pub cover_data_url: String,
    pub is_local_scan: bool,
    pub bytes: u64,
}

fn build_offline_tags_view(row: &DownloadRow) -> OfflineTagsView {
    let path = Path::new(&row.path);
    let file_exists = path.is_file();
    let ext = local_library::supported_audio_ext(path).unwrap_or_default();
    let probe = if file_exists {
        Some(local_library::probe_audio_file(path, &ext))
    } else {
        None
    };
    let tags = if file_exists {
        tagger::read_tags(path).ok()
    } else {
        None
    };
    let mut title = row.title.clone();
    let mut artist = row.artist.clone();
    let mut album = row.album.clone();
    let mut album_artist = String::new();
    let mut track_number = None;
    let mut cover_mime = String::new();
    let mut cover_data_url = String::new();
    let mut has_lyrics = probe.as_ref().map(|p| p.has_lyrics).unwrap_or(false);
    if let Some(t) = tags.as_ref() {
        if !t.title.trim().is_empty() {
            title = t.title.clone();
        }
        if !t.artist.trim().is_empty() {
            artist = t.artist.clone();
        }
        album = t.album.clone();
        album_artist = t.album_artist.clone();
        track_number = t.track_number;
        if t.lyrics.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            has_lyrics = true;
        }
        if let Some(cover) = t.cover.as_ref() {
            cover_mime = cover.mime.clone();
            cover_data_url = format!("data:{};base64,{}", cover.mime, B64.encode(&cover.bytes));
        }
    } else if !file_exists {
        album_artist = row.artist.clone();
    }
    if title.trim().is_empty() {
        title = row.title.clone();
    }
    if artist.trim().is_empty() {
        artist = if row.artist.trim().is_empty() {
            UNKNOWN_ARTIST.to_string()
        } else {
            row.artist.clone()
        };
    }
    let bytes = if file_exists {
        std::fs::metadata(path).map(|m| m.len()).unwrap_or(row.bytes)
    } else {
        row.bytes
    };
    OfflineTagsView {
        track_id: row.track_id,
        path: row.path.clone(),
        file_exists,
        title,
        artist,
        album,
        album_artist,
        track_number,
        has_lyrics,
        duration_ms: probe.as_ref().map(|p| p.duration_ms).unwrap_or(0),
        bitrate_kbps: probe.as_ref().map(|p| p.bitrate_kbps).unwrap_or(0),
        format: probe
            .as_ref()
            .map(|p| p.format.clone())
            .filter(|f| !f.is_empty())
            .unwrap_or(ext),
        quality_label: row.quality.clone(),
        cover_mime,
        cover_data_url,
        is_local_scan: row.origin == local_library::ORIGIN_LOCAL_SCAN,
        bytes,
    }
}

/// Native folder picker (`IFileOpenDialog` + `FOS_PICKFOLDERS`); `None` on cancel.
#[tauri::command]
pub fn local_pick_folder() -> Option<String> {
    #[cfg(windows)]
    {
        win_dialog::pick_folder()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Recursively scan a local music folder into the offline library (incremental).
#[tauri::command]
pub async fn local_scan_folder(
    state: State<'_, AppState>,
    manager: State<'_, Arc<DownloadManager>>,
    dir: String,
) -> Result<local_library::LocalScanOutcome, String> {
    let db = state.db.clone();
    let manager = manager.inner().clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        // The scan merges all rows into the resident queue in one batch lock
        // acquisition after committing a single SQLite transaction.
        let outcome = local_library::scan_folder(&db, Path::new(dir.trim()), &mut |rows| {
            manager.sync_memory_rows(rows);
        });
        if let Ok(outcome) = &outcome {
            for id in &outcome.removed_track_ids {
                manager.forget_task(*id);
            }
        }
        let _ = tx.send(outcome);
    });
    rx.await
        .map_err(|_| "本地目录扫描任务意外中断".to_string())?
}

/// Remembered local scan directories (most recent first).
#[tauri::command]
pub fn local_list_scan_dirs(state: State<'_, AppState>) -> Vec<String> {
    local_library::list_scan_dirs(&state.db)
}

/// Native image picker for a replacement cover (`jpg` / `jpeg` / `png` / `webp`).
#[tauri::command]
pub fn offline_pick_cover_image() -> Result<Option<CoverPick>, String> {
    #[cfg(windows)]
    let picked = win_dialog::pick_cover_image();
    #[cfg(not(windows))]
    let picked: Option<String> = None;
    let Some(path) = picked else {
        return Ok(None);
    };
    let p = Path::new(&path);
    let cover = tagger::read_cover_file(p)?;
    let data_url = format!("data:{};base64,{}", cover.mime, B64.encode(&cover.bytes));
    let file_name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Some(CoverPick {
        path,
        file_name,
        mime: cover.mime,
        size_bytes: cover.bytes.len() as u64,
        data_url,
    }))
}

/// Read the live file tags (plus embedded cover as a data URL) of an offline track.
#[tauri::command]
pub fn offline_read_tags(
    state: State<'_, AppState>,
    track_id: u64,
) -> Result<OfflineTagsView, String> {
    let row = state
        .db
        .get_download(track_id)
        .ok()
        .flatten()
        .ok_or_else(|| "离线曲目不存在".to_string())?;
    Ok(build_offline_tags_view(&row))
}

/// Write edited title / artist / album / optional cover back into the audio file,
/// preserving untouched tags (lyrics etc.), then sync `furina.db` + DownloadManager.
#[tauri::command(async)]
pub fn offline_edit_tags(
    state: State<'_, AppState>,
    manager: State<'_, Arc<DownloadManager>>,
    track_id: u64,
    title: String,
    artist: String,
    album: String,
    cover_path: Option<String>,
) -> Result<OfflineTagsView, String> {
    let row = state
        .db
        .get_download(track_id)
        .ok()
        .flatten()
        .ok_or_else(|| "离线曲目不存在".to_string())?;
    if row.state != "done" {
        return Err("仅已就绪的离线曲目支持编辑标签".to_string());
    }
    let path = Path::new(&row.path);
    if !path.is_file() {
        return Err("本地音频文件不存在或已被移动，无法回写标签".to_string());
    }
    let cover = cover_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let written = tagger::update_tags(path, &title, &artist, &album, cover)?;
    let new_size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(row.bytes);
    let mut updated = row.clone();
    updated.title = written.title.clone();
    updated.artist = if written.artist.trim().is_empty() {
        UNKNOWN_ARTIST.to_string()
    } else {
        written.artist.clone()
    };
    updated.album = written.album.clone();
    updated.bytes = new_size;
    updated.total_bytes = new_size;
    updated.state = "done".to_string();
    updated.progress = 1.0;
    updated.error = String::new();
    // Refresh the offline list thumbnail when the embedded artwork changed (or
    // when a previously cover-less local file now carries one). Storing the
    // image in the shared cover cache avoids embedding big data URLs in SQLite.
    if let Some(art) = written.cover.as_ref() {
        if cover.is_some() || updated.cover_url.trim().is_empty() {
            if let Ok((url, _)) = state.covers.store_local_cover(track_id, &art.bytes) {
                updated.cover_url = url;
            }
        }
    }
    manager.update_completed_in_place(&updated);
    Ok(build_offline_tags_view(&updated))
}

/// Detect duplicate tracks among ready offline rows and recommend which copy to keep.
/// Runs on a blocking worker thread so per-file `lofty` probing never stalls the
/// main event loop.
#[tauri::command]
pub async fn offline_find_duplicates(
    state: State<'_, AppState>,
) -> Result<duplicates::DuplicateReport, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let rows = db.list_downloads().unwrap_or_default();
        let inputs: Vec<duplicates::DuplicateInput> = rows
            .into_iter()
            .filter(|r| r.state == "done" && !r.path.trim().is_empty())
            .map(|r| {
                let duration_ms = local_library::probe_duration_ms(Path::new(&r.path));
                duplicates::DuplicateInput {
                    track_id: r.track_id,
                    title: r.title,
                    artist: r.artist,
                    album: r.album,
                    path: r.path,
                    quality: r.quality,
                    bytes: r.bytes,
                    duration_ms,
                    origin: r.origin,
                }
            })
            .collect();
        duplicates::find_duplicate_groups(&inputs)
    })
    .await
    .map_err(|e| format!("查重任务失败：{e}"))
}

fn build_backup_tracks(db: &Db, tracks: &[Track]) -> Vec<PlaylistBackupTrack> {
    let downloads: HashMap<u64, DownloadRow> = db
        .list_downloads()
        .unwrap_or_default()
        .into_iter()
        .map(|r| (r.track_id, r))
        .collect();
    tracks
        .iter()
        .map(|t| {
            let local_path = downloads
                .get(&t.id)
                .filter(|r| r.state == "done" && Path::new(&r.path).is_file())
                .map(|r| r.path.clone());
            PlaylistBackupTrack {
                id: t.id,
                title: t.title.clone(),
                artist: t.artist.clone(),
                album: t.album.clone(),
                duration_ms: t.duration_ms,
                quality_label: t.quality_label.clone(),
                path: local_path,
            }
        })
        .collect()
}

fn build_backup_content(
    db: &Db,
    name: &str,
    tracks: &[Track],
    format: BackupFormat,
    exported_at: &str,
) -> Result<String, String> {
    if tracks.is_empty() {
        return Err("当前歌单没有可备份的曲目".to_string());
    }
    if tracks.len() > playlist_backup::MAX_BACKUP_TRACKS {
        return Err(format!(
            "歌单曲目超过单次备份上限 {} 首",
            playlist_backup::MAX_BACKUP_TRACKS
        ));
    }
    let backup_tracks = build_backup_tracks(db, tracks);
    match format {
        BackupFormat::Json => {
            playlist_backup::serialize_backup_json(name, exported_at, &backup_tracks)
        }
        BackupFormat::M3u8 => {
            Ok(playlist_backup::serialize_backup_m3u8(name, exported_at, &backup_tracks))
        }
    }
}

/// Export the current playlist as a JSON backup or `#EXTM3U` / `.m3u8` file through
/// the native Win32 save dialog. Returns the written path, or `None` if cancelled.
#[tauri::command]
pub fn playlist_export_backup(
    state: State<'_, AppState>,
    name: String,
    tracks: Vec<Track>,
    format: String,
) -> Result<Option<String>, String> {
    let fmt = BackupFormat::parse(&format)?;
    let exported_at = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z").to_string();
    let content = build_backup_content(&state.db, &name, &tracks, fmt, &exported_at)?;
    let default_name = playlist_backup::default_export_file_name(&name, fmt);
    #[cfg(windows)]
    let picked = win_dialog::pick_save_file(&default_name, fmt);
    #[cfg(not(windows))]
    let picked: Option<String> = None;
    let Some(save_path) = picked else {
        return Ok(None);
    };
    std::fs::write(&save_path, content.as_bytes())
        .map_err(|e| format!("写入备份文件失败：{e}"))?;
    Ok(Some(save_path))
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportedBackupTrack {
    /// Original id carried in the backup (`0` for path-only local entries).
    pub id: u64,
    /// Id to use for playback after resolution.
    pub resolved_track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub quality_label: String,
    pub path: String,
    /// `netease` | `offline` | `local_library` | `local_path` | `missing`
    pub kind: String,
    pub playable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportedPlaylistBackup {
    pub format: String,
    pub source_path: String,
    pub playlist_name: String,
    pub exported_at: String,
    pub version: u32,
    pub tracks: Vec<ImportedBackupTrack>,
    pub skipped: usize,
    pub warnings: Vec<String>,
    pub registered_local: usize,
}

fn resolve_imported_track(
    db: &Db,
    on_registered: &mut dyn FnMut(&DownloadRow),
    base_dir: Option<&Path>,
    track: &PlaylistBackupTrack,
    registered_local: &mut usize,
    warnings: &mut Vec<String>,
) -> ImportedBackupTrack {
    let mut title = track.title.trim().to_string();
    let mut artist = track.artist.trim().to_string();
    let mut album = track.album.trim().to_string();
    let mut duration_ms = track.duration_ms;
    let mut quality_label = track.quality_label.trim().to_string();
    let mut fill_from_row = |row: &DownloadRow| {
        if title.is_empty() {
            title = row.title.clone();
        }
        if artist.is_empty() || artist == UNKNOWN_ARTIST {
            artist = if row.artist.trim().is_empty() {
                UNKNOWN_ARTIST.to_string()
            } else {
                row.artist.clone()
            };
        }
        if album.is_empty() {
            album = row.album.clone();
        }
        if duration_ms == 0 {
            duration_ms = local_library::probe_duration_ms(Path::new(&row.path));
        }
        if quality_label.is_empty() {
            quality_label = row.quality.clone();
        }
    };

    let raw_path = track
        .path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let resolved_path = raw_path.map(|p| {
        let candidate = Path::new(p);
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else if let Some(base) = base_dir {
            base.join(candidate)
        } else {
            candidate.to_path_buf()
        }
    });
    let path_display = resolved_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    if let Some(abs) = resolved_path.as_ref() {
        if abs.is_file() {
            let key = local_library::normalize_path_key(abs);
            let existing_row = db
                .list_downloads()
                .unwrap_or_default()
                .into_iter()
                .find(|r| {
                    r.state == "done"
                        && Path::new(&r.path).is_file()
                        && local_library::normalize_path_key(Path::new(&r.path)) == key
                });
            if let Some(row) = existing_row {
                fill_from_row(&row);
                let kind = if row.origin == local_library::ORIGIN_LOCAL_SCAN {
                    "local_library"
                } else {
                    "offline"
                };
                return ImportedBackupTrack {
                    id: track.id,
                    resolved_track_id: row.track_id,
                    title,
                    artist,
                    album,
                    duration_ms,
                    quality_label,
                    path: row.path,
                    kind: kind.to_string(),
                    playable: true,
                };
            }
            match local_library::register_single_file(db, abs) {
                Ok(row) => {
                    *registered_local += 1;
                    on_registered(&row);
                    fill_from_row(&row);
                    return ImportedBackupTrack {
                        id: track.id,
                        resolved_track_id: row.track_id,
                        title,
                        artist,
                        album,
                        duration_ms,
                        quality_label,
                        path: row.path,
                        kind: "local_library".to_string(),
                        playable: true,
                    };
                }
                Err(err) => {
                    warnings.push(format!(
                        "本地文件无法登记到曲库：{}（{err}）",
                        abs.to_string_lossy()
                    ));
                    return ImportedBackupTrack {
                        id: track.id,
                        resolved_track_id: 0,
                        title: if title.is_empty() {
                            abs.file_stem()
                                .map(|s| s.to_string_lossy().into_owned())
                                .unwrap_or_else(|| "未知曲目".to_string())
                        } else {
                            title
                        },
                        artist: if artist.is_empty() {
                            UNKNOWN_ARTIST.to_string()
                        } else {
                            artist
                        },
                        album,
                        duration_ms,
                        quality_label,
                        path: path_display,
                        kind: "local_path".to_string(),
                        playable: false,
                    };
                }
            }
        }
    }

    if track.id > 0 {
        let in_local_scan_range = track.id >= local_library::LOCAL_SCAN_TRACK_ID_BASE
            && track.id < local_library::LOCAL_SCAN_TRACK_ID_BASE + local_library::LOCAL_SCAN_TRACK_ID_SPAN;
        if let Ok(Some(row)) = db.get_download(track.id) {
            if row.state == "done" && Path::new(&row.path).is_file() {
                fill_from_row(&row);
                let kind = if row.origin == local_library::ORIGIN_LOCAL_SCAN {
                    "local_library"
                } else {
                    "offline"
                };
                return ImportedBackupTrack {
                    id: track.id,
                    resolved_track_id: track.id,
                    title,
                    artist: if artist.is_empty() {
                        UNKNOWN_ARTIST.to_string()
                    } else {
                        artist
                    },
                    album,
                    duration_ms,
                    quality_label,
                    path: row.path,
                    kind: kind.to_string(),
                    playable: true,
                };
            }
        }
        if in_local_scan_range {
            warnings.push(format!("本地曲目已不在离线曲库（{}），已标记为不可用", title));
            return ImportedBackupTrack {
                id: track.id,
                resolved_track_id: 0,
                title: if title.is_empty() {
                    format!("曲目 #{}", track.id)
                } else {
                    title
                },
                artist: if artist.is_empty() {
                    UNKNOWN_ARTIST.to_string()
                } else {
                    artist
                },
                album,
                duration_ms,
                quality_label,
                path: path_display,
                kind: "missing".to_string(),
                playable: false,
            };
        }
        return ImportedBackupTrack {
            id: track.id,
            resolved_track_id: track.id,
            title: if title.is_empty() {
                format!("曲目 #{}", track.id)
            } else {
                title
            },
            artist: if artist.is_empty() {
                UNKNOWN_ARTIST.to_string()
            } else {
                artist
            },
            album,
            duration_ms,
            quality_label,
            path: path_display,
            kind: "netease".to_string(),
            playable: true,
        };
    }

    // Path-only entry whose file is missing.
    warnings.push(format!(
        "本地曲目文件不存在：{}",
        if path_display.is_empty() {
            "(未提供路径)"
        } else {
            path_display.as_str()
        }
    ));
    ImportedBackupTrack {
        id: 0,
        resolved_track_id: 0,
        title: if title.is_empty() {
            resolved_path
                .as_ref()
                .and_then(|p| p.file_stem())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "未知曲目".to_string())
        } else {
            title
        },
        artist: if artist.is_empty() {
            UNKNOWN_ARTIST.to_string()
        } else {
            artist
        },
        album,
        duration_ms,
        quality_label,
        path: path_display,
        kind: "missing".to_string(),
        playable: false,
    }
}

fn read_backup_file(source_path: &str) -> Result<(String, ParsedBackup), String> {
    let path = Path::new(source_path);
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取备份文件：{e}"))?;
    if !meta.is_file() {
        return Err("所选路径不是备份文件".to_string());
    }
    if meta.len() > playlist_backup::MAX_BACKUP_BYTES {
        return Err(format!(
            "备份文件超过 {} MiB 上限",
            playlist_backup::MAX_BACKUP_BYTES / (1024 * 1024)
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("无法读取备份文件：{e}"))?;
    let raw = String::from_utf8(bytes).map_err(|_| "备份文件不是有效的 UTF-8 文本".to_string())?;
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let parsed = playlist_backup::parse_backup_text(&raw, &file_name)?;
    Ok((file_name, parsed))
}

/// Pick a local JSON / M3U8 playlist backup, parse it and return a playback-ready
/// preview list. Local file paths that still exist are registered into the
/// offline library so they can be played immediately; nothing is deleted.
#[tauri::command(async)]
pub fn playlist_import_backup_pick(
    state: State<'_, AppState>,
    manager: State<'_, Arc<DownloadManager>>,
) -> Result<Option<ImportedPlaylistBackup>, String> {
    #[cfg(windows)]
    let picked = win_dialog::pick_backup_file();
    #[cfg(not(windows))]
    let picked: Option<String> = None;
    let Some(source_path) = picked else {
        return Ok(None);
    };
    let (_file_name, parsed) = read_backup_file(&source_path)?;
    let base_dir = Path::new(&source_path).parent();
    let mut warnings: Vec<String> = Vec::new();
    let mut registered_local = 0usize;
    let mut tracks = Vec::with_capacity(parsed.backup.tracks.len());
    let mgr = manager.inner().as_ref();
    for t in &parsed.backup.tracks {
        tracks.push(resolve_imported_track(
            &state.db,
            &mut |row| mgr.register_completed(row),
            base_dir,
            t,
            &mut registered_local,
            &mut warnings,
        ));
    }
    Ok(Some(ImportedPlaylistBackup {
        format: parsed.format.label().to_string(),
        source_path,
        playlist_name: parsed.backup.playlist_name,
        exported_at: parsed.backup.exported_at,
        version: parsed.backup.version,
        tracks,
        skipped: parsed.skipped,
        warnings,
        registered_local,
    }))
}

#[cfg(windows)]
mod win_dialog {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, GetSaveFileNameW, OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_FILEMUSTEXIST,
        OFN_HIDEREADONLY, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS,
        SIGDN_FILESYSPATH,
    };

    use crate::storage::playlist_backup::BackupFormat;

    fn buffer_to_string(buffer: &[u16]) -> Option<String> {
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        if end == 0 {
            return None;
        }
        let s = String::from_utf16_lossy(&buffer[..end]);
        let trimmed = s.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    fn pick_single_file(filter_text: &str, title_text: &str) -> Option<String> {
        let filter: Vec<u16> = filter_text.encode_utf16().collect();
        let title: Vec<u16> = title_text.encode_utf16().collect();
        let mut buffer = vec![0u16; 32768];
        let ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            Flags: OFN_EXPLORER
                | OFN_FILEMUSTEXIST
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_HIDEREADONLY,
            ..Default::default()
        };
        let mut ofn = ofn;
        let picked = unsafe { GetOpenFileNameW(&mut ofn).as_bool() };
        if !picked {
            return None;
        }
        buffer_to_string(&buffer)
    }

    pub fn pick_ncm_files() -> Vec<String> {
        let filter: Vec<u16> =
            "网易云加密音乐 (*.ncm)\0*.ncm\0所有文件 (*.*)\0*.*\0\0"
                .encode_utf16()
                .collect();
        let title: Vec<u16> = "选择要解密的网易云 .ncm 文件\0".encode_utf16().collect();
        let mut buffer = vec![0u16; 65536];
        let mut ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            Flags: OFN_EXPLORER
                | OFN_ALLOWMULTISELECT
                | OFN_FILEMUSTEXIST
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_HIDEREADONLY,
            ..Default::default()
        };
        let picked = unsafe { GetOpenFileNameW(&mut ofn).as_bool() };
        if !picked {
            return Vec::new();
        }
        crate::commands::cloud::parse_open_file_buffer(&buffer)
    }

    pub fn pick_cover_image() -> Option<String> {
        pick_single_file(
            "封面图片 (*.jpg;*.jpeg;*.png;*.webp)\0*.jpg;*.jpeg;*.png;*.webp\0所有文件 (*.*)\0*.*\0\0",
            "选择要嵌入的封面图片\0",
        )
    }

    pub fn pick_backup_file() -> Option<String> {
        pick_single_file(
            "歌单备份 (*.json;*.m3u8;*.m3u)\0*.json;*.m3u8;*.m3u\0所有文件 (*.*)\0*.*\0\0",
            "选择要导入的歌单备份\0",
        )
    }

    pub fn pick_save_file(default_name: &str, format: BackupFormat) -> Option<String> {
        let (filter_text, ext_text) = match format {
            BackupFormat::Json => (
                "歌单备份 JSON (*.json)\0*.json\0所有文件 (*.*)\0*.*\0\0",
                "json",
            ),
            BackupFormat::M3u8 => (
                "M3U8 播放列表 (*.m3u8;*.m3u)\0*.m3u8;*.m3u\0所有文件 (*.*)\0*.*\0\0",
                "m3u8",
            ),
        };
        let filter: Vec<u16> = filter_text.encode_utf16().collect();
        let title: Vec<u16> = "导出歌单备份\0".encode_utf16().collect();
        let ext: Vec<u16> = ext_text.encode_utf16().chain(std::iter::once(0)).collect();
        let mut buffer = vec![0u16; 32768];
        let initial: Vec<u16> = default_name.encode_utf16().collect();
        for (slot, ch) in buffer.iter_mut().zip(initial.iter()) {
            *slot = *ch;
        }
        let mut ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            lpstrDefExt: PCWSTR(ext.as_ptr()),
            Flags: OFN_EXPLORER
                | OFN_OVERWRITEPROMPT
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_HIDEREADONLY,
            ..Default::default()
        };
        let saved = unsafe { GetSaveFileNameW(&mut ofn).as_bool() };
        if !saved {
            return None;
        }
        buffer_to_string(&buffer)
    }

    /// Win32 native folder picker using the modern `IFileOpenDialog` COM dialog
    /// (`FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST`).
    pub fn pick_folder() -> Option<String> {
        let init = unsafe {
            CoInitializeEx(
                None,
                COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
            )
        };
        let should_uninit = init.is_ok();
        let result = pick_folder_inner();
        if should_uninit {
            unsafe { CoUninitialize() };
        }
        result
    }

    fn pick_folder_inner() -> Option<String> {
        unsafe {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            let options = dialog.GetOptions().ok()?;
            dialog
                .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .ok()?;
            let title: Vec<u16> = "选择本地音乐文件夹\0".encode_utf16().collect();
            let _ = dialog.SetTitle(PCWSTR(title.as_ptr()));
            if dialog.Show(HWND(std::ptr::null_mut())).is_err() {
                return None;
            }
            let item = dialog.GetResult().ok()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let text = name.to_string().ok();
            CoTaskMemFree(Some(name.0 as *const core::ffi::c_void));
            text.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "furina-downloads-cmd-test-{}-{}",
            std::process::id(),
            tag
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ncm_batch_skips_empty_non_ncm_and_duplicates_and_reports_missing_files() {
        let dir = temp_dir("batch");
        let db = Db::open_in_memory().unwrap();
        let good_name = dir.join("song.NCM");
        std::fs::write(&good_name, b"not a real ncm").unwrap();
        let missing = dir.join("missing.ncm");
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, b"hi").unwrap();

        let paths = vec![
            "".to_string(),
            "   ".to_string(),
            txt.to_string_lossy().into_owned(),
            format!("  {}  ", good_name.to_string_lossy()),
            good_name.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ];
        let outcome = convert_ncm_paths(&db, &dir.join("out"), &paths);
        assert_eq!(outcome.skipped, 4, "items={:?}", outcome.items);
        assert_eq!(outcome.failed, 2, "items={:?}", outcome.items);
        assert_eq!(outcome.converted, 0);
        assert_eq!(outcome.items.len(), paths.len());
        assert_eq!(outcome.items[0].status, "skipped");
        assert_eq!(outcome.items[2].reason, "不是 .ncm 文件");
        assert_eq!(outcome.items[3].status, "failed");
        assert_eq!(outcome.items[4].reason, "重复文件已跳过");
        assert_eq!(outcome.items[5].reason, "文件不存在或无法访问");
        assert_eq!(outcome.items[3].title, "song");
        assert_eq!(outcome.items[3].track_id, 0);
        assert!(outcome.items[3].output_path.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sample_track(id: u64, title: &str) -> Track {
        Track {
            id,
            title: title.to_string(),
            artist: "晨露工坊".to_string(),
            artist_id: 0,
            artists: Vec::new(),
            album: "Fontaine".to_string(),
            album_id: 0,
            cover_url: String::new(),
            duration_ms: 200_000,
            quality_label: "无损 FLAC".to_string(),
            playable_qualities: vec!["lossless".into(), "exhigh".into(), "standard".into()],
            max_playable_quality: Some("lossless".into()),
            liked: false,
            fee: 0,
        }
    }

    #[test]
    fn backup_export_embeds_local_paths_only_when_file_exists() {
        let dir = temp_dir("backup-export");
        let db = Db::open_in_memory().unwrap();
        let local_file = dir.join("local.flac");
        std::fs::write(&local_file, b"fake flac bytes").unwrap();
        let local_id = local_library::stable_local_scan_id(&local_file);
        db.upsert_download(&DownloadRow {
            track_id: local_id,
            path: local_file.to_string_lossy().into_owned(),
            state: "done".into(),
            title: "本地曲目".into(),
            artist: "晨露工坊".into(),
            origin: local_library::ORIGIN_LOCAL_SCAN.into(),
            ..Default::default()
        })
        .unwrap();
        // Done row whose file no longer exists must not emit a dead path.
        db.upsert_download(&DownloadRow {
            track_id: 77,
            path: dir.join("gone.flac").to_string_lossy().into_owned(),
            state: "done".into(),
            ..Default::default()
        })
        .unwrap();

        let tracks = vec![
            sample_track(local_id, "本地曲目"),
            sample_track(88, "在线曲目"),
            sample_track(77, "缓存已丢"),
        ];
        let json = build_backup_content(
            &db,
            "测试歌单",
            &tracks,
            BackupFormat::Json,
            "2026-12-30T12:00:00+08:00",
        )
        .unwrap();
        let parsed = playlist_backup::parse_backup_json(&json).unwrap();
        assert_eq!(parsed.backup.version, 1);
        assert_eq!(parsed.backup.playlist_name, "测试歌单");
        assert_eq!(parsed.backup.exported_at, "2026-12-30T12:00:00+08:00");
        assert_eq!(parsed.backup.tracks.len(), 3);
        assert_eq!(
            parsed.backup.tracks[0].path.as_deref(),
            Some(local_file.to_string_lossy().as_ref())
        );
        assert_eq!(parsed.backup.tracks[1].path, None);
        assert_eq!(parsed.backup.tracks[2].path, None);

        let m3u = build_backup_content(
            &db,
            "测试歌单",
            &tracks,
            BackupFormat::M3u8,
            "2026-12-30T12:00:00+08:00",
        )
        .unwrap();
        assert!(m3u.contains(&format!("#EXTINF:200,晨露工坊 - 本地曲目\n{}", local_file.to_string_lossy())));
        assert!(m3u.contains("#EXTINF:200,晨露工坊 - 在线曲目\nfurina://track/88\n"));
        assert!(m3u.contains("furina://track/77\n"));

        // Empty playlists and unknown formats are rejected before any dialog opens.
        assert!(build_backup_content(&db, "空", &[], BackupFormat::Json, "t").is_err());
        assert!(BackupFormat::parse("xml").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_file_reader_validates_size_utf8_and_format() {
        let dir = temp_dir("backup-read");
        let json_path = dir.join("list.json");
        let json = playlist_backup::serialize_backup_json(
            "备份",
            "2026-12-30T00:00:00Z",
            &[PlaylistBackupTrack {
                id: 42,
                title: "晴天".into(),
                artist: "周杰伦".into(),
                album: "叶惠美".into(),
                duration_ms: 269_000,
                quality_label: "极高".into(),
                path: None,
            }],
        )
        .unwrap();
        std::fs::write(&json_path, json.as_bytes()).unwrap();
        let (name, parsed) = read_backup_file(&json_path.to_string_lossy()).unwrap();
        assert_eq!(name, "list.json");
        assert_eq!(parsed.format, BackupFormat::Json);
        assert_eq!(parsed.backup.tracks[0].id, 42);

        let bad_utf8 = dir.join("bad.m3u8");
        std::fs::write(&bad_utf8, [0xFFu8, 0xFE, 0x00, 0x01]).unwrap();
        assert!(read_backup_file(&bad_utf8.to_string_lossy())
            .unwrap_err()
            .contains("UTF-8"));

        let bogus_json = dir.join("bad.json");
        std::fs::write(&bogus_json, b"{ not json").unwrap();
        assert!(read_backup_file(&bogus_json.to_string_lossy()).is_err());
        assert!(read_backup_file(&dir.join("missing.json").to_string_lossy()).is_err());
        assert!(read_backup_file(&dir.to_string_lossy()).unwrap_err().contains("不是备份文件"));

        let m3u8_path = dir.join("mix.m3u8");
        std::fs::write(
            &m3u8_path,
            "#EXTM3U\n#PLAYLIST:Mix\n#EXTINF:12,歌手 - 标题\nfurina://track/9\n",
        )
        .unwrap();
        let (_, parsed_m3u) = read_backup_file(&m3u8_path.to_string_lossy()).unwrap();
        assert_eq!(parsed_m3u.format, BackupFormat::M3u8);
        assert_eq!(parsed_m3u.backup.tracks[0].id, 9);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn imported_tracks_resolve_local_paths_ids_and_missing_entries() {
        let dir = temp_dir("import-resolve");
        let db = Db::open_in_memory().unwrap();
        let local_file = dir.join("晚风.wav");
        crate::download::tagger::write_silent_wav(&local_file, 8000, 400).unwrap();
        let mut warnings = Vec::new();
        let mut registered = 0usize;
        let mut synced: Vec<u64> = Vec::new();

        // 1. Path-only local entry that exists -> registered into the library and playable.
        let path_track = PlaylistBackupTrack {
            id: 0,
            title: "".into(),
            artist: "".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: Some(local_file.to_string_lossy().into_owned()),
        };
        let resolved = resolve_imported_track(
            &db,
            &mut |row| synced.push(row.track_id),
            Some(dir.as_path()),
            &path_track,
            &mut registered,
            &mut warnings,
        );
        assert!(resolved.playable);
        assert_eq!(resolved.kind, "local_library");
        assert_eq!(resolved.title, "晚风");
        assert_eq!(resolved.resolved_track_id, local_library::stable_local_scan_id(&local_file));
        assert_eq!(registered, 1);
        assert_eq!(synced.len(), 1);
        assert_eq!(db.list_downloads().unwrap().len(), 1);

        // 2. Same path relative to the backup folder reuses the existing row (no duplicate).
        let relative = PlaylistBackupTrack {
            id: 0,
            title: "自定义标题".into(),
            artist: "自定义歌手".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: Some("晚风.wav".into()),
        };
        let resolved2 = resolve_imported_track(
            &db,
            &mut |_| {},
            Some(dir.as_path()),
            &relative,
            &mut registered,
            &mut warnings,
        );
        assert!(resolved2.playable);
        assert_eq!(resolved2.kind, "local_library");
        assert_eq!(resolved2.title, "自定义标题");
        assert_eq!(resolved2.resolved_track_id, resolved.resolved_track_id);
        assert_eq!(registered, 1);
        assert_eq!(db.list_downloads().unwrap().len(), 1);

        // 3. Online NetEase id without a local copy -> playable as streaming track.
        let online = PlaylistBackupTrack {
            id: 1900001,
            title: "在线曲".into(),
            artist: "歌手".into(),
            album: "专辑".into(),
            duration_ms: 1000,
            quality_label: "极高".into(),
            path: None,
        };
        let resolved3 = resolve_imported_track(&db, &mut |_| {}, None, &online, &mut registered, &mut warnings);
        assert!(resolved3.playable);
        assert_eq!(resolved3.kind, "netease");
        assert_eq!(resolved3.resolved_track_id, 1900001);

        // 4. Stale local-scan id without file -> unavailable with a warning.
        let stale_id = local_library::LOCAL_SCAN_TRACK_ID_BASE + 12345;
        let stale = PlaylistBackupTrack {
            id: stale_id,
            title: "已删除的本地曲".into(),
            artist: "未知歌手".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: None,
        };
        let resolved4 = resolve_imported_track(&db, &mut |_| {}, None, &stale, &mut registered, &mut warnings);
        assert!(!resolved4.playable);
        assert_eq!(resolved4.kind, "missing");
        assert_eq!(resolved4.resolved_track_id, 0);

        // 5. Path-only entry whose file is gone -> missing, not playable, warning recorded.
        let missing = PlaylistBackupTrack {
            id: 0,
            title: "".into(),
            artist: "".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: Some(dir.join("nope.mp3").to_string_lossy().into_owned()),
        };
        let resolved5 = resolve_imported_track(&db, &mut |_| {}, Some(dir.as_path()), &missing, &mut registered, &mut warnings);
        assert!(!resolved5.playable);
        assert_eq!(resolved5.kind, "missing");
        assert_eq!(resolved5.title, "nope");
        assert_eq!(resolved5.artist, "未知歌手");
        assert_eq!(warnings.len(), 2);

        // 6. Existing downloaded row referenced by id -> offline kind.
        let cached = dir.join("cached.mp3");
        std::fs::write(&cached, b"cache").unwrap();
        db.upsert_download(&DownloadRow {
            track_id: 555,
            path: cached.to_string_lossy().into_owned(),
            state: "done".into(),
            title: "缓存曲".into(),
            artist: "缓存歌手".into(),
            quality: "极高".into(),
            ..Default::default()
        })
        .unwrap();
        let cached_track = PlaylistBackupTrack {
            id: 555,
            title: "".into(),
            artist: "".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: None,
        };
        let resolved6 = resolve_imported_track(&db, &mut |_| {}, None, &cached_track, &mut registered, &mut warnings);
        assert!(resolved6.playable);
        assert_eq!(resolved6.kind, "offline");
        assert_eq!(resolved6.title, "缓存曲");
        assert_eq!(resolved6.quality_label, "极高");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn offline_tags_view_reports_file_state_and_embedded_cover() {
        let dir = temp_dir("tags-view");
        let wav = dir.join("tagged.wav");
        crate::download::tagger::write_silent_wav(&wav, 8000, 400).unwrap();
        let png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
        crate::download::tagger::write_tags(
            &wav,
            &crate::download::tagger::build_track_tags(
                "标题",
                "歌手",
                "专辑",
                Some("[00:00.00]歌词".into()),
                Some((png.clone(), "image/png".into())),
            ),
        )
        .unwrap();
        let row = DownloadRow {
            track_id: 1,
            path: wav.to_string_lossy().into_owned(),
            state: "done".into(),
            title: "旧标题".into(),
            artist: "旧歌手".into(),
            quality: "无损 WAV".into(),
            origin: local_library::ORIGIN_LOCAL_SCAN.into(),
            ..Default::default()
        };
        let view = build_offline_tags_view(&row);
        assert!(view.file_exists);
        assert_eq!(view.title, "标题");
        assert_eq!(view.artist, "歌手");
        assert_eq!(view.album, "专辑");
        assert!(view.has_lyrics);
        assert!(view.is_local_scan);
        assert_eq!(view.cover_mime, "image/png");
        assert!(view.cover_data_url.starts_with("data:image/png;base64,"));
        assert!(view.duration_ms > 0);
        assert_eq!(view.format, "wav");

        let missing_row = DownloadRow {
            track_id: 2,
            path: dir.join("missing.flac").to_string_lossy().into_owned(),
            state: "done".into(),
            title: "遗失曲目".into(),
            artist: "".into(),
            quality: "无损 FLAC".into(),
            ..Default::default()
        };
        let missing_view = build_offline_tags_view(&missing_row);
        assert!(!missing_view.file_exists);
        assert_eq!(missing_view.title, "遗失曲目");
        assert_eq!(missing_view.artist, UNKNOWN_ARTIST);
        assert!(missing_view.cover_data_url.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
