//! Shared application state managed by Tauri and passed to IPC commands.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::api::client::ApiClient;
use crate::api::models::{ResolvedStream, UserProfile};
use crate::download::manager::local_offline_path;
use crate::lyric::parser::LyricData;
use crate::storage::cover_cache::CoverCache;
use crate::storage::db::Db;

/// Where the next stream for a track should come from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaySource {
    /// A finished offline download on disk — always preferred over streaming.
    Local { path: String },
    /// A remote URL pre-resolved by the ~15s preload hook.
    Preload(ResolvedStream),
}

/// Result of acquiring a single-flight slot for resolving a track's lyrics.
pub enum LyricFlight {
    Leader(tokio::sync::watch::Sender<Option<Arc<LyricData>>>),
    Follower(tokio::sync::watch::Receiver<Option<Arc<LyricData>>>),
}

pub struct AppState {
    pub api: Arc<ApiClient>,
    pub db: Arc<Db>,
    pub covers: Arc<CoverCache>,
    pub data_dir: PathBuf,
    /// Next-track streams pre-resolved by the engine's ~15s preload hook.
    pub preloads: Mutex<HashMap<u64, ResolvedStream>>,
    /// Last track whose play source was handed to libmpv (guards duplicate opens).
    pub consumed: Mutex<Option<u64>>,
    /// Track ID currently resolving its remote stream URL on demand.
    pub resolving: Mutex<Option<u64>>,
    /// Monotonic generation counter for play-source acquisition. Every new acquisition
    /// (or cancellation: switch / seek / pause) bumps it so stale async resolves are dropped.
    pub play_seq: AtomicU64,
    /// Active track's parsed lyrics `(track_id, revision, Arc<LyricData>)` kept in Rust core
    /// so Windows SMTC and LumenBar Tier 1 direct feed work even when minimized to tray.
    pub active_lyric: Mutex<Option<(u64, u64, Arc<LyricData>)>>,
    /// Monotonic revision counter bumped whenever `active_lyric` is updated.
    pub lyric_rev: AtomicU64,
    /// Single-flight guard preventing duplicate concurrent lyric fetches across tick + IPC.
    pub lyric_inflight: Mutex<HashMap<u64, tokio::sync::watch::Receiver<Option<Arc<LyricData>>>>>,
    /// Last settings snapshot that had its runtime side effects applied, used by
    /// `save_settings` to only touch the subsystems whose inputs actually changed.
    pub applied_settings: Mutex<Option<crate::api::models::AppSettings>>,
    /// Throttle gate for volume persistence triggered by the slider IPC.
    pub volume_save_gate: Mutex<crate::commands::player::VolumeSaveGate>,
    /// Global lyric timing offset in milliseconds (positive = show lyrics later).
    /// Runtime-only: the frontend owns persistence, so this never touches `settings.json`.
    pub lyric_offset_ms: AtomicI64,
}

/// Hard bound for the global lyric offset (±10s).
pub const LYRIC_OFFSET_LIMIT_MS: i64 = 10_000;

impl AppState {
    /// Build shared app state using a caller-provided singleton `CoverCache`
    /// (shared with the `cover://` protocol handler so both never race `.lru.json`).
    pub fn new(data_dir: PathBuf, covers: Arc<CoverCache>) -> Result<Self, String> {
        let api = Arc::new(ApiClient::new(&data_dir));
        let db = Arc::new(Db::open(&data_dir.join("furina.db"))?);
        // Hydrate cached user profile from SQLite if cookies exist without an embedded profile.
        if api.is_logged_in() && api.profile().is_none() {
            if let Ok(Some(raw)) = db.get_config("profile") {
                if let Ok(profile) = serde_json::from_str::<UserProfile>(&raw) {
                    if profile.user_id > 0 {
                        api.set_profile(Some(profile));
                    }
                }
            }
        }
        Ok(Self {
            api,
            db,
            covers,
            data_dir,
            preloads: Mutex::new(HashMap::new()),
            consumed: Mutex::new(None),
            resolving: Mutex::new(None),
            play_seq: AtomicU64::new(0),
            active_lyric: Mutex::new(None),
            lyric_rev: AtomicU64::new(0),
            lyric_inflight: Mutex::new(HashMap::new()),
            applied_settings: Mutex::new(None),
            volume_save_gate: Mutex::new(crate::commands::player::VolumeSaveGate::default()),
            lyric_offset_ms: AtomicI64::new(0),
        })
    }

    /// Clamp and store the global lyric offset; returns the value actually stored.
    pub fn set_lyric_offset_ms(&self, offset_ms: i64) -> i64 {
        let clamped = offset_ms.clamp(-LYRIC_OFFSET_LIMIT_MS, LYRIC_OFFSET_LIMIT_MS);
        self.lyric_offset_ms.store(clamped, Ordering::SeqCst);
        clamped
    }

    pub fn lyric_offset_ms(&self) -> i64 {
        self.lyric_offset_ms.load(Ordering::SeqCst)
    }

    pub fn set_active_lyric(&self, track_id: u64, data: LyricData) -> (u64, Arc<LyricData>) {
        let rev = self.lyric_rev.fetch_add(1, Ordering::SeqCst) + 1;
        let arc = Arc::new(data);
        if let Ok(mut guard) = self.active_lyric.lock() {
            *guard = Some((track_id, rev, Arc::clone(&arc)));
        }
        (rev, arc)
    }

    pub fn active_lyric_arc(&self, track_id: u64) -> Option<(u64, Arc<LyricData>)> {
        let guard = self.active_lyric.lock().ok()?;
        let (cached_id, rev, data) = guard.as_ref()?;
        (*cached_id == track_id).then(|| (*rev, Arc::clone(data)))
    }

    pub fn has_lyric_for(&self, track_id: u64) -> bool {
        self.active_lyric
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|(id, _, _)| *id == track_id))
            .unwrap_or(false)
    }

    pub fn is_lyric_inflight(&self, track_id: u64) -> bool {
        self.lyric_inflight
            .lock()
            .map(|g| g.contains_key(&track_id))
            .unwrap_or(false)
    }

    pub fn acquire_lyric_flight(&self, track_id: u64) -> LyricFlight {
        if let Ok(mut guard) = self.lyric_inflight.lock() {
            if let Some(rx) = guard.get(&track_id) {
                return LyricFlight::Follower(rx.clone());
            }
            let (tx, rx) = tokio::sync::watch::channel(None);
            guard.insert(track_id, rx);
            return LyricFlight::Leader(tx);
        }
        let (tx, _) = tokio::sync::watch::channel(None);
        LyricFlight::Leader(tx)
    }

    pub fn finish_lyric_flight(&self, track_id: u64) {
        if let Ok(mut guard) = self.lyric_inflight.lock() {
            guard.remove(&track_id);
        }
    }

    /// Return the active lyric line text for `(track_id, position_ms)` if lyrics are loaded
    /// and playback has reached the first line's timestamp.
    pub fn active_lyric_line(&self, track_id: u64, position_ms: u64) -> Option<String> {
        let guard = self.active_lyric.lock().ok()?;
        let (cached_id, _, data) = guard.as_ref()?;
        if *cached_id != track_id || data.lines.is_empty() {
            return None;
        }
        if position_ms < data.lines[0].start_ms {
            return None;
        }
        let idx = data.active_line_index(position_ms)?;
        let line = data.lines.get(idx)?;
        let text = line.text.trim();
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    }

    pub fn mark_consumed(&self, track_id: u64) {
        if let Ok(mut guard) = self.consumed.lock() {
            *guard = Some(track_id);
        }
        if let Ok(mut guard) = self.resolving.lock() {
            if *guard == Some(track_id) {
                *guard = None;
            }
        }
    }

    pub fn clear_consumed(&self) {
        // Cancels any in-flight on-demand resolve as well.
        self.play_seq.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.consumed.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.resolving.lock() {
            *guard = None;
        }
    }

    /// Bump the play-source generation and return the new token.
    pub fn bump_play_seq(&self) -> u64 {
        self.play_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_play_seq(&self) -> u64 {
        self.play_seq.load(Ordering::SeqCst)
    }

    /// Invalidate any in-flight URL resolve without touching the `consumed` marker
    /// (used for seek / pause, where the current media stays valid).
    pub fn cancel_pending_resolve(&self) {
        self.play_seq.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.resolving.lock() {
            *guard = None;
        }
    }

    pub fn is_resolving(&self, track_id: u64) -> bool {
        self.resolving.lock().map(|g| *g == Some(track_id)).unwrap_or(false)
    }

    /// Clear the resolving marker only if `token` is still the active generation.
    pub fn finish_resolve(&self, track_id: u64, token: u64) {
        if self.current_play_seq() != token {
            return;
        }
        if let Ok(mut guard) = self.resolving.lock() {
            if *guard == Some(track_id) {
                *guard = None;
            }
        }
    }

    pub fn try_begin_resolve(&self, track_id: u64) -> bool {
        if let Ok(mut guard) = self.resolving.lock() {
            if *guard == Some(track_id) {
                return false;
            }
            *guard = Some(track_id);
            true
        } else {
            false
        }
    }

    pub fn is_consumed(&self, track_id: u64) -> bool {
        self.consumed.lock().map(|g| *g == Some(track_id)).unwrap_or(false)
    }

    pub fn store_preload(&self, stream: ResolvedStream) {
        if let Ok(mut map) = self.preloads.lock() {
            if map.len() > 8 {
                map.clear();
            }
            map.insert(stream.track_id, stream);
        }
    }

    pub fn take_preload(&self, track_id: u64) -> Option<ResolvedStream> {
        self.preloads.lock().ok()?.remove(&track_id)
    }

    /// Local-first playback routing: if the track has a valid offline download, use it;
    /// otherwise fall back to the pre-resolved remote stream (if any).
    /// When a local file wins, any pending remote preload for that track is kept untouched
    /// (it stays available as a fallback) — callers only open the returned source.
    pub fn resolve_play_source(&self, track_id: u64) -> Option<PlaySource> {
        if let Some(path) = local_offline_path(&self.db, track_id) {
            return Some(PlaySource::Local { path });
        }
        self.take_preload(track_id).map(PlaySource::Preload)
    }

    /// Parse persistent settings from SQLite (defaults when unset).
    pub fn settings(&self) -> crate::api::models::AppSettings {
        self.try_settings()
            .unwrap_or_else(|_| crate::api::models::AppSettings::default())
    }

    /// Like [`Self::settings`] but preserves SQLite errors so read-modify-write
    /// commands never overwrite user settings with defaults on a transient DB error.
    pub fn try_settings(&self) -> Result<crate::api::models::AppSettings, String> {
        crate::storage::settings::load_settings(&self.db)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_state(tag: &str) -> (AppState, PathBuf) {
        let dir = std::env::temp_dir().join(format!("furina-state-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState {
            api: Arc::new(ApiClient::new(&dir)),
            db: Arc::new(Db::open_in_memory().unwrap()),
            covers: Arc::new(CoverCache::new(&dir.join("covers"), 1024 * 1024)),
            data_dir: dir.clone(),
            preloads: Mutex::new(HashMap::new()),
            consumed: Mutex::new(None),
            resolving: Mutex::new(None),
            play_seq: AtomicU64::new(0),
            active_lyric: Mutex::new(None),
            lyric_rev: AtomicU64::new(0),
            lyric_inflight: Mutex::new(HashMap::new()),
            applied_settings: Mutex::new(None),
            volume_save_gate: Mutex::new(crate::commands::player::VolumeSaveGate::default()),
            lyric_offset_ms: AtomicI64::new(0),
        };
        (state, dir)
    }

    fn stream(id: u64) -> ResolvedStream {
        ResolvedStream {
            track_id: id,
            url: "https://m701.music.126.net/remote.flac".into(),
            level: "hires".into(),
            br: 999000,
            encode_type: None,
        }
    }

    #[test]
    fn app_state_shares_the_singleton_cover_cache() {
        let dir = std::env::temp_dir().join(format!("furina-state-shared-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&dir).unwrap();
        let shared = Arc::new(CoverCache::new(&dir.join("covers"), 1024 * 1024));
        let state = AppState::new(dir.clone(), shared.clone()).unwrap();
        assert!(Arc::ptr_eq(&state.covers, &shared), "AppState must reuse the shared CoverCache");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_first_prefers_offline_file_over_preload() {
        let (state, dir) = temp_state("local-first");
        let file = dir.join("offline.flac");
        std::fs::write(&file, b"local-audio-bytes").unwrap();
        state
            .db
            .upsert_download(&crate::storage::db::DownloadRow {
                track_id: 1,
                path: file.to_string_lossy().into(),
                state: "done".into(),
                progress: 1.0,
                ..Default::default()
            })
            .unwrap();
        state.store_preload(stream(1));

        let source = state.resolve_play_source(1).unwrap();
        assert_eq!(
            source,
            PlaySource::Local {
                path: file.to_string_lossy().into_owned()
            }
        );
        // The remote preload is untouched as a fallback.
        assert!(state.take_preload(1).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_preload_when_no_valid_local_file() {
        let (state, dir) = temp_state("fallback");
        // done row but file missing -> remote
        state
            .db
            .upsert_download(&crate::storage::db::DownloadRow {
                track_id: 2,
                path: dir.join("missing.flac").to_string_lossy().into(),
                state: "done".into(),
                ..Default::default()
            })
            .unwrap();
        state.store_preload(stream(2));
        assert_eq!(state.resolve_play_source(2), Some(PlaySource::Preload(stream(2))));
        // preload was consumed
        assert!(state.resolve_play_source(2).is_none());

        // running row with real file -> still remote
        let partial = dir.join("partial.flac");
        std::fs::write(&partial, b"x").unwrap();
        state
            .db
            .upsert_download(&crate::storage::db::DownloadRow {
                track_id: 3,
                path: partial.to_string_lossy().into(),
                state: "running".into(),
                ..Default::default()
            })
            .unwrap();
        state.store_preload(stream(3));
        assert!(matches!(state.resolve_play_source(3), Some(PlaySource::Preload(_))));

        // no local row, no preload -> None
        assert_eq!(state.resolve_play_source(404), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn completed_download_switches_existing_track_to_local_without_preload() {
        let (state, dir) = temp_state("completed");
        let file = dir.join("done.mp3");
        std::fs::write(&file, b"mp3").unwrap();
        state
            .db
            .upsert_download(&crate::storage::db::DownloadRow {
                track_id: 9,
                path: file.to_string_lossy().into(),
                state: "done".into(),
                progress: 1.0,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            state.resolve_play_source(9),
            Some(PlaySource::Local {
                path: file.to_string_lossy().into_owned()
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lyric_offset_is_clamped_and_never_persisted_into_settings() {
        let (state, dir) = temp_state("lyric-offset");
        assert_eq!(state.lyric_offset_ms(), 0);
        assert_eq!(state.set_lyric_offset_ms(2_500), 2_500);
        assert_eq!(state.lyric_offset_ms(), 2_500);
        // Both directions clamp at ±10s and report the stored value.
        assert_eq!(state.set_lyric_offset_ms(-99_999), -LYRIC_OFFSET_LIMIT_MS);
        assert_eq!(state.lyric_offset_ms(), -LYRIC_OFFSET_LIMIT_MS);
        assert_eq!(state.set_lyric_offset_ms(99_999), LYRIC_OFFSET_LIMIT_MS);
        assert_eq!(state.lyric_offset_ms(), LYRIC_OFFSET_LIMIT_MS);
        // Runtime-only: the settings row is untouched, so a fresh load sees defaults.
        let settings = state.try_settings().unwrap();
        assert_eq!(settings, crate::api::models::AppSettings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
