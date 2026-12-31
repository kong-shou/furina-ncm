//! Local disk LRU cache for album covers + `cover://` custom protocol responder.
//!
//! Files live in `<data_dir>/covers/<md5(url)>.<ext>`; access order is tracked in a
//! tiny `.lru.json` index so eviction is genuinely least-recently-used.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};

const INDEX_FILE: &str = ".lru.json";
const DEFAULT_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// URL prefix served by the `cover://` custom protocol on Windows WebView2.
pub const LOCAL_COVER_URL_PREFIX: &str = "http://cover.localhost/cache/";
/// Minimum interval between throttled LRU index writes on cache hits.
/// Hits only update the in-memory order; `.lru.json` is written on
/// add/evict, at most once per interval, and on explicit flush/shutdown.
const INDEX_PERSIST_INTERVAL: Duration = Duration::from_secs(30);
/// Hard cap for a single remote cover download (8 MiB).
pub const MAX_REMOTE_COVER_BYTES: usize = 8 * 1024 * 1024;
const IMAGE_EXTS: [&str; 4] = ["png", "webp", "jpg", "gif"];

#[derive(Debug, Default, Serialize, Deserialize)]
struct LruIndex {
    clock: u64,
    /// filename -> last access clock
    order: HashMap<String, u64>,
}

struct IndexState {
    lru: LruIndex,
    last_persist: Instant,
    dirty: bool,
}

pub struct CoverCache {
    dir: PathBuf,
    max_bytes: u64,
    index: Mutex<IndexState>,
    /// Number of `.lru.json` writes actually issued (diagnostics + tests).
    persist_writes: AtomicU64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

pub fn url_key(url: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(url.as_bytes());
    let digest = hasher.finalize();
    hex::encode(digest)
}

pub fn guess_ext(url: &str) -> &'static str {
    let clean = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if clean.ends_with(".png") {
        "png"
    } else if clean.ends_with(".webp") {
        "webp"
    } else {
        "jpg"
    }
}

fn content_type_for(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/jpeg",
    }
}

/// Sniff the real image container from magic bytes (URLs often omit extensions).
pub fn sniff_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Some("jpg")
    } else if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        Some("png")
    } else if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

/// Only plain http(s) cover URLs are eligible for remote caching.
pub fn is_cacheable_cover_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty()
}

fn is_loopback_url(url: &str) -> bool {
    let rest = url
        .trim()
        .strip_prefix("http://")
        .or_else(|| url.trim().strip_prefix("https://"))
        .unwrap_or("");
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

/// Normalize a remote cover URL for fetching: trim, upgrade public `http://`
/// URLs to `https://` (keeping loopback hosts untouched for local tests).
pub fn resolve_remote_fetch_url(url: &str) -> Result<String, String> {
    if !is_cacheable_cover_url(url) {
        return Err("仅支持 http(s) 封面地址".to_string());
    }
    let trimmed = url.trim();
    if is_loopback_url(trimmed) {
        return Ok(trimmed.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        Ok(format!("https://{rest}"))
    } else {
        Ok(trimmed.to_string())
    }
}

/// Fetch a remote cover through the LRU disk cache. Returns the cached file
/// path; a cache hit never touches the network.
pub async fn fetch_remote_cover(cache: &CoverCache, url: &str) -> Result<PathBuf, String> {
    if !is_cacheable_cover_url(url) {
        return Err("仅支持 http(s) 封面地址".to_string());
    }
    let trimmed = url.trim();
    if let Some(path) = cache.lookup_url(trimmed) {
        return Ok(path);
    }
    let target = resolve_remote_fetch_url(trimmed)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(6))
        .build()
        .map_err(|e| format!("初始化封面下载器失败：{e}"))?;
    let response = client
        .get(&target)
        .header(reqwest::header::REFERER, "https://music.163.com/")
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) FurinaNCM/0.1",
        )
        .send()
        .await
        .map_err(|e| format!("封面下载失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("封面下载失败：HTTP {}", response.status().as_u16()));
    }
    if let Some(len) = response.content_length() {
        if len > MAX_REMOTE_COVER_BYTES as u64 {
            return Err("封面文件超出缓存体积上限".to_string());
        }
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("读取封面响应失败：{e}"))?;
    if bytes.len() > MAX_REMOTE_COVER_BYTES {
        return Err("封面文件超出缓存体积上限".to_string());
    }
    cache.store_remote_bytes(&target, &bytes)
}

/// Allow only safe cache file names (md5 hex + optional extension).
fn sanitize_filename(raw: &str) -> Option<String> {
    let name = raw.split('?').next().unwrap_or(raw).trim();
    if name.is_empty() || name.len() > 80 || name.contains("..") {
        return None;
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
    {
        return None;
    }
    Some(name.to_string())
}

impl CoverCache {
    pub fn new(dir: &Path, max_bytes: u64) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let index = std::fs::read_to_string(dir.join(INDEX_FILE))
            .ok()
            .and_then(|s| serde_json::from_str::<LruIndex>(&s).ok())
            .unwrap_or_default();
        Self {
            dir: dir.to_path_buf(),
            max_bytes: if max_bytes == 0 { DEFAULT_MAX_BYTES } else { max_bytes },
            index: Mutex::new(IndexState {
                lru: index,
                last_persist: Instant::now(),
                dirty: false,
            }),
            persist_writes: AtomicU64::new(0),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn write_index(&self, idx: &LruIndex) {
        if let Ok(json) = serde_json::to_string(idx) {
            if std::fs::write(self.dir.join(INDEX_FILE), json).is_ok() {
                self.persist_writes.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Persist the in-memory LRU order if it has changed since the last write.
    /// Called on add/evict, on throttled hits, and once on app shutdown.
    pub fn flush_index(&self) {
        let Ok(mut st) = self.index.lock() else {
            return;
        };
        if st.dirty {
            self.write_index(&st.lru);
            st.last_persist = Instant::now();
            st.dirty = false;
        }
    }

    /// Number of times `.lru.json` has been written by this cache instance.
    pub fn persist_writes(&self) -> u64 {
        self.persist_writes.load(Ordering::Relaxed)
    }

    fn touch(&self, filename: &str) {
        let Ok(mut st) = self.index.lock() else {
            return;
        };
        st.lru.clock = st.lru.clock.saturating_add(1);
        let clock = if st.lru.clock == 0 { 1 } else { st.lru.clock };
        st.lru.order.insert(filename.to_string(), clock);
        st.dirty = true;
        // Hot-path guard: never rewrite `.lru.json` on every hit — only at a low
        // throttled cadence. Exact order is flushed on add/evict/shutdown.
        if st.last_persist.elapsed() >= INDEX_PERSIST_INTERVAL {
            self.write_index(&st.lru);
            st.last_persist = Instant::now();
            st.dirty = false;
        }
    }

    pub fn filename_for_url(url: &str) -> String {
        format!("{}.{}", url_key(url), guess_ext(url))
    }

    /// Store downloaded cover bytes and enforce the LRU budget.
    pub fn store_bytes(&self, url: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let name = Self::filename_for_url(url);
        let path = self.dir.join(&name);
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        self.touch(&name);
        self.evict_if_needed();
        self.flush_index();
        Ok(path)
    }

    /// Store remote cover bytes, choosing the file extension from the actual
    /// image magic bytes so extension-less CDN URLs still serve the right type.
    pub fn store_remote_bytes(&self, url: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        let trimmed = url.trim();
        if !is_cacheable_cover_url(trimmed) {
            return Err("仅支持 http(s) 封面地址".to_string());
        }
        let ext = sniff_image_ext(bytes).ok_or_else(|| "响应内容不是受支持的图片格式".to_string())?;
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let name = format!("{}.{}", url_key(trimmed), ext);
        let path = self.dir.join(&name);
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        self.touch(&name);
        self.evict_if_needed();
        self.flush_index();
        Ok(path)
    }

    /// Store cover bytes embedded in a local audio file (e.g. after editing tags)
/// under a deterministic content-addressed cache filename and return a
/// protocol URL (`http://cover.localhost/cache/local-<id>-<hash>.<ext>`) plus
/// the on-disk path. Used to refresh the offline list cover/thumbnail after
/// replacing embedded artwork without bloating `furina.db` with data URLs.
    pub fn store_local_cover(
        &self,
        track_id: u64,
        bytes: &[u8],
    ) -> Result<(String, PathBuf), String> {
        let ext = sniff_image_ext(bytes).ok_or_else(|| "封面不是受支持的图片格式".to_string())?;
        let mut hasher = Md5::new();
        hasher.update(bytes);
        let digest = hex::encode(hasher.finalize());
        let hash = &digest[..16];
        let name = format!("local-{track_id}-{hash}.{ext}");
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let path = self.dir.join(&name);
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        self.touch(&name);
        self.evict_if_needed();
        self.flush_index();
        Ok((format!("{LOCAL_COVER_URL_PREFIX}{name}"), path))
    }

    /// Look up a cached cover by its request filename / key, refreshing LRU order.
    pub fn lookup_file(&self, raw_name: &str) -> Option<PathBuf> {
        let name = sanitize_filename(raw_name)?;
        let path = self.dir.join(&name);
        if path.is_file() {
            self.touch(&name);
            Some(path)
        } else {
            None
        }
    }

    pub fn lookup_url(&self, url: &str) -> Option<PathBuf> {
        let trimmed = url.trim();
        if let Some(rest) = trimmed.strip_prefix(LOCAL_COVER_URL_PREFIX) {
            let name = rest.split('?').next().unwrap_or(rest);
            return self.lookup_file(name);
        }
        let key = url_key(trimmed);
        let mut candidates = vec![Self::filename_for_url(trimmed)];
        for ext in IMAGE_EXTS {
            let name = format!("{key}.{ext}");
            if !candidates.contains(&name) {
                candidates.push(name);
            }
        }
        for name in candidates {
            let path = self.dir.join(&name);
            if path.is_file() {
                self.touch(&name);
                return Some(path);
            }
        }
        None
    }

    /// Drop least-recently-used files until total size fits the budget.
    pub fn evict_if_needed(&self) {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return;
        };
        let mut files: Vec<(String, u64)> = Vec::new();
        let mut total: u64 = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name == INDEX_FILE {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            total += size;
            files.push((name.to_string(), size));
        }
        if total <= self.max_bytes {
            return;
        }
        let mut order_snapshot: HashMap<String, u64> = self
            .index
            .lock()
            .map(|i| i.lru.order.clone())
            .unwrap_or_default();
        files.sort_by_key(|(name, _)| order_snapshot.remove(name).unwrap_or(0));
        let mut removed_any = false;
        for (name, size) in files {
            if total <= self.max_bytes {
                break;
            }
            if std::fs::remove_file(self.dir.join(&name)).is_ok() {
                total = total.saturating_sub(size);
                removed_any = true;
                if let Ok(mut st) = self.index.lock() {
                    st.lru.order.remove(&name);
                    st.dirty = true;
                }
            }
        }
        if removed_any {
            self.flush_index();
        }
    }

    /// Respond to `cover://cache/<filename>` requests by streaming a local file.
    pub fn handle_protocol(&self, request_path: &str) -> ProtocolResponse {
        let clean = request_path.split('?').next().unwrap_or(request_path);
        let last = clean.rsplit('/').find(|seg| !seg.is_empty()).unwrap_or("");
        let Some(name) = sanitize_filename(last) else {
            return ProtocolResponse {
                status: 404,
                content_type: "text/plain; charset=utf-8",
                body: b"not found".to_vec(),
            };
        };
        let path = self.dir.join(&name);
        match std::fs::read(&path) {
            Ok(bytes) if !bytes.is_empty() => {
                self.touch(&name);
                let ext = name.rsplit('.').next().unwrap_or("jpg");
                ProtocolResponse {
                    status: 200,
                    content_type: content_type_for(ext),
                    body: bytes,
                }
            }
            _ => ProtocolResponse {
                status: 404,
                content_type: "text/plain; charset=utf-8",
                body: b"not found".to_vec(),
            },
        }
    }
}

fn unique_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("furina-cover-{tag}-{}-{nanos}", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_key_is_stable_and_extension_is_guessed() {
        let a = url_key("https://p1.music.126.net/a.jpg?param=200y200");
        let b = url_key("https://p1.music.126.net/a.jpg?param=200y200");
        assert_eq!(a, b);
        assert_eq!(a.len(), 32);
        assert_eq!(guess_ext("https://x/a.png?param=1"), "png");
        assert_eq!(guess_ext("https://x/a.webp"), "webp");
        assert_eq!(guess_ext("https://x/a"), "jpg");
    }

    #[test]
    fn store_lookup_and_protocol_response() {
        let dir = unique_temp_dir("store");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        let url = "https://p1.music.126.net/cover.jpg";
        let path = cache.store_bytes(url, b"fake-jpeg-bytes").unwrap();
        assert!(path.is_file());
        assert_eq!(cache.lookup_url(url).unwrap(), path);
        let name = CoverCache::filename_for_url(url);
        let resp = cache.handle_protocol(&format!("cache/{name}"));
        assert_eq!(resp.status, 200);
        assert_eq!(resp.content_type, "image/jpeg");
        assert_eq!(resp.body, b"fake-jpeg-bytes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn protocol_rejects_traversal_and_missing_files() {
        let dir = unique_temp_dir("reject");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        assert_eq!(cache.handle_protocol("../secret.txt").status, 404);
        assert_eq!(cache.handle_protocol("cache/does-not-exist.jpg").status, 404);
        assert!(sanitize_filename("../x").is_none());
        assert!(sanitize_filename("abc123.jpg").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evicts_least_recently_used_when_budget_exceeded() {
        let dir = unique_temp_dir("lru");
        // 12 bytes budget, each file 6 bytes => two files fit, a third forces eviction.
        let cache = CoverCache::new(&dir, 12);
        let url_a = "https://x/a.jpg";
        let url_b = "https://x/b.jpg";
        let url_c = "https://x/c.jpg";
        let path_a = cache.store_bytes(url_a, b"AAAAAA").unwrap();
        let path_b = cache.store_bytes(url_b, b"BBBBBB").unwrap();
        assert!(path_a.is_file() && path_b.is_file());
        // Touch A so B becomes the least-recently-used entry.
        assert!(cache.lookup_url(url_a).is_some());
        let path_c = cache.store_bytes(url_c, b"CCCCCC").unwrap();
        // Total would be 18 > 12 => LRU (B) is evicted, A and C survive.
        assert!(path_a.is_file(), "recently touched A must survive");
        assert!(!path_b.is_file(), "least recently used B must be evicted");
        assert!(path_c.is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_hits_do_not_rewrite_lru_index_every_time() {
        let dir = unique_temp_dir("hit-no-write");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        let url = "https://p1.music.126.net/hot.jpg";
        let _ = cache.store_bytes(url, b"fake-jpeg-bytes").unwrap();
        let index_path = dir.join(INDEX_FILE);
        // Store persists once (add).
        assert_eq!(cache.persist_writes(), 1);
        let before = std::fs::read_to_string(&index_path).unwrap();
        for _ in 0..64 {
            assert!(cache.lookup_url(url).is_some());
            assert_eq!(cache.handle_protocol(&format!("cache/{}", CoverCache::filename_for_url(url))).status, 200);
        }
        // No per-hit writes: write counter and JSON clock are unchanged.
        assert_eq!(cache.persist_writes(), 1, "cache hits must not rewrite .lru.json");
        assert_eq!(std::fs::read_to_string(&index_path).unwrap(), before);

        // The in-memory LRU order still advanced on hits, and an explicit flush persists it.
        cache.flush_index();
        assert_eq!(cache.persist_writes(), 2);
        let after = std::fs::read_to_string(&index_path).unwrap();
        assert_ne!(after, before, "flush_index persists updated LRU clock");
        // Flushing again with no changes is a no-op.
        cache.flush_index();
        assert_eq!(cache.persist_writes(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sniffs_image_containers_and_validates_urls() {
        assert_eq!(sniff_image_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(sniff_image_ext(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]), Some("png"));
        assert_eq!(sniff_image_ext(b"GIF89a...."), Some("gif"));
        assert_eq!(sniff_image_ext(b"RIFF\x10\x00\x00\x00WEBPVP8 "), Some("webp"));
        assert_eq!(sniff_image_ext(b"<html>not an image</html>"), None);
        assert_eq!(sniff_image_ext(&[]), None);

        assert!(is_cacheable_cover_url("https://p1.music.126.net/a.jpg?param=200y200"));
        assert!(is_cacheable_cover_url("http://p1.music.126.net/a"));
        assert!(!is_cacheable_cover_url(""));
        assert!(!is_cacheable_cover_url("file:///C:/cover.png"));
        assert!(!is_cacheable_cover_url("javascript:alert(1)"));
        assert!(!is_cacheable_cover_url("/relative/cover.jpg"));
        assert!(!is_cacheable_cover_url("https:///no-host"));
        assert!(!is_cacheable_cover_url("https://x/a b.jpg"));

        assert_eq!(
            resolve_remote_fetch_url("http://p1.music.126.net/a.jpg").unwrap(),
            "https://p1.music.126.net/a.jpg"
        );
        assert_eq!(
            resolve_remote_fetch_url("http://127.0.0.1:8080/a.png").unwrap(),
            "http://127.0.0.1:8080/a.png"
        );
        assert!(resolve_remote_fetch_url("ftp://x/a.jpg").is_err());
    }

    #[test]
    fn store_remote_bytes_uses_magic_ext_and_lookup_probes_all_exts() {
        let dir = unique_temp_dir("remote-store");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 9, 9, 9];
        // CDN URL without any extension → extension derives from magic bytes.
        let url = "https://p1.music.126.net/obj/no-extension?imageView=1";
        let path = cache.store_remote_bytes(url, &png).unwrap();
        assert!(path.to_string_lossy().ends_with(".png"));
        assert_eq!(cache.lookup_url(url).unwrap(), path);
        let name = path.file_name().unwrap().to_str().unwrap().to_string();
        let resp = cache.handle_protocol(&format!("cache/{name}"));
        assert_eq!(resp.status, 200);
        assert_eq!(resp.content_type, "image/png");
        assert_eq!(resp.body, png);

        // Non-image payloads are rejected and leave no cache file behind.
        let bad_url = "https://p1.music.126.net/obj/page.html";
        assert!(cache.store_remote_bytes(bad_url, b"<html></html>").is_err());
        assert!(cache.lookup_url(bad_url).is_none());
        // Non-http URLs are rejected outright.
        assert!(cache.store_remote_bytes("file:///C:/a.png", &png).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_local_cover_roundtrips_protocol_url_and_lookup() {
        let dir = unique_temp_dir("local-cover");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        let jpeg = [0xFFu8, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4];
        let (url, path) = cache.store_local_cover(4242, &jpeg).unwrap();
        assert!(url.starts_with(LOCAL_COVER_URL_PREFIX));
        assert!(url.contains("local-4242-"));
        assert!(path.is_file());
        // lookup_url resolves the protocol URL back to the stored file (SMTC cover path).
        assert_eq!(cache.lookup_url(&url).unwrap(), path);
        // Same bytes + id -> deterministic filename; different bytes -> new filename.
        let (url_again, _) = cache.store_local_cover(4242, &jpeg).unwrap();
        assert_eq!(url_again, url);
        let (url_other, _) = cache.store_local_cover(4242, &[0xFF, 0xD8, 0xFF, 0xE1, 9]).unwrap();
        assert_ne!(url_other, url);
        // The cover:// protocol handler serves the file with the sniffed MIME type.
        let name = url.strip_prefix(LOCAL_COVER_URL_PREFIX).unwrap();
        let resp = cache.handle_protocol(&format!("cache/{name}"));
        assert_eq!(resp.status, 200);
        assert_eq!(resp.content_type, "image/jpeg");
        assert_eq!(resp.body, jpeg);
        // Unsupported payloads are rejected.
        assert!(cache.store_local_cover(1, b"<html>nope</html>").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fetch_remote_cover_downloads_once_then_serves_from_cache() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5];
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body_for_server = png.clone();
        let server = std::thread::spawn(move || {
            // Serve exactly one request; a second network hit would hang/fail the test.
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body_for_server.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body_for_server);
            }
        });

        let dir = unique_temp_dir("remote-fetch");
        let cache = CoverCache::new(&dir, 1024 * 1024);
        let url = format!("http://{addr}/covers/avatar");
        let first = fetch_remote_cover(&cache, &url).await.unwrap();
        assert!(first.is_file());
        assert_eq!(std::fs::read(&first).unwrap(), png);
        server.join().unwrap();

        // Cache hit: returns the same path without contacting the (now closed) server.
        let second = fetch_remote_cover(&cache, &url).await.unwrap();
        assert_eq!(second, first);

        // Invalid URL is rejected before any network access.
        assert!(fetch_remote_cover(&cache, "data:image/png;base64,AAAA").await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}