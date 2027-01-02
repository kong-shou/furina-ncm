import { describe, expect, it } from "vitest";
import {
  clampLyricOffset,
  effectivePositionMs,
  formatLyricOffset,
  loadLyricOffset,
  LYRIC_OFFSET_MAX,
  LYRIC_OFFSET_MIN,
  LYRIC_OFFSET_STEP_LARGE,
  LYRIC_OFFSET_STEP_SMALL,
  LYRIC_OFFSET_STORAGE_KEY,
  saveLyricOffset,
  stepLyricOffset,
} from "./lyricOffset";

function fakeStorage(seed: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    map,
    getItem: (key: string): string | null => map.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      map.set(key, value);
    },
  };
}

describe("lyric offset constants", () => {
  it("exposes documented bounds and steps", () => {
    expect(LYRIC_OFFSET_MIN).toBe(-10000);
    expect(LYRIC_OFFSET_MAX).toBe(10000);
    expect(LYRIC_OFFSET_STEP_SMALL).toBe(200);
    expect(LYRIC_OFFSET_STEP_LARGE).toBe(500);
    expect(LYRIC_OFFSET_STORAGE_KEY).toBe("furinanum.lyricOffsetMs");
  });
});

describe("clampLyricOffset", () => {
  it("keeps in-range integers untouched", () => {
    expect(clampLyricOffset(0)).toBe(0);
    expect(clampLyricOffset(200)).toBe(200);
    expect(clampLyricOffset(-200)).toBe(-200);
    expect(clampLyricOffset(LYRIC_OFFSET_MAX)).toBe(10000);
    expect(clampLyricOffset(LYRIC_OFFSET_MIN)).toBe(-10000);
  });

  it("clamps out-of-range values to ±10000", () => {
    expect(clampLyricOffset(10001)).toBe(10000);
    expect(clampLyricOffset(99999)).toBe(10000);
    expect(clampLyricOffset(-10001)).toBe(-10000);
    expect(clampLyricOffset(-99999)).toBe(-10000);
  });

  it("rounds fractional input to integers", () => {
    expect(clampLyricOffset(3.4)).toBe(3);
    expect(clampLyricOffset(3.6)).toBe(4);
    expect(clampLyricOffset(-3.6)).toBe(-4);
    expect(clampLyricOffset(9999.6)).toBe(10000);
    expect(clampLyricOffset(-9999.6)).toBe(-10000);
  });

  it("normalises non-finite input to 0", () => {
    expect(clampLyricOffset(Number.NaN)).toBe(0);
    expect(clampLyricOffset(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampLyricOffset(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampLyricOffset(Number.NaN as number)).toBe(0);
  });

  it("never returns negative zero", () => {
    const value = clampLyricOffset(-0);
    expect(Object.is(value, -0)).toBe(false);
    expect(value).toBe(0);
  });
});

describe("stepLyricOffset", () => {
  it("steps by ±200 and ±500", () => {
    expect(stepLyricOffset(0, "small-up")).toBe(200);
    expect(stepLyricOffset(0, "small-down")).toBe(-200);
    expect(stepLyricOffset(0, "large-up")).toBe(500);
    expect(stepLyricOffset(0, "large-down")).toBe(-500);
    expect(stepLyricOffset(1200, "small-down")).toBe(1000);
    expect(stepLyricOffset(-1200, "large-up")).toBe(-700);
  });

  it("saturates at the bounds without overflowing", () => {
    expect(stepLyricOffset(9900, "small-up")).toBe(10000);
    expect(stepLyricOffset(9950, "large-up")).toBe(10000);
    expect(stepLyricOffset(10000, "small-up")).toBe(10000);
    expect(stepLyricOffset(10000, "large-up")).toBe(10000);
    expect(stepLyricOffset(-9900, "small-down")).toBe(-10000);
    expect(stepLyricOffset(-10000, "large-down")).toBe(-10000);
  });

  it("normalises a bad current value before stepping", () => {
    expect(stepLyricOffset(Number.NaN, "small-up")).toBe(200);
    expect(stepLyricOffset(Number.POSITIVE_INFINITY, "large-down")).toBe(-500);
  });
});

describe("effectivePositionMs", () => {
  it("adds the offset to the raw position", () => {
    expect(effectivePositionMs(1000, 0)).toBe(1000);
    expect(effectivePositionMs(1000, 500)).toBe(1500);
    expect(effectivePositionMs(1000, -500)).toBe(500);
  });

  it("floors negative results at 0", () => {
    expect(effectivePositionMs(100, -500)).toBe(0);
    expect(effectivePositionMs(0, -10000)).toBe(0);
    expect(effectivePositionMs(-200, 0)).toBe(0);
  });

  it("normalises non-finite inputs to 0 instead of leaking NaN", () => {
    expect(effectivePositionMs(Number.NaN, 500)).toBe(500);
    expect(effectivePositionMs(1000, Number.NaN)).toBe(1000);
    expect(effectivePositionMs(Number.NaN, Number.NaN)).toBe(0);
    expect(effectivePositionMs(Number.POSITIVE_INFINITY, 0)).toBe(0);
  });

  it("clamps the offset term to ±10000", () => {
    expect(effectivePositionMs(1000, 20000)).toBe(11000);
    expect(effectivePositionMs(30000, -20000)).toBe(20000);
  });
});

describe("formatLyricOffset", () => {
  it("renders a signed label", () => {
    expect(formatLyricOffset(1200)).toBe("+1200ms");
    expect(formatLyricOffset(-200)).toBe("-200ms");
    expect(formatLyricOffset(0)).toBe("0ms");
    expect(formatLyricOffset(Number.NaN)).toBe("0ms");
  });
});

describe("loadLyricOffset", () => {
  it("reads a stored value", () => {
    const storage = fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "1200" });
    expect(loadLyricOffset(storage)).toBe(1200);
  });

  it("returns 0 when the key is missing", () => {
    expect(loadLyricOffset(fakeStorage())).toBe(0);
  });

  it("returns 0 for broken values", () => {
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "abc" }))).toBe(0);
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "" }))).toBe(0);
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "  " }))).toBe(0);
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "NaN" }))).toBe(0);
  });

  it("clamps out-of-range stored values", () => {
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "999999" }))).toBe(10000);
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "-999999" }))).toBe(-10000);
  });

  it("trims and rounds stored values", () => {
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: " 1200 " }))).toBe(1200);
    expect(loadLyricOffset(fakeStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "1200.6" }))).toBe(1201);
  });

  it("returns 0 when the storage read throws", () => {
    const throwing = {
      getItem: (): string | null => {
        throw new Error("denied");
      },
    };
    expect(loadLyricOffset(throwing)).toBe(0);
  });
});

describe("saveLyricOffset", () => {
  it("stores the clamped value and returns it", () => {
    const storage = fakeStorage();
    expect(saveLyricOffset(1200, storage)).toBe(1200);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("1200");
  });

  it("clamps before storing", () => {
    const storage = fakeStorage();
    saveLyricOffset(99999, storage);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("10000");
    saveLyricOffset(Number.NaN, storage);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("0");
    saveLyricOffset(-1234.6, storage);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("-1235");
  });

  it("returns the clamped value even when the write throws", () => {
    const throwing = {
      setItem: (): void => {
        throw new Error("quota");
      },
    };
    expect(saveLyricOffset(750, throwing)).toBe(750);
  });

  it("round-trips through load", () => {
    const storage = fakeStorage();
    const saved = saveLyricOffset(-430, storage);
    expect(loadLyricOffset(storage)).toBe(saved);
  });
});
