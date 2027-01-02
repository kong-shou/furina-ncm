/**
 * 「发现」数据层薄封装：每日推荐歌单 / 榜单 / 相似歌曲。
 * 与 `services/playlist.ts` 一致，只做参数校验 + invoke，不持有状态。
 */
import { invoke } from "@tauri-apps/api/core";
import type { Playlist, ToplistDetail, ToplistEntry, Track } from "../lib/models";

/** 相似歌曲单次上限（Rust 侧夹在 1..50）。 */
export const SIMI_SONGS_LIMIT_MAX = 50;
export const SIMI_SONGS_LIMIT_DEFAULT = 30;

function requirePositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} 无效：需要正整数（收到 ${String(value)}）`);
  }
  return value;
}

function clampLimit(limit: number): number {
  const n = Math.trunc(limit);
  if (!Number.isFinite(n) || n <= 0) return SIMI_SONGS_LIMIT_DEFAULT;
  return Math.min(SIMI_SONGS_LIMIT_MAX, Math.max(1, n));
}

/** 每日推荐歌单（服务端写死 30 个，无 limit/offset，需登录）。 */
export async function loadDailyRecommendResource(): Promise<Playlist[]> {
  return invoke<Playlist[]>("daily_recommend_resource");
}

/** 榜单列表（一次拿全，`preview_tracks` 为榜单前几首预览）。 */
export async function loadToplists(): Promise<ToplistEntry[]> {
  return invoke<ToplistEntry[]>("toplists");
}

/** 榜单详情。榜单本质就是歌单，`tracks` 与 `PlaylistDetail.tracks` 同构。 */
export async function loadToplistDetail(id: number): Promise<ToplistDetail> {
  const safeId = requirePositiveInt(id, "榜单 ID");
  return invoke<ToplistDetail>("toplist_detail", { id: safeId });
}

/** 相似歌曲（`limit` 夹在 1..50）。 */
export async function loadSimiSongs(songId: number, limit: number = SIMI_SONGS_LIMIT_DEFAULT): Promise<Track[]> {
  const safeSongId = requirePositiveInt(songId, "曲目 ID");
  return invoke<Track[]>("simi_songs", { songId: safeSongId, limit: clampLimit(limit) });
}
