//! Lightweight zero-dependency TTML (Timed Text Markup Language) lyric parser.
//!
//! Supports AMLL TTML DB and Apple Music TTML formats, including:
//! - Word-level `<span begin="..." end="...">` karaoke timings (with nested span safety)
//! - Inline `<span ttm:role="x-translation">` / `x-roman` and `<span ttm:role="x-bg">` skipping
//! - Header `<amll:meta key="..." value="..."/>` and `<body dur="..."/>` metadata
//! - External `<translations>` / `<transliterations>` `<text for="L1">` tables

use std::collections::HashMap;

use crate::lyric::parser::{is_lines_instrumental_only, LyricData, LyricLine, LyricWord};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TtmlMetadata {
    pub ncm_music_id: Option<String>,
    pub title: Option<String>,
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
}

/// Single-pass XML entity decoder (immune to double-decoding `&amp;lt;`).
pub fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rel_semi) = input[i + 1..].find(';') {
                if rel_semi > 0 && rel_semi <= 16 {
                    let entity = &input[i + 1..i + 1 + rel_semi];
                    let decoded: Option<char> = if let Some(hex) =
                        entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X"))
                    {
                        u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                    } else if let Some(dec) = entity.strip_prefix('#') {
                        dec.parse::<u32>().ok().and_then(char::from_u32)
                    } else {
                        match entity.to_ascii_lowercase().as_str() {
                            "lt" => Some('<'),
                            "gt" => Some('>'),
                            "quot" => Some('"'),
                            "apos" => Some('\''),
                            "amp" => Some('&'),
                            "nbsp" => Some(' '),
                            _ => None,
                        }
                    };
                    if let Some(ch) = decoded {
                        out.push(ch);
                        i += rel_semi + 2;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_frac_ms(frac: &str) -> Option<u64> {
    let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return Some(0);
    }
    let val = match digits.len() {
        1 => digits.parse::<u64>().ok()? * 100,
        2 => digits.parse::<u64>().ok()? * 10,
        _ => digits[..3].parse::<u64>().ok()?,
    };
    Some(val)
}

/// Parse TTML clock expressions: `HH:MM:SS.mmm`, `MM:SS.mmm`, `12.34s`, `1234ms`, `1.5m`, or bare seconds.
pub fn parse_ttml_time_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    if let Some(ms_str) = lower.strip_suffix("ms") {
        let v: f64 = ms_str.trim().parse().ok()?;
        return (v.is_finite() && v >= 0.0).then_some(v.round() as u64);
    }
    if let Some(sec_str) = lower.strip_suffix('s') {
        let v: f64 = sec_str.trim().parse().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 1000.0).round() as u64);
    }
    if let Some(min_str) = lower.strip_suffix('m') {
        let v: f64 = min_str.trim().parse().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 60_000.0).round() as u64);
    }
    if !s.contains(':') {
        let v: f64 = s.parse().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 1000.0).round() as u64);
    }

    let parts: Vec<&str> = s.split(':').collect();
    match parts.as_slice() {
        [mm, ss_part] => {
            let minutes: u64 = mm.trim().parse().ok()?;
            let (sec_s, frac_s) = split_sec_frac(ss_part);
            let seconds: u64 = sec_s.trim().parse().ok()?;
            if seconds > 59 {
                return None;
            }
            let ms = match frac_s {
                Some(f) => parse_frac_ms(f)?,
                None => 0,
            };
            Some(minutes * 60_000 + seconds * 1000 + ms)
        }
        [hh, mm, ss_part] => {
            let hours: u64 = hh.trim().parse().ok()?;
            let minutes: u64 = mm.trim().parse().ok()?;
            let (sec_s, frac_s) = split_sec_frac(ss_part);
            let seconds: u64 = sec_s.trim().parse().ok()?;
            if minutes > 59 || seconds > 59 {
                return None;
            }
            let ms = match frac_s {
                Some(f) => parse_frac_ms(f)?,
                None => 0,
            };
            Some(hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + ms)
        }
        _ => None,
    }
}

fn split_sec_frac(s: &str) -> (&str, Option<&str>) {
    if let Some((sec, frac)) = s.split_once('.') {
        (sec, Some(frac))
    } else if let Some((sec, frac)) = s.split_once(',') {
        (sec, Some(frac))
    } else {
        (s, None)
    }
}

#[derive(Debug, Clone)]
enum Token<'a> {
    Open {
        local_name: String,
        attrs: HashMap<String, String>,
        self_closing: bool,
    },
    Close {
        local_name: String,
    },
    Text(&'a str),
}

fn local_tag_name(raw: &str) -> String {
    let name = raw.rsplit_once(':').map(|(_, local)| local).unwrap_or(raw);
    name.to_ascii_lowercase()
}

fn parse_attrs(raw: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let name = raw[name_start..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        let value = if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let slice = &raw[val_start..i];
            if i < bytes.len() {
                i += 1;
            }
            decode_xml_entities(slice)
        } else {
            let val_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            decode_xml_entities(&raw[val_start..i])
        };
        if !name.is_empty() {
            // Store both full qualified name (e.g. `ttm:role`) and local fallback (`role`) if absent.
            if let Some((_, local)) = name.rsplit_once(':') {
                attrs.entry(local.to_string()).or_insert_with(|| value.clone());
            }
            attrs.insert(name, value);
        }
    }
    attrs
}

fn tokenize_xml(input: &str) -> Vec<Token<'_>> {
    let mut tokens = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // XML comment
            if input[i..].starts_with("<!--") {
                if let Some(end) = input[i + 4..].find("-->") {
                    i += 4 + end + 3;
                    continue;
                } else {
                    break;
                }
            }
            // CDATA
            if input[i..].starts_with("<![CDATA[") {
                if let Some(end) = input[i + 9..].find("]]>") {
                    tokens.push(Token::Text(&input[i + 9..i + 9 + end]));
                    i += 9 + end + 3;
                    continue;
                } else {
                    break;
                }
            }
            // Processing instruction or DOCTYPE
            if input[i..].starts_with("<?") || input[i..].starts_with("<!") {
                if let Some(end) = input[i + 2..].find('>') {
                    i += 2 + end + 1;
                    continue;
                } else {
                    break;
                }
            }
            // Find matching '>' respecting quoted attribute values
            let mut j = i + 1;
            let mut in_quote: Option<u8> = None;
            while j < bytes.len() {
                let b = bytes[j];
                if let Some(q) = in_quote {
                    if b == q {
                        in_quote = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    in_quote = Some(b);
                } else if b == b'>' {
                    break;
                }
                j += 1;
            }
            if j >= bytes.len() {
                break;
            }
            let inside = input[i + 1..j].trim();
            i = j + 1;
            if inside.is_empty() {
                continue;
            }
            if let Some(close_rest) = inside.strip_prefix('/') {
                let raw_name = close_rest.split_whitespace().next().unwrap_or("");
                if !raw_name.is_empty() {
                    tokens.push(Token::Close {
                        local_name: local_tag_name(raw_name),
                    });
                }
            } else {
                let (tag_body, self_closing) = match inside.strip_suffix('/') {
                    Some(stripped) => (stripped.trim_end(), true),
                    None => (inside, false),
                };
                let split_pos = tag_body
                    .find(|c: char| c.is_ascii_whitespace())
                    .unwrap_or(tag_body.len());
                let raw_name = &tag_body[..split_pos];
                let attr_str = &tag_body[split_pos..];
                if !raw_name.is_empty() {
                    tokens.push(Token::Open {
                        local_name: local_tag_name(raw_name),
                        attrs: parse_attrs(attr_str),
                        self_closing,
                    });
                }
            }
        } else {
            let start = i;
            while i < bytes.len() && bytes[i] != b'<' {
                i += 1;
            }
            tokens.push(Token::Text(&input[start..i]));
        }
    }
    tokens
}

#[derive(Debug, Clone)]
enum SpanFrame {
    Background,
    Translation { lang: String, buf: String },
    Roman { buf: String },
    Word { start_ms: u64, end_ms: u64, buf: String },
    Plain,
}

#[derive(Debug, Clone)]
struct ActiveParagraph {
    key: Option<String>,
    begin_ms: Option<u64>,
    end_ms: Option<u64>,
    words: Vec<LyricWord>,
    plain_buf: String,
    inline_translations: Vec<(String, String)>,
    inline_romaji: Vec<String>,
    span_stack: Vec<SpanFrame>,
}

impl ActiveParagraph {
    fn in_background(&self) -> bool {
        self.span_stack
            .iter()
            .any(|f| matches!(f, SpanFrame::Background))
    }

    fn resolve_child_ms(&self, ms: u64) -> u64 {
        if let Some(p_start) = self.begin_ms {
            if ms < p_start && p_start.saturating_sub(ms) > 1000 {
                return p_start.saturating_add(ms);
            }
        }
        ms
    }

    fn push_text(&mut self, raw: &str) {
        if self.in_background() {
            return;
        }
        let decoded = decode_xml_entities(raw);
        if decoded.is_empty() {
            return;
        }
        if let Some(top) = self.span_stack.last_mut() {
            match top {
                SpanFrame::Background => return,
                SpanFrame::Translation { buf, .. }
                | SpanFrame::Roman { buf }
                | SpanFrame::Word { buf, .. } => {
                    buf.push_str(&decoded);
                    return;
                }
                SpanFrame::Plain => {}
            }
        }
        // Plain text directly inside `<p>` (between timed spans or in line-level `<p>`).
        if !self.words.is_empty() {
            if decoded.chars().all(|c| c.is_whitespace()) {
                // Preserve inter-word space on the previous timed word (matches YRC convention).
                if let Some(prev) = self.words.last_mut() {
                    if !prev.text.ends_with(' ') {
                        prev.text.push(' ');
                    }
                }
            } else {
                self.plain_buf.push_str(&decoded);
            }
        } else {
            self.plain_buf.push_str(&decoded);
        }
    }
}

fn should_insert_latin_space(left: &str, right: &str) -> bool {
    let Some(lc) = left.chars().last() else {
        return false;
    };
    let Some(rc) = right.chars().next() else {
        return false;
    };
    let left_join = lc.is_ascii_alphanumeric()
        || matches!(lc, ',' | '.' | ';' | ':' | '!' | '?' | ')' | '\'' | '\u{2019}');
    let right_join = rc.is_ascii_alphanumeric() || rc == '(';
    left_join && right_join
}

fn collapse_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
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

fn prefer_chinese_lang(lang: &str) -> bool {
    let l = lang.to_ascii_lowercase();
    l.starts_with("zh") || l.contains("hans") || l.contains("hant") || l == "cn"
}

fn pick_best_translation(list: &[(String, String)]) -> Option<String> {
    list.iter()
        .find(|(lang, text)| prefer_chinese_lang(lang) && !text.trim().is_empty())
        .or_else(|| list.iter().find(|(_, text)| !text.trim().is_empty()))
        .map(|(_, text)| text.trim().to_string())
}

fn first_attr<'a>(attrs: &'a HashMap<String, String>, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(v) = attrs.get(*k) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MetaSection {
    None,
    Translations,
    Transliterations,
}

/// Parse a TTML XML document into `(LyricData, TtmlMetadata)`.
/// Returns `None` if input does not look like a TTML document or contains no valid lines.
pub fn parse_ttml_document(xml: &str) -> Option<(LyricData, TtmlMetadata)> {
    let trimmed = xml.trim_start_matches('\u{FEFF}').trim();
    if trimmed.is_empty() || !trimmed.contains('<') {
        return None;
    }

    let tokens = tokenize_xml(trimmed);
    let has_tt_root = tokens
        .iter()
        .any(|t| matches!(t, Token::Open { local_name, .. } if local_name == "tt"));
    if !has_tt_root {
        return None;
    }

    let mut metadata = TtmlMetadata::default();
    let mut external_translations: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut external_romaji: HashMap<String, String> = HashMap::new();
    let mut meta_section = MetaSection::None;
    let mut cur_meta_lang = String::new();
    let mut cur_meta_text: Option<(String, String)> = None;

    let mut active_p: Option<ActiveParagraph> = None;
    let mut raw_paragraphs: Vec<ActiveParagraph> = Vec::new();

    for tok in tokens {
        match tok {
            Token::Open {
                local_name,
                attrs,
                self_closing,
            } => {
                if local_name == "meta" {
                    if let (Some(k), Some(v)) = (attrs.get("key"), attrs.get("value")) {
                        let v = v.trim().to_string();
                        if !v.is_empty() {
                            match k.trim() {
                                "ncmMusicId" => metadata.ncm_music_id = Some(v),
                                "musicName" => metadata.title = Some(v),
                                "artists" => metadata.artists.push(v),
                                "album" => metadata.album = Some(v),
                                _ => {}
                            }
                        }
                    }
                    continue;
                }
                if local_name == "body" {
                    if let Some(dur) = attrs.get("dur").and_then(|d| parse_ttml_time_ms(d)) {
                        metadata.duration_ms = Some(dur);
                    }
                    continue;
                }
                if local_name == "translations" && !self_closing {
                    meta_section = MetaSection::Translations;
                    continue;
                }
                if local_name == "transliterations" && !self_closing {
                    meta_section = MetaSection::Transliterations;
                    continue;
                }
                if (local_name == "translation" || local_name == "transliteration")
                    && meta_section != MetaSection::None
                {
                    cur_meta_lang = first_attr(&attrs, &["xml:lang", "lang"])
                        .unwrap_or("")
                        .to_string();
                    continue;
                }
                if local_name == "text" && meta_section != MetaSection::None && !self_closing {
                    if let Some(target_id) =
                        first_attr(&attrs, &["for", "itunes:for", "xml:id", "id"])
                    {
                        cur_meta_text = Some((target_id.to_string(), String::new()));
                    }
                    continue;
                }

                if local_name == "p" && !self_closing {
                    let begin_ms = attrs.get("begin").and_then(|v| parse_ttml_time_ms(v));
                    let end_ms = attrs
                        .get("end")
                        .and_then(|v| parse_ttml_time_ms(v))
                        .or_else(|| {
                            let dur = attrs.get("dur").and_then(|v| parse_ttml_time_ms(v))?;
                            Some(begin_ms.unwrap_or(0).saturating_add(dur))
                        });
                    let key = first_attr(&attrs, &["itunes:key", "key", "xml:id", "id"])
                        .map(|s| s.to_string());
                    active_p = Some(ActiveParagraph {
                        key,
                        begin_ms,
                        end_ms,
                        words: Vec::new(),
                        plain_buf: String::new(),
                        inline_translations: Vec::new(),
                        inline_romaji: Vec::new(),
                        span_stack: Vec::new(),
                    });
                    continue;
                }

                if let Some(ref mut p) = active_p {
                    if local_name == "br" {
                        p.push_text(" ");
                        continue;
                    }
                    if local_name == "span" && !self_closing {
                        let role = first_attr(&attrs, &["ttm:role", "role"])
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let frame = if role == "x-bg" {
                            SpanFrame::Background
                        } else if role == "x-translation" {
                            let lang = first_attr(&attrs, &["xml:lang", "lang"])
                                .unwrap_or("")
                                .to_string();
                            SpanFrame::Translation {
                                lang,
                                buf: String::new(),
                            }
                        } else if role == "x-roman" {
                            SpanFrame::Roman { buf: String::new() }
                        } else if let Some(b_raw) = attrs.get("begin").and_then(|v| parse_ttml_time_ms(v)) {
                            let start_ms = p.resolve_child_ms(b_raw);
                            let end_ms = attrs
                                .get("end")
                                .and_then(|v| parse_ttml_time_ms(v))
                                .map(|e| p.resolve_child_ms(e))
                                .or_else(|| {
                                    attrs
                                        .get("dur")
                                        .and_then(|v| parse_ttml_time_ms(v))
                                        .map(|d| start_ms.saturating_add(d))
                                })
                                .unwrap_or_else(|| p.end_ms.unwrap_or(start_ms.saturating_add(300)));
                            SpanFrame::Word {
                                start_ms,
                                end_ms: end_ms.max(start_ms),
                                buf: String::new(),
                            }
                        } else {
                            SpanFrame::Plain
                        };
                        p.span_stack.push(frame);
                    }
                }
            }
            Token::Close { local_name } => {
                if local_name == "translations" || local_name == "transliterations" {
                    meta_section = MetaSection::None;
                    cur_meta_lang.clear();
                    cur_meta_text = None;
                    continue;
                }
                if local_name == "text" && meta_section != MetaSection::None {
                    if let Some((target_id, buf)) = cur_meta_text.take() {
                        let clean = collapse_whitespace(&buf);
                        if !clean.is_empty() {
                            match meta_section {
                                MetaSection::Translations => {
                                    external_translations
                                        .entry(target_id)
                                        .or_default()
                                        .push((cur_meta_lang.clone(), clean));
                                }
                                MetaSection::Transliterations => {
                                    external_romaji.entry(target_id).or_insert(clean);
                                }
                                MetaSection::None => {}
                            }
                        }
                    }
                    continue;
                }
                if local_name == "span" {
                    if let Some(ref mut p) = active_p {
                        if let Some(frame) = p.span_stack.pop() {
                            match frame {
                                SpanFrame::Translation { lang, buf } => {
                                    let clean = collapse_whitespace(&buf);
                                    if !clean.is_empty() {
                                        p.inline_translations.push((lang, clean));
                                    }
                                }
                                SpanFrame::Roman { buf } => {
                                    let clean = collapse_whitespace(&buf);
                                    if !clean.is_empty() {
                                        p.inline_romaji.push(clean);
                                    }
                                }
                                SpanFrame::Word {
                                    start_ms,
                                    end_ms,
                                    buf,
                                } => {
                                    if !p.in_background() && !buf.is_empty() {
                                        // Avoid pure newline indentation noise between XML tags.
                                        let cleaned = buf.replace(['\r', '\n', '\t'], "");
                                        if !cleaned.is_empty() {
                                            if let Some(prev) = p.words.last_mut() {
                                                if !prev.text.ends_with(' ')
                                                    && !cleaned.starts_with(' ')
                                                    && should_insert_latin_space(
                                                        &prev.text, &cleaned,
                                                    )
                                                {
                                                    prev.text.push(' ');
                                                }
                                            }
                                            p.words.push(LyricWord {
                                                start_ms,
                                                end_ms: end_ms.max(start_ms),
                                                text: cleaned,
                                                ruby: None,
                                                romaji: None,
                                            });
                                        }
                                    }
                                }
                                SpanFrame::Background | SpanFrame::Plain => {}
                            }
                        }
                    }
                    continue;
                }
                if local_name == "p" {
                    if let Some(p) = active_p.take() {
                        raw_paragraphs.push(p);
                    }
                }
            }
            Token::Text(raw) => {
                if let Some((_, ref mut buf)) = cur_meta_text {
                    let decoded = decode_xml_entities(raw);
                    if !buf.is_empty()
                        && !buf.ends_with(' ')
                        && !decoded.starts_with(' ')
                        && should_insert_latin_space(buf, &decoded)
                    {
                        buf.push(' ');
                    }
                    buf.push_str(&decoded);
                    continue;
                }
                if let Some(ref mut p) = active_p {
                    p.push_text(raw);
                }
            }
        }
    }

    let mut lines: Vec<LyricLine> = Vec::new();
    for p in raw_paragraphs {
        let mut words = p.words;
        // Trim trailing whitespace from the final word while preserving internal word spaces.
        while let Some(last) = words.last_mut() {
            let trimmed_w = last.text.trim_end();
            if trimmed_w.is_empty() {
                words.pop();
            } else {
                if trimmed_w.len() != last.text.len() {
                    last.text = trimmed_w.to_string();
                }
                break;
            }
        }

        let text = if !words.is_empty() {
            words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<String>()
                .trim()
                .to_string()
        } else {
            collapse_whitespace(&p.plain_buf)
        };
        if text.is_empty() {
            continue;
        }

        let start_ms = p
            .begin_ms
            .or_else(|| words.first().map(|w| w.start_ms));
        let Some(start_ms) = start_ms else {
            continue;
        };
        let last_word_end = words.iter().map(|w| w.end_ms).max().unwrap_or(start_ms);
        let end_ms = p
            .end_ms
            .map(|e| e.max(last_word_end).max(start_ms))
            .unwrap_or_else(|| last_word_end.max(start_ms));

        let translation = pick_best_translation(&p.inline_translations)
            .or_else(|| {
                p.key
                    .as_ref()
                    .and_then(|k| external_translations.get(k))
                    .and_then(|list| pick_best_translation(list))
            })
            .filter(|t| t != &text);

        let romaji = p
            .inline_romaji
            .into_iter()
            .find(|r| !r.trim().is_empty())
            .or_else(|| p.key.as_ref().and_then(|k| external_romaji.get(k).cloned()))
            .filter(|r| r != &text);

        lines.push(LyricLine {
            start_ms,
            end_ms,
            text,
            words,
            translation,
            ruby: None,
            romaji,
        });
    }

    if lines.is_empty() {
        return None;
    }

    lines.sort_by_key(|l| l.start_ms);
    let count = lines.len();
    for i in 0..count {
        if lines[i].end_ms <= lines[i].start_ms {
            let fallback_end = lines
                .get(i + 1)
                .map(|next| next.start_ms)
                .filter(|&next| next > lines[i].start_ms)
                .unwrap_or_else(|| lines[i].start_ms.saturating_add(4000));
            lines[i].end_ms = fallback_end;
        }
    }

    if is_lines_instrumental_only(&lines) {
        return Some((LyricData::instrumental("ttml"), metadata));
    }

    let mut data = LyricData {
        lines,
        source: "ttml".to_string(),
        has_translation: false,
        instrumental: false,
        provider: "ttml".to_string(),
        has_phonetics: false,
    };
    data.refresh_flags();
    Some((data, metadata))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AMLL_SAMPLE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:amll="http://www.example.com/ns/amll" xmlns:itunes="http://music.apple.com/lyric-ttml-internal">
  <head>
    <metadata>
      <amll:meta key="ncmMusicId" value="1901371647"/>
      <amll:meta key="musicName" value="星降る海"/>
      <amll:meta key="artists" value="Aqu3ra"/>
      <amll:meta key="artists" value="早見沙織"/>
      <amll:meta key="album" value="Starlight"/>
      <itunes:iTunesMetadata>
        <translations>
          <translation type="subtitle" xml:lang="zh-Hans">
            <text for="L2">乘着浪花启航</text>
          </translation>
        </translations>
        <transliterations>
          <transliteration xml:lang="ja-Latn">
            <text for="L2"><span>nami</span> <span>ni</span> <span>notte</span></text>
          </transliteration>
        </transliterations>
      </itunes:iTunesMetadata>
    </metadata>
  </head>
  <body dur="03:45.500">
    <div begin="00:01.000" end="03:40.000">
      <p begin="00:01.000" end="00:04.200" itunes:key="L1">
        <span begin="00:01.000" end="00:01.800">星</span><span begin="00:01.800" end="00:02.600">降る</span><span begin="00:02.600" end="00:03.900">海</span>
        <span ttm:role="x-translation" xml:lang="zh-CN">群星坠落之海</span>
        <span ttm:role="x-roman">hoshi furu umi</span>
        <span ttm:role="x-bg" begin="00:03.000" end="00:04.100">(<span begin="00:03.100" end="00:04.000">ah</span>)</span>
      </p>
      <p begin="00:05.000" end="00:08.500" itunes:key="L2">
        <span begin="00:05.000" end="00:06.000">波</span><span begin="00:06.000" end="00:06.500">に</span><span begin="00:06.500" end="00:08.000">乗って</span>
      </p>
    </div>
  </body>
</tt>"#;

    #[test]
    fn parses_amll_word_level_ttml_with_inline_and_itunes_metadata() {
        let (data, meta) = parse_ttml_document(AMLL_SAMPLE).expect("ttml should parse");
        assert_eq!(meta.ncm_music_id.as_deref(), Some("1901371647"));
        assert_eq!(meta.title.as_deref(), Some("星降る海"));
        assert_eq!(meta.artists, vec!["Aqu3ra", "早見沙織"]);
        assert_eq!(meta.duration_ms, Some(225_500));

        assert_eq!(data.source, "ttml");
        assert!(data.has_translation);
        assert!(data.has_phonetics);
        assert!(!data.instrumental);
        assert_eq!(data.lines.len(), 2);

        let l1 = &data.lines[0];
        assert_eq!(l1.start_ms, 1000);
        assert_eq!(l1.end_ms, 4200);
        assert_eq!(l1.text, "星降る海");
        assert_eq!(l1.words.len(), 3);
        assert_eq!(l1.words[1].text, "降る");
        assert_eq!(l1.words[1].start_ms, 1800);
        assert_eq!(l1.words[1].end_ms, 2600);
        assert_eq!(l1.translation.as_deref(), Some("群星坠落之海"));
        assert_eq!(l1.romaji.as_deref(), Some("hoshi furu umi"));

        let l2 = &data.lines[1];
        assert_eq!(l2.text, "波に乗って");
        assert_eq!(l2.translation.as_deref(), Some("乘着浪花启航"));
        assert_eq!(l2.romaji.as_deref(), Some("nami ni notte"));
    }

    #[test]
    fn preserves_spaces_and_entities_for_latin_word_spans() {
        let xml = r#"<tt><body><div>
          <p begin="1.5s" end="4.0s">
            <span begin="1.5s" end="2.2s">Rock &amp;</span> <span begin="2.2s" end="3.8s">Roll&#33;</span>
          </p>
        </div></body></tt>"#;
        let (data, _) = parse_ttml_document(xml).expect("latin ttml should parse");
        assert_eq!(data.lines.len(), 1);
        assert_eq!(data.lines[0].text, "Rock & Roll!");
        assert_eq!(data.lines[0].words.len(), 2);
        assert_eq!(data.lines[0].words[0].text, "Rock & ");
        assert_eq!(data.lines[0].words[1].text, "Roll!");
    }

    #[test]
    fn parses_time_variants_and_rejects_non_ttml() {
        assert_eq!(parse_ttml_time_ms("01:02:03.45"), Some(3_723_450));
        assert_eq!(parse_ttml_time_ms("02:15.5"), Some(135_500));
        assert_eq!(parse_ttml_time_ms("12.345s"), Some(12_345));
        assert_eq!(parse_ttml_time_ms("950ms"), Some(950));
        assert_eq!(parse_ttml_time_ms("1.5m"), Some(90_000));
        assert!(parse_ttml_document("[00:01.00]plain lrc").is_none());
        assert_eq!(decode_xml_entities("A &amp;lt; B &#x266A;"), "A &lt; B ♪");
    }
}
