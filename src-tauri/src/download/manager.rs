//! Serial rate-limited offline downloader.
//!
//! * One job at a time with a random cool-down between jobs to avoid risk control.
//! * Pure [`QueueCore`] state machine (queued → running → tagging → done / failed /
//!   cancelled) is synchronously testable without any network.
//! * Finished files are tagged via [`super::tagger`] and recorded in SQLite `downloads`,
//!   which in turn drives the local-first playback route.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::sync::Notify;

use crate::api::client::ApiClient;
use crate::api::models::{DownloadTask, Track};
use crate::api::music;
use crate::download::tagger::{self, TrackTags};
use crate::storage::db::{Db, DownloadRow};

/// Maximum attempts (initial try + one retry) before a task is marked failed.
pub const MAX_ATTEMPTS: u32 = 2;

/// Cooldown window (ms) inserted between consecutive jobs.
pub const COOLDOWN_MIN_MS: u64 = 900;
pub const COOLDOWN_MAX_MS: u64 = 2400;

#[derive(Debug, Clone, PartialEq)]
pub struct DownloadSpec {
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: String,
    pub quality: String,
}

impl DownloadSpec {
    pub fn from_track(track: &Track, quality: &str) -> Self {
        Self {
            track_id: track.id,
            title: track.title.clone(),
            artist: track.artist.clone(),
            album: track.album.clone(),
            cover_url: track.cover_url.clone(),
            quality: quality.to_string(),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Pure download-queue state machine (single concurrency, UI ordered newest first).
#[derive(Debug, Clone)]
pub struct QueueCore {
    tasks: Vec<DownloadTask>,
    attempts: HashMap<u64, u32>,
    pending: VecDeque<u64>,
    max_attempts: u32,
}

impl Default for QueueCore {
    fn default() -> Self {
        Self::new(MAX_ATTEMPTS)
    }
}

impl QueueCore {
    pub fn new(max_attempts: u32) -> Self {
        Self {
            tasks: Vec::new(),
            attempts: HashMap::new(),
            pending: VecDeque::new(),
            max_attempts: max_attempts.max(1),
        }
    }

    pub fn snapshot(&self) -> Vec<DownloadTask> {
        self.tasks.clone()
    }

    pub fn get(&self, track_id: u64) -> Option<&DownloadTask> {
        self.tasks.iter().find(|t| t.track_id == track_id)
    }

    fn get_mut(&mut self, track_id: u64) -> Option<&mut DownloadTask> {
        self.tasks.iter_mut().find(|t| t.track_id == track_id)
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// Add a track to the queue. Re-enqueueing a done/active track is a no-op; a
    /// failed or cancelled track is reset to `queued`.
    pub fn enqueue(&mut self, spec: DownloadSpec) -> DownloadTask {
        if let Some(idx) = self.tasks.iter().position(|t| t.track_id == spec.track_id) {
            let was_reset = {
                let t = &mut self.tasks[idx];
                if matches!(t.state.as_str(), "failed" | "cancelled") {
                    t.state = "queued".into();
                    t.progress = 0.0;
                    t.bytes = 0;
                    t.total_bytes = 0;
                    t.error = None;
                    t.updated_at = now_ms();
                    true
                } else {
                    false
                }
            };
            if was_reset {
                self.attempts.insert(spec.track_id, 0);
                if !self.pending.contains(&spec.track_id) {
                    self.pending.push_back(spec.track_id);
                }
            }
            return self.tasks[idx].clone();
        }
        let task = DownloadTask {
            track_id: spec.track_id,
            title: spec.title,
            artist: spec.artist,
            album: spec.album,
            cover_url: spec.cover_url,
            quality: spec.quality,
            state: "queued".into(),
            progress: 0.0,
            bytes: 0,
            total_bytes: 0,
            path: String::new(),
            error: None,
            local_priority: false,
            origin: String::new(),
            updated_at: now_ms(),
        };
        self.tasks.insert(0, task.clone());
        self.attempts.insert(spec.track_id, 0);
        self.pending.push_back(spec.track_id);
        task
    }

    /// Pop the next queued job and flip it to `running`.
    pub fn next_job(&mut self) -> Option<DownloadTask> {
        while let Some(id) = self.pending.pop_front() {
            let is_queued = self.get(id).map(|t| t.state == "queued").unwrap_or(false);
            if is_queued {
                let t = self.get_mut(id)?;
                t.state = "running".into();
                t.error = None;
                t.updated_at = now_ms();
                let task = t.clone();
                return Some(task);
            }
        }
        None
    }

    /// Update byte progress for a running task. Progress stays < 1.0 until `mark_done`.
    pub fn update_progress(&mut self, track_id: u64, bytes: u64, total_bytes: u64) -> bool {
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if t.state != "running" {
            return false;
        }
        t.bytes = bytes;
        if total_bytes > 0 {
            t.total_bytes = total_bytes;
            t.progress = (bytes as f64 / total_bytes as f64).clamp(0.0, 0.995);
        } else if bytes > 0 {
            // Unknown length: approach 0.9 asymptotically so the bar still animates.
            t.progress = (0.9 * (1.0 - (-(bytes as f64) / 4_000_000.0).exp())).min(0.9);
        }
        t.updated_at = now_ms();
        true
    }

    /// File finished downloading; metadata tagging is in progress.
    pub fn mark_tagging(&mut self, track_id: u64) -> bool {
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if t.state != "running" {
            return false;
        }
        t.state = "tagging".into();
        t.updated_at = now_ms();
        true
    }

    /// Tag writing finished (or was skipped); task becomes a local-priority offline file.
    pub fn mark_done(&mut self, track_id: u64, path: &str, file_size: u64) -> bool {
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if t.state == "cancelled" {
            return false;
        }
        t.state = "done".into();
        t.progress = 1.0;
        t.path = path.to_string();
        if file_size > 0 {
            t.bytes = file_size;
            t.total_bytes = file_size.max(t.total_bytes);
        }
        t.error = None;
        t.local_priority = true;
        t.updated_at = now_ms();
        true
    }

    /// Record a failure. Returns `true` when the job was automatically re-queued.
    pub fn mark_failed(&mut self, track_id: u64, error: &str) -> bool {
        let attempt = {
            let slot = self.attempts.entry(track_id).or_insert(0);
            *slot += 1;
            *slot
        };
        let max = self.max_attempts;
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if t.state == "cancelled" {
            return false;
        }
        t.error = Some(error.to_string());
        t.updated_at = now_ms();
        if attempt < max {
            t.state = "queued".into();
            t.progress = 0.0;
            t.bytes = 0;
            if !self.pending.contains(&track_id) {
                self.pending.push_front(track_id);
            }
            true
        } else {
            t.state = "failed".into();
            false
        }
    }

    /// Cancel a queued/running/tagging task.
    pub fn cancel(&mut self, track_id: u64) -> bool {
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if matches!(t.state.as_str(), "done" | "failed" | "cancelled") {
            return false;
        }
        t.state = "cancelled".into();
        t.progress = 0.0;
        t.updated_at = now_ms();
        self.pending.retain(|id| *id != track_id);
        true
    }

    /// Reset a failed/cancelled task back to `queued`.
    pub fn retry(&mut self, track_id: u64) -> bool {
        let Some(t) = self.get_mut(track_id) else {
            return false;
        };
        if !matches!(t.state.as_str(), "failed" | "cancelled") {
            return false;
        }
        t.state = "queued".into();
        t.progress = 0.0;
        t.bytes = 0;
        t.total_bytes = 0;
        t.error = None;
        t.updated_at = now_ms();
        self.attempts.insert(track_id, 0);
        if !self.pending.contains(&track_id) {
            self.pending.push_back(track_id);
        }
        true
    }

    /// Remove a task from the queue entirely.
    pub fn remove(&mut self, track_id: u64) -> Option<DownloadTask> {
        self.pending.retain(|id| *id != track_id);
        self.attempts.remove(&track_id);
        let idx = self.tasks.iter().position(|t| t.track_id == track_id)?;
        Some(self.tasks.remove(idx))
    }

    /// Remove many tasks in a single O(N) pass (used by batch removals).
    pub fn remove_many(&mut self, ids: &HashSet<u64>) -> Vec<DownloadTask> {
        if ids.is_empty() {
            return Vec::new();
        }
        self.pending.retain(|id| !ids.contains(id));
        for id in ids {
            self.attempts.remove(id);
        }
        let mut removed = Vec::new();
        let mut kept = Vec::with_capacity(self.tasks.len());
        for task in self.tasks.drain(..) {
            if ids.contains(&task.track_id) {
                removed.push(task);
            } else {
                kept.push(task);
            }
        }
        self.tasks = kept;
        removed
    }

    /// Restore tasks persisted by a previous session. Interrupted tasks become retryable failures.
    pub fn restore(&mut self, rows: Vec<DownloadRow>, file_size: impl Fn(&str) -> u64) {
        for row in rows {
            let done = row.state == "done";
            let size = if done { file_size(&row.path) } else { row.bytes };
            let interrupted = matches!(row.state.as_str(), "running" | "tagging" | "queued");
            let task = DownloadTask {
                track_id: row.track_id,
                title: row.title,
                artist: row.artist,
                album: row.album,
                cover_url: row.cover_url,
                quality: row.quality,
                state: if interrupted {
                    "failed".into()
                } else {
                    row.state.clone()
                },
                progress: if done { 1.0 } else { row.progress },
                bytes: if done && size > 0 { size } else { row.bytes },
                total_bytes: row.total_bytes.max(if done { size } else { 0 }),
                path: row.path,
                error: if interrupted {
                    Some("上次下载被中断，可重试".into())
                } else if row.error.is_empty() {
                    None
                } else {
                    Some(row.error)
                },
                local_priority: done && size > 0,
                origin: row.origin.clone(),
                updated_at: now_ms(),
            };
            self.tasks.push(task);
        }
    }

    /// Insert or replace a finished offline task (used by local `.ncm` conversion)
    /// at the front of the list so it is immediately discoverable.
    pub fn upsert_done_row(&mut self, row: &DownloadRow, file_size: u64) -> DownloadTask {
        let task = done_task_from_row(row, file_size);
        self.pending.retain(|id| *id != task.track_id);
        self.attempts.remove(&task.track_id);
        if let Some(idx) = self.tasks.iter().position(|t| t.track_id == task.track_id) {
            self.tasks.remove(idx);
        }
        self.tasks.insert(0, task.clone());
        task
    }

    /// Update an already-finished task's metadata in place, preserving its list
    /// position (used when editing tags of an existing offline file — the row
    /// must not jump to the top and shift the user's scroll position). If the
    /// task is not present it is inserted at the front like `upsert_done_row`.
    pub fn update_done_row(&mut self, row: &DownloadRow, file_size: u64) -> DownloadTask {
        let mut task = done_task_from_row(row, file_size);
        if file_size > 0 {
            task.bytes = file_size;
            task.total_bytes = file_size;
        }
        if let Some(idx) = self.tasks.iter().position(|t| t.track_id == task.track_id) {
            self.tasks[idx] = task.clone();
        } else {
            self.pending.retain(|id| *id != task.track_id);
            self.attempts.remove(&task.track_id);
            self.tasks.insert(0, task.clone());
        }
        task
    }

    /// Batch version of [`Self::upsert_done_row`] used by local-folder scans:
    /// one pass over the task list (O(N + K)) instead of K × O(N) `remove` /
    /// `insert(0)` shifts.
    pub fn upsert_done_rows(&mut self, rows: &[(DownloadRow, u64)]) {
        if rows.is_empty() {
            return;
        }
        let replace_ids: std::collections::HashSet<u64> =
            rows.iter().map(|(r, _)| r.track_id).collect();
        self.pending.retain(|id| !replace_ids.contains(id));
        for id in &replace_ids {
            self.attempts.remove(id);
        }
        // Match sequential insert(0) ordering: last processed row ends up first.
        let mut incoming: Vec<DownloadTask> = rows
            .iter()
            .map(|(row, size)| done_task_from_row(row, *size))
            .collect();
        incoming.reverse();
        let mut kept: Vec<DownloadTask> = Vec::with_capacity(self.tasks.len());
        for task in self.tasks.drain(..) {
            if !replace_ids.contains(&task.track_id) {
                kept.push(task);
            }
        }
        incoming.extend(kept);
        self.tasks = incoming;
    }
}

fn done_task_from_row(row: &DownloadRow, file_size: u64) -> DownloadTask {
    DownloadTask {
        track_id: row.track_id,
        title: row.title.clone(),
        artist: row.artist.clone(),
        album: row.album.clone(),
        cover_url: row.cover_url.clone(),
        quality: row.quality.clone(),
        state: "done".into(),
        progress: 1.0,
        bytes: if file_size > 0 { file_size } else { row.bytes },
        total_bytes: row.total_bytes.max(file_size),
        path: row.path.clone(),
        error: None,
        local_priority: file_size > 0,
        origin: row.origin.clone(),
        updated_at: now_ms(),
    }
}

/// Random cool-down between jobs (ms).
pub fn random_cooldown_ms() -> u64 {
    COOLDOWN_MIN_MS + rand::random::<u64>() % (COOLDOWN_MAX_MS - COOLDOWN_MIN_MS + 1)
}

/// Sanitize a filename component for Windows/macOS/Linux.
pub fn sanitize_filename(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' | '\r' | '\n' | '\t') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_end_matches('.').trim();
    let mut s: String = trimmed.chars().take(80).collect();
    if s.is_empty() {
        s = "track".to_string();
    }
    // Windows reserved device names.
    let upper = s.to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "LPT1", "LPT2", "LPT3"];
    if reserved.contains(&upper.as_str()) {
        s.push('_');
    }
    s
}

/// Build `"<artist> - <title>.<ext>"`, avoiding collisions with unrelated existing files.
pub fn target_file_path(dir: &Path, artist: &str, title: &str, ext: &str, track_id: u64) -> PathBuf {
    let stem = format!("{} - {}", sanitize_filename(artist), sanitize_filename(title));
    let candidate = dir.join(format!("{stem}.{ext}"));
    if !candidate.exists() {
        return candidate;
    }
    // Never reuse a file that may belong to a different track: tag with the track id.
    let tagged = dir.join(format!("{stem} [{track_id}].{ext}"));
    if !tagged.exists() {
        return tagged;
    }
    let mut n = 2;
    loop {
        let next = dir.join(format!("{stem} [{track_id}] ({n}).{ext}"));
        if !next.exists() {
            return next;
        }
        n += 1;
    }
}

/// Extract a sane audio extension from a resolved stream URL.
pub fn extension_from_url(url: &str) -> &'static str {
    let path = url.split('?').next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => "mp3",
        "flac" => "flac",
        "m4a" | "mp4" => "m4a",
        "aac" => "aac",
        "ogg" | "oga" => "ogg",
        "opus" => "opus",
        "wav" => "wav",
        _ => "mp3",
    }
}

/// Local-first route lookup: returns the offline file path when the track is
/// downloaded (`state == done`) and the file exists with non-zero length.
pub fn local_offline_path(db: &Db, track_id: u64) -> Option<String> {
    let row = db.get_download(track_id).ok().flatten()?;
    if row.state != "done" || row.path.trim().is_empty() {
        return None;
    }
    let meta = std::fs::metadata(Path::new(&row.path)).ok()?;
    if meta.is_file() && meta.len() > 0 {
        Some(row.path)
    } else {
        None
    }
}

fn task_to_row(task: &DownloadTask) -> DownloadRow {
    DownloadRow {
        track_id: task.track_id,
        path: task.path.clone(),
        quality: task.quality.clone(),
        state: task.state.clone(),
        progress: task.progress,
        title: task.title.clone(),
        artist: task.artist.clone(),
        album: task.album.clone(),
        cover_url: task.cover_url.clone(),
        error: task.error.clone().unwrap_or_default(),
        bytes: task.bytes,
        total_bytes: task.total_bytes,
        origin: task.origin.clone(),
    }
}

/// Minimal interval between automatic local-priority revalidation sweeps.
/// `snapshot()` never performs per-call file stats; external deletions are
/// picked up at this low cadence (or explicitly via [`DownloadManager::refresh_local`]).
pub const LOCAL_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

/// Counts `fs::metadata` probes performed by local-priority validation
/// (diagnostics + regression tests that assert `snapshot()` does no file I/O).
static LOCAL_STAT_PROBES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn local_stat_probes() -> u64 {
    LOCAL_STAT_PROBES.load(Ordering::Relaxed)
}

fn probe_file_available(path: &str) -> bool {
    LOCAL_STAT_PROBES.fetch_add(1, Ordering::Relaxed);
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

/// Removes an in-progress `.part` file on every early return (timeout, write
/// error, rename failure or task cancellation) unless the download succeeded.
struct PartFileGuard {
    path: PathBuf,
    armed: bool,
}

impl PartFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PartFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Resident download manager managed by Tauri (`app.manage`).
pub struct DownloadManager {
    core: Mutex<QueueCore>,
    cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    wake: Notify,
    db: Arc<Db>,
    api: Arc<ApiClient>,
    http: reqwest::Client,
    dir: Mutex<PathBuf>,
    last_local_refresh: Mutex<Option<Instant>>,
}

impl DownloadManager {
    pub fn new(db: Arc<Db>, api: Arc<ApiClient>, download_dir: PathBuf) -> Self {
        let mut core = QueueCore::default();
        if let Ok(rows) = db.list_downloads() {
            core.restore(rows, |p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0));
        }
        let http = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0")
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(600))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            core: Mutex::new(core),
            cancels: Mutex::new(HashMap::new()),
            wake: Notify::new(),
            db,
            api,
            http,
            dir: Mutex::new(download_dir),
            // `core.restore` already validated done files once; avoid a second
            // full stat sweep at startup.
            last_local_refresh: Mutex::new(Some(Instant::now())),
        }
    }

    pub fn set_dir(&self, dir: PathBuf) {
        if let Ok(mut d) = self.dir.lock() {
            *d = dir;
        }
    }

    pub fn dir(&self) -> PathBuf {
        self.dir
            .lock()
            .map(|d| d.clone())
            .unwrap_or_else(|_| PathBuf::from("."))
    }

    /// Revalidate `local_priority` for done tasks. File stats run OUTSIDE the
    /// core queue lock so download workers and progress updates are never blocked.
    pub fn refresh_local(&self) {
        let done_items: Vec<(u64, String)> = match self.core.lock() {
            Ok(core) => core
                .tasks
                .iter()
                .filter(|t| t.state == "done")
                .map(|t| (t.track_id, t.path.clone()))
                .collect(),
            Err(_) => return,
        };
        let availability: HashMap<u64, bool> = done_items
            .into_iter()
            .map(|(id, path)| (id, probe_file_available(&path)))
            .collect();
        if let Ok(mut core) = self.core.lock() {
            for task in core.tasks.iter_mut() {
                if let Some(ok) = availability.get(&task.track_id) {
                    task.local_priority = *ok;
                }
            }
        }
        if let Ok(mut last) = self.last_local_refresh.lock() {
            *last = Some(Instant::now());
        }
    }

    fn maybe_refresh_local(&self) {
        let due = self
            .last_local_refresh
            .lock()
            .map(|last| last.map_or(true, |t| t.elapsed() >= LOCAL_REFRESH_INTERVAL))
            .unwrap_or(false);
        if due {
            self.refresh_local();
        }
    }

    /// Pure in-memory snapshot: no filesystem stats on the hot path.
    pub fn snapshot(&self) -> Vec<DownloadTask> {
        self.maybe_refresh_local();
        self.core.lock().map(|c| c.snapshot()).unwrap_or_default()
    }

    /// Update only the in-memory queue core from a persisted row (no extra DB write).
    pub fn sync_memory_row(&self, row: &DownloadRow) {
        let size = std::fs::metadata(&row.path)
            .map(|m| m.len())
            .unwrap_or(row.bytes);
        if let Ok(mut core) = self.core.lock() {
            core.upsert_done_row(row, size);
        }
    }

    /// Batch merge rows produced by a local-folder scan into the queue core
    /// (single lock, single linear pass, no extra filesystem probes — the scan
    /// already read each file's size).
    pub fn sync_memory_rows(&self, rows: &[DownloadRow]) {
        if rows.is_empty() {
            return;
        }
        let pairs: Vec<(DownloadRow, u64)> = rows.iter().map(|r| (r.clone(), r.bytes)).collect();
        if let Ok(mut core) = self.core.lock() {
            core.upsert_done_rows(&pairs);
        }
    }

    /// Register an externally produced offline file (e.g. a decrypted `.ncm` or a
    /// scanned local track) so it shows up in `download_list` and the offline
    /// library without a restart.
    pub fn register_completed(&self, row: &DownloadRow) {
        self.sync_memory_row(row);
        let _ = self.db.upsert_download(row);
    }

    /// Persist + sync metadata edits for an existing offline task **in place**
    /// (no reordering) and with the fresh file size for cache statistics.
    pub fn update_completed_in_place(&self, row: &DownloadRow) {
        let size = std::fs::metadata(&row.path)
            .map(|m| m.len())
            .unwrap_or(row.bytes);
        if let Ok(mut core) = self.core.lock() {
            core.update_done_row(row, size);
        }
        let _ = self.db.upsert_download(row);
    }

    /// Drop a task from the in-memory queue core without touching the database or
    /// any file (used when a rescan detects files that disappeared).
    pub fn forget_task(&self, track_id: u64) {
        if let Ok(mut core) = self.core.lock() {
            let _ = core.remove(track_id);
        }
    }

    /// Enqueue tracks; persistence row is written immediately so the queue survives restarts.
    pub fn enqueue(&self, specs: Vec<DownloadSpec>) -> Vec<DownloadTask> {
        let mut rows = Vec::new();
        if let Ok(mut core) = self.core.lock() {
            for spec in specs {
                let task = core.enqueue(spec);
                if task.state == "queued" {
                    rows.push(task_to_row(&task));
                }
            }
        }
        for row in rows {
            let _ = self.db.upsert_download(&row);
        }
        self.wake.notify_one();
        self.snapshot()
    }

    pub fn cancel(&self, track_id: u64) -> Vec<DownloadTask> {
        if let Ok(mut core) = self.core.lock() {
            if core.cancel(track_id) {
                if let Some(task) = core.get(track_id).cloned() {
                    let _ = self.db.upsert_download(&task_to_row(&task));
                }
            }
        }
        if let Ok(flags) = self.cancels.lock() {
            if let Some(flag) = flags.get(&track_id) {
                flag.store(true, Ordering::SeqCst);
            }
        }
        self.snapshot()
    }

    pub fn retry(&self, track_id: u64) -> Vec<DownloadTask> {
        if let Ok(mut core) = self.core.lock() {
            if core.retry(track_id) {
                if let Some(task) = core.get(track_id).cloned() {
                    let _ = self.db.upsert_download(&task_to_row(&task));
                }
            }
        }
        self.wake.notify_one();
        self.snapshot()
    }

    /// Remove a single task and its SQLite row (see [`Self::remove_many`]).
    pub fn remove(&self, track_id: u64) -> Vec<DownloadTask> {
        self.remove_many(&[track_id])
    }

    /// Remove many tasks in one shot: one preload of persisted rows, one queue
    /// pass, one batch SQLite delete, and a single scan-index rewrite for all
    /// removed `local_scan` entries. Files produced inside the app download
    /// directory are deleted, while files indexed from a user's local music folder
    /// (`origin == "local_scan"`) are ONLY removed from the library index — the
    /// original user audio file is NEVER deleted.
    pub fn remove_many(&self, track_ids: &[u64]) -> Vec<DownloadTask> {
        let ids: HashSet<u64> = track_ids.iter().copied().collect();
        if ids.is_empty() {
            return self.snapshot();
        }
        // Snapshot persisted rows once: active-task cancellation rewrites rows from
        // memory (which may not know the file path yet), so read first.
        let stored: HashMap<u64, DownloadRow> = self
            .db
            .list_downloads()
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.track_id, r))
            .collect();
        // Signal running worker jobs to stop.
        if let Ok(flags) = self.cancels.lock() {
            for id in &ids {
                if let Some(flag) = flags.get(id) {
                    flag.store(true, Ordering::SeqCst);
                }
            }
        }
        let removed: Vec<DownloadTask> = match self.core.lock() {
            Ok(mut core) => {
                for id in &ids {
                    let _ = core.cancel(*id);
                }
                core.remove_many(&ids)
            }
            Err(_) => Vec::new(),
        };
        if let Ok(mut flags) = self.cancels.lock() {
            for id in &ids {
                flags.remove(id);
            }
        }
        let mut file_paths: Vec<String> = Vec::new();
        let mut local_scan_ids: Vec<u64> = Vec::new();
        for id in &ids {
            let stored_row = stored.get(id);
            let removed_task = removed.iter().find(|t| t.track_id == *id);
            let is_local_scan = stored_row
                .map(|r| r.origin == super::local_library::ORIGIN_LOCAL_SCAN)
                .unwrap_or(false)
                || removed_task
                    .map(|t| t.origin == super::local_library::ORIGIN_LOCAL_SCAN)
                    .unwrap_or(false);
            if is_local_scan {
                local_scan_ids.push(*id);
                continue;
            }
            if let Some(t) = removed_task {
                if !t.path.is_empty() && !file_paths.contains(&t.path) {
                    file_paths.push(t.path.clone());
                }
            }
            if let Some(r) = stored_row {
                if !r.path.is_empty() && !file_paths.contains(&r.path) {
                    file_paths.push(r.path.clone());
                }
            }
        }
        for p in file_paths {
            if Path::new(&p).is_file() {
                let _ = std::fs::remove_file(&p);
            }
        }
        if !local_scan_ids.is_empty() {
            // One index load/rewrite for the whole batch.
            super::local_library::forget_index_by_track_ids(&self.db, &local_scan_ids);
        }
        let all_ids: Vec<u64> = ids.into_iter().collect();
        let _ = self.db.delete_downloads_batch(&all_ids);
        self.snapshot()
    }

    /// Drain jobs until the queue is empty. Awaited by the resident worker task.
    pub async fn run_worker(self: Arc<Self>) {
        let mut last_finished: Option<Instant> = None;
        loop {
            self.wake.notified().await;
            self.drain(&mut last_finished).await;
        }
    }

    async fn drain(self: &Arc<Self>, last_finished: &mut Option<Instant>) {
        while let Some(task) = self.begin_next() {
            if let Some(prev) = *last_finished {
                let cd = random_cooldown_ms();
                let elapsed = prev.elapsed().as_millis() as u64;
                if elapsed < cd {
                    tokio::time::sleep(Duration::from_millis(cd - elapsed)).await;
                }
            }
            let id = task.track_id;
            self.run_job(task).await;
            let flag = self.cancels.lock().ok().and_then(|mut m| m.remove(&id));
            drop(flag);
            *last_finished = Some(Instant::now());
        }
    }

    fn begin_next(&self) -> Option<DownloadTask> {
        let mut core = self.core.lock().ok()?;
        let task = core.next_job()?;
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut flags) = self.cancels.lock() {
            flags.insert(task.track_id, flag);
        }
        Some(task)
    }

    fn is_cancelled(&self, track_id: u64) -> bool {
        self.cancels
            .lock()
            .ok()
            .and_then(|m| m.get(&track_id).cloned())
            .map(|f| f.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    fn persist(&self, track_id: u64) {
        if let Ok(core) = self.core.lock() {
            if let Some(task) = core.get(track_id) {
                let _ = self.db.upsert_download(&task_to_row(task));
            }
        }
    }

    fn fail(&self, track_id: u64, err: &str) {
        let requeued = self
            .core
            .lock()
            .map(|mut c| c.mark_failed(track_id, err))
            .unwrap_or(false);
        eprintln!("[download] track={track_id} failed: {err} (requeued={requeued})");
        self.persist(track_id);
        if requeued {
            self.wake.notify_one();
        }
    }

    async fn run_job(self: &Arc<Self>, task: DownloadTask) {
        let id = task.track_id;
        let result = self.execute(task).await;
        match result {
            Ok(()) => {}
            Err(JobError::Cancelled) => {
                eprintln!("[download] track={id} cancelled");
                self.persist(id);
            }
            Err(JobError::Failed(msg)) => {
                if self.is_cancelled(id) {
                    self.persist(id);
                } else {
                    self.fail(id, &msg);
                }
            }
        }
    }

    async fn execute(&self, task: DownloadTask) -> Result<(), JobError> {
        let id = task.track_id;
        if self.is_cancelled(id) {
            return Err(JobError::Cancelled);
        }
        let track_url = music::song_url_v1(&self.api, id, &task.quality)
            .await
            .map_err(JobError::Failed)?;
        let url = track_url
            .url
            .filter(|u| !u.trim().is_empty())
            .ok_or_else(|| JobError::Failed("版权受限或无可用音源".to_string()))?;

        let dir = self.dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| JobError::Failed(format!("创建下载目录失败: {e}")))?;
        let ext = extension_from_url(&url);
        let final_path = target_file_path(&dir, &task.artist, &task.title, ext, id);
        let part_path = final_path.with_extension(format!("{ext}.part"));
        let mut part_guard = PartFileGuard::new(part_path.clone());

        let resp = self
            .http
            .get(&url)
            .header(reqwest::header::REFERER, "https://music.163.com/")
            .send()
            .await
            .map_err(|e| JobError::Failed(format!("请求音频失败: {e}")))?;
        if !resp.status().is_success() {
            return Err(JobError::Failed(format!("音频服务器返回 {}", resp.status())));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| JobError::Failed(format!("创建临时文件失败: {e}")))?;
        let mut resp = resp;
        let mut bytes: u64 = 0;
        loop {
            if self.is_cancelled(id) {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                return Err(JobError::Cancelled);
            }
            let chunk = tokio::time::timeout(Duration::from_secs(30), resp.chunk())
                .await
                .map_err(|_| JobError::Failed("下载读取超时".to_string()))?
                .map_err(|e| JobError::Failed(format!("下载中断: {e}")))?;
            let Some(chunk) = chunk else { break };
            use tokio::io::AsyncWriteExt;
            file.write_all(&chunk)
                .await
                .map_err(|e| JobError::Failed(format!("写入文件失败: {e}")))?;
            bytes += chunk.len() as u64;
            if let Ok(mut core) = self.core.lock() {
                core.update_progress(id, bytes, total);
            }
        }
        use tokio::io::AsyncWriteExt;
        let _ = file.flush().await;
        drop(file);
        if bytes == 0 {
            let _ = std::fs::remove_file(&part_path);
            return Err(JobError::Failed("下载内容为空".to_string()));
        }
        if self.is_cancelled(id) {
            let _ = std::fs::remove_file(&part_path);
            return Err(JobError::Cancelled);
        }
        if final_path.exists() {
            let _ = std::fs::remove_file(&final_path);
        }
        std::fs::rename(&part_path, &final_path)
            .map_err(|e| JobError::Failed(format!("保存文件失败: {e}")))?;
        part_guard.disarm();

        if let Ok(mut core) = self.core.lock() {
            core.mark_tagging(id);
        }
        self.persist(id);

        // Metadata tagging is best effort: a tag failure must never lose the audio file.
        let lyrics = match music::lyric_new(&self.api, id).await {
            Ok(lyric) => {
                let lrc = tagger::lrc_from_lyric(&lyric);
                if lrc.trim().is_empty() { None } else { Some(lrc) }
            }
            Err(_) => None,
        };
        let cover = self.fetch_cover(&task.cover_url).await;
        if self.is_cancelled(id) {
            let _ = std::fs::remove_file(&final_path);
            return Err(JobError::Cancelled);
        }
        let tags = TrackTags {
            title: task.title.clone(),
            artist: task.artist.clone(),
            album: task.album.clone(),
            album_artist: task.artist.clone(),
            track_number: None,
            lyrics,
            cover: cover.map(|(bytes, mime)| tagger::CoverArt { bytes, mime }),
        };
        if let Err(err) = tagger::write_tags(&final_path, &tags) {
            eprintln!("[download] tag track={id} skipped: {err}");
        }

        let file_size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(bytes);
        let path_str = final_path.to_string_lossy().into_owned();
        let ok = self
            .core
            .lock()
            .map(|mut c| c.mark_done(id, &path_str, file_size))
            .unwrap_or(false);
        if ok {
            self.persist(id);
            eprintln!("[download] track={id} done -> {path_str} ({file_size} bytes)");
            Ok(())
        } else {
            Err(JobError::Cancelled)
        }
    }

    async fn fetch_cover(&self, url: &str) -> Option<(Vec<u8>, String)> {
        let url = url.trim();
        if url.is_empty() {
            return None;
        }
        let resp = self.http.get(url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let bytes = resp.bytes().await.ok()?.to_vec();
        if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 {
            return None;
        }
        let mime = tagger::sniff_image_mime(&bytes);
        Some((bytes, mime))
    }
}

enum JobError {
    Cancelled,
    Failed(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(id: u64, title: &str) -> DownloadSpec {
        DownloadSpec {
            track_id: id,
            title: title.to_string(),
            artist: "HOYO-MiX".into(),
            album: "Fontaine".into(),
            cover_url: "https://example.com/c.jpg".into(),
            quality: "hires".into(),
        }
    }

    #[test]
    fn queue_runs_one_job_at_a_time_in_fifo_order() {
        let mut q = QueueCore::default();
        q.enqueue(spec(1, "One"));
        q.enqueue(spec(2, "Two"));
        q.enqueue(spec(3, "Three"));
        assert_eq!(q.snapshot().len(), 3);
        // Newest task is shown first in the UI.
        assert_eq!(q.snapshot()[0].track_id, 3);
        assert_eq!(q.pending_len(), 3);

        let first = q.next_job().unwrap();
        assert_eq!(first.track_id, 1);
        assert_eq!(first.state, "running");
        let second = q.next_job().unwrap();
        assert_eq!(second.track_id, 2);
        assert_eq!(second.state, "running");
        assert!(q.next_job().is_some());
        assert!(q.next_job().is_none());
    }

    #[test]
    fn progress_tagging_done_lifecycle() {
        let mut q = QueueCore::default();
        q.enqueue(spec(10, "Track"));
        // Enqueueing again while queued/running/done is idempotent.
        q.enqueue(spec(10, "Track"));
        assert_eq!(q.snapshot().len(), 1);
        assert_eq!(q.pending_len(), 1);

        q.next_job().unwrap();
        assert!(q.update_progress(10, 500, 1000));
        let t = q.get(10).unwrap();
        assert!((t.progress - 0.5).abs() < 1e-6);
        assert_eq!(t.bytes, 500);
        assert_eq!(t.total_bytes, 1000);

        // Progress with unknown total stays below 1.
        assert!(q.update_progress(10, 250, 0));
        assert!(q.get(10).unwrap().progress < 1.0);

        assert!(q.mark_tagging(10));
        assert_eq!(q.get(10).unwrap().state, "tagging");
        assert!(!q.update_progress(10, 1, 2), "progress ignored while tagging");

        assert!(q.mark_done(10, "C:/Music/a.flac", 4096));
        let t = q.get(10).unwrap();
        assert_eq!(t.state, "done");
        assert_eq!(t.progress, 1.0);
        assert_eq!(t.path, "C:/Music/a.flac");
        assert_eq!(t.bytes, 4096);
        assert!(t.local_priority);
        assert!(q.next_job().is_none(), "done tasks are never re-dispatched");
    }

    #[test]
    fn failure_auto_requeues_once_then_marks_failed_and_retry_resets() {
        let mut q = QueueCore::new(2);
        q.enqueue(spec(20, "Flaky"));
        let job = q.next_job().unwrap();
        assert_eq!(job.track_id, 20);

        // First failure: automatically re-queued at the front.
        assert!(q.mark_failed(20, "timeout"));
        let t = q.get(20).unwrap();
        assert_eq!(t.state, "queued");
        assert_eq!(t.error.as_deref(), Some("timeout"));
        assert_eq!(q.pending_len(), 1);

        let job = q.next_job().unwrap();
        assert_eq!(job.track_id, 20);
        assert_eq!(job.error, None);

        // Second failure: exhausted attempts -> failed.
        assert!(!q.mark_failed(20, "still broken"));
        let t = q.get(20).unwrap();
        assert_eq!(t.state, "failed");
        assert_eq!(t.error.as_deref(), Some("still broken"));
        assert!(q.next_job().is_none());
        assert!(!q.mark_failed(20, "not running")); // no-op for unknown/attempt counting guard

        // Manual retry clears the error and resets attempts.
        assert!(q.retry(20));
        let t = q.get(20).unwrap();
        assert_eq!(t.state, "queued");
        assert_eq!(t.error, None);
        assert_eq!(q.pending_len(), 1);
        assert!(!q.retry(20), "queued task cannot retry");
        let job = q.next_job().unwrap();
        assert_eq!(job.state, "running");
        assert!(q.mark_failed(20, "again").eq(&true), "attempt counter was reset");
    }

    #[test]
    fn cancel_works_for_queued_and_running_but_not_done() {
        let mut q = QueueCore::default();
        q.enqueue(spec(30, "A"));
        q.enqueue(spec(31, "B"));
        q.enqueue(spec(32, "C"));

        // Cancel queued task removes it from pending.
        assert!(q.cancel(31));
        assert_eq!(q.get(31).unwrap().state, "cancelled");
        assert_eq!(q.pending_len(), 2);

        let job = q.next_job().unwrap();
        assert_eq!(job.track_id, 30);
        // Cancel the running one: subsequent progress/done/failed calls are ignored.
        assert!(q.cancel(30));
        assert_eq!(q.get(30).unwrap().state, "cancelled");
        assert!(!q.update_progress(30, 10, 100));
        assert!(!q.mark_done(30, "x", 10));
        assert!(!q.mark_failed(30, "x"));

        let job = q.next_job().unwrap();
        assert_eq!(job.track_id, 32);
        assert!(q.mark_done(32, "C:/c.mp3", 1));
        assert!(!q.cancel(32), "done task cannot be cancelled");
        assert!(!q.cancel(999));
    }

    #[test]
    fn cancelled_or_failed_task_can_be_reenqueued_and_removed() {
        let mut q = QueueCore::default();
        q.enqueue(spec(40, "X"));
        q.cancel(40);
        // Enqueue again resets cancelled → queued.
        q.enqueue(spec(40, "X"));
        assert_eq!(q.get(40).unwrap().state, "queued");
        assert_eq!(q.pending_len(), 1);
        assert!(q.remove(40).is_some());
        assert!(q.get(40).is_none());
        assert_eq!(q.pending_len(), 0);
        assert!(q.remove(40).is_none());
    }

    #[test]
    fn restore_marks_interrupted_tasks_failed_and_detects_offline_files() {
        let mut q = QueueCore::default();
        q.restore(
            vec![
                DownloadRow {
                    track_id: 1,
                    title: "Done".into(),
                    state: "done".into(),
                    path: "C:/m/1.flac".into(),
                    progress: 1.0,
                    ..Default::default()
                },
                DownloadRow {
                    track_id: 2,
                    title: "Running".into(),
                    state: "running".into(),
                    ..Default::default()
                },
                DownloadRow {
                    track_id: 3,
                    title: "Cancelled".into(),
                    state: "cancelled".into(),
                    ..Default::default()
                },
                DownloadRow {
                    track_id: 4,
                    title: "Missing".into(),
                    state: "done".into(),
                    path: "C:/m/missing.mp3".into(),
                    ..Default::default()
                },
            ],
            |p| if p.ends_with("1.flac") { 1234 } else { 0 },
        );
        assert_eq!(q.snapshot().len(), 4);
        let done = q.get(1).unwrap();
        assert_eq!(done.state, "done");
        assert!(done.local_priority);
        assert_eq!(done.bytes, 1234);
        let interrupted = q.get(2).unwrap();
        assert_eq!(interrupted.state, "failed");
        assert!(interrupted.error.as_deref().unwrap().contains("中断"));
        assert!(q.retry(2));
        assert_eq!(q.next_job().unwrap().track_id, 2);
        assert_eq!(q.get(3).unwrap().state, "cancelled");
        let missing = q.get(4).unwrap();
        assert_eq!(missing.state, "done");
        assert!(!missing.local_priority, "missing file loses local priority");
    }

    #[test]
    fn filename_sanitization_and_extension_detection() {
        assert_eq!(sanitize_filename("A/B:C*D?E\"F<G>H|I"), "A_B_C_D_E_F_G_H_I");
        assert_eq!(sanitize_filename("  ...  "), "track");
        assert_eq!(sanitize_filename("CON"), "CON_");
        let long = "长".repeat(200);
        assert_eq!(sanitize_filename(&long).chars().count(), 80);

        assert_eq!(extension_from_url("https://m701.music.126.net/a/b.flac?auth=1"), "flac");
        assert_eq!(extension_from_url("https://x/y.mp3"), "mp3");
        assert_eq!(extension_from_url("https://x/y.M4A?x=1"), "m4a");
        assert_eq!(extension_from_url("https://x/stream?id=5"), "mp3");
        assert_eq!(extension_from_url("https://x/y.opus"), "opus");
    }

    #[test]
    fn target_file_path_avoids_overwriting_different_tracks() {
        let dir = std::env::temp_dir().join(format!("furina-dl-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = target_file_path(&dir, "HOYO-MiX", "Deep Night", "flac", 1);
        assert_eq!(first.file_name().unwrap().to_string_lossy(), "HOYO-MiX - Deep Night.flac");
        std::fs::write(&first, b"x").unwrap();
        let second = target_file_path(&dir, "HOYO-MiX", "Deep Night", "flac", 2);
        assert_ne!(second, first);
        assert_eq!(second.file_name().unwrap().to_string_lossy(), "HOYO-MiX - Deep Night [2].flac");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cooldown_stays_inside_window() {
        for _ in 0..200 {
            let cd = random_cooldown_ms();
            assert!((COOLDOWN_MIN_MS..=COOLDOWN_MAX_MS).contains(&cd));
        }
    }

    #[test]
    fn local_offline_path_only_returns_valid_done_files() {
        let db = Db::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("furina-local-first-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ok.flac");
        std::fs::write(&file, b"audio-bytes").unwrap();
        let empty = dir.join("empty.flac");
        std::fs::write(&empty, b"").unwrap();

        // queued row with existing file is ignored
        db.upsert_download(&DownloadRow {
            track_id: 1,
            path: file.to_string_lossy().into(),
            state: "queued".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(local_offline_path(&db, 1), None);

        // done + valid file → local path
        db.upsert_download(&DownloadRow {
            track_id: 1,
            path: file.to_string_lossy().into(),
            state: "done".into(),
            progress: 1.0,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(local_offline_path(&db, 1), Some(file.to_string_lossy().into_owned()));

        // done + missing file → None
        db.upsert_download(&DownloadRow {
            track_id: 2,
            path: dir.join("missing.mp3").to_string_lossy().into(),
            state: "done".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(local_offline_path(&db, 2), None);

        // done + zero-byte file → None
        db.upsert_download(&DownloadRow {
            track_id: 3,
            path: empty.to_string_lossy().into(),
            state: "done".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(local_offline_path(&db, 3), None);

        assert_eq!(local_offline_path(&db, 4), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_enqueue_cancel_retry_remove_update_sqlite_and_state() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.join("downloads"));

        let snap = mgr.enqueue(vec![spec(1, "One"), spec(2, "Two")]);
        assert_eq!(snap.len(), 2);
        assert!(snap.iter().all(|t| t.state == "queued"));
        let row = db.get_download(1).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert_eq!(row.title, "One");

        // Cancel queued task → cancelled persisted.
        let snap = mgr.cancel(2);
        assert_eq!(snap.iter().find(|t| t.track_id == 2).unwrap().state, "cancelled");
        assert_eq!(db.get_download(2).unwrap().unwrap().state, "cancelled");

        // Retry cancelled task → queued again.
        let snap = mgr.retry(2);
        assert_eq!(snap.iter().find(|t| t.track_id == 2).unwrap().state, "queued");
        assert_eq!(db.get_download(2).unwrap().unwrap().state, "queued");

        // Simulate a completed file then remove: row and file disappear.
        let file = tmp.join("downloads").join("Two.flac");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"data").unwrap();
        db.upsert_download(&DownloadRow {
            track_id: 2,
            path: file.to_string_lossy().into(),
            state: "done".into(),
            progress: 1.0,
            ..Default::default()
        })
        .unwrap();
        let snap = mgr.remove(2);
        assert!(!snap.iter().any(|t| t.track_id == 2));
        assert!(!file.exists());
        assert!(db.get_download(2).unwrap().is_none());
        assert!(db.get_download(1).unwrap().is_some());

        // set_dir updates the effective directory.
        mgr.set_dir(tmp.join("other"));
        assert_eq!(mgr.dir(), tmp.join("other"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn manager_restores_persisted_tasks_on_construction() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-restore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("kept.flac");
        std::fs::write(&file, b"hello").unwrap();
        db.upsert_download(&DownloadRow {
            track_id: 7,
            title: "Kept".into(),
            artist: "Furina".into(),
            path: file.to_string_lossy().into(),
            state: "done".into(),
            progress: 1.0,
            ..Default::default()
        })
        .unwrap();
        db.upsert_download(&DownloadRow {
            track_id: 8,
            title: "Stale".into(),
            state: "running".into(),
            ..Default::default()
        })
        .unwrap();

        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.clone());
        let snap = mgr.snapshot();
        let kept = snap.iter().find(|t| t.track_id == 7).unwrap();
        assert_eq!(kept.state, "done");
        assert!(kept.local_priority);
        let stale = snap.iter().find(|t| t.track_id == 8).unwrap();
        assert_eq!(stale.state, "failed");
        assert!(stale.error.is_some());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn register_completed_inserts_done_task_at_front_and_persists_row() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-register-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("ncm-out.wav");
        std::fs::write(&file, b"1234567890").unwrap();

        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.clone());
        let mut core = mgr.core.lock().unwrap();
        core.enqueue(spec(1, "Existing"));
        drop(core);

        let row = DownloadRow {
            track_id: 8_000_000_000_123,
            title: "星夜独舞".into(),
            artist: "晨露工坊".into(),
            album: "Fontaine".into(),
            path: file.to_string_lossy().into(),
            quality: "无损 WAV".into(),
            state: "done".into(),
            progress: 1.0,
            bytes: 10,
            total_bytes: 10,
            ..Default::default()
        };
        mgr.register_completed(&row);

        let snap = mgr.snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0].track_id, row.track_id, "new done task is shown first");
        let t = &snap[0];
        assert_eq!(t.state, "done");
        assert_eq!(t.progress, 1.0);
        assert_eq!(t.bytes, 10);
        assert!(t.local_priority);

        // Replacing the same track id updates in place instead of duplicating.
        let updated = DownloadRow {
            track_id: row.track_id,
            title: "星夜独舞 (改)".into(),
            ..row.clone()
        };
        mgr.register_completed(&updated);
        let snap = mgr.snapshot();
        assert_eq!(snap.len(), 2);
        let t = snap.iter().find(|t| t.track_id == updated.track_id).unwrap();
        assert_eq!(t.title, "星夜独舞 (改)");

        let persisted = db.get_download(row.track_id).unwrap().unwrap();
        assert_eq!(persisted.state, "done");
        assert_eq!(persisted.title, "星夜独舞 (改)");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn update_completed_in_place_preserves_list_order_and_syncs_size_cover() {
        // BUG-03: editing offline tags must not move the row to the top and must
        // persist the refreshed cover URL + real file size for cache stats.
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-inplace-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.clone());
        let mut rows = Vec::new();
        for id in 1..=3u64 {
            let file = tmp.join(format!("song-{id}.wav"));
            std::fs::write(&file, vec![b'x'; (id * 6) as usize]).unwrap();
            rows.push(DownloadRow {
                track_id: id,
                title: format!("Track {id}"),
                artist: "Artist".into(),
                path: file.to_string_lossy().into(),
                quality: "无损 WAV".into(),
                state: "done".into(),
                progress: 1.0,
                bytes: id * 6,
                total_bytes: id * 6,
                cover_url: "https://old.example/cover.jpg".into(),
                ..Default::default()
            });
        }
        for row in &rows {
            mgr.register_completed(row);
        }
        // register_completed pushes each new row to the front => [3, 2, 1].
        let order_before: Vec<u64> = mgr.snapshot().iter().map(|t| t.track_id).collect();
        assert_eq!(order_before, vec![3, 2, 1]);

        // Edit the middle row (track 2): shrink its file and replace cover URL.
        let edited_path = tmp.join("song-2.wav");
        std::fs::write(&edited_path, b"1234").unwrap();
        let updated = DownloadRow {
            title: "Track 2 (Edited)".into(),
            bytes: 4,
            total_bytes: 4,
            cover_url: "http://cover.localhost/cache/local-2-abc.jpg".into(),
            ..rows[1].clone()
        };
        mgr.update_completed_in_place(&updated);

        let snap = mgr.snapshot();
        let order_after: Vec<u64> = snap.iter().map(|t| t.track_id).collect();
        assert_eq!(order_after, order_before, "editing tags must preserve list position");
        let task = snap.iter().find(|t| t.track_id == 2).unwrap();
        assert_eq!(task.title, "Track 2 (Edited)");
        assert_eq!(task.cover_url, "http://cover.localhost/cache/local-2-abc.jpg");
        assert_eq!(task.bytes, 4, "cache stats use the real post-edit file size");
        assert_eq!(task.total_bytes, 4);
        let persisted = db.get_download(2).unwrap().unwrap();
        assert_eq!(persisted.title, "Track 2 (Edited)");
        assert_eq!(persisted.cover_url, "http://cover.localhost/cache/local-2-abc.jpg");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn snapshot_and_queue_ops_do_not_stat_done_files() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-nostat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let mut rows = Vec::new();
        for i in 0..64u64 {
            let file = tmp.join(format!("done-{i}.flac"));
            std::fs::write(&file, b"audio").unwrap();
            rows.push(DownloadRow {
                track_id: 1000 + i,
                title: format!("T{i}"),
                path: file.to_string_lossy().into(),
                state: "done".into(),
                progress: 1.0,
                bytes: 5,
                origin: crate::download::local_library::ORIGIN_LOCAL_SCAN.into(),
                ..Default::default()
            });
        }
        db.upsert_downloads_batch(&rows).unwrap();
        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.clone());
        let after_boot = local_stat_probes();
        for _ in 0..40 {
            let snap = mgr.snapshot();
            assert_eq!(snap.len(), 64);
        }
        mgr.enqueue(vec![spec(9001, "New")]);
        mgr.cancel(9001);
        mgr.retry(9001);
        mgr.cancel(9001);
        assert_eq!(
            local_stat_probes(),
            after_boot,
            "snapshot/enqueue/cancel/retry must not fs::metadata done tasks"
        );
        // Explicit refresh validates each done task once (still a single sweep).
        let before_refresh = local_stat_probes();
        mgr.refresh_local();
        assert_eq!(local_stat_probes() - before_refresh, 64);
        // Batch merge from a scan keeps one entry per id and does not stat.
        mgr.sync_memory_rows(&rows[..3]);
        assert_eq!(local_stat_probes() - before_refresh, 64);
        let snap = mgr.snapshot();
        assert_eq!(snap.len(), 65, "64 done + 1 cancelled task");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn remove_many_batches_db_index_and_preserves_local_scan_files() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let tmp = std::env::temp_dir().join(format!("furina-mgr-rmmany-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let local_file = tmp.join("user-local.wav");
        std::fs::write(&local_file, b"user-original").unwrap();
        let dl_file = tmp.join("app-downloaded.flac");
        std::fs::write(&dl_file, b"app-file").unwrap();

        let mut index = std::collections::BTreeMap::new();
        let local_key = crate::download::local_library::normalize_path_key(&local_file);
        index.insert(
            local_key,
            crate::download::local_library::LocalScanIndexEntry {
                track_id: 5001,
                size: 13,
                mtime_ms: 1,
                path: local_file.to_string_lossy().into(),
            },
        );
        db.set_config(
            "local_scan_index",
            &serde_json::to_string(&index).unwrap(),
        )
        .unwrap();
        db.upsert_downloads_batch(&[
            DownloadRow {
                track_id: 5001,
                title: "Local".into(),
                path: local_file.to_string_lossy().into(),
                state: "done".into(),
                quality: "无损 WAV".into(),
                bytes: 13,
                origin: crate::download::local_library::ORIGIN_LOCAL_SCAN.into(),
                ..Default::default()
            },
            DownloadRow {
                track_id: 5002,
                title: "Downloaded".into(),
                path: dl_file.to_string_lossy().into(),
                state: "done".into(),
                quality: "无损 FLAC".into(),
                bytes: 8,
                origin: "download".into(),
                ..Default::default()
            },
        ])
        .unwrap();

        let api = Arc::new(ApiClient::new(&tmp));
        let mgr = DownloadManager::new(db.clone(), api, tmp.clone());
        let snap = mgr.remove_many(&[5001, 5002]);
        assert!(snap.is_empty(), "both tasks removed: {}", snap.len());
        assert!(db.list_downloads().unwrap().is_empty());
        assert!(local_file.is_file(), "local_scan source file must never be deleted");
        assert!(!dl_file.exists(), "app-downloaded file is deleted");
        assert!(crate::download::local_library::load_scan_index(&db).is_empty());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn queue_batch_upsert_matches_sequential_semantics() {
        let mut q = QueueCore::default();
        q.enqueue(spec(1, "One"));
        let row = |id: u64, title: &str| DownloadRow {
            track_id: id,
            title: title.into(),
            path: format!("C:/m/{id}.flac"),
            state: "done".into(),
            quality: "无损 FLAC".into(),
            bytes: 100,
            total_bytes: 100,
            origin: "local_scan".into(),
            ..Default::default()
        };
        let pairs = vec![
            (row(10, "A"), 100),
            (row(11, "B"), 100),
            (row(1, "One replaced"), 100),
        ];
        q.upsert_done_rows(&pairs);
        let ids: Vec<u64> = q.tasks.iter().map(|t| t.track_id).collect();
        assert_eq!(ids, vec![1, 11, 10], "batch rows at front, replaced row moved to front");
        assert_eq!(q.get(1).unwrap().state, "done");
        assert!(q.get(1).unwrap().local_priority);
        assert_eq!(q.pending_len(), 0, "done rows leave pending queue");
        let removed = q.remove_many(&[10u64, 1].into_iter().collect());
        assert_eq!(removed.len(), 2);
        assert_eq!(q.tasks.len(), 1);
        assert_eq!(q.tasks[0].track_id, 11);
    }
}
