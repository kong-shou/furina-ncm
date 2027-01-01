import { describe, expect, it } from "vitest";
import { DEMO_LRC_LYRIC, DEMO_YRC_LYRIC } from "./demo";
import {
  computeCharFills,
  findActiveLineIndex,
  interpolatePositionMs,
  lineProgress,
  lyricSourceBadge,
  nextPhoneticMode,
  phoneticModeChipLabel,
  resolveLinePhonetic,
  splitLyricLineTokens,
} from "./lyric";
import type { LyricLine } from "./models";

describe("interpolatePositionMs", () => {
  it("adds elapsed wall time scaled by playbackRate while playing", () => {
    const pos = interpolatePositionMs(
      { playing: true, positionMs: 1000, hostTimestampMs: 10_000, durationMs: 60_000 },
      10_750
    );
    expect(pos).toBe(1750);

    const fast = interpolatePositionMs(
      {
        playing: true,
        positionMs: 1000,
        hostTimestampMs: 10_000,
        durationMs: 60_000,
        playbackRate: 1.5,
      },
      10_800
    );
    expect(fast).toBe(2200);

    const slow = interpolatePositionMs(
      {
        playing: true,
        positionMs: 1000,
        hostTimestampMs: 10_000,
        durationMs: 60_000,
        playbackRate: 0.75,
      },
      10_800
    );
    expect(slow).toBe(1600);
  });

  it("stays frozen while paused", () => {
    const pos = interpolatePositionMs(
      { playing: false, positionMs: 4200, hostTimestampMs: 10_000, durationMs: 60_000 },
      20_000
    );
    expect(pos).toBe(4200);
  });

  it("clamps at zero and at duration", () => {
    expect(
      interpolatePositionMs(
        { playing: true, positionMs: 0, hostTimestampMs: 20_000, durationMs: 5000 },
        10_000
      )
    ).toBe(0);
    expect(
      interpolatePositionMs(
        { playing: true, positionMs: 4800, hostTimestampMs: 10_000, durationMs: 5000 },
        12_000
      )
    ).toBe(5000);
  });

  it("freezes at the clamped position while loading=true (no wall-clock extrapolation)", () => {
    const pos = interpolatePositionMs(
      {
        playing: true,
        loading: true,
        positionMs: 112_340,
        hostTimestampMs: 10_000,
        durationMs: 200_000,
        playbackRate: 1.5,
      },
      99_000
    );
    expect(pos).toBe(112_340);

    // Still clamped to [0, duration].
    expect(
      interpolatePositionMs(
        { playing: true, loading: true, positionMs: -50, hostTimestampMs: 0, durationMs: 5000 },
        10_000
      )
    ).toBe(0);
    expect(
      interpolatePositionMs(
        { playing: true, loading: true, positionMs: 9000, hostTimestampMs: 0, durationMs: 5000 },
        10_000
      )
    ).toBe(5000);
  });

  it("extrapolates normally with loading=false or when loading is omitted", () => {
    expect(
      interpolatePositionMs(
        {
          playing: true,
          loading: false,
          positionMs: 1000,
          hostTimestampMs: 10_000,
          durationMs: 60_000,
        },
        10_750
      )
    ).toBe(1750);
    expect(
      interpolatePositionMs(
        {
          playing: true,
          positionMs: 1000,
          hostTimestampMs: 10_000,
          durationMs: 60_000,
        },
        10_750
      )
    ).toBe(1750);
  });
});

describe("findActiveLineIndex", () => {
  const lines = DEMO_YRC_LYRIC.lines;

  it("returns -1 for empty lyrics", () => {
    expect(findActiveLineIndex([], 1000)).toBe(-1);
  });

  it("selects the line at exact start boundaries and in gaps", () => {
    expect(findActiveLineIndex(lines, 0)).toBe(0);
    expect(findActiveLineIndex(lines, 799)).toBe(0);
    expect(findActiveLineIndex(lines, 800)).toBe(0);
    expect(findActiveLineIndex(lines, 5400)).toBe(1);
    expect(findActiveLineIndex(lines, 10300)).toBe(1); // gap before line 2
    expect(findActiveLineIndex(lines, 10600)).toBe(2);
    expect(findActiveLineIndex(lines, 30_000)).toBe(lines.length - 1);
  });

  it("matches the linear-scan reference across duplicates and large sorted lyrics", () => {
    const reference = (ls: LyricLine[], t: number): number => {
      if (ls.length === 0) return -1;
      let active = 0;
      for (let i = 0; i < ls.length; i += 1) {
        if (ls[i]!.start_ms <= t) active = i;
        else break;
      }
      return active;
    };
    const large: LyricLine[] = Array.from({ length: 1500 }, (_, i) => ({
      start_ms: i * 500 + (i % 7 === 0 ? 0 : 3),
      end_ms: i * 500 + 520,
      text: `line-${i}`,
      words: [],
      translation: null,
    }));
    for (const probe of [-10, 0, 3, 4, 498, 503, 750_000, 1_000_000]) {
      expect(findActiveLineIndex(large, probe)).toBe(reference(large, probe));
    }
    const dup: LyricLine[] = [100, 200, 200, 200, 500].map((start) => ({
      start_ms: start,
      end_ms: start + 50,
      text: "dup",
      words: [],
      translation: null,
    }));
    for (const probe of [0, 99, 100, 199, 200, 499, 500, 900]) {
      expect(findActiveLineIndex(dup, probe)).toBe(reference(dup, probe));
    }
    // Before the first line still returns 0 (previous behavior).
    expect(findActiveLineIndex(dup, 0)).toBe(0);
    expect(findActiveLineIndex(dup, 200)).toBe(3);
    expect(findActiveLineIndex(dup, -50)).toBe(0);
  });
});

describe("computeCharFills", () => {
  it("follows YRC word timings across characters", () => {
    const line = DEMO_YRC_LYRIC.lines[0]!;
    // At 1060ms the first word "Si " is finished and the second word just starts.
    const fills = computeCharFills(line, 1060);
    const chars = Array.from(line.text);
    expect(chars[0]).toBe("S");
    expect(fills[0]).toBe(1);
    expect(fills[1]).toBe(1);
    expect(fills[2]).toBe(1); // space after "Si "
    // "je " is a 4-char word (j, e, space, plus trailing? word text is "je " => 3 chars)
    expect(fills[3]).toBe(0);
    expect(fills[4]).toBe(0);

    // Mid-way through the second word: progress 0.5 -> 1.5 chars filled.
    const mid2 = computeCharFills(line, 1060 + 140);
    expect(mid2[3]).toBe(1);
    expect(mid2[4]).toBeCloseTo(0.5, 5);
  });

  it("distributes LRC line progress evenly over characters", () => {
    const line: LyricLine = {
      start_ms: 0,
      end_ms: 1000,
      text: "abcd",
      words: [],
      translation: null,
    };
    expect(computeCharFills(line, 0)).toEqual([0, 0, 0, 0]);
    expect(computeCharFills(line, 250)).toEqual([1, 0, 0, 0]);
    expect(computeCharFills(line, 500)).toEqual([1, 1, 0, 0]);
    expect(computeCharFills(line, 1000)).toEqual([1, 1, 1, 1]);
    expect(lineProgress(line, 250)).toBe(0.25);
  });

  it("handles empty text and fully passed YRC lines", () => {
    const empty: LyricLine = {
      start_ms: 0,
      end_ms: 1000,
      text: "",
      words: [],
      translation: null,
    };
    expect(computeCharFills(empty, 500)).toEqual([]);

    const lrc = DEMO_LRC_LYRIC.lines[1]!;
    const end = computeCharFills(lrc, 50_000);
    expect(end.every((f) => f === 1)).toBe(true);
  });
});

describe("lyricSourceBadge", () => {
  it("formats instrumental, AMLL, sidecar, LRCLIB, and YRC badges cleanly", () => {
    expect(
      lyricSourceBadge({
        lines: [],
        source: "instrumental",
        has_translation: false,
        instrumental: true,
        provider: "netease",
      })
    ).toBe("纯音乐");
    expect(
      lyricSourceBadge({
        lines: DEMO_YRC_LYRIC.lines,
        source: "ttml",
        has_translation: true,
        provider: "amll-ttml",
      })
    ).toBe("AMLL 逐字");
    expect(
      lyricSourceBadge({
        lines: DEMO_YRC_LYRIC.lines,
        source: "ttml",
        has_translation: false,
        provider: "local-sidecar",
      })
    ).toBe("侧车 TTML");
    expect(
      lyricSourceBadge({
        lines: DEMO_LRC_LYRIC.lines,
        source: "lrc",
        has_translation: false,
        provider: "lrclib",
      })
    ).toBe("LRCLIB");
    expect(lyricSourceBadge(DEMO_YRC_LYRIC)).toBe("逐字");
    expect(lyricSourceBadge(DEMO_LRC_LYRIC)).toBeNull();
  });
});

describe("phonetic helpers", () => {
  it("resolves ruby/romaji per LyricPhoneticMode and cycles cleanly", () => {
    const line: LyricLine = {
      start_ms: 1000,
      end_ms: 4000,
      text: "星降る海",
      words: [],
      translation: "群星坠落之海",
      ruby: "ほしふるうみ",
      romaji: "hoshi furu umi",
    };
    expect(resolveLinePhonetic(line, "off")).toBeNull();
    expect(resolveLinePhonetic(line, "auto")).toBe("ほしふるうみ");
    expect(resolveLinePhonetic(line, "ruby")).toBe("ほしふるうみ");
    expect(resolveLinePhonetic(line, "romaji")).toBe("hoshi furu umi");

    const romajiOnly: LyricLine = { ...line, ruby: null };
    expect(resolveLinePhonetic(romajiOnly, "auto")).toBe("hoshi furu umi");
    expect(resolveLinePhonetic(romajiOnly, "ruby")).toBeNull();

    expect(nextPhoneticMode("auto")).toBe("ruby");
    expect(nextPhoneticMode("ruby")).toBe("romaji");
    expect(nextPhoneticMode("romaji")).toBe("off");
    expect(nextPhoneticMode("off")).toBe("auto");
    expect(phoneticModeChipLabel("ruby")).toBe("音·假名");
  });
});

describe("splitLyricLineTokens (BUG-01 word-wrap layout)", () => {
  it("keeps Western/French words and apostrophes intact with breakable spaces", () => {
    const line = "Ah, si je pouvais vivre dans l'eau";
    const tokens = splitLyricLineTokens(line);
    expect(tokens.map((t) => t.kind)).toEqual([
      "word",
      "space",
      "word",
      "space",
      "word",
      "space",
      "word",
      "space",
      "word",
      "space",
      "word",
      "space",
      "word",
    ]);
    const words = tokens.filter((t) => t.kind === "word").map((t) => t.text);
    expect(words).toEqual(["Ah,", "si", "je", "pouvais", "vivre", "dans", "l'eau"]);
    // Token text reconstructs the original line exactly and ranges tile the char array.
    expect(tokens.map((t) => t.text).join("")).toBe(line);
    let cursor = 0;
    for (const token of tokens) {
      expect(token.start).toBe(cursor);
      expect(token.end).toBe(cursor + Array.from(token.text).length);
      cursor = token.end;
    }
    expect(cursor).toBe(Array.from(line).length);
  });

  it("groups digits/accents with adjacent Latin words but splits CJK/kana per char", () => {
    const mixed = splitLyricLineTokens("La Vaguelette 2024年 君の声が遠く");
    expect(mixed.filter((t) => t.kind === "word").map((t) => t.text)).toEqual([
      "La",
      "Vaguelette",
      "2024",
    ]);
    const cjkChars = mixed.filter((t) => t.kind === "cjk").map((t) => t.text);
    expect(cjkChars.slice(0, 2)).toEqual(["年", "君"]);
    expect(cjkChars).toContain("の");
    expect(cjkChars).toContain("遠");
    // No CJK char is merged into any Western word token.
    for (const token of mixed.filter((t) => t.kind === "word")) {
      expect(/[\u3040-\u30ff\u3400-\u9fff]/.test(token.text)).toBe(false);
    }
  });

  it("handles leading/trailing whitespace, tabs and empty lines without losing indices", () => {
    expect(splitLyricLineTokens("")).toEqual([]);
    const spaced = splitLyricLineTokens("  Hello\tworld  ");
    expect(spaced[0]).toEqual({ kind: "space", text: "  ", start: 0, end: 2 });
    expect(spaced.filter((t) => t.kind === "word").map((t) => t.text)).toEqual(["Hello", "world"]);
    expect(spaced.map((t) => t.text).join("")).toBe("  Hello\tworld  ");
  });
});
