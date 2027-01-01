import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type {
  CloudMatchResult,
  CloudPage,
  CloudTrack,
  CloudUploadTask,
} from "../lib/models";
import { useCloudStore } from "./cloud";
import { useLibraryStore } from "./library";

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function cloudTrack(id: number, overrides: Partial<CloudTrack> = {}): CloudTrack {
  return {
    song_id: id,
    album_id: 0,
    title: `Cloud ${id}`,
    artist: "Tester",
    album: "Album",
    cover_url: "",
    duration_ms: 200_000,
    file_name: `cloud-${id}.flac`,
    file_size: 1_000,
    bitrate: 999_000,
    file_type: "flac",
    quality_label: "无损 FLAC",
    matched_song_id: 0,
    added_at: 1,
    uploaded: true,
    simple_song_id: 0,
    ...overrides,
  };
}

function cloudPage(
  tracks: CloudTrack[],
  offset: number,
  opts: { count?: number; hasMore?: boolean; limit?: number; used?: number; total?: number } = {},
): CloudPage {
  return {
    tracks,
    count: opts.count ?? tracks.length,
    used_bytes: opts.used ?? 100,
    total_bytes: opts.total ?? 10_000,
    has_more: opts.hasMore ?? false,
    limit: opts.limit ?? 30,
    offset,
  };
}

function uploadingTask(): CloudUploadTask {
  return {
    id: "task-1",
    path: "C:/music/a.flac",
    file_name: "a.flac",
    file_type: "flac",
    title: "A",
    artist: "Tester",
    album: "Album",
    file_size: 1_000,
    md5: "",
    bitrate: 999_000,
    duration_ms: 1_000,
    state: "uploading",
    progress: 0.5,
    uploaded_bytes: 500,
    total_bytes: 1_000,
    uploaded_chunks: 1,
    total_chunks: 2,
    mode: "nos",
    song_id: 0,
    error: null,
    updated_at: 1,
  };
}

const initialLibrary = useLibraryStore.getState();

function rangeTracks(from: number, count: number): CloudTrack[] {
  return Array.from({ length: count }, (_, i) => cloudTrack(from + i));
}

describe("cloud store · request generation & pagination", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    useLibraryStore.setState({ ...initialLibrary, authStatus: "logged_in", demoMode: false });
    useCloudStore.getState().resetDemo();
  });

  afterEach(() => {
    useCloudStore.getState().resetDemo();
    vi.useRealTimers();
    setTauriEnv(false);
  });

  it("(a) logout + hydrate invalidates an in-flight hydrate so late account-A data cannot reappear", async () => {
    const pending = deferred<CloudPage>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_list") return pending.promise;
      if (cmd === "cloud_upload_list") return Promise.resolve([]);
      return Promise.resolve(null);
    });

    const pA = useCloudStore.getState().hydrate();
    expect(useCloudStore.getState().loading).toBe(true);
    const seqA = useCloudStore.getState().requestSeq;

    useLibraryStore.setState({ authStatus: "logged_out" });
    await useCloudStore.getState().hydrate();
    const afterLogout = useCloudStore.getState();
    expect(afterLogout.requestSeq).toBeGreaterThan(seqA);
    expect(afterLogout.tracks).toEqual([]);
    expect(afterLogout.loading).toBe(false);
    expect(afterLogout.hydrated).toBe(true);

    pending.resolve(cloudPage([cloudTrack(1), cloudTrack(2)], 0, { count: 2 }));
    await pA;
    const s = useCloudStore.getState();
    expect(s.tracks).toEqual([]);
    expect(s.count).toBe(0);
    expect(s.usedBytes).toBe(0);
    expect(s.hasMore).toBe(false);
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);
  });

  it("(b) concurrent refresh resolves out of order: the older response is discarded", async () => {
    const first = deferred<CloudPage>();
    const second = deferred<CloudPage>();
    let listCount = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_list") {
        listCount += 1;
        return listCount === 1 ? first.promise : second.promise;
      }
      return Promise.resolve([]);
    });

    const p1 = useCloudStore.getState().refresh();
    const p2 = useCloudStore.getState().refresh();
    expect(listCount).toBe(2);

    second.resolve(cloudPage([cloudTrack(2, { title: "新响应" })], 0, { count: 1 }));
    await p2;
    expect(useCloudStore.getState().tracks.map((t) => t.song_id)).toEqual([2]);

    first.resolve(cloudPage([cloudTrack(1, { title: "旧响应" })], 0, { count: 1 }));
    await p1;
    const s = useCloudStore.getState();
    expect(s.tracks.map((t) => t.song_id)).toEqual([2]);
    expect(s.tracks[0]!.title).toBe("新响应");
    expect(s.refreshing).toBe(false);
    expect(s.error).toBeNull();
  });

  it("(c) refresh keeps more than 100 loaded tracks by paging with limit<=100 instead of truncating", async () => {
    const data = rangeTracks(1000, 250);
    useCloudStore.setState({
      tracks: data,
      count: 250,
      usedBytes: 100,
      totalBytes: 10_000,
      hasMore: true,
      nextOffset: 250,
      hydrated: true,
    });
    const calls: Array<{ limit: number; offset: number }> = [];
    invokeMock.mockImplementation((cmd: string, args: { limit: number; offset: number }) => {
      if (cmd === "cloud_list") {
        calls.push({ limit: args.limit, offset: args.offset });
        const slice = data.slice(args.offset, args.offset + args.limit);
        return Promise.resolve(
          cloudPage(slice, args.offset, {
            count: 250,
            hasMore: args.offset + slice.length < data.length,
            limit: args.limit,
          }),
        );
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().refresh();
    expect(calls).toEqual([
      { limit: 100, offset: 0 },
      { limit: 100, offset: 100 },
      { limit: 100, offset: 200 },
    ]);
    const s = useCloudStore.getState();
    expect(s.tracks).toHaveLength(250);
    expect(s.tracks.map((t) => t.song_id)).toEqual(data.map((t) => t.song_id));
    expect(s.hasMore).toBe(false);
    expect(s.nextOffset).toBe(250);
    expect(s.count).toBe(250);
    expect(s.refreshing).toBe(false);
    expect(s.error).toBeNull();
  });

  it("(d) loadMore uses nextOffset (not tracks.length) and handles de-duplication and empty pages", async () => {
    const rawFirst = [...rangeTracks(1, 29), cloudTrack(1)]; // 30 raw, 29 unique
    const rawSecond = [cloudTrack(31), cloudTrack(32), cloudTrack(1), cloudTrack(33), cloudTrack(34)];
    const calls: Array<{ limit: number; offset: number }> = [];
    invokeMock.mockImplementation((cmd: string, args: { limit: number; offset: number }) => {
      if (cmd === "cloud_list") {
        calls.push({ limit: args.limit, offset: args.offset });
        if (args.offset === 0) return Promise.resolve(cloudPage(rawFirst, 0, { count: 60, hasMore: true }));
        if (args.offset === 30) return Promise.resolve(cloudPage(rawSecond, 30, { count: 60, hasMore: true }));
        if (args.offset === 35) return Promise.resolve(cloudPage([], 35, { count: 60, hasMore: true }));
        return Promise.resolve(cloudPage([], args.offset, { count: 60, hasMore: false }));
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    let s = useCloudStore.getState();
    expect(s.tracks).toHaveLength(29);
    expect(s.nextOffset).toBe(30);
    expect(s.hasMore).toBe(true);

    await useCloudStore.getState().loadMore();
    s = useCloudStore.getState();
    expect(calls.at(-1)).toEqual({ limit: 30, offset: 30 });
    expect(s.tracks).toHaveLength(33);
    expect(s.tracks.map((t) => t.song_id)).toEqual([...rangeTracks(1, 29).map((t) => t.song_id), 31, 32, 33, 34]);
    expect(s.nextOffset).toBe(35);
    expect(s.hasMore).toBe(true);
    expect(s.loadingMore).toBe(false);
    expect(s.loadMoreError).toBeNull();

    await useCloudStore.getState().loadMore();
    s = useCloudStore.getState();
    expect(calls.at(-1)).toEqual({ limit: 30, offset: 35 });
    expect(s.tracks).toHaveLength(33);
    expect(s.hasMore).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.nextOffset).toBe(35);
    expect(s.loadMoreError).toBeNull();
  });

  it("(e) loadMore failure exposes loadMoreError, keeps list/cursor, and can be retried", async () => {
    const firstPage = rangeTracks(1, 30);
    let moreAttempts = 0;
    invokeMock.mockImplementation((cmd: string, args: { limit: number; offset: number }) => {
      if (cmd === "cloud_list") {
        if (args.offset === 0) return Promise.resolve(cloudPage(firstPage, 0, { count: 31, hasMore: true }));
        moreAttempts += 1;
        if (moreAttempts === 1) return Promise.reject("network down");
        return Promise.resolve(cloudPage([cloudTrack(31)], 30, { count: 31, hasMore: false }));
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    await useCloudStore.getState().loadMore();
    let s = useCloudStore.getState();
    expect(s.loadingMore).toBe(false);
    expect(s.error).toBeNull();
    expect(s.loadMoreError).toContain("network down");
    expect(s.tracks).toHaveLength(30);
    expect(s.hasMore).toBe(true);
    expect(s.nextOffset).toBe(30);

    await useCloudStore.getState().loadMore();
    s = useCloudStore.getState();
    expect(moreAttempts).toBe(2);
    expect(s.loadingMore).toBe(false);
    expect(s.loadMoreError).toBeNull();
    expect(s.error).toBeNull();
    expect(s.tracks).toHaveLength(31);
    expect(s.tracks.at(-1)!.song_id).toBe(31);
    expect(s.nextOffset).toBe(31);
    expect(s.hasMore).toBe(false);
  });

  it("(f) duplicate loadMore calls while loadingMore only issue one cloud_list request", async () => {
    const firstPage = rangeTracks(1, 30);
    const more = deferred<CloudPage>();
    let moreCalls = 0;
    invokeMock.mockImplementation((cmd: string, args: { limit: number; offset: number }) => {
      if (cmd === "cloud_list") {
        if (args.offset === 0) return Promise.resolve(cloudPage(firstPage, 0, { count: 31, hasMore: true }));
        moreCalls += 1;
        return more.promise;
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    const p1 = useCloudStore.getState().loadMore();
    const p2 = useCloudStore.getState().loadMore();
    expect(useCloudStore.getState().loadingMore).toBe(true);
    expect(moreCalls).toBe(1);

    more.resolve(cloudPage([cloudTrack(31)], 30, { count: 31, hasMore: false }));
    await Promise.all([p1, p2]);
    const s = useCloudStore.getState();
    expect(moreCalls).toBe(1);
    expect(s.tracks).toHaveLength(31);
    expect(s.loadingMore).toBe(false);
    expect(s.hasMore).toBe(false);
  });

  it("(g) hydrate surfaces upload-list failure as uploadError while still loading tracks; next hydrate clears it", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_list") {
        return Promise.resolve(cloudPage([cloudTrack(1), cloudTrack(2)], 0, { count: 2, used: 200, total: 500 }));
      }
      if (cmd === "cloud_upload_list") return Promise.reject("upload sync failed");
      return Promise.resolve(null);
    });

    await useCloudStore.getState().hydrate();
    let s = useCloudStore.getState();
    expect(s.tracks).toHaveLength(2);
    expect(s.count).toBe(2);
    expect(s.loading).toBe(false);
    expect(s.hydrated).toBe(true);
    expect(s.error).toBeNull();
    expect(s.uploadError).toContain("upload sync failed");

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_list") return Promise.resolve(cloudPage([cloudTrack(1)], 0, { count: 1 }));
      if (cmd === "cloud_upload_list") return Promise.resolve([]);
      return Promise.resolve(null);
    });
    await useCloudStore.getState().hydrate(true);
    s = useCloudStore.getState();
    expect(s.uploadError).toBeNull();
    expect(s.error).toBeNull();
    expect(s.tracks).toHaveLength(1);
  });

  it("(g2) a failing upload-status poll sets uploadError and stops the timer", async () => {
    vi.useFakeTimers();
    let failPoll = false;
    let uploadListCalls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_list") {
        return Promise.resolve(cloudPage([cloudTrack(1)], 0, { count: 1 }));
      }
      if (cmd === "cloud_upload_list") {
        uploadListCalls += 1;
        if (failPoll) return Promise.reject("upload poll down");
        return Promise.resolve([uploadingTask()]);
      }
      return Promise.resolve(null);
    });

    await useCloudStore.getState().hydrate();
    expect(useCloudStore.getState().uploads).toHaveLength(1);
    const callsBefore = uploadListCalls;
    failPoll = true;

    await vi.advanceTimersByTimeAsync(800);
    await Promise.resolve();
    await Promise.resolve();
    expect(uploadListCalls).toBe(callsBefore + 1);
    expect(useCloudStore.getState().uploadError).toContain("upload poll down");

    await vi.advanceTimersByTimeAsync(2_400);
    expect(uploadListCalls).toBe(callsBefore + 1);
  });

  it("(h1) match matched=true with track=null still binds ids and triggers a refresh", async () => {
    const refreshDeferred = deferred<CloudPage>();
    let listCount = 0;
    invokeMock.mockImplementation((cmd: string, args: { cloudSongId?: number }) => {
      if (cmd === "cloud_list") {
        listCount += 1;
        if (listCount === 1) {
          return Promise.resolve(
            cloudPage([cloudTrack(10, { quality_label: "无损 FLAC" })], 0, { count: 1 }),
          );
        }
        return refreshDeferred.promise;
      }
      if (cmd === "cloud_match") {
        const result: CloudMatchResult = {
          cloud_song_id: args.cloudSongId ?? 0,
          matched_song_id: 501,
          matched: true,
          message: "已绑定，官方详情暂不可用",
          track: null,
        };
        return Promise.resolve(result);
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    expect(listCount).toBe(1);

    const result = await useCloudStore.getState().matchCloudTrack(10, 501);
    expect(result.matched).toBe(true);
    expect(result.track).toBeNull();
    // refresh() 发起的列表刷新
    expect(listCount).toBe(2);

    const bound = useCloudStore.getState().tracks[0]!;
    expect(bound.matched_song_id).toBe(501);
    expect(bound.simple_song_id).toBe(501);
    expect(bound.quality_label).toBe("无损 FLAC");
    expect(bound.catalog_quality_label).toBeUndefined();

    refreshDeferred.resolve(
      cloudPage([cloudTrack(10, { matched_song_id: 501, simple_song_id: 501 })], 0, { count: 1 }),
    );
    await vi.waitFor(() => expect(useCloudStore.getState().refreshing).toBe(false));
    expect(useCloudStore.getState().tracks[0]!.matched_song_id).toBe(501);
  });

  it("(h2) match matched=true with official track keeps the file quality_label and stores catalog_quality_label", async () => {
    let listCount = 0;
    invokeMock.mockImplementation((cmd: string, args: { cloudSongId?: number }) => {
      if (cmd === "cloud_list") {
        listCount += 1;
        return Promise.resolve(
          cloudPage([cloudTrack(10, { quality_label: "无损 FLAC" })], 0, { count: 1 }),
        );
      }
      if (cmd === "cloud_match") {
        const official = {
          ...DEMO_TRACKS[0]!,
          id: 777,
          title: "官方标题",
          artist: "官方歌手",
          album: "官方专辑",
          album_id: 888,
          cover_url: "https://example.invalid/cover.jpg",
          duration_ms: 123_456,
          quality_label: "超清母带",
        };
        const result: CloudMatchResult = {
          cloud_song_id: args.cloudSongId ?? 0,
          matched_song_id: 777,
          matched: true,
          message: "匹配成功",
          track: official,
        };
        return Promise.resolve(result);
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    expect(listCount).toBe(1);

    const result = await useCloudStore.getState().matchCloudTrack(10, 777);
    expect(result.matched).toBe(true);
    expect(result.track).not.toBeNull();
    // track 存在时直接本地合并，无需额外刷新
    expect(listCount).toBe(1);

    const t = useCloudStore.getState().tracks[0]!;
    expect(t.quality_label).toBe("无损 FLAC");
    expect(t.catalog_quality_label).toBe("超清母带");
    expect(t.matched_song_id).toBe(777);
    expect(t.simple_song_id).toBe(777);
    expect(t.title).toBe("官方标题");
    expect(t.artist).toBe("官方歌手");
    expect(t.album).toBe("官方专辑");
    expect(t.album_id).toBe(888);
    expect(t.cover_url).toBe("https://example.invalid/cover.jpg");
    expect(t.duration_ms).toBe(123_456);
  });

  it("(i) resetDemo clears every new field and invalidates an in-flight loadMore", async () => {
    const firstPage = rangeTracks(1, 30);
    const moreDeferred = deferred<CloudPage>();
    invokeMock.mockImplementation((cmd: string, args: { limit: number; offset: number }) => {
      if (cmd === "cloud_list") {
        if (args.offset === 0) {
          return Promise.resolve(
            cloudPage(firstPage, 0, { count: 60, hasMore: true, used: 777, total: 9_999 }),
          );
        }
        return moreDeferred.promise;
      }
      return Promise.resolve([]);
    });

    await useCloudStore.getState().hydrate();
    const seqBefore = useCloudStore.getState().requestSeq;
    const pMore = useCloudStore.getState().loadMore();
    expect(useCloudStore.getState().loadingMore).toBe(true);

    useCloudStore.getState().resetDemo();
    const s = useCloudStore.getState();
    expect(s.requestSeq).toBeGreaterThan(seqBefore);
    expect(s.tracks).toEqual([]);
    expect(s.count).toBe(0);
    expect(s.usedBytes).toBe(0);
    expect(s.totalBytes).toBe(0);
    expect(s.hasMore).toBe(false);
    expect(s.loading).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.refreshing).toBe(false);
    expect(s.hydrated).toBe(false);
    expect(s.error).toBeNull();
    expect(s.uploads).toEqual([]);
    expect(s.uploadError).toBeNull();
    expect(s.loadMoreError).toBeNull();
    expect(s.nextOffset).toBe(0);

    moreDeferred.resolve(cloudPage([cloudTrack(31)], 30, { count: 60, hasMore: true }));
    await pMore;
    const after = useCloudStore.getState();
    expect(after.tracks).toEqual([]);
    expect(after.count).toBe(0);
    expect(after.loadingMore).toBe(false);
    expect(after.nextOffset).toBe(0);
    expect(after.error).toBeNull();
    expect(after.loadMoreError).toBeNull();
  });
});
