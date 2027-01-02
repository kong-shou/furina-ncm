import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { CloudPage, CloudTrack } from "../lib/models";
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

function cloudPage(tracks: CloudTrack[], offset = 0): CloudPage {
  return {
    tracks,
    count: tracks.length,
    used_bytes: 100,
    total_bytes: 10_000,
    has_more: false,
    limit: 30,
    offset,
  };
}

const initialLibrary = useLibraryStore.getState();
const initialCloud = useCloudStore.getState();

function seed(matchedSongId: number): void {
  useLibraryStore.setState({ ...initialLibrary, authStatus: "logged_in", demoMode: false });
  useCloudStore.setState({
    ...initialCloud,
    tracks: [
      cloudTrack(10, {
        matched_song_id: matchedSongId,
        simple_song_id: matchedSongId,
        catalog_quality_label: "超清母带",
      }),
    ],
    count: 1,
    usedBytes: 100,
    totalBytes: 10_000,
    hasMore: false,
    hydrated: true,
    loading: false,
    loadingMore: false,
    refreshing: false,
    nextOffset: 1,
    requestSeq: 42,
    uploads: [],
    error: null,
    uploadError: null,
    loadMoreError: null,
  });
}

function matched(): number {
  return useCloudStore.getState().tracks[0]!.matched_song_id;
}

function simple(): number {
  return useCloudStore.getState().tracks[0]!.simple_song_id;
}

describe("cloud store · 取消匹配（乐观 + 回滚）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    seed(501);
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("clears matched_song_id optimistically and refreshes the list afterwards", async () => {
    const request = deferred<void>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_unmatch") return request.promise;
      if (cmd === "cloud_list") return Promise.resolve(cloudPage([cloudTrack(10)]));
      if (cmd === "cloud_upload_list") return Promise.resolve([]);
      return Promise.resolve(null);
    });

    const pending = useCloudStore.getState().unmatchCloudSong(10);
    // 乐观：await 之前就已经置 0
    expect(matched()).toBe(0);
    expect(simple()).toBe(0);

    request.resolve();
    expect(await pending).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("cloud_unmatch", { cloudSongId: 10 });
    expect(matched()).toBe(0);
    expect(useCloudStore.getState().error).toBeNull();
    await vi.waitFor(() =>
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "cloud_list")).toBe(true)
    );
  });

  it("rolls both ids back when the backend rejects", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "cloud_unmatch") return Promise.reject("cloud_unmatch 失败：code=-460");
      return Promise.resolve(null);
    });

    expect(await useCloudStore.getState().unmatchCloudSong(10)).toBe(false);
    expect(matched()).toBe(501);
    expect(simple()).toBe(501);
    expect(useCloudStore.getState().tracks[0]!.catalog_quality_label).toBe("超清母带");
    expect(useCloudStore.getState().error).toContain("-460");
  });

  it("rejects an unknown cloud song without a request", async () => {
    expect(await useCloudStore.getState().unmatchCloudSong(999)).toBe(false);
    expect(useCloudStore.getState().error).toContain("不存在");
    expect(await useCloudStore.getState().unmatchCloudSong(0)).toBe(false);
    expect(useCloudStore.getState().error).toContain("云盘曲目 ID 无效");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("is a no-op when the track is already unmatched", async () => {
    seed(0);
    expect(await useCloudStore.getState().unmatchCloudSong(10)).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("degrades to a local-only edit outside a Tauri runtime", async () => {
    setTauriEnv(false);
    expect(await useCloudStore.getState().unmatchCloudSong(10)).toBe(true);
    expect(matched()).toBe(0);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
