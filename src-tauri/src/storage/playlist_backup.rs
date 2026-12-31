//! Playlist local backup: structured JSON and standard `#EXTM3U` / `.m3u8`
//! serialization plus tolerant parsing of both formats.
//!
//! Pure functions only (no file IO / dialogs) so serialization and parsing are
//! fully unit-testable — the Tauri commands handle Win32 save/open dialogs and
//! disk IO on top of these functions.

use serde::{Deserialize, Serialize};

pub const BACKUP_VERSION: u32 = 1;
pub const MAX_BACKUP_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_BACKUP_TRACKS: usize = 5_000;

const FURINA_TRACK_PREFIX: &str = "furina://track/";
const EXPORTED_AT_PREFIX: &str = "#FURINA-EXPORTED-AT:";
const PLAYLIST_PREFIX: &str = "#PLAYLIST:";
const EXTINF_PREFIX: &str = "#EXTINF:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackupFormat {
    Json,
    M3u8,
}

impl BackupFormat {
    pub fn parse(label: &str) -> Result<Self, String> {
        match label.trim().to_ascii_lowercase().as_str() {
            "json" => Ok(Self::Json),
            "m3u8" | "m3u" => Ok(Self::M3u8),
            other => Err(format!("不支持的备份格式：{other}（支持 json / m3u8）")),
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::M3u8 => "m3u8",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::M3u8 => "m3u8",
        }
    }
}

/// One track inside a playlist backup. `id == 0` with a `path` covers local
/// files that have no NetEase id; `id > 0` covers online / offline-id tracks.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlaylistBackupTrack {
    #[serde(default)]
    pub id: u64,
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub quality_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Structured JSON backup document (`version` / `playlist_name` / `exported_at` / `tracks`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlaylistBackupFile {
    pub version: u32,
    pub playlist_name: String,
    pub exported_at: String,
    #[serde(default)]
    pub tracks: Vec<PlaylistBackupTrack>,
}

/// Result of parsing a backup file (JSON or M3U8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedBackup {
    pub format: BackupFormat,
    pub backup: PlaylistBackupFile,
    /// Number of malformed / dropped entries that were skipped while parsing.
    pub skipped: usize,
}

fn sanitize_inline(text: &str) -> String {
    text.replace(['\r', '\n'], " ").trim().to_string()
}

/// File-name-safe stem for default save-dialog names.
pub fn safe_export_file_stem(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .take(60)
        .collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if trimmed.is_empty() {
        "playlist".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Default file name shown in the native save dialog.
pub fn default_export_file_name(name: &str, format: BackupFormat) -> String {
    let stem = safe_export_file_stem(name);
    match format {
        BackupFormat::Json => format!("{stem}.furina-backup.json"),
        BackupFormat::M3u8 => format!("{stem}.m3u8"),
    }
}

/// Serialize a playlist as a pretty JSON backup document.
pub fn serialize_backup_json(
    playlist_name: &str,
    exported_at: &str,
    tracks: &[PlaylistBackupTrack],
) -> Result<String, String> {
    let name = sanitize_inline(playlist_name);
    let doc = PlaylistBackupFile {
        version: BACKUP_VERSION,
        playlist_name: if name.is_empty() {
            "未命名歌单".to_string()
        } else {
            name
        },
        exported_at: sanitize_inline(exported_at),
        tracks: tracks.to_vec(),
    };
    serde_json::to_string_pretty(&doc).map_err(|e| format!("序列化歌单备份失败：{e}"))
}

/// Serialize a playlist as a standard `#EXTM3U` (`.m3u8`) document.
///
/// * `#PLAYLIST:<name>` carries the playlist title.
/// * Every track gets an `#EXTINF:<seconds>,<artist> - <title>` line followed by
///   either the local file path (offline copies) or `furina://track/<id>` for
///   streaming / id-only tracks so the file stays a valid UTF-8 M3U8 playlist
///   and round-trips losslessly through our importer.
pub fn serialize_backup_m3u8(
    playlist_name: &str,
    exported_at: &str,
    tracks: &[PlaylistBackupTrack],
) -> String {
    let mut out = String::from("#EXTM3U\n");
    let name = sanitize_inline(playlist_name);
    if !name.is_empty() {
        out.push_str(&format!("{PLAYLIST_PREFIX}{name}\n"));
    }
    let exported = sanitize_inline(exported_at);
    if !exported.is_empty() {
        out.push_str(&format!("{EXPORTED_AT_PREFIX}{exported}\n"));
    }
    for track in tracks {
        let seconds = track.duration_ms / 1000;
        let artist = sanitize_inline(&track.artist);
        let title = sanitize_inline(&track.title);
        let display = if artist.is_empty()
            || (artist == "未知歌手" && title.starts_with(artist.as_str()))
        {
            title
        } else {
            format!("{artist} - {title}")
        };
        out.push_str(&format!("#EXTINF:{seconds},{display}\n"));
        let local = track
            .path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty());
        match local {
            Some(path) => out.push_str(&sanitize_inline(&path.replace('\n', " "))),
            None => out.push_str(&format!("{FURINA_TRACK_PREFIX}{}", track.id)),
        }
        out.push('\n');
    }
    out
}

fn clean_track(mut track: PlaylistBackupTrack) -> Option<PlaylistBackupTrack> {
    track.title = track.title.trim().to_string();
    track.artist = track.artist.trim().to_string();
    track.album = track.album.trim().to_string();
    track.quality_label = track.quality_label.trim().to_string();
    if track.artist.is_empty() {
        track.artist = "未知歌手".to_string();
    }
    track.path = track
        .path
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    if track.title.is_empty() && track.id == 0 && track.path.is_none() {
        return None;
    }
    if track.title.is_empty() {
        if let Some(path) = track.path.as_deref() {
            track.title = std::path::Path::new(path)
                .file_stem()
                .map(|s| s.to_string_lossy().trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("曲目 #{}", track.id));
        } else {
            track.title = format!("曲目 #{}", track.id);
        }
    }
    Some(track)
}

/// Parse a structured JSON backup document.
pub fn parse_backup_json(raw: &str) -> Result<ParsedBackup, String> {
    let text = raw.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Err("备份文件为空".to_string());
    }
    let doc: PlaylistBackupFile =
        serde_json::from_str(text).map_err(|e| format!("解析 JSON 备份失败：{e}"))?;
    if doc.version != BACKUP_VERSION {
        return Err(format!(
            "不支持的备份版本：{}（当前仅支持版本 {}）",
            doc.version, BACKUP_VERSION
        ));
    }
    let mut skipped = 0usize;
    let mut tracks: Vec<PlaylistBackupTrack> = Vec::with_capacity(doc.tracks.len());
    for track in doc.tracks {
        match clean_track(track) {
            Some(t) => tracks.push(t),
            None => skipped += 1,
        }
    }
    if tracks.len() > MAX_BACKUP_TRACKS {
        skipped += tracks.len() - MAX_BACKUP_TRACKS;
        tracks.truncate(MAX_BACKUP_TRACKS);
    }
    let name = sanitize_inline(&doc.playlist_name);
    Ok(ParsedBackup {
        format: BackupFormat::Json,
        backup: PlaylistBackupFile {
            version: BACKUP_VERSION,
            playlist_name: if name.is_empty() {
                "未命名歌单".to_string()
            } else {
                name
            },
            exported_at: sanitize_inline(&doc.exported_at),
            tracks,
        },
        skipped,
    })
}

fn looks_like_path_line(line: &str) -> bool {
    if line.contains('\\') || line.contains('/') || line.contains(':') {
        return true;
    }
    match line.rsplit_once('.') {
        Some((stem, ext)) => {
            !stem.is_empty()
                && (1..=5).contains(&ext.len())
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
        }
        None => false,
    }
}

fn display_to_artist_title(display: &str) -> (String, String) {
    let display = display.trim();
    if let Some((artist, title)) = display.split_once(" - ") {
        let artist = artist.trim();
        let title = title.trim();
        if !artist.is_empty() && !title.is_empty() {
            return (artist.to_string(), title.to_string());
        }
    }
    (String::new(), display.to_string())
}

/// Parse an M3U / M3U8 playlist (standard `#EXTINF` entries, optional
/// `#PLAYLIST:` name, `furina://track/<id>` URIs and bare local file paths).
pub fn parse_backup_m3u8(raw: &str, fallback_name: &str) -> Result<ParsedBackup, String> {
    let text = raw.trim_start_matches('\u{feff}');
    if text.trim().is_empty() {
        return Err("备份文件为空".to_string());
    }
    let mut playlist_name = sanitize_inline(fallback_name);
    let mut exported_at = String::new();
    let mut tracks: Vec<PlaylistBackupTrack> = Vec::new();
    let mut skipped = 0usize;
    let mut pending: Option<(u64, String)> = None;
    let mut seen_extm3u = false;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix(EXTINF_PREFIX) {
            if pending.take().is_some() {
                // Previous #EXTINF had no location line.
                skipped += 1;
            }
            let (duration_part, display) = rest.split_once(',').unwrap_or((rest, ""));
            let seconds = duration_part.trim().parse::<i64>().unwrap_or(-1);
            let duration_ms = if seconds > 0 {
                (seconds as u64).saturating_mul(1000)
            } else {
                0
            };
            pending = Some((duration_ms, sanitize_inline(display)));
            continue;
        }
        if line.eq_ignore_ascii_case("#EXTM3U") {
            seen_extm3u = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix(PLAYLIST_PREFIX) {
            let name = sanitize_inline(rest);
            if !name.is_empty() {
                playlist_name = name;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix(EXPORTED_AT_PREFIX) {
            exported_at = sanitize_inline(rest);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        // Location line for the pending #EXTINF (or a bare entry).
        let had_pending = pending.is_some();
        let (duration_ms, display) = pending.take().unwrap_or((0, String::new()));
        if !had_pending && !looks_like_path_line(line) {
            // Stray prose line in a headerless file: ignore instead of inventing a track.
            continue;
        }
        if let Some(id_text) = line.strip_prefix(FURINA_TRACK_PREFIX) {
            match id_text.trim().parse::<u64>() {
                Ok(id) if id > 0 => {
                    let (artist, title) = display_to_artist_title(&display);
                    tracks.push(PlaylistBackupTrack {
                        id,
                        title: if title.is_empty() {
                            format!("曲目 #{id}")
                        } else {
                            title
                        },
                        artist: if artist.is_empty() {
                            "未知歌手".to_string()
                        } else {
                            artist
                        },
                        album: String::new(),
                        duration_ms,
                        quality_label: String::new(),
                        path: None,
                    });
                }
                _ => skipped += 1,
            }
            continue;
        }
        // Treat anything else as a local file path (absolute or relative).
        let path = line.to_string();
        let (artist, title) = display_to_artist_title(&display);
        let title = if title.is_empty() {
            std::path::Path::new(&path)
                .file_stem()
                .map(|s| s.to_string_lossy().trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "未知曲目".to_string())
        } else {
            title
        };
        tracks.push(PlaylistBackupTrack {
            id: 0,
            title,
            artist: if artist.is_empty() {
                "未知歌手".to_string()
            } else {
                artist
            },
            album: String::new(),
            duration_ms,
            quality_label: String::new(),
            path: Some(path),
        });
        if tracks.len() > MAX_BACKUP_TRACKS {
            skipped += 1;
            tracks.truncate(MAX_BACKUP_TRACKS);
        }
    }
    if pending.is_some() {
        // Trailing #EXTINF without a location line.
        skipped += 1;
    }
    if !seen_extm3u && tracks.is_empty() {
        return Err("未在 M3U8 文件中找到可导入的曲目".to_string());
    }
    Ok(ParsedBackup {
        format: BackupFormat::M3u8,
        backup: PlaylistBackupFile {
            version: BACKUP_VERSION,
            playlist_name: if playlist_name.is_empty() {
                "未命名歌单".to_string()
            } else {
                playlist_name
            },
            exported_at,
            tracks,
        },
        skipped,
    })
}

/// Detect the backup format from `file_name` (preferred) or content and parse.
pub fn parse_backup_text(raw: &str, file_name: &str) -> Result<ParsedBackup, String> {
    let lower = file_name.trim().to_ascii_lowercase();
    let is_json_ext = lower.ends_with(".json");
    let is_m3u_ext = lower.ends_with(".m3u8") || lower.ends_with(".m3u");
    let trimmed = raw.trim_start_matches('\u{feff}').trim_start();
    if is_json_ext || (!is_m3u_ext && trimmed.starts_with('{')) {
        let mut parsed = parse_backup_json(raw)?;
        parsed.format = BackupFormat::Json;
        return Ok(parsed);
    }
    let fallback_name = std::path::Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    parse_backup_m3u8(raw, &fallback_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_tracks() -> Vec<PlaylistBackupTrack> {
        vec![
            PlaylistBackupTrack {
                id: 2_100_012,
                title: "星夜独舞".into(),
                artist: "晨露工坊".into(),
                album: "Fontaine".into(),
                duration_ms: 245_600,
                quality_label: "无损 FLAC".into(),
                path: Some(r"D:\Music\星夜独舞.flac".into()),
            },
            PlaylistBackupTrack {
                id: 1_900_001,
                title: "Light of Teyvat".into(),
                artist: "HOYO-MiX".into(),
                album: "".into(),
                duration_ms: 199_000,
                quality_label: "极高".into(),
                path: None,
            },
        ]
    }

    #[test]
    fn json_backup_contains_required_fields_and_roundtrips() {
        let json = serialize_backup_json("我的喜欢", "2026-12-30T10:00:00+08:00", &sample_tracks())
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["version"], 1);
        assert_eq!(value["playlist_name"], "我的喜欢");
        assert_eq!(value["exported_at"], "2026-12-30T10:00:00+08:00");
        assert_eq!(value["tracks"].as_array().unwrap().len(), 2);
        assert_eq!(value["tracks"][0]["path"], r"D:\Music\星夜独舞.flac");
        assert!(value["tracks"][1].get("path").is_none(), "None paths are omitted");

        let parsed = parse_backup_json(&json).unwrap();
        assert_eq!(parsed.format, BackupFormat::Json);
        assert_eq!(parsed.skipped, 0);
        assert_eq!(parsed.backup.version, BACKUP_VERSION);
        assert_eq!(parsed.backup.playlist_name, "我的喜欢");
        assert_eq!(parsed.backup.tracks, sample_tracks());
    }

    #[test]
    fn m3u8_export_is_standard_and_roundtrips_local_paths_and_ids() {
        let m3u = serialize_backup_m3u8("我的喜欢", "2026-12-30T10:00:00+08:00", &sample_tracks());
        let lines: Vec<&str> = m3u.lines().collect();
        assert_eq!(lines[0], "#EXTM3U");
        assert_eq!(lines[1], "#PLAYLIST:我的喜欢");
        assert_eq!(lines[2], "#FURINA-EXPORTED-AT:2026-12-30T10:00:00+08:00");
        assert_eq!(lines[3], "#EXTINF:245,晨露工坊 - 星夜独舞");
        assert_eq!(lines[4], r"D:\Music\星夜独舞.flac");
        assert_eq!(lines[5], "#EXTINF:199,HOYO-MiX - Light of Teyvat");
        assert_eq!(lines[6], "furina://track/1900001");
        assert!(m3u.ends_with('\n'));

        let parsed = parse_backup_text(&m3u, "我的喜欢.m3u8").unwrap();
        assert_eq!(parsed.format, BackupFormat::M3u8);
        assert_eq!(parsed.skipped, 0);
        assert_eq!(parsed.backup.playlist_name, "我的喜欢");
        assert_eq!(parsed.backup.exported_at, "2026-12-30T10:00:00+08:00");
        assert_eq!(parsed.backup.tracks.len(), 2);
        let local = &parsed.backup.tracks[0];
        assert_eq!(local.id, 0);
        assert_eq!(local.title, "星夜独舞");
        assert_eq!(local.artist, "晨露工坊");
        assert_eq!(local.duration_ms, 245_000);
        assert_eq!(local.path.as_deref(), Some(r"D:\Music\星夜独舞.flac"));
        let online = &parsed.backup.tracks[1];
        assert_eq!(online.id, 1_900_001);
        assert_eq!(online.title, "Light of Teyvat");
        assert_eq!(online.artist, "HOYO-MiX");
        assert_eq!(online.path, None);
        assert_eq!(online.duration_ms, 199_000);
    }

    #[test]
    fn m3u8_parser_tolerates_bom_crlf_bare_paths_and_malformed_entries() {
        let raw = "\u{feff}#EXTM3U\r\n# a comment\r\n#PLAYLIST:旅行歌单\r\nC:\\Music\\A.mp3\r\n#EXTINF:-1,周杰伦 - 晴天\r\nC:\\Music\\B.flac\r\n#EXTINF:120,未知 - \r\n\r\n#EXTINF:60,只给标题\r\n";
        let parsed = parse_backup_m3u8(raw, "fallback").unwrap();
        assert_eq!(parsed.backup.playlist_name, "旅行歌单");
        // Two orphan #EXTINF lines (one overwritten before a location, one trailing).
        assert_eq!(parsed.skipped, 2);
        let tracks = &parsed.backup.tracks;
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].title, "A");
        assert_eq!(tracks[0].artist, "未知歌手");
        assert_eq!(tracks[0].path.as_deref(), Some(r"C:\Music\A.mp3"));
        assert_eq!(tracks[1].duration_ms, 0);
        assert_eq!(tracks[1].artist, "周杰伦");
        assert_eq!(tracks[1].title, "晴天");
        assert_eq!(tracks[1].path.as_deref(), Some(r"C:\Music\B.flac"));

        // Trailing EXTINF without location is counted as skipped.
        let trailing = parse_backup_m3u8("#EXTM3U\n#EXTINF:12,A - B\n", "x").unwrap();
        assert!(trailing.backup.tracks.is_empty());
        assert_eq!(trailing.skipped, 1);

        // Broken furina URI is skipped; unknown comment lines are ignored.
        let broken = parse_backup_m3u8("#EXTM3U\n#FOO:bar\n#EXTINF:1,A - B\nfurina://track/abc\n", "x")
            .unwrap();
        assert!(broken.backup.tracks.is_empty());
        assert_eq!(broken.skipped, 1);

        assert!(parse_backup_m3u8("#EXTM3U\n# only comments\n", "x")
            .unwrap()
            .backup
            .tracks
            .is_empty());
        assert!(parse_backup_m3u8("just some text without tags", "x").is_err());
        assert!(parse_backup_m3u8("   ", "x").is_err());
    }

    #[test]
    fn json_parser_rejects_bad_version_and_malformed_docs_and_counts_skipped() {
        assert!(parse_backup_json("not json").is_err());
        assert!(parse_backup_json("").is_err());
        let wrong_version = r#"{"version": 9, "playlist_name": "x", "exported_at": "", "tracks": []}"#;
        let err = parse_backup_json(wrong_version).unwrap_err();
        assert!(err.contains("不支持的备份版本"));

        let messy = r#"{
            "version": 1,
            "playlist_name": "  测试歌单  ",
            "exported_at": "2026-12-30T00:00:00Z",
            "tracks": [
                {"id": 12, "title": "  晴天  ", "artist": "", "album": " 叶惠美 ", "duration_ms": 269000, "quality_label": "极高"},
                {"id": 0, "title": "", "artist": "x", "path": "   "},
                {"id": 0, "title": "", "artist": "x", "path": "D:\\Music\\local.flac"}
            ]
        }"#;
        let parsed = parse_backup_json(messy).unwrap();
        assert_eq!(parsed.skipped, 1);
        assert_eq!(parsed.backup.playlist_name, "测试歌单");
        assert_eq!(parsed.backup.tracks.len(), 2);
        assert_eq!(parsed.backup.tracks[0].title, "晴天");
        assert_eq!(parsed.backup.tracks[0].artist, "未知歌手");
        assert_eq!(parsed.backup.tracks[0].album, "叶惠美");
        assert_eq!(parsed.backup.tracks[0].path, None);
        assert_eq!(parsed.backup.tracks[1].title, "local");
        assert_eq!(parsed.backup.tracks[1].path.as_deref(), Some(r"D:\Music\local.flac"));
    }

    #[test]
    fn format_detection_and_file_names_are_safe() {
        assert_eq!(BackupFormat::parse("JSON").unwrap(), BackupFormat::Json);
        assert_eq!(BackupFormat::parse("m3u").unwrap(), BackupFormat::M3u8);
        assert!(BackupFormat::parse("xml").is_err());
        assert_eq!(default_export_file_name("我的/喜欢:歌单?", BackupFormat::Json), "我的_喜欢_歌单_.furina-backup.json");
        assert_eq!(default_export_file_name("   ", BackupFormat::M3u8), "playlist.m3u8");

        // Content-based detection when the extension is unfamiliar.
        let json = serialize_backup_json("A", "t", &sample_tracks()).unwrap();
        let parsed = parse_backup_text(&json, "backup.txt").unwrap();
        assert_eq!(parsed.format, BackupFormat::Json);
        let m3u = serialize_backup_m3u8("A", "t", &sample_tracks());
        let parsed_m3u = parse_backup_text(&m3u, "backup.txt").unwrap();
        assert_eq!(parsed_m3u.format, BackupFormat::M3u8);
        // Extension wins over content sniffing.
        let parsed_ext = parse_backup_text("C:\\Music\\a.mp3\n", "list.m3u8").unwrap();
        assert_eq!(parsed_ext.format, BackupFormat::M3u8);
        assert_eq!(parsed_ext.backup.tracks.len(), 1);
    }

    #[test]
    fn m3u8_export_sanitizes_newlines_in_metadata() {
        let track = PlaylistBackupTrack {
            id: 5,
            title: "标题\n换行".into(),
            artist: "歌手\r".into(),
            album: "".into(),
            duration_ms: 1_000,
            quality_label: "".into(),
            path: None,
        };
        let m3u = serialize_backup_m3u8("名字\n第二行", "", &[track]);
        let lines: Vec<&str> = m3u.lines().collect();
        assert_eq!(lines[0], "#EXTM3U");
        assert_eq!(lines[1], "#PLAYLIST:名字 第二行");
        assert_eq!(lines[2], "#EXTINF:1,歌手 - 标题 换行");
        assert_eq!(lines[3], "furina://track/5");
        // Exported-at metadata line appears when provided.
        let with_ts = serialize_backup_m3u8("x", "2026-12-30T00:00:00+08:00", &[]);
        assert!(with_ts.contains("#FURINA-EXPORTED-AT:2026-12-30T00:00:00+08:00\n"));
        // Unknown artist display avoids "未知歌手 - 未知歌手" duplication when title already holds it.
        let t2 = PlaylistBackupTrack {
            id: 6,
            title: "未知歌手".into(),
            artist: "未知歌手".into(),
            album: "".into(),
            duration_ms: 0,
            quality_label: "".into(),
            path: None,
        };
        let m3u2 = serialize_backup_m3u8("x", "", &[t2]);
        assert!(m3u2.contains("#EXTINF:0,未知歌手\n"), "m3u2={m3u2}");
    }
}