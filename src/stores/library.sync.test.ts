import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type { PlaylistDetail, PlaylistSummary, Track } from "../lib/models";
import { useLibraryStore } from "./library";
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

function track(id: number, liked = false, title = `track-${id}`): Track {
  return { ...DEMO_TRACKS[0]!, id, title, liked };
}

function playlist(id: number, name: string, count: number): PlaylistSummary {
  return {
    id,
    name,
    cover_url: "",
    track_count: count,
    creator: "tester",
    description: "",
    subscribed: false,
  };
}

type Payload = PlaylistDetail & { from_cache?: boolean };

const initial = useLibraryStore.getState();
const initialPlayer = usePlayerStore.getState();

function seedLoggedIn(overrides: Partial<ReturnType<typeof useLibraryStore.getState>>) {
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
    error: null,
    ...overrides,
  });
}

describe("library store · playlist stale-while-revalidate & like rollback", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    usePlayerStore.setState({ ...initialPlayer }, true);
    seedLoggedIn({});
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("serves the 1000-track SQLite placeholder, then auto-revalidates to all 1005 in cloud order", async () => {
    const likedPlaylist = {
      ...playlist(500, "我喜欢的音乐", 1000),
      special_type: 5,
    };
    const oldIds = Array.from({ length: 1000 }, (_, i) => 10_001 + i);
    const freshIds = [9001, 9002, 9003, 9004, 9005, ...oldIds];
    const cachedTracks = oldIds.map((id) => track(id, true));
    const freshTracks = freshIds.map((id) => track(id, true));
    expect(cachedTracks).toHaveLength(1000);
    expect(freshTracks).toHaveLength(1005);
    seedLoggedIn({
      playlists: [likedPlaylist],
      activePlaylistId: 500,
      playlistTracks: cachedTracks,
      likedIds: new Set(freshIds),
      likedTracks: cachedTracks,
    });

    const calls: Array<{ id: number; force: boolean }> = [];
    invokeMock.mockImplementation((cmd: string, args: { id: number; force: boolean }) => {
      if (cmd !== "library_playlist_detail") return Promise.resolve(null);
      calls.push(args);
      if (args.force === false) {
        return Promise.resolve<Payload>({
          playlist: likedPlaylist,
          tracks: cachedTracks,
          from_cache: true,
        });
      }
      return Promise.resolve<Payload>({
        playlist: { ...likedPlaylist, track_count: 1005 },
        tracks: freshTracks,
        from_cache: false,
      });
    });

    await useLibraryStore.getState().loadPlaylist(500);
    expect(calls).toEqual([
      { id: 500, force: false },
      { id: 500, force: true },
    ]);
    const s = useLibraryStore.getState();
    expect(s.playlistTracks).toHaveLength(1005);
    expect(s.playlistTracks.map((t) => t.id)).toEqual(freshIds);
    expect(s.playlistTracks.slice(0, 5).map((t) => t.id)).toEqual([
      9001, 9002, 9003, 9004, 9005,
    ]);
    expect(s.likedTracks).toHaveLength(1005);
    expect(s.likedTracks.map((t) => t.id)).toEqual(freshIds);
    expect(s.playlists.find((p) => p.id === 500)?.track_count).toBe(1005);
    expect(s.likedIds.has(9001)).toBe(true);
    expect(usePlayerStore.getState().likedIds?.has(9001)).toBe(true);
  });

  it("a direct refresh forces the cloud call without waiting on the placeholder", async () => {
    const likedPlaylist = { ...playlist(500, "我喜欢的音乐", 1005), special_type: 5 };
    const freshTracks = [track(9001, true), track(9002, true)];
    seedLoggedIn({ playlists: [likedPlaylist], activePlaylistId: 500 });
    const calls: Array<{ id: number; force: boolean }> = [];
    invokeMock.mockImplementation((cmd: string, args: { id: number; force: boolean }) => {
      if (cmd !== "library_playlist_detail") return Promise.resolve(null);
      calls.push(args);
      return Promise.resolve<Payload>({
        playlist: { ...likedPlaylist, track_count: 2 },
        tracks: freshTracks,
        from_cache: false,
      });
    });

    await useLibraryStore.getState().refreshPlaylist();
    expect(calls).toEqual([{ id: 500, force: true }]);
    expect(useLibraryStore.getState().playlistTracks.map((t) => t.id)).toEqual([9001, 9002]);
  });

  it("keeps the cached placeholder visible when the background revalidation fails", async () => {
    const likedPlaylist = { ...playlist(500, "我喜欢的音乐", 1000), special_type: 5 };
    const cachedTracks = Array.from({ length: 1000 }, (_, i) => track(10_001 + i, true));
    seedLoggedIn({ playlists: [likedPlaylist], activePlaylistId: 500, playlistTracks: cachedTracks });
    let calls = 0;
    invokeMock.mockImplementation((cmd: string, args: { force: boolean }) => {
      if (cmd !== "library_playlist_detail") return Promise.resolve(null);
      calls += 1;
      if (args.force === false) {
        return Promise.resolve<Payload>({
          playlist: likedPlaylist,
          tracks: cachedTracks,
          from_cache: true,
        });
      }
      return Promise.reject("network down");
    });

    await useLibraryStore.getState().loadPlaylist(500);
    expect(calls).toBe(2);
    const s = useLibraryStore.getState();
    expect(s.playlistTracks).toHaveLength(1000);
    expect(s.playlistTracks[0]!.id).toBe(10_001);
    expect(s.error).toContain("network down");
  });

  it("rolls back likedIds, likedTracks, the active liked playlist and count when like fails", async () => {
    const likedPlaylist = { ...playlist(500, "我喜欢的音乐", 2), special_type: 5 };
    const trackA = track(1, true);
    const trackB = track(2, true);
    const trackC = track(3, false);
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: trackC,
      queue: [trackC],
      originalQueue: [trackC],
      likedIds: null,
    });
    seedLoggedIn({
      playlists: [likedPlaylist],
      activePlaylistId: 500,
      playlistTracks: [trackA, trackB],
      dailyTracks: [trackC],
      likedIds: new Set([1, 2]),
      likedTracks: [trackA, trackB],
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") {
        return Promise.reject("红心同步失败（trackId=3, like=true）：网易云返回 code=-460：风控");
      }
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(3);
    expect(invokeMock).toHaveBeenCalledWith("toggle_like", { trackId: 3, liked: true });
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(3)).toBe(false);
    expect(s.likedTracks.map((t) => t.id)).toEqual([1, 2]);
    expect(s.playlistTracks.map((t) => t.id)).toEqual([1, 2]);
    expect(s.playlists.find((p) => p.id === 500)?.track_count).toBe(2);
    expect(s.error).toContain("-460");
    expect(usePlayerStore.getState().currentTrack.liked).toBe(false);
  });

  it("rolls back an unlike failure to the original position and count (no lost heart)", async () => {
    const likedPlaylist = { ...playlist(500, "我喜欢的音乐", 3), special_type: 5 };
    const trackA = track(1, true);
    const trackB = track(2, true);
    const trackC = track(3, true);
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: trackB,
      queue: [trackA, trackB, trackC],
      originalQueue: [trackA, trackB, trackC],
      likedIds: null,
    });
    seedLoggedIn({
      playlists: [likedPlaylist],
      activePlaylistId: 500,
      playlistTracks: [trackA, trackB, trackC],
      likedIds: new Set([1, 2, 3]),
      likedTracks: [trackA, trackB, trackC],
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") {
        return Promise.reject("红心同步失败：网易云返回 code=-460：风控");
      }
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(2);
    expect(invokeMock).toHaveBeenCalledWith("toggle_like", { trackId: 2, liked: false });
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(2)).toBe(true);
    expect(s.likedTracks.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(s.likedTracks.every((t) => t.liked)).toBe(true);
    expect(s.playlistTracks.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(s.playlists.find((p) => p.id === 500)?.track_count).toBe(3);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(true);
    expect(usePlayerStore.getState().queue.find((t) => t.id === 2)?.liked).toBe(true);
  });

  it("a confirmed like prepends the newest heart to the active liked playlist and count", async () => {
    const likedPlaylist = { ...playlist(500, "我喜欢的音乐", 2), special_type: 5 };
    const trackA = track(1, true);
    const trackB = track(2, true);
    const trackC = track(3, false);
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: trackC,
      queue: [trackC],
      originalQueue: [trackC],
      likedIds: null,
    });
    seedLoggedIn({
      playlists: [likedPlaylist],
      activePlaylistId: 500,
      playlistTracks: [trackA, trackB],
      dailyTracks: [trackC],
      likedIds: new Set([1, 2]),
      likedTracks: [trackA, trackB],
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") return Promise.resolve(true);
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(3);
    expect(invokeMock).toHaveBeenCalledWith("toggle_like", { trackId: 3, liked: true });
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(3)).toBe(true);
    expect(s.likedTracks.map((t) => t.id)).toEqual([3, 1, 2]);
    expect(s.playlistTracks.map((t) => t.id)).toEqual([3, 1, 2]);
    expect(s.playlists.find((p) => p.id === 500)?.track_count).toBe(3);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(true);
  });
});
