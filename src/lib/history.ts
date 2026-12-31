import type { PlayHistoryEntry, PlayRecordRankItem, Track } from "./models";
import { matchesAnyNormalizedField } from "./searchNormalize";

export type HistoryDateFilter = "all" | "today" | "week" | "month";
export type HistoryTab = "cloud" | "rank" | "local";
export type RankPeriod = "week" | "all";

export const HISTORY_DATE_FILTERS: { id: HistoryDateFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "today", label: "今日" },
  { id: "week", label: "近 7 天" },
  { id: "month", label: "近 30 天" },
];

export interface HistoryRangeBounds {
  fromMs: number | null;
  toMs: number | null;
}

/**
 * Compute local calendar-day `[fromMs, toMs)` bounds for history filtering.
 * - `all`: unbounded
 * - `today`: local 00:00 today .. tomorrow 00:00
 * - `week`: last 7 local calendar days including today
 * - `month`: last 30 local calendar days including today
 */
export function resolveHistoryDateBounds(
  filter: HistoryDateFilter,
  now: Date = new Date()
): HistoryRangeBounds {
  if (filter === "all") {
    return { fromMs: null, toMs: null };
  }
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (filter === "today") {
    return { fromMs: startOfToday.getTime(), toMs: endOfToday.getTime() };
  }
  const daysBack = filter === "week" ? 6 : 29;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  return { fromMs: from.getTime(), toMs: endOfToday.getTime() };
}

export function filterHistoryEntries(
  entries: PlayHistoryEntry[],
  filter: HistoryDateFilter,
  keyword: string,
  now: Date = new Date()
): PlayHistoryEntry[] {
  const { fromMs, toMs } = resolveHistoryDateBounds(filter, now);
  const hasQuery = keyword.trim().length > 0;
  return entries.filter((entry) => {
    if (fromMs !== null && entry.played_at_ms > 0 && entry.played_at_ms < fromMs) {
      return false;
    }
    if (toMs !== null && entry.played_at_ms > 0 && entry.played_at_ms >= toMs) {
      return false;
    }
    if (hasQuery) {
      const hit = matchesAnyNormalizedField(
        [entry.track.title, entry.track.artist, entry.track.album],
        keyword
      );
      if (!hit) return false;
    }
    return true;
  });
}

export function filterRankItems(
  items: PlayRecordRankItem[],
  keyword: string
): PlayRecordRankItem[] {
  if (!keyword.trim()) return items;
  return items.filter((item) =>
    matchesAnyNormalizedField([item.track.title, item.track.artist, item.track.album], keyword)
  );
}

/** Format a played timestamp into compact natural Chinese (e.g. "刚刚", "12 分钟前", "昨天 22:15", "12-28 18:05"). */
export function formatPlayedAt(playedAtMs: number, now: Date = new Date()): string {
  if (!Number.isFinite(playedAtMs) || playedAtMs <= 0) return "近期播放";
  const nowMs = now.getTime();
  const diffMs = Math.max(0, nowMs - playedAtMs);
  if (diffMs < 60_000) return "刚刚";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;

  const d = new Date(playedAtMs);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();

  if (playedAtMs >= startToday) {
    return `今天 ${hhmm}`;
  }
  if (playedAtMs >= startYesterday) {
    return `昨天 ${hhmm}`;
  }
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  if (d.getFullYear() === now.getFullYear()) {
    return `${mm}-${dd} ${hhmm}`;
  }
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function dedupeTracksById(tracks: Track[]): Track[] {
  const seen = new Set<number>();
  const out: Track[] = [];
  for (const t of tracks) {
    if (t.id <= 0 || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

export function buildDemoHistoryEntries(tracks: Track[], nowMs: number = Date.now()): PlayHistoryEntry[] {
  const offsetsMin = [4, 22, 58, 190, 1440 + 40, 1440 * 3 + 120, 1440 * 9, 1440 * 21];
  return tracks.slice(0, offsetsMin.length).map((track, idx) => ({
    id: idx + 1,
    track,
    played_at_ms: nowMs - offsetsMin[idx]! * 60_000,
    played_secs: Math.round((track.duration_ms || 180_000) / 1000),
    completed: idx % 3 !== 2,
    source: "cloud",
  }));
}

export function buildDemoRankItems(tracks: Track[]): PlayRecordRankItem[] {
  const counts = [42, 35, 29, 24, 19, 16, 13, 10];
  return tracks.slice(0, counts.length).map((track, idx) => ({
    rank: idx + 1,
    play_count: counts[idx]!,
    score: Math.max(18, Math.round((counts[idx]! / counts[0]!) * 100)),
    track,
  }));
}
