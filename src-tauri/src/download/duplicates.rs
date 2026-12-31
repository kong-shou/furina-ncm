//! Duplicate detection and quality ranking for the offline library.
//!
//! Groups ready (`state == "done"`) offline tracks by normalized title
//! (bracket annotations stripped, Traditional → Simplified unified) combined
//! with the primary artist or a close duration, then marks the best copy in
//! each group as 「推荐保留」 by quality tier (lossless FLAC/WAV > high bitrate >
//! standard) and file size.

use std::collections::BTreeMap;

use serde::Serialize;

/// Title + duration tolerance (ms) used when artists are unknown/different.
pub const DURATION_TOLERANCE_MS: u64 = 3_000;

pub const QUALITY_TIER_STANDARD: u8 = 1;
pub const QUALITY_TIER_HIGH: u8 = 2;
pub const QUALITY_TIER_LOSSLESS: u8 = 3;

const UNKNOWN_ARTISTS: [&str; 3] = ["未知歌手", "unknown", "unknown artist"];

/// Minimal track info needed to run duplicate detection (pure data, easy to test).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuplicateInput {
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub path: String,
    pub quality: String,
    pub bytes: u64,
    pub duration_ms: u64,
    pub origin: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DuplicateCandidate {
    pub track_id: u64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub path: String,
    pub quality: String,
    pub bytes: u64,
    pub duration_ms: u64,
    pub origin: String,
    pub is_local_scan: bool,
    pub tier: u8,
    pub score: u64,
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DuplicateGroup {
    pub key: String,
    pub title: String,
    pub reason: String,
    pub recommended_track_id: u64,
    pub tracks: Vec<DuplicateCandidate>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct DuplicateReport {
    pub scanned: usize,
    pub group_count: usize,
    /// Number of redundant entries that could be removed (sum of len - 1).
    pub duplicate_count: usize,
    pub groups: Vec<DuplicateGroup>,
}

fn strip_bracket_annotations(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut depth: i32 = 0;
    for ch in input.chars() {
        match ch {
            '(' | '（' | '[' | '【' | '{' | '「' | '『' => depth += 1,
            ')' | '）' | ']' | '】' | '}' | '」' | '』' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn keep_alnum_lower(input: &str) -> String {
    input
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// Normalize a song title for duplicate comparison:
/// Traditional → Simplified, bracket annotations removed, `feat.` tail
/// stripped, case-insensitive and punctuation/whitespace free.
pub fn normalize_title_for_dedupe(title: &str) -> String {
    let simplified = crate::api::music::simplify_traditional(title);
    let stripped = strip_bracket_annotations(&simplified);
    let lower = stripped.to_lowercase();
    let mut core = lower.as_str();
    for marker in [" feat.", " feat ", " featuring ", " ft.", " ft "] {
        if let Some(pos) = core.find(marker) {
            core = &core[..pos];
        }
    }
    let normalized = keep_alnum_lower(core);
    if !normalized.is_empty() {
        return normalized;
    }
    // Fallback when the whole title sat inside brackets: keep the original text.
    let fallback = keep_alnum_lower(&simplified);
    if fallback.is_empty() {
        keep_alnum_lower(title)
    } else {
        fallback
    }
}

/// Normalize the primary artist (first credit in multi-artist strings).
pub fn normalize_artist_for_dedupe(artist: &str) -> String {
    let simplified = crate::api::music::simplify_traditional(artist);
    let stripped = strip_bracket_annotations(&simplified);
    let primary = stripped
        .split(['/', '、', '&', ',', '，', ';', '；', '·'])
        .next()
        .unwrap_or(&stripped);
    let normalized = keep_alnum_lower(primary);
    if UNKNOWN_ARTISTS.contains(&normalized.as_str()) {
        String::new()
    } else {
        normalized
    }
}

/// Quality tier: 3 = lossless (FLAC/WAV), 2 = high bitrate, 1 = standard.
pub fn quality_tier(quality_label: &str, path: &str) -> u8 {
    let ext = path
        .rsplit(['.', '/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let q = quality_label.to_lowercase();
    if matches!(ext.as_str(), "flac" | "wav")
        || q.contains("无损")
        || q.contains("flac")
        || q.contains("wav")
        || q.contains("hi-res")
        || q.contains("hires")
        || q.contains("母带")
    {
        QUALITY_TIER_LOSSLESS
    } else if q.contains("高码率")
        || q.contains("极高")
        || matches!(ext.as_str(), "m4a" | "ogg" | "opus")
        || q.contains("320")
        || q.contains("256")
    {
        QUALITY_TIER_HIGH
    } else {
        QUALITY_TIER_STANDARD
    }
}

/// Sortable quality score: tier first, then file size as tie-breaker.
pub fn quality_score(quality_label: &str, path: &str, bytes: u64) -> u64 {
    let tier = quality_tier(quality_label, path) as u64;
    tier * 1_000_000_000_000 + bytes.min(999_999_999_999)
}

struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            self.parent[x] = self.parent[self.parent[x]];
            x = self.parent[x];
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent[rb] = ra;
        }
    }
}

fn duration_close(a: u64, b: u64) -> bool {
    a > 0 && b > 0 && a.abs_diff(b) <= DURATION_TOLERANCE_MS
}

/// Group duplicate offline tracks and mark the best copy in each group.
pub fn find_duplicate_groups(inputs: &[DuplicateInput]) -> DuplicateReport {
    let mut report = DuplicateReport {
        scanned: inputs.len(),
        ..Default::default()
    };

    // Bucket by normalized title.
    let mut buckets: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut norm_titles: Vec<String> = Vec::with_capacity(inputs.len());
    let mut norm_artists: Vec<String> = Vec::with_capacity(inputs.len());
    for (idx, input) in inputs.iter().enumerate() {
        let nt = normalize_title_for_dedupe(&input.title);
        let na = normalize_artist_for_dedupe(&input.artist);
        norm_titles.push(nt.clone());
        norm_artists.push(na);
        if nt.is_empty() {
            continue;
        }
        buckets.entry(nt).or_default().push(idx);
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for (title_key, members) in buckets {
        if members.len() < 2 {
            continue;
        }
        let mut uf = UnionFind::new(members.len());
        for (i, &a) in members.iter().enumerate() {
            for (j, &b) in members.iter().enumerate().skip(i + 1) {
                let same_artist = !norm_artists[a].is_empty()
                    && norm_artists[a] == norm_artists[b];
                let similar_duration =
                    duration_close(inputs[a].duration_ms, inputs[b].duration_ms);
                if same_artist || similar_duration {
                    uf.union(i, j);
                }
            }
        }
        let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for (i, &member) in members.iter().enumerate() {
            let root = uf.find(i);
            clusters.entry(root).or_default().push(member);
        }
        for cluster in clusters.into_values() {
            if cluster.len() < 2 {
                continue;
            }
            let display_title = inputs[cluster[0]].title.trim().to_string();
            let all_same_known_artist = {
                let first = &norm_artists[cluster[0]];
                !first.is_empty() && cluster.iter().all(|&i| &norm_artists[i] == first)
            };
            let durations: Vec<u64> = cluster.iter().map(|&i| inputs[i].duration_ms).collect();
            let all_dur_close = durations.iter().all(|&d| d > 0)
                && durations.iter().max().unwrap() - durations.iter().min().unwrap()
                    <= DURATION_TOLERANCE_MS;
            let reason = if all_same_known_artist {
                "同名同歌手"
            } else if all_dur_close {
                "同名且时长相近"
            } else {
                "同名曲目"
            };

            let mut candidates: Vec<DuplicateCandidate> = cluster
                .iter()
                .map(|&i| {
                    let input = &inputs[i];
                    let tier = quality_tier(&input.quality, &input.path);
                    DuplicateCandidate {
                        track_id: input.track_id,
                        title: input.title.clone(),
                        artist: input.artist.clone(),
                        album: input.album.clone(),
                        path: input.path.clone(),
                        quality: input.quality.clone(),
                        bytes: input.bytes,
                        duration_ms: input.duration_ms,
                        origin: input.origin.clone(),
                        is_local_scan: input.origin
                            == crate::download::local_library::ORIGIN_LOCAL_SCAN,
                        tier,
                        score: quality_score(&input.quality, &input.path, input.bytes),
                        recommended: false,
                    }
                })
                .collect();
            candidates.sort_by(|a, b| {
                b.score
                    .cmp(&a.score)
                    .then_with(|| b.bytes.cmp(&a.bytes))
                    .then_with(|| a.track_id.cmp(&b.track_id))
            });
            let recommended_track_id = candidates[0].track_id;
            candidates[0].recommended = true;
            report.duplicate_count += candidates.len() - 1;
            groups.push(DuplicateGroup {
                key: title_key.clone(),
                title: display_title,
                reason: reason.to_string(),
                recommended_track_id,
                tracks: candidates,
            });
        }
    }
    groups.sort_by(|a, b| a.key.cmp(&b.key));
    report.group_count = groups.len();
    report.groups = groups;
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(
        track_id: u64,
        title: &str,
        artist: &str,
        quality: &str,
        path: &str,
        bytes: u64,
        duration_ms: u64,
    ) -> DuplicateInput {
        DuplicateInput {
            track_id,
            title: title.into(),
            artist: artist.into(),
            album: String::new(),
            path: path.into(),
            quality: quality.into(),
            bytes,
            duration_ms,
            origin: String::new(),
        }
    }

    #[test]
    fn normalizes_titles_brackets_traditional_and_feat() {
        assert_eq!(normalize_title_for_dedupe("星夜獨舞 (Live)"), normalize_title_for_dedupe("星夜独舞"));
        assert_eq!(normalize_title_for_dedupe("Song（伴奏）[Remastered]"), "song");
        assert_eq!(normalize_title_for_dedupe("  Light【Piano Ver.】 "), "light");
        assert_eq!(normalize_title_for_dedupe("Song feat. Someone"), "song");
        assert_eq!(normalize_title_for_dedupe("Song (feat. A) [Live]"), "song");
        assert_eq!(normalize_title_for_dedupe("《星夜》"), "星夜");
        // Entire title in brackets falls back to the inner text instead of empty.
        assert_eq!(normalize_title_for_dedupe("（星夜）"), "星夜");
        assert_eq!(normalize_title_for_dedupe("!!!"), "");
    }

    #[test]
    fn normalizes_artist_to_primary_credit_and_unknown() {
        assert_eq!(normalize_artist_for_dedupe("HOYO-MiX / 芙宁娜"), "hoyomix");
        assert_eq!(normalize_artist_for_dedupe("hoyo-miX"), "hoyomix");
        assert_eq!(normalize_artist_for_dedupe("未知歌手"), "");
        assert_eq!(normalize_artist_for_dedupe("  "), "");
        assert_eq!(normalize_artist_for_dedupe("張學友"), normalize_artist_for_dedupe("张学友"));
    }

    #[test]
    fn quality_tier_and_score_rank_lossless_above_high_above_standard() {
        assert_eq!(quality_tier("无损 FLAC", "a.flac"), QUALITY_TIER_LOSSLESS);
        assert_eq!(quality_tier("无损 WAV", "a.wav"), QUALITY_TIER_LOSSLESS);
        assert_eq!(quality_tier("高码率 MP3", "a.mp3"), QUALITY_TIER_HIGH);
        assert_eq!(quality_tier("极高", "a.mp3"), QUALITY_TIER_HIGH);
        assert_eq!(quality_tier("标准", "a.mp3"), QUALITY_TIER_STANDARD);
        assert_eq!(quality_tier("anything", "a.m4a"), QUALITY_TIER_HIGH);
        let flac_small = quality_score("无损 FLAC", "a.flac", 100);
        let high_big = quality_score("高码率 MP3", "a.mp3", 999_999_999);
        let standard_big = quality_score("标准", "a.mp3", 999_999_999_999);
        assert!(flac_small > high_big);
        assert!(high_big > standard_big);
        assert!(
            quality_score("无损 FLAC", "a.flac", 500) > quality_score("无损 FLAC", "a.flac", 400)
        );
    }

    #[test]
    fn groups_same_title_and_artist_and_recommends_best_quality() {
        let mut mp3 = input(2, "星夜独舞 (Remix)", "晨露工坊", "标准", r"D:\dl\song.mp3", 5_000_000, 240_000);
        mp3.origin = crate::download::local_library::ORIGIN_LOCAL_SCAN.to_string();
        let inputs = vec![
            input(1, "星夜獨舞", "晨露工坊", "高码率 MP3", r"D:\dl\song_320.mp3", 9_000_000, 240_500),
            input(3, "星夜独舞", "晨露工坊", "无损 FLAC", r"D:\dl\song.flac", 30_000_000, 239_000),
            mp3,
            input(4, "完全不同", "晨露工坊", "无损 FLAC", r"D:\dl\other.flac", 30_000_000, 200_000),
        ];
        let report = find_duplicate_groups(&inputs);
        assert_eq!(report.scanned, 4);
        assert_eq!(report.group_count, 1);
        assert_eq!(report.duplicate_count, 2);
        let group = &report.groups[0];
        assert_eq!(group.reason, "同名同歌手");
        assert_eq!(group.recommended_track_id, 3);
        assert_eq!(group.tracks[0].track_id, 3);
        assert!(group.tracks[0].recommended);
        assert_eq!(group.tracks[0].tier, QUALITY_TIER_LOSSLESS);
        // Remaining sorted: high mp3 then standard local scan.
        assert_eq!(group.tracks[1].track_id, 1);
        assert_eq!(group.tracks[2].track_id, 2);
        assert!(group.tracks[2].is_local_scan);
        assert!(!group.tracks[1].recommended);
    }

    #[test]
    fn groups_by_close_duration_when_artists_differ_or_are_unknown() {
        let inputs = vec![
            // Different artist credits, durations within 3s -> duplicate by duration.
            input(10, "月光", "歌手甲", "高码率 MP3", r"D:\a.mp3", 8_000_000, 180_000),
            input(11, "月光 (Live)", "歌手乙", "无损 FLAC", r"D:\b.flac", 25_000_000, 182_000),
            // Same title, different artist, duration far apart -> separate.
            input(12, "月光", "歌手丙", "无损 FLAC", r"D:\c.flac", 25_000_000, 300_000),
            // Unknown artists with durations close to 甲 (180s) group with 甲/乙 cluster via duration.
            input(
                13,
                "月光",
                "未知歌手",
                "标准",
                r"D:\d.mp3",
                3_000_000,
                179_500,
            ),
        ];
        let report = find_duplicate_groups(&inputs);
        assert_eq!(report.group_count, 1);
        let group = &report.groups[0];
        assert_eq!(group.reason, "同名且时长相近");
        let ids: Vec<u64> = group.tracks.iter().map(|t| t.track_id).collect();
        assert_eq!(ids.len(), 3);
        assert!(ids.contains(&10) && ids.contains(&11) && ids.contains(&13));
        assert!(!ids.contains(&12));
        // Lossless copy is recommended.
        assert_eq!(group.recommended_track_id, 11);
    }

    #[test]
    fn unknown_artists_without_duration_are_not_grouped() {
        let inputs = vec![
            input(20, "无名", "未知歌手", "标准", r"D:\x.mp3", 3_000_000, 0),
            input(21, "无名", "未知歌手", "标准", r"D:\y.mp3", 3_000_000, 0),
            input(22, "唯一", "某歌手", "无损 FLAC", r"D:\z.flac", 20_000_000, 200_000),
        ];
        let report = find_duplicate_groups(&inputs);
        assert_eq!(report.group_count, 0);
        assert_eq!(report.duplicate_count, 0);
        assert!(report.groups.is_empty());
    }

    #[test]
    fn identical_quality_picks_larger_file_and_tie_breaks_by_track_id() {
        let inputs = vec![
            input(32, "同质", "同一人", "无损 FLAC", r"D:\small.flac", 20_000_000, 200_000),
            input(31, "同质", "同一人", "无损 FLAC", r"D:\big.flac", 28_000_000, 200_000),
            input(33, "同质", "同一人", "无损 FLAC", r"D:\big2.flac", 28_000_000, 200_000),
        ];
        let report = find_duplicate_groups(&inputs);
        assert_eq!(report.group_count, 1);
        let group = &report.groups[0];
        assert_eq!(group.recommended_track_id, 31, "equal score falls back to smaller id");
        assert_eq!(group.tracks[0].track_id, 31);
        assert_eq!(group.tracks[1].track_id, 33);
        assert_eq!(group.tracks[2].track_id, 32);
    }
}