//! Lyric parser: YRC word-by-word lyrics, classic LRC fallback, `tlyric` translation
//! merging, `romalrc` / `yromalrc` romanization merging, and instrumental detection.
//! Output is the single internal `LyricData` domain model.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricWord {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ruby: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub romaji: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricLine {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub words: Vec<LyricWord>,
    pub translation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ruby: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub romaji: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricData {
    pub lines: Vec<LyricLine>,
    /// Format of the lyric timeline: "yrc", "ttml", "lrc", or "instrumental".
    pub source: String,
    pub has_translation: bool,
    /// True when the track is identified as instrumental / pure music.
    #[serde(default)]
    pub instrumental: bool,
    /// Origin provider: "netease", "local-sidecar", "amll-ttml", "lrclib", or "none".
    #[serde(default)]
    pub provider: String,
    /// True when at least one line or word carries `ruby` or `romaji` phonetic annotations.
    #[serde(default)]
    pub has_phonetics: bool,
}

impl Default for LyricData {
    fn default() -> Self {
        Self {
            lines: Vec::new(),
            source: "lrc".to_string(),
            has_translation: false,
            instrumental: false,
            provider: "none".to_string(),
            has_phonetics: false,
        }
    }
}

impl LyricData {
    /// Construct a clean instrumental lyric descriptor with zero placeholder lyric lines.
    pub fn instrumental(provider: &str) -> Self {
        Self {
            lines: Vec::new(),
            source: "instrumental".to_string(),
            has_translation: false,
            instrumental: true,
            provider: provider.to_string(),
            has_phonetics: false,
        }
    }

    /// True when at least one lyric line carries word-level timing spans.
    pub fn has_word_timing(&self) -> bool {
        self.lines.iter().any(|l| !l.words.is_empty())
    }

    /// Recompute `has_translation` and `has_phonetics` flags from `self.lines`.
    pub fn refresh_flags(&mut self) {
        self.has_translation = self
            .lines
            .iter()
            .any(|l| l.translation.as_deref().is_some_and(|t| !t.trim().is_empty()));
        self.has_phonetics = self.lines.iter().any(|l| {
            l.ruby.as_deref().is_some_and(|s| !s.trim().is_empty())
                || l.romaji.as_deref().is_some_and(|s| !s.trim().is_empty())
                || l.words.iter().any(|w| {
                    w.ruby.as_deref().is_some_and(|s| !s.trim().is_empty())
                        || w.romaji.as_deref().is_some_and(|s| !s.trim().is_empty())
                })
        });
    }

    /// Index of the active line at `time_ms`, or `None` when empty.
    /// Uses binary search (lines are sorted by `start_ms`) so the 250ms tick
    /// stays O(log n) on long lyrics.
    pub fn active_line_index(&self, time_ms: u64) -> Option<usize> {
        if self.lines.is_empty() {
            return None;
        }
        let next = self.lines.partition_point(|line| line.start_ms <= time_ms);
        Some(next.saturating_sub(1))
    }
}

fn normalize_notice_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    ',' | '.'
                        | '!'
                        | '?'
                        | ':'
                        | ';'
                        | '"'
                        | '\''
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | '{'
                        | '}'
                        | '，'
                        | '。'
                        | '！'
                        | '？'
                        | '：'
                        | '；'
                        | '“'
                        | '”'
                        | '‘'
                        | '’'
                        | '（'
                        | '）'
                        | '【'
                        | '】'
                        | '·'
                        | '-'
                        | '—'
                        | '~'
                        | '～'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Returns true when a lyric line is a known pure-music / instrumental placeholder notice.
pub fn is_instrumental_notice_line(raw: &str) -> bool {
    let norm = normalize_notice_text(raw);
    if norm.is_empty() {
        return false;
    }
    if matches!(
        norm.as_str(),
        "纯音乐" | "純音樂" | "纯音乐请欣赏" | "純音樂請欣賞" | "puremusic" | "instrumental" | "instrumentaltrack"
    ) {
        return true;
    }
    norm.contains("此歌曲为没有填词的纯音乐")
        || norm.contains("此歌曲為沒有填詞的純音樂")
        || norm.contains("此歌曲为纯音乐")
        || norm.contains("此歌曲為純音樂")
        || norm.contains("纯音乐请欣赏")
        || norm.contains("纯音乐请您欣赏")
        || norm.contains("純音樂請欣賞")
        || norm.contains("純音樂請您欣賞")
        || norm.contains("没有填词的纯音乐")
        || norm.contains("instrumentaltrack")
}

/// Returns true when a lyric line is a metadata credit line (e.g. `作曲 : 陈致逸`).
pub fn is_credit_line(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Some((prefix, _)) = trimmed
        .split_once(':')
        .or_else(|| trimmed.split_once('：'))
    else {
        return false;
    };
    let label = normalize_notice_text(prefix);
    matches!(
        label.as_str(),
        "作词"
            | "作詞"
            | "词"
            | "詞"
            | "作曲"
            | "曲"
            | "编曲"
            | "編曲"
            | "制作人"
            | "製作人"
            | "监制"
            | "監製"
            | "混音"
            | "母带"
            | "母帶"
            | "录音"
            | "錄音"
            | "吉他"
            | "钢琴"
            | "鋼琴"
            | "弦乐"
            | "弦樂"
            | "出品"
            | "发行"
            | "發行"
            | "op"
            | "sp"
            | "lyricist"
            | "lyrics"
            | "composer"
            | "music"
            | "arranger"
            | "arrangement"
            | "producer"
            | "mixing"
            | "mastering"
            | "vocal"
    )
}

/// Returns true when a parsed lyric sheet consists solely of instrumental notices (plus optional credits).
pub fn is_lines_instrumental_only(lines: &[LyricLine]) -> bool {
    if lines.is_empty() {
        return false;
    }
    let mut saw_instrumental_notice = false;
    for line in lines {
        let t = line.text.trim();
        if t.is_empty() {
            continue;
        }
        if is_instrumental_notice_line(t) {
            saw_instrumental_notice = true;
            continue;
        }
        if is_credit_line(t) {
            continue;
        }
        return false;
    }
    saw_instrumental_notice
}

/// Returns true when a track title explicitly marks an instrumental / off-vocal / karaoke edition.
pub fn is_title_instrumental(title: &str) -> bool {
    let lower = title.to_lowercase();
    let markers = [
        "(instrumental)",
        "（instrumental）",
        "[instrumental]",
        "- instrumental",
        "(inst.)",
        "(inst)",
        "（inst.）",
        "（inst）",
        "[inst]",
        "(off vocal",
        "（off vocal",
        "[off vocal",
        "off vocal ver",
        "off-vocal",
        "(伴奏)",
        "（伴奏）",
        "[伴奏]",
        "(纯音乐)",
        "（纯音乐）",
        "[纯音乐]",
        "(純音樂)",
        "（純音樂）",
        "(karaoke",
        "（karaoke",
        "(カラオケ",
        "（カラオケ",
        "(instrumental ver",
        "（instrumental ver",
    ];
    markers.iter().any(|m| lower.contains(m))
}

fn parse_ts_millis(ts: &str) -> Option<u64> {
    let ts = ts.trim();
    let (min_part, rest) = ts.split_once(':')?;
    let minutes: u64 = min_part.trim().parse().ok()?;
    // Supports ss.xx, ss.xxx and legacy ss:xx
    let (sec_part, frac_part) = if let Some((s, f)) = rest.split_once('.') {
        (s, Some(f))
    } else if let Some((s, f)) = rest.split_once(':') {
        (s, Some(f))
    } else {
        (rest, None)
    };
    let seconds: u64 = sec_part.trim().parse().ok()?;
    let millis = match frac_part {
        Some(frac) => {
            let digits: String = frac.chars().filter(|c| c.is_ascii_digit()).collect();
            if digits.is_empty() {
                0
            } else if digits.len() == 1 {
                digits.parse::<u64>().ok()? * 100
            } else if digits.len() == 2 {
                digits.parse::<u64>().ok()? * 10
            } else {
                digits[..3].parse::<u64>().ok()?
            }
        }
        None => 0,
    };
    Some(minutes * 60_000 + seconds * 1000 + millis)
}

/// Parse YRC (`[start,duration](wordStart,wordDur,0)word ...`) into word-level lines.
pub fn parse_yrc(text: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('{') || !line.starts_with('[') {
            continue;
        }
        let Some(close) = line.find(']') else { continue };
        let header = &line[1..close];
        let Some((start_s, dur_s)) = header.split_once(',') else {
            continue;
        };
        let Ok(start_ms) = start_s.trim().parse::<u64>() else {
            continue;
        };
        let dur_ms = dur_s.trim().parse::<u64>().unwrap_or(0);
        let rest = &line[close + 1..];

        let mut words: Vec<LyricWord> = Vec::new();
        let mut pos = 0usize;
        while let Some(rel_open) = rest[pos..].find('(') {
            let open = pos + rel_open;
            let Some(rel_close) = rest[open..].find(')') else {
                break;
            };
            let close_idx = open + rel_close;
            let meta = &rest[open + 1..close_idx];
            let mut parts = meta.split(',');
            let w_start = parts.next().and_then(|s| s.trim().parse::<u64>().ok());
            let w_dur = parts.next().and_then(|s| s.trim().parse::<u64>().ok());
            let (Some(w_start), Some(w_dur)) = (w_start, w_dur) else {
                pos = close_idx + 1;
                continue;
            };
            let text_start = close_idx + 1;
            let next_open = rest[text_start..]
                .find('(')
                .map(|p| text_start + p)
                .unwrap_or(rest.len());
            let word_text = &rest[text_start..next_open];
            if !word_text.is_empty() {
                words.push(LyricWord {
                    start_ms: w_start,
                    end_ms: w_start.saturating_add(w_dur),
                    text: word_text.to_string(),
                    ruby: None,
                    romaji: None,
                });
            }
            pos = next_open;
            if pos >= rest.len() {
                break;
            }
        }

        if words.is_empty() {
            continue;
        }
        let text_out = words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<String>()
            .trim_end()
            .to_string();
        if text_out.is_empty() {
            continue;
        }
        let last_word_end = words.iter().map(|w| w.end_ms).max().unwrap_or(start_ms);
        let end_ms = if dur_ms > 0 {
            start_ms.saturating_add(dur_ms)
        } else {
            last_word_end.max(start_ms + 800)
        };
        lines.push(LyricLine {
            start_ms,
            end_ms,
            text: text_out,
            words,
            translation: None,
            ruby: None,
            romaji: None,
        });
    }
    lines.sort_by_key(|l| l.start_ms);
    lines
}

/// Parse classic LRC (`[mm:ss.xx]line`, supports multiple timestamps per line).
pub fn parse_lrc(text: &str) -> Vec<LyricLine> {
    let mut entries: Vec<(u64, usize, String)> = Vec::new();
    for (order, raw) in text.lines().enumerate() {
        let mut rest = raw.trim();
        if rest.is_empty() {
            continue;
        }
        let mut stamps: Vec<u64> = Vec::new();
        loop {
            if !rest.starts_with('[') {
                break;
            }
            let Some(close) = rest.find(']') else { break };
            let inside = &rest[1..close];
            match parse_ts_millis(inside) {
                Some(ms) => {
                    stamps.push(ms);
                    rest = &rest[close + 1..];
                }
                None => {
                    // Metadata tag like [ti:...] / [ar:...] — ignore the whole line.
                    stamps.clear();
                    break;
                }
            }
        }
        if stamps.is_empty() {
            continue;
        }
        let text = rest.trim().to_string();
        if text.is_empty() {
            continue;
        }
        for ms in stamps {
            entries.push((ms, order, text.clone()));
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));

    let mut lines: Vec<LyricLine> = Vec::with_capacity(entries.len());
    for (i, (start_ms, _, text)) in entries.iter().enumerate() {
        let next_start = entries.get(i + 1).map(|e| e.0);
        let end_ms = match next_start {
            Some(next) if next > *start_ms => next,
            _ => start_ms.saturating_add(4000),
        };
        lines.push(LyricLine {
            start_ms: *start_ms,
            end_ms,
            text: text.clone(),
            words: Vec::new(),
            translation: None,
            ruby: None,
            romaji: None,
        });
    }
    lines
}

fn translation_map(text: &str) -> Vec<(u64, String)> {
    parse_lrc(text)
        .into_iter()
        .map(|l| (l.start_ms, l.text))
        .collect()
}

/// Merge `tlyric` translations onto main lines by nearest timestamp (tolerance 350ms).
pub fn merge_translations(lines: &mut [LyricLine], tlyric: &str) -> bool {
    let map: HashMap<u64, String> = translation_map(tlyric).into_iter().collect();
    if map.is_empty() {
        return false;
    }
    let mut any = false;
    for line in lines.iter_mut() {
        if let Some(exact) = map.get(&line.start_ms) {
            line.translation = Some(exact.clone());
            any = true;
            continue;
        }
        let nearest = map
            .iter()
            .filter_map(|(ts, txt)| {
                let diff = ts.abs_diff(line.start_ms);
                (diff <= 350).then_some((diff, txt))
            })
            .min_by_key(|(diff, _)| *diff);
        if let Some((_, txt)) = nearest {
            line.translation = Some(txt.clone());
            any = true;
        }
    }
    any
}

/// Merge `romalrc` or `yromalrc` romanization onto main lines by nearest timestamp (tolerance 350ms).
/// Supports both YRC word-level romanization and classic LRC line-level romanization.
pub fn merge_romanizations(lines: &mut [LyricLine], romalrc: &str) -> bool {
    let trimmed = romalrc.trim();
    if trimmed.is_empty() || lines.is_empty() {
        return false;
    }
    let yrc_roma = parse_yrc(trimmed);
    if !yrc_roma.is_empty() {
        let mut any = false;
        for line in lines.iter_mut() {
            if line.romaji.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                continue;
            }
            let nearest = yrc_roma
                .iter()
                .filter_map(|r| {
                    let diff = r.start_ms.abs_diff(line.start_ms);
                    (diff <= 350).then_some((diff, r))
                })
                .min_by_key(|(diff, _)| *diff);
            if let Some((_, r)) = nearest {
                let r_text = r.text.trim();
                if !r_text.is_empty() && r_text != line.text.trim() {
                    line.romaji = Some(r_text.to_string());
                    any = true;
                }
                if !line.words.is_empty() && line.words.len() == r.words.len() {
                    for (w, rw) in line.words.iter_mut().zip(r.words.iter()) {
                        let wt = rw.text.trim();
                        if !wt.is_empty() && wt != w.text.trim() {
                            w.romaji = Some(wt.to_string());
                            any = true;
                        }
                    }
                }
            }
        }
        return any;
    }

    let map: HashMap<u64, String> = translation_map(trimmed).into_iter().collect();
    if map.is_empty() {
        return false;
    }
    let mut any = false;
    for line in lines.iter_mut() {
        if line.romaji.as_deref().is_some_and(|s| !s.trim().is_empty()) {
            continue;
        }
        let candidate = map.get(&line.start_ms).or_else(|| {
            map.iter()
                .filter_map(|(ts, txt)| {
                    let diff = ts.abs_diff(line.start_ms);
                    (diff <= 350).then_some((diff, txt))
                })
                .min_by_key(|(diff, _)| *diff)
                .map(|(_, txt)| txt)
        });
        if let Some(txt) = candidate {
            let clean = txt.trim();
            if !clean.is_empty() && clean != line.text.trim() {
                line.romaji = Some(clean.to_string());
                any = true;
            }
        }
    }
    any
}

/// Unified entry: prefer YRC, gracefully fall back to LRC, always attach translations.
pub fn parse_lyric(yrc: Option<&str>, lrc: &str, tlyric: Option<&str>) -> LyricData {
    parse_lyric_full(yrc, lrc, tlyric, None, false)
}

/// Extended parser that also merges NetEase `romalrc`/`yromalrc` and flags instrumental tracks.
pub fn parse_lyric_full(
    yrc: Option<&str>,
    lrc: &str,
    tlyric: Option<&str>,
    romalrc: Option<&str>,
    explicit_instrumental: bool,
) -> LyricData {
    let mut lines = yrc.map(parse_yrc).unwrap_or_default();
    let mut source = if !lines.is_empty() {
        "yrc"
    } else {
        lines = parse_lrc(lrc);
        "lrc"
    };

    if explicit_instrumental || is_lines_instrumental_only(&lines) {
        return LyricData::instrumental("netease");
    }

    if let Some(t) = tlyric {
        let _ = merge_translations(&mut lines, t);
    }
    if let Some(r) = romalrc {
        let _ = merge_romanizations(&mut lines, r);
    }

    if lines.is_empty() {
        source = "lrc";
    }

    let mut data = LyricData {
        lines,
        source: source.to_string(),
        has_translation: false,
        instrumental: false,
        provider: if source == "yrc" || !lrc.trim().is_empty() {
            "netease".to_string()
        } else {
            "none".to_string()
        },
        has_phonetics: false,
    };
    if data.lines.is_empty() {
        data.provider = "none".to_string();
    }
    data.refresh_flags();
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    const YRC_SAMPLE: &str = r#"{"t":0,"c":[{"tx":"作词: Furina"}]}
[1000,3000](1000,600,0)Si (1600,700,0)je (2300,800,0)suis (3100,900,0)un souffle
[5500,2600](5500,800,0)Ah, (6300,900,0)si (7200,900,0)je pouvais vivre
"#;

    const LRC_SAMPLE: &str = "[ti:La Vaguelette]
[ar:HOYO-MiX]
[00:01.00]Si je suis un souffle d'eau
[00:05.50]Ah, si je pouvais vivre dans l'eau
[00:10.25][00:20.50]Le monde serait-il plus beau ?
";

    const TLYRIC_SAMPLE: &str = "[00:01.05]若我化作一缕清澈水息
[00:05.50]啊，若我能自由栖于蔚蓝水中
[00:20.55]这世界是否会更温柔明朗？
";

    #[test]
    fn yrc_parses_words_and_timings() {
        let lines = parse_yrc(YRC_SAMPLE);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].start_ms, 1000);
        assert_eq!(lines[0].end_ms, 4000);
        assert_eq!(lines[0].text, "Si je suis un souffle");
        assert_eq!(lines[0].words.len(), 4);
        assert_eq!(lines[0].words[0].start_ms, 1000);
        assert_eq!(lines[0].words[0].end_ms, 1600);
        assert_eq!(lines[1].end_ms, 8100);
    }

    #[test]
    fn lrc_parses_metadata_skip_and_multi_timestamps() {
        let lines = parse_lrc(LRC_SAMPLE);
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].start_ms, 1000);
        assert_eq!(lines[0].text, "Si je suis un souffle d'eau");
        assert_eq!(lines[1].start_ms, 5500);
        assert_eq!(lines[2].start_ms, 10250);
        assert_eq!(lines[3].start_ms, 20500);
        // chained end timestamps
        assert_eq!(lines[0].end_ms, 5500);
        assert_eq!(lines[2].end_ms, 20500);
        // last line gets a synthetic 4s duration
        assert_eq!(lines[3].end_ms, 24500);
        assert!(lines[0].words.is_empty());
    }

    #[test]
    fn prefers_yrc_and_merges_translations() {
        let data = parse_lyric(Some(YRC_SAMPLE), LRC_SAMPLE, Some(TLYRIC_SAMPLE));
        assert_eq!(data.source, "yrc");
        assert!(data.has_translation);
        assert_eq!(data.lines.len(), 2);
        assert_eq!(
            data.lines[0].translation.as_deref(),
            Some("若我化作一缕清澈水息")
        );
        assert_eq!(
            data.lines[1].translation.as_deref(),
            Some("啊，若我能自由栖于蔚蓝水中")
        );
    }

    #[test]
    fn falls_back_to_lrc_when_yrc_missing_or_empty() {
        let data = parse_lyric(None, LRC_SAMPLE, Some(TLYRIC_SAMPLE));
        assert_eq!(data.source, "lrc");
        assert_eq!(data.lines.len(), 4);
        assert!(data.has_translation);
        assert_eq!(
            data.lines[3].translation.as_deref(),
            Some("这世界是否会更温柔明朗？")
        );

        let empty_yrc = parse_lyric(Some("{\"t\":0}"), LRC_SAMPLE, None);
        assert_eq!(empty_yrc.source, "lrc");
        assert!(!empty_yrc.has_translation);
    }

    #[test]
    fn active_line_index_tracks_time() {
        let data = parse_lyric(Some(YRC_SAMPLE), "", None);
        assert_eq!(data.active_line_index(0), Some(0));
        assert_eq!(data.active_line_index(1500), Some(0));
        assert_eq!(data.active_line_index(5499), Some(0));
        assert_eq!(data.active_line_index(5500), Some(1));
        let empty = LyricData::default();
        assert_eq!(empty.active_line_index(100), None);
    }

    #[test]
    fn parse_ts_variants() {
        assert_eq!(parse_ts_millis("01:02.34"), Some(62340));
        assert_eq!(parse_ts_millis("01:02.345"), Some(62345));
        assert_eq!(parse_ts_millis("00:05"), Some(5000));
        assert_eq!(parse_ts_millis("ti:title"), None);
    }

    #[test]
    fn detects_instrumental_placeholders_and_explicit_flag() {
        let placeholder_lrc = "[00:00.00]作曲 : 陈致逸\n[00:01.00]纯音乐，请欣赏\n";
        let data = parse_lyric_full(None, placeholder_lrc, None, None, false);
        assert!(data.instrumental);
        assert_eq!(data.source, "instrumental");
        assert!(data.lines.is_empty());

        let explicit = parse_lyric_full(None, "[00:01.00]随机噪音", None, None, true);
        assert!(explicit.instrumental);
        assert!(explicit.lines.is_empty());

        assert!(is_title_instrumental("星降る海 (Off Vocal Ver.)"));
        assert!(is_title_instrumental("Theme of Fontaine (Instrumental)"));
        assert!(!is_title_instrumental("La Vaguelette（轻涟）"));
    }

    #[test]
    fn merges_lrc_and_yrc_romanization() {
        let yrc = "[1000,2000](1000,800,0)星(1800,1200,0)降る\n";
        let yromalrc = "[1000,2000](1000,800,0)ho shi (1800,1200,0)fu ru\n";
        let data = parse_lyric_full(Some(yrc), "", None, Some(yromalrc), false);
        assert!(data.has_phonetics);
        assert_eq!(data.lines[0].romaji.as_deref(), Some("ho shi fu ru"));
        assert_eq!(data.lines[0].words[0].romaji.as_deref(), Some("ho shi"));
        assert_eq!(data.lines[0].words[1].romaji.as_deref(), Some("fu ru"));

        let lrc = "[00:01.00]星降る海\n";
        let romalrc = "[00:01.05]hoshi furu umi\n";
        let data2 = parse_lyric_full(None, lrc, None, Some(romalrc), false);
        assert!(data2.has_phonetics);
        assert_eq!(data2.lines[0].romaji.as_deref(), Some("hoshi furu umi"));
    }
}
#[cfg(test)]
mod active_line_binary_search_tests {
    use super::*;

    fn line(start_ms: u64, text: &str) -> LyricLine {
        LyricLine {
            start_ms,
            end_ms: start_ms + 1000,
            text: text.to_string(),
            words: Vec::new(),
            translation: None,
            ruby: None,
            romaji: None,
        }
    }

    #[test]
    fn active_line_index_matches_linear_scan_including_boundaries() {
        let data = LyricData {
            lines: vec![line(100, "a"), line(900, "b"), line(2000, "c"), line(2000, "c2"), line(5000, "d")],
            ..Default::default()
        };
        assert_eq!(LyricData::default().active_line_index(0), None);
        for t in [0u64, 99, 100, 101, 899, 900, 1500, 1999, 2000, 2001, 4999, 5000, 99999] {
            let expected = {
                let mut idx = 0usize;
                for (i, l) in data.lines.iter().enumerate() {
                    if l.start_ms <= t { idx = i } else { break }
                }
                Some(idx)
            };
            assert_eq!(data.active_line_index(t), expected, "t={t}");
        }
        assert_eq!(data.active_line_index(2000), Some(3), "last duplicate timestamp wins");
    }
}
