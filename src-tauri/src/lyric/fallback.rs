//! Multi-source lyric aggregation and fallback cascade:
//! NetEase `lyric_new` (YRC/LRC + `tlyric`/`romalrc` + instrumental flags)
//! → Local sidecar next to offline audio (`.ttml` / `.lrc` + `.zh.lrc` / `.rom.lrc`)
//! → AMLL TTML DB (word-level TTML upgrade by NetEase song ID)
//! → LRCLIB (normalized title/artist/duration-scored synced LRC fallback)
//!
//! Resolved lyrics are cached inside `furina.db` (`lyric_cache`) keyed by `(track_id, sidecar_fp)`
//! so repeated plays resolve in <1ms with zero per-track files on disk.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, UNIX_EPOCH};

use reqwest::Client;
use serde::Deserialize;

use crate::api::client::ApiClient;
use crate::api::music::{self, NeteaseLyricBundle};
use crate::lyric::parser::{
    is_lines_instrumental_only, is_title_instrumental, merge_romanizations, merge_translations,
    parse_lrc, LyricData,
};
use crate::lyric::phonetics::fill_offline_kana_phonetics;
use crate::lyric::ttml::{parse_ttml_document, TtmlMetadata};
use crate::storage::db::Db;

const LYRIC_CACHE_SCHEMA_PREFIX: &str = "v2:";

const MAX_SIDECAR_BYTES: u64 = 2 * 1024 * 1024;
const AMLL_TIMEOUT: Duration = Duration::from_millis(3500);
const LRCLIB_CACHED_TIMEOUT: Duration = Duration::from_millis(2500);
const LRCLIB_SEARCH_TIMEOUT: Duration = Duration::from_millis(3800);
const USER_AGENT: &str = "FurinaNCM/0.1 (https://github.com/kong-shou/FurinaNCM)";

static FALLBACK_HTTP: OnceLock<Client> = OnceLock::new();

fn fallback_http() -> &'static Client {
    FALLBACK_HTTP.get_or_init(|| {
        Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| Client::new())
    })
}

/// Metadata required to resolve lyrics across local sidecar, NetEase, AMLL TTML, and LRCLIB.
#[derive(Debug, Clone, Default)]
pub struct LyricQuery {
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub local_audio_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct SidecarBundle {
    primary: Option<PathBuf>,
    translation: Option<PathBuf>,
    romanization: Option<PathBuf>,
}

fn is_translation_tag(tag: &str) -> bool {
    matches!(
        tag,
        "zh" | "cn"
            | "chn"
            | "chs"
            | "cht"
            | "zh-cn"
            | "zh-hans"
            | "zh-tw"
            | "zh-hant"
            | "hans"
            | "hant"
            | "tr"
            | "trans"
            | "translation"
            | "中文"
            | "翻译"
    )
}

fn is_romanization_tag(tag: &str) -> bool {
    matches!(
        tag,
        "rom"
            | "roman"
            | "romaji"
            | "romanized"
            | "romanised"
            | "romanization"
            | "romanisation"
            | "lr"
            | "py"
            | "pinyin"
            | "罗马音"
            | "罗马字"
            | "拼音"
    )
}

fn scan_sidecar_dir(dir: &Path, stem_lower: &str, out: &mut SidecarBundle) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut ttml_candidate: Option<PathBuf> = None;
    let mut lrc_candidate: Option<PathBuf> = None;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let lower = fname.to_lowercase();
        let (base_no_ext, ext) = if let Some(b) = lower.strip_suffix(".ttml") {
            (b, "ttml")
        } else if let Some(b) = lower.strip_suffix(".lrc") {
            (b, "lrc")
        } else {
            continue;
        };

        if base_no_ext == stem_lower {
            if ext == "ttml" && ttml_candidate.is_none() {
                ttml_candidate = Some(path);
            } else if ext == "lrc" && lrc_candidate.is_none() {
                lrc_candidate = Some(path);
            }
            continue;
        }

        if ext == "lrc" {
            if let Some(rest) = base_no_ext.strip_prefix(stem_lower) {
                if let Some(tag) = rest
                    .strip_prefix('.')
                    .or_else(|| rest.strip_prefix('_'))
                    .or_else(|| rest.strip_prefix('-'))
                {
                    let tag = tag.trim();
                    if is_translation_tag(tag) && out.translation.is_none() {
                        out.translation = Some(path);
                    } else if is_romanization_tag(tag) && out.romanization.is_none() {
                        out.romanization = Some(path);
                    }
                }
            }
        }
    }

    // Prefer `.ttml` over `.lrc` across directories (`dir` beats `dir/lyrics` for same ext).
    if let Some(ttml) = ttml_candidate {
        let current_is_ttml = out
            .primary
            .as_ref()
            .and_then(|p| p.extension())
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("ttml"));
        if !current_is_ttml {
            out.primary = Some(ttml);
        }
    } else if out.primary.is_none() {
        out.primary = lrc_candidate;
    }
}

fn find_sidecar_files(audio_path: &Path) -> SidecarBundle {
    let mut bundle = SidecarBundle::default();
    let Some(dir) = audio_path.parent() else {
        return bundle;
    };
    let Some(stem) = audio_path.file_stem().and_then(|s| s.to_str()) else {
        return bundle;
    };
    let stem_lower = stem.to_lowercase();
    if stem_lower.is_empty() {
        return bundle;
    }
    scan_sidecar_dir(dir, &stem_lower, &mut bundle);
    scan_sidecar_dir(&dir.join("lyrics"), &stem_lower, &mut bundle);
    bundle
}

fn path_fingerprint(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some(format!("{}:{}:{}", path.to_string_lossy(), meta.len(), mtime))
}

/// Stable fingerprint of any local sidecar files associated with `audio_path` so SQLite
/// `lyric_cache` invalidates automatically when a user adds or edits sidecar lyrics.
pub fn local_sidecar_fingerprint(audio_path: Option<&str>) -> String {
    let Some(raw) = audio_path.filter(|s| !s.trim().is_empty()) else {
        return String::new();
    };
    let bundle = find_sidecar_files(Path::new(raw));
    let mut parts = Vec::new();
    for p in [&bundle.primary, &bundle.translation, &bundle.romanization]
        .into_iter()
        .flatten()
    {
        if let Some(fp) = path_fingerprint(p) {
            parts.push(fp);
        }
    }
    parts.join("|")
}

fn read_sidecar_text(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() == 0 || meta.len() > MAX_SIDECAR_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    Some(text.trim_start_matches('\u{FEFF}').to_string())
}

/// Load and parse a local sidecar lyric file (`.ttml` preferred over `.lrc`) next to `audio_path`.
pub fn load_local_sidecar(audio_path: &str) -> Option<LyricData> {
    let bundle = find_sidecar_files(Path::new(audio_path));
    let primary_path = bundle.primary?;
    let content = read_sidecar_text(&primary_path)?;
    let is_ttml = primary_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ttml"));

    let mut data = if is_ttml {
        let (parsed, _) = parse_ttml_document(&content)?;
        parsed
    } else {
        let lines = parse_lrc(&content);
        if lines.is_empty() {
            return None;
        }
        if is_lines_instrumental_only(&lines) {
            return Some(LyricData::instrumental("local-sidecar"));
        }
        LyricData {
            lines,
            source: "lrc".to_string(),
            has_translation: false,
            instrumental: false,
            provider: "local-sidecar".to_string(),
            has_phonetics: false,
        }
    };

    data.provider = "local-sidecar".to_string();
    if !data.instrumental {
        if let Some(tr_path) = bundle.translation {
            if let Some(tr_text) = read_sidecar_text(&tr_path) {
                let _ = merge_translations(&mut data.lines, &tr_text);
            }
        }
        if let Some(roma_path) = bundle.romanization {
            if let Some(roma_text) = read_sidecar_text(&roma_path) {
                let _ = merge_romanizations(&mut data.lines, &roma_text);
            }
        }
        data.refresh_flags();
    }
    Some(data)
}

// ---------------------------------------------------------------------------
// Candidate text normalization, version flags, and scoring (for LRCLIB / AMLL)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VersionFlags {
    pub instrumental: bool,
    pub live: bool,
    pub remix: bool,
    pub short_ver: bool,
    pub cover: bool,
}

pub fn extract_version_flags(title: &str, album: &str) -> VersionFlags {
    let combined = format!("{} {}", title.to_lowercase(), album.to_lowercase());
    VersionFlags {
        instrumental: is_title_instrumental(title)
            || combined.contains("off vocal")
            || combined.contains("karaoke")
            || combined.contains("カラオケ")
            || combined.contains("纯音乐")
            || combined.contains("伴奏"),
        live: combined.contains("(live")
            || combined.contains("（live")
            || combined.contains("[live")
            || combined.contains(" live ")
            || combined.ends_with(" live")
            || combined.contains("演唱会")
            || combined.contains("现场版"),
        remix: combined.contains("remix")
            || combined.contains("dj版")
            || combined.contains("nightcore")
            || combined.contains("sped up")
            || combined.contains("slowed"),
        short_ver: combined.contains("tv size")
            || combined.contains("tv-size")
            || combined.contains("short ver")
            || combined.contains("game ver")
            || combined.contains("anime ver")
            || combined.contains("short edit"),
        cover: combined.contains("cover")
            || combined.contains("翻唱")
            || combined.contains("歌ってみた"),
    }
}

fn fold_char(ch: char) -> char {
    // Fullwidth ASCII (U+FF01..=U+FF5E) → standard ASCII
    if ('\u{FF01}'..='\u{FF5E}').contains(&ch) {
        return char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch);
    }
    if ch == '\u{3000}' {
        return ' ';
    }
    ch
}

pub fn normalize_match_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for raw_ch in raw.chars() {
        let ch = fold_char(raw_ch);
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space && !out.is_empty() {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

/// Strip trailing parenthetical qualifiers like `(feat. ...)` or `（TV Size）` for base title matching.
pub fn strip_parenthetical_suffix(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    for raw_ch in raw.chars() {
        let ch = fold_char(raw_ch);
        match ch {
            '(' | '[' | '【' | '「' => depth += 1,
            ')' | ']' | '】' | '」' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        raw.trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn token_jaccard(a: &str, b: &str) -> f64 {
    let sa: HashSet<&str> = a.split_whitespace().filter(|s| !s.is_empty()).collect();
    let sb: HashSet<&str> = b.split_whitespace().filter(|s| !s.is_empty()).collect();
    let union = sa.union(&sb).count();
    if union == 0 {
        return 0.0;
    }
    sa.intersection(&sb).count() as f64 / union as f64
}

fn char_bigram_dice(a: &str, b: &str) -> f64 {
    let ca: Vec<char> = a.chars().filter(|c| !c.is_whitespace()).collect();
    let cb: Vec<char> = b.chars().filter(|c| !c.is_whitespace()).collect();
    if ca.len() < 2 || cb.len() < 2 {
        return if ca == cb && !ca.is_empty() { 1.0 } else { 0.0 };
    }
    let ba: HashSet<(char, char)> = ca.windows(2).map(|w| (w[0], w[1])).collect();
    let bb: HashSet<(char, char)> = cb.windows(2).map(|w| (w[0], w[1])).collect();
    let denom = ba.len() + bb.len();
    if denom == 0 {
        return 0.0;
    }
    (2 * ba.intersection(&bb).count()) as f64 / denom as f64
}

fn pair_similarity(a_norm: &str, b_norm: &str) -> f64 {
    if a_norm.is_empty() || b_norm.is_empty() {
        return 0.0;
    }
    if a_norm == b_norm {
        return 1.0;
    }
    let min_chars = a_norm.chars().count().min(b_norm.chars().count());
    if min_chars >= 3 && (a_norm.contains(b_norm) || b_norm.contains(a_norm)) {
        return 0.88;
    }
    token_jaccard(a_norm, b_norm).max(char_bigram_dice(a_norm, b_norm))
}

pub fn title_similarity(query_title: &str, cand_title: &str) -> f64 {
    let full = pair_similarity(
        &normalize_match_text(query_title),
        &normalize_match_text(cand_title),
    );
    let base = pair_similarity(
        &normalize_match_text(&strip_parenthetical_suffix(query_title)),
        &normalize_match_text(&strip_parenthetical_suffix(cand_title)),
    );
    full.max(base * 0.96)
}

fn split_artists(raw: &str) -> Vec<String> {
    let mut normalized = raw.replace(['、', '＆', '／', '×', ';', '；'], "/");
    for sep in [" feat. ", " ft. ", " feat ", " ft ", " & ", ", "] {
        normalized = normalized.replace(sep, "/");
    }
    normalized
        .split('/')
        .map(normalize_match_text)
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn artist_similarity(query_artist: &str, cand_artist: &str) -> f64 {
    let full = pair_similarity(
        &normalize_match_text(query_artist),
        &normalize_match_text(cand_artist),
    );
    if full >= 0.99 {
        return 1.0;
    }
    let qa = split_artists(query_artist);
    let ca = split_artists(cand_artist);
    if qa.is_empty() || ca.is_empty() {
        return full;
    }
    let mut best_pair = 0.0f64;
    let mut matched = 0usize;
    for q in &qa {
        let mut best_for_q = 0.0f64;
        for c in &ca {
            let s = pair_similarity(q, c);
            if s > best_for_q {
                best_for_q = s;
            }
        }
        if best_for_q > best_pair {
            best_pair = best_for_q;
        }
        if best_for_q >= 0.85 {
            matched += 1;
        }
    }
    let ratio = matched as f64 / qa.len().max(ca.len()) as f64;
    full.max(ratio).max(best_pair * 0.88)
}

pub fn duration_tolerance_secs(query_secs: f64) -> f64 {
    if !query_secs.is_finite() || query_secs <= 0.0 {
        return 10.0;
    }
    (query_secs * 0.08).clamp(12.0, 20.0)
}

pub fn score_duration(query_ms: u64, cand_secs: Option<f64>) -> (f64, Option<f64>) {
    if query_ms == 0 {
        return (0.45, None);
    }
    let Some(c_secs) = cand_secs.filter(|s| s.is_finite() && *s > 0.0) else {
        return (0.45, None);
    };
    let q_secs = query_ms as f64 / 1000.0;
    let delta = (q_secs - c_secs).abs();
    let score = if delta <= 1.0 {
        1.0
    } else if delta <= 2.0 {
        0.96
    } else if delta <= 5.0 {
        0.86
    } else if delta <= 10.0 {
        0.62
    } else if delta <= duration_tolerance_secs(q_secs) {
        0.50
    } else if delta <= 22.0 {
        0.22
    } else {
        0.04
    };
    (score, Some(delta))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LrclibRecord {
    pub id: Option<u64>,
    pub track_name: Option<String>,
    pub artist_name: Option<String>,
    pub album_name: Option<String>,
    pub duration: Option<f64>,
    #[serde(default)]
    pub instrumental: bool,
    pub synced_lyrics: Option<String>,
    pub plain_lyrics: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CandidateEvaluation {
    pub score: f64,
    pub title_score: f64,
    pub artist_score: f64,
    pub duration_delta_secs: Option<f64>,
    pub has_synced: bool,
    pub accept: bool,
}

pub fn evaluate_lrclib_candidate(query: &LyricQuery, rec: &LrclibRecord) -> CandidateEvaluation {
    let cand_title = rec.track_name.as_deref().unwrap_or("");
    let cand_artist = rec.artist_name.as_deref().unwrap_or("");
    let cand_album = rec.album_name.as_deref().unwrap_or("");

    let title_score = title_similarity(&query.title, cand_title);
    let artist_score = if query.artist.trim().is_empty() || cand_artist.trim().is_empty() {
        0.5
    } else {
        artist_similarity(&query.artist, cand_artist)
    };
    let album_score = if query.album.trim().is_empty() || cand_album.trim().is_empty() {
        0.5
    } else {
        pair_similarity(
            &normalize_match_text(&query.album),
            &normalize_match_text(cand_album),
        )
    };
    let (dur_score, duration_delta_secs) = score_duration(query.duration_ms, rec.duration);

    let q_flags = extract_version_flags(&query.title, &query.album);
    let mut c_flags = extract_version_flags(cand_title, cand_album);
    if rec.instrumental {
        c_flags.instrumental = true;
    }

    let has_synced = rec
        .synced_lyrics
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());

    let hard_version_conflict = q_flags.live != c_flags.live
        || q_flags.remix != c_flags.remix
        || q_flags.short_ver != c_flags.short_ver
        || (q_flags.instrumental && !c_flags.instrumental && has_synced);

    let version_mult = if hard_version_conflict {
        0.35
    } else if q_flags.cover != c_flags.cover {
        0.72
    } else {
        1.0
    };

    let base_score =
        (0.46 * title_score + 0.25 * artist_score + 0.21 * dur_score + 0.08 * album_score)
            * version_mult;

    let tolerance = duration_tolerance_secs(query.duration_ms as f64 / 1000.0);
    let duration_ok = duration_delta_secs.map_or(true, |d| d <= tolerance);
    let artist_ok = query.artist.trim().is_empty()
        || cand_artist.trim().is_empty()
        || artist_score >= 0.35
        || (title_score >= 0.95 && duration_delta_secs.is_some_and(|d| d <= 2.5));

    let accept = if has_synced {
        !hard_version_conflict
            && duration_ok
            && artist_ok
            && title_score >= 0.62
            && base_score >= 0.72
    } else if rec.instrumental {
        !hard_version_conflict
            && duration_delta_secs.map_or(true, |d| d <= 3.5)
            && title_score >= 0.88
            && artist_score >= 0.75
            && base_score >= 0.82
    } else {
        false
    };

    CandidateEvaluation {
        score: base_score,
        title_score,
        artist_score,
        duration_delta_secs,
        has_synced,
        accept,
    }
}

pub fn pick_best_lrclib_record(query: &LyricQuery, records: &[LrclibRecord]) -> Option<LyricData> {
    let mut best_synced: Option<(f64, &LrclibRecord)> = None;
    let mut best_instrumental: Option<f64> = None;

    for rec in records {
        let eval = evaluate_lrclib_candidate(query, rec);
        if !eval.accept {
            continue;
        }
        if eval.has_synced {
            if best_synced.as_ref().map_or(true, |(s, _)| eval.score > *s) {
                best_synced = Some((eval.score, rec));
            }
        } else if rec.instrumental && best_instrumental.map_or(true, |s| eval.score > s) {
            best_instrumental = Some(eval.score);
        }
    }

    if let Some((_, rec)) = best_synced {
        if let Some(synced) = rec.synced_lyrics.as_deref() {
            let lines = parse_lrc(synced);
            if !lines.is_empty() {
                if is_lines_instrumental_only(&lines) {
                    return Some(LyricData::instrumental("lrclib"));
                }
                let mut data = LyricData {
                    lines,
                    source: "lrc".to_string(),
                    has_translation: false,
                    instrumental: false,
                    provider: "lrclib".to_string(),
                    has_phonetics: false,
                };
                data.refresh_flags();
                return Some(data);
            }
        }
    }

    if best_instrumental.is_some() {
        return Some(LyricData::instrumental("lrclib"));
    }

    None
}

// ---------------------------------------------------------------------------
// Network fetchers: AMLL TTML DB & LRCLIB
// ---------------------------------------------------------------------------

fn amll_ttml_urls(track_id: u64) -> [String; 3] {
    [
        format!("https://amlldb.bikonoo.com/ncm-lyrics/{track_id}.ttml"),
        format!("https://amll-ttml-db.stevexmh.net/ncm/{track_id}"),
        format!("https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/{track_id}.ttml"),
    ]
}

fn amll_metadata_compatible(query: &LyricQuery, meta: &TtmlMetadata) -> bool {
    if let Some(ref ncm_id) = meta.ncm_music_id {
        let trimmed = ncm_id.trim();
        if !trimmed.is_empty() && trimmed != query.track_id.to_string() {
            return false;
        }
    }
    if query.duration_ms > 0 {
        if let Some(meta_dur) = meta.duration_ms {
            if meta_dur > 0 && meta_dur.abs_diff(query.duration_ms) > 35_000 {
                return false;
            }
        }
    }
    true
}

async fn fetch_amll_ttml(query: &LyricQuery) -> Option<LyricData> {
    if query.track_id == 0 {
        return None;
    }
    let client = fallback_http().clone();
    let urls = amll_ttml_urls(query.track_id);
    let mut set = tokio::task::JoinSet::new();

    for url in urls {
        let c = client.clone();
        set.spawn(async move {
            let resp = c
                .get(&url)
                .timeout(AMLL_TIMEOUT)
                .header("Accept", "application/xml,text/xml,text/plain,*/*")
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let body = resp.text().await.ok()?;
            if body.len() > MAX_SIDECAR_BYTES as usize {
                return None;
            }
            parse_ttml_document(&body)
        });
    }

    while let Some(joined) = set.join_next().await {
        if let Ok(Some((mut data, meta))) = joined {
            if !amll_metadata_compatible(query, &meta) {
                continue;
            }
            if data.instrumental || !data.lines.is_empty() {
                data.provider = "amll-ttml".to_string();
                if !data.instrumental {
                    data.source = "ttml".to_string();
                }
                set.abort_all();
                return Some(data);
            }
        }
    }
    None
}

async fn fetch_lrclib(query: &LyricQuery) -> Option<LyricData> {
    let title = query.title.trim();
    if title.is_empty() {
        return None;
    }
    let client = fallback_http();
    let artist = query.artist.trim();
    let album = query.album.trim();

    // Fast path: exact cached lookup when full metadata signature is available.
    if !artist.is_empty() && !album.is_empty() && query.duration_ms > 0 {
        let dur_secs = ((query.duration_ms as f64) / 1000.0).round() as u64;
        if let Ok(resp) = client
            .get("https://lrclib.net/api/get-cached")
            .timeout(LRCLIB_CACHED_TIMEOUT)
            .query(&[
                ("track_name", title),
                ("artist_name", artist),
                ("album_name", album),
                ("duration", &dur_secs.to_string()),
            ])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(rec) = resp.json::<LrclibRecord>().await {
                    if let Some(hit) = pick_best_lrclib_record(query, &[rec]) {
                        return Some(hit);
                    }
                }
            }
        }
    }

    // Broad search path: `q = title + artist`
    let q_text = if artist.is_empty() {
        title.to_string()
    } else {
        format!("{title} {artist}")
    };
    let mut records: Vec<LrclibRecord> = Vec::new();
    if let Ok(resp) = client
        .get("https://lrclib.net/api/search")
        .timeout(LRCLIB_SEARCH_TIMEOUT)
        .query(&[("q", q_text.as_str())])
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(list) = resp.json::<Vec<LrclibRecord>>().await {
                records = list;
            }
        }
    }

    // Structured fallback search if free-text search returned nothing.
    if records.is_empty() && !artist.is_empty() {
        if let Ok(resp) = client
            .get("https://lrclib.net/api/search")
            .timeout(LRCLIB_SEARCH_TIMEOUT)
            .query(&[("track_name", title), ("artist_name", artist)])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(list) = resp.json::<Vec<LrclibRecord>>().await {
                    records = list;
                }
            }
        }
    }

    pick_best_lrclib_record(query, &records)
}

// ---------------------------------------------------------------------------
// Unified selection & cache orchestrator
// ---------------------------------------------------------------------------

fn inherit_netease_extras(data: &mut LyricData, netease: Option<&NeteaseLyricBundle>) {
    let Some(bundle) = netease else {
        return;
    };
    if data.instrumental || data.lines.is_empty() {
        return;
    }
    if !data.has_translation {
        if let Some(ref tr) = bundle.tlyric {
            let _ = merge_translations(&mut data.lines, tr);
        }
    }
    if !data.has_phonetics {
        if let Some(ref roma) = bundle.romalrc {
            let _ = merge_romanizations(&mut data.lines, roma);
        }
    }
    data.refresh_flags();
}

/// Pure priority selector (tested deterministically without network).
pub fn select_best_lyric(
    query: &LyricQuery,
    netease: Option<&NeteaseLyricBundle>,
    local_sidecar: Option<LyricData>,
    amll: Option<LyricData>,
    lrclib: Option<LyricData>,
) -> LyricData {
    // 1. Explicit NetEase instrumental flag wins unless user placed an explicit local sidecar.
    if let Some(sidecar) = local_sidecar.clone() {
        // Prefer local sidecar whenever NetEase has no word-level YRC or failed, or when sidecar itself is word-level TTML.
        let netease_has_yrc = netease.is_some_and(|b| b.data.source == "yrc" && b.data.has_word_timing());
        let sidecar_has_words = sidecar.has_word_timing();
        if sidecar_has_words || !netease_has_yrc {
            let mut chosen = sidecar;
            inherit_netease_extras(&mut chosen, netease);
            return chosen;
        }
    }

    if let Some(bundle) = netease {
        if bundle.explicit_instrumental || bundle.data.instrumental {
            return LyricData::instrumental("netease");
        }
        if bundle.data.source == "yrc" && !bundle.data.lines.is_empty() {
            return bundle.data.clone();
        }
    }

    // 2. AMLL TTML upgrades LRC-only or missing NetEase lyrics (especially to word-level TTML).
    if let Some(mut amll_data) = amll {
        let netease_has_lines = netease.is_some_and(|b| !b.data.lines.is_empty());
        if amll_data.has_word_timing() || !netease_has_lines {
            inherit_netease_extras(&mut amll_data, netease);
            return amll_data;
        }
    }

    // 3. Keep NetEase LRC if present.
    if let Some(bundle) = netease {
        if !bundle.data.lines.is_empty() {
            return bundle.data.clone();
        }
    }

    // 4. Local sidecar LRC fallback (if skipped earlier for any reason).
    if let Some(mut sidecar) = local_sidecar {
        inherit_netease_extras(&mut sidecar, netease);
        return sidecar;
    }

    // 5. Title explicitly marks instrumental and no vocal lyrics were found anywhere.
    if is_title_instrumental(&query.title) {
        return LyricData::instrumental("netease");
    }

    // 6. LRCLIB fallback when no other synced lyrics exist.
    if let Some(lrclib_data) = lrclib {
        return lrclib_data;
    }

    LyricData::default()
}

/// Stable cache fingerprint incorporating schema version and any local sidecar mtime/sizes.
pub fn lyric_cache_fingerprint(audio_path: Option<&str>) -> String {
    format!("{LYRIC_CACHE_SCHEMA_PREFIX}{}", local_sidecar_fingerprint(audio_path))
}

/// Resolve lyrics for a track using SQLite cache + NetEase → local sidecar → AMLL TTML → LRCLIB,
/// plus instant offline Japanese kana→romaji enrichment.
pub async fn resolve_track_lyric(api: &ApiClient, db: &Db, query: &LyricQuery) -> LyricData {
    let sidecar_fp = lyric_cache_fingerprint(query.local_audio_path.as_deref());

    // 0. SQLite single-DB cache hit (<1ms, zero network)
    if query.track_id > 0 {
        if let Ok(Some(cached)) = db.get_cached_lyric(query.track_id, &sidecar_fp) {
            return cached;
        }
    }

    // 1. Local sidecar check (instant local filesystem I/O)
    let local_sidecar = query
        .local_audio_path
        .as_deref()
        .and_then(load_local_sidecar);

    // 2. Official NetEase `lyric_new`
    let netease_res = if query.track_id > 0 {
        music::lyric_new_bundle(api, query.track_id).await
    } else {
        Err("no track_id".to_string())
    };
    let netease_ok = netease_res.is_ok();
    let netease = netease_res.ok();

    let netease_is_instrumental = netease
        .as_ref()
        .is_some_and(|b| b.explicit_instrumental || b.data.instrumental);
    let netease_has_yrc = netease
        .as_ref()
        .is_some_and(|b| b.data.source == "yrc" && b.data.has_word_timing());
    let netease_has_lines = netease
        .as_ref()
        .is_some_and(|b| !b.data.lines.is_empty());
    let sidecar_has_words = local_sidecar
        .as_ref()
        .is_some_and(LyricData::has_word_timing);
    let title_is_inst = is_title_instrumental(&query.title);

    // 3. AMLL TTML fallback: only when NOT instrumental and we still lack word-level timing.
    let amll = if !netease_is_instrumental && !netease_has_yrc && !sidecar_has_words && !title_is_inst
    {
        fetch_amll_ttml(query).await
    } else {
        None
    };

    let already_has_synced = netease_is_instrumental
        || netease_has_lines
        || local_sidecar.is_some()
        || amll.is_some();

    // 4. LRCLIB fallback: only when we still have zero synced lyrics and track isn't instrumental.
    let lrclib = if !already_has_synced && !title_is_inst {
        fetch_lrclib(query).await
    } else {
        None
    };

    let mut resolved = select_best_lyric(query, netease.as_ref(), local_sidecar, amll, lrclib);
    // 5. Instant offline Japanese kana→romaji pass (<0.1ms, zero network)
    fill_offline_kana_phonetics(&mut resolved);

    // Persist into `furina.db` (`lyric_cache`) unless this was a transient offline network failure
    // with zero local/fallback hits (so coming back online immediately retries).
    let should_cache = query.track_id > 0
        && (netease_ok || !resolved.lines.is_empty() || resolved.instrumental);
    if should_cache {
        let _ = db.save_cached_lyric(query.track_id, &sidecar_fp, &resolved);
    }

    resolved
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyric::parser::parse_lyric_full;

    #[test]
    fn lrclib_scoring_matches_accurate_synced_and_rejects_wrong_duration_or_live() {
        let query = LyricQuery {
            track_id: 1001,
            title: "星降る海".into(),
            artist: "Aqu3ra / 早見沙織".into(),
            album: "Starlight".into(),
            duration_ms: 225_000,
            local_audio_path: None,
        };
        let wrong_live = LrclibRecord {
            id: Some(1),
            track_name: Some("星降る海 (Live)".into()),
            artist_name: Some("Aqu3ra".into()),
            album_name: Some("Live Tour".into()),
            duration: Some(225.0),
            instrumental: false,
            synced_lyrics: Some("[00:01.00]Live wrong".into()),
            plain_lyrics: None,
        };
        let wrong_dur = LrclibRecord {
            id: Some(2),
            track_name: Some("星降る海".into()),
            artist_name: Some("Aqu3ra".into()),
            album_name: Some("Starlight".into()),
            duration: Some(90.0),
            instrumental: false,
            synced_lyrics: Some("[00:01.00]TV size wrong".into()),
            plain_lyrics: None,
        };
        let exact = LrclibRecord {
            id: Some(3),
            track_name: Some("星降る海".into()),
            artist_name: Some("Aqu3ra, 早見沙織".into()),
            album_name: Some("Starlight".into()),
            duration: Some(226.0),
            instrumental: false,
            synced_lyrics: Some("[00:01.00]星降る海へ\n[00:05.00]泳ぎだす".into()),
            plain_lyrics: None,
        };

        assert!(!evaluate_lrclib_candidate(&query, &wrong_live).accept);
        assert!(!evaluate_lrclib_candidate(&query, &wrong_dur).accept);
        assert!(evaluate_lrclib_candidate(&query, &exact).accept);

        let picked = pick_best_lrclib_record(&query, &[wrong_live, wrong_dur, exact])
            .expect("should pick exact lrclib match");
        assert_eq!(picked.provider, "lrclib");
        assert_eq!(picked.source, "lrc");
        assert_eq!(picked.lines.len(), 2);
        assert_eq!(picked.lines[0].text, "星降る海へ");
    }

    #[test]
    fn amll_ttml_upgrades_netease_lrc_and_inherits_netease_translation() {
        let query = LyricQuery {
            track_id: 42,
            title: "星降る海".into(),
            artist: "Aqu3ra".into(),
            album: String::new(),
            duration_ms: 200_000,
            local_audio_path: None,
        };
        let netease_lrc = NeteaseLyricBundle {
            data: parse_lyric_full(
                None,
                "[00:01.00]星降る海\n",
                Some("[00:01.00]群星坠落之海\n"),
                Some("[00:01.00]hoshi furu umi\n"),
                false,
            ),
            tlyric: Some("[00:01.00]群星坠落之海\n".into()),
            romalrc: Some("[00:01.00]hoshi furu umi\n".into()),
            explicit_instrumental: false,
        };
        let (mut amll, _) = parse_ttml_document(
            r#"<tt><body><div><p begin="00:01.000" end="00:04.000"><span begin="00:01.000" end="00:02.000">星</span><span begin="00:02.000" end="00:04.000">降る海</span></p></div></body></tt>"#,
        )
        .unwrap();
        amll.provider = "amll-ttml".into();

        let chosen = select_best_lyric(&query, Some(&netease_lrc), None, Some(amll), None);
        assert_eq!(chosen.provider, "amll-ttml");
        assert_eq!(chosen.source, "ttml");
        assert!(chosen.has_word_timing());
        assert!(chosen.has_translation);
        assert!(chosen.has_phonetics);
        assert_eq!(chosen.lines[0].translation.as_deref(), Some("群星坠落之海"));
        assert_eq!(chosen.lines[0].romaji.as_deref(), Some("hoshi furu umi"));
    }

    #[test]
    fn instrumental_netease_never_falls_back_to_online_lyrics() {
        let query = LyricQuery {
            track_id: 99,
            title: "Fontaine Main Theme".into(),
            artist: "HOYO-MiX".into(),
            album: "Fontaine".into(),
            duration_ms: 180_000,
            local_audio_path: None,
        };
        let netease_inst = NeteaseLyricBundle {
            data: LyricData::instrumental("netease"),
            tlyric: None,
            romalrc: None,
            explicit_instrumental: true,
        };
        let lrclib_bogus = parse_lyric_full(None, "[00:01.00]Wrong vocals", None, None, false);

        let chosen = select_best_lyric(&query, Some(&netease_inst), None, None, Some(lrclib_bogus));
        assert!(chosen.instrumental);
        assert_eq!(chosen.source, "instrumental");
        assert!(chosen.lines.is_empty());
    }

    #[test]
    fn local_sidecar_prefers_ttml_and_merges_secondary_zh_and_rom_lrc() {
        let dir = std::env::temp_dir().join(format!("furina-sidecar-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("La Vaguelette.flac");
        std::fs::write(&audio, b"fake").unwrap();
        std::fs::write(
            dir.join("La Vaguelette.lrc"),
            "[00:01.00]Fallback LRC\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("La Vaguelette.ttml"),
            r#"<tt><body><div><p begin="00:01.000" end="00:04.000"><span begin="00:01.000" end="00:02.000">Si </span><span begin="00:02.000" end="00:04.000">je</span></p></div></body></tt>"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("La Vaguelette.zh.lrc"),
            "[00:01.00]若我化作\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("La Vaguelette.rom.lrc"),
            "[00:01.00]si zhe\n",
        )
        .unwrap();

        let loaded = load_local_sidecar(audio.to_str().unwrap()).expect("sidecar should load");
        assert_eq!(loaded.provider, "local-sidecar");
        assert_eq!(loaded.source, "ttml");
        assert!(loaded.has_word_timing());
        assert_eq!(loaded.lines[0].text, "Si je");
        assert_eq!(loaded.lines[0].translation.as_deref(), Some("若我化作"));
        assert_eq!(loaded.lines[0].romaji.as_deref(), Some("si zhe"));
        assert!(!local_sidecar_fingerprint(audio.to_str()).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
