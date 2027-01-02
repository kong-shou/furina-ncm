import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_PLAYLISTS } from "../lib/demo";
import type { PlaylistSummary, ToplistDetail, ToplistEntry } from "../lib/models";
import { useDiscoverStore } from "./discover";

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

function playlist(id: number, name: string): PlaylistSummary {
  return {
    id,
    name,
    cover_url: "",
    track_count: 12,
    creator: "tester",
    description: "",
    subscribed: false,
  };
}

function toplist(id: number, name: string): ToplistEntry {
  return {
    id,
    name,
    cover_url: "",
    update_frequency: "每天更新",
    track_count: 100,
    play_count: 1_000,
    preview_tracks: [],
  };
}

function toplistDetail(id: number, name: string): ToplistDetail {
  return {
    id,
    name,
    cover_url: "",
    update_frequency: "每天更新",
    description: "",
    track_count: 100,
    play_count: 1_000,
    tracks: [],
  };
}

describe("discover store · seq guard / force 复用 / 错误落位", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    useDiscoverStore.getState().reset();
  });

  afterEach(() => {
    useDiscoverStore.getState().reset();
    setTauriEnv(false);
  });

  it("discards a slow daily response that arrives after a newer one", async () => {
    const first = deferred<PlaylistSummary[]>();
    const second = deferred<PlaylistSummary[]>();
    let calls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd !== "daily_recommend_resource") return Promise.resolve(null);
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });

    const p1 = useDiscoverStore.getState().loadDailyPlaylists(true);
    const p2 = useDiscoverStore.getState().loadDailyPlaylists(true);
    expect(calls).toBe(2);
    expect(useDiscoverStore.getState().dailyLoading).toBe(true);

    second.resolve([playlist(2, "新响应")]);
    await p2;
    expect(useDiscoverStore.getState().dailyPlaylists.map((p) => p.id)).toEqual([2]);
    expect(useDiscoverStore.getState().dailyLoading).toBe(false);

    first.resolve([playlist(1, "旧响应")]);
    await p1;
    const s = useDiscoverStore.getState();
    expect(s.dailyPlaylists.map((p) => p.id)).toEqual([2]);
    expect(s.dailyPlaylists[0]!.name).toBe("新响应");
    expect(s.dailyError).toBeNull();
  });

  it("reuses already loaded daily playlists unless force is set", async () => {
    invokeMock.mockResolvedValue([playlist(11, "今日歌单")]);

    await useDiscoverStore.getState().loadDailyPlaylists();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(useDiscoverStore.getState().dailyPlaylists).toHaveLength(1);

    await useDiscoverStore.getState().loadDailyPlaylists();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    await useDiscoverStore.getState().loadDailyPlaylists(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("lands a failing daily request in dailyError instead of throwing", async () => {
    invokeMock.mockRejectedValue("network down");
    await expect(useDiscoverStore.getState().loadDailyPlaylists()).resolves.toBeUndefined();
    const s = useDiscoverStore.getState();
    expect(s.dailyError).toContain("network down");
    expect(s.dailyLoading).toBe(false);
    expect(s.dailyPlaylists).toEqual([]);
  });

  it("loads toplists once, then reuses the cache", async () => {
    invokeMock.mockResolvedValue([toplist(31, "飙升榜")]);
    await useDiscoverStore.getState().loadToplists();
    await useDiscoverStore.getState().loadToplists();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(useDiscoverStore.getState().toplists.map((t) => t.id)).toEqual([31]);
  });

  it("keeps only the latest toplist detail when two loads race", async () => {
    const slow = deferred<ToplistDetail>();
    const fast = deferred<ToplistDetail>();
    const pending = new Map<number, Deferred<ToplistDetail>>([
      [31, slow],
      [32, fast],
    ]);
    invokeMock.mockImplementation((cmd: string, args: { id: number }) => {
      if (cmd !== "toplist_detail") return Promise.resolve(null);
      return pending.get(args.id)!.promise;
    });

    const p31 = useDiscoverStore.getState().loadToplistDetail(31);
    const p32 = useDiscoverStore.getState().loadToplistDetail(32);
    expect(useDiscoverStore.getState().toplistDetail).toBeNull();
    expect(useDiscoverStore.getState().toplistDetailLoading).toBe(true);

    fast.resolve(toplistDetail(32, "新歌榜"));
    await p32;
    expect(useDiscoverStore.getState().toplistDetail?.id).toBe(32);

    slow.resolve(toplistDetail(31, "飙升榜"));
    await p31;
    const s = useDiscoverStore.getState();
    expect(s.toplistDetail?.id).toBe(32);
    expect(s.toplistDetail?.name).toBe("新歌榜");
    expect(s.toplistDetailLoading).toBe(false);
    expect(s.toplistDetailError).toBeNull();
  });

  it("rejects an invalid toplist id without a request and reports it in the error field", async () => {
    await useDiscoverStore.getState().loadToplistDetail(0);
    const s = useDiscoverStore.getState();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(s.toplistDetail).toBeNull();
    expect(s.toplistDetailLoading).toBe(false);
    expect(s.toplistDetailError).toContain("榜单 ID 无效");
  });

  it("lands a failing toplist detail in toplistDetailError", async () => {
    invokeMock.mockRejectedValue("榜单接口不可用");
    await useDiscoverStore.getState().loadToplistDetail(31);
    const s = useDiscoverStore.getState();
    expect(s.toplistDetail).toBeNull();
    expect(s.toplistDetailLoading).toBe(false);
    expect(s.toplistDetailError).toContain("榜单接口不可用");
  });

  it("reset clears every field and invalidates an in-flight load", async () => {
    const pending = deferred<PlaylistSummary[]>();
    invokeMock.mockReturnValue(pending.promise);

    const p = useDiscoverStore.getState().loadDailyPlaylists();
    useDiscoverStore.getState().reset();
    const afterReset = useDiscoverStore.getState();
    expect(afterReset.dailyPlaylists).toEqual([]);
    expect(afterReset.dailyLoading).toBe(false);
    expect(afterReset.dailyError).toBeNull();
    expect(afterReset.toplists).toEqual([]);
    expect(afterReset.toplistDetail).toBeNull();

    pending.resolve([playlist(41, "迟到的响应")]);
    await p;
    expect(useDiscoverStore.getState().dailyPlaylists).toEqual([]);
    expect(useDiscoverStore.getState().dailyLoading).toBe(false);
  });

  it("degrades to demo data outside a Tauri runtime without calling invoke", async () => {
    setTauriEnv(false);
    await useDiscoverStore.getState().loadDailyPlaylists();
    await useDiscoverStore.getState().loadToplists();
    const s = useDiscoverStore.getState();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(s.dailyPlaylists).toHaveLength(DEMO_PLAYLISTS.length);
    expect(s.toplists.length).toBeGreaterThan(0);
    expect(s.dailyError).toBeNull();
    expect(s.toplistsError).toBeNull();

    const firstToplist = s.toplists[0]!;
    await useDiscoverStore.getState().loadToplistDetail(firstToplist.id);
    const detail = useDiscoverStore.getState().toplistDetail;
    expect(detail?.id).toBe(firstToplist.id);
    expect(useDiscoverStore.getState().toplistDetailError).toBeNull();
  });
});
