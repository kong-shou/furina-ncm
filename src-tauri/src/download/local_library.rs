//! Local music folder scanning for the offline library.
//!
//! * Recursively walks a user-selected folder for `.flac` / `.mp3` / `.wav` /
//!   `.m4a` / `.ogg` / `.opus` files while skipping hidden / temp (`*.part`)
//!   files, symlinks and loops, bounded by depth, per-directory entry and total
//!   file limits.
//! * Tags are read via `lofty` (title / artist / album / duration / bitrate) and
//!   fall back cleanly to the file stem + 「未知歌手」 when a file has no tags or
//!   cannot be parsed.
//! * Rows are stored in the single `furina.db` `downloads` table (`state = "done"`,
//!   `origin = "local_scan"`) using a dedicated local track id range that never
//!   collides with NetEase track ids or NCM converted local ids.
//! * Incremental dedupe: a `user_config` index stores each normalized path with
//!   its size and modification time so unchanged files are skipped without
//!   re-reading tags or rewriting SQLite rows.
//! * Removing a `local_scan` track from the offline library only drops its index
//!   entry — the user's original audio file is never deleted.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::tag::Accessor;
use serde::{Deserialize, Serialize};

use crate::storage::db::{Db, DownloadRow};

/// Marker stored in `downloads.origin` for files indexed from local folders.
pub const ORIGIN_LOCAL_SCAN: &str = "local_scan";
/// Dedicated local-scan track id range (distinct from NetEase ids and
/// `ncm_decrypt::LOCAL_NCM_TRACK_ID_BASE = 8_000_000_000_000`).
pub const LOCAL_SCAN_TRACK_ID_BASE: u64 = 9_000_000_000_000;
pub const LOCAL_SCAN_TRACK_ID_SPAN: u64 = 1_000_000_000;

/// Supported local audio extensions (lowercase, without dot).
pub const SUPPORTED_AUDIO_EXTS: [&str; 6] = ["flac", "mp3", "wav", "m4a", "ogg", "opus"];

/// Safety bounds for recursive walking.
pub const MAX_SCAN_DEPTH: usize = 24;
pub const MAX_ENTRIES_PER_DIR: usize = 4096;
pub const MAX_SCAN_FILES: usize = 20_000;
/// Maximum number of remembered scan directories.
pub const MAX_SCAN_DIRS_STORED: usize = 12;
const MAX_SCAN_INDEX_ENTRIES: usize = 50_000;
/// Maximum number of per-file detail items returned to the UI in one scan
/// outcome. Aggregate counters (`added`/`updated`/...) stay complete; only the
/// verbose `items` list is capped to keep IPC / JS payloads bounded.
pub const MAX_SCAN_ITEMS: usize = 500;

const CONFIG_SCAN_DIRS: &str = "local_scan_dirs";
const CONFIG_SCAN_INDEX: &str = "local_scan_index";

const UNKNOWN_ARTIST: &str = "未知歌手";

/// Per-file incremental fingerprint stored in the `user_config` index.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct LocalScanIndexEntry {
    pub track_id: u64,
    pub size: u64,
    pub mtime_ms: u64,
    #[serde(default)]
    pub path: String,
}

/// One scan outcome line surfaced to the UI (only non-unchanged entries).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LocalScanItem {
    pub path: String,
    pub title: String,
    pub track_id: u64,
    /// `added` | `updated` | `missing` | `skipped` | `failed`
    pub status: String,
    pub reason: String,
}

/// Aggregate result of scanning one folder.
#[derive(Debug, Clone, Serialize, Default)]
pub struct LocalScanOutcome {
    pub root: String,
    pub added: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub missing: usize,
    pub skipped: usize,
    pub failed: usize,
    pub items: Vec<LocalScanItem>,
    pub scan_dirs: Vec<String>,
    #[serde(skip)]
    pub removed_track_ids: Vec<u64>,
}

/// Lightweight tag snapshot used by the scanner and the tag editor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbedAudioMeta {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub bitrate_kbps: u32,
    pub format: String,
    pub has_cover: bool,
    pub has_lyrics: bool,
}

/// Normalize a path into a stable lowercase index key (forward slashes, no
/// trailing separator).
pub fn normalize_path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim_end_matches('/');
    let trimmed = if trimmed.is_empty() { raw.as_str() } else { trimmed };
    trimmed.to_lowercase()
}

/// Strip the Windows extended-length prefix (`\\?\`) for user-facing paths.
pub fn strip_windows_extended_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

/// Clean display form of a folder path (no trailing separator unless drive root).
pub fn normalize_display_dir(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut s = trimmed.replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    if s.len() == 2 && s.ends_with(':') {
        s.push('\\');
    }
    s
}

/// File name filter: supported audio extension, not hidden and not temporary.
pub fn is_supported_audio_file(name: &str) -> bool {
    if name.starts_with('.') || name.starts_with("~$") || name.ends_with('~') {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".part")
        || lower.ends_with(".tmp")
        || lower.ends_with(".crdownload")
        || lower.ends_with(".download")
        || lower.ends_with(".mp3.part")
    {
        return false;
    }
    let ext = lower.rsplit('.').next().unwrap_or("");
    SUPPORTED_AUDIO_EXTS.contains(&ext)
}

/// Extension of a supported audio file, lowercased; `None` when unsupported.
pub fn supported_audio_ext(path: &Path) -> Option<String> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned())?;
    if !is_supported_audio_file(&name) {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit('.').next()?;
    SUPPORTED_AUDIO_EXTS.contains(&ext).then(|| ext.to_string())
}

/// Deterministic local-scan track id derived from the normalized absolute path.
pub fn stable_local_scan_id(path: &Path) -> u64 {
    let key = normalize_path_key(path);
    LOCAL_SCAN_TRACK_ID_BASE
        + (super::ncm_decrypt::fnv1a64(key.as_bytes()) % LOCAL_SCAN_TRACK_ID_SPAN)
}

/// Allocate a local-scan track id that does not collide with an existing
/// `downloads` row, probing deterministically from the stable base slot.
pub fn allocate_local_scan_id(db: &Db, path: &Path) -> u64 {
    allocate_local_scan_id_with(path, &|id| matches!(db.get_download(id), Ok(Some(_))))
}

/// Deterministic id allocation against a preloaded occupancy set (no per-probe
/// DB round-trips during bulk scans).
fn allocate_local_scan_id_occupied(path: &Path, occupied: &mut HashSet<u64>) -> u64 {
    let base_offset = stable_local_scan_id(path) - LOCAL_SCAN_TRACK_ID_BASE;
    for probe in 0..1024u64 {
        let candidate =
            LOCAL_SCAN_TRACK_ID_BASE + ((base_offset + probe) % LOCAL_SCAN_TRACK_ID_SPAN);
        if !occupied.contains(&candidate) {
            occupied.insert(candidate);
            return candidate;
        }
    }
    let ts = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let candidate = LOCAL_SCAN_TRACK_ID_BASE + (ts % LOCAL_SCAN_TRACK_ID_SPAN);
    occupied.insert(candidate);
    candidate
}

fn allocate_local_scan_id_with(path: &Path, is_taken: &dyn Fn(u64) -> bool) -> u64 {
    let base_offset = stable_local_scan_id(path) - LOCAL_SCAN_TRACK_ID_BASE;
    for probe in 0..1024u64 {
        let candidate =
            LOCAL_SCAN_TRACK_ID_BASE + ((base_offset + probe) % LOCAL_SCAN_TRACK_ID_SPAN);
        if !is_taken(candidate) {
            return candidate;
        }
    }
    let ts = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    LOCAL_SCAN_TRACK_ID_BASE + (ts % LOCAL_SCAN_TRACK_ID_SPAN)
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Map container format + bitrate onto the UI quality badge labels.
pub fn local_quality_label(ext: &str, bitrate_kbps: u32) -> String {
    let ext = ext.to_ascii_lowercase();
    match ext.as_str() {
        "flac" => "无损 FLAC".to_string(),
        "wav" => "无损 WAV".to_string(),
        _ => {
            let codec = match ext.as_str() {
                "mp3" => "MP3",
                "m4a" => "AAC",
                "ogg" => "OGG",
                "opus" => "OPUS",
                _ => "音频",
            };
            if bitrate_kbps >= 256 {
                format!("高码率 {codec}")
            } else if bitrate_kbps > 0 && bitrate_kbps <= 160 {
                "标准".to_string()
            } else {
                "极高".to_string()
            }
        }
    }
}

/// Read audio metadata via `lofty` with a clean fallback to file stem + 「未知歌手」.
pub fn probe_audio_file(path: &Path, fallback_ext: &str) -> ProbedAudioMeta {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未知曲目".to_string());
    let ext = fallback_ext.to_ascii_lowercase();
    match lofty::read_from_path(path) {
        Ok(tagged) => {
            let props = tagged.properties();
            let duration_ms = props.duration().as_millis() as u64;
            let bitrate_kbps = props.audio_bitrate().unwrap_or(0);
            let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
            let (title, artist, album, has_cover, has_lyrics) = match tag {
                Some(t) => {
                    let title = t
                        .title()
                        .map(|c| c.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| stem.clone());
                    let artist = t
                        .artist()
                        .map(|c| c.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| UNKNOWN_ARTIST.to_string());
                    let album = t.album().map(|c| c.trim().to_string()).unwrap_or_default();
                    let has_cover = !t.pictures().is_empty();
                    let has_lyrics = t
                        .get_string(lofty::tag::ItemKey::Lyrics)
                        .or_else(|| t.get_string(lofty::tag::ItemKey::UnsyncLyrics))
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false);
                    (title, artist, album, has_cover, has_lyrics)
                }
                None => (
                    stem.clone(),
                    UNKNOWN_ARTIST.to_string(),
                    String::new(),
                    false,
                    false,
                ),
            };
            ProbedAudioMeta {
                title,
                artist,
                album,
                duration_ms,
                bitrate_kbps,
                format: ext,
                has_cover,
                has_lyrics,
            }
        }
        Err(_) => ProbedAudioMeta {
            title: stem,
            artist: UNKNOWN_ARTIST.to_string(),
            album: String::new(),
            duration_ms: 0,
            bitrate_kbps: 0,
            format: ext,
            has_cover: false,
            has_lyrics: false,
        },
    }
}

/// Probe only the duration (ms) of a local audio file; `0` when unavailable.
pub fn probe_duration_ms(path: &Path) -> u64 {
    if !path.is_file() {
        return 0;
    }
    match lofty::read_from_path(path) {
        Ok(tagged) => tagged.properties().duration().as_millis() as u64,
        Err(_) => 0,
    }
}

pub fn load_scan_index(db: &Db) -> BTreeMap<String, LocalScanIndexEntry> {
    let raw = match db.get_config(CONFIG_SCAN_INDEX) {
        Ok(Some(v)) => v,
        _ => return BTreeMap::new(),
    };
    serde_json::from_str::<BTreeMap<String, LocalScanIndexEntry>>(&raw).unwrap_or_else(|err| {
        eprintln!("[local_scan] ignoring corrupt local_scan_index: {err}");
        BTreeMap::new()
    })
}

fn save_scan_index(db: &Db, index: &BTreeMap<String, LocalScanIndexEntry>) -> Result<(), String> {
    let json = if index.len() > MAX_SCAN_INDEX_ENTRIES {
        let mut keys: Vec<&String> = index.keys().collect();
        keys.sort();
        keys.truncate(MAX_SCAN_INDEX_ENTRIES);
        let mut kept = BTreeMap::new();
        for k in keys {
            if let Some(v) = index.get(k) {
                kept.insert(k.clone(), v.clone());
            }
        }
        serde_json::to_string(&kept)
    } else {
        serde_json::to_string(index)
    }
    .map_err(|e| format!("序列化本地扫描索引失败：{e}"))?;
    db.set_config(CONFIG_SCAN_INDEX, &json)
}

/// Drop index entries pointing at removed track ids (called when a local-scan
/// track is removed from the offline library).
pub fn forget_index_by_track_ids(db: &Db, track_ids: &[u64]) {
    if track_ids.is_empty() {
        return;
    }
    let drop_ids: HashSet<u64> = track_ids.iter().copied().collect();
    let mut index = load_scan_index(db);
    let before = index.len();
    index.retain(|_, entry| !drop_ids.contains(&entry.track_id));
    if index.len() != before {
        let _ = save_scan_index(db, &index);
    }
}

/// Remembered scan directories (most recent first).
pub fn list_scan_dirs(db: &Db) -> Vec<String> {
    match db.get_config(CONFIG_SCAN_DIRS) {
        Ok(Some(raw)) => serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn remember_scan_dir(db: &Db, dir: &str) -> Vec<String> {
    let mut dirs = list_scan_dirs(db);
    let key = normalize_path_key(Path::new(dir));
    dirs.retain(|d| normalize_path_key(Path::new(d)) != key);
    dirs.insert(0, dir.to_string());
    dirs.truncate(MAX_SCAN_DIRS_STORED);
    if let Ok(json) = serde_json::to_string(&dirs) {
        let _ = db.set_config(CONFIG_SCAN_DIRS, &json);
    }
    dirs
}

/// Bounds for [`walk_audio_files`] (tests can shrink them).
#[derive(Debug, Clone, Copy)]
pub struct WalkLimits {
    pub max_depth: usize,
    pub max_entries_per_dir: usize,
    pub max_files: usize,
}

impl Default for WalkLimits {
    fn default() -> Self {
        Self {
            max_depth: MAX_SCAN_DEPTH,
            max_entries_per_dir: MAX_ENTRIES_PER_DIR,
            max_files: MAX_SCAN_FILES,
        }
    }
}

#[derive(Debug, Clone)]
struct CandidateFile {
    path: PathBuf,
    size: u64,
    mtime_ms: u64,
}

#[derive(Debug, Default)]
struct WalkResult {
    files: Vec<CandidateFile>,
    skipped: usize,
    failed: usize,
    items: Vec<LocalScanItem>,
}

fn issue(path: &Path, status: &str, reason: &str) -> LocalScanItem {
    LocalScanItem {
        path: path.to_string_lossy().into_owned(),
        title: String::new(),
        track_id: 0,
        status: status.to_string(),
        reason: reason.to_string(),
    }
}

/// Recursively collect supported audio candidates under `root`, skipping
/// hidden/temp files, symlinks and directory loops within safety bounds.
fn walk_audio_files(root: &Path, limits: &WalkLimits) -> WalkResult {
    let mut result = WalkResult::default();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        let canonical_dir = std::fs::canonicalize(&dir)
            .map(|p| normalize_path_key(&p))
            .unwrap_or_else(|_| normalize_path_key(&dir));
        if !visited_dirs.insert(canonical_dir) {
            result.skipped += 1;
            result
                .items
                .push(issue(&dir, "skipped", "检测到循环或重复目录，已跳过"));
            continue;
        }
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(err) => {
                result.failed += 1;
                result
                    .items
                    .push(issue(&dir, "failed", &format!("无法读取目录：{err}")));
                continue;
            }
        };
        let mut entries_in_dir = 0usize;
        let mut cap_noted = false;
        for entry in read_dir {
            let entry = match entry {
                Ok(e) => e,
                Err(err) => {
                    result.failed += 1;
                    result
                        .items
                        .push(issue(&dir, "failed", &format!("读取目录条目失败：{err}")));
                    continue;
                }
            };
            entries_in_dir += 1;
            if entries_in_dir > limits.max_entries_per_dir {
                result.skipped += 1;
                if !cap_noted {
                    cap_noted = true;
                    result.items.push(issue(
                        &dir,
                        "skipped",
                        &format!("单目录条目超过上限 {}，多余条目已跳过", limits.max_entries_per_dir),
                    ));
                }
                continue;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(err) => {
                    result.failed += 1;
                    result
                        .items
                        .push(issue(&path, "failed", &format!("无法识别文件类型：{err}")));
                    continue;
                }
            };
            if file_type.is_symlink() {
                result.skipped += 1;
                result.items.push(issue(&path, "skipped", "跳过符号链接"));
                continue;
            }
            if file_type.is_dir() {
                if name.starts_with('.') {
                    continue;
                }
                if depth + 1 > limits.max_depth {
                    result.skipped += 1;
                    result
                        .items
                        .push(issue(&path, "skipped", "超过最大递归深度，已跳过"));
                    continue;
                }
                stack.push((path, depth + 1));
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            let looks_audio = SUPPORTED_AUDIO_EXTS
                .iter()
                .any(|e| lower.ends_with(&format!(".{e}")) || lower.contains(&format!(".{e}.")));
            if !looks_audio {
                continue;
            }
            if !is_supported_audio_file(&name) {
                result.skipped += 1;
                result
                    .items
                    .push(issue(&path, "skipped", "隐藏或临时文件，已跳过"));
                continue;
            }
            if result.files.len() >= limits.max_files {
                result.skipped += 1;
                result.items.push(issue(
                    &path,
                    "skipped",
                    &format!("达到单次扫描上限 {} 个文件，其余已跳过", limits.max_files),
                ));
                // Stop scanning entirely once the global cap is hit.
                return result;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(err) => {
                    result.failed += 1;
                    result
                        .items
                        .push(issue(&path, "failed", &format!("读取文件信息失败：{err}")));
                    continue;
                }
            };
            let size = meta.len();
            if size == 0 {
                result.skipped += 1;
                result
                    .items
                    .push(issue(&path, "skipped", "空文件，已跳过"));
                continue;
            }
            result.files.push(CandidateFile {
                path,
                size,
                mtime_ms: file_mtime_ms(&meta),
            });
        }
    }
    result
}

/// Scan `root` recursively, incrementally upserting local audio files into
/// `furina.db` (`downloads`, `state = "done"`, `origin = "local_scan"`).
///
/// Existing rows are preloaded into memory once, new/updated rows are persisted
/// in a single SQLite transaction, and `on_rows` is invoked once with the batch
/// so the resident [`super::manager::DownloadManager`] can merge its in-memory
/// queue in one lock acquisition (no O(N²) DB reads / Vec shifts).
pub fn scan_folder(
    db: &Db,
    root: &Path,
    on_rows: &mut dyn FnMut(&[DownloadRow]),
) -> Result<LocalScanOutcome, String> {
    let raw_root = root.to_string_lossy().trim().to_string();
    if raw_root.is_empty() {
        return Err("目录路径为空".to_string());
    }
    let meta = std::fs::metadata(root).map_err(|e| format!("无法访问所选目录：{e}"))?;
    if !meta.is_dir() {
        return Err("所选路径不是文件夹".to_string());
    }
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let display_root = normalize_display_dir(&strip_windows_extended_prefix(
        &canonical_root.to_string_lossy(),
    ));

    let walk_root = PathBuf::from(&display_root);
    let mut index = load_scan_index(db);
    let walk = walk_audio_files(&walk_root, &WalkLimits::default());
    let mut outcome = LocalScanOutcome {
        root: display_root.clone(),
        skipped: walk.skipped,
        failed: walk.failed,
        items: walk.items,
        ..Default::default()
    };

    // Preload the whole downloads table once instead of scanning it per file.
    let existing_rows = db.list_downloads().unwrap_or_default();
    let mut existing_by_id: HashMap<u64, DownloadRow> =
        HashMap::with_capacity(existing_rows.len());
    let mut scan_track_by_path: HashMap<String, u64> = HashMap::new();
    for row in existing_rows {
        let key = normalize_path_key(Path::new(&row.path));
        if row.origin == ORIGIN_LOCAL_SCAN {
            scan_track_by_path.entry(key).or_insert(row.track_id);
        }
        existing_by_id.insert(row.track_id, row);
    }
    let mut occupied_ids: HashSet<u64> = existing_by_id.keys().copied().collect();

    let root_key = normalize_path_key(&walk_root);
    let root_prefix = format!("{root_key}/");
    let mut pending_rows: Vec<DownloadRow> = Vec::new();

    for cand in walk.files {
        let key = normalize_path_key(&cand.path);
        // Incremental fast path: unchanged size + mtime and row still intact.
        if let Some(entry) = index.get(&key) {
            if entry.size == cand.size && entry.mtime_ms == cand.mtime_ms {
                if let Some(existing) = existing_by_id.get(&entry.track_id) {
                    if existing.state == "done"
                        && existing.origin == ORIGIN_LOCAL_SCAN
                        && existing.bytes == cand.size
                        && normalize_path_key(Path::new(&existing.path)) == key
                    {
                        outcome.unchanged += 1;
                        continue;
                    }
                }
            }
        }

        let ext = supported_audio_ext(&cand.path).unwrap_or_else(|| "mp3".to_string());
        let probed = probe_audio_file(&cand.path, &ext);
        let path_str = cand.path.to_string_lossy().into_owned();

        // Prefer the index's track id, then any existing local_scan row for the
        // same normalized path, otherwise allocate deterministically.
        let existing_track_id = scan_track_by_path.get(&key).copied();
        let track_id = if let Some(existing_id) = existing_track_id {
            existing_id
        } else if let Some(entry) = index.get(&key) {
            if !existing_by_id.contains_key(&entry.track_id) {
                occupied_ids.insert(entry.track_id);
                entry.track_id
            } else {
                allocate_local_scan_id_occupied(&cand.path, &mut occupied_ids)
            }
        } else {
            allocate_local_scan_id_occupied(&cand.path, &mut occupied_ids)
        };

        let quality = local_quality_label(&probed.format, probed.bitrate_kbps);
        let row = DownloadRow {
            track_id,
            path: path_str.clone(),
            quality,
            state: "done".to_string(),
            progress: 1.0,
            title: probed.title.clone(),
            artist: probed.artist.clone(),
            album: probed.album.clone(),
            cover_url: String::new(),
            error: String::new(),
            bytes: cand.size,
            total_bytes: cand.size,
            origin: ORIGIN_LOCAL_SCAN.to_string(),
        };
        let existed = existing_track_id.is_some() || existing_by_id.contains_key(&track_id);
        pending_rows.push(row.clone());
        scan_track_by_path.insert(key.clone(), track_id);
        existing_by_id.insert(track_id, row);
        index.insert(
            key,
            LocalScanIndexEntry {
                track_id,
                size: cand.size,
                mtime_ms: cand.mtime_ms,
                path: path_str.clone(),
            },
        );
        if existed {
            outcome.updated += 1;
            outcome.items.push(LocalScanItem {
                path: path_str,
                title: probed.title,
                track_id,
                status: "updated".to_string(),
                reason: String::new(),
            });
        } else {
            outcome.added += 1;
            outcome.items.push(LocalScanItem {
                path: path_str,
                title: probed.title,
                track_id,
                status: "added".to_string(),
                reason: String::new(),
            });
        }
    }

    // Persist all added/updated rows in one transaction before syncing memory.
    if !pending_rows.is_empty() {
        if let Err(err) = db.upsert_downloads_batch(&pending_rows) {
            outcome.failed += pending_rows.len();
            outcome.added = 0;
            outcome.updated = 0;
            for row in &pending_rows {
                outcome.items.push(LocalScanItem {
                    path: row.path.clone(),
                    title: row.title.clone(),
                    track_id: row.track_id,
                    status: "failed".to_string(),
                    reason: format!("写入曲库失败：{err}"),
                });
            }
            pending_rows.clear();
        }
    }

    // Detect files under this root that disappeared since the last scan.
    let stale_keys: Vec<String> = index
        .iter()
        .filter(|(k, entry)| {
            let under_root = *k == &root_key || k.starts_with(&root_prefix);
            if !under_root {
                return false;
            }
            let check_path = if entry.path.is_empty() {
                PathBuf::from(k.as_str())
            } else {
                PathBuf::from(&entry.path)
            };
            !check_path.is_file()
        })
        .map(|(k, _)| k.clone())
        .collect();
    let mut missing_ids: Vec<u64> = Vec::new();
    for k in stale_keys {
        if let Some(entry) = index.remove(&k) {
            outcome.missing += 1;
            outcome.removed_track_ids.push(entry.track_id);
            missing_ids.push(entry.track_id);
            outcome.items.push(LocalScanItem {
                path: entry.path,
                title: String::new(),
                track_id: entry.track_id,
                status: "missing".to_string(),
                reason: "文件已不存在，已从离线曲库移出".to_string(),
            });
        }
    }
    if !missing_ids.is_empty() {
        let _ = db.delete_downloads_batch(&missing_ids);
    }

    save_scan_index(db, &index)?;
    outcome.scan_dirs = remember_scan_dir(db, &display_root);
    // Keep aggregate counters exact but cap the verbose per-file detail list.
    outcome.items.truncate(MAX_SCAN_ITEMS);
    if !pending_rows.is_empty() {
        on_rows(&pending_rows);
    }
    Ok(outcome)
}

/// Register a single existing local audio file into the offline library (used
/// when restoring a playlist backup that references local file paths).
pub fn register_single_file(db: &Db, path: &Path) -> Result<DownloadRow, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取本地音频文件：{e}"))?;
    if !meta.is_file() {
        return Err("本地路径不是普通文件".to_string());
    }
    let ext = supported_audio_ext(path)
        .ok_or_else(|| "不支持的本地音频格式（仅支持 FLAC / MP3 / WAV / M4A / OGG / OPUS）".to_string())?;
    let display_path = strip_windows_extended_prefix(&path.to_string_lossy());
    let key = normalize_path_key(Path::new(&display_path));
    let size = meta.len();
    let mtime_ms = file_mtime_ms(&meta);

    let mut index = load_scan_index(db);
    if let Some(entry) = index.get(&key) {
        if entry.size == size && entry.mtime_ms == mtime_ms {
            if let Ok(Some(existing)) = db.get_download(entry.track_id) {
                if existing.state == "done" && existing.origin == ORIGIN_LOCAL_SCAN {
                    return Ok(existing);
                }
            }
        }
    }

    let existing_by_path = db
        .list_downloads()
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.origin == ORIGIN_LOCAL_SCAN && normalize_path_key(Path::new(&r.path)) == key);
    let track_id = if let Some(existing) = existing_by_path.as_ref() {
        existing.track_id
    } else if let Some(entry) = index.get(&key) {
        match db.get_download(entry.track_id) {
            Ok(None) => entry.track_id,
            _ => allocate_local_scan_id(db, Path::new(&display_path)),
        }
    } else {
        allocate_local_scan_id(db, Path::new(&display_path))
    };

    let probed = probe_audio_file(Path::new(&display_path), &ext);
    let row = DownloadRow {
        track_id,
        path: display_path.clone(),
        quality: local_quality_label(&probed.format, probed.bitrate_kbps),
        state: "done".to_string(),
        progress: 1.0,
        title: probed.title,
        artist: probed.artist,
        album: probed.album,
        cover_url: String::new(),
        error: String::new(),
        bytes: size,
        total_bytes: size,
        origin: ORIGIN_LOCAL_SCAN.to_string(),
    };
    db.upsert_download(&row)?;
    index.insert(
        key,
        LocalScanIndexEntry {
            track_id,
            size,
            mtime_ms,
            path: display_path,
        },
    );
    save_scan_index(db, &index)?;
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::download::tagger::{build_track_tags, write_silent_wav, write_tags};
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "furina-local-lib-test-{}-{}-{}",
            std::process::id(),
            tag,
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn filters_supported_hidden_and_temp_files() {
        assert!(is_supported_audio_file("song.flac"));
        assert!(is_supported_audio_file("SONG.MP3"));
        assert!(is_supported_audio_file("a.b.opus"));
        assert!(is_supported_audio_file("track.m4a"));
        assert!(!is_supported_audio_file(".hidden.mp3"));
        assert!(!is_supported_audio_file("song.flac.part"));
        assert!(!is_supported_audio_file("song.mp3.part"));
        assert!(!is_supported_audio_file("song.wav.tmp"));
        assert!(!is_supported_audio_file("~$temp.mp3"));
        assert!(!is_supported_audio_file("backup.mp3~"));
        assert!(!is_supported_audio_file("cover.jpg"));
        assert!(!is_supported_audio_file("notes.txt"));
        assert!(!is_supported_audio_file("noext"));
        assert_eq!(supported_audio_ext(Path::new("C:/m/a.FLAC")).as_deref(), Some("flac"));
        assert_eq!(supported_audio_ext(Path::new("C:/m/a.part")), None);
    }

    #[test]
    fn quality_labels_and_path_normalization() {
        assert_eq!(local_quality_label("flac", 900), "无损 FLAC");
        assert_eq!(local_quality_label("wav", 1411), "无损 WAV");
        assert_eq!(local_quality_label("mp3", 320), "高码率 MP3");
        assert_eq!(local_quality_label("mp3", 128), "标准");
        assert_eq!(local_quality_label("m4a", 200), "极高");
        assert_eq!(local_quality_label("opus", 0), "极高");
        assert_eq!(local_quality_label("mp3", 256), "高码率 MP3");
        assert_eq!(local_quality_label("m4a", 300), "高码率 AAC");

        assert_eq!(
            normalize_path_key(Path::new(r"D:\Music\Album\Song.FLAC")),
            "d:/music/album/song.flac"
        );
        assert_eq!(normalize_path_key(Path::new("C:/Music/")), "c:/music");
        assert_eq!(strip_windows_extended_prefix(r"\\?\C:\Music\a.flac"), r"C:\Music\a.flac");
        assert_eq!(
            strip_windows_extended_prefix(r"\\?\UNC\srv\share\a.mp3"),
            r"\\srv\share\a.mp3"
        );
        assert_eq!(normalize_display_dir(r"D:\Music\Albums\\"), r"D:\Music\Albums");
        assert_eq!(normalize_display_dir("D:\\"), "D:\\");
    }

    #[test]
    fn stable_ids_land_in_dedicated_range_and_probe_on_collision() {
        let db = Db::open_in_memory().unwrap();
        let a = Path::new(r"C:\Music\a.flac");
        let b = Path::new(r"C:\Music\b.flac");
        let id_a = stable_local_scan_id(a);
        let id_b = stable_local_scan_id(b);
        assert!(id_a >= LOCAL_SCAN_TRACK_ID_BASE);
        assert!(id_a < LOCAL_SCAN_TRACK_ID_BASE + LOCAL_SCAN_TRACK_ID_SPAN);
        assert!(id_a >= 9_000_000_000_000, "must not overlap NetEase or NCM id ranges");
        assert_eq!(id_a, stable_local_scan_id(a));
        assert_ne!(id_a, id_b);
        // Case / separator variations normalize to the same id.
        assert_eq!(id_a, stable_local_scan_id(Path::new("c:/music/A.FLAC")));

        // Occupy the base slot with a different path: allocation probes to the next free slot.
        let occupied = DownloadRow {
            track_id: id_a,
            path: r"C:\Other\different.mp3".into(),
            state: "done".into(),
            ..Default::default()
        };
        db.upsert_download(&occupied).unwrap();
        let allocated = allocate_local_scan_id(&db, a);
        assert_ne!(allocated, id_a);
        assert_eq!(allocated, id_a + 1);
        assert_eq!(allocate_local_scan_id(&db, a), allocated, "probe is deterministic");
    }

    #[test]
    fn probe_falls_back_gracefully_for_untagged_and_corrupt_files() {
        let dir = temp_dir("probe");
        let tagged_path = dir.join("tagged.wav");
        write_silent_wav(&tagged_path, 8000, 800).unwrap();
        write_tags(
            &tagged_path,
            &build_track_tags("深海星光", "芙宁娜", "枫丹水光", Some("[00:00.00]歌词".into()), None),
        )
        .unwrap();
        let meta = probe_audio_file(&tagged_path, "wav");
        assert_eq!(meta.title, "深海星光");
        assert_eq!(meta.artist, "芙宁娜");
        assert_eq!(meta.album, "枫丹水光");
        assert_eq!(meta.format, "wav");
        assert!(meta.has_lyrics);
        assert!(!meta.has_cover);
        assert!(meta.duration_ms > 0);
        assert!(probe_duration_ms(&tagged_path) > 0);

        let untagged = dir.join("纯音乐片段.wav");
        write_silent_wav(&untagged, 8000, 400).unwrap();
        let meta2 = probe_audio_file(&untagged, "wav");
        assert_eq!(meta2.title, "纯音乐片段");
        assert_eq!(meta2.artist, "未知歌手");
        assert_eq!(meta2.album, "");

        let bogus = dir.join("broken.mp3");
        std::fs::write(&bogus, b"not really an mp3").unwrap();
        let meta3 = probe_audio_file(&bogus, "mp3");
        assert_eq!(meta3.title, "broken");
        assert_eq!(meta3.artist, "未知歌手");
        assert_eq!(meta3.duration_ms, 0);
        assert_eq!(probe_duration_ms(&bogus), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_is_incremental_detects_updates_and_cleans_missing_rows() {
        let dir = temp_dir("scan");
        let db = Db::open_in_memory().unwrap();
        let sub = dir.join("album");
        std::fs::create_dir_all(&sub).unwrap();

        let song_a = dir.join("a.wav");
        write_silent_wav(&song_a, 8000, 400).unwrap();
        write_tags(
            &song_a,
            &build_track_tags("星夜独舞", "晨露工坊", "Fontaine", None, None),
        )
        .unwrap();
        let song_b = sub.join("sub_song.wav");
        write_silent_wav(&song_b, 8000, 200).unwrap();
        // Temp/hidden files must be skipped (counted but never indexed).
        std::fs::write(dir.join("a.wav.part"), b"partial").unwrap();
        std::fs::write(dir.join(".hidden.mp3"), b"hidden").unwrap();
        std::fs::write(dir.join("readme.txt"), b"not audio").unwrap();

        let mut synced: Vec<String> = Vec::new();
        let mut callback_batches = 0usize;
        let first = scan_folder(&db, &dir, &mut |rows| {
            callback_batches += 1;
            synced.extend(rows.iter().map(|r| r.path.clone()));
        })
        .unwrap();
        assert_eq!(callback_batches, 1, "scan syncs memory once with the whole batch");
        assert_eq!(first.added, 2, "items={:?}", first.items);
        assert_eq!(first.updated, 0);
        assert_eq!(first.unchanged, 0);
        assert_eq!(first.skipped, 2);
        assert_eq!(first.failed, 0);
        assert_eq!(synced.len(), 2);
        assert_eq!(first.scan_dirs.len(), 1);
        assert_eq!(list_scan_dirs(&db), first.scan_dirs);

        let rows = db.list_downloads().unwrap();
        assert_eq!(rows.len(), 2);
        let row_a = rows
            .iter()
            .find(|r| r.title == "星夜独舞")
            .expect("tagged row present");
        assert_eq!(row_a.artist, "晨露工坊");
        assert_eq!(row_a.album, "Fontaine");
        assert_eq!(row_a.state, "done");
        assert_eq!(row_a.quality, "无损 WAV");
        assert_eq!(row_a.origin, ORIGIN_LOCAL_SCAN);
        assert_eq!(
            row_a.track_id,
            stable_local_scan_id(&song_a),
            "row_path={} test_path={}",
            row_a.path,
            song_a.to_string_lossy()
        );
        let row_b = rows
            .iter()
            .find(|r| r.path.ends_with("sub_song.wav"))
            .expect("untagged row present");
        assert_eq!(row_b.title, "sub_song");
        assert_eq!(row_b.artist, "未知歌手");

        // Second scan without changes: everything unchanged, zero writes/re-reads.
        synced.clear();
        let second = scan_folder(&db, &dir, &mut |rows| {
            synced.extend(rows.iter().map(|r| r.path.clone()))
        })
        .unwrap();
        assert_eq!(second.added, 0);
        assert_eq!(second.updated, 0);
        assert_eq!(second.unchanged, 2);
        assert!(synced.is_empty(), "unchanged files must not touch the manager");
        assert_eq!(db.list_downloads().unwrap().len(), 2);

        // Re-scanning the same folder remembers it once (deduped).
        assert_eq!(list_scan_dirs(&db).len(), 1);

        // Modify one file (new size changes mtime/size fingerprint) -> updated only that row.
        write_silent_wav(&song_b, 8000, 900).unwrap();
        let third = scan_folder(&db, &dir, &mut |_| {}).unwrap();
        assert_eq!(third.updated, 1, "items={:?}", third.items);
        assert_eq!(third.added, 0);
        assert_eq!(third.unchanged, 1);
        assert_eq!(db.list_downloads().unwrap().len(), 2, "no duplicate rows");

        // Delete one file -> rescan marks it missing and removes the row.
        std::fs::remove_file(&song_a).unwrap();
        let fourth = scan_folder(&db, &dir, &mut |_| {}).unwrap();
        assert_eq!(fourth.missing, 1);
        assert_eq!(fourth.unchanged, 1);
        assert_eq!(fourth.removed_track_ids, vec![stable_local_scan_id(&song_a)]);
        let remaining = db.list_downloads().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].path, song_b.to_string_lossy());

        // The original file of the remaining row still exists after scanning.
        assert!(song_b.is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_handles_cjk_japanese_and_space_paths() {
        let dir = temp_dir("unicode");
        let nested = dir.join("枫丹 歌剧院 深夜");
        std::fs::create_dir_all(&nested).unwrap();
        let song = nested.join("日本語 の 夜 风 曲.wav");
        write_silent_wav(&song, 8000, 300).unwrap();
        write_tags(
            &song,
            &build_track_tags("夜风に揺れる水の光", "芙宁娜 & 那维莱特", "枫丹 水光", None, None),
        )
        .unwrap();

        let db = Db::open_in_memory().unwrap();
        let mut synced = Vec::new();
        let outcome = scan_folder(&db, &dir, &mut |rows| synced.extend(rows.to_vec())).unwrap();
        assert_eq!(outcome.added, 1, "items={:?}", outcome.items);
        assert_eq!(outcome.failed, 0);
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].path, song.to_string_lossy());
        assert_eq!(synced[0].title, "夜风に揺れる水の光");
        assert_eq!(synced[0].artist, "芙宁娜 & 那维莱特");
        assert_eq!(synced[0].state, "done");
        assert!(synced[0].track_id >= LOCAL_SCAN_TRACK_ID_BASE);

        // The same Unicode path is incrementally unchanged on a second scan.
        let second = scan_folder(&db, &dir, &mut |_| {}).unwrap();
        assert_eq!(second.unchanged, 1);
        assert_eq!(second.added, 0);
        assert_eq!(second.updated, 0);

        // Editing tags on this Unicode path must update the same row in place.
        write_tags(
            &song,
            &build_track_tags("夜风・改", "芙宁娜", "枫丹 水光", None, None),
        )
        .unwrap();
        let third = scan_folder(&db, &dir, &mut |_| {}).unwrap();
        assert_eq!(third.updated, 1, "items={:?}", third.items);
        let rows = db.list_downloads().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "夜风・改");
        assert_eq!(rows[0].track_id, synced[0].track_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_rejects_invalid_roots_and_honors_walk_limits() {
        let db = Db::open_in_memory().unwrap();
        assert!(scan_folder(&db, Path::new(""), &mut |_| {}).is_err());
        let dir = temp_dir("limits");
        let missing = dir.join("does-not-exist");
        assert!(scan_folder(&db, &missing, &mut |_| {}).is_err());

        let file = dir.join("file.wav");
        write_silent_wav(&file, 8000, 100).unwrap();
        assert!(scan_folder(&db, &file, &mut |_| {}).is_err());

        // Build nested dirs deeper than a tiny depth limit + many files in one dir.
        let deep = dir.join("d1").join("d2").join("d3");
        std::fs::create_dir_all(&deep).unwrap();
        write_silent_wav(&deep.join("deep.wav"), 8000, 100).unwrap();
        for i in 0..5 {
            write_silent_wav(&dir.join(format!("f{i}.wav")), 8000, 100).unwrap();
        }
        let limits = WalkLimits {
            max_depth: 1,
            max_entries_per_dir: 4,
            max_files: 3,
        };
        let walked = walk_audio_files(&dir, &limits);
        assert!(walked.files.len() <= 3, "max_files cap enforced");
        assert!(walked.skipped > 0, "depth / entry / file caps counted as skipped");
        assert!(walked.items.iter().any(|i| i.reason.contains("上限") || i.reason.contains("深度")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rescan_reuses_ids_and_single_file_registration_roundtrips() {
        let dir = temp_dir("single");
        let db = Db::open_in_memory().unwrap();
        let song = dir.join("hime.flac");
        // Not a playable FLAC payload: falls back to filename / 未知歌手 but is still indexed.
        std::fs::write(&song, b"junk-bytes-for-indexing").unwrap();
        let row = register_single_file(&db, &song).unwrap();
        assert_eq!(row.origin, ORIGIN_LOCAL_SCAN);
        assert_eq!(row.state, "done");
        assert_eq!(row.title, "hime");
        assert_eq!(row.artist, "未知歌手");
        assert_eq!(row.track_id, stable_local_scan_id(&song));
        assert_eq!(db.list_downloads().unwrap().len(), 1);

        // Registering again is idempotent and keeps the same id.
        let row2 = register_single_file(&db, &song).unwrap();
        assert_eq!(row2.track_id, row.track_id);
        assert_eq!(db.list_downloads().unwrap().len(), 1);

        // Unsupported formats are rejected.
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, b"x").unwrap();
        assert!(register_single_file(&db, &txt).is_err());

        // Removing from the index by track id drops only that entry.
        let song2 = dir.join("other.wav");
        write_silent_wav(&song2, 8000, 100).unwrap();
        register_single_file(&db, &song2).unwrap();
        assert_eq!(load_scan_index(&db).len(), 2);
        forget_index_by_track_ids(&db, &[row.track_id]);
        let idx = load_scan_index(&db);
        assert_eq!(idx.len(), 1);
        assert!(!idx.contains_key(&normalize_path_key(&song)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}