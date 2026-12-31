//! NetEase Cloud Music `.ncm` container decryption / conversion.
//!
//! Independent clean-room implementation based on the publicly documented NCM
//! container layout:
//!
//! ```text
//! "CTENFDAM" | 2B gap | u32 key_len | key_blob | u32 meta_len | meta_blob |
//! 4B CRC32 | 1B version | u32 cover_frame_len | u32 cover_len |
//! cover[cover_len] | padding[cover_frame_len - cover_len] | encrypted audio...
//! ```
//!
//! * `key_blob`: each byte `^ 0x64` → AES-128-ECB(CORE_KEY) → PKCS7 unpad →
//!   strip `neteasecloudmusic` → RC4 key material.
//! * `meta_blob`: each byte `^ 0x63` → strip `163 key(Don't modify):` → Base64 →
//!   AES-128-ECB(META_KEY) → PKCS7 unpad → strip `music:` → JSON.
//! * audio: per-file RC4 KSA S-box + NCM's stateless PRGA variant addressed by
//!   absolute audio offset (`j = (off + 1) & 0xff`).
//!
//! Every read is bounds-checked: corrupt or truncated files return `Err`
//! instead of panicking, and decrypted output is written to `.part` first and
//! atomically renamed into place.

use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;

use crate::download::manager::target_file_path;
use crate::download::tagger::{self, CoverArt, TrackTags};
use crate::storage::db::{Db, DownloadRow};

const MAGIC: &[u8; 8] = b"CTENFDAM";
const CORE_KEY: &[u8; 16] = b"hzHRAmso5kInbaxW";
const META_KEY: &[u8; 16] = b"#14ljk_!\\]&0U<'(";
const KEY_PREFIX: &[u8] = b"neteasecloudmusic";
const META_PREFIX: &[u8] = b"163 key(Don't modify):";
const MUSIC_PREFIX: &[u8] = b"music:";

const MAX_KEY_LEN: u32 = 1024 * 1024;
const MAX_META_LEN: u32 = 4 * 1024 * 1024;
const MAX_COVER_LEN: u32 = 64 * 1024 * 1024;
const MAX_COVER_FRAME_LEN: u32 = 128 * 1024 * 1024;
const STREAM_CHUNK: usize = 32 * 1024;

/// Reserved positive track-id range for locally converted `.ncm` files that do
/// not carry a `musicId`. It sits far above NetEase's song id space and stays
/// within JavaScript's safe integer range.
pub const LOCAL_NCM_TRACK_ID_BASE: u64 = 8_000_000_000_000;
pub const LOCAL_NCM_TRACK_ID_SPAN: u64 = 1_000_000_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct NcmMetadata {
    pub music_name: String,
    pub artist: String,
    pub album: String,
    pub format: String,
    pub music_id: u64,
    pub duration_ms: u64,
    pub bitrate: u64,
}

/// NCM's RC4-PRGA variant: a static 256-byte KSA box addressed by absolute
/// audio offset (no evolving state between bytes, so chunks can be streamed).
#[derive(Debug, Clone)]
pub struct NcmStreamCipher {
    key_box: [u8; 256],
}

impl NcmStreamCipher {
    pub fn new(key: &[u8]) -> Result<Self, String> {
        if key.is_empty() {
            return Err("NCM RC4 密钥为空".to_string());
        }
        let mut key_box = [0u8; 256];
        for (i, slot) in key_box.iter_mut().enumerate() {
            *slot = i as u8;
        }
        // Standard RC4 KSA.
        let mut j: usize = 0;
        for i in 0..256 {
            j = (j + key_box[i] as usize + key[i % key.len()] as usize) & 0xff;
            key_box.swap(i, j);
        }
        Ok(Self { key_box })
    }

    #[inline]
    pub fn keystream_byte(&self, offset: usize) -> u8 {
        let j = offset.wrapping_add(1) & 0xff;
        let a = self.key_box[j] as usize;
        let b = self.key_box[(a + j) & 0xff] as usize;
        self.key_box[(a + b) & 0xff]
    }

    /// XOR `buf` in place with the keystream starting at `offset` (audio-relative).
    pub fn apply(&self, buf: &mut [u8], offset: usize) {
        for (idx, byte) in buf.iter_mut().enumerate() {
            *byte ^= self.keystream_byte(offset.wrapping_add(idx));
        }
    }
}

/// Parsed NCM header plus the ready-to-stream audio cipher.
#[derive(Debug)]
pub struct NcmHeader {
    pub metadata: Option<NcmMetadata>,
    pub cover: Vec<u8>,
    pub audio_len: u64,
    cipher: NcmStreamCipher,
}

/// Bounds-checked reader that tracks how many bytes remain in the container.
struct HeaderReader<R: Read> {
    inner: R,
    remaining: u64,
}

impl<R: Read> HeaderReader<R> {
    fn new(inner: R, total_len: u64) -> Self {
        Self {
            inner,
            remaining: total_len,
        }
    }

    fn read_exact(&mut self, len: usize, what: &str) -> Result<Vec<u8>, String> {
        if len as u64 > self.remaining {
            return Err(format!(
                "NCM 文件被截断：读取{what}需要 {len} 字节，仅剩 {} 字节",
                self.remaining
            ));
        }
        if len == 0 {
            return Ok(Vec::new());
        }
        let mut buf = vec![0u8; len];
        self.inner
            .read_exact(&mut buf)
            .map_err(|e| format!("读取{what}失败：{e}"))?;
        self.remaining -= len as u64;
        Ok(buf)
    }

    fn skip_exact(&mut self, len: u64, what: &str) -> Result<(), String> {
        if len > self.remaining {
            return Err(format!(
                "NCM 文件被截断：跳过{what}需要 {len} 字节，仅剩 {} 字节",
                self.remaining
            ));
        }
        let mut left = len;
        let mut sink = [0u8; 4096];
        while left > 0 {
            let want = left.min(sink.len() as u64) as usize;
            self.inner
                .read_exact(&mut sink[..want])
                .map_err(|e| format!("跳过{what}失败：{e}"))?;
            left -= want as u64;
        }
        self.remaining -= len;
        Ok(())
    }

    fn read_u32(&mut self, what: &str) -> Result<u32, String> {
        let b = self.read_exact(4, what)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
}

fn aes128_ecb_decrypt(key: &[u8; 16], data: &[u8]) -> Result<Vec<u8>, String> {
    if data.is_empty() || data.len() % 16 != 0 {
        return Err(format!(
            "AES-ECB 密文长度非法：{} 字节（需为 16 的正整数倍）",
            data.len()
        ));
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks_exact(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        out.extend_from_slice(&block);
    }
    Ok(out)
}

fn pkcs7_unpad(mut data: Vec<u8>) -> Result<Vec<u8>, String> {
    let Some(&last) = data.last() else {
        return Err("PKCS7 去填充失败：数据为空".to_string());
    };
    let pad = last as usize;
    if pad == 0 || pad > 16 || pad > data.len() {
        return Err("PKCS7 填充字节非法".to_string());
    }
    if !data[data.len() - pad..].iter().all(|b| *b as usize == pad) {
        return Err("PKCS7 填充内容不一致".to_string());
    }
    data.truncate(data.len() - pad);
    Ok(data)
}

fn strip_prefix<'a>(data: &'a [u8], prefix: &[u8], what: &str) -> Result<&'a [u8], String> {
    if data.len() < prefix.len() || &data[..prefix.len()] != prefix {
        return Err(format!("{what}缺少预期前缀"));
    }
    Ok(&data[prefix.len()..])
}

fn json_u64(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(n)) => {
            if let Some(u) = n.as_u64() {
                u
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f > 0.0 && f < u64::MAX as f64 {
                    f as u64
                } else {
                    0
                }
            } else {
                0
            }
        }
        Some(Value::String(s)) => s.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

fn parse_artist_field(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    let mut names: Vec<String> = Vec::new();
    match value {
        Value::Array(items) => {
            for item in items {
                match item {
                    // Standard NCM shape: [["Artist Name", 12345], ...]
                    Value::Array(pair) => {
                        if let Some(name) = pair.first().and_then(Value::as_str) {
                            let name = name.trim();
                            if !name.is_empty() {
                                names.push(name.to_string());
                            }
                        }
                    }
                    Value::String(name) => {
                        let name = name.trim();
                        if !name.is_empty() {
                            names.push(name.to_string());
                        }
                    }
                    Value::Object(obj) => {
                        if let Some(name) = obj.get("name").and_then(Value::as_str) {
                            let name = name.trim();
                            if !name.is_empty() {
                                names.push(name.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::String(name) => {
            let name = name.trim();
            if !name.is_empty() {
                names.push(name.to_string());
            }
        }
        _ => {}
    }
    names.join(" / ")
}

/// Parse the decrypted `music:{...}` JSON payload into metadata.
pub fn parse_ncm_metadata(json_bytes: &[u8]) -> Result<NcmMetadata, String> {
    let text =
        std::str::from_utf8(json_bytes).map_err(|_| "NCM 元数据不是有效的 UTF-8".to_string())?;
    let value: Value =
        serde_json::from_str(text).map_err(|e| format!("NCM 元数据 JSON 解析失败：{e}"))?;
    // DJ programs wrap the song fields under `mainMusic`.
    let root = if value.get("musicName").is_none() && value.get("mainMusic").is_some() {
        value.get("mainMusic").unwrap_or(&value)
    } else {
        &value
    };
    Ok(NcmMetadata {
        music_name: root
            .get("musicName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        artist: parse_artist_field(root.get("artist")),
        album: root
            .get("album")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        format: root
            .get("format")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase(),
        music_id: json_u64(root.get("musicId")),
        duration_ms: json_u64(root.get("duration")),
        bitrate: json_u64(root.get("bitrate")),
    })
}

/// Parse the NCM container header from `reader` (positioned at byte 0).
/// `total_len` must be the full file length so oversized lengths can be rejected
/// before any allocation.
pub fn parse_ncm_header<R: Read>(reader: R, total_len: u64) -> Result<NcmHeader, String> {
    let mut r = HeaderReader::new(reader, total_len);

    let magic = r.read_exact(MAGIC.len(), "文件头魔数")?;
    if magic.as_slice() != MAGIC {
        return Err("不是有效的 NCM 文件：文件头魔数不匹配".to_string());
    }
    r.skip_exact(2, "魔数后间隔")?;

    // ---- RC4 key blob ----
    let key_len = r.read_u32("RC4 密钥长度")?;
    if key_len == 0 || key_len > MAX_KEY_LEN {
        return Err(format!("NCM 密钥长度越界：{key_len} 字节"));
    }
    if key_len % 16 != 0 {
        return Err(format!("NCM 密钥密文长度非法：{key_len} 字节"));
    }
    let mut key_blob = r.read_exact(key_len as usize, "RC4 密钥密文")?;
    for b in &mut key_blob {
        *b ^= 0x64;
    }
    let key_plain = pkcs7_unpad(aes128_ecb_decrypt(CORE_KEY, &key_blob)?)?;
    let rc4_key = strip_prefix(&key_plain, KEY_PREFIX, "RC4 密钥")?;
    if rc4_key.is_empty() {
        return Err("NCM RC4 密钥为空".to_string());
    }
    let cipher = NcmStreamCipher::new(rc4_key)?;

    // ---- Metadata blob (optional: newer clients may write meta_len = 0) ----
    let meta_len = r.read_u32("元数据长度")?;
    if meta_len > MAX_META_LEN {
        return Err(format!("NCM 元数据长度越界：{meta_len} 字节"));
    }
    let metadata = if meta_len == 0 {
        None
    } else {
        let mut meta_blob = r.read_exact(meta_len as usize, "元数据密文")?;
        for b in &mut meta_blob {
            *b ^= 0x63;
        }
        let after_prefix = strip_prefix(&meta_blob, META_PREFIX, "元数据密文")?;
        let b64_clean: Vec<u8> = after_prefix
            .iter()
            .copied()
            .filter(|b| !b.is_ascii_whitespace())
            .collect();
        let decoded = B64
            .decode(&b64_clean)
            .map_err(|e| format!("NCM 元数据 Base64 解码失败：{e}"))?;
        let meta_plain = pkcs7_unpad(aes128_ecb_decrypt(META_KEY, &decoded)?)?;
        let json_bytes = strip_prefix(&meta_plain, MUSIC_PREFIX, "元数据明文")?;
        Some(parse_ncm_metadata(json_bytes)?)
    };

    // ---- CRC32 (unchecked) + image version + cover frame ----
    r.skip_exact(4, "CRC32 校验位")?;
    r.skip_exact(1, "封面版本字节")?;
    let cover_frame_len = r.read_u32("封面帧长度")?;
    let cover_len = r.read_u32("封面长度")?;
    if cover_len > cover_frame_len {
        return Err(format!(
            "NCM 封面长度非法：cover_len={cover_len} 大于 cover_frame_len={cover_frame_len}"
        ));
    }
    if cover_len > MAX_COVER_LEN || cover_frame_len > MAX_COVER_FRAME_LEN {
        return Err(format!(
            "NCM 封面长度越界：frame={cover_frame_len} cover={cover_len} 字节"
        ));
    }
    if cover_frame_len as u64 > r.remaining {
        return Err(format!(
            "NCM 文件被截断：封面帧需要 {cover_frame_len} 字节，仅剩 {} 字节",
            r.remaining
        ));
    }
    let cover = if cover_len > 0 {
        r.read_exact(cover_len as usize, "封面图片")?
    } else {
        Vec::new()
    };
    let padding = (cover_frame_len - cover_len) as u64;
    if padding > 0 {
        r.skip_exact(padding, "封面填充")?;
    }

    let audio_len = r.remaining;
    if audio_len == 0 {
        return Err("NCM 文件不包含音频数据".to_string());
    }
    Ok(NcmHeader {
        metadata,
        cover,
        audio_len,
        cipher,
    })
}

fn decrypt_chunks<R: Read, W: Write>(
    reader: &mut R,
    cipher: &NcmStreamCipher,
    mut remaining: u64,
    start_offset: u64,
    writer: &mut W,
) -> Result<u64, String> {
    let mut buf = vec![0u8; STREAM_CHUNK];
    let mut written: u64 = 0;
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        reader
            .read_exact(&mut buf[..want])
            .map_err(|e| format!("读取 NCM 音频数据失败：{e}"))?;
        cipher.apply(&mut buf[..want], (start_offset + written) as usize);
        writer
            .write_all(&buf[..want])
            .map_err(|e| format!("写入解密音频失败：{e}"))?;
        written += want as u64;
        remaining -= want as u64;
    }
    Ok(written)
}

/// Decrypt the audio payload that follows the header into `writer`.
pub fn decrypt_ncm_audio<R: Read, W: Write>(
    reader: &mut R,
    header: &NcmHeader,
    writer: &mut W,
) -> Result<u64, String> {
    decrypt_chunks(reader, &header.cipher, header.audio_len, 0, writer)
}

/// Sniff the decrypted audio head to pick the output extension. Magic bytes
/// win; otherwise fall back to the metadata `format` hint, then `mp3`.
pub fn sniff_audio_extension(head: &[u8], declared: &str) -> &'static str {
    if head.starts_with(b"fLaC") {
        return "flac";
    }
    if head.starts_with(b"ID3") {
        return "mp3";
    }
    if head.len() >= 2 && head[0] == 0xFF && (head[1] & 0xE0) == 0xE0 {
        return "mp3";
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        return "wav";
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return "m4a";
    }
    if head.starts_with(b"OggS") {
        return "ogg";
    }
    match declared.trim().to_ascii_lowercase().as_str() {
        "flac" => "flac",
        "mp3" => "mp3",
        "m4a" | "mp4" | "aac" => "m4a",
        "ogg" | "oga" => "ogg",
        "opus" => "opus",
        "wav" | "wave" => "wav",
        _ => "mp3",
    }
}

/// Map container format + bitrate onto the UI quality badge labels.
pub fn quality_label_for(ext: &str, bitrate: u64) -> String {
    match ext {
        "flac" => "无损 FLAC".to_string(),
        "wav" => "无损 WAV".to_string(),
        "m4a" | "ogg" | "opus" => "极高".to_string(),
        _ if bitrate > 0 && bitrate <= 160_000 => "标准".to_string(),
        _ => "极高".to_string(),
    }
}

pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Deterministic local track id derived from the source path (used when the
/// `.ncm` has no `musicId`). Always lands in the dedicated positive range.
pub fn stable_local_track_id(source_path: &Path) -> u64 {
    let normalized = source_path
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase();
    LOCAL_NCM_TRACK_ID_BASE + (fnv1a64(normalized.as_bytes()) % LOCAL_NCM_TRACK_ID_SPAN)
}

/// Allocate a local track id that does not collide with an existing `downloads`
/// row, probing deterministically from the stable base slot.
pub fn allocate_local_track_id(db: &Db, source_path: &Path) -> u64 {
    let base_offset = stable_local_track_id(source_path) - LOCAL_NCM_TRACK_ID_BASE;
    for probe in 0..1024u64 {
        let candidate = LOCAL_NCM_TRACK_ID_BASE + ((base_offset + probe) % LOCAL_NCM_TRACK_ID_SPAN);
        match db.get_download(candidate) {
            Ok(None) => return candidate,
            Ok(Some(_)) => continue,
            Err(_) => return candidate,
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    LOCAL_NCM_TRACK_ID_BASE + (ts % LOCAL_NCM_TRACK_ID_SPAN)
}

/// Result of converting one `.ncm` file; `row` is the persisted download entry.
#[derive(Debug, Clone, Serialize)]
pub struct NcmConverted {
    pub source_path: String,
    pub output_path: String,
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub quality: String,
    pub bytes: u64,
    #[serde(skip)]
    pub row: DownloadRow,
}

/// Decrypt `source_path` into `out_dir`, tag the audio via `tagger`, and register
/// the finished file in `furina.db` (`downloads`, `state = "done"`).
pub fn convert_ncm_file(db: &Db, source_path: &Path, out_dir: &Path) -> Result<NcmConverted, String> {
    let meta = fs::metadata(source_path).map_err(|e| format!("无法读取源文件：{e}"))?;
    if !meta.is_file() {
        return Err("源路径不是普通文件".to_string());
    }
    let total_len = meta.len();
    let file = File::open(source_path).map_err(|e| format!("打开源文件失败：{e}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let header = parse_ncm_header(&mut reader, total_len)?;

    let file_stem = source_path
        .file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未知曲目".to_string());
    let meta = header.metadata.clone().unwrap_or_default();
    let title = if meta.music_name.trim().is_empty() {
        file_stem
    } else {
        meta.music_name.trim().to_string()
    };
    let artist = if meta.artist.trim().is_empty() {
        "未知歌手".to_string()
    } else {
        meta.artist.trim().to_string()
    };
    let album = meta.album.trim().to_string();

    // Decrypt the first chunk to sniff the real audio format.
    let first_len = STREAM_CHUNK.min(header.audio_len as usize);
    let mut first_buf = vec![0u8; first_len];
    reader
        .read_exact(&mut first_buf)
        .map_err(|e| format!("读取 NCM 音频数据失败：{e}"))?;
    header.cipher.apply(&mut first_buf, 0);
    let ext = sniff_audio_extension(&first_buf, &meta.format);

    let track_id = if meta.music_id > 0 && meta.music_id <= i64::MAX as u64 {
        meta.music_id
    } else {
        allocate_local_track_id(db, source_path)
    };

    fs::create_dir_all(out_dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
    let final_path = target_file_path(out_dir, &artist, &title, ext, track_id);
    let part_path = final_path.with_extension(format!("{ext}.part"));

    let write_result: Result<u64, String> = (|| {
        let mut out = File::create(&part_path).map_err(|e| format!("创建临时文件失败：{e}"))?;
        out.write_all(&first_buf)
            .map_err(|e| format!("写入解密音频失败：{e}"))?;
        let mut written = first_buf.len() as u64;
        let remaining = header.audio_len.saturating_sub(written);
        if remaining > 0 {
            let more = decrypt_chunks(
                &mut reader,
                &header.cipher,
                remaining,
                written,
                &mut out,
            )?;
            written += more;
        }
        out.flush().map_err(|e| format!("刷新临时文件失败：{e}"))?;
        Ok(written)
    })();

    let written = match write_result {
        Ok(n) => n,
        Err(err) => {
            let _ = fs::remove_file(&part_path);
            return Err(err);
        }
    };
    if let Err(err) = fs::rename(&part_path, &final_path) {
        let _ = fs::remove_file(&part_path);
        return Err(format!("重命名解密文件失败：{err}"));
    }

    // Best-effort tagging via the existing lofty helper (never fails the conversion
    // for formats/payloads that lofty cannot tag).
    let cover = if header.cover.is_empty() {
        None
    } else {
        Some(CoverArt {
            mime: tagger::sniff_image_mime(&header.cover),
            bytes: header.cover.clone(),
        })
    };
    let tags = TrackTags {
        title: title.clone(),
        artist: artist.clone(),
        album: album.clone(),
        album_artist: artist.clone(),
        track_number: None,
        lyrics: None,
        cover,
    };
    if let Err(err) = tagger::write_tags(&final_path, &tags) {
        eprintln!(
            "[ncm] 标签写入跳过（{}）：{err}",
            final_path.display()
        );
    }

    let file_size = fs::metadata(&final_path)
        .map(|m| m.len())
        .unwrap_or(written);
    let quality = quality_label_for(ext, meta.bitrate);
    let output_path = final_path.to_string_lossy().into_owned();
    let row = DownloadRow {
        track_id,
        path: output_path.clone(),
        quality: quality.clone(),
        state: "done".to_string(),
        progress: 1.0,
        title: title.clone(),
        artist: artist.clone(),
        album: album.clone(),
        cover_url: String::new(),
        error: String::new(),
        bytes: file_size,
        total_bytes: file_size,
        origin: String::new(),
    };
    db.upsert_download(&row)
        .map_err(|e| format!("登记离线曲库失败：{e}"))?;

    Ok(NcmConverted {
        source_path: source_path.to_string_lossy().into_owned(),
        output_path,
        track_id,
        title,
        artist,
        album,
        quality,
        bytes: file_size,
        row,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockEncrypt;
    use std::io::Cursor;
    use std::path::PathBuf;

    const TEST_RC4_KEY: &[u8] = b"furina-ncm-test-key-2026";

    fn aes128_ecb_encrypt(key: &[u8; 16], data: &[u8]) -> Vec<u8> {
        let cipher = Aes128::new(GenericArray::from_slice(key));
        let pad = 16 - (data.len() % 16);
        let mut padded = data.to_vec();
        padded.extend(std::iter::repeat(pad as u8).take(pad));
        let mut out = Vec::with_capacity(padded.len());
        for chunk in padded.chunks_exact(16) {
            let mut block = GenericArray::clone_from_slice(chunk);
            cipher.encrypt_block(&mut block);
            out.extend_from_slice(&block);
        }
        out
    }

    /// Build a fully valid synthetic `.ncm` container.
    fn build_test_ncm(
        meta_json: Option<&str>,
        cover: &[u8],
        cover_padding: usize,
        audio: &[u8],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&[0x01, 0x70]);

        let mut key_plain = KEY_PREFIX.to_vec();
        key_plain.extend_from_slice(TEST_RC4_KEY);
        let mut key_blob = aes128_ecb_encrypt(CORE_KEY, &key_plain);
        for b in &mut key_blob {
            *b ^= 0x64;
        }
        out.extend_from_slice(&(key_blob.len() as u32).to_le_bytes());
        out.extend_from_slice(&key_blob);

        if let Some(json) = meta_json {
            let mut meta_plain = MUSIC_PREFIX.to_vec();
            meta_plain.extend_from_slice(json.as_bytes());
            let encrypted = aes128_ecb_encrypt(META_KEY, &meta_plain);
            let b64 = B64.encode(encrypted);
            let mut meta_blob = META_PREFIX.to_vec();
            meta_blob.extend_from_slice(b64.as_bytes());
            for b in &mut meta_blob {
                *b ^= 0x63;
            }
            out.extend_from_slice(&(meta_blob.len() as u32).to_le_bytes());
            out.extend_from_slice(&meta_blob);
        } else {
            out.extend_from_slice(&0u32.to_le_bytes());
        }

        out.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]); // CRC32 (unchecked)
        out.push(0x01); // image version
        out.extend_from_slice(&((cover.len() + cover_padding) as u32).to_le_bytes());
        out.extend_from_slice(&(cover.len() as u32).to_le_bytes());
        out.extend_from_slice(cover);
        out.extend(std::iter::repeat(0xABu8).take(cover_padding));

        let cipher = NcmStreamCipher::new(TEST_RC4_KEY).unwrap();
        let mut enc_audio = audio.to_vec();
        cipher.apply(&mut enc_audio, 0);
        out.extend_from_slice(&enc_audio);
        out
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-test-{}-{}",
            std::process::id(),
            tag
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_png() -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.extend_from_slice(&[0u8; 32]);
        bytes
    }

    /// Build a tiny valid PCM WAV in memory (same shape as `tagger::write_silent_wav`).
    fn silent_wav_bytes() -> Vec<u8> {
        let sample_rate = 8000u32;
        let samples = 400u32;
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
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_len.to_le_bytes());
        buf.extend_from_slice(&data);
        buf
    }

    fn meta_json(id: u64) -> String {
        format!(
            r#"{{"format":"wav","musicId":{},"musicName":"星夜独舞","artist":[["晨露工坊",1001],["HOYO-MiX",1002]],"album":"Fontaine","duration":207866,"bitrate":900000}}"#,
            id
        )
    }

    #[test]
    fn stream_cipher_roundtrips_is_offset_addressed_and_chunk_safe() {
        let cipher = NcmStreamCipher::new(TEST_RC4_KEY).unwrap();
        let original: Vec<u8> = (0..1024usize).map(|i| (i * 7 % 251) as u8).collect();

        let mut whole = original.clone();
        cipher.apply(&mut whole, 0);
        assert_ne!(whole, original);

        // Applying twice restores the plaintext (XOR self-inverse).
        let mut restored = whole.clone();
        cipher.apply(&mut restored, 0);
        assert_eq!(restored, original);

        // Arbitrary chunk splits must equal whole-buffer decryption.
        let mut chunked = original.clone();
        cipher.apply(&mut chunked[..100], 0);
        cipher.apply(&mut chunked[100..700], 100);
        cipher.apply(&mut chunked[700..], 700);
        assert_eq!(chunked, whole);

        // Keystream is addressed purely by offset (stateless PRGA variant).
        let mut a = vec![0u8; 64];
        let mut b = vec![0u8; 64];
        cipher.apply(&mut a, 256);
        cipher.apply(&mut b, 0);
        assert_eq!(a, b);

        assert!(NcmStreamCipher::new(&[]).is_err());
    }

    #[test]
    fn parses_header_and_decrypts_audio_end_to_end() {
        let audio = silent_wav_bytes();
        let cover = fake_png();
        let bytes = build_test_ncm(Some(&meta_json(431259256)), &cover, 16, &audio);

        let mut cursor = Cursor::new(&bytes);
        let header = parse_ncm_header(&mut cursor, bytes.len() as u64).unwrap();
        let meta = header.metadata.as_ref().expect("metadata present");
        assert_eq!(meta.music_name, "星夜独舞");
        assert_eq!(meta.artist, "晨露工坊 / HOYO-MiX");
        assert_eq!(meta.album, "Fontaine");
        assert_eq!(meta.format, "wav");
        assert_eq!(meta.music_id, 431259256);
        assert_eq!(meta.duration_ms, 207866);
        assert_eq!(meta.bitrate, 900000);
        assert_eq!(header.cover, cover);
        assert_eq!(header.audio_len, audio.len() as u64);

        let mut out = Vec::new();
        let n = decrypt_ncm_audio(&mut cursor, &header, &mut out).unwrap();
        assert_eq!(n as usize, audio.len());
        assert_eq!(out, audio);
    }

    #[test]
    fn parses_dj_main_music_and_lenient_artist_shapes() {
        let json = br#"{"programName":"ep","mainMusic":{"musicName":"DJ Song","artist":["Solo","Guest"],"album":"Radio","format":"FLAC","musicId":"123","duration":1000.0,"bitrate":320000}}"#;
        let meta = parse_ncm_metadata(json).unwrap();
        assert_eq!(meta.music_name, "DJ Song");
        assert_eq!(meta.artist, "Solo / Guest");
        assert_eq!(meta.album, "Radio");
        assert_eq!(meta.format, "flac");
        assert_eq!(meta.music_id, 123);
        assert_eq!(meta.duration_ms, 1000);
        assert_eq!(meta.bitrate, 320000);
        assert!(parse_ncm_metadata(b"{not json").is_err());
        assert!(parse_ncm_metadata(&[0xFF, 0xFE]).is_err());
    }

    #[test]
    fn converts_ncm_file_into_offline_library_with_tags_and_db_row() {
        let dir = temp_dir("e2e");
        let src = dir.join("星夜独舞.ncm");
        let out_dir = dir.join("out");
        let audio = silent_wav_bytes();
        let cover = fake_png();
        let bytes = build_test_ncm(Some(&meta_json(431259256)), &cover, 8, &audio);
        fs::write(&src, &bytes).unwrap();

        let db = Db::open_in_memory().unwrap();
        let res = convert_ncm_file(&db, &src, &out_dir).unwrap();
        assert_eq!(res.track_id, 431259256);
        assert_eq!(res.title, "星夜独舞");
        assert_eq!(res.artist, "晨露工坊 / HOYO-MiX");
        assert_eq!(res.album, "Fontaine");
        assert_eq!(res.quality, "无损 WAV");
        assert!(res.output_path.ends_with(".wav"), "path={}", res.output_path);
        let out_path = Path::new(&res.output_path);
        assert!(out_path.exists());
        assert!(res.bytes > 0);

        // No `.part` files left behind.
        let leftovers: Vec<_> = fs::read_dir(&out_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty(), "leftovers={leftovers:?}");

        // Registered in furina.db downloads table as done.
        let row = db.get_download(431259256).unwrap().expect("download row");
        assert_eq!(row.state, "done");
        assert_eq!(row.path, res.output_path);
        assert_eq!(row.title, "星夜独舞");
        assert_eq!(row.artist, "晨露工坊 / HOYO-MiX");
        assert_eq!(row.album, "Fontaine");
        assert_eq!(row.quality, "无损 WAV");
        assert_eq!(row.bytes, res.bytes);
        assert_eq!(
            crate::download::manager::local_offline_path(&db, 431259256).as_deref(),
            Some(res.output_path.as_str())
        );

        // lofty tags + cover were embedded in the renamed output file.
        let tags = tagger::read_tags(out_path).unwrap();
        assert_eq!(tags.title, "星夜独舞");
        assert_eq!(tags.artist, "晨露工坊 / HOYO-MiX");
        assert_eq!(tags.album, "Fontaine");
        let embedded_cover = tags.cover.expect("cover embedded");
        assert_eq!(embedded_cover.bytes, cover);
        assert_eq!(embedded_cover.mime, "image/png");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_missing_metadata_with_filename_title_and_stable_local_id() {
        let dir = temp_dir("nometa");
        let out_dir = dir.join("out");
        let audio = silent_wav_bytes();
        let src_a = dir.join("first_hoshi.ncm");
        let src_b = dir.join("second_sakura.ncm");
        fs::write(&src_a, build_test_ncm(None, &[], 0, &audio)).unwrap();
        fs::write(&src_b, build_test_ncm(None, &[], 0, &audio)).unwrap();

        let db = Db::open_in_memory().unwrap();
        let expected_a = stable_local_track_id(&src_a);
        assert!(expected_a >= LOCAL_NCM_TRACK_ID_BASE);
        assert!(expected_a < LOCAL_NCM_TRACK_ID_BASE + LOCAL_NCM_TRACK_ID_SPAN);
        // Stable across repeated derivations.
        assert_eq!(expected_a, stable_local_track_id(&src_a));

        let res_a = convert_ncm_file(&db, &src_a, &out_dir).unwrap();
        let res_b = convert_ncm_file(&db, &src_b, &out_dir).unwrap();
        assert_eq!(res_a.title, "first_hoshi");
        assert_eq!(res_b.title, "second_sakura");
        assert_eq!(res_a.artist, "未知歌手");
        assert_eq!(res_a.track_id, expected_a);
        assert!(res_b.track_id >= LOCAL_NCM_TRACK_ID_BASE);
        assert_ne!(res_a.track_id, res_b.track_id, "distinct files must not collide");
        assert_eq!(db.get_download(res_a.track_id).unwrap().unwrap().state, "done");
        assert_eq!(db.get_download(res_b.track_id).unwrap().unwrap().state, "done");

        // Once the slot is taken, allocation probes to a free id deterministically.
        let probed = allocate_local_track_id(&db, &src_a);
        assert_ne!(probed, res_a.track_id);
        assert_eq!(probed, allocate_local_track_id(&db, &src_a));

        // Output file still carries the filename-derived title tag.
        let tags = tagger::read_tags(Path::new(&res_a.output_path)).unwrap();
        assert_eq!(tags.title, "first_hoshi");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn output_collision_avoids_overwriting_unrelated_file() {
        let dir = temp_dir("collision");
        let out_dir = dir.join("out");
        fs::create_dir_all(&out_dir).unwrap();
        let stem = format!(
            "{} - {}",
            crate::download::manager::sanitize_filename("晨露工坊 / HOYO-MiX"),
            crate::download::manager::sanitize_filename("星夜独舞")
        );
        let existing = out_dir.join(format!("{stem}.wav"));
        fs::write(&existing, b"keep me intact").unwrap();

        let src = dir.join("song.ncm");
        let audio = silent_wav_bytes();
        fs::write(&src, build_test_ncm(Some(&meta_json(431259256)), &[], 0, &audio)).unwrap();

        let db = Db::open_in_memory().unwrap();
        let res = convert_ncm_file(&db, &src, &out_dir).unwrap();
        assert_ne!(Path::new(&res.output_path), existing.as_path());
        assert_eq!(fs::read(&existing).unwrap(), b"keep me intact");
        assert!(Path::new(&res.output_path).exists());
        assert!(res.output_path.contains("431259256"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sniffs_audio_extension_and_quality_labels() {
        assert_eq!(sniff_audio_extension(b"fLaC\0\0\0", "mp3"), "flac");
        assert_eq!(sniff_audio_extension(b"ID3\x04\0\0", ""), "mp3");
        assert_eq!(sniff_audio_extension(&[0xFF, 0xFB, 0x90, 0x00], ""), "mp3");
        assert_eq!(sniff_audio_extension(b"RIFF\0\0\0\0WAVEfmt ", ""), "wav");
        assert_eq!(sniff_audio_extension(b"\0\0\0\0ftypM4A \0", ""), "m4a");
        assert_eq!(sniff_audio_extension(b"OggS\0\0\0\0", ""), "ogg");
        assert_eq!(sniff_audio_extension(b"junk", "FLAC"), "flac");
        assert_eq!(sniff_audio_extension(b"junk", "unknown"), "mp3");
        assert_eq!(quality_label_for("flac", 900_000), "无损 FLAC");
        assert_eq!(quality_label_for("mp3", 128_000), "标准");
        assert_eq!(quality_label_for("mp3", 320_000), "极高");
        assert_eq!(quality_label_for("m4a", 0), "极高");
    }

    #[test]
    fn rejects_bad_magic_truncation_and_out_of_bounds_lengths_without_panicking() {
        let audio: Vec<u8> = (0..512usize).map(|i| (i % 251) as u8).collect();
        let good = build_test_ncm(Some(&meta_json(7)), &fake_png(), 4, &audio);
        let key_len = u32::from_le_bytes(good[10..14].try_into().unwrap()) as usize;
        let meta_len_off = 14 + key_len;

        // Bad magic.
        let mut bad_magic = good.clone();
        bad_magic[0] = b'X';
        let err = parse_ncm_header(Cursor::new(&bad_magic), bad_magic.len() as u64).unwrap_err();
        assert!(err.contains("魔数"), "err={err}");

        // The container has no audio-length field (audio runs to EOF), so any cut
        // before the end of the header must return Err; cuts inside the audio tail
        // are valid shorter streams but must never panic.
        let header_len = good.len() - audio.len();
        let cuts = [
            0usize,
            4,
            8,
            9,
            10,
            12,
            13,
            14,
            20,
            40,
            meta_len_off,
            meta_len_off + 4,
            header_len.saturating_sub(9),
            header_len - 1,
            header_len,
            header_len + audio.len() / 2,
            good.len() - 1,
        ];
        for cut in cuts {
            let slice = &good[..cut.min(good.len())];
            let outcome = std::panic::catch_unwind(|| {
                let mut cur = Cursor::new(slice);
                match parse_ncm_header(&mut cur, slice.len() as u64) {
                    Ok(header) => {
                        let mut out = Vec::new();
                        decrypt_ncm_audio(&mut cur, &header, &mut out).map(|_| ())
                    }
                    Err(err) => Err(err),
                }
            });
            let inner = outcome.expect("truncated input must not panic");
            if cut < header_len {
                assert!(inner.is_err(), "cut={cut} (< header {header_len}) should fail");
            }
        }

        // Out-of-bounds key length (huge / zero / non block-aligned).
        let mut huge_key = good.clone();
        huge_key[10..14].copy_from_slice(&0x7fff_ffffu32.to_le_bytes());
        let err = parse_ncm_header(Cursor::new(&huge_key), huge_key.len() as u64).unwrap_err();
        assert!(err.contains("越界"), "err={err}");

        let mut zero_key = good.clone();
        zero_key[10..14].copy_from_slice(&0u32.to_le_bytes());
        assert!(parse_ncm_header(Cursor::new(&zero_key), zero_key.len() as u64).is_err());

        let mut unaligned_key = good.clone();
        unaligned_key[10..14].copy_from_slice(&17u32.to_le_bytes());
        assert!(parse_ncm_header(Cursor::new(&unaligned_key), unaligned_key.len() as u64).is_err());

        // Out-of-bounds meta length.
        let mut huge_meta = good.clone();
        huge_meta[meta_len_off..meta_len_off + 4].copy_from_slice(&0x7fff_ffffu32.to_le_bytes());
        let err = parse_ncm_header(Cursor::new(&huge_meta), huge_meta.len() as u64).unwrap_err();
        assert!(err.contains("越界"), "err={err}");

        // Cover length greater than frame length.
        let cover_frame_off = meta_len_off + 4 + {
            let ml = u32::from_le_bytes(good[meta_len_off..meta_len_off + 4].try_into().unwrap());
            ml as usize
        } + 4 + 1;
        let mut bad_cover = good.clone();
        bad_cover[cover_frame_off..cover_frame_off + 4].copy_from_slice(&4u32.to_le_bytes());
        bad_cover[cover_frame_off + 4..cover_frame_off + 8].copy_from_slice(&8u32.to_le_bytes());
        let err = parse_ncm_header(Cursor::new(&bad_cover), bad_cover.len() as u64).unwrap_err();
        assert!(err.contains("封面"), "err={err}");

        // Cover frame larger than the remaining file.
        let mut huge_cover = good.clone();
        huge_cover[cover_frame_off..cover_frame_off + 4].copy_from_slice(&1_000_000u32.to_le_bytes());
        huge_cover[cover_frame_off + 4..cover_frame_off + 8]
            .copy_from_slice(&1_000_000u32.to_le_bytes());
        let err = parse_ncm_header(Cursor::new(&huge_cover), huge_cover.len() as u64).unwrap_err();
        assert!(err.contains("截断"), "err={err}");

        // Corrupt meta base64 / corrupt key prefix / corrupt PKCS7 padding.
        let mut corrupt_meta = good.clone();
        let meta_payload_off = meta_len_off + 4 + META_PREFIX.len();
        corrupt_meta[meta_payload_off] = b'!';
        corrupt_meta[meta_payload_off + 1] = b'@';
        assert!(parse_ncm_header(Cursor::new(&corrupt_meta), corrupt_meta.len() as u64).is_err());

        let mut corrupt_key = good.clone();
        let key_blob_off = 14;
        corrupt_key[key_blob_off] ^= 0xFF;
        corrupt_key[key_blob_off + 1] ^= 0xFF;
        assert!(parse_ncm_header(Cursor::new(&corrupt_key), corrupt_key.len() as u64).is_err());

        // Header-only container without audio payload is rejected cleanly.
        let header_only = build_test_ncm(Some(&meta_json(7)), &[], 0, &[]);
        let mut cur = Cursor::new(&header_only);
        let err = parse_ncm_header(&mut cur, header_only.len() as u64).unwrap_err();
        assert!(err.contains("音频"), "err={err}");
    }
}