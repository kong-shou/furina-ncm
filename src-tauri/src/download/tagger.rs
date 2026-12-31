//! Audio tag writer built on `lofty`: stamps downloaded files with title, artist,
//! album, cover art and embedded lyrics so offline files look right in any player.

use std::path::Path;

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::tag::{Accessor, ItemKey, Tag};
use lofty::TextEncoding;

use crate::lyric::parser::LyricData;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverArt {
    pub bytes: Vec<u8>,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TrackTags {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub track_number: Option<u32>,
    pub lyrics: Option<String>,
    pub cover: Option<CoverArt>,
}

/// Maximum accepted cover image size (8 MiB) when embedding a user-picked cover.
pub const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;

/// Detect common raster image MIME types from magic bytes.
pub fn sniff_image_mime(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg".to_string()
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png".to_string()
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp".to_string()
    } else if bytes.starts_with(b"GIF8") {
        "image/gif".to_string()
    } else {
        "image/jpeg".to_string()
    }
}

/// Strictly recognize supported cover formats (JPEG / PNG / WebP); returns `None`
/// for anything else so arbitrary non-image files are rejected before embedding.
pub fn detect_supported_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Read and validate a local cover image file (`jpg` / `jpeg` / `png` / `webp`).
pub fn read_cover_file(cover_path: &Path) -> Result<CoverArt, String> {
    let meta = std::fs::metadata(cover_path).map_err(|e| format!("读取封面图片失败：{e}"))?;
    if !meta.is_file() {
        return Err("封面路径不是普通文件".to_string());
    }
    if meta.len() == 0 {
        return Err("封面图片为空".to_string());
    }
    if meta.len() > MAX_COVER_BYTES as u64 {
        return Err("封面图片超过 8 MiB 上限".to_string());
    }
    let bytes = std::fs::read(cover_path).map_err(|e| format!("读取封面图片失败：{e}"))?;
    let mime = detect_supported_image_mime(&bytes)
        .ok_or_else(|| "仅支持 JPG / PNG / WebP 图片作为封面".to_string())?;
    Ok(CoverArt {
        bytes,
        mime: mime.to_string(),
    })
}

/// Convert parsed lyrics into LRC text suitable for embedding in tags.
pub fn lrc_from_lyric(lyric: &LyricData) -> String {
    let mut out = String::new();
    for line in &lyric.lines {
        let text = line.text.trim();
        if text.is_empty() {
            continue;
        }
        let mins = line.start_ms / 60_000;
        let secs = (line.start_ms % 60_000) / 1000;
        let cs = (line.start_ms % 1000) / 10;
        out.push_str(&format!("[{mins:02}:{secs:02}.{cs:02}]{text}"));
        if let Some(tr) = line.translation.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            out.push_str(&format!("\n[{mins:02}:{secs:02}.{cs:02}]{tr}"));
        }
        out.push('\n');
    }
    out.trim_end().to_string()
}

fn to_mime(mime: &str) -> MimeType {
    MimeType::from_str(mime)
}

/// Map lofty save failures to actionable Chinese messages. On Windows a local
/// file currently held open by libmpv (or another player) typically surfaces as
/// `os error 32` / sharing violation / access denied; tell the user to pause
/// or switch tracks instead of showing a raw lofty I/O error.
fn friendly_write_error_message(path: &Path, text: &str) -> String {
    let lower = text.to_lowercase();
    let locked = lower.contains("os error 32")
        || lower.contains("os error 33")
        || lower.contains("being used by another process")
        || lower.contains("sharing violation")
        || lower.contains("permission denied")
        || lower.contains("access is denied")
        || text.contains("另一个程序正在使用此文件")
        || text.contains("进程无法访问")
        || text.contains("拒绝访问");
    if locked {
        format!(
            "音频文件正在被其他程序占用（可能正在播放中），请先暂停播放或切换到其他曲目后再保存标签：{}",
            path.display()
        )
    } else {
        format!("lofty 写入 {} 失败: {text}", path.display())
    }
}

fn friendly_write_error(path: &Path, err: &lofty::error::FileEncodingError) -> String {
    // Lofty's Display text can be generic ("failed to write to file"); walk the
    // std::error::Error::source chain to recover the underlying OS error code.
    let mut text = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        text.push_str(" | ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    friendly_write_error_message(path, &text)
}

/// Write `tags` into the audio file at `path` (creating the primary tag if absent).
pub fn write_tags(path: &Path, tags: &TrackTags) -> Result<(), String> {
    let mut tagged = lofty::read_from_path(path)
        .map_err(|e| format!("lofty 读取 {} 失败: {e}", path.display()))?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "无法为该格式创建标签".to_string())?;
    tag.remove_title();
    if !tags.title.is_empty() {
        tag.set_title(tags.title.clone());
    }
    tag.remove_artist();
    if !tags.artist.is_empty() {
        tag.set_artist(tags.artist.clone());
    }
    tag.remove_album();
    if !tags.album.is_empty() {
        tag.set_album(tags.album.clone());
    }
    if !tags.album_artist.is_empty() {
        tag.insert_text(ItemKey::AlbumArtist, tags.album_artist.clone());
    }
    if let Some(n) = tags.track_number {
        tag.set_track(n);
    }
    if let Some(lyrics) = tags.lyrics.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
        // ID3v2 maps `UnsyncLyrics` to USLT (and Vorbis/MP4 to LYRICS / ©lyr).
        tag.insert_text(ItemKey::UnsyncLyrics, lyrics.to_string());
    }
    if let Some(cover) = &tags.cover {
        if !cover.bytes.is_empty() {
            // Drop any existing front cover first so repeated tagging stays idempotent.
            while let Some(idx) = tag
                .pictures()
                .iter()
                .position(|p| p.pic_type() == PictureType::CoverFront)
            {
                tag.remove_picture(idx);
            }
            let picture = Picture::unchecked(cover.bytes.clone())
                .pic_type(PictureType::CoverFront)
                .mime_type(to_mime(&cover.mime))
                .description("Cover")
                .build();
            tag.push_picture(picture);
        }
    }
    tagged
        .save_to_path(path, WriteOptions::new())
        .map_err(|e| friendly_write_error(path, &e))?;
    Ok(())
}

/// Read back the primary tag for verification / tests.
pub fn read_tags(path: &Path) -> Result<TrackTags, String> {
    let tagged = lofty::read_from_path(path)
        .map_err(|e| format!("lofty 读取 {} 失败: {e}", path.display()))?;
    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return Ok(TrackTags::default());
    };
    let cover = tag.pictures().first().map(|p| CoverArt {
        bytes: p.data().to_vec(),
        mime: p
            .mime_type()
            .map(|m| m.as_str().to_string())
            .unwrap_or_else(|| sniff_image_mime(p.data())),
    });
    Ok(TrackTags {
        title: tag.title().map(|c| c.to_string()).unwrap_or_default(),
        artist: tag.artist().map(|c| c.to_string()).unwrap_or_default(),
        album: tag.album().map(|c| c.to_string()).unwrap_or_default(),
        album_artist: tag.get_string(ItemKey::AlbumArtist).unwrap_or("").to_string(),
        track_number: tag.track(),
        lyrics: tag
            .get_string(ItemKey::Lyrics)
            .or_else(|| tag.get_string(ItemKey::UnsyncLyrics))
            .map(|s| s.to_string()),
        cover,
    })
}

/// Edit only the user-visible fields (`title`, `artist`, `album`) of an existing
/// audio file, optionally replacing its front cover with `cover_path`.
///
/// Everything the user did not touch — embedded lyrics, track number, album
/// artist, existing cover (when `cover_path` is `None`), replay gain and other
/// format-specific frames — is preserved untouched.
pub fn update_tags(
    path: &Path,
    title: &str,
    artist: &str,
    album: &str,
    cover_path: Option<&Path>,
) -> Result<TrackTags, String> {
    let existing = read_tags(path)?;
    let title = title.trim();
    if title.is_empty() {
        return Err("歌名不能为空".to_string());
    }
    let artist_trimmed = artist.trim();
    let artist_final = if artist_trimmed.is_empty() {
        "未知歌手"
    } else {
        artist_trimmed
    };
    let album_final = album.trim();
    let cover = match cover_path {
        Some(cp) => Some(read_cover_file(cp)?),
        None => existing.cover.clone(),
    };
    let album_artist = if existing.album_artist.trim().is_empty()
        || existing.album_artist.trim() == existing.artist.trim()
    {
        artist_final.to_string()
    } else {
        existing.album_artist.clone()
    };
    let merged = TrackTags {
        title: title.to_string(),
        artist: artist_final.to_string(),
        album: album_final.to_string(),
        album_artist,
        track_number: existing.track_number,
        lyrics: existing.lyrics.clone(),
        cover,
    };
    write_tags(path, &merged)?;
    read_tags(path)
}

/// Build tag metadata from track fields plus optional lyrics/cover.
pub fn build_track_tags(
    title: &str,
    artist: &str,
    album: &str,
    lyrics: Option<String>,
    cover: Option<(Vec<u8>, String)>,
) -> TrackTags {
    TrackTags {
        title: title.to_string(),
        artist: artist.to_string(),
        album: album.to_string(),
        album_artist: artist.to_string(),
        track_number: None,
        lyrics,
        cover: cover.map(|(bytes, mime)| CoverArt {
            mime: if mime.is_empty() { sniff_image_mime(&bytes) } else { mime },
            bytes,
        }),
    }
}

// Keep the TextEncoding import meaningful for future ID3 text encodings.
#[allow(dead_code)]
pub(crate) fn preferred_text_encoding() -> TextEncoding {
    TextEncoding::UTF8
}

/// Write a tiny valid PCM WAV file (used by tests and self-checks).
pub fn write_silent_wav(path: &Path, sample_rate: u32, samples: u32) -> Result<(), String> {
    let mut data = Vec::with_capacity(samples as usize * 2);
    for _ in 0..samples {
        data.extend_from_slice(&0i16.to_le_bytes());
    }
    let data_len = data.len() as u32;
    let mut buf = Vec::with_capacity(44 + data.len());
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_len).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // byte rate
    buf.extend_from_slice(&2u16.to_le_bytes()); // block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_len.to_le_bytes());
    buf.extend_from_slice(&data);
    std::fs::write(path, buf).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyric::parser::LyricLine;
    use std::path::PathBuf;

    fn temp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "furina-tagger-test-{}-{}",
            std::process::id(),
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("sample.wav")
    }

    fn fake_png() -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.extend_from_slice(&[0u8; 64]);
        bytes
    }

    #[test]
    fn sniff_image_mime_recognizes_common_formats() {
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(sniff_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]), "image/png");
        assert_eq!(sniff_image_mime(b"RIFFxxxxWEBPVP8 "), "image/webp");
        assert_eq!(sniff_image_mime(b"GIF89a"), "image/gif");
        assert_eq!(sniff_image_mime(b"junk"), "image/jpeg");
    }

    #[test]
    fn lrc_from_lyric_formats_timestamps_and_translations() {
        let lyric = LyricData {
            source: "lrc".into(),
            has_translation: true,
            instrumental: false,
            provider: "netease".into(),
            has_phonetics: false,
            lines: vec![
                LyricLine {
                    start_ms: 0,
                    end_ms: 1000,
                    text: "".into(),
                    words: vec![],
                    translation: None,
                    ruby: None,
                    romaji: None,
                },
                LyricLine {
                    start_ms: 12_340,
                    end_ms: 15_000,
                    text: "来如潮水".into(),
                    words: vec![],
                    translation: Some("Like the tide".into()),
                    ruby: None,
                    romaji: None,
                },
                LyricLine {
                    start_ms: 65_005,
                    end_ms: 70_000,
                    text: "退如潮水".into(),
                    words: vec![],
                    translation: None,
                    ruby: None,
                    romaji: None,
                },
            ],
        };
        let lrc = lrc_from_lyric(&lyric);
        assert_eq!(lrc, "[00:12.34]来如潮水\n[00:12.34]Like the tide\n[01:05.00]退如潮水");
    }

    #[test]
    fn write_tags_embeds_title_artist_album_lyrics_and_cover() {
        let path = temp_file("full");
        write_silent_wav(&path, 8000, 400).unwrap();

        let tags = TrackTags {
            title: "深海星光夜曲".into(),
            artist: "芙宁娜".into(),
            album: "枫丹水光".into(),
            album_artist: "HOYO-MiX".into(),
            track_number: Some(3),
            lyrics: Some("[00:00.00]深海之下\n[00:05.00]星光浮起".into()),
            cover: Some(CoverArt {
                bytes: fake_png(),
                mime: "image/png".into(),
            }),
        };
        write_tags(&path, &tags).unwrap();

        let read = read_tags(&path).unwrap();
        assert_eq!(read.title, "深海星光夜曲");
        assert_eq!(read.artist, "芙宁娜");
        assert_eq!(read.album, "枫丹水光");
        assert_eq!(read.album_artist, "HOYO-MiX");
        assert_eq!(read.track_number, Some(3));
        assert!(read.lyrics.as_deref().unwrap().contains("深海之下"));
        let cover = read.cover.expect("cover should be embedded");
        assert_eq!(cover.bytes, fake_png());
        assert_eq!(cover.mime, "image/png");

        // Re-tagging replaces the cover instead of stacking duplicates.
        let tags2 = TrackTags {
            title: "深海星光夜曲 (Live)".into(),
            cover: Some(CoverArt {
                bytes: vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3],
                mime: "image/jpeg".into(),
            }),
            ..tags
        };
        write_tags(&path, &tags2).unwrap();
        let read2 = read_tags(&path).unwrap();
        assert_eq!(read2.title, "深海星光夜曲 (Live)");
        let tagged = lofty::read_from_path(&path).unwrap();
        let pics = tagged.primary_tag().unwrap().pictures();
        assert_eq!(pics.len(), 1, "front cover must not duplicate");
        assert_eq!(pics[0].mime_type().map(|m| m.as_str()), Some("image/jpeg"));

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_tags_without_cover_or_lyrics_still_succeeds() {
        let path = temp_file("minimal");
        write_silent_wav(&path, 8000, 200).unwrap();
        let tags = build_track_tags("Only Title", "Someone", "Some Album", None, None);
        write_tags(&path, &tags).unwrap();
        let read = read_tags(&path).unwrap();
        assert_eq!(read.title, "Only Title");
        assert_eq!(read.artist, "Someone");
        assert_eq!(read.album, "Some Album");
        assert!(read.cover.is_none());
        assert!(read.lyrics.is_none());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn update_tags_preserves_lyrics_and_cover_and_can_replace_cover() {
        let path = temp_file("update");
        write_silent_wav(&path, 8000, 400).unwrap();
        let initial = TrackTags {
            title: "旧歌名".into(),
            artist: "旧歌手".into(),
            album: "旧专辑".into(),
            album_artist: "HOYO-MiX".into(),
            track_number: Some(7),
            lyrics: Some("[00:00.00]不丢失的歌词".into()),
            cover: Some(CoverArt {
                bytes: fake_png(),
                mime: "image/png".into(),
            }),
        };
        write_tags(&path, &initial).unwrap();

        // Edit text fields only: lyrics, track number, album artist and cover survive.
        let updated = update_tags(&path, "新歌名", "芙宁娜", "新专辑", None).unwrap();
        assert_eq!(updated.title, "新歌名");
        assert_eq!(updated.artist, "芙宁娜");
        assert_eq!(updated.album, "新专辑");
        assert_eq!(updated.album_artist, "HOYO-MiX");
        assert_eq!(updated.track_number, Some(7));
        assert!(updated.lyrics.as_deref().unwrap().contains("不丢失的歌词"));
        assert_eq!(updated.cover.as_ref().map(|c| c.bytes.clone()), Some(fake_png()));

        // Replace cover with a JPEG file on disk: lyrics still preserved, cover swapped.
        let cover_file = path.parent().unwrap().join("new_cover.jpg");
        let jpg = vec![0xFF, 0xD8, 0xFF, 0xE0, 9, 8, 7];
        std::fs::write(&cover_file, &jpg).unwrap();
        let updated2 = update_tags(&path, "新歌名", "芙宁娜", "新专辑", Some(&cover_file)).unwrap();
        let cover2 = updated2.cover.expect("cover should exist");
        assert_eq!(cover2.mime, "image/jpeg");
        assert_eq!(cover2.bytes, jpg);
        assert!(updated2.lyrics.as_deref().unwrap().contains("不丢失的歌词"));
        let re_read = read_tags(&path).unwrap();
        assert!(re_read.lyrics.as_deref().unwrap().contains("不丢失的歌词"));
        assert_eq!(re_read.track_number, Some(7));
        assert_eq!(re_read.album_artist, "HOYO-MiX");

        // Empty title / missing / bogus cover files are rejected without touching the file.
        assert!(update_tags(&path, "   ", "A", "B", None).is_err());
        assert!(update_tags(&path, "T", "A", "B", Some(&path.parent().unwrap().join("missing.png"))).is_err());
        let bogus = path.parent().unwrap().join("not_image.png");
        std::fs::write(&bogus, b"plain text pretending to be an image").unwrap();
        assert!(update_tags(&path, "T", "A", "B", Some(&bogus)).is_err());
        assert_eq!(read_tags(&path).unwrap().title, "新歌名");

        // Blank artist falls back to 未知歌手; album may be cleared.
        let updated3 = update_tags(&path, "单人曲", "  ", "", None).unwrap();
        assert_eq!(updated3.artist, "未知歌手");
        assert_eq!(updated3.album, "");
        assert_eq!(updated3.track_number, Some(7));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_tags_rejects_missing_or_non_audio_files() {
        let missing = std::env::temp_dir().join("furina-does-not-exist-xyz.wav");
        assert!(write_tags(&missing, &TrackTags::default()).is_err());

        let bogus = temp_file("bogus");
        std::fs::write(&bogus, b"definitely not audio").unwrap();
        assert!(write_tags(&bogus, &build_track_tags("A", "B", "C", None, None)).is_err());
        let _ = std::fs::remove_dir_all(bogus.parent().unwrap());
    }

    #[test]
    fn friendly_write_error_maps_windows_sharing_violation_to_actionable_message() {
        let path = Path::new("D:/Music/FurinaNCM/song.flac");
        let msg = friendly_write_error_message(path, "I/O error: 另一个程序正在使用此文件。 (os error 32)");
        assert!(msg.contains("正在被其他程序占用"), "unexpected: {msg}");
        assert!(msg.contains("暂停播放"), "unexpected: {msg}");
        let raw = friendly_write_error_message(path, "unsupported format");
        assert!(raw.contains("lofty 写入"), "unexpected: {raw}");
    }

    #[cfg(windows)]
    #[test]
    fn update_tags_on_locked_file_returns_clear_error_and_keeps_original_intact() {
        use std::os::windows::fs::OpenOptionsExt;
        let path = temp_file("locked");
        write_silent_wav(&path, 8000, 400).unwrap();
        write_tags(&path, &build_track_tags("原歌名", "原歌手", "原专辑", None, None)).unwrap();
        let before = std::fs::read(&path).unwrap();

        // Hold the file open denying write sharing (like a player holding the file).
        let _lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0x0000_0001) // FILE_SHARE_READ only
            .open(&path)
            .unwrap();

        let err = update_tags(&path, "新歌名", "新歌手", "新专辑", None)
            .expect_err("saving tags under an exclusive read lock must fail cleanly");
        assert!(
            err.contains("正在被其他程序占用") || err.contains("占用"),
            "error should be actionable Chinese message, got: {err}"
        );
        drop(_lock);
        assert_eq!(std::fs::read(&path).unwrap(), before, "failed save must leave file bytes intact");
        assert_eq!(read_tags(&path).unwrap().title, "原歌名");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}