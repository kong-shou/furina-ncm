import { describe, expect, it } from "vitest";
import {
  clearSearchNormalizeCaches,
  fullWidthToHalfWidth,
  kanaToRomaji,
  katakanaToHiragana,
  matchesAnyNormalizedField,
  matchesNormalizedQuery,
  normalizeSearchText,
  searchNormalizeCacheSizes,
  simplifyChinese,
} from "./searchNormalize";

describe("searchNormalize · 归一化基础", () => {
  it("converts full-width ASCII / space to half-width and folds case", () => {
    expect(fullWidthToHalfWidth("ＡＢＣ　１２３！")).toBe("ABC 123!");
    expect(normalizeSearchText("ＳＡＫＵＲＡ")).toBe("sakura");
    expect(normalizeSearchText("  HosHi  ")).toBe("  hoshi  ");
  });

  it("maps Traditional Chinese to Simplified in both directions of matching", () => {
    expect(simplifyChinese("愛戀夢時光")).toBe("爱恋梦时光");
    expect(simplifyChinese("聲樂風雲")).toBe("声乐风云");
    expect(simplifyChinese("這就是愛")).toBe("这就是爱");
    expect(simplifyChinese("爱恋梦时光")).toBe("爱恋梦时光");
    expect(simplifyChinese("星辰大海")).toBe("星辰大海");

    // Traditional query hits simplified title / artist.
    expect(matchesNormalizedQuery("星夜独舞", "星夜獨舞")).toBe(true);
    expect(matchesNormalizedQuery("声乐与梦想", "聲樂與夢想")).toBe(true);
    expect(matchesNormalizedQuery("风起时", "風起時")).toBe(true);
    // Simplified query hits traditional metadata.
    expect(matchesNormalizedQuery("風起時", "风起时")).toBe(true);
    expect(matchesNormalizedQuery("愛してる", "爱してる")).toBe(true);
  });

  it("folds Katakana to Hiragana so both scripts match each other", () => {
    expect(katakanaToHiragana("キラキラ")).toBe("きらきら");
    expect(katakanaToHiragana("サクラ")).toBe("さくら");
    expect(matchesNormalizedQuery("さくら", "サクラ")).toBe(true);
    expect(matchesNormalizedQuery("サクラ", "さくら")).toBe(true);
    expect(matchesNormalizedQuery("キラキラ", "きらきら")).toBe(true);
  });

  it("transliterates kana with Hepburn romaji rules", () => {
    expect(kanaToRomaji("ほし")).toBe("hoshi");
    expect(kanaToRomaji("きらきら")).toBe("kirakira");
    expect(kanaToRomaji("さくら")).toBe("sakura");
    expect(kanaToRomaji("ホシ")).toBe("hoshi");
    expect(kanaToRomaji("きょう")).toBe("kyou");
    expect(kanaToRomaji("がっこう")).toBe("gakkou");
    expect(kanaToRomaji("しゃしん")).toBe("shashin");
    expect(kanaToRomaji("ラーメン")).toBe("raamen");
    expect(kanaToRomaji("ちぇん")).toBe("chen");
  });
});

describe("searchNormalize · 罗马音 / 多字段匹配", () => {
  it("matches romaji queries against hiragana and katakana titles", () => {
    expect(matchesNormalizedQuery("ほし", "hoshi")).toBe(true);
    expect(matchesNormalizedQuery("星のホシ", "hoshi")).toBe(true);
    expect(matchesNormalizedQuery("きらきら", "kirakira")).toBe(true);
    expect(matchesNormalizedQuery("キラキラ", "kirakira")).toBe(true);
    expect(matchesNormalizedQuery("さくら", "sakura")).toBe(true);
    expect(matchesNormalizedQuery("サクラ", "sakura")).toBe(true);
    // Long vowels / ou are relaxed.
    expect(matchesNormalizedQuery("とうきょう", "tokyo")).toBe(true);
    expect(matchesNormalizedQuery("ラーメン", "ramen")).toBe(true);
    // Spaced romaji matches compact kana.
    expect(matchesNormalizedQuery("きらきら", "kira kira")).toBe(true);
    // Kana query hits latin titles.
    expect(matchesNormalizedQuery("Sakura", "さくら")).toBe(true);
    expect(matchesNormalizedQuery("Kirakira", "きらきら")).toBe(true);
  });

  it("rejects unrelated text and handles blank queries", () => {
    expect(matchesNormalizedQuery("ほし", "sakura")).toBe(false);
    expect(matchesNormalizedQuery("", "hoshi")).toBe(false);
    expect(matchesNormalizedQuery("anything", "   ")).toBe(true);
    expect(matchesNormalizedQuery("anything", "")).toBe(true);
  });

  it("matches across multiple fields (title / artist / album)", () => {
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "daydream"], "hoshi")).toBe(false);
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "daydream"], "aimer")).toBe(true);
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "daydream"], "AIMER")).toBe(true);
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "夢幻"], "梦幻")).toBe(true);
    expect(matchesAnyNormalizedField([null, undefined, "キラキラ"], "kira")).toBe(true);
    expect(matchesAnyNormalizedField(["foo", "bar"], "")).toBe(true);
    expect(matchesAnyNormalizedField(["foo", "bar"], "baz")).toBe(false);
  });
});

describe("searchNormalize · 归一化缓存", () => {
  it("returns identical results on cache hits and reuses prepared queries across calls", () => {
    clearSearchNormalizeCaches();
    const raw = "星のキラキラ　ＡＩＭＥＲ";
    const first = normalizeSearchText(raw);
    const second = normalizeSearchText(raw);
    expect(second).toBe(first);
    expect(first).toBe("星のきらきら aimer");
    expect(searchNormalizeCacheSizes().normalize).toBe(1);
    // Empty input stays uncached/empty.
    expect(normalizeSearchText("")).toBe("");
    expect(searchNormalizeCacheSizes().normalize).toBe(1);

    // Same query across many fields must hit the prepared-query cache (size 1).
    const fields = ["星の光", "Aimer", "daydream", "キラキラ", "さくら"];
    const before = fields.map((f) => matchesNormalizedQuery(f, "kira"));
    const after = fields.map((f) => matchesNormalizedQuery(f, "kira"));
    expect(after).toEqual(before);
    expect(searchNormalizeCacheSizes().query).toBe(1);

    // Mixed-script / romaji / traditional queries keep exact parity after warm cache.
    expect(matchesNormalizedQuery("Sakura", "さくら")).toBe(true);
    expect(matchesNormalizedQuery("風起時", "风起时")).toBe(true);
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "daydream"], "hoshi")).toBe(false);
    expect(matchesAnyNormalizedField(["星の光", "Aimer", "daydream"], "hoshi")).toBe(false);
  });

  it("bounds the query cache and stays correct after eviction", () => {
    clearSearchNormalizeCaches();
    for (let i = 0; i < 200; i += 1) {
      matchesNormalizedQuery("星の光", `query-${i}`);
    }
    const sizes = searchNormalizeCacheSizes();
    expect(sizes.query).toBeLessThanOrEqual(64);
    // Evicted query still evaluates correctly.
    expect(matchesNormalizedQuery("星の光", "query-0")).toBe(false);
    expect(matchesNormalizedQuery("query-0", "query-0")).toBe(true);
  });
});