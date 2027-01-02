import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type { AlbumSummary, PlaylistSummary, Track } from "../lib/models";
import {
  canEditPlaylist,
  isWriteSeqStale,
  nextWriteSeq,
  useLibraryStore,
} from "./library";
import { usePlayerStore } from "./player";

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

function track(id: number): Track {
  return { ...DEMO_TRACKS[0]!, id, title: `曲目 ${id}`, liked: false };
}

function playlist(
  id: number,
  name: string,
  trackCount: number,
  extra: Partial<PlaylistSummary> = {}
): PlaylistSummary {
  return {
    id,
    name,
    cover_url: "",
    track_count: trackCount,
    creator: "tester",
    description: "",
    subscribed: false,
    ...extra,
  };
}

function album(id: number): AlbumSummary {
  return {
    id,
    name: `专辑 ${id}`,
    cover_url: "",
    publish_time: 0,
    size: 10,
    company: "",
  };
}

const initial = useLibraryStore.getState();
const initialPlayer = usePlayerStore.getState();

function seed(overrides: Partial<ReturnType<typeof useLibraryStore.getState>> = {}) {
  useLibraryStore.setState({
    ...initial,
    authStatus: "logged_in",
    demoMode: false,
    playlists: [],
    activePlaylistId: 0,
    playlistTracks: [],
    dailyTracks: [],
    likedIds: new Set<number>(),
    likedTracks: [],
    playlistWritePending: {},
    albumSubscribedIds: [],
    subscriptionPending: {},
    error: null,
    ...overrides,
  });
}

function ids(): number[] {
  return useLibraryStore.getState().playlistTracks.map((t) => t.id);
}

function playlistCount(id: number): number | undefined {
  return useLibraryStore.getState().playlists.find((p) => p.id === id)?.track_count;
}

describe("library store · 歌单写入（乐观 + seq guard + 写后回读）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    usePlayerStore.setState({ ...initialPlayer }, true);
    seed({
      playlists: [playlist(101, "夜色练习曲", 3), playlist(202, "别人的歌单", 5)],
      activePlaylistId: 101,
      playlistTracks: [track(1), track(2), track(3)],
      dailyTracks: [track(4), track(5)],
    });
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("applies addToPlaylist optimistically, then confirms against the read-back", async () => {
    const write = deferred<void>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_add") return write.promise;
      if (cmd === "library_playlist_detail") {
        return Promise.resolve({
          playlist: playlist(101, "夜色练习曲", 5),
          tracks: [track(1), track(2), track(3), track(4), track(5)],
          from_cache: false,
        });
      }
      return Promise.resolve(null);
    });

    const pending = useLibraryStore.getState().addToPlaylist(101, [4, 5]);
    // 乐观更新在 await 之前就已生效
    expect(ids()).toEqual([1, 2, 3, 4, 5]);
    expect(playlistCount(101)).toBe(5);
    expect(useLibraryStore.getState().playlistWritePending[101]).toBe(true);

    write.resolve();
    const ok = await pending;
    expect(ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("playlist_tracks_add", {
      playlistId: 101,
      trackIds: [4, 5],
    });
    // 回读必须带 force: true，否则会读到写入前落库的本地快照
    expect(invokeMock).toHaveBeenCalledWith("library_playlist_detail", {
      id: 101,
      force: true,
    });
    const s = useLibraryStore.getState();
    expect(ids()).toEqual([1, 2, 3, 4, 5]);
    expect(s.error).toBeNull();
    expect(s.playlistWritePending[101]).toBeUndefined();
  });

  it("rolls a failed removal back to the original index instead of re-appending", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_del") return Promise.reject("歌单写入被拒绝：code=-447");
      return Promise.resolve(null);
    });

    const ok = await useLibraryStore.getState().removeFromPlaylist(101, [2]);
    expect(ok).toBe(false);
    // 关键：曲目 2 回到原索引 1，而不是被追加到末尾
    expect(ids()).toEqual([1, 2, 3]);
    expect(playlistCount(101)).toBe(3);
    const s = useLibraryStore.getState();
    expect(s.error).toContain("-447");
    expect(s.playlistWritePending[101]).toBeUndefined();
  });

  it("drops the response of a write superseded by a newer one on the same key", () => {
    const first = nextWriteSeq("playlist:303");
    expect(isWriteSeqStale("playlist:303", first)).toBe(false);

    const second = nextWriteSeq("playlist:303");
    expect(isWriteSeqStale("playlist:303", first)).toBe(true);
    expect(isWriteSeqStale("playlist:303", second)).toBe(false);

    // 不同 key 之间互不影响
    const other = nextWriteSeq("playlist:404");
    expect(isWriteSeqStale("playlist:303", second)).toBe(false);
    expect(isWriteSeqStale("playlist:404", other)).toBe(false);
  });

  it("rolls back when the read-back shows the silent failure (200 but remote unchanged)", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_add") return Promise.resolve(undefined);
      if (cmd === "library_playlist_detail") {
        return Promise.resolve({
          playlist: playlist(101, "夜色练习曲", 3),
          tracks: [track(1), track(2), track(3)],
          from_cache: false,
        });
      }
      return Promise.resolve(null);
    });

    const ok = await useLibraryStore.getState().addToPlaylist(101, [4]);
    expect(ok).toBe(false);
    expect(ids()).toEqual([1, 2, 3]);
    expect(playlistCount(101)).toBe(3);
    expect(useLibraryStore.getState().error).toContain("未生效");
  });

  it("adopts the remote order and flags the stale list when the read-back drifted", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_add") return Promise.resolve(undefined);
      if (cmd === "library_playlist_detail") {
        return Promise.resolve({
          playlist: playlist(101, "夜色练习曲", 4),
          tracks: [track(5), track(1), track(2), track(3)],
          from_cache: false,
        });
      }
      return Promise.resolve(null);
    });

    const ok = await useLibraryStore.getState().addToPlaylist(101, [5]);
    expect(ok).toBe(true);
    // 以远端为准覆盖本地顺序
    expect(ids()).toEqual([5, 1, 2, 3]);
    expect(playlistCount(101)).toBe(4);
    expect(useLibraryStore.getState().error).toContain("远端");
  });

  it("serializes writes per playlist: a second call while pending is rejected", async () => {
    const write = deferred<void>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_add") return write.promise;
      if (cmd === "library_playlist_detail") {
        return Promise.resolve({
          playlist: playlist(101, "夜色练习曲", 4),
          tracks: [track(1), track(2), track(3), track(4)],
          from_cache: false,
        });
      }
      return Promise.resolve(null);
    });

    const first = useLibraryStore.getState().addToPlaylist(101, [4]);
    expect(useLibraryStore.getState().playlistWritePending[101]).toBe(true);

    const second = await useLibraryStore.getState().addToPlaylist(101, [5]);
    expect(second).toBe(false);
    expect(useLibraryStore.getState().error).toContain("进行中");
    // 第二次调用没有发出请求，也没有二次乐观改动
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "playlist_tracks_add")).toHaveLength(1);
    expect(ids()).toEqual([1, 2, 3, 4]);

    write.resolve();
    expect(await first).toBe(true);
  });

  it("rejects invalid ids / empty selections without a request", async () => {
    expect(await useLibraryStore.getState().addToPlaylist(0, [1])).toBe(false);
    expect(useLibraryStore.getState().error).toContain("歌单 ID 无效");
    expect(await useLibraryStore.getState().addToPlaylist(101, [])).toBe(false);
    expect(useLibraryStore.getState().error).toContain("曲目列表为空");
    expect(await useLibraryStore.getState().removeFromPlaylist(101, [0])).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("keeps the optimistic result but reports the failed read-back", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_tracks_add") return Promise.resolve(undefined);
      if (cmd === "library_playlist_detail") return Promise.reject("网络中断");
      return Promise.resolve(null);
    });

    const ok = await useLibraryStore.getState().addToPlaylist(101, [4]);
    expect(ok).toBe(true);
    expect(ids()).toEqual([1, 2, 3, 4]);
    expect(useLibraryStore.getState().error).toContain("回读校验失败");
  });

  it("degrades add/remove to a local-only edit outside a Tauri runtime", async () => {
    setTauriEnv(false);
    expect(await useLibraryStore.getState().addToPlaylist(101, [4])).toBe(true);
    expect(ids()).toEqual([1, 2, 3, 4]);
    expect(await useLibraryStore.getState().removeFromPlaylist(101, [2])).toBe(true);
    expect(ids()).toEqual([1, 3, 4]);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("library store · 歌单/专辑收藏与新建", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    usePlayerStore.setState({ ...initialPlayer }, true);
    seed({
      playlists: [
        playlist(101, "夜色练习曲", 3),
        playlist(202, "别人的歌单", 5, { subscribed: false }),
      ],
      activePlaylistId: 101,
      playlistTracks: [track(1), track(2), track(3)],
    });
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("createPlaylist upserts the new row locally without reloading the whole table", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_create") {
        return Promise.resolve(playlist(303, "新建歌单", 0, { creator: "我" }));
      }
      return Promise.resolve(null);
    });

    const created = await useLibraryStore.getState().createPlaylist({
      name: "  新建歌单  ",
      privacy: "private",
    });
    expect(invokeMock).toHaveBeenCalledWith("playlist_create", {
      name: "新建歌单",
      privacy: 10,
      kind: "NORMAL",
    });
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "library_playlists")).toBe(false);
    expect(created?.id).toBe(303);
    const s = useLibraryStore.getState();
    expect(s.playlists.map((p) => p.id)).toEqual([101, 202, 303]);
    expect(s.error).toBeNull();
  });

  it("createPlaylist returns null and reports the failure", async () => {
    invokeMock.mockRejectedValue("code=-460");
    expect(await useLibraryStore.getState().createPlaylist({ name: "空", privacy: "public" })).toBe(
      null
    );
    expect(useLibraryStore.getState().error).toContain("-460");
    expect(useLibraryStore.getState().playlists.map((p) => p.id)).toEqual([101, 202]);
    expect(await useLibraryStore.getState().createPlaylist({ name: "  ", privacy: "public" })).toBe(
      null
    );
    expect(useLibraryStore.getState().error).toContain("歌单名称不能为空");
  });

  it("togglePlaylistSubscribe flips the flag optimistically and rolls back on failure", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_subscribe") return Promise.resolve(undefined);
      return Promise.resolve(null);
    });

    expect(await useLibraryStore.getState().togglePlaylistSubscribe(202)).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("playlist_subscribe", {
      playlistId: 202,
      subscribed: true,
    });
    expect(useLibraryStore.getState().isPlaylistSubscribed(202)).toBe(true);
    expect(useLibraryStore.getState().subscriptionPending["playlist:202"]).toBeUndefined();

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "playlist_subscribe") return Promise.reject("code=403");
      return Promise.resolve(null);
    });
    expect(await useLibraryStore.getState().togglePlaylistSubscribe(202)).toBe(false);
    expect(useLibraryStore.getState().isPlaylistSubscribed(202)).toBe(true);
    expect(useLibraryStore.getState().error).toContain("403");
    expect(useLibraryStore.getState().subscriptionPending["playlist:202"]).toBeUndefined();
  });

  it("toggleAlbumSubscribe and loadAlbumSubscriptions keep albumSubscribedIds in sync", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "album_sub") return Promise.resolve(undefined);
      if (cmd === "album_sublist") return Promise.resolve([album(66)]);
      return Promise.resolve(null);
    });

    expect(await useLibraryStore.getState().toggleAlbumSubscribe(88)).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("album_sub", { albumId: 88, subscribed: true });
    expect(useLibraryStore.getState().isAlbumSubscribed(88)).toBe(true);
    expect(useLibraryStore.getState().albumSubscribedIds).toEqual([88]);

    await useLibraryStore.getState().loadAlbumSubscriptions();
    expect(useLibraryStore.getState().albumSubscribedIds).toEqual([66]);

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "album_sub") return Promise.reject("code=-460");
      return Promise.resolve(null);
    });
    expect(await useLibraryStore.getState().toggleAlbumSubscribe(66)).toBe(false);
    expect(useLibraryStore.getState().isAlbumSubscribed(66)).toBe(true);
    expect(useLibraryStore.getState().error).toContain("-460");
  });

  it("canEditPlaylist disables the liked playlist, collected playlists and unknown rows", () => {
    expect(canEditPlaylist(playlist(101, "夜色练习曲", 3))).toBe(true);
    expect(canEditPlaylist(playlist(500, "我喜欢的音乐", 1005, { special_type: 5 }))).toBe(false);
    // 旧后端没有 special_type 时按名字兜底
    expect(canEditPlaylist(playlist(501, "我喜欢的音乐", 12))).toBe(false);
    // 已收藏的他人歌单不可编辑
    expect(canEditPlaylist(playlist(202, "别人的歌单", 5, { subscribed: true }))).toBe(false);
    expect(canEditPlaylist(null)).toBe(false);
    expect(canEditPlaylist(undefined)).toBe(false);
  });
});

describe("library store · loadPlaylist 失败回落（头部与列表不再错位）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    usePlayerStore.setState({ ...initialPlayer }, true);
    seed({
      playlists: [playlist(101, "夜色练习曲", 3)],
      activePlaylistId: 101,
      playlistTracks: [track(1), track(2), track(3)],
    });
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("clears the previous playlist's tracks when the first detail request fails", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "library_playlist_detail") return Promise.reject("code=-447");
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().loadPlaylist(202);

    const s = useLibraryStore.getState();
    // 头部已经切到 202，列表不能还留着 101 的曲目。
    expect(s.activePlaylistId).toBe(202);
    expect(s.playlistTracks).toEqual([]);
    expect(s.error).toContain("-447");
    // 失败不伪造摘要：playlists 仍只有原来那一条。
    expect(s.playlists.map((p) => p.id)).toEqual([101]);
  });

  it("keeps the cached snapshot on screen when only the cloud revalidation fails", async () => {
    invokeMock.mockImplementation((cmd: string, args: { id: number; force: boolean }) => {
      if (cmd !== "library_playlist_detail") return Promise.resolve(null);
      if (args.force === false) {
        return Promise.resolve({
          playlist: playlist(202, "歌单 B", 2),
          tracks: [track(7), track(8)],
          from_cache: true,
        });
      }
      return Promise.reject(new Error("network down"));
    });

    await useLibraryStore.getState().loadPlaylist(202);

    const s = useLibraryStore.getState();
    // 缓存快照已经上屏，失败分支不允许把它擦掉。
    expect(s.playlistTracks.map((t) => t.id)).toEqual([7, 8]);
    expect(s.error).toContain("network down");
  });
});
