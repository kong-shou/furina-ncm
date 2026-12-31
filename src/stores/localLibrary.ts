import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../lib/env";
import {
  LOCAL_COVER_DEMO_NOTICE,
  LOCAL_SCAN_DEMO_NOTICE,
  buildDemoDuplicateReport,
  formatRemovalSummary,
  formatScanNotice,
  isLocalScanTask,
  summarizeRemovalPlan,
  type RemovalResult,
} from "../lib/localLibrary";
import type {
  CoverPick,
  DownloadTask,
  DuplicateReport,
  LocalScanOutcome,
  OfflineTagsView,
} from "../lib/models";
import { useDownloadsStore } from "./downloads";

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

async function refreshDownloadsTasks(): Promise<DownloadTask[]> {
  try {
    const tasks = await invoke<DownloadTask[]>("download_list");
    useDownloadsStore.setState({ tasks, hydrated: true, error: null });
    return tasks;
  } catch {
    return useDownloadsStore.getState().tasks;
  }
}

function demoTagsView(task: DownloadTask): OfflineTagsView {
  return {
    track_id: task.track_id,
    path: task.path,
    file_exists: task.local_priority,
    title: task.title,
    artist: task.artist,
    album: task.album,
    album_artist: task.artist,
    track_number: null,
    has_lyrics: false,
    duration_ms: 0,
    bitrate_kbps: 0,
    format: (task.path.split(".").pop() ?? "").toLowerCase(),
    quality_label: task.quality,
    cover_mime: task.cover_url?.startsWith("data:") ? task.cover_url.slice(5).split(";")[0] ?? "" : "",
    cover_data_url: task.cover_url?.startsWith("data:") ? task.cover_url : "",
    is_local_scan: isLocalScanTask(task),
    bytes: task.bytes,
  };
}

export interface LocalLibraryState {
  scanDirs: string[];
  scanning: boolean;
  scanOutcome: LocalScanOutcome | null;
  scanNotice: string | null;
  duplicates: DuplicateReport | null;
  duplicatesLoading: boolean;
  duplicatesOpen: boolean;
  removalBusy: boolean;
  removalResult: RemovalResult | null;
  removalNotice: string | null;
  hydrateScanDirs: () => Promise<void>;
  pickAndScanFolder: () => Promise<void>;
  scanFolder: (dir: string) => Promise<void>;
  rescanFolder: (dir: string) => Promise<void>;
  clearScanNotice: () => void;
  openDuplicates: () => Promise<void>;
  closeDuplicates: () => void;
  refreshDuplicates: () => Promise<void>;
  removeTracks: (trackIds: number[]) => Promise<RemovalResult>;
  readOfflineTags: (trackId: number) => Promise<OfflineTagsView>;
  pickCoverImage: () => Promise<CoverPick | null>;
  editOfflineTags: (
    trackId: number,
    title: string,
    artist: string,
    album: string,
    coverPath: string | null
  ) => Promise<OfflineTagsView>;
  reset: () => void;
}

export const useLocalLibraryStore = create<LocalLibraryState>((set, get) => ({
  scanDirs: [],
  scanning: false,
  scanOutcome: null,
  scanNotice: null,
  duplicates: null,
  duplicatesLoading: false,
  duplicatesOpen: false,
  removalBusy: false,
  removalResult: null,
  removalNotice: null,

  hydrateScanDirs: async () => {
    if (!isTauri()) {
      // Keep any headless visual-check fixture seeded via `?demoLocal=1`.
      return;
    }
    try {
      const dirs = await invoke<string[]>("local_list_scan_dirs");
      set({ scanDirs: Array.isArray(dirs) ? dirs : [] });
    } catch {
      // ignore: the list is a convenience cache
    }
  },

  pickAndScanFolder: async () => {
    if (!isTauri()) {
      set({ scanNotice: LOCAL_SCAN_DEMO_NOTICE, scanOutcome: null });
      return;
    }
    let picked: string | null;
    try {
      picked = await invoke<string | null>("local_pick_folder");
    } catch (err) {
      set({ scanNotice: `打开文件夹选择器失败：${errorText(err, "未知错误")}` });
      return;
    }
    if (!picked) return;
    await get().scanFolder(picked);
  },

  scanFolder: async (dir) => {
    const target = dir.trim();
    if (!target) return;
    if (!isTauri()) {
      set({ scanNotice: LOCAL_SCAN_DEMO_NOTICE, scanOutcome: null });
      return;
    }
    if (get().scanning) return;
    set({ scanning: true, scanNotice: "正在扫描本地音乐文件夹…", scanOutcome: null });
    try {
      const outcome = await invoke<LocalScanOutcome>("local_scan_folder", { dir: target });
      await refreshDownloadsTasks();
      set({
        scanning: false,
        scanOutcome: outcome,
        scanNotice: formatScanNotice(outcome),
        scanDirs: outcome.scan_dirs ?? get().scanDirs,
      });
      if (get().duplicatesOpen) void get().refreshDuplicates();
    } catch (err) {
      set({ scanning: false, scanNotice: `本地扫描失败：${errorText(err, "未知错误")}` });
    }
  },

  rescanFolder: async (dir) => {
    await get().scanFolder(dir);
  },

  clearScanNotice: () => set({ scanNotice: null, scanOutcome: null }),

  openDuplicates: async () => {
    set({ duplicatesOpen: true, removalResult: null, removalNotice: null });
    await get().refreshDuplicates();
  },

  closeDuplicates: () =>
    set({ duplicatesOpen: false, removalResult: null, removalNotice: null, removalBusy: false }),

  refreshDuplicates: async () => {
    if (get().duplicatesLoading) return;
    set({ duplicatesLoading: true });
    if (!isTauri()) {
      const report = buildDemoDuplicateReport(useDownloadsStore.getState().tasks);
      set({ duplicates: report, duplicatesLoading: false });
      return;
    }
    try {
      const report = await invoke<DuplicateReport>("offline_find_duplicates");
      set({ duplicates: report, duplicatesLoading: false });
    } catch (err) {
      set({
        duplicates: {
          scanned: 0,
          group_count: 0,
          duplicate_count: 0,
          groups: [],
        },
        duplicatesLoading: false,
        removalNotice: `查重失败：${errorText(err, "未知错误")}`,
      });
    }
  },

  removeTracks: async (trackIds) => {
    const unique = Array.from(new Set(trackIds));
    const plan = summarizeRemovalPlan(useDownloadsStore.getState().tasks, unique);
    if (unique.length === 0) {
      const empty: RemovalResult = { localScanRemoved: 0, cacheRemoved: 0, failed: 0 };
      set({ removalResult: empty, removalNotice: formatRemovalSummary(empty) });
      return empty;
    }
    set({ removalBusy: true, removalNotice: "正在移出所选曲目…" });
    let failed = 0;
    let removedNow = 0;
    if (isTauri()) {
      // One batch IPC call: the backend removes all ids in a single queue pass,
      // one SQLite transaction, and at most one scan-index rewrite.
      try {
        const tasks = await invoke<DownloadTask[]>("download_remove_many", {
          trackIds: unique,
        });
        useDownloadsStore.setState({ tasks, hydrated: true });
        removedNow = unique.length;
      } catch {
        failed = unique.length;
      }
    } else {
      for (const trackId of unique) {
        await useDownloadsStore.getState().remove(trackId);
        removedNow += 1;
      }
    }
    const localCandidates = plan.localScanCount;
    const cacheCandidates = plan.cacheCount;
    // If some removals failed, attribute failures to cache candidates first (best effort).
    const localScanRemoved = Math.min(localCandidates, removedNow);
    const cacheRemoved = Math.max(0, Math.min(cacheCandidates, removedNow - localScanRemoved));
    const result: RemovalResult = { localScanRemoved, cacheRemoved, failed };
    set({
      removalBusy: false,
      removalResult: result,
      removalNotice: formatRemovalSummary(result),
    });
    await get().refreshDuplicates();
    return result;
  },

  readOfflineTags: async (trackId) => {
    if (!isTauri()) {
      const task = useDownloadsStore.getState().tasks.find((t) => t.track_id === trackId);
      if (!task) throw new Error("离线曲目不存在");
      return demoTagsView(task);
    }
    return invoke<OfflineTagsView>("offline_read_tags", { trackId });
  },

  pickCoverImage: async () => {
    if (!isTauri()) {
      throw new Error(LOCAL_COVER_DEMO_NOTICE);
    }
    return invoke<CoverPick | null>("offline_pick_cover_image");
  },

  editOfflineTags: async (trackId, title, artist, album, coverPath) => {
    if (!isTauri()) {
      const store = useDownloadsStore.getState();
      const task = store.tasks.find((t) => t.track_id === trackId);
      if (!task) throw new Error("离线曲目不存在");
      const next = store.tasks.map((t) =>
        t.track_id === trackId ? { ...t, title, artist, album, updated_at: Date.now() } : t
      );
      useDownloadsStore.setState({ tasks: next });
      return demoTagsView({ ...task, title, artist, album });
    }
    const view = await invoke<OfflineTagsView>("offline_edit_tags", {
      trackId,
      title,
      artist,
      album,
      coverPath: coverPath ?? null,
    });
    await refreshDownloadsTasks();
    return view;
  },

  reset: () =>
    set({
      scanDirs: [],
      scanning: false,
      scanOutcome: null,
      scanNotice: null,
      duplicates: null,
      duplicatesLoading: false,
      duplicatesOpen: false,
      removalBusy: false,
      removalResult: null,
      removalNotice: null,
    }),
}));