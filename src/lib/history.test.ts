import { describe, expect, it } from "vitest";
import { DEMO_TRACKS } from "./demo";
import {
  buildDemoHistoryEntries,
  buildDemoRankItems,
  dedupeTracksById,
  filterHistoryEntries,
  filterRankItems,
  formatPlayedAt,
  resolveHistoryDateBounds,
} from "./history";

describe("history helpers", () => {
  const fixedNow = new Date(2026, 11, 30, 14, 30, 0);

  it("computes local calendar bounds for today, week, month, and all", () => {
    expect(resolveHistoryDateBounds("all", fixedNow)).toEqual({ fromMs: null, toMs: null });
    const today = resolveHistoryDateBounds("today", fixedNow);
    expect(today.fromMs).toBe(new Date(2026, 11, 30, 0, 0, 0).getTime());
    expect(today.toMs).toBe(new Date(2026, 11, 31, 0, 0, 0).getTime());

    const week = resolveHistoryDateBounds("week", fixedNow);
    expect(week.fromMs).toBe(new Date(2026, 11, 24, 0, 0, 0).getTime());
    expect(week.toMs).toBe(today.toMs);

    const month = resolveHistoryDateBounds("month", fixedNow);
    expect(month.fromMs).toBe(new Date(2026, 11, 1, 0, 0, 0).getTime());
  });

  it("filters history entries by date range and keyword", () => {
    const entries = buildDemoHistoryEntries(DEMO_TRACKS, fixedNow.getTime());
    const todayItems = filterHistoryEntries(entries, "today", "", fixedNow);
    expect(todayItems.length).toBe(4);

    const weekItems = filterHistoryEntries(entries, "week", "", fixedNow);
    expect(weekItems.length).toBe(6);

    const monthItems = filterHistoryEntries(entries, "month", "", fixedNow);
    expect(monthItems.length).toBe(8);

    const kw = filterHistoryEntries(entries, "all", DEMO_TRACKS[0]!.title.slice(0, 6), fixedNow);
    expect(kw.some((e) => e.track.id === DEMO_TRACKS[0]!.id)).toBe(true);
  });

  it("formats relative and calendar timestamps in natural Chinese", () => {
    const nowMs = fixedNow.getTime();
    expect(formatPlayedAt(0, fixedNow)).toBe("近期播放");
    expect(formatPlayedAt(nowMs - 20_000, fixedNow)).toBe("刚刚");
    expect(formatPlayedAt(nowMs - 15 * 60_000, fixedNow)).toBe("15 分钟前");
    expect(formatPlayedAt(new Date(2026, 11, 30, 9, 5, 0).getTime(), fixedNow)).toBe("今天 09:05");
    expect(formatPlayedAt(new Date(2026, 11, 29, 22, 15, 0).getTime(), fixedNow)).toBe("昨天 22:15");
    expect(formatPlayedAt(new Date(2026, 11, 20, 8, 3, 0).getTime(), fixedNow)).toBe("12-20 08:03");
  });

  it("deduplicates tracks and filters rank items cleanly", () => {
    const dup = [DEMO_TRACKS[0]!, DEMO_TRACKS[1]!, DEMO_TRACKS[0]!];
    expect(dedupeTracksById(dup).map((t) => t.id)).toEqual([DEMO_TRACKS[0]!.id, DEMO_TRACKS[1]!.id]);

    const rank = buildDemoRankItems(DEMO_TRACKS);
    expect(rank[0]!.rank).toBe(1);
    expect(rank[0]!.score).toBe(100);
    expect(filterRankItems(rank, DEMO_TRACKS[0]!.title).length).toBeGreaterThanOrEqual(1);
  });

  it("matches history and rank keywords across traditional/simplified and romaji", () => {
    const entries = buildDemoHistoryEntries(DEMO_TRACKS, fixedNow.getTime());
    // DEMO_TRACKS[0] = "La Vaguelette（轻涟）" — traditional query hits it.
    const trad = filterHistoryEntries(entries, "all", "La Vaguelette（輕漣）", fixedNow);
    expect(trad.some((e) => e.track.id === DEMO_TRACKS[0]!.id)).toBe(true);
    // Case-insensitive latin query still works.
    const latin = filterHistoryEntries(entries, "all", "vaguelette", fixedNow);
    expect(latin.length).toBeGreaterThanOrEqual(1);

    const rank = buildDemoRankItems(DEMO_TRACKS);
    expect(filterRankItems(rank, "輕漣").some((r) => r.track.id === DEMO_TRACKS[0]!.id)).toBe(true);

    const kanaEntry = {
      ...entries[0]!,
      id: 99,
      track: { ...DEMO_TRACKS[0]!, id: 99, title: "きらきら星", artist: "Aimer", album: "星" },
    };
    expect(filterHistoryEntries([kanaEntry], "all", "kirakira", fixedNow)).toHaveLength(1);
    expect(filterRankItems([{ rank: 1, play_count: 9, score: 100, track: kanaEntry.track }], "hoshi")).toEqual([]);
    expect(filterRankItems([{ rank: 1, play_count: 9, score: 100, track: { ...kanaEntry.track, title: "ほし" } }], "hoshi")).toHaveLength(1);
  });
});
