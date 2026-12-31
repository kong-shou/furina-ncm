//! Japanese lyric phonetic enrichment:
//! - Language detection (kana signal + kanji presence)
//! - Pure-Rust Modified Hepburn Kana → Romaji converter (Hiragana + Katakana + digraphs + sokuon)
//! - Lightweight UtaTen kanji-to-kana furigana lookup with strict title/artist/line-overlap guards
//! - Zero heavy local morphological analyzer dictionaries; results are cached in `furina.db`.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::Client;

use crate::lyric::fallback::{artist_similarity, normalize_match_text, title_similarity, LyricQuery};
use crate::lyric::parser::{LyricData, LyricLine};
use crate::lyric::ttml::decode_xml_entities;

const UTATEN_ORIGIN: &str = "https://utaten.com";
const UTATEN_TIMEOUT: Duration = Duration::from_millis(2600);
const UTATEN_MAX_HTML_BYTES: usize = 1024 * 1024;
const USER_AGENT: &str = "FurinaNCM/0.1 (Japanese lyric kana lookup)";

static PHONETIC_HTTP: OnceLock<Client> = OnceLock::new();

fn phonetic_http() -> &'static Client {
    PHONETIC_HTTP.get_or_init(|| {
        Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(4))
            .build()
            .unwrap_or_else(|_| Client::new())
    })
}

pub fn is_hiragana(ch: char) -> bool {
    ('\u{3041}'..='\u{3096}').contains(&ch) || ch == 'ゔ' || ch == 'ゝ' || ch == 'ゞ'
}

pub fn is_katakana(ch: char) -> bool {
    ('\u{30A1}'..='\u{30FA}').contains(&ch) || ch == 'ー'
}

pub fn is_kana(ch: char) -> bool {
    is_hiragana(ch) || is_katakana(ch)
}

pub fn is_kanji(ch: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&ch)
        || ('\u{3400}'..='\u{4DBF}').contains(&ch)
        || ch == '々'
}

pub fn has_kana(text: &str) -> bool {
    text.chars().any(|c| is_hiragana(c) || (is_katakana(c) && c != 'ー'))
}

pub fn has_kanji(text: &str) -> bool {
    text.chars().any(is_kanji)
}

/// Detect whether a lyric sheet is genuinely Japanese (requires multiple kana occurrences
/// so Chinese songs with an isolated `の` symbol are not misclassified).
pub fn is_japanese_lyric(lines: &[LyricLine]) -> bool {
    let mut kana_lines = 0usize;
    let mut kana_chars = 0usize;
    for line in lines {
        let count = line
            .text
            .chars()
            .filter(|&c| is_hiragana(c) || (is_katakana(c) && c != 'ー'))
            .count();
        if count > 0 {
            kana_lines += 1;
            kana_chars += count;
        }
        if kana_lines >= 2 && kana_chars >= 4 {
            return true;
        }
    }
    kana_chars >= 6
}

fn kata_to_hira(ch: char) -> char {
    let code = ch as u32;
    if (0x30A1..=0x30F6).contains(&code) {
        char::from_u32(code - 0x60).unwrap_or(ch)
    } else {
        ch
    }
}

fn digraph_romaji(a: char, b: char) -> Option<&'static str> {
    match (a, b) {
        ('き', 'ゃ') => Some("kya"),
        ('き', 'ゅ') => Some("kyu"),
        ('き', 'ょ') => Some("kyo"),
        ('ぎ', 'ゃ') => Some("gya"),
        ('ぎ', 'ゅ') => Some("gyu"),
        ('ぎ', 'ょ') => Some("gyo"),
        ('し', 'ゃ') => Some("sha"),
        ('し', 'ゅ') => Some("shu"),
        ('し', 'ぇ') => Some("she"),
        ('し', 'ょ') => Some("sho"),
        ('じ', 'ゃ') => Some("ja"),
        ('じ', 'ゅ') => Some("ju"),
        ('じ', 'ぇ') => Some("je"),
        ('じ', 'ょ') => Some("jo"),
        ('ち', 'ゃ') => Some("cha"),
        ('ち', 'ゅ') => Some("chu"),
        ('ち', 'ぇ') => Some("che"),
        ('ち', 'ょ') => Some("cho"),
        ('ぢ', 'ゃ') => Some("ja"),
        ('ぢ', 'ゅ') => Some("ju"),
        ('ぢ', 'ょ') => Some("jo"),
        ('に', 'ゃ') => Some("nya"),
        ('に', 'ゅ') => Some("nyu"),
        ('に', 'ょ') => Some("nyo"),
        ('ひ', 'ゃ') => Some("hya"),
        ('ひ', 'ゅ') => Some("hyu"),
        ('ひ', 'ょ') => Some("hyo"),
        ('び', 'ゃ') => Some("bya"),
        ('び', 'ゅ') => Some("byu"),
        ('び', 'ょ') => Some("byo"),
        ('ぴ', 'ゃ') => Some("pya"),
        ('ぴ', 'ゅ') => Some("pyu"),
        ('ぴ', 'ょ') => Some("pyo"),
        ('み', 'ゃ') => Some("mya"),
        ('み', 'ゅ') => Some("myu"),
        ('み', 'ょ') => Some("myo"),
        ('り', 'ゃ') => Some("rya"),
        ('り', 'ゅ') => Some("ryu"),
        ('り', 'ょ') => Some("ryo"),
        // Extended katakana loanword combinations
        ('ふ', 'ぁ') => Some("fa"),
        ('ふ', 'ぃ') => Some("fi"),
        ('ふ', 'ぇ') => Some("fe"),
        ('ふ', 'ぉ') => Some("fo"),
        ('ふ', 'ゅ') => Some("fyu"),
        ('て', 'ぃ') => Some("ti"),
        ('て', 'ゅ') => Some("tyu"),
        ('で', 'ぃ') => Some("di"),
        ('で', 'ゅ') => Some("dyu"),
        ('と', 'ぅ') => Some("tu"),
        ('ど', 'ぅ') => Some("du"),
        ('う', 'ぃ') => Some("wi"),
        ('う', 'ぇ') => Some("we"),
        ('う', 'ぉ') => Some("wo"),
        ('ゔ', 'ぁ') => Some("va"),
        ('ゔ', 'ぃ') => Some("vi"),
        ('ゔ', 'ぇ') => Some("ve"),
        ('ゔ', 'ぉ') => Some("vo"),
        ('ゔ', 'ゅ') => Some("vyu"),
        ('つ', 'ぁ') => Some("tsa"),
        ('つ', 'ぃ') => Some("tsi"),
        ('つ', 'ぇ') => Some("tse"),
        ('つ', 'ぉ') => Some("tso"),
        ('い', 'ぇ') => Some("ye"),
        _ => None,
    }
}

fn single_kana_romaji(ch: char) -> Option<&'static str> {
    match ch {
        'あ' => Some("a"),
        'い' => Some("i"),
        'う' => Some("u"),
        'え' => Some("e"),
        'お' => Some("o"),
        'ぁ' => Some("a"),
        'ぃ' => Some("i"),
        'ぅ' => Some("u"),
        'ぇ' => Some("e"),
        'ぉ' => Some("o"),
        'か' => Some("ka"),
        'き' => Some("ki"),
        'く' => Some("ku"),
        'け' => Some("ke"),
        'こ' => Some("ko"),
        'が' => Some("ga"),
        'ぎ' => Some("gi"),
        'ぐ' => Some("gu"),
        'げ' => Some("ge"),
        'ご' => Some("go"),
        'さ' => Some("sa"),
        'し' => Some("shi"),
        'す' => Some("su"),
        'せ' => Some("se"),
        'そ' => Some("so"),
        'ざ' => Some("za"),
        'じ' => Some("ji"),
        'ず' => Some("zu"),
        'ぜ' => Some("ze"),
        'ぞ' => Some("zo"),
        'た' => Some("ta"),
        'ち' => Some("chi"),
        'つ' => Some("tsu"),
        'て' => Some("te"),
        'と' => Some("to"),
        'だ' => Some("da"),
        'ぢ' => Some("ji"),
        'づ' => Some("zu"),
        'で' => Some("de"),
        'ど' => Some("do"),
        'な' => Some("na"),
        'に' => Some("ni"),
        'ぬ' => Some("nu"),
        'ね' => Some("ne"),
        'の' => Some("no"),
        'は' => Some("ha"),
        'ひ' => Some("hi"),
        'ふ' => Some("fu"),
        'へ' => Some("he"),
        'ほ' => Some("ho"),
        'ば' => Some("ba"),
        'び' => Some("bi"),
        'ぶ' => Some("bu"),
        'べ' => Some("be"),
        'ぼ' => Some("bo"),
        'ぱ' => Some("pa"),
        'ぴ' => Some("pi"),
        'ぷ' => Some("pu"),
        'ぺ' => Some("pe"),
        'ぽ' => Some("po"),
        'ま' => Some("ma"),
        'み' => Some("mi"),
        'む' => Some("mu"),
        'め' => Some("me"),
        'も' => Some("mo"),
        'や' => Some("ya"),
        'ゆ' => Some("yu"),
        'よ' => Some("yo"),
        'ゃ' => Some("ya"),
        'ゅ' => Some("yu"),
        'ょ' => Some("yo"),
        'ら' => Some("ra"),
        'り' => Some("ri"),
        'る' => Some("ru"),
        'れ' => Some("re"),
        'ろ' => Some("ro"),
        'わ' => Some("wa"),
        'ゐ' => Some("wi"),
        'ゑ' => Some("we"),
        'を' => Some("wo"),
        'ん' => Some("n"),
        'ゔ' => Some("vu"),
        'ゎ' => Some("wa"),
        'ヵ' | 'ゕ' => Some("ka"),
        'ヶ' | 'ゖ' => Some("ke"),
        _ => None,
    }
}

fn next_syllable_romaji(chars: &[char], idx: usize) -> Option<(&'static str, usize)> {
    let ch = *chars.get(idx)?;
    let h = kata_to_hira(ch);
    if let Some(&next) = chars.get(idx + 1) {
        if let Some(di) = digraph_romaji(h, kata_to_hira(next)) {
            return Some((di, 2));
        }
    }
    single_kana_romaji(h).map(|r| (r, 1))
}

fn last_vowel(s: &str) -> Option<char> {
    s.chars()
        .rev()
        .find(|c| matches!(c.to_ascii_lowercase(), 'a' | 'i' | 'u' | 'e' | 'o'))
}

/// Convert Hiragana/Katakana text to Modified Hepburn Romaji while keeping spaces & Latin words.
pub fn kana_to_romaji(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len() * 2);
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        let h = kata_to_hira(ch);

        // Chōonpu long vowel mark `ー`
        if ch == 'ー' {
            if let Some(v) = last_vowel(&out) {
                out.push(v);
            }
            i += 1;
            continue;
        }

        // Sokuon small `っ` / `ッ` geminates the following consonant (`t` before `ch`)
        if h == 'っ' {
            if let Some((next_roma, _)) = next_syllable_romaji(&chars, i + 1) {
                if next_roma.starts_with("ch") {
                    out.push('t');
                } else if let Some(first) = next_roma.chars().next() {
                    if first.is_ascii_alphabetic()
                        && !matches!(first, 'a' | 'i' | 'u' | 'e' | 'o')
                    {
                        out.push(first);
                    }
                }
            }
            i += 1;
            continue;
        }

        // Syllabic `ん` / `ン` inserts apostrophe before vowel or `y` to stay unambiguous
        if h == 'ん' {
            out.push('n');
            if let Some((next_roma, _)) = next_syllable_romaji(&chars, i + 1) {
                if let Some(first) = next_roma.chars().next() {
                    if matches!(first, 'a' | 'i' | 'u' | 'e' | 'o' | 'y') {
                        out.push('\'');
                    }
                }
            }
            i += 1;
            continue;
        }

        if let Some((roma, consumed)) = next_syllable_romaji(&chars, i) {
            out.push_str(roma);
            i += consumed;
            continue;
        }

        // Normalize Japanese punctuation / fullwidth space gently
        match ch {
            '\u{3000}' | '、' | '・' => {
                if !out.ends_with(' ') && !out.is_empty() {
                    out.push(' ');
                }
            }
            '。' => {}
            _ => out.push(ch),
        }
        i += 1;
    }

    // Collapse repeated spaces
    let mut cleaned = String::with_capacity(out.len());
    let mut prev_space = false;
    for ch in out.chars() {
        if ch.is_whitespace() {
            if !prev_space && !cleaned.is_empty() {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    cleaned.trim().to_string()
}

// ---------------------------------------------------------------------------
// UtaTen HTML ruby extractor (zero external HTML/regex crates)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UtatenSearchResult {
    pub title: String,
    pub artist: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UtatenKanaLine {
    pub text: String,
    pub kana: String,
    pub kana_spaced: String,
}

fn find_ascii_ci(haystack: &str, needle_lower: &str, start: usize) -> Option<usize> {
    let lower = haystack[start..].to_ascii_lowercase();
    lower.find(needle_lower).map(|pos| start + pos)
}

fn strip_html_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let Some(end) = raw[i + 1..].find('>') {
                i += end + 2;
                continue;
            } else {
                break;
            }
        }
        let ch = raw[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    let decoded = decode_xml_entities(&out).replace('\u{00A0}', " ");
    let mut collapsed = String::with_capacity(decoded.len());
    let mut prev_space = false;
    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !prev_space && !collapsed.is_empty() {
                collapsed.push(' ');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            prev_space = false;
        }
    }
    collapsed.trim().to_string()
}

fn extract_attr_value(tag_head: &str, attr_name: &str) -> Option<String> {
    let lower = tag_head.to_ascii_lowercase();
    let needle = format!("{attr_name}=");
    let pos = lower.find(&needle)?;
    let rest = &tag_head[pos + needle.len()..];
    let rest = rest.trim_start();
    let quote = rest.as_bytes().first().copied()?;
    if quote == b'"' || quote == b'\'' {
        let inner = &rest[1..];
        let end = inner.find(quote as char)?;
        return Some(decode_xml_entities(&inner[..end]));
    }
    let end = rest
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .unwrap_or(rest.len());
    Some(decode_xml_entities(&rest[..end]))
}

fn class_contains(tag_head: &str, target_class: &str) -> bool {
    extract_attr_value(tag_head, "class")
        .map(|cls| cls.split_whitespace().any(|tok| tok.eq_ignore_ascii_case(target_class)))
        .unwrap_or(false)
}

/// Extract inner HTML of the first element whose `class` attribute contains `target_class`,
/// balancing nested tags of the same tag name.
fn extract_class_block<'a>(html: &'a str, target_class: &str) -> Option<&'a str> {
    let bytes = html.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(rel_lt) = html[i..].find('<') else {
            break;
        };
        let lt = i + rel_lt;
        let Some(rel_gt) = html[lt + 1..].find('>') else {
            break;
        };
        let gt = lt + 1 + rel_gt;
        let head = &html[lt + 1..gt];
        i = gt + 1;

        if head.starts_with('/') || head.starts_with('!') || head.starts_with('?') {
            continue;
        }
        if head.ends_with('/') {
            continue;
        }
        if !class_contains(head, target_class) {
            continue;
        }
        let tag_name = head
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if tag_name.is_empty() {
            continue;
        }

        let content_start = gt + 1;
        let mut depth = 1usize;
        let mut scan = content_start;
        while scan < bytes.len() {
            let Some(r_lt) = html[scan..].find('<') else {
                break;
            };
            let t_lt = scan + r_lt;
            let Some(r_gt) = html[t_lt + 1..].find('>') else {
                break;
            };
            let t_gt = t_lt + 1 + r_gt;
            let inner_head = html[t_lt + 1..t_gt].trim();
            if let Some(close_name) = inner_head.strip_prefix('/') {
                let cname = close_name
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if cname == tag_name {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&html[content_start..t_lt]);
                    }
                }
            } else if !inner_head.starts_with('!')
                && !inner_head.starts_with('?')
                && !inner_head.ends_with('/')
            {
                let oname = inner_head
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if oname == tag_name {
                    depth += 1;
                }
            }
            scan = t_gt + 1;
        }
        return None;
    }
    None
}

pub fn extract_utaten_search_results(html: &str) -> Vec<UtatenSearchResult> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0usize;

    while let Some(tr_start) = find_ascii_ci(html, "<tr", pos) {
        let Some(tr_end_rel) = find_ascii_ci(html, "</tr>", tr_start) else {
            break;
        };
        let row = &html[tr_start..tr_end_rel + 5];
        pos = tr_end_rel + 5;

        if !row.contains("searchResult__title") {
            continue;
        }
        let Some(title_block) = extract_class_block(row, "searchResult__title") else {
            continue;
        };
        let title = strip_html_tags(title_block);
        let artist = extract_class_block(row, "searchResult__artist")
            .map(strip_html_tags)
            .unwrap_or_default();

        // Find `/lyric/...` href inside row
        let href = find_ascii_ci(row, "href=", 0).and_then(|hpos| {
            let sub = &row[hpos..];
            let end = sub.find('>').unwrap_or(sub.len());
            extract_attr_value(&sub[..end], "href")
        });
        let Some(href) = href.filter(|h| h.starts_with("/lyric/")) else {
            continue;
        };
        if title.is_empty() || !seen.insert(href.clone()) {
            continue;
        }
        results.push(UtatenSearchResult {
            title,
            artist,
            url: format!("{UTATEN_ORIGIN}{href}"),
        });
    }
    results
}

/// Extract aligned `(base_text, kana_text, spaced_kana_text)` lines from a UtaTen lyric HTML page.
pub fn extract_utaten_kana_lines(html: &str) -> Vec<UtatenKanaLine> {
    let body = extract_class_block(html, "lyricBody").unwrap_or(html);
    let Some(hiragana_html) = extract_class_block(body, "hiragana") else {
        return Vec::new();
    };

    // Walk `<div class="hiragana">` HTML, replacing `<span class="ruby"><span class="rb">...</span><span class="rt">...</span></span>`
    // into parallel base, compact-kana, and spaced-kana streams, splitting on `<br>`.
    let mut base_stream = String::with_capacity(hiragana_html.len());
    let mut kana_stream = String::with_capacity(hiragana_html.len());
    let mut spaced_stream = String::with_capacity(hiragana_html.len());

    let bytes = hiragana_html.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let Some(rel_gt) = hiragana_html[i + 1..].find('>') else {
                break;
            };
            let gt = i + 1 + rel_gt;
            let head = hiragana_html[i + 1..gt].trim();
            let tag_lower = head
                .trim_start_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_end_matches('/')
                .to_ascii_lowercase();

            if tag_lower == "br" {
                base_stream.push('\n');
                kana_stream.push('\n');
                spaced_stream.push('\n');
                i = gt + 1;
                continue;
            }

            if tag_lower == "span" && !head.starts_with('/') && class_contains(head, "ruby") {
                // Capture balanced outer `<span class="ruby">...</span>`
                let mut depth = 1usize;
                let mut scan = gt + 1;
                let mut close_lt = None;
                let mut after_close = gt + 1;
                while scan < bytes.len() {
                    let Some(r_lt) = hiragana_html[scan..].find('<') else {
                        break;
                    };
                    let t_lt = scan + r_lt;
                    let Some(r_gt) = hiragana_html[t_lt + 1..].find('>') else {
                        break;
                    };
                    let t_gt = t_lt + 1 + r_gt;
                    let h2 = hiragana_html[t_lt + 1..t_gt].trim();
                    if h2.to_ascii_lowercase().starts_with("/span") {
                        depth -= 1;
                        if depth == 0 {
                            close_lt = Some(t_lt);
                            after_close = t_gt + 1;
                            break;
                        }
                    } else if h2.to_ascii_lowercase().starts_with("span") && !h2.ends_with('/') {
                        depth += 1;
                    }
                    scan = t_gt + 1;
                }
                if let Some(end_lt) = close_lt {
                    let inner = &hiragana_html[gt + 1..end_lt];
                    let rb = extract_class_block(inner, "rb")
                        .map(strip_html_tags)
                        .unwrap_or_default();
                    let rt = extract_class_block(inner, "rt")
                        .map(strip_html_tags)
                        .unwrap_or_default();
                    let k = if rt.is_empty() { &rb } else { &rt };
                    base_stream.push_str(&rb);
                    kana_stream.push_str(k);
                    if !spaced_stream.is_empty()
                        && !spaced_stream.ends_with('\n')
                        && !spaced_stream.ends_with(' ')
                    {
                        spaced_stream.push(' ');
                    }
                    spaced_stream.push_str(k);
                    i = after_close;
                    continue;
                }
            }

            // Skip any other HTML tags
            i = gt + 1;
            continue;
        }

        let start = i;
        while i < bytes.len() && bytes[i] != b'<' {
            i += 1;
        }
        let chunk = decode_xml_entities(&hiragana_html[start..i]).replace(['\r', '\n', '\t'], " ");
        base_stream.push_str(&chunk);
        kana_stream.push_str(&chunk);
        spaced_stream.push_str(&chunk);
    }

    let mut out = Vec::new();
    for ((b, k), sk) in base_stream
        .lines()
        .zip(kana_stream.lines())
        .zip(spaced_stream.lines())
    {
        let text = collapse_inline(b);
        let kana = collapse_inline(k);
        let kana_spaced = collapse_inline(sk);
        if !text.is_empty() && !kana.is_empty() {
            out.push(UtatenKanaLine {
                text,
                kana,
                kana_spaced,
            });
        }
    }
    out
}

fn collapse_inline(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch == '\u{00A0}' {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn compact_japanese_key(raw: &str) -> String {
    normalize_match_text(raw).replace(' ', "")
}

/// Apply aligned UtaTen kana lines onto `LyricLine`s only when enough kanji lines genuinely match,
/// filling both `line.ruby` (kana) and missing `line.romaji` (via Hepburn `kana_to_romaji`).
pub fn apply_utaten_kana_lines(lines: &mut [LyricLine], utaten_lines: &[UtatenKanaLine]) -> usize {
    if lines.is_empty() || utaten_lines.is_empty() {
        return 0;
    }

    let indexed: Vec<(String, &UtatenKanaLine)> = utaten_lines
        .iter()
        .map(|u| (compact_japanese_key(&u.text), u))
        .filter(|(k, _)| !k.is_empty())
        .collect();
    if indexed.is_empty() {
        return 0;
    }

    let mut matches: Vec<Option<&UtatenKanaLine>> = vec![None; lines.len()];
    let mut kanji_total = 0usize;
    let mut kanji_matched = 0usize;

    for (idx, line) in lines.iter().enumerate() {
        let key = compact_japanese_key(&line.text);
        if key.is_empty() {
            continue;
        }
        let line_has_kanji = has_kanji(&line.text);
        if line_has_kanji {
            kanji_total += 1;
        }

        // Exact normalized match first, then high-similarity match
        let found = indexed
            .iter()
            .find(|(uk, _)| uk == &key)
            .map(|(_, u)| *u)
            .or_else(|| {
                indexed
                    .iter()
                    .filter_map(|(uk, u)| {
                        let sim = title_similarity(&key, uk);
                        (sim >= 0.88).then_some((sim, *u))
                    })
                    .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
                    .map(|(_, u)| u)
            });

        if let Some(u) = found {
            matches[idx] = Some(u);
            if line_has_kanji {
                kanji_matched += 1;
            }
        }
    }

    // Safety guard: reject wrong UtaTen song pages if fewer than 35% of kanji lines matched.
    if kanji_total > 0 && (kanji_matched as f64 / kanji_total as f64) < 0.35 {
        return 0;
    }

    let mut applied = 0usize;
    for (line, matched) in lines.iter_mut().zip(matches) {
        let Some(u) = matched else {
            continue;
        };
        if line.ruby.is_none() && u.kana != line.text.trim() {
            line.ruby = Some(u.kana.clone());
            applied += 1;
        }
        if line.romaji.is_none() {
            let roma_src = if !u.kana_spaced.is_empty() {
                &u.kana_spaced
            } else {
                &u.kana
            };
            let roma = kana_to_romaji(roma_src);
            if !roma.is_empty() && roma != line.text.trim() {
                line.romaji = Some(roma);
                applied += 1;
            }
        }
    }
    applied
}

async fn fetch_utaten_kana_lines(query: &LyricQuery) -> Option<Vec<UtatenKanaLine>> {
    let title = query.title.trim();
    if title.is_empty() {
        return None;
    }
    let client = phonetic_http();
    let artist = query.artist.trim();

    let mut candidates = Vec::new();
    let searches: Vec<(&str, &str)> = if !artist.is_empty() {
        vec![(title, artist), (title, "")]
    } else {
        vec![(title, "")]
    };

    for (q_title, q_artist) in searches {
        let resp = client
            .get(format!("{UTATEN_ORIGIN}/lyric/search"))
            .timeout(UTATEN_TIMEOUT)
            .header("Accept", "text/html,application/xhtml+xml")
            .header("Referer", UTATEN_ORIGIN)
            .query(&[
                ("sort", "popular_sort_asc"),
                ("title", q_title),
                ("artist_name", q_artist),
                ("show_artists", "1"),
            ])
            .send()
            .await;
        if let Ok(resp) = resp {
            if resp.status().is_success() {
                if let Ok(html) = resp.text().await {
                    if html.len() <= UTATEN_MAX_HTML_BYTES {
                        candidates = extract_utaten_search_results(&html);
                        if !candidates.is_empty() {
                            break;
                        }
                    }
                }
            }
        }
    }

    if candidates.is_empty() {
        return None;
    }

    // Score & pick top candidate(s)
    let mut scored: Vec<(f64, UtatenSearchResult)> = candidates
        .into_iter()
        .filter_map(|cand| {
            let ts = title_similarity(title, &cand.title);
            let as_score = if artist.is_empty() || cand.artist.is_empty() {
                0.55
            } else {
                artist_similarity(artist, &cand.artist)
            };
            let ok = ts >= 0.72 && (artist.is_empty() || as_score >= 0.42 || ts >= 0.96);
            ok.then_some((0.68 * ts + 0.32 * as_score, cand))
        })
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    for (_, best) in scored.into_iter().take(2) {
        let resp = client
            .get(&best.url)
            .timeout(UTATEN_TIMEOUT)
            .header("Accept", "text/html,application/xhtml+xml")
            .header("Referer", UTATEN_ORIGIN)
            .send()
            .await;
        if let Ok(resp) = resp {
            if resp.status().is_success() {
                if let Ok(html) = resp.text().await {
                    if html.len() <= UTATEN_MAX_HTML_BYTES {
                        let parsed = extract_utaten_kana_lines(&html);
                        if !parsed.is_empty() {
                            return Some(parsed);
                        }
                    }
                }
            }
        }
    }

    None
}

/// Offline phonetic pass: fills pure-kana lines' missing `romaji` via Modified Hepburn
/// and normalizes `has_phonetics`. Runs in <1ms with zero network I/O.
pub fn fill_offline_kana_phonetics(data: &mut LyricData) {
    if data.instrumental || data.lines.is_empty() || !is_japanese_lyric(&data.lines) {
        return;
    }
    for line in &mut data.lines {
        // Fill romaji from existing kana ruby if present
        if line.romaji.is_none() {
            if let Some(ref ruby) = line.ruby {
                if has_kana(ruby) && !has_kanji(ruby) {
                    let roma = kana_to_romaji(ruby);
                    if !roma.is_empty() && roma != line.text.trim() {
                        line.romaji = Some(roma);
                    }
                }
            }
        }
        // Pure-kana lines (no kanji) can be romanized deterministically offline
        if line.romaji.is_none() && has_kana(&line.text) && !has_kanji(&line.text) {
            let roma = kana_to_romaji(&line.text);
            if !roma.is_empty() && roma != line.text.trim() {
                line.romaji = Some(roma);
            }
        }
        // Word-level pure-kana romaji enrichment (helps LumenBar & word-aligned inspection)
        for word in &mut line.words {
            if word.romaji.is_none() && has_kana(&word.text) && !has_kanji(&word.text) {
                let roma = kana_to_romaji(&word.text);
                if !roma.is_empty() && roma != word.text.trim() {
                    word.romaji = Some(roma);
                }
            }
        }
    }
    data.refresh_flags();
}

/// Returns true when a lyric sheet is Japanese and still has kanji lines without `ruby`.
pub fn needs_remote_kana_ruby(data: &LyricData) -> bool {
    !data.instrumental
        && !data.lines.is_empty()
        && is_japanese_lyric(&data.lines)
        && data
            .lines
            .iter()
            .any(|l| l.ruby.is_none() && has_kanji(&l.text))
}

/// Enrich a Japanese lyric sheet with Kanji→Kana `ruby` (via UtaTen when needed) and
/// Hepburn `romaji` (preserving any existing NetEase `romalrc` or TTML `x-roman`).
/// Returns `true` if any line was enriched.
pub async fn enrich_japanese_phonetics_remote(query: &LyricQuery, data: &mut LyricData) -> bool {
    if !needs_remote_kana_ruby(data) {
        return false;
    }

    let mut changed = false;
    if let Some(utaten_lines) = fetch_utaten_kana_lines(query).await {
        if apply_utaten_kana_lines(&mut data.lines, &utaten_lines) > 0 {
            changed = true;
        }
    }

    if changed {
        fill_offline_kana_phonetics(data);
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyric::parser::parse_lrc;

    #[test]
    fn hepburn_kana_to_romaji_handles_digraphs_sokuon_long_vowels_and_n() {
        assert_eq!(kana_to_romaji("ほしふるうみ"), "hoshifuruumi");
        assert_eq!(kana_to_romaji("ほし ふる うみ"), "hoshi furu umi");
        assert_eq!(kana_to_romaji("しゃしん"), "shashin");
        assert_eq!(kana_to_romaji("しんや"), "shin'ya");
        assert_eq!(kana_to_romaji("きっと"), "kitto");
        assert_eq!(kana_to_romaji("まっちゃ"), "matcha");
        assert_eq!(kana_to_romaji("スターライト"), "sutaaraito");
        assert_eq!(kana_to_romaji("パーティー"), "paatii");
        assert_eq!(kana_to_romaji("ファンタジー"), "fantajii");
    }

    #[test]
    fn detects_japanese_lyrics_and_ignores_chinese_or_english() {
        let jp = parse_lrc("[00:01.00]星降る海へ\n[00:05.00]波に乗って泳ぐ\n");
        assert!(is_japanese_lyric(&jp));

        let zh = parse_lrc("[00:01.00]若我化作一缕清澈水息\n[00:05.00]让涟漪带走喧嚣\n");
        assert!(!is_japanese_lyric(&zh));

        let fr = parse_lrc("[00:01.00]Si je suis un souffle d'eau\n[00:05.00]Ah, si je pouvais vivre\n");
        assert!(!is_japanese_lyric(&fr));
    }

    #[test]
    fn extracts_utaten_search_and_ruby_lines_and_aligns_safely() {
        let search_html = r#"
        <table>
          <tr>
            <td class="searchResult__title"><a href="/lyric/jb23091234/">星降る海</a></td>
            <td class="searchResult__artist"><p>Aqu3ra</p></td>
          </tr>
        </table>"#;
        let hits = extract_utaten_search_results(search_html);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "星降る海");
        assert_eq!(hits[0].artist, "Aqu3ra");
        assert_eq!(hits[0].url, "https://utaten.com/lyric/jb23091234/");

        let page_html = r#"
        <div class="lyricBody">
          <div class="hiragana">
            <span class="ruby"><span class="rb">星</span><span class="rt">ほし</span></span><span class="ruby"><span class="rb">降</span><span class="rt">ふ</span></span>る<span class="ruby"><span class="rb">海</span><span class="rt">うみ</span></span>へ<br/>
            <span class="ruby"><span class="rb">波</span><span class="rt">なみ</span></span>に<span class="ruby"><span class="rb">乗</span><span class="rt">の</span></span>って<br/>
          </div>
        </div>"#;
        let utaten_lines = extract_utaten_kana_lines(page_html);
        assert_eq!(utaten_lines.len(), 2);
        assert_eq!(utaten_lines[0].text, "星降る海へ");
        assert_eq!(utaten_lines[0].kana, "ほしふるうみへ");

        let mut lyric = LyricData {
            lines: parse_lrc("[00:01.00]星降る海へ\n[00:05.00]波に乗って\n[00:09.00]きらきら\n"),
            source: "lrc".into(),
            has_translation: false,
            instrumental: false,
            provider: "netease".into(),
            has_phonetics: false,
        };
        let applied = apply_utaten_kana_lines(&mut lyric.lines, &utaten_lines);
        assert!(applied >= 4);
        fill_offline_kana_phonetics(&mut lyric);
        assert!(lyric.has_phonetics);
        assert_eq!(lyric.lines[0].ruby.as_deref(), Some("ほしふるうみへ"));
        assert_eq!(lyric.lines[0].romaji.as_deref(), Some("hoshi furu umihe"));
        assert_eq!(lyric.lines[1].ruby.as_deref(), Some("なみにのって"));
        assert_eq!(lyric.lines[2].romaji.as_deref(), Some("kirakira"));
    }

    #[test]
    fn rejects_mismatched_utaten_page() {
        let wrong_utaten = vec![UtatenKanaLine {
            text: "全く違う歌詞".into(),
            kana: "まったくちがうかし".into(),
            kana_spaced: "まったく ちがう かし".into(),
        }];
        let mut lines = parse_lrc("[00:01.00]星降る海へ\n[00:05.00]波に乗って\n");
        let applied = apply_utaten_kana_lines(&mut lines, &wrong_utaten);
        assert_eq!(applied, 0);
        assert!(lines[0].ruby.is_none());
    }
}
