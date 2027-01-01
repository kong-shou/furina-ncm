//! SQLite persistence: playlist cache, track details, daily recommendation cache
//! (keyed by date), offline download table schema and user config.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json;

use crate::api::models::{PlayHistoryEntry, PlayHistoryPage, Playlist, Track};
use crate::lyric::parser::LyricData;

/// Maximum rolling history entries kept in local SQLite (`play_history`).
pub const MAX_PLAY_HISTORY_ROWS: usize = 2000;
/// Minimum listened seconds before a skipped track is recorded into local history.
pub const MIN_HISTORY_PLAYED_SECS: u64 = 15;
/// Maximum resolved lyric sheets cached inside `furina.db` (`lyric_cache`).
pub const MAX_LYRIC_CACHE_ROWS: usize = 500;
/// Cache TTL for resolved lyrics (7 days) and empty misses (12 hours).
const LYRIC_CACHE_HIT_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const LYRIC_CACHE_MISS_TTL_MS: u64 = 12 * 60 * 60 * 1000;

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct DownloadRow {
    pub track_id: u64,
    pub path: String,
    pub quality: String,
    pub state: String,
    pub progress: f64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: String,
    pub error: String,
    pub bytes: u64,
    pub total_bytes: u64,
    /// `""` = client download / NCM conversion, `"local_scan"` = indexed local music folder.
    pub origin: String,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        Self::from_conn(conn)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        Self::from_conn(conn)
    }

    fn from_conn(conn: Connection) -> Result<Self, String> {
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS playlists (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                cover_url TEXT NOT NULL DEFAULT '',
                track_count INTEGER NOT NULL DEFAULT 0,
                creator TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                subscribed INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0,
                payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS tracks (
                id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                artist TEXT NOT NULL DEFAULT '',
                album TEXT NOT NULL DEFAULT '',
                cover_url TEXT NOT NULL DEFAULT '',
                duration_ms INTEGER NOT NULL DEFAULT 0,
                quality_label TEXT NOT NULL DEFAULT '',
                fee INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0,
                payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS playlist_tracks (
                playlist_id INTEGER NOT NULL,
                track_id INTEGER NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (playlist_id, track_id)
            );
            CREATE TABLE IF NOT EXISTS daily_rec (
                date TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS downloads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                track_id INTEGER NOT NULL UNIQUE,
                path TEXT NOT NULL DEFAULT '',
                quality TEXT NOT NULL DEFAULT 'exhigh',
                state TEXT NOT NULL DEFAULT 'queued',
                progress REAL NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0,
                origin TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS user_config (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS play_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                track_id INTEGER NOT NULL,
                played_at_ms INTEGER NOT NULL,
                played_secs INTEGER NOT NULL DEFAULT 0,
                completed INTEGER NOT NULL DEFAULT 0,
                title TEXT NOT NULL,
                artist TEXT NOT NULL DEFAULT '',
                album TEXT NOT NULL DEFAULT '',
                payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS lyric_cache (
                track_id INTEGER PRIMARY KEY,
                provider TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                sidecar_fp TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0,
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_playlist_tracks_order ON playlist_tracks(playlist_id, sort_order);
            CREATE INDEX IF NOT EXISTS idx_play_history_time ON play_history(played_at_ms DESC, id DESC);
            CREATE INDEX IF NOT EXISTS idx_play_history_track ON play_history(track_id);
            CREATE INDEX IF NOT EXISTS idx_lyric_cache_updated ON lyric_cache(updated_at ASC);
            "#,
        )
        .map_err(|e| e.to_string())?;
        migrate_downloads_columns(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|_| "db mutex poisoned".to_string())
    }

    pub fn save_playlists(&self, playlists: &[Playlist]) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = now_ms() as i64;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO playlists (id, name, cover_url, track_count, creator, description, subscribed, sort_order, updated_at, payload)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        name=excluded.name, cover_url=excluded.cover_url, track_count=excluded.track_count,
                        creator=excluded.creator, description=excluded.description, subscribed=excluded.subscribed,
                        sort_order=excluded.sort_order, updated_at=excluded.updated_at, payload=excluded.payload",
                )
                .map_err(|e| e.to_string())?;
            for (idx, p) in playlists.iter().enumerate() {
                let payload = serde_json::to_string(p).map_err(|e| e.to_string())?;
                stmt.execute(params![
                    p.id as i64,
                    p.name,
                    p.cover_url,
                    p.track_count as i64,
                    p.creator,
                    p.description,
                    if p.subscribed { 1i64 } else { 0i64 },
                    idx as i64,
                    now,
                    payload
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn list_playlists(&self) -> Result<Vec<Playlist>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare("SELECT payload FROM playlists ORDER BY sort_order ASC, id ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let payload = row.map_err(|e| e.to_string())?;
            if let Ok(p) = serde_json::from_str::<Playlist>(&payload) {
                out.push(p);
            }
        }
        Ok(out)
    }

    pub fn save_tracks(&self, tracks: &[Track]) -> Result<(), String> {
        if tracks.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = now_ms() as i64;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO tracks (id, title, artist, album, cover_url, duration_ms, quality_label, fee, updated_at, payload)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        title=excluded.title, artist=excluded.artist, album=excluded.album,
                        cover_url=excluded.cover_url, duration_ms=excluded.duration_ms,
                        quality_label=excluded.quality_label, fee=excluded.fee,
                        updated_at=excluded.updated_at, payload=excluded.payload",
                )
                .map_err(|e| e.to_string())?;
            for t in tracks {
                let payload = serde_json::to_string(t).map_err(|e| e.to_string())?;
                stmt.execute(params![
                    t.id as i64,
                    t.title,
                    t.artist,
                    t.album,
                    t.cover_url,
                    t.duration_ms as i64,
                    t.quality_label,
                    t.fee as i64,
                    now,
                    payload
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn save_playlist_tracks(&self, playlist_id: u64, track_ids: &[u64]) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist_id as i64],
        )
        .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare("INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, sort_order) VALUES (?1, ?2, ?3)")
                .map_err(|e| e.to_string())?;
            for (idx, tid) in track_ids.iter().enumerate() {
                stmt.execute(params![playlist_id as i64, *tid as i64, idx as i64])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Atomically persist one freshly fetched playlist snapshot.
    ///
    /// All three writes (playlist metadata, track payloads, ordered
    /// `playlist_tracks` mapping) share a single SQLite transaction, and the
    /// mapping is always deleted and rewritten in `track_ids` order instead of
    /// appending. Returns `Ok(true)` when anything actually changed, and
    /// `Ok(false)` when the cached snapshot already matches the cloud one
    /// (same ordered ids and same playlist metadata, including `update_time`).
    pub fn save_playlist_snapshot(
        &self,
        playlist: &Playlist,
        tracks: &[Track],
    ) -> Result<bool, String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let old_playlist: Option<Playlist> = tx
            .query_row(
                "SELECT payload FROM playlists WHERE id = ?1",
                params![playlist.id as i64],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .and_then(|payload| serde_json::from_str::<Playlist>(&payload).ok());
        let old_ids = {
            let mut stmt = tx
                .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY sort_order ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![playlist.id as i64], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| e.to_string())? as u64);
            }
            out
        };
        let new_ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
        if old_playlist.as_ref() == Some(playlist) && old_ids == new_ids {
            return Ok(false);
        }

        let now = now_ms() as i64;
        let payload = serde_json::to_string(playlist).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO playlists (id, name, cover_url, track_count, creator, description, subscribed, sort_order, updated_at, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                name=excluded.name, cover_url=excluded.cover_url, track_count=excluded.track_count,
                creator=excluded.creator, description=excluded.description, subscribed=excluded.subscribed,
                updated_at=excluded.updated_at, payload=excluded.payload",
            params![
                playlist.id as i64,
                playlist.name,
                playlist.cover_url,
                playlist.track_count as i64,
                playlist.creator,
                playlist.description,
                if playlist.subscribed { 1i64 } else { 0i64 },
                now,
                payload
            ],
        )
        .map_err(|e| e.to_string())?;

        if !tracks.is_empty() {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO tracks (id, title, artist, album, cover_url, duration_ms, quality_label, fee, updated_at, payload)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        title=excluded.title, artist=excluded.artist, album=excluded.album,
                        cover_url=excluded.cover_url, duration_ms=excluded.duration_ms,
                        quality_label=excluded.quality_label, fee=excluded.fee,
                        updated_at=excluded.updated_at, payload=excluded.payload",
                )
                .map_err(|e| e.to_string())?;
            for t in tracks {
                let track_payload = serde_json::to_string(t).map_err(|e| e.to_string())?;
                stmt.execute(params![
                    t.id as i64,
                    t.title,
                    t.artist,
                    t.album,
                    t.cover_url,
                    t.duration_ms as i64,
                    t.quality_label,
                    t.fee as i64,
                    now,
                    track_payload
                ])
                .map_err(|e| e.to_string())?;
            }
        }

        tx.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist.id as i64],
        )
        .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare("INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, sort_order) VALUES (?1, ?2, ?3)")
                .map_err(|e| e.to_string())?;
            for (idx, tid) in new_ids.iter().enumerate() {
                stmt.execute(params![playlist.id as i64, *tid as i64, idx as i64])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Update the cached "我喜欢的音乐" membership right after a confirmed
    /// like/unlike. A newly liked track is placed at position 0 (NetEase keeps
    /// the newest red heart at the top); unlike removes every occurrence.
    ///
    /// Returns the new cached track count, or `None` when there is no cached
    /// mapping yet (never fabricate a one-track cache from an empty snapshot).
    pub fn sync_liked_playlist_toggle(
        &self,
        playlist_id: u64,
        track_id: u64,
        liked: bool,
    ) -> Result<Option<u64>, String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let old_ids: Vec<u64> = {
            let mut stmt = tx
                .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY sort_order ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![playlist_id as i64], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| e.to_string())? as u64);
            }
            out
        };
        if old_ids.is_empty() {
            return Ok(None);
        }
        let mut new_ids: Vec<u64> = old_ids.iter().copied().filter(|id| *id != track_id).collect();
        if liked {
            new_ids.insert(0, track_id);
        }
        if new_ids == old_ids {
            return Ok(Some(old_ids.len() as u64));
        }
        tx.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist_id as i64],
        )
        .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare("INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, sort_order) VALUES (?1, ?2, ?3)")
                .map_err(|e| e.to_string())?;
            for (idx, tid) in new_ids.iter().enumerate() {
                stmt.execute(params![playlist_id as i64, *tid as i64, idx as i64])
                    .map_err(|e| e.to_string())?;
            }
        }
        if let Some(payload) = tx
            .query_row(
                "SELECT payload FROM playlists WHERE id = ?1",
                params![playlist_id as i64],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
        {
            if let Ok(mut playlist) = serde_json::from_str::<Playlist>(&payload) {
                playlist.track_count = new_ids.len() as u64;
                let new_payload = serde_json::to_string(&playlist).map_err(|e| e.to_string())?;
                tx.execute(
                    "UPDATE playlists SET track_count = ?1, payload = ?2 WHERE id = ?3",
                    params![new_ids.len() as i64, new_payload, playlist_id as i64],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Some(new_ids.len() as u64))
    }

    /// Find the user's "我喜欢的音乐" playlist in the local cache:
    /// prefer `special_type == 5`, then fall back to the localized name.
    pub fn find_liked_playlist(&self) -> Result<Option<Playlist>, String> {
        let playlists = self.list_playlists()?;
        Ok(playlists
            .iter()
            .find(|p| p.special_type == 5)
            .or_else(|| playlists.iter().find(|p| p.name.contains("喜欢")))
            .cloned())
    }

    pub fn get_playlist_track_ids(&self, playlist_id: u64) -> Result<Vec<u64>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY sort_order ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![playlist_id as i64], |row| row.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())? as u64);
        }
        Ok(out)
    }

    pub fn get_tracks_by_ids(&self, ids: &[u64]) -> Result<Vec<Track>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare("SELECT payload FROM tracks WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for id in ids {
            let payload: Option<String> = stmt
                .query_row(params![*id as i64], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(p) = payload {
                if let Ok(t) = serde_json::from_str::<Track>(&p) {
                    out.push(t);
                }
            }
        }
        Ok(out)
    }

    pub fn set_track_liked(&self, track_id: u64, liked: bool) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM tracks WHERE id = ?1",
                params![track_id as i64],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(p) = payload {
            if let Ok(mut track) = serde_json::from_str::<Track>(&p) {
                track.liked = liked;
                let new_payload = serde_json::to_string(&track).map_err(|e| e.to_string())?;
                tx.execute(
                    "UPDATE tracks SET payload = ?1 WHERE id = ?2",
                    params![new_payload, track_id as i64],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn save_daily(&self, date: &str, tracks: &[Track]) -> Result<(), String> {
        self.save_tracks(tracks)?;
        let conn = self.lock()?;
        let payload = serde_json::to_string(tracks).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO daily_rec (date, payload, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(date) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
            params![date, payload, now_ms() as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_daily(&self, date: &str) -> Result<Option<Vec<Track>>, String> {
        let conn = self.lock()?;
        let payload: Option<String> = conn
            .query_row(
                "SELECT payload FROM daily_rec WHERE date = ?1",
                params![date],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match payload {
            Some(p) => Ok(Some(
                serde_json::from_str::<Vec<Track>>(&p).map_err(|e| e.to_string())?,
            )),
            None => Ok(None),
        }
    }

    pub fn set_config(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO user_config (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_config(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT value FROM user_config WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn save_playback_memory(
        &self,
        mem: &crate::audio::engine::PlaybackMemory,
    ) -> Result<(), String> {
        let payload = serde_json::to_string(mem).map_err(|e| e.to_string())?;
        self.set_config("playback_memory", &payload)?;
        if let Some(track) = mem.current_track.as_ref() {
            let _ = self.save_playback_position(
                track.id,
                mem.position_ms,
                mem.duration_ms,
                mem.saved_at_ms,
            );
        }
        Ok(())
    }

    /// Lightweight single-row position update inside `furina.db` (never creates per-song files).
    pub fn save_playback_position(
        &self,
        track_id: u64,
        position_ms: u64,
        duration_ms: u64,
        saved_at_ms: u64,
    ) -> Result<(), String> {
        if track_id == 0 {
            return Ok(());
        }
        let stamp = serde_json::json!({
            "track_id": track_id,
            "position_ms": position_ms,
            "duration_ms": duration_ms,
            "saved_at_ms": saved_at_ms,
        });
        self.set_config("playback_position", &stamp.to_string())
    }

    pub fn load_playback_memory(
        &self,
    ) -> Result<Option<crate::audio::engine::PlaybackMemory>, String> {
        let mut mem: crate::audio::engine::PlaybackMemory = match self.get_config("playback_memory")? {
            Some(raw) => match serde_json::from_str(&raw) {
                Ok(m) => m,
                Err(err) => {
                    eprintln!("[db] ignoring corrupt playback_memory: {err}");
                    return Ok(None);
                }
            },
            None => return Ok(None),
        };
        if let Some(raw_pos) = self.get_config("playback_position")? {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw_pos) {
                let tid = v.get("track_id").and_then(|x| x.as_u64()).unwrap_or(0);
                let pos_ms = v.get("position_ms").and_then(|x| x.as_u64()).unwrap_or(0);
                let dur_ms = v.get("duration_ms").and_then(|x| x.as_u64()).unwrap_or(0);
                let saved_at = v.get("saved_at_ms").and_then(|x| x.as_u64()).unwrap_or(0);
                if tid > 0
                    && mem.current_track.as_ref().map(|t| t.id) == Some(tid)
                    && saved_at >= mem.saved_at_ms
                {
                    mem.position_ms = pos_ms;
                    if dur_ms > 0 {
                        mem.duration_ms = dur_ms;
                    }
                    mem.saved_at_ms = saved_at;
                }
            }
        }
        Ok(Some(mem))
    }

    /// Offline download table helpers (M1 schema, extended with metadata in M2).
    pub fn upsert_download(&self, row: &DownloadRow) -> Result<(), String> {
        let conn = self.lock()?;
        let now = now_ms() as i64;
        conn.execute(
            "INSERT INTO downloads (track_id, path, quality, state, progress, title, artist, album, cover_url, error, bytes, total_bytes, origin, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
             ON CONFLICT(track_id) DO UPDATE SET
                path=excluded.path, quality=excluded.quality, state=excluded.state,
                progress=excluded.progress, title=excluded.title, artist=excluded.artist,
                album=excluded.album, cover_url=excluded.cover_url, error=excluded.error,
                bytes=excluded.bytes, total_bytes=excluded.total_bytes, origin=excluded.origin,
                updated_at=excluded.updated_at",
            params![
                row.track_id as i64,
                row.path,
                row.quality,
                row.state,
                row.progress,
                row.title,
                row.artist,
                row.album,
                row.cover_url,
                row.error,
                row.bytes as i64,
                row.total_bytes as i64,
                row.origin,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_download(&self, track_id: u64) -> Result<Option<DownloadRow>, String> {
        let conn = self.lock()?;
        conn.query_row(&format!("SELECT {DOWNLOAD_COLS} FROM downloads WHERE track_id = ?1"), params![track_id as i64], map_download_row)
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list_downloads(&self) -> Result<Vec<DownloadRow>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(&format!("SELECT {DOWNLOAD_COLS} FROM downloads ORDER BY updated_at DESC, id DESC"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], map_download_row)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn delete_download(&self, track_id: u64) -> Result<bool, String> {
        let conn = self.lock()?;
        let affected = conn
            .execute("DELETE FROM downloads WHERE track_id = ?1", params![track_id as i64])
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    /// Upsert many download rows inside a single SQLite transaction (used by local
    /// library scans and bulk imports so N rows cost one commit instead of N).
    pub fn upsert_downloads_batch(&self, rows: &[DownloadRow]) -> Result<(), String> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = now_ms() as i64;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO downloads (track_id, path, quality, state, progress, title, artist, album, cover_url, error, bytes, total_bytes, origin, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
                     ON CONFLICT(track_id) DO UPDATE SET
                        path=excluded.path, quality=excluded.quality, state=excluded.state,
                        progress=excluded.progress, title=excluded.title, artist=excluded.artist,
                        album=excluded.album, cover_url=excluded.cover_url, error=excluded.error,
                        bytes=excluded.bytes, total_bytes=excluded.total_bytes, origin=excluded.origin,
                        updated_at=excluded.updated_at",
                )
                .map_err(|e| e.to_string())?;
            for row in rows {
                stmt.execute(params![
                    row.track_id as i64,
                    row.path,
                    row.quality,
                    row.state,
                    row.progress,
                    row.title,
                    row.artist,
                    row.album,
                    row.cover_url,
                    row.error,
                    row.bytes as i64,
                    row.total_bytes as i64,
                    row.origin,
                    now
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Delete many download rows inside a single SQLite transaction.
    pub fn delete_downloads_batch(&self, track_ids: &[u64]) -> Result<usize, String> {
        if track_ids.is_empty() {
            return Ok(0);
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut affected = 0usize;
        {
            let mut stmt = tx
                .prepare("DELETE FROM downloads WHERE track_id = ?1")
                .map_err(|e| e.to_string())?;
            for id in track_ids {
                affected += stmt
                    .execute(params![*id as i64])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(affected)
    }

    // ---- M2: settings table (key/value JSON) ----

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            params![key, value, now_ms() as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn list_settings(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings ORDER BY key ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn set_settings_bulk(&self, pairs: &[(String, String)]) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = now_ms() as i64;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                )
                .map_err(|e| e.to_string())?;
            for (k, v) in pairs {
                stmt.execute(params![k, v, now]).map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    // ------------------------------------------------------------------
    // Local play history (rolling 2000-row cap inside single furina.db)
    // ------------------------------------------------------------------

    pub fn record_play_history(
        &self,
        track: &Track,
        played_secs: u64,
        completed: bool,
        played_at_ms: u64,
    ) -> Result<i64, String> {
        if track.id == 0 || track.title.trim().is_empty() {
            return Ok(0);
        }
        let ts = if played_at_ms > 0 {
            played_at_ms
        } else {
            now_ms()
        } as i64;
        let payload = serde_json::to_string(track).map_err(|e| e.to_string())?;
        let conn = self.lock()?;

        // Coalesce rapid duplicates for the exact same track within 5 seconds.
        let latest: Option<(i64, i64, i64, i64, i64)> = conn
            .query_row(
                "SELECT id, track_id, played_at_ms, played_secs, completed
                 FROM play_history
                 ORDER BY played_at_ms DESC, id DESC
                 LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some((last_id, last_tid, last_ts, last_secs, last_done)) = latest {
            if last_tid == track.id as i64 && ts.abs_diff(last_ts) <= 5_000 {
                let merged_secs = (last_secs.max(0) as u64).max(played_secs) as i64;
                let merged_done = if last_done != 0 || completed { 1i64 } else { 0i64 };
                conn.execute(
                    "UPDATE play_history
                     SET played_at_ms = ?1, played_secs = ?2, completed = ?3,
                         title = ?4, artist = ?5, album = ?6, payload = ?7
                     WHERE id = ?8",
                    params![
                        ts.max(last_ts),
                        merged_secs,
                        merged_done,
                        track.title,
                        track.artist,
                        track.album,
                        payload,
                        last_id
                    ],
                )
                .map_err(|e| e.to_string())?;
                return Ok(last_id);
            }
        }

        conn.execute(
            "INSERT INTO play_history (track_id, played_at_ms, played_secs, completed, title, artist, album, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                track.id as i64,
                ts,
                played_secs as i64,
                if completed { 1i64 } else { 0i64 },
                track.title,
                track.artist,
                track.album,
                payload
            ],
        )
        .map_err(|e| e.to_string())?;
        let inserted_id = conn.last_insert_rowid();

        // Enforce rolling upper cap (2000 rows).
        conn.execute(
            "DELETE FROM play_history
             WHERE id NOT IN (
                 SELECT id FROM play_history ORDER BY played_at_ms DESC, id DESC LIMIT ?1
             )",
            params![MAX_PLAY_HISTORY_ROWS as i64],
        )
        .map_err(|e| e.to_string())?;

        Ok(inserted_id)
    }

    pub fn list_play_history(
        &self,
        from_ms: Option<u64>,
        to_ms: Option<u64>,
        keyword: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<PlayHistoryPage, String> {
        let conn = self.lock()?;
        let clamped_limit = limit.clamp(1, 500) as i64;
        let offset_i64 = offset as i64;
        let from_i64 = from_ms.map(|v| v as i64);
        let to_i64 = to_ms.map(|v| v as i64);
        let kw_like = keyword
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{s}%"));

        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM play_history
                 WHERE (?1 IS NULL OR played_at_ms >= ?1)
                   AND (?2 IS NULL OR played_at_ms < ?2)
                   AND (?3 IS NULL OR LOWER(title) LIKE ?3 OR LOWER(artist) LIKE ?3 OR LOWER(album) LIKE ?3)",
                params![from_i64, to_i64, kw_like],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;

        let mut stmt = conn
            .prepare(
                "SELECT id, played_at_ms, played_secs, completed, payload
                 FROM play_history
                 WHERE (?1 IS NULL OR played_at_ms >= ?1)
                   AND (?2 IS NULL OR played_at_ms < ?2)
                   AND (?3 IS NULL OR LOWER(title) LIKE ?3 OR LOWER(artist) LIKE ?3 OR LOWER(album) LIKE ?3)
                 ORDER BY played_at_ms DESC, id DESC
                 LIMIT ?4 OFFSET ?5",
            )
            .map_err(|e| e.to_string())?;

        let rows = stmt
            .query_map(
                params![from_i64, to_i64, kw_like, clamped_limit, offset_i64],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;

        let mut items = Vec::new();
        for row in rows {
            let (id, played_at, played_secs, completed, raw) = row.map_err(|e| e.to_string())?;
            if let Ok(track) = serde_json::from_str::<Track>(&raw) {
                items.push(PlayHistoryEntry {
                    id,
                    track,
                    played_at_ms: played_at.max(0) as u64,
                    played_secs: played_secs.max(0) as u64,
                    completed: completed != 0,
                    source: "local".to_string(),
                });
            }
        }
        let total_usize = total.max(0) as usize;
        let has_more = offset.saturating_add(items.len()) < total_usize;
        Ok(PlayHistoryPage {
            items,
            total: total_usize,
            has_more,
            source: "local".to_string(),
        })
    }

    pub fn delete_play_history(&self, entry_id: i64) -> Result<bool, String> {
        let conn = self.lock()?;
        let affected = conn
            .execute("DELETE FROM play_history WHERE id = ?1", params![entry_id])
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    pub fn clear_play_history(&self) -> Result<usize, String> {
        let conn = self.lock()?;
        let affected = conn
            .execute("DELETE FROM play_history", [])
            .map_err(|e| e.to_string())?;
        Ok(affected)
    }

    /// Return up to `limit` most recently played unique track IDs (used for continuous-play cooldown).
    pub fn recent_history_track_ids(&self, limit: usize) -> Result<Vec<u64>, String> {
        let conn = self.lock()?;
        let clamped = limit.clamp(1, 500) as i64;
        let mut stmt = conn
            .prepare(
                "SELECT track_id FROM play_history
                 GROUP BY track_id
                 ORDER BY MAX(played_at_ms) DESC
                 LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![clamped], |row| row.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let id = row.map_err(|e| e.to_string())?;
            if id > 0 {
                out.push(id as u64);
            }
        }
        Ok(out)
    }

    /// Lookup a cached resolved lyric sheet in `furina.db` if the sidecar fingerprint matches
    /// and the entry has not expired.
    pub fn get_cached_lyric(
        &self,
        track_id: u64,
        sidecar_fp: &str,
    ) -> Result<Option<LyricData>, String> {
        self.get_cached_lyric_at(track_id, sidecar_fp, now_ms())
    }

    pub fn get_cached_lyric_at(
        &self,
        track_id: u64,
        sidecar_fp: &str,
        now: u64,
    ) -> Result<Option<LyricData>, String> {
        let conn = self.lock()?;
        let row: Option<(String, String, i64, String)> = conn
            .query_row(
                "SELECT provider, sidecar_fp, updated_at, payload FROM lyric_cache WHERE track_id = ?1",
                params![track_id as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((provider, cached_fp, updated_at, payload)) = row else {
            return Ok(None);
        };
        if cached_fp != sidecar_fp {
            return Ok(None);
        }
        let age = now.saturating_sub(updated_at.max(0) as u64);
        let ttl = if provider == "none" {
            LYRIC_CACHE_MISS_TTL_MS
        } else {
            LYRIC_CACHE_HIT_TTL_MS
        };
        if age > ttl {
            return Ok(None);
        }
        match serde_json::from_str::<LyricData>(&payload) {
            Ok(data) => Ok(Some(data)),
            Err(_) => Ok(None),
        }
    }

    /// Store a resolved lyric sheet inside `furina.db` (`lyric_cache`) and prune oldest rows
    /// beyond `MAX_LYRIC_CACHE_ROWS`.
    pub fn save_cached_lyric(
        &self,
        track_id: u64,
        sidecar_fp: &str,
        data: &LyricData,
    ) -> Result<(), String> {
        self.save_cached_lyric_at(track_id, sidecar_fp, data, now_ms())
    }

    pub fn save_cached_lyric_at(
        &self,
        track_id: u64,
        sidecar_fp: &str,
        data: &LyricData,
        now: u64,
    ) -> Result<(), String> {
        let payload = serde_json::to_string(data).map_err(|e| e.to_string())?;
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO lyric_cache (track_id, provider, source, sidecar_fp, updated_at, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(track_id) DO UPDATE SET
                provider=excluded.provider,
                source=excluded.source,
                sidecar_fp=excluded.sidecar_fp,
                updated_at=excluded.updated_at,
                payload=excluded.payload",
            params![
                track_id as i64,
                data.provider,
                data.source,
                sidecar_fp,
                now as i64,
                payload
            ],
        )
        .map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM lyric_cache WHERE track_id IN (
                SELECT track_id FROM lyric_cache
                ORDER BY updated_at DESC
                LIMIT -1 OFFSET ?1
            )",
            params![MAX_LYRIC_CACHE_ROWS as i64],
        );
        Ok(())
    }
}

const DOWNLOAD_COLS: &str = "track_id, path, quality, state, progress, title, artist, album, cover_url, error, bytes, total_bytes, origin";

fn map_download_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DownloadRow> {
    Ok(DownloadRow {
        track_id: row.get::<_, i64>(0)? as u64,
        path: row.get(1)?,
        quality: row.get(2)?,
        state: row.get(3)?,
        progress: row.get(4)?,
        title: row.get(5)?,
        artist: row.get(6)?,
        album: row.get(7)?,
        cover_url: row.get(8)?,
        error: row.get(9)?,
        bytes: row.get::<_, i64>(10)? as u64,
        total_bytes: row.get::<_, i64>(11)? as u64,
        origin: row.get(12)?,
    })
}

/// Idempotently add M2 metadata columns to an M1 `downloads` table.
fn migrate_downloads_columns(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(downloads)")
        .map_err(|e| e.to_string())?;
    let existing: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    let wanted: [(&str, &str); 8] = [
        ("title", "TEXT NOT NULL DEFAULT ''"),
        ("artist", "TEXT NOT NULL DEFAULT ''"),
        ("album", "TEXT NOT NULL DEFAULT ''"),
        ("cover_url", "TEXT NOT NULL DEFAULT ''"),
        ("error", "TEXT NOT NULL DEFAULT ''"),
        ("bytes", "INTEGER NOT NULL DEFAULT 0"),
        ("total_bytes", "INTEGER NOT NULL DEFAULT 0"),
        ("origin", "TEXT NOT NULL DEFAULT ''"),
    ];
    for (name, decl) in wanted {
        if !existing.iter().any(|c| c == name) {
            conn.execute(&format!("ALTER TABLE downloads ADD COLUMN {name} {decl}"), [])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_track(id: u64, title: &str) -> Track {
        Track {
            id,
            title: title.to_string(),
            artist: "HOYO-MiX".into(),
            artist_id: 0,
            artists: vec![],
            album: "Fontaine".into(),
            album_id: 1,
            cover_url: "https://example.com/c.jpg".into(),
            duration_ms: 180_000,
            quality_label: "Hi-Res".into(),
            playable_qualities: vec!["hires".into(), "lossless".into(), "exhigh".into(), "standard".into()],
            max_playable_quality: Some("hires".into()),
            liked: false,
            fee: 0,
        }
    }

    #[test]
    fn playlists_roundtrip_preserves_order() {
        let db = Db::open_in_memory().unwrap();
        let a = Playlist {
            id: 1,
            name: "我喜欢的音乐".into(),
            cover_url: "".into(),
            track_count: 2,
            creator: "Furina".into(),
            description: "".into(),
            subscribed: false,
            special_type: 5,
            update_time: 0,
        };
        let b = Playlist {
            id: 2,
            name: "枫丹精选".into(),
            ..a.clone()
        };
        db.save_playlists(&[a.clone(), b.clone()]).unwrap();
        let got = db.list_playlists().unwrap();
        assert_eq!(got, vec![a, b]);
        // re-saving updates instead of duplicating
        let mut updated = got[0].clone();
        updated.track_count = 99;
        db.save_playlists(&[updated.clone()]).unwrap();
        let got2 = db.list_playlists().unwrap();
        assert_eq!(got2.len(), 2);
        assert_eq!(got2[0].track_count, 99);
    }

    #[test]
    fn tracks_batches_and_playlist_relations() {
        let db = Db::open_in_memory().unwrap();
        let tracks = vec![sample_track(10, "A"), sample_track(20, "B"), sample_track(30, "C")];
        db.save_tracks(&tracks).unwrap();
        db.save_playlist_tracks(5, &[30, 10, 20]).unwrap();
        assert_eq!(db.get_playlist_track_ids(5).unwrap(), vec![30, 10, 20]);
        let got = db.get_tracks_by_ids(&[20, 30, 999]).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].title, "B");
        assert_eq!(got[1].title, "C");
    }

    #[test]
    fn legacy_cached_payloads_without_artists_array_are_still_readable() {
        let db = Db::open_in_memory().unwrap();
        let old_payload = r#"{"id":77,"title":"旧缓存曲目","artist":"HOYO-MiX / 早見沙織","album":"旧专辑","album_id":3,"cover_url":"","duration_ms":1000,"quality_label":"标准","liked":false,"fee":0}"#;
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO tracks (id, title, artist, album, cover_url, duration_ms, quality_label, fee, updated_at, payload)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    77i64,
                    "旧缓存曲目",
                    "HOYO-MiX / 早見沙織",
                    "旧专辑",
                    "",
                    1000i64,
                    "标准",
                    0i64,
                    0i64,
                    old_payload
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO daily_rec (date, payload, updated_at) VALUES (?1, ?2, ?3)",
                params!["2026-01-01", format!("[{old_payload}]"), 0i64],
            )
            .unwrap();
        }

        let got = db.get_tracks_by_ids(&[77]).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].artist, "HOYO-MiX / 早見沙織");
        assert_eq!(got[0].artist_id, 0);
        assert!(got[0].artists.is_empty());

        let daily = db.get_daily("2026-01-01").unwrap().unwrap();
        assert_eq!(daily.len(), 1);
        assert_eq!(daily[0].artist, "HOYO-MiX / 早見沙織");
        assert!(daily[0].artists.is_empty());

        // New multi-artist references survive the SQLite JSON payload round-trip.
        let mut track = sample_track(78, "新缓存曲目");
        track.artist = "A / B".into();
        track.artist_id = 1;
        track.artists = vec![
            crate::api::models::ArtistRef {
                id: 1,
                name: "A".into(),
            },
            crate::api::models::ArtistRef {
                id: 2,
                name: "B".into(),
            },
        ];
        db.save_tracks(&[track.clone()]).unwrap();
        assert_eq!(db.get_tracks_by_ids(&[78]).unwrap(), vec![track]);
    }

    #[test]
    fn daily_recommendation_cached_by_date() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.get_daily("2026-12-29").unwrap().is_none());
        let tracks = vec![sample_track(1, "Day A"), sample_track(2, "Day B")];
        db.save_daily("2026-12-29", &tracks).unwrap();
        let cached = db.get_daily("2026-12-29").unwrap().unwrap();
        assert_eq!(cached.len(), 2);
        assert_eq!(cached[0].title, "Day A");
        assert!(db.get_daily("2026-12-30").unwrap().is_none());

        // overwrite same date (force refresh)
        db.save_daily("2026-12-29", &tracks[..1]).unwrap();
        assert_eq!(db.get_daily("2026-12-29").unwrap().unwrap().len(), 1);
    }

    #[test]
    fn config_and_downloads_schema_work() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(db.get_config("quality").unwrap(), None);
        db.set_config("quality", "lossless").unwrap();
        assert_eq!(db.get_config("quality").unwrap().as_deref(), Some("lossless"));
        db.set_config("quality", "hires").unwrap();
        assert_eq!(db.get_config("quality").unwrap().as_deref(), Some("hires"));

        assert!(db.get_download(7).unwrap().is_none());
        db.upsert_download(&DownloadRow {
            track_id: 7,
            path: "C:/music/7.flac".into(),
            quality: "lossless".into(),
            state: "done".into(),
            progress: 1.0,
            title: "Deep Night".into(),
            artist: "Furina".into(),
            album: "Fontaine".into(),
            cover_url: "https://example.com/c.jpg".into(),
            bytes: 4096,
            total_bytes: 4096,
            ..Default::default()
        })
        .unwrap();
        let row = db.get_download(7).unwrap().unwrap();
        assert_eq!(row.path, "C:/music/7.flac");
        assert_eq!(row.state, "done");
        assert_eq!(row.title, "Deep Night");
        assert_eq!(row.bytes, 4096);

        db.upsert_download(&DownloadRow {
            track_id: 8,
            path: "C:/music/8.mp3".into(),
            quality: "exhigh".into(),
            state: "done".into(),
            progress: 1.0,
            ..Default::default()
        })
        .unwrap();
        let all = db.list_downloads().unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|r| r.track_id == 8));
        assert!(db.delete_download(7).unwrap());
        assert!(db.get_download(7).unwrap().is_none());
        assert!(!db.delete_download(7).unwrap());
    }

    #[test]
    fn migration_adds_missing_columns_to_m1_downloads_table() {
        // Simulate an M1 database whose downloads table lacks M2 metadata columns.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE downloads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                track_id INTEGER NOT NULL UNIQUE,
                path TEXT NOT NULL DEFAULT '',
                quality TEXT NOT NULL DEFAULT 'exhigh',
                state TEXT NOT NULL DEFAULT 'queued',
                progress REAL NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO downloads (track_id, path, quality, state, progress) VALUES (99, 'C:/old.mp3', 'exhigh', 'done', 1.0);",
        )
        .unwrap();
        let db = Db::from_conn(conn).unwrap();
        let row = db.get_download(99).unwrap().unwrap();
        assert_eq!(row.path, "C:/old.mp3");
        assert_eq!(row.title, "");
        assert_eq!(row.total_bytes, 0);
        db.upsert_download(&DownloadRow {
            track_id: 100,
            title: "New".into(),
            state: "done".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(db.get_download(100).unwrap().unwrap().title, "New");
    }

    #[test]
    fn settings_table_bulk_roundtrip() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.get_setting("theme").unwrap().is_none());
        db.set_setting("theme", "\"deep\"").unwrap();
        assert_eq!(db.get_setting("theme").unwrap().as_deref(), Some("\"deep\""));
        db.set_settings_bulk(&[
            ("theme".into(), "\"shallows\"".into()),
            ("panel_alpha".into(), "0.66".into()),
            ("accent".into(), "\"#3FA9F5\"".into()),
        ])
        .unwrap();
        let all = db.list_settings().unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0], ("accent".to_string(), "\"#3FA9F5\"".to_string()));
        assert_eq!(db.get_setting("theme").unwrap().as_deref(), Some("\"shallows\""));
    }

    #[test]
    fn set_track_liked_updates_payload() {
        let db = Db::open_in_memory().unwrap();
        db.save_tracks(&[sample_track(3, "Like Me")]).unwrap();
        db.set_track_liked(3, true).unwrap();
        let got = db.get_tracks_by_ids(&[3]).unwrap();
        assert!(got[0].liked);
    }

    #[test]
    fn playback_memory_uses_single_position_stamp_overlay_without_per_track_keys() {
        let db = Db::open_in_memory().unwrap();
        let track = sample_track(42, "La Vaguelette");
        let mem = crate::audio::engine::PlaybackMemory {
            normal_tracks: vec![track.clone()],
            normal_cursor: Some(0),
            heart_tracks: Vec::new(),
            heart_cursor: None,
            active_queue: crate::audio::queue::QueueKind::Normal,
            mode: crate::audio::queue::PlayMode::Sequential,
            volume: 0.8,
            current_track: Some(track),
            position_ms: 12_000,
            duration_ms: 200_000,
            stream_level: Some("lossless".into()),
            saved_at_ms: 1_000,
        };
        db.save_playback_memory(&mem).unwrap();
        // Lightweight 2s checkpoint updates only the single `playback_position` key
        db.save_playback_position(42, 95_400, 200_000, 2_000).unwrap();
        let loaded = db.load_playback_memory().unwrap().unwrap();
        assert_eq!(loaded.position_ms, 95_400);
        assert_eq!(loaded.saved_at_ms, 2_000);

        // Stale stamp for another track never pollutes the current track's position
        db.save_playback_position(999, 123_000, 200_000, 3_000).unwrap();
        let loaded2 = db.load_playback_memory().unwrap().unwrap();
        assert_eq!(loaded2.position_ms, 12_000);
    }

    #[test]
    fn play_history_records_filters_coalesces_trims_and_clears() {
        let db = Db::open_in_memory().unwrap();
        let t1 = sample_track(10, "La Vaguelette");
        let t2 = sample_track(20, "Deep Night");

        let id1 = db.record_play_history(&t1, 45, false, 1_000_000).unwrap();
        assert!(id1 > 0);
        // Same track within 5s window coalesces into the same row instead of duplicating
        let id1_dup = db.record_play_history(&t1, 60, true, 1_003_000).unwrap();
        assert_eq!(id1_dup, id1);

        let id2 = db.record_play_history(&t2, 180, true, 2_000_000).unwrap();
        assert_ne!(id2, id1);

        let all = db.list_play_history(None, None, None, 50, 0).unwrap();
        assert_eq!(all.total, 2);
        assert_eq!(all.items[0].track.id, 20);
        assert_eq!(all.items[1].track.id, 10);
        assert_eq!(all.items[1].played_secs, 60);
        assert!(all.items[1].completed);

        // Date range filter `[from_ms, to_ms)`
        let ranged = db
            .list_play_history(Some(1_500_000), Some(2_500_000), None, 50, 0)
            .unwrap();
        assert_eq!(ranged.total, 1);
        assert_eq!(ranged.items[0].track.id, 20);

        // Keyword filter
        let kw = db
            .list_play_history(None, None, Some("vaguelette"), 50, 0)
            .unwrap();
        assert_eq!(kw.total, 1);
        assert_eq!(kw.items[0].track.id, 10);

        // Delete one & clear rest
        assert!(db.delete_play_history(id2).unwrap());
        assert!(!db.delete_play_history(id2).unwrap());
        assert_eq!(db.clear_play_history().unwrap(), 1);
        assert_eq!(
            db.list_play_history(None, None, None, 50, 0).unwrap().total,
            0
        );
    }

    #[test]
    fn lyric_cache_roundtrip_respects_sidecar_fp_and_ttl() {
        let db = Db::open_in_memory().unwrap();
        let data = crate::lyric::parser::parse_lyric(
            Some("[1000,2000](1000,1000,0)La (2000,1000,0)mer\n"),
            "",
            None,
        );
        db.save_cached_lyric_at(42, "fp-v1", &data, 10_000).unwrap();
        // Matching fingerprint within TTL hits
        let hit = db.get_cached_lyric_at(42, "fp-v1", 20_000).unwrap();
        assert_eq!(hit.as_ref().map(|d| d.source.as_str()), Some("yrc"));
        // Sidecar fingerprint change invalidates immediately
        assert!(db.get_cached_lyric_at(42, "fp-v2", 20_000).unwrap().is_none());
        // Expired TTL misses
        assert!(db
            .get_cached_lyric_at(42, "fp-v1", 10_000 + LYRIC_CACHE_HIT_TTL_MS + 1)
            .unwrap()
            .is_none());
    }

    fn playlist_with_count(id: u64, count: u64, update_time: u64) -> Playlist {
        Playlist {
            id,
            name: "我喜欢的音乐".into(),
            cover_url: "".into(),
            track_count: count,
            creator: "tester".into(),
            description: "".into(),
            subscribed: false,
            special_type: 5,
            update_time,
        }
    }

    #[test]
    fn playlist_snapshot_rewrites_all_1005_in_order_and_reports_changes() {
        let db = Db::open_in_memory().unwrap();
        let old_tracks: Vec<Track> = (0..1000)
            .map(|i| sample_track(10_000 + i, &format!("old-{i}")))
            .collect();
        let old_playlist = playlist_with_count(500, 1000, 111);
        db.save_playlist_snapshot(&old_playlist, &old_tracks)
            .unwrap();
        assert_eq!(db.get_playlist_track_ids(500).unwrap().len(), 1000);

        // Fresh cloud snapshot: newest 5 hearts at the front, all 1005 kept.
        let mut fresh_tracks: Vec<Track> = vec![
            sample_track(9001, "nightfall"),
            sample_track(9002, "Lost Aria"),
            sample_track(9003, "ソラの議事録"),
            sample_track(9004, "Infinity Heaven"),
            sample_track(9005, "曇り空の向こうは晴れている"),
        ];
        fresh_tracks.extend((0..1000).map(|i| sample_track(10_000 + i, &format!("old-{i}"))));
        let fresh_playlist = playlist_with_count(500, 1005, 222);
        let changed = db
            .save_playlist_snapshot(&fresh_playlist, &fresh_tracks)
            .unwrap();
        assert!(changed);

        let ids = db.get_playlist_track_ids(500).unwrap();
        assert_eq!(ids.len(), 1005);
        assert_eq!(&ids[..5], &[9001, 9002, 9003, 9004, 9005]);
        assert_eq!(ids[5], 10_000);
        let saved = db.find_liked_playlist().unwrap().unwrap();
        assert_eq!(saved.track_count, 1005);
        assert_eq!(saved.update_time, 222);
        // Tracks payloads are served back in the same requested order.
        let got_tracks = db.get_tracks_by_ids(&ids).unwrap();
        assert_eq!(got_tracks.len(), 1005);
        assert_eq!(got_tracks[0].title, "nightfall");
        assert_eq!(got_tracks[1].title, "Lost Aria");

        // Identical snapshot is a no-op; a reordered trackIds list is a change.
        assert!(!db
            .save_playlist_snapshot(&fresh_playlist, &fresh_tracks)
            .unwrap());
        let mut reordered = fresh_tracks.clone();
        reordered.swap(0, 1);
        assert!(db
            .save_playlist_snapshot(&fresh_playlist, &reordered)
            .unwrap());
        let ids = db.get_playlist_track_ids(500).unwrap();
        assert_eq!(&ids[..2], &[9002, 9001]);
    }

    #[test]
    fn liked_playlist_toggle_prepends_new_heart_and_removes_unlike() {
        let db = Db::open_in_memory().unwrap();
        let tracks: Vec<Track> = [10u64, 20, 30]
            .into_iter()
            .map(|id| sample_track(id, &format!("t{id}")))
            .collect();
        db.save_playlist_snapshot(&playlist_with_count(500, 3, 1), &tracks)
            .unwrap();

        assert_eq!(
            db.sync_liked_playlist_toggle(500, 40, true).unwrap(),
            Some(4)
        );
        assert_eq!(
            db.get_playlist_track_ids(500).unwrap(),
            vec![40, 10, 20, 30]
        );
        assert_eq!(
            db.find_liked_playlist().unwrap().unwrap().track_count,
            4
        );

        assert_eq!(
            db.sync_liked_playlist_toggle(500, 20, false).unwrap(),
            Some(3)
        );
        assert_eq!(
            db.get_playlist_track_ids(500).unwrap(),
            vec![40, 10, 30]
        );
        assert_eq!(
            db.find_liked_playlist().unwrap().unwrap().track_count,
            3
        );

        // Empty cache is never fabricated into a one-song snapshot.
        let empty = Db::open_in_memory().unwrap();
        assert_eq!(empty.sync_liked_playlist_toggle(500, 1, true).unwrap(), None);
    }
}
