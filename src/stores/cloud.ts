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
import { useLibraryStore } from "./library";
import { usePlayerStore } from "./player";

interface CloudState {
  tracks: CloudTrack[];
  count: number;
  usedBytes: number;
  totalBytes: number;
  hasMore: boolean;
  loading: boolean;
  hydrated: boolean;
  error: string | null;
  uploads: CloudUploadTask[];
  hydrate: (force?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  pickAndEnqueue: () => Promise<void>;
  enqueueDemoSamples: (count?: number) => void;
  cancelUpload: (taskId: string) => Promise<void>;
  retryUpload: (taskId: string) => Promise<void>;
  matchCloudTrack: (songId: number, targetSongId: number) => Promise<CloudMatchResult>;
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

let demoTimer: ReturnType<typeof setInterval> | null = null;
let tauriTimer: ReturnType<typeof setInterval> | null = null;
let demoSampleSeq = 0;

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
  try {
    const prev = useCloudStore.getState().uploads;
    const uploads = await invoke<CloudUploadTask[]>("cloud_upload_list");
    useCloudStore.setState({ uploads });
    const newlyDone = uploads.some((u) => {
      if (u.state !== "done") return false;
      const before = prev.find((p) => p.id === u.id);
      return !before || before.state !== "done";
    });
    if (newlyDone) void useCloudStore.getState().refresh();
    if (!hasActiveCloudUploads(uploads)) stopTauriTimer();
  } catch {
    // Transient invoke failure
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

  hydrate: async (force = false) => {
    if (isTauri()) {
      stopDemoTimer();
      if (!isDesktopLoggedIn()) {
        stopTauriTimer();
        set({
          tracks: [],
          count: 0,
          usedBytes: 0,
          totalBytes: 0,
          hasMore: false,
          uploads: [],
          loading: false,
          hydrated: true,
          error: null,
        });
        return;
      }
      if (get().loading) return;
      set({ loading: true });
      try {
        const [page, uploads] = await Promise.all([
          invoke<CloudPage>("cloud_list", { limit: 30, offset: 0 }),
          invoke<CloudUploadTask[]>("cloud_upload_list"),
        ]);
        set({
          tracks: page.tracks,
          count: page.count,
          usedBytes: page.used_bytes,
          totalBytes: page.total_bytes,
          hasMore: page.has_more,
          uploads,
          loading: false,
          hydrated: true,
          error: null,
        });
        syncTauriTimer(uploads);
      } catch (err) {
        set({ loading: false, hydrated: true, error: errorText(err, "无法读取音乐云盘") });
      }
      return;
    }

    stopTauriTimer();
    if (get().hydrated && !force) {
      syncDemoTimer(get().uploads);
      return;
    }
    const tracks = DEMO_CLOUD_TRACKS.map((t) => ({ ...t }));
    const page = createDemoCloudPage(tracks);
    const uploads = createDemoCloudUploads();
    set({
      tracks: page.tracks,
      count: page.count,
      usedBytes: page.used_bytes,
      totalBytes: page.total_bytes,
      hasMore: page.has_more,
      uploads,
      loading: false,
      hydrated: true,
      error: null,
    });
    syncDemoTimer(uploads);
  },

  refresh: async () => {
    if (isTauri()) {
      if (!isDesktopLoggedIn()) {
        set({ error: "请先扫码登录网易云音乐" });
        return;
      }
      try {
        const page = await invoke<CloudPage>("cloud_list", {
          limit: Math.max(30, get().tracks.length),
          offset: 0,
        });
        set({
          tracks: page.tracks,
          count: page.count,
          usedBytes: page.used_bytes,
          totalBytes: page.total_bytes,
          hasMore: page.has_more,
          error: null,
        });
      } catch (err) {
        set({ error: errorText(err, "刷新音乐云盘失败") });
      }
      return;
    }
    set((s) => ({
      count: s.tracks.length,
      usedBytes: demoCloudUsedBytes(s.tracks),
      hasMore: false,
      error: null,
    }));
  },

  loadMore: async () => {
    if (!get().hasMore || get().loading) return;
    if (!isDesktopLoggedIn()) return;
    set({ loading: true });
    try {
      const offset = get().tracks.length;
      const page = await invoke<CloudPage>("cloud_list", { limit: 30, offset });
      set((s) => {
        const seen = new Set(s.tracks.map((t) => t.song_id));
        const merged = [...s.tracks, ...page.tracks.filter((t) => !seen.has(t.song_id))];
        return {
          tracks: merged,
          count: page.count,
          usedBytes: page.used_bytes,
          totalBytes: page.total_bytes,
          hasMore: page.has_more,
          loading: false,
        };
      });
    } catch (err) {
      set({ loading: false, error: errorText(err, "加载更多云盘曲目失败") });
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
        set({ uploads, error: null });
        syncTauriTimer(uploads);
      } catch (err) {
        set({ error: errorText(err, "加入云盘上传队列失败") });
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
        set({ uploads, error: null });
        syncTauriTimer(uploads);
      } catch (err) {
        set({ error: errorText(err, "取消上传失败") });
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
        set({ uploads, error: null });
        syncTauriTimer(uploads);
      } catch (err) {
        set({ error: errorText(err, "重试上传失败") });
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
      try {
        const result = await invoke<CloudMatchResult>("cloud_match", {
          cloudSongId: songId,
          targetSongId,
        });
        if (result.matched) {
          set((s) => ({
            tracks: s.tracks.map((t) => (t.song_id === songId ? applyCloudMatch(t, result) : t)),
            error: null,
          }));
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
            const tracks = s.tracks.filter((t) => t.song_id !== songId);
            return {
              tracks,
              count: Math.max(0, s.count - 1),
              usedBytes: Math.max(0, s.usedBytes - (removed?.file_size ?? 0)),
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
    set({
      tracks: [],
      count: 0,
      usedBytes: 0,
      totalBytes: 0,
      hasMore: false,
      hydrated: false,
      error: null,
      uploads: [],
    });
  },
}));

/** Exposed for Vitest: remaining active work check on the current queue. */
export function cloudHasActiveUploads(): boolean {
  return hasActiveCloudUploads(useCloudStore.getState().uploads);
}
