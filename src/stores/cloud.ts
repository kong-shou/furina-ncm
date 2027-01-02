import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import {
  DEMO_CLOUD_TRACKS,
  DEMO_UPLOAD_SAMPLES,
  advanceDemoUploads,
  applyCloudMatch,
  cloudTrackToTrack,
  createDemoCloudPage,
  createDemoCloudUploads,
  createDemoUploadTask,
  demoCloudMatch,
  demoCloudTrackFromUpload,
  demoCloudUsedBytes,
  hasActiveCloudUploads,
} from "../lib/demoCloud";
import { isTauri } from "../lib/env";
import type {
  CloudMatchResult,
  CloudPage,
  CloudTrack,
  CloudUploadTask,
} from "../lib/models";
import { unmatchCloudSong as unmatchCloudSongRemote } from "../services/cloud";
import { useLibraryStore } from "./library";
import { usePlayerStore } from "./player";

export interface CloudState {
  tracks: CloudTrack[];
  count: number;
  usedBytes: number;
  totalBytes: number;
  hasMore: boolean;
  loading: boolean;
  hydrated: boolean;
  error: string | null;
  uploads: CloudUploadTask[];
  /** 列表请求代次：每次新的列表加载/重置都会递增，旧响应据此丢弃。 */
  requestSeq: number;
  /** loadMore 正在请求中。 */
  loadingMore: boolean;
  /** refresh 正在逐页刷新中。 */
  refreshing: boolean;
  /** 下一次 loadMore 使用的服务端 offset。 */
  nextOffset: number;
  /** 上传队列同步/操作错误（不静默吞掉）。 */
  uploadError: string | null;
  /** 加载更多失败的错误（保留已有列表与分页游标以便重试）。 */
  loadMoreError: string | null;
  hydrate: (force?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  pickAndEnqueue: () => Promise<void>;
  enqueueDemoSamples: (count?: number) => void;
  cancelUpload: (taskId: string) => Promise<void>;
  retryUpload: (taskId: string) => Promise<void>;
  matchCloudTrack: (songId: number, targetSongId: number) => Promise<CloudMatchResult>;
  unmatchCloudSong: (cloudSongId: number) => Promise<boolean>;
  deleteCloudTrack: (songId: number) => Promise<boolean>;
  playCloudTrack: (songId: number) => Promise<void>;
  tickDemo: () => void;
  resetDemo: () => void;
}

function isDesktopLoggedIn(): boolean {
  return isTauri() && useLibraryStore.getState().authStatus === "logged_in";
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function dedupeTracks(tracks: CloudTrack[]): CloudTrack[] {
  const seen = new Set<number>();
  const out: CloudTrack[] = [];
  for (const t of tracks) {
    if (seen.has(t.song_id)) continue;
    seen.add(t.song_id);
    out.push(t);
  }
  return out;
}

function pageOffset(page: CloudPage): number {
  return typeof page.offset === "number" && Number.isFinite(page.offset) ? page.offset : 0;
}

let demoTimer: ReturnType<typeof setInterval> | null = null;
let tauriTimer: ReturnType<typeof setInterval> | null = null;
let demoSampleSeq = 0;

/** 单调递增的请求代次；重置也继续递增，确保旧请求永远过期。 */
let requestSeqCounter = 0;

function nextRequestSeq(): number {
  requestSeqCounter += 1;
  return requestSeqCounter;
}

function stopDemoTimer(): void {
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
  }
}

function ensureDemoTimer(): void {
  if (typeof window === "undefined" || demoTimer !== null) return;
  demoTimer = setInterval(() => {
    useCloudStore.getState().tickDemo();
  }, 700);
}

function syncDemoTimer(uploads: CloudUploadTask[]): void {
  if (hasActiveCloudUploads(uploads)) ensureDemoTimer();
  else stopDemoTimer();
}

function stopTauriTimer(): void {
  if (tauriTimer !== null) {
    clearInterval(tauriTimer);
    tauriTimer = null;
  }
}

async function pollTauriUploads(): Promise<void> {
  const seq = useCloudStore.getState().requestSeq;
  try {
    const prev = useCloudStore.getState().uploads;
    const uploads = await invoke<CloudUploadTask[]>("cloud_upload_list");
    // 已登出 / 已重置 / 已切换到新代次：丢弃这次轮询结果。
    if (!isDesktopLoggedIn() || useCloudStore.getState().requestSeq !== seq) return;
    useCloudStore.setState({ uploads, uploadError: null });
    const newlyDone = uploads.some((u) => {
      if (u.state !== "done") return false;
      const before = prev.find((p) => p.id === u.id);
      return !before || before.state !== "done";
    });
    if (newlyDone) void useCloudStore.getState().refresh();
    if (!hasActiveCloudUploads(uploads)) stopTauriTimer();
  } catch (err) {
    if (!isDesktopLoggedIn() || useCloudStore.getState().requestSeq !== seq) return;
    // 不再静默吞错：暴露 uploadError 并停止轮询，等下一次用户操作/hydrate 重启。
    useCloudStore.setState({ uploadError: errorText(err, "同步上传状态失败") });
    stopTauriTimer();
  }
}

function ensureTauriTimer(): void {
  if (typeof window === "undefined" || tauriTimer !== null) return;
  tauriTimer = setInterval(() => {
    void pollTauriUploads();
  }, 800);
}

function syncTauriTimer(uploads: CloudUploadTask[]): void {
  if (hasActiveCloudUploads(uploads)) ensureTauriTimer();
  else stopTauriTimer();
}

export const useCloudStore = create<CloudState>((set, get) => ({
  tracks: [],
  count: 0,
  usedBytes: 0,
  totalBytes: 0,
  hasMore: false,
  loading: false,
  hydrated: false,
  error: null,
  uploads: [],
  requestSeq: 0,
  loadingMore: false,
  refreshing: false,
  nextOffset: 0,
  uploadError: null,
  loadMoreError: null,

  hydrate: async (force = false) => {
    if (isTauri()) {
      stopDemoTimer();
      if (!isDesktopLoggedIn()) {
        stopTauriTimer();
        const seq = nextRequestSeq();
        set({
          requestSeq: seq,
          tracks: [],
          count: 0,
          usedBytes: 0,
          totalBytes: 0,
          hasMore: false,
          uploads: [],
          loading: false,
          loadingMore: false,
          refreshing: false,
          hydrated: true,
          error: null,
          loadMoreError: null,
          uploadError: null,
          nextOffset: 0,
        });
        return;
      }
      if (get().loading) return;
      const seq = nextRequestSeq();
      set({
        loading: true,
        loadingMore: false,
        refreshing: false,
        error: null,
        loadMoreError: null,
        requestSeq: seq,
      });
      const listPromise = invoke<CloudPage>("cloud_list", { limit: 30, offset: 0 });
      const uploadsPromise = invoke<CloudUploadTask[]>("cloud_upload_list");
      const [listRes, uploadsRes] = await Promise.allSettled([listPromise, uploadsPromise]);
      if (get().requestSeq !== seq) return;
      const uploadError =
        uploadsRes.status === "rejected"
          ? errorText(uploadsRes.reason, "同步上传状态失败")
          : null;
      if (listRes.status === "rejected") {
        set({
          loading: false,
          loadingMore: false,
          hydrated: true,
          error: errorText(listRes.reason, "无法读取音乐云盘"),
          uploadError,
          ...(uploadsRes.status === "fulfilled" ? { uploads: uploadsRes.value } : {}),
        });
        if (uploadsRes.status === "fulfilled") syncTauriTimer(uploadsRes.value);
        return;
      }
      const page = listRes.value;
      const tracks = dedupeTracks(page.tracks);
      const uploads = uploadsRes.status === "fulfilled" ? uploadsRes.value : get().uploads;
      set({
        tracks,
        count: page.count,
        usedBytes: page.used_bytes,
        totalBytes: page.total_bytes,
        hasMore: page.has_more && tracks.length > 0,
        nextOffset: pageOffset(page) + page.tracks.length,
        uploads,
        loading: false,
        loadingMore: false,
        hydrated: true,
        error: null,
        uploadError,
        requestSeq: seq,
      });
      if (uploadsRes.status === "fulfilled") syncTauriTimer(uploads);
      return;
    }

    stopTauriTimer();
    const seq = nextRequestSeq();
    if (get().hydrated && !force) {
      set({ requestSeq: seq });
      syncDemoTimer(get().uploads);
      return;
    }
    const tracks = DEMO_CLOUD_TRACKS.map((t) => ({ ...t }));
    const page = createDemoCloudPage(tracks);
    const uploads = createDemoCloudUploads();
    set({
      requestSeq: seq,
      tracks: page.tracks,
      count: page.count,
      usedBytes: page.used_bytes,
      totalBytes: page.total_bytes,
      hasMore: page.has_more,
      nextOffset: page.offset + page.tracks.length,
      uploads,
      loading: false,
      loadingMore: false,
      refreshing: false,
      hydrated: true,
      error: null,
      loadMoreError: null,
      uploadError: null,
    });
    syncDemoTimer(uploads);
  },

  refresh: async () => {
    if (isTauri()) {
      if (!isDesktopLoggedIn()) {
        set({ error: "请先扫码登录网易云音乐", loading: false, refreshing: false });
        return;
      }
      const seq = nextRequestSeq();
      const hadLoaded = get().tracks.length;
      set({
        refreshing: true,
        loadingMore: false,
        error: null,
        loadMoreError: null,
        requestSeq: seq,
      });
      const pageSize = hadLoaded > 30 ? 100 : 30;
      const need = Math.max(pageSize, hadLoaded);
      const maxPages = Math.ceil(need / pageSize) + 2;
      let offset = 0;
      const all: CloudTrack[] = [];
      let last: CloudPage | null = null;
      let hasMore = true;
      let pages = 0;
      try {
        while (hasMore && all.length < need && pages < maxPages) {
          pages += 1;
          const page = await invoke<CloudPage>("cloud_list", { limit: pageSize, offset });
          if (get().requestSeq !== seq) return;
          last = page;
          all.push(...page.tracks);
          const got = page.tracks.length;
          offset += got;
          hasMore = page.has_more && got > 0;
          if (got === 0) break;
        }
      } catch (err) {
        if (get().requestSeq !== seq) return;
        // 第一页或中途任一页失败：保留旧列表/游标，只暴露错误，不丢已加载数据。
        set({
          refreshing: false,
          loading: false,
          error: errorText(err, "刷新音乐云盘失败"),
        });
        return;
      }
      if (get().requestSeq !== seq) return;
      const deduped = dedupeTracks(all);
      set({
        tracks: deduped,
        count: last ? last.count : get().count,
        usedBytes: last ? last.used_bytes : get().usedBytes,
        totalBytes: last ? last.total_bytes : get().totalBytes,
        hasMore: hasMore && deduped.length > 0,
        nextOffset: offset,
        refreshing: false,
        loading: false,
        error: null,
        loadMoreError: null,
      });
      return;
    }
    const seq = nextRequestSeq();
    set((s) => ({
      requestSeq: seq,
      count: s.tracks.length,
      usedBytes: demoCloudUsedBytes(s.tracks),
      hasMore: false,
      error: null,
      loadMoreError: null,
      refreshing: false,
    }));
  },

  loadMore: async () => {
    const s0 = get();
    if (!s0.hasMore || s0.loading || s0.loadingMore || s0.refreshing) return;
    if (!isDesktopLoggedIn()) return;
    // 同一代次内继续分页；hydrate/refresh/reset 会递增 requestSeq 使本请求过期。
    const seq = s0.requestSeq;
    const offset = s0.nextOffset;
    set({ loadingMore: true, loadMoreError: null });
    try {
      const page = await invoke<CloudPage>("cloud_list", { limit: 30, offset });
      if (get().requestSeq !== seq) return;
      set((s) => {
        if (s.requestSeq !== seq) return s;
        const seen = new Set(s.tracks.map((t) => t.song_id));
        const merged = [...s.tracks, ...page.tracks.filter((t) => !seen.has(t.song_id))];
        const got = page.tracks.length;
        const newNext = (page.offset ?? offset) + got;
        return {
          tracks: merged,
          count: page.count,
          usedBytes: page.used_bytes,
          totalBytes: page.total_bytes,
          hasMore: page.has_more && got > 0 && newNext > offset,
          nextOffset: newNext,
          loadingMore: false,
          loadMoreError: null,
        };
      });
    } catch (err) {
      if (get().requestSeq !== seq) return;
      // 失败保留 tracks / hasMore / nextOffset，允许原地重试。
      set({
        loadingMore: false,
        loadMoreError: `加载更多云盘曲目失败：${errorText(err, "网络或服务异常")}`,
      });
    }
  },

  pickAndEnqueue: async () => {
    if (isTauri()) {
      if (!isDesktopLoggedIn()) {
        set({ error: "请先扫码登录网易云音乐后再上传本地音频" });
        useLibraryStore.getState().openLoginModal();
        return;
      }
      try {
        const paths = await invoke<string[]>("cloud_pick_audio_files");
        if (!Array.isArray(paths) || paths.length === 0) return;
        const uploads = await invoke<CloudUploadTask[]>("cloud_upload_enqueue", { paths });
        set({ uploads, error: null, uploadError: null });
        syncTauriTimer(uploads);
      } catch (err) {
        const message = errorText(err, "加入云盘上传队列失败");
        set({ error: message, uploadError: message });
      }
      return;
    }
    get().enqueueDemoSamples(2);
  },

  enqueueDemoSamples: (count = 2) => {
    if (isTauri()) return;
    const n = Math.max(1, Math.min(4, Math.floor(count)));
    const now = Date.now();
    const fresh: CloudUploadTask[] = [];
    for (let i = 0; i < n; i++) {
      const sample = DEMO_UPLOAD_SAMPLES[demoSampleSeq % DEMO_UPLOAD_SAMPLES.length]!;
      demoSampleSeq += 1;
      const task = createDemoUploadTask(sample, demoSampleSeq, now + i);
      fresh.push(task);
    }
    set((s) => {
      const uploads = [...fresh.reverse(), ...s.uploads];
      syncDemoTimer(uploads);
      return { uploads, error: null };
    });
  },

  cancelUpload: async (taskId) => {
    if (isTauri()) {
      try {
        const uploads = await invoke<CloudUploadTask[]>("cloud_upload_cancel", { taskId });
        set({ uploads, error: null, uploadError: null });
        syncTauriTimer(uploads);
      } catch (err) {
        const message = errorText(err, "取消上传失败");
        set({ error: message, uploadError: message });
      }
      return;
    }
    const now = Date.now();
    set((s) => {
      const uploads = s.uploads.map((t) =>
        t.id === taskId && t.state !== "done" && t.state !== "failed" && t.state !== "cancelled"
          ? { ...t, state: "cancelled" as const, error: null, updated_at: now }
          : t
      );
      syncDemoTimer(uploads);
      return { uploads };
    });
  },

  retryUpload: async (taskId) => {
    if (isTauri()) {
      try {
        const uploads = await invoke<CloudUploadTask[]>("cloud_upload_retry", { taskId });
        set({ uploads, error: null, uploadError: null });
        syncTauriTimer(uploads);
      } catch (err) {
        const message = errorText(err, "重试上传失败");
        set({ error: message, uploadError: message });
      }
      return;
    }
    const now = Date.now();
    set((s) => {
      const uploads = s.uploads.map((t) =>
        t.id === taskId && (t.state === "failed" || t.state === "cancelled")
          ? {
              ...t,
              state: "queued" as const,
              progress: 0,
              uploaded_bytes: 0,
              uploaded_chunks: 0,
              mode: "",
              song_id: 0,
              md5: "",
              error: null,
              updated_at: now,
            }
          : t
      );
      syncDemoTimer(uploads);
      return { uploads };
    });
  },

  matchCloudTrack: async (songId, targetSongId) => {
    if (isTauri()) {
      if (!isDesktopLoggedIn()) {
        return {
          cloud_song_id: songId,
          matched_song_id: 0,
          matched: false,
          message: "请先扫码登录网易云音乐",
          track: null,
        };
      }
      const seq = get().requestSeq;
      try {
        const result = await invoke<CloudMatchResult>("cloud_match", {
          cloudSongId: songId,
          targetSongId,
        });
        // 账号已切换 / 已重置 / 新一代列表请求已开始：不写旧列表，但仍如实返回结果。
        if (result.matched && get().requestSeq === seq) {
          set((s) => ({
            tracks: s.tracks.map((t) => (t.song_id === songId ? applyCloudMatch(t, result) : t)),
            error: null,
          }));
          if (!result.track) {
            // 详情补全失败不代表绑定失败：用列表刷新取回服务端权威状态。
            void get().refresh();
          }
        }
        return result;
      } catch (err) {
        return {
          cloud_song_id: songId,
          matched_song_id: 0,
          matched: false,
          message: errorText(err, "匹配曲库失败"),
          track: null,
        };
      }
    }
    const track = get().tracks.find((t) => t.song_id === songId);
    if (!track) {
      return {
        cloud_song_id: songId,
        matched_song_id: 0,
        matched: false,
        message: "云盘曲目不存在或已被删除",
        track: null,
      };
    }
    const result = demoCloudMatch(track, targetSongId);
    if (result.matched) {
      set((s) => ({
        tracks: s.tracks.map((t) => (t.song_id === songId ? applyCloudMatch(t, result) : t)),
        error: null,
      }));
    }
    return result;
  },

  unmatchCloudSong: async (cloudSongId) => {
    if (!Number.isInteger(cloudSongId) || cloudSongId <= 0) {
      set({ error: "云盘曲目 ID 无效：需要正整数" });
      return false;
    }
    const s = get();
    const track = s.tracks.find((t) => t.song_id === cloudSongId);
    if (!track) {
      set({ error: "云盘曲目不存在或已被删除" });
      return false;
    }
    if (isTauri() && !isDesktopLoggedIn()) {
      set({ error: "请先扫码登录网易云音乐" });
      return false;
    }
    if (track.matched_song_id === 0) {
      // 已经是未匹配状态：不发请求，直接算成功。
      set({ error: null });
      return true;
    }
    // 取消匹配 = 以 adjustSongId 0 打同一条匹配接口；本地先把两个 id 字段一起置 0。
    const snapshot: Pick<CloudTrack, "matched_song_id" | "simple_song_id"> = {
      matched_song_id: track.matched_song_id,
      simple_song_id: track.simple_song_id,
    };
    const seq = get().requestSeq;
    const applyIds = (ids: Pick<CloudTrack, "matched_song_id" | "simple_song_id">) => {
      set((st) => ({
        tracks: st.tracks.map((t) =>
          t.song_id === cloudSongId
            ? { ...t, matched_song_id: ids.matched_song_id, simple_song_id: ids.simple_song_id }
            : t
        ),
      }));
    };
    applyIds({ matched_song_id: 0, simple_song_id: 0 });
    if (!isTauri()) return true;
    try {
      await unmatchCloudSongRemote(cloudSongId);
      // 列表已换代（登出/重置/刷新）时不再写旧列表，但仍如实返回成功。
      if (get().requestSeq === seq) {
        set({ error: null });
        void get().refresh();
      }
      return true;
    } catch (err) {
      if (get().requestSeq !== seq) return false;
      applyIds(snapshot);
      set({ error: errorText(err, "取消匹配失败") });
      return false;
    }
  },

  deleteCloudTrack: async (songId) => {
    if (isTauri()) {
      if (!isDesktopLoggedIn()) {
        set({ error: "请先扫码登录网易云音乐" });
        return false;
      }
      try {
        const ok = await invoke<boolean>("cloud_delete", { songId });
        if (ok) {
          set((s) => {
            const removed = s.tracks.find((t) => t.song_id === songId);
            if (!removed) return { error: null };
            const tracks = s.tracks.filter((t) => t.song_id !== songId);
            return {
              tracks,
              count: Math.max(0, s.count - 1),
              usedBytes: Math.max(0, s.usedBytes - removed.file_size),
              // 服务端列表整体前移一位，游标同步回退以免后续 loadMore 跳过一项。
              nextOffset: Math.max(0, s.nextOffset - 1),
              error: null,
            };
          });
        }
        return ok;
      } catch (err) {
        set({ error: errorText(err, "删除云盘曲目失败") });
        return false;
      }
    }
    const exists = get().tracks.some((t) => t.song_id === songId);
    if (!exists) return false;
    set((s) => {
      const tracks = s.tracks.filter((t) => t.song_id !== songId);
      return {
        tracks,
        count: tracks.length,
        usedBytes: demoCloudUsedBytes(tracks),
        nextOffset: Math.max(0, s.nextOffset - 1),
        error: null,
      };
    });
    return true;
  },

  playCloudTrack: async (songId) => {
    const { tracks } = get();
    const idx = tracks.findIndex((t) => t.song_id === songId);
    if (idx < 0) return;
    const queue = tracks.map(cloudTrackToTrack);
    await usePlayerStore.getState().playQueue(queue, idx, "normal");
  },

  tickDemo: () => {
    if (isTauri()) return;
    const { uploads, tracks } = get();
    const { tasks, completed } = advanceDemoUploads(uploads);
    if (tasks === uploads) {
      if (!hasActiveCloudUploads(uploads)) stopDemoTimer();
      return;
    }
    let nextTracks = tracks;
    let addedBytes = 0;
    for (const done of completed) {
      const track = demoCloudTrackFromUpload(done);
      if (!nextTracks.some((t) => t.song_id === track.song_id)) {
        nextTracks = [track, ...nextTracks];
        addedBytes += track.file_size;
      }
    }
    set((s) => ({
      uploads: tasks,
      tracks: nextTracks,
      count: nextTracks.length,
      usedBytes: s.usedBytes + addedBytes,
    }));
    if (!hasActiveCloudUploads(tasks)) stopDemoTimer();
  },

  resetDemo: () => {
    stopDemoTimer();
    stopTauriTimer();
    demoSampleSeq = 0;
    const seq = nextRequestSeq();
    set({
      requestSeq: seq,
      tracks: [],
      count: 0,
      usedBytes: 0,
      totalBytes: 0,
      hasMore: false,
      loading: false,
      loadingMore: false,
      refreshing: false,
      hydrated: false,
      error: null,
      uploads: [],
      uploadError: null,
      loadMoreError: null,
      nextOffset: 0,
    });
  },
}));

/** Exposed for Vitest: remaining active work check on the current queue. */
export function cloudHasActiveUploads(): boolean {
  return hasActiveCloudUploads(useCloudStore.getState().uploads);
}
