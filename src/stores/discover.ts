import { create } from "zustand";
import { DEMO_PLAYLISTS, DEMO_TRACKS } from "../lib/demo";
import { isTauri } from "../lib/env";
import type { Playlist, ToplistDetail, ToplistEntry } from "../lib/models";
import {
  loadDailyRecommendResource,
  loadToplistDetail as loadToplistDetailRemote,
  loadToplists as loadToplistsRemote,
} from "../services/discover";

export interface DiscoverState {
  dailyPlaylists: Playlist[];
  dailyLoading: boolean;
  dailyError: string | null;
  toplists: ToplistEntry[];
  toplistsLoading: boolean;
  toplistsError: string | null;
  toplistDetail: ToplistDetail | null;
  toplistDetailLoading: boolean;
  toplistDetailError: string | null;
  loadDailyPlaylists: (force?: boolean) => Promise<void>;
  loadToplists: (force?: boolean) => Promise<void>;
  loadToplistDetail: (id: number) => Promise<void>;
  reset: () => void;
}

/**
 * 演示环境占位榜单。id 用 9_910_xxx 段，刻意与真实榜单 id 区分开——
 * 真实榜单 id 会随改版变化，任何时候都必须运行时从 `toplists` 取，不能写死。
 */
const DEMO_TOPLISTS: ToplistEntry[] = [
  {
    id: 9_910_001,
    name: "飙升榜",
    cover_url: DEMO_PLAYLISTS[1]?.cover_url ?? "",
    update_frequency: "每天更新",
    track_count: 100,
    play_count: 12_345_678,
    preview_tracks: DEMO_TRACKS.slice(0, 3),
  },
  {
    id: 9_910_002,
    name: "新歌榜",
    cover_url: DEMO_PLAYLISTS[2]?.cover_url ?? "",
    update_frequency: "每天更新",
    track_count: 100,
    play_count: 8_765_432,
    preview_tracks: DEMO_TRACKS.slice(3, 6),
  },
  {
    id: 9_910_003,
    name: "热歌榜",
    cover_url: DEMO_PLAYLISTS[3]?.cover_url ?? "",
    update_frequency: "每周更新",
    track_count: 200,
    play_count: 23_456_789,
    preview_tracks: DEMO_TRACKS.slice(6, 9),
  },
];

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function demoToplistDetail(id: number): ToplistDetail | null {
  const entry = DEMO_TOPLISTS.find((t) => t.id === id);
  if (!entry) return null;
  return {
    id: entry.id,
    name: entry.name,
    cover_url: entry.cover_url,
    update_frequency: entry.update_frequency,
    description: `${entry.name} · 演示占位数据，连接桌面端后读取真实榜单`,
    track_count: entry.track_count,
    play_count: entry.play_count,
    tracks: entry.preview_tracks,
  };
}

// 每个资源一条单调递增的请求代次：慢请求后到时直接丢弃，不让旧响应盖掉新结果。
let dailySeq = 0;
let toplistsSeq = 0;
let toplistDetailSeq = 0;

export const useDiscoverStore = create<DiscoverState>((set, get) => ({
  dailyPlaylists: [],
  dailyLoading: false,
  dailyError: null,
  toplists: [],
  toplistsLoading: false,
  toplistsError: null,
  toplistDetail: null,
  toplistDetailLoading: false,
  toplistDetailError: null,

  loadDailyPlaylists: async (force = false) => {
    const s = get();
    // 无 force 时：已有数据直接复用；正在请求中也不重复发。
    if (!force && s.dailyPlaylists.length > 0) return;
    if (!force && s.dailyLoading) return;
    const seq = (dailySeq += 1);
    set({ dailyLoading: true, dailyError: null });
    if (!isTauri()) {
      set({
        dailyPlaylists: DEMO_PLAYLISTS.map((p) => ({ ...p })),
        dailyLoading: false,
        dailyError: null,
      });
      return;
    }
    try {
      const playlists = await loadDailyRecommendResource();
      if (seq !== dailySeq) return;
      set({
        dailyPlaylists: Array.isArray(playlists) ? playlists : [],
        dailyLoading: false,
        dailyError: null,
      });
    } catch (err) {
      if (seq !== dailySeq) return;
      set({ dailyLoading: false, dailyError: errorText(err, "无法读取推荐歌单") });
    }
  },

  loadToplists: async (force = false) => {
    const s = get();
    if (!force && s.toplists.length > 0) return;
    if (!force && s.toplistsLoading) return;
    const seq = (toplistsSeq += 1);
    set({ toplistsLoading: true, toplistsError: null });
    if (!isTauri()) {
      set({
        toplists: DEMO_TOPLISTS.map((t) => ({ ...t, preview_tracks: t.preview_tracks.slice() })),
        toplistsLoading: false,
        toplistsError: null,
      });
      return;
    }
    try {
      const toplists = await loadToplistsRemote();
      if (seq !== toplistsSeq) return;
      set({
        toplists: Array.isArray(toplists) ? toplists : [],
        toplistsLoading: false,
        toplistsError: null,
      });
    } catch (err) {
      if (seq !== toplistsSeq) return;
      set({ toplistsLoading: false, toplistsError: errorText(err, "无法读取榜单列表") });
    }
  },

  loadToplistDetail: async (id) => {
    const seq = (toplistDetailSeq += 1);
    if (!Number.isInteger(id) || id <= 0) {
      set({
        toplistDetail: null,
        toplistDetailLoading: false,
        toplistDetailError: `榜单 ID 无效：需要正整数（收到 ${String(id)}）`,
      });
      return;
    }
    // 换榜单时先清空上一份详情，避免标题与曲目张冠李戴。
    set({ toplistDetail: null, toplistDetailLoading: true, toplistDetailError: null });
    if (!isTauri()) {
      const detail = demoToplistDetail(id);
      set({
        toplistDetail: detail,
        toplistDetailLoading: false,
        toplistDetailError: detail ? null : "演示环境未找到该榜单",
      });
      return;
    }
    try {
      const detail = await loadToplistDetailRemote(id);
      if (seq !== toplistDetailSeq) return;
      set({ toplistDetail: detail, toplistDetailLoading: false, toplistDetailError: null });
    } catch (err) {
      if (seq !== toplistDetailSeq) return;
      set({
        toplistDetail: null,
        toplistDetailLoading: false,
        toplistDetailError: errorText(err, "无法读取榜单详情"),
      });
    }
  },

  reset: () => {
    // 递增代次让所有在飞请求过期，之后再不会写回旧数据。
    dailySeq += 1;
    toplistsSeq += 1;
    toplistDetailSeq += 1;
    set({
      dailyPlaylists: [],
      dailyLoading: false,
      dailyError: null,
      toplists: [],
      toplistsLoading: false,
      toplistsError: null,
      toplistDetail: null,
      toplistDetailLoading: false,
      toplistDetailError: null,
    });
  },
}));
