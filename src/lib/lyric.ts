import type { LyricData, LyricLine, LyricPhoneticMode, LyricWord } from "./models";

export interface PlaybackClock {
  playing: boolean;
  positionMs: number;
  hostTimestampMs: number;
  durationMs: number;
  playbackRate?: number;
  /** 正在起播/解析音源：进度冻结在 positionMs，不做墙钟外推。 */
  loading?: boolean;
}

/**
 * Local rAF interpolation of the playback head (zero high-frequency IPC).
 * `hostTimestampMs` is an epoch-ms timestamp produced by `Date.now()` / Rust.
 */
export function interpolatePositionMs(clock: PlaybackClock, nowMs: number): number {
  if (clock.loading === true) {
    // 起播/加载期间后端进度冻结：直接返回 clamp 后的当前位置，不做墙钟外推。
    const frozen = Math.max(0, clock.positionMs);
    return clock.durationMs > 0 ? Math.min(clock.durationMs, frozen) : frozen;
  }
  const rate =
    typeof clock.playbackRate === "number" &&
    Number.isFinite(clock.playbackRate) &&
    clock.playbackRate > 0
      ? Math.min(2.0, Math.max(0.5, clock.playbackRate))
      : 1.0;
  const elapsed = clock.playing ? Math.max(0, nowMs - clock.hostTimestampMs) * rate : 0;
  const raw = Math.max(0, clock.positionMs + elapsed);
  if (clock.durationMs > 0) {
    return Math.min(clock.durationMs, raw);
  }
  return raw;
}

/** Index of the lyric line active at `timeMs`; -1 when empty. Before first line => 0. */
export function findActiveLineIndex(lines: LyricLine[], timeMs: number): number {
  if (lines.length === 0) return -1;
  // Lines are sorted by start_ms: binary-search the upper bound so the last
  // line whose start_ms <= timeMs wins (duplicate timestamps pick the last).
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid]!.start_ms <= timeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? 0 : lo - 1;
}

/** Line sweep progress in [0, 1]. */
export function lineProgress(line: LyricLine, timeMs: number): number {
  const span = Math.max(1, line.end_ms - line.start_ms);
  return Math.min(1, Math.max(0, (timeMs - line.start_ms) / span));
}

function wordFill(word: LyricWord, timeMs: number): number {
  const span = Math.max(1, word.end_ms - word.start_ms);
  return Math.min(1, Math.max(0, (timeMs - word.start_ms) / span));
}

/**
 * Per-character sweep fills in [0, 1] for a line.
 * - YRC lines use real word timings and distribute each word's progress across its chars.
 * - LRC lines (no words) distribute the line's progress evenly.
 */
export function computeCharFills(line: LyricLine, timeMs: number): number[] {
  const chars = Array.from(line.text);
  const fills = new Array<number>(chars.length).fill(0);
  if (chars.length === 0) return fills;

  if (line.words.length > 0) {
    const phrase = line.words.map((w) => w.text).join("");
    const phraseChars = Array.from(phrase);
    let cursor = 0;
    for (const word of line.words) {
      const wordChars = Array.from(word.text);
      const p = wordFill(word, timeMs);
      const n = wordChars.length;
      for (let wi = 0; wi < n; wi += 1) {
        const target = cursor + wi;
        // Trailing spaces trimmed from the line text: keep alignment within bounds.
        if (target >= chars.length) break;
        fills[target] = Math.min(1, Math.max(0, p * n - wi));
      }
      cursor += n;
    }
    // If the parsed line text differs slightly in char count, fall back smoothly.
    if (cursor !== phraseChars.length) {
      const p = lineProgress(line, timeMs) * chars.length;
      for (let i = 0; i < chars.length; i += 1) {
        fills[i] = Math.min(1, Math.max(0, p - i));
      }
    }
    return fills;
  }

  const p = lineProgress(line, timeMs) * chars.length;
  for (let i = 0; i < chars.length; i += 1) {
    fills[i] = Math.min(1, Math.max(0, p - i));
  }
  return fills;
}

/** Wrapping token kind for lyric line layout (see `splitLyricLineTokens`). */
export type LyricLineTokenKind = "word" | "cjk" | "space";

/**
 * One layout token of a lyric line. `start`/`end` are Unicode code-point indices
 * into `Array.from(line.text)`, matching `computeCharFills` and per-char refs.
 */
export interface LyricLineToken {
  kind: LyricLineTokenKind;
  text: string;
  start: number;
  end: number;
}

function isBreakableCjk(codePoint: number): boolean {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x303f) || // CJK radicals + punctuation
    (codePoint >= 0x3040 && codePoint <= 0x30ff) || // Hiragana + Katakana
    (codePoint >= 0x3100 && codePoint <= 0x312f) ||
    (codePoint >= 0x3130 && codePoint <= 0x318f) ||
    (codePoint >= 0x31f0 && codePoint <= 0x31ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) || // CJK Ext A
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) || // CJK Unified
    (codePoint >= 0xac00 && codePoint <= 0xd7af) || // Hangul
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK Compatibility
    (codePoint >= 0xff00 && codePoint <= 0xffef) || // Fullwidth forms / halfwidth kana
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) // CJK Ext B–F
  );
}

/**
 * Split a lyric line into layout tokens:
 * - `word`: contiguous non-whitespace Western/digit/punctuation run (must not wrap inside)
 * - `cjk`: one CJK / kana / Hangul character (may wrap between adjacent characters)
 * - `space`: whitespace run (the natural line-break opportunity between words)
 *
 * Concatenating every token's `text` reproduces `line.text` exactly and the token
 * ranges tile `[0, Array.from(line.text).length)` without gaps.
 */
export function splitLyricLineTokens(text: string): LyricLineToken[] {
  const chars = Array.from(text);
  const tokens: LyricLineToken[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0) ?? 0;
    if (/\s/u.test(ch)) {
      const start = i;
      while (i < chars.length && /\s/u.test(chars[i]!)) i += 1;
      tokens.push({ kind: "space", text: chars.slice(start, i).join(""), start, end: i });
      continue;
    }
    if (isBreakableCjk(cp)) {
      tokens.push({ kind: "cjk", text: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    const start = i;
    while (i < chars.length) {
      const next = chars[i]!;
      const nextCp = next.codePointAt(0) ?? 0;
      if (/\s/u.test(next) || isBreakableCjk(nextCp)) break;
      i += 1;
    }
    tokens.push({ kind: "word", text: chars.slice(start, i).join(""), start, end: i });
  }
  return tokens;
}

/** Concise badge label for the active lyric source/provider, or null when unremarkable. */
export function lyricSourceBadge(lyric: LyricData): string | null {
  if (lyric.instrumental || lyric.source === "instrumental") {
    return "纯音乐";
  }
  if (lyric.lines.length === 0) {
    return null;
  }
  const provider = (lyric.provider ?? "").toLowerCase();
  const source = (lyric.source ?? "").toLowerCase();
  if (provider === "local-sidecar") {
    return source === "ttml" ? "侧车 TTML" : "侧车 LRC";
  }
  if (provider === "amll-ttml") {
    return "AMLL 逐字";
  }
  if (provider === "lrclib") {
    return "LRCLIB";
  }
  if (source === "yrc") {
    return "逐字";
  }
  if (source === "ttml") {
    return "TTML";
  }
  return null;
}

/** Resolve the phonetic ruby/romaji line to render under the chosen `LyricPhoneticMode`. */
export function resolveLinePhonetic(line: LyricLine, mode: LyricPhoneticMode): string | null {
  if (mode === "off") return null;
  const ruby = line.ruby?.trim() || null;
  const romaji = line.romaji?.trim() || null;
  const picked =
    mode === "ruby" ? ruby : mode === "romaji" ? romaji : ruby ?? romaji;
  if (!picked || picked === line.text.trim()) return null;
  return picked;
}

export function nextPhoneticMode(mode: LyricPhoneticMode): LyricPhoneticMode {
  switch (mode) {
    case "auto":
      return "ruby";
    case "ruby":
      return "romaji";
    case "romaji":
      return "off";
    case "off":
      return "auto";
  }
}

export function phoneticModeChipLabel(mode: LyricPhoneticMode): string {
  switch (mode) {
    case "off":
      return "注音关";
    case "auto":
      return "音·自动";
    case "ruby":
      return "音·假名";
    case "romaji":
      return "音·罗马";
  }
}

export function lyricHasPhonetics(lyric: LyricData): boolean {
  if (lyric.has_phonetics) return true;
  return lyric.lines.some((l) => Boolean(l.ruby?.trim() || l.romaji?.trim()));
}
