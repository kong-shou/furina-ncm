import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { DEMO_TRACKS } from "../lib/demo";
import { isTauri } from "../lib/env";
import {
  buildDemoHistoryEntries,
  buildDemoRankItems,
  resolveHistoryDateBounds,
  type HistoryDateFilter,
  type HistoryTab,
  type RankPeriod,
} from "../lib/history";
import type {
  PlayHistoryEntry,
  PlayHistoryPage,
  PlayRecordRankItem,
  PlayRecordRankPage,
} from "../lib/models";

interface HistoryState {
  activeTab: HistoryTab;
  dateFilter: HistoryDateFilter;
  rankPeriod: RankPeriod;
  keyword: string;
  cloudEntries: PlayHistoryEntry[];
  cloudLoaded: boolean;
  cloudLoading: boolean;
  cloudError: string | null;
  localEntries: PlayHistoryEntry[];
  localTotal: number;
  localLoaded: boolean;
  localLoading: boolean;
  localError: string | null;
  rankItems: PlayRecordRankItem[];
  rankLoadedPeriod: RankPeriod | null;
  rankLoading: boolean;
  rankError: string | null;
  setActiveTab: (tab: HistoryTab) => void;
  setDateFilter: (filter: HistoryDateFilter) => void;
  setRankPeriod: (period: RankPeriod) => void;
  setKeyword: (keyword: string) => void;
  loadCloudRecent: (force?: boolean) => Promise<void>;
  loadLocalHistory: () => Promise<void>;
  loadPlayRecord: (period?: RankPeriod, force?: boolean) => Promise<void>;
  deleteLocalEntry: (entryId: number) => Promise<boolean>;
  clearLocalHistory: () => Promise<number>;
  syncTrackLike: (trackId: number, liked: boolean) => void;
  resetAccountData: () => void;
}

const DESKTOP = isTauri();

// Monotonic request ids: rapid keyword / date-filter / rank-period switches can
// resolve out of order. Only the newest request is allowed to write state.
let cloudRequestId = 0;
let localHistoryRequestId = 0;
let rankRequestId = 0;
let rankInflightPeriod: RankPeriod | null = null;

export const useHistoryStore = create<HistoryState>((set, get) => ({
  activeTab: "cloud",
  dateFilter: "all",
  rankPeriod: "week",
  keyword: "",
  cloudEntries: DESKTOP ? [] : buildDemoHistoryEntries(DEMO_TRACKS),
  cloudLoaded: !DESKTOP,
  cloudLoading: false,
  cloudError: null,
  localEntries: DESKTOP
    ? []
    : buildDemoHistoryEntries(DEMO_TRACKS.slice(2)).map((e) => ({ ...e, source: "local" })),
  localTotal: DESKTOP ? 0 : 8,
  localLoaded: !DESKTOP,
  localLoading: false,
  localError: null,
  rankItems: DESKTOP ? [] : buildDemoRankItems(DEMO_TRACKS),
  rankLoadedPeriod: DESKTOP ? null : "week",
  rankLoading: false,
  rankError: null,

  setActiveTab: (activeTab) => set({ activeTab }),
  setDateFilter: (dateFilter) => set({ dateFilter }),
  setRankPeriod: (rankPeriod) => set({ rankPeriod }),
  setKeyword: (keyword) => set({ keyword }),

  loadCloudRecent: async (force = false) => {
    if (!isTauri()) {
      set({
        cloudEntries: buildDemoHistoryEntries(DEMO_TRACKS),
        cloudLoaded: true,
        cloudLoading: false,
        cloudError: null,
      });
      return;
    }
    const s = get();
    if (s.cloudLoading) return;
    if (!force && s.cloudLoaded) return;
    const requestId = (cloudRequestId += 1);
    set({ cloudLoading: true, cloudError: null });
    try {
      const page = await invoke<PlayHistoryPage>("history_cloud_recent", {
        limit: 300,
        fromMs: null,
        toMs: null,
        keyword: null,
      });
      if (requestId !== cloudRequestId) return;
      set({
        cloudEntries: page.items,
        cloudLoaded: true,
        cloudLoading: false,
        cloudError: null,
      });
    } catch (err) {
      if (requestId !== cloudRequestId) return;
      set({
        cloudLoading: false,
        cloudError: typeof err === "string" ? err : "获取云端最近播放失败",
      });
    }
  },

  loadLocalHistory: async () => {
    if (!isTauri()) {
      set({
        localLoaded: true,
        localLoading: false,
        localError: null,
      });
      return;
    }
    const requestId = (localHistoryRequestId += 1);
    const { dateFilter, keyword } = get();
    const { fromMs, toMs } = resolveHistoryDateBounds(dateFilter);
    set({ localLoading: true, localError: null });
    try {
      const page = await invoke<PlayHistoryPage>("history_local_list", {
        fromMs,
        toMs,
        keyword: keyword.trim() || null,
        limit: 500,
        offset: 0,
      });
      if (requestId !== localHistoryRequestId) return;
      set({
        localEntries: page.items,
        localTotal: page.total,
        localLoaded: true,
        localLoading: false,
        localError: null,
      });
    } catch (err) {
      if (requestId !== localHistoryRequestId) return;
      set({
        localLoading: false,
        localError: typeof err === "string" ? err : "读取本机播放历史失败",
      });
    }
  },

  loadPlayRecord: async (periodArg, force = false) => {
    const period = periodArg ?? get().rankPeriod;
    if (!isTauri()) {
      const base =
        period === "all" ? [...DEMO_TRACKS].reverse() : DEMO_TRACKS;
      set({
        rankPeriod: period,
        rankItems: buildDemoRankItems(base),
        rankLoadedPeriod: period,
        rankLoading: false,
        rankError: null,
      });
      return;
    }
    const s = get();
    // True duplicate of the in-flight request (same period, still displayed):
    // keep it without spawning a second IPC call.
    if (!force && s.rankLoading && rankInflightPeriod === period && s.rankPeriod === period) {
      return;
    }
    const requestId = (rankRequestId += 1);
    if (!force && s.rankLoadedPeriod === period && s.rankItems.length > 0) {
      // Switching back to a cached period must also invalidate any older
      // in-flight response so it cannot overwrite the cached items later.
      set({
        rankPeriod: period,
        rankLoading: rankInflightPeriod === period ? s.rankLoading : false,
        rankError: null,
      });
      return;
    }
    rankInflightPeriod = period;
    set({ rankPeriod: period, rankLoading: true, rankError: null });
    try {
      const page = await invoke<PlayRecordRankPage>("history_play_record", {
        period,
      });
      if (requestId !== rankRequestId) return;
      rankInflightPeriod = null;
      set({
        rankItems: page.items,
        rankLoadedPeriod: period,
        rankLoading: false,
        rankError: null,
      });
    } catch (err) {
      if (requestId !== rankRequestId) return;
      rankInflightPeriod = null;
      set({
        rankLoading: false,
        rankError: typeof err === "string" ? err : "获取云端听歌排行失败",
      });
    }
  },

  deleteLocalEntry: async (entryId) => {
    if (!isTauri()) {
      set((s) => {
        const next = s.localEntries.filter((e) => e.id !== entryId);
        return { localEntries: next, localTotal: next.length };
      });
      return true;
    }
    try {
      const ok = await invoke<boolean>("history_local_delete", { entryId });
      if (ok) {
        set((s) => ({
          localEntries: s.localEntries.filter((e) => e.id !== entryId),
          localTotal: Math.max(0, s.localTotal - 1),
        }));
      }
      return ok;
    } catch {
      return false;
    }
  },

  clearLocalHistory: async () => {
    if (!isTauri()) {
      const count = get().localEntries.length;
      set({ localEntries: [], localTotal: 0 });
      return count;
    }
    localHistoryRequestId += 1;
    set({ localLoading: false });
    try {
      const removed = await invoke<number>("history_local_clear");
      set({ localEntries: [], localTotal: 0 });
      return removed;
    } catch {
      return 0;
    }
  },

  syncTrackLike: (trackId, liked) => {
    set((s) => ({
      cloudEntries: s.cloudEntries.map((e) =>
        e.track.id === trackId ? { ...e, track: { ...e.track, liked } } : e
      ),
      localEntries: s.localEntries.map((e) =>
        e.track.id === trackId ? { ...e, track: { ...e.track, liked } } : e
      ),
      rankItems: s.rankItems.map((item) =>
        item.track.id === trackId ? { ...item, track: { ...item.track, liked } } : item
      ),
    }));
  },

  resetAccountData: () => {
    if (!isTauri()) return;
    // Invalidate every in-flight account-scoped request so a late response from
    // the previous account can never repopulate the UI after logout/switch.
    cloudRequestId += 1;
    localHistoryRequestId += 1;
    rankRequestId += 1;
    rankInflightPeriod = null;
    set({
      cloudEntries: [],
      cloudLoaded: false,
      cloudLoading: false,
      cloudError: null,
      localLoading: false,
      rankItems: [],
      rankLoadedPeriod: null,
      rankLoading: false,
      rankError: null,
    });
  },
}));
