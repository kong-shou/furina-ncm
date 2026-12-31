import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  LOCAL_COVER_DEMO_NOTICE,
  LOCAL_SCAN_DEMO_NOTICE,
} from "../lib/localLibrary";
import {
  LOCAL_SCAN_ORIGIN,
  type DownloadTask,
  type DuplicateReport,
  type LocalScanOutcome,
  type OfflineTagsView,
} from "../lib/models";
import { useDownloadsStore } from "./downloads";
import { useLocalLibraryStore } from "./localLibrary";

const downloadsInitial = useDownloadsStore.getState();
const libraryInitial = useLocalLibraryStore.getState();

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    track_id: 1,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "Fontaine",
    cover_url: "",
    quality: "无损 FLAC",
    state: "done",
    progress: 1,
    bytes: 1024,
    total_bytes: 1024,
    path: "D:/Music/a.flac",
    error: null,
    local_priority: true,
    updated_at: 1,
    origin: "",
    ...overrides,
  };
}

const scanOutcome: LocalScanOutcome = {
  root: "D:/Music/Albums",
  added: 2,
  updated: 0,
  unchanged: 1,
  missing: 0,
  skipped: 1,
  failed: 0,
  items: [
    { path: "D:/Music/Albums/a.flac", title: "星夜独舞", track_id: 9_000_000_000_001, status: "added", reason: "" },
    { path: "D:/Music/Albums/b.part", title: "", track_id: 0, status: "skipped", reason: "临时文件" },
  ],
  scan_dirs: ["D:/Music", "D:/Music/Albums"],
};

const duplicatesReport: DuplicateReport = {
  scanned: 2,
  group_count: 1,
  duplicate_count: 1,
  groups: [
    {
      key: "星夜独舞",
      title: "星夜独舞",
      reason: "同名同歌手",
      recommended_track_id: 2,
      tracks: [
        {
          track_id: 2,
          title: "星夜独舞",
          artist: "晨露工坊",
          album: "Fontaine",
          path: "D:/Music/a.flac",
          quality: "无损 FLAC",
          bytes: 30_000_000,
          duration_ms: 240_000,
          origin: LOCAL_SCAN_ORIGIN,
          is_local_scan: true,
          tier: 3,
          score: 3_000_000_030_000_000,
          recommended: true,
        },
        {
          track_id: 1,
          title: "星夜独舞 (Live)",
          artist: "晨露工坊",
          album: "Fontaine",
          path: "D:/cache/a.mp3",
          quality: "标准",
          bytes: 4_000_000,
          duration_ms: 241_000,
          origin: "",
          is_local_scan: false,
          tier: 1,
          score: 1_000_000_004_000_000,
          recommended: false,
        },
      ],
    },
  ],
};

function tagsView(overrides: Partial<OfflineTagsView> = {}): OfflineTagsView {
  return {
    track_id: 2,
    path: "D:/Music/a.flac",
    file_exists: true,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "Fontaine",
    album_artist: "晨露工坊",
    track_number: 1,
    has_lyrics: true,
    duration_ms: 240_000,
    bitrate_kbps: 920,
    format: "flac",
    quality_label: "无损 FLAC",
    cover_mime: "image/jpeg",
    cover_data_url: "data:image/jpeg;base64,AAAA",
    is_local_scan: true,
    bytes: 30_000_000,
    ...overrides,
  };
}

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

describe("localLibrary store · demo mode", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(false);
    useDownloadsStore.setState({ ...downloadsInitial });
    useLocalLibraryStore.setState({ ...libraryInitial });
  });

  it("shows a clear notice when scanning or picking covers in demo mode without calling Tauri", async () => {
    await useLocalLibraryStore.getState().pickAndScanFolder();
    expect(useLocalLibraryStore.getState().scanNotice).toBe(LOCAL_SCAN_DEMO_NOTICE);
    expect(useLocalLibraryStore.getState().scanning).toBe(false);
    await expect(useLocalLibraryStore.getState().pickCoverImage()).rejects.toThrow(
      LOCAL_COVER_DEMO_NOTICE
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("hydrates empty scan dirs in demo mode", async () => {
    await useLocalLibraryStore.getState().hydrateScanDirs();
    expect(useLocalLibraryStore.getState().scanDirs).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("builds a demo duplicate report and removes selected cache only", async () => {
    useDownloadsStore.setState({
      tasks: [
        makeTask({ track_id: 1, path: "D:/cache/a.mp3", quality: "标准", bytes: 4_000_000 }),
        makeTask({ track_id: 2, origin: LOCAL_SCAN_ORIGIN }),
      ],
      hydrated: true,
    });
    await useLocalLibraryStore.getState().openDuplicates();
    const state = useLocalLibraryStore.getState();
    expect(state.duplicatesOpen).toBe(true);
    expect(state.duplicates?.group_count).toBe(1);
    expect(state.duplicates?.groups[0]!.recommended_track_id).toBe(2);

    const result = await useLocalLibraryStore.getState().removeTracks([1]);
    expect(result).toEqual({ localScanRemoved: 0, cacheRemoved: 1, failed: 0 });
    expect(useLocalLibraryStore.getState().removalNotice).toContain("删除下载缓存 1 首");
    expect(useDownloadsStore.getState().tasks.map((t) => t.track_id)).toEqual([2]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("edits tags and reads tags locally in demo mode without invoking Tauri", async () => {
    useDownloadsStore.setState({
      tasks: [makeTask({ track_id: 2, origin: LOCAL_SCAN_ORIGIN, title: "星夜独舞", artist: "晨露工坊" })],
      hydrated: true,
    });
    const before = await useLocalLibraryStore.getState().readOfflineTags(2);
    expect(before.is_local_scan).toBe(true);
    expect(before.has_lyrics).toBe(false);
    expect(before.title).toBe("星夜独舞");

    const saved = await useLocalLibraryStore
      .getState()
      .editOfflineTags(2, "新歌名", "新歌手", "新专辑", null);
    expect(saved.title).toBe("新歌名");
    expect(saved.artist).toBe("新歌手");
    const task = useDownloadsStore.getState().tasks[0]!;
    expect(task.title).toBe("新歌名");
    expect(task.artist).toBe("新歌手");
    expect(task.album).toBe("新专辑");
    await expect(useLocalLibraryStore.getState().readOfflineTags(404)).rejects.toThrow(
      "离线曲目不存在"
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("localLibrary store · Tauri flows", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    useDownloadsStore.setState({ ...downloadsInitial });
    useLocalLibraryStore.setState({ ...libraryInitial });
  });

  it("hydrates remembered scan directories from local_list_scan_dirs", async () => {
    invokeMock.mockResolvedValueOnce(["D:/Music", "E:/Albums"]);
    await useLocalLibraryStore.getState().hydrateScanDirs();
    expect(invokeMock).toHaveBeenCalledWith("local_list_scan_dirs");
    expect(useLocalLibraryStore.getState().scanDirs).toEqual(["D:/Music", "E:/Albums"]);
  });

  it("picks a folder, runs an incremental scan, refreshes downloads and shows issues", async () => {
    const refreshedTasks = [
      makeTask({
        track_id: 9_000_000_000_001,
        title: "星夜独舞",
        path: "D:/Music/Albums/a.flac",
        origin: LOCAL_SCAN_ORIGIN,
      }),
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "local_pick_folder":
          return "D:/Music/Albums";
        case "local_scan_folder":
          return scanOutcome;
        case "download_list":
          return refreshedTasks;
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    });

    await useLocalLibraryStore.getState().pickAndScanFolder();

    expect(invokeMock).toHaveBeenCalledWith("local_pick_folder");
    expect(invokeMock).toHaveBeenCalledWith("local_scan_folder", { dir: "D:/Music/Albums" });
    expect(invokeMock).toHaveBeenCalledWith("download_list");
    const state = useLocalLibraryStore.getState();
    expect(state.scanning).toBe(false);
    expect(state.scanOutcome?.added).toBe(2);
    expect(state.scanNotice).toContain("新增 2 首");
    expect(state.scanDirs).toEqual(["D:/Music", "D:/Music/Albums"]);
    expect(useDownloadsStore.getState().tasks).toEqual(refreshedTasks);
    expect(useDownloadsStore.getState().hydrated).toBe(true);
  });

  it("does nothing when the folder picker is cancelled", async () => {
    invokeMock.mockResolvedValueOnce(null);
    await useLocalLibraryStore.getState().pickAndScanFolder();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("local_pick_folder");
    const state = useLocalLibraryStore.getState();
    expect(state.scanning).toBe(false);
    expect(state.scanNotice).toBeNull();
    expect(state.scanOutcome).toBeNull();
  });

  it("reports friendly errors when scanning fails and clears the scanning flag", async () => {
    invokeMock.mockRejectedValueOnce("目录不存在");
    await useLocalLibraryStore.getState().scanFolder("Z:/missing");
    const state = useLocalLibraryStore.getState();
    expect(state.scanning).toBe(false);
    expect(state.scanNotice).toBe("本地扫描失败：目录不存在");
    expect(state.scanOutcome).toBeNull();
  });

  it("ignores blank scan dirs and prevents concurrent scans", async () => {
    await useLocalLibraryStore.getState().scanFolder("   ");
    expect(invokeMock).not.toHaveBeenCalled();

    let resolveScan: ((value: LocalScanOutcome) => void) | null = null;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "local_scan_folder") {
        return await new Promise<LocalScanOutcome>((resolve) => {
          resolveScan = resolve;
        });
      }
      if (cmd === "download_list") return [];
      throw new Error(`unexpected ${cmd}`);
    });
    const first = useLocalLibraryStore.getState().scanFolder("D:/Music");
    await Promise.resolve();
    expect(useLocalLibraryStore.getState().scanning).toBe(true);
    await useLocalLibraryStore.getState().scanFolder("D:/Other");
    expect(invokeMock).toHaveBeenCalledTimes(1);
    resolveScan!(scanOutcome);
    await first;
    expect(useLocalLibraryStore.getState().scanning).toBe(false);
  });

  it("loads duplicates from offline_find_duplicates and removes selected tracks", async () => {
    const tasks = [
      makeTask({ track_id: 1, title: "星夜独舞 (Live)", path: "D:/cache/a.mp3", quality: "标准", bytes: 4_000_000 }),
      makeTask({ track_id: 2, path: "D:/Music/a.flac", origin: LOCAL_SCAN_ORIGIN, bytes: 30_000_000 }),
    ];
    useDownloadsStore.setState({ tasks, hydrated: true });
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "offline_find_duplicates":
          return duplicatesReport;
        case "download_remove_many":
          expect(args).toEqual({ trackIds: [1] });
          return [tasks[1]];
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    });

    await useLocalLibraryStore.getState().openDuplicates();
    expect(useLocalLibraryStore.getState().duplicatesOpen).toBe(true);
    expect(useLocalLibraryStore.getState().duplicates?.group_count).toBe(1);
    expect(useLocalLibraryStore.getState().duplicatesLoading).toBe(false);

    const result = await useLocalLibraryStore.getState().removeTracks([1, 1]);
    expect(result).toEqual({ localScanRemoved: 0, cacheRemoved: 1, failed: 0 });
    expect(useLocalLibraryStore.getState().removalNotice).toContain("删除下载缓存 1 首");
    expect(useLocalLibraryStore.getState().duplicatesLoading).toBe(false);
    expect(useDownloadsStore.getState().tasks.map((t) => t.track_id)).toEqual([2]);
    // Single batch IPC (deduped) instead of one download_remove per id.
    const removeCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "download_remove_many");
    expect(removeCalls).toHaveLength(1);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "download_remove")).toBe(false);
    // offline_find_duplicates is called once on open and once after removal.
    const dupCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "offline_find_duplicates");
    expect(dupCalls).toHaveLength(2);
  });

  it("reports a failed batch removal without dropping tasks", async () => {
    const tasks = [
      makeTask({ track_id: 1, path: "D:/Music/old.flac", origin: LOCAL_SCAN_ORIGIN }),
      makeTask({ track_id: 2, path: "D:/Music/a.flac", origin: LOCAL_SCAN_ORIGIN }),
    ];
    useDownloadsStore.setState({ tasks, hydrated: true });
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "download_remove_many":
          expect(args).toEqual({ trackIds: [1, 2] });
          throw new Error("db locked");
        case "offline_find_duplicates":
          return { scanned: 2, group_count: 0, duplicate_count: 0, groups: [] };
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    });
    const result = await useLocalLibraryStore.getState().removeTracks([1, 2]);
    expect(result).toEqual({ localScanRemoved: 0, cacheRemoved: 0, failed: 2 });
    expect(useLocalLibraryStore.getState().removalNotice).toContain("失败 2 首");
    expect(useDownloadsStore.getState().tasks.map((t) => t.track_id)).toEqual([1, 2]);
  });

  it("handles duplicate lookup errors without crashing", async () => {
    invokeMock.mockRejectedValueOnce("数据库忙");
    await useLocalLibraryStore.getState().refreshDuplicates();
    const state = useLocalLibraryStore.getState();
    expect(state.duplicatesLoading).toBe(false);
    expect(state.duplicates?.groups).toEqual([]);
    expect(state.removalNotice).toBe("查重失败：数据库忙");
  });

  it("invokes offline_read_tags, offline_pick_cover_image and offline_edit_tags and refreshes downloads", async () => {
    const view = tagsView();
    const refreshed = [
      makeTask({ track_id: 2, title: "新歌名", origin: LOCAL_SCAN_ORIGIN, path: "D:/Music/a.flac" }),
    ];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "offline_read_tags":
          expect(args).toEqual({ trackId: 2 });
          return view;
        case "offline_pick_cover_image":
          return {
            path: "D:/Covers/new.png",
            file_name: "new.png",
            mime: "image/png",
            size_bytes: 2048,
            data_url: "data:image/png;base64,BBBB",
          };
        case "offline_edit_tags":
          expect(args).toEqual({
            trackId: 2,
            title: "新歌名",
            artist: "新歌手",
            album: "新专辑",
            coverPath: "D:/Covers/new.png",
          });
          return { ...view, title: "新歌名", artist: "新歌手", album: "新专辑" };
        case "download_list":
          return refreshed;
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    });

    const read = await useLocalLibraryStore.getState().readOfflineTags(2);
    expect(read.has_lyrics).toBe(true);
    expect(read.cover_mime).toBe("image/jpeg");

    const cover = await useLocalLibraryStore.getState().pickCoverImage();
    expect(cover?.mime).toBe("image/png");
    expect(await useLocalLibraryStore.getState().pickCoverImage()).toMatchObject({
      file_name: "new.png",
    });

    const saved = await useLocalLibraryStore
      .getState()
      .editOfflineTags(2, "新歌名", "新歌手", "新专辑", "D:/Covers/new.png");
    expect(saved.title).toBe("新歌名");
    expect(useDownloadsStore.getState().tasks).toEqual(refreshed);
  });

  it("passes null coverPath when saving tags without a new cover and returns null when cancelled", async () => {
    const view = tagsView();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "offline_pick_cover_image") return null;
      if (cmd === "offline_edit_tags") {
        expect(args?.coverPath).toBeNull();
        return view;
      }
      if (cmd === "download_list") return [];
      throw new Error(`unexpected ${cmd}`);
    });
    expect(await useLocalLibraryStore.getState().pickCoverImage()).toBeNull();
    const saved = await useLocalLibraryStore.getState().editOfflineTags(2, "星夜独舞", "晨露工坊", "Fontaine", null);
    expect(saved.title).toBe("星夜独舞");
  });

  it("closes duplicates and resets transient state", async () => {
    useLocalLibraryStore.getState().closeDuplicates();
    expect(useLocalLibraryStore.getState().duplicatesOpen).toBe(false);
    useLocalLibraryStore.setState({ scanNotice: "x", duplicates: duplicatesReport });
    useLocalLibraryStore.getState().reset();
    const state = useLocalLibraryStore.getState();
    expect(state.scanNotice).toBeNull();
    expect(state.duplicates).toBeNull();
    expect(state.scanDirs).toEqual([]);
    expect(state.duplicatesOpen).toBe(false);
  });
});